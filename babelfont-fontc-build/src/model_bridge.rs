//! WASM bridge for `counterpunch-core` (`SessionArena`, `FontDelta`, lock-free
//! shared-memory `ArcSwap` handoff to `fontc-worker`, packed geometry buffers,
//! and pure-Rust `harfrust` + `skrifa` shaping).

use arc_swap::ArcSwapOption;
use counterpunch_core::compile::{compile_font_handle, compile_materialized_font, CompileRequest};
use counterpunch_core::doc_store::{PathSeg, RustDoc, RustDocStore, SharedUnifiedFont};
use counterpunch_core::handles::{FontHandle, FontOpenOptions};
use counterpunch_core::session::SessionArena;
use counterpunch_core::shaping::{
    glyph_h_advance, glyph_to_svg_path, shape_ttf_bytes, shape_ttf_bytes_ex,
};
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock};
use wasm_bindgen::prelude::*;

const MAX_SHARED_SLOTS: usize = 64;
const MAX_HARFRUST_FONTS: usize = 32;

thread_local! {
    /// Main-thread (or single-threaded) `SessionArena`. Never contended across
    /// threads, so the browser main thread never calls `Atomics.wait`.
    static ARENA: RefCell<SessionArena> = RefCell::new(SessionArena::new());
    /// Lossless CoW Rust-owned document store backing `babelfont-model.ts`
    /// and `patch-sync-engine.ts` (zero JS `_data` / `_fontJson` heap copies).
    static DOC_STORE: RefCell<RustDocStore> = RefCell::new(RustDocStore::new());
}

/// Lock-free cross-thread handoff slots for `Arc<babelfont::Font>` snapshots.
/// Main thread publishes via `ArcSwapOption::store`; `fontc-worker` reads via
/// `ArcSwapOption::load` with zero serialization and zero locking.
static SHARED_FONT_SLOTS: LazyLock<Vec<ArcSwapOption<babelfont::Font>>> = LazyLock::new(|| {
    (0..MAX_SHARED_SLOTS)
        .map(|_| ArcSwapOption::empty())
        .collect()
});

/// Lock-free shared snapshot of the compile worker's `FONT_CACHE` (legacy/fallback).
pub static SHARED_WORKER_FONT: LazyLock<ArcSwapOption<babelfont::Font>> =
    LazyLock::new(ArcSwapOption::empty);

/// True when `fontc-worker` is running in shared-memory unified 1-copy mode
/// (`WebAssembly.Memory` backed by `SharedArrayBuffer`). In this mode:
/// - `SHARED_ACTIVE_FONT` holds the single live `Arc<babelfont::Glyph>` set
///   shared zero-copy with `DOC_STORE` on the main thread.
/// - Worker `FONT_CACHE`, `Y_DOC`, `GLYPH_DOCS`, and `DORMANT_GLYPH_STATES`
///   remain empty (0 bytes).
pub static SHARED_MEMORY_UNIFIED_MODE: AtomicBool = AtomicBool::new(false);

/// Single authoritative lock-free unified font shared between main thread
/// (`DOC_STORE`) and `fontc-worker` (`lib.rs`). Every glyph is an
/// `Arc<babelfont::Glyph>` pointing to the exact same allocation in `DOC_STORE`.
pub static SHARED_ACTIVE_FONT: LazyLock<ArcSwapOption<SharedUnifiedFont>> =
    LazyLock::new(ArcSwapOption::empty);

#[wasm_bindgen]
pub fn set_shared_memory_unified_mode(enabled: bool) {
    SHARED_MEMORY_UNIFIED_MODE.store(enabled, Ordering::Relaxed);
}

#[wasm_bindgen]
pub fn is_shared_memory_unified_mode() -> bool {
    SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed)
}

struct HarfrustFontEntry {
    ttf_bytes: Arc<Vec<u8>>,
    variations: Vec<(String, f32)>,
}

static HARFRUST_NEXT_ID: AtomicU32 = AtomicU32::new(1);
static HARFRUST_FONTS: LazyLock<Vec<ArcSwapOption<HarfrustFontEntry>>> = LazyLock::new(|| {
    (0..MAX_HARFRUST_FONTS)
        .map(|_| ArcSwapOption::empty())
        .collect()
});

fn err_to_js(e: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&e.to_string())
}

fn slot_index(handle: u32) -> usize {
    (handle as usize) % MAX_SHARED_SLOTS
}

fn hf_slot_index(id: u32) -> usize {
    (id as usize) % MAX_HARFRUST_FONTS
}

fn publish_handle_locked(arena: &SessionArena, handle: FontHandle) -> Result<(), JsValue> {
    let font = arena.materialize_font(handle, None).map_err(err_to_js)?;
    SHARED_FONT_SLOTS[slot_index(handle.0)].store(Some(Arc::new(font)));
    Ok(())
}

// ============================================================================
// Font lifecycle & shared-memory handoff
// ============================================================================

/// Open a Babelfont JSON string into the Rust `SessionArena` and publish a
/// lock-free shared snapshot for the compile worker. Returns `FontHandle(u32)`.
#[wasm_bindgen]
pub fn model_open_font_json(json: &str, automatics: bool) -> Result<u32, JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        let handle = arena
            .open_json(
                json,
                FontOpenOptions {
                    automatics,
                    read_only: false,
                    track_changes: true,
                    source_path: None,
                },
            )
            .map_err(err_to_js)?;
        publish_handle_locked(&arena, handle)?;
        Ok(handle.0)
    })
}

/// O(1) copy-on-write clone of an open font (`FontDelta` layer, `track_changes = false`).
#[wasm_bindgen]
pub fn model_copy_font(handle: u32) -> Result<u32, JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        let cloned = arena
            .copy_font(FontHandle(handle), None)
            .map_err(err_to_js)?;
        Ok(cloned.0)
    })
}

/// Close and free a `FontHandle` and clear its shared worker slot.
#[wasm_bindgen]
pub fn model_close_font(handle: u32) -> bool {
    SHARED_FONT_SLOTS[slot_index(handle)].store(None);
    ARENA.with(|cell| cell.borrow_mut().drop_font(FontHandle(handle)))
}

/// Explicitly publish the latest materialized `Arc<babelfont::Font>` for
/// `handle` to the lock-free shared worker slot.
#[wasm_bindgen]
pub fn model_publish_shared(handle: u32) -> Result<(), JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        publish_handle_locked(&arena, FontHandle(handle))
    })
}

