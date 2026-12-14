//! WASM bridge for `counterpunch-core` (`RustDocStore`, lock-free shared-memory
//! `ArcSwap` handoff to `fontc-worker`, and pure-Rust `harfrust` + `skrifa` shaping).

use arc_swap::ArcSwapOption;
use counterpunch_core::compile::{compile_materialized_font, CompileRequest};
use counterpunch_core::doc_store::{PathSeg, RustDoc, RustDocStore, SharedUnifiedFont};
use counterpunch_core::shaping::{shape_ttf_bytes, CachedShaperFont};
use serde::Deserialize;
use smol_str::SmolStr;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use wasm_bindgen::prelude::*;

thread_local! {
    /// Lossless CoW Rust-owned document store backing `babelfont-model.ts`
    /// and `patch-sync-engine.ts` (zero JS `_data` / `_fontJson` heap copies).
    static DOC_STORE: RefCell<RustDocStore> = RefCell::new(RustDocStore::new());
}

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

/// Shared transient preview glyphs published by the main thread during live
/// drags so the worker can stage `PREVIEW_OVERLAY` directly from shared memory
/// without serializing layer geometry through `postMessage`.
pub static SHARED_PREVIEW_GLYPHS: LazyLock<
    ArcSwapOption<std::collections::HashMap<String, Arc<babelfont::Glyph>>>,
> = LazyLock::new(ArcSwapOption::empty);

#[wasm_bindgen]
pub fn set_shared_memory_unified_mode(enabled: bool) {
    SHARED_MEMORY_UNIFIED_MODE.store(enabled, Ordering::Relaxed);
}

#[wasm_bindgen]
pub fn is_shared_memory_unified_mode() -> bool {
    SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed)
}

static HARFRUST_NEXT_ID: AtomicU32 = AtomicU32::new(1);
static HARFRUST_FONTS: LazyLock<Mutex<HashMap<u32, Arc<CachedShaperFont>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn lock_hf<'a>() -> MutexGuard<'a, HashMap<u32, Arc<CachedShaperFont>>> {
    HARFRUST_FONTS.lock().unwrap_or_else(|e| e.into_inner())
}

fn err_to_js(e: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&e.to_string())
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

// ============================================================================
// Lossless CoW RustDocStore WASM bridge (eliminates JS `_data` & `_fontJson`)
// ============================================================================

fn with_doc<R>(handle: u32, f: impl FnOnce(&RustDoc) -> R) -> Option<R> {
    DOC_STORE.with(|cell| cell.borrow().get(handle).map(f))
}

fn with_doc_mut<R>(handle: u32, f: impl FnOnce(&mut RustDoc) -> R) -> Option<R> {
    DOC_STORE.with(|cell| cell.borrow_mut().get_mut(handle).map(f))
}

fn with_doc_result<R>(
    handle: u32,
    default: impl FnOnce() -> R,
    f: impl FnOnce(&RustDoc) -> Result<R, JsValue>,
) -> Result<R, JsValue> {
    DOC_STORE.with(|cell| match cell.borrow().get(handle) {
        Some(doc) => f(doc),
        None => Ok(default()),
    })
}

fn with_doc_mut_result<R>(
    handle: u32,
    default: impl FnOnce() -> R,
    f: impl FnOnce(&mut RustDoc) -> Result<R, JsValue>,
) -> Result<R, JsValue> {
    DOC_STORE.with(|cell| match cell.borrow_mut().get_mut(handle) {
        Some(doc) => f(doc),
        None => Ok(default()),
    })
}

fn merge_glyph_arcs_into_shared_active_font(
    prev: &SharedUnifiedFont,
    updated_arcs: Vec<Arc<babelfont::Glyph>>,
    push_to_universe: bool,
    min_revision: u64,
) -> u64 {
    let mut next = prev.clone();
    for g_arc in updated_arcs {
        if let Some(&idx) = next.glyph_index.get(g_arc.name.as_str()) {
            next.glyphs[idx] = g_arc;
        } else {
            let idx = next.glyphs.len();
            next.glyph_index.insert(g_arc.name.clone(), idx);
            if push_to_universe {
                next.glyph_universe.push(g_arc.name.clone());
            }
            next.glyphs.push(g_arc);
        }
    }
    next.revision = min_revision.max(next.revision + 1);
    let rev = next.revision;
    SHARED_ACTIVE_FONT.store(Some(Arc::new(next)));
    rev
}

fn pack_hydrated_glyph_shards(encoded_glyphs: Vec<(String, serde_json::Value, Vec<u8>)>) -> Vec<u8> {
    let mut out = Vec::with_capacity(encoded_glyphs.len() * 512 + 4);
    out.extend_from_slice(&(encoded_glyphs.len() as u32).to_le_bytes());
    for (gid, _, bytes) in encoded_glyphs {
        let id_bytes = gid.as_bytes();
        out.extend_from_slice(&(id_bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(id_bytes);
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(&bytes);
    }
    out
}

fn parse_path_segs(path_json: &str) -> Result<Vec<PathSeg>, JsValue> {
    if path_json.is_empty() || path_json == "[]" {
        return Ok(Vec::new());
    }
    serde_json::from_str(path_json).map_err(err_to_js)
}

fn parse_string_list_json(json: &str) -> Result<Vec<String>, JsValue> {
    if json.is_empty() || json == "[]" {
        return Ok(Vec::new());
    }
    serde_json::from_str(json).map_err(err_to_js)
}

fn encode_hydrated_glyph_entry(
    glyph_id: String,
    mut glyph_val: serde_json::Value,
    base_cid: u64,
    idx: usize,
    ensure_layer_shapes: bool,
) -> Result<(String, serde_json::Value, Vec<u8>), JsValue> {
    if let Some(obj) = glyph_val.as_object_mut() {
        obj.insert(
            "id".to_string(),
            serde_json::Value::String(glyph_id.clone()),
        );
        if ensure_layer_shapes {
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
    }
    let cid = ((base_cid.wrapping_add(idx as u64)) & 0x7fff_ffff).max(1);
    let bytes = counterpunch_core::ydoc::encode_glyph_json_to_ydoc_v1(&mut glyph_val, cid)
        .map_err(err_to_js)?;
    Ok((glyph_id, glyph_val, bytes))
}

#[wasm_bindgen]
pub fn doc_open_json(json: &str) -> Result<u32, JsValue> {
    DOC_STORE.with(|cell| cell.borrow_mut().open_json(json).map_err(err_to_js))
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
                // CW-3: Determine the authoritative set of live glyph names from
                // `doc.meta.glyphOrder` / non-tombstoned `doc.meta.glyphCatalog`
                // so deleted or renamed glyphs are pruned from `prev` instead of
                // being resurrected in `SHARED_ACTIVE_FONT`.
                let mut live_names: Option<HashSet<SmolStr>> = None;
                if let Some(order) = doc.meta.get("glyphOrder").and_then(|v| v.as_array()) {
                    let set = live_names.get_or_insert_with(|| HashSet::with_capacity(order.len()));
                    for item in order {
                        if let Some(name) = item.as_str() {
                            set.insert(SmolStr::new(name));
                        }
                    }
                }
                if let Some(cat) = doc.meta.get("glyphCatalog").and_then(|v| v.as_object()) {
                    let set = live_names.get_or_insert_with(|| HashSet::with_capacity(cat.len()));
                    for entry in cat.values() {
                        if entry.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                            continue;
                        }
                        if let Some(name) = entry.get("name").and_then(|v| v.as_str()) {
                            set.insert(SmolStr::new(name));
                        }
                    }
                }
                if let Some(ref mut set) = live_names {
                    for g_arc in &next.glyphs {
                        set.insert(g_arc.name.clone());
                    }
                }

                let mut merged_glyphs = Vec::with_capacity(prev.glyphs.len().max(next.glyphs.len()));
                let mut merged_index: HashMap<SmolStr, usize> =
                    HashMap::with_capacity(prev.glyphs.len().max(next.glyphs.len()));
                for prev_arc in &prev.glyphs {
                    if let Some(ref live) = live_names {
                        if !live.contains(prev_arc.name.as_str()) {
                            continue;
                        }
                    }
                    let chosen = if let Some(&idx) = next.glyph_index.get(prev_arc.name.as_str()) {
                        Arc::clone(&next.glyphs[idx])
                    } else {
                        Arc::clone(prev_arc)
                    };
                    let idx = merged_glyphs.len();
                    merged_index.insert(chosen.name.clone(), idx);
                    merged_glyphs.push(chosen);
                }
                for g_arc in &next.glyphs {
                    if !merged_index.contains_key(g_arc.name.as_str()) {
                        let idx = merged_glyphs.len();
                        merged_index.insert(g_arc.name.clone(), idx);
                        merged_glyphs.push(Arc::clone(g_arc));
                    }
                }
                if let Some(ref live) = live_names {
                    next.glyph_universe.retain(|name| live.contains(name.as_str()));
                }
                next.glyphs = merged_glyphs;
                next.glyph_index = merged_index;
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
    let changed = parse_string_list_json(changed_glyphs_json)?;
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
    let rev = merge_glyph_arcs_into_shared_active_font(prev, updated_arcs, true, doc_rev) as f64;
    Ok(rev)
}

/// Publish live-drag preview `Arc<babelfont::Glyph>` pointers into
/// `SHARED_PREVIEW_GLYPHS` in shared WASM memory (zero geometry cloning, zero
/// JSON across `postMessage`). Merges into any existing preview map so
/// subsequent ticks that only touch a subset of targets never wipe out earlier
/// drag targets (e.g. recomposed composites) before the worker consumes them.
#[wasm_bindgen]
pub fn doc_publish_shared_preview_glyphs(
    handle: u32,
    glyph_names_json: &str,
) -> Result<usize, JsValue> {
    let names = parse_string_list_json(glyph_names_json)?;
    if names.is_empty() {
        SHARED_PREVIEW_GLYPHS.store(None);
        return Ok(0);
    }
    let prev_guard = SHARED_PREVIEW_GLYPHS.load();
    let mut map: std::collections::HashMap<String, Arc<babelfont::Glyph>> = prev_guard
        .as_deref()
        .map(|prev| {
            let mut cloned = std::collections::HashMap::with_capacity(prev.len() + names.len());
            for (k, v) in prev.iter() {
                cloned.insert(k.clone(), Arc::clone(v));
            }
            cloned
        })
        .unwrap_or_else(|| std::collections::HashMap::with_capacity(names.len()));
    let mut published = 0usize;
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return;
        };
        for name in &names {
            if let Some(&idx) = doc.glyph_index.get(name.as_str()) {
                if let Some(g_arc) = doc.glyphs[idx].to_babelfont_glyph_arc() {
                    map.insert(name.clone(), g_arc);
                    published += 1;
                }
            }
        }
    });
    if map.is_empty() {
        SHARED_PREVIEW_GLYPHS.store(None);
    } else {
        SHARED_PREVIEW_GLYPHS.store(Some(Arc::new(map)));
    }
    Ok(published)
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
    DOC_STORE.with(|cell| cell.borrow_mut().close_doc(handle))
}

