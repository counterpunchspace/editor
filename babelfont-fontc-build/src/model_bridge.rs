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
use crate::js_pieces::{
    in_bytes, in_update, js_text, out_bytes, out_bytes_with, InBytes, OutBytes, OutText,
};
use counterpunch_core::yjs_utils::EncodedUpdate;
use yrs::{Array, ArrayPrelim, GetString, Map, MapPrelim, Text, TextPrelim, Transact};

fn to_json_js<T: serde::Serialize + ?Sized>(val: &T) -> Result<String, JsValue> {
    counterpunch_core::ydoc::to_json_string_presized(val).map_err(err_to_js)
}

fn from_json_js<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, JsValue> {
    serde_json::from_str(raw).map_err(err_to_js)
}

fn geom_err_to_js(err: counterpunch_core::drawing_geometry::GeometryReadError) -> JsValue {
    let prefix = if err.is_integrity() {
        "INTEGRITY:"
    } else {
        "TYPE:"
    };
    JsValue::from_str(&format!("{prefix}{}", err.message()))
}

fn parse_smolstr_list_json(raw: &str) -> Result<Vec<SmolStr>, JsValue> {
    Ok(parse_string_list_json(raw)?
        .into_iter()
        .map(SmolStr::from)
        .collect())
}

fn with_deleted_glyph_set<R>(
    deleted_json: &str,
    f: impl FnOnce(&HashSet<&str>) -> R,
) -> Result<R, JsValue> {
    let names: Vec<String> = from_json_js(deleted_json)?;
    let set: HashSet<&str> = names.iter().map(String::as_str).collect();
    Ok(f(&set))
}

thread_local! {
    /// Lossless CoW Rust-owned document store backing `babelfont-model.ts`
    /// and `patch-sync-engine.ts` (zero JS `_data` / `_fontJson` heap copies).
    static DOC_STORE: RefCell<RustDocStore> = RefCell::new(RustDocStore::new());
}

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

static SHARED_ACTIVE_FONT_PUBLISH_SEQ: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// Allocate a strictly monotonic sequence number for a new `SHARED_ACTIVE_FONT`
/// snapshot so compile caches and fast-TTF patch can verify exact snapshot identity.
pub fn next_shared_active_font_publish_seq() -> u64 {
    SHARED_ACTIVE_FONT_PUBLISH_SEQ.fetch_add(1, Ordering::AcqRel) + 1
}

/// CW-22: Atomic snapshot bundling shared transient preview glyphs with their
/// monotonic generation so main-thread publishes and worker clears never race
/// across two separate atomics.
pub struct SharedPreviewSnapshot {
    pub generation: u64,
    pub glyphs: HashMap<String, Arc<babelfont::Glyph>>,
}

static SHARED_PREVIEW_NEXT_GEN: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);

pub fn next_shared_preview_generation() -> u64 {
    SHARED_PREVIEW_NEXT_GEN.fetch_add(1, Ordering::AcqRel)
}

/// Shared transient preview glyphs published by the main thread during live
/// drags so the worker can stage `PREVIEW_OVERLAY` directly from shared memory
/// without serializing layer geometry through `postMessage`.
pub static SHARED_PREVIEW_GLYPHS: LazyLock<ArcSwapOption<SharedPreviewSnapshot>> =
    LazyLock::new(ArcSwapOption::empty);

/// CW-22: Atomically clear `SHARED_PREVIEW_GLYPHS` only if its current snapshot
/// has `generation == expected_gen`, preventing a stale drag #1 worker clear
/// from wiping drag #2's freshly published preview glyphs.
pub fn clear_shared_preview_glyphs_if_generation(expected_gen: u64) -> bool {
    let mut cleared = false;
    SHARED_PREVIEW_GLYPHS.rcu(|current| {
        if current
            .as_deref()
            .is_some_and(|snap| snap.generation == expected_gen)
        {
            cleared = true;
            None
        } else {
            cleared = false;
            current.clone()
        }
    });
    cleared
}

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
    crate::lock_unpoisoned(&HARFRUST_FONTS)
}

use crate::err_to_js;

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
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        store.assert_handle_writable(handle).map_err(err_to_js)?;
        match store.get_mut(handle) {
            Some(doc) => f(doc),
            None => Ok(default()),
        }
    })
}

/// Read-only `FontLayer` query helper: uses `store.with_layer_read` so lazy
/// read caches can populate without checking `assert_handle_writable`, allowing
/// read-only queries to succeed while the sandbox write guard is active.
fn with_doc_read_layer_result<R>(
    handle: u32,
    default: impl FnOnce() -> R,
    f: impl FnOnce(&counterpunch_core::FontLayer) -> Result<R, JsValue>,
) -> Result<R, JsValue> {
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        match store.with_layer_read(handle, f).map_err(err_to_js)? {
            Some(res) => res,
            None => Ok(default()),
        }
    })
}

fn assert_yrs_writable() -> Result<(), JsValue> {
    DOC_STORE.with(|cell| {
        if cell.borrow().is_sandbox_guard_active() {
            Err(err_to_js(
                "Yjs document editing is locked by the sandbox write guard.",
            ))
        } else {
            Ok(())
        }
    })
}

/// Enter Rust-enforced sandbox write-guard mode. While active, only
/// `allowed_handle` (and child handles opened/copied during the guard) may be
/// mutated or closed in `DOC_STORE`, and all `SHARED_ACTIVE_FONT` / `YRS_DOC_ARENA`
/// mutations are rejected. Exiting requires the exact matching non-empty `token`.
#[wasm_bindgen]
pub fn doc_enter_sandbox_write_guard(allowed_handle: u32, token: String) -> Result<(), JsValue> {
    DOC_STORE.with(|cell| {
        cell.borrow_mut()
            .enter_sandbox_write_guard(allowed_handle, token)
            .map_err(err_to_js)
    })
}

/// Exit Rust-enforced sandbox write-guard mode. Fails unless `token` matches.
#[wasm_bindgen]
pub fn doc_exit_sandbox_write_guard(token: String) -> Result<(), JsValue> {
    DOC_STORE.with(|cell| {
        cell.borrow_mut()
            .exit_sandbox_write_guard(&token)
            .map_err(err_to_js)
    })
}

/// Returns true while the Rust sandbox write-guard is active.
#[wasm_bindgen]
pub fn doc_is_sandbox_write_guard_active() -> bool {
    DOC_STORE.with(|cell| cell.borrow().is_sandbox_guard_active())
}

/// CW-128: Atomically merge updated glyph `Arc`s into `SHARED_ACTIVE_FONT` via
/// `ArcSwapOption::rcu` so concurrent publishes never clobber each other.
/// CW-291 / CW-295 / CW-299: Patch `SHARED_ACTIVE_FONT` via `rcu` for glyph
/// updates, order-preserving deletions (`retain`), and indexed insertions
/// (tail appends in O(1), non-tail undo re-insertions spliced in ascending
/// `doc_idx` order with in-place `glyph_index` rebuild — zero `Glyph` clones).
fn patch_shared_active_font_arcs_and_deletions(
    updated_arcs: &[Arc<babelfont::Glyph>],
    inserted_arcs: &[(usize, Arc<babelfont::Glyph>)],
    deleted_names: &[SmolStr],
    push_to_universe: bool,
    min_revision: u64,
    meta_revision: Option<u64>,
    updated_header: Option<(u64, &Arc<babelfont::Font>)>,
) -> Option<u64> {
    let mut final_rev = None;
    SHARED_ACTIVE_FONT.rcu(|current| {
        let Some(prev) = current.as_deref() else {
            final_rev = None;
            return None;
        };
        let mut next = prev.clone();
        if !deleted_names.is_empty() {
            let deleted_set: HashSet<&str> = deleted_names.iter().map(|s| s.as_str()).collect();
            let prev_len = next.glyphs.len();
            next.glyphs.retain(|g| !deleted_set.contains(g.name.as_str()));
            if next.glyphs.len() != prev_len {
                let index_mut = Arc::make_mut(&mut next.glyph_index);
                index_mut.clear();
                for (idx, g) in next.glyphs.iter().enumerate() {
                    index_mut.insert(g.name.clone(), idx);
                }
            }
            if next.glyph_universe.iter().any(|n| deleted_set.contains(n.as_str())) {
                Arc::make_mut(&mut next.glyph_universe)
                    .retain(|n| !deleted_set.contains(n.as_str()));
            }
        }
        for g_arc in updated_arcs {
            if let Some(&idx) = next.glyph_index.get(g_arc.name.as_str()) {
                next.glyphs[idx] = Arc::clone(g_arc);
            } else {
                let idx = next.glyphs.len();
                Arc::make_mut(&mut next.glyph_index).insert(g_arc.name.clone(), idx);
                if push_to_universe && !next.glyph_universe.iter().any(|n| n == &g_arc.name) {
                    Arc::make_mut(&mut next.glyph_universe).push(g_arc.name.clone());
                }
                next.glyphs.push(Arc::clone(g_arc));
            }
        }
        if !inserted_arcs.is_empty() {
            let mut sorted_inserts: Vec<(usize, &Arc<babelfont::Glyph>)> = inserted_arcs
                .iter()
                .map(|(idx, arc)| (*idx, arc))
                .collect();
            sorted_inserts.sort_by_key(|(idx, _)| *idx);
            let mut needs_index_rebuild = false;
            for (target_idx, g_arc) in sorted_inserts {
                if !needs_index_rebuild {
                    if let Some(&existing_idx) = next.glyph_index.get(g_arc.name.as_str()) {
                        next.glyphs[existing_idx] = Arc::clone(g_arc);
                        continue;
                    }
                } else if let Some(existing) =
                    next.glyphs.iter_mut().find(|g| g.name == g_arc.name)
                {
                    *existing = Arc::clone(g_arc);
                    continue;
                }
                let pos = target_idx.min(next.glyphs.len());
                if pos == next.glyphs.len() {
                    next.glyphs.push(Arc::clone(g_arc));
                    if !needs_index_rebuild {
                        Arc::make_mut(&mut next.glyph_index).insert(g_arc.name.clone(), pos);
                    }
                } else {
                    next.glyphs.insert(pos, Arc::clone(g_arc));
                    needs_index_rebuild = true;
                }
                if push_to_universe && !next.glyph_universe.iter().any(|n| n == &g_arc.name) {
                    Arc::make_mut(&mut next.glyph_universe).push(g_arc.name.clone());
                }
            }
            if needs_index_rebuild {
                let index_mut = Arc::make_mut(&mut next.glyph_index);
                index_mut.clear();
                for (idx, g) in next.glyphs.iter().enumerate() {
                    index_mut.insert(g.name.clone(), idx);
                }
            }
        }
        if let Some((hdr_rev, hdr_arc)) = updated_header {
            next.header = Arc::clone(hdr_arc);
            next.header_revision = hdr_rev;
        }
        if let Some(mr) = meta_revision {
            next.meta_revision = mr;
        }
        next.revision = min_revision.max(next.revision + 1);
        next.publish_seq = next_shared_active_font_publish_seq();
        final_rev = Some(next.revision);
        Some(Arc::new(next))
    });
    final_rev
}

fn merge_glyph_arcs_into_shared_active_font(
    updated_arcs: &[Arc<babelfont::Glyph>],
    push_to_universe: bool,
    min_revision: u64,
) -> Option<u64> {
    patch_shared_active_font_arcs_and_deletions(
        updated_arcs,
        &[],
        &[],
        push_to_universe,
        min_revision,
        None,
        None,
    )
}

fn pack_hydrated_glyph_shards(encoded_glyphs: Vec<(String, Vec<u8>)>) -> Vec<u8> {
    let mut out = Vec::with_capacity(encoded_glyphs.len() * 512 + 4);
    out.extend_from_slice(&(encoded_glyphs.len() as u32).to_le_bytes());
    for (gid, bytes) in encoded_glyphs {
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
pub fn doc_open_json(json: String) -> Result<u32, JsValue> {
    // CW-194: Parse JSON and drop the owned `String` BEFORE `RustDoc::from_value`
    // builds typed glyphs so raw JSON and `RustDoc` never overlap in WASM memory.
    let val: serde_json::Value = serde_json::from_str(&json).map_err(err_to_js)?;
    drop(json);
    DOC_STORE.with(|cell| cell.borrow_mut().open_value(val).map_err(err_to_js))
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
        if store.is_sandbox_guard_active() {
            return Err(err_to_js(
                "Font editing is locked by the sandbox write guard.",
            ));
        }
        let Some(doc) = store.get_mut(handle) else {
            return Ok(0.0);
        };
        if !merge_into_existing {
            let mut shared = doc.to_shared_active_font_arc().map_err(err_to_js)?;
            let rev = shared.revision as f64;
            Arc::make_mut(&mut shared).publish_seq = next_shared_active_font_publish_seq();
            SHARED_ACTIVE_FONT.store(Some(shared));
            return Ok(rev);
        }
        let mut next = (*doc.to_shared_active_font_arc().map_err(err_to_js)?).clone();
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
                    Arc::make_mut(&mut next.glyph_universe).retain(|name| live.contains(name.as_str()));
                }
                next.glyphs = merged_glyphs;
                next.glyph_index = Arc::new(merged_index);
            }
        let rev = next.revision as f64;
        next.publish_seq = next_shared_active_font_publish_seq();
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
    // CT-135 / CW-290 / CW-291 / CW-299: Snapshot `prev` counts & revisions, then split
    // `changed` into `(updated_arcs, inserted_arcs, deleted_names)` so glyph updates,
    // deletions, tail adds, and non-tail undo re-insertions all take the O(K) rcu fast path.
    let prev_len = prev.glyphs.len();
    let prev_header_rev = prev.header_revision;
    let prev_meta_rev = prev.meta_revision;
    let mut updated_arcs: Vec<Arc<babelfont::Glyph>> = Vec::with_capacity(changed.len());
    let mut inserted_arcs: Vec<(usize, Arc<babelfont::Glyph>)> = Vec::new();
    let mut deleted_names: Vec<SmolStr> = Vec::new();
    let mut seen_added: HashSet<String> = HashSet::new();
    let mut seen_deleted: HashSet<String> = HashSet::new();
    let mut doc_rev = 0u64;
    let mut doc_header_rev = 0u64;
    let mut doc_meta_rev = 0u64;
    let mut doc_len = 0usize;
    let mut all_valid = true;
    let mut retained_order_matches = true;
    let mut new_header: Option<(u64, Arc<babelfont::Font>)> = None;
    let mut header_err: Option<String> = None;
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        if store.is_sandbox_guard_active() {
            header_err = Some("Font editing is locked by the sandbox write guard.".to_string());
            return;
        }
        let Some(doc) = store.get_mut(handle) else {
            all_valid = false;
            return;
        };
        doc_rev = doc.revision;
        doc_header_rev = doc.header_revision;
        doc_meta_rev = doc.meta_revision;
        doc_len = doc.glyphs.len();
        for name in &changed {
            if let Some(&idx) = doc.glyph_index.get(name.as_str()) {
                if let Some(g_arc) = doc.glyphs[idx].to_babelfont_glyph_arc() {
                    if prev.glyph_index.contains_key(name.as_str()) {
                        // CW-138: Share exact lossless Arc<Glyph> with DOC_STORE (0 clones).
                        updated_arcs.push(g_arc);
                    } else if seen_added.insert(name.clone()) {
                        inserted_arcs.push((idx, g_arc));
                    }
                    continue;
                }
                all_valid = false;
                break;
            } else if prev.glyph_index.contains_key(name.as_str()) {
                if seen_deleted.insert(name.clone()) {
                    deleted_names.push(SmolStr::new(name.as_str()));
                }
            } else {
                all_valid = false;
                break;
            }
        }
        // CW-299: When `meta_revision` changed (e.g. `glyphOrder` updated alongside
        // glyph-add/delete/undo) or when non-tail insertions occurred, verify that
        // every retained glyph from `prev.glyphs` still appears in `doc.glyphs` in
        // strictly increasing index order. If existing glyphs were reordered, fall
        // back to full publish.
        if all_valid
            && !merge_into_existing
            && (prev_meta_rev != doc_meta_rev || !inserted_arcs.is_empty())
        {
            let mut last_doc_idx: Option<usize> = None;
            for g in &prev.glyphs {
                if seen_deleted.contains(g.name.as_str()) {
                    continue;
                }
                let Some(&doc_idx) = doc.glyph_index.get(g.name.as_str()) else {
                    retained_order_matches = false;
                    break;
                };
                if last_doc_idx.is_some_and(|prev_i| doc_idx <= prev_i) {
                    retained_order_matches = false;
                    break;
                }
                last_doc_idx = Some(doc_idx);
            }
        }
        // When header metadata changed alongside `changed_glyphs` (e.g. `component-add`
        // updating `first_kern_groups` and glyph `q` in one transaction), parse only
        // the header via `get_or_parse_cached_header()` and reuse all unchanged
        // `Arc<Glyph>` pointers from `prev` via `rcu`.
        let retained_len_inner = prev_len.saturating_sub(deleted_names.len());
        let expected_len_inner = retained_len_inner.saturating_add(seen_added.len());
        let meta_drift_disallowed_inner =
            prev_meta_rev != doc_meta_rev && (merge_into_existing || !retained_order_matches);
        let can_use_rcu = all_valid
            && !meta_drift_disallowed_inner
            && (merge_into_existing || (expected_len_inner == doc_len && retained_order_matches));
        if can_use_rcu && prev_header_rev != doc_header_rev {
            match doc.get_or_parse_cached_header() {
                Ok(h) => new_header = Some((doc_header_rev, h)),
                Err(e) => header_err = Some(e),
            }
        }
    });
    drop(prev_guard);
    if let Some(e) = header_err {
        return Err(err_to_js(e));
    }
    let retained_len = prev_len.saturating_sub(deleted_names.len());
    let expected_len = retained_len.saturating_add(seen_added.len());
    let meta_drift_disallowed =
        prev_meta_rev != doc_meta_rev && (merge_into_existing || !retained_order_matches);
    if !all_valid
        || meta_drift_disallowed
        || (!merge_into_existing && (expected_len != doc_len || !retained_order_matches))
    {
        return doc_publish_shared_active_font(handle, merge_into_existing);
    }
    let Some(rev) = patch_shared_active_font_arcs_and_deletions(
        &updated_arcs,
        &inserted_arcs,
        &deleted_names,
        true,
        doc_rev,
        Some(doc_meta_rev),
        new_header.as_ref().map(|(rev, hdr)| (*rev, hdr)),
    ) else {
        return doc_publish_shared_active_font(handle, merge_into_existing);
    };
    Ok(rev as f64)
}

/// Publish live-drag preview `Arc<babelfont::Glyph>` pointers into
/// `SHARED_PREVIEW_GLYPHS` in shared WASM memory (zero geometry cloning, zero
/// JSON across `postMessage`). Merges atomically via `rcu` so subsequent ticks
/// that only touch a subset of targets never wipe out earlier drag targets.
fn merge_and_store_shared_preview_glyphs<'a>(
    doc: &RustDoc,
    names: impl IntoIterator<Item = &'a str>,
    clear_if_empty: bool,
) -> usize {
    // CW-125: Pre-collect `(name, Arc<Glyph>)` entries and merge atomically via `rcu`.
    let mut entries: Vec<(String, Arc<babelfont::Glyph>)> = Vec::new();
    for name in names {
        if let Some(&idx) = doc.glyph_index.get(name) {
            if let Some(g_arc) = doc.glyphs[idx].to_babelfont_glyph_arc() {
                entries.push((name.to_string(), g_arc));
            }
        }
    }
    let published = entries.len();
    if entries.is_empty() {
        if clear_if_empty {
            SHARED_PREVIEW_GLYPHS.rcu(|prev| {
                if prev.as_deref().is_none_or(|p| p.glyphs.is_empty()) {
                    None
                } else {
                    prev.clone()
                }
            });
        }
        return 0;
    }
    SHARED_PREVIEW_GLYPHS.rcu(|prev_guard| {
        let mut map: std::collections::HashMap<String, Arc<babelfont::Glyph>> = prev_guard
            .as_deref()
            .map(|prev| {
                let mut cloned =
                    std::collections::HashMap::with_capacity(prev.glyphs.len() + entries.len());
                for (k, v) in prev.glyphs.iter() {
                    cloned.insert(k.clone(), Arc::clone(v));
                }
                cloned
            })
            .unwrap_or_else(|| std::collections::HashMap::with_capacity(entries.len()));
        for (name, g_arc) in &entries {
            map.insert(name.clone(), Arc::clone(g_arc));
        }
        Some(Arc::new(SharedPreviewSnapshot {
            generation: next_shared_preview_generation(),
            glyphs: map,
        }))
    });
    published
}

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
    let published = DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let Some(doc) = store.get(handle) else {
            return 0;
        };
        merge_and_store_shared_preview_glyphs(doc, names.iter().map(String::as_str), true)
    });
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

/// CW-229: Side-table mapping `(doc_handle, glyph_name)` to the live `YRS_DOC_ARENA`
/// handle that holds non-compile glyph/layer `format_specific` keys so `DOC_STORE`
/// and `SHARED_ACTIVE_FONT` never duplicate large editor-only metadata.
#[derive(Clone)]
struct YrsFsBackingEntry {
    yrs_handle: u32,
    glyph_backed: bool,
    all_layers_backed: bool,
    backed_layers: HashSet<String>,
    detached_layers: HashSet<String>,
}

impl YrsFsBackingEntry {
    fn is_layer_backed(&self, drawing_id: &str) -> bool {
        (self.all_layers_backed && !self.detached_layers.contains(drawing_id))
            || self.backed_layers.contains(drawing_id)
    }

    fn detach_layer(&mut self, drawing_id: &str) {
        self.detached_layers.insert(drawing_id.to_string());
        self.backed_layers.remove(drawing_id);
    }

    fn is_empty(&self) -> bool {
        !self.glyph_backed && !self.all_layers_backed && self.backed_layers.is_empty()
    }
}

thread_local! {
    static YRS_FS_BACKING: RefCell<HashMap<(u32, String), YrsFsBackingEntry>> =
        RefCell::new(HashMap::new());
}

fn doc_has_any_yrs_fs_backing(doc_handle: u32) -> bool {
    YRS_FS_BACKING.with(|cell| cell.borrow().keys().any(|(dh, _)| *dh == doc_handle))
}

fn yrs_fs_backing_entry(doc_handle: u32, glyph_name: &str) -> Option<YrsFsBackingEntry> {
    YRS_FS_BACKING.with(|cell| {
        cell.borrow()
            .get(&(doc_handle, glyph_name.to_string()))
            .cloned()
    })
}

fn doc_glyph_and_layer_identity(
    doc_handle: u32,
    glyph_idx: usize,
    layer_idx: Option<usize>,
) -> Option<(String, Option<String>)> {
    with_doc(doc_handle, |doc| {
        let slot = doc.glyphs.get(glyph_idx)?;
        let gname = slot.name()?.to_string();
        let did = match layer_idx {
            None => None,
            Some(li) => match slot {
                counterpunch_core::doc_store::GlyphSlot::Typed(t) => {
                    t.glyph.layers.get(li).and_then(|l| l.id.clone())
                }
                counterpunch_core::doc_store::GlyphSlot::Raw(v) => v
                    .get("layers")
                    .and_then(|ls| ls.get(li))
                    .and_then(|l| l.get("id"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
            },
        };
        Some((gname, did))
    })
    .flatten()
}

fn navigate_json_segs<'a>(
    mut cur: &'a serde_json::Value,
    segs: &[PathSeg],
) -> Option<&'a serde_json::Value> {
    for seg in segs {
        cur = match seg {
            PathSeg::Key(k) => cur.get(k.as_str())?,
            PathSeg::Index(i) => cur.get(*i)?,
        };
    }
    Some(cur)
}

/// CW-239: Mutate a `YRS_FS_BACKING` entry and prune it automatically if empty.
fn mutate_yrs_fs_backing_entry(
    doc_handle: u32,
    gname: &str,
    f: impl FnOnce(&mut YrsFsBackingEntry),
) {
    YRS_FS_BACKING.with(|cell| {
        let mut map = cell.borrow_mut();
        if let Some(entry) = map.get_mut(&(doc_handle, gname.to_string())) {
            f(entry);
            if entry.is_empty() {
                map.remove(&(doc_handle, gname.to_string()));
            }
        }
    });
}

/// CW-292: Resolve `segs[1]` (`PathSeg::Index` OR `PathSeg::Key`) via `doc.resolve_glyph_index`
/// and return `(glyph_idx, glyph_name, optional_layer_id)`.
fn doc_resolve_glyph_and_layer_identity(
    doc_handle: u32,
    glyph_seg: &PathSeg,
    layer_idx: Option<usize>,
) -> Option<(usize, String, Option<String>)> {
    with_doc(doc_handle, |doc| {
        let gi = doc.resolve_glyph_index(glyph_seg)?;
        let slot = doc.glyphs.get(gi)?;
        let gname = slot.name()?.to_string();
        let did = match layer_idx {
            None => None,
            Some(li) => match slot {
                counterpunch_core::doc_store::GlyphSlot::Typed(t) => {
                    t.glyph.layers.get(li).and_then(|l| l.id.clone())
                }
                counterpunch_core::doc_store::GlyphSlot::Raw(v) => v
                    .get("layers")
                    .and_then(|ls| ls.get(li))
                    .and_then(|l| l.get("id"))
                    .and_then(|id| id.as_str())
                    .map(String::from),
            },
        };
        Some((gi, gname, did))
    })
    .flatten()
}

/// CW-239 / CW-292: Resolve a glyph-level or layer-level `format_specific` path to
/// `(yrs_handle, Option<drawing_id>, tail_segs)` when backed by `YRS_FS_BACKING`.
fn resolve_backed_fs_target<'a>(
    handle: u32,
    segs: &'a [PathSeg],
) -> Option<(u32, Option<String>, &'a [PathSeg])> {
    if !doc_has_any_yrs_fs_backing(handle) {
        return None;
    }
    let (glyph_seg, layer_idx, tail) = match segs {
        [PathSeg::Key(g), seg1, PathSeg::Key(fs), tail @ ..]
            if g == "glyphs" && fs == "format_specific" =>
        {
            (seg1, None, tail)
        }
        [PathSeg::Key(g), seg1, PathSeg::Key(ls), PathSeg::Index(li), PathSeg::Key(fs), tail @ ..]
            if g == "glyphs" && ls == "layers" && fs == "format_specific" =>
        {
            (seg1, Some(*li), tail)
        }
        _ => return None,
    };
    let (_gi, gname, did) = doc_resolve_glyph_and_layer_identity(handle, glyph_seg, layer_idx)?;
    let entry = yrs_fs_backing_entry(handle, &gname)?;
    let backed = match layer_idx {
        None => entry.glyph_backed,
        Some(_) => did.as_deref().is_some_and(|id| entry.is_layer_backed(id)),
    };
    if !backed {
        return None;
    }
    Some((entry.yrs_handle, did, tail))
}

/// CW-239: Merge extra backed `format_specific` entries into a raw JSON object string.
fn merge_backed_fs_into_raw_json(
    raw: String,
    extra: serde_json::Map<String, serde_json::Value>,
) -> Result<String, String> {
    if extra.is_empty() {
        return Ok(raw);
    }
    let mut map = if raw.is_empty() {
        serde_json::Map::new()
    } else {
        match serde_json::from_str::<serde_json::Value>(&raw).map_err(|e| e.to_string())? {
            serde_json::Value::Object(m) => m,
            _ => return Ok(raw),
        }
    };
    merge_entries_into_fs_obj(&mut map, extra);
    counterpunch_core::ydoc::to_json_string_presized(&serde_json::Value::Object(map))
        .map_err(|e| e.to_string())
}

/// CW-229 / CW-239: Resolve a path pointing to (or inside) a non-compile `format_specific`
/// key backed by `YRS_DOC_ARENA`. Returns `None` when not backed or key absent.
fn resolve_backed_fs_key_value(doc_handle: u32, segs: &[PathSeg]) -> Option<serde_json::Value> {
    let (yrs_handle, did, tail) = resolve_backed_fs_target(doc_handle, segs)?;
    let [PathSeg::Key(key), rest @ ..] = tail else {
        return None;
    };
    if counterpunch_core::compile::is_compile_relevant_glyph_or_layer_fs_key(key.as_str()) {
        return None;
    }
    let root_val = with_yrs_doc_str(yrs_handle, |doc| {
        let gmap = doc.get_or_insert_map("glyph");
        let txn = doc.transact();
        Ok(counterpunch_core::ydoc_read::read_yglyph_fs_key(
            &txn,
            &gmap,
            did.as_deref(),
            key.as_str(),
        ))
    })
    .ok()
    .flatten()?;
    if rest.is_empty() {
        Some(root_val)
    } else {
        navigate_json_segs(&root_val, rest).cloned()
    }
}

fn read_backed_non_compile_entries(
    yrs_handle: u32,
    drawing_id: Option<&str>,
) -> serde_json::Map<String, serde_json::Value> {
    with_yrs_doc_str(yrs_handle, |doc| {
        let gmap = doc.get_or_insert_map("glyph");
        let txn = doc.transact();
        Ok(
            counterpunch_core::ydoc_read::read_yglyph_non_compile_fs_entries(
                &txn,
                &gmap,
                drawing_id,
            ),
        )
    })
    .unwrap_or_default()
}

fn merge_entries_into_fs_obj(
    target: &mut serde_json::Map<String, serde_json::Value>,
    entries: serde_json::Map<String, serde_json::Value>,
) {
    for (k, v) in entries {
        target.entry(k).or_insert(v);
    }
}

fn merge_backed_fs_into_target_obj(
    target: &mut serde_json::Map<String, serde_json::Value>,
    yrs_handle: u32,
    drawing_id: Option<&str>,
) {
    let extra = read_backed_non_compile_entries(yrs_handle, drawing_id);
    if extra.is_empty() {
        return;
    }
    let fs_val = target
        .entry("format_specific".to_string())
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    if let Some(fs_obj) = fs_val.as_object_mut() {
        merge_entries_into_fs_obj(fs_obj, extra);
    }
}

fn merge_backed_fs_into_layer_obj(
    layer_obj: &mut serde_json::Map<String, serde_json::Value>,
    entry: &YrsFsBackingEntry,
) {
    let Some(did) = layer_obj
        .get("id")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
    else {
        return;
    };
    if !entry.is_layer_backed(&did) {
        return;
    }
    merge_backed_fs_into_target_obj(layer_obj, entry.yrs_handle, Some(&did));
}

fn merge_backed_fs_into_glyph_obj(
    glyph_obj: &mut serde_json::Map<String, serde_json::Value>,
    entry: &YrsFsBackingEntry,
) {
    if entry.glyph_backed {
        merge_backed_fs_into_target_obj(glyph_obj, entry.yrs_handle, None);
    }
    if let Some(serde_json::Value::Array(layers)) = glyph_obj.get_mut("layers") {
        for layer in layers.iter_mut() {
            if let Some(lobj) = layer.as_object_mut() {
                merge_backed_fs_into_layer_obj(lobj, entry);
            }
        }
    }
}

/// CW-250: Parse `raw`, apply `f`, and re-serialize via `to_json_string_presized`
/// only when `f` returns `true`.
fn rewrite_json_value(
    raw: &str,
    f: impl FnOnce(&mut serde_json::Value) -> bool,
) -> Result<Option<String>, String> {
    let mut val: serde_json::Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if !f(&mut val) {
        return Ok(None);
    }
    counterpunch_core::ydoc::to_json_string_presized(&val)
        .map(Some)
        .map_err(|e| e.to_string())
}

/// CW-250: Read backed non-compile `format_specific` keys for a single glyph or layer
/// and merge them into `DOC_STORE[doc_handle]`. Returns `true` if anything was merged.
fn materialize_single_backed_fs(
    doc_handle: u32,
    gi: usize,
    layer_idx: Option<usize>,
    yrs_handle: u32,
    drawing_id: Option<&str>,
) -> bool {
    let extra = read_backed_non_compile_entries(yrs_handle, drawing_id);
    if extra.is_empty() {
        return false;
    }
    let _ = with_doc_mut(doc_handle, |doc| {
        doc.merge_non_compile_format_specific(gi, layer_idx, extra);
    });
    true
}

/// CW-229 / CW-235: Extract `(layer_idx, drawing_id)` pairs from a `GlyphSlot`
/// (supporting both `Typed` and `Raw`).
fn slot_layer_ids(slot: &counterpunch_core::doc_store::GlyphSlot) -> Vec<(usize, String)> {
    match slot {
        counterpunch_core::doc_store::GlyphSlot::Typed(t) => t
            .glyph
            .layers
            .iter()
            .enumerate()
            .filter_map(|(i, l)| l.id.clone().map(|id| (i, id)))
            .collect(),
        counterpunch_core::doc_store::GlyphSlot::Raw(v) => v
            .get("layers")
            .and_then(serde_json::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .enumerate()
                    .filter_map(|(i, l)| {
                        l.get("id")
                            .and_then(serde_json::Value::as_str)
                            .map(|id| (i, id.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default(),
    }
}

/// CW-229 / CW-235 / CW-250: Materialize all backed non-compile glyph & layer `format_specific`
/// keys for `(doc_handle, gname)` from `YRS_DOC_ARENA[entry.yrs_handle]` into `DOC_STORE`
/// if `gname` still exists in `DOC_STORE[doc_handle]`. Returns `Some(glyph_idx)` when
/// anything was materialized.
fn materialize_backing_entry_into_doc(
    doc_handle: u32,
    gname: &str,
    entry: &YrsFsBackingEntry,
) -> Option<usize> {
    let gi = with_doc(doc_handle, |doc| doc.glyph_index.get(gname).copied()).flatten()?;
    let mut materialized = false;
    if entry.glyph_backed {
        materialized |=
            materialize_single_backed_fs(doc_handle, gi, None, entry.yrs_handle, None);
    }
    materialized |= materialize_backed_layers_into_doc(doc_handle, gi, entry);
    materialized.then_some(gi)
}

/// CW-232 / CW-250: Materialize only backed layer `format_specific` keys for `(doc_handle, gi)`.
fn materialize_backed_layers_into_doc(
    doc_handle: u32,
    gi: usize,
    entry: &YrsFsBackingEntry,
) -> bool {
    let layer_ids: Vec<(usize, String)> = with_doc(doc_handle, |doc| {
        doc.glyphs.get(gi).map(slot_layer_ids).unwrap_or_default()
    })
    .unwrap_or_default();
    let mut materialized = false;
    for (li, lid) in layer_ids {
        if entry.is_layer_backed(&lid) {
            materialized |= materialize_single_backed_fs(
                doc_handle,
                gi,
                Some(li),
                entry.yrs_handle,
                Some(&lid),
            );
        }
    }
    materialized
}

/// CW-243: Republish updated `Arc<babelfont::Glyph>`s from `DOC_STORE[doc_handle]` into
/// `SHARED_ACTIVE_FONT` in unified mode (non-nested borrow discipline).
fn republish_doc_glyphs_to_shared_active_font(doc_handle: u32, glyph_indices: &[usize]) {
    if glyph_indices.is_empty()
        || !SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed)
        || SHARED_ACTIVE_FONT.load().is_none()
    {
        return;
    }
    let arcs_and_rev: Option<(Vec<Arc<babelfont::Glyph>>, u64)> = with_doc(doc_handle, |doc| {
        let arcs = glyph_indices
            .iter()
            .filter_map(|&gi| doc.glyphs.get(gi)?.to_babelfont_glyph_arc())
            .collect();
        (arcs, doc.revision)
    });
    if let Some((arcs, rev)) = arcs_and_rev {
        if !arcs.is_empty() {
            merge_glyph_arcs_into_shared_active_font(&arcs, false, rev);
        }
    }
}

/// CW-233: Return `true` if `doc_handle` currently has any `YRS_FS_BACKING` entries.
#[wasm_bindgen]
pub fn doc_has_yrs_fs_backing(doc_handle: u32) -> bool {
    doc_has_any_yrs_fs_backing(doc_handle)
}

/// CW-233: Materialize all `YRS_FS_BACKING` entries for `doc_handle` into `DOC_STORE`,
/// clear them from `YRS_FS_BACKING`, and republish updated `Arc<Glyph>`s into
/// `SHARED_ACTIVE_FONT` in unified mode so worker source/babelfont exports are 100% lossless.
#[wasm_bindgen]
pub fn doc_materialize_yrs_fs_backing(doc_handle: u32) -> bool {
    let entries: Vec<(String, YrsFsBackingEntry)> = YRS_FS_BACKING.with(|cell| {
        let mut map = cell.borrow_mut();
        let keys: Vec<(u32, String)> = map
            .keys()
            .filter(|(dh, _)| *dh == doc_handle)
            .cloned()
            .collect();
        keys.into_iter()
            .filter_map(|k| map.remove(&k).map(|e| (k.1, e)))
            .collect()
    });
    if entries.is_empty() {
        return false;
    }
    let mut updated_indices: Vec<usize> = Vec::new();
    for (gname, entry) in entries {
        if let Some(gi) = materialize_backing_entry_into_doc(doc_handle, &gname, &entry) {
            updated_indices.push(gi);
        }
    }
    if updated_indices.is_empty() {
        return false;
    }
    republish_doc_glyphs_to_shared_active_font(doc_handle, &updated_indices);
    true
}

/// CW-229: When splicing `["glyphs"]`, remove `YRS_FS_BACKING` entries ONLY for
/// the glyph(s) actually removed in `[start..start+delete_count]` (plus any
/// colliding inserted glyph names), preserving backing for all untouched glyphs.
fn detach_spliced_glyph_backing(
    doc_handle: u32,
    start: isize,
    delete_count: Option<usize>,
    inserted_items: &[serde_json::Value],
) {
    if !doc_has_any_yrs_fs_backing(doc_handle) {
        return;
    }
    let removed_names: Vec<String> = with_doc(doc_handle, |doc| {
        let len = doc.glyphs.len();
        let s = if start < 0 {
            len.saturating_sub(start.unsigned_abs())
        } else {
            (start as usize).min(len)
        };
        let end = match delete_count {
            Some(dc) => s.saturating_add(dc).min(len),
            None => len,
        };
        doc.glyphs[s..end]
            .iter()
            .filter_map(|slot| slot.name().map(str::to_string))
            .collect()
    })
    .unwrap_or_default();
    if removed_names.is_empty() && inserted_items.is_empty() {
        return;
    }
    YRS_FS_BACKING.with(|cell| {
        let mut map = cell.borrow_mut();
        for name in removed_names {
            map.remove(&(doc_handle, name));
        }
        for item in inserted_items {
            if let Some(name) = item.get("name").and_then(serde_json::Value::as_str) {
                map.remove(&(doc_handle, name.to_string()));
            }
        }
    });
}

/// CW-229: Materialize non-compile `format_specific` keys into `DOC_STORE` and detach
/// the affected backing entry before a local mutation/delete so local edits never lose
/// sibling keys and never get shadowed by stale `YRS_DOC_ARENA` data.
fn prepare_yrs_fs_backing_for_mutation(
    doc_handle: u32,
    segs: &[PathSeg],
    is_whole_replace_or_delete: bool,
) {
    if !doc_has_any_yrs_fs_backing(doc_handle) {
        return;
    }
    match segs {
        [PathSeg::Key(g)] if g == "glyphs" => {
            if is_whole_replace_or_delete {
                YRS_FS_BACKING.with(|cell| cell.borrow_mut().retain(|(dh, _), _| *dh != doc_handle));
            }
        }
        [PathSeg::Key(g), seg1, rest @ ..] if g == "glyphs" => {
            let layer_idx = match rest {
                [PathSeg::Key(ls), PathSeg::Index(li), ..] if ls == "layers" => Some(*li),
                _ => None,
            };
            let Some((gi, gname, did)) =
                doc_resolve_glyph_and_layer_identity(doc_handle, seg1, layer_idx)
            else {
                return;
            };
            let Some(entry) = yrs_fs_backing_entry(doc_handle, &gname) else {
                return;
            };
            match rest {
                [] => {
                    YRS_FS_BACKING.with(|cell| {
                        cell.borrow_mut().remove(&(doc_handle, gname));
                    });
                }
                [PathSeg::Key(k)] if k == "name" => {
                    // CW-239: Materialize everything before a glyph rename so no keys are lost.
                    materialize_backing_entry_into_doc(doc_handle, &gname, &entry);
                    YRS_FS_BACKING.with(|cell| {
                        cell.borrow_mut().remove(&(doc_handle, gname));
                    });
                }
                [PathSeg::Key(fs), sub @ ..] if fs == "format_specific" => {
                    if !entry.glyph_backed {
                        return;
                    }
                    if !(sub.is_empty() && is_whole_replace_or_delete) {
                        materialize_single_backed_fs(doc_handle, gi, None, entry.yrs_handle, None);
                    }
                    mutate_yrs_fs_backing_entry(doc_handle, &gname, |e| {
                        e.glyph_backed = false;
                    });
                }
                [PathSeg::Key(ls)] if ls == "layers" => {
                    // CW-232: When pushing or splicing `["glyphs", gi, "layers"]`,
                    // materialize backed layers first so untouched layers (and removed
                    // layers returned by `doc_array_splice_json`) retain their >32-key metadata.
                    if !is_whole_replace_or_delete {
                        materialize_backed_layers_into_doc(doc_handle, gi, &entry);
                    }
                    mutate_yrs_fs_backing_entry(doc_handle, &gname, |e| {
                        e.all_layers_backed = false;
                        e.backed_layers.clear();
                        e.detached_layers.clear();
                    });
                }
                [PathSeg::Key(ls), PathSeg::Index(_)] if ls == "layers" => {
                    if let Some(lid) = did {
                        mutate_yrs_fs_backing_entry(doc_handle, &gname, |e| {
                            e.detach_layer(&lid);
                        });
                    }
                }
                [PathSeg::Key(ls), PathSeg::Index(li), PathSeg::Key(id_key)]
                    if ls == "layers" && id_key == "id" =>
                {
                    // CW-232: Renaming a layer's `id` would strand `backed_layers` under
                    // the old id; materialize and detach it first.
                    if let Some(lid) = did {
                        if entry.is_layer_backed(&lid) {
                            materialize_single_backed_fs(
                                doc_handle,
                                gi,
                                Some(*li),
                                entry.yrs_handle,
                                Some(&lid),
                            );
                            mutate_yrs_fs_backing_entry(doc_handle, &gname, |e| {
                                e.detach_layer(&lid);
                            });
                        }
                    }
                }
                [PathSeg::Key(ls), PathSeg::Index(li), PathSeg::Key(fs), sub @ ..]
                    if ls == "layers" && fs == "format_specific" =>
                {
                    let Some(lid) = did else {
                        return;
                    };
                    if !entry.is_layer_backed(&lid) {
                        return;
                    }
                    if !(sub.is_empty() && is_whole_replace_or_delete) {
                        materialize_single_backed_fs(
                            doc_handle,
                            gi,
                            Some(*li),
                            entry.yrs_handle,
                            Some(&lid),
                        );
                    }
                    mutate_yrs_fs_backing_entry(doc_handle, &gname, |e| {
                        e.detach_layer(&lid);
                    });
                }
                _ => {}
            }
        }
        _ => {}
    }
}

#[wasm_bindgen]
pub fn doc_copy(handle: u32) -> Result<u32, JsValue> {
    let new_handle = DOC_STORE.with(|cell| cell.borrow_mut().copy_doc(handle).map_err(err_to_js))?;
    if doc_has_any_yrs_fs_backing(handle) {
        YRS_FS_BACKING.with(|cell| {
            let mut map = cell.borrow_mut();
            let cloned: Vec<(String, YrsFsBackingEntry)> = map
                .iter()
                .filter(|((dh, _), _)| *dh == handle)
                .map(|((_, gname), entry)| (gname.clone(), entry.clone()))
                .collect();
            for (gname, entry) in cloned {
                map.insert((new_handle, gname), entry);
            }
        });
    }
    Ok(new_handle)
}

#[wasm_bindgen]
pub fn doc_close(handle: u32) -> bool {
    let writable = DOC_STORE.with(|cell| cell.borrow().is_handle_writable(handle));
    if !writable {
        return false;
    }
    YRS_FS_BACKING.with(|cell| cell.borrow_mut().retain(|(dh, _), _| *dh != handle));
    DOC_STORE.with(|cell| cell.borrow_mut().close_doc(handle))
}

/// PM-298: Return a JSON array of `{ "name", "beforeIndex", "afterIndex" }` for ONLY
/// glyphs that were added, removed, or whose CoW `Arc` changed between two `RustDoc`
/// handles — O(1) pointer comparison per unchanged glyph, zero JSON serialization of
/// untouched glyphs.
#[wasm_bindgen]
pub fn doc_diff_changed_glyph_names(
    before_handle: u32,
    after_handle: u32,
) -> Result<String, JsValue> {
    let entries = DOC_STORE.with(|cell| {
        cell.borrow()
            .diff_changed_glyph_names(before_handle, after_handle)
            .map_err(err_to_js)
    })?;
    serde_json::to_string(&entries).map_err(|e| err_to_js(e.to_string()))
}

/// CW-248 / CW-262: Collect per-glyph JSON overrides ONLY for backed glyphs of `handle`,
/// preserving non-nested borrow discipline (`YRS_FS_BACKING -> DOC_STORE -> YRS_DOC_ARENA`).
fn collect_backed_glyph_overrides(handle: u32) -> Result<HashMap<usize, serde_json::Value>, String> {
    let backed_entries: Vec<(String, YrsFsBackingEntry)> = YRS_FS_BACKING.with(|cell| {
        cell.borrow()
            .iter()
            .filter(|((dh, _), _)| *dh == handle)
            .map(|((_, gname), entry)| (gname.clone(), entry.clone()))
            .collect()
    });
    let backed_glyphs: Vec<(usize, serde_json::Value, YrsFsBackingEntry)> = with_doc(handle, |doc| {
        backed_entries
            .into_iter()
            .filter_map(|(gname, entry)| {
                let &gi = doc.glyph_index.get(gname.as_str())?;
                let slot = doc.glyphs.get(gi)?;
                Some((gi, slot.to_value(), entry))
            })
            .collect()
    })
    .ok_or_else(|| format!("DocHandle {handle} not found"))?;
    let mut overrides: HashMap<usize, serde_json::Value> =
        HashMap::with_capacity(backed_glyphs.len());
    for (gi, mut gval, entry) in backed_glyphs {
        if let Some(gobj) = gval.as_object_mut() {
            merge_backed_fs_into_glyph_obj(gobj, &entry);
        }
        overrides.insert(gi, gval);
    }
    Ok(overrides)
}

fn doc_to_json_str(handle: u32) -> Result<String, String> {
    if !doc_has_any_yrs_fs_backing(handle) {
        return with_doc(handle, |doc| doc.to_json_string())
            .unwrap_or_else(|| Err(format!("DocHandle {handle} not found")));
    }
    let overrides = collect_backed_glyph_overrides(handle)?;
    with_doc(handle, |doc| doc.to_json_string_with_glyph_overrides(&overrides))
        .unwrap_or_else(|| Err(format!("DocHandle {handle} not found")))
}

#[wasm_bindgen]
pub fn doc_to_json(handle: u32) -> Result<String, JsValue> {
    doc_to_json_str(handle).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn doc_revision(handle: u32) -> f64 {
    with_doc(handle, |d| d.revision as f64).unwrap_or(0.0)
}

/// Another number after every write to the glyph; 0 when there is none.
#[wasm_bindgen]
pub fn doc_glyph_revision(handle: u32, glyph_name: &str) -> f64 {
    with_doc(handle, |d| d.glyph_revision(glyph_name).unwrap_or(0) as f64).unwrap_or(0.0)
}

#[wasm_bindgen]
pub fn doc_meta_revision(handle: u32) -> f64 {
    with_doc(handle, |d| d.meta_revision as f64).unwrap_or(0.0)
}

#[wasm_bindgen]
pub fn doc_topology_revision(handle: u32) -> f64 {
    with_doc(handle, |d| d.topology_revision as f64).unwrap_or(0.0)
}

fn doc_get_path_json_str(handle: u32, segs: &[PathSeg]) -> Result<String, String> {
    if segs.is_empty() {
        return doc_to_json_str(handle);
    }
    if let Some(val) = resolve_backed_fs_key_value(handle, segs) {
        return counterpunch_core::ydoc::to_json_string_presized(&val).map_err(|e| e.to_string());
    }
    // CW-262: Stream `["glyphs"]` directly with per-glyph overrides for backed glyphs,
    // avoiding the 3x peak (`raw` String + `serde_json::Value` DOM + re-serialized String).
    if matches!(segs, [PathSeg::Key(g)] if g == "glyphs") && doc_has_any_yrs_fs_backing(handle) {
        let overrides = collect_backed_glyph_overrides(handle)?;
        return with_doc(handle, |doc| {
            doc.glyphs_to_json_string_with_overrides(&overrides)
        })
        .unwrap_or_else(|| Ok(String::new()));
    }
    let raw = with_doc(handle, |doc| doc.get_path_json_string(segs))
        .transpose()
        .map_err(|e| e.to_string())?
        .flatten()
        .unwrap_or_default();
    if !doc_has_any_yrs_fs_backing(handle) {
        return Ok(raw);
    }
    match segs {
        [PathSeg::Key(g), PathSeg::Index(gi)] if g == "glyphs" && !raw.is_empty() => {
            if let Some((gname, _)) = doc_glyph_and_layer_identity(handle, *gi, None) {
                if let Some(entry) = yrs_fs_backing_entry(handle, &gname) {
                    if let Some(out) = rewrite_json_value(&raw, |val| {
                        let Some(gobj) = val.as_object_mut() else {
                            return false;
                        };
                        merge_backed_fs_into_glyph_obj(gobj, &entry);
                        true
                    })? {
                        return Ok(out);
                    }
                }
            }
        }
        [PathSeg::Key(g), PathSeg::Index(gi), PathSeg::Key(ls)]
            if g == "glyphs" && ls == "layers" && !raw.is_empty() =>
        {
            // CW-234 / CW-250: Merge backed `format_specific` keys into each layer in `["glyphs", gi, "layers"]`.
            if let Some((gname, _)) = doc_glyph_and_layer_identity(handle, *gi, None) {
                if let Some(entry) = yrs_fs_backing_entry(handle, &gname) {
                    if let Some(out) = rewrite_json_value(&raw, |val| {
                        let Some(layers) = val.as_array_mut() else {
                            return false;
                        };
                        for layer in layers.iter_mut() {
                            if let Some(lobj) = layer.as_object_mut() {
                                merge_backed_fs_into_layer_obj(lobj, &entry);
                            }
                        }
                        true
                    })? {
                        return Ok(out);
                    }
                }
            }
        }
        [PathSeg::Key(g), PathSeg::Index(gi), PathSeg::Key(ls), PathSeg::Index(li)]
            if g == "glyphs" && ls == "layers" && !raw.is_empty() =>
        {
            if let Some((gname, _)) = doc_glyph_and_layer_identity(handle, *gi, Some(*li)) {
                if let Some(entry) = yrs_fs_backing_entry(handle, &gname) {
                    if let Some(out) = rewrite_json_value(&raw, |val| {
                        let Some(lobj) = val.as_object_mut() else {
                            return false;
                        };
                        merge_backed_fs_into_layer_obj(lobj, &entry);
                        true
                    })? {
                        return Ok(out);
                    }
                }
            }
        }
        _ => {
            if let Some((yrs_handle, did, tail)) = resolve_backed_fs_target(handle, segs) {
                if tail.is_empty() {
                    let extra = read_backed_non_compile_entries(yrs_handle, did.as_deref());
                    return merge_backed_fs_into_raw_json(raw, extra);
                }
            }
        }
    }
    Ok(raw)
}

#[wasm_bindgen]
pub fn doc_get_path_json(handle: u32, path_json: &str) -> Result<String, JsValue> {
    let segs = parse_path_segs(path_json)?;
    doc_get_path_json_str(handle, &segs).map_err(err_to_js)
}

/// CW-191: Return JSON for `glyphs[glyph_idx]` omitting both glyph-level and
/// layer-level `format_specific` maps while preserving all other fields.
#[wasm_bindgen]
pub fn doc_get_glyph_light_json(handle: u32, glyph_idx: u32) -> Result<String, JsValue> {
    with_doc_result(handle, String::new, |doc| {
        Ok(doc
            .get_glyph_light_json_string(glyph_idx as usize)
            .unwrap_or_default())
    })
}

#[wasm_bindgen]
pub fn doc_set_path_json(handle: u32, path_json: &str, value_json: String) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let val: serde_json::Value = serde_json::from_str(&value_json).map_err(err_to_js)?;
    // CW-100: Drop raw JSON string immediately before mutating DOC_STORE.
    drop(value_json);
    prepare_yrs_fs_backing_for_mutation(handle, &segs, true);
    // CW-245 / CW-266 / CW-292: Also evict/detach any stale backing keyed under the new name or layer id.
    if doc_has_any_yrs_fs_backing(handle) {
        match segs.as_slice() {
            [PathSeg::Key(g), _] if g == "glyphs" => {
                if let Some(new_name) = val.get("name").and_then(serde_json::Value::as_str) {
                    YRS_FS_BACKING.with(|cell| {
                        cell.borrow_mut().remove(&(handle, new_name.to_string()));
                    });
                }
            }
            [PathSeg::Key(g), _, PathSeg::Key(k)] if g == "glyphs" && k == "name" => {
                if let Some(new_name) = val.as_str() {
                    YRS_FS_BACKING.with(|cell| {
                        cell.borrow_mut().remove(&(handle, new_name.to_string()));
                    });
                }
            }
            [PathSeg::Key(g), seg1, PathSeg::Key(ls), PathSeg::Index(_)]
                if g == "glyphs" && ls == "layers" =>
            {
                if let Some(new_id) = val.get("id").and_then(serde_json::Value::as_str) {
                    if let Some((_, gname, _)) =
                        doc_resolve_glyph_and_layer_identity(handle, seg1, None)
                    {
                        mutate_yrs_fs_backing_entry(handle, &gname, |e| e.detach_layer(new_id));
                    }
                }
            }
            [PathSeg::Key(g), seg1, PathSeg::Key(ls), PathSeg::Index(_), PathSeg::Key(id_k)]
                if g == "glyphs" && ls == "layers" && id_k == "id" =>
            {
                if let Some(new_id) = val.as_str() {
                    if let Some((_, gname, _)) =
                        doc_resolve_glyph_and_layer_identity(handle, seg1, None)
                    {
                        mutate_yrs_fs_backing_entry(handle, &gname, |e| e.detach_layer(new_id));
                    }
                }
            }
            _ => {}
        }
    }
    with_doc_mut_result(handle, || false, |doc| Ok(doc.set_path(&segs, val)))
}

/// CW-296: Read-only pre-scan of `RustDoc.meta` for glyph deletion cleanup.
/// Returns `{"kerningStations":[...],"rtlKerningStations":[...],"firstKernGroupsHit":bool,"secondKernGroupsHit":bool,"featuresHit":bool}`.
#[wasm_bindgen]
pub fn doc_meta_delete_glyph_hits(handle: u32, names_json: &str) -> Result<String, JsValue> {
    let names = parse_string_list_json(names_json)?;
    let removed: HashSet<&str> = names.iter().map(String::as_str).collect();
    let hits = with_doc(handle, |doc| doc.meta_delete_glyph_hits(&removed)).unwrap_or_default();
    serde_json::to_string(&hits).map_err(|e| err_to_js(e.to_string()))
}

/// CW-293: Return sorted unique candidate glyph names referencing any glyph in `targets_json`
/// via component references or metrics keys (backed by cached `doc.dependency_maps()` plus
/// zero-drawing glyph-level `format_specific` metrics keys).
#[wasm_bindgen]
pub fn doc_referencing_glyph_candidates_json(
    handle: u32,
    targets_json: &str,
) -> Result<String, JsValue> {
    let targets = parse_string_list_json(targets_json)?;
    if targets.is_empty() {
        return Ok("[]".to_string());
    }
    let candidates = with_doc_mut_result(handle, Vec::new, |doc| {
        doc.referencing_glyph_candidates(&targets).map_err(err_to_js)
    })?;
    serde_json::to_string(&candidates).map_err(|e| err_to_js(e.to_string()))
}

/// Native single-pass scan of component references and automatic-aligned drawings.
/// Returns JSON array of `[glyphName, [ref1, ...], hasAutoAlignedDrawing]`.
#[wasm_bindgen]
pub fn doc_scan_component_graph_json(handle: u32) -> Result<String, JsValue> {
    let entries = with_doc(handle, |doc| doc.scan_component_graph()).unwrap_or_default();
    serde_json::to_string(&entries).map_err(|e| err_to_js(e.to_string()))
}

/// Native single-pass scan and parse of non-background drawings carrying left/right metrics keys.
/// Returns JSON array of `[glyphName, drawingId, "left"|"right", ParsedMetricsKey]`.
#[wasm_bindgen]
pub fn doc_scan_metrics_keys_json(handle: u32) -> Result<String, JsValue> {
    let entries = with_doc(handle, |doc| doc.scan_metrics_key_entries()).unwrap_or_default();
    let dto: Vec<(String, String, &'static str, serde_json::Value)> = entries
        .into_iter()
        .map(|(glyph_name, drawing_id, side, parsed)| {
            (glyph_name, drawing_id, side, parsed_metrics_key_to_json(parsed))
        })
        .collect();
    serde_json::to_string(&dto).map_err(|e| err_to_js(e.to_string()))
}

#[wasm_bindgen]
pub fn doc_delete_path(handle: u32, path_json: &str) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    prepare_yrs_fs_backing_for_mutation(handle, &segs, true);
    with_doc_mut_result(handle, || false, |doc| Ok(doc.delete_path(&segs)))
}

/// CW-100 / CW-104 / CW-245: Reorder/filter `doc.glyphs` in place by moving kept slots by value
/// and dropping removed slots without JSON serialization.
/// Returns `0` (invalid), `1` (unchanged / identity), or `2` (mutated).
#[wasm_bindgen]
pub fn doc_reorder_glyphs(handle: u32, keep_indices: &[u32]) -> u8 {
    let indices: Vec<usize> = keep_indices.iter().map(|&i| i as usize).collect();
    let has_backing = doc_has_any_yrs_fs_backing(handle);
    let (status, dropped_names) = with_doc_mut_result(
        handle,
        || (0u8, Vec::new()),
        |doc| {
            let prev_names: Vec<String> = if has_backing {
                doc.glyphs
                    .iter()
                    .filter_map(|slot| slot.name().map(str::to_string))
                    .collect()
            } else {
                Vec::new()
            };
            let status = doc.reorder_glyphs(&indices);
            let dropped = if has_backing && status == 2 {
                prev_names
                    .into_iter()
                    .filter(|name| !doc.glyph_index.contains_key(name.as_str()))
                    .collect()
            } else {
                Vec::new()
            };
            Ok((status, dropped))
        },
    )
    .unwrap_or((0, Vec::new()));
    if !dropped_names.is_empty() {
        YRS_FS_BACKING.with(|cell| {
            let mut map = cell.borrow_mut();
            for name in dropped_names {
                map.remove(&(handle, name));
            }
        });
    }
    status
}

/// CW-106 / CW-149: Clear `layer.format_specific` on every layer of `glyph_idx`
/// without bumping `topology_revision`, and immediately swap the cleared `Arc<Glyph>`
/// into `SHARED_ACTIVE_FONT` in unified mode so the old ~1.6 MiB `Arc` drops to
/// `strong_count == 0` BEFORE `applyUpdatesWithIntegrity` allocates.
#[wasm_bindgen]
pub fn doc_clear_glyph_format_specific(handle: u32, glyph_idx: u32) -> bool {
    let idx = glyph_idx as usize;
    if let Some((gname, _)) = doc_glyph_and_layer_identity(handle, idx, None) {
        mutate_yrs_fs_backing_entry(handle, &gname, |e| {
            e.all_layers_backed = false;
            e.backed_layers.clear();
            e.detached_layers.clear();
        });
    }
    let cleared: Option<(Option<Arc<babelfont::Glyph>>, u64)> = with_doc_mut(handle, |d| {
        if !d.clear_glyph_format_specific(idx) {
            return None;
        }
        let g_arc = d
            .glyphs
            .get(idx)
            .and_then(|slot| slot.to_babelfont_glyph_arc());
        Some((g_arc, d.revision))
    })
    .flatten();
    let Some((g_arc_opt, rev)) = cleared else {
        return false;
    };
    if SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        if let Some(g_arc) = g_arc_opt {
            merge_glyph_arcs_into_shared_active_font(&[g_arc], false, rev);
        }
    }
    true
}

fn doc_has_path_inner(handle: u32, segs: &[PathSeg]) -> bool {
    if with_doc(handle, |doc| doc.has_path_fast(segs)).unwrap_or(false) {
        return true;
    }
    let Some((yrs_handle, did, tail)) = resolve_backed_fs_target(handle, segs) else {
        return false;
    };
    match tail {
        [] => with_yrs_doc_str(yrs_handle, |doc| {
            let gmap = doc.get_or_insert_map("glyph");
            let txn = doc.transact();
            Ok(!counterpunch_core::ydoc_read::list_yglyph_non_compile_fs_keys(
                &txn,
                &gmap,
                did.as_deref(),
            )
            .is_empty())
        })
        .unwrap_or(false),
        [PathSeg::Key(k)] => {
            if counterpunch_core::compile::is_compile_relevant_glyph_or_layer_fs_key(k.as_str()) {
                return false;
            }
            with_yrs_doc_str(yrs_handle, |doc| {
                let gmap = doc.get_or_insert_map("glyph");
                let txn = doc.transact();
                Ok(counterpunch_core::ydoc_read::has_yglyph_fs_key(
                    &txn,
                    &gmap,
                    did.as_deref(),
                    k.as_str(),
                ))
            })
            .unwrap_or(false)
        }
        _ => resolve_backed_fs_key_value(handle, segs).is_some(),
    }
}

#[wasm_bindgen]
pub fn doc_has_path(handle: u32, path_json: &str) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    Ok(doc_has_path_inner(handle, &segs))
}

fn doc_object_keys_vec(handle: u32, segs: &[PathSeg]) -> Option<Vec<String>> {
    let mut keys = with_doc(handle, |doc| doc.object_keys_fast(segs)).flatten();
    if !doc_has_any_yrs_fs_backing(handle) {
        return keys;
    }
    let extra_keys: Option<Vec<String>> =
        if let Some((yrs_handle, did, tail)) = resolve_backed_fs_target(handle, segs) {
            if tail.is_empty() {
                with_yrs_doc_str(yrs_handle, |doc| {
                    let gmap = doc.get_or_insert_map("glyph");
                    let txn = doc.transact();
                    Ok(counterpunch_core::ydoc_read::list_yglyph_non_compile_fs_keys(
                        &txn,
                        &gmap,
                        did.as_deref(),
                    ))
                })
                .ok()
            } else if keys.is_none() {
                resolve_backed_fs_key_value(handle, segs).and_then(|v| {
                    v.as_object()
                        .map(|m| m.keys().cloned().collect::<Vec<String>>())
                })
            } else {
                None
            }
        } else {
            None
        };
    if let Some(extra) = extra_keys {
        if !extra.is_empty() {
            let list = keys.get_or_insert_with(Vec::new);
            let mut seen: HashSet<String> = list.iter().cloned().collect();
            for k in extra {
                if seen.insert(k.clone()) {
                    list.push(k);
                }
            }
        }
    }
    keys
}

#[wasm_bindgen]
pub fn doc_object_keys_json(handle: u32, path_json: &str) -> Result<String, JsValue> {
    let segs = parse_path_segs(path_json)?;
    match doc_object_keys_vec(handle, &segs) {
        Some(keys) => to_json_js(&keys),
        None => Ok("[]".to_string()),
    }
}

#[wasm_bindgen]
pub fn doc_array_len(handle: u32, path_json: &str) -> Result<i32, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let n = with_doc(handle, |doc| doc.array_len(&segs)).unwrap_or(-1);
    if n >= 0 {
        return Ok(n);
    }
    if let Some(serde_json::Value::Array(arr)) = resolve_backed_fs_key_value(handle, &segs) {
        return Ok(arr.len() as i32);
    }
    Ok(-1)
}

#[wasm_bindgen]
pub fn doc_array_push_json(handle: u32, path_json: &str, value_json: String) -> Result<i32, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let val: serde_json::Value = serde_json::from_str(&value_json).map_err(err_to_js)?;
    drop(value_json);
    if matches!(segs.as_slice(), [PathSeg::Key(g)] if g == "glyphs") {
        if let Some(name) = val.get("name").and_then(serde_json::Value::as_str) {
            YRS_FS_BACKING.with(|cell| {
                cell.borrow_mut().remove(&(handle, name.to_string()));
            });
        }
    } else {
        prepare_yrs_fs_backing_for_mutation(handle, &segs, false);
    }
    with_doc_mut_result(handle, || -1, |doc| Ok(doc.array_push(&segs, val)))
}

fn parse_json_array_or_empty(items_json: &str) -> Result<Vec<serde_json::Value>, JsValue> {
    if items_json.is_empty() || items_json == "[]" {
        Ok(Vec::new())
    } else {
        serde_json::from_str(items_json).map_err(err_to_js)
    }
}

#[wasm_bindgen]
pub fn doc_array_splice_json(
    handle: u32,
    path_json: &str,
    start: usize,
    delete_count: usize,
    items_json: String,
) -> Result<String, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let items = parse_json_array_or_empty(&items_json)?;
    drop(items_json);
    if matches!(segs.as_slice(), [PathSeg::Key(g)] if g == "glyphs") {
        if delete_count > 0 && doc_has_any_yrs_fs_backing(handle) {
            // CW-255: Materialize backed entries for glyphs being spliced out so
            // returned removed glyphs retain their offloaded `format_specific` keys.
            let removed_names: Vec<String> = with_doc(handle, |doc| {
                let len = doc.glyphs.len();
                let s = start.min(len);
                let end = s.saturating_add(delete_count).min(len);
                doc.glyphs[s..end]
                    .iter()
                    .filter_map(|slot| slot.name().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
            for gname in removed_names {
                if let Some(entry) = yrs_fs_backing_entry(handle, &gname) {
                    materialize_backing_entry_into_doc(handle, &gname, &entry);
                }
            }
        }
        detach_spliced_glyph_backing(handle, start as isize, Some(delete_count), &items);
    } else {
        prepare_yrs_fs_backing_for_mutation(handle, &segs, false);
    }
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        match doc.array_splice(&segs, start, delete_count, items) {
            Some(removed) => {
                counterpunch_core::ydoc::to_json_string_presized(&removed).map_err(err_to_js)
            }
            None => Ok("[]".to_string()),
        }
    })
}

/// CW-80: Splice an array in place and drop removed entries directly without
/// serializing removed elements back across WASM/JS.
#[wasm_bindgen]
pub fn doc_array_splice_discard(
    handle: u32,
    path_json: &str,
    start: i32,
    delete_count: i32,
    items_json: String,
) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let items = parse_json_array_or_empty(&items_json)?;
    drop(items_json);
    let dc = (delete_count >= 0).then_some(delete_count as usize);
    if matches!(segs.as_slice(), [PathSeg::Key(g)] if g == "glyphs") {
        detach_spliced_glyph_backing(handle, start as isize, dc, &items);
    } else {
        prepare_yrs_fs_backing_for_mutation(handle, &segs, false);
    }
    with_doc_mut_result(handle, || false, |doc| {
        doc.array_splice_discard(&segs, start as isize, dc, items)
            .map_err(err_to_js)
    })
}

fn doc_value_kind_inner(handle: u32, segs: &[PathSeg]) -> u8 {
    let kind = with_doc(handle, |doc| doc.get_path_kind(segs)).unwrap_or(0);
    if kind != 0 {
        return kind;
    }
    if let Some(val) = resolve_backed_fs_key_value(handle, segs) {
        return match val {
            serde_json::Value::Null => 1,
            serde_json::Value::Bool(false) => 2,
            serde_json::Value::Bool(true) => 3,
            serde_json::Value::Number(_) => 4,
            serde_json::Value::String(_) => 5,
            serde_json::Value::Array(_) => 6,
            serde_json::Value::Object(_) => 7,
        };
    }
    if doc_has_path_inner(handle, segs) {
        // Backed non-empty `format_specific` object whose DOC_STORE slot was omitted.
        return 7;
    }
    0
}

#[wasm_bindgen]
pub fn doc_value_kind(handle: u32, path_json: &str) -> Result<u8, JsValue> {
    let segs = parse_path_segs(path_json)?;
    Ok(doc_value_kind_inner(handle, &segs))
}

fn doc_get_str_inner(handle: u32, segs: &[PathSeg]) -> Option<String> {
    if let Some(s) = with_doc(handle, |doc| doc.get_path_str(segs)).flatten() {
        return Some(s);
    }
    if let Some(serde_json::Value::String(s)) = resolve_backed_fs_key_value(handle, segs) {
        return Some(s);
    }
    None
}

#[wasm_bindgen]
pub fn doc_get_str(handle: u32, path_json: &str) -> Result<JsValue, JsValue> {
    let segs = parse_path_segs(path_json)?;
    Ok(doc_get_str_inner(handle, &segs)
        .map(|s| JsValue::from_str(&s))
        .unwrap_or(JsValue::UNDEFINED))
}

#[wasm_bindgen]
pub fn doc_get_f64(handle: u32, path_json: &str) -> Result<f64, JsValue> {
    let segs = parse_path_segs(path_json)?;
    let v = with_doc(handle, |doc| doc.get_path_f64(&segs)).unwrap_or(f64::NAN);
    if !v.is_nan() {
        return Ok(v);
    }
    if let Some(serde_json::Value::Number(n)) = resolve_backed_fs_key_value(handle, &segs) {
        if let Some(f) = n.as_f64() {
            return Ok(f);
        }
    }
    Ok(f64::NAN)
}

#[wasm_bindgen]
pub fn doc_set_f64(handle: u32, path_json: &str, value: f64) -> Result<bool, JsValue> {
    let segs = parse_path_segs(path_json)?;
    if !value.is_finite() {
        return Ok(false);
    }
    prepare_yrs_fs_backing_for_mutation(handle, &segs, true);
    // CW-268: Strict `<` so `2^63` (`i64::MAX as f64`) does not saturate to `i64::MAX`.
    let num = if value.fract() == 0.0 && value >= (i64::MIN as f64) && value < (i64::MAX as f64) {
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

/// The places of the glyphs with this id; more than one while a rename is half arrived.
#[wasm_bindgen]
pub fn doc_glyph_indices_by_id(handle: u32, id: &str) -> Vec<u32> {
    with_doc(handle, |d| {
        let places = d.glyphs.iter().enumerate();
        places
            .filter(|(_, glyph)| glyph.id() == Some(id))
            .map(|(index, _)| index as u32)
            .collect()
    })
    .unwrap_or_default()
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
pub fn doc_drawing_get_offset(handle: u32, glyph_idx: usize, layer_idx: usize) -> f64 {
    with_doc(handle, |d| d.drawing_get_offset(glyph_idx, layer_idx)).unwrap_or(f64::NAN)
}

macro_rules! doc_forward_export {
    (read $fn_name:ident ( $handle:ident : u32 $(, $arg:ident : $ty:ty )* ) -> $ret:ty, $default:expr, |$d:ident| $body:expr) => {
        #[wasm_bindgen]
        pub fn $fn_name($handle: u32 $(, $arg: $ty )*) -> $ret {
            with_doc($handle, |$d| $body).unwrap_or_else(|| $default)
        }
    };
    (mut $fn_name:ident ( $handle:ident : u32 $(, $arg:ident : $ty:ty )* ) -> $ret:ty, $default:expr, |$d:ident| $body:expr) => {
        #[wasm_bindgen]
        pub fn $fn_name($handle: u32 $(, $arg: $ty )*) -> Result<$ret, JsValue> {
            with_doc_mut_result($handle, || $default, |$d| Ok($body))
        }
    };
}

doc_forward_export!(mut doc_drawing_set_width(handle: u32, glyph_idx: usize, layer_idx: usize, width: f64) -> bool, false, |d| d.drawing_set_width(glyph_idx, layer_idx, width));
doc_forward_export!(mut doc_drawing_set_offset(handle: u32, glyph_idx: usize, layer_idx: usize, offset: f64) -> bool, false, |d| d.drawing_set_offset(glyph_idx, layer_idx, offset));
doc_forward_export!(read doc_node_count(handle: u32, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> i32, -1, |d| d.node_count(glyph_idx, layer_idx, shape_idx));
doc_forward_export!(read doc_node_get_x(handle: u32, glyph_idx: usize, layer_idx: usize, shape_idx: usize, node_idx: usize) -> f64, f64::NAN, |d| d.node_get_coord(glyph_idx, layer_idx, shape_idx, node_idx, "x"));
doc_forward_export!(read doc_node_get_y(handle: u32, glyph_idx: usize, layer_idx: usize, shape_idx: usize, node_idx: usize) -> f64, f64::NAN, |d| d.node_get_coord(glyph_idx, layer_idx, shape_idx, node_idx, "y"));
doc_forward_export!(mut doc_node_set_xy(handle: u32, glyph_idx: usize, layer_idx: usize, shape_idx: usize, node_idx: usize, x: f64, y: f64) -> bool, false, |d| d.node_set_xy(glyph_idx, layer_idx, shape_idx, node_idx, x, y));
doc_forward_export!(read doc_anchor_get_x(handle: u32, glyph_idx: usize, layer_idx: usize, anchor_idx: usize) -> f64, f64::NAN, |d| d.anchor_get_coord(glyph_idx, layer_idx, anchor_idx, "x"));
doc_forward_export!(read doc_anchor_get_y(handle: u32, glyph_idx: usize, layer_idx: usize, anchor_idx: usize) -> f64, f64::NAN, |d| d.anchor_get_coord(glyph_idx, layer_idx, anchor_idx, "y"));
doc_forward_export!(mut doc_anchor_set_xy(handle: u32, glyph_idx: usize, layer_idx: usize, anchor_idx: usize, x: f64, y: f64) -> bool, false, |d| d.anchor_set_xy(glyph_idx, layer_idx, anchor_idx, x, y));
doc_forward_export!(mut doc_component_set_translation(handle: u32, glyph_idx: usize, layer_idx: usize, shape_idx: usize, tx: f64, ty: f64) -> bool, false, |d| d.component_set_translation(glyph_idx, layer_idx, shape_idx, tx, ty));
doc_forward_export!(read doc_glyph_drawing_indices(handle: u32, glyph_idx: usize) -> Vec<i32>, vec![-1], |d| d.glyph_drawing_indices(glyph_idx));
doc_forward_export!(read doc_drawing_path_indices(handle: u32, glyph_idx: usize, layer_idx: usize) -> Vec<i32>, Vec::new(), |d| d.drawing_path_indices(glyph_idx, layer_idx));
/// Canonical drawing bounds `[min_x, min_y, max_x, max_y]` (or `[]` when empty),
/// routed through `counterpunch_core::metrics::drawing_bounds_with_anchors`
/// so browser and `counterpunch-py` share one inktrap+pen+component bounds engine.
/// Falls back to `RustDoc::drawing_bounds` only if the doc contains partial/raw JSON
/// that cannot materialize into a full `babelfont::Font` (e.g. minimal unit test fixtures).
#[wasm_bindgen]
pub fn doc_drawing_bounds(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    include_anchors: bool,
) -> Vec<f64> {
    if let Ok(Some(opt)) = with_doc_drawing(
        handle,
        glyph_idx,
        layer_idx,
        || None,
        |layer, _g, d| {
            Some(counterpunch_core::metrics::drawing_bounds_with_anchors(
                layer,
                d,
                include_anchors,
            ))
        },
    ) {
        return match opt {
            Some((x0, y0, x1, y1)) => vec![x0, y0, x1, y1],
            None => Vec::new(),
        };
    }
    DOC_STORE.with(|store| {
        store
            .borrow()
            .get(handle)
            .map(|d| d.drawing_bounds(glyph_idx, layer_idx, include_anchors))
            .unwrap_or_default()
    })
}

/// Canonical horizontal slice intersections `[min_x, max_x]` (or `[]`) at `y`.
#[wasm_bindgen]
pub fn doc_drawing_horizontal_slice_bounds(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    y: f64,
) -> Vec<f64> {
    if !y.is_finite() {
        return Vec::new();
    }
    with_doc_drawing(
        handle,
        glyph_idx,
        layer_idx,
        Vec::new,
        |layer, _g, d| match counterpunch_core::metrics::drawing_horizontal_slice_bounds(
            layer, d, y,
        ) {
            Some((min_x, max_x)) => vec![min_x, max_x],
            None => Vec::new(),
        },
    )
    .unwrap_or_default()
}

/// Canonical direct LSB computed in Rust (`counterpunch_core::metrics::drawing_lsb`).
#[wasm_bindgen]
pub fn doc_drawing_lsb(handle: u32, glyph_idx: usize, layer_idx: usize) -> f64 {
    with_doc_drawing(
        handle,
        glyph_idx,
        layer_idx,
        || f64::NAN,
        |layer, _g, d| counterpunch_core::metrics::drawing_lsb(layer, d),
    )
    .unwrap_or(f64::NAN)
}

/// Canonical direct RSB computed in Rust (`counterpunch_core::metrics::drawing_rsb`).
#[wasm_bindgen]
pub fn doc_drawing_rsb(handle: u32, glyph_idx: usize, layer_idx: usize) -> f64 {
    with_doc_drawing(
        handle,
        glyph_idx,
        layer_idx,
        || f64::NAN,
        |layer, _g, d| counterpunch_core::metrics::drawing_rsb(layer, d),
    )
    .unwrap_or(f64::NAN)
}

/// Canonical automatic-alignment check (`counterpunch_core::recomposition::is_automatic_aligned_drawing`).
/// Returns `1` if automatic-aligned, `0` if not, or `-1` if the doc cannot be materialized.
#[wasm_bindgen]
pub fn doc_is_automatic_aligned_drawing(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
) -> i8 {
    with_doc_drawing(
        handle,
        glyph_idx,
        layer_idx,
        || -1i8,
        |_layer, _g, d| {
            if counterpunch_core::recomposition::is_automatic_aligned_drawing(d) {
                1i8
            } else {
                0i8
            }
        },
    )
    .unwrap_or(-1i8)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HydrateGlyphItemJs {
    glyph_id: String,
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
    let mut encoded_shards: Vec<(String, Vec<u8>)> = Vec::with_capacity(items.len());
    for (idx, item) in items.into_iter().enumerate() {
        let (gid, glyph_val, bytes) =
            encode_hydrated_glyph_entry(item.glyph_id, item.glyph_json, base_cid, idx, false)?;
        with_doc_mut(handle, |doc| {
            doc.upsert_glyph(glyph_val);
        });
        encoded_shards.push((gid, bytes));
    }
    with_doc_mut(handle, |doc| {
        doc.align_glyphs_to_glyph_order();
    });

    Ok(pack_hydrated_glyph_shards(encoded_shards))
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

/// Lock-free shared-memory hydration: reads requested glyphs directly from
/// `SHARED_ACTIVE_FONT` (`ArcSwapOption<SharedUnifiedFont>`) on the main
/// thread, encodes each to Counterpunch Yjs v1 shard bytes via `yrs`, upserts
/// into `DOC_STORE[handle]`, and returns packed `{ glyphId, bytes }`.
/// Returns an empty `Vec` if `SHARED_ACTIVE_FONT` is not populated.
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
    let Some(unified) = unified_guard.as_deref() else {
        return Ok(Vec::new());
    };

    let base_cid = (client_id_base.max(1.0) as u64) & 0x7fff_ffff;
    // CT-20: Clear `cached_shared` once before batch upserts so `doc.upsert_glyph`
    // stays O(1) per glyph instead of cloning `SharedUnifiedFont` + scanning
    // `glyph_universe` O(N) times per glyph.
    if pairs.len() > 1 {
        with_doc_mut(handle, |doc| {
            doc.clear_cached_shared();
        });
    }
    // CW-270: Upsert each hydrated glyph into DOC_STORE per-iteration and drop its
    // `serde_json::Value` immediately instead of batch-buffering all DOM values.
    let mut encoded_shards: Vec<(String, Vec<u8>)> = Vec::with_capacity(pairs.len());
    let mut updated_arcs: Vec<Arc<babelfont::Glyph>> = Vec::new();

    for (idx, pair) in pairs.iter().enumerate() {
        let Some(glyph) = unified.get_glyph(pair.glyph_name.as_str()) else {
            continue;
        };
        let mut glyph_val = serde_json::to_value(glyph).map_err(err_to_js)?;
        sanitize_empty_ref_components(&mut glyph_val);
        let (gid, stamped_val, bytes) =
            encode_hydrated_glyph_entry(pair.glyph_id.clone(), glyph_val, base_cid, idx, true)?;
        let g_name = stamped_val
            .get("name")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        with_doc_mut(handle, |doc| {
            doc.upsert_glyph(stamped_val);
            if let Some(name) = g_name {
                if let Some(&gi) = doc.glyph_index.get(name.as_str()) {
                    if let Some(arc) = doc.glyphs[gi].as_typed_arc() {
                        updated_arcs.push(Arc::clone(arc));
                    }
                }
            }
        });
        encoded_shards.push((gid, bytes));
    }

    with_doc_mut(handle, |doc| {
        doc.align_glyphs_to_glyph_order();
    });

    // Keep SHARED_ACTIVE_FONT pointing at the exact same ID-stamped Arc<babelfont::Glyph>
    // instances as DOC_STORE without dropping any still-unhydrated glyphs.
    if !updated_arcs.is_empty() {
        drop(unified_guard);
        merge_glyph_arcs_into_shared_active_font(&updated_arcs, false, 0);
    }

    Ok(pack_hydrated_glyph_shards(encoded_shards))
}

/// Batch cloud glyph hydration: unpacks `[count: u32 LE, (idLen: u32 LE, idUtf8,
/// bytesLen: u32 LE, bytes)...]`, decodes each `glyph:<id>` Yjs v1 update in
/// Rust via `counterpunch_core::ydoc::decode_cloud_glyph_shard_for_hydrate`
/// (validating drawing geometry completeness), upserts directly into
/// `DOC_STORE[handle]`, aligns glyph order once, and returns JSON metadata
/// `[{ glyphId, storedName, syncRevision, isEmpty, ok }]` so `PatchSyncEngine`
/// can register them directly as dormant shards without allocating 1,000+
/// throwaway JS `Y.Doc` wrappers.
#[wasm_bindgen]
pub fn ydoc_hydrate_cloud_glyphs_batch(handle: u32, packed: &[u8]) -> Result<String, JsValue> {
    ydoc_hydrate_cloud_glyphs_batch_inner(handle, packed, true)
}

/// Same as `ydoc_hydrate_cloud_glyphs_batch`, but skips per-chunk
/// `align_glyphs_to_glyph_order()` so streaming `/pack` opens can align once
/// after the final chunk via `doc_align_glyphs_to_glyph_order(handle)`.
#[wasm_bindgen]
pub fn ydoc_hydrate_cloud_glyphs_batch_no_align(
    handle: u32,
    packed: &[u8],
) -> Result<String, JsValue> {
    ydoc_hydrate_cloud_glyphs_batch_inner(handle, packed, false)
}

#[wasm_bindgen]
pub fn doc_align_glyphs_to_glyph_order(handle: u32) {
    with_doc_mut(handle, |doc| {
        doc.align_glyphs_to_glyph_order();
    });
}

/// Bulk-encode a JSON object's key/value entries into a root `yrs::MapRef`
/// named `root_map_name` and return its Yjs v1 state update bytes.
#[wasm_bindgen]
pub fn yrs_encode_json_map_update_v1(
    root_map_name: &str,
    entries_json: &str,
) -> Result<Vec<u8>, JsValue> {
    counterpunch_core::ydoc_path::encode_json_map_update_v1(root_map_name, entries_json)
        .map_err(err_to_js)
}

fn ydoc_hydrate_cloud_glyphs_batch_inner(
    handle: u32,
    packed: &[u8],
    align_order: bool,
) -> Result<String, JsValue> {
    if packed.len() < 4 {
        return Ok("[]".to_string());
    }
    let count = u32::from_le_bytes(packed[0..4].try_into().unwrap()) as usize;
    let mut pos = 4usize;
    let mut results: Vec<serde_json::Value> = Vec::with_capacity(count);
    let mut upserted_any = false;

    DOC_STORE.with(|cell| -> Result<(), JsValue> {
        let mut store = cell.borrow_mut();
        let mut doc_opt = store.get_mut(handle);
        if count > 1 {
            if let Some(doc) = doc_opt.as_deref_mut() {
                doc.clear_cached_shared();
            }
        }
        let station_names = doc_opt
            .as_deref()
            .map(counterpunch_core::doc_store::RustDoc::station_name_by_id)
            .unwrap_or_default();

        for _ in 0..count {
            if pos + 4 > packed.len() {
                return Err(JsValue::from_str("Truncated cloud glyph batch header"));
            }
            let id_len = u32::from_le_bytes(packed[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            if pos + id_len + 4 > packed.len() {
                return Err(JsValue::from_str("Truncated cloud glyph batch id"));
            }
            let glyph_id = std::str::from_utf8(&packed[pos..pos + id_len])
                .map_err(err_to_js)?
                .to_string();
            pos += id_len;
            let bytes_len = u32::from_le_bytes(packed[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            if pos + bytes_len > packed.len() {
                return Err(JsValue::from_str("Truncated cloud glyph batch bytes"));
            }
            let bytes = &packed[pos..pos + bytes_len];
            pos += bytes_len;

            match counterpunch_core::ydoc::decode_cloud_glyph_shard_typed(
                &glyph_id,
                bytes,
                &station_names,
            ) {
                Ok(hydrated) => {
                    if let Some(glyph_slot) = hydrated.glyph_slot {
                        if let Some(doc) = doc_opt.as_deref_mut() {
                            doc.upsert_glyph_slot(glyph_slot);
                            upserted_any = true;
                        }
                    }
                    results.push(serde_json::json!({
                        "glyphId": hydrated.glyph_id,
                        "storedName": hydrated.stored_name,
                        "syncRevision": hydrated.sync_revision,
                        "isEmpty": hydrated.is_empty,
                        "ok": true,
                    }));
                }
                Err(_) => {
                    results.push(serde_json::json!({
                        "glyphId": glyph_id,
                        "ok": false,
                    }));
                }
            }
        }

        if align_order && upserted_any {
            if let Some(doc) = doc_opt {
                doc.align_glyphs_to_glyph_order();
            }
        }
        Ok(())
    })?;

    to_json_js(&results)
}

fn doc_validate_cloud_export_inner(doc_handle: u32) -> Result<(), String> {
    fn validate_raw_shape(shape: &serde_json::Value) -> Result<(), &'static str> {
        let Some(obj) = shape.as_object() else {
            return Ok(());
        };
        if obj.get("Path").is_some_and(serde_json::Value::is_object) {
            return Err("Wrapped Path shapes are not allowed in cloud-exported font data.");
        }
        if obj.get("Component").is_some_and(serde_json::Value::is_object) {
            return Err("Wrapped Component shapes are not allowed in cloud-exported font data.");
        }
        if obj.get("nodes").is_some_and(serde_json::Value::is_array) {
            if !obj.contains_key("closed") || obj.get("closed").is_some_and(serde_json::Value::is_null) {
                return Err("Cloud-exported path shapes must carry an explicit closed flag.");
            }
            return Ok(());
        }
        if obj.get("reference").is_some_and(serde_json::Value::is_string) {
            let valid_pair = |v: Option<&serde_json::Value>, forbid_zero: bool| -> bool {
                let Some(arr) = v.and_then(serde_json::Value::as_array) else {
                    return false;
                };
                if arr.len() != 2 {
                    return false;
                }
                let (Some(a), Some(b)) = (arr[0].as_f64(), arr[1].as_f64()) else {
                    return false;
                };
                !a.is_nan() && !b.is_nan() && (!forbid_zero || (a != 0.0 && b != 0.0))
            };
            let canonical = obj
                .get("transform")
                .and_then(serde_json::Value::as_object)
                .is_some_and(|t| {
                    t.len() == 5
                        && matches!(
                            t.get("order").and_then(serde_json::Value::as_str),
                            Some("Glyphs" | "RestOfTheWorld")
                        )
                        && t.get("rotation")
                            .and_then(serde_json::Value::as_f64)
                            .is_some_and(|r| !r.is_nan())
                        && valid_pair(t.get("translation"), false)
                        && valid_pair(t.get("scale"), true)
                        && valid_pair(t.get("skew"), false)
                });
            if !canonical {
                return Err(
                    "Cloud-exported component shapes must carry canonical transform objects.",
                );
            }
        }
        Ok(())
    }

    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let doc = store
            .get(doc_handle)
            .ok_or_else(|| format!("DocHandle {doc_handle} not found"))?;
        for slot in &doc.glyphs {
            match slot {
                counterpunch_core::doc_store::GlyphSlot::Typed(tg) => {
                    for layer in &tg.glyph.layers {
                        for shape in &layer.shapes {
                            match shape {
                                babelfont::Shape::Path(_) => {}
                                babelfont::Shape::Component(c) => {
                                    let t = &c.transform;
                                    let ok = !t.rotation.is_nan()
                                        && !t.translation.0.is_nan()
                                        && !t.translation.1.is_nan()
                                        && !t.skew.0.is_nan()
                                        && !t.skew.1.is_nan()
                                        && !t.scale.0.is_nan()
                                        && !t.scale.1.is_nan()
                                        && t.scale.0 != 0.0
                                        && t.scale.1 != 0.0;
                                    if !ok {
                                        return Err(
                                            "Cloud-exported component shapes must carry canonical transform objects.".to_string(),
                                        );
                                    }
                                }
                                babelfont::Shape::FormatSpecific(val) => {
                                    if let Ok(json_val) = serde_json::to_value(val) {
                                        validate_raw_shape(&json_val).map_err(str::to_string)?;
                                    }
                                }
                            }
                        }
                    }
                }
                counterpunch_core::doc_store::GlyphSlot::Raw(val) => {
                    if let Some(layers) = val.get("layers").and_then(serde_json::Value::as_array) {
                        for drawing in layers {
                            if let Some(shapes) =
                                drawing.get("shapes").and_then(serde_json::Value::as_array)
                            {
                                for shape in shapes {
                                    validate_raw_shape(shape).map_err(str::to_string)?;
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    })
}

/// Validate every glyph shape in `DOC_STORE[doc_handle]` for cloud open parity
/// (`validateCloudExportForFontOpen`) directly in Rust (< 1 ms, zero JS Proxy
/// crossings or per-glyph JSON serialization).
#[wasm_bindgen]
pub fn doc_validate_cloud_export(doc_handle: u32) -> Result<(), JsValue> {
    doc_validate_cloud_export_inner(doc_handle).map_err(|e| JsValue::from_str(&e))
}

fn doc_assert_drawing_widths_inner(handle: u32, context: &str) -> Result<(), String> {
    DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let doc = store
            .get(handle)
            .ok_or_else(|| format!("DocHandle {handle} not found"))?;
        for slot in &doc.glyphs {
            match slot {
                counterpunch_core::doc_store::GlyphSlot::Typed(tg) => {
                    let glyph_name = if tg.glyph.name.is_empty() {
                        "[unknown glyph]"
                    } else {
                        tg.glyph.name.as_str()
                    };
                    for layer in &tg.glyph.layers {
                        if !layer.width.is_finite() {
                            let drawing_id = layer
                                .id
                                .as_deref()
                                .filter(|s| !s.is_empty())
                                .unwrap_or("[unknown drawing]");
                            return Err(format!(
                                "Drawing {glyph_name}/{drawing_id} has invalid width during {context}; refusing to serialize malformed drawing data."
                            ));
                        }
                    }
                }
                counterpunch_core::doc_store::GlyphSlot::Raw(val) => {
                    let Some(layers) = val.get("layers").and_then(serde_json::Value::as_array)
                    else {
                        continue;
                    };
                    let glyph_name = val
                        .get("name")
                        .and_then(serde_json::Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("[unknown glyph]");
                    for drawing in layers {
                        let valid = drawing
                            .get("width")
                            .and_then(serde_json::Value::as_f64)
                            .is_some_and(f64::is_finite);
                        if !valid {
                            let drawing_id = drawing
                                .get("id")
                                .and_then(serde_json::Value::as_str)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("[unknown drawing]");
                            return Err(format!(
                                "Drawing {glyph_name}/{drawing_id} has invalid width during {context}; refusing to serialize malformed drawing data."
                            ));
                        }
                    }
                }
            }
        }
        Ok(())
    })
}

/// Validate every glyph drawing width in `DOC_STORE[handle]` directly in Rust
/// (< 1 ms for 1,000+ glyphs, zero JS Proxy crossings), matching JS
/// `assertBabelfontDrawingWidths(fontData, context)`.
#[wasm_bindgen]
pub fn doc_assert_drawing_widths(handle: u32, context: &str) -> Result<(), JsValue> {
    doc_assert_drawing_widths_inner(handle, context).map_err(|e| JsValue::from_str(&e))
}

/// CT-18a: Canonicalize all drawings in `DOC_STORE[doc_handle]` in-place:
/// strips `isInterpolated: false` (top-level / `format_specific`) and strips
/// redundant default-station `drawing.name` (empty or matching station name).
/// Returns `true` if any drawing was modified.
#[wasm_bindgen]
pub fn doc_canonicalize_drawings(doc_handle: u32) -> Result<bool, JsValue> {
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let doc = store
            .get_mut(doc_handle)
            .ok_or_else(|| JsValue::from_str(&format!("DocHandle {doc_handle} not found")))?;
        Ok(doc.canonicalize_drawings())
    })
}

/// Build a canonical Room Layout 2 seed document set directly from `DOC_STORE[handle]`
/// via streaming `counterpunch_core::ydoc::encode_seed_shards_from_rust_doc`,
/// returning packed `[count: u32 LE, (idLen: u32 LE, idUtf8, bytesLen: u32 LE, bytes)...]`.
#[wasm_bindgen]
pub fn ydoc_seed_document_set_from_rust_doc(handle: u32) -> Result<Vec<u8>, JsValue> {
    let shards = DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let doc = store
            .get(handle)
            .ok_or_else(|| JsValue::from_str(&format!("DocHandle {handle} not found")))?;
        counterpunch_core::ydoc::encode_seed_shards_from_rust_doc(doc, None).map_err(err_to_js)
    })?;
    Ok(pack_hydrated_glyph_shards(shards))
}

/// Native single-pass builder for cloud-owned font metadata & dependency index:
/// assigns any missing stable glyph `id`s in `DOC_STORE[handle].glyphs`,
/// computes `{ glyphOrder, glyphCatalog, codepointIndex, fontDeps }` directly
/// from `GlyphSlot::Typed` (matching JS `applyCloudOwnedData` +
/// `syncCompleteFontDepsFromLoadedGlyphs`), updates `doc.meta` in-place, and
/// returns the compact JSON payload.
#[wasm_bindgen]
pub fn doc_build_cloud_owned_and_deps(handle: u32) -> Result<String, JsValue> {
    DOC_STORE.with(|cell| {
        let mut store = cell.borrow_mut();
        let doc = store
            .get_mut(handle)
            .ok_or_else(|| JsValue::from_str(&format!("DocHandle {handle} not found")))?;
        doc_build_cloud_owned_and_deps_inner(doc).map_err(|e| JsValue::from_str(&e))
    })
}

fn doc_build_cloud_owned_and_deps_inner(
    doc: &mut counterpunch_core::doc_store::RustDoc,
) -> Result<String, String> {
    use serde_json::{Map as JsonMap, Value as JsonValue};
    use std::collections::{HashMap, HashSet};

    let glyph_count = doc.glyphs.len();
    let mut glyph_ids: Vec<String> = Vec::with_capacity(glyph_count);
    let mut glyph_order: Vec<JsonValue> = Vec::with_capacity(glyph_count);
    let mut id_by_name: HashMap<String, String> = HashMap::with_capacity(glyph_count);
    let mut body_ids: HashSet<String> = HashSet::with_capacity(glyph_count);

    // 1. Ensure every glyph has a stable immutable `id`, build `glyphOrder` and `id_by_name`.
    for slot in doc.glyphs.iter_mut() {
        let gid = match slot {
            counterpunch_core::doc_store::GlyphSlot::Typed(tg) => {
                if tg.id.as_deref().is_none_or(str::is_empty) {
                    tg.id = Some(counterpunch_core::handles::generate_stable_id());
                }
                tg.id.clone().unwrap()
            }
            counterpunch_core::doc_store::GlyphSlot::Raw(v) => {
                let existing = v
                    .get("id")
                    .and_then(JsonValue::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                match existing {
                    Some(id) => id,
                    None => {
                        let id = counterpunch_core::handles::generate_stable_id();
                        if let Some(obj) = std::sync::Arc::make_mut(v).as_object_mut() {
                            obj.insert("id".to_string(), JsonValue::String(id.clone()));
                        }
                        id
                    }
                }
            }
        };
        if !body_ids.insert(gid.clone()) {
            return Err(format!("Duplicate immutable glyph id: {gid}"));
        }
        if let Some(name) = slot.name().filter(|s| !s.is_empty()) {
            id_by_name.insert(name.to_string(), gid.clone());
            glyph_order.push(JsonValue::String(name.to_string()));
        }
        glyph_ids.push(gid);
    }

    // 2. Build `glyphCatalog`, `codepointIndex`, and `fontDeps` directly from `GlyphSlot`.
    let mut entries: JsonMap<String, JsonValue> = JsonMap::with_capacity(glyph_count);
    let mut codepoint_index_map: HashMap<String, Vec<String>> = HashMap::new();
    let mut dep_edges_json: JsonMap<String, JsonValue> = JsonMap::new();
    let mut dep_source_rev: JsonMap<String, JsonValue> = JsonMap::with_capacity(glyph_count);

    for (slot, gid) in doc.glyphs.iter().zip(glyph_ids.iter()) {
        let (entry, dep_edges, latest_rev) = match slot {
            counterpunch_core::doc_store::GlyphSlot::Typed(tg) => {
                let (comp_ids, edges) =
                    counterpunch_core::ydoc::collect_typed_glyph_dep_edges(
                        &tg.glyph,
                        gid,
                        &id_by_name,
                    );
                for &cp in &tg.glyph.codepoints {
                    let members = codepoint_index_map.entry(cp.to_string()).or_default();
                    if !members.iter().any(|m| m == gid) {
                        members.push(gid.clone());
                    }
                }
                let latest_rev = tg
                    .extras
                    .as_ref()
                    .and_then(|e| e.get("latestGlyphRevision"))
                    .and_then(JsonValue::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("0")
                    .to_string();
                let mut entry = counterpunch_core::ydoc::build_typed_glyph_catalog_entry_json(
                    &tg.glyph,
                    gid,
                    comp_ids,
                );
                if latest_rev != "0" {
                    if let Some(eo) = entry.as_object_mut() {
                        eo.insert(
                            "latestGlyphRevision".to_string(),
                            JsonValue::String(latest_rev.clone()),
                        );
                    }
                }
                (entry, edges, latest_rev)
            }
            counterpunch_core::doc_store::GlyphSlot::Raw(v) => {
                let (comp_ids, edges) =
                    counterpunch_core::ydoc::collect_glyph_dep_edges(v, gid, &id_by_name);
                if let Some(cps) = v.get("codepoints").and_then(JsonValue::as_array) {
                    for cp_v in cps {
                        if let Some(cp) = cp_v.as_u64() {
                            let members = codepoint_index_map.entry(cp.to_string()).or_default();
                            if !members.iter().any(|m| m == gid) {
                                members.push(gid.clone());
                            }
                        }
                    }
                }
                let latest_rev = v
                    .get("latestGlyphRevision")
                    .and_then(JsonValue::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("0")
                    .to_string();
                let mut entry =
                    counterpunch_core::ydoc::build_glyph_catalog_entry_json(v, gid, comp_ids);
                if latest_rev != "0" {
                    if let Some(eo) = entry.as_object_mut() {
                        eo.insert(
                            "latestGlyphRevision".to_string(),
                            JsonValue::String(latest_rev.clone()),
                        );
                    }
                }
                (entry, edges, latest_rev)
            }
        };

        entries.insert(gid.clone(), entry);
        if !dep_edges.is_empty() {
            let mut target_map = JsonMap::with_capacity(dep_edges.len());
            for (tid, kind) in dep_edges {
                target_map.insert(tid, JsonValue::String(kind.to_string()));
            }
            dep_edges_json.insert(gid.clone(), JsonValue::Object(target_map));
        }
        dep_source_rev.insert(gid.clone(), JsonValue::String(latest_rev));
    }

    let mut codepoint_index: JsonMap<String, JsonValue> =
        JsonMap::with_capacity(codepoint_index_map.len());
    for (cp, members) in codepoint_index_map {
        codepoint_index.insert(
            cp,
            JsonValue::Array(members.into_iter().map(JsonValue::String).collect()),
        );
    }

    // 3. Reconcile against any previous `glyphCatalog` / `codepointIndex` in `doc.meta`
    // (exact parity with `applyCloudOwnedData` in `cloud-glyph-catalog.ts`).
    let prev_catalog = doc
        .meta
        .get("glyphCatalog")
        .and_then(JsonValue::as_object)
        .cloned();
    let prev_cp_index = doc
        .meta
        .get("codepointIndex")
        .and_then(JsonValue::as_object)
        .cloned();
    if let Some(prev_cat) = prev_catalog {
        let sparse_rebuild = prev_cat.iter().any(|(gid, e)| {
            e.get("deleted").and_then(JsonValue::as_bool) != Some(true) && !body_ids.contains(gid)
        });
        if sparse_rebuild {
            if let Some(prev_idx) = prev_cp_index {
                let mut merged_idx = prev_idx;
                for (k, v) in codepoint_index {
                    merged_idx.insert(k, v);
                }
                codepoint_index = merged_idx;
            }
        }
        for (gid, prev_entry) in prev_cat {
            if let Some(rebuilt) = entries.get_mut(&gid) {
                if let (Some(ro), Some(po)) = (rebuilt.as_object_mut(), prev_entry.as_object()) {
                    let prev_gen = po
                        .get("generation")
                        .and_then(JsonValue::as_i64)
                        .unwrap_or(0);
                    ro.insert("generation".to_string(), JsonValue::Number(prev_gen.into()));
                    let rebuilt_has_comps = ro
                        .get("componentIds")
                        .and_then(JsonValue::as_array)
                        .is_some_and(|a| !a.is_empty());
                    if !rebuilt_has_comps {
                        if let Some(prev_comps) = po
                            .get("componentIds")
                            .and_then(JsonValue::as_array)
                            .filter(|a| !a.is_empty())
                        {
                            ro.insert(
                                "componentIds".to_string(),
                                JsonValue::Array(prev_comps.clone()),
                            );
                        }
                    }
                }
                continue;
            }
            let explicit_delete =
                prev_entry.get("deleted").and_then(JsonValue::as_bool) == Some(true);
            if sparse_rebuild && !explicit_delete {
                entries.insert(gid, prev_entry);
                continue;
            }
            if let Some(po) = prev_entry.as_object() {
                let prev_gen = po
                    .get("generation")
                    .and_then(JsonValue::as_i64)
                    .unwrap_or(0);
                let mut tomb = JsonMap::new();
                tomb.insert("glyphId".to_string(), JsonValue::String(gid.clone()));
                tomb.insert(
                    "name".to_string(),
                    po.get("name")
                        .cloned()
                        .unwrap_or_else(|| JsonValue::String(String::new())),
                );
                tomb.insert("codepoints".to_string(), JsonValue::Array(Vec::new()));
                if let Some(pn) = po.get("productionName") {
                    tomb.insert("productionName".to_string(), pn.clone());
                }
                tomb.insert(
                    "latestGlyphRevision".to_string(),
                    po.get("latestGlyphRevision")
                        .cloned()
                        .unwrap_or_else(|| JsonValue::String("0".to_string())),
                );
                tomb.insert(
                    "exported".to_string(),
                    po.get("exported")
                        .cloned()
                        .unwrap_or(JsonValue::Bool(true)),
                );
                tomb.insert("deleted".to_string(), JsonValue::Bool(true));
                tomb.insert(
                    "generation".to_string(),
                    JsonValue::Number((prev_gen + 1).into()),
                );
                entries.insert(gid, JsonValue::Object(tomb));
            }
        }
    }

    let glyph_order_val = JsonValue::Array(glyph_order);
    let glyph_catalog_val = JsonValue::Object(entries);
    let codepoint_index_val = JsonValue::Object(codepoint_index);

    // 4. Update `doc.meta` in-place (matching `writeOwnedToCoreJson`).
    {
        let meta = std::sync::Arc::make_mut(&mut doc.meta);
        meta.insert("glyphOrder".to_string(), glyph_order_val.clone());
        meta.insert("glyphCatalog".to_string(), glyph_catalog_val.clone());
        meta.insert("codepointIndex".to_string(), codepoint_index_val.clone());
        let remove_fs = if let Some(fs) = meta
            .get_mut("format_specific")
            .and_then(JsonValue::as_object_mut)
        {
            fs.remove("space.counterpunch.cloud");
            fs.is_empty()
        } else {
            false
        };
        if remove_fs {
            meta.remove("format_specific");
        }
    }
    doc.revision += 1;
    doc.meta_revision += 1;

    let result = serde_json::json!({
        "glyphOrder": glyph_order_val,
        "glyphCatalog": glyph_catalog_val,
        "codepointIndex": codepoint_index_val,
        "fontDeps": {
            "edges": JsonValue::Object(dep_edges_json),
            "sourceRevision": JsonValue::Object(dep_source_rev),
        }
    });
    serde_json::to_string(&result).map_err(|e| format!("Failed to serialize cloud owned data: {e}"))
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
/// CW-132: Takes `Vec<u8>` directly (zero extra wasm-bindgen copy) and shares the
/// worker's `LAST_COMPILED_TTF_CACHE` `Arc<Vec<u8>>` in unified mode when bytes match.
#[wasm_bindgen]
pub fn harfrust_create_font(ttf_bytes: Vec<u8>) -> Result<u32, JsValue> {
    let bytes_arc = if SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        if let Some(shared) = crate::shared_last_compiled_ttf_if_eq(&ttf_bytes) {
            drop(ttf_bytes);
            shared
        } else {
            Arc::new(ttf_bytes)
        }
    } else {
        Arc::new(ttf_bytes)
    };
    let entry = Arc::new(CachedShaperFont::new(bytes_arc).map_err(err_to_js)?);
    let id = HARFRUST_NEXT_ID.fetch_add(1, Ordering::Relaxed);
    lock_hf().insert(id, entry);
    Ok(id)
}

/// CW-137 / CW-145: Create a `harfrust` font handle directly from the worker's
/// `LAST_COMPILED_TTF_CACHE` `Arc<Vec<u8>>` when BOTH its byte length and FNV-1a
/// 32-bit content hash match, avoiding the transient `wasm-bindgen` `Vec<u8>` copy.
#[wasm_bindgen]
pub fn harfrust_create_font_from_last_compiled(
    expected_len: usize,
    expected_hash: u32,
) -> Option<u32> {
    let bytes_arc = crate::shared_last_compiled_ttf_if_len_and_hash(expected_len, expected_hash)?;
    let entry = Arc::new(CachedShaperFont::new(bytes_arc).ok()?);
    let id = HARFRUST_NEXT_ID.fetch_add(1, Ordering::Relaxed);
    lock_hf().insert(id, entry);
    Some(id)
}

/// CW-182: Return the compiled TTF's glyph order directly from `CachedShaperFont.ttf_bytes`
/// without copying TTF bytes across JS→WASM.
#[wasm_bindgen]
pub fn harfrust_glyph_order(font_id: u32) -> Result<Vec<String>, JsValue> {
    let entry = {
        let guard = lock_hf();
        guard.get(&font_id).map(Arc::clone)
    };
    let Some(entry) = entry else {
        return Err(JsValue::from_str(&format!(
            "harfrust font {font_id} not found"
        )));
    };
    crate::fast_ttf_patch::extract_ttf_glyph_order(entry.ttf_bytes())
        .map(|names| names.into_iter().map(|s| s.to_string()).collect())
        .ok_or_else(|| JsValue::from_str("Failed to extract glyph order from harfrust font"))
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

fn harfrust_set_variations_typed_inner(
    font_id: u32,
    tags_packed: &[u32],
    values: &[f32],
) -> Result<(), String> {
    if tags_packed.len() != values.len() {
        return Err("tags_packed and values must have equal length".to_string());
    }
    let existing = {
        let guard = lock_hf();
        guard.get(&font_id).map(Arc::clone)
    };
    let Some(existing) = existing else {
        return Err(format!("harfrust font {font_id} not found"));
    };
    let mut vars: Vec<([u8; 4], f32)> = Vec::with_capacity(tags_packed.len());
    for (&tag_u32, &val) in tags_packed.iter().zip(values.iter()) {
        let bytes = tag_u32.to_be_bytes();
        if std::str::from_utf8(&bytes).is_err() {
            return Err(format!("Invalid UTF-8 axis tag 0x{tag_u32:08x}"));
        }
        vars.push((bytes, val));
    }
    vars.sort_by_key(|(b, _)| *b);
    let var_refs: Vec<(&str, f32)> = vars
        .iter()
        .map(|(b, v)| (std::str::from_utf8(b).unwrap(), *v))
        .collect();
    let updated = Arc::new(existing.with_variations(&var_refs));
    let mut guard = lock_hf();
    if guard.contains_key(&font_id) {
        guard.insert(font_id, updated);
    }
    Ok(())
}

/// CW-23: Set OpenType variation coordinates on a `harfrust` font using packed
/// 4-byte big-endian ASCII axis tags and `f32` values (zero JSON or `HashMap`
/// allocation).
#[wasm_bindgen]
pub fn harfrust_set_variations_typed(
    font_id: u32,
    tags_packed: &[u32],
    values: &[f32],
) -> Result<(), JsValue> {
    harfrust_set_variations_typed_inner(font_id, tags_packed, values).map_err(err_to_js)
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
        merge_and_store_shared_preview_glyphs(doc, modified.iter().map(SmolStr::as_str), false);
    } else if publish_mode == 2 && SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        if SHARED_ACTIVE_FONT.load().is_some() {
            let mut updated_arcs = Vec::with_capacity(modified.len());
            for name in modified {
                if let Some(&idx) = doc.glyph_index.get(name.as_str()) {
                    if let Some(g_arc) = doc.glyphs[idx].to_babelfont_glyph_arc() {
                        // CW-138: Share exact lossless Arc<Glyph> with DOC_STORE (0 clones).
                        updated_arcs.push(g_arc);
                    }
                }
            }
            if !updated_arcs.is_empty() {
                merge_glyph_arcs_into_shared_active_font(&updated_arcs, true, doc.revision);
            }
        }
    }
}

fn recompose_no_diff(
    handle: u32,
    publish_mode: u8,
    run: impl FnOnce(
        &mut counterpunch_core::FontLayer,
        &counterpunch_core::recomposition::DependencyMaps,
    ) -> std::collections::BTreeSet<SmolStr>,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let (cascaded, modified) = doc
            .with_layer_mut(|layer| run(layer, &maps))
            .map_err(err_to_js)?;
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let out: Vec<&str> = cascaded.iter().map(|s| s.as_str()).collect();
        to_json_js(&out)
    })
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
    let seeds = parse_smolstr_list_json(seed_glyphs_json)?;
    if seeds.is_empty() {
        return Ok("[]".to_string());
    }
    recompose_no_diff(handle, publish_mode, |layer, maps| {
        counterpunch_core::recomposition::recompose_cascade_with_maps(
            layer,
            &seeds,
            station_id.as_deref(),
            maps,
        )
    })
}

/// CW-20 / #10: Shared helper for single-drawing cascading edits in `model_bridge`.
fn edit_drawing_and_cascade(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    preserve_self: bool,
    publish_mode: u8,
    edit: impl FnOnce(&counterpunch_core::FontLayer, &mut babelfont::Glyph, usize) -> bool,
) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "[]".to_string(), |doc| {
        let Some(glyph_name) = doc
            .glyphs
            .get(glyph_idx)
            .and_then(|s| s.name())
            .map(SmolStr::new)
        else {
            return Ok("[]".to_string());
        };
        let maps = doc.dependency_maps().map_err(err_to_js)?;
        let ((changed, cascaded), modified) = doc
            .with_layer_mut(|layer| {
                let read_snap = layer.clone();
                let mut station_id = None;
                let mut changed = false;
                if let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) {
                    if let Some(d) = g.layers.get(layer_idx) {
                        station_id =
                            counterpunch_core::metrics::drawing_station_id(d).map(str::to_string);
                        changed = edit(&read_snap, g, layer_idx);
                    }
                }
                if !changed {
                    layer.delta.glyphs.remove(&glyph_name);
                    return (false, std::collections::BTreeSet::new());
                }
                let cascaded = if preserve_self {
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
                } else {
                    counterpunch_core::recomposition::recompose_cascade_with_maps(
                        layer,
                        &[glyph_name.clone()],
                        station_id.as_deref(),
                        &maps,
                    )
                };
                (true, cascaded)
            })
            .map_err(err_to_js)?;
        if !changed {
            return Ok("[]".to_string());
        }
        publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
        let mut out: Vec<&str> = Vec::with_capacity(cascaded.len() + 1);
        out.push(glyph_name.as_str());
        for s in &cascaded {
            if s != &glyph_name {
                out.push(s.as_str());
            }
        }
        to_json_js(&out)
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
    recompose_no_diff(handle, publish_mode, |layer, maps| {
        counterpunch_core::recomposition::recompose_for_kerning_pair_with_maps(
            layer,
            first_key,
            second_key,
            station_id.as_deref(),
            maps,
        )
    })
}

/// Rebuild automatic composites affected by kerning group membership changes.
#[wasm_bindgen]
pub fn doc_recompose_for_kerning_group_membership(
    handle: u32,
    glyph_names_json: &str,
    publish_mode: u8,
) -> Result<String, JsValue> {
    let names = parse_smolstr_list_json(glyph_names_json)?;
    if names.is_empty() {
        return Ok("[]".to_string());
    }
    recompose_no_diff(handle, publish_mode, |layer, maps| {
        counterpunch_core::recomposition::recompose_for_kerning_group_membership_with_maps(
            layer, &names, maps,
        )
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
    if !x.is_finite() || !y.is_finite() {
        return Ok("[]".to_string());
    }
    let x = if x == 0.0 { 0.0 } else { x };
    let y = if y == 0.0 { 0.0 } else { y };
    edit_drawing_and_cascade(handle, glyph_idx, layer_idx, false, publish_mode, |_, g, l_idx| {
        let Some(a) = g.layers[l_idx].anchors.get_mut(anchor_idx) else {
            return false;
        };
        a.x = x;
        a.y = y;
        true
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
    if !target_lsb.is_finite() {
        return Ok("[]".to_string());
    }
    let target_lsb = if target_lsb == 0.0 { 0.0 } else { target_lsb };
    edit_drawing_and_cascade(handle, glyph_idx, layer_idx, true, publish_mode, |read_snap, g, l_idx| {
        let mut bg_shift: Option<(String, f64)> = None;
        let changed = if let Some(dx) = counterpunch_core::metrics::apply_direct_lsb_at_y_delta(
            read_snap,
            &mut g.layers[l_idx],
            target_lsb,
            None,
        ) {
            if let Some(ref bg_id) = g.layers[l_idx].background_layer_id {
                bg_shift = Some((bg_id.clone(), dx));
            }
            true
        } else {
            false
        };
        if let Some((bg_id, dx)) = bg_shift {
            if let Some(bg_d) = g.layers.iter_mut().find(|l| l.id.as_deref() == Some(bg_id.as_str())) {
                counterpunch_core::metrics::shift_drawing_offset(bg_d, dx);
            }
        }
        changed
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
    if !target_rsb.is_finite() {
        return Ok("[]".to_string());
    }
    let target_rsb = if target_rsb == 0.0 { 0.0 } else { target_rsb };
    edit_drawing_and_cascade(handle, glyph_idx, layer_idx, true, publish_mode, |read_snap, g, l_idx| {
        counterpunch_core::metrics::apply_direct_rsb(read_snap, &mut g.layers[l_idx], target_rsb)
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
    if !width.is_finite() {
        return Ok("[]".to_string());
    }
    let width_f32 = width as f32;
    if !width_f32.is_finite() {
        return Ok("[]".to_string());
    }
    let width_f32 = if width_f32 == 0.0 { 0.0 } else { width_f32 };
    edit_drawing_and_cascade(handle, glyph_idx, layer_idx, true, publish_mode, |_, g, l_idx| {
        g.layers[l_idx].width = width_f32;
        true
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
    if !x.is_finite() || !y.is_finite() {
        return Ok("[]".to_string());
    }
    let x = if x == 0.0 { 0.0 } else { x };
    let y = if y == 0.0 { 0.0 } else { y };
    edit_drawing_and_cascade(handle, glyph_idx, layer_idx, false, publish_mode, |_, g, l_idx| {
        let Some(babelfont::Shape::Path(p)) = g.layers[l_idx].shapes.get_mut(shape_idx) else {
            return false;
        };
        let Some(n) = p.nodes.get_mut(node_idx) else {
            return false;
        };
        n.x = x;
        n.y = y;
        true
    })
}

/// Shared helper for single-drawing cascading edits returning both the mutated
/// glyph list AND structured before/after layer diffs (`{"mutated":[...],"diffs":[...]}`)
/// so tracked browser edits (`PatchSyncEngine`) execute 100% in Rust without TS fallbacks.
fn edit_drawing_and_cascade_with_diff(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    preserve_self: bool,
    publish_mode: u8,
    edit: impl FnOnce(&counterpunch_core::FontLayer, &mut babelfont::Glyph, usize) -> bool,
) -> Result<String, JsValue> {
    with_doc_mut_result(
        handle,
        || r#"{"mutated":[],"diffs":[]}"#.to_string(),
        |doc| {
            let Some(glyph_name) = doc
                .glyphs
                .get(glyph_idx)
                .and_then(|s| s.name())
                .map(SmolStr::new)
            else {
                return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
            };
            let prev_shared = doc.to_shared_unified_arc().map_err(err_to_js)?;
            let maps = doc.dependency_maps().map_err(err_to_js)?;
            let ((changed, cascaded), modified) = doc
                .with_layer_mut(|layer| {
                    let read_snap = layer.clone();
                    let mut station_id = None;
                    let mut changed = false;
                    if let Some(g) = layer.get_glyph_mut(glyph_name.as_str()) {
                        if let Some(d) = g.layers.get(layer_idx) {
                            station_id =
                                counterpunch_core::metrics::drawing_station_id(d).map(str::to_string);
                            changed = edit(&read_snap, g, layer_idx);
                        }
                    }
                    if !changed {
                        layer.delta.glyphs.remove(&glyph_name);
                        return (false, std::collections::BTreeSet::new());
                    }
                    let cascaded = if preserve_self {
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
                    } else {
                        counterpunch_core::recomposition::recompose_cascade_with_maps(
                            layer,
                            &[glyph_name.clone()],
                            station_id.as_deref(),
                            &maps,
                        )
                    };
                    (true, cascaded)
                })
                .map_err(err_to_js)?;
            if !changed {
                return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
            }
            publish_modified_glyphs_from_doc(doc, &modified, publish_mode);
            let mut all_changed = cascaded.clone();
            all_changed.insert(glyph_name.clone());
            let diffs = collect_cascade_layer_diffs(doc, &prev_shared, &all_changed);
            let mut mutated: Vec<&str> = Vec::with_capacity(cascaded.len() + 1);
            mutated.push(glyph_name.as_str());
            for s in &cascaded {
                if s != &glyph_name {
                    mutated.push(s.as_str());
                }
            }
            serde_json::to_string(&serde_json::json!({
                "mutated": mutated,
                "diffs": diffs,
            }))
            .map_err(err_to_js)
        },
    )
}

#[wasm_bindgen]
pub fn doc_set_lsb_and_cascade_with_diff(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    target_lsb: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    if !target_lsb.is_finite() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    let target_lsb = if target_lsb == 0.0 { 0.0 } else { target_lsb };
    edit_drawing_and_cascade_with_diff(
        handle,
        glyph_idx,
        layer_idx,
        true,
        publish_mode,
        |read_snap, g, l_idx| {
            let mut bg_shift: Option<(String, f64)> = None;
            let changed = if let Some(dx) = counterpunch_core::metrics::apply_direct_lsb_at_y_delta(
                read_snap,
                &mut g.layers[l_idx],
                target_lsb,
                None,
            ) {
                if let Some(ref bg_id) = g.layers[l_idx].background_layer_id {
                    bg_shift = Some((bg_id.clone(), dx));
                }
                true
            } else {
                false
            };
            if let Some((bg_id, dx)) = bg_shift {
                if let Some(bg_d) = g
                    .layers
                    .iter_mut()
                    .find(|l| l.id.as_deref() == Some(bg_id.as_str()))
                {
                    counterpunch_core::metrics::shift_drawing_offset(bg_d, dx);
                }
            }
            changed
        },
    )
}

#[wasm_bindgen]
pub fn doc_set_rsb_and_cascade_with_diff(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    target_rsb: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    if !target_rsb.is_finite() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    let target_rsb = if target_rsb == 0.0 { 0.0 } else { target_rsb };
    edit_drawing_and_cascade_with_diff(
        handle,
        glyph_idx,
        layer_idx,
        true,
        publish_mode,
        |read_snap, g, l_idx| {
            counterpunch_core::metrics::apply_direct_rsb(read_snap, &mut g.layers[l_idx], target_rsb)
        },
    )
}

#[wasm_bindgen]
pub fn doc_set_width_and_cascade_with_diff(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    width: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    if !width.is_finite() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    let width_f32 = width as f32;
    if !width_f32.is_finite() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    let width_f32 = if width_f32 == 0.0 { 0.0 } else { width_f32 };
    edit_drawing_and_cascade_with_diff(
        handle,
        glyph_idx,
        layer_idx,
        true,
        publish_mode,
        |_, g, l_idx| {
            if (g.layers[l_idx].width - width_f32).abs() <= 1e-6 {
                return false;
            }
            g.layers[l_idx].width = width_f32;
            true
        },
    )
}

#[wasm_bindgen]
pub fn doc_move_anchor_and_cascade_with_diff(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    anchor_idx: usize,
    x: f64,
    y: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    if !x.is_finite() || !y.is_finite() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    let x = if x == 0.0 { 0.0 } else { x };
    let y = if y == 0.0 { 0.0 } else { y };
    edit_drawing_and_cascade_with_diff(
        handle,
        glyph_idx,
        layer_idx,
        false,
        publish_mode,
        |_, g, l_idx| {
            let Some(a) = g.layers[l_idx].anchors.get_mut(anchor_idx) else {
                return false;
            };
            if (a.x - x).abs() <= 1e-9 && (a.y - y).abs() <= 1e-9 {
                return false;
            }
            a.x = x;
            a.y = y;
            true
        },
    )
}

#[wasm_bindgen]
pub fn doc_move_node_and_cascade_with_diff(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    shape_idx: usize,
    node_idx: usize,
    x: f64,
    y: f64,
    publish_mode: u8,
) -> Result<String, JsValue> {
    if !x.is_finite() || !y.is_finite() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    let x = if x == 0.0 { 0.0 } else { x };
    let y = if y == 0.0 { 0.0 } else { y };
    edit_drawing_and_cascade_with_diff(
        handle,
        glyph_idx,
        layer_idx,
        false,
        publish_mode,
        |_, g, l_idx| {
            let Some(babelfont::Shape::Path(p)) = g.layers[l_idx].shapes.get_mut(shape_idx) else {
                return false;
            };
            let Some(n) = p.nodes.get_mut(node_idx) else {
                return false;
            };
            if (n.x - x).abs() <= 1e-9 && (n.y - y).abs() <= 1e-9 {
                return false;
            }
            n.x = x;
            n.y = y;
            true
        },
    )
}

/// Calculate outline interpolation compatibility across a glyph's drawings in Rust.
#[wasm_bindgen]
pub fn doc_calculate_outline_compatibility(
    handle: u32,
    glyph_name: &str,
) -> Result<String, JsValue> {
    with_doc_read_layer_result(handle, || "null".to_string(), |layer| {
        let res = layer.get_glyph(glyph_name).map(|glyph| {
            counterpunch_core::preflight::calculate_outline_compatibility_for_layer(layer, glyph)
        });
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Batch outline-compatibility summary for every glyph in the document in one Rust pass.
#[wasm_bindgen]
pub fn doc_batch_outline_compatibility_summary(handle: u32) -> Result<String, JsValue> {
    with_doc_read_layer_result(handle, || "null".to_string(), |layer| {
        let res = counterpunch_core::preflight::batch_outline_compatibility_summary(layer);
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Return all glyph names with at least one wrong-direction closed contour in one Rust pass.
#[wasm_bindgen]
pub fn doc_wrong_contour_direction_glyph_names(handle: u32) -> Result<String, JsValue> {
    with_doc_read_layer_result(handle, || "null".to_string(), |layer| {
        let res = counterpunch_core::preflight::wrong_contour_direction_glyph_names(layer);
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
    with_doc_read_layer_result(handle, || "null".to_string(), |layer| {
        let res = counterpunch_core::preflight::preflight_delete_glyphs_detailed(layer, &names);
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Preflight manual-to-automatic component conversion in Rust.
#[wasm_bindgen]
pub fn doc_preflight_manual_component_conversion(handle: u32) -> Result<String, JsValue> {
    with_doc_read_layer_result(handle, || "null".to_string(), |layer| {
        let res = counterpunch_core::recomposition::preflight_manual_component_conversion(layer);
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Plan Counterpunch glyph renames in pure Rust (Unicode names, skill suggestions,
/// feature-aware suffix normalization, followers, and collision resolution).
#[wasm_bindgen]
pub fn doc_plan_counterpunch_glyph_renames(
    handle: u32,
    codepoint_names_json: &str,
    extra_renames_json: &str,
) -> Result<String, JsValue> {
    let codepoint_names: HashMap<u32, String> =
        serde_json::from_str(codepoint_names_json).map_err(err_to_js)?;
    let extra_renames: HashMap<String, String> =
        serde_json::from_str(extra_renames_json).map_err(err_to_js)?;
    with_doc_read_layer_result(handle, || "null".to_string(), |layer| {
        let plan = counterpunch_core::convert::plan_counterpunch_glyph_renames(
            layer,
            &codepoint_names,
            &extra_renames,
        );
        serde_json::to_string(&plan).map_err(err_to_js)
    })
}

/// Run the unified Convert to Counterpunch pipeline in pure Rust on `handle`.
#[wasm_bindgen]
pub fn doc_convert_to_counterpunch(
    handle: u32,
    options_json: &str,
    inputs_json: &str,
) -> Result<String, JsValue> {
    let options: counterpunch_core::convert::ConvertToCounterpunchOptions =
        serde_json::from_str(options_json).map_err(err_to_js)?;
    let inputs: counterpunch_core::convert::ConvertToCounterpunchInputs =
        serde_json::from_str(inputs_json).map_err(err_to_js)?;
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let (res, _modified) = doc
            .with_layer_mut_result(|layer| {
                counterpunch_core::convert::convert_to_counterpunch(layer, &options, &inputs)
            })
            .map_err(err_to_js)?
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Add a station (master) with cached-model interpolation, free-drawing
/// promotion, axis extension, and automatic composite recomposition in pure Rust.
#[wasm_bindgen]
pub fn doc_add_station(handle: u32, request_json: &str) -> Result<String, JsValue> {
    let req: counterpunch_core::station_ops::AddStationRequest =
        serde_json::from_str(request_json).map_err(err_to_js)?;
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let (res, _modified) = doc
            .with_layer_mut_result(|layer| {
                counterpunch_core::station_ops::add_station_in_layer(layer, &req)
            })
            .map_err(err_to_js)?
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Remove one or more stations (masters) in pure Rust, restoring former free
/// drawings and relinking/removing background drawings atomically.
#[wasm_bindgen]
pub fn doc_remove_stations(handle: u32, station_ids_json: &str) -> Result<String, JsValue> {
    let station_ids: Vec<String> = serde_json::from_str(station_ids_json).map_err(err_to_js)?;
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let (res, _modified) = doc
            .with_layer_mut_result(|layer| {
                counterpunch_core::station_ops::remove_stations_in_layer(layer, &station_ids)
            })
            .map_err(err_to_js)?
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Reinterpolate every non-background drawing belonging to `station_id` from
/// the remaining stations in pure Rust.
#[wasm_bindgen]
pub fn doc_reinterpolate_station(handle: u32, station_id: &str) -> Result<String, JsValue> {
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let (res, _modified) = doc
            .with_layer_mut_result(|layer| {
                counterpunch_core::station_ops::reinterpolate_station_in_layer(layer, station_id)
            })
            .map_err(err_to_js)?
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Add an axis (and optionally station/drawing/instance copies) in pure Rust.
#[wasm_bindgen]
pub fn doc_add_axis(handle: u32, request_json: &str) -> Result<String, JsValue> {
    let req: counterpunch_core::axis_ops::AddAxisRequest =
        serde_json::from_str(request_json).map_err(err_to_js)?;
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let (res, _modified) = doc
            .with_layer_mut_result(|layer| {
                counterpunch_core::axis_ops::add_axis_in_layer(layer, &req)
            })
            .map_err(err_to_js)?
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Apply automatic OpenType feature & class takeover in pure Rust on `handle`.
#[wasm_bindgen]
pub fn doc_apply_feature_takeover(
    handle: u32,
    generated_json: &str,
) -> Result<String, JsValue> {
    let generated: Vec<counterpunch_core::convert::GeneratedFeatureBatch> =
        serde_json::from_str(generated_json).map_err(err_to_js)?;
    with_doc_mut_result(handle, || "null".to_string(), |doc| {
        let (res, _modified) = doc
            .with_layer_mut(|layer| {
                counterpunch_core::convert::apply_feature_takeover_in_layer(layer, &generated)
            })
            .map_err(err_to_js)?;
        serde_json::to_string(&res).map_err(err_to_js)
    })
}

/// Return a compact JSON array of `{name, codepoints, category, components}` for
/// every glyph in `handle` so Python skills and feature generators can inspect
/// the font in one JSON parse without per-glyph JS/Pyodide FFI proxy crossings.
#[wasm_bindgen]
pub fn doc_glyph_feature_snapshot_json(handle: u32) -> Result<String, JsValue> {
    with_doc_read_layer_result(handle, || "[]".to_string(), |layer| {
        let mut rows: Vec<serde_json::Value> = Vec::new();
        for gname in layer.glyph_order() {
            let Some(g) = layer.get_glyph(&gname) else {
                continue;
            };
            let components: Vec<&str> = g
                .layers
                .iter()
                .find(|d| !d.is_background)
                .map(|d| {
                    d.shapes
                        .iter()
                        .filter_map(|s| match s {
                            babelfont::Shape::Component(c) => Some(c.reference.as_str()),
                            _ => None,
                        })
                        .collect()
                })
                .unwrap_or_default();
            let category = format!("{:?}", g.category);
            rows.push(serde_json::json!({
                "name": g.name.as_str(),
                "codepoints": g.codepoints,
                "category": category,
                "components": components,
            }));
        }
        serde_json::to_string(&rows).map_err(err_to_js)
    })
}

fn parse_optional_smolstr_set(raw: Option<String>) -> Result<Option<HashSet<SmolStr>>, JsValue> {
    match raw {
        Some(ref j) if !j.is_empty() => Ok(Some(
            parse_string_list_json(j)?
                .into_iter()
                .map(SmolStr::from)
                .collect(),
        )),
        _ => Ok(None),
    }
}

fn recompose_with_diff(
    handle: u32,
    publish_mode: u8,
    run: impl FnOnce(
        &mut counterpunch_core::FontLayer,
        &counterpunch_core::recomposition::DependencyMaps,
    ) -> std::collections::BTreeSet<SmolStr>,
) -> Result<String, JsValue> {
    with_doc_mut_result(
        handle,
        || r#"{"mutated":[],"diffs":[]}"#.to_string(),
        |doc| {
            let prev_shared = doc.to_shared_unified_arc().map_err(err_to_js)?;
            let maps = doc.dependency_maps().map_err(err_to_js)?;
            let (cascaded, modified) = doc
                .with_layer_mut(|layer| run(layer, &maps))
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

struct ParsedCascadeArgs {
    seeds: Vec<SmolStr>,
    allowed: Option<HashSet<SmolStr>>,
    preserve: Option<HashSet<SmolStr>>,
    skip_self: Option<HashSet<SmolStr>>,
    skip_composites: bool,
}

impl ParsedCascadeArgs {
    fn parse(
        seed_glyphs_json: &str,
        allowed_glyphs_json: Option<String>,
        preserve_glyphs_json: Option<String>,
        skip_self_glyphs_json: Option<String>,
        skip_composites: bool,
    ) -> Result<Option<Self>, JsValue> {
        let seeds = parse_smolstr_list_json(seed_glyphs_json)?;
        if seeds.is_empty() {
            return Ok(None);
        }
        Ok(Some(Self {
            seeds,
            allowed: parse_optional_smolstr_set(allowed_glyphs_json)?,
            preserve: parse_optional_smolstr_set(preserve_glyphs_json)?,
            skip_self: parse_optional_smolstr_set(skip_self_glyphs_json)?,
            skip_composites,
        }))
    }

    fn run(
        &self,
        layer: &mut counterpunch_core::FontLayer,
        station_id: Option<&str>,
        maps: &counterpunch_core::recomposition::DependencyMaps,
    ) -> std::collections::BTreeSet<SmolStr> {
        let opts = counterpunch_core::recomposition::RecomposeOptions {
            allowed_glyphs: self.allowed.as_ref(),
            preserve_glyphs: self.preserve.as_ref(),
            skip_self_glyphs: self.skip_self.as_ref(),
            skip_composites: self.skip_composites,
        };
        counterpunch_core::recomposition::recompose_cascade_with_options(
            layer,
            &self.seeds,
            station_id,
            maps,
            &opts,
        )
    }
}

fn run_cascade_with_parsed_args(
    handle: u32,
    seed_glyphs_json: &str,
    station_id: Option<String>,
    allowed_glyphs_json: Option<String>,
    preserve_glyphs_json: Option<String>,
    skip_self_glyphs_json: Option<String>,
    skip_composites: bool,
    publish_mode: u8,
    with_diff: bool,
) -> Result<String, JsValue> {
    let Some(args) = ParsedCascadeArgs::parse(
        seed_glyphs_json,
        allowed_glyphs_json,
        preserve_glyphs_json,
        skip_self_glyphs_json,
        skip_composites,
    )?
    else {
        return Ok(if with_diff {
            r#"{"mutated":[],"diffs":[]}"#.to_string()
        } else {
            "[]".to_string()
        });
    };
    if with_diff {
        recompose_with_diff(handle, publish_mode, |layer, maps| {
            args.run(layer, station_id.as_deref(), maps)
        })
    } else {
        recompose_no_diff(handle, publish_mode, |layer, maps| {
            args.run(layer, station_id.as_deref(), maps)
        })
    }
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
    run_cascade_with_parsed_args(
        handle,
        seed_glyphs_json,
        station_id,
        allowed_glyphs_json,
        preserve_glyphs_json,
        skip_self_glyphs_json,
        skip_composites,
        publish_mode,
        false,
    )
}

fn decomposed_transform_json(t: &babelfont::DecomposedAffine) -> serde_json::Value {
    serde_json::json!({
        "translation": [t.translation.0, t.translation.1],
        "scale": [t.scale.0, t.scale.1],
        "rotation": t.rotation,
        "skew": [t.skew.0, t.skew.1],
        "order": t.order,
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
            let before_offset = counterpunch_core::metrics::drawing_offset(bl);
            let after_offset = counterpunch_core::metrics::drawing_offset(al);
            let offset_changed = (before_offset - after_offset).abs() > 1e-6;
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
                            let old_t = decomposed_transform_json(&bc.transform);
                            let new_t = decomposed_transform_json(&ac.transform);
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
                || offset_changed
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
                    "oldOffset": if offset_changed { Some(before_offset) } else { None },
                    "newOffset": if offset_changed { Some(after_offset) } else { None },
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
    run_cascade_with_parsed_args(
        handle,
        seed_glyphs_json,
        station_id,
        allowed_glyphs_json,
        preserve_glyphs_json,
        skip_self_glyphs_json,
        skip_composites,
        publish_mode,
        true,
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
    recompose_with_diff(handle, publish_mode, |layer, maps| {
        counterpunch_core::recomposition::recompose_for_kerning_pair_with_maps(
            layer,
            first_key,
            second_key,
            station_id.as_deref(),
            maps,
        )
    })
}

/// Same as `doc_recompose_for_kerning_group_membership`, returning compact per-layer diffs
/// so `PatchSyncEngine` can record derived edits when recording is active.
#[wasm_bindgen]
pub fn doc_recompose_for_kerning_group_membership_with_diff(
    handle: u32,
    glyph_names_json: &str,
    publish_mode: u8,
) -> Result<String, JsValue> {
    let names = parse_smolstr_list_json(glyph_names_json)?;
    if names.is_empty() {
        return Ok(r#"{"mutated":[],"diffs":[]}"#.to_string());
    }
    recompose_with_diff(handle, publish_mode, |layer, maps| {
        counterpunch_core::recomposition::recompose_for_kerning_group_membership_with_maps(
            layer, &names, maps,
        )
    })
}

/// Resolve the non-automatic terminal base glyph for `glyph_name` on `side` (`"left"` or `"right"`).
#[wasm_bindgen]
pub fn doc_resolve_automatic_kerning_terminal(
    handle: u32,
    glyph_name: &str,
    drawing_id: Option<String>,
    side: &str,
) -> Result<String, JsValue> {
    let kside = match side {
        "left" => counterpunch_core::kerning_groups::GlyphKerningSide::Left,
        "right" => counterpunch_core::kerning_groups::GlyphKerningSide::Right,
        other => return Err(err_to_js(format!("Unknown kerning side: {other}"))),
    };
    let terminal = with_doc_read_layer_result(handle, || None, |layer| {
        Ok(
            counterpunch_core::kerning_groups::resolve_automatic_composite_terminal(
                layer,
                glyph_name,
                drawing_id.as_deref(),
                kside,
            ),
        )
    })?;
    serde_json::to_string(&terminal).map_err(err_to_js)
}

/// Plan automatic kerning groups across the font (or an optional glyph subset) in Rust,
/// returning the full plan including station remap patches so JS can apply them through
/// `PatchSyncEngine`.
#[wasm_bindgen]
pub fn doc_plan_automatic_kerning_groups(
    handle: u32,
    skill_hints_json: &str,
    mode: &str,
    skip_glyphs_json: &str,
    only_glyphs_json: Option<String>,
    only_side: Option<String>,
) -> Result<String, JsValue> {
    let hints: std::collections::HashMap<
        SmolStr,
        counterpunch_core::kerning_groups::SkillKerningGroupHint,
    > = serde_json::from_str(skill_hints_json).map_err(err_to_js)?;
    let auto_mode = match mode {
        "replace-all" => counterpunch_core::kerning_groups::KerningGroupAutoMode::ReplaceAll,
        _ => counterpunch_core::kerning_groups::KerningGroupAutoMode::FillMissing,
    };
    let skip_list: Vec<SmolStr> = serde_json::from_str(skip_glyphs_json).map_err(err_to_js)?;
    let skip_set: std::collections::HashSet<SmolStr> = skip_list.into_iter().collect();
    let only_set: Option<std::collections::HashSet<SmolStr>> = match only_glyphs_json {
        Some(raw) if !raw.is_empty() && raw != "null" => {
            let list: Vec<SmolStr> = serde_json::from_str(&raw).map_err(err_to_js)?;
            Some(list.into_iter().collect())
        }
        _ => None,
    };
    let side_filter = match only_side.as_deref() {
        Some("left") => Some(counterpunch_core::kerning_groups::GlyphKerningSide::Left),
        Some("right") => Some(counterpunch_core::kerning_groups::GlyphKerningSide::Right),
        _ => None,
    };
    let payload = with_doc_read_layer_result(
        handle,
        || serde_json::json!(null),
        |layer| {
            let plan = counterpunch_core::kerning_groups::plan_automatic_kerning_groups(
                layer,
                &hints,
                auto_mode,
                &skip_set,
                only_set.as_ref(),
                side_filter,
            );
            let reconcile =
                counterpunch_core::kerning_groups::compute_reconcile_kerning_pairs_for_groups(
                    layer,
                    Some(layer.first_kern_groups()),
                    &plan.next_first_groups,
                    Some(layer.second_kern_groups()),
                    &plan.next_second_groups,
                    auto_mode == counterpunch_core::kerning_groups::KerningGroupAutoMode::ReplaceAll,
                );
            Ok(serde_json::json!({
                "changes": plan.changes,
                "keptCount": plan.kept_count,
                "migratedPairCount": reconcile.migrated_pair_count,
                "preservedExceptionCount": reconcile.preserved_exception_count,
                "nextFirstGroups": plan.next_first_groups,
                "nextSecondGroups": plan.next_second_groups,
                "stationPatches": reconcile.station_patches,
            }))
        },
    )?;
    serde_json::to_string(&payload).map_err(err_to_js)
}

/// Reconcile LTR/RTL station kerning pairs after kerning-group membership changes
/// (copying pairs to split-off newly created groups, migrating emptied groups when requested,
/// and pruning dead orphan pairs for removed groups).
#[wasm_bindgen]
pub fn doc_compute_reconcile_kerning_pairs_for_group_changes(
    handle: u32,
    previous_first_groups_json: Option<String>,
    previous_second_groups_json: Option<String>,
    migrate_emptied_into_existing: bool,
) -> Result<String, JsValue> {
    let prev_first: Option<counterpunch_core::kerning_groups::KerningGroupsMap> =
        match previous_first_groups_json {
            Some(raw) if !raw.is_empty() && raw != "null" => {
                Some(serde_json::from_str(&raw).map_err(err_to_js)?)
            }
            _ => None,
        };
    let prev_second: Option<counterpunch_core::kerning_groups::KerningGroupsMap> =
        match previous_second_groups_json {
            Some(raw) if !raw.is_empty() && raw != "null" => {
                Some(serde_json::from_str(&raw).map_err(err_to_js)?)
            }
            _ => None,
        };
    let patch = with_doc_read_layer_result(
        handle,
        counterpunch_core::kerning_groups::KerningPairReconcilePatch::default,
        |layer| {
            Ok(
                counterpunch_core::kerning_groups::compute_reconcile_kerning_pairs_for_group_changes(
                    layer,
                    prev_first.as_ref(),
                    prev_second.as_ref(),
                    migrate_emptied_into_existing,
                ),
            )
        },
    )?;
    serde_json::to_string(&patch).map_err(err_to_js)
}

/// Compute kerning-group propagation from changed base glyphs to matching automatic composites.
#[wasm_bindgen]
pub fn doc_compute_propagate_base_kerning_groups(
    handle: u32,
    changed_glyphs_json: &str,
    previous_first_groups_json: Option<String>,
    previous_second_groups_json: Option<String>,
) -> Result<String, JsValue> {
    let changed = parse_smolstr_list_json(changed_glyphs_json)?;
    let prev_first: Option<counterpunch_core::kerning_groups::KerningGroupsMap> =
        match previous_first_groups_json {
            Some(raw) if !raw.is_empty() && raw != "null" => {
                Some(serde_json::from_str(&raw).map_err(err_to_js)?)
            }
            _ => None,
        };
    let prev_second: Option<counterpunch_core::kerning_groups::KerningGroupsMap> =
        match previous_second_groups_json {
            Some(raw) if !raw.is_empty() && raw != "null" => {
                Some(serde_json::from_str(&raw).map_err(err_to_js)?)
            }
            _ => None,
        };
    let patch = with_doc_read_layer_result(
        handle,
        || counterpunch_core::kerning_groups::PropagateKerningGroupsPatch {
            changes: Vec::new(),
            next_first_groups: None,
            next_second_groups: None,
        },
        |layer| {
            Ok(
                counterpunch_core::kerning_groups::compute_propagate_base_kerning_groups(
                    layer,
                    &changed,
                    prev_first.as_ref(),
                    prev_second.as_ref(),
                ),
            )
        },
    )?;
    serde_json::to_string(&patch).map_err(err_to_js)
}

/// Compute a kerning-group rename (groups + station LTR/RTL kerning patches) in Rust.
#[wasm_bindgen]
pub fn doc_compute_kerning_group_rename(
    handle: u32,
    is_first: bool,
    old_name: &str,
    new_name: &str,
) -> Result<String, JsValue> {
    let patch = with_doc_read_layer_result(
        handle,
        || None,
        |layer| {
            counterpunch_core::kerning_groups::compute_kerning_group_rename(
                layer, is_first, old_name, new_name,
            )
            .map(Some)
            .map_err(err_to_js)
        },
    )?;
    serde_json::to_string(&patch).map_err(err_to_js)
}

/// Compute a kerning-group merge (groups + station LTR/RTL kerning patches) in Rust.
#[wasm_bindgen]
pub fn doc_compute_kerning_group_merge(
    handle: u32,
    is_first: bool,
    source_name: &str,
    target_name: &str,
) -> Result<String, JsValue> {
    let patch = with_doc_read_layer_result(
        handle,
        || None,
        |layer| {
            counterpunch_core::kerning_groups::compute_kerning_group_merge(
                layer,
                is_first,
                source_name,
                target_name,
            )
            .map(Some)
            .map_err(err_to_js)
        },
    )?;
    serde_json::to_string(&patch).map_err(err_to_js)
}

/// Preflight kerning-pair promotion and redundant-exception cleanup in Rust.
#[wasm_bindgen]
pub fn doc_plan_kerning_pair_cleanup(handle: u32) -> Result<String, JsValue> {
    let plan = with_doc_read_layer_result(
        handle,
        || counterpunch_core::kerning_groups::KerningPairCleanupPlan {
            promoted_count: 0,
            removed_redundant_count: 0,
        },
        |layer| Ok(counterpunch_core::kerning_groups::plan_kerning_pair_cleanup(layer)),
    )?;
    serde_json::to_string(&plan).map_err(err_to_js)
}

/// Compute kerning-pair promotion and redundant-exception cleanup patches in Rust.
#[wasm_bindgen]
pub fn doc_compute_kerning_pair_cleanup(handle: u32) -> Result<String, JsValue> {
    let patch = with_doc_read_layer_result(
        handle,
        || counterpunch_core::kerning_groups::KerningPairCleanupPatch {
            promoted_count: 0,
            removed_redundant_count: 0,
            station_patches: Vec::new(),
        },
        |layer| Ok(counterpunch_core::kerning_groups::compute_kerning_pair_cleanup(layer)),
    )?;
    serde_json::to_string(&patch).map_err(err_to_js)
}

fn with_doc_drawing<R>(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    default: impl FnOnce() -> R,
    f: impl FnOnce(&counterpunch_core::FontLayer, &babelfont::Glyph, &babelfont::Layer) -> R,
) -> Result<R, JsValue> {
    let glyph_name = DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .and_then(|doc| doc.glyphs.get(glyph_idx))
            .and_then(|s| s.name())
            .map(SmolStr::new)
    });
    let Some(glyph_name) = glyph_name else {
        return Ok(default());
    };
    let out = with_doc_read_layer_result(handle, || None, |layer| {
        Ok(layer
            .get_glyph(glyph_name.as_str())
            .and_then(|g| g.layers.get(layer_idx).map(|d| f(layer, g, d))))
    })?;
    Ok(out.unwrap_or_else(default))
}

/// Compute canonical compile-facing baking overrides (width + component translations)
/// for an automatic composite drawing with relative `=+/-=` metrics keys.
/// Returns `"null"` when no compile-facing adjustment is needed.
#[wasm_bindgen]
pub fn doc_drawing_to_compile_bake(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
) -> Result<String, JsValue> {
    let bake = with_doc_drawing(handle, glyph_idx, layer_idx, || None, |layer, g, d| {
        let is_auto = counterpunch_core::recomposition::is_automatic_aligned_drawing(d);
        counterpunch_core::metrics::compute_compile_drawing_bake(layer, g, d, is_auto)
    })?;
    match bake {
        Some(b) => serde_json::to_string(&serde_json::json!({
            "width": b.width,
            "placements": b.placements,
        }))
        .map_err(err_to_js),
        None => Ok("null".to_string()),
    }
}

/// Compute canonical automatic composition layout for a single drawing in Rust.
#[wasm_bindgen]
pub fn doc_get_automatic_composition_layout(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    allow_manual: bool,
) -> Result<String, JsValue> {
    let layout = with_doc_drawing(handle, glyph_idx, layer_idx, || None, |layer, g, d| {
        if !allow_manual && !counterpunch_core::recomposition::is_automatic_aligned_drawing(d) {
            return None;
        }
        counterpunch_core::recomposition::compute_automatic_layout(layer, g, d)
    })?;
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
    let options = with_doc_drawing(handle, glyph_idx, layer_idx, Vec::new, |layer, g, d| {
        counterpunch_core::recomposition::automatic_component_target_anchor_options(
            layer, g, d, comp_idx,
        )
    })?;
    serde_json::to_string(&options).map_err(err_to_js)
}

fn parsed_metrics_key_to_json(
    parsed: counterpunch_core::metrics::ParsedMetricsKey,
) -> serde_json::Value {
    match parsed {
        counterpunch_core::metrics::ParsedMetricsKey::Absolute(value) => serde_json::json!({
            "kind": "constant",
            "value": value,
            "referencedGlyphNames": []
        }),
        counterpunch_core::metrics::ParsedMetricsKey::RelativeOffset(delta) => {
            serde_json::json!({
                "kind": "automatic-offset",
                "delta": delta,
                "referencedGlyphNames": []
            })
        }
        counterpunch_core::metrics::ParsedMetricsKey::GlyphRef {
            glyph_name,
            offset_y,
            op,
            opposite_side,
        } => {
            let referenced: Vec<&str> = glyph_name.as_deref().into_iter().collect();
            let operation = op.map(|(operator, value)| {
                serde_json::json!({
                    "operator": operator.as_str(),
                    "value": value
                })
            });
            serde_json::json!({
                "kind": "reference",
                "glyphName": glyph_name,
                "mirror": opposite_side,
                "offsetY": offset_y,
                "operation": operation,
                "referencedGlyphNames": referenced
            })
        }
    }
}

/// Parse a Glyphs/Counterpunch metrics key using `counterpunch_core::metrics::parse_metrics_key_with_glyphs`.
#[wasm_bindgen]
pub fn core_parse_metrics_key(raw_key: &str, glyph_names_json: &str) -> Result<String, JsValue> {
    let glyph_names: HashSet<String> = serde_json::from_str(glyph_names_json).map_err(err_to_js)?;
    let parsed = counterpunch_core::metrics::parse_metrics_key_with_glyphs(raw_key, |name| {
        glyph_names.contains(name)
    });
    let out = match parsed {
        Some(p) => parsed_metrics_key_to_json(p),
        None => serde_json::json!({
            "error": format!("Invalid metrics key: {raw_key}")
        }),
    };
    serde_json::to_string(&out).map_err(err_to_js)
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

/// Split flat Babelfont `shapes` JSON into `{ topology, positions, shapeData }`
/// using `counterpunch_core::drawing_geometry::split_shapes_for_ydoc`.
#[wasm_bindgen]
pub fn ydoc_split_shapes_for_ydoc(shapes_json: &str) -> Result<String, JsValue> {
    let shapes: Vec<serde_json::Value> = serde_json::from_str(shapes_json).map_err(err_to_js)?;
    static SPLIT_ID_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let mut new_id = || {
        let n = SPLIT_ID_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        format!("g-{n}")
    };
    let split = counterpunch_core::drawing_geometry::split_shapes_for_ydoc(&shapes, None, &mut new_id)
        .map_err(err_to_js)?;
    let positions: serde_json::Map<String, serde_json::Value> = split
        .positions
        .into_iter()
        .map(|(k, v)| (k, serde_json::Value::String(v)))
        .collect();
    let shape_data: serde_json::Map<String, serde_json::Value> = split
        .shape_data
        .into_iter()
        .map(|(k, v)| (k, serde_json::Value::Object(v)))
        .collect();
    let out = serde_json::json!({
        "topology": split.topology,
        "positions": positions,
        "shapeData": shape_data,
    });
    serde_json::to_string(&out).map_err(err_to_js)
}

/// Reconstruct flat Babelfont `shapes` JSON from `(topology, positions, shapeData)`.
#[wasm_bindgen]
pub fn ydoc_reconstruct_shapes_from_geometry(
    topology_json: &str,
    positions_json: &str,
    shape_data_json: &str,
) -> Result<String, JsValue> {
    let topology = counterpunch_core::drawing_geometry::decode_geometry_topology(topology_json)
        .map_err(|e| JsValue::from_str(&format!("TYPE:{e}")))?;
    let positions: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(positions_json).map_err(|e| JsValue::from_str(&format!("TYPE:{e}")))?;
    let shape_data: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(shape_data_json).map_err(|e| JsValue::from_str(&format!("TYPE:{e}")))?;
    let shapes = counterpunch_core::drawing_geometry::reconstruct_shapes_from_geometry(
        &topology,
        &positions,
        &shape_data,
        false,
    )
    .map_err(geom_err_to_js)?;
    to_json_js(&shapes)
}

/// Write normalized drawing geometry directly into a `YrsMap` inside `YRS_DOC_ARENA`.
#[wasm_bindgen]
pub fn yrs_map_write_drawing_geometry(
    handle: u32,
    map_id: u32,
    shapes_json: &str,
) -> Result<(), JsValue> {
    assert_yrs_writable()?;
    let shapes: Vec<serde_json::Value> = from_json_js(shapes_json)?;
    let (doc, m) = clone_yrs_map(handle, map_id)?;
    let client_id = doc.client_id();
    let mut txn = doc.transact_mut();
    counterpunch_core::ydoc_write::write_drawing_geometry(&mut txn, &m, "", &shapes, client_id)
        .map_err(|e| {
            let prefix = if e.contains("has no ") || e.contains("is not a map") {
                "INTEGRITY:"
            } else {
                "TYPE:"
            };
            JsValue::from_str(&format!("{prefix}{e}"))
        })
}

/// Read normalized drawing geometry directly from a `YrsMap` inside `YRS_DOC_ARENA`.
/// Returns `None` if the map has no `geometryTopology`.
#[wasm_bindgen]
pub fn yrs_map_read_drawing_geometry(handle: u32, map_id: u32) -> Result<Option<String>, JsValue> {
    with_yrs_map(handle, map_id, |txn, m| {
        match counterpunch_core::ydoc_write::read_drawing_geometry(txn, m) {
            Ok(Some(shapes)) => Ok(Some(to_json_js(&shapes)?)),
            Ok(None) => Ok(None),
            Err(err) => Err(geom_err_to_js(err)),
        }
    })
}

/// Assert normalized drawing geometry completeness directly on a `YrsMap` inside `YRS_DOC_ARENA`.
#[wasm_bindgen]
pub fn yrs_map_assert_drawing_geometry_complete(handle: u32, map_id: u32) -> Result<(), JsValue> {
    with_yrs_map(handle, map_id, |txn, m| {
        counterpunch_core::ydoc_write::assert_drawing_geometry_complete(txn, m)
            .map_err(geom_err_to_js)
    })
}

/// Diff a `YrsArray` in place against a JSON array using LCS (`counterpunch_core::ydoc_write::diff_json_array`).
#[wasm_bindgen]
pub fn yrs_array_diff_json(
    handle: u32,
    array_id: u32,
    items_json: &str,
) -> Result<(), JsValue> {
    let items: Vec<serde_json::Value> = from_json_js(items_json)?;
    with_yrs_array_mut(handle, array_id, |txn, a| {
        counterpunch_core::ydoc_write::diff_json_array(txn, a, &items).map_err(err_to_js)
    })
}

#[derive(serde::Serialize)]
struct YDocReadEnvelope<'a, T: serde::Serialize> {
    #[serde(rename = "__ydocReadEnvelope")]
    ydoc_read_envelope: bool,
    v: &'a T,
    t: &'a [counterpunch_core::ydoc_read::SkippedPairTrace],
}

fn encode_ydoc_read_result<T: serde::Serialize>(
    val: &T,
    traces: &[counterpunch_core::ydoc_read::SkippedPairTrace],
) -> Result<OutText, JsValue> {
    if traces.is_empty() {
        js_text(val)
    } else {
        js_text(&YDocReadEnvelope {
            ydoc_read_envelope: true,
            v: val,
            t: traces,
        })
    }
    .map_err(err_to_js)
}

/// Read a `YrsMap` using canonical `fromYType` semantics (`counterpunch_core::ydoc_read::from_ymap`),
/// streaming `format_specific` maps directly without intermediate `serde_json::Value` DOMs (CW-99).
#[wasm_bindgen]
pub fn yrs_map_from_ytype(
    handle: u32,
    map_id: u32,
    parent_sub: Option<String>,
    is_drawing: bool,
    glyph_name: Option<String>,
) -> Result<OutText, JsValue> {
    with_yrs_map(handle, map_id, |txn, m| {
        let mut traces = Vec::new();
        let val = counterpunch_core::ydoc_read::from_ymap_streamable(
            txn,
            m,
            parent_sub.as_deref(),
            is_drawing,
            glyph_name.as_deref(),
            &mut traces,
        )
        .map_err(|e| JsValue::from_str(&e.prefixed()))?;
        encode_ydoc_read_result(&val, &traces)
    })
}

/// Read a `YrsArray` using canonical `fromYType` semantics (`counterpunch_core::ydoc_read::from_yval`).
#[wasm_bindgen]
pub fn yrs_array_from_ytype(handle: u32, array_id: u32) -> Result<OutText, JsValue> {
    with_yrs_array(handle, array_id, |txn, a| {
        let mut traces = Vec::new();
        let val = counterpunch_core::ydoc_read::from_yval(
            txn,
            yrs::types::Value::YArray(a.clone()),
            None,
            &mut traces,
        )
        .map_err(|e| JsValue::from_str(&e.prefixed()))?;
        encode_ydoc_read_result(&val, &traces)
    })
}

/// Read a drawing `YrsMap` back into flat Babelfont drawing JSON (`fromYDrawing`),
/// streaming `format_specific` directly without intermediate `serde_json::Value` DOMs (CW-99).
#[wasm_bindgen]
pub fn yrs_map_from_ydrawing(
    handle: u32,
    map_id: u32,
    glyph_name: Option<String>,
) -> Result<OutText, JsValue> {
    with_yrs_map(handle, map_id, |txn, m| {
        let mut traces = Vec::new();
        let val = counterpunch_core::ydoc_read::from_ydrawing_map_streamable(
            txn,
            m,
            glyph_name.as_deref(),
            &mut traces,
        )
        .map_err(|e| JsValue::from_str(&e.prefixed()))?;
        encode_ydoc_read_result(&val, &traces)
    })
}

/// CW-214 / PM-199: Read a drawing `YrsMap` into flat Babelfont drawing JSON
/// omitting `format_specific` (for lightweight fingerprint/geometry reads).
#[wasm_bindgen]
pub fn yrs_map_drawing_to_json_without_fs(
    doc_handle: u32,
    map_handle: u32,
) -> Result<String, JsValue> {
    with_yrs_map(doc_handle, map_handle, |txn, m| {
        let mut traces = Vec::new();
        let (val, _fs_ymap, _has_fs) =
            counterpunch_core::ydoc_read::from_ydrawing_map_without_fs(txn, m, None, &mut traces)
                .map_err(|e| JsValue::from_str(&e.prefixed()))?;
        to_json_js(&val)
    })
}

/// Read a `font` root `YrsMap` back into full Babelfont Font JSON (`yDocToJson`).
#[wasm_bindgen]
pub fn yrs_font_map_to_json(handle: u32, font_map_id: u32) -> Result<OutText, JsValue> {
    with_yrs_map(handle, font_map_id, |txn, m| {
        let mut traces = Vec::new();
        let val = counterpunch_core::ydoc_read::ydoc_font_map_to_json(txn, m, &mut traces)
            .map_err(|e| JsValue::from_str(&e.prefixed()))?;
        encode_ydoc_read_result(&val, &traces)
    })
}

/// Populate a glyph `YrsMap` from Babelfont glyph JSON (`fillGlyphYMap`).
#[wasm_bindgen]
pub fn yrs_map_fill_glyph(handle: u32, map_id: u32, glyph_json: String) -> Result<(), JsValue> {
    let val: serde_json::Value = from_json_js(&glyph_json)?;
    drop(glyph_json);
    with_yrs_map_mut(handle, map_id, |txn, m| {
        counterpunch_core::ydoc_write::fill_glyph_ymap(txn, m, &val).map_err(err_to_js)
    })
}

fn sanitize_glyph_empty_reference_components(glyph: &mut serde_json::Value) {
    let Some(layers) = glyph
        .as_object_mut()
        .and_then(|o| o.get_mut("layers"))
        .and_then(serde_json::Value::as_array_mut)
    else {
        return;
    };
    for layer in layers {
        let Some(shapes) = layer
            .as_object_mut()
            .and_then(|lo| lo.get_mut("shapes"))
            .and_then(serde_json::Value::as_array_mut)
        else {
            continue;
        };
        shapes.retain(|raw_shape| {
            let Some(shape) = raw_shape.as_object() else {
                return true;
            };
            if let Some(inner_component) = shape
                .get("Component")
                .and_then(serde_json::Value::as_object)
            {
                return inner_component
                    .get("reference")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
            }
            let is_path = shape
                .get("nodes")
                .is_some_and(serde_json::Value::is_array)
                || shape
                    .get("Path")
                    .is_some_and(serde_json::Value::is_object);
            if !is_path && shape.contains_key("reference") {
                return shape
                    .get("reference")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
            }
            true
        });
    }
}

/// CT-17a: Populate a glyph `YrsMap` directly from `DOC_STORE[doc_handle].glyphs[glyph_index]`
/// without UTF-8 JSON stringification: strips empty-reference components, ensures a
/// stable `id` (persisting back to `DOC_STORE` if absent), clears `m`, runs
/// `ydoc_write::fill_glyph_ymap`, ensures `layers` YMap exists, and returns
/// `{"id": ..., "name": ...}`.
#[wasm_bindgen]
pub fn yrs_map_fill_glyph_from_doc_store(
    doc_handle: u32,
    glyph_index: u32,
    yrs_handle: u32,
    map_id: u32,
) -> Result<String, JsValue> {
    enum GlyphFillPayload {
        Typed(counterpunch_core::doc_store::TypedGlyph),
        Raw(serde_json::Value),
    }

    let (payload, glyph_id, glyph_name) = DOC_STORE.with(|cell| -> Result<_, JsValue> {
        let mut store = cell.borrow_mut();
        let doc = store
            .get_mut(doc_handle)
            .ok_or_else(|| JsValue::from_str(&format!("DocHandle {doc_handle} not found")))?;
        let idx = glyph_index as usize;
        let slot = doc
            .glyphs
            .get_mut(idx)
            .ok_or_else(|| JsValue::from_str(&format!("Glyph index {idx} out of bounds")))?;
        let gid = match slot.id().filter(|s| !s.is_empty()) {
            Some(existing) => existing.to_string(),
            None => {
                let new_id = counterpunch_core::handles::generate_stable_id();
                slot.set_id(new_id.clone());
                doc.revision += 1;
                new_id
            }
        };
        if let counterpunch_core::doc_store::GlyphSlot::Typed(tg) = slot {
            let has_empty_ref_component = tg.glyph.layers.iter().any(|l| {
                l.shapes.iter().any(|s| match s {
                    babelfont::Shape::Component(c) => c.reference.trim().is_empty(),
                    _ => false,
                })
            });
            if !has_empty_ref_component {
                let name = if !tg.glyph.name.is_empty() {
                    tg.glyph.name.to_string()
                } else {
                    gid.clone()
                };
                return Ok((GlyphFillPayload::Typed(tg.clone()), gid, name));
            }
        }
        let mut val = slot.to_value();
        if let Some(obj) = val.as_object_mut() {
            if !obj
                .get("id")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|s| !s.is_empty())
            {
                obj.insert("id".to_string(), serde_json::Value::String(gid.clone()));
            }
        }
        let name = val
            .get("name")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| gid.clone());
        Ok((GlyphFillPayload::Raw(val), gid, name))
    })?;

    match payload {
        GlyphFillPayload::Typed(tg) => {
            with_yrs_map_mut(yrs_handle, map_id, |txn, m| {
                use yrs::{Any, Map, MapPrelim};
                let existing_keys: Vec<String> = m.keys(txn).map(str::to_string).collect();
                for k in existing_keys {
                    m.remove(txn, k.as_str());
                }
                counterpunch_core::ydoc_write::fill_glyph_ymap_from_typed(
                    txn, m, &tg, &glyph_id,
                )
                .map_err(err_to_js)?;
                if m.get(txn, "layers").is_none() {
                    m.insert(txn, "layers", MapPrelim::<Any>::new());
                }
                Ok(())
            })?;
        }
        GlyphFillPayload::Raw(mut val) => {
            sanitize_glyph_empty_reference_components(&mut val);
            with_yrs_map_mut(yrs_handle, map_id, |txn, m| {
                use yrs::{Any, Map, MapPrelim};
                let existing_keys: Vec<String> = m.keys(txn).map(str::to_string).collect();
                for k in existing_keys {
                    m.remove(txn, k.as_str());
                }
                counterpunch_core::ydoc_write::fill_glyph_ymap(txn, m, &val)
                    .map_err(err_to_js)?;
                if m.get(txn, "layers").is_none() {
                    m.insert(txn, "layers", MapPrelim::<Any>::new());
                }
                Ok(())
            })?;
        }
    }

    to_json_js(&serde_json::json!({
        "id": glyph_id,
        "name": glyph_name,
    }))
}

/// Populate a font-core `YrsMap` from Babelfont Font JSON (`jsonToCoreFontMap`).
#[wasm_bindgen]
pub fn yrs_map_json_to_core_font(handle: u32, map_id: u32, font_json: String) -> Result<(), JsValue> {
    let val: serde_json::Value = from_json_js(&font_json)?;
    drop(font_json);
    with_yrs_map_mut(handle, map_id, |txn, m| {
        counterpunch_core::ydoc_write::json_to_core_font_map(txn, m, &val).map_err(err_to_js)
    })
}

/// Populate a full `font` `YrsMap` from Babelfont Font JSON (`jsonToYDoc`).
#[wasm_bindgen]
pub fn yrs_map_json_to_ydoc(handle: u32, map_id: u32, font_json: String) -> Result<(), JsValue> {
    let val: serde_json::Value = from_json_js(&font_json)?;
    drop(font_json);
    with_yrs_map_mut(handle, map_id, |txn, m| {
        counterpunch_core::ydoc_write::json_to_ydoc(txn, m, &val).map_err(err_to_js)
    })
}

// ---------------------------------------------------------------------------
// Unified Rust yrs primitives & live yrs::Doc handle arena
// ---------------------------------------------------------------------------

struct YrsRefTable<T> {
    by_id: HashMap<u32, T>,
    ids: HashMap<usize, u32>,
}

impl<T> YrsRefTable<T> {
    fn new() -> Self {
        Self {
            by_id: HashMap::new(),
            ids: HashMap::new(),
        }
    }

    fn get(&self, id: &u32) -> Option<&T> {
        self.by_id.get(id)
    }

    fn intern(&mut self, item: T, key: usize, alloc_id: impl FnOnce() -> u32) -> u32 {
        if let Some(&id) = self.ids.get(&key) {
            return id;
        }
        let id = alloc_id();
        self.ids.insert(key, id);
        self.by_id.insert(id, item);
        id
    }

    fn release(&mut self, id: u32, key_of: impl FnOnce(&T) -> usize) -> bool {
        let Some(item) = self.by_id.remove(&id) else {
            return false;
        };
        let key = key_of(&item);
        if self.ids.get(&key) == Some(&id) {
            self.ids.remove(&key);
        } else {
            self.ids.retain(|_, v| *v != id);
        }
        // CW-133 / CW-284: Shrink over-allocated interning tables after bulk eviction.
        if self.by_id.capacity() >= 64 && self.by_id.len() * 4 < self.by_id.capacity() {
            self.by_id.shrink_to_fit();
        }
        if self.ids.capacity() >= 64 && self.ids.len() * 4 < self.ids.capacity() {
            self.ids.shrink_to_fit();
        }
        true
    }
}

struct YrsDocEntry {
    doc: yrs::Doc,
    maps: YrsRefTable<yrs::MapRef>,
    arrays: YrsRefTable<yrs::ArrayRef>,
    texts: YrsRefTable<yrs::TextRef>,
    next_ref_id: u32,
    txn_depth: u32,
    /// CW-211: Snapshot `(state_map, delete_set)` taken at `yrs_doc_begin_txn`
    /// so `yrs_doc_end_txn` encodes the exact transaction delta directly via
    /// `encode_txn_delta_v1_presized` (zero `observe_update_v1`, zero chunk buffering).
    txn_before_snap: Option<yrs::Snapshot>,
    last_sync_revisions: Vec<String>,
}

impl YrsDocEntry {
    fn new(doc: yrs::Doc) -> Self {
        Self {
            doc,
            maps: YrsRefTable::new(),
            arrays: YrsRefTable::new(),
            texts: YrsRefTable::new(),
            next_ref_id: 1,
            txn_depth: 0,
            txn_before_snap: None,
            last_sync_revisions: Vec::new(),
        }
    }

    fn intern_in<T: AsRef<yrs::branch::Branch>>(
        next_ref_id: &mut u32,
        table: &mut YrsRefTable<T>,
        item: T,
    ) -> u32 {
        let key = item.as_ref() as *const _ as usize;
        table.intern(item, key, || {
            let id = *next_ref_id;
            *next_ref_id = id.wrapping_add(1).max(1);
            id
        })
    }

    fn intern_map(&mut self, m: yrs::MapRef) -> u32 {
        Self::intern_in(&mut self.next_ref_id, &mut self.maps, m)
    }

    fn intern_array(&mut self, a: yrs::ArrayRef) -> u32 {
        Self::intern_in(&mut self.next_ref_id, &mut self.arrays, a)
    }

    fn intern_text(&mut self, t: yrs::TextRef) -> u32 {
        Self::intern_in(&mut self.next_ref_id, &mut self.texts, t)
    }

    fn release_ref(&mut self, kind: u8, id: u32) -> bool {
        match kind {
            0 => self.maps.release(id, |m| m.as_ref() as *const _ as usize),
            1 => self.arrays.release(id, |a| a.as_ref() as *const _ as usize),
            2 => self.texts.release(id, |t| t.as_ref() as *const _ as usize),
            _ => false,
        }
    }
}

thread_local! {
    static YRS_DOC_ARENA: RefCell<HashMap<u32, YrsDocEntry>> = RefCell::new(HashMap::new());
    static NEXT_YRS_DOC_HANDLE: std::cell::Cell<u32> = const { std::cell::Cell::new(1) };
}

/// CW-284: Acquire `YRS_DOC_ARENA.borrow()` ONLY to look up and `.clone()` the cheap
/// `Arc`-backed `yrs::Doc`, dropping the `RefCell` borrow immediately before any `yrs`
/// transaction or JS FFI call so GC finalizers (`yrs_doc_release_ref`) can never re-enter
/// an active borrow.
fn clone_yrs_doc(handle: u32) -> Result<yrs::Doc, JsValue> {
    YRS_DOC_ARENA.with(|arena| {
        arena
            .borrow()
            .get(&handle)
            .map(|entry| entry.doc.clone())
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs Doc handle: {handle}")))
    })
}

fn clone_yrs_map(handle: u32, ref_id: u32) -> Result<(yrs::Doc, yrs::MapRef), JsValue> {
    YRS_DOC_ARENA.with(|arena| {
        let borrow = arena.borrow();
        let entry = borrow
            .get(&handle)
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs Doc handle: {handle}")))?;
        let r = entry
            .maps
            .get(&ref_id)
            .cloned()
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs MapRef id: {ref_id}")))?;
        Ok((entry.doc.clone(), r))
    })
}

fn clone_yrs_array(handle: u32, ref_id: u32) -> Result<(yrs::Doc, yrs::ArrayRef), JsValue> {
    YRS_DOC_ARENA.with(|arena| {
        let borrow = arena.borrow();
        let entry = borrow
            .get(&handle)
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs Doc handle: {handle}")))?;
        let r = entry
            .arrays
            .get(&ref_id)
            .cloned()
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs ArrayRef id: {ref_id}")))?;
        Ok((entry.doc.clone(), r))
    })
}

fn clone_yrs_text(handle: u32, ref_id: u32) -> Result<(yrs::Doc, yrs::TextRef), JsValue> {
    YRS_DOC_ARENA.with(|arena| {
        let borrow = arena.borrow();
        let entry = borrow
            .get(&handle)
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs Doc handle: {handle}")))?;
        let r = entry
            .texts
            .get(&ref_id)
            .cloned()
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs TextRef id: {ref_id}")))?;
        Ok((entry.doc.clone(), r))
    })
}

fn with_yrs_entry_mut<R>(
    handle: u32,
    f: impl FnOnce(&mut YrsDocEntry) -> Result<R, JsValue>,
) -> Result<R, JsValue> {
    YRS_DOC_ARENA.with(|arena| {
        let mut borrow = arena.borrow_mut();
        let entry = borrow
            .get_mut(&handle)
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs Doc handle: {handle}")))?;
        f(entry)
    })
}

fn with_yrs_doc<R>(handle: u32, f: impl FnOnce(&yrs::Doc) -> Result<R, JsValue>) -> Result<R, JsValue> {
    let doc = clone_yrs_doc(handle)?;
    f(&doc)
}

macro_rules! define_yrs_ref_accessors {
    ($fn_ro:ident, $fn_rw:ident, $clone_fn:ident, $ref_ty:ty) => {
        fn $fn_ro<R>(
            handle: u32,
            ref_id: u32,
            f: impl FnOnce(&yrs::Transaction<'_>, &$ref_ty) -> Result<R, JsValue>,
        ) -> Result<R, JsValue> {
            let (doc, r) = $clone_fn(handle, ref_id)?;
            let txn = doc.transact();
            f(&txn, &r)
        }

        fn $fn_rw<R>(
            handle: u32,
            ref_id: u32,
            f: impl FnOnce(&mut yrs::TransactionMut<'_>, &$ref_ty) -> Result<R, JsValue>,
        ) -> Result<R, JsValue> {
            assert_yrs_writable()?;
            let (doc, r) = $clone_fn(handle, ref_id)?;
            let mut txn = doc.transact_mut();
            f(&mut txn, &r)
        }
    };
}

define_yrs_ref_accessors!(with_yrs_map, with_yrs_map_mut, clone_yrs_map, yrs::MapRef);
define_yrs_ref_accessors!(with_yrs_array, with_yrs_array_mut, clone_yrs_array, yrs::ArrayRef);
define_yrs_ref_accessors!(with_yrs_text, with_yrs_text_mut, clone_yrs_text, yrs::TextRef);

fn make_yrs_ref_js(kind: &str, id: u32) -> JsValue {
    let obj = js_sys::Object::new();
    let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("__yrsRef"), &JsValue::from_str(kind));
    let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("id"), &JsValue::from_f64(id as f64));
    obj.into()
}

fn yval_to_js_or_ref(handle: u32, doc: &yrs::Doc, val: yrs::types::Value) -> Result<JsValue, JsValue> {
    use yrs::Transact;
    match val {
        yrs::types::Value::Any(any) => match any {
            yrs::Any::Null => Ok(JsValue::NULL),
            yrs::Any::Undefined => Ok(JsValue::UNDEFINED),
            yrs::Any::Bool(b) => Ok(JsValue::from_bool(b)),
            yrs::Any::Number(n) => Ok(JsValue::from_f64(n)),
            yrs::Any::BigInt(i) => Ok(JsValue::from_f64(i as f64)),
            yrs::Any::String(s) => Ok(JsValue::from_str(&s)),
            yrs::Any::Buffer(buf) => Ok(js_sys::Uint8Array::from(buf.as_ref()).into()),
            other => {
                let txn = doc.transact();
                let json = counterpunch_core::ydoc::yval_to_json(&txn, yrs::types::Value::Any(other));
                let s = serde_json::to_string(&json).map_err(err_to_js)?;
                js_sys::JSON::parse(&s)
            }
        },
        yrs::types::Value::YMap(m) => {
            let id = with_yrs_entry_mut(handle, |entry| Ok(entry.intern_map(m)))?;
            Ok(make_yrs_ref_js("map", id))
        }
        yrs::types::Value::YArray(a) => {
            let id = with_yrs_entry_mut(handle, |entry| Ok(entry.intern_array(a)))?;
            Ok(make_yrs_ref_js("array", id))
        }
        yrs::types::Value::YText(t) => {
            let id = with_yrs_entry_mut(handle, |entry| Ok(entry.intern_text(t)))?;
            Ok(make_yrs_ref_js("text", id))
        }
        other => {
            let txn = doc.transact();
            let json = counterpunch_core::ydoc::yval_to_json(&txn, other);
            let s = serde_json::to_string(&json).map_err(err_to_js)?;
            js_sys::JSON::parse(&s)
        }
    }
}

#[wasm_bindgen]
pub fn yjs_empty_doc_state() -> Vec<u8> {
    counterpunch_core::yjs_utils::empty_doc_state_v1()
}

#[wasm_bindgen]
pub fn yjs_merge_updates(updates: &js_sys::Array) -> Result<Vec<u8>, JsValue> {
    use yrs::updates::decoder::Decode;
    use yrs::Update;
    let len = updates.length();
    // CW-148 / CW-192: Fast-path when there is only 1 non-empty input buffer —
    // use zero-copy `dyn_into::<Uint8Array>()` and return directly without decode/re-encode.
    let mut single_non_empty: Option<u32> = None;
    let mut non_empty_count = 0u32;
    for i in 0..len {
        let val = updates.get(i);
        let arr = val
            .dyn_into::<js_sys::Uint8Array>()
            .unwrap_or_else(|v| js_sys::Uint8Array::new(&v));
        if arr.length() > 0 {
            non_empty_count += 1;
            single_non_empty = Some(i);
            if non_empty_count > 1 {
                break;
            }
        }
    }
    if non_empty_count == 0 {
        return Ok(counterpunch_core::yjs_utils::empty_doc_state_v1());
    }
    if non_empty_count == 1 {
        let val = updates.get(single_non_empty.unwrap());
        return Ok(val
            .dyn_into::<js_sys::Uint8Array>()
            .unwrap_or_else(|v| js_sys::Uint8Array::new(&v))
            .to_vec());
    }
    // CW-221 / CW-221c: Fold updates pairwise with `Update::merge_updates([acc, next])`
    // (NOT `Update::merge`, which is broken in yrs 0.18.8) so at most 2 decoded
    // `Update` trees are in RAM at once instead of all N, while staying 100% lossless
    // for all incremental delta merges and delete sets.
    let mut merged: Option<Update> = None;
    for i in 0..len {
        let update = in_update(in_bytes(updates.get(i)));
        if !update.is_empty() {
            let decoded_update = Update::decode(&mut update.decoder()).map_err(err_to_js)?;
            merged = Some(match merged.take() {
                Some(acc) => Update::merge_updates([acc, decoded_update]),
                None => decoded_update,
            });
        }
    }
    Ok(counterpunch_core::yjs_utils::encode_update_v1_presized(
        &merged.unwrap_or_default(),
    ))
}

#[wasm_bindgen]
pub fn yjs_encode_state_vector_from_update(update: &[u8]) -> Result<Vec<u8>, JsValue> {
    counterpunch_core::yjs_utils::encode_state_vector_from_update_v1(update).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yjs_diff_update(update: &[u8], state_vector: &[u8]) -> Result<Vec<u8>, JsValue> {
    counterpunch_core::yjs_utils::diff_updates_v1(update, state_vector).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yjs_count_encoded_structs(update: InBytes) -> Result<u32, JsValue> {
    let update = in_update(update);
    counterpunch_core::yjs_utils::count_encoded_structs_v1(&update).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yjs_inspect_update_json(update: InBytes) -> Result<String, JsValue> {
    let update = in_update(update);
    let info = counterpunch_core::yjs_utils::inspect_update_v1(&update).map_err(err_to_js)?;
    serde_json::to_string(&info).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yjs_split_update(update: &[u8], target_bytes: usize, max_bytes: usize) -> JsValue {
    // CW-193: Stream each encoded part directly to a JS Uint8Array and drop the
    // WASM `Vec<u8>` immediately instead of holding all parts in WASM memory.
    let out = js_sys::Array::new();
    let ok = counterpunch_core::update_split::split_yjs_update_v1_streaming(
        update,
        target_bytes,
        max_bytes,
        |part| {
            let arr = js_sys::Uint8Array::from(part.as_slice());
            drop(part);
            out.push(&arr.into());
        },
    );
    if ok {
        out.into()
    } else {
        JsValue::NULL
    }
}

#[wasm_bindgen]
pub fn yjs_assert_encodable_state(bytes: InBytes, document_id: &str) -> Result<(), JsValue> {
    let bytes = in_update(bytes);
    counterpunch_core::update_integrity::assert_encodable_state_v1(&bytes, document_id)
        .map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yjs_clear_broken_document(document_id: &str) {
    counterpunch_core::update_integrity::clear_broken_document(document_id);
}

#[wasm_bindgen]
pub fn yrs_doc_create(client_id: Option<f64>, skip_gc: bool) -> u32 {
    let mut opts = yrs::Options::default();
    opts.skip_gc = skip_gc;
    if let Some(cid) = client_id {
        if cid.is_finite() && cid >= 0.0 {
            opts.client_id = cid as u64;
        }
    }
    let doc = yrs::Doc::with_options(opts);
    let handle = NEXT_YRS_DOC_HANDLE.with(|next| {
        let h = next.get();
        next.set(h.wrapping_add(1).max(1));
        h
    });
    YRS_DOC_ARENA.with(|arena| {
        arena.borrow_mut().insert(handle, YrsDocEntry::new(doc));
    });
    handle
}

#[wasm_bindgen]
pub fn yrs_doc_destroy(handle: u32) -> bool {
    if assert_yrs_writable().is_err() {
        return false;
    }
    // CW-229 / CW-237: Remove `YrsDocEntry` from `YRS_DOC_ARENA` first, extract
    // any backed non-compile `format_specific` maps, IMMEDIATELY drop the `yrs::Doc`
    // to free its WASM linear memory, and only then merge into `DOC_STORE`.
    let affected: Vec<(u32, String, YrsFsBackingEntry)> = YRS_FS_BACKING.with(|cell| {
        let mut map = cell.borrow_mut();
        let keys: Vec<(u32, String)> = map
            .iter()
            .filter(|(_, e)| e.yrs_handle == handle)
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|k| map.remove(&k).map(|e| (k.0, k.1, e)))
            .collect()
    });
    let removed_entry = YRS_DOC_ARENA.with(|arena| {
        let mut map = arena.borrow_mut();
        let entry = map.remove(&handle);
        if entry.is_some() && map.capacity() >= 256 && map.len() * 4 < map.capacity() {
            map.shrink_to_fit();
        }
        entry
    });
    let Some(yrs_entry) = removed_entry else {
        return false;
    };
    if !affected.is_empty() {
        let mut pending_merges: Vec<(u32, usize, Option<usize>, serde_json::Map<String, serde_json::Value>)> =
            Vec::new();
        {
            let gmap = yrs_entry.doc.get_or_insert_map("glyph");
            let txn = yrs_entry.doc.transact();
            for (doc_handle, gname, entry) in affected {
                let target: Option<(usize, Vec<(usize, String)>)> = with_doc(doc_handle, |doc| {
                    let gi = *doc.glyph_index.get(gname.as_str())?;
                    let layer_ids = doc.glyphs.get(gi).map(slot_layer_ids).unwrap_or_default();
                    Some((gi, layer_ids))
                })
                .flatten();
                let Some((gi, layer_ids)) = target else {
                    continue;
                };
                if entry.glyph_backed {
                    let extra = counterpunch_core::ydoc_read::read_yglyph_non_compile_fs_entries(
                        &txn, &gmap, None,
                    );
                    if !extra.is_empty() {
                        pending_merges.push((doc_handle, gi, None, extra));
                    }
                }
                for (li, lid) in layer_ids {
                    if entry.is_layer_backed(&lid) {
                        let extra =
                            counterpunch_core::ydoc_read::read_yglyph_non_compile_fs_entries(
                                &txn,
                                &gmap,
                                Some(&lid),
                            );
                        if !extra.is_empty() {
                            pending_merges.push((doc_handle, gi, Some(li), extra));
                        }
                    }
                }
            }
        }
        // CW-237: Free the `yrs::Doc` BEFORE merging into `DOC_STORE`.
        drop(yrs_entry);
        let mut updated_by_doc: HashMap<u32, Vec<usize>> = HashMap::new();
        for (doc_handle, gi, li, extra) in pending_merges {
            let _ = with_doc_mut(doc_handle, |doc| {
                doc.merge_non_compile_format_specific(gi, li, extra);
            });
            let indices = updated_by_doc.entry(doc_handle).or_default();
            if !indices.contains(&gi) {
                indices.push(gi);
            }
        }
        // CW-243: Republish materialized `Arc<Glyph>`s into `SHARED_ACTIVE_FONT` in unified mode.
        for (doc_handle, indices) in updated_by_doc {
            republish_doc_glyphs_to_shared_active_font(doc_handle, &indices);
        }
    } else {
        drop(yrs_entry);
    }
    true
}

/// CW-237: Destroy a `YrsDoc` and clear any `YRS_FS_BACKING` entries pointing to it
/// WITHOUT materializing into `DOC_STORE` (for tearing down deleted/tombstoned shards).
#[wasm_bindgen]
pub fn yrs_doc_destroy_without_materialize(handle: u32) -> bool {
    if assert_yrs_writable().is_err() {
        return false;
    }
    YRS_FS_BACKING.with(|cell| cell.borrow_mut().retain(|_, e| e.yrs_handle != handle));
    YRS_DOC_ARENA.with(|arena| {
        let mut map = arena.borrow_mut();
        let removed = map.remove(&handle).is_some();
        if removed && map.capacity() >= 256 && map.len() * 4 < map.capacity() {
            map.shrink_to_fit();
        }
        removed
    })
}

/// CT-4: Release a cached sub-container ref (`kind`: 0 = map, 1 = array, 2 = text)
/// from both the forward and reverse interning tables of a live `YrsDocEntry`.
#[wasm_bindgen]
pub fn yrs_doc_release_ref(handle: u32, kind: u8, id: u32) -> bool {
    YRS_DOC_ARENA.with(|arena| {
        arena
            .borrow_mut()
            .get_mut(&handle)
            .is_some_and(|entry| entry.release_ref(kind, id))
    })
}

/// CW-51 / CT-25: Check whether `root_name[key]` has a deleted tombstone item
/// in the `YrsDoc` store (used to distinguish deleted glyph shards from empty ones).
#[wasm_bindgen]
pub fn yrs_doc_has_deleted_map_key(handle: u32, root_name: &str, key: &str) -> bool {
    use yrs::{ReadTxn, Transact};
    let doc = YRS_DOC_ARENA.with(|arena| arena.borrow().get(&handle).map(|e| e.doc.clone()));
    let Some(doc) = doc else {
        return false;
    };
    let txn = doc.transact();
    txn.store().has_deleted_map_key(root_name, key)
}

/// CW-216: Publish `DOC_STORE[doc_handle].glyphs[glyph_idx]` into `SHARED_ACTIVE_FONT`
/// (releasing `DOC_STORE` borrow before `ArcSwapOption::rcu` to preserve non-nested lock scopes).
fn publish_doc_glyph_to_shared_active_font(doc_handle: u32, glyph_idx: usize) -> bool {
    let arc_rev = DOC_STORE.with(|cell| {
        let borrow = cell.borrow();
        let doc = borrow.get(doc_handle)?;
        let g_arc = doc.glyphs.get(glyph_idx)?.to_babelfont_glyph_arc()?;
        Some((g_arc, doc.revision))
    });
    if let Some((g_arc, rev)) = arc_rev {
        merge_glyph_arcs_into_shared_active_font(&[g_arc], false, rev);
        true
    } else {
        false
    }
}

/// CW-216 / CW-284: String-error variant of `with_yrs_doc` for internal helpers.
fn with_yrs_doc_str<R>(
    yrs_handle: u32,
    f: impl FnOnce(&yrs::Doc) -> Result<R, String>,
) -> Result<R, String> {
    let doc = YRS_DOC_ARENA.with(|arena| {
        arena
            .borrow()
            .get(&yrs_handle)
            .map(|entry| entry.doc.clone())
            .ok_or_else(|| format!("Invalid YrsDoc handle: {yrs_handle}"))
    })?;
    f(&doc)
}

fn with_yrs_glyph_map<R>(
    yrs_handle: u32,
    f: impl FnOnce(&yrs::Transaction<'_>, &yrs::MapRef) -> Result<R, JsValue>,
) -> Result<R, JsValue> {
    let doc = clone_yrs_doc(yrs_handle)?;
    let glyph_map = doc.get_or_insert_map("glyph");
    let txn = doc.transact();
    f(&txn, &glyph_map)
}

/// CW-51 / CW-74 / CW-87: Convert the `"glyph"` root `Y.Map` in `YRS_DOC_ARENA[yrs_handle]`
/// directly into `serde_json::Value` + `FormatSpecific` and replace `glyphs[glyph_idx]` inside
/// `DOC_STORE[doc_handle]` in Rust without crossing the JS JSON boundary,
/// releasing the old glyph `Arc` before allocating the replacement.
#[wasm_bindgen]
pub fn yrs_glyph_doc_to_rust_doc(
    yrs_handle: u32,
    doc_handle: u32,
    glyph_idx: usize,
) -> Result<bool, JsValue> {
    if with_yrs_glyph_map(yrs_handle, |txn, gmap| Ok(gmap.len(txn) == 0))? {
        return Ok(false);
    }
    // CW-158: In unified mode, BEFORE replacing `glyphs[glyph_idx]`, strip ONLY
    // non-compile-relevant `format_specific` keys on the existing glyph and publish
    // that valid stripped `Arc<Glyph>` into `SHARED_ACTIVE_FONT`. That drops the old
    // multi-MB non-compile `format_specific` to `strong_count == 0` while keeping all
    // compile-relevant keys intact in `SHARED_ACTIVE_FONT`, AND keeps the Phase-1
    // `Arc<Glyph>` at `strong_count == 1` during `attach_glyph_format_specific` (zero
    // double-clone!).
    let unified = SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed);
    let _published_pre_strip = if unified {
        let stripped = with_doc_mut(doc_handle, |doc| {
            doc.strip_glyph_non_compile_format_specific(glyph_idx)
        })
        .unwrap_or(false);
        stripped && publish_doc_glyph_to_shared_active_font(doc_handle, glyph_idx)
    } else {
        false
    };
    let Some((prev_rev, old_name)) = with_doc_mut_result(
        doc_handle,
        || None,
        |doc| Ok(doc.prepare_glyph_slot_replace(glyph_idx)),
    )?
    else {
        return Ok(false);
    };
    // CW-148: Two-phase decode — Phase 1 decodes non-`format_specific` fields into
    // `glyph_val`, parses into `babelfont::Glyph`, and drops `glyph_val` BEFORE Phase 2
    // reads glyph/layer `format_specific` maps from `YRS_DOC_ARENA`.
    let (glyph_val, layer_ids, has_glyph_fs, layer_has_fs) =
        match with_yrs_glyph_map(yrs_handle, |txn, glyph_map| {
            let mut traces = Vec::new();
            counterpunch_core::ydoc_read::from_yglyph_map_without_fs(txn, glyph_map, &mut traces)
                .map_err(|e| JsValue::from_str(&format!("{e:?}")))
        }) {
            Ok(val) => val,
            Err(err) => {
                // CW-84: Restore consistent doc state if YDoc decoding failed after
                // `prepare_glyph_slot_replace` cleared the slot.
                let _ = with_doc_mut_result(doc_handle, || (), |doc| {
                    doc.abort_glyph_slot_replace();
                    Ok(())
                });
                return Err(err);
            }
        };
    let needs_phase2 = has_glyph_fs || layer_has_fs.iter().any(|&b| b);
    let old_name_for_backing = old_name.clone();
    let ok = with_doc_mut_result(
        doc_handle,
        || false,
        |doc| {
            Ok(doc.finish_glyph_slot_replace_with_fs(
                glyph_idx,
                prev_rev,
                old_name,
                glyph_val,
                None,
                Vec::new(),
                has_glyph_fs,
                layer_has_fs,
            ))
        },
    )?;
    if !ok {
        return Ok(false);
    }
    let mut glyph_offloaded = false;
    let mut offloaded_layer_ids: Vec<String> = Vec::new();
    if needs_phase2 {
        // CW-229 / CW-229d: Retain all `format_specific` keys when a map has
        // `<= YRS_FS_BACKING_MIN_KEYS` entries (lossless worker exports); offload
        // non-compile keys to `YRS_FS_BACKING` only for large maps (> 32 keys).
        let (glyph_fs, layer_fs, g_offloaded, l_offloaded) =
            with_yrs_glyph_map(yrs_handle, |txn, glyph_map| {
                Ok(
                    counterpunch_core::ydoc_read::read_yglyph_format_specific_with_offload_flags(
                        txn, glyph_map, &layer_ids,
                    ),
                )
            })?;
        glyph_offloaded = g_offloaded;
        offloaded_layer_ids = l_offloaded;
        let _ = with_doc_mut_result(doc_handle, || (), |doc| {
            doc.attach_glyph_format_specific(glyph_idx, glyph_fs, layer_fs);
            Ok(())
        });
    }
    if let Some((new_name, _)) = doc_glyph_and_layer_identity(doc_handle, glyph_idx, None) {
        YRS_FS_BACKING.with(|cell| {
            let mut map = cell.borrow_mut();
            if let Some(prev) = old_name_for_backing.as_ref() {
                if prev.as_str() != new_name.as_str() {
                    map.remove(&(doc_handle, prev.to_string()));
                }
            }
            if glyph_offloaded || !offloaded_layer_ids.is_empty() {
                map.insert(
                    (doc_handle, new_name),
                    YrsFsBackingEntry {
                        yrs_handle,
                        glyph_backed: glyph_offloaded,
                        all_layers_backed: false,
                        backed_layers: offloaded_layer_ids.into_iter().collect(),
                        detached_layers: HashSet::new(),
                    },
                );
            } else {
                map.remove(&(doc_handle, new_name));
            }
        });
    }
    // CW-158: Always publish the final complete `Arc<Glyph>` into `SHARED_ACTIVE_FONT`
    // in unified mode so `SHARED_ACTIVE_FONT` stays in sync with `DOC_STORE`
    // (including CRDT-assigned anchor/shape IDs even when `format_specific` is empty).
    if unified {
        publish_doc_glyph_to_shared_active_font(doc_handle, glyph_idx);
    }
    Ok(true)
}

/// CW-87 / CW-97: Convert a single drawing `Y.Map` (`glyph.layers[drawing_id]`) directly
/// into `DOC_STORE[doc_handle].glyphs[glyph_idx]` in Rust with `format_specific`
/// split directly into `babelfont::FormatSpecific` and the old layer freed BEFORE
/// reading `format_specific`. All fallible decoding & `id` validation completes
/// BEFORE `prepare_glyph_layer_replace` so errors never leave a ghost `Layer::default()`.
fn yrs_drawing_to_rust_doc_str(
    yrs_handle: u32,
    doc_handle: u32,
    glyph_idx: usize,
    drawing_id: &str,
) -> Result<bool, String> {
    // Step 1 (CW-97): Decode and validate the small non-`format_specific` drawing
    // fields + `stored_id == drawing_id` BEFORE touching DOC_STORE.
    let decoded = with_yrs_doc_str(yrs_handle, |doc| {
        let glyph_map = doc.get_or_insert_map("glyph");
        let txn = doc.transact();
        let Some(yrs::types::Value::YMap(layers_map)) = glyph_map.get(&txn, "layers") else {
            return Ok(None);
        };
        let Some(yrs::types::Value::YMap(drawing_map)) = layers_map.get(&txn, drawing_id) else {
            return Ok(None);
        };
        let glyph_name = match glyph_map.get(&txn, "name") {
            Some(yrs::types::Value::Any(yrs::Any::String(s))) => Some(s.to_string()),
            _ => None,
        };
        let mut traces = Vec::new();
        let (d_val, fs_ymap, d_has_fs) =
            counterpunch_core::ydoc_read::from_ydrawing_map_without_fs(
                &txn,
                &drawing_map,
                glyph_name.as_deref(),
                &mut traces,
            )
            .map_err(|e| format!("{e:?}"))?;
        let stored_id = d_val
            .as_object()
            .and_then(|m| m.get("id"))
            .and_then(serde_json::Value::as_str);
        if stored_id != Some(drawing_id) {
            let actual = match stored_id {
                Some(s) if !s.is_empty() => format!("the id “{s}”"),
                _ => "no id".to_string(),
            };
            return Err(format!("Drawing “{drawing_id}” has {actual} in the document."));
        }
        Ok(Some((d_val, fs_ymap, d_has_fs)))
    })?;
    let Some((layer_val, fs_ymap, has_layer_fs)) = decoded else {
        return Ok(false);
    };
    // Step 2 (CW-158): Strip ONLY non-compile-relevant `format_specific` keys from the
    // old layer (NEVER install `Layer::default()` into `SHARED_ACTIVE_FONT`) so old multi-MB
    // non-compile `format_specific` drops before reading `fs_ymap` with zero torn reads.
    let unified = SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed);
    let Some((prev_rev, layer_idx, stripped_any)) = with_doc_mut(doc_handle, |doc| {
        doc.prepare_glyph_layer_replace_preserving_compile_keys(glyph_idx, drawing_id)
    })
    .flatten() else {
        return Ok(false);
    };
    let _published_stripped = if unified && stripped_any && fs_ymap.is_some() {
        publish_doc_glyph_to_shared_active_font(doc_handle, glyph_idx)
    } else {
        false
    };
    let (layer_fs, layer_offloaded) = if let Some(fs_map) = fs_ymap {
        // CW-229 / CW-229d: Retain all keys when `<= YRS_FS_BACKING_MIN_KEYS`;
        // offload non-compile keys to `YRS_FS_BACKING` only when `> 32` keys.
        with_yrs_doc_str(yrs_handle, |doc| {
            let txn = doc.transact();
            let (fs, offloaded) =
                counterpunch_core::ydoc_read::from_ymap_to_format_specific_or_compile_if_large(
                    &txn, &fs_map,
                );
            Ok((Some(fs), offloaded))
        })?
    } else {
        (None, false)
    };
    let ok = with_doc_mut(doc_handle, |doc| {
        doc.finish_glyph_layer_replace(
            glyph_idx,
            layer_idx,
            prev_rev,
            layer_val,
            layer_fs,
            has_layer_fs,
        )
    })
    .unwrap_or(false);
    if ok {
        if let Some((gname, _)) = doc_glyph_and_layer_identity(doc_handle, glyph_idx, None) {
            YRS_FS_BACKING.with(|cell| {
                let mut map = cell.borrow_mut();
                if layer_offloaded {
                    match map.get_mut(&(doc_handle, gname.clone())) {
                        Some(entry) if entry.yrs_handle == yrs_handle => {
                            entry.detached_layers.remove(drawing_id);
                            if !entry.all_layers_backed {
                                entry.backed_layers.insert(drawing_id.to_string());
                            }
                        }
                        _ => {
                            let mut backed = HashSet::new();
                            backed.insert(drawing_id.to_string());
                            map.insert(
                                (doc_handle, gname),
                                YrsFsBackingEntry {
                                    yrs_handle,
                                    glyph_backed: false,
                                    all_layers_backed: false,
                                    backed_layers: backed,
                                    detached_layers: HashSet::new(),
                                },
                            );
                        }
                    }
                } else if let Some(entry) = map.get_mut(&(doc_handle, gname.clone())) {
                    entry.detach_layer(drawing_id);
                    if entry.is_empty() {
                        map.remove(&(doc_handle, gname));
                    }
                }
            });
        }
    }
    // CW-158: ALWAYS publish the final `Arc<Glyph>` in unified mode so
    // `SHARED_ACTIVE_FONT` stays in sync with `DOC_STORE` (including CRDT-assigned
    // anchor/shape IDs even when `format_specific` is empty).
    if ok && unified {
        publish_doc_glyph_to_shared_active_font(doc_handle, glyph_idx);
    }
    Ok(ok)
}

#[wasm_bindgen]
pub fn yrs_drawing_to_rust_doc(
    yrs_handle: u32,
    doc_handle: u32,
    glyph_idx: usize,
    drawing_id: &str,
) -> Result<bool, JsValue> {
    yrs_drawing_to_rust_doc_str(yrs_handle, doc_handle, glyph_idx, drawing_id).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yrs_doc_client_id(handle: u32) -> Result<f64, JsValue> {
    with_yrs_doc(handle, |doc| Ok(doc.client_id() as f64))
}

/// CT-160: Compute the GC-collected Yjs v1 encoded byte length of `handle`
/// purely inside WASM (zero JS `Uint8Array` copy, zero JS `Y.Doc` wrapper).
#[wasm_bindgen]
pub fn yrs_doc_collected_byte_length(handle: u32) -> Result<u32, JsValue> {
    use yrs::updates::decoder::Decode;
    use yrs::updates::encoder::Encode;
    use yrs::{Doc, Options, ReadTxn, StateVector, Transact, Update};

    let raw = with_yrs_doc(handle, |doc| {
        let txn = doc.transact();
        let base = counterpunch_core::yjs_utils::encode_state_as_update_v1_presized(
            &txn,
            &StateVector::default(),
        );
        if let Some(pending) = txn.store().pending_update() {
            let pending_bytes = pending.update.encode_v1();
            if base.len() <= 2 {
                return Ok(pending_bytes);
            }
            return counterpunch_core::yjs_utils::merge_updates_v1(&[&base, &pending_bytes])
                .map_err(err_to_js);
        }
        Ok(base)
    })?;

    let mut gc_opts = Options::default();
    gc_opts.skip_gc = false;
    let gc_doc = Doc::with_options(gc_opts);
    {
        let update = Update::decode_v1(&raw).map_err(err_to_js)?;
        drop(raw);
        let mut txn = gc_doc.transact_mut();
        txn.apply_update(update);
    }
    let len = counterpunch_core::yjs_utils::encoded_state_as_update_v1_len(
        &gc_doc.transact(),
        &StateVector::default(),
    );
    Ok(u32::try_from(len).unwrap_or(u32::MAX))
}

#[wasm_bindgen]
pub fn yrs_doc_encode_state_v1(handle: u32) -> Result<OutBytes, JsValue> {
    use yrs::updates::encoder::Encode;
    use yrs::{ReadTxn, StateVector, Transact};
    with_yrs_doc(handle, |doc| {
        let txn = doc.transact();
        if let Some(pending) = txn.store().pending_update() {
            let base = counterpunch_core::yjs_utils::encode_state_as_update_v1_presized(
                &txn,
                &StateVector::default(),
            );
            let pending_bytes = pending.update.encode_v1();
            if base.len() <= 2 {
                return Ok(out_bytes(pending_bytes));
            }
            return counterpunch_core::yjs_utils::merge_updates_v1(&[&base, &pending_bytes])
                .map(out_bytes)
                .map_err(err_to_js);
        }
        Ok(out_bytes_with(|start| {
            counterpunch_core::yjs_utils::encode_state_as_update_v1_in_pieces(
                &txn,
                &StateVector::default(),
                start,
            )
        }))
    })
}

#[wasm_bindgen]
pub fn yrs_doc_encode_diff_v1(handle: u32, state_vector: &[u8]) -> Result<OutBytes, JsValue> {
    use yrs::updates::decoder::Decode;
    use yrs::{StateVector, Transact};
    let sv = StateVector::decode_v1(state_vector).map_err(err_to_js)?;
    with_yrs_doc(handle, |doc| {
        let txn = doc.transact();
        Ok(out_bytes_with(|start| {
            counterpunch_core::yjs_utils::encode_state_as_update_v1_in_pieces(&txn, &sv, start)
        }))
    })
}

#[wasm_bindgen]
pub fn yrs_doc_encode_state_vector_v1(handle: u32) -> Result<Vec<u8>, JsValue> {
    use yrs::updates::encoder::Encode;
    use yrs::{ReadTxn, Transact};
    with_yrs_doc(handle, |doc| Ok(doc.transact().state_vector().encode_v1()))
}

#[wasm_bindgen]
pub fn yrs_doc_encode_snapshot_v1(handle: u32) -> Result<Vec<u8>, JsValue> {
    with_yrs_doc(handle, |doc| {
        Ok(counterpunch_core::room_move::encode_doc_snapshot_v1(doc))
    })
}

#[wasm_bindgen]
pub fn yrs_doc_begin_txn(handle: u32) -> Result<(), JsValue> {
    assert_yrs_writable()?;
    use yrs::{ReadTxn, Transact};
    // CW-284: Take snapshot outside `YRS_DOC_ARENA` borrow, then update metadata atomically.
    let (doc, needs_snap) = YRS_DOC_ARENA.with(|arena| {
        let borrow = arena.borrow();
        let entry = borrow
            .get(&handle)
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs Doc handle: {handle}")))?;
        Ok::<_, JsValue>((entry.doc.clone(), entry.txn_depth == 0))
    })?;
    let snap = if needs_snap {
        // CW-211: Snapshot `(state_map, delete_set)` once on entry so
        // `yrs_doc_end_txn` encodes the exact delta (including on docs with
        // preexisting deletions) via `encode_txn_delta_v1_presized` with
        // zero `observe_update_v1` registration and zero chunk buffering.
        Some(doc.transact().snapshot())
    } else {
        None
    };
    with_yrs_entry_mut(handle, |entry| {
        if entry.txn_depth == 0 {
            entry.txn_before_snap = snap;
        }
        entry.txn_depth = entry.txn_depth.saturating_add(1);
        Ok(())
    })
}

#[wasm_bindgen]
pub fn yrs_doc_end_txn(handle: u32) -> Result<OutBytes, JsValue> {
    use yrs::Transact;
    // CW-284: Pop `txn_before_snap` and clone `doc` inside a tiny arena borrow,
    // then encode the transaction delta outside `YRS_DOC_ARENA`.
    let maybe_encode = with_yrs_entry_mut(handle, |entry| {
        if entry.txn_depth > 0 {
            entry.txn_depth -= 1;
        }
        if entry.txn_depth > 0 {
            return Ok(None);
        }
        let Some(before_snap) = entry.txn_before_snap.take() else {
            return Ok(None);
        };
        Ok(Some((entry.doc.clone(), before_snap)))
    })?;
    let Some((doc, before_snap)) = maybe_encode else {
        return Ok(out_bytes(Vec::new()));
    };
    let txn = doc.transact();
    Ok(out_bytes_with(|start| {
        counterpunch_core::yjs_utils::encode_txn_delta_v1_in_pieces(&txn, &before_snap, start)
    }))
}

#[wasm_bindgen]
pub fn yrs_doc_take_last_sync_revisions_json(handle: u32) -> Result<String, JsValue> {
    let revs = with_yrs_entry_mut(handle, |entry| Ok(std::mem::take(&mut entry.last_sync_revisions)))?;
    serde_json::to_string(&revs).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yrs_map_item_id_json(
    handle: u32,
    map_id: u32,
    key: &str,
) -> Result<Option<String>, JsValue> {
    use yrs::Transact;
    let (doc, map) = clone_yrs_map(handle, map_id)?;
    let _txn = doc.transact();
    if let Some((client, clock)) = map.as_ref().map_entry_id(key) {
        return Ok(Some(format!(
            "{{\"client\":{client},\"clock\":{clock}}}"
        )));
    }
    Ok(None)
}

/// Client and clock of the item of each key, two numbers a key; -1 and -1 for
/// a key the map lacks. One call for a drawing's points instead of one each.
#[wasm_bindgen]
pub fn yrs_map_item_ids(handle: u32, map_id: u32, keys: Vec<String>) -> Result<Vec<f64>, JsValue> {
    use yrs::Transact;
    let (doc, map) = clone_yrs_map(handle, map_id)?;
    let _txn = doc.transact();
    Ok(keys
        .iter()
        .flat_map(|key| match map.as_ref().map_entry_id(key) {
            Some((client, clock)) => [client as f64, f64::from(clock)],
            None => [-1.0, -1.0],
        })
        .collect())
}

/// How the map entry `(client, clock)` stands to its key's current entry, or
/// `None` when this document does not hold it. See
/// `counterpunch_core::structure_history`.
#[wasm_bindgen]
pub fn yrs_doc_map_entry_relation_json(
    handle: u32,
    client: f64,
    clock: u32,
) -> Result<Option<String>, JsValue> {
    with_yrs_doc(handle, |doc| {
        counterpunch_core::structure_history::entry_relation(doc, client as u64, clock)
            .map_err(err_to_js)?
            .map(|relation| serde_json::to_string(&relation).map_err(err_to_js))
            .transpose()
    })
}

/// Where many structure entries stand, in one walk per drawing. `ids` holds
/// `client, clock` pairs, `ranges` holds `client, clock, length` triples.
#[wasm_bindgen]
pub fn yrs_doc_structure_entry_states_json(
    handle: u32,
    ids: &[f64],
    ranges: &[f64],
) -> Result<String, JsValue> {
    let ids: Vec<(u64, u32)> = ids
        .chunks_exact(2)
        .map(|id| (id[0] as u64, id[1] as u32))
        .collect();
    let ranges: Vec<(u64, u32, u32)> = ranges
        .chunks_exact(3)
        .map(|range| (range[0] as u64, range[1] as u32, range[2] as u32))
        .collect();
    with_yrs_doc(handle, |doc| {
        let states = counterpunch_core::structure_history::entry_states(doc, &ids, &ranges)
            .map_err(err_to_js)?;
        serde_json::to_string(&states).map_err(err_to_js)
    })
}

/// The current structure entry of every drawing in a glyph document.
#[wasm_bindgen]
pub fn yrs_doc_structure_entries_json(handle: u32) -> Result<String, JsValue> {
    with_yrs_doc(handle, |doc| {
        let entries = counterpunch_core::structure_history::structure_entries(doc)
            .map_err(err_to_js)?;
        serde_json::to_string(&entries).map_err(err_to_js)
    })
}

/// The structure entries `(client, clock)` builds on that the one in `before`
/// (`client, clock`, or empty) does not, newest first and with itself.
#[wasm_bindgen]
pub fn yrs_doc_structure_entries_since_json(
    handle: u32,
    client: f64,
    clock: u32,
    before: &[f64],
) -> Result<String, JsValue> {
    let before = match before {
        [client, clock] => Some((*client as u64, *clock as u32)),
        _ => None,
    };
    with_yrs_doc(handle, |doc| {
        let entries = counterpunch_core::structure_history::entries_since(
            doc,
            (client as u64, clock),
            before,
        )
        .map_err(err_to_js)?;
        serde_json::to_string(&entries).map_err(err_to_js)
    })
}

/// Per client the newest revision clock of a glyph that the writer of
/// `(client, clock)` had seen in that commit, or `None` when it has none.
#[wasm_bindgen]
pub fn yrs_doc_commits_seen_by_writer_json(
    handle: u32,
    client: f64,
    clock: u32,
) -> Result<Option<String>, JsValue> {
    with_yrs_doc(handle, |doc| {
        counterpunch_core::structure_history::commits_seen_by_writer(doc, (client as u64, clock))
            .map_err(err_to_js)?
            .map(|seen| serde_json::to_string(&seen.clocks).map_err(err_to_js))
            .transpose()
    })
}

/// The drawing structures and deletions an update carries.
#[wasm_bindgen]
pub fn yjs_structures_in_update_json(update: InBytes) -> Result<String, JsValue> {
    let update = in_update(update);
    let found = counterpunch_core::structure_history::structures_in_update(&update)
        .map_err(err_to_js)?;
    serde_json::to_string(&found).map_err(err_to_js)
}

/// Two simultaneous structure edits of a glyph: `drawings` is a list of
/// `{base, ours, theirs}`. `combined` has every drawing with both edits, or
/// `refusal` says why not; `apart` the drawings that don't correspond now.
#[wasm_bindgen]
pub fn combine_structures_json(drawings: &str, order_matters: bool) -> Result<String, JsValue> {
    use counterpunch_core::structure_combine::{
        combine_structures, drawings_apart, DrawingVersions,
    };
    let drawings: Vec<DrawingVersions> = serde_json::from_str(drawings).map_err(err_to_js)?;
    let result = combine_structures(&drawings, order_matters);
    let found = serde_json::json!({
        "apart": drawings_apart(&drawings),
        "refusal": result.as_ref().err(),
        "combined": result.ok(),
    });
    serde_json::to_string(&found).map_err(err_to_js)
}

fn apply_yrs_update_in_entry<R>(
    handle: u32,
    f: impl FnOnce(&mut yrs::TransactionMut<'_>) -> R,
) -> Result<(R, bool), JsValue> {
    assert_yrs_writable()?;
    use yrs::{ReadTxn, Transact};
    // CW-284: Run `yrs` mutation outside `YRS_DOC_ARENA`, then store `last_sync_revisions`.
    let doc = clone_yrs_doc(handle)?;
    let (out, did_change, revs) = {
        let mut txn = doc.transact_mut();
        let before_sv = txn.state_vector();
        let out = f(&mut txn);
        let did_change = txn.state_vector() != before_sv || !txn.delete_set().is_empty();
        let revs = txn
            .store()
            .extract_root_map_string_values_since("sync", "revision", &before_sv);
        (out, did_change, revs)
    };
    with_yrs_entry_mut(handle, |entry| {
        entry.last_sync_revisions = revs;
        Ok(())
    })?;
    Ok((out, did_change))
}

#[wasm_bindgen]
pub fn yrs_doc_apply_update_v1(handle: u32, update: InBytes) -> Result<bool, JsValue> {
    use yrs::updates::decoder::Decode;
    let update = in_update(update);
    if update.is_empty() {
        return Ok(false);
    }
    let decoded = yrs::Update::decode(&mut update.decoder()).map_err(err_to_js)?;
    let (_, did_change) = apply_yrs_update_in_entry(handle, |txn| {
        txn.apply_update(decoded);
    })?;
    Ok(did_change)
}

const YRS_SPLIT_TXN_THRESHOLD_BYTES: usize = 128 * 1024;

/// CW-58 / CW-90 / CW-161 / CW-256 / CW-264: Shared single-pass integrity apply helper
/// for both single-update and multi-update entry points. Validates structure before
/// `Update::decode_v1`, clears unified pre-compile caches before large (>128 KiB) decodes,
/// reads each update from JavaScript’s memory in pieces, and commits+reopens `TransactionMut`
/// after large updates so `yrs` runs transaction GC between >1 MiB parts.
fn apply_yrs_updates_with_integrity_inner(
    handle: u32,
    document_id: &str,
    updates: impl IntoIterator<Item = InBytes>,
) -> Result<bool, JsValue> {
    assert_yrs_writable()?;
    use yrs::{ReadTxn, Transact};
    let mut iter = updates.into_iter().peekable();
    if iter.peek().is_none() {
        return Ok(false);
    }
    counterpunch_core::update_integrity::assert_document_not_broken(document_id)
        .map_err(err_to_js)?;
    // CW-284: Clone the Arc-backed `yrs::Doc` and release `YRS_DOC_ARENA` BEFORE
    // iterating JS `updates`, running `yrs` transactions, or calling
    // `clear_unified_pre_compile_caches` so GC finalizers (`yrs_doc_release_ref`)
    // never collide with an active `RefCell` borrow.
    let doc = clone_yrs_doc(handle)?;
    let mut cleared_pre_compile = false;
    let mut outcome: Result<
        Result<(), counterpunch_core::update_integrity::PreparedApplyError>,
        String,
    > = Ok(Ok(()));
    let mut any_changed = false;
    let mut revs: Vec<String> = Vec::new();
    let mut txn = Some(doc.transact_mut());
    for buf in iter {
        let buf = in_update(buf);
        let buf_len = buf.byte_len();
        if buf_len == 0 {
            continue;
        }
        let active_txn = txn.get_or_insert_with(|| doc.transact_mut());
        // CW-256: Validate structure before decoding so validation maps and `Update`
        // never overlap in memory and clock gaps bail out without allocating `Update`.
        if let Err(e) =
            counterpunch_core::update_integrity::validate_update_structure_against_txn(
                active_txn,
                &buf,
                document_id,
            )
        {
            outcome = Ok(Err(e));
            break;
        }
        if buf_len > YRS_SPLIT_TXN_THRESHOLD_BYTES
            && !cleared_pre_compile
            && SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed)
        {
            // Safe: `clear_unified_pre_compile_caches` only acquires compile-worker
            // caches sequentially and never touches `YRS_DOC_ARENA`, `DOC_STORE`, or
            // `BROKEN_DOCUMENTS`.
            crate::clear_unified_pre_compile_caches(false);
            cleared_pre_compile = true;
        }
        let part_before_sv = active_txn.state_vector();
        let decoded = match counterpunch_core::update_integrity::decode_update_v1_for_apply(
            &buf,
            &part_before_sv,
            document_id,
        ) {
            Ok(u) => u,
            Err(e) => {
                outcome = Err(e);
                break;
            }
        };
        active_txn.apply_update(decoded);
        if let Err(error) = counterpunch_core::update_integrity::assert_no_pending_state(
            active_txn,
            document_id,
        ) {
            outcome = Ok(Err(
                counterpunch_core::update_integrity::PreparedApplyError::PostApplyBroken(error),
            ));
            break;
        }
        let sv_changed = active_txn.state_vector() != part_before_sv;
        if sv_changed || !active_txn.delete_set().is_empty() {
            any_changed = true;
        }
        // CT-164: Extract `"sync"/"revision"` tokens BEFORE `txn.take()` commits
        // and runs yrs GC; otherwise losing-LWW revision writes on `skip_gc: false`
        // glyph docs are turned into `BlockCell::GC` and missed, stranding them in
        // `_glyphRevisionsAwaitingFetch`.
        if sv_changed {
            for rev in active_txn
                .store()
                .extract_root_map_string_values_since("sync", "revision", &part_before_sv)
            {
                if !revs.contains(&rev) {
                    revs.push(rev);
                }
            }
        }
        // CW-161: Commit and reopen the yrs transaction after large (>128 KiB)
        // updates so yrs runs transaction GC between >1 MiB parts.
        if buf_len > YRS_SPLIT_TXN_THRESHOLD_BYTES {
            txn.take();
        }
    }
    txn.take();
    with_yrs_entry_mut(handle, |entry| {
        entry.last_sync_revisions = revs;
        Ok(())
    })?;
    let inner_res = outcome.map_err(err_to_js)?;
    counterpunch_core::update_integrity::finish_prepared_apply(document_id, inner_res)
        .map_err(err_to_js)?;
    Ok(any_changed)
}

#[wasm_bindgen]
pub fn yrs_doc_apply_update_with_integrity(
    handle: u32,
    update: InBytes,
    document_id: &str,
) -> Result<bool, JsValue> {
    if in_update(update.clone()).is_empty() {
        return Ok(false);
    }
    apply_yrs_updates_with_integrity_inner(handle, document_id, std::iter::once(update))
}

/// CW-58 / CW-161 / CW-256 / CW-264: Apply an array of JS `Uint8Array` Yjs updates sequentially.
#[wasm_bindgen]
pub fn yrs_doc_apply_updates_with_integrity(
    handle: u32,
    updates: &js_sys::Array,
    document_id: &str,
) -> Result<bool, JsValue> {
    let len = updates.length();
    if len == 0 {
        return Ok(false);
    }
    apply_yrs_updates_with_integrity_inner(
        handle,
        document_id,
        (0..len).map(|i| in_bytes(updates.get(i))),
    )
}

#[wasm_bindgen]
pub fn yrs_doc_assert_encodable(handle: u32, document_id: &str) -> Result<(), JsValue> {
    use yrs::Transact;
    counterpunch_core::update_integrity::assert_document_not_broken(document_id)
        .map_err(err_to_js)?;
    with_yrs_doc(handle, |doc| {
        let txn = doc.transact();
        counterpunch_core::update_integrity::assert_no_pending_state(&txn, document_id)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_doc_unsent_row_is_integrated(handle: u32, update: InBytes) -> Result<bool, JsValue> {
    let update = in_update(update);
    with_yrs_doc(handle, |doc| {
        counterpunch_core::yjs_utils::unsent_row_is_integrated_on_doc(doc, &update)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_doc_classify_unsent_row_json(
    handle: u32,
    update: InBytes,
    document_id: &str,
) -> Result<String, JsValue> {
    let update = in_update(update);
    with_yrs_doc(handle, |doc| {
        let verdict = counterpunch_core::yjs_utils::classify_unsent_row_on_doc(
            doc,
            &update,
            document_id,
        );
        serde_json::to_string(&verdict).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_doc_keys_changed_since_snapshot_json(
    handle: u32,
    root_map_name: &str,
    snapshot: &[u8],
) -> Result<String, JsValue> {
    with_yrs_doc(handle, |doc| {
        let keys = counterpunch_core::room_move::keys_changed_since_snapshot(
            doc,
            root_map_name,
            snapshot,
        )
        .map_err(err_to_js)?;
        serde_json::to_string(&keys).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_doc_is_untouched_seed_entry(
    handle: u32,
    root_map_name: &str,
    key: &str,
    seed_client: f64,
    seed_clock: u32,
) -> Result<bool, JsValue> {
    with_yrs_doc(handle, |doc| {
        Ok(counterpunch_core::room_move::is_untouched_seed_entry(
            doc,
            root_map_name,
            key,
            seed_client as u64,
            seed_clock,
        ))
    })
}

#[wasm_bindgen]
pub fn yrs_doc_get_state_clock(handle: u32, client_id: f64) -> Result<u32, JsValue> {
    use yrs::{ReadTxn, Transact};
    with_yrs_doc(handle, |doc| {
        Ok(doc.transact().state_vector().get(&(client_id as u64)))
    })
}

fn yrs_doc_intern_root<T>(
    handle: u32,
    create: impl FnOnce(&mut yrs::TransactionMut<'_>) -> T,
    intern: impl FnOnce(&mut YrsDocEntry, T) -> u32,
) -> Result<u32, JsValue> {
    let doc = clone_yrs_doc(handle)?;
    let child = {
        let mut txn = doc.transact_mut();
        create(&mut txn)
    };
    with_yrs_entry_mut(handle, |entry| Ok(intern(entry, child)))
}

#[wasm_bindgen]
pub fn yrs_doc_get_map_ref(handle: u32, name: &str) -> Result<u32, JsValue> {
    use yrs::WriteTxn;
    yrs_doc_intern_root(handle, |txn| txn.get_or_insert_map(name), YrsDocEntry::intern_map)
}

#[wasm_bindgen]
pub fn yrs_doc_get_array_ref(handle: u32, name: &str) -> Result<u32, JsValue> {
    use yrs::WriteTxn;
    yrs_doc_intern_root(handle, |txn| txn.get_or_insert_array(name), YrsDocEntry::intern_array)
}

#[wasm_bindgen]
pub fn yrs_doc_get_text_ref(handle: u32, name: &str) -> Result<u32, JsValue> {
    use yrs::WriteTxn;
    yrs_doc_intern_root(handle, |txn| txn.get_or_insert_text(name), YrsDocEntry::intern_text)
}

#[wasm_bindgen]
pub fn yrs_map_get(handle: u32, map_id: u32, key: &str) -> Result<JsValue, JsValue> {
    let (doc, m) = clone_yrs_map(handle, map_id)?;
    let val = {
        let txn = doc.transact();
        m.get(&txn, key)
    };
    match val {
        None => Ok(JsValue::UNDEFINED),
        Some(v) => yval_to_js_or_ref(handle, &doc, v),
    }
}

#[wasm_bindgen]
pub fn yrs_map_has(handle: u32, map_id: u32, key: &str) -> Result<bool, JsValue> {
    with_yrs_map(handle, map_id, |txn, m| Ok(m.contains_key(txn, key)))
}

#[wasm_bindgen]
pub fn yrs_map_size(handle: u32, map_id: u32) -> Result<u32, JsValue> {
    with_yrs_map(handle, map_id, |txn, m| Ok(m.len(txn)))
}

#[wasm_bindgen]
pub fn yrs_map_keys(handle: u32, map_id: u32) -> Result<js_sys::Array, JsValue> {
    with_yrs_map(handle, map_id, |txn, m| {
        let out = js_sys::Array::new();
        for k in m.keys(txn) {
            out.push(&JsValue::from_str(k));
        }
        Ok(out)
    })
}

#[wasm_bindgen]
pub fn yrs_map_set_json(
    handle: u32,
    map_id: u32,
    key: &str,
    value_json: String,
) -> Result<(), JsValue> {
    let val: serde_json::Value = from_json_js(&value_json)?;
    drop(value_json);
    with_yrs_map_mut(handle, map_id, |txn, m| {
        counterpunch_core::ydoc::insert_json_as_ytype(txn, m, key, &val);
        Ok(())
    })
}

#[wasm_bindgen]
pub fn yrs_map_set_primitive(
    handle: u32,
    map_id: u32,
    key: &str,
    value: JsValue,
) -> Result<(), JsValue> {
    let any = js_value_to_yrs_any(&value)?;
    with_yrs_map_mut(handle, map_id, |txn, m| {
        m.insert(txn, key, any);
        Ok(())
    })
}

fn js_value_to_yrs_any(value: &JsValue) -> Result<yrs::Any, JsValue> {
    if value.is_null() {
        return Ok(yrs::Any::Null);
    }
    if value.is_undefined() {
        return Ok(yrs::Any::Undefined);
    }
    if let Some(b) = value.as_bool() {
        return Ok(yrs::Any::Bool(b));
    }
    if let Some(n) = value.as_f64() {
        return Ok(yrs::Any::Number(n));
    }
    if let Some(s) = value.as_string() {
        return Ok(yrs::Any::String(s.into_boxed_str().into()));
    }
    if let Some(arr) = value.dyn_ref::<js_sys::Uint8Array>() {
        return Ok(yrs::Any::Buffer(arr.to_vec().into_boxed_slice().into()));
    }
    // Plain JS object/array stored as Any (not YMap/YArray)
    let json_str = js_sys::JSON::stringify(value)?
        .as_string()
        .unwrap_or_else(|| "null".to_string());
    let parsed: serde_json::Value = from_json_js(&json_str)?;
    Ok(counterpunch_core::ydoc::json_to_any(&parsed))
}

macro_rules! impl_yrs_insert_ref {
    ($fn_name:ident, $clone_fn:ident, $ref_ty:ty) => {
        fn $fn_name<T>(
            handle: u32,
            ref_id: u32,
            insert: impl FnOnce(&mut yrs::TransactionMut<'_>, &$ref_ty) -> T,
            intern: impl FnOnce(&mut YrsDocEntry, T) -> u32,
        ) -> Result<u32, JsValue> {
            assert_yrs_writable()?;
            let (doc, r) = $clone_fn(handle, ref_id)?;
            let child = {
                let mut txn = doc.transact_mut();
                insert(&mut txn, &r)
            };
            with_yrs_entry_mut(handle, |entry| Ok(intern(entry, child)))
        }
    };
}

impl_yrs_insert_ref!(yrs_map_insert_ref, clone_yrs_map, yrs::MapRef);
impl_yrs_insert_ref!(yrs_array_insert_ref, clone_yrs_array, yrs::ArrayRef);

#[wasm_bindgen]
pub fn yrs_map_set_new_map(handle: u32, map_id: u32, key: &str) -> Result<u32, JsValue> {
    yrs_map_insert_ref(handle, map_id, |txn, m| m.insert(txn, key, MapPrelim::<yrs::Any>::new()), YrsDocEntry::intern_map)
}

#[wasm_bindgen]
pub fn yrs_map_set_new_array(handle: u32, map_id: u32, key: &str) -> Result<u32, JsValue> {
    yrs_map_insert_ref(handle, map_id, |txn, m| m.insert(txn, key, ArrayPrelim::<Vec<yrs::Any>, yrs::Any>::from(Vec::new())), YrsDocEntry::intern_array)
}

#[wasm_bindgen]
pub fn yrs_map_set_new_text(
    handle: u32,
    map_id: u32,
    key: &str,
    initial: &str,
) -> Result<u32, JsValue> {
    yrs_map_insert_ref(handle, map_id, |txn, m| m.insert(txn, key, TextPrelim::new(initial)), YrsDocEntry::intern_text)
}

#[wasm_bindgen]
pub fn yrs_map_delete(handle: u32, map_id: u32, key: &str) -> Result<(), JsValue> {
    with_yrs_map_mut(handle, map_id, |txn, m| {
        m.remove(txn, key);
        Ok(())
    })
}

#[wasm_bindgen]
pub fn yrs_map_clear(handle: u32, map_id: u32) -> Result<(), JsValue> {
    with_yrs_map_mut(handle, map_id, |txn, m| {
        m.clear(txn);
        Ok(())
    })
}

#[wasm_bindgen]
pub fn yrs_ref_map_to_json(handle: u32, map_id: u32) -> Result<String, JsValue> {
    with_yrs_map(handle, map_id, |txn, m| {
        counterpunch_core::ydoc::ymap_to_json_string(txn, m).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_array_len(handle: u32, arr_id: u32) -> Result<u32, JsValue> {
    with_yrs_array(handle, arr_id, |txn, a| Ok(a.len(txn)))
}

#[wasm_bindgen]
pub fn yrs_array_get(handle: u32, arr_id: u32, index: u32) -> Result<JsValue, JsValue> {
    let (doc, a) = clone_yrs_array(handle, arr_id)?;
    let val = {
        let txn = doc.transact();
        a.get(&txn, index)
    };
    match val {
        None => Ok(JsValue::UNDEFINED),
        Some(v) => yval_to_js_or_ref(handle, &doc, v),
    }
}

#[wasm_bindgen]
pub fn yrs_array_insert_primitive(
    handle: u32,
    arr_id: u32,
    index: u32,
    value: JsValue,
) -> Result<(), JsValue> {
    let any = js_value_to_yrs_any(&value)?;
    with_yrs_array_mut(handle, arr_id, |txn, a| {
        a.insert(txn, index, any);
        Ok(())
    })
}

#[wasm_bindgen]
pub fn yrs_array_insert_new_map(handle: u32, arr_id: u32, index: u32) -> Result<u32, JsValue> {
    yrs_array_insert_ref(handle, arr_id, |txn, a| a.insert(txn, index, MapPrelim::<yrs::Any>::new()), YrsDocEntry::intern_map)
}

#[wasm_bindgen]
pub fn yrs_array_insert_new_array(handle: u32, arr_id: u32, index: u32) -> Result<u32, JsValue> {
    yrs_array_insert_ref(handle, arr_id, |txn, a| a.insert(txn, index, ArrayPrelim::<Vec<yrs::Any>, yrs::Any>::from(Vec::new())), YrsDocEntry::intern_array)
}

#[wasm_bindgen]
pub fn yrs_array_insert_new_text(
    handle: u32,
    arr_id: u32,
    index: u32,
    initial: &str,
) -> Result<u32, JsValue> {
    yrs_array_insert_ref(handle, arr_id, |txn, a| a.insert(txn, index, TextPrelim::new(initial)), YrsDocEntry::intern_text)
}

#[wasm_bindgen]
pub fn yrs_array_delete(handle: u32, arr_id: u32, index: u32, len: u32) -> Result<(), JsValue> {
    with_yrs_array_mut(handle, arr_id, |txn, a| {
        a.remove_range(txn, index, len);
        Ok(())
    })
}

#[wasm_bindgen]
pub fn yrs_ref_array_to_json(handle: u32, arr_id: u32) -> Result<String, JsValue> {
    with_yrs_array(handle, arr_id, |txn, a| {
        counterpunch_core::ydoc::yarray_to_json_string(txn, a).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_text_len(handle: u32, text_id: u32) -> Result<u32, JsValue> {
    with_yrs_text(handle, text_id, |txn, t| Ok(t.len(txn)))
}

#[wasm_bindgen]
pub fn yrs_text_to_string(handle: u32, text_id: u32) -> Result<String, JsValue> {
    with_yrs_text(handle, text_id, |txn, t| Ok(t.get_string(txn)))
}

#[wasm_bindgen]
pub fn yrs_text_insert(
    handle: u32,
    text_id: u32,
    index: u32,
    chunk: &str,
) -> Result<(), JsValue> {
    with_yrs_text_mut(handle, text_id, |txn, t| {
        t.insert(txn, index, chunk);
        Ok(())
    })
}

#[wasm_bindgen]
pub fn yrs_text_delete(handle: u32, text_id: u32, index: u32, len: u32) -> Result<(), JsValue> {
    with_yrs_text_mut(handle, text_id, |txn, t| {
        t.remove_range(txn, index, len);
        Ok(())
    })
}

#[wasm_bindgen]
pub fn yjs_decode_state_vector_json(sv_bytes: &[u8]) -> Result<String, JsValue> {
    let map = counterpunch_core::yjs_utils::decode_state_vector_v1(sv_bytes).map_err(err_to_js)?;
    serde_json::to_string(&map).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yjs_extract_root_map_string_values_json(
    update: InBytes,
    map_name: &str,
    key_name: &str,
) -> Result<String, JsValue> {
    let update = in_update(update);
    let vals = counterpunch_core::yjs_utils::extract_root_map_string_values_v1(
        &update, map_name, key_name,
    )
    .map_err(err_to_js)?;
    serde_json::to_string(&vals).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yrs_doc_is_update_noop(handle: u32, update: InBytes) -> Result<bool, JsValue> {
    let update = in_update(update);
    with_yrs_doc(handle, |doc| {
        counterpunch_core::yjs_utils::is_update_noop_on_doc(doc, &update).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_doc_has_no_pending_state(handle: u32) -> Result<bool, JsValue> {
    use yrs::{ReadTxn, Transact};
    with_yrs_doc(handle, |doc| {
        let txn = doc.transact();
        let store = txn.store();
        Ok(store.pending_update().is_none() && store.pending_ds().is_none())
    })
}

#[wasm_bindgen]
pub fn yrs_doc_has_deletions(handle: u32) -> Result<bool, JsValue> {
    use yrs::{ReadTxn, Transact};
    with_yrs_doc(handle, |doc| {
        let txn = doc.transact();
        Ok(!txn.snapshot().delete_set.is_empty())
    })
}

#[wasm_bindgen]
pub fn yrs_doc_struct_count(handle: u32) -> Result<u32, JsValue> {
    use yrs::Transact;
    with_yrs_doc(handle, |doc| {
        Ok(counterpunch_core::yjs_utils::count_doc_structs(&doc.transact()))
    })
}

// ── Track 3 Pure-Model Rust Helpers (locations, preflight, path geometry) ────

/// Canonical LTR/RTL multi-group 4-tier kerning resolution in Rust.
/// Returns `NaN` when no kerning pair applies (preserving explicit `0.0`).
#[wasm_bindgen]
pub fn doc_resolve_kerning_pair(
    handle: u32,
    station_id: &str,
    first_glyph: &str,
    second_glyph: &str,
    is_rtl: bool,
) -> f64 {
    with_doc_read_layer_result(handle, || f64::NAN, |layer| {
        let val = counterpunch_core::metrics::kerning::resolve_kerning(
            layer,
            station_id,
            first_glyph,
            second_glyph,
            is_rtl,
        );
        Ok(val.unwrap_or(f64::NAN))
    })
    .unwrap_or(f64::NAN)
}

#[wasm_bindgen]
pub fn core_userspace_to_designspace(
    loc_json: &str,
    axes_json: &str,
) -> Result<String, JsValue> {
    let loc: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(loc_json).map_err(err_to_js)?;
    let axes: Vec<serde_json::Value> = serde_json::from_str(axes_json).map_err(err_to_js)?;
    let out = counterpunch_core::locations::userspace_to_designspace(&loc, &axes);
    serde_json::to_string(&out).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_designspace_to_userspace(
    loc_json: &str,
    axes_json: &str,
) -> Result<String, JsValue> {
    let loc: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(loc_json).map_err(err_to_js)?;
    let axes: Vec<serde_json::Value> = serde_json::from_str(axes_json).map_err(err_to_js)?;
    let out = counterpunch_core::locations::designspace_to_userspace(&loc, &axes);
    serde_json::to_string(&out).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_normalize_location(loc_json: &str, axes_json: &str) -> Result<String, JsValue> {
    let loc: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(loc_json).map_err(err_to_js)?;
    let axes: Vec<serde_json::Value> = serde_json::from_str(axes_json).map_err(err_to_js)?;
    let out = counterpunch_core::locations::normalize_location(&loc, &axes);
    serde_json::to_string(&out).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_normalize_value(v: f64, axis_json: &str, extrapolate: bool) -> Result<f64, JsValue> {
    let axis: serde_json::Value = serde_json::from_str(axis_json).map_err(err_to_js)?;
    Ok(counterpunch_core::locations::normalize_value(
        v,
        &axis,
        extrapolate,
    ))
}

#[wasm_bindgen]
pub fn doc_resolve_metrics_key(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    side: &str,
) -> Result<String, JsValue> {
    let sb_side = match side {
        "left" => counterpunch_core::metrics::SidebearingSide::Left,
        "right" => counterpunch_core::metrics::SidebearingSide::Right,
        other => {
            return Err(JsValue::from_str(&format!(
                "Invalid sidebearing side: {other}"
            )));
        }
    };
    let res = with_doc_drawing(
        handle,
        glyph_idx,
        layer_idx,
        || None,
        |layer, g, d| {
            Some(counterpunch_core::recomposition::resolve_metrics_key_detailed(
                layer, g, d, sb_side,
            ))
        },
    )?;
    serde_json::to_string(&res).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn doc_decompose_component_shapes(
    handle: u32,
    glyph_idx: usize,
    layer_idx: usize,
    comp_idx: usize,
) -> Result<String, JsValue> {
    let paths: Option<Vec<babelfont::Path>> = with_doc_drawing(
        handle,
        glyph_idx,
        layer_idx,
        || None,
        |layer, _g, d| {
            counterpunch_core::metrics::decompose_component_in_layer(layer, d, comp_idx)
        },
    )?;
    let shapes: Option<Vec<babelfont::Shape>> = paths.map(|ps| {
        ps.into_iter()
            .filter(|p| !p.nodes.is_empty())
            .map(babelfont::Shape::Path)
            .collect()
    });
    serde_json::to_string(&shapes).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_rewrite_metrics_key_for_rename(
    key: &str,
    renames_json: &str,
) -> Result<String, JsValue> {
    let renames: std::collections::HashMap<SmolStr, SmolStr> =
        serde_json::from_str(renames_json).map_err(err_to_js)?;
    Ok(
        counterpunch_core::preflight::rewrite_metrics_key_for_rename(key, &renames)
            .unwrap_or_else(|| key.to_string()),
    )
}

#[wasm_bindgen]
pub fn core_inspect_sfnt_summary(bytes: &[u8]) -> Result<String, JsValue> {
    let summary = counterpunch_core::font_introspection::inspect_sfnt_summary(bytes);
    serde_json::to_string(&summary).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_read_stroke_settings(fs_json: &str) -> Result<String, JsValue> {
    let val: serde_json::Value = serde_json::from_str(fs_json).map_err(err_to_js)?;
    let out = counterpunch_core::expand_strokes::stroke_settings_from_format_specific_json(&val);
    serde_json::to_string(&out).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_read_inktrap_config(fs_json: &str) -> Result<String, JsValue> {
    let val: serde_json::Value = serde_json::from_str(fs_json).map_err(err_to_js)?;
    let cfg = counterpunch_core::inktrap::read_inktrap_config_from_json(&val);
    serde_json::to_string(&cfg).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_remap_pen_points_to_skeleton(
    pen_points_json: &str,
    nodes_json: &str,
    closed: bool,
    default_width: f64,
) -> Result<String, JsValue> {
    counterpunch_core::pen::remap_pen_points_to_skeleton_json(
        pen_points_json,
        nodes_json,
        closed,
        default_width,
    )
    .map_err(err_to_js)
}

fn ensure_glyph_json_resting_layer_arrays(val: &mut serde_json::Value) {
    if let Some(layers) = val.get_mut("layers").and_then(|v| v.as_array_mut()) {
        for layer in layers {
            if let Some(obj) = layer.as_object_mut() {
                obj.entry("shapes".to_string())
                    .or_insert_with(|| serde_json::Value::Array(Vec::new()));
                obj.entry("anchors".to_string())
                    .or_insert_with(|| serde_json::Value::Array(Vec::new()));
            }
        }
    }
}

#[wasm_bindgen]
pub fn doc_build_new_glyph_json(
    handle: u32,
    name: &str,
    category: &str,
) -> Result<String, JsValue> {
    let cat = match category {
        "Base" => babelfont::GlyphCategory::Base,
        "Mark" => babelfont::GlyphCategory::Mark,
        "Ligature" => babelfont::GlyphCategory::Ligature,
        "Unknown" => babelfont::GlyphCategory::Unknown,
        other => babelfont::GlyphCategory::Custom(other.to_string()),
    };
    with_doc_read_layer_result(handle, || "null".to_string(), |layer| {
        let glyph = counterpunch_core::preflight::build_new_glyph_in_layer(
            layer,
            name,
            cat,
            Vec::new(),
        )
        .map_err(err_to_js)?;
        let mut val = serde_json::to_value(&glyph).map_err(err_to_js)?;
        ensure_glyph_json_resting_layer_arrays(&mut val);
        serde_json::to_string(&val).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn doc_build_duplicated_glyph_json(
    handle: u32,
    source_name: &str,
    new_name: &str,
) -> Result<String, JsValue> {
    with_doc_read_layer_result(handle, || "null".to_string(), |layer| {
        let (insert_index, glyph) =
            counterpunch_core::preflight::build_duplicated_glyph_in_layer(
                layer,
                source_name,
                new_name,
            )
            .map_err(err_to_js)?;
        let mut glyph_val = serde_json::to_value(&glyph).map_err(err_to_js)?;
        ensure_glyph_json_resting_layer_arrays(&mut glyph_val);
        serde_json::to_string(&serde_json::json!({
            "insertIndex": insert_index,
            "glyph": glyph_val,
        }))
        .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn core_extend_axes_for_designspace_location(
    axes_json: &str,
    design_loc_json: &str,
) -> Result<String, JsValue> {
    let axes: Vec<serde_json::Value> = serde_json::from_str(axes_json).map_err(err_to_js)?;
    let design_val: serde_json::Value =
        serde_json::from_str(design_loc_json).map_err(err_to_js)?;
    let out = counterpunch_core::locations::extend_axes_for_designspace_location(
        &axes,
        design_val.as_object(),
    );
    serde_json::to_string(&out).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_analyze_opentype_code(code: &str) -> Result<String, JsValue> {
    let res = counterpunch_core::preflight::analyze_opentype_code(code);
    serde_json::to_string(&res).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_strip_deleted_glyph_tokens_from_class_code(
    code: &str,
    deleted_json: &str,
) -> Result<String, JsValue> {
    with_deleted_glyph_set(deleted_json, |set| {
        counterpunch_core::preflight::strip_deleted_glyph_tokens_from_class_code(code, set)
    })
}

#[wasm_bindgen]
pub fn core_comment_out_feature_lines_referencing_deleted_glyphs(
    code: &str,
    deleted_json: &str,
) -> Result<String, JsValue> {
    with_deleted_glyph_set(deleted_json, |set| {
        counterpunch_core::preflight::comment_out_feature_lines_referencing_deleted_glyphs(
            code, set,
        )
    })
}

/// All contextual positioning rules in the font’s feature code, with the number
/// values they use, as JSON.
#[wasm_bindgen]
pub fn doc_positioning_rules(handle: u32) -> Result<String, JsValue> {
    let rules = with_doc_read_layer_result(handle, Default::default, |layer| {
        Ok(counterpunch_core::contextual_positioning::list_rules(layer))
    })?;
    serde_json::to_string(&rules).map_err(err_to_js)
}

/// Where the rules apply in `runs_json`: a list of shaping runs, each a list of
/// glyph names in logical order.
#[wasm_bindgen]
pub fn doc_match_positioning_rules(handle: u32, runs_json: &str) -> Result<String, JsValue> {
    let runs: Vec<Vec<SmolStr>> = serde_json::from_str(runs_json).map_err(err_to_js)?;
    let hits = with_doc_read_layer_result(handle, Vec::new, |layer| {
        Ok(counterpunch_core::contextual_positioning::match_rules(layer, &runs))
    })?;
    serde_json::to_string(&hits).map_err(err_to_js)
}

/// Work out what an edit to a positioning rule changes. The caller writes the
/// plan through the recorded model setters, so nothing is mutated here.
#[wasm_bindgen]
pub fn doc_plan_positioning_edit(handle: u32, edit_json: &str) -> Result<String, JsValue> {
    let edit: counterpunch_core::contextual_positioning::RuleEdit =
        serde_json::from_str(edit_json).map_err(err_to_js)?;
    let plan = with_doc_read_layer_result(
        handle,
        Default::default,
        |layer| match counterpunch_core::contextual_positioning::plan_edit(layer, &edit) {
            Ok(plan) => Ok(plan),
            Err(counterpunch_core::error::CoreError::InvalidArgument(message)) => {
                Err(err_to_js(message))
            }
            Err(error) => Err(err_to_js(error)),
        },
    )?;
    serde_json::to_string(&plan).map_err(err_to_js)
}

/// New code for the classes made from kerning groups that no longer match
/// their group.
#[wasm_bindgen]
pub fn doc_plan_kerning_group_classes(handle: u32) -> Result<String, JsValue> {
    let plan = with_doc_read_layer_result(handle, Default::default, |layer| {
        Ok(counterpunch_core::contextual_positioning::plan_kerning_group_classes(layer))
    })?;
    serde_json::to_string(&plan).map_err(err_to_js)
}

/// Feature classes a glyph is in, as JSON `[[name, member count], …]`.
#[wasm_bindgen]
pub fn doc_feature_classes_with(handle: u32, glyph: &str) -> Result<String, JsValue> {
    let classes = with_doc_read_layer_result(handle, Vec::new, |layer| {
        Ok(counterpunch_core::contextual_positioning::classes_with_glyph(layer, glyph))
    })?;
    serde_json::to_string(&classes).map_err(err_to_js)
}

/// Characters a font has to contain for `doc_positioning_examples`.
#[wasm_bindgen]
pub fn doc_positioning_example_candidates(
    handle: u32,
    rule_id: &str,
    unloaded_json: &str,
) -> Result<String, JsValue> {
    let unloaded = serde_json::from_str(unloaded_json).map_err(err_to_js)?;
    let candidates = with_doc_read_layer_result(handle, Default::default, |layer| {
        counterpunch_core::contextual_positioning::example_candidates(layer, rule_id, &unloaded)
            .map_err(err_to_js)
    })?;
    Ok(candidates.text)
}

/// Texts in which a rule applies, shaped with a font from `harfrust_create_font`.
#[wasm_bindgen]
pub fn doc_positioning_examples(
    handle: u32,
    rule_id: &str,
    font_id: u32,
    features_str: &str,
    unloaded_json: &str,
) -> Result<String, JsValue> {
    let unloaded = serde_json::from_str(unloaded_json).map_err(err_to_js)?;
    let entry = lock_hf()
        .get(&font_id)
        .map(Arc::clone)
        .ok_or_else(|| JsValue::from_str(&format!("harfrust font {font_id} not found")))?;
    let features: Vec<&str> = features_str
        .split(',')
        .map(str::trim)
        .filter(|feature| !feature.is_empty())
        .collect();
    let mut names: HashMap<i32, SmolStr> = HashMap::new();
    let shape = |text: &str| -> Vec<SmolStr> {
        let packed = entry
            .shape_packed_utf16(text, &features, None, None, None)
            .unwrap_or_default();
        let mut glyphs: Vec<SmolStr> = packed
            .chunks_exact(6)
            .map(|glyph| {
                names
                    .entry(glyph[0])
                    .or_insert_with(|| SmolStr::new(entry.glyph_name(glyph[0] as u32)))
                    .clone()
            })
            .collect();
        if text.chars().any(counterpunch_core::contextual_positioning::is_right_to_left) {
            glyphs.reverse();
        }
        glyphs
    };
    let examples = with_doc_read_layer_result(handle, Default::default, |layer| {
        counterpunch_core::contextual_positioning::derive_examples(layer, rule_id, &unloaded, shape)
            .map_err(err_to_js)
    })?;
    serde_json::to_string(&examples).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_rewrite_feature_code_for_rename(
    code: &str,
    renames_json: &str,
) -> Result<String, JsValue> {
    let raw_map: HashMap<String, String> = serde_json::from_str(renames_json).map_err(err_to_js)?;
    let map: HashMap<SmolStr, SmolStr> = raw_map
        .into_iter()
        .map(|(k, v)| (SmolStr::new(k), SmolStr::new(v)))
        .collect();
    Ok(counterpunch_core::preflight::rewrite_feature_code_for_rename(code, &map))
}

#[wasm_bindgen]
pub fn core_normalize_imported_drawings_json(font_json: &str) -> Result<String, JsValue> {
    let mut val: serde_json::Value = serde_json::from_str(font_json).map_err(err_to_js)?;
    counterpunch_core::preflight::normalize_imported_drawings_json(&mut val);
    serde_json::to_string(&val).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_svg_path_bounds(svg_d: &str) -> Result<String, JsValue> {
    let res = counterpunch_core::path_ops::svg_path_bounds(svg_d);
    serde_json::to_string(&res).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_intersect_paths_with_line(
    paths_json: &str,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
) -> Result<String, JsValue> {
    let paths: Vec<babelfont::Path> = serde_json::from_str(paths_json).map_err(err_to_js)?;
    let res = counterpunch_core::path_ops::intersect_paths_with_line(
        &paths,
        kurbo::Point::new(x1, y1),
        kurbo::Point::new(x2, y2),
    );
    serde_json::to_string(&res).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_join_cubics(
    a_json: &str,
    b_json: &str,
    tolerance: f64,
) -> Result<String, JsValue> {
    #[derive(serde::Deserialize)]
    struct Pt {
        x: f64,
        y: f64,
    }
    let a: [Pt; 4] = serde_json::from_str(a_json).map_err(err_to_js)?;
    let b: [Pt; 4] = serde_json::from_str(b_json).map_err(err_to_js)?;
    let to_pts = |arr: [Pt; 4]| {
        [
            kurbo::Point::new(arr[0].x, arr[0].y),
            kurbo::Point::new(arr[1].x, arr[1].y),
            kurbo::Point::new(arr[2].x, arr[2].y),
            kurbo::Point::new(arr[3].x, arr[3].y),
        ]
    };
    let tol = if tolerance.is_finite() && tolerance > 0.0 {
        Some(tolerance)
    } else {
        None
    };
    let joined = counterpunch_core::path_ops::join_cubics_with_tolerance(to_pts(a), to_pts(b), tol)
        .map(|pts| {
            pts.iter()
                .map(|p| serde_json::json!({ "x": p.x, "y": p.y }))
                .collect::<Vec<_>>()
        });
    serde_json::to_string(&joined).map_err(err_to_js)
}

// ── Track 1 Wave 1.3: Y.Doc Path & Delta Operations ─────────────────────────

#[wasm_bindgen]
pub fn yrs_map_get_path(
    handle: u32,
    map_id: u32,
    path_json: &str,
) -> Result<String, JsValue> {
    let path: Vec<serde_json::Value> = from_json_js(path_json)?;
    let (doc, m) = clone_yrs_map(handle, map_id)?;
    let mut traces = Vec::new();
    let outcome = {
        let txn = doc.transact();
        counterpunch_core::ydoc_path::get_ypath(&txn, &m, &path, &mut traces)
            .map_err(|e| JsValue::from_str(&e.prefixed()))?
    };
    let envelope = match outcome {
        counterpunch_core::ydoc_path::GetPathOutcome::Undefined => {
            serde_json::json!({ "kind": "undefined", "traces": traces })
        }
        counterpunch_core::ydoc_path::GetPathOutcome::YMap(sub) => {
            let id = with_yrs_entry_mut(handle, |entry| Ok(entry.intern_map(sub)))?;
            serde_json::json!({ "kind": "ymap", "id": id, "traces": traces })
        }
        counterpunch_core::ydoc_path::GetPathOutcome::YArray(sub) => {
            let id = with_yrs_entry_mut(handle, |entry| Ok(entry.intern_array(sub)))?;
            serde_json::json!({ "kind": "yarray", "id": id, "traces": traces })
        }
        counterpunch_core::ydoc_path::GetPathOutcome::Value(val) => {
            serde_json::json!({ "kind": "value", "value": val, "traces": traces })
        }
    };
    to_json_js(&envelope)
}

#[wasm_bindgen]
pub fn yrs_map_stabilize_indexed_path(
    handle: u32,
    map_id: u32,
    path_json: &str,
) -> Result<String, JsValue> {
    let path: Vec<serde_json::Value> = from_json_js(path_json)?;
    with_yrs_map(handle, map_id, |txn, m| {
        to_json_js(&counterpunch_core::ydoc_path::stabilize_indexed_map_path(
            txn, m, &path,
        ))
    })
}

#[wasm_bindgen]
pub fn yrs_map_apply_indexed_array(
    handle: u32,
    map_id: u32,
    array_key: &str,
    items_json: &str,
) -> Result<String, JsValue> {
    let items: Vec<serde_json::Value> = from_json_js(items_json)?;
    with_yrs_map_mut(handle, map_id, |txn, m| {
        let (deleted, repeated) = counterpunch_core::ydoc_path::indexed_pair_keys(array_key)
            .and_then(|(bk, ok)| {
                use yrs::Value as YVal;
                match (m.get(txn, bk), m.get(txn, ok)) {
                    (Some(YVal::YMap(by_id)), Some(YVal::YArray(order))) => {
                        counterpunch_core::ydoc_read::read_keyed_pair_ids(txn, &by_id, &order, array_key)
                            .ok()
                            .map(|(_, skipped, dup)| (skipped, dup))
                    }
                    _ => None,
                }
            })
            .unwrap_or_default();
        let late = counterpunch_core::ydoc_path::apply_indexed_map_array(
            txn, m, array_key, &items,
        )
        .map_err(err_to_js)?;
        to_json_js(&serde_json::json!({ "late": late, "deleted": deleted, "repeated": repeated }))
    })
}

#[wasm_bindgen]
pub fn yrs_map_replace_contents(
    handle: u32,
    map_id: u32,
    record_json: String,
) -> Result<(), JsValue> {
    let val: serde_json::Value = from_json_js(&record_json)?;
    drop(record_json);
    let obj = val
        .as_object()
        .ok_or_else(|| JsValue::from_str("yrs_map_replace_contents: expected JSON object"))?;
    with_yrs_map_mut(handle, map_id, |txn, m| {
        counterpunch_core::ydoc_path::replace_ymap_contents(txn, m, obj).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_map_write_drawing_format_specific(
    handle: u32,
    map_id: u32,
    value_json: String,
) -> Result<bool, JsValue> {
    let val: Option<serde_json::Value> = if value_json.is_empty() {
        None
    } else {
        Some(from_json_js(&value_json)?)
    };
    drop(value_json);
    with_yrs_map_mut(handle, map_id, |txn, m| {
        counterpunch_core::ydoc_path::write_drawing_format_specific_owned(txn, m, val)
            .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_map_merge_drawing_delta(
    handle: u32,
    map_id: u32,
    delta_json: String,
) -> Result<String, JsValue> {
    let val: serde_json::Value = from_json_js(&delta_json)?;
    drop(delta_json);
    let obj = val
        .as_object()
        .ok_or_else(|| JsValue::from_str("yrs_map_merge_drawing_delta: expected JSON object"))?;
    with_yrs_map_mut(handle, map_id, |txn, m| {
        let late = counterpunch_core::ydoc_path::merge_drawing_delta_into_ymap(txn, m, obj)
            .map_err(err_to_js)?;
        to_json_js(&late)
    })
}

#[wasm_bindgen]
pub fn yrs_map_delete_path(
    handle: u32,
    map_id: u32,
    path_json: &str,
) -> Result<(), JsValue> {
    let path: Vec<serde_json::Value> = from_json_js(path_json)?;
    with_yrs_map_mut(handle, map_id, |txn, m| {
        counterpunch_core::ydoc_path::delete_ypath(txn, m, &path).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn yrs_map_set_path(
    handle: u32,
    map_id: u32,
    path_json: &str,
    value_json: String,
    has_value: bool,
    insert: bool,
) -> Result<String, JsValue> {
    let path: Vec<serde_json::Value> = from_json_js(path_json)?;
    let val: Option<serde_json::Value> = if has_value {
        Some(from_json_js(&value_json)?)
    } else {
        None
    };
    drop(value_json);
    with_yrs_map_mut(handle, map_id, |txn, m| {
        let late =
            counterpunch_core::ydoc_path::set_ypath(txn, m, &path, val.as_ref(), insert)
                .map_err(err_to_js)?;
        to_json_js(&late)
    })
}

#[wasm_bindgen]
pub fn yrs_drawing_set_node_positions(
    handle: u32,
    map_id: u32,
    drawing_id: &str,
    entries_json: &str,
) -> Result<String, JsValue> {
    let entries: Vec<(String, serde_json::Value)> = from_json_js(entries_json)?;
    with_yrs_map_mut(handle, map_id, |txn, m| {
        let late = counterpunch_core::ydoc_path::set_drawing_node_positions(
            txn, m, drawing_id, &entries,
        )
        .map_err(err_to_js)?;
        to_json_js(&late)
    })
}

#[wasm_bindgen]
pub fn ydoc_drawing_to_prelim_json(drawing_json: String) -> Result<String, JsValue> {
    let val: serde_json::Value = serde_json::from_str(&drawing_json).map_err(err_to_js)?;
    drop(drawing_json);
    let out = counterpunch_core::ydoc_path::drawing_json_to_prelim_json(&val).map_err(err_to_js)?;
    drop(val);
    serde_json::to_string(&out).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn ydoc_value_to_prelim_json(value_json: String) -> Result<String, JsValue> {
    let val: serde_json::Value = serde_json::from_str(&value_json).map_err(err_to_js)?;
    drop(value_json);
    let out = counterpunch_core::ydoc_path::value_to_prelim_json(&val).map_err(err_to_js)?;
    drop(val);
    serde_json::to_string(&out).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn ydoc_build_drawing_diff_delta(
    drawing_json: String,
    base_json: Option<String>,
    drawing_id: &str,
    preserve_omitted: bool,
    include_old: bool,
) -> Result<Option<String>, JsValue> {
    let drawing: serde_json::Value = serde_json::from_str(&drawing_json).map_err(err_to_js)?;
    drop(drawing_json);
    let base: Option<serde_json::Value> = match base_json {
        Some(s) if !s.is_empty() => {
            let v = serde_json::from_str(&s).map_err(err_to_js)?;
            drop(s);
            Some(v)
        }
        _ => None,
    };
    let delta = counterpunch_core::ydoc_path::build_drawing_diff_delta(
        &drawing,
        base.as_ref(),
        drawing_id,
        preserve_omitted,
        include_old,
    );
    drop(drawing);
    drop(base);
    match delta {
        Some(out) => Ok(Some(serde_json::to_string(&out).map_err(err_to_js)?)),
        None => Ok(None),
    }
}

#[wasm_bindgen]
pub fn yrs_map_apply_drawing_delta(
    handle: u32,
    map_id: u32,
    glyph_name: &str,
    drawing_id: &str,
    data_json: String,
) -> Result<String, JsValue> {
    assert_yrs_writable()?;
    use yrs::Transact;
    let data: serde_json::Value = serde_json::from_str(&data_json).map_err(err_to_js)?;
    drop(data_json);
    let (doc, m) = clone_yrs_map(handle, map_id)?;
    let mut txn = doc.transact_mut();
    let (late, _created) = counterpunch_core::ydoc_path::apply_drawing_delta(
        &mut txn, &m, glyph_name, drawing_id, &data,
    )
    .map_err(err_to_js)?;
    serde_json::to_string(&late).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yrs_read_indexed_pair_ids(
    handle: u32,
    by_id_ref: u32,
    order_ref: u32,
    array_key: &str,
) -> Result<String, JsValue> {
    use yrs::Transact;
    let (doc, by_id, order) = YRS_DOC_ARENA.with(|arena| {
        let borrow = arena.borrow();
        let entry = borrow
            .get(&handle)
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs Doc handle: {handle}")))?;
        let by_id = entry
            .maps
            .get(&by_id_ref)
            .cloned()
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs MapRef id: {by_id_ref}")))?;
        let order = entry
            .arrays
            .get(&order_ref)
            .cloned()
            .ok_or_else(|| JsValue::from_str(&format!("Invalid yrs ArrayRef id: {order_ref}")))?;
        Ok::<_, JsValue>((entry.doc.clone(), by_id, order))
    })?;
    let txn = doc.transact();
    let r = counterpunch_core::ydoc_read::read_keyed_pair_ids(&txn, &by_id, &order, array_key)
        .map_err(|e| err_to_js(e.prefixed()))?;
    serde_json::to_string(&r.0).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yrs_map_to_prelim_json(handle: u32, map_id: u32) -> Result<String, JsValue> {
    use yrs::Transact;
    let (doc, m) = clone_yrs_map(handle, map_id)?;
    let txn = doc.transact();
    let val = counterpunch_core::ydoc_path::yval_to_prelim_json(
        &txn,
        yrs::types::Value::YMap(m),
    );
    serde_json::to_string(&val).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn core_compute_drawing_fingerprint(drawing_json: &str) -> Result<Option<String>, JsValue> {
    let val: serde_json::Value = serde_json::from_str(drawing_json).map_err(err_to_js)?;
    Ok(counterpunch_core::preflight::compute_drawing_fingerprint_from_json(&val))
}

/// CW-88: Compute the drawing fingerprint directly inside `DOC_STORE` without
/// serializing the drawing or its `format_specific` to JSON across WASM/JS.
#[wasm_bindgen]
pub fn doc_compute_drawing_fingerprint(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
) -> Option<String> {
    DOC_STORE.with(|cell| {
        cell.borrow()
            .get(handle)
            .and_then(|doc| doc.compute_drawing_fingerprint(glyph_name, drawing_id))
    })
}

/// CW-20: Compute the drawing fingerprint directly from a Yrs drawing `Y.Map`
/// without serializing the drawing or its `format_specific` across WASM/JS.
#[wasm_bindgen]
pub fn yrs_map_drawing_fingerprint(
    yrs_handle: u32,
    map_id: u32,
) -> Result<Option<String>, JsValue> {
    with_yrs_map(yrs_handle, map_id, |txn, m| {
        let mut traces = Vec::new();
        let (val, _fs_ymap, _has_fs) =
            counterpunch_core::ydoc_read::from_ydrawing_map_without_fs(txn, m, None, &mut traces)
                .map_err(|e| JsValue::from_str(&e.prefixed()))?;
        Ok(counterpunch_core::preflight::compute_drawing_fingerprint_from_json(&val))
    })
}

/// CW-20: Read a target drawing from `DOC_STORE` as an in-process `serde_json::Value`,
/// diff it against a Yrs drawing `Y.Map`, and merge the delta inside a single Yrs
/// transaction without crossing WASM/JS with full drawing JSON or `encodeSnapshot()`.
#[wasm_bindgen]
pub fn rust_doc_drawing_merge_to_yrs(
    doc_handle: u32,
    yrs_handle: u32,
    map_id: u32,
    glyph_name: &str,
    drawing_id: &str,
    capture_before: bool,
) -> Result<String, JsValue> {
    let target: Option<serde_json::Value> = DOC_STORE.with(|cell| {
        let store = cell.borrow();
        let doc = store
            .get(doc_handle)
            .ok_or_else(|| JsValue::from_str(&format!("Invalid RustDoc handle: {doc_handle}")))?;
        let Some(&g_idx) = doc.glyph_index.get(glyph_name) else {
            return Ok(None);
        };
        let layer_idx = match &doc.glyphs[g_idx] {
            counterpunch_core::doc_store::GlyphSlot::Typed(t) => t
                .glyph
                .layers
                .iter()
                .position(|l| l.id.as_deref() == Some(drawing_id)),
            counterpunch_core::doc_store::GlyphSlot::Raw(v) => v
                .get("layers")
                .and_then(serde_json::Value::as_array)
                .and_then(|arr| {
                    arr.iter().position(|l| {
                        l.get("id").and_then(serde_json::Value::as_str) == Some(drawing_id)
                    })
                }),
        };
        let Some(l_idx) = layer_idx else {
            return Ok(None);
        };
        let path = [
            PathSeg::Key("glyphs".to_string()),
            PathSeg::Index(g_idx),
            PathSeg::Key("layers".to_string()),
            PathSeg::Index(l_idx),
        ];
        Ok::<_, JsValue>(doc.get_path(&path).map(|cow| cow.into_owned()))
    })?;
    let Some(target) = target else {
        return Ok(r#"{"changed":false,"late":[]}"#.to_string());
    };

    with_yrs_map_mut(yrs_handle, map_id, |txn, m| {
        use yrs::ReadTxn;
        let mut traces = Vec::new();
        let current = counterpunch_core::ydoc_read::from_ydrawing_map(
            txn,
            m,
            Some(glyph_name),
            &mut traces,
        )
        .map_err(|e| JsValue::from_str(&e.prefixed()))?;
        let Some(diff) = counterpunch_core::ydoc_path::build_drawing_diff_delta(
            &target,
            Some(&current),
            drawing_id,
            false,
            false,
        ) else {
            return Ok(r#"{"changed":false,"late":[]}"#.to_string());
        };
        let Some(delta_obj) = diff.get("delta").and_then(serde_json::Value::as_object) else {
            return Ok(r#"{"changed":false,"late":[]}"#.to_string());
        };
        let sv_before = txn.state_vector();
        let ds_before = txn.delete_set().clone();
        let late =
            counterpunch_core::ydoc_path::merge_drawing_delta_into_ymap(txn, m, delta_obj)
                .map_err(err_to_js)?;
        let changed = txn.state_vector() != sv_before || *txn.delete_set() != ds_before;
        let mut out =
            serde_json::Map::with_capacity(if changed && capture_before { 3 } else { 2 });
        out.insert("changed".to_string(), serde_json::Value::Bool(changed));
        out.insert(
            "late".to_string(),
            serde_json::to_value(&late).map_err(err_to_js)?,
        );
        if changed && capture_before {
            out.insert("beforeJson".to_string(), current);
        }
        serde_json::to_string(&out).map_err(err_to_js)
    })
}


#[wasm_bindgen]
pub fn get_glyph_name(font_bytes: &[u8], glyph_id: u16) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_glyph_name(font_bytes, glyph_id)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_glyph_order(font_bytes: &[u8]) -> Result<Vec<String>, JsValue> {
    counterpunch_core::font_reader::get_glyph_order(font_bytes).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_stylistic_set_names(font_bytes: &[u8]) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_stylistic_set_names(font_bytes)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_font_features_with_tables(font_bytes: &[u8]) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_font_features_with_tables(font_bytes)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_font_language_systems(font_bytes: &[u8]) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_font_language_systems(font_bytes)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_font_axes(font_bytes: &[u8]) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_font_axes(font_bytes).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn yjs_ensure_core_has_glyphs_map(update: &[u8]) -> Result<Vec<u8>, JsValue> {
    counterpunch_core::yjs_utils::ensure_core_update_has_glyphs_map_v1(update).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yjs_assert_complete_glyph_state(update: InBytes, document_id: &str) -> Result<(), JsValue> {
    let update = in_update(update);
    counterpunch_core::update_integrity::assert_complete_glyph_state_v1(&update, document_id)
        .map_err(err_to_js)
}

#[wasm_bindgen]
pub fn yjs_is_complete_document_state(update: InBytes, document_id: &str) -> bool {
    let update = in_update(update);
    counterpunch_core::update_integrity::is_complete_document_state_v1(&update, document_id)
}

// Plain `#[test]`s: they run on the host only, where an update is a `Vec<u8>`.
// On wasm32 it is a `Uint8Array`, and they don't compile.
#[cfg(all(test, not(target_arch = "wasm32")))]
mod ct4_yrs_ref_tests {
    use super::*;
    use yrs::{ArrayPrelim, Map, MapPrelim, TextPrelim, Transact};

    #[test]
    fn ct4_yrs_doc_release_ref_removes_forward_and_reverse_entries() {
        let handle = yrs_doc_create(Some(1234.0), false);

        let (map_id, array_id, text_id) = YRS_DOC_ARENA.with(|arena| {
            let mut borrow = arena.borrow_mut();
            let entry = borrow.get_mut(&handle).expect("doc exists");
            let root = entry.doc.get_or_insert_map("root");
            let (child_map, child_array, child_text) = {
                let mut txn = entry.doc.transact_mut();
                let m = root.insert(&mut txn, "m", MapPrelim::<yrs::Any>::new());
                let a = root.insert(&mut txn, "a", ArrayPrelim::from(Vec::<yrs::Any>::new()));
                let t = root.insert(&mut txn, "t", TextPrelim::new("hello"));
                (m, a, t)
            };
            let mid = entry.intern_map(child_map);
            let aid = entry.intern_array(child_array);
            let tid = entry.intern_text(child_text);
            assert_eq!(entry.maps.by_id.len(), 1);
            assert_eq!(entry.maps.ids.len(), 1);
            assert_eq!(entry.arrays.by_id.len(), 1);
            assert_eq!(entry.arrays.ids.len(), 1);
            assert_eq!(entry.texts.by_id.len(), 1);
            assert_eq!(entry.texts.ids.len(), 1);
            (mid, aid, tid)
        });

        assert!(yrs_doc_release_ref(handle, 0, map_id));
        assert!(yrs_doc_release_ref(handle, 1, array_id));
        assert!(yrs_doc_release_ref(handle, 2, text_id));
        // Second release and unknown kind must return false cleanly.
        assert!(!yrs_doc_release_ref(handle, 0, map_id));
        assert!(!yrs_doc_release_ref(handle, 99, map_id));

        YRS_DOC_ARENA.with(|arena| {
            let borrow = arena.borrow();
            let entry = borrow.get(&handle).expect("doc exists");
            assert!(entry.maps.by_id.is_empty(), "forward maps table must be empty");
            assert!(entry.maps.ids.is_empty(), "reverse map_ids table must be empty");
            assert!(entry.arrays.by_id.is_empty(), "forward arrays table must be empty");
            assert!(entry.arrays.ids.is_empty(), "reverse array_ids table must be empty");
            assert!(entry.texts.by_id.is_empty(), "forward texts table must be empty");
            assert!(entry.texts.ids.is_empty(), "reverse text_ids table must be empty");
        });

        assert!(yrs_doc_destroy(handle));
        // Post-destroy release must be a safe no-op returning false.
        assert!(!yrs_doc_release_ref(handle, 0, map_id));
    }

    #[test]
    fn cw43_lazy_observe_update_v1_handles_nested_txns_and_skips_outside_txn() {
        let handle = yrs_doc_create(Some(4300.0), false);
        let map_id = yrs_doc_get_map_ref(handle, "root").expect("root map");

        // Outside begin_txn: no txn_before_snap captured.
        YRS_DOC_ARENA.with(|arena| {
            let borrow = arena.borrow();
            let entry = borrow.get(&handle).expect("doc exists");
            assert!(entry.txn_before_snap.is_none());
        });
        yrs_map_set_json(handle, map_id, "outside", "1".to_string()).expect("set outside");

        // Capture pre-txn state (contains "outside" at clock 0) so replay has
        // the causal predecessor before replaying the nested-txn delta.
        let pre_txn_state = yrs_doc_encode_state_v1(handle).expect("pre_txn_state");

        // Nested begin_txn / end_txn: inner end_txn returns empty, outer returns merged update and drops snapshot.
        yrs_doc_begin_txn(handle).expect("outer begin");
        yrs_map_set_json(handle, map_id, "a", "10".to_string()).expect("set a");
        yrs_doc_begin_txn(handle).expect("inner begin");
        yrs_map_set_json(handle, map_id, "b", "20".to_string()).expect("set b");
        let inner_bytes = yrs_doc_end_txn(handle).expect("inner end");
        assert!(inner_bytes.is_empty(), "inner end_txn must defer flush to outer end_txn");
        let outer_bytes = yrs_doc_end_txn(handle).expect("outer end");
        assert!(!outer_bytes.is_empty(), "outer end_txn must return merged update bytes");

        YRS_DOC_ARENA.with(|arena| {
            let borrow = arena.borrow();
            let entry = borrow.get(&handle).expect("doc exists");
            assert!(entry.txn_before_snap.is_none(), "CW-211: txn_before_snap must be cleared when txn_depth == 0");
            assert_eq!(entry.txn_depth, 0);
        });

        // Replay pre_txn_state then outer_bytes onto a fresh doc and verify both nested keys arrived.
        let replay = yrs::Doc::new();
        {
            use yrs::updates::decoder::Decode;
            let mut txn = replay.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&pre_txn_state).expect("decode pre"));
        }
        {
            let rmap = replay.get_or_insert_map("root");
            let rtxn = replay.transact();
            assert!(rmap.get(&rtxn, "outside").is_some());
            assert!(rmap.get(&rtxn, "a").is_none());
            assert!(rmap.get(&rtxn, "b").is_none());
        }
        {
            use yrs::updates::decoder::Decode;
            let mut txn = replay.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&outer_bytes).expect("decode"));
        }
        let rmap = replay.get_or_insert_map("root");
        let rtxn = replay.transact();
        assert!(rmap.get(&rtxn, "a").is_some());
        assert!(rmap.get(&rtxn, "b").is_some());

        assert!(yrs_doc_destroy(handle));
    }

    #[test]
    fn cw51_yrs_glyph_doc_to_rust_doc_and_has_deleted_map_key() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01 00:00:00 +00:00",
            "names": {},
            "axes": [],
            "masters": [{
                "id": "M1",
                "name": {"dflt": "Regular"},
                "location": {},
                "metrics": {},
                "kerning": {},
                "guides": []
            }],
            "glyphs": [{
                "name": "A",
                "category": "Base",
                "codepoints": [65],
                "exported": true,
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": [],
                    "anchors": [],
                    "guides": []
                }]
            }]
        })
        .to_string();
        let doc_handle = doc_open_json(font_json).expect("open doc");
        let yrs_handle = yrs_doc_create(Some(5100.0), false);
        let gmap = yrs_doc_get_map_ref(yrs_handle, "glyph").expect("glyph map");

        // Empty glyph map returns Ok(false) and has_deleted_map_key is false.
        assert!(!yrs_doc_has_deleted_map_key(yrs_handle, "glyph", "name"));
        assert!(!yrs_glyph_doc_to_rust_doc(yrs_handle, doc_handle, 0).expect("empty glyph"));

        // Populate glyph Y.Map with updated width via encode_glyph_json_to_ydoc_v1.
        let mut updated = serde_json::json!({
            "name": "A",
            "category": "Base",
            "codepoints": [65],
            "exported": true,
            "layers": [{
                "id": "M1",
                "width": 675.0,
                "master": {"type": "DefaultForMaster", "master": "M1"},
                "shapes": [],
                "anchors": [],
                "guides": []
            }]
        });
        let update_bytes =
            counterpunch_core::ydoc::encode_glyph_json_to_ydoc_v1(&mut updated, 5101)
                .expect("encode glyph ydoc");
        yrs_doc_apply_update_v1(yrs_handle, update_bytes).expect("apply update");

        assert!(yrs_glyph_doc_to_rust_doc(yrs_handle, doc_handle, 0).expect("sync to rust doc"));
        let width_json =
            doc_get_path_json(doc_handle, r#"["glyphs",0,"layers",0,"width"]"#).expect("width");
        assert_eq!(width_json.parse::<f64>().unwrap(), 675.0);

        // Delete "name" key and verify yrs_doc_has_deleted_map_key detects the tombstone.
        yrs_map_delete(yrs_handle, gmap, "name").expect("delete name");
        assert!(yrs_doc_has_deleted_map_key(yrs_handle, "glyph", "name"));

        assert!(yrs_doc_destroy(yrs_handle));
        assert!(doc_close(doc_handle));
    }

    #[test]
    fn cw59_apply_update_returns_exact_did_change_for_add_delete_and_noop() {
        let src = yrs_doc_create(Some(5901.0), false);
        let dst = yrs_doc_create(Some(5902.0), false);
        let src_map = yrs_doc_get_map_ref(src, "root").expect("src map");

        // 1. Add update -> true on first apply, false on noop re-apply.
        yrs_doc_begin_txn(src).unwrap();
        yrs_map_set_json(src, src_map, "k", "42".to_string()).unwrap();
        let add_update = yrs_doc_end_txn(src).unwrap();

        assert!(yrs_doc_apply_update_v1(dst, add_update.clone()).unwrap());
        assert!(!yrs_doc_apply_update_v1(dst, add_update).unwrap());

        // 2. Pure-delete update -> true on first apply (delete set grew!), false on noop re-apply.
        yrs_doc_begin_txn(src).unwrap();
        yrs_map_delete(src, src_map, "k").unwrap();
        let del_update = yrs_doc_end_txn(src).unwrap();

        assert!(
            yrs_doc_apply_update_with_integrity(dst, del_update.clone(), "cw59-doc").unwrap(),
            "CW-59: pure-delete update must return true"
        );
        assert!(
            !yrs_doc_apply_update_with_integrity(dst, del_update, "cw59-doc").unwrap(),
            "CW-59: re-applying already-applied pure-delete update must return false"
        );

        assert!(yrs_doc_destroy(src));
        assert!(yrs_doc_destroy(dst));
    }

    #[test]
    fn cw97_yrs_drawing_to_rust_doc_error_preserves_existing_layer() {
        let doc_handle = doc_open_json(
            r#"{
                "upm": 1000,
                "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
                "glyphs": [{
                    "name": "A",
                    "category": "Base",
                    "layers": [{
                        "id": "M1",
                        "width": 600,
                        "master": {"type": "DefaultForMaster", "master": "M1"},
                        "shapes": []
                    }]
                }]
            }"#.to_string(),
        )
        .unwrap();

        let yrs_handle = yrs_doc_create(Some(9701.0), false);
        let gmap = yrs_doc_get_map_ref(yrs_handle, "glyph").unwrap();
        yrs_map_set_json(yrs_handle, gmap, "name", r#""A""#.to_string()).unwrap();
        let layers_map = yrs_map_set_new_map(yrs_handle, gmap, "layers").unwrap();
        let dmap = yrs_map_set_new_map(yrs_handle, layers_map, "M1").unwrap();
        // Deliberately write wrong `id` so validation fails!
        yrs_map_set_json(yrs_handle, dmap, "id", r#""WRONG_ID""#.to_string()).unwrap();
        yrs_map_set_json(yrs_handle, dmap, "width", "777".to_string()).unwrap();

        let err = yrs_drawing_to_rust_doc_str(yrs_handle, doc_handle, 0, "M1");
        assert!(err.is_err(), "CW-97: mismatched drawing id must return Err");

        // Existing layer width must remain 600 (NOT clobbered to Layer::default() width 0).
        let width = doc_get_f64(doc_handle, r#"["glyphs",0,"layers",0,"width"]"#).unwrap();
        assert_eq!(width, 600.0, "CW-97: existing layer must survive decode error");

        assert!(yrs_doc_destroy(yrs_handle));
        assert!(doc_close(doc_handle));
    }

    #[test]
    fn cw203_and_cw211_txn_snapshot_delta_handles_inserts_deletes_and_preexisting_deletions() {
        use yrs::updates::decoder::Decode;
        // 1. Fresh doc uses direct snapshot delta encoding.
        let h = yrs_doc_create(Some(20301.0), false);
        let root = yrs_doc_get_map_ref(h, "root").unwrap();
        yrs_doc_begin_txn(h).unwrap();
        YRS_DOC_ARENA.with(|arena| {
            let b = arena.borrow();
            let e = b.get(&h).unwrap();
            assert!(e.txn_before_snap.is_some(), "CW-211: txn_before_snap must be captured");
        });
        yrs_map_set_json(h, root, "x", "1".to_string()).unwrap();
        yrs_map_set_json(h, root, "y", "2".to_string()).unwrap();
        let u1 = yrs_doc_end_txn(h).unwrap();
        assert!(!u1.is_empty());

        // No-op txn returns empty Vec.
        yrs_doc_begin_txn(h).unwrap();
        let empty = yrs_doc_end_txn(h).unwrap();
        assert!(empty.is_empty(), "CW-211: no-op txn must return empty update");

        // 2. Delete inside txn captures ONLY the new deletion.
        yrs_doc_begin_txn(h).unwrap();
        yrs_map_delete(h, root, "x").unwrap();
        let u2 = yrs_doc_end_txn(h).unwrap();
        assert!(!u2.is_empty());

        // 3. Subsequent insert-only txn on a doc with preexisting deletions must NOT
        // re-emit the old deletion of "x" in its delete set!
        yrs_doc_begin_txn(h).unwrap();
        yrs_map_set_json(h, root, "z", "3".to_string()).unwrap();
        let u3 = yrs_doc_end_txn(h).unwrap();
        assert!(!u3.is_empty());
        let u3_info = counterpunch_core::yjs_utils::inspect_update_v1(&u3).unwrap();
        assert!(
            u3_info.delete_ranges.is_empty(),
            "CW-211: insert-only txn on doc with preexisting deletions must have empty delete_ranges, got {:?}",
            u3_info.delete_ranges
        );

        // Replay u1 -> u2 -> u3 on a fresh receiver and verify exact final state!
        let receiver = yrs::Doc::new();
        for upd in [&u1, &u2, &u3] {
            let mut txn = receiver.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(upd).unwrap());
        }
        let rmap = receiver.get_or_insert_map("root");
        let rtxn = receiver.transact();
        assert!(rmap.get(&rtxn, "x").is_none());
        assert!(rmap.get(&rtxn, "y").is_some());
        assert!(rmap.get(&rtxn, "z").is_some());

        assert!(yrs_doc_destroy(h));
    }

    #[test]
    fn cw229_yrs_fs_backing_dedups_non_compile_keys_and_serves_transparently() {
        let initial_font = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": []
                }]
            }]
        });
        let doc_handle = doc_open_json(initial_font.to_string()).unwrap();

        let yrs_handle = yrs_doc_create(None, false);
        with_yrs_doc_str(yrs_handle, |ydoc| {
            let gmap = ydoc.get_or_insert_map("glyph");
            let mut txn = ydoc.transact_mut();
            gmap.insert(&mut txn, "name", "a");
            gmap.insert(&mut txn, "category", "Base");
            gmap.insert(&mut txn, "exported", true);
            let gfs = gmap.insert(&mut txn, "format_specific", yrs::MapPrelim::<yrs::Any>::new());
            gfs.insert(&mut txn, "metric_left", "=n");
            // > YRS_FS_BACKING_MIN_KEYS (32) keys triggers offloading on glyph `format_specific`.
            for i in 0..=counterpunch_core::ydoc_read::YRS_FS_BACKING_MIN_KEYS {
                gfs.insert(&mut txn, format!("fuzzParted.g{i}"), format!("gval-{i}"));
            }
            gfs.insert(&mut txn, "fuzzParted.big", "huge-glyph-payload");
            let layers = gmap.insert(&mut txn, "layers", yrs::MapPrelim::<yrs::Any>::new());
            let _order = gmap.insert(
                &mut txn,
                "layerOrder",
                yrs::ArrayPrelim::from(vec!["M1"]),
            );
            let lmap = layers.insert(&mut txn, "M1", yrs::MapPrelim::<yrs::Any>::new());
            lmap.insert(&mut txn, "id", "M1");
            lmap.insert(&mut txn, "width", 500.0);
            let mref = lmap.insert(&mut txn, "master", yrs::MapPrelim::<yrs::Any>::new());
            mref.insert(&mut txn, "type", "DefaultForMaster");
            mref.insert(&mut txn, "master", "M1");
            let lfs = lmap.insert(&mut txn, "format_specific", yrs::MapPrelim::<yrs::Any>::new());
            lfs.insert(&mut txn, "com.schriftgestalt.Glyphs.metricLeft", "=+10");
            for i in 0..=counterpunch_core::ydoc_read::YRS_FS_BACKING_MIN_KEYS {
                lfs.insert(&mut txn, format!("fuzzParted.l{i}"), format!("lval-{i}"));
            }
            lfs.insert(&mut txn, "fuzzParted.layerBlob", "huge-layer-payload");
            lfs.insert(&mut txn, "fuzzParted.sibling", "keep-me");
            Ok(())
        })
        .unwrap();

        assert!(yrs_glyph_doc_to_rust_doc(yrs_handle, doc_handle, 0).unwrap());

        // (a) DOC_STORE must NOT hold non-compile keys, only compile-relevant keys.
        with_doc(doc_handle, |doc| {
            let counterpunch_core::doc_store::GlyphSlot::Typed(t) = &doc.glyphs[0] else {
                panic!("expected Typed glyph");
            };
            assert!(t.glyph.format_specific.contains_key("metric_left"));
            assert!(!t.glyph.format_specific.contains_key("fuzzParted.big"));
            assert!(t.glyph.layers[0]
                .format_specific
                .contains_key("com.schriftgestalt.Glyphs.metricLeft"));
            assert!(!t.glyph.layers[0]
                .format_specific
                .contains_key("fuzzParted.layerBlob"));
        })
        .unwrap();

        // (b) Transparent reads see both compile and non-compile keys.
        let p_gkey = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("fuzzParted.big".into()),
        ];
        assert!(doc_has_path_inner(doc_handle, &p_gkey));
        assert_eq!(
            doc_get_path_json_str(doc_handle, &p_gkey).unwrap(),
            "\"huge-glyph-payload\""
        );
        let p_lmap = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
        ];
        let lkeys = doc_object_keys_vec(doc_handle, &p_lmap).unwrap();
        assert!(lkeys.contains(&"com.schriftgestalt.Glyphs.metricLeft".to_string()));
        assert!(lkeys.contains(&"fuzzParted.layerBlob".to_string()));
        assert!(lkeys.contains(&"fuzzParted.sibling".to_string()));
        let lfs_json: serde_json::Value =
            serde_json::from_str(&doc_get_path_json_str(doc_handle, &p_lmap).unwrap()).unwrap();
        assert_eq!(lfs_json["fuzzParted.layerBlob"], "huge-layer-payload");
        assert_eq!(lfs_json["com.schriftgestalt.Glyphs.metricLeft"], "=+10");

        // (c) Local mutation/delete materializes sibling keys and reflects edits cleanly.
        let p_lkey = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("fuzzParted.layerBlob".into()),
        ];
        prepare_yrs_fs_backing_for_mutation(doc_handle, &p_lkey, true);
        assert!(with_doc_mut(doc_handle, |doc| doc.delete_path(&p_lkey)).unwrap());
        assert!(!doc_has_path_inner(doc_handle, &p_lkey));
        let p_sibling = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("fuzzParted.sibling".into()),
        ];
        assert_eq!(
            doc_get_path_json_str(doc_handle, &p_sibling).unwrap(),
            "\"keep-me\""
        );

        // Cleanup on destroy/close leaves no dangling entries.
        assert!(yrs_doc_destroy(yrs_handle));
        assert!(!doc_has_any_yrs_fs_backing(doc_handle));
        assert!(doc_close(doc_handle));
    }

    #[test]
    fn cw229_dotted_glyph_and_key_value_kind_and_get_str_match_rust_doc_proxy() {
        let initial_font = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "fuzz.parted",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": []
                }]
            }]
        });
        let doc_handle = doc_open_json(initial_font.to_string()).unwrap();

        let yrs_handle = yrs_doc_create(None, false);
        with_yrs_doc_str(yrs_handle, |ydoc| {
            let gmap = ydoc.get_or_insert_map("glyph");
            let mut txn = ydoc.transact_mut();
            gmap.insert(&mut txn, "name", "fuzz.parted");
            gmap.insert(&mut txn, "category", "Base");
            gmap.insert(&mut txn, "exported", true);
            let layers = gmap.insert(&mut txn, "layers", yrs::MapPrelim::<yrs::Any>::new());
            let _order = gmap.insert(&mut txn, "layerOrder", yrs::ArrayPrelim::from(vec!["M1"]));
            let lmap = layers.insert(&mut txn, "M1", yrs::MapPrelim::<yrs::Any>::new());
            lmap.insert(&mut txn, "id", "M1");
            lmap.insert(&mut txn, "width", 500.0);
            let mref = lmap.insert(&mut txn, "master", yrs::MapPrelim::<yrs::Any>::new());
            mref.insert(&mut txn, "type", "DefaultForMaster");
            mref.insert(&mut txn, "master", "M1");
            let lfs = lmap.insert(&mut txn, "format_specific", yrs::MapPrelim::<yrs::Any>::new());
            // > 32 keys triggers offloading to `YRS_FS_BACKING`.
            for i in 0..=counterpunch_core::ydoc_read::YRS_FS_BACKING_MIN_KEYS {
                lfs.insert(
                    &mut txn,
                    format!("com.counterpunch.fuzzParted.{i}"),
                    format!("payload-{i}"),
                );
            }
            lfs.insert(&mut txn, "com.counterpunch.fuzzParted.num", 42.0);
            lfs.insert(&mut txn, "com.counterpunch.fuzzParted.boolTrue", true);
            lfs.insert(&mut txn, "com.counterpunch.fuzzParted.boolFalse", false);
            Ok(())
        })
        .unwrap();

        assert!(yrs_glyph_doc_to_rust_doc(yrs_handle, doc_handle, 0).unwrap());

        let p_fs = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
        ];
        // Backed format_specific map must report kind 7 (object).
        assert_eq!(doc_value_kind_inner(doc_handle, &p_fs), 7);
        assert!(doc_has_path_inner(doc_handle, &p_fs));
        let keys = doc_object_keys_vec(doc_handle, &p_fs).unwrap();
        assert!(keys.contains(&"com.counterpunch.fuzzParted.0".to_string()));

        let p_str = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("com.counterpunch.fuzzParted.0".into()),
        ];
        // Kind 5 = string, matching `rust-doc-store.ts::readRustDocValue`.
        assert_eq!(doc_value_kind_inner(doc_handle, &p_str), 5);
        assert_eq!(
            doc_get_str_inner(doc_handle, &p_str).as_deref(),
            Some("payload-0")
        );
        assert_eq!(
            doc_get_path_json_str(doc_handle, &p_str).unwrap(),
            "\"payload-0\""
        );
        assert!(doc_has_path_inner(doc_handle, &p_str));

        // Verify bool/number kind codes match `rust-doc-store.ts` (2=false, 3=true, 4=number).
        let p_num = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("com.counterpunch.fuzzParted.num".into()),
        ];
        let p_true = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("com.counterpunch.fuzzParted.boolTrue".into()),
        ];
        let p_false = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("com.counterpunch.fuzzParted.boolFalse".into()),
        ];
        assert_eq!(doc_value_kind_inner(doc_handle, &p_false), 2);
        assert_eq!(doc_value_kind_inner(doc_handle, &p_true), 3);
        assert_eq!(doc_value_kind_inner(doc_handle, &p_num), 4);

        // CW-229: Pushing & splicing OTHER glyphs in `["glyphs"]` must preserve
        // `YRS_FS_BACKING` for `"fuzz.parted"`.
        let other_glyph = serde_json::json!({
            "name": "fuzz.renamed",
            "category": "Base",
            "exported": true,
            "layers": []
        });
        assert_eq!(
            doc_array_push_json(doc_handle, "[\"glyphs\"]", other_glyph.to_string()).unwrap(),
            2
        );
        assert_eq!(
            doc_get_str_inner(doc_handle, &p_str).as_deref(),
            Some("payload-0")
        );
        assert!(yrs_fs_backing_entry(doc_handle, "fuzz.parted").is_some());

        // Splice out index 1 (`fuzz.renamed`): `fuzz.parted` at index 0 stays backed.
        let _ = doc_array_splice_json(doc_handle, "[\"glyphs\"]", 1, 1, "[]".to_string()).unwrap();
        assert!(yrs_fs_backing_entry(doc_handle, "fuzz.parted").is_some());
        assert_eq!(
            doc_get_str_inner(doc_handle, &p_str).as_deref(),
            Some("payload-0")
        );

        // CW-229: Destroying `yrs_handle` (dormant shard parking) while `fuzz.parted`
        // still lives in `DOC_STORE` must materialize non-compile keys so reads still work.
        assert!(yrs_doc_destroy(yrs_handle));
        assert!(!doc_has_any_yrs_fs_backing(doc_handle));
        assert_eq!(doc_value_kind_inner(doc_handle, &p_str), 5);
        assert_eq!(
            doc_get_str_inner(doc_handle, &p_str).as_deref(),
            Some("payload-0")
        );
        assert!(doc_close(doc_handle));
    }

    #[test]
    fn cw229d_small_format_specific_retained_directly_in_doc_store_for_lossless_worker_export() {
        let initial_font = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": []
                }]
            }]
        });
        let doc_handle = doc_open_json(initial_font.to_string()).unwrap();

        let yrs_handle = yrs_doc_create(None, false);
        with_yrs_doc_str(yrs_handle, |ydoc| {
            let gmap = ydoc.get_or_insert_map("glyph");
            let mut txn = ydoc.transact_mut();
            gmap.insert(&mut txn, "name", "a");
            gmap.insert(&mut txn, "category", "Base");
            gmap.insert(&mut txn, "exported", true);
            let gfs = gmap.insert(&mut txn, "format_specific", yrs::MapPrelim::<yrs::Any>::new());
            gfs.insert(&mut txn, "com.counterpunch.cw138-glyph", "glyph-meta");
            let layers = gmap.insert(&mut txn, "layers", yrs::MapPrelim::<yrs::Any>::new());
            let _order = gmap.insert(&mut txn, "layerOrder", yrs::ArrayPrelim::from(vec!["M1"]));
            let lmap = layers.insert(&mut txn, "M1", yrs::MapPrelim::<yrs::Any>::new());
            lmap.insert(&mut txn, "id", "M1");
            lmap.insert(&mut txn, "width", 500.0);
            let mref = lmap.insert(&mut txn, "master", yrs::MapPrelim::<yrs::Any>::new());
            mref.insert(&mut txn, "type", "DefaultForMaster");
            mref.insert(&mut txn, "master", "M1");
            let lfs = lmap.insert(&mut txn, "format_specific", yrs::MapPrelim::<yrs::Any>::new());
            lfs.insert(&mut txn, "com.counterpunch.cw138-layer", "layer-meta");
            Ok(())
        })
        .unwrap();

        assert!(yrs_glyph_doc_to_rust_doc(yrs_handle, doc_handle, 0).unwrap());

        // <= 32 keys must NOT offload to YRS_FS_BACKING and MUST remain directly in DOC_STORE.
        assert!(!doc_has_any_yrs_fs_backing(doc_handle));
        with_doc(doc_handle, |doc| {
            let counterpunch_core::doc_store::GlyphSlot::Typed(t) = &doc.glyphs[0] else {
                panic!("expected Typed glyph");
            };
            assert_eq!(
                t.glyph
                    .format_specific
                    .get("com.counterpunch.cw138-glyph")
                    .and_then(serde_json::Value::as_str),
                Some("glyph-meta")
            );
            assert_eq!(
                t.glyph.layers[0]
                    .format_specific
                    .get("com.counterpunch.cw138-layer")
                    .and_then(serde_json::Value::as_str),
                Some("layer-meta")
            );
        })
        .unwrap();

        assert!(yrs_doc_destroy(yrs_handle));
        assert!(doc_close(doc_handle));
    }

    #[test]
    fn cw232_233_234_237_backing_layers_materialize_and_destroy_without_materialize() {
        let make_doc_and_yrs = || {
            let initial_font = serde_json::json!({
                "upm": 1000,
                "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
                "glyphs": [{
                    "name": "fuzz.parted",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "M1",
                        "width": 500.0,
                        "master": {"type": "DefaultForMaster", "master": "M1"},
                        "shapes": []
                    }]
                }]
            });
            let doc_handle = doc_open_json(initial_font.to_string()).unwrap();
            let yrs_handle = yrs_doc_create(None, false);
            with_yrs_doc_str(yrs_handle, |ydoc| {
                let gmap = ydoc.get_or_insert_map("glyph");
                let mut txn = ydoc.transact_mut();
                gmap.insert(&mut txn, "name", "fuzz.parted");
                gmap.insert(&mut txn, "category", "Base");
                gmap.insert(&mut txn, "exported", true);
                let layers = gmap.insert(&mut txn, "layers", yrs::MapPrelim::<yrs::Any>::new());
                let _order = gmap.insert(&mut txn, "layerOrder", yrs::ArrayPrelim::from(vec!["M1"]));
                let lmap = layers.insert(&mut txn, "M1", yrs::MapPrelim::<yrs::Any>::new());
                lmap.insert(&mut txn, "id", "M1");
                lmap.insert(&mut txn, "width", 500.0);
                let mref = lmap.insert(&mut txn, "master", yrs::MapPrelim::<yrs::Any>::new());
                mref.insert(&mut txn, "type", "DefaultForMaster");
                mref.insert(&mut txn, "master", "M1");
                let lfs = lmap.insert(&mut txn, "format_specific", yrs::MapPrelim::<yrs::Any>::new());
                for i in 0..=counterpunch_core::ydoc_read::YRS_FS_BACKING_MIN_KEYS {
                    lfs.insert(&mut txn, format!("fuzz.{i}"), format!("v-{i}"));
                }
                Ok(())
            })
            .unwrap();
            assert!(yrs_glyph_doc_to_rust_doc(yrs_handle, doc_handle, 0).unwrap());
            (doc_handle, yrs_handle)
        };

        // CW-234: `["glyphs"]` and `["glyphs", 0, "layers"]` include backed format_specific.
        let (doc_h, yrs_h) = make_doc_and_yrs();
        assert!(doc_has_yrs_fs_backing(doc_h));
        let glyphs_val: serde_json::Value = serde_json::from_str(
            &doc_get_path_json_str(doc_h, &[PathSeg::Key("glyphs".into())]).unwrap(),
        )
        .unwrap();
        assert_eq!(glyphs_val[0]["layers"][0]["format_specific"]["fuzz.0"], "v-0");
        let layers_val: serde_json::Value = serde_json::from_str(
            &doc_get_path_json_str(
                doc_h,
                &[
                    PathSeg::Key("glyphs".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("layers".into()),
                ],
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(layers_val[0]["format_specific"]["fuzz.0"], "v-0");

        // CW-232: Pushing a new layer to `["glyphs", 0, "layers"]` materializes M1 first.
        let new_layer = serde_json::json!({
            "id": "M2",
            "width": 600.0,
            "master": {"type": "DefaultForMaster", "master": "M1"},
            "shapes": []
        });
        assert_eq!(
            doc_array_push_json(doc_h, "[\"glyphs\",0,\"layers\"]", new_layer.to_string()).unwrap(),
            2
        );
        assert!(!doc_has_yrs_fs_backing(doc_h));
        let p_k0 = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("fuzz.0".into()),
        ];
        assert_eq!(doc_get_str_inner(doc_h, &p_k0).as_deref(), Some("v-0"));
        assert!(yrs_doc_destroy(yrs_h));
        assert!(doc_close(doc_h));

        // CW-233: `doc_materialize_yrs_fs_backing` materializes and clears backing.
        let (doc_h2, yrs_h2) = make_doc_and_yrs();
        assert!(doc_has_yrs_fs_backing(doc_h2));
        assert!(doc_materialize_yrs_fs_backing(doc_h2));
        assert!(!doc_has_yrs_fs_backing(doc_h2));
        assert_eq!(doc_get_str_inner(doc_h2, &p_k0).as_deref(), Some("v-0"));
        assert!(yrs_doc_destroy_without_materialize(yrs_h2));
        assert!(doc_close(doc_h2));

        // CW-237: `yrs_doc_destroy_without_materialize` drops backing without writing to DOC_STORE.
        let (doc_h3, yrs_h3) = make_doc_and_yrs();
        assert!(yrs_doc_destroy_without_materialize(yrs_h3));
        assert!(!doc_has_yrs_fs_backing(doc_h3));
        assert!(doc_get_str_inner(doc_h3, &p_k0).is_none());
        assert!(doc_close(doc_h3));
    }

    #[test]
    fn cw243_245_248_destroy_republishes_shared_reorder_and_rename_evict_and_stream_to_json() {
        let prev_unified = SHARED_MEMORY_UNIFIED_MODE.swap(true, Ordering::Relaxed);
        let prev_shared = SHARED_ACTIVE_FONT.swap(None);

        let make_two_glyph_doc = || {
            let font_json = serde_json::json!({
                "upm": 1000,
                "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
                "glyphs": [
                    {
                        "name": "a",
                        "category": "Base",
                        "exported": true,
                        "layers": [{
                            "id": "M1",
                            "width": 500.0,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": []
                        }]
                    },
                    {
                        "name": "b",
                        "category": "Base",
                        "exported": true,
                        "layers": [{
                            "id": "M1",
                            "width": 600.0,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": []
                        }]
                    }
                ]
            });
            let doc_handle = doc_open_json(font_json.to_string()).expect("open doc");
            let yrs_handle = yrs_doc_create(Some(999.0), false);
            with_yrs_doc_str(yrs_handle, |ydoc| {
                let gmap = ydoc.get_or_insert_map("glyph");
                let mut txn = ydoc.transact_mut();
                gmap.insert(&mut txn, "name", "a");
                gmap.insert(&mut txn, "category", "Base");
                gmap.insert(&mut txn, "exported", true);
                let layers_map = gmap.insert(&mut txn, "layers", yrs::MapPrelim::<yrs::Any>::new());
                let _order = gmap.insert(&mut txn, "layerOrder", yrs::ArrayPrelim::from(vec!["M1"]));
                let m1_map = layers_map.insert(&mut txn, "M1", yrs::MapPrelim::<yrs::Any>::new());
                m1_map.insert(&mut txn, "id", "M1");
                m1_map.insert(&mut txn, "width", 500.0);
                let mref = m1_map.insert(&mut txn, "master", yrs::MapPrelim::<yrs::Any>::new());
                mref.insert(&mut txn, "type", "DefaultForMaster");
                mref.insert(&mut txn, "master", "M1");
                let fs_map = m1_map.insert(
                    &mut txn,
                    "format_specific",
                    yrs::MapPrelim::<yrs::Any>::new(),
                );
                for i in 0..=counterpunch_core::ydoc_read::YRS_FS_BACKING_MIN_KEYS {
                    fs_map.insert(&mut txn, format!("fuzz.{i}"), format!("v-{i}"));
                }
                Ok(())
            })
            .unwrap();
            assert!(yrs_glyph_doc_to_rust_doc(yrs_handle, doc_handle, 0).unwrap());
            (doc_handle, yrs_handle)
        };

        // CW-248 + CW-243: Streaming `doc_to_json_str` merges backed glyph without full DOM parse,
        // and `yrs_doc_destroy` republishes the materialized glyph into `SHARED_ACTIVE_FONT`.
        let (doc_h, yrs_h) = make_two_glyph_doc();
        let streamed: serde_json::Value =
            serde_json::from_str(&doc_to_json_str(doc_h).unwrap()).unwrap();
        assert_eq!(streamed["glyphs"][0]["layers"][0]["format_specific"]["fuzz.0"], "v-0");
        assert_eq!(streamed["glyphs"][1]["name"], "b");

        let shared_arc = with_doc_mut(doc_h, |doc| doc.to_shared_active_font_arc().unwrap())
            .expect("shared arc");
        SHARED_ACTIVE_FONT.store(Some(shared_arc));
        assert!(yrs_doc_destroy(yrs_h));
        let updated_shared = SHARED_ACTIVE_FONT.load_full().expect("shared present");
        assert_eq!(
            updated_shared.glyphs[0].layers[0]
                .format_specific
                .get("fuzz.0")
                .and_then(|v| v.as_str()),
            Some("v-0"),
            "CW-243: yrs_doc_destroy must republish materialized Arc<Glyph> into SHARED_ACTIVE_FONT"
        );
        assert!(doc_close(doc_h));

        // CW-245(a): `doc_reorder_glyphs` dropping glyph `a` removes its `YRS_FS_BACKING` entry.
        let (doc_h2, yrs_h2) = make_two_glyph_doc();
        assert!(doc_has_yrs_fs_backing(doc_h2));
        assert_eq!(doc_reorder_glyphs(doc_h2, &[1]), 2);
        assert!(
            !doc_has_yrs_fs_backing(doc_h2),
            "CW-245(a): dropping a backed glyph in doc_reorder_glyphs must clear its backing"
        );
        assert!(yrs_doc_destroy_without_materialize(yrs_h2));
        assert!(doc_close(doc_h2));

        // CW-245(b): Renaming glyph `b` -> `a` evicts any stale backing entry under `"a"`.
        let (doc_h3, yrs_h3) = make_two_glyph_doc();
        assert!(doc_has_yrs_fs_backing(doc_h3));
        assert!(
            doc_set_path_json(doc_h3, r#"["glyphs",1,"name"]"#, r#""a""#.to_string()).unwrap()
        );
        assert!(
            !doc_has_yrs_fs_backing(doc_h3),
            "CW-245(b): renaming a glyph onto a backed name must evict stale backing"
        );
        assert!(yrs_doc_destroy_without_materialize(yrs_h3));
        assert!(doc_close(doc_h3));

        SHARED_ACTIVE_FONT.store(prev_shared);
        SHARED_MEMORY_UNIFIED_MODE.store(prev_unified, Ordering::Relaxed);
    }

    #[test]
    fn cw254_cascade_entry_points_guard_non_finite_neg_zero_and_oob() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": [{
                        "nodes": [{"x": 10.0, "y": 20.0, "nodetype": "Line", "smooth": false}],
                        "closed": true
                    }],
                    "anchors": [{"name": "top", "x": 30.0, "y": 40.0}]
                }]
            }]
        });
        let h = doc_open_json(font_json.to_string()).expect("open");
        let rev0 = doc_revision(h);
        // Non-finite and OOB must be no-ops (no revision bump).
        assert_eq!(doc_set_width_and_cascade(h, 0, 0, f64::NAN, 0).unwrap(), "[]");
        assert_eq!(doc_set_width_and_cascade(h, 0, 0, f64::MAX, 0).unwrap(), "[]");
        assert_eq!(doc_set_lsb_and_cascade(h, 0, 0, f64::INFINITY, 0).unwrap(), "[]");
        assert_eq!(doc_set_rsb_and_cascade(h, 0, 0, f64::NEG_INFINITY, 0).unwrap(), "[]");
        assert_eq!(doc_move_anchor_and_cascade(h, 0, 0, 99, 10.0, 20.0, 0).unwrap(), "[]");
        assert_eq!(doc_move_anchor_and_cascade(h, 0, 0, 0, f64::NAN, 20.0, 0).unwrap(), "[]");
        assert_eq!(doc_move_node_and_cascade(h, 0, 0, 99, 0, 10.0, 20.0, 0).unwrap(), "[]");
        assert_eq!(doc_move_node_and_cascade(h, 0, 0, 0, 99, 10.0, 20.0, 0).unwrap(), "[]");
        assert_eq!(doc_move_node_and_cascade(h, 0, 0, 0, 0, 10.0, f64::NAN, 0).unwrap(), "[]");
        assert_eq!(doc_revision(h), rev0);

        // -0.0 must canonicalize to +0.0.
        let _ = doc_set_width_and_cascade(h, 0, 0, -0.0, 0).unwrap();
        let _ = doc_move_anchor_and_cascade(h, 0, 0, 0, -0.0, -0.0, 0).unwrap();
        let _ = doc_move_node_and_cascade(h, 0, 0, 0, 0, -0.0, -0.0, 0).unwrap();
        with_doc(h, |doc| {
            let g = doc.glyphs[0].as_typed_arc().unwrap();
            assert!(g.layers[0].width.is_sign_positive());
            assert!(g.layers[0].anchors[0].x.is_sign_positive());
            assert!(g.layers[0].anchors[0].y.is_sign_positive());
            if let babelfont::Shape::Path(ref p) = g.layers[0].shapes[0] {
                assert!(p.nodes[0].x.is_sign_positive());
                assert!(p.nodes[0].y.is_sign_positive());
            } else {
                panic!("expected path");
            }
        })
        .unwrap();
        assert!(doc_close(h));
    }

    #[test]
    fn cw255_doc_array_splice_json_materializes_removed_backed_glyphs() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": []
                }]
            }]
        });
        let doc_h = doc_open_json(font_json.to_string()).unwrap();
        let yrs_h = yrs_doc_create(Some(255.0), false);
        with_yrs_doc_str(yrs_h, |ydoc| {
            let gmap = ydoc.get_or_insert_map("glyph");
            let mut txn = ydoc.transact_mut();
            gmap.insert(&mut txn, "name", "a");
            gmap.insert(&mut txn, "category", "Base");
            gmap.insert(&mut txn, "exported", true);
            let layers = gmap.insert(&mut txn, "layers", yrs::MapPrelim::<yrs::Any>::new());
            let _order = gmap.insert(&mut txn, "layerOrder", yrs::ArrayPrelim::from(vec!["M1"]));
            let lmap = layers.insert(&mut txn, "M1", yrs::MapPrelim::<yrs::Any>::new());
            lmap.insert(&mut txn, "id", "M1");
            lmap.insert(&mut txn, "width", 500.0);
            let mref = lmap.insert(&mut txn, "master", yrs::MapPrelim::<yrs::Any>::new());
            mref.insert(&mut txn, "type", "DefaultForMaster");
            mref.insert(&mut txn, "master", "M1");
            let lfs = lmap.insert(&mut txn, "format_specific", yrs::MapPrelim::<yrs::Any>::new());
            for i in 0..=counterpunch_core::ydoc_read::YRS_FS_BACKING_MIN_KEYS {
                lfs.insert(&mut txn, format!("fuzz.{i}"), format!("v-{i}"));
            }
            Ok(())
        })
        .unwrap();
        assert!(yrs_glyph_doc_to_rust_doc(yrs_h, doc_h, 0).unwrap());
        assert!(doc_has_yrs_fs_backing(doc_h));

        let removed_json =
            doc_array_splice_json(doc_h, r#"["glyphs"]"#, 0, 1, "[]".to_string()).unwrap();
        let removed: serde_json::Value = serde_json::from_str(&removed_json).unwrap();
        assert_eq!(
            removed[0]["layers"][0]["format_specific"]["fuzz.0"], "v-0",
            "CW-255: removed glyph returned by doc_array_splice_json must retain offloaded format_specific"
        );
        assert!(!doc_has_yrs_fs_backing(doc_h));
        assert!(yrs_doc_destroy_without_materialize(yrs_h));
        assert!(doc_close(doc_h));
    }

    #[test]
    fn cw266_and_cw268_layer_id_detach_and_i64_max_boundary() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [
                    {
                        "id": "M1",
                        "width": 500.0,
                        "master": {"type": "DefaultForMaster", "master": "M1"},
                        "shapes": []
                    },
                    {
                        "id": "M2",
                        "width": 600.0,
                        "master": {"type": "DefaultForMaster", "master": "M1"},
                        "shapes": []
                    }
                ]
            }]
        });
        let doc_h = doc_open_json(font_json.to_string()).unwrap();
        // CW-268: `2^63` (`i64::MAX as f64`) must NOT saturate to `i64::MAX` (9223372036854775807).
        let two_pow_63 = i64::MAX as f64; // 9223372036854775808.0
        assert!(doc_set_f64(doc_h, r#"["customNum"]"#, two_pow_63).unwrap());
        let raw_num = doc_get_path_json(doc_h, r#"["customNum"]"#).unwrap();
        assert_ne!(raw_num, "9223372036854775807", "CW-268: 2^63 must not saturate to i64::MAX");

        // CW-266: Renaming layer[1].id to "M1" detaches any backing keyed under "M1".
        let yrs_h = yrs_doc_create(Some(266.0), false);
        with_yrs_doc_str(yrs_h, |ydoc| {
            let gmap = ydoc.get_or_insert_map("glyph");
            let mut txn = ydoc.transact_mut();
            gmap.insert(&mut txn, "name", "a");
            gmap.insert(&mut txn, "category", "Base");
            gmap.insert(&mut txn, "exported", true);
            let layers = gmap.insert(&mut txn, "layers", yrs::MapPrelim::<yrs::Any>::new());
            let _order =
                gmap.insert(&mut txn, "layerOrder", yrs::ArrayPrelim::from(vec!["M1", "M2"]));
            let lmap = layers.insert(&mut txn, "M1", yrs::MapPrelim::<yrs::Any>::new());
            lmap.insert(&mut txn, "id", "M1");
            lmap.insert(&mut txn, "width", 500.0);
            let mref = lmap.insert(&mut txn, "master", yrs::MapPrelim::<yrs::Any>::new());
            mref.insert(&mut txn, "type", "DefaultForMaster");
            mref.insert(&mut txn, "master", "M1");
            let lfs = lmap.insert(&mut txn, "format_specific", yrs::MapPrelim::<yrs::Any>::new());
            for i in 0..=counterpunch_core::ydoc_read::YRS_FS_BACKING_MIN_KEYS {
                lfs.insert(&mut txn, format!("fuzz.{i}"), format!("v-{i}"));
            }
            let l2 = layers.insert(&mut txn, "M2", yrs::MapPrelim::<yrs::Any>::new());
            l2.insert(&mut txn, "id", "M2");
            l2.insert(&mut txn, "width", 600.0);
            let mref2 = l2.insert(&mut txn, "master", yrs::MapPrelim::<yrs::Any>::new());
            mref2.insert(&mut txn, "type", "DefaultForMaster");
            mref2.insert(&mut txn, "master", "M1");
            Ok(())
        })
        .unwrap();
        assert!(yrs_glyph_doc_to_rust_doc(yrs_h, doc_h, 0).unwrap());
        assert!(doc_has_yrs_fs_backing(doc_h));
        assert!(
            doc_set_path_json(doc_h, r#"["glyphs",0,"layers",1,"id"]"#, r#""M1""#.to_string())
                .unwrap()
        );
        assert!(
            !doc_has_yrs_fs_backing(doc_h),
            "CW-266: renaming a layer id onto a backed id must detach that id's backing"
        );
        assert!(yrs_doc_destroy_without_materialize(yrs_h));
        assert!(doc_close(doc_h));
    }

    #[test]
    fn ct135_publish_shared_active_font_delta_falls_back_on_rename_or_delete() {
        let prev_shared = SHARED_ACTIVE_FONT.swap(None);
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {
                    "name": "a",
                    "category": "Base",
                    "exported": true,
                    "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]
                },
                {
                    "name": "b",
                    "category": "Base",
                    "exported": true,
                    "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]
                }
            ]
        });
        let doc_h = doc_open_json(font_json.to_string()).unwrap();
        doc_publish_shared_active_font(doc_h, false).unwrap();
        assert_eq!(SHARED_ACTIVE_FONT.load().as_ref().unwrap().glyphs.len(), 2);

        // Rename "b" -> "b_new" and call delta publish with `!merge_into_existing`:
        // `prev_len (2) + newly_added_count (1) != doc_len (2)` must trigger full publish
        // so ghost glyph "b" is removed from `SHARED_ACTIVE_FONT`.
        assert!(
            doc_set_path_json(doc_h, r#"["glyphs",1,"name"]"#, r#""b_new""#.to_string()).unwrap()
        );
        doc_publish_shared_active_font_delta(doc_h, r#"["b_new"]"#, false).unwrap();
        let after = SHARED_ACTIVE_FONT.load_full().unwrap();
        assert_eq!(after.glyphs.len(), 2);
        assert!(after.get_glyph("b").is_none(), "CT-135: renamed ghost glyph must not remain");
        assert!(after.get_glyph("b_new").is_some());

        assert!(doc_close(doc_h));
        SHARED_ACTIVE_FONT.store(prev_shared);
    }

    #[test]
    fn pm298_wasm_doc_diff_changed_glyph_names_serializes_expected_json() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {"name": "a", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "b", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ]
        });
        let h1 = doc_open_json(font_json.to_string()).unwrap();
        let h2 = doc_copy(h1).unwrap();
        assert_eq!(doc_diff_changed_glyph_names(h1, h2).unwrap(), "[]");
        assert!(
            doc_set_path_json(h2, r#"["glyphs",1,"layers",0,"width"]"#, "550".to_string()).unwrap()
        );
        let parsed: serde_json::Value =
            serde_json::from_str(&doc_diff_changed_glyph_names(h1, h2).unwrap()).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!([{"name": "b", "beforeIndex": 1, "afterIndex": 1}])
        );
        assert!(doc_close(h1));
        assert!(doc_close(h2));
    }

    #[test]
    fn cw282_publish_shared_active_font_delta_falls_back_on_header_revision_drift() {
        let prev_shared = SHARED_ACTIVE_FONT.swap(None);
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {"name": "a", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ],
            "format_specific": {}
        });
        let doc_h = doc_open_json(font_json.to_string()).unwrap();
        doc_publish_shared_active_font(doc_h, false).unwrap();
        let before_header_rev = SHARED_ACTIVE_FONT.load().as_ref().unwrap().header_revision;

        // Mutate top-level format_specific (bumps doc.header_revision) WITHOUT calling full publish,
        // then call delta publish for glyph "a": CW-282 must detect header_revision drift and fall
        // back to full publish so SHARED_ACTIVE_FONT.header receives the new format_specific.
        assert!(
            doc_set_path_json(
                doc_h,
                r#"["format_specific"]"#,
                r#"{"com.counterpunch.inktraps":{"enabled":true,"angleThreshold":110,"depth":35,"endCapWidth":16}}"#.to_string(),
            )
            .unwrap()
        );
        doc_publish_shared_active_font_delta(doc_h, r#"["a"]"#, false).unwrap();
        let after = SHARED_ACTIVE_FONT.load_full().unwrap();
        assert!(
            after.header_revision > before_header_rev,
            "CW-282: header_revision must advance after delta fallback"
        );
        assert!(
            after
                .header
                .format_specific
                .contains_key(counterpunch_core::inktrap::INKTRAP_FORMAT_SPECIFIC_KEY),
            "CW-282: SHARED_ACTIVE_FONT.header must receive updated format_specific"
        );

        assert!(doc_close(doc_h));
        SHARED_ACTIVE_FONT.store(prev_shared);
    }

    #[test]
    fn cw284_reentrant_yrs_doc_release_ref_during_apply_updates_does_not_panic() {
        use yrs::{Map, ReadTxn, StateVector, Transact};

        let h = yrs_doc_create(Some(77.0), false);
        let root_id = yrs_doc_get_map_ref(h, "root").unwrap();
        let sub_id = yrs_map_set_new_map(h, root_id, "child").unwrap();

        // Build a valid remote update on a peer doc.
        let peer = yrs::Doc::with_client_id(88);
        {
            let m = peer.get_or_insert_map("root");
            let mut txn = peer.transact_mut();
            m.insert(&mut txn, "k", "v");
        }
        let remote_update = peer.transact().encode_state_as_update_v1(&StateVector::default());

        // Simulate a JS GC FinalizationRegistry callback invoking `yrs_doc_release_ref`
        // mid-iteration while `apply_yrs_updates_with_integrity_inner` is consuming `updates`.
        let mut released = false;
        let iter = std::iter::once(remote_update).map(|buf| {
            released = yrs_doc_release_ref(h, 0, sub_id);
            buf
        });
        let changed = apply_yrs_updates_with_integrity_inner(h, "cw284-test-doc", iter)
            .expect("CW-284: reentrant release_ref must not hit RefCell BorrowMutError");
        assert!(released, "CW-284: reentrant yrs_doc_release_ref must succeed");
        assert!(changed);
        assert!(yrs_doc_destroy(h));
    }

    #[test]
    fn cw290_cw291_cw293_delta_publish_delete_and_meta_drift_and_candidates() {
        let prev_shared = SHARED_ACTIVE_FONT.swap(None);
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphOrder": ["a", "b", "c"],
            "glyphs": [
                {"name": "a", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "b", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": [{"reference": "a", "transform": {"translation": [0, 0], "scale": [1, 1], "rotation": 0, "skew": [0, 0], "order": "Glyphs"}}]}]},
                {"name": "c", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ]
        });
        let h = doc_open_json(font_json.to_string()).unwrap();
        doc_publish_shared_active_font(h, false).unwrap();

        // CW-293: referencing candidates via WASM entry point
        let cands: Vec<String> = serde_json::from_str(
            &doc_referencing_glyph_candidates_json(h, r#"["a"]"#).unwrap(),
        )
        .unwrap();
        assert_eq!(cands, vec!["b".to_string()]);

        // CW-291: pure glyph deletion via delta publish removes "b" via swap_remove without full rebuild
        assert!(doc_array_splice_discard(h, r#"["glyphs"]"#, 1, 1, "[]".to_string()).unwrap());
        doc_publish_shared_active_font_delta(h, r#"["b"]"#, false).unwrap();
        let after_del = SHARED_ACTIVE_FONT.load_full().unwrap();
        assert_eq!(after_del.glyphs.len(), 2);
        assert!(after_del.get_glyph("b").is_none());
        assert!(after_del.get_glyph("a").is_some());
        assert!(after_del.get_glyph("c").is_some());

        // CW-290: glyphOrder mutation bumps meta_revision (not header_revision); delta publish falls back to full publish
        let prev_meta_rev = after_del.meta_revision;
        assert!(doc_set_path_json(h, r#"["glyphOrder"]"#, r#"["a","c"]"#.to_string()).unwrap());
        doc_publish_shared_active_font_delta(h, r#"["a"]"#, false).unwrap();
        let after_meta = SHARED_ACTIVE_FONT.load_full().unwrap();
        assert!(after_meta.meta_revision > prev_meta_rev);

        assert!(doc_close(h));
        SHARED_ACTIVE_FONT.store(prev_shared);
    }

    #[test]
    fn cw292_yrs_fs_backing_resolves_glyph_key_segment_and_evicts_whole_glyph_replace() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {"name": "a", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ]
        });
        let doc_h = doc_open_json(font_json.to_string()).unwrap();
        let yrs_h = yrs_doc_create(Some(91.0), false);
        YRS_FS_BACKING.with(|cell| {
            cell.borrow_mut().insert(
                (doc_h, "a".to_string()),
                YrsFsBackingEntry {
                    yrs_handle: yrs_h,
                    glyph_backed: true,
                    all_layers_backed: false,
                    backed_layers: HashSet::new(),
                    detached_layers: HashSet::new(),
                },
            );
        });
        // Resolve via PathSeg::Key("a") instead of PathSeg::Index(0)
        let key_segs = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Key("a".into()),
            PathSeg::Key("format_specific".into()),
        ];
        let resolved = resolve_backed_fs_target(doc_h, &key_segs);
        assert!(resolved.is_some(), "CW-292: PathSeg::Key glyph segment must resolve YRS_FS_BACKING");

        // Whole-glyph replace with same/new name evicts stale backing
        assert!(
            doc_set_path_json(
                doc_h,
                r#"["glyphs","a"]"#,
                r#"{"name":"a","category":"Base","exported":true,"layers":[]}"#.to_string(),
            )
            .unwrap()
        );
        assert!(!doc_has_any_yrs_fs_backing(doc_h), "CW-292: whole-glyph replace must evict backing");
        assert!(doc_close(doc_h));
        assert!(yrs_doc_destroy(yrs_h));
    }

    #[test]
    fn cw295_delta_delete_and_reinsert_preserves_shared_active_font_glyph_order() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {"name": "a", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "b", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 510.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "c", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 520.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "d", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 530.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ]
        });
        let h = doc_open_json(font_json.to_string()).unwrap();
        doc_publish_shared_active_font(h, false).unwrap();

        // Delete "b" (index 1) -> order MUST remain ["a", "c", "d"] (not swap_remove ["a", "d", "c"]).
        assert!(doc_array_splice_discard(h, r#"["glyphs"]"#, 1, 1, "[]".to_string()).unwrap());
        doc_publish_shared_active_font_delta(h, r#"["b"]"#, false).unwrap();
        {
            let shared = SHARED_ACTIVE_FONT.load_full().expect("shared active font");
            let names: Vec<&str> = shared.glyphs.iter().map(|g| g.name.as_str()).collect();
            assert_eq!(names, vec!["a", "c", "d"]);
            for (i, n) in names.iter().enumerate() {
                assert_eq!(shared.glyph_index.get(*n), Some(&i));
            }
        }

        // Undo / re-insert "b" at index 1 -> non-tail addition falls back to full publish and restores ["a", "b", "c", "d"].
        let b_json = serde_json::json!([
            {"name": "b", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 510.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
        ]);
        assert!(doc_array_splice_discard(h, r#"["glyphs"]"#, 1, 0, b_json.to_string()).unwrap());
        doc_publish_shared_active_font_delta(h, r#"["b"]"#, false).unwrap();
        {
            let shared = SHARED_ACTIVE_FONT.load_full().expect("shared active font");
            let names: Vec<&str> = shared.glyphs.iter().map(|g| g.name.as_str()).collect();
            assert_eq!(names, vec!["a", "b", "c", "d"]);
            for (i, n) in names.iter().enumerate() {
                assert_eq!(shared.glyph_index.get(*n), Some(&i));
            }
        }

        SHARED_ACTIVE_FONT.store(None);
        assert!(doc_close(h));
    }

    #[test]
    fn cw296_doc_meta_delete_glyph_hits_wasm_export() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "first_kern_groups": {"gA": ["a"]},
            "second_kern_groups": {"gB": ["b"]},
            "masters": [
                {"id": "M0", "name": {"dflt": "R"}, "location": {}, "kerning": {"@gA:x": -20}, "kerning_rtl": {}},
                {"id": "M1", "name": {"dflt": "B"}, "location": {}, "kerning": {}, "kerning_rtl": {"@gB:x": -15}}
            ],
            "features": {"classes": {}, "features": [["liga", {"code": "sub a b by ab;"}]], "prefixes": {}},
            "glyphs": []
        });
        let h = doc_open_json(font_json.to_string()).unwrap();
        let raw = doc_meta_delete_glyph_hits(h, r#"["a"]"#).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["kerningStations"], serde_json::json!([0]));
        assert_eq!(parsed["rtlKerningStations"], serde_json::json!([]));
        assert_eq!(parsed["firstKernGroupsHit"], serde_json::json!(true));
        assert_eq!(parsed["secondKernGroupsHit"], serde_json::json!(false));
        assert_eq!(parsed["featuresHit"], serde_json::json!(true));
        assert!(doc_close(h));
    }

    #[test]
    fn ct160_yrs_doc_collected_byte_length_shrinks_after_overwrites_on_skip_gc_doc() {
        use yrs::{Map, Transact, WriteTxn};
        // Create a skip_gc=true doc so tombstones accumulate on overwrites.
        let h = yrs_doc_create(Some(77.0), true);
        with_yrs_doc(h, |doc| {
            let mut txn = doc.transact_mut();
            let root = txn.get_or_insert_map("glyph");
            for i in 0..80 {
                root.insert(&mut txn, "blob", format!("payload-{i:04}-{}", "x".repeat(40)));
            }
            Ok(())
        })
        .unwrap();

        let raw_len = yrs_doc_encode_state_v1(h).unwrap().len() as u32;
        let collected_len = yrs_doc_collected_byte_length(h).unwrap();
        assert!(
            collected_len < raw_len / 2,
            "CT-160: GC-collected byte length ({collected_len}) must be much smaller than uncollected skip_gc state ({raw_len})"
        );
        assert!(collected_len > 2);
        assert!(yrs_doc_destroy(h));
    }

    #[test]
    fn cw299_tail_add_and_nontail_undo_reinsert_take_delta_rcu_path_and_propagate_meta_revision() {
        let prev_shared = SHARED_ACTIVE_FONT.swap(None);
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphOrder": ["a", "b", "c", "d"],
            "glyphs": [
                {"name": "a", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "b", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 510.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "c", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 520.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "d", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 530.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ]
        });
        let h = doc_open_json(font_json.to_string()).unwrap();
        doc_publish_shared_active_font(h, false).unwrap();
        let initial = SHARED_ACTIVE_FONT.load_full().unwrap();
        let initial_header_ptr = Arc::as_ptr(&initial.header);

        // 1. Tail glyph-add "e" + glyphOrder update (bumps meta_revision, NOT header_revision):
        //    must take the delta rcu path (same Arc<header> pointer) and propagate meta_revision.
        let e_json = serde_json::json!([
            {"name": "e", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 540.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
        ]);
        assert!(doc_array_splice_discard(h, r#"["glyphs"]"#, 4, 0, e_json.to_string()).unwrap());
        assert!(doc_set_path_json(h, r#"["glyphOrder"]"#, r#"["a","b","c","d","e"]"#.to_string()).unwrap());
        doc_publish_shared_active_font_delta(h, r#"["e"]"#, false).unwrap();
        let after_add = SHARED_ACTIVE_FONT.load_full().unwrap();
        assert_eq!(
            Arc::as_ptr(&after_add.header),
            initial_header_ptr,
            "CW-299: tail glyph-add with glyphOrder update must stay on delta rcu path"
        );
        assert!(after_add.meta_revision > initial.meta_revision);
        let names: Vec<&str> = after_add.glyphs.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, vec!["a", "b", "c", "d", "e"]);

        // 2. Delete "b" + update glyphOrder -> delta rcu path preserves order.
        assert!(doc_array_splice_discard(h, r#"["glyphs"]"#, 1, 1, "[]".to_string()).unwrap());
        assert!(doc_set_path_json(h, r#"["glyphOrder"]"#, r#"["a","c","d","e"]"#.to_string()).unwrap());
        doc_publish_shared_active_font_delta(h, r#"["b"]"#, false).unwrap();
        let after_del = SHARED_ACTIVE_FONT.load_full().unwrap();
        assert_eq!(Arc::as_ptr(&after_del.header), initial_header_ptr);
        assert!(after_del.meta_revision > after_add.meta_revision);
        let names: Vec<&str> = after_del.glyphs.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, vec!["a", "c", "d", "e"]);

        // 3. Non-tail undo re-insert "b" at index 1 + restore glyphOrder ->
        //    must STILL take delta rcu path (same Arc<header> pointer), splice "b" at index 1,
        //    rebuild glyph_index in place, and propagate meta_revision!
        let b_json = serde_json::json!([
            {"name": "b", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 510.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
        ]);
        assert!(doc_array_splice_discard(h, r#"["glyphs"]"#, 1, 0, b_json.to_string()).unwrap());
        assert!(doc_set_path_json(h, r#"["glyphOrder"]"#, r#"["a","b","c","d","e"]"#.to_string()).unwrap());
        doc_publish_shared_active_font_delta(h, r#"["b"]"#, false).unwrap();
        let after_undo = SHARED_ACTIVE_FONT.load_full().unwrap();
        assert_eq!(
            Arc::as_ptr(&after_undo.header),
            initial_header_ptr,
            "CW-299: non-tail undo re-insert must take delta rcu path without full publish"
        );
        assert!(after_undo.meta_revision > after_del.meta_revision);
        let names: Vec<&str> = after_undo.glyphs.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, vec!["a", "b", "c", "d", "e"]);

        // 4. Header + glyph-delta publish: mutating `first_kern_groups` (bumps `header_revision`)
        //    alongside glyph `c` must update `header` + `c` while reusing unchanged `Arc<Glyph>`
        //    pointers and `glyph_index` from `prev`!
        let before_hdr_rev = after_undo.header_revision;
        let ptr_a = Arc::as_ptr(&after_undo.glyphs[*after_undo.glyph_index.get("a").unwrap()]);
        let ptr_b = Arc::as_ptr(&after_undo.glyphs[*after_undo.glyph_index.get("b").unwrap()]);
        let ptr_c = Arc::as_ptr(&after_undo.glyphs[*after_undo.glyph_index.get("c").unwrap()]);
        let ptr_index = Arc::as_ptr(&after_undo.glyph_index);
        assert!(
            doc_set_path_json(h, r#"["first_kern_groups"]"#, r#"{"L":["a","c"]}"#.to_string())
                .unwrap()
        );
        assert!(doc_set_path_json(h, r#"["glyphs",2,"layers",0,"width"]"#, "555.0".to_string()).unwrap());
        doc_publish_shared_active_font_delta(h, r#"["c"]"#, false).unwrap();
        let after_hdr_delta = SHARED_ACTIVE_FONT.load_full().unwrap();
        assert!(
            after_hdr_delta.header_revision > before_hdr_rev,
            "header_revision must advance on header+glyph delta publish"
        );
        assert_ne!(
            Arc::as_ptr(&after_hdr_delta.header),
            initial_header_ptr,
            "header Arc must reflect newly parsed kerning groups"
        );
        assert_eq!(
            after_hdr_delta
                .header
                .first_kern_groups
                .get("L")
                .map(|v| v.iter().map(SmolStr::as_str).collect::<Vec<_>>()),
            Some(vec!["a", "c"]),
            "updated first_kern_groups must be visible in SHARED_ACTIVE_FONT.header"
        );
        assert_eq!(
            Arc::as_ptr(&after_hdr_delta.glyphs[*after_hdr_delta.glyph_index.get("a").unwrap()]),
            ptr_a,
            "unchanged glyph a must reuse exact Arc<Glyph> pointer"
        );
        assert_eq!(
            Arc::as_ptr(&after_hdr_delta.glyphs[*after_hdr_delta.glyph_index.get("b").unwrap()]),
            ptr_b,
            "unchanged glyph b must reuse exact Arc<Glyph> pointer"
        );
        assert_ne!(
            Arc::as_ptr(&after_hdr_delta.glyphs[*after_hdr_delta.glyph_index.get("c").unwrap()]),
            ptr_c,
            "changed glyph c must receive updated Arc<Glyph>"
        );
        assert_eq!(
            after_hdr_delta.get_glyph("c").unwrap().layers[0].width,
            555.0
        );
        assert_eq!(
            Arc::as_ptr(&after_hdr_delta.glyph_index),
            ptr_index,
            "glyph_index Arc must be reused without rebuild"
        );
        for (i, n) in names.iter().enumerate() {
            assert_eq!(after_undo.glyph_index.get(*n), Some(&i));
        }

        assert!(doc_close(h));
        SHARED_ACTIVE_FONT.store(prev_shared);
    }

    #[test]
    fn ct164_losing_lww_sync_revision_captured_before_gc_in_integrity_apply() {
        use yrs::{Map, Options, ReadTxn, StateVector, Transact, WriteTxn};

        // Higher client_id (200) writes sync.revision first; lower client_id (100)
        // concurrently writes sync.revision (loses Y.Map LWW and gets GC'd on commit).
        let make_doc = |client_id: u64| {
            let mut opts = Options::default();
            opts.client_id = client_id;
            opts.skip_gc = false;
            yrs::Doc::with_options(opts)
        };
        let high = make_doc(200);
        {
            let mut txn = high.transact_mut();
            let sync = txn.get_or_insert_map("sync");
            sync.insert(&mut txn, "revision", "winner:200");
        }
        let high_update = high
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let low = make_doc(100);
        {
            let mut txn = low.transact_mut();
            let sync = txn.get_or_insert_map("sync");
            sync.insert(&mut txn, "revision", "loser:100");
        }
        let low_update = low
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let h = yrs_doc_create(Some(300.0), false);
        yrs_doc_apply_update_with_integrity(h, high_update, "glyph:ct164").unwrap();
        let revs_high: Vec<String> =
            serde_json::from_str(&yrs_doc_take_last_sync_revisions_json(h).unwrap()).unwrap();
        assert_eq!(revs_high, vec!["winner:200"]);

        // Applying the losing-LWW update must STILL capture `"loser:100"` before GC!
        yrs_doc_apply_update_with_integrity(h, low_update, "glyph:ct164").unwrap();
        let revs_low: Vec<String> =
            serde_json::from_str(&yrs_doc_take_last_sync_revisions_json(h).unwrap()).unwrap();
        assert_eq!(
            revs_low,
            vec!["loser:100"],
            "CT-164: losing-LWW sync.revision must be extracted before txn.take() runs GC"
        );
        assert!(yrs_doc_destroy(h));
    }

    #[test]
    fn cw2_read_only_layer_queries_succeed_under_sandbox_write_guard() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{
                "id": "M1",
                "name": {"dflt": "Regular"},
                "location": {},
                "kerning": {
                    "a:b": -40
                }
            }],
            "glyphOrder": ["a", "b"],
            "glyphs": [
                {"name": "a", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "b", "category": "Base", "exported": true, "layers": [{"id": "M1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ]
        });
        let guarded_h = doc_open_json(font_json.to_string()).unwrap();
        let sandbox_h = doc_open_json(font_json.to_string()).unwrap();
        let token = "cw2-test-guard-token".to_string();

        doc_enter_sandbox_write_guard(sandbox_h, token.clone()).unwrap();

        // Read-only `with_layer` queries on the write-guarded handle must succeed.
        let compat = doc_calculate_outline_compatibility(guarded_h, "a");
        let preflight_del = doc_preflight_delete_glyphs(guarded_h, r#"["a"]"#);
        let preflight_comp = doc_preflight_manual_component_conversion(guarded_h);
        let kern = doc_resolve_kerning_pair(guarded_h, "M1", "a", "b", false);
        let bake = doc_drawing_to_compile_bake(guarded_h, 0, 0);
        let new_glyph = doc_build_new_glyph_json(guarded_h, "c", "Base");
        let dup_glyph = doc_build_duplicated_glyph_json(guarded_h, "a", "a.copy");

        // Mutations on the write-guarded handle must still be rejected by the
        // write-guard check used by `with_doc_mut_result` (checked via
        // `DOC_STORE` directly on native targets since `JsValue::from_str` is
        // wasm32-only), while the allowed sandbox handle remains writable.
        let guarded_writable = DOC_STORE.with(|cell| cell.borrow().assert_handle_writable(guarded_h));
        let sandbox_writable = DOC_STORE.with(|cell| cell.borrow().assert_handle_writable(sandbox_h));
        let sandbox_mut_res = doc_set_path_json(sandbox_h, r#"["upm"]"#, "2000".to_string());

        // Always exit the guard before asserting so thread-local state stays clean.
        doc_exit_sandbox_write_guard(token).unwrap();
        assert!(doc_close(guarded_h));
        assert!(doc_close(sandbox_h));

        let compat_json = compat.expect("CW-2: outline compatibility read failed under guard");
        assert_ne!(compat_json, "null", "CW-2: outline compatibility must not return null under guard");
        let preflight_del_json = preflight_del.expect("CW-2: preflight delete read failed under guard");
        assert_ne!(preflight_del_json, "null", "CW-2: preflight delete must not return null under guard");
        let preflight_comp_json = preflight_comp.expect("CW-2: preflight manual component read failed under guard");
        assert_ne!(preflight_comp_json, "null", "CW-2: preflight manual component must not return null under guard");
        assert_eq!(kern, -40.0, "CW-2: kerning resolution read failed under guard");
        assert!(bake.is_ok(), "CW-2: drawing compile bake read failed under guard: {bake:?}");
        let new_glyph_json = new_glyph.expect("CW-2: build new glyph read failed under guard");
        assert_ne!(new_glyph_json, "null", "CW-2: build new glyph must not return null under guard");
        let dup_glyph_json = dup_glyph.expect("CW-2: build duplicated glyph read failed under guard");
        assert_ne!(dup_glyph_json, "null", "CW-2: build duplicated glyph must not return null under guard");
        assert!(guarded_writable.is_err(), "CW-2: guarded handle must still reject writes");
        assert!(sandbox_writable.is_ok(), "CW-2: allowed sandbox handle must remain writable");
        assert!(sandbox_mut_res.is_ok(), "CW-2: mutation on allowed sandbox handle must succeed");
    }

    #[test]
    fn cw20_rust_doc_drawing_merge_to_yrs_and_fingerprint_parity() {
        let initial_drawing = serde_json::json!({
            "id": "M1",
            "width": 500.0,
            "master": { "type": "DefaultForMaster", "master": "M1" },
            "shapes": [{
                "id": "p1",
                "closed": true,
                "nodes": [
                    { "id": "n1", "x": 10.0, "y": 20.0, "nodetype": "Line" },
                    { "id": "n2", "x": 110.0, "y": 20.0, "nodetype": "Line" },
                    { "id": "n3", "x": 110.0, "y": 120.0, "nodetype": "Line" }
                ]
            }],
            "anchors": [{ "id": "a1", "name": "top", "x": 60.0, "y": 150.0 }],
            "guides": [],
            "format_specific": { "com.example.note": "before" }
        });
        let updated_drawing = serde_json::json!({
            "id": "M1",
            "width": 620.0,
            "master": { "type": "DefaultForMaster", "master": "M1" },
            "shapes": [{
                "id": "p1",
                "closed": true,
                "nodes": [
                    { "id": "n1", "x": 10.0, "y": 20.0, "nodetype": "Line" },
                    { "id": "n2", "x": 140.0, "y": 20.0, "nodetype": "Line" },
                    { "id": "n3", "x": 140.0, "y": 120.0, "nodetype": "Line" }
                ]
            }],
            "anchors": [
                { "id": "a1", "name": "top", "x": 75.0, "y": 160.0 },
                { "id": "a2", "name": "bottom", "x": 75.0, "y": -20.0 }
            ],
            "guides": [],
            "format_specific": { "com.example.note": "after" }
        });
        let font_initial = serde_json::json!({
            "upm": 1000,
            "masters": [{ "id": "M1", "name": { "dflt": "Regular" }, "location": {} }],
            "glyphOrder": ["A"],
            "glyphs": [{
                "name": "A",
                "category": "Base",
                "exported": true,
                "layers": [initial_drawing]
            }]
        });
        let font_updated = serde_json::json!({
            "upm": 1000,
            "masters": [{ "id": "M1", "name": { "dflt": "Regular" }, "location": {} }],
            "glyphOrder": ["A"],
            "glyphs": [{
                "name": "A",
                "category": "Base",
                "exported": true,
                "layers": [updated_drawing]
            }]
        });

        // Build two identical Yrs drawing maps: one updated via `rust_doc_drawing_merge_to_yrs`
        // and one via the reference `from_ydrawing_map` + `build_drawing_diff_delta` +
        // `merge_drawing_delta_into_ymap` path.
        let make_yrs_drawing = |glyph_json: &serde_json::Value| -> (u32, u32) {
            let h = yrs_doc_create(Some(42.0), false);
            let map_id = YRS_DOC_ARENA.with(|arena| {
                let mut borrow = arena.borrow_mut();
                let entry = borrow.get_mut(&h).unwrap();
                let gmap = entry.doc.get_or_insert_map("glyph");
                {
                    let mut txn = entry.doc.transact_mut();
                    counterpunch_core::ydoc_write::fill_glyph_ymap(&mut txn, &gmap, glyph_json)
                        .unwrap();
                }
                let dmap = {
                    let txn = entry.doc.transact();
                    let layers = match gmap.get(&txn, "layers").unwrap() {
                        yrs::types::Value::YMap(m) => m,
                        _ => panic!("expected layers YMap"),
                    };
                    match layers.get(&txn, "M1").unwrap() {
                        yrs::types::Value::YMap(m) => m,
                        _ => panic!("expected M1 drawing YMap"),
                    }
                };
                entry.intern_map(dmap)
            });
            (h, map_id)
        };

        let doc_initial = doc_open_json(font_initial.to_string()).unwrap();
        let doc_updated = doc_open_json(font_updated.to_string()).unwrap();
        let (yrs_fast, map_fast) = make_yrs_drawing(&font_initial["glyphs"][0]);
        let (yrs_ref, map_ref) = make_yrs_drawing(&font_initial["glyphs"][0]);

        // 1. Fingerprint parity between `yrs_map_drawing_fingerprint` and `doc_compute_drawing_fingerprint`.
        let fp_doc_initial = doc_compute_drawing_fingerprint(doc_initial, "A", "M1");
        let fp_yrs_initial = yrs_map_drawing_fingerprint(yrs_fast, map_fast).unwrap();
        assert!(fp_doc_initial.is_some());
        assert_eq!(fp_yrs_initial, fp_doc_initial);

        // 2. Unchanged case: merging `doc_initial` into `yrs_fast` reports changed=false and omits beforeJson.
        let noop_raw =
            rust_doc_drawing_merge_to_yrs(doc_initial, yrs_fast, map_fast, "A", "M1", true)
                .unwrap();
        let noop: serde_json::Value = serde_json::from_str(&noop_raw).unwrap();
        assert_eq!(noop["changed"], serde_json::Value::Bool(false));
        assert!(noop.get("beforeJson").is_none());

        // 3. Changed case (capture_before=true): reports changed=true, includes beforeJson,
        // and produces the exact same drawing state as the reference pipeline.
        let merged_raw =
            rust_doc_drawing_merge_to_yrs(doc_updated, yrs_fast, map_fast, "A", "M1", true)
                .unwrap();
        let merged: serde_json::Value = serde_json::from_str(&merged_raw).unwrap();
        assert_eq!(merged["changed"], serde_json::Value::Bool(true));
        assert_eq!(merged["beforeJson"]["width"].as_f64(), Some(500.0));
        assert_eq!(
            merged["beforeJson"]["format_specific"]["com.example.note"],
            serde_json::json!("before")
        );

        // Apply the same change to `yrs_ref` via the reference path.
        let (doc_ref, dmap_ref) = clone_yrs_map(yrs_ref, map_ref).unwrap();
        {
            let mut txn = doc_ref.transact_mut();
            let mut traces = Vec::new();
            let cur =
                counterpunch_core::ydoc_read::from_ydrawing_map(&txn, &dmap_ref, Some("A"), &mut traces)
                    .unwrap();
            let diff = counterpunch_core::ydoc_path::build_drawing_diff_delta(
                &font_updated["glyphs"][0]["layers"][0],
                Some(&cur),
                "M1",
                false,
                false,
            )
            .expect("expected non-empty diff");
            let delta_obj = diff["delta"].as_object().unwrap();
            counterpunch_core::ydoc_path::merge_drawing_delta_into_ymap(&mut txn, &dmap_ref, delta_obj)
                .unwrap();
        }

        // Compare resulting drawings from both Yrs maps.
        let read_back = |h: u32, mid: u32| -> serde_json::Value {
            let (d, m) = clone_yrs_map(h, mid).unwrap();
            let txn = d.transact();
            let mut traces = Vec::new();
            counterpunch_core::ydoc_read::from_ydrawing_map(&txn, &m, Some("A"), &mut traces)
                .unwrap()
        };
        assert_eq!(read_back(yrs_fast, map_fast), read_back(yrs_ref, map_ref));

        // 4. Fingerprint parity after mutation.
        let fp_doc_updated = doc_compute_drawing_fingerprint(doc_updated, "A", "M1");
        let fp_yrs_updated = yrs_map_drawing_fingerprint(yrs_fast, map_fast).unwrap();
        assert_eq!(fp_yrs_updated, fp_doc_updated);
        assert_ne!(fp_yrs_updated, fp_yrs_initial);

        // 5. Re-running merge with capture_before=false on already-synced doc is a no-op.
        let again_raw =
            rust_doc_drawing_merge_to_yrs(doc_updated, yrs_fast, map_fast, "A", "M1", false)
                .unwrap();
        let again: serde_json::Value = serde_json::from_str(&again_raw).unwrap();
        assert_eq!(again["changed"], serde_json::Value::Bool(false));
        assert!(again.get("beforeJson").is_none());

        assert!(doc_close(doc_initial));
        assert!(doc_close(doc_updated));
        assert!(yrs_doc_destroy(yrs_fast));
        assert!(yrs_doc_destroy(yrs_ref));
    }

    #[test]
    fn ydoc_seed_document_set_from_rust_doc_matches_json_seed_parity() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "axes": [
                { "tag": "wght", "name": { "dflt": "Weight" }, "min": 400, "default": 400, "max": 700 }
            ],
            "masters": [
                {
                    "id": "M1",
                    "name": { "dflt": "Regular" },
                    "location": { "wght": 400 },
                    "metrics": {},
                    "guides": [],
                    "kerning": { "A:V": -50 }
                }
            ],
            "features": { "classes": {}, "prefixes": {}, "features": [], "include_paths": [] },
            "glyphs": [
                {
                    "id": "gid-a",
                    "name": "A",
                    "category": "Base",
                    "codepoints": [65],
                    "exported": true,
                    "layers": [
                        {
                            "id": "M1",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": [
                                {
                                    "id": "p1",
                                    "closed": true,
                                    "nodes": [
                                        { "id": "n1", "x": 0.0, "y": 0.0, "nodetype": "Line", "smooth": false },
                                        { "id": "n2", "x": 300.0, "y": 700.0, "nodetype": "Line", "smooth": false },
                                        { "id": "n3", "x": 600.0, "y": 0.0, "nodetype": "Line", "smooth": false }
                                    ]
                                }
                            ],
                            "anchors": [],
                            "guides": []
                        }
                    ]
                },
                {
                    "id": "gid-v",
                    "name": "V",
                    "category": "Base",
                    "codepoints": [86],
                    "exported": true,
                    "layers": [
                        {
                            "id": "M1",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": [
                                {
                                    "id": "c1",
                                    "reference": "A",
                                    "transform": {
                                        "translation": [0.0, 0.0],
                                        "scale": [1.0, 1.0],
                                        "rotation": 0.0,
                                        "skew": [0.0, 0.0],
                                        "order": "RestOfTheWorld"
                                    }
                                }
                            ],
                            "anchors": [],
                            "guides": []
                        }
                    ]
                }
            ]
        });

        let handle = doc_open_json(font_json.to_string()).unwrap();
        let packed = ydoc_seed_document_set_from_rust_doc(handle).unwrap();

        // Unpack `[count: u32 LE, (idLen, idUtf8, bytesLen, bytes)...]`.
        let count = u32::from_le_bytes(packed[0..4].try_into().unwrap()) as usize;
        let mut pos = 4usize;
        let mut streamed_shards: Vec<(String, Vec<u8>)> = Vec::with_capacity(count);
        for _ in 0..count {
            let id_len = u32::from_le_bytes(packed[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            let id = std::str::from_utf8(&packed[pos..pos + id_len])
                .unwrap()
                .to_string();
            pos += id_len;
            let blen = u32::from_le_bytes(packed[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            let bytes = packed[pos..pos + blen].to_vec();
            pos += blen;
            streamed_shards.push((id, bytes));
        }
        assert_eq!(pos, packed.len());

        // Compare against reference `encode_seed_shards_from_font_json`.
        let raw_json = doc_to_json_str(handle).unwrap();
        let mut ref_val: serde_json::Value = serde_json::from_str(&raw_json).unwrap();
        let ref_shards =
            counterpunch_core::ydoc::encode_seed_shards_from_font_json(&mut ref_val, None).unwrap();

        let streamed_ids: Vec<&str> = streamed_shards.iter().map(|(k, _)| k.as_str()).collect();
        let ref_ids: Vec<&str> = ref_shards.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(streamed_ids, ref_ids);

        // Hydrate both shard sets through `CloudRoomState::from_document_set` and assert identical fonts.
        let streamed_refs: Vec<(&str, &[u8])> = streamed_shards
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_slice()))
            .collect();
        let ref_refs: Vec<(&str, &[u8])> = ref_shards
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_slice()))
            .collect();
        let (_s1, font1) =
            counterpunch_core::ydoc::CloudRoomState::from_document_set(&streamed_refs).unwrap();
        let (_s2, font2) =
            counterpunch_core::ydoc::CloudRoomState::from_document_set(&ref_refs).unwrap();
        assert_eq!(
            serde_json::to_value(&font1).unwrap(),
            serde_json::to_value(&font2).unwrap()
        );

        assert!(doc_close(handle));
    }

    #[test]
    fn yrs_map_fill_glyph_from_doc_store_matches_yrs_map_fill_glyph_and_sanitizes() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{ "id": "M1", "name": { "dflt": "Regular" } }],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "codepoints": [65],
                    "exported": true,
                    "layers": [
                        {
                            "id": "M1",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": [
                                {
                                    "id": "c-empty",
                                    "reference": "   ",
                                    "transform": {
                                        "translation": [0.0, 0.0],
                                        "scale": [1.0, 1.0],
                                        "rotation": 0.0,
                                        "skew": [0.0, 0.0],
                                        "order": "RestOfTheWorld"
                                    }
                                },
                                {
                                    "id": "c-valid",
                                    "reference": "B",
                                    "transform": {
                                        "translation": [10.0, 0.0],
                                        "scale": [1.0, 1.0],
                                        "rotation": 0.0,
                                        "skew": [0.0, 0.0],
                                        "order": "RestOfTheWorld"
                                    }
                                }
                            ],
                            "anchors": [],
                            "guides": []
                        }
                    ]
                }
            ]
        });

        let doc_handle = doc_open_json(font_json.to_string()).unwrap();

        let make_glyph_map = || -> (u32, u32) {
            let h = yrs_doc_create(None, false);
            let map_id = with_yrs_entry_mut(h, |entry| {
                let gmap = entry.doc.get_or_insert_map("glyph");
                {
                    let mut txn = entry.doc.transact_mut();
                    gmap.insert(&mut txn, "staleKey", "mustBeCleared");
                }
                Ok(entry.intern_map(gmap))
            })
            .unwrap();
            (h, map_id)
        };

        let (yrs_fast, map_fast) = make_glyph_map();
        let (yrs_ref, map_ref) = make_glyph_map();

        let meta_raw =
            yrs_map_fill_glyph_from_doc_store(doc_handle, 0, yrs_fast, map_fast).unwrap();
        let meta: serde_json::Value = serde_json::from_str(&meta_raw).unwrap();
        let assigned_id = meta["id"].as_str().unwrap();
        assert!(!assigned_id.is_empty());
        assert_eq!(meta["name"].as_str(), Some("A"));

        // Verify generated `id` was persisted back to DOC_STORE.
        let persisted_id = DOC_STORE.with(|cell| {
            cell.borrow()
                .get(doc_handle)
                .unwrap()
                .glyphs[0]
                .id()
                .map(str::to_string)
        });
        assert_eq!(persisted_id.as_deref(), Some(assigned_id));

        // Fill reference map via `yrs_map_fill_glyph` using sanitized glyph JSON with same id.
        let mut ref_glyph = font_json["glyphs"][0].clone();
        ref_glyph["id"] = serde_json::Value::String(assigned_id.to_string());
        sanitize_glyph_empty_reference_components(&mut ref_glyph);
        with_yrs_map_mut(yrs_ref, map_ref, |txn, m| {
            m.remove(txn, "staleKey");
            Ok(())
        })
        .unwrap();
        yrs_map_fill_glyph(yrs_ref, map_ref, ref_glyph.to_string()).unwrap();

        // Read both back and assert exact equality (and staleKey removed, empty-ref component dropped).
        let read_back = |h: u32, mid: u32| -> serde_json::Value {
            let (d, m) = clone_yrs_map(h, mid).unwrap();
            let txn = d.transact();
            assert!(m.get(&txn, "staleKey").is_none());
            assert!(m.get(&txn, "layers").is_some());
            let mut traces = Vec::new();
            counterpunch_core::ydoc_read::from_yglyph_map(&txn, &m, &mut traces).unwrap()
        };
        let fast_val = read_back(yrs_fast, map_fast);
        let ref_val = read_back(yrs_ref, map_ref);
        assert_eq!(fast_val, ref_val);
        assert_eq!(fast_val["layers"][0]["shapes"].as_array().unwrap().len(), 1);
        assert_eq!(
            fast_val["layers"][0]["shapes"][0]["reference"].as_str(),
            Some("B")
        );

        assert!(doc_close(doc_handle));
        assert!(yrs_doc_destroy(yrs_fast));
        assert!(yrs_doc_destroy(yrs_ref));
    }

    #[test]
    fn doc_canonicalize_drawings_and_cloud_hydrate_canonicalize() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [
                { "id": "M1", "name": { "dflt": "Regular" } }
            ],
            "glyphOrder": ["A", "B"],
            "glyphs": [
                {
                    "id": "gid-a",
                    "name": "A",
                    "category": "Base",
                    "layers": [
                        {
                            "id": "M1",
                            "name": "Regular",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": [],
                            "format_specific": { "isInterpolated": false }
                        }
                    ]
                }
            ]
        });

        let handle = doc_open_json(font_json.to_string()).unwrap();
        assert!(doc_canonicalize_drawings(handle).unwrap());
        assert!(!doc_canonicalize_drawings(handle).unwrap());

        let a_after = DOC_STORE.with(|cell| cell.borrow().get(handle).unwrap().glyphs[0].to_value());
        assert!(a_after["layers"][0].get("name").is_none());
        assert!(a_after["layers"][0]["format_specific"]
            .get("isInterpolated")
            .is_none());

        // Also verify `ydoc_hydrate_cloud_glyphs_batch` canonicalizes hydrated glyphs automatically.
        let gdoc = yrs::Doc::new();
        {
            let gmap = gdoc.get_or_insert_map("glyph");
            let mut txn = gdoc.transact_mut();
            let b_json = serde_json::json!({
                "id": "gid-b",
                "name": "B",
                "category": "Base",
                "layers": [
                    {
                        "id": "M1",
                        "name": "Regular",
                        "width": 550,
                        "master": { "type": "DefaultForMaster", "master": "M1" },
                        "shapes": [],
                        "format_specific": { "isInterpolated": false }
                    }
                ]
            });
            counterpunch_core::ydoc_write::fill_glyph_ymap(&mut txn, &gmap, &b_json).unwrap();
        }
        let update_bytes = {
            use yrs::ReadTxn;
            gdoc.transact()
                .encode_state_as_update_v1(&yrs::StateVector::default())
        };
        let packed = pack_hydrated_glyph_shards(vec![("gid-b".to_string(), update_bytes)]);
        let res_str = ydoc_hydrate_cloud_glyphs_batch(handle, &packed).unwrap();
        let res: serde_json::Value = serde_json::from_str(&res_str).unwrap();
        assert_eq!(res[0]["ok"], serde_json::json!(true));

        let b_after = DOC_STORE.with(|cell| {
            let store = cell.borrow();
            let doc = store.get(handle).unwrap();
            let idx = *doc.glyph_index.get("B").unwrap();
            doc.glyphs[idx].to_value()
        });
        assert!(b_after["layers"][0].get("name").is_none());
        assert!(b_after["layers"][0]
            .get("format_specific")
            .and_then(|fs| fs.get("isInterpolated"))
            .is_none());
        // Already canonicalized on hydrate -> `doc_canonicalize_drawings` is a no-op.
        assert!(!doc_canonicalize_drawings(handle).unwrap());

        assert!(doc_close(handle));
    }

    #[test]
    fn harfrust_set_variations_typed_matches_json_api() {
        let vf_json = serde_json::json!({
            "upm": 1000,
            "axes": [
                { "tag": "wght", "name": { "dflt": "Weight" }, "min": 400, "default": 400, "max": 700 }
            ],
            "masters": [
                {
                    "id": "M1",
                    "name": { "dflt": "Regular" },
                    "location": { "wght": 400 },
                    "metrics": { "Ascender": 800, "Descender": -200, "CapHeight": 700, "XHeight": 500 },
                    "guides": [],
                    "kerning": {}
                },
                {
                    "id": "M2",
                    "name": { "dflt": "Bold" },
                    "location": { "wght": 700 },
                    "metrics": { "Ascender": 800, "Descender": -200, "CapHeight": 700, "XHeight": 500 },
                    "guides": [],
                    "kerning": {}
                }
            ],
            "glyphs": [
                {
                    "name": ".notdef",
                    "category": "Base",
                    "exported": true,
                    "layers": [
                        { "id": "M1", "width": 500, "master": { "type": "DefaultForMaster", "master": "M1" }, "shapes": [] },
                        { "id": "M2", "width": 500, "master": { "type": "DefaultForMaster", "master": "M2" }, "shapes": [] }
                    ]
                },
                {
                    "name": "A",
                    "category": "Base",
                    "codepoints": [65],
                    "exported": true,
                    "layers": [
                        { "id": "M1", "width": 500, "master": { "type": "DefaultForMaster", "master": "M1" }, "shapes": [] },
                        { "id": "M2", "width": 700, "master": { "type": "DefaultForMaster", "master": "M2" }, "shapes": [] }
                    ]
                }
            ]
        });

        let doc_handle = doc_open_json(vf_json.to_string()).unwrap();
        let ttf_bytes = doc_compile(doc_handle, r#"{"skip_features":true}"#).unwrap();
        let hf_json = harfrust_create_font(ttf_bytes.clone()).unwrap();
        let hf_typed = harfrust_create_font(ttf_bytes).unwrap();

        let wght_tag = u32::from_be_bytes(*b"wght");

        // Mismatched lengths, invalid UTF-8 tag, and unknown font ID rejected.
        assert!(harfrust_set_variations_typed_inner(hf_typed, &[wght_tag], &[]).is_err());
        assert!(harfrust_set_variations_typed_inner(hf_typed, &[0xFFFF_FFFF], &[400.0]).is_err());
        assert!(harfrust_set_variations_typed_inner(999_999, &[wght_tag], &[400.0]).is_err());

        // Set wght=700 via both APIs and compare shaped advances.
        harfrust_set_variations(hf_json, r#"{"wght":700}"#).unwrap();
        harfrust_set_variations_typed(hf_typed, &[wght_tag], &[700.0]).unwrap();
        let shaped_json = harfrust_shape(hf_json, "A", "", "ltr", "", "").unwrap();
        let shaped_typed = harfrust_shape(hf_typed, "A", "", "ltr", "", "").unwrap();
        assert_eq!(shaped_typed, shaped_json);
        assert_eq!(shaped_typed[2], 700); // x_advance at Bold

        // Set wght=550 (midpoint) via both APIs.
        harfrust_set_variations(hf_json, r#"{"wght":550}"#).unwrap();
        harfrust_set_variations_typed(hf_typed, &[wght_tag], &[550.0]).unwrap();
        let shaped_mid_json = harfrust_shape(hf_json, "A", "", "ltr", "", "").unwrap();
        let shaped_mid_typed = harfrust_shape(hf_typed, "A", "", "ltr", "", "").unwrap();
        assert_eq!(shaped_mid_typed, shaped_mid_json);
        assert_eq!(shaped_mid_typed[2], 600); // interpolated x_advance

        harfrust_destroy_font(hf_json);
        harfrust_destroy_font(hf_typed);
        assert!(doc_close(doc_handle));
    }

    #[test]
    fn doc_build_cloud_owned_and_deps_assigns_ids_and_builds_index() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [
                { "id": "m1", "name": { "dflt": "Regular" }, "location": {}, "metrics": {}, "kerning": {} }
            ],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "codepoints": [65],
                    "exported": true,
                    "layers": [
                        {
                            "id": "l1",
                            "width": 500.0,
                            "master": { "type": "DefaultForMaster", "master": "m1" },
                            "shapes": []
                        }
                    ]
                },
                {
                    "name": "Aacute",
                    "category": "Base",
                    "codepoints": [193],
                    "exported": true,
                    "format_specific": { "metric_left": "=A" },
                    "layers": [
                        {
                            "id": "l2",
                            "width": 500.0,
                            "master": { "type": "DefaultForMaster", "master": "m1" },
                            "shapes": [
                                {
                                    "id": "c1",
                                    "reference": "A",
                                    "transform": {
                                        "translation": [0.0, 0.0],
                                        "scale": [1.0, 1.0],
                                        "rotation": 0.0,
                                        "skew": [0.0, 0.0],
                                        "order": "RestOfTheWorld"
                                    }
                                }
                            ]
                        }
                    ]
                }
            ]
        });

        let mut doc = counterpunch_core::doc_store::RustDoc::from_value(font_json).unwrap();
        let out_str = doc_build_cloud_owned_and_deps_inner(&mut doc).unwrap();
        let out: serde_json::Value = serde_json::from_str(&out_str).unwrap();

        assert_eq!(out["glyphOrder"], serde_json::json!(["A", "Aacute"]));
        let id_a = doc.glyphs[0].id().expect("assigned id for A").to_string();
        let id_aacute = doc.glyphs[1].id().expect("assigned id for Aacute").to_string();
        assert_ne!(id_a, id_aacute);

        assert_eq!(out["codepointIndex"]["65"], serde_json::json!([id_a]));
        assert_eq!(out["codepointIndex"]["193"], serde_json::json!([id_aacute]));
        assert_eq!(
            out["glyphCatalog"][&id_aacute]["componentIds"],
            serde_json::json!([id_a])
        );
        assert_eq!(
            out["fontDeps"]["edges"][&id_aacute][&id_a],
            serde_json::json!("both")
        );
        assert_eq!(
            out["fontDeps"]["sourceRevision"][&id_a],
            serde_json::json!("0")
        );
        assert!(doc.meta.contains_key("glyphCatalog"));
        assert!(doc.meta.contains_key("codepointIndex"));
        assert!(doc.meta.contains_key("glyphOrder"));
    }

    #[test]
    fn doc_validate_cloud_export_accepts_valid_and_rejects_invalid_shapes() {
        let valid_json = serde_json::json!({
            "upm": 1000,
            "masters": [{ "id": "m1", "name": "Regular", "location": {} }],
            "glyphs": [{
                "name": "A",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "l1",
                    "width": 500.0,
                    "master": { "type": "DefaultForMaster", "master": "m1" },
                    "shapes": [{
                        "id": "c1",
                        "reference": "B",
                        "transform": {
                            "translation": [0.0, 0.0],
                            "scale": [1.0, 1.0],
                            "rotation": 0.0,
                            "skew": [0.0, 0.0],
                            "order": "RestOfTheWorld"
                        }
                    }]
                }]
            }]
        });
        let handle = doc_open_json(valid_json.to_string()).unwrap();
        assert!(doc_validate_cloud_export_inner(handle).is_ok());
        let _ = doc_close(handle);

        // Raw slot with wrapped Path must be rejected.
        let bad_json = serde_json::json!({
            "upm": 1000,
            "masters": [],
            "glyphs": [{
                "name": "Bad",
                "layers": [{
                    "id": "l1",
                    "shapes": [{ "Path": { "nodes": [], "closed": true } }]
                }]
            }]
        });
        let bad_handle = doc_open_json(bad_json.to_string()).unwrap();
        assert!(doc_validate_cloud_export_inner(bad_handle).is_err());
        let _ = doc_close(bad_handle);
    }

    #[test]
    fn doc_assert_drawing_widths_validates_typed_and_raw_slots() {
        // 1. Valid typed + raw glyphs pass.
        let valid_json = serde_json::json!({
            "upm": 1000,
            "masters": [{ "id": "m1", "name": "Regular", "location": {} }],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "l1",
                        "width": 500.0,
                        "master": { "type": "DefaultForMaster", "master": "m1" },
                        "shapes": []
                    }]
                },
                {
                    "name": "RawOk",
                    "layers": [{
                        "id": "l2",
                        "width": 0
                    }]
                }
            ]
        });
        let handle = doc_open_json(valid_json.to_string()).unwrap();
        assert!(doc_assert_drawing_widths_inner(handle, "cloud open").is_ok());

        // 2. Typed glyph with NaN or Infinity width fails with exact JS message format.
        for bad_width in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            DOC_STORE.with(|cell| {
                let mut store = cell.borrow_mut();
                let doc = store.get_mut(handle).unwrap();
                let counterpunch_core::doc_store::GlyphSlot::Typed(ref mut tg) = doc.glyphs[0]
                else {
                    panic!("expected Typed glyph slot");
                };
                Arc::make_mut(&mut tg.glyph).layers[0].width = bad_width;
            });
            let err = doc_assert_drawing_widths_inner(handle, "export").unwrap_err();
            assert_eq!(
                err,
                "Drawing A/l1 has invalid width during export; refusing to serialize malformed drawing data."
            );
        }
        let _ = doc_close(handle);

        // 3. Raw glyph with missing width fails with exact message.
        let missing_width_json = serde_json::json!({
            "upm": 1000,
            "masters": [],
            "glyphs": [{
                "name": "Bad",
                "layers": [{ "id": "l1", "shapes": [] }]
            }]
        });
        let missing_handle = doc_open_json(missing_width_json.to_string()).unwrap();
        let err = doc_assert_drawing_widths_inner(missing_handle, "cloud open").unwrap_err();
        assert_eq!(
            err,
            "Drawing Bad/l1 has invalid width during cloud open; refusing to serialize malformed drawing data."
        );
        let _ = doc_close(missing_handle);

        // 4. Raw glyph with null/string width and missing name/id falls back to placeholders.
        let null_width_json = serde_json::json!({
            "upm": 1000,
            "masters": [],
            "glyphs": [{
                "name": "",
                "layers": [{ "width": null }]
            }]
        });
        let null_handle = doc_open_json(null_width_json.to_string()).unwrap();
        let err = doc_assert_drawing_widths_inner(null_handle, "save").unwrap_err();
        assert_eq!(
            err,
            "Drawing [unknown glyph]/[unknown drawing] has invalid width during save; refusing to serialize malformed drawing data."
        );
        let _ = doc_close(null_handle);

        // 5. Missing handle returns DocHandle error.
        assert!(doc_assert_drawing_widths_inner(u32::MAX, "save").is_err());
    }

    #[test]
    fn yrs_map_fill_glyph_from_doc_store_typed_fast_path_emits_v2_and_offset() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{ "id": "m1", "name": "Regular", "location": {} }],
            "glyphs": [{
                "id": "gid-a",
                "name": "A",
                "category": "Base",
                "codepoints": [65],
                "exported": true,
                "layers": [{
                    "id": "l1",
                    "width": 600.0,
                    "offset": 15.0,
                    "master": { "type": "DefaultForMaster", "master": "m1" },
                    "shapes": [{
                        "id": "p1",
                        "closed": true,
                        "nodes": [
                            { "id": "n1", "x": 0.0, "y": 0.0, "nodetype": "Line", "smooth": false },
                            { "id": "n2", "x": 500.0, "y": 0.0, "nodetype": "Line", "smooth": false },
                            { "id": "n3", "x": 250.0, "y": 700.0, "nodetype": "Line", "smooth": false }
                        ]
                    }]
                }]
            }]
        });
        let doc_handle = doc_open_json(font_json.to_string()).unwrap();
        DOC_STORE.with(|cell| {
            let store = cell.borrow();
            let doc = store.get(doc_handle).unwrap();
            assert!(matches!(
                doc.glyphs[0],
                counterpunch_core::doc_store::GlyphSlot::Typed(_)
            ));
        });
        let yrs_handle = yrs_doc_create(Some(1.0), false);
        let map_id = yrs_doc_get_map_ref(yrs_handle, "glyph").unwrap();
        let res_str =
            yrs_map_fill_glyph_from_doc_store(doc_handle, 0, yrs_handle, map_id).unwrap();
        let res: serde_json::Value = serde_json::from_str(&res_str).unwrap();
        assert_eq!(res["id"], "gid-a");
        assert_eq!(res["name"], "A");

        // Verify formatVersion == 2 and finite offset == 15.0 were written.
        with_yrs_doc(yrs_handle, |doc| {
            use yrs::{Any, Map, ReadTxn, Transact, Value};
            let txn = doc.transact();
            let gmap = txn.get_map("glyph").unwrap();
            assert_eq!(
                gmap.get(&txn, counterpunch_core::drawing_geometry::GLYPH_FORMAT_VERSION_KEY),
                Some(Value::Any(Any::BigInt(2)))
            );
            assert_eq!(gmap.get(&txn, "id"), Some(Value::Any(Any::String("gid-a".into()))));
            let Some(Value::YMap(layers)) = gmap.get(&txn, "layers") else {
                panic!("expected layers map");
            };
            let Some(Value::YMap(l1)) = layers.get(&txn, "l1") else {
                panic!("expected l1 map");
            };
            assert_eq!(
                l1.get(&txn, counterpunch_core::drawing_geometry::DRAWING_OFFSET_KEY),
                Some(Value::Any(Any::Number(15.0)))
            );
            Ok(())
        })
        .unwrap();

        yrs_doc_destroy(yrs_handle);
        let _ = doc_close(doc_handle);
    }
}