/// Read the glyph count of a published shared font slot (callable from any
/// thread attached to the shared `WebAssembly.Memory`).
#[wasm_bindgen]
pub fn model_get_shared_font_glyph_count(handle: u32) -> u32 {
    match SHARED_FONT_SLOTS[slot_index(handle)].load().as_deref() {
        Some(font) => font.glyphs.len() as u32,
        None => 0,
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompileOptionsJs {
    #[serde(default)]
    subset_glyphs: Option<Vec<String>>,
    #[serde(default)]
    skip_features: bool,
    #[serde(default)]
    produce_varc_table: bool,
    #[serde(default)]
    feature_overlay: Option<String>,
}

/// Compile a font from the lock-free `SHARED_FONT_SLOTS` directly on the
/// compile worker thread with zero JS/JSON serialization.
#[wasm_bindgen]
pub fn model_compile_shared_handle(handle: u32, options_json: &str) -> Result<Vec<u8>, JsValue> {
    let opts: CompileOptionsJs = if options_json.trim().is_empty() {
        CompileOptionsJs::default()
    } else {
        serde_json::from_str(options_json).map_err(err_to_js)?
    };
    let guard = SHARED_FONT_SLOTS[slot_index(handle)].load();
    let Some(shared_font) = guard.as_deref() else {
        return Err(JsValue::from_str(&format!(
            "No shared font published for handle {handle}"
        )));
    };
    let mut font = (*shared_font).clone();
    if let Some(ref subset) = opts.subset_glyphs {
        let mut keep: std::collections::HashSet<SmolStr> =
            subset.iter().map(SmolStr::new).collect();
        keep.insert(SmolStr::new(".notdef"));
        let mut stack: Vec<SmolStr> = keep.iter().cloned().collect();
        while let Some(name) = stack.pop() {
            if let Some(g) = font.glyphs.get(&name) {
                for l in &g.layers {
                    if l.is_background {
                        continue;
                    }
                    for s in &l.shapes {
                        if let babelfont::Shape::Component(c) = s {
                            if keep.insert(c.reference.clone()) {
                                stack.push(c.reference.clone());
                            }
                        }
                    }
                }
            }
        }
        font.glyphs.0.retain(|g| keep.contains(&g.name));
    }
    let req = CompileRequest {
        subset_glyphs: opts.subset_glyphs,
        skip_features: opts.skip_features,
        produce_varc_table: opts.produce_varc_table,
        feature_overlay: opts.feature_overlay,
    };
    compile_materialized_font(font, &req).map_err(err_to_js)
}

/// Compile a font handle directly on the current thread (used for speculative
/// `font.copy()` compiles in Pyodide/AI trials or single-threaded fallback).
#[wasm_bindgen]
pub fn model_compile_handle(handle: u32, options_json: &str) -> Result<Vec<u8>, JsValue> {
    let opts: CompileOptionsJs = if options_json.trim().is_empty() {
        CompileOptionsJs::default()
    } else {
        serde_json::from_str(options_json).map_err(err_to_js)?
    };
    let req = CompileRequest {
        subset_glyphs: opts.subset_glyphs,
        skip_features: opts.skip_features,
        produce_varc_table: opts.produce_varc_table,
        feature_overlay: opts.feature_overlay,
    };
    ARENA.with(|cell| {
        let arena = cell.borrow();
        compile_font_handle(&arena, FontHandle(handle), &req).map_err(err_to_js)
    })
}

// ============================================================================
// Lossless CoW RustDocStore WASM bridge (eliminates JS `_data` & `_fontJson`)
// ============================================================================

fn parse_path_segs(path_json: &str) -> Result<Vec<PathSeg>, JsValue> {
    if path_json.is_empty() || path_json == "[]" {
        return Ok(Vec::new());
    }
    serde_json::from_str(path_json).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn doc_open_json(json: &str) -> Result<u32, JsValue> {
    DOC_STORE.with(|cell| cell.borrow_mut().open_json(json).map_err(err_to_js))
}

/// Open a `RustDoc` on the main thread directly from `SHARED_ACTIVE_FONT`
/// (populated by `fontc-worker` during `open_source_font_sparse` / `open_source_font`),
/// sharing every `Arc<babelfont::Glyph>` pointer zero-copy!
#[wasm_bindgen]
pub fn doc_open_from_shared_active_font(
    meta_json: &str,
    glyph_ids_json: &str,
) -> Result<u32, JsValue> {
    let guard = SHARED_ACTIVE_FONT.load();
    let Some(shared) = guard.as_deref() else {
        return Err(JsValue::from_str("SHARED_ACTIVE_FONT is empty"));
    };
    let meta_val: serde_json::Value = serde_json::from_str(meta_json).map_err(err_to_js)?;
    let mut meta = match meta_val {
        serde_json::Value::Object(m) => m,
        _ => return Err(JsValue::from_str("meta_json must be a JSON object")),
    };
    meta.remove("glyphs");
    let glyph_ids: Option<HashMap<String, String>> = if glyph_ids_json.is_empty()
        || glyph_ids_json == "{}"
        || glyph_ids_json == "null"
    {
        None
    } else {
        Some(serde_json::from_str(glyph_ids_json).map_err(err_to_js)?)
    };
    let doc = RustDoc::from_shared_unified(meta, shared, glyph_ids.as_ref());
    DOC_STORE.with(|cell| Ok(cell.borrow_mut().insert_doc(doc)))
}

/// Publish `DOC_STORE[handle]`'s current `Arc<babelfont::Glyph>` pointers and
/// cached header `Arc` to `SHARED_ACTIVE_FONT` lock-free (~2 µs on glyph edits).
/// When `merge_into_existing` is true (sparse local open where `SHARED_ACTIVE_FONT`
/// still holds unhydrated glyphs), patches `DOC_STORE`'s glyphs into the existing
/// `SHARED_ACTIVE_FONT` without dropping unhydrated glyphs.
#[wasm_bindgen]
pub fn doc_publish_shared_active_font(
    handle: u32,
    merge_into_existing: bool,
) -> Result<f64, JsValue> {
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return Ok(0.0);
        };
        let mut next = doc.to_shared_unified().map_err(err_to_js)?;
        if merge_into_existing {
            if let Some(prev) = SHARED_ACTIVE_FONT.load().as_deref() {
                if prev.glyphs.len() > next.glyphs.len() {
                    let mut merged_glyphs = prev.glyphs.clone();
                    let mut merged_index = prev.glyph_index.clone();
                    for g_arc in &next.glyphs {
                        if let Some(&idx) = merged_index.get(g_arc.name.as_str()) {
                            merged_glyphs[idx] = Arc::clone(g_arc);
                        } else {
                            let idx = merged_glyphs.len();
                            merged_index.insert(g_arc.name.clone(), idx);
                            merged_glyphs.push(Arc::clone(g_arc));
                        }
                    }
                    next.glyphs = merged_glyphs;
                    next.glyph_index = merged_index;
                }
            }
        }
        let rev = next.revision as f64;
        SHARED_ACTIVE_FONT.store(Some(Arc::new(next)));
        Ok(rev)
    })
}