#[wasm_bindgen]
pub fn doc_to_json(handle: u32) -> Result<String, JsValue> {
    with_doc(handle, |doc| doc.to_json_string().map_err(err_to_js))
        .unwrap_or_else(|| Err(JsValue::from_str(&format!("DocHandle {handle} not found"))))
}

#[wasm_bindgen]
pub fn doc_revision(handle: u32) -> f64 {
    with_doc(handle, |d| d.revision as f64).unwrap_or(0.0)
}

#[wasm_bindgen]
pub fn doc_get_path_json(handle: u32, path_json: &str) -> Result<String, JsValue> {
    let segs = parse_path_segs(path_json)?;
    with_doc_result(handle, String::new, |doc| {
        if segs.is_empty() {
            return doc.to_json_string().map_err(err_to_js);
        }
        Ok(doc
            .get_path_json_string(&segs)
            .map_err(err_to_js)?
            .unwrap_or_default())
    })
}

#[wasm_bindgen]
pub fn doc_set_path_json(handle: u32, path_json: &str, value_json: &str) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let val: serde_json::Value = serde_json::from_str(value_json).map_err(err_to_js)?;
    with_doc_mut_result(handle, || false, |doc| Ok(doc.set_path(&segs, val)))
}

#[wasm_bindgen]
pub fn doc_delete_path(handle: u32, path_json: &str) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    with_doc_mut_result(handle, || false, |doc| Ok(doc.delete_path(&segs)))
}

#[wasm_bindgen]
pub fn doc_has_path(handle: u32, path_json: &str) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    with_doc_result(handle, || false, |doc| {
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
    with_doc_result(handle, || "[]".to_string(), |doc| {
        if segs.is_empty() {
            let mut keys: Vec<&str> = doc.meta.keys().map(|k| k.as_str()).collect();
            keys.push("glyphs");
            return serde_json::to_string(&keys).map_err(err_to_js);
        }
        match doc
            .get_path(&segs)
            .as_deref()
            .and_then(serde_json::Value::as_object)
        {
            Some(obj) => {
                let keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
                serde_json::to_string(&keys).map_err(err_to_js)
            }
            None => Ok("[]".to_string()),
        }
    })
}

#[wasm_bindgen]
pub fn doc_array_len(handle: u32, path_json: &str) -> Result<i32, JsValue> {
    let segs = parse_path_segs(path_json)?;
    with_doc_result(handle, || -1, |doc| Ok(doc.array_len(&segs)))
}

#[wasm_bindgen]
pub fn doc_array_push_json(handle: u32, path_json: &str, value_json: &str) -> Result<i32, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let val: serde_json::Value = serde_json::from_str(value_json).map_err(err_to_js)?;
    with_doc_mut_result(handle, || -1, |doc| Ok(doc.array_push(&segs, val)))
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
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        match doc.array_splice(&segs, start, delete_count, items) {
            Some(removed) => serde_json::to_string(&removed).map_err(err_to_js),
            None => Ok("[]".to_string()),
        }
    })
}

#[wasm_bindgen]
pub fn doc_value_kind(handle: u32, path_json: &str) -> Result<u8, JsValue> {
    let segs = parse_path_segs(path_json)?;
    with_doc_result(handle, || 0, |doc| Ok(doc.get_path_kind(&segs)))
}

#[wasm_bindgen]
pub fn doc_get_str(handle: u32, path_json: &str) -> Result<JsValue, JsValue> {
    let segs = parse_path_segs(path_json)?;
    with_doc_result(handle, || JsValue::UNDEFINED, |doc| {
        Ok(doc
            .get_path_str(&segs)
            .map(|s| JsValue::from_str(&s))
            .unwrap_or(JsValue::UNDEFINED))
    })
}

#[wasm_bindgen]
pub fn doc_get_f64(handle: u32, path_json: &str) -> Result<f64, JsValue> {
    let segs = parse_path_segs(path_json)?;
    with_doc_result(handle, || f64::NAN, |doc| Ok(doc.get_path_f64(&segs)))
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
    with_doc_mut_result(handle, || false, |doc| {
        Ok(doc.set_path(&segs, serde_json::Value::Number(num)))
    })
}

#[wasm_bindgen]
pub fn doc_glyph_count(handle: u32) -> u32 {
    with_doc(handle, |d| d.glyphs.len() as u32).unwrap_or(0)
}

#[wasm_bindgen]
pub fn doc_glyph_index_by_name(handle: u32, name: &str) -> i32 {
    with_doc(handle, |d| {
        d.glyph_index.get(name).map(|&i| i as i32).unwrap_or(-1)
    })
    .unwrap_or(-1)
}

#[wasm_bindgen]
pub fn doc_glyph_names_json(handle: u32) -> Result<String, JsValue> {
    with_doc_result(handle, || "[]".to_string(), |doc| {
        let names: Vec<&str> = doc.glyphs.iter().filter_map(|g| g.name()).collect();
        serde_json::to_string(&names).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn doc_drawing_get_width(handle: u32, glyph_idx: usize, layer_idx: usize) -> f64 {
    with_doc(handle, |d| d.drawing_get_width(glyph_idx, layer_idx)).unwrap_or(f64::NAN)
}

#[wasm_bindgen]
pub fn doc_drawing_set_width(handle: u32, glyph_idx: usize, layer_idx: usize, width: f64) -> bool {
    with_doc_mut(handle, |d| d.drawing_set_width(glyph_idx, layer_idx, width)).unwrap_or(false)
}

#[wasm_bindgen]
pub fn doc_node_count(handle: u32, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> i32 {
    with_doc(handle, |d| d.node_count(glyph_idx, layer_idx, shape_idx)).unwrap_or(-1)
}

#[wasm_bindgen]
pub fn doc_node_get_x(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    node_idx: usize,
) -> f64 {
    with_doc(handle, |d| {
        d.node_get_coord(glyph_idx, layer_idx, shape_idx, node_idx, "x")
    })
    .unwrap_or(f64::NAN)
}

#[wasm_bindgen]
pub fn doc_node_get_y(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    node_idx: usize,
) -> f64 {
    with_doc(handle, |d| {
        d.node_get_coord(glyph_idx, layer_idx, shape_idx, node_idx, "y")
    })
    .unwrap_or(f64::NAN)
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
    with_doc_mut(handle, |d| {
        d.node_set_xy(glyph_idx, layer_idx, shape_idx, node_idx, x, y)
    })
    .unwrap_or(false)
}

#[wasm_bindgen]
pub fn doc_anchor_get_x(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    anchor_idx: usize,
) -> f64 {
    with_doc(handle, |d| {
        d.anchor_get_coord(glyph_idx, layer_idx, anchor_idx, "x")
    })
    .unwrap_or(f64::NAN)
}

#[wasm_bindgen]
pub fn doc_anchor_get_y(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    anchor_idx: usize,
) -> f64 {
    with_doc(handle, |d| {
        d.anchor_get_coord(glyph_idx, layer_idx, anchor_idx, "y")
    })
    .unwrap_or(f64::NAN)
}

#[wasm_bindgen]
pub fn doc_anchor_set_xy(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    anchor_idx: usize,
    x: f64,
    y: f64,
) -> bool {
    with_doc_mut(handle, |d| {
        d.anchor_set_xy(glyph_idx, layer_idx, anchor_idx, x, y)
    })
    .unwrap_or(false)
}

#[wasm_bindgen]
pub fn doc_component_set_translation(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    tx: f64,
    ty: f64,
) -> bool {
    with_doc_mut(handle, |d| {
        d.component_set_translation(glyph_idx, layer_idx, shape_idx, tx, ty)
    })
    .unwrap_or(false)
}

#[wasm_bindgen]
pub fn doc_glyph_drawing_indices(handle: u32, glyph_idx: usize) -> Vec<i32> {
    with_doc(handle, |d| d.glyph_drawing_indices(glyph_idx)).unwrap_or_else(|| vec![-1])
}

#[wasm_bindgen]
pub fn doc_drawing_path_indices(handle: u32, glyph_idx: usize, layer_idx: usize) -> Vec<i32> {
    with_doc(handle, |d| d.drawing_path_indices(glyph_idx, layer_idx)).unwrap_or_default()
}

#[wasm_bindgen]
pub fn doc_drawing_bounds(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    include_anchors: bool,
) -> Vec<f64> {
    with_doc(handle, |d| {
        d.drawing_bounds(glyph_idx, layer_idx, include_anchors)
    })
    .unwrap_or_default()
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
    let items: Vec<HydrateGlyphItemJs> = serde_json::from_str(items_json).map_err(err_to_js)?;
    let base_cid = (client_id_base.max(1.0) as u64) & 0x7fff_ffff;
    let mut encoded_glyphs: Vec<(String, serde_json::Value, Vec<u8>)> =
        Vec::with_capacity(items.len());
    for (idx, item) in items.into_iter().enumerate() {
        encoded_glyphs.push(encode_hydrated_glyph_entry(
            item.glyph_id,
            item.glyph_json,
            base_cid,
            idx,
            false,
        )?);
    }

    with_doc_mut(handle, |doc| {
        for (_, glyph_val, _) in &mut encoded_glyphs {
            doc.upsert_glyph(std::mem::take(glyph_val));
        }
        doc.align_glyphs_to_glyph_order();
    });

    Ok(pack_hydrated_glyph_shards(encoded_glyphs))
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
        encoded_glyphs.push(encode_hydrated_glyph_entry(
            pair.glyph_id.clone(),
            glyph_val,
            base_cid,
            idx,
            true,
        )?);
    }

    let mut updated_arcs: Vec<Arc<babelfont::Glyph>> = Vec::new();
    with_doc_mut(handle, |doc| {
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
    });

    // Keep SHARED_ACTIVE_FONT pointing at the exact same ID-stamped Arc<babelfont::Glyph>
    // instances as DOC_STORE without dropping any still-unhydrated glyphs.
    if !updated_arcs.is_empty() {
        if let Some(prev) = unified_guard.as_deref() {
            merge_glyph_arcs_into_shared_active_font(prev, updated_arcs, false, 0);
        }
    }

    Ok(pack_hydrated_glyph_shards(encoded_glyphs))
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

// ============================================================================
// Pure-Rust `harfrust` + `skrifa` drop-in replacement for `harfbuzz.js`
// ============================================================================

/// Register compiled TTF bytes in the `harfrust` font store. Returns a monotonic font ID.
#[wasm_bindgen]
pub fn harfrust_create_font(ttf_bytes: &[u8]) -> Result<u32, JsValue> {
    let entry = Arc::new(
        CachedShaperFont::new(Arc::new(ttf_bytes.to_vec())).map_err(err_to_js)?,
    );
    let id = HARFRUST_NEXT_ID.fetch_add(1, Ordering::Relaxed);
    lock_hf().insert(id, entry);
    Ok(id)
}

/// Destroy a registered `harfrust` font handle.
#[wasm_bindgen]
pub fn harfrust_destroy_font(font_id: u32) {
    lock_hf().remove(&font_id);
}

/// Set OpenType variation coordinates (`{"wght": 700, "wdth": 100}`) on a `harfrust` font.
#[wasm_bindgen]
pub fn harfrust_set_variations(font_id: u32, variations_json: &str) -> Result<(), JsValue> {
    let map: HashMap<String, f32> = if variations_json.trim().is_empty() {
        HashMap::new()
    } else {
        serde_json::from_str(variations_json).map_err(err_to_js)?
    };
    let existing = {
        let guard = lock_hf();
        guard.get(&font_id).map(Arc::clone)
    };
    let Some(existing) = existing else {
        return Err(JsValue::from_str(&format!(
            "harfrust font {font_id} not found"
        )));
    };
    let mut vars: Vec<(String, f32)> = map.into_iter().collect();
    vars.sort_by(|a, b| a.0.cmp(&b.0));
    let var_refs: Vec<(&str, f32)> = vars.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let updated = Arc::new(existing.with_variations(&var_refs));
    let mut guard = lock_hf();
    if guard.contains_key(&font_id) {
        guard.insert(font_id, updated);
    }
    Ok(())
}

/// Shape `text` using the cached `harfrust` font and return a packed `Int32Array`
/// of `[g, cl, ax, ay, dx, dy, ...]` with UTF-16 code-unit cluster offsets.
#[wasm_bindgen]
pub fn harfrust_shape(
    font_id: u32,
    text: &str,
    features_str: &str,
    direction: &str,
    script: &str,
    language: &str,
) -> Result<Vec<i32>, JsValue> {
    let entry = {
        let guard = lock_hf();
        guard.get(&font_id).map(Arc::clone)
    };
    let Some(entry) = entry else {
        return Err(JsValue::from_str(&format!(
            "harfrust font {font_id} not found"
        )));
    };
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
    entry
        .shape_packed_utf16(text, &feats, dir_opt, script_opt, lang_opt)
        .map_err(err_to_js)
}

/// Return horizontal advance width for `glyph_id` at current variations (`skrifa`).
#[wasm_bindgen]
pub fn harfrust_glyph_h_advance(font_id: u32, glyph_id: u32) -> f32 {
    let entry = {
        let guard = lock_hf();
        guard.get(&font_id).map(Arc::clone)
    };
    match entry {
        Some(entry) => entry.glyph_h_advance(glyph_id),
        None => 0.0,
    }
}

/// Return SVG path string (`M...L...Q...C...Z`) for `glyph_id` at current variations (`skrifa`).
#[wasm_bindgen]
pub fn harfrust_glyph_to_path(font_id: u32, glyph_id: u32) -> String {
    let entry = {
        let guard = lock_hf();
        guard.get(&font_id).map(Arc::clone)
    };
    match entry {
        Some(entry) => entry.glyph_to_svg_path(glyph_id),
        None => String::new(),
    }
}

/// Return glyph name for `glyph_id` from the `post` table (matching `hbFont.glyphName(gid)`).
#[wasm_bindgen]
pub fn harfrust_glyph_name(font_id: u32, glyph_id: u32) -> String {
    let entry = {
        let guard = lock_hf();
        guard.get(&font_id).map(Arc::clone)
    };
    match entry {
        Some(entry) => entry.glyph_name(glyph_id),
        None => String::new(),
    }
}

// ============================================================================
// Stage B: Canonical counterpunch-core domain operations (zero TS duplication)
// ============================================================================

/// Helper: publish `modified` glyph `Arc`s from `doc` into either
/// `SHARED_PREVIEW_GLYPHS` (`publish_mode == 1`) or `SHARED_ACTIVE_FONT`
/// (`publish_mode == 2`), zero-copy.
fn publish_modified_glyphs_from_doc(doc: &RustDoc, modified: &[SmolStr], publish_mode: u8) {
    if publish_mode == 0 || modified.is_empty() {
        return;
    }
    if publish_mode == 1 {
        let prev_guard = SHARED_PREVIEW_GLYPHS.load();
        let mut map: HashMap<String, Arc<babelfont::Glyph>> = prev_guard
            .as_deref()
            .map(|prev| {
                let mut cloned = HashMap::with_capacity(prev.len() + modified.len());
                for (k, v) in prev.iter() {
                    cloned.insert(k.clone(), Arc::clone(v));
                }
                cloned
            })
            .unwrap_or_else(|| HashMap::with_capacity(modified.len()));
        for name in modified {
            if let Some(&idx) = doc.glyph_index.get(name.as_str()) {
                if let Some(g_arc) = doc.glyphs[idx].to_babelfont_glyph_arc() {
                    map.insert(name.to_string(), g_arc);
                }
            }
        }
        if !map.is_empty() {
            SHARED_PREVIEW_GLYPHS.store(Some(Arc::new(map)));
        }
    } else if publish_mode == 2 && SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        if let Some(prev) = SHARED_ACTIVE_FONT.load().as_deref() {
            let mut updated_arcs = Vec::with_capacity(modified.len());
            for name in modified {
                if let Some(&idx) = doc.glyph_index.get(name.as_str()) {
                    if let Some(g_arc) = doc.glyphs[idx].to_babelfont_glyph_arc() {
                        updated_arcs.push(g_arc);
                    }
                }
            }
            if !updated_arcs.is_empty() {
                merge_glyph_arcs_into_shared_active_font(prev, updated_arcs, true, doc.revision);
            }
        }
    }
}

/// Run `counterpunch_core::recomposition::recompose_cascade` directly on `RustDoc`
/// using cached reverse dependency maps. Returns JSON array of mutated glyph names.
#[wasm_bindgen]
pub fn doc_recompose_cascade(
    handle: u32,
    seed_glyphs_json: &str,
    station_id: Option<String>,
    publish_mode: u8,
) -> Result<String, JsValue> {
    let seeds: Vec<SmolStr> = parse_string_list_json(seed_glyphs_json)?
        .into_iter()
        .map(SmolStr::from)
        .collect();
    if seeds.is_empty() {
        return Ok("[]".to_string());
    }
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                counterpunch_core::recomposition::recompose_cascade_with_maps(
                    layer,
                    &seeds,
                    station_id.as_deref(),
                    &maps,
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let out: Vec<&str> = cascaded.iter().map(|s| s.as_str()).collect();
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Rebuild automatic composites affected by a kerning pair edit `(first_key, second_key)`.
#[wasm_bindgen]
pub fn doc_recompose_for_kerning_pair(
    handle: u32,
    first_key: &str,
    second_key: &str,
    station_id: Option<String>,
    publish_mode: u8,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                counterpunch_core::recomposition::recompose_for_kerning_pair(
                    layer,
                    first_key,
                    second_key,
                    station_id.as_deref(),
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let out: Vec<&str> = cascaded.iter().map(|s| s.as_str()).collect();
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Rebuild automatic composites affected by kerning group membership changes.
#[wasm_bindgen]
pub fn doc_recompose_for_kerning_group_membership(
    handle: u32,
    glyph_names_json: &str,
    publish_mode: u8,
) -> Result<String, JsValue> {
    let names: Vec<SmolStr> = parse_string_list_json(glyph_names_json)?
        .into_iter()
        .map(SmolStr::from)
        .collect();
    if names.is_empty() {
        return Ok("[]".to_string());
    }
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                counterpunch_core::recomposition::recompose_for_kerning_group_membership(
                    layer, &names,
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let out: Vec<&str> = cascaded.iter().map(|s| s.as_str()).collect();
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Collect all glyph names transitively referencing any glyph in `seed_glyphs_json`.
#[wasm_bindgen]
pub fn doc_collect_component_dependents(
    handle: u32,
    seed_glyphs_json: &str,
) -> Result<String, JsValue> {
    let seeds: Vec<SmolStr> = parse_string_list_json(seed_glyphs_json)?
        .into_iter()
        .map(SmolStr::from)
        .collect();
    if seeds.is_empty() {
        return Ok("[]".to_string());
    }
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let deps = doc
            .with_layer(|layer| {
                counterpunch_core::recomposition::collect_component_dependent_glyphs(layer, &seeds)
            })
            .map_err(err_to_js)?;
        let out: Vec<&str> = deps.iter().map(|s| s.as_str()).collect();
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Coarse-grained single-call cascading edit: move anchor `(x, y)` + recompose
/// all automatic composite & metrics-key dependents in Rust + publish to shared
/// memory (`publish_mode`: 0=none, 1=preview, 2=active). Zero JSON on input!
#[wasm_bindgen]
pub fn doc_move_anchor_and_cascade(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    anchor_idx: usize,
    x: f64,
    y: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok("[]".to_string());
        };
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                let mut station_id: Option<String> = None;
                if let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) {
                    if let Some(d) = g.layers.get_mut(layer_idx) {
                        station_id = counterpunch_core::metrics::drawing_station_id(d)
                            .map(str::to_string);
                        if let Some(a) = d.anchors.get_mut(anchor_idx) {
                            a.x = x;
                            a.y = y;
                        }
                    }
                }
                counterpunch_core::recomposition::recompose_cascade_with_maps(
                    layer,
                    &[glyph_name.clone()],
                    station_id.as_deref(),
                    &maps,
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let mut out: Vec<&str> = Vec::with_capacity(cascaded.len() + 1);
        out.push(glyph_name.as_str());
        for s in &cascaded {
            if s != &glyph_name {
                out.push(s.as_str());
            }
        }
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Coarse-grained single-call cascading edit: set direct LSB + recompose cascade.
#[wasm_bindgen]
pub fn doc_set_lsb_and_cascade(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    target_lsb: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok("[]".to_string());
        };
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                let read_snap = layer.clone();
                let mut station_id: Option<String> = None;
                let mut changed = false;
                let mut bg_shift: Option<(String, f64)> = None;
                if let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) {
                    if let Some(d) = g.layers.get_mut(layer_idx) {
                        station_id = counterpunch_core::metrics::drawing_station_id(d)
                            .map(str::to_string);
                        if let Some(dx) = counterpunch_core::metrics::apply_direct_lsb_at_y_delta(
                            &read_snap, d, target_lsb, None,
                        ) {
                            changed = true;
                            if let Some(ref bg_id) = d.background_layer_id {
                                bg_shift = Some((bg_id.clone(), dx));
                            }
                        }
                    }
                    if let Some((bg_id, dx)) = bg_shift {
                        if let Some(bg_d) = g
                            .layers
                            .iter_mut()
                            .find(|l| l.id.as_deref() == Some(bg_id.as_str()))
                        {
                            counterpunch_core::metrics::translate_drawing_contents_x(bg_d, dx);
                        }
                    }
                }
                if !changed {
                    return std::collections::BTreeSet::new();
                }
                counterpunch_core::recomposition::recompose_cascade_with_maps(
                    layer,
                    &[glyph_name.clone()],
                    station_id.as_deref(),
                    &maps,
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let mut out: Vec<&str> = Vec::with_capacity(cascaded.len() + 1);
        out.push(glyph_name.as_str());
        for s in &cascaded {
            if s != &glyph_name {
                out.push(s.as_str());
            }
        }
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Coarse-grained single-call cascading edit: set direct RSB + recompose cascade.
#[wasm_bindgen]
pub fn doc_set_rsb_and_cascade(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    target_rsb: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok("[]".to_string());
        };
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                let read_snap = layer.clone();
                let mut station_id: Option<String> = None;
                let mut changed = false;
                if let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) {
                    if let Some(d) = g.layers.get_mut(layer_idx) {
                        station_id = counterpunch_core::metrics::drawing_station_id(d)
                            .map(str::to_string);
                        changed = counterpunch_core::metrics::apply_direct_rsb(
                            &read_snap, d, target_rsb,
                        );
                    }
                }
                if !changed {
                    return std::collections::BTreeSet::new();
                }
                counterpunch_core::recomposition::recompose_cascade_with_maps(
                    layer,
                    &[glyph_name.clone()],
                    station_id.as_deref(),
                    &maps,
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let mut out: Vec<&str> = Vec::with_capacity(cascaded.len() + 1);
        out.push(glyph_name.as_str());
        for s in &cascaded {
            if s != &glyph_name {
                out.push(s.as_str());
            }
        }
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Coarse-grained single-call cascading edit: set advance width + recompose cascade.
#[wasm_bindgen]
pub fn doc_set_width_and_cascade(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    width: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok("[]".to_string());
        };
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                let mut station_id: Option<String> = None;
                if let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) {
                    if let Some(d) = g.layers.get_mut(layer_idx) {
                        station_id = counterpunch_core::metrics::drawing_station_id(d)
                            .map(str::to_string);
                        d.width = width as f32;
                    }
                }
                let mut preserve = HashSet::with_capacity(1);
                preserve.insert(glyph_name.clone());
                let opts = counterpunch_core::recomposition::RecomposeOptions {
                    preserve_glyphs: Some(&preserve),
                    ..Default::default()
                };
                counterpunch_core::recomposition::recompose_cascade_with_options(
                    layer,
                    &[glyph_name.clone()],
                    station_id.as_deref(),
                    &maps,
                    &opts,
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let mut out: Vec<&str> = Vec::with_capacity(cascaded.len() + 1);
        out.push(glyph_name.as_str());
        for s in &cascaded {
            if s != &glyph_name {
                out.push(s.as_str());
            }
        }
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Coarse-grained single-call cascading edit: move node `(x, y)` + recompose cascade.
#[wasm_bindgen]
pub fn doc_move_node_and_cascade(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    node_idx: usize,
    x: f64,
    y: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok("[]".to_string());
        };
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                let mut station_id: Option<String> = None;
                if let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) {
                    if let Some(d) = g.layers.get_mut(layer_idx) {
                        station_id = counterpunch_core::metrics::drawing_station_id(d)
                            .map(str::to_string);
                        if let Some(babelfont::Shape::Path(p)) = d.shapes.get_mut(shape_idx) {
                            if let Some(n) = p.nodes.get_mut(node_idx) {
                                n.x = x;
                                n.y = y;
                            }
                        }
                    }
                }
                counterpunch_core::recomposition::recompose_cascade_with_maps(
                    layer,
                    &[glyph_name.clone()],
                    station_id.as_deref(),
                    &maps,
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let mut out: Vec<&str> = Vec::with_capacity(cascaded.len() + 1);
        out.push(glyph_name.as_str());
        for s in &cascaded {
            if s != &glyph_name {
                out.push(s.as_str());
            }
        }
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Parse a Glyphs/Babelfont metrics key expression using canonical Rust parser.
#[wasm_bindgen]
pub fn doc_parse_metrics_key(raw: &str) -> Result<String, JsValue> {
    let parsed = counterpunch_core::metrics::parse_metrics_key(raw);
    match parsed {
        None => Ok("null".to_string()),
        Some(counterpunch_core::metrics::ParsedMetricsKey::Absolute(v)) => {
            serde_json::to_string(&serde_json::json!({ "kind": "absolute", "value": v }))
                .map_err(err_to_js)
        }
        Some(counterpunch_core::metrics::ParsedMetricsKey::RelativeOffset(v)) => {
            serde_json::to_string(&serde_json::json!({ "kind": "relative", "delta": v }))
                .map_err(err_to_js)
        }
        Some(counterpunch_core::metrics::ParsedMetricsKey::GlyphRef {
            glyph_name,
            offset_y,
            op,
            opposite_side,
        }) => {
            let delta = match op {
                Some((counterpunch_core::metrics::MetricsOp::Add, v)) => v,
                Some((counterpunch_core::metrics::MetricsOp::Sub, v)) => -v,
                _ => 0.0,
            };
            serde_json::to_string(&serde_json::json!({
                "kind": "glyphRef",
                "glyphName": glyph_name,
                "offsetY": offset_y,
                "op": op.map(|(o, v)| serde_json::json!({ "operator": o.as_str(), "value": v })),
                "delta": delta,
                "oppositeSide": opposite_side,
            }))
            .map_err(err_to_js)
        }
    }
}

/// Compute drawing horizontal slice bounds `[min_x, max_x]` at `y` directly in Rust.
#[wasm_bindgen]
pub fn doc_drawing_horizontal_slice_bounds(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    y: f64,
) -> Result<String, JsValue> {
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return Ok("null".to_string());
        };
        let Some(name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new) else {
            return Ok("null".to_string());
        };
        let bounds = doc
            .with_layer(|layer| {
                let g = layer.get_glyph(name.as_str())?;
                let d = g.layers.get(layer_idx)?;
                counterpunch_core::metrics::drawing_horizontal_slice_bounds(layer, d, y)
            })
            .ok()
            .flatten();
        match bounds {
            Some((min_x, max_x)) => Ok(format!("[{min_x},{max_x}]")),
            None => Ok("null".to_string()),
        }
    })
}

/// Compute drawing LSB directly in Rust (`counterpunch_core::metrics::drawing_lsb`).
#[wasm_bindgen]
pub fn doc_drawing_lsb(handle: u32, glyph_idx: usize, layer_idx: usize) -> f64 {
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return f64::NAN;
        };
        let Some(name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new) else {
            return f64::NAN;
        };
        doc.with_layer(|layer| {
            let Some(g) = layer.get_glyph(name.as_str()) else {
                return f64::NAN;
            };
            let Some(d) = g.layers.get(layer_idx) else {
                return f64::NAN;
            };
            counterpunch_core::metrics::drawing_lsb(layer, d)
        })
        .unwrap_or(f64::NAN)
    })
}

/// Compute drawing RSB directly in Rust (`counterpunch_core::metrics::drawing_rsb`).
#[wasm_bindgen]
pub fn doc_drawing_rsb(handle: u32, glyph_idx: usize, layer_idx: usize) -> f64 {
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return f64::NAN;
        };
        let Some(name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new) else {
            return f64::NAN;
        };
        doc.with_layer(|layer| {
            let Some(g) = layer.get_glyph(name.as_str()) else {
                return f64::NAN;
            };
            let Some(d) = g.layers.get(layer_idx) else {
                return f64::NAN;
            };
            counterpunch_core::metrics::drawing_rsb(layer, d)
        })
        .unwrap_or(f64::NAN)
    })
}

/// Resolve effective LTR kerning between `(left_glyph, right_glyph)` at `station_id`.
#[wasm_bindgen]
pub fn doc_resolve_ltr_kerning(
    handle: u32,
    station_id: &str,
    left_glyph: &str,
    right_glyph: &str,
) -> f64 {
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let Some(doc) = store.get_mut(handle) else {
            return 0.0;
        };
        doc.with_layer(|layer| {
            counterpunch_core::kerning::resolve_ltr_kerning(
                layer,
                station_id,
                left_glyph,
                right_glyph,
            )
        })
        .unwrap_or(0.0)
    })
}