/// O(1) incremental publish for glyph-only edits (`!meta_changed`): clones only
/// the `Vec<Arc<Glyph>>` pointer array (~8 KB) of `SHARED_ACTIVE_FONT` and swaps
/// in the updated `Arc<babelfont::Glyph>` pointers for `changed_glyphs_json`.
/// Falls back to full `doc_publish_shared_active_font` if `SHARED_ACTIVE_FONT`
/// is empty or any changed glyph is missing/untyped.
#[wasm_bindgen]
pub fn doc_publish_shared_active_font_delta(
    handle: u32,
    changed_glyphs_json: &str,
    merge_into_existing: bool,
) -> Result<f64, JsValue> {
    let changed: Vec<String> = if changed_glyphs_json.is_empty() || changed_glyphs_json == "[]" {
        Vec::new()
    } else {
        serde_json::from_str(changed_glyphs_json).map_err(err_to_js)?
    };
    if changed.is_empty() {
        return doc_publish_shared_active_font(handle, merge_into_existing);
    }
    let prev_guard = SHARED_ACTIVE_FONT.load();
    let Some(prev) = prev_guard.as_deref() else {
        return doc_publish_shared_active_font(handle, merge_into_existing);
    };
    let mut updated_arcs: Vec<Arc<babelfont::Glyph>> = Vec::with_capacity(changed.len());
    let mut doc_rev = 0u64;
    let mut all_found = true;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            all_found = false;
            return;
        };
        doc_rev = doc.revision;
        for name in &changed {
            if let Some(&idx) = doc.glyph_index.get(name.as_str()) {
                if let Some(g_arc) = doc.glyphs[idx].to_babelfont_glyph_arc() {
                    updated_arcs.push(g_arc);
                    continue;
                }
            }
            all_found = false;
            break;
        }
    });
    if !all_found {
        return doc_publish_shared_active_font(handle, merge_into_existing);
    }
    let mut next = prev.clone();
    for g_arc in updated_arcs {
        if let Some(&idx) = next.glyph_index.get(g_arc.name.as_str()) {
            next.glyphs[idx] = g_arc;
        } else {
            let idx = next.glyphs.len();
            next.glyph_index.insert(g_arc.name.clone(), idx);
            next.glyph_universe.push(g_arc.name.clone());
            next.glyphs.push(g_arc);
        }
    }
    next.revision = doc_rev.max(next.revision + 1);
    let rev = next.revision as f64;
    SHARED_ACTIVE_FONT.store(Some(Arc::new(next)));
    Ok(rev)
}

/// Runtime memory diagnostic proving 1-copy unification: reports glyph counts,
/// exact `Arc::ptr_eq` pointer overlap between `DOC_STORE` and `SHARED_ACTIVE_FONT`,
/// and whether worker `FONT_CACHE` / `Y_DOC` / `DORMANT_GLYPH_STATES` are empty.
#[wasm_bindgen]
pub fn doc_memory_diagnostics(handle: u32) -> Result<String, JsValue> {
    let shared_guard = SHARED_ACTIVE_FONT.load();
    let (doc_glyphs, doc_typed, doc_raw, shared_overlap) = DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return (0usize, 0usize, 0usize, 0usize);
        };
        let typed = doc.typed_glyph_count();
        let raw = doc.glyphs.len().saturating_sub(typed);
        let overlap = if let Some(shared) = shared_guard.as_deref() {
            doc.glyphs
                .iter()
                .filter(|slot| {
                    if let Some(arc) = slot.as_typed_arc() {
                        shared
                            .get_glyph_arc(arc.name.as_str())
                            .is_some_and(|s_arc| Arc::ptr_eq(arc, s_arc))
                    } else {
                        false
                    }
                })
                .count()
        } else {
            0
        };
        (doc.glyphs.len(), typed, raw, overlap)
    });
    let shared_glyphs = shared_guard.as_deref().map(|s| s.glyphs.len()).unwrap_or(0);
    let worker_stats = crate::worker_memory_cache_stats();
    let payload = serde_json::json!({
        "unifiedMode": SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed),
        "docGlyphCount": doc_glyphs,
        "docTypedGlyphCount": doc_typed,
        "docRawGlyphCount": doc_raw,
        "sharedActiveFontGlyphCount": shared_glyphs,
        "sharedPointerOverlapCount": shared_overlap,
        "workerFontCachePresent": worker_stats.font_cache_present,
        "workerYdocPresent": worker_stats.ydoc_present,
        "workerLiveGlyphDocCount": worker_stats.live_glyph_doc_count,
        "workerDormantShardCount": worker_stats.dormant_shard_count,
    });
    serde_json::to_string(&payload).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn doc_copy(handle: u32) -> Result<u32, JsValue> {
    DOC_STORE.with(|cell| cell.borrow_mut().copy_doc(handle).map_err(err_to_js))
}

#[wasm_bindgen]
pub fn doc_close(handle: u32) -> bool {
    SHARED_FONT_SLOTS[slot_index(handle)].store(None);
    DOC_STORE.with(|cell| cell.borrow_mut().close_doc(handle))
}

#[wasm_bindgen]
pub fn doc_to_json(handle: u32) -> Result<String, JsValue> {
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let doc = store
            .get(handle)
            .ok_or_else(|| JsValue::from_str(&format!("DocHandle {handle} not found")))?;
        doc.to_json_string().map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn doc_revision(handle: u32) -> f64 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.revision as f64)
            .unwrap_or(0.0)
    })
}

#[wasm_bindgen]
pub fn doc_get_path_json(handle: u32, path_json: &str) -> Result<String, JsValue> {
    let segs = parse_path_segs(path_json)?;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return Ok(String::new());
        };
        if segs.is_empty() {
            return doc.to_json_string().map_err(err_to_js);
        }
        if segs.len() == 1 {
            if let PathSeg::Key(k) = &segs[0] {
                if k == "glyphs" {
                    return serde_json::to_string(&doc.glyphs).map_err(err_to_js);
                }
            }
        }
        match doc.get_path(&segs) {
            Some(v) => serde_json::to_string(v.as_ref()).map_err(err_to_js),
            None => Ok(String::new()),
        }
    })
}

#[wasm_bindgen]
pub fn doc_set_path_json(handle: u32, path_json: &str, value_json: &str) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let val: serde_json::Value = serde_json::from_str(value_json).map_err(err_to_js)?;
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return Ok(false);
        };
        Ok(doc.set_path(&segs, val))
    })
}

#[wasm_bindgen]
pub fn doc_delete_path(handle: u32, path_json: &str) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return Ok(false);
        };
        Ok(doc.delete_path(&segs))
    })
}

#[wasm_bindgen]
pub fn doc_has_path(handle: u32, path_json: &str) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return Ok(false);
        };
        if segs.is_empty() {
            return Ok(true);
        }
        if segs.len() == 1 {
            if let PathSeg::Key(k) = &segs[0] {
                if k == "glyphs" {
                    return Ok(true);
                }
            }
        }
        Ok(doc.get_path(&segs).is_some())
    })
}

#[wasm_bindgen]
pub fn doc_object_keys_json(handle: u32, path_json: &str) -> Result<String, JsValue> {
    let segs = parse_path_segs(path_json)?;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return Ok("[]".to_string());
        };
        if segs.is_empty() {
            let mut keys: Vec<&str> = doc.meta.keys().map(|k| k.as_str()).collect();
            keys.push("glyphs");
            return serde_json::to_string(&keys).map_err(err_to_js);
        }
        match doc.get_path(&segs) {
            Some(v) => match v.as_object() {
                Some(obj) => {
                    let keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
                    serde_json::to_string(&keys).map_err(err_to_js)
                }
                None => Ok("[]".to_string()),
            },
            None => Ok("[]".to_string()),
        }
    })
}

#[wasm_bindgen]
pub fn doc_array_len(handle: u32, path_json: &str) -> Result<i32, JsValue> {
    let segs = parse_path_segs(path_json)?;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return Ok(-1);
        };
        Ok(doc.array_len(&segs))
    })
}