/// Calculate outline interpolation compatibility across a glyph's drawings in Rust.
#[wasm_bindgen]
pub fn doc_calculate_outline_compatibility(
    handle: u32,
    glyph_name: &str,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let res = doc
            .with_layer(|layer| {
                layer
                    .get_glyph(glyph_name)
                    .map(counterpunch_core::preflight::calculate_outline_compatibility)
            })
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Preflight glyph deletions directly in Rust (`counterpunch_core::preflight`).
#[wasm_bindgen]
pub fn doc_preflight_delete_glyphs(
    handle: u32,
    names_json: &str,
) -> Result<String, JsValue> {
    let names = parse_string_list_json(names_json)?;
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let res = doc
            .with_layer(|layer| {
                counterpunch_core::preflight::preflight_delete_glyphs(layer, &names)
            })
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Preflight manual-to-automatic component conversion in Rust.
#[wasm_bindgen]
pub fn doc_preflight_manual_component_conversion(handle: u32) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let res = doc
            .with_layer(counterpunch_core::recomposition::preflight_manual_component_conversion)
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Convert matching manual components to automatic in Rust.
#[wasm_bindgen]
pub fn doc_convert_matching_manual_components(
    handle: u32,
    publish_mode: u8,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let (converted, modified) = doc
            .with_layer_mut(
                counterpunch_core::recomposition::convert_matching_manual_components_to_automatic,
            )
            .map_err(err_to_js)?;
        doc.bump_topology_revision();
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        serde_json::to_string(&converted).map_err(err_to_js)
    })
}

/// Scoped cascading recomposition supporting `allowed_glyphs`, `preserve_glyphs`,
/// `skip_self_glyphs`, and `skip_composites` (so live drags with visible-scope
/// filtering run 100% in Rust).
#[wasm_bindgen]
pub fn doc_recompose_cascade_ex(
    handle: u32,
    seed_glyphs_json: &str,
    station_id: Option<String>,
    allowed_glyphs_json: Option<String>,
    preserve_glyphs_json: Option<String>,
    skip_self_glyphs_json: Option<String>,
    skip_composites: bool,
    publish_mode: u8,
) -> Result<String, JsValue> {
    let seeds: Vec<SmolStr> = parse_string_list_json(seed_glyphs_json)?
        .into_iter()
        .map(SmolStr::from)
        .collect();
    if seeds.is_empty() {
        return Ok("[]".to_string());
    }
    let allowed: Option<HashSet<SmolStr>> = match allowed_glyphs_json {
        Some(ref j) if !j.is_empty() => Some(
            parse_string_list_json(j)?
                .into_iter()
                .map(SmolStr::from)
                .collect(),
        ),
        _ => None,
    };
    let preserve: Option<HashSet<SmolStr>> = match preserve_glyphs_json {
        Some(ref j) if !j.is_empty() => Some(
            parse_string_list_json(j)?
                .into_iter()
                .map(SmolStr::from)
                .collect(),
        ),
        _ => None,
    };
    let skip_self: Option<HashSet<SmolStr>> = match skip_self_glyphs_json {
        Some(ref j) if !j.is_empty() => Some(
            parse_string_list_json(j)?
                .into_iter()
                .map(SmolStr::from)
                .collect(),
        ),
        _ => None,
    };
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let opts = counterpunch_core::recomposition::RecomposeOptions {
            allowed_glyphs: allowed.as_ref(),
            preserve_glyphs: preserve.as_ref(),
            skip_self_glyphs: skip_self.as_ref(),
            skip_composites,
        };
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                counterpunch_core::recomposition::recompose_cascade_with_options(
                    layer,
                    &seeds,
                    station_id.as_deref(),
                    &maps,
                    &opts,
                )
            })
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let out: Vec<&str> = cascaded.iter().map(|s| s.as_str()).collect();
        serde_json::to_string(&out).map_err(err_to_js)
    })
}