#[wasm_bindgen]
pub fn doc_array_push_json(handle: u32, path_json: &str, value_json: &str) -> Result<i32, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let val: serde_json::Value = serde_json::from_str(value_json).map_err(err_to_js)?;
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return Ok(-1);
        };
        Ok(doc.array_push(&segs, val))
    })
}

#[wasm_bindgen]
pub fn doc_array_splice_json(
    handle: u32,
    path_json: &str,
    start: usize,
    delete_count: usize,
    items_json: &str,
) -> Result<String, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let items: Vec<serde_json::Value> = if items_json.is_empty() || items_json == "[]" {
        Vec::new()
    } else {
        serde_json::from_str(items_json).map_err(err_to_js)?
    };
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return Ok("[]".to_string());
        };
        match doc.array_splice(&segs, start, delete_count, items) {
            Some(removed) => serde_json::to_string(&removed).map_err(err_to_js),
            None => Ok("[]".to_string()),
        }
    })
}

#[wasm_bindgen]
pub fn doc_value_kind(handle: u32, path_json: &str) -> Result<u8, JsValue> {
    let segs = parse_path_segs(path_json)?;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return Ok(0);
        };
        Ok(doc.get_path_kind(&segs))
    })
}

#[wasm_bindgen]
pub fn doc_get_str(handle: u32, path_json: &str) -> Result<JsValue, JsValue> {
    let segs = parse_path_segs(path_json)?;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return Ok(JsValue::UNDEFINED);
        };
        match doc.get_path_str(&segs) {
            Some(s) => Ok(JsValue::from_str(&s)),
            None => Ok(JsValue::UNDEFINED),
        }
    })
}

#[wasm_bindgen]
pub fn doc_get_f64(handle: u32, path_json: &str) -> Result<f64, JsValue> {
    let segs = parse_path_segs(path_json)?;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return Ok(f64::NAN);
        };
        Ok(doc.get_path_f64(&segs))
    })
}

#[wasm_bindgen]
pub fn doc_set_f64(handle: u32, path_json: &str, value: f64) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    if !value.is_finite() {
        return Ok(false);
    }
    let num = if value.fract() == 0.0 && value >= (i64::MIN as f64) && value <= (i64::MAX as f64) {
        serde_json::Number::from(value as i64)
    } else {
        let Some(n) = serde_json::Number::from_f64(value) else {
            return Ok(false);
        };
        n
    };
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return Ok(false);
        };
        Ok(doc.set_path(&segs, serde_json::Value::Number(num)))
    })
}

#[wasm_bindgen]
pub fn doc_glyph_count(handle: u32) -> u32 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.glyphs.len() as u32)
            .unwrap_or(0)
    })
}

#[wasm_bindgen]
pub fn doc_glyph_index_by_name(handle: u32, name: &str) -> i32 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .and_then(|d| d.glyph_index.get(name).copied())
            .map(|i| i as i32)
            .unwrap_or(-1)
    })
}

#[wasm_bindgen]
pub fn doc_glyph_names_json(handle: u32) -> Result<String, JsValue> {
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return Ok("[]".to_string());
        };
        let names: Vec<&str> = doc.glyphs.iter().filter_map(|g| g.name()).collect();
        serde_json::to_string(&names).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn doc_drawing_count(handle: u32, glyph_idx: usize) -> i32 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.drawing_count(glyph_idx))
            .unwrap_or(-1)
    })
}

#[wasm_bindgen]
pub fn doc_drawing_get_width(handle: u32, glyph_idx: usize, layer_idx: usize) -> f64 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.drawing_get_width(glyph_idx, layer_idx))
            .unwrap_or(f64::NAN)
    })
}

#[wasm_bindgen]
pub fn doc_drawing_set_width(handle: u32, glyph_idx: usize, layer_idx: usize, width: f64) -> bool {
    DOC_STORE.with(|cell| {
        cell.borrow_mut()
            .get_mut(handle)
            .map(|d| d.drawing_set_width(glyph_idx, layer_idx, width))
            .unwrap_or(false)
    })
}

#[wasm_bindgen]
pub fn doc_shape_count(handle: u32, glyph_idx: usize, layer_idx: usize) -> i32 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.shape_count(glyph_idx, layer_idx))
            .unwrap_or(-1)
    })
}

#[wasm_bindgen]
pub fn doc_shape_is_path(handle: u32, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> bool {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.shape_is_path(glyph_idx, layer_idx, shape_idx))
            .unwrap_or(false)
    })
}

#[wasm_bindgen]
pub fn doc_node_count(handle: u32, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> i32 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.node_count(glyph_idx, layer_idx, shape_idx))
            .unwrap_or(-1)
    })
}

#[wasm_bindgen]
pub fn doc_node_get_x(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    node_idx: usize,
) -> f64 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.node_get_coord(glyph_idx, layer_idx, shape_idx, node_idx, "x"))
            .unwrap_or(f64::NAN)
    })
}

#[wasm_bindgen]
pub fn doc_node_get_y(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    node_idx: usize,
) -> f64 {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.node_get_coord(glyph_idx, layer_idx, shape_idx, node_idx, "y"))
            .unwrap_or(f64::NAN)
    })
}

#[wasm_bindgen]
pub fn doc_node_set_xy(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    node_idx: usize,
    x: f64,
    y: f64,
) -> bool {
    DOC_STORE.with(|cell| {
        cell.borrow_mut()
            .get_mut(handle)
            .map(|d| d.node_set_xy(glyph_idx, layer_idx, shape_idx, node_idx, x, y))
            .unwrap_or(false)
    })
}

#[wasm_bindgen]
pub fn doc_get_drawing_render_buffer(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
) -> Vec<f64> {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.drawing_render_buffer(glyph_idx, layer_idx))
            .unwrap_or_else(|| vec![0.0])
    })
}

#[wasm_bindgen]
pub fn doc_glyph_drawing_indices(handle: u32, glyph_idx: usize) -> Vec<i32> {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.glyph_drawing_indices(glyph_idx))
            .unwrap_or_else(|| vec![-1])
    })
}

#[wasm_bindgen]
pub fn doc_drawing_path_indices(handle: u32, glyph_idx: usize, layer_idx: usize) -> Vec<i32> {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.drawing_path_indices(glyph_idx, layer_idx))
            .unwrap_or_default()
    })
}