/// Shared helper: build compact before/after per-layer diffs for all glyphs in `cascaded`.
fn collect_cascade_layer_diffs(
    doc: &RustDoc,
    prev_shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    cascaded: &std::collections::BTreeSet<SmolStr>,
) -> Vec<serde_json::Value> {
    let mut diffs: Vec<serde_json::Value> = Vec::new();
    for name in cascaded {
        let Some(&glyph_idx) = doc.glyph_index.get(name.as_str()) else {
            continue;
        };
        let Some(before_g) = prev_shared.get_glyph(name.as_str()) else {
            continue;
        };
        let Some(after_g) = doc.glyphs[glyph_idx].as_typed_arc() else {
            continue;
        };
        for (layer_idx, (bl, al)) in
            before_g.layers.iter().zip(after_g.layers.iter()).enumerate()
        {
            let width_changed = (bl.width - al.width).abs() > 1e-6;
            let mut comp_diffs: Vec<serde_json::Value> = Vec::new();
            let mut node_diffs: Vec<serde_json::Value> = Vec::new();
            let mut anchor_diffs: Vec<serde_json::Value> = Vec::new();

            for (shape_idx, (bs, as_)) in
                bl.shapes.iter().zip(al.shapes.iter()).enumerate()
            {
                match (bs, as_) {
                    (babelfont::Shape::Component(bc), babelfont::Shape::Component(ac)) => {
                        if (bc.transform.translation.0 - ac.transform.translation.0).abs() > 1e-6
                            || (bc.transform.translation.1 - ac.transform.translation.1).abs()
                                > 1e-6
                        {
                            let old_t = serde_json::json!({
                                "translation": [bc.transform.translation.0, bc.transform.translation.1],
                                "scale": [bc.transform.scale.0, bc.transform.scale.1],
                                "rotation": bc.transform.rotation,
                                "skew": [bc.transform.skew.0, bc.transform.skew.1],
                                "order": bc.transform.order,
                            });
                            let new_t = serde_json::json!({
                                "translation": [ac.transform.translation.0, ac.transform.translation.1],
                                "scale": [ac.transform.scale.0, ac.transform.scale.1],
                                "rotation": ac.transform.rotation,
                                "skew": [ac.transform.skew.0, ac.transform.skew.1],
                                "order": ac.transform.order,
                            });
                            comp_diffs.push(serde_json::json!([shape_idx, old_t, new_t]));
                        }
                    }
                    (babelfont::Shape::Path(bp), babelfont::Shape::Path(ap)) => {
                        for (bn, an) in bp.nodes.iter().zip(ap.nodes.iter()) {
                            if (bn.x - an.x).abs() > 1e-6 || (bn.y - an.y).abs() > 1e-6 {
                                if let Some(ref nid) = an.id {
                                    node_diffs.push(serde_json::json!([
                                        nid,
                                        format!("{} {}", bn.x, bn.y),
                                        format!("{} {}", an.x, an.y),
                                    ]));
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }

            for (anchor_idx, (ba, aa)) in
                bl.anchors.iter().zip(al.anchors.iter()).enumerate()
            {
                if (ba.x - aa.x).abs() > 1e-6 || (ba.y - aa.y).abs() > 1e-6 {
                    anchor_diffs.push(serde_json::json!([
                        anchor_idx, ba.x, ba.y, aa.x, aa.y
                    ]));
                }
            }

            if width_changed
                || !comp_diffs.is_empty()
                || !node_diffs.is_empty()
                || !anchor_diffs.is_empty()
            {
                diffs.push(serde_json::json!({
                    "glyphIdx": glyph_idx,
                    "layerIdx": layer_idx,
                    "glyphName": name.as_str(),
                    "layerId": al.id.as_deref(),
                    "oldWidth": if width_changed { Some(bl.width) } else { None },
                    "newWidth": if width_changed { Some(al.width) } else { None },
                    "compDiffs": comp_diffs,
                    "nodeDiffs": node_diffs,
                    "anchorDiffs": anchor_diffs,
                }));
            }
        }
    }
    diffs
}

/// Same as `doc_recompose_cascade_ex`, but also returns compact before/after
/// per-layer diffs (using `FontLayer`'s zero-copy `Arc<SharedUnifiedFont>`
/// before snapshot) so `PatchSyncEngine` can record derived edits without
/// running any TS recomposition or metrics-key loops.
#[wasm_bindgen]
pub fn doc_recompose_cascade_with_diff(
    handle: u32,
    seed_glyphs_json: &str,
    station_id: Option<String>,
    allowed_glyphs_json: Option<String>,
    preserve_glyphs_json: Option<String>,
    skip_self_glyphs_json: Option<String>,
    skip_composites: bool,
    publish_mode: u8,
) -> Result<String, JsValue> {
    let seeds: Vec<SmolStr> = parse_string_list_json(seed_glyphs_json)?
        .into_iter()
        .map(SmolStr::from)
        .collect();
    if seeds.is_empty() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    let allowed: Option<HashSet<SmolStr>> = match allowed_glyphs_json {
        Some(ref j) if !j.is_empty() => Some(
            parse_string_list_json(j)?
                .into_iter()
                .map(SmolStr::from)
                .collect(),
        ),
        _ => None,
    };
    let preserve: Option<HashSet<SmolStr>> = match preserve_glyphs_json {
        Some(ref j) if !j.is_empty() => Some(
            parse_string_list_json(j)?
                .into_iter()
                .map(SmolStr::from)
                .collect(),
        ),
        _ => None,
    };
    let skip_self: Option<HashSet<SmolStr>> = match skip_self_glyphs_json {
        Some(ref j) if !j.is_empty() => Some(
            parse_string_list_json(j)?
                .into_iter()
                .map(SmolStr::from)
                .collect(),
        ),
        _ => None,
    };
    with_doc_mut_result(
        handle,
        || r#"{"mutated":[],"diffs":[]}"#.to_string(),
        |doc| {
            let prev_shared = doc.to_shared_unified_arc().map_err(err_to_js)?;
            let maps = doc.dependency_maps().map_err(err_to_js)?;
            let opts = counterpunch_core::recomposition::RecomposeOptions {
                allowed_glyphs: allowed.as_ref(),
                preserve_glyphs: preserve.as_ref(),
                skip_self_glyphs: skip_self.as_ref(),
                skip_composites,
            };
            let (cascaded, modified) = doc
                .with_layer_mut(|layer| {
                    counterpunch_core::recomposition::recompose_cascade_with_options(
                        layer,
                        &seeds,
                        station_id.as_deref(),
                        &maps,
                        &opts,
                    )
                })
                .map_err(err_to_js)?;
            publish_modified_glyphs_from_doc(doc, &modified, publish_mode);

            let diffs = collect_cascade_layer_diffs(doc, &prev_shared, &cascaded);
            let mutated: Vec<&str> = cascaded.iter().map(|s| s.as_str()).collect();
            serde_json::to_string(&serde_json::json!({
                "mutated": mutated,
                "diffs": diffs,
            }))
            .map_err(err_to_js)
        },
    )
}

/// Same as `doc_recompose_for_kerning_pair`, returning compact per-layer diffs
/// so `PatchSyncEngine` can record derived edits when recording is active.
#[wasm_bindgen]
pub fn doc_recompose_for_kerning_pair_with_diff(
    handle: u32,
    first_key: &str,
    second_key: &str,
    station_id: Option<String>,
    publish_mode: u8,
) -> Result<String, JsValue> {
    with_doc_mut_result(
        handle,
        || r#"{"mutated":[],"diffs":[]}"#.to_string(),
        |doc| {
            let prev_shared = doc.to_shared_unified_arc().map_err(err_to_js)?;
            let (cascaded, modified) = doc
                .with_layer_mut(|layer| {
                    counterpunch_core::recomposition::recompose_for_kerning_pair(
                        layer,
                        first_key,
                        second_key,
                        station_id.as_deref(),
                    )
                })
                .map_err(err_to_js)?;
            publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
            let diffs = collect_cascade_layer_diffs(doc, &prev_shared, &cascaded);
            let mutated: Vec<&str> = cascaded.iter().map(|s| s.as_str()).collect();
            serde_json::to_string(&serde_json::json!({
                "mutated": mutated,
                "diffs": diffs,
            }))
            .map_err(err_to_js)
        },
    )
}

/// Same as `doc_recompose_for_kerning_group_membership`, returning compact per-layer diffs
/// so `PatchSyncEngine` can record derived edits when recording is active.
#[wasm_bindgen]
pub fn doc_recompose_for_kerning_group_membership_with_diff(
    handle: u32,
    glyph_names_json: &str,
    publish_mode: u8,
) -> Result<String, JsValue> {
    let names: Vec<SmolStr> = parse_string_list_json(glyph_names_json)?
        .into_iter()
        .map(SmolStr::from)
        .collect();
    if names.is_empty() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    with_doc_mut_result(
        handle,
        || r#"{"mutated":[],"diffs":[]}"#.to_string(),
        |doc| {
            let prev_shared = doc.to_shared_unified_arc().map_err(err_to_js)?;
            let (cascaded, modified) = doc
                .with_layer_mut(|layer| {
                    counterpunch_core::recomposition::recompose_for_kerning_group_membership(
                        layer, &names,
                    )
                })
                .map_err(err_to_js)?;
            publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
            let diffs = collect_cascade_layer_diffs(doc, &prev_shared, &cascaded);
            let mutated: Vec<&str> = cascaded.iter().map(|s| s.as_str()).collect();
            serde_json::to_string(&serde_json::json!({
                "mutated": mutated,
                "diffs": diffs,
            }))
            .map_err(err_to_js)
        },
    )
}

/// Compute canonical automatic composition layout for a single drawing in Rust.
#[wasm_bindgen]
pub fn doc_get_automatic_composition_layout(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    allow_manual: bool,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok("null".to_string());
        };
        let layout = doc
            .with_layer(|layer| {
                let g = layer.get_glyph(glyph_name.as_str())?;
                let d = g.layers.get(layer_idx)?;
                if !allow_manual && !counterpunch_core::recomposition::is_automatic_aligned_drawing(d)
                {
                    return None;
                }
                counterpunch_core::recomposition::compute_automatic_layout(layer, g, d)
            })
            .map_err(err_to_js)?;
        match layout {
            Some(l) => {
                let placements: Vec<serde_json::Value> = l
                    .placements
                    .iter()
                    .map(|p| {
                        serde_json::json!({
                            "translationX": p.tx,
                            "translationY": p.ty,
                            "attached": p.attached,
                            "hasAttachment": p.has_attachment,
                        })
                    })
                    .collect();
                let base_bounds = l.base_bounds.map(|[x0, y0, x1, y1]| {
                    serde_json::json!({
                        "minX": x0,
                        "minY": y0,
                        "maxX": x1,
                        "maxY": y1,
                        "width": x1 - x0,
                        "height": y1 - y0,
                    })
                });
                serde_json::to_string(&serde_json::json!({
                    "placements": placements,
                    "baseBounds": base_bounds,
                    "baseAdvanceWidth": l.base_advance_width,
                    "derivedWidth": l.derived_width,
                }))
                .map_err(err_to_js)
            }
            None => Ok("null".to_string()),
        }
    })
}

/// Return ordered candidate target anchor names for component `comp_idx` in an
/// automatic-aligned drawing, computed in canonical Rust.
#[wasm_bindgen]
pub fn doc_get_automatic_component_target_anchor_options(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    comp_idx: usize,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok("[]".to_string());
        };
        let options = doc
            .with_layer(|layer| {
                let Some(g) = layer.get_glyph(glyph_name.as_str()) else {
                    return Vec::new();
                };
                let Some(d) = g.layers.get(layer_idx) else {
                    return Vec::new();
                };
                counterpunch_core::recomposition::automatic_component_target_anchor_options(
                    layer, g, d, comp_idx,
                )
            })
            .map_err(err_to_js)?;
        serde_json::to_string(&options).map_err(err_to_js)
    })
}