#[wasm_bindgen]
pub fn doc_drawing_bounds(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    include_anchors: bool,
) -> Vec<f64> {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .map(|d| d.drawing_bounds(glyph_idx, layer_idx, include_anchors))
            .unwrap_or_default()
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HydrateGlyphItemJs {
    glyph_id: String,
    #[allow(dead_code)]
    glyph_name: String,
    glyph_json: serde_json::Value,
}

/// Batch-hydrate local sparse glyphs directly in Rust:
/// 1. Encodes each glyph into a Counterpunch-compliant Yjs v1 shard via `yrs`
///    (stamping stable node/shape/anchor/guide IDs in place).
/// 2. Upserts each hydrated glyph directly into `DOC_STORE[handle]` in O(1)
///    (zero JS `_patchGlyphFromYDoc` round-trips, zero JS `Y.Doc` allocations).
/// 3. Returns packed `[count: u32 LE, (idLen: u32 LE, idUtf8, bytesLen: u32 LE, bytes)...]`.
#[wasm_bindgen]
pub fn ydoc_hydrate_local_glyphs_batch(
    handle: u32,
    items_json: &str,
    client_id_base: f64,
) -> Result<Vec<u8>, JsValue> {
    let mut items: Vec<HydrateGlyphItemJs> =
        serde_json::from_str(items_json).map_err(err_to_js)?;
    let base_cid = (client_id_base.max(1.0) as u64) & 0x7fff_ffff;
    let mut out = Vec::with_capacity(items.len() * 512 + 4);
    out.extend_from_slice(&(items.len() as u32).to_le_bytes());

    let mut encoded_glyphs: Vec<(String, serde_json::Value, Vec<u8>)> =
        Vec::with_capacity(items.len());
    for (idx, item) in items.iter_mut().enumerate() {
        if let Some(obj) = item.glyph_json.as_object_mut() {
            obj.insert(
                "id".to_string(),
                serde_json::Value::String(item.glyph_id.clone()),
            );
        }
        let cid = ((base_cid.wrapping_add(idx as u64)) & 0x7fff_ffff).max(1);
        let bytes = counterpunch_core::ydoc::encode_glyph_json_to_ydoc_v1(
            &mut item.glyph_json,
            cid,
        )
        .map_err(err_to_js)?;
        encoded_glyphs.push((
            item.glyph_id.clone(),
            std::mem::take(&mut item.glyph_json),
            bytes,
        ));
    }

    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        if let Some(doc) = store.get_mut(handle) {
            for (_, glyph_val, _) in &mut encoded_glyphs {
                doc.upsert_glyph(std::mem::take(glyph_val));
            }
            doc.align_glyphs_to_glyph_order();
        }
    });

    for (gid, _, bytes) in encoded_glyphs {
        let id_bytes = gid.as_bytes();
        out.extend_from_slice(&(id_bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(id_bytes);
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(&bytes);
    }

    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HydrateGlyphPairJs {
    glyph_id: String,
    glyph_name: String,
}

fn sanitize_empty_ref_components(glyph_val: &mut serde_json::Value) {
    let Some(layers) = glyph_val
        .get_mut("layers")
        .and_then(serde_json::Value::as_array_mut)
    else {
        return;
    };
    for layer in layers {
        if let Some(shapes) = layer
            .get_mut("shapes")
            .and_then(serde_json::Value::as_array_mut)
        {
            shapes.retain(|shape| {
                let comp = shape.get("Component").or_else(|| {
                    if shape.get("reference").is_some() {
                        Some(shape)
                    } else {
                        None
                    }
                });
                if let Some(c) = comp {
                    c.get("reference")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|r| !r.is_empty())
                } else {
                    true
                }
            });
        }
    }
}

/// Lock-free shared-memory hydration: reads requested glyphs directly from the
/// worker's `SHARED_WORKER_FONT` (`ArcSwapOption<babelfont::Font>`) on the main
/// thread, encodes each to Counterpunch Yjs v1 shard bytes via `yrs`, upserts
/// into `DOC_STORE[handle]`, and returns packed `{ glyphId, bytes }`.
/// Returns an empty `Vec` if `SHARED_WORKER_FONT` is not populated.
#[wasm_bindgen]
pub fn ydoc_hydrate_local_glyphs_from_shared_worker(
    handle: u32,
    pairs_json: &str,
    client_id_base: f64,
) -> Result<Vec<u8>, JsValue> {
    let pairs: Vec<HydrateGlyphPairJs> =
        serde_json::from_str(pairs_json).map_err(err_to_js)?;
    if pairs.is_empty() {
        return Ok(Vec::new());
    }

    let unified_guard = SHARED_ACTIVE_FONT.load();
    let legacy_guard = if unified_guard.is_none() {
        Some(SHARED_WORKER_FONT.load())
    } else {
        None
    };

    if unified_guard.is_none()
        && legacy_guard
            .as_ref()
            .and_then(|g| g.as_deref())
            .is_none()
    {
        return Ok(Vec::new());
    }

    let legacy_map: Option<HashMap<&str, &babelfont::Glyph>> = legacy_guard
        .as_ref()
        .and_then(|g| g.as_deref())
        .map(|f| f.glyphs.iter().map(|g| (g.name.as_str(), g)).collect());

    let base_cid = (client_id_base.max(1.0) as u64) & 0x7fff_ffff;
    let mut encoded_glyphs: Vec<(String, serde_json::Value, Vec<u8>)> =
        Vec::with_capacity(pairs.len());

    for (idx, pair) in pairs.iter().enumerate() {
        let glyph_opt: Option<&babelfont::Glyph> = if let Some(u) = unified_guard.as_deref() {
            u.get_glyph(pair.glyph_name.as_str())
        } else if let Some(ref m) = legacy_map {
            m.get(pair.glyph_name.as_str()).copied()
        } else {
            None
        };
        let Some(glyph) = glyph_opt else {
            continue;
        };
        let mut glyph_val = serde_json::to_value(glyph).map_err(err_to_js)?;
        sanitize_empty_ref_components(&mut glyph_val);
        if let Some(obj) = glyph_val.as_object_mut() {
            obj.insert(
                "id".to_string(),
                serde_json::Value::String(pair.glyph_id.clone()),
            );
            if let Some(layers) = obj
                .get_mut("layers")
                .and_then(serde_json::Value::as_array_mut)
            {
                for layer in layers {
                    if let Some(lo) = layer.as_object_mut() {
                        lo.entry("shapes".to_string())
                            .or_insert_with(|| serde_json::Value::Array(Vec::new()));
                    }
                }
            }
        }
        let cid = ((base_cid.wrapping_add(idx as u64)) & 0x7fff_ffff).max(1);
        let bytes =
            counterpunch_core::ydoc::encode_glyph_json_to_ydoc_v1(&mut glyph_val, cid)
                .map_err(err_to_js)?;
        encoded_glyphs.push((pair.glyph_id.clone(), glyph_val, bytes));
    }

    let mut updated_arcs: Vec<Arc<babelfont::Glyph>> = Vec::new();
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        if let Some(doc) = store.get_mut(handle) {
            for (_, glyph_val, _) in &mut encoded_glyphs {
                let g_name = glyph_val
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string);
                doc.upsert_glyph(std::mem::take(glyph_val));
                if let Some(name) = g_name {
                    if let Some(&idx) = doc.glyph_index.get(name.as_str()) {
                        if let Some(arc) = doc.glyphs[idx].as_typed_arc() {
                            updated_arcs.push(Arc::clone(arc));
                        }
                    }
                }
            }
            doc.align_glyphs_to_glyph_order();
        }
    });

    // Keep SHARED_ACTIVE_FONT pointing at the exact same ID-stamped Arc<babelfont::Glyph>
    // instances as DOC_STORE without dropping any still-unhydrated glyphs.
    if !updated_arcs.is_empty() {
        if let Some(prev) = unified_guard.as_deref() {
            let mut next = prev.clone();
            for g_arc in updated_arcs {
                if let Some(&idx) = next.glyph_index.get(g_arc.name.as_str()) {
                    next.glyphs[idx] = g_arc;
                } else {
                    let idx = next.glyphs.len();
                    next.glyph_index.insert(g_arc.name.clone(), idx);
                    next.glyphs.push(g_arc);
                }
            }
            next.revision += 1;
            SHARED_ACTIVE_FONT.store(Some(Arc::new(next)));
        }
    }

    let mut out = Vec::with_capacity(encoded_glyphs.len() * 512 + 4);
    out.extend_from_slice(&(encoded_glyphs.len() as u32).to_le_bytes());
    for (gid, _, bytes) in encoded_glyphs {
        let id_bytes = gid.as_bytes();
        out.extend_from_slice(&(id_bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(id_bytes);
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(&bytes);
    }

    Ok(out)
}

#[wasm_bindgen]
pub fn doc_publish_shared(handle: u32) -> Result<(), JsValue> {
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let doc = store
            .get(handle)
            .ok_or_else(|| JsValue::from_str(&format!("DocHandle {handle} not found")))?;
        let font = doc.materialize_babelfont().map_err(err_to_js)?;
        SHARED_FONT_SLOTS[slot_index(handle)].store(Some(Arc::new(font)));
        Ok(())
    })
}

#[wasm_bindgen]
pub fn doc_compile(handle: u32, options_json: &str) -> Result<Vec<u8>, JsValue> {
    let opts: CompileOptionsJs = if options_json.trim().is_empty() {
        CompileOptionsJs::default()
    } else {
        serde_json::from_str(options_json).map_err(err_to_js)?
    };
    let font = DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let doc = store
            .get(handle)
            .ok_or_else(|| JsValue::from_str(&format!("DocHandle {handle} not found")))?;
        doc.materialize_babelfont().map_err(err_to_js)
    })?;
    let req = CompileRequest {
        subset_glyphs: opts.subset_glyphs,
        skip_features: opts.skip_features,
        produce_varc_table: opts.produce_varc_table,
        feature_overlay: opts.feature_overlay,
    };
    compile_materialized_font(font, &req).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn doc_shape(
    handle: u32,
    text: &str,
    location_json: &str,
    features_json: &str,
) -> Result<String, JsValue> {
    let ttf_bytes = doc_compile(handle, "{}")?;
    let loc_map: HashMap<String, f32> = if location_json.trim().is_empty() {
        HashMap::new()
    } else {
        serde_json::from_str(location_json).map_err(err_to_js)?
    };
    let features: Vec<String> = if features_json.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(features_json).map_err(err_to_js)?
    };
    let loc_pairs: Vec<(&str, f32)> = loc_map.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let feat_refs: Vec<&str> = features.iter().map(|s| s.as_str()).collect();
    let shaped = shape_ttf_bytes(&ttf_bytes, text, &loc_pairs, &feat_refs).map_err(err_to_js)?;
    serde_json::to_string(&shaped).map_err(err_to_js)
}

/// Serialize a `FontHandle` back to Babelfont JSON.
#[wasm_bindgen]
pub fn model_to_json(handle: u32) -> Result<String, JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        arena.to_json_string(FontHandle(handle)).map_err(err_to_js)
    })
}

/// Drain pending `ChangeOp` records emitted by mutations on `handle` as JSON.
#[wasm_bindgen]
pub fn model_take_change_ops_json(handle: u32) -> Result<String, JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        let ops = arena.drain_changes(FontHandle(handle)).map_err(err_to_js)?;
        serde_json::to_string(&ops).map_err(err_to_js)
    })
}

/// Merge a speculative `source_handle` delta into `target_handle` as one atomic batch.
#[wasm_bindgen]
pub fn model_apply_delta(target_handle: u32, source_handle: u32) -> Result<String, JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        let report = arena
            .apply_delta(FontHandle(target_handle), FontHandle(source_handle))
            .map_err(err_to_js)?;
        publish_handle_locked(&arena, FontHandle(target_handle))?;
        let summary = serde_json::json!({
            "modifiedGlyphs": report.modified_glyphs.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            "deletedGlyphs": report.deleted_glyphs.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            "glyphOrderDirty": report.glyph_order_dirty,
            "stationsDirty": report.stations_dirty,
            "axesDirty": report.axes_dirty,
            "featuresDirty": report.features_dirty,
        });
        Ok(summary.to_string())
    })
}

// ============================================================================
// Model read & write operations
// ============================================================================

#[wasm_bindgen]
pub fn model_get_glyph_names(handle: u32) -> Result<String, JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        let layer = arena.layer(FontHandle(handle)).map_err(err_to_js)?;
        let names: Vec<String> = layer.glyph_order().iter().map(|s| s.to_string()).collect();
        serde_json::to_string(&names).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_get_glyph_json(handle: u32, glyph_name: &str) -> Result<String, JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        let layer = arena.layer(FontHandle(handle)).map_err(err_to_js)?;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| JsValue::from_str(&format!("Glyph not found: {glyph_name}")))?;
        serde_json::to_string(glyph).map_err(err_to_js)
    })
}

/// Fast summary of top-level font metadata (without serializing glyphs).
#[wasm_bindgen]
pub fn model_get_font_meta_json(handle: u32) -> Result<String, JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        let layer = arena.layer(FontHandle(handle)).map_err(err_to_js)?;
        let base = layer.root_base();
        let summary = serde_json::json!({
            "upm": base.upm,
            "version": base.version,
            "note": base.note,
            "names": layer.names(),
            "axes": layer.axes(),
            "stations": layer.stations(),
            "instances": layer.instances(),
            "features": layer.features(),
            "glyphCount": layer.glyph_order().len(),
        });
        Ok(summary.to_string())
    })
}

/// Pack a drawing's contours/nodes into a flat `Float64Array` for zero-allocation
/// 60fps canvas rendering:
/// `[pathCount, (closed, nodeCount, (x, y, typeCode, smooth)...), ...]`
/// `typeCode`: 0 = Move, 1 = Line, 2 = OffCurve, 3 = Curve, 4 = QCurve.
#[wasm_bindgen]
pub fn model_get_drawing_render_buffer(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
) -> Result<Vec<f64>, JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        let layer = arena.layer(FontHandle(handle)).map_err(err_to_js)?;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| JsValue::from_str(&format!("Glyph not found: {glyph_name}")))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| JsValue::from_str(&format!("Drawing not found: {drawing_id}")))?;

        let mut out = Vec::with_capacity(64);
        let path_count = drawing
            .shapes
            .iter()
            .filter(|s| matches!(s, babelfont::Shape::Path(_)))
            .count();
        out.push(path_count as f64);
        for shape in &drawing.shapes {
            if let babelfont::Shape::Path(p) = shape {
                out.push(if p.closed { 1.0 } else { 0.0 });
                out.push(p.nodes.len() as f64);
                for n in &p.nodes {
                    out.push(n.x);
                    out.push(n.y);
                    let tc = match n.nodetype {
                        babelfont::NodeType::Move => 0.0,
                        babelfont::NodeType::Line => 1.0,
                        babelfont::NodeType::OffCurve => 2.0,
                        babelfont::NodeType::Curve => 3.0,
                        babelfont::NodeType::QCurve => 4.0,
                        _ => 3.0,
                    };
                    out.push(tc);
                    out.push(if n.smooth { 1.0 } else { 0.0 });
                }
            }
        }
        Ok(out)
    })
}