/// Delete nodes from a path in Rust using canonical `babelfont::Path::delete_keeping_shape`
/// (`join_bez` curve fitting). Returns JSON array of surviving nodes.
#[wasm_bindgen]
pub fn doc_path_delete_keeping_shape(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    node_indices_json: &str,
    tolerance: f64,
) -> Result<bool, JsValue> {
    let indices: Vec<usize> = serde_json::from_str(node_indices_json).map_err(err_to_js)?;
    if indices.is_empty() {
        return Ok(false);
    }
    with_doc_mut_result(handle, || false, |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok(false);
        };
        let (changed, _) = doc
            .with_layer_mut(|layer| {
                let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) else {
                    return false;
                };
                let Some(d) = g.layers.get_mut(layer_idx) else {
                    return false;
                };
                let Some(babelfont::Shape::Path(p)) = d.shapes.get_mut(shape_idx) else {
                    return false;
                };
                let tol = if tolerance.is_finite() && tolerance > 0.0 {
                    tolerance
                } else {
                    1000.0
                };
                p.delete_keeping_shape(&indices, tol).is_ok()
            })
            .map_err(err_to_js)?;
        Ok(changed)
    })
}

/// Reverse a path's contour direction in place inside `RustDoc`.
#[wasm_bindgen]
pub fn doc_path_reverse(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
) -> Result<bool, JsValue> {
    with_doc_mut_result(handle, || false, |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok(false);
        };
        let (changed, _) = doc
            .with_layer_mut(|layer| {
                let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) else {
                    return false;
                };
                let Some(d) = g.layers.get_mut(layer_idx) else {
                    return false;
                };
                let Some(babelfont::Shape::Path(p)) = d.shapes.get_mut(shape_idx) else {
                    return false;
                };
                p.reverse();
                true
            })
            .map_err(err_to_js)?;
        Ok(changed)
    })
}