#[wasm_bindgen]
pub fn model_set_node_position(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    node_index: usize,
    x: f64,
    y: f64,
) -> Result<(), JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .set_node_position(
                FontHandle(handle),
                glyph_name,
                drawing_id,
                shape_index,
                node_index,
                x,
                y,
            )
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_insert_node(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    node_index: usize,
    x: f64,
    y: f64,
    nodetype: &str,
    smooth: bool,
) -> Result<String, JsValue> {
    let nt = match nodetype {
        "Move" => babelfont::NodeType::Move,
        "Line" => babelfont::NodeType::Line,
        "OffCurve" => babelfont::NodeType::OffCurve,
        "QCurve" => babelfont::NodeType::QCurve,
        _ => babelfont::NodeType::Curve,
    };
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .insert_node(
                FontHandle(handle),
                glyph_name,
                drawing_id,
                shape_index,
                node_index,
                x,
                y,
                nt,
                smooth,
            )
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_remove_node(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    node_index: usize,
) -> Result<(), JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .remove_node(
                FontHandle(handle),
                glyph_name,
                drawing_id,
                shape_index,
                node_index,
            )
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_set_drawing_width(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    width: f64,
) -> Result<(), JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .set_drawing_width(FontHandle(handle), glyph_name, drawing_id, width)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_set_drawing_lsb(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    lsb: f64,
) -> Result<(), JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .set_drawing_lsb(FontHandle(handle), glyph_name, drawing_id, lsb)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_set_drawing_rsb(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    rsb: f64,
) -> Result<(), JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .set_drawing_rsb(FontHandle(handle), glyph_name, drawing_id, rsb)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_get_drawing_lsb(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
) -> Result<f64, JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        arena
            .drawing_lsb(FontHandle(handle), glyph_name, drawing_id)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_get_drawing_rsb(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
) -> Result<f64, JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        arena
            .drawing_rsb(FontHandle(handle), glyph_name, drawing_id)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_add_anchor(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    name: &str,
    x: f64,
    y: f64,
) -> Result<String, JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .add_anchor(
                FontHandle(handle),
                glyph_name,
                drawing_id,
                x,
                y,
                name.to_string(),
            )
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_update_anchor(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    anchor_index: usize,
    name: JsValue,
    x: JsValue,
    y: JsValue,
) -> Result<(), JsValue> {
    let name_opt = name.as_string();
    let x_opt = x.as_f64();
    let y_opt = y.as_f64();
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .update_anchor(
                FontHandle(handle),
                glyph_name,
                drawing_id,
                anchor_index,
                x_opt,
                y_opt,
                name_opt,
            )
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_remove_anchor(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    anchor_index: usize,
) -> Result<(), JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .remove_anchor(FontHandle(handle), glyph_name, drawing_id, anchor_index)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_set_kerning_pair(
    handle: u32,
    station_id: &str,
    pair_key: &str,
    value: JsValue,
) -> Result<(), JsValue> {
    let val = if value.is_null() || value.is_undefined() {
        None
    } else {
        Some(
            value
                .as_f64()
                .ok_or_else(|| JsValue::from_str("Kerning value must be a number or null"))?
                as i16,
        )
    };
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .set_kerning_pair(FontHandle(handle), station_id, pair_key, val)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_get_plugin_setting(
    handle: u32,
    plugin_id: &str,
    setting_id: &str,
) -> Result<String, JsValue> {
    ARENA.with(|cell| {
        let arena = cell.borrow();
        let val = arena
            .get_plugin_setting(FontHandle(handle), plugin_id, setting_id)
            .map_err(err_to_js)?;
        serde_json::to_string(&val).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_set_plugin_setting(
    handle: u32,
    plugin_id: &str,
    setting_id: &str,
    value_json: &str,
) -> Result<(), JsValue> {
    let val: serde_json::Value = serde_json::from_str(value_json).map_err(err_to_js)?;
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .set_plugin_setting(FontHandle(handle), plugin_id, setting_id, val)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn model_shape_font(
    handle: u32,
    text: &str,
    location_json: &str,
    features_json: &str,
) -> Result<String, JsValue> {
    let loc_map: HashMap<String, f32> = if location_json.trim().is_empty() {
        HashMap::new()
    } else {
        serde_json::from_str(location_json).map_err(err_to_js)?
    };
    let features: Vec<String> = if features_json.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(features_json).map_err(err_to_js)?
    };
    let ttf = ARENA.with(|cell| {
        let arena = cell.borrow();
        compile_font_handle(&arena, FontHandle(handle), &CompileRequest::default())
            .map_err(err_to_js)
    })?;
    let vars: Vec<(&str, f32)> = loc_map.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let feat_refs: Vec<&str> = features.iter().map(|s| s.as_str()).collect();
    let shaped = shape_ttf_bytes(&ttf, text, &vars, &feat_refs).map_err(err_to_js)?;
    serde_json::to_string(&shaped).map_err(err_to_js)
}

// ============================================================================
// Pure-Rust `harfrust` + `skrifa` drop-in replacement for `harfbuzz.js`
// ============================================================================

/// Register compiled TTF bytes in the `harfrust` font store. Returns a font ID.
#[wasm_bindgen]
pub fn harfrust_create_font(ttf_bytes: &[u8]) -> Result<u32, JsValue> {
    read_fonts::FontRef::new(ttf_bytes).map_err(err_to_js)?;
    let id = HARFRUST_NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let entry = Arc::new(HarfrustFontEntry {
        ttf_bytes: Arc::new(ttf_bytes.to_vec()),
        variations: Vec::new(),
    });
    HARFRUST_FONTS[hf_slot_index(id)].store(Some(entry));
    Ok(id)
}

/// Destroy a registered `harfrust` font handle.
#[wasm_bindgen]
pub fn harfrust_destroy_font(font_id: u32) {
    HARFRUST_FONTS[hf_slot_index(font_id)].store(None);
}

/// Set OpenType variation coordinates (`{"wght": 700, "wdth": 100}`) on a `harfrust` font.
#[wasm_bindgen]
pub fn harfrust_set_variations(font_id: u32, variations_json: &str) -> Result<(), JsValue> {
    let map: HashMap<String, f32> = if variations_json.trim().is_empty() {
        HashMap::new()
    } else {
        serde_json::from_str(variations_json).map_err(err_to_js)?
    };
    let slot = &HARFRUST_FONTS[hf_slot_index(font_id)];
    let guard = slot.load();
    let Some(existing) = guard.as_deref() else {
        return Err(JsValue::from_str(&format!(
            "harfrust font {font_id} not found"
        )));
    };
    let mut vars: Vec<(String, f32)> = map.into_iter().collect();
    vars.sort_by(|a, b| a.0.cmp(&b.0));
    slot.store(Some(Arc::new(HarfrustFontEntry {
        ttf_bytes: Arc::clone(&existing.ttf_bytes),
        variations: vars,
    })));
    Ok(())
}

#[derive(Serialize)]
struct HbCompatGlyph {
    g: u32,
    cl: u32,
    ax: i32,
    ay: i32,
    dx: i32,
    dy: i32,
}

/// Shape `text` using `harfrust` and return a JSON array of `{g, cl, ax, ay, dx, dy}`
/// matching `harfbuzz.js` `buffer.json()` 100%.
#[wasm_bindgen]
pub fn harfrust_shape(
    font_id: u32,
    text: &str,
    features_str: &str,
    direction: &str,
    script: &str,
    language: &str,
) -> Result<String, JsValue> {
    let guard = HARFRUST_FONTS[hf_slot_index(font_id)].load();
    let Some(entry) = guard.as_deref() else {
        return Err(JsValue::from_str(&format!(
            "harfrust font {font_id} not found"
        )));
    };
    let vars: Vec<(&str, f32)> = entry
        .variations
        .iter()
        .map(|(k, v)| (k.as_str(), *v))
        .collect();
    let feats: Vec<&str> = features_str
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let dir_opt = if direction.trim().is_empty() {
        None
    } else {
        Some(direction)
    };
    let script_opt = if script.trim().is_empty() {
        None
    } else {
        Some(script)
    };
    let lang_opt = if language.trim().is_empty() {
        None
    } else {
        Some(language)
    };
    let shaped = shape_ttf_bytes_ex(
        &entry.ttf_bytes,
        text,
        &vars,
        &feats,
        dir_opt,
        script_opt,
        lang_opt,
    )
    .map_err(err_to_js)?;

    // Convert harfrust UTF-8 byte cluster offsets to UTF-16 code-unit offsets
    // to match JavaScript string indices and harfbuzz.js `hb_buffer_add_utf16`.
    let mut utf8_to_utf16 = vec![0u32; text.len() + 1];
    let mut u16_pos = 0u32;
    for (byte_idx, ch) in text.char_indices() {
        let ch_u16_len = ch.len_utf16() as u32;
        let ch_u8_len = ch.len_utf8();
        for b in 0..ch_u8_len {
            utf8_to_utf16[byte_idx + b] = u16_pos;
        }
        u16_pos += ch_u16_len;
    }
    utf8_to_utf16[text.len()] = u16_pos;

    let compat: Vec<HbCompatGlyph> = shaped
        .into_iter()
        .map(|g| HbCompatGlyph {
            g: g.glyph_id,
            cl: utf8_to_utf16
                .get(g.cluster as usize)
                .copied()
                .unwrap_or(g.cluster),
            ax: g.x_advance,
            ay: g.y_advance,
            dx: g.x_offset,
            dy: g.y_offset,
        })
        .collect();
    serde_json::to_string(&compat).map_err(err_to_js)
}

/// Return horizontal advance width for `glyph_id` at current variations (`skrifa`).
#[wasm_bindgen]
pub fn harfrust_glyph_h_advance(font_id: u32, glyph_id: u32) -> f32 {
    let guard = HARFRUST_FONTS[hf_slot_index(font_id)].load();
    let Some(entry) = guard.as_deref() else {
        return 0.0;
    };
    let vars: Vec<(&str, f32)> = entry
        .variations
        .iter()
        .map(|(k, v)| (k.as_str(), *v))
        .collect();
    glyph_h_advance(&entry.ttf_bytes, glyph_id, &vars)
}

/// Return SVG path string (`M...L...Q...C...Z`) for `glyph_id` at current variations (`skrifa`).
#[wasm_bindgen]
pub fn harfrust_glyph_to_path(font_id: u32, glyph_id: u32) -> String {
    let guard = HARFRUST_FONTS[hf_slot_index(font_id)].load();
    let Some(entry) = guard.as_deref() else {
        return String::new();
    };
    let vars: Vec<(&str, f32)> = entry
        .variations
        .iter()
        .map(|(k, v)| (k.as_str(), *v))
        .collect();
    glyph_to_svg_path(&entry.ttf_bytes, glyph_id, &vars)
}

// ============================================================================
// Remote Y.Doc sync & fast main-thread preview patch
// ============================================================================

/// Upsert a single glyph JSON into `SessionArena` without emitting local `ChangeOp`s
/// (used for sparse hydration and inbound remote Y.Doc updates).
#[wasm_bindgen]
pub fn model_upsert_glyph_json(handle: u32, glyph_json: &str) -> Result<(), JsValue> {
    let glyph: babelfont::Glyph = serde_json::from_str(glyph_json).map_err(err_to_js)?;
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        arena
            .upsert_glyph_from_remote(FontHandle(handle), glyph)
            .map_err(err_to_js)?;
        publish_handle_locked(&arena, FontHandle(handle))
    })
}

/// Remove a glyph by name from `SessionArena` without emitting local `ChangeOp`s
/// (used for inbound remote Y.Doc deletions).
#[wasm_bindgen]
pub fn model_remove_glyph_remote(handle: u32, glyph_name: &str) -> Result<bool, JsValue> {
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        let removed = arena
            .remove_glyph_from_remote(FontHandle(handle), glyph_name)
            .map_err(err_to_js)?;
        publish_handle_locked(&arena, FontHandle(handle))?;
        Ok(removed)
    })
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemotePatchPayload {
    #[serde(default)]
    upsert_glyphs: Vec<babelfont::Glyph>,
    #[serde(default)]
    remove_glyphs: Vec<String>,
}

/// Apply a batch of remote Y.Doc glyph upserts/removals directly into `SessionArena`
/// (`track_changes = false`) and republish the shared `Arc<babelfont::Font>` snapshot.
#[wasm_bindgen]
pub fn model_apply_remote_patch(handle: u32, patch_json: &str) -> Result<u32, JsValue> {
    let patch: RemotePatchPayload = serde_json::from_str(patch_json).map_err(err_to_js)?;
    let mut applied: u32 = 0;
    ARENA.with(|cell| {
        let mut arena = cell.borrow_mut();
        for glyph in patch.upsert_glyphs {
            arena
                .upsert_glyph_from_remote(FontHandle(handle), glyph)
                .map_err(err_to_js)?;
            applied += 1;
        }
        for name in &patch.remove_glyphs {
            if arena
                .remove_glyph_from_remote(FontHandle(handle), name)
                .map_err(err_to_js)?
            {
                applied += 1;
            }
        }
        publish_handle_locked(&arena, FontHandle(handle))?;
        Ok(applied)
    })
}

/// Fast main-thread subset TTF compile directly from `SessionArena` for live
/// outline previews without worker round-trip overhead.
#[wasm_bindgen]
pub fn model_fast_ttf_patch(
    handle: u32,
    subset_glyphs_json: &str,
    skip_features: bool,
) -> Result<Vec<u8>, JsValue> {
    let subset: Option<Vec<String>> = if subset_glyphs_json.trim().is_empty() {
        None
    } else {
        Some(serde_json::from_str(subset_glyphs_json).map_err(err_to_js)?)
    };
    let req = CompileRequest {
        subset_glyphs: subset,
        skip_features,
        produce_varc_table: false,
        feature_overlay: None,
    };
    ARENA.with(|cell| {
        let arena = cell.borrow();
        compile_font_handle(&arena, FontHandle(handle), &req).map_err(err_to_js)
    })
}