/// Split segment `segment_idx` at parameter `t ∈ (0, 1)` in place inside `RustDoc`.
/// Returns the inserted on-curve node index, or `-1` on failure.
#[wasm_bindgen]
pub fn doc_path_insert_node(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    segment_idx: usize,
    t: f64,
) -> Result<i32, JsValue> {
    with_doc_mut_result(handle, || -1, |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok(-1);
        };
        let (inserted, _) = doc
            .with_layer_mut(|layer| {
                let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) else {
                    return None;
                };
                let Some(d) = g.layers.get_mut(layer_idx) else {
                    return None;
                };
                let Some(babelfont::Shape::Path(p)) = d.shapes.get_mut(shape_idx) else {
                    return None;
                };
                counterpunch_core::path_ops::insert_node_on_segment(p, segment_idx, t)
            })
            .map_err(err_to_js)?;
        Ok(inserted.map(|i| i as i32).unwrap_or(-1))
    })
}

/// Convert straight `Line` segment `segment_idx` into a cubic `Curve` in place.
#[wasm_bindgen]
pub fn doc_path_curve_segment(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    segment_idx: usize,
) -> Result<bool, JsValue> {
    with_doc_mut_result(handle, || false, |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok(false);
        };
        let (changed, _) = doc
            .with_layer_mut(|layer| {
                let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) else {
                    return false;
                };
                let Some(d) = g.layers.get_mut(layer_idx) else {
                    return false;
                };
                let Some(babelfont::Shape::Path(p)) = d.shapes.get_mut(shape_idx) else {
                    return false;
                };
                counterpunch_core::path_ops::curve_line_segment(p, segment_idx)
            })
            .map_err(err_to_js)?;
        Ok(changed)
    })
}

/// Collapse curve segment `segment_idx` back to a straight `Line` in place.
#[wasm_bindgen]
pub fn doc_path_collapse_segment(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    segment_idx: usize,
) -> Result<bool, JsValue> {
    with_doc_mut_result(handle, || false, |doc| {
        let Some(glyph_name) = doc.glyphs.get(glyph_idx).and_then(|s| s.name()).map(SmolStr::new)
        else {
            return Ok(false);
        };
        let (changed, _) = doc
            .with_layer_mut(|layer| {
                let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) else {
                    return false;
                };
                let Some(d) = g.layers.get_mut(layer_idx) else {
                    return false;
                };
                let Some(babelfont::Shape::Path(p)) = d.shapes.get_mut(shape_idx) else {
                    return false;
                };
                counterpunch_core::path_ops::collapse_segment_to_line(p, segment_idx)
            })
            .map_err(err_to_js)?;
        Ok(changed)
    })
}

/// Encode a `GeometryTopology` JSON string into its canonical compact string
/// representation using `counterpunch_core::drawing_geometry`.
#[wasm_bindgen]
pub fn ydoc_encode_geometry_topology(topology_json: &str) -> Result<String, JsValue> {
    let topology: counterpunch_core::drawing_geometry::GeometryTopology =
        serde_json::from_str(topology_json).map_err(err_to_js)?;
    counterpunch_core::drawing_geometry::encode_geometry_topology(&topology).map_err(err_to_js)
}

/// Decode a compact `GeometryTopology` string back to JSON using
/// `counterpunch_core::drawing_geometry`.
#[wasm_bindgen]
pub fn ydoc_decode_geometry_topology(raw: &str) -> Result<String, JsValue> {
    let topology =
        counterpunch_core::drawing_geometry::decode_geometry_topology(raw).map_err(err_to_js)?;
    serde_json::to_string(&topology).map_err(err_to_js)
}
