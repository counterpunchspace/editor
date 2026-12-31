use babelfont::{
    component_cycles::{break_component_cycles, check_component_cycles},
    convertors::fontir::{BabelfontIrSource, CompilationOptions},
    filters::{
        path_is_subtraction, Fip001Boolean, FontFilter as _,
        GlyphsBracketLayers, GlyphsData, GlyphsNumberValue, GlyphsStylisticSetLabel, RetainGlyphs,
        RewriteSmartAxes,
    },
    BabelfontError, Font, Glyph, LayerType, NodeType,
};
#[cfg(test)]
use counterpunch_core::compile::parse_automatic_sidebearing_delta;
pub(crate) use counterpunch_core::compile::{
    bake_automatic_sidebearing_offset_on_layer,
    bake_automatic_sidebearing_offsets_in_font as core_bake_automatic_sidebearing_offsets,
    can_compile_already_filtered, font_has_fip001_boolean, format_specific_string,
    layer_is_automatic_aligned, sanitize_dangling_axis_references, shape_has_fip001_boolean,
};
use counterpunch_core::doc_store::normalize_babelfont_feature_code;
use fea_rs::{
    parse::{parse_root, SourceLoadError, SourceResolver},
    Diagnostic, GlyphMap,
};
use serde::de::DeserializeOwned;
use smol_str::SmolStr;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt::Write as _;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use yrs::{Array as _, GetString, Map as _, ReadTxn, Transact};

#[inline]
pub(crate) fn err_to_js<E: std::fmt::Display>(err: E) -> JsValue {
    JsValue::from_str(&err.to_string())
}

#[inline]
fn err_ctx<E: std::fmt::Display>(context: &'static str) -> impl FnOnce(E) -> JsValue {
    move |err| JsValue::from_str(&format!("{context}: {err}"))
}

#[inline]
fn parse_json_js<T: DeserializeOwned>(raw: &str, context: &'static str) -> Result<T, JsValue> {
    serde_json::from_str(raw).map_err(err_ctx(context))
}

// Font reading module (using read-fonts/skrifa)
#[cfg(test)]
use counterpunch_core::font_reader;
pub use model_bridge::{
    get_font_axes, get_font_features_with_tables, get_font_language_systems, get_glyph_name,
    get_glyph_order, get_stylistic_set_names,
};

pub use counterpunch_core::font_introspection;
use font_introspection::{MAX_LIST_SIZE, MAX_QUERY_COUNT, MAX_REQUEST_BYTES};

// Interpolation module (canonical implementation in counterpunch-core)
pub use counterpunch_core::interpolation;

// Rust-authored Yjs batch operations for master add / reinterpolation
mod batch_yjs_ops;
mod js_pieces;

pub use batch_yjs_ops::{
    add_axis_with_master_copies_yjs, add_master_with_interpolated_layers_yjs,
    refine_layer_snapshots_yjs, reinterpolate_master_layers_yjs, remove_masters_yjs,
};

// Glyph outlines module
mod glyph_outlines;

use counterpunch_core::path_boolean;

mod cache_memory;

// Quality gate for outside Yjs update bytes
use counterpunch_core::update_integrity;

/// Acquire a global cache mutex, recovering from `PoisonError` so a single
/// unexpected panic never permanently wedges subsequent WASM calls or tests.
/// Callers must still preserve CW-05 non-nested lock discipline.
///
/// The window and the workers share these mutexes. A browser doesn't let the
/// window wait for one (`Atomics.wait` throws there), so it tries again until
/// the worker is done.
pub(crate) fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    loop {
        if let Some(guard) = try_lock_unpoisoned(mutex) {
            return guard;
        }
        if !on_window() {
            return mutex
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        std::hint::spin_loop();
    }
}

/// The mutex, unless another thread has it.
pub(crate) fn try_lock_unpoisoned<T>(mutex: &Mutex<T>) -> Option<std::sync::MutexGuard<'_, T>> {
    match mutex.try_lock() {
        Ok(guard) => Some(guard),
        Err(std::sync::TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => None,
    }
}

#[cfg(target_arch = "wasm32")]
fn on_window() -> bool {
    thread_local! {
        static ON_WINDOW: bool =
            js_sys::Reflect::has(&js_sys::global(), &JsValue::from_str("document"))
                .unwrap_or(false);
    }
    ON_WINDOW.with(|on_window| *on_window)
}

#[cfg(not(target_arch = "wasm32"))]
fn on_window() -> bool {
    false
}

// Precomputed GSUB layout closure graph (P3)
mod gsub_closure;

// Surgical binary TTF table patching for live outline editing (P2)
mod fast_ttf_patch;

// Cohesive single-lock worker compile cache + CompileSnapshot
mod compile_cache;
use compile_cache::{
    CachedGlyphPatchSignature, CommittedTtfDirtyDelta, CommittedTtfPatchState, CompileSnapshot,
    CompiledTtfCacheEntry, CompiledTtfOverlayKind, FilteredFontCacheEntry, SubsetHeaderCacheEntry,
    WorkerCompileCache,
};
#[cfg(test)]
use compile_cache::{PrunedFeaturesCacheEntry, SubsetFontCacheEntry};

// Phase 3: Pure-Rust counterpunch-core model bridge + shared-memory ArcSwap + harfrust shaping
mod json_error;
mod model_bridge;
pub use model_bridge::*;

// Transient live-drag preview overlays (outline, anchor, kerning) and preview compile helpers
mod preview_overlay;
pub use preview_overlay::{
    apply_preview_layer_overlay, apply_shared_preview_layer_overlay,
    clear_preview_kerning_overlay, clear_preview_layer_overlay,
    compile_preview_cached_font_from_last_layout_closure, set_preview_kerning_overlay,
};
use preview_overlay::*;

// Font source import/export and UFO/Designspace/Glyphs package sparse loaders
mod source_io;
pub use source_io::{
    designspace_glyph_files_for_paths, designspace_source_files,
    export_cached_font_as_babelfont_json, load_designspace_glyphs, load_glyphspackage_glyphs,
    load_ufo_glyphs, open_font_file, open_font_file_sparse, save_cached_font_as_glyphs,
    save_cached_font_as_glyphs_with_version, save_cached_font_source_entries,
    save_font_as_glyphs, save_font_source_entries, ufo_glyph_files_for_paths,
};
use source_io::*;

// Worker-side Y.Doc / doc-store / cloud hydration / patch-apply logic
mod ydoc_worker;
pub use ydoc_worker::{
    apply_yjs_update, init_ydoc_from_state, merge_ydoc_set_into_font_cache,
    patch_seeded_glyph_shards_into_font_cache, rebuild_caches_from_ydoc_set, reset_ydoc_set,
    reset_ydoc_set_clearing_font_cache, reset_ydoc_set_preserving_font_cache, seed_ydoc_document,
    store_font, unload_ydoc_documents,
};
use ydoc_worker::*;

// Subset compilation, layout closure, fast-patch orchestration, and compile entrypoints
mod subset_compile;
pub use subset_compile::{
    adopt_preview_layout_closure_from_last, close_layout_from_fea, compile_cached_font,
    compile_cached_font_from_last_layout_closure, compile_cached_font_to_debug_hash,
    compile_debug_cached_font_from_last_layout_closure, get_debug_cached_font_bytes,
    get_layout_closure, inspect_debug_cached_font, list_debug_cached_font_children,
    prime_debug_layout_closure_cache, prime_layout_closure_cache,
    prime_preview_layout_closure_cache, set_debug_font_cache_max_bytes,
};
use subset_compile::*;

// Global storage for cached fonts
// Use a Mutex to allow safe mutable access from multiple calls

/// Native glyph-name → index lookup matching `FONT_CACHE.glyphs`.
static CANONICAL_GLYPH_INDEX_CACHE: Mutex<Option<HashMap<String, usize>>> = Mutex::new(None);

/// Full native `babelfont::Font` — THE authoritative cached font in Rust.
/// Rebuilt lazily from the Y.Doc set when the epoch changes
/// (`FONT_CACHE_EPOCH > FONT_CACHE_BUILT_AT_EPOCH`).
/// Shared so read-only callers borrow it instead of copying the whole font.
static FONT_CACHE: Mutex<Option<Arc<babelfont::Font>>> = Mutex::new(None);
static FONT_CACHE_BUILT_AT_EPOCH: AtomicU64 = AtomicU64::new(0);
/// True when `FONT_CACHE` holds a complete local font opened via
/// `open_font_file_sparse` whose untouched glyphs are not seeded in `GLYPH_DOCS`.
/// Any cache rebuild must merge Y.Doc changes into `FONT_CACHE` rather than
/// streaming only seeded shards.
static LOCAL_SPARSE_BACKED_FONT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn store_subset_header_cache(
    subset_key: &str,
    features_epoch: u64,
    header_revision: u64,
    non_kerning_header_fp: Option<u64>,
    closure_subset: &[String],
    subset_font: &babelfont::Font,
    decomposed_component_deps: HashSet<SmolStr>,
) {
    let retained_glyph_names: Vec<SmolStr> =
        subset_font.glyphs.iter().map(|g| g.name.clone()).collect();
    let glyph_topology: HashMap<SmolStr, (bool, Vec<SmolStr>)> = subset_font
        .glyphs
        .iter()
        .map(|g| (g.name.clone(), (g.exported, collect_component_refs(g))))
        .collect();
    let pruned_features = Arc::new(subset_font.features.clone());
    let entry = SubsetHeaderCacheEntry {
        subset_key: subset_key.to_string(),
        features_epoch,
        header_revision,
        non_kerning_header_fp,
        features: pruned_features,
        first_kern_groups: subset_font
            .first_kern_groups
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        second_kern_groups: subset_font
            .second_kern_groups
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        pruned_masters: subset_font.masters.clone(),
        retained_glyph_names,
        glyph_topology,
        decomposed_component_deps,
    };
    WorkerCompileCache::lock().commit_subset_header(features_epoch, entry, closure_subset);
}

fn clone_font_format_specific_for_compile(
    fs: &babelfont::FormatSpecific,
) -> babelfont::FormatSpecific {
    if babelfont::FormatSpecific::is_empty(fs) {
        return babelfont::FormatSpecific::default();
    }
    let mut out = babelfont::FormatSpecific::default();
    for (k, v) in fs.iter() {
        if !counterpunch_core::compile::is_non_compile_font_format_specific_key(k.as_str()) {
            out.insert(k.clone(), v.clone());
        }
    }
    // CW-272: Hoist `com.counterpunch.inktraps` from `com.schriftgestalt.Glyphs.userData`
    // when not already at top level so reopened `.glyphs` files keep inktraps while
    // still stripping the rest of `Glyphs.userData`.
    if !out.contains_key(counterpunch_core::inktrap::INKTRAP_FORMAT_SPECIFIC_KEY) {
        if let Some(cfg_val) = fs
            .get("com.schriftgestalt.Glyphs.userData")
            .and_then(|v| v.as_object())
            .and_then(|ud| ud.get(counterpunch_core::inktrap::INKTRAP_FORMAT_SPECIFIC_KEY))
        {
            out.insert(
                counterpunch_core::inktrap::INKTRAP_FORMAT_SPECIFIC_KEY.to_string(),
                cfg_val.clone(),
            );
        }
    }
    out
}

fn clone_format_specific_for_compile(
    fs: &babelfont::FormatSpecific,
) -> babelfont::FormatSpecific {
    counterpunch_core::compile::clone_compile_relevant_format_specific(fs)
}

fn clone_layer_for_compile(layer: &babelfont::Layer, keep_all_paths: bool) -> babelfont::Layer {
    let shapes = if keep_all_paths {
        layer.shapes.clone()
    } else {
        layer
            .shapes
            .iter()
            .filter(|shape| match shape {
                babelfont::Shape::Path(path) => babelfont::filters::path_is_subtraction(path),
                _ => true,
            })
            .cloned()
            .collect()
    };
    // CW-162 / CW-223: Guides are editor-only and never read by fontc or compile filters.
    counterpunch_core::compile::clone_layer_with(
        layer,
        Vec::new(),
        shapes,
        clone_format_specific_for_compile(&layer.format_specific),
    )
}

fn clone_glyph_for_compile(glyph: &babelfont::Glyph, keep_all_paths: bool) -> babelfont::Glyph {
    // CW-162 / CW-223: Background layers are editor-only and never compiled into TTFs.
    let layers = glyph
        .layers
        .iter()
        .filter(|layer| !layer.is_background)
        .map(|layer| clone_layer_for_compile(layer, keep_all_paths))
        .collect();
    counterpunch_core::compile::clone_glyph_with(
        glyph,
        layers,
        clone_format_specific_for_compile(&glyph.format_specific),
    )
}

/// CW-145: Exact full-pass 32-bit FNV-1a hash matching JS `fnv1a32Bytes` in `rust-kernel.ts`.
pub fn fnv1a_32_bytes(bytes: &[u8]) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

#[cfg(test)]
static LAST_COMMITTED_COMPILE_USED_FAST_PATCH: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn hash_f32_canonical<H: Hasher>(val: f32, state: &mut H) {
    let bits = if val == 0.0 { 0.0f32.to_bits() } else { val.to_bits() };
    bits.hash(state);
}

fn hash_f64_canonical<H: Hasher>(val: f64, state: &mut H) {
    let bits = if val == 0.0 { 0.0f64.to_bits() } else { val.to_bits() };
    bits.hash(state);
}

/// CW-16: Count distinct `feature_variation_rules()` JSON values across resting
/// layers. `GlyphsBracketLayers` numbers `.VAR.<n>` in layer order and skips an
/// incomplete ruleset, so with `>= 2` rulesets an edit can renumber them;
/// `<= 1` ruleset is always `<name>.VAR.1`.
fn glyph_distinct_feature_variation_ruleset_count(glyph: &babelfont::Glyph) -> usize {
    let mut distinct_rulesets: Vec<&[serde_json::Value]> = Vec::new();
    for layer in &glyph.layers {
        if layer.is_background {
            continue;
        }
        if let Some(rules) = layer.feature_variation_rules() {
            let slice = rules.as_slice();
            if !distinct_rulesets.contains(&slice) {
                distinct_rulesets.push(slice);
            }
        }
    }
    distinct_rulesets.len()
}

fn is_non_structural_layer_fs_key(key: &str) -> bool {
    matches!(
        key,
        "com.schriftgestalt.Glyphs.disableAutomaticAlignment"
            | "disableAutomaticAlignment"
            | "com.schriftgestalt.Glyphs.disableAlignment"
            | "disableAlignment"
            | GLYPHS_LAYER_METRIC_LEFT_KEY
            | "com.schriftgestalt.Glyphs.metricRight"
            | "com.schriftgestalt.Glyphs.metricWidth"
    )
}

fn is_non_structural_glyph_fs_key(key: &str) -> bool {
    matches!(
        key,
        GLYPHS_GLYPH_METRIC_LEFT_KEY | "metric_right" | "metric_width"
    )
}

fn compute_glyph_patch_signature(glyph: &babelfont::Glyph) -> CachedGlyphPatchSignature {
    let mut struct_hasher = std::collections::hash_map::DefaultHasher::new();
    let mut anchors_hasher = std::collections::hash_map::DefaultHasher::new();
    let mut outline_hasher = std::collections::hash_map::DefaultHasher::new();

    let mut has_fip001_or_smart = false;
    let mut has_compile_filter_attrs = false;
    let distinct_var_ruleset_count = glyph_distinct_feature_variation_ruleset_count(glyph);

    let resting_layers: Vec<&babelfont::Layer> = glyph
        .layers
        .iter()
        .filter(|l| !l.is_background)
        .collect();

    let mut structural_layer_count: usize = 0;
    let mut non_var_free_drawing_count: usize = 0;

    for layer in &resting_layers {
        if layer.is_smart_composite() || layer.shapes.iter().any(shape_has_fip001_boolean) {
            has_fip001_or_smart = true;
        }
        if layer.shapes.iter().any(|s| {
            matches!(
                s,
                babelfont::Shape::Path(p) if counterpunch_core::expand_strokes::path_has_stroke(p)
            )
        }) {
            has_compile_filter_attrs = true;
        }

        let mut structural_lfs_entries: Vec<_> = layer
            .format_specific
            .iter()
            .filter(|(k, _)| !is_non_structural_layer_fs_key(k.as_str()))
            .collect();
        structural_lfs_entries.sort_by_key(|(k, _)| k.as_str());

        // Non-variation free drawings (intermediate / brace layers) do not change
        // GIDs, GSUB, or compile filters; hash their count + location into
        // `outline_hasher` so adding/removing/moving a brace layer stays on
        // `compile_and_splice_mini_font` instead of bailing to full `fontc`.
        let is_non_var_free_drawing = !matches!(layer.master, babelfont::LayerType::DefaultForMaster(_))
            && !layer.is_feature_variation()
            && layer.smart_component_location.is_empty()
            && structural_lfs_entries.is_empty();

        if is_non_var_free_drawing {
            non_var_free_drawing_count += 1;
            layer.id.hash(&mut outline_hasher);
            match &layer.master {
                babelfont::LayerType::AssociatedWithMaster(id) => {
                    1u8.hash(&mut outline_hasher);
                    id.hash(&mut outline_hasher);
                }
                babelfont::LayerType::FreeFloating => {
                    2u8.hash(&mut outline_hasher);
                }
                babelfont::LayerType::DefaultForMaster(id) => {
                    0u8.hash(&mut outline_hasher);
                    id.hash(&mut outline_hasher);
                }
            }
            if let Some(loc) = &layer.location {
                1u8.hash(&mut outline_hasher);
                let mut entries: Vec<_> = loc.iter().collect();
                entries.sort_by_key(|(tag, _)| *tag);
                entries.len().hash(&mut outline_hasher);
                for (tag, coord) in entries {
                    tag.hash(&mut outline_hasher);
                    hash_f64_canonical(coord.to_f64(), &mut outline_hasher);
                }
            } else {
                0u8.hash(&mut outline_hasher);
            }
        } else {
            structural_layer_count += 1;
            // Layer structural identity (DefaultForMaster station binding, feature-variation
            // axisRules, smart component location, structural format_specific entries).
            layer.id.hash(&mut struct_hasher);
            match &layer.master {
                babelfont::LayerType::DefaultForMaster(id) => {
                    0u8.hash(&mut struct_hasher);
                    id.hash(&mut struct_hasher);
                }
                babelfont::LayerType::AssociatedWithMaster(id) => {
                    1u8.hash(&mut struct_hasher);
                    id.hash(&mut struct_hasher);
                }
                babelfont::LayerType::FreeFloating => {
                    2u8.hash(&mut struct_hasher);
                }
            }
            if let Some(loc) = &layer.location {
                1u8.hash(&mut struct_hasher);
                let mut entries: Vec<_> = loc.iter().collect();
                entries.sort_by_key(|(tag, _)| *tag);
                entries.len().hash(&mut struct_hasher);
                for (tag, coord) in entries {
                    tag.hash(&mut struct_hasher);
                    hash_f64_canonical(coord.to_f64(), &mut struct_hasher);
                }
            } else {
                0u8.hash(&mut struct_hasher);
            }
            {
                let sloc = &layer.smart_component_location;
                sloc.len().hash(&mut struct_hasher);
                let mut entries: Vec<_> = sloc.iter().collect();
                entries.sort_by_key(|(k, _)| k.as_str());
                for (k, v) in entries {
                    k.hash(&mut struct_hasher);
                    hash_f64_canonical(v.to_f64(), &mut struct_hasher);
                }
            }
            structural_lfs_entries.len().hash(&mut struct_hasher);
            for (k, v) in structural_lfs_entries {
                k.hash(&mut struct_hasher);
                serde_json::to_string(v).ok().hash(&mut struct_hasher);
            }
        }

        let off = counterpunch_core::metrics::drawing_offset(layer);

        // Anchors fingerprint
        layer.anchors.len().hash(&mut anchors_hasher);
        for anchor in &layer.anchors {
            anchor.name.hash(&mut anchors_hasher);
            hash_f64_canonical(anchor.x + off, &mut anchors_hasher);
            hash_f64_canonical(anchor.y, &mut anchors_hasher);
        }

        // Outline + width fingerprint (including component references, transforms,
        // drawing offset, layer metricLeft, and CW-14 automatic-alignment state so
        // LSB / alignment edits re-bake offsets in `mini_font` via fast patch instead
        // of bailing out).
        layer_is_automatic_aligned(layer).hash(&mut outline_hasher);
        format_specific_string(&layer.format_specific, GLYPHS_LAYER_METRIC_LEFT_KEY)
            .hash(&mut outline_hasher);
        hash_f64_canonical(off, &mut outline_hasher);
        hash_f32_canonical(layer.width, &mut outline_hasher);
        layer.shapes.len().hash(&mut outline_hasher);
        for shape in &layer.shapes {
            match shape {
                babelfont::Shape::Path(p) => {
                    0u8.hash(&mut outline_hasher);
                    p.closed.hash(&mut outline_hasher);
                    p.nodes.len().hash(&mut outline_hasher);
                    for n in &p.nodes {
                        hash_f64_canonical(n.x, &mut outline_hasher);
                        hash_f64_canonical(n.y, &mut outline_hasher);
                        std::mem::discriminant(&n.nodetype).hash(&mut outline_hasher);
                        n.smooth.hash(&mut outline_hasher);
                    }
                }
                babelfont::Shape::Component(c) => {
                    1u8.hash(&mut outline_hasher);
                    c.reference.hash(&mut outline_hasher);
                    for coeff in c.transform.as_affine().as_coeffs() {
                        hash_f64_canonical(coeff, &mut outline_hasher);
                    }
                    let mut loc_entries: Vec<_> = c.location.iter().collect();
                    loc_entries.sort_by_key(|(k, _)| k.as_str());
                    loc_entries.len().hash(&mut outline_hasher);
                    for (k, v) in loc_entries {
                        k.hash(&mut outline_hasher);
                        hash_f64_canonical(v.to_f64(), &mut outline_hasher);
                    }
                }
                babelfont::Shape::FormatSpecific(fs) => {
                    has_compile_filter_attrs = true;
                    2u8.hash(&mut outline_hasher);
                    serde_json::to_string(fs).ok().hash(&mut outline_hasher);
                }
            }
        }
    }

    structural_layer_count.hash(&mut struct_hasher);
    non_var_free_drawing_count.hash(&mut outline_hasher);

    let metric_left =
        format_specific_string(&glyph.format_specific, GLYPHS_GLYPH_METRIC_LEFT_KEY);
    metric_left.hash(&mut outline_hasher);

    {
        let mut gfs_entries: Vec<_> = glyph
            .format_specific
            .iter()
            .filter(|(k, _)| !is_non_structural_glyph_fs_key(k.as_str()))
            .collect();
        gfs_entries.sort_by_key(|(k, _)| k.as_str());
        gfs_entries.len().hash(&mut struct_hasher);
        for (k, v) in gfs_entries {
            k.hash(&mut struct_hasher);
            serde_json::to_string(v).ok().hash(&mut struct_hasher);
        }
    }

    CachedGlyphPatchSignature {
        exported: glyph.exported,
        category: glyph.category.clone(),
        production_name: glyph.production_name.clone(),
        codepoints: glyph.codepoints.clone(),
        metric_left,
        component_refs: collect_component_refs(glyph),
        has_component_axes: !glyph.component_axes.is_empty(),
        has_smart_component_axes: glyph
            .format_specific
            .get("com.schriftgestalt.Glyphs.smartComponentAxes")
            .is_some(),
        has_fip001_or_smart,
        has_feature_variation: distinct_var_ruleset_count > 0,
        has_multi_var_rulesets: distinct_var_ruleset_count > 1,
        has_compile_filter_attrs,
        layer_structure_fp: struct_hasher.finish(),
        anchors_fp: anchors_hasher.finish(),
        outline_width_fp: outline_hasher.finish(),
    }
}

fn compute_non_kerning_header_fp(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
) -> u64 {
    let h = shared.header.as_ref();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    h.upm.hash(&mut hasher);
    h.version.hash(&mut hasher);
    h.axes.len().hash(&mut hasher);
    for axis in &h.axes {
        axis.tag.hash(&mut hasher);
        serde_json::to_string(axis).ok().hash(&mut hasher);
    }
    h.masters.len().hash(&mut hasher);
    for master in &h.masters {
        master.id.hash(&mut hasher);
        serde_json::to_string(&master.location).ok().hash(&mut hasher);
        serde_json::to_string(&master.metrics).ok().hash(&mut hasher);
        serde_json::to_string(&master.format_specific)
            .ok()
            .hash(&mut hasher);
    }
    serde_json::to_string(&h.instances).ok().hash(&mut hasher);
    serde_json::to_string(&h.features).ok().hash(&mut hasher);
    serde_json::to_string(&h.names).ok().hash(&mut hasher);
    serde_json::to_string(&h.date).ok().hash(&mut hasher);
    h.note.hash(&mut hasher);
    serde_json::to_string(&h.custom_ot_values)
        .ok()
        .hash(&mut hasher);
    serde_json::to_string(&h.cross_axis_mappings)
        .ok()
        .hash(&mut hasher);
    serde_json::to_string(&h.variation_sequences)
        .ok()
        .hash(&mut hasher);
    serde_json::to_string(&clone_font_format_specific_for_compile(&h.format_specific))
        .ok()
        .hash(&mut hasher);
    shared.glyphs.len().hash(&mut hasher);
    for g in &shared.glyphs {
        g.name.hash(&mut hasher);
    }
    hasher.finish()
}

fn build_committed_ttf_patch_state_for_subset(
    subset_key: &str,
    glyph_order: &[SmolStr],
    compiled_shared: Option<&counterpunch_core::doc_store::SharedUnifiedFont>,
) -> Option<CommittedTtfPatchState> {
    let shared = compiled_shared?;
    let non_kerning_header_fp = compute_non_kerning_header_fp(shared);

    // Prefer `SUBSET_HEADER_CACHE`'s source glyph names (handles production names
    // when `!dont_use_production_names`) without nesting mutexes (CW-05).
    let header_retained: Option<Vec<SmolStr>> = {
        let h_guard_guard = WorkerCompileCache::lock(); let h_guard = &h_guard_guard.subset_header;
        h_guard
            .as_ref()
            .filter(|e| e.subset_key == subset_key)
            .map(|e| e.retained_glyph_names.clone())
    };

    let mut glyph_signatures: HashMap<SmolStr, CachedGlyphPatchSignature> =
        HashMap::with_capacity(glyph_order.len());
    if let Some(retained) = header_retained {
        for name in retained {
            if let Some(g) = shared.get_glyph(name.as_str()) {
                glyph_signatures.insert(g.name.clone(), compute_glyph_patch_signature(g));
            }
        }
    } else {
        for post_name in glyph_order {
            if post_name.contains(".VAR.") {
                continue;
            }
            if let Some(g) = shared.get_glyph(post_name.as_str()) {
                glyph_signatures.insert(g.name.clone(), compute_glyph_patch_signature(g));
            }
        }
    }

    Some(CommittedTtfPatchState {
        non_kerning_header_fp,
        glyph_signatures,
        pending_delta: None,
    })
}

fn build_glyph_name_to_gid_map(glyph_order: &[SmolStr]) -> HashMap<SmolStr, u16> {
    glyph_order
        .iter()
        .enumerate()
        .map(|(idx, name)| (name.clone(), idx as u16))
        .collect()
}

static COMMITTED_FONT_FINGERPRINT: Mutex<Option<String>> = Mutex::new(None);
static FONT_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);
static DEBUG_SETTINGS_TO_FONT_HASH_CACHE: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static DEBUG_FONT_BYTES_CACHE: LazyLock<Mutex<DebugFontBytesCache>> =
    LazyLock::new(|| Mutex::new(DebugFontBytesCache::default()));
/// Epoch counter for source-data changes that require re-filtering without
/// necessarily invalidating the editing layout-closure cache.
/// Incremented by store_font_internal(), clear_font_cache(), and committed
/// Yjs source updates.
static FILTER_EPOCH: AtomicU64 = AtomicU64::new(0);
static PERF_SPAN_COUNTER: AtomicU64 = AtomicU64::new(0);
static Y_DOC_EPOCH: AtomicU64 = AtomicU64::new(0);

/// Yjs CRDT document maintained in Rust — receives binary Yjs updates directly
/// from the JavaScript PatchSyncEngine, eliminating full-JSON round-trips for
/// incremental cache maintenance.
static Y_DOC: Mutex<Option<yrs::Doc>> = Mutex::new(None);
static GLYPH_DOCS: LazyLock<Mutex<HashMap<String, yrs::Doc>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static DORMANT_GLYPH_STATES: LazyLock<Mutex<HashMap<String, Vec<u8>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static GLYPH_DOC_LRU: LazyLock<Mutex<VecDeque<String>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));
const MAX_LIVE_GLYPH_DOCS: usize = 32;
static GLYPH_ID_BY_NAME: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// Previous glyph name replaced or removed by `seed_ydoc_document` before
/// `patch_seeded_glyph_shards_into_font_cache` patches `FONT_CACHE`.
/// Leaf lock only (never acquired while holding another global cache mutex).
static PENDING_SHARD_PREV_NAMES: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const FONT_CORE_DOCUMENT_ID: &str = "font-core";
const FONT_DEPS_DOCUMENT_ID: &str = "font-deps";
// Room layout 2 (see cloud-room-layout.ts): feature code and kerning pairs live
// in their own documents. The catalog buckets are not needed here: glyph names
// come from glyphOrder and the glyph documents.
const FONT_FEATURES_DOCUMENT_ID: &str = "features";
const CATALOG_DOCUMENT_PREFIX: &str = "catalog:";
const KERNING_DOCUMENT_PREFIX: &str = "kerning:";
static FEATURES_DOC: Mutex<Option<yrs::Doc>> = Mutex::new(None);
static KERNING_DOCS: LazyLock<Mutex<BTreeMap<u32, yrs::Doc>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

static COMPILE_FEATURE_OVERLAY: Mutex<String> = Mutex::new(String::new());


fn filtered_font_options_compatible(
    entry: &FilteredFontCacheEntry,
    options: &CompilationOptions,
) -> bool {
    entry.options_fingerprint == options_filter_fingerprint(options)
        && (!entry.skip_features || options.skip_features)
        && (entry.produce_varc_table || !options.produce_varc_table)
        && (!entry.varc_rewritten || options.produce_varc_table)
}

const DEFAULT_DEBUG_FONT_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_LAYOUT_CLOSURE_CACHE_ENTRIES: usize = 16;

struct DebugFontBytesCache {
    max_bytes: usize,
    total_bytes: usize,
    entries: HashMap<String, Arc<Vec<u8>>>,
    lru: VecDeque<String>,
}

impl Default for DebugFontBytesCache {
    fn default() -> Self {
        Self {
            max_bytes: DEFAULT_DEBUG_FONT_CACHE_MAX_BYTES,
            total_bytes: 0,
            entries: HashMap::new(),
            lru: VecDeque::new(),
        }
    }
}

impl DebugFontBytesCache {
    fn set_max_bytes(&mut self, max_bytes: usize) {
        self.max_bytes = if max_bytes == 0 {
            DEFAULT_DEBUG_FONT_CACHE_MAX_BYTES
        } else {
            max_bytes
        };
        self.evict_if_needed();
    }

    fn get_arc(&mut self, font_hash: &str) -> Option<Arc<Vec<u8>>> {
        let bytes = self.entries.get(font_hash).cloned()?;
        self.touch(font_hash);
        Some(bytes)
    }

    fn touch_if_present(&mut self, font_hash: &str) -> bool {
        if self.entries.contains_key(font_hash) {
            self.touch(font_hash);
            true
        } else {
            false
        }
    }

    fn insert(&mut self, font_hash: String, bytes: Vec<u8>) {
        if let Some(previous) = self.entries.remove(&font_hash) {
            self.total_bytes = self.total_bytes.saturating_sub(previous.len());
            self.remove_from_lru(&font_hash);
        }

        let bytes_len = bytes.len();
        self.entries.insert(font_hash.clone(), Arc::new(bytes));
        self.total_bytes = self.total_bytes.saturating_add(bytes_len);
        self.touch(&font_hash);
        self.evict_if_needed();
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.lru.clear();
        self.total_bytes = 0;
    }

    fn touch(&mut self, font_hash: &str) {
        self.remove_from_lru(font_hash);
        self.lru.push_back(font_hash.to_string());
    }

    fn remove_from_lru(&mut self, font_hash: &str) {
        if let Some(index) = self.lru.iter().position(|entry| entry == font_hash) {
            self.lru.remove(index);
        }
    }

    fn evict_if_needed(&mut self) {
        if self.max_bytes == 0 {
            return;
        }

        while self.total_bytes > self.max_bytes && self.entries.len() > 1 {
            let Some(oldest_key) = self.lru.pop_front() else {
                break;
            };

            if let Some(removed) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.len());
            }
        }
    }
}


#[derive(Clone, Debug, Eq, PartialEq, Hash)]
struct GlyphRename {
    old_name: String,
    new_name: String,
}


#[cfg(test)]
const GLYPHS_COMPONENT_ALIGNMENT_KEY: &str = "com.schriftgestalt.Glyphs.alignment";
const GLYPHS_LAYER_METRIC_LEFT_KEY: &str = "com.schriftgestalt.Glyphs.metricLeft";
const GLYPHS_GLYPH_METRIC_LEFT_KEY: &str = "metric_left";

fn bake_automatic_sidebearing_offsets_in_font(
    font: &mut babelfont::Font,
    skip_layers: &HashSet<LayerTarget>,
) {
    let skip_set: HashSet<(&str, &str)> = skip_layers
        .iter()
        .map(|target| (target.glyph_name.as_str(), target.layer_id.as_str()))
        .collect();
    core_bake_automatic_sidebearing_offsets(font, &skip_set);
}


/// CW-277: Restore non-overlaid foreground layers of an already-inktrapped glyph from
/// raw `SHARED_ACTIVE_FONT` / `FONT_CACHE` before clearing `INKTRAP_APPLIED_MARKER`,
/// preventing single-station live drag from double-inktrapping untouched stations.
fn restore_raw_non_overlaid_foreground_layers(
    glyph: &mut babelfont::Glyph,
    overlaid_layer_ids: &HashSet<&str>,
) {
    let raw_layers: Option<Vec<babelfont::Layer>> = {
        let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
        if let Some(shared) = shared_guard.as_deref() {
            shared
                .get_glyph(glyph.name.as_str())
                .map(|g| g.layers.clone())
        } else {
            let font_guard = lock_unpoisoned(&FONT_CACHE);
            font_guard
                .as_ref()
                .and_then(|f| f.glyphs.get(glyph.name.as_str()))
                .map(|g| g.layers.clone())
        }
    };
    let Some(raw_layers) = raw_layers else {
        return;
    };
    for layer in glyph.layers.iter_mut() {
        if layer.is_background {
            continue;
        }
        let Some(lid) = layer.id.as_deref() else {
            continue;
        };
        if overlaid_layer_ids.contains(lid) {
            continue;
        }
        if let Some(raw_layer) = raw_layers
            .iter()
            .find(|rl| !rl.is_background && rl.id.as_deref() == Some(lid))
        {
            *layer = raw_layer.clone();
        }
    }
}

/// Merge already-physical preview overlay layers, then bake remaining logical
/// automatic `=+/-=` layers into a local compile clone. Never mutates Y.Doc or
/// JSON caches.
fn prepare_compile_facing_font(
    mut font: babelfont::Font,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
) -> Result<babelfont::Font, JsValue> {
    let mut skip_layers = HashSet::new();
    let mut overlaid_ids_by_glyph: HashMap<&str, HashSet<&str>> = HashMap::new();
    for (target, overlay_layer) in overlay_layers {
        replace_preview_overlay_layer_in_font_cache(
            &mut font,
            &target.glyph_name,
            &target.layer_id,
            overlay_layer,
        )?;
        overlaid_ids_by_glyph
            .entry(target.glyph_name.as_str())
            .or_default()
            .insert(target.layer_id.as_str());
        skip_layers.insert(target.clone());
    }
    // CW-273 / CW-277: If an overlaid glyph already carries `INKTRAP_APPLIED_MARKER`,
    // restore its non-overlaid foreground layers from raw `SHARED_ACTIVE_FONT`/`FONT_CACHE`
    // before clearing the marker so single-station live drag never double-inktraps other stations.
    for (glyph_name, overlaid_ids) in overlaid_ids_by_glyph {
        if let Some(glyph) = font.glyphs.get_mut(glyph_name) {
            let had_marker = glyph
                .format_specific
                .remove(counterpunch_core::inktrap::INKTRAP_APPLIED_MARKER)
                .and_then(|v| v.as_bool())
                == Some(true);
            if had_marker {
                restore_raw_non_overlaid_foreground_layers(glyph, &overlaid_ids);
            }
        }
    }
    bake_automatic_sidebearing_offsets_in_font(&mut font, &skip_layers);
    Ok(font)
}

/// Borrow `SUBSET_FONT_CACHE` only when it is strictly fresh against both
/// `SUBSET_CACHE_EPOCH` and `SUBSET_FONT_CACHE_BUILT_AT_EPOCH` and matches
/// `expected_subset_key`. Prevents reading a stale subset font if an in-place
/// refresh incremented `SUBSET_CACHE_EPOCH` but aborted before updating
/// `SUBSET_FONT_CACHE_BUILT_AT_EPOCH`.
fn with_fresh_subset_font_cache<R>(
    expected_subset_key: &str,
    f: impl FnOnce(&babelfont::Font) -> R,
) -> Option<R> {
    let cache = WorkerCompileCache::lock();
    let current_epoch = cache.subset_epoch;
    let entry = cache.subset_font.as_ref()?;
    if current_epoch != 0
        && entry.subset_key == expected_subset_key
        && entry.subset_epoch == current_epoch
    {
        Some(f(&entry.font))
    } else {
        None
    }
}

/// Borrow `SUBSET_FONT_CACHE` only when it is strictly fresh AND was built/patched
/// from the exact `expected_publish_seq` snapshot of `SHARED_ACTIVE_FONT`.
fn with_fresh_subset_font_cache_for_publish_seq<R>(
    expected_subset_key: &str,
    expected_publish_seq: u64,
    f: impl FnOnce(&babelfont::Font) -> R,
) -> Option<R> {
    let cache = WorkerCompileCache::lock();
    let current_epoch = cache.subset_epoch;
    let entry = cache.subset_font.as_ref()?;
    if current_epoch != 0
        && entry.subset_key == expected_subset_key
        && entry.subset_epoch == current_epoch
        && entry.publish_seq == expected_publish_seq
    {
        Some(f(&entry.font))
    } else {
        None
    }
}

fn glyph_has_fip001_boolean(glyph: &babelfont::Glyph) -> bool {
    glyph.layers.iter().any(|layer| {
        !layer.is_background && layer.shapes.iter().any(shape_has_fip001_boolean)
    })
}

/// CW-152: Snapshot retained glyph names from `SUBSET_HEADER_CACHE` (when matching
/// `subset_key` and `SUBSET_FEATURES_EPOCH`) and drop the mutex BEFORE loading
/// `SHARED_ACTIVE_FONT` (preserving CW-05 non-nested lock order).
fn header_cache_retained_names_for_subset(subset_key: &str) -> Option<Vec<SmolStr>> {
    if subset_key.is_empty() {
        return None;
    }
    let current_ep = WorkerCompileCache::lock().features_epoch;
    let guard_guard = WorkerCompileCache::lock(); let guard = &guard_guard.subset_header;
    guard
        .as_ref()
        .filter(|e| e.subset_key == subset_key && e.features_epoch == current_ep)
        .map(|e| e.retained_glyph_names.clone())
}

fn header_has_non_empty_features(header: &babelfont::Font) -> bool {
    !header.features.features.is_empty() || !header.features.prefixes.is_empty()
}

/// CW-215: Return the cached `SubsetHeaderCacheEntry` when both `features_epoch`
/// and `header_revision` match.
fn warm_subset_header_entry(
    slot: &Option<SubsetHeaderCacheEntry>,
    features_epoch: u64,
    header_revision: u64,
) -> Option<&SubsetHeaderCacheEntry> {
    slot.as_ref()
        .filter(|e| e.features_epoch == features_epoch && e.header_revision == header_revision)
}

/// CW-215: Shared subset glyph resolution on `SharedUnifiedFont` (used by both
/// `subset_font_has_fip001_boolean` and `subset_font_has_unexported_component_dep`).
fn walk_shared_component_closure<'a>(
    shared: &'a counterpunch_core::doc_store::SharedUnifiedFont,
    subset_key: &str,
    header_retained: Option<&[SmolStr]>,
    expand_retained_components: bool,
) -> Vec<&'a babelfont::Glyph> {
    if let Some(retained) = header_retained {
        if expand_retained_components {
            let roots: Vec<&str> = retained.iter().map(SmolStr::as_str).collect();
            return shared
                .collect_component_closure(&roots, false)
                .into_iter()
                .filter_map(|name| shared.get_glyph(name))
                .collect();
        }
        return retained
            .iter()
            .filter_map(|name| shared.get_glyph(name.as_str()))
            .collect();
    }
    if subset_key.is_empty() || header_has_non_empty_features(shared.header.as_ref()) {
        return shared.glyphs.iter().map(Arc::as_ref).collect();
    }
    let roots: Vec<&str> = subset_key.split('\u{1F}').collect();
    shared
        .collect_component_closure(&roots, false)
        .into_iter()
        .filter_map(|name| shared.get_glyph(name))
        .collect()
}

/// Subset-scoped FIP-001 boolean check for hot commit and preview paths.
/// Checks `SUBSET_FONT_CACHE` (matching `subset_key` and epoch) first so large
/// fonts never walk every node of the full `FONT_CACHE`.
/// Always called BEFORE locking `FILTERED_FONT_CACHE` (CW-05 mutex discipline).
fn subset_font_has_fip001_boolean(subset_key: &str) -> bool {
    if let Some(has_bool) = with_fresh_subset_font_cache(subset_key, font_has_fip001_boolean) {
        return has_bool;
    }
    let guard = lock_unpoisoned(&FONT_CACHE);
    if let Some(font) = guard.as_deref() {
        return font_has_fip001_boolean(font);
    }
    drop(guard);
    // CW-150 / CW-152 / CW-215: Inspect `SHARED_ACTIVE_FONT` directly.
    let header_retained = header_cache_retained_names_for_subset(subset_key);
    if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref() {
        return walk_shared_component_closure(
            shared,
            subset_key,
            header_retained.as_deref(),
            false,
        )
        .into_iter()
        .any(glyph_has_fip001_boolean);
    }
    false
}

/// CW-47: Return `true` when any unexported glyph (`!g.exported`) in `font`
/// transitively references one of `dirty_names` (e.g. `A -> _mid (unexported) -> D`).
/// CW-47 / CW-164: Return `true` when any unexported glyph (`!g.exported`) in `glyphs`
/// transitively references one of `dirty_names` (e.g. `A -> _mid (unexported) -> D`).
/// Because `RetainGlyphs` decomposes & drops unexported glyphs from `FILTERED_FONT_CACHE`,
/// an in-place patch to `A` would leave `D`'s baked contours stale.
fn glyphs_have_unexported_component_dep<'a>(
    glyphs: impl IntoIterator<Item = &'a babelfont::Glyph>,
    dirty_names: &[&str],
) -> bool {
    let mut reverse_deps: HashMap<&'a str, Vec<&'a babelfont::Glyph>> = HashMap::new();
    for glyph in glyphs {
        for layer in &glyph.layers {
            if layer.is_background {
                continue;
            }
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(comp) = shape {
                    reverse_deps
                        .entry(comp.reference.as_str())
                        .or_default()
                        .push(glyph);
                }
            }
        }
    }
    let mut visited: HashSet<&str> = dirty_names.iter().copied().collect();
    let mut queue: Vec<&str> = dirty_names.to_vec();
    let mut idx = 0;
    while idx < queue.len() {
        let cur = queue[idx];
        idx += 1;
        if let Some(deps) = reverse_deps.get(cur) {
            for &dep in deps {
                if !dep.exported {
                    return true;
                }
                if visited.insert(dep.name.as_str()) {
                    queue.push(dep.name.as_str());
                }
            }
        }
    }
    false
}

fn font_has_unexported_component_dep(font: &babelfont::Font, dirty_names: &[&str]) -> bool {
    if dirty_names.is_empty() || !font.glyphs.iter().any(|g| !g.exported) {
        return false;
    }
    glyphs_have_unexported_component_dep(font.glyphs.iter(), dirty_names)
}

/// CW-47 / CW-150 / CW-152 / CW-164: Acquire `SUBSET_FONT_CACHE` (with `FONT_CACHE` /
/// `SHARED_ACTIVE_FONT` fallback) sequentially BEFORE `FILTERED_FONT_CACHE` (preserving
/// CW-05 non-nested mutex discipline).
fn subset_font_has_unexported_component_dep(subset_key: &str, dirty_names: &[&str]) -> bool {
    if dirty_names.is_empty() {
        return false;
    }
    if let Some(has_dep) = with_fresh_subset_font_cache(subset_key, |font| {
        font_has_unexported_component_dep(font, dirty_names)
    }) {
        return has_dep;
    }
    let guard = lock_unpoisoned(&FONT_CACHE);
    if let Some(font) = guard.as_deref() {
        return font_has_unexported_component_dep(font, dirty_names);
    }
    drop(guard);
    let header_retained = header_cache_retained_names_for_subset(subset_key);
    if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref() {
        if !shared.glyphs.iter().any(|g| !g.exported) {
            return false;
        }
        let glyphs =
            walk_shared_component_closure(shared, subset_key, header_retained.as_deref(), true);
        return glyphs_have_unexported_component_dep(glyphs, dirty_names);
    }
    false
}

fn layer_shape_topology_matches(existing: &babelfont::Layer, incoming: &babelfont::Layer) -> bool {
    if existing.is_background != incoming.is_background
        || existing.shapes.len() != incoming.shapes.len()
    {
        return false;
    }
    for (a, b) in existing.shapes.iter().zip(incoming.shapes.iter()) {
        if shape_has_fip001_boolean(a) || shape_has_fip001_boolean(b) {
            return false;
        }
        match (a, b) {
            (babelfont::Shape::Path(pa), babelfont::Shape::Path(pb)) => {
                if pa.closed != pb.closed || pa.nodes.len() != pb.nodes.len() {
                    return false;
                }
                for (na, nb) in pa.nodes.iter().zip(pb.nodes.iter()) {
                    if na.nodetype != nb.nodetype {
                        return false;
                    }
                }
            }
            (babelfont::Shape::Component(ca), babelfont::Shape::Component(cb)) => {
                if ca.reference != cb.reference {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

/// Patch sparse layer snapshots into a cloned copy of an already-filtered font
/// (`FILTERED_FONT_CACHE`), enforcing variation, topology, selective automatic
/// sidebearing baking, and post-patch smart-composite/incompatible-component
/// guards uniformly across both committed visual updates and live preview
/// overlays. Returns `Ok(None)` whenever a clean filter pass is required.
/// Borrowed reference to either a typed `babelfont::Layer` or raw JSON layer
/// for unified validation & selective baking into `FILTERED_FONT_CACHE`.
enum PreviewOverlayLayerRef<'a> {
    Typed(&'a babelfont::Layer),
    Json(&'a serde_json::Value),
}

impl<'a> From<&'a PreviewOverlayLayer> for PreviewOverlayLayerRef<'a> {
    fn from(layer: &'a PreviewOverlayLayer) -> Self {
        match layer {
            PreviewOverlayLayer::Typed(l) => Self::Typed(l.as_ref()),
            PreviewOverlayLayer::Json(v) => Self::Json(v),
        }
    }
}

impl<'a> From<&'a serde_json::Value> for PreviewOverlayLayerRef<'a> {
    fn from(val: &'a serde_json::Value) -> Self {
        Self::Json(val)
    }
}

impl<'a> From<&'a babelfont::Layer> for PreviewOverlayLayerRef<'a> {
    fn from(layer: &'a babelfont::Layer) -> Self {
        Self::Typed(layer)
    }
}

/// Parse, validate topology/master/location, and bake layers against `base_arc`
/// without mutating `base_arc` or holding `FILTERED_FONT_CACHE` (CW-05, CW-39).
/// Returns `Ok(None)` whenever a clean filter pass is required.
fn parse_and_validate_filtered_patches_unified<'a, V, I>(
    base_arc: &babelfont::Font,
    layer_updates: I,
    skip_bake_targets: Option<&HashSet<LayerTarget>>,
) -> Result<Option<Vec<(&'a LayerTarget, babelfont::Layer)>>, JsValue>
where
    V: Into<PreviewOverlayLayerRef<'a>>,
    I: IntoIterator<Item = (&'a LayerTarget, V)>,
{
    // CW-281: Visual commits with Automatic Inktraps enabled must invalidate
    // `FILTERED_FONT_CACHE` and run a clean cross-station inktrap pass.
    if counterpunch_core::inktrap::inktrap_config_from_format_specific(&base_arc.format_specific)
        .is_some()
    {
        return Ok(None);
    }
    let mut parsed_layers: Vec<(&'a LayerTarget, babelfont::Layer)> = Vec::new();
    for (target, raw_layer) in layer_updates {
        let layer_ref: PreviewOverlayLayerRef<'a> = raw_layer.into();
        let is_var = match layer_ref {
            PreviewOverlayLayerRef::Typed(l) => l.is_feature_variation(),
            PreviewOverlayLayerRef::Json(v) => layer_json_is_feature_variation(v),
        };
        if is_var || glyph_has_variation_glyphs(base_arc, &target.glyph_name) {
            return Ok(None);
        }
        let Some(glyph) = base_arc.glyphs.get(target.glyph_name.as_str()) else {
            return Ok(None);
        };
        let Some(existing_layer) = glyph
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some(target.layer_id.as_str()))
        else {
            return Ok(None);
        };
        if existing_layer.is_background {
            return Ok(None);
        }
        let mut incoming_layer = match layer_ref {
            PreviewOverlayLayerRef::Typed(typed_layer) => clone_layer_for_compile(typed_layer, true),
            PreviewOverlayLayerRef::Json(layer_json) => {
                // CW-202: Strip non-compile format_specific keys before applying sparse JSON.
                let mut layer = clone_layer_for_compile(existing_layer, true);
                apply_sparse_layer_json_to_cached_layer(
                    &mut layer,
                    &target.glyph_name,
                    &target.layer_id,
                    layer_json,
                )?;
                layer
            }
        };
        // CW-39 / CW-48: Master, location, or smart_component_location changes invalidate FILTERED_FONT_CACHE.
        if incoming_layer.is_background
            || incoming_layer.is_feature_variation()
            || existing_layer.master != incoming_layer.master
            || existing_layer.location != incoming_layer.location
            || existing_layer.smart_component_location != incoming_layer.smart_component_location
        {
            return Ok(None);
        }
        if counterpunch_core::expand_strokes::expand_strokes_in_layer(&mut incoming_layer, false)
            .is_err()
        {
            return Ok(None);
        }
        if !layer_shape_topology_matches(existing_layer, &incoming_layer) {
            return Ok(None);
        }
        if skip_bake_targets.map_or(true, |skip| !skip.contains(target)) {
            if let PreviewOverlayLayerRef::Json(layer_json) = layer_ref {
                if layer_is_automatic_aligned(&incoming_layer)
                    && layer_json
                        .as_object()
                        .is_some_and(|fields| !fields.contains_key("shapes"))
                {
                    return Ok(None);
                }
            }
            counterpunch_core::metrics::bake_drawing_offset_on_layer(&mut incoming_layer);
            let glyph_left_key =
                format_specific_string(&glyph.format_specific, GLYPHS_GLYPH_METRIC_LEFT_KEY);
            bake_automatic_sidebearing_offset_on_layer(&mut incoming_layer, &glyph_left_key);
        }
        parsed_layers.push((target, incoming_layer));
    }
    Ok(Some(parsed_layers))
}

fn parse_and_validate_filtered_overlay_patches<'a, I>(
    base_arc: &babelfont::Font,
    layer_updates: I,
    skip_bake_targets: Option<&HashSet<LayerTarget>>,
) -> Result<Option<Vec<(&'a LayerTarget, babelfont::Layer)>>, JsValue>
where
    I: IntoIterator<Item = (&'a LayerTarget, &'a PreviewOverlayLayer)>,
{
    parse_and_validate_filtered_patches_unified(base_arc, layer_updates, skip_bake_targets)
}

fn parse_and_validate_filtered_layer_patches<'a, I>(
    base_arc: &Arc<babelfont::Font>,
    layer_updates: I,
    skip_bake_targets: Option<&HashSet<LayerTarget>>,
) -> Result<Option<Vec<(&'a LayerTarget, babelfont::Layer)>>, JsValue>
where
    I: IntoIterator<Item = (&'a LayerTarget, &'a serde_json::Value)>,
{
    parse_and_validate_filtered_patches_unified(base_arc, layer_updates, skip_bake_targets)
}

fn apply_parsed_layer_patches_to_filtered_font<T: std::borrow::Borrow<LayerTarget>>(
    font: &mut babelfont::Font,
    parsed_layers: Vec<(T, babelfont::Layer)>,
) -> bool {
    for (target, incoming_layer) in parsed_layers {
        let target = target.borrow();
        if let Some(glyph) = font.glyphs.get_mut(target.glyph_name.as_str()) {
            if let Some(slot) = glyph
                .layers
                .iter_mut()
                .find(|l| l.id.as_deref() == Some(target.layer_id.as_str()))
            {
                *slot = incoming_layer;
            }
            if glyph_has_subtraction_or_smart_composite(glyph)
                || glyph_has_incompatible_components(glyph)
            {
                return false;
            }
        }
    }
    true
}

/// Validate topology and bake already-deserialized resting Y.Doc layers against
/// `base_arc` without re-parsing JSON or holding `FILTERED_FONT_CACHE` (CW-05).
/// Returns `None` whenever a clean filter pass is required.
fn validate_parsed_resting_layer_patches<'a, I>(
    base_arc: &Arc<babelfont::Font>,
    layer_updates: I,
) -> Option<Vec<(&'a LayerTarget, babelfont::Layer)>>
where
    I: IntoIterator<Item = (&'a LayerTarget, &'a babelfont::Layer)>,
{
    parse_and_validate_filtered_patches_unified(base_arc, layer_updates, None)
        .ok()
        .flatten()
}

#[cfg(test)]
fn patch_filtered_font_cache_for_visual_commit(
    subset_key: &str,
    changed_layer_snapshots: &[(LayerTarget, Option<serde_json::Value>)],
    changed_glyph_snapshots: &[(String, Option<serde_json::Value>)],
    layer_target_glyphs: &HashSet<String>,
) -> Result<bool, JsValue> {
    let borrowed: HashSet<&str> = layer_target_glyphs.iter().map(String::as_str).collect();
    patch_filtered_font_cache_for_visual_commit_for_subset(
        subset_key,
        None,
        changed_layer_snapshots,
        None,
        changed_glyph_snapshots,
        &borrowed,
    )
}

fn collect_in_subset_layer_updates<'a, V>(
    snapshots: &'a [(LayerTarget, Option<V>)],
    in_subset: impl Fn(&str) -> bool,
    require_non_empty: bool,
) -> Option<Vec<(&'a LayerTarget, &'a V)>> {
    let mut updates = Vec::with_capacity(snapshots.len());
    for (target, value) in snapshots {
        if !in_subset(target.glyph_name.as_str()) {
            continue;
        }
        updates.push((target, value.as_ref()?));
    }
    if updates.is_empty() && require_non_empty {
        return None;
    }
    Some(updates)
}

/// Unified CW-05 / CW-40 snapshot-validate-commit-or-drop protocol for patching
/// `FILTERED_FONT_CACHE` in place without nested locks or full-font clones.
fn try_commit_filtered_font_cache_patch<T, E, F>(
    subset_key: &str,
    dirty_names: &[&str],
    expected_cache_epoch: Option<u64>,
    next_cache_epoch: Option<u64>,
    next_publish_seq: Option<u64>,
    build_patches: F,
) -> Result<bool, E>
where
    T: std::borrow::Borrow<LayerTarget>,
    F: FnOnce(&Arc<babelfont::Font>) -> Result<Option<Vec<(T, babelfont::Layer)>>, E>,
{
    // Check before locking FILTERED_FONT_CACHE to avoid nested mutex locks
    // (SUBSET_FONT_CACHE / FONT_CACHE / CANONICAL_JSON_CACHE) while holding FILTERED_FONT_CACHE.
    if subset_font_has_fip001_boolean(subset_key)
        || subset_font_has_unexported_component_dep(subset_key, dirty_names)
    {
        return Ok(false);
    }

    // Clone the Arc handle out of FILTERED_FONT_CACHE so all fallible parsing
    // and topology checks happen without holding the mutex (CW-05).
    let (base_arc, snapshot_filter_epoch, snapshot_cache_epoch) = {
        let cache_guard = WorkerCompileCache::lock(); let cache = &cache_guard.filtered_font;
        let Some(entry) = cache.as_ref() else {
            return Ok(false);
        };
        if entry.subset_key != subset_key
            || expected_cache_epoch.is_some_and(|expected| entry.cache_epoch != expected)
        {
            return Ok(false);
        }
        (
            Arc::clone(&entry.font),
            entry.filter_epoch,
            entry.cache_epoch,
        )
    };

    let Some(parsed_layers) = build_patches(&base_arc)? else {
        return Ok(false);
    };

    // Drop `base_arc` before re-locking FILTERED_FONT_CACHE so `entry.font`
    // returns to `strong_count == 1` and `Arc::make_mut` mutates in place
    // with zero full-font clone.
    drop(base_arc);

    let mut cache_guard = WorkerCompileCache::lock(); let cache = &mut cache_guard.filtered_font;
    if let Some(entry) = cache.as_mut() {
        if entry.subset_key == subset_key
            && entry.filter_epoch == snapshot_filter_epoch
            && entry.cache_epoch == snapshot_cache_epoch
        {
            let font = Arc::make_mut(&mut entry.font);
            if !apply_parsed_layer_patches_to_filtered_font(font, parsed_layers) {
                // CW-40 atomicity: never leave FILTERED_FONT_CACHE half-mutated
                // if a post-patch check fails after in-place mutation.
                *cache = None;
                return Ok(false);
            }
            if let Some(next_epoch) = next_cache_epoch {
                entry.cache_epoch = next_epoch;
            }
            if let Some(next_seq) = next_publish_seq {
                if entry.publish_seq != 0 && next_seq == entry.publish_seq + 1 {
                    entry.publish_seq = next_seq;
                } else if entry.publish_seq != next_seq {
                    entry.publish_seq = 0;
                }
            }
            return Ok(true);
        }
    }
    Ok(false)
}

fn patch_filtered_font_cache_for_visual_commit_for_subset(
    subset_key: &str,
    subset_glyphs: Option<&[String]>,
    changed_layer_snapshots: &[(LayerTarget, Option<serde_json::Value>)],
    validated_layer_snapshots: Option<&[(LayerTarget, Option<babelfont::Layer>)]>,
    changed_glyph_snapshots: &[(String, Option<serde_json::Value>)],
    layer_target_glyphs: &HashSet<&str>,
) -> Result<bool, JsValue> {
    let subset_glyph_set: Option<HashSet<&str>> =
        subset_glyphs.map(|glyphs| glyphs.iter().map(String::as_str).collect());
    let in_subset = |name: &str| {
        subset_glyph_set
            .as_ref()
            .map_or(true, |set| set.contains(name))
    };
    // Whole-glyph updates for glyphs in the active subset can toggle `exported`,
    // add/remove background layers, or alter glyph-level metadata that the
    // filter pipeline (`RetainGlyphs`, `DropIncompatiblePaths`, `GlyphsData`,
    // `GlyphsBracketLayers`) processes. Re-run filters rather than injecting
    // raw unfiltered glyphs. Off-subset glyphs do not affect the filtered subset.
    if changed_glyph_snapshots
        .iter()
        .any(|(name, _)| in_subset(name.as_str()) && !layer_target_glyphs.contains(name.as_str()))
    {
        return Ok(false);
    }

    // Only patch drawings belonging to glyphs in `SUBSET_FONT_CACHE`: off-subset
    // cascading composites (e.g. `aacute`, `adieresis` during an `a` commit) are
    // absent from the filtered subset and must not force a full filter rebuild.
    // In-subset unexported/decomposed glyphs remain in `subset_glyph_set` and
    // still bail cleanly via `base_arc.glyphs.get(...) == None`.
    let dirty_names: Vec<&str> = layer_target_glyphs.iter().copied().collect();
    try_commit_filtered_font_cache_patch(subset_key, &dirty_names, None, None, None, |base_arc| {
        if let Some(validated_layers) = validated_layer_snapshots {
            let Some(layer_updates) = collect_in_subset_layer_updates(
                validated_layers,
                in_subset,
                subset_glyph_set.is_some(),
            ) else {
                return Ok(None);
            };
            Ok(validate_parsed_resting_layer_patches(
                base_arc,
                layer_updates,
            ))
        } else {
            let Some(layer_updates) = collect_in_subset_layer_updates(
                changed_layer_snapshots,
                in_subset,
                subset_glyph_set.is_some(),
            ) else {
                return Ok(None);
            };
            parse_and_validate_filtered_layer_patches(base_arc, layer_updates, None)
        }
    })
}

/// A layer's JSON describes a feature-variation layer, as
/// `babelfont::Layer::is_feature_variation` decides for a parsed layer: not a
/// background, associated with a master, and carrying `axisRules`.
fn layer_json_is_feature_variation(layer: &serde_json::Value) -> bool {
    layer.get("is_background").and_then(|v| v.as_bool()) != Some(true)
        && layer
            .get("master")
            .and_then(|master| master.get("type"))
            .and_then(|kind| kind.as_str())
            == Some("AssociatedWithMaster")
        && layer
            .get("format_specific")
            .and_then(|fs| fs.get(babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY))
            .and_then(|attributes| attributes.get("axisRules"))
            .is_some_and(|rules| rules.is_array())
}

/// Zero-allocation check for whether `entry` is a feature-variation glyph
/// generated from `base_glyph_name` (`<base_glyph_name>.VAR.<n>`).
fn glyph_name_has_var_suffix(entry: &str, base_glyph_name: &str) -> bool {
    entry
        .strip_prefix(base_glyph_name)
        .is_some_and(|rest| rest.starts_with(".VAR."))
}

/// The filtered font holds a variation glyph (`name.VAR.n`) made from this glyph.
fn glyph_has_variation_glyphs(font: &babelfont::Font, glyph_name: &str) -> bool {
    font.glyphs
        .iter()
        .any(|glyph| glyph_name_has_var_suffix(glyph.name.as_str(), glyph_name))
}

fn reset_debug_font_caches_with_fingerprint(committed_font_fingerprint: Option<String>) {
    *lock_unpoisoned(&COMMITTED_FONT_FINGERPRINT) = committed_font_fingerprint;
    WorkerCompileCache::lock().layout_closure.last_debug_key = None;
    lock_unpoisoned(&DEBUG_SETTINGS_TO_FONT_HASH_CACHE).clear();
    lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE).clear();
}

#[cfg(test)]
fn refresh_debug_font_caches_from_canonical_cache() -> Result<(), JsValue> {
    let has_font = lock_unpoisoned(&FONT_CACHE).is_some();
    reset_debug_font_caches_with_fingerprint(has_font.then(next_canonical_fingerprint));
    Ok(())
}

/// Drop debug compiled-font caches after a Yjs apply without hashing canonical JSON.
fn rotate_debug_font_caches_for_document_epoch(document_epoch: u64) {
    reset_debug_font_caches_with_fingerprint(Some(format!("ydoc-{document_epoch:016x}")));
}

fn deserialize_json<T: DeserializeOwned>(
    value: &serde_json::Value,
) -> Result<T, serde_json::Error> {
    serde::Deserialize::deserialize(value)
}

/// Each canonical-cache install gets a fresh fingerprint, so debug caches
/// keyed by it can never hit across different contents. Hashing the whole
/// font JSON cost seconds on large fonts for no extra safety.
static CANONICAL_FINGERPRINT_COUNTER: AtomicU64 = AtomicU64::new(0);

fn next_canonical_fingerprint() -> String {
    let next = CANONICAL_FINGERPRINT_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
    format!("canonical-{next:016x}")
}

fn stable_hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn get_committed_font_fingerprint() -> Result<String, JsValue> {
    lock_unpoisoned(&COMMITTED_FONT_FINGERPRINT)
        .clone()
        .ok_or_else(|| JsValue::from_str("No committed font fingerprint available."))
}

fn store_subset_font_cache_arc(
    subset_key: &str,
    publish_seq: u64,
    subset_font: Arc<babelfont::Font>,
) -> Result<u64, JsValue> {
    let mut cache = WorkerCompileCache::lock();
    let subset_epoch = cache.store_subset_font(subset_key.to_string(), publish_seq, subset_font);
    Ok(subset_epoch)
}

#[cfg(test)]
fn store_subset_font_cache(
    subset_key: &str,
    subset_font: &babelfont::Font,
) -> Result<u64, JsValue> {
    let publish_seq = crate::model_bridge::SHARED_ACTIVE_FONT
        .load()
        .as_deref()
        .map(|s| s.publish_seq)
        .unwrap_or(0);
    store_subset_font_cache_arc(subset_key, publish_seq, Arc::new(subset_font.clone()))
}

/// Err unless a drawing carries its identity: a non-empty `id` equal to the
/// key it is stored under, a finite `width`, and a valid station link in
/// `master`. A missing `width` is a lost value: it is never filled in and
/// never reaches deserialization. A missing `master` is Babelfont's own
/// encoding of a FreeFloating link (it leaves the default out when it writes
/// a drawing), so it reads as FreeFloating; a `master` that is present but
/// malformed is refused. Whether the drawing is a background is read from
/// its own `is_background`.
pub(crate) use counterpunch_core::ydoc_write::{
    ids_in_order, items_in_order, validate_drawing_identity, validate_station_link,
};

fn parse_packed_node_position(packed: &str) -> Option<(f64, f64)> {
    counterpunch_core::drawing_geometry::decode_packed_xy(packed).ok()
}

fn apply_node_positions_by_id_to_layer_shapes(
    layer_json: &mut serde_json::Value,
    positions: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let Some(shapes) = layer_json
        .get_mut("shapes")
        .and_then(|value| value.as_array_mut())
    else {
        return Ok(());
    };
    for shape in shapes {
        let Some(nodes) = shape
            .get_mut("nodes")
            .and_then(|value| value.as_array_mut())
        else {
            continue;
        };
        for node in nodes {
            let Some(id) = node
                .get("id")
                .and_then(|value| value.as_str())
                .map(str::to_string)
            else {
                continue;
            };
            let Some(packed) = positions.get(&id).and_then(|value| value.as_str()) else {
                continue;
            };
            let (x, y) = parse_packed_node_position(packed)
                .ok_or_else(|| format!("Invalid packed position for {id}"))?;
            let Some(obj) = node.as_object_mut() else {
                continue;
            };
            obj.insert("x".to_string(), serde_json::json!(x));
            obj.insert("y".to_string(), serde_json::json!(y));
        }
    }
    Ok(())
}

fn apply_packed_node_positions_to_layer_json(
    layer_json: &mut serde_json::Value,
) -> Result<(), String> {
    let Some(positions) = layer_json
        .get("nodePositionsById")
        .and_then(|value| value.as_object())
        .cloned()
    else {
        return Ok(());
    };
    if !positions.is_empty() {
        apply_node_positions_by_id_to_layer_shapes(layer_json, &positions)?;
    }
    if let Some(obj) = layer_json.as_object_mut() {
        obj.remove("nodePositionsById");
        obj.remove("geometryTopology");
        obj.remove("shapeDataById");
    }
    Ok(())
}

/// A drawing read from the Y.Doc, as the caches hold it. The stored drawing
/// is whole and the only truth: nothing it lacks is filled in from a cached
/// copy. A key it does not have is absent in Babelfont terms (no `shapes`
/// is no outline, no `location` is none), never “unchanged”, so a key a
/// collaborator removed is removed here too. A drawing without its identity
/// (`id`, `width`, `master`) is refused.
fn materialize_ydoc_layer_json(
    layer_id: &str,
    incoming: serde_json::Value,
) -> Result<serde_json::Value, String> {
    validate_drawing_identity(layer_id, &incoming)?;
    let mut materialized = incoming;
    apply_packed_node_positions_to_layer_json(&mut materialized)?;
    Ok(materialized)
}

fn layer_field_from_json_str<T>(
    glyph_name: &str,
    layer_id: &str,
    field_name: &str,
    value: &serde_json::Value,
) -> Result<T, String>
where
    T: DeserializeOwned,
{
    let error = |e: serde_json::Error| {
        format!(
            "Layer field deserialization error for {}::{} {}: {}",
            glyph_name, layer_id, field_name, e
        )
    };
    if matches!(field_name, "location" | "smart_component_location") {
        if let Some(object) = value.as_object() {
            let normalized_value = serde_json::Value::Array(
                object
                    .iter()
                    .map(|(key, nested_value)| {
                        serde_json::Value::Array(vec![
                            serde_json::Value::String(key.clone()),
                            nested_value.clone(),
                        ])
                    })
                    .collect(),
            );
            return deserialize_json(&normalized_value).map_err(error);
        }
    }

    deserialize_json(value).map_err(error)
}

/// A partial drawing need not carry its identity, but any part of it that it
/// carries must be valid, as for a delta in the webapp. Whether it is a
/// background comes from its own `is_background`, else the stored drawing's.
fn validate_partial_drawing_identity(
    layer_id: &str,
    fields: &serde_json::Map<String, serde_json::Value>,
    stored_is_background: bool,
) -> Result<(), String> {
    if let Some(id) = fields.get("id") {
        if id.as_str() != Some(layer_id) {
            return Err(format!("drawing {layer_id} has an invalid id {id}"));
        }
    }
    if let Some(master) = fields.get("master") {
        let is_background = match fields.get("is_background") {
            Some(value) => value.as_bool() == Some(true),
            None => stored_is_background,
        };
        validate_station_link(layer_id, master, is_background)?;
    }
    Ok(())
}

fn apply_sparse_layer_json_to_cached_layer_str(
    layer: &mut babelfont::Layer,
    glyph_name: &str,
    layer_id: &str,
    layer_json: &serde_json::Value,
) -> Result<(), String> {
    let Some(fields) = layer_json.as_object() else {
        *layer = deserialize_json(layer_json).map_err(|e| {
            format!(
                "Layer deserialization error for {}::{}: {}",
                glyph_name, layer_id, e
            )
        })?;
        return Ok(());
    };

    validate_partial_drawing_identity(layer_id, fields, layer.is_background).map_err(|error| {
        format!("Layer deserialization error for {glyph_name}::{layer_id}: {error}")
    })?;

    macro_rules! patch_field {
        ($($field:ident),+ $(,)?) => {
            $(
                if let Some(value) = fields.get(stringify!($field)) {
                    layer.$field =
                        layer_field_from_json_str(glyph_name, layer_id, stringify!($field), value)?;
                }
            )+
        };
    }
    let prev_offset = counterpunch_core::metrics::drawing_offset(layer);
    patch_field!(
        width,
        name,
        id,
        master,
        guides,
        shapes,
        anchors,
        color,
        layer_index,
        is_background,
        background_layer_id,
        location,
        smart_component_location,
        format_specific,
    );
    if fields
        .get("_offsetApplied")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
    {
        // Working-copy payload already has `offset` applied to shapes/anchors;
        // zero `layer.offset` so FontIR never double-bakes it.
        counterpunch_core::metrics::set_drawing_offset(layer, 0.0);
    } else if let Some(off_val) = fields.get("offset") {
        let Some(off) = off_val.as_f64().filter(|v| v.is_finite()) else {
            return Err(format!(
                "Layer deserialization error for {glyph_name}::{layer_id}: offset must be a finite number"
            ));
        };
        counterpunch_core::metrics::set_drawing_offset(layer, off);
    } else if fields.contains_key("shapes") {
        // Incoming full-layer compile JSON (e.g. `toCompileJSON()`) already baked any offset.
        counterpunch_core::metrics::set_drawing_offset(layer, 0.0);
    } else if prev_offset != 0.0 {
        counterpunch_core::metrics::set_drawing_offset(layer, prev_offset);
    }

    Ok(())
}

fn apply_sparse_layer_json_to_cached_layer(
    layer: &mut babelfont::Layer,
    glyph_name: &str,
    layer_id: &str,
    layer_json: &serde_json::Value,
) -> Result<(), JsValue> {
    apply_sparse_layer_json_to_cached_layer_str(layer, glyph_name, layer_id, layer_json)
        .map_err(|error| JsValue::from_str(&error))
}

const LAYER_SHAPES_DUMP_MAX_CHARS: usize = 8192;

fn compact_json_for_error(value: &serde_json::Value, max_chars: usize) -> String {
    let mut dump = serde_json::to_string(value).unwrap_or_else(|_| "unserializable".to_string());
    if dump.len() > max_chars {
        let mut end = max_chars;
        while end > 0 && !dump.is_char_boundary(end) {
            end -= 1;
        }
        dump.truncate(end);
        dump.push_str("…(truncated)");
    }
    dump
}

/// babelfont's shape enum accepts a shape with neither usable nodes nor a
/// reference as an empty component, so check the shapes' form here: a path
/// has a node array or a compact node string ("x y type" per node), anything
/// else is a component with a reference.
fn malformed_shape_reason(shapes: &serde_json::Value) -> Option<(usize, String)> {
    let shapes = shapes.as_array()?;
    for (index, shape) in shapes.iter().enumerate() {
        let Some(object) = shape.as_object() else {
            return Some((index, "shape is not an object".to_string()));
        };
        match object.get("nodes") {
            Some(serde_json::Value::Array(_)) => {}
            Some(serde_json::Value::String(text)) => {
                let tokens: Vec<&str> = text.split_whitespace().collect();
                let well_formed = tokens.len() % 3 == 0
                    && tokens.chunks(3).all(|node| {
                        node[0].parse::<f64>().is_ok()
                            && node[1].parse::<f64>().is_ok()
                            && node[2].parse::<f64>().is_err()
                    });
                if !well_formed {
                    return Some((index, format!("malformed node string {:?}", text)));
                }
            }
            Some(other) => {
                return Some((index, format!("nodes must be a list, got {}", other)));
            }
            None => {
                let reference = object
                    .get("reference")
                    .or_else(|| object.get("ref"))
                    .and_then(|value| value.as_str())
                    .unwrap_or_default();
                if reference.is_empty() {
                    return Some((
                        index,
                        "shape has neither nodes nor a component reference".to_string(),
                    ));
                }
            }
        }
    }
    None
}

fn validate_layer_json_for_native_cache(
    glyph_name: &str,
    layer_id: &str,
    layer_json: &serde_json::Value,
) -> Result<babelfont::Layer, String> {
    validate_drawing_identity(layer_id, layer_json).map_err(|error| {
        format!("Layer deserialization error for {glyph_name}::{layer_id}: {error}")
    })?;
    if let Some(shapes) = layer_json.get("shapes") {
        if let Some((index, reason)) = malformed_shape_reason(shapes) {
            return Err(format!(
                "Layer deserialization error for {}::{}: {}; path shapes[{}]; shapes {}",
                glyph_name,
                layer_id,
                reason,
                index,
                compact_json_for_error(shapes, LAYER_SHAPES_DUMP_MAX_CHARS)
            ));
        }
    }
    match json_error::read::<babelfont::Layer>(layer_json) {
        Ok(mut layer) => {
            if layer_json
                .get("_offsetApplied")
                .and_then(|v| v.as_bool())
                == Some(true)
            {
                counterpunch_core::metrics::set_drawing_offset(&mut layer, 0.0);
            } else if let Some(off) = layer_json
                .get("offset")
                .and_then(|v| v.as_f64())
                .filter(|v| v.is_finite() && *v != 0.0)
            {
                counterpunch_core::metrics::set_drawing_offset(&mut layer, off);
            }
            Ok(layer)
        }
        Err((error, place)) => {
            let shapes_dump = layer_json
                .get("shapes")
                .map(|shapes| compact_json_for_error(shapes, LAYER_SHAPES_DUMP_MAX_CHARS))
                .unwrap_or_else(|| "missing".to_string());
            Err(format!(
                "Layer deserialization error for {}::{}: {}; path {}; shapes {}",
                glyph_name, layer_id, error, place, shapes_dump
            ))
        }
    }
}

fn validate_glyph_json_for_native_cache(
    glyph_name: &str,
    glyph_json: &serde_json::Value,
) -> Result<babelfont::Glyph, String> {
    for (index, layer) in glyph_json
        .get("layers")
        .and_then(|layers| layers.as_array())
        .into_iter()
        .flatten()
        .enumerate()
    {
        let layer_id = layer
            .get("id")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        validate_drawing_identity(layer_id, layer).map_err(|error| {
            format!(
                "Glyph deserialization error for {}: {}; path layers[{}]",
                glyph_name, error, index
            )
        })?;
        if let Some((shape, reason)) = layer.get("shapes").and_then(malformed_shape_reason) {
            return Err(format!(
                "Glyph deserialization error for {}: {}; path layers[{}].shapes[{}]",
                glyph_name, reason, index, shape
            ));
        }
    }
    match json_error::read::<babelfont::Glyph>(glyph_json) {
        Ok(mut glyph) => {
            preserve_layer_offsets_into_glyph(&mut glyph, glyph_json);
            Ok(glyph)
        }
        Err((error, place)) => Err(format!(
            "Glyph deserialization error for {}: {}; path {}",
            glyph_name, error, place
        )),
    }
}

fn find_glyph_position_indexed(
    font: &babelfont::Font,
    glyph_name: &str,
    glyph_index: Option<&HashMap<String, usize>>,
) -> Option<usize> {
    if let Some(idx) = glyph_index
        .and_then(|map| map.get(glyph_name).copied())
        .filter(|&idx| {
            font.glyphs
                .get_by_index(idx)
                .is_some_and(|glyph| glyph.name.as_str() == glyph_name)
        })
    {
        return Some(idx);
    }
    font.glyphs
        .iter()
        .position(|glyph| glyph.name.as_str() == glyph_name)
}

fn replace_parsed_glyph_in_font_cache_indexed(
    font: &mut babelfont::Font,
    glyph_name: &str,
    new_glyph: Option<babelfont::Glyph>,
    glyph_index_map: Option<&HashMap<String, usize>>,
) -> bool {
    let glyph_index = find_glyph_position_indexed(font, glyph_name, glyph_index_map);

    match new_glyph {
        Some(glyph) => {
            if let Some(index) = glyph_index {
                font.glyphs[index] = glyph;
            } else {
                font.glyphs.push(glyph);
            }
            true
        }
        None => {
            if let Some(index) = glyph_index {
                font.glyphs.remove(index);
                return true;
            }
            false
        }
    }
}

/// Parse and validate features against an unpublished native font cache.
fn validate_feature_font(font: &babelfont::Font) -> Result<(), JsValue> {
    let fea = font
        .features
        .to_compilable_fea(font.source.as_deref());
    let glyph_names: Vec<String> = font
        .glyphs
        .iter()
        .map(|glyph| glyph.name.to_string())
        .collect();
    let glyph_map = GlyphMap::new(glyph_names.iter().map(String::as_str)).map_err(|error| {
        JsValue::from_str(&format!(
            "glyph rename transaction: feature glyph map failed: {:?}",
            error
        ))
    })?;
    let include_dir = font
        .source
        .as_ref()
        .and_then(|path| path.parent().map(|parent| parent.to_path_buf()));
    let (resolver, root_path) = feature_validation_resolver(&fea, include_dir);
    let (ast, diagnostics) =
        parse_root(root_path, Some(&glyph_map), resolver).map_err(|error| {
            JsValue::from_str(&format!(
                "glyph rename transaction: feature parsing failed: {:?}",
                error
            ))
        })?;
    if diagnostics.has_errors() {
        return Err(JsValue::from_str(&feature_diagnostics_to_error_string(
            "glyph rename transaction: feature parsing failed",
            diagnostics.diagnostics(),
            &fea,
            "glyph_rename_transaction",
        )));
    }
    let validation_diagnostics = fea_rs::compile::validate(
        &ast,
        &glyph_map,
        Some(&ValidationVariationInfo::for_font(&font)),
    );
    if validation_diagnostics.has_errors() {
        return Err(JsValue::from_str(&feature_diagnostics_to_error_string(
            "glyph rename transaction: feature validation failed",
            validation_diagnostics.diagnostics(),
            &fea,
            "glyph_rename_transaction",
        )));
    }
    Ok(())
}

fn collect_missing_component_references_native(
    font: &babelfont::Font,
) -> HashSet<(String, String)> {
    let glyph_names: HashSet<&str> = font.glyphs.iter().map(|g| g.name.as_str()).collect();
    let mut missing = HashSet::new();
    for glyph in font.glyphs.iter() {
        for layer in &glyph.layers {
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(comp) = shape {
                    if !glyph_names.contains(comp.reference.as_str()) {
                        missing.insert((glyph.name.to_string(), comp.reference.to_string()));
                    }
                }
            }
        }
    }
    missing
}

fn rewrite_component_references_for_renames_native(
    font: &mut babelfont::Font,
    glyph_renames: &[GlyphRename],
) {
    if glyph_renames.is_empty() {
        return;
    }
    let rename_map: HashMap<&str, &str> = glyph_renames
        .iter()
        .map(|rename| (rename.old_name.as_str(), rename.new_name.as_str()))
        .collect();
    for glyph in font.glyphs.iter_mut() {
        for layer in &mut glyph.layers {
            for shape in &mut layer.shapes {
                if let babelfont::Shape::Component(comp) = shape {
                    if let Some(&new_name) = rename_map.get(comp.reference.as_str()) {
                        comp.reference = SmolStr::from(new_name);
                    }
                }
            }
        }
    }
}

fn validate_component_references_native(
    font: &babelfont::Font,
    glyph_renames: &[GlyphRename],
    pre_existing_missing: &HashSet<(String, String)>,
) -> Result<(), String> {
    let glyph_names: HashSet<&str> = font.glyphs.iter().map(|g| g.name.as_str()).collect();
    let old_names: HashSet<&str> = glyph_renames
        .iter()
        .map(|rename| rename.old_name.as_str())
        .collect();
    let new_to_old: HashMap<&str, &str> = glyph_renames
        .iter()
        .map(|rename| (rename.new_name.as_str(), rename.old_name.as_str()))
        .collect();

    for glyph in font.glyphs.iter() {
        let glyph_name = glyph.name.as_str();
        for layer in &glyph.layers {
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(comp) = shape {
                    let reference = comp.reference.as_str();
                    if glyph_names.contains(reference) {
                        continue;
                    }
                    if old_names.contains(reference) {
                        return Err(format!(
                            "glyph rename transaction: {} references missing component {}",
                            glyph_name, reference
                        ));
                    }
                    let pre_host = new_to_old.get(glyph_name).copied().unwrap_or(glyph_name);
                    if pre_existing_missing.contains(&(pre_host.to_string(), reference.to_string()))
                    {
                        continue;
                    }
                    return Err(format!(
                        "glyph rename transaction: {} references missing component {}",
                        glyph_name, reference
                    ));
                }
            }
        }
    }
    Ok(())
}

fn replace_glyph_in_native_font(
    font: &mut babelfont::Font,
    glyph_index: &mut HashMap<String, usize>,
    glyph_name: &str,
    new_glyph: Option<babelfont::Glyph>,
) -> bool {
    match new_glyph {
        Some(glyph) => {
            if let Some(&index) = glyph_index.get(glyph_name) {
                if let Some(slot) = font.glyphs.get_by_index_mut(index) {
                    *slot = glyph;
                    return true;
                }
            }
            let idx = font.glyphs.len();
            font.glyphs.push(glyph);
            glyph_index.insert(glyph_name.to_string(), idx);
            true
        }
        None => {
            let Some(index) = glyph_index.remove(glyph_name) else {
                return false;
            };
            if index >= font.glyphs.len() {
                return false;
            }
            font.glyphs.0.remove(index);
            for cached_index in glyph_index.values_mut() {
                if *cached_index > index {
                    *cached_index -= 1;
                }
            }
            true
        }
    }
}

fn rename_glyph_entries_in_native_font(
    font: &mut babelfont::Font,
    glyph_index: &mut HashMap<String, usize>,
    renames: &[GlyphRename],
    renamed_glyphs: &HashMap<String, babelfont::Glyph>,
) -> bool {
    let mut replacements: Vec<(usize, &GlyphRename, &babelfont::Glyph)> =
        Vec::with_capacity(renames.len());
    for rename in renames {
        let Some(&index) = glyph_index.get(&rename.old_name) else {
            return false;
        };
        let Some(parsed) = renamed_glyphs.get(&rename.new_name) else {
            return false;
        };
        if index >= font.glyphs.len() {
            return false;
        }
        replacements.push((index, rename, parsed));
    }

    for (index, _, parsed) in &replacements {
        if let Some(slot) = font.glyphs.get_by_index_mut(*index) {
            *slot = (*parsed).clone();
        }
    }
    for (_, rename, _) in &replacements {
        glyph_index.remove(&rename.old_name);
    }
    for (index, rename, _) in replacements {
        glyph_index.insert(rename.new_name.clone(), index);
    }
    true
}

#[derive(Default)]
struct RenameTransactionInput<'a> {
    glyph_renames: &'a [GlyphRename],
    renamed_glyph_snapshots: Option<&'a HashMap<String, babelfont::Glyph>>,
    changed_glyph_snapshots: &'a [(String, Option<babelfont::Glyph>)],
    changed_layer_snapshots: &'a [(LayerTarget, Option<babelfont::Layer>)],
    masters_json: Option<serde_json::Value>,
    kern_masters_json: Option<serde_json::Value>,
    format_specific_json: Option<serde_json::Value>,
    first_kern_groups_json: Option<serde_json::Value>,
    second_kern_groups_json: Option<serde_json::Value>,
    features_json: Option<serde_json::Value>,
    axes_json: Option<serde_json::Value>,
    has_non_glyph_order_top_level_edits: bool,
    refresh_masters: bool,
    refresh_features: bool,
    refresh_master_kerning: bool,
    refresh_kern_groups: bool,
    refresh_axes: bool,
}

/// Native-only rename transaction path: operates directly on a cloned
/// `babelfont::Font` using already-validated `Glyph`/`Layer` snapshots (CM-2).
fn apply_glyph_rename_transaction_native(
    base_font: &babelfont::Font,
    rebuilt_from_post_rename_ydoc: bool,
    input: &RenameTransactionInput<'_>,
) -> Result<(babelfont::Font, HashMap<String, usize>), String> {
    let mut candidate_native = base_font.clone();
    let pre_existing_missing = collect_missing_component_references_native(&candidate_native);
    let mut candidate_index: HashMap<String, usize> = candidate_native
        .glyphs
        .iter()
        .enumerate()
        .map(|(idx, g)| (g.name.to_string(), idx))
        .collect();

    if input.refresh_masters {
        if let Some(masters_val) = input.masters_json.as_ref() {
            candidate_native.masters = json_error::read(masters_val).map_err(|(error, place)| {
                format!("glyph rename transaction: invalid masters: {error}; path {place}")
            })?;
        }
    }
    if input.refresh_master_kerning || input.refresh_kern_groups {
        let parsed = parse_kerning_fields_from_json(
            input.refresh_master_kerning && !input.refresh_masters,
            input.refresh_master_kerning,
            input.refresh_kern_groups,
            input.kern_masters_json.as_ref(),
            input.format_specific_json.as_ref(),
            input.first_kern_groups_json.as_ref(),
            input.second_kern_groups_json.as_ref(),
        )
        .ok_or_else(|| "glyph rename transaction: invalid kerning payload".to_string())?;
        if !apply_kerning_fields_to_font(
            &mut candidate_native.masters,
            &mut candidate_native.format_specific,
            &mut candidate_native.first_kern_groups,
            &mut candidate_native.second_kern_groups,
            parsed,
        ) {
            return Err("glyph rename transaction: kerning masters mismatch".to_string());
        }
    }
    if input.refresh_axes {
        if let Some(axes_val) = input.axes_json.as_ref() {
            candidate_native.axes = json_error::read(axes_val).map_err(|(error, place)| {
                format!("glyph rename transaction: invalid axes: {error}; path {place}")
            })?;
        }
    }

    let sharded = has_any_glyph_shards();
    let mut pending_renames: Vec<GlyphRename> = Vec::with_capacity(input.glyph_renames.len());
    for rename in input.glyph_renames {
        if !candidate_index.contains_key(&rename.old_name)
            && (rebuilt_from_post_rename_ydoc || sharded)
        {
            if let Some(parsed) = input
                .renamed_glyph_snapshots
                .and_then(|m| m.get(&rename.new_name))
            {
                replace_glyph_in_native_font(
                    &mut candidate_native,
                    &mut candidate_index,
                    &rename.new_name,
                    Some(parsed.clone()),
                );
            }
        } else {
            pending_renames.push(GlyphRename {
                old_name: rename.old_name.clone(),
                new_name: rename.new_name.clone(),
            });
        }
    }
    let empty_renamed = HashMap::new();
    if !pending_renames.is_empty()
        && !rename_glyph_entries_in_native_font(
            &mut candidate_native,
            &mut candidate_index,
            &pending_renames,
            input.renamed_glyph_snapshots.unwrap_or(&empty_renamed),
        )
    {
        return Err(
            "glyph rename transaction: rename target is absent from canonical cache".to_string(),
        );
    }

    for (target, parsed_layer) in input.changed_layer_snapshots {
        let Some(parsed_layer) = parsed_layer else {
            continue;
        };
        if let Some(&idx) = candidate_index.get(&target.glyph_name) {
            if let Some(glyph) = candidate_native.glyphs.get_by_index_mut(idx) {
                if let Some(slot) = glyph
                    .layers
                    .iter_mut()
                    .find(|l| l.id.as_deref() == Some(target.layer_id.as_str()))
                {
                    *slot = parsed_layer.clone();
                } else {
                    glyph.layers.push(parsed_layer.clone());
                }
            }
        }
    }

    for (glyph_name, parsed_glyph) in input.changed_glyph_snapshots {
        if !replace_glyph_in_native_font(
            &mut candidate_native,
            &mut candidate_index,
            glyph_name,
            parsed_glyph.clone(),
        ) {
            return Err(format!(
                "glyph rename transaction: missing glyph {}",
                glyph_name
            ));
        }
    }

    if input.refresh_features {
        candidate_native.features = match input.features_json.as_ref() {
            Some(val) => native_features_from_json(val)
                .ok_or_else(|| "glyph rename transaction: invalid features payload".to_string())?,
            None => babelfont::Features::default(),
        };
    }

    rewrite_component_references_for_renames_native(&mut candidate_native, input.glyph_renames);
    validate_component_references_native(
        &candidate_native,
        input.glyph_renames,
        &pre_existing_missing,
    )?;

    Ok((candidate_native, candidate_index))
}

/// Applies rename snapshots to private caches and publishes them only after
/// native component and feature validation succeeds.
/// CW-05: called after dropping `Y_DOC` so cache mutexes are never nested under `Y_DOC`.
fn apply_glyph_rename_transaction(input: RenameTransactionInput<'_>) -> Result<(), JsValue> {
    let mut rebuilt_from_post_rename_ydoc = false;
    let cached_native = if FONT_CACHE_EPOCH.load(Ordering::Relaxed)
        == FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed)
    {
        lock_unpoisoned(&FONT_CACHE).as_ref().cloned()
    } else {
        None
    };
    let font = match cached_native {
        Some(cached) => cached,
        None => {
            rebuilt_from_post_rename_ydoc = true;
            if LOCAL_SPARSE_BACKED_FONT.load(Ordering::Relaxed)
                && lock_unpoisoned(&FONT_CACHE).is_some()
            {
                merge_ydoc_set_into_font_cache()?;
                lock_unpoisoned(&FONT_CACHE)
                    .as_ref()
                    .cloned()
                    .ok_or_else(|| JsValue::from_str("No font loaded. Open a font first."))?
            } else {
                Arc::new(stream_native_font_from_ydoc_set()?)
            }
        }
    };
    let (candidate_native, candidate_index) =
        apply_glyph_rename_transaction_native(&font, rebuilt_from_post_rename_ydoc, &input)
            .map_err(err_to_js)?;
    validate_feature_font(&candidate_native)?;
    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = Some(candidate_index);
    *lock_unpoisoned(&FONT_CACHE) = Some(Arc::new(candidate_native));
    clear_active_subset_caches_for_closure_invalidation();
    let next_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;
    FONT_CACHE_BUILT_AT_EPOCH.store(next_epoch, Ordering::Relaxed);
    glyph_outlines::clear_outline_cache();
    if input.has_non_glyph_order_top_level_edits {
        invalidate_top_level_caches()?;
    }
    Ok(())
}

fn replace_layer_in_font_cache_str(
    font: &mut babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
    new_layer_json: Option<&serde_json::Value>,
) -> Result<bool, String> {
    let Some(glyph_index) = font
        .glyphs
        .iter()
        .position(|glyph| glyph.name.as_str() == glyph_name)
    else {
        return Ok(false);
    };

    let glyph = &mut font.glyphs[glyph_index];
    let layer_index = glyph
        .layers
        .iter()
        .position(|layer| layer.id.as_deref() == Some(layer_id));

    match new_layer_json {
        Some(layer_json) => {
            if let Some(index) = layer_index {
                apply_sparse_layer_json_to_cached_layer_str(
                    &mut glyph.layers[index],
                    glyph_name,
                    layer_id,
                    layer_json,
                )?;
            } else {
                validate_drawing_identity(layer_id, layer_json).map_err(|error| {
                    format!(
                        "Layer deserialization error for {}::{}: {}",
                        glyph_name, layer_id, error
                    )
                })?;
                let mut layer: babelfont::Layer = deserialize_json(layer_json).map_err(|e| {
                    format!(
                        "Layer deserialization error for {}::{}: {}",
                        glyph_name, layer_id, e
                    )
                })?;
                if layer_json
                    .get("_offsetApplied")
                    .and_then(serde_json::Value::as_bool)
                    == Some(true)
                {
                    counterpunch_core::metrics::set_drawing_offset(&mut layer, 0.0);
                } else if let Some(off) = layer_json
                    .get("offset")
                    .and_then(serde_json::Value::as_f64)
                    .filter(|v| v.is_finite())
                {
                    counterpunch_core::metrics::set_drawing_offset(&mut layer, off);
                }
                glyph.layers.push(layer);
            }
            Ok(true)
        }
        None => {
            if let Some(index) = layer_index {
                glyph.layers.remove(index);
                return Ok(true);
            }
            Ok(false)
        }
    }
}

fn replace_layer_in_font_cache(
    font: &mut babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
    new_layer_json: Option<&serde_json::Value>,
) -> Result<bool, JsValue> {
    replace_layer_in_font_cache_str(font, glyph_name, layer_id, new_layer_json)
        .map_err(|error| JsValue::from_str(&error))
}

/// A whole stored drawing as a Babelfont layer. Its identity is checked.
/// `location` and `smart_component_location` stay objects: on a whole
/// `Layer` they deserialize from a map (Babelfont's `*_from_map` helpers).
/// Only `layer_field_from_json`, which reads the bare `DesignLocation`
/// field, needs them as pairs.
#[cfg(test)]
fn stored_layer_from_json(
    glyph_name: &str,
    layer_id: &str,
    layer_json: &serde_json::Value,
) -> Result<babelfont::Layer, JsValue> {
    let error = |detail: String| {
        JsValue::from_str(&format!(
            "Layer deserialization error for {}::{}: {}",
            glyph_name, layer_id, detail
        ))
    };
    validate_drawing_identity(layer_id, layer_json).map_err(error)?;
    deserialize_json(layer_json).map_err(|e| error(e.to_string()))
}

#[cfg(test)]
mod stored_layer_location_tests {
    use super::*;

    #[test]
    fn a_stored_free_drawing_keeps_its_location() {
        let stored = serde_json::json!({
            "id": "free-1",
            "width": 500,
            "master": {"type": "FreeFloating"},
            "location": {"wght": 300},
            "shapes": []
        });
        let layer = stored_layer_from_json("p", "free-1", &stored)
            .unwrap_or_else(|_| panic!("a free drawing with a location must read"));
        let location = serde_json::to_value(&layer)
            .expect("serialize layer")
            .get("location")
            .cloned();
        assert_eq!(location, Some(serde_json::json!({"wght": 300.0})));
    }
}

fn replace_parsed_layer_in_font_cache_indexed(
    font: &mut babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
    new_layer: Option<babelfont::Layer>,
    glyph_index_map: Option<&HashMap<String, usize>>,
) -> bool {
    let Some(glyph_pos) = find_glyph_position_indexed(font, glyph_name, glyph_index_map) else {
        return false;
    };
    let glyph = &mut font.glyphs[glyph_pos];
    let layer_index = glyph
        .layers
        .iter()
        .position(|layer| layer.id.as_deref() == Some(layer_id));
    match (new_layer, layer_index) {
        (Some(layer), Some(index)) => {
            glyph.layers[index] = layer;
            true
        }
        (Some(layer), None) => {
            glyph.layers.push(layer);
            true
        }
        (None, Some(index)) => {
            glyph.layers.remove(index);
            true
        }
        (None, None) => false,
    }
}

#[cfg(test)]
fn replace_parsed_layer_in_font_cache(
    font: &mut babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
    new_layer: Option<babelfont::Layer>,
) -> bool {
    replace_parsed_layer_in_font_cache_indexed(font, glyph_name, layer_id, new_layer, None)
}

/// Put a whole drawing read from the Y.Doc into the font cache, or remove
/// it. Unlike `replace_layer_in_font_cache`, which lays a partial preview
/// drawing over the cached one, this replaces the cached drawing: nothing
/// the stored drawing lacks survives from the cache.
#[cfg(test)]
fn replace_stored_layer_in_font_cache(
    font: &mut babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
    new_layer_json: Option<&serde_json::Value>,
) -> Result<bool, JsValue> {
    let parsed = match new_layer_json {
        Some(layer_json) => Some(stored_layer_from_json(glyph_name, layer_id, layer_json)?),
        None => None,
    };
    Ok(replace_parsed_layer_in_font_cache(
        font, glyph_name, layer_id, parsed,
    ))
}

fn layout_closure_cache_key(font_revision: &str, subset_key: &str) -> String {
    format!("{}::{}", font_revision, subset_key)
}

fn prune_layout_closure_cache_for_subset(
    cache: &mut HashMap<String, Vec<String>>,
    subset_key: &str,
    pinned_keys: &[Option<&str>],
) {
    let suffix = format!("::{}", subset_key);
    cache.retain(|cache_key, _| {
        !cache_key.ends_with(&suffix)
            || pinned_keys
                .iter()
                .any(|pinned| *pinned == Some(cache_key.as_str()))
    });
}

/// Snapshot of worker-side font & Yjs cache residency for runtime 1-copy diagnostics.
pub(crate) struct WorkerMemoryCacheStats {
    pub font_cache_present: bool,
    pub ydoc_present: bool,
    pub live_glyph_doc_count: usize,
    pub dormant_shard_count: usize,
}

pub(crate) fn worker_memory_cache_stats() -> WorkerMemoryCacheStats {
    let font_cache_present = lock_unpoisoned(&FONT_CACHE).is_some();
    let ydoc_present = lock_unpoisoned(&Y_DOC).is_some();
    let live_glyph_doc_count = lock_unpoisoned(&GLYPH_DOCS).len();
    let dormant_shard_count = lock_unpoisoned(&DORMANT_GLYPH_STATES).len();
    WorkerMemoryCacheStats {
        font_cache_present,
        ydoc_present,
        live_glyph_doc_count,
        dormant_shard_count,
    }
}

/// CW-32: Attempt to patch `FILTERED_FONT_CACHE` in place from `SHARED_ACTIVE_FONT`
/// after `SUBSET_FONT_CACHE` was patched in place for an in-subset outline edit.
/// Preserves CW-05 non-nested mutex discipline and CW-40 atomic rollback:
/// returns `true` (with `entry.cache_epoch = next_epoch`) on success, or `false`
/// on bail-out so the caller drops `FILTERED_FONT_CACHE` and bumps `FILTER_EPOCH`.
fn try_patch_filtered_font_cache_from_shared(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    expected_subset_key: &str,
    changed_glyphs: &[String],
    patched_subset_names: &[String],
    prev_epoch: u64,
    next_epoch: u64,
) -> bool {
    let patched_subset_set: HashSet<&str> =
        patched_subset_names.iter().map(String::as_str).collect();

    let dirty_names: Vec<&str> = changed_glyphs.iter().map(String::as_str).collect();
    try_commit_filtered_font_cache_patch(
        expected_subset_key,
        &dirty_names,
        Some(prev_epoch),
        Some(next_epoch),
        Some(shared.publish_seq),
        |base_arc| {
            let mut layer_updates: Vec<(LayerTarget, &babelfont::Layer)> = Vec::new();
            let mut seen_glyphs: HashSet<&str> = HashSet::new();

            for name in changed_glyphs {
                if !seen_glyphs.insert(name.as_str()) {
                    continue;
                }
                let in_patched_subset = patched_subset_set.contains(name.as_str());
                let filtered_glyph = base_arc.glyphs.get(name.as_str());
                if !in_patched_subset && filtered_glyph.is_none() {
                    continue;
                }
                let Some(filtered_glyph) = filtered_glyph else {
                    // Glyph is in SUBSET_FONT_CACHE (e.g. unexported component) but was
                    // decomposed & dropped from FILTERED_FONT_CACHE by RetainGlyphs.
                    return Ok::<_, std::convert::Infallible>(None);
                };
                let Some(new_glyph) = shared.get_glyph(name.as_str()) else {
                    return Ok(None);
                };
                if new_glyph.exported != filtered_glyph.exported {
                    return Ok(None);
                }
                let filtered_resting_count = filtered_glyph
                    .layers
                    .iter()
                    .filter(|l| !l.is_background)
                    .count();
                let mut new_resting_count = 0usize;
                let mut seen_layer_ids: HashSet<&str> = HashSet::new();
                for layer in &new_glyph.layers {
                    if layer.is_background {
                        continue;
                    }
                    new_resting_count += 1;
                    let Some(layer_id) = layer.id.as_deref() else {
                        return Ok(None);
                    };
                    if !seen_layer_ids.insert(layer_id) {
                        return Ok(None);
                    }
                    layer_updates.push((
                        LayerTarget {
                            glyph_name: name.clone(),
                            layer_id: layer_id.to_string(),
                        },
                        layer,
                    ));
                }
                if new_resting_count != filtered_resting_count {
                    return Ok(None);
                }
            }

            if layer_updates.is_empty() {
                return Ok(None);
            }

            let parsed_layers = validate_parsed_resting_layer_patches(
                base_arc,
                layer_updates.iter().map(|(target, layer)| (target, *layer)),
            )
            .map(|layers| {
                layers
                    .into_iter()
                    .map(|(target, layer)| (target.clone(), layer))
                    .collect::<Vec<_>>()
            });
            Ok(parsed_layers)
        },
    )
    .unwrap_or(false)
}

/// CW-05 / CW-39 / CW-41 / CW-91 / CW-96: snapshot pinned closure keys sequentially
/// before locking `LAYOUT_CLOSURE_CACHE` so no two cache mutexes overlap, then evict
/// non-pinned closure entries (and pinned main/debug/preview entries when
/// `evict_pinned && intersects`).
fn evict_non_pinned_layout_closures_for_glyphs(changed_glyphs: &[String], evict_pinned: bool) {
    let pinned_main = WorkerCompileCache::lock().layout_closure.last_key.clone();
    let pinned_debug = WorkerCompileCache::lock().layout_closure.last_debug_key.clone();
    let pinned_preview = WorkerCompileCache::lock().layout_closure.last_preview_key.clone();
    let mut evicted_main = false;
    let mut evicted_debug = false;
    let mut evicted_preview = false;
    let mut closure_cache_guard = WorkerCompileCache::lock(); let closure_cache = &mut closure_cache_guard.layout_closure.entries;
    closure_cache.retain(|key, glyphs| {
        let intersects = glyphs
            .iter()
            .any(|g| changed_glyphs.iter().any(|c| c == g));
        let is_main = pinned_main.as_deref() == Some(key.as_str());
        let is_debug = pinned_debug.as_deref() == Some(key.as_str());
        let is_preview = pinned_preview.as_deref() == Some(key.as_str());
        if is_main || is_debug || is_preview {
            if evict_pinned && intersects {
                if is_main {
                    evicted_main = true;
                }
                if is_debug {
                    evicted_debug = true;
                }
                if is_preview {
                    evicted_preview = true;
                }
                return false;
            }
            return true;
        }
        !intersects
    });
    drop(closure_cache_guard);
    if evicted_main {
        WorkerCompileCache::lock().layout_closure.last_key = None;
    }
    if evicted_debug {
        WorkerCompileCache::lock().layout_closure.last_debug_key = None;
    }
    if evicted_preview {
        WorkerCompileCache::lock().layout_closure.last_preview_key = None;
    }
    WorkerCompileCache::lock().layout_closure.last_primed_subset = None;
}

/// Synchronize worker derived caches after main-thread `DOC_STORE` updated
/// `SHARED_ACTIVE_FONT` in unified 1-copy shared-memory mode.
/// Leaves `FONT_CACHE`, `Y_DOC`, `GLYPH_DOCS`, and `DORMANT_GLYPH_STATES` empty.
///
/// CW-5: When `!meta_changed` and only specific `changed_glyphs` changed,
/// patches `SUBSET_FONT_CACHE` in place and preserves `LAST_COMPILED_TTF_CACHE`
/// on off-subset edits (and keeps `SUBSET_FONT_CACHE` warm for in-subset edits
/// while invalidating `LAST_COMPILED_TTF_CACHE` so the post-commit compile runs
/// full `fontc`, preserving 100% Overlay-to-Full-Compile Point-Identity).
/// Check whether a pure glyph-catalog topology mutation (`glyph-rename`,
/// `glyph-delete`, `glyph-add`) touching `changed_glyphs` is strictly outside
/// all warm subset, header, compiled-TTF, filtered-font, kerning, and FEA
/// caches so every derived cache can be preserved across the mutation.
fn can_preserve_caches_for_off_subset_glyph_topology(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    changed_glyphs: &[String],
) -> bool {
    if changed_glyphs.is_empty() {
        return false;
    }
    let touched: HashSet<&str> = changed_glyphs.iter().map(String::as_str).collect();

    // Single-lock atomic check across compiled_ttf, subset_header, subset_font, filtered_font.
    let any_warm = {
        let cache = WorkerCompileCache::lock();

        // 1. compiled_ttf
        let ttf_warm = if let Some(entry) = cache.compiled_ttf.as_ref() {
            if changed_glyphs
                .iter()
                .any(|name| entry.name_to_gid.contains_key(name.as_str()))
            {
                return false;
            }
            if entry.subset_key.is_empty()
                || entry
                    .subset_key
                    .split('\u{1F}')
                    .any(|k| touched.contains(k))
            {
                return false;
            }
            if let Some(ref state) = entry.committed_patch_state {
                if state.glyph_signatures.iter().any(|(gname, sig)| {
                    touched.contains(gname.as_str())
                        || sig
                            .component_refs
                            .iter()
                            .any(|r| touched.contains(r.as_str()))
                }) {
                    return false;
                }
            }
            true
        } else {
            false
        };

        // 2. subset_header
        let header_warm = if let Some(entry) = cache.warm_subset_header(shared.header_revision) {
            if entry.subset_key.is_empty()
                || entry
                    .subset_key
                    .split('\u{1F}')
                    .any(|k| touched.contains(k))
            {
                return false;
            }
            if entry
                .retained_glyph_names
                .iter()
                .any(|n| touched.contains(n.as_str()))
            {
                return false;
            }
            if entry.glyph_topology.iter().any(|(gname, (_, refs))| {
                touched.contains(gname.as_str())
                    || refs.iter().any(|r| touched.contains(r.as_str()))
            }) {
                return false;
            }
            if changed_glyphs
                .iter()
                .any(|name| entry.decomposed_component_deps.contains(name.as_str()))
            {
                return false;
            }
            if entry
                .first_kern_groups
                .iter()
                .chain(entry.second_kern_groups.iter())
                .any(|(_, members)| members.iter().any(|m| touched.contains(m.as_str())))
            {
                return false;
            }
            if entry.pruned_masters.iter().any(|m| {
                m.kerning
                    .keys()
                    .any(|(l, r)| touched.contains(l.as_str()) || touched.contains(r.as_str()))
            }) {
                return false;
            }
            true
        } else {
            false
        };

        // 3. subset_font
        let subset_warm = if let Some(ref entry) = cache.subset_font {
            let subset_key = &entry.subset_key;
            let subset_font = &entry.font;
            if subset_key.is_empty() || subset_key.split('\u{1F}').any(|k| touched.contains(k)) {
                return false;
            }
            if changed_glyphs
                .iter()
                .any(|name| subset_font.glyphs.get(name.as_str()).is_some())
            {
                return false;
            }
            let mut visited: HashSet<&str> = HashSet::new();
            let mut stack: Vec<&str> = subset_font
                .glyphs
                .iter()
                .map(|g| g.name.as_str())
                .collect();
            while let Some(curr) = stack.pop() {
                if !visited.insert(curr) {
                    continue;
                }
                if let Some(sg) = subset_font
                    .glyphs
                    .get(curr)
                    .or_else(|| shared.get_glyph(curr))
                {
                    for l in &sg.layers {
                        if l.is_background {
                            continue;
                        }
                        for s in &l.shapes {
                            if let babelfont::Shape::Component(c) = s {
                                if touched.contains(c.reference.as_str()) {
                                    return false;
                                }
                                if !visited.contains(c.reference.as_str()) {
                                    stack.push(c.reference.as_str());
                                }
                            }
                        }
                    }
                }
            }
            true
        } else {
            false
        };

        if !ttf_warm && !header_warm && !subset_warm {
            return false;
        }

        // 4. filtered_font
        if let Some(entry) = cache.filtered_font.as_ref() {
            if changed_glyphs
                .iter()
                .any(|name| entry.font.glyphs.get(name.as_str()).is_some())
            {
                return false;
            }
        }
        true
    };
    if !any_warm {
        return false;
    }

    // 5. GSUB_CLOSURE_GRAPH_CACHE / active FEA
    {
        if let Some(graph) = get_or_build_gsub_closure_graph_from_shared(shared) {
            if changed_glyphs
                .iter()
                .any(|name| graph.may_affect_fea(name.as_str()))
            {
                return false;
            }
        } else if !shared.header.features.features.is_empty()
            || !shared.header.features.prefixes.is_empty()
        {
            return false;
        }
    }

    true
}

/// Check whether a `glyphOrder`-only `font-core` packet (`changed_glyphs.is_empty()`
/// with unchanged `header_revision`) leaves all retained glyphs in `compiled_ttf`
/// (and `subset_header` if warm) present in `shared` in unchanged relative order.
fn can_preserve_caches_for_glyph_order_only(snap: &CompileSnapshot) -> bool {
    if snap.header_revision == 0 {
        return false;
    }
    let shared = snap.shared();
    let cache = WorkerCompileCache::lock();
    let Some(entry) = cache.compiled_ttf.as_ref() else {
        return false;
    };
    if !matches!(entry.overlay, CompiledTtfOverlayKind::Clean)
        || entry.header_revision != snap.header_revision
    {
        return false;
    }
    if let Some(ref state) = entry.committed_patch_state {
        if compute_non_kerning_header_fp(shared) != state.non_kerning_header_fp {
            return false;
        }
    }
    if let Some(ref hdr) = cache.subset_header {
        if hdr.header_revision != snap.header_revision {
            return false;
        }
        let mut prev_idx: Option<usize> = None;
        for name in &hdr.retained_glyph_names {
            if name.as_str() == ".notdef" {
                continue;
            }
            let Some(&idx) = shared.glyph_index.get(name.as_str()) else {
                return false;
            };
            if prev_idx.is_some_and(|p| idx <= p) {
                return false;
            }
            prev_idx = Some(idx);
        }
    }
    let mut prev_entry_idx: Option<usize> = None;
    for name in entry.glyph_order.iter() {
        let s = name.as_str();
        if s == ".notdef" || s.contains(".VAR.") {
            continue;
        }
        let Some(idx) = shared.glyph_index.get(s).copied().or_else(|| {
            shared
                .glyphs
                .iter()
                .position(|g| g.production_name.as_deref() == Some(s))
        }) else {
            return false;
        };
        if prev_entry_idx.is_some_and(|p| idx <= p) {
            return false;
        }
        prev_entry_idx = Some(idx);
    }
    true
}

/// Check whether any glyph in `changed_glyphs` may affect active FEA rules
/// (using the warm `gsub_closure_graph`, or conservatively `true` when cold).
fn changed_glyphs_may_affect_fea(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    changed_glyphs: &[String],
) -> bool {
    let graph_opt = WorkerCompileCache::lock().gsub_closure_graph.clone();
    if let Some(graph) = graph_opt {
        changed_glyphs.iter().any(|name| {
            graph.may_affect_fea(name.as_str())
                || shared
                    .get_glyph(name.as_str())
                    .and_then(|g| g.production_name.as_deref())
                    .is_some_and(|pn| graph.may_affect_fea(pn))
        })
    } else {
        true
    }
}

/// Check whether newly referenced off-subset component targets (plus their
/// transitive component dependencies) can be appended at the end of `base_glyph_order`
/// (GIDs `N..N+k-1`) without affecting `GSUB`, `GPOS` kerning, or existing GIDs `0..N-1`.
///
/// Returns `Some(added_glyphs)` in deterministic order if all preconditions hold,
/// or `None` to fall back cleanly to full `fontc`.
fn collect_appendable_component_deps(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    is_already_in_subset: impl Fn(&str, Option<&str>) -> bool,
    header_stations: Option<&HashSet<&str>>,
    new_refs: &[SmolStr],
    gsub_graph: Option<&gsub_closure::GsubClosureGraph>,
) -> Option<Vec<SmolStr>> {
    const MAX_APPENDED_COMPONENT_GLYPHS: usize = 16;

    // Pre-check: if font has FEA and GSUB closure graph is cold, bail out conservatively.
    if gsub_graph.is_none()
        && (!shared.header.features.features.is_empty()
            || !shared.header.features.prefixes.is_empty())
    {
        return None;
    }

    let mut added: Vec<SmolStr> = Vec::new();
    let mut visited: HashSet<SmolStr> = HashSet::new();
    let mut stack: Vec<SmolStr> = Vec::new();

    for r in new_refs {
        let ref_glyph = shared.get_glyph(r.as_str())?;
        if !ref_glyph.exported {
            return None;
        }
        if !is_already_in_subset(r.as_str(), ref_glyph.production_name.as_deref())
            && visited.insert(r.clone())
        {
            stack.push(r.clone());
        }
    }

    while let Some(dep_name) = stack.pop() {
        let dep_glyph = shared.get_glyph(dep_name.as_str())?;
        if !dep_glyph.exported {
            return None;
        }
        let sig = compute_glyph_patch_signature(dep_glyph);
        if sig.has_component_axes
            || sig.has_smart_component_axes
            || sig.has_fip001_or_smart
            || sig.has_feature_variation
            || sig.has_multi_var_rulesets
            || sig.has_compile_filter_attrs
        {
            return None;
        }
        // Reject stroked paths on appended component targets.
        let has_stroked = dep_glyph.layers.iter().any(|l| {
            !l.is_background
                && l.shapes.iter().any(|s| {
                    matches!(
                        s,
                        babelfont::Shape::Path(p)
                            if counterpunch_core::expand_strokes::path_has_stroke(p)
                    )
                })
        });
        if has_stroked {
            return None;
        }
        // Reject missing stations relative to warm `subset_header.pruned_masters`.
        if let Some(stations) = header_stations {
            if dep_glyph
                .layers
                .iter()
                .any(|l| layer_targets_missing_station(l, stations))
            {
                return None;
            }
        }
        // Reject any FEA interaction.
        if let Some(graph) = gsub_graph {
            if graph.may_affect_fea(dep_name.as_str())
                || dep_glyph
                    .production_name
                    .as_deref()
                    .is_some_and(|pn| graph.may_affect_fea(pn))
            {
                return None;
            }
        }
        // Reject any kerning / kern-group interaction.
        let in_kern_group = shared
            .header
            .first_kern_groups
            .values()
            .chain(shared.header.second_kern_groups.values())
            .any(|members| members.iter().any(|m| m.as_str() == dep_name.as_str()));
        if in_kern_group {
            return None;
        }
        let in_kerning_pairs = shared.header.masters.iter().any(|m| {
            m.kerning
                .keys()
                .chain(m.kerning_rtl.keys())
                .any(|(l, r)| l.as_str() == dep_name.as_str() || r.as_str() == dep_name.as_str())
        });
        if in_kerning_pairs {
            return None;
        }

        added.push(dep_name);
        if added.len() > MAX_APPENDED_COMPONENT_GLYPHS {
            return None;
        }

        for sub_ref in &sig.component_refs {
            let sub_glyph = shared.get_glyph(sub_ref.as_str())?;
            if !sub_glyph.exported {
                return None;
            }
            if !is_already_in_subset(sub_ref.as_str(), sub_glyph.production_name.as_deref())
                && visited.insert(sub_ref.clone())
            {
                stack.push(sub_ref.clone());
            }
        }
    }

    if added.is_empty() {
        return None;
    }

    // Reject if any appended glyph has an external `metric_left` dependency.
    for dep_name in &added {
        let dep_glyph = shared.get_glyph(dep_name.as_str())?;
        if let Some(raw_metric) = format_specific_string(
            &dep_glyph.format_specific,
            GLYPHS_GLYPH_METRIC_LEFT_KEY,
        ) {
            let mut known: HashSet<&str> = added.iter().map(SmolStr::as_str).collect();
            for r in new_refs {
                known.insert(r.as_str());
            }
            if let Some(mdep) = extract_metric_dep_glyph_name(raw_metric.as_str(), &known) {
                let mdep_prod = shared
                    .get_glyph(mdep.as_str())
                    .and_then(|g| g.production_name.as_deref());
                if !visited.contains(mdep.as_str()) && !is_already_in_subset(mdep.as_str(), mdep_prod)
                {
                    return None;
                }
            }
        }
    }

    Some(added)
}

#[wasm_bindgen]
pub fn sync_shared_font_on_worker(
    changed_glyphs_json: &str,
    meta_changed: bool,
    invalidate_layout_closure: Option<bool>,
    clear_outlines: Option<bool>,
    clear_ligature_outlines_only: Option<bool>,
    glyph_topology_only: Option<bool>,
) -> Result<String, JsValue> {
    let changed_glyphs: Vec<String> = if changed_glyphs_json.is_empty()
        || changed_glyphs_json == "[]"
        || changed_glyphs_json == "null"
    {
        Vec::new()
    } else {
        serde_json::from_str(changed_glyphs_json)
            .map_err(|e| JsValue::from_str(&format!("sync_shared_font_on_worker: {e}")))?
    };

    // Ensure duplicate worker caches stay empty in unified mode.
    *lock_unpoisoned(&FONT_CACHE) = None;
    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;

    let snapshot = CompileSnapshot::load_active();
    if let Some(ref snap) = snapshot {
        WorkerCompileCache::lock().observe_publish_seq(snap.publish_seq);
    }

    // Unified off-subset pure glyph catalog mutation (`glyph-rename`, `glyph-delete`,
    // `glyph-add`, and their undo/redo): lifted ABOVE `meta_changed` so off-subset
    // topology mutations ALWAYS take the 0 ms preservation path regardless of
    // whether `meta_changed` is true or false.
    if glyph_topology_only.unwrap_or(false) && !changed_glyphs.is_empty() {
        if let Some(ref snap) = snapshot {
            if can_preserve_caches_for_off_subset_glyph_topology(snap.shared(), &changed_glyphs) {
                glyph_outlines::clear_outline_cache_for_glyphs(
                    changed_glyphs.iter().map(String::as_str),
                );
                evict_non_pinned_layout_closures_for_glyphs(&changed_glyphs, true);
                let prev_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
                let next_epoch = prev_epoch + 1;
                FONT_CACHE_BUILT_AT_EPOCH.store(next_epoch, Ordering::Relaxed);
                rotate_debug_font_caches_for_document_epoch(next_epoch);
                clear_preview_overlay_internal();
                reconcile_off_subset_compiled_caches(
                    prev_epoch,
                    next_epoch,
                    &changed_glyphs,
                    Some(snap.publish_seq),
                );
                return Ok(format!(
                    r#"{{"ok":true,"epoch":{next_epoch},"changedGlyphs":{},"layoutClosureCleared":false}}"#,
                    changed_glyphs.len()
                ));
            }
        }
    }

    if meta_changed || changed_glyphs.is_empty() || snapshot.is_none() {
        // Preserve all caches on `glyphOrder`-only `font-core` packets
        // (`changed_glyphs.is_empty()` with unchanged `header_revision`) when all
        // retained glyphs are still present in unchanged relative order.
        if changed_glyphs.is_empty() && invalidate_layout_closure != Some(true) {
            if let Some(ref snap) = snapshot {
                if can_preserve_caches_for_glyph_order_only(snap) {
                    let prev_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
                    let next_epoch = prev_epoch + 1;
                    FONT_CACHE_BUILT_AT_EPOCH.store(next_epoch, Ordering::Relaxed);
                    rotate_debug_font_caches_for_document_epoch(next_epoch);
                    clear_preview_overlay_internal();
                    reconcile_off_subset_compiled_caches(
                        prev_epoch,
                        next_epoch,
                        &[],
                        Some(snap.publish_seq),
                    );
                    return Ok(format!(
                        r#"{{"ok":true,"epoch":{next_epoch},"changedGlyphs":0,"layoutClosureCleared":false}}"#
                    ));
                }
            }
        }
        let shared_guard = snapshot.as_ref().map(|s| s.shared());
        let should_invalidate_closure =
            invalidate_layout_closure.unwrap_or(true) || shared_guard.is_none();
        let should_clear_outlines = clear_outlines.unwrap_or(true) || shared_guard.is_none();
        // CW-9 / CW-26: Broaden `kerning_only_candidate` to `kerning_meta_candidate`
        // so both pure kerning-only metadata edits AND combined kerning+glyph edits
        // (such as `component-add` enabling `automaticAlignment` and updating
        // `first_kern_groups` in the same transaction) update `SUBSET_HEADER_CACHE`
        // in place and preserve `LAST_COMPILED_TTF_CACHE` / `LAYOUT_CLOSURE_CACHE`
        // whenever metadata changes are strictly kerning-only and glyph topology is
        // closed-exported or appendable.
        let kerning_meta_candidate = meta_changed
            && !should_clear_outlines
            && clear_ligature_outlines_only.unwrap_or(false)
            && shared_guard.is_some()
            && (!should_invalidate_closure || !changed_glyphs.is_empty());
        let mut kerning_only_unchanged_for_retained: Option<HashSet<SmolStr>> = None;
        let mut prev_subset_kerning: Option<PrevSubsetKerning> = None;
        let mut updated_header_in_place = false;
        if kerning_meta_candidate {
            if let Some(shared) = shared_guard {
                let new_non_kerning_header_fp = compute_non_kerning_header_fp(shared);
                let gsub_graph_for_append = if !changed_glyphs.is_empty() {
                    get_or_build_gsub_closure_graph_from_shared(shared)
                } else {
                    None
                };
                let mut cache = WorkerCompileCache::lock();
                cache.clear_subset_font();
                let current_feat_ep = cache.features_epoch;
                let updated_in_place = if let Some(entry) = cache.subset_header.as_mut() {
                    let masters_match = entry.features_epoch == current_feat_ep
                        && entry.pruned_masters.len() == shared.header.masters.len()
                        && entry
                            .pruned_masters
                            .iter()
                            .zip(shared.header.masters.iter())
                            .all(|(a, b)| a.id == b.id);
                    let metadata_diff_is_kerning_only = if changed_glyphs.is_empty() {
                        entry
                            .non_kerning_header_fp
                            .map_or(true, |fp| fp == new_non_kerning_header_fp)
                    } else {
                        entry.non_kerning_header_fp == Some(new_non_kerning_header_fp)
                    };
                    if masters_match && metadata_diff_is_kerning_only {
                        let mut topology_changed = false;
                        let mut updated_refs: Vec<(SmolStr, Vec<SmolStr>)> = Vec::new();
                        let mut appended_header_glyphs: Vec<(SmolStr, bool, Vec<SmolStr>)> =
                            Vec::new();
                        if !changed_glyphs.is_empty() {
                            let header_stations: HashSet<&str> = entry
                                .pruned_masters
                                .iter()
                                .map(|m| m.id.as_str())
                                .collect();
                            for name in &changed_glyphs {
                                if let Some((was_exported, prev_refs)) =
                                    entry.glyph_topology.get(name.as_str())
                                {
                                    if let Some(new_glyph) = shared.get_glyph(name.as_str()) {
                                        let station_missing = new_glyph.layers.iter().any(|l| {
                                            layer_targets_missing_station(l, &header_stations)
                                        });
                                        if new_glyph.exported != *was_exported || station_missing {
                                            topology_changed = true;
                                            break;
                                        }
                                        let new_refs = collect_component_refs(new_glyph);
                                        if new_refs != *prev_refs {
                                            let closed_exported_swap = *was_exported
                                                && new_glyph.exported
                                                && new_refs.iter().all(|r| {
                                                    entry
                                                        .glyph_topology
                                                        .get(r.as_str())
                                                        .is_some_and(|(exp, _)| *exp)
                                                });
                                            if closed_exported_swap {
                                                updated_refs
                                                    .push((SmolStr::new(name.as_str()), new_refs));
                                            } else if *was_exported && new_glyph.exported {
                                                if let Some(added) =
                                                    collect_appendable_component_deps(
                                                        shared,
                                                        |r, _| {
                                                            entry
                                                                .glyph_topology
                                                                .get(r)
                                                                .is_some_and(|(exp, _)| *exp)
                                                        },
                                                        Some(&header_stations),
                                                        &new_refs,
                                                        gsub_graph_for_append.as_deref(),
                                                    )
                                                {
                                                    updated_refs.push((
                                                        SmolStr::new(name.as_str()),
                                                        new_refs,
                                                    ));
                                                    for dep_name in added {
                                                        if let Some(dep_g) =
                                                            shared.get_glyph(dep_name.as_str())
                                                        {
                                                            appended_header_glyphs.push((
                                                                dep_name,
                                                                dep_g.exported,
                                                                collect_component_refs(dep_g),
                                                            ));
                                                        }
                                                    }
                                                } else {
                                                    topology_changed = true;
                                                    break;
                                                }
                                            } else {
                                                topology_changed = true;
                                                break;
                                            }
                                        }
                                    } else {
                                        topology_changed = true;
                                        break;
                                    }
                                } else {
                                    let in_key = entry.subset_key.is_empty()
                                        || entry
                                            .subset_key
                                            .split('\u{1F}')
                                            .any(|k| k == name.as_str());
                                    let referenced = entry.glyph_topology.values().any(|(_, refs)| {
                                        refs.iter().any(|r| r.as_str() == name.as_str())
                                    });
                                    let in_decomposed =
                                        entry.decomposed_component_deps.contains(name.as_str());
                                    if in_key || referenced || in_decomposed {
                                        topology_changed = true;
                                        break;
                                    }
                                }
                            }
                        }
                        if topology_changed {
                            false
                        } else {
                            let mut retained: HashSet<SmolStr> =
                                entry.retained_glyph_names.iter().cloned().collect();
                            for (dep_name, _, _) in &appended_header_glyphs {
                                retained.insert(dep_name.clone());
                            }
                            let first_kern_groups: Vec<(SmolStr, Vec<SmolStr>)> =
                                prune_kern_groups(&shared.header.first_kern_groups, &retained);
                            let second_kern_groups: Vec<(SmolStr, Vec<SmolStr>)> =
                                prune_kern_groups(&shared.header.second_kern_groups, &retained);
                            let first_group_names: HashSet<&str> = first_kern_groups
                                .iter()
                                .map(|(k, _)| k.as_str())
                                .collect();
                            let second_group_names: HashSet<&str> = second_kern_groups
                                .iter()
                                .map(|(k, _)| k.as_str())
                                .collect();
                            let default_master_id = default_master_id_for_font(&shared.header);
                            let new_pruned_masters = clone_pruned_masters_with_retained(
                                &shared.header.masters,
                                default_master_id,
                                &retained,
                                |name| first_group_names.contains(name),
                                |name| second_group_names.contains(name),
                            );
                            let kerning_rtl_changed =
                                entry.pruned_masters.len() != new_pruned_masters.len()
                                    || entry
                                        .pruned_masters
                                        .iter()
                                        .zip(new_pruned_masters.iter())
                                        .any(|(a, b)| a.kerning_rtl != b.kerning_rtl);
                            if !changed_glyphs.is_empty() && kerning_rtl_changed {
                                false
                            } else {
                                let subset_kerning_unchanged =
                                    entry.first_kern_groups == first_kern_groups
                                        && entry.second_kern_groups == second_kern_groups
                                        && entry.pruned_masters.len() == new_pruned_masters.len()
                                        && entry
                                            .pruned_masters
                                            .iter()
                                            .zip(new_pruned_masters.iter())
                                            .all(|(a, b)| {
                                                a.kerning == b.kerning
                                                    && a.kerning_rtl == b.kerning_rtl
                                                    && a.format_specific == b.format_specific
                                            });
                                let old_pruned_masters = std::mem::replace(
                                    &mut entry.pruned_masters,
                                    new_pruned_masters,
                                );
                                let old_first_kern_groups = std::mem::replace(
                                    &mut entry.first_kern_groups,
                                    first_kern_groups,
                                );
                                let old_second_kern_groups = std::mem::replace(
                                    &mut entry.second_kern_groups,
                                    second_kern_groups,
                                );
                                entry.header_revision = shared.header_revision;
                                for (gname, new_refs) in updated_refs {
                                    if let Some((_, refs_slot)) =
                                        entry.glyph_topology.get_mut(&gname)
                                    {
                                        *refs_slot = new_refs;
                                    }
                                }
                                for (dep_name, dep_exp, dep_refs) in appended_header_glyphs {
                                    if !entry.glyph_topology.contains_key(&dep_name) {
                                        entry.retained_glyph_names.push(dep_name.clone());
                                        entry
                                            .glyph_topology
                                            .insert(dep_name, (dep_exp, dep_refs));
                                    }
                                }
                                if subset_kerning_unchanged {
                                    kerning_only_unchanged_for_retained = Some(retained);
                                } else {
                                    prev_subset_kerning = Some(PrevSubsetKerning {
                                        first_kern_groups: old_first_kern_groups,
                                        second_kern_groups: old_second_kern_groups,
                                        pruned_masters: old_pruned_masters,
                                    });
                                }
                                true
                            }
                        }
                    } else {
                        false
                    }
                } else {
                    false
                };
                if !updated_in_place {
                    cache.subset_header = None;
                }
                updated_header_in_place = updated_in_place;
            } else {
                clear_subset_and_header_caches();
            }
        } else {
            clear_subset_and_header_caches();
        }
        WorkerCompileCache::lock().filtered_font = None;
        let effective_invalidate_closure =
            should_invalidate_closure && !(kerning_meta_candidate && updated_header_in_place);
        if effective_invalidate_closure {
            invalidate_feature_and_closure_caches();
        }
        if should_clear_outlines {
            glyph_outlines::clear_outline_cache();
        } else {
            if clear_ligature_outlines_only.unwrap_or(false) {
                // CW-163: Kerning-only metadata edits affect auto-aligned multi-component
                // ligatures (>= 2 components) without altering simple or 1-component outlines.
                if let Some(shared) = shared_guard {
                    let ligature_names: Vec<&str> = shared
                        .glyphs
                        .iter()
                        .filter(|g| {
                            g.layers.iter().any(|l| {
                                !l.is_background
                                    && l.shapes
                                        .iter()
                                        .filter(|s| matches!(s, babelfont::Shape::Component(_)))
                                        .count()
                                        >= 2
                            })
                        })
                        .map(|g| g.name.as_str())
                        .collect();
                    if !ligature_names.is_empty() {
                        glyph_outlines::clear_outline_cache_for_glyphs(ligature_names);
                    }
                }
            }
            // CW-186: When a single commit/undo packet touches BOTH kerning/group
            // metadata (`clear_ligature_outlines_only == true`) AND a glyph with < 2
            // components (`changed_glyphs` non-empty), clear `changed_glyphs` too so
            // overview tiles never serve stale cached outlines for that glyph.
            if !changed_glyphs.is_empty() {
                glyph_outlines::clear_outline_cache_for_glyphs(
                    changed_glyphs.iter().map(String::as_str),
                );
            }
        }
        let prev_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
        let next_epoch = prev_epoch + 1;
        FONT_CACHE_BUILT_AT_EPOCH.store(next_epoch, Ordering::Relaxed);
        FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
        rotate_debug_font_caches_for_document_epoch(next_epoch);
        clear_preview_overlay_internal();

        // CW-9: On a pure kerning-only or combined kerning+glyph committed edit
        // (no non-kerning header changes and no affected multi-component ligatures),
        // keep `LAST_COMPILED_TTF_CACHE` warm so the committed compile can splice
        // `glyf`/`hmtx` + `GPOS` in < 45ms instead of full `fontc`.
        if kerning_meta_candidate && (updated_header_in_place || changed_glyphs.is_empty()) {
            if let Some(shared) = shared_guard {
                reconcile_kerning_only_compiled_ttf_delta(
                    shared,
                    prev_epoch,
                    next_epoch,
                    kerning_only_unchanged_for_retained.as_ref(),
                    prev_subset_kerning.as_ref(),
                );
                if !changed_glyphs.is_empty() {
                    reconcile_in_subset_compiled_ttf_delta(
                        shared,
                        next_epoch,
                        next_epoch,
                        &changed_glyphs,
                        false,
                        false,
                        false,
                        true,
                    );
                }
            } else {
                invalidate_last_compiled_ttf();
            }
        } else {
            invalidate_last_compiled_ttf();
        }

        return Ok(format!(
            r#"{{"ok":true,"epoch":{next_epoch},"changedGlyphs":{},"layoutClosureCleared":{}}}"#,
            changed_glyphs.len(),
            effective_invalidate_closure
        ));
    }

    let snap = snapshot.as_ref().unwrap();
    let shared = snap.shared();

    let deleted_glyph = changed_glyphs
        .iter()
        .any(|name| shared.get_glyph(name.as_str()).is_none());

    // CW-05: acquire SUBSET_FONT_CACHE alone, patch in-place or drop, then release.
    let (
        subset_cache_was_warm,
        mut subset_cleared,
        patched_subset,
        patched_subset_key,
        patched_subset_names,
        subset_glyph_meta_changed,
        newly_present_names,
        subset_seeds_for_closure,
    ) = {
        let mut cache = WorkerCompileCache::lock();
        let cache_ref = &mut *cache;
        match cache_ref.subset_font.as_mut() {
            Some(entry) => {
                let subset_key = &entry.subset_key;
                let subset_font = &mut entry.font;
                let mut must_clear = false;
                let mut glyph_meta_changed = false;
                let mut patches: Vec<&babelfont::Glyph> = Vec::new();
                let mut appended_subset_glyphs: Vec<babelfont::Glyph> = Vec::new();
                let mut newly_present: HashSet<&str> = HashSet::new();
                for name in &changed_glyphs {
                    let Some(subset_glyph) = subset_font.glyphs.get(name.as_str()) else {
                        if shared.get_glyph(name.as_str()).is_some() {
                            newly_present.insert(name.as_str());
                        }
                        continue;
                    };
                    let Some(new_glyph) = shared.get_glyph(name.as_str()) else {
                        // Glyph was deleted from SHARED_ACTIVE_FONT
                        must_clear = true;
                        break;
                    };
                    if subset_glyph.exported != new_glyph.exported {
                        must_clear = true;
                        break;
                    }
                    let new_refs = collect_component_refs(new_glyph);
                    if collect_component_refs(subset_glyph) != new_refs {
                        // CW-306: Mirror CW-304 on the warm SUBSET_FONT_CACHE path:
                        // swapping components on an exported glyph to targets already
                        // exported in `subset_font.glyphs` does not expand the closed
                        // subset or require non-exported decomposition.
                        let closed_exported_swap = subset_glyph.exported
                            && new_glyph.exported
                            && new_refs.iter().all(|r| {
                                subset_font
                                    .glyphs
                                    .get(r.as_str())
                                    .is_some_and(|g| g.exported)
                            });
                        if !closed_exported_swap {
                            let header_stations: HashSet<&str> = subset_font
                                .masters
                                .iter()
                                .map(|m| m.id.as_str())
                                .collect();
                            let appendable = if subset_glyph.exported && new_glyph.exported {
                                // Lazily populate the GSUB closure graph only on non-closed
                                // component-topology changes, avoiding unnecessary lookups on
                                // pure outline/width/kerning edits.
                                let gsub_graph = if let Some(existing) =
                                    cache_ref.gsub_closure_graph.as_ref()
                                {
                                    Some(Arc::clone(existing))
                                } else {
                                    let built = build_gsub_closure_graph_from_shared(shared);
                                    if let Some(ref arc) = built {
                                        cache_ref.gsub_closure_graph = Some(Arc::clone(arc));
                                    }
                                    built
                                };
                                collect_appendable_component_deps(
                                    shared,
                                    |r, _| {
                                        subset_font
                                            .glyphs
                                            .get(r)
                                            .is_some_and(|g| g.exported)
                                    },
                                    Some(&header_stations),
                                    &new_refs,
                                    gsub_graph.as_deref(),
                                )
                            } else {
                                None
                            };
                            if let Some(added) = appendable {
                                for dep_name in added {
                                    if let Some(dep_g) = shared.get_glyph(dep_name.as_str()) {
                                        appended_subset_glyphs
                                            .push(clone_glyph_for_compile(dep_g, true));
                                    }
                                }
                                glyph_meta_changed = true;
                            } else {
                                must_clear = true;
                                break;
                            }
                        }
                    }
                    let layer_master_or_location_changed = new_glyph.layers.iter().any(|nl| {
                        subset_glyph
                            .layers
                            .iter()
                            .find(|sl| sl.id.is_some() && sl.id == nl.id)
                            .is_some_and(|sl| {
                                sl.master != nl.master
                                    || sl.location != nl.location
                                    || sl.smart_component_location != nl.smart_component_location
                            })
                    });
                    if subset_glyph.category != new_glyph.category
                        || subset_glyph.codepoints != new_glyph.codepoints
                        || subset_glyph.production_name != new_glyph.production_name
                        || format_specific_string(
                            &subset_glyph.format_specific,
                            GLYPHS_GLYPH_METRIC_LEFT_KEY,
                        ) != format_specific_string(
                            &new_glyph.format_specific,
                            GLYPHS_GLYPH_METRIC_LEFT_KEY,
                        )
                        || subset_glyph.component_axes != new_glyph.component_axes
                        || subset_glyph
                            .format_specific
                            .get("com.schriftgestalt.Glyphs.smartComponentAxes")
                            != new_glyph
                                .format_specific
                                .get("com.schriftgestalt.Glyphs.smartComponentAxes")
                        || layer_master_or_location_changed
                    {
                        glyph_meta_changed = true;
                    }
                    patches.push(new_glyph);
                }
                // CW-77: If the cached subset key is empty (full-font) or explicitly
                // includes any newly present glyph, clear `SUBSET_FONT_CACHE` right away.
                if !must_clear
                    && !newly_present.is_empty()
                    && (subset_key.is_empty()
                        || subset_key
                            .split('\u{1F}')
                            .any(|name| newly_present.contains(name)))
                {
                    must_clear = true;
                }
                // CW-68 / CW-187: If any newly added/hydrated or edited non-retained glyph
                // in `changed_glyphs` is referenced (directly in `subset_font` or
                // transitively in `shared`'s pre-decomposition component closure of
                // `subset_font.glyphs`), clear `SUBSET_FONT_CACHE` so decomposed
                // composites re-sync cleanly.
                if !must_clear && !newly_present.is_empty() {
                    let has_dangling_ref = subset_font.glyphs.iter().any(|g| {
                        g.layers.iter().filter(|l| !l.is_background).any(|l| {
                            l.shapes.iter().any(|s| match s {
                                babelfont::Shape::Component(c) => {
                                    newly_present.contains(c.reference.as_str())
                                }
                                _ => false,
                            })
                        })
                    });
                    if has_dangling_ref {
                        must_clear = true;
                    } else {
                        let mut visited: HashSet<&str> = HashSet::new();
                        let mut stack: Vec<&str> = subset_font
                            .glyphs
                            .iter()
                            .map(|g| g.name.as_str())
                            .collect();
                        'closure_scan: while let Some(curr) = stack.pop() {
                            if !visited.insert(curr) {
                                continue;
                            }
                            if let Some(sg) = shared.get_glyph(curr) {
                                for l in &sg.layers {
                                    if l.is_background {
                                        continue;
                                    }
                                    for s in &l.shapes {
                                        if let babelfont::Shape::Component(c) = s {
                                            if newly_present.contains(c.reference.as_str()) {
                                                must_clear = true;
                                                break 'closure_scan;
                                            }
                                            if !visited.contains(c.reference.as_str()) {
                                                stack.push(c.reference.as_str());
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if !must_clear
                    && !patches.is_empty()
                    && subset_lacks_any_station(
                        subset_font,
                        std::iter::empty(),
                        patches.iter().copied(),
                    )
                {
                    must_clear = true;
                }
                let newly_present_owned: Vec<String> =
                    newly_present.iter().map(|s| (*s).to_string()).collect();
                let subset_seeds_for_closure: Vec<SmolStr> =
                    if !must_clear && !newly_present_owned.is_empty() {
                        subset_font.glyphs.iter().map(|g| g.name.clone()).collect()
                    } else {
                        Vec::new()
                    };
                if must_clear {
                    cache.clear_subset_font();
                    (
                        true,
                        true,
                        false,
                        None,
                        Vec::new(),
                        false,
                        newly_present_owned,
                        Vec::new(),
                    )
                } else if !patches.is_empty() {
                    let patched_names: Vec<String> =
                        patches.iter().map(|g| g.name.to_string()).collect();
                    let subset_key_owned = subset_key.clone();
                    let subset_font_mut = Arc::make_mut(subset_font);
                    for new_glyph in patches {
                        if let Some(slot) = subset_font_mut.glyphs.get_mut(new_glyph.name.as_str()) {
                            *slot = clone_glyph_for_compile(new_glyph, true);
                        }
                    }
                    for dep_g in appended_subset_glyphs {
                        if subset_font_mut.glyphs.get(dep_g.name.as_str()).is_none() {
                            subset_font_mut.glyphs.push(dep_g);
                        }
                    }
                    let next_subset_epoch = cache.subset_epoch.wrapping_add(1);
                    cache.subset_epoch = next_subset_epoch;
                    if let Some(entry_mut) = cache.subset_font.as_mut() {
                        entry_mut.subset_epoch = next_subset_epoch;
                        if entry_mut.publish_seq != 0
                            && shared.publish_seq == entry_mut.publish_seq + 1
                        {
                            entry_mut.publish_seq = shared.publish_seq;
                        } else if entry_mut.publish_seq != shared.publish_seq {
                            entry_mut.publish_seq = 0;
                        }
                    }
                    (
                        true,
                        false,
                        true,
                        Some(subset_key_owned),
                        patched_names,
                        glyph_meta_changed,
                        newly_present_owned,
                        subset_seeds_for_closure,
                    )
                } else {
                    (
                        true,
                        false,
                        false,
                        None,
                        Vec::new(),
                        false,
                        newly_present_owned,
                        subset_seeds_for_closure,
                    )
                }
            }
            None => (
                false,
                false,
                false,
                None,
                Vec::new(),
                false,
                changed_glyphs
                    .iter()
                    .filter(|name| shared.get_glyph(name.as_str()).is_some())
                    .cloned()
                    .collect(),
                Vec::new(),
            ),
        }
    };

    // CW-144: When SUBSET_FONT_CACHE is cold (unified mode after `.take()`), populate
    // `subset_seeds_for_closure` and `header_cache_was_warm` from `SUBSET_HEADER_CACHE`
    // so CW-83 / CW-91 / CW-95 GSUB closure checks cover newly hydrated glyphs.
    let mut subset_seeds_for_closure = subset_seeds_for_closure;
    let header_cache_was_warm = if !subset_cache_was_warm {
        let h_guard_guard = WorkerCompileCache::lock();
        let current_feat_ep = h_guard_guard.features_epoch;
        let h_guard = &h_guard_guard.subset_header;
        if let Some(entry) =
            warm_subset_header_entry(&h_guard, current_feat_ep, shared.header_revision)
        {
            subset_seeds_for_closure = entry.retained_glyph_names.clone();
            true
        } else {
            false
        }
    } else {
        false
    };

    // CW-83 / CW-91: After releasing SUBSET_FONT_CACHE (non-nested mutex discipline),
    // check GSUB_CLOSURE_GRAPH_CACHE against `newly_present_names`:
    // 1. (CW-83) If any newly present glyph is missing from the graph, invalidate
    //    SUBSET_FONT_CACHE and feature/closure caches.
    // 2. (CW-91) If the graph is warm and closing the cached subset seeds (or any
    //    cached LAYOUT_CLOSURE_CACHE entry) pulls in any newly present glyph, clear
    //    SUBSET_FONT_CACHE and LAYOUT_CLOSURE_CACHE so the newly hydrated GSUB
    //    target is compiled into the subset.
    let mut closure_invalidated = false;
    if !newly_present_names.is_empty() {
        let cached_graph = WorkerCompileCache::lock().gsub_closure_graph.clone();
        let graph_was_cold = cached_graph.is_none();
        let graph_opt = match cached_graph {
            Some(graph) => Some(graph),
            None if invalidate_layout_closure == Some(false)
                || subset_cache_was_warm
                || header_cache_was_warm =>
            {
                get_or_build_gsub_closure_graph_from_shared(shared)
            }
            None => None,
        };
        if let Some(graph) = graph_opt {
            let missing_from_graph = newly_present_names.iter().any(|name| {
                // CW-300: When caller asserts layout closure wasn't invalidated
                // (`invalidate_layout_closure == Some(false)`), an off-subset brand-new
                // glyph that is neither named in FEA nor inside any FEA GlyphRange
                // cannot affect GSUB closure; preserve GSUB/subset/TTF caches.
                if invalidate_layout_closure == Some(false) && !graph.may_affect_fea(name.as_str())
                {
                    return false;
                }
                !graph.contains_glyph(name.as_str())
            });
            if missing_from_graph {
                clear_subset_and_header_caches();
                subset_cleared = true;
                invalidate_feature_and_closure_caches();
                closure_invalidated = true;
            } else if !subset_cleared {
                let mut closure_hits_new = graph_was_cold
                    && invalidate_layout_closure != Some(false)
                    && (subset_cache_was_warm || header_cache_was_warm)
                    && newly_present_names
                        .iter()
                        .any(|name| graph.may_affect_fea(name.as_str()));
                if !closure_hits_new && !subset_seeds_for_closure.is_empty() {
                    let seeds: HashSet<SmolStr> = subset_seeds_for_closure.into_iter().collect();
                    let closed = graph.close(&seeds);
                    if newly_present_names
                        .iter()
                        .any(|name| !seeds.contains(name.as_str()) && closed.contains(name.as_str()))
                    {
                        closure_hits_new = true;
                    }
                }
                if !closure_hits_new {
                    let cached_closure_entries: Vec<Vec<SmolStr>> = {
                        let guard_guard = WorkerCompileCache::lock(); let guard = &guard_guard.layout_closure.entries;
                        guard
                            .values()
                            .map(|vals| vals.iter().map(|s| SmolStr::new(s.as_str())).collect())
                            .collect()
                    };
                    for entry_seeds in cached_closure_entries {
                        let seeds: HashSet<SmolStr> = entry_seeds.into_iter().collect();
                        let closed = graph.close(&seeds);
                        if newly_present_names
                            .iter()
                            .any(|name| !seeds.contains(name.as_str()) && closed.contains(name.as_str()))
                        {
                            closure_hits_new = true;
                            break;
                        }
                    }
                }
                if closure_hits_new {
                    clear_subset_and_header_caches();
                    subset_cleared = true;
                    clear_layout_closure_caches();
                    closure_invalidated = true;
                }
            }
        } else if !subset_cleared
            && (subset_cache_was_warm || header_cache_was_warm)
            && (!shared.header.features.features.is_empty()
                || !shared.header.features.prefixes.is_empty())
        {
            // CW-95 / CW-144: Conservative invalidation when GSUB_CLOSURE_GRAPH_CACHE is cold
            // and the font carries features/prefixes, so newly hydrated GSUB targets
            // cannot be missed by a warm subset or header cache.
            clear_subset_and_header_caches();
            subset_cleared = true;
            clear_layout_closure_caches();
            closure_invalidated = true;
        }
    }

    glyph_outlines::clear_outline_cache_for_glyphs(changed_glyphs.iter().map(String::as_str));
    clear_preview_overlay_internal();

    // CW-135 / CW-144 / CW-303 / CW-304: When `SUBSET_FONT_CACHE` is cold (e.g. unified mode
    // after `.take()`), inspect `SUBSET_HEADER_CACHE` so outline/anchor/width/sidebearing edits,
    // off-subset glyph deletes, closed exported component swaps, and appendable off-subset
    // component-adds do NOT clear `LAYOUT_CLOSURE_CACHE` or `subset_header`.
    let header_is_warm = !subset_cache_was_warm
        && !subset_cleared
        && WorkerCompileCache::lock()
            .warm_subset_header(shared.header_revision)
            .is_some();
    let gsub_graph_for_append = if header_is_warm {
        get_or_build_gsub_closure_graph_from_shared(shared)
    } else {
        None
    };
    let (header_off_subset, header_topology_unchanged) =
        if header_is_warm {
            let mut h_guard_guard = WorkerCompileCache::lock();
            let current_feat_ep = h_guard_guard.features_epoch;
            let h_guard = &mut h_guard_guard.subset_header;
            if let Some(entry) =
                warm_subset_header_entry(&h_guard, current_feat_ep, shared.header_revision)
            {
                let header_stations: HashSet<&str> = entry
                    .pruned_masters
                    .iter()
                    .map(|m| m.id.as_str())
                    .collect();
                let mut any_in_subset = false;
                let mut topology_changed = false;
                let mut updated_refs: Vec<(SmolStr, Vec<SmolStr>)> = Vec::new();
                let mut appended_header_glyphs: Vec<(SmolStr, bool, Vec<SmolStr>)> = Vec::new();
                for name in &changed_glyphs {
                    if let Some((was_exported, prev_refs)) = entry.glyph_topology.get(name.as_str())
                    {
                        any_in_subset = true;
                        if let Some(new_glyph) = shared.get_glyph(name.as_str()) {
                            let station_missing = new_glyph
                                .layers
                                .iter()
                                .any(|l| layer_targets_missing_station(l, &header_stations));
                            if new_glyph.exported != *was_exported || station_missing {
                                topology_changed = true;
                                break;
                            }
                            let new_refs = collect_component_refs(new_glyph);
                            if new_refs != *prev_refs {
                                // CW-304: If an already-exported in-subset glyph swaps components
                                // strictly among already-exported glyphs in `entry.glyph_topology`,
                                // the closed subset and non-exported decomposition set are unchanged.
                                let closed_exported_swap = *was_exported
                                    && new_glyph.exported
                                    && new_refs.iter().all(|r| {
                                        entry
                                            .glyph_topology
                                            .get(r.as_str())
                                            .is_some_and(|(exp, _)| *exp)
                                    });
                                if closed_exported_swap {
                                    updated_refs.push((SmolStr::new(name.as_str()), new_refs));
                                } else if *was_exported && new_glyph.exported {
                                    if let Some(added) = collect_appendable_component_deps(
                                        shared,
                                        |r, _| {
                                            entry
                                                .glyph_topology
                                                .get(r)
                                                .is_some_and(|(exp, _)| *exp)
                                        },
                                        Some(&header_stations),
                                        &new_refs,
                                        gsub_graph_for_append.as_deref(),
                                    ) {
                                        updated_refs.push((SmolStr::new(name.as_str()), new_refs));
                                        for dep_name in added {
                                            if let Some(dep_g) =
                                                shared.get_glyph(dep_name.as_str())
                                            {
                                                appended_header_glyphs.push((
                                                    dep_name,
                                                    dep_g.exported,
                                                    collect_component_refs(dep_g),
                                                ));
                                            }
                                        }
                                    } else {
                                        topology_changed = true;
                                        break;
                                    }
                                } else {
                                    topology_changed = true;
                                    break;
                                }
                            }
                        } else {
                            topology_changed = true;
                            break;
                        }
                    } else {
                        // Check if a newly present / off-subset glyph is explicitly in subset_key
                        // or referenced as a component by any glyph in `glyph_topology`.
                        let in_key = entry.subset_key.is_empty()
                            || entry.subset_key.split('\u{1F}').any(|k| k == name.as_str());
                        let referenced = entry
                            .glyph_topology
                            .values()
                            .any(|(_, refs)| refs.iter().any(|r| r.as_str() == name.as_str()));
                        let in_decomposed =
                            entry.decomposed_component_deps.contains(name.as_str());
                        if in_key || referenced || in_decomposed {
                            any_in_subset = true;
                            topology_changed = true;
                            break;
                        }
                    }
                }
                if topology_changed {
                    *h_guard = None;
                    (false, false)
                } else {
                    if !updated_refs.is_empty() || !appended_header_glyphs.is_empty() {
                        if let Some(entry_mut) = h_guard.as_mut() {
                            for (gname, new_refs) in updated_refs {
                                if let Some((_, refs_slot)) =
                                    entry_mut.glyph_topology.get_mut(&gname)
                                {
                                    *refs_slot = new_refs;
                                }
                            }
                            for (dep_name, dep_exp, dep_refs) in appended_header_glyphs {
                                if !entry_mut.glyph_topology.contains_key(&dep_name) {
                                    entry_mut.retained_glyph_names.push(dep_name.clone());
                                    entry_mut
                                        .glyph_topology
                                        .insert(dep_name, (dep_exp, dep_refs));
                                }
                            }
                        }
                    }
                    if !any_in_subset {
                        (true, true)
                    } else {
                        (false, true)
                    }
                }
            } else {
                (false, false)
            }
        } else {
            (false, false)
        };

    // CW-05: check FILTERED_FONT_CACHE sequentially after dropping SUBSET_FONT_CACHE.
    let filtered_cache_touched = {
        let guard_guard = WorkerCompileCache::lock(); let guard = &guard_guard.filtered_font;
        guard.as_ref().is_some_and(|entry| {
            changed_glyphs
                .iter()
                .any(|name| entry.font.glyphs.get(name.as_str()).is_some())
        })
    };

    let subset_untouched = (subset_cache_was_warm && !subset_cleared && !patched_subset
        || header_off_subset)
        && !filtered_cache_touched;

    let prev_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
    let next_epoch = prev_epoch + 1;
    FONT_CACHE_BUILT_AT_EPOCH.store(next_epoch, Ordering::Relaxed);
    rotate_debug_font_caches_for_document_epoch(next_epoch);

    let mut layout_closure_cleared = closure_invalidated;
    if subset_untouched {
        reconcile_off_subset_compiled_caches(
            prev_epoch,
            next_epoch,
            &changed_glyphs,
            Some(shared.publish_seq),
        );
        if deleted_glyph {
            // CW-303: When caller asserts layout closure wasn't invalidated
            // (`invalidate_layout_closure == Some(false)`), only invalidate
            // FEA/closure/TTF caches if a deleted off-subset glyph may actually
            // be referenced by FEA (or when the GSUB graph is cold on a font with
            // features/prefixes). Otherwise preserve all caches so CW-301 returns ~0ms TTF.
            let must_invalidate_fea = if invalidate_layout_closure == Some(false) {
                let deleted_names: Vec<&str> = changed_glyphs
                    .iter()
                    .map(String::as_str)
                    .filter(|name| shared.get_glyph(name).is_none())
                    .collect();
                if let Some(graph) = get_or_build_gsub_closure_graph_from_shared(shared) {
                    deleted_names.iter().any(|n| graph.may_affect_fea(n))
                } else {
                    !shared.header.features.features.is_empty()
                        || !shared.header.features.prefixes.is_empty()
                }
            } else {
                true
            };
            if must_invalidate_fea {
                invalidate_feature_and_closure_caches();
                layout_closure_cleared = true;
            } else {
                evict_non_pinned_layout_closures_for_glyphs(&changed_glyphs, true);
            }
        } else {
            evict_non_pinned_layout_closures_for_glyphs(&changed_glyphs, true);
        }
    } else {
        let patched_filtered_cache = if !subset_cleared
            && patched_subset
            && !subset_glyph_meta_changed
        {
            if let Some(expected_subset_key) = patched_subset_key.as_deref() {
                try_patch_filtered_font_cache_from_shared(
                    shared,
                    expected_subset_key,
                    &changed_glyphs,
                    &patched_subset_names,
                    prev_epoch,
                    next_epoch,
                )
            } else {
                false
            }
        } else {
            false
        };
        if !patched_filtered_cache {
            WorkerCompileCache::lock().filtered_font = None;
            FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
        }
        // CW-9: Track eligible committed in-subset delta (outline/width or codepoints)
        // on `LAST_COMPILED_TTF_CACHE` instead of unconditionally invalidating it.
        reconcile_in_subset_compiled_ttf_delta(
            shared,
            prev_epoch,
            next_epoch,
            &changed_glyphs,
            deleted_glyph,
            closure_invalidated,
            subset_cleared,
            subset_cache_was_warm || header_topology_unchanged,
        );
        if deleted_glyph {
            if invalidate_layout_closure == Some(false)
                && !changed_glyphs_may_affect_fea(shared, &changed_glyphs)
            {
                let mut cache = WorkerCompileCache::lock();
                cache.subset_header = None;
                cache.compiled_ttf = None;
                cache.clear_layout_closure();
            } else {
                invalidate_feature_and_closure_caches();
            }
            layout_closure_cleared = true;
        } else if subset_cleared || (!subset_cache_was_warm && !header_topology_unchanged) {
            // Preserve `subset_pruned_features` and `gsub_closure_graph` on non-FEA
            // topology misses; only clear pruned FEA when a changed glyph may affect FEA
            // (or when `gsub_closure_graph` is cold).
            let affects_fea = changed_glyphs_may_affect_fea(shared, &changed_glyphs);
            let mut cache = WorkerCompileCache::lock();
            if affects_fea {
                cache.subset_pruned_features = None;
                cache.bump_features_epoch();
            }
            cache.clear_layout_closure();
            layout_closure_cleared = true;
        } else {
            evict_non_pinned_layout_closures_for_glyphs(&changed_glyphs, false);
        }
    }

    Ok(format!(
        r#"{{"ok":true,"epoch":{next_epoch},"changedGlyphs":{},"layoutClosureCleared":{layout_closure_cleared}}}"#,
        changed_glyphs.len()
    ))
}

/// Rebuild babelfont::Font from the Y.Doc set if the epoch has advanced
/// since the last build. Returns a clone of the cached font `Arc`.
fn get_or_rebuild_font_cache() -> Result<Arc<babelfont::Font>, JsValue> {
    if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref() {
        if lock_unpoisoned(&FONT_CACHE).is_none() {
            return Ok(Arc::new(shared.materialize_full()));
        }
    }
    let current_epoch = FONT_CACHE_EPOCH.load(Ordering::Relaxed);
    let built_epoch = FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed);

    if current_epoch == built_epoch {
        let cache = lock_unpoisoned(&FONT_CACHE);
        return cache
            .as_ref()
            .cloned()
            .ok_or_else(|| JsValue::from_str("No font loaded. Open a font first."));
    }

    let _rebuild_span = PerfSpan::start("rebuild_font_cache");
    let font: babelfont::Font = if lock_unpoisoned(&Y_DOC).is_some() {
        if LOCAL_SPARSE_BACKED_FONT.load(Ordering::Relaxed)
            && lock_unpoisoned(&FONT_CACHE).is_some()
        {
            merge_ydoc_set_into_font_cache()?;
            return lock_unpoisoned(&FONT_CACHE)
                .as_ref()
                .cloned()
                .ok_or_else(|| JsValue::from_str("No font loaded. Open a font first."));
        }
        stream_native_font_from_ydoc_set()?
    } else {
        return Err(JsValue::from_str("No font loaded. Open a font first."));
    };

    let glyph_index: HashMap<String, usize> = font
        .glyphs
        .iter()
        .enumerate()
        .map(|(idx, g)| (g.name.to_string(), idx))
        .collect();
    let font = Arc::new(font);
    {
        let mut cache = lock_unpoisoned(&FONT_CACHE);
        *cache = Some(Arc::clone(&font));
        FONT_CACHE_BUILT_AT_EPOCH.store(current_epoch, Ordering::Relaxed);
    }
    // CW-05: acquire CANONICAL_GLYPH_INDEX_CACHE sequentially after dropping
    // FONT_CACHE so rebuilt glyphOrder indices stay in sync for O(1) shard patches.
    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = Some(glyph_index);

    Ok(font)
}

/// An owned copy of the cached font, for callers that change it.
fn get_or_rebuild_font_cache_owned() -> Result<babelfont::Font, JsValue> {
    get_or_rebuild_font_cache().map(Arc::unwrap_or_clone)
}

fn materialize_for_compile_from_shared_ref(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
) -> babelfont::Font {
    let header = shared.header.as_ref();
    let glyphs_vec: Vec<babelfont::Glyph> = shared
        .glyphs
        .iter()
        .map(|g| clone_glyph_for_compile(g.as_ref(), true))
        .collect();
    babelfont::Font {
        upm: header.upm,
        version: header.version,
        axes: header.axes.clone(),
        cross_axis_mappings: header.cross_axis_mappings.clone(),
        instances: header.instances.clone(),
        masters: header.masters.clone(),
        glyphs: babelfont::GlyphList(glyphs_vec),
        note: header.note.clone(),
        date: header.date,
        names: header.names.clone(),
        custom_ot_values: header.custom_ot_values.clone(),
        variation_sequences: header.variation_sequences.clone(),
        features: header.features.clone(),
        first_kern_groups: header.first_kern_groups.clone(),
        second_kern_groups: header.second_kern_groups.clone(),
        format_specific: clone_font_format_specific_for_compile(&header.format_specific),
        source: header.source.clone(),
    }
}

/// CW-257: Materialize a compile-facing `babelfont::Font` directly from `SHARED_ACTIVE_FONT`
/// (when `FONT_CACHE` is `None`), stripping background layers, guides, and non-compile
/// `format_specific` keys without cloning editor-only metadata.
fn materialize_for_compile_from_shared() -> Option<babelfont::Font> {
    let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
    let shared = shared_guard.as_deref()?;
    if lock_unpoisoned(&FONT_CACHE).is_some() {
        return None;
    }
    Some(materialize_for_compile_from_shared_ref(shared))
}

/// Return the cached subset `(publish_seq, Arc<babelfont::Font>)` when matching `expected_subset_key`.
fn get_or_rebuild_subset_font_cache_arc_with_seq(
    expected_subset_key: &str,
) -> Result<Option<(u64, Arc<babelfont::Font>)>, JsValue> {
    let cache = WorkerCompileCache::lock();
    let current_epoch = cache.subset_epoch;
    if current_epoch == 0 {
        return Ok(None);
    }
    Ok(cache.subset_font.as_ref().and_then(|entry| {
        (entry.subset_key == expected_subset_key && entry.subset_epoch == current_epoch)
            .then(|| (entry.publish_seq, Arc::clone(&entry.font)))
    }))
}

/// Return the cached subset `Arc<babelfont::Font>` when matching `expected_subset_key`.
#[cfg(test)]
fn get_or_rebuild_subset_font_cache_arc(
    expected_subset_key: &str,
) -> Result<Option<Arc<babelfont::Font>>, JsValue> {
    Ok(get_or_rebuild_subset_font_cache_arc_with_seq(expected_subset_key)?
        .map(|(_, font)| font))
}

#[cfg(test)]
fn get_or_rebuild_subset_font_cache(
    expected_subset_key: &str,
) -> Result<Option<babelfont::Font>, JsValue> {
    Ok(get_or_rebuild_subset_font_cache_arc(expected_subset_key)?.map(|a| (*a).clone()))
}

/// CW-135 / CW-144: Try to assemble a subset `babelfont::Font` in O(|subset|) directly from
/// `SHARED_ACTIVE_FONT` + `SUBSET_HEADER_CACHE` without full-font scans, stub glyphs,
/// `RetainGlyphs::apply`, or FEA re-parsing.
fn try_assemble_subset_from_header_cache(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    prepared_subset_key: &str,
    features_epoch: u64,
    keep_all_paths: bool,
) -> Option<babelfont::Font> {
    let h_guard_guard = WorkerCompileCache::lock(); let h_guard = &h_guard_guard.subset_header;
    let entry = warm_subset_header_entry(&h_guard, features_epoch, shared.header_revision)
        .filter(|e| e.subset_key == prepared_subset_key)?;
    let retained_set: HashSet<&str> = entry
        .retained_glyph_names
        .iter()
        .map(SmolStr::as_str)
        .collect();
    let header_stations: HashSet<&str> = entry
        .pruned_masters
        .iter()
        .map(|m| m.id.as_str())
        .collect();
    let mut glyphs_vec = Vec::with_capacity(entry.retained_glyph_names.len());
    for name in &entry.retained_glyph_names {
        let g = shared.get_glyph(name.as_str())?;
        // CW-144: If any layer targets a station missing from `entry.pruned_masters`,
        // fall back so `RetainGlyphs` re-prunes masters cleanly.
        if g.layers
            .iter()
            .any(|l| layer_targets_missing_station(l, &header_stations))
        {
            return None;
        }
        // If any retained glyph references a component outside `retained_set`,
        // fall back so `RetainGlyphs` decomposes the dropped component cleanly.
        let has_external_comp = g.layers.iter().any(|l| {
            !l.is_background
                && l.shapes.iter().any(|s| match s {
                    babelfont::Shape::Component(c) => !retained_set.contains(c.reference.as_str()),
                    _ => false,
                })
        });
        if has_external_comp {
            return None;
        }
        glyphs_vec.push(clone_glyph_for_compile(g, keep_all_paths));
    }
    let cached = shared.header.as_ref();
    Some(babelfont::Font {
        upm: cached.upm,
        version: cached.version,
        axes: cached.axes.clone(),
        cross_axis_mappings: cached.cross_axis_mappings.clone(),
        instances: cached.instances.clone(),
        masters: entry.pruned_masters.clone(),
        glyphs: babelfont::GlyphList(glyphs_vec),
        note: cached.note.clone(),
        date: cached.date,
        names: cached.names.clone(),
        custom_ot_values: cached.custom_ot_values.clone(),
        variation_sequences: cached.variation_sequences.clone(),
        features: (*entry.features).clone(),
        first_kern_groups: entry.first_kern_groups.iter().cloned().collect(),
        second_kern_groups: entry.second_kern_groups.iter().cloned().collect(),
        format_specific: clone_font_format_specific_for_compile(&cached.format_specific),
        source: cached.source.clone(),
    })
}

/// CW-167: Strip dangling component references (referencing glyphs absent from `font.glyphs`)
/// before `RetainGlyphs` decomposes non-retained component targets, preventing `GlyphNotFound`
/// errors during transient multi-shard catch-up or live glyph deletion in editing mode.
fn strip_dangling_component_refs(font: &mut babelfont::Font) {
    let present_names: HashSet<SmolStr> = font.glyphs.iter().map(|g| g.name.clone()).collect();
    for glyph in font.glyphs.iter_mut() {
        for layer in glyph.layers.iter_mut() {
            layer.shapes.retain(|shape| match shape {
                babelfont::Shape::Component(comp) => present_names.contains(&comp.reference),
                _ => true,
            });
        }
    }
}

/// CW-166 / CW-167: Prepare non-retained component glyphs right before `RetainGlyphs::apply`
/// decomposes them into retained composites:
/// 1. When `strip_dangling_components` is true, drop dangling component refs.
/// 2. If any non-retained glyph (outside `closure_subset` and `.notdef`) has stroked paths or
///    FIP-001 boolean shapes, expand strokes and apply `Fip001Boolean` on those non-retained
///    glyphs ONLY (leaving retained glyphs raw for the normal filter pipeline).
fn prepare_non_retained_components_before_retain(
    font: &mut babelfont::Font,
    closure_subset: &[String],
    strip_dangling_components: bool,
    bake_auto_lsb: bool,
) -> Result<(), JsValue> {
    if strip_dangling_components {
        strip_dangling_component_refs(font);
    }
    let retained: HashSet<SmolStr> = closure_subset
        .iter()
        .map(|s| SmolStr::new(s.as_str()))
        .chain(std::iter::once(SmolStr::new_static(".notdef")))
        .collect();
    let mut non_retained_stroked = false;
    let mut non_retained_has_bool = false;
    let mut non_retained_has_paths = false;
    let mut bool_glyphs: HashSet<SmolStr> = HashSet::new();
    let mut non_retained_path_or_bool_helpers: HashSet<SmolStr> = HashSet::new();
    for glyph in font.glyphs.iter() {
        let is_retained = retained.contains(glyph.name.as_str());
        let mut has_stroke = false;
        let mut has_bool = false;
        let mut has_path = false;
        for layer in &glyph.layers {
            if layer.is_background {
                continue;
            }
            for shape in &layer.shapes {
                if !is_retained {
                    if let babelfont::Shape::Path(p) = shape {
                        has_path = true;
                        if !has_stroke && counterpunch_core::expand_strokes::path_has_stroke(p) {
                            has_stroke = true;
                        }
                    }
                }
                if !has_bool && shape_has_fip001_boolean(shape) {
                    has_bool = true;
                }
            }
        }
        if has_bool {
            bool_glyphs.insert(glyph.name.clone());
            if !is_retained {
                non_retained_has_bool = true;
                non_retained_path_or_bool_helpers.insert(glyph.name.clone());
            }
        }
        if !is_retained && has_path {
            non_retained_has_paths = true;
            non_retained_path_or_bool_helpers.insert(glyph.name.clone());
        }
        if !is_retained && has_stroke {
            non_retained_stroked = true;
        }
    }
    if !bool_glyphs.is_empty() {
        let mut changed = true;
        while changed {
            changed = false;
            for glyph in font.glyphs.iter() {
                if bool_glyphs.contains(&glyph.name) {
                    continue;
                }
                let refs_bool = glyph.layers.iter().filter(|l| !l.is_background).any(|l| {
                    l.shapes.iter().any(|s| {
                        matches!(s, babelfont::Shape::Component(c) if bool_glyphs.contains(&c.reference))
                    })
                });
                if refs_bool {
                    bool_glyphs.insert(glyph.name.clone());
                    changed = true;
                }
            }
        }
    }

    // CW-218: When `non_retained_has_bool` is true, also compute the downward
    // transitive component closure `bool_deps` starting from `bool_glyphs` so
    // `Fip001Boolean` never flattens un-baked `=+/-=` auto-LSB on retained
    // component dependencies (existing `"=0"` layer `metricLeft` neutralization
    // prevents double-baking).
    let mut bool_deps: HashSet<SmolStr> = HashSet::new();
    if non_retained_has_bool && !bool_glyphs.is_empty() {
        let mut queue: Vec<SmolStr> = bool_glyphs.iter().cloned().collect();
        while let Some(name) = queue.pop() {
            if let Some(glyph) = font.glyphs.get(name.as_str()) {
                for layer in glyph.layers.iter().filter(|l| !l.is_background) {
                    for shape in &layer.shapes {
                        if let babelfont::Shape::Component(c) = shape {
                            if bool_deps.insert(c.reference.clone()) {
                                queue.push(c.reference.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    // CW-177 / CW-188 / CW-207 / CW-218: Bake automatic sidebearing offsets on BOTH
    // non-retained glyphs (which `RetainGlyphs` decomposes into retained
    // composites) AND retained layers whose components are about to be
    // decomposed by `Fip001Boolean` or `RetainGlyphs`, neutralizing their layer
    // metricLeft to `"=0"` so the later `bake_automatic_sidebearing_offsets_in_font`
    // pass cannot double-bake. Skip when `bake_auto_lsb` is false (e.g.
    // `compile_cached_font_inner` where `prepare_compile_facing_font` already
    // baked non-overlay layers and overlay layers are already physical).
    if bake_auto_lsb {
        for glyph in font.glyphs.iter_mut() {
            let is_retained = retained.contains(glyph.name.as_str());
            let glyph_left_key = glyph
                .format_specific
                .get(GLYPHS_GLYPH_METRIC_LEFT_KEY)
                .and_then(|v| match v {
                    serde_json::Value::String(s) => Some(s.clone()),
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    _ => None,
                });
            for layer in glyph.layers.iter_mut() {
                if layer.is_background {
                    continue;
                }
                counterpunch_core::metrics::bake_drawing_offset_on_layer(layer);
                if !counterpunch_core::compile::layer_is_automatic_aligned(layer) {
                    continue;
                }
                let will_decompose_component = !is_retained
                    || (non_retained_has_bool
                        && (bool_glyphs.contains(&glyph.name) || bool_deps.contains(&glyph.name)))
                    || layer.shapes.iter().any(|shape| {
                        matches!(
                            shape,
                            babelfont::Shape::Component(c)
                                if !retained.contains(c.reference.as_str())
                                    || (non_retained_has_bool && bool_glyphs.contains(&c.reference))
                        )
                    });
                if will_decompose_component
                    && counterpunch_core::compile::automatic_left_sidebearing_delta(
                        layer,
                        &glyph_left_key,
                    )
                    .abs()
                        > f64::EPSILON
                {
                    counterpunch_core::compile::bake_automatic_sidebearing_offset_on_layer(
                        layer,
                        &glyph_left_key,
                    );
                    layer.format_specific.insert(
                        GLYPHS_LAYER_METRIC_LEFT_KEY.to_string(),
                        serde_json::json!("=0"),
                    );
                }
            }
        }
    }

    // CW-176 / CW-195 / CW-277: When any non-retained glyph carries a FIP-001 boolean shape
    // (including pure-cutter or composite helper glyphs), run `ExpandStrokes` + `apply_inktraps_to_font`
    // + `Fip001Boolean` directly on `font`.
    // When `!non_retained_has_bool` and Automatic Inktraps are enabled with non-retained path helpers,
    // expand strokes + inktrap non-retained glyphs AND any retained glyphs that directly or transitively
    // reference non-retained path/boolean helpers before `RetainGlyphs` decomposes them (leaving
    // untouched unrelated retained glyphs raw for the normal filter pipeline).
    let inktraps_enabled =
        counterpunch_core::inktrap::inktrap_config_from_format_specific(&font.format_specific)
            .is_some();
    if non_retained_has_bool {
        apply_expand_strokes_and_booleans(font, false)?;
    } else if inktraps_enabled && non_retained_has_paths {
        let mut inktrap_targets: HashSet<SmolStr> = non_retained_path_or_bool_helpers;
        for glyph in font.glyphs.iter() {
            if !retained.contains(glyph.name.as_str()) {
                inktrap_targets.insert(glyph.name.clone());
            }
        }
        // Upward transitive closure: include any retained glyph that directly or transitively
        // references a non-retained path/boolean helper so `RetainGlyphs` decomposes already-inktrapped
        // helpers into already-inktrapped composites without double-inktrapping on the later pass.
        let mut changed = true;
        while changed {
            changed = false;
            for glyph in font.glyphs.iter() {
                if inktrap_targets.contains(&glyph.name) {
                    continue;
                }
                let refs_target = glyph.layers.iter().filter(|l| !l.is_background).any(|l| {
                    l.shapes.iter().any(|s| {
                        matches!(s, babelfont::Shape::Component(c) if inktrap_targets.contains(&c.reference))
                    })
                });
                if refs_target {
                    inktrap_targets.insert(glyph.name.clone());
                    changed = true;
                }
            }
        }
        for glyph in font.glyphs.iter_mut() {
            if !inktrap_targets.contains(&glyph.name) {
                continue;
            }
            for layer in glyph.layers.iter_mut() {
                if !layer.is_background {
                    counterpunch_core::expand_strokes::expand_strokes_in_layer(layer, false)
                        .map_err(|e| JsValue::from_str(&format!("ExpandStrokes failed: {e}")))?;
                }
            }
        }
        counterpunch_core::inktrap::apply_inktraps_to_glyphs_matching(font, |g| {
            inktrap_targets.contains(&g.name)
        });
    } else if non_retained_stroked {
        for glyph in font.glyphs.iter_mut() {
            if retained.contains(glyph.name.as_str()) {
                continue;
            }
            for layer in glyph.layers.iter_mut() {
                if !layer.is_background {
                    counterpunch_core::expand_strokes::expand_strokes_in_layer(layer, false)
                        .map_err(|e| JsValue::from_str(&format!("ExpandStrokes failed: {e}")))?;
                }
            }
        }
    }
    Ok(())
}

fn build_subset_font_from_closure_subset_with_key_and_shared(
    prepared_subset_key: Option<&str>,
    closure_subset: &[String],
    strip_dangling_components: bool,
) -> Result<
    (
        babelfont::Font,
        Option<Arc<counterpunch_core::doc_store::SharedUnifiedFont>>,
    ),
    JsValue,
> {
    // Load `SHARED_ACTIVE_FONT` ONCE for the entire subset build so header cache
    // lookup, subset extraction, and `store_subset_header_cache` all observe the
    // exact same immutable snapshot (eliminates Sibling D double-load).
    let compiled_shared = if lock_unpoisoned(&FONT_CACHE).is_none() {
        crate::model_bridge::SHARED_ACTIVE_FONT.load_full()
    } else {
        None
    };
    let shared_ref = compiled_shared.as_deref();

    if closure_subset.is_empty() {
        // CW-263: Prefer compile-only materialization from `SHARED_ACTIVE_FONT`
        // (skipping background layers, guides, and non-compile `format_specific`).
        return match shared_ref {
            Some(shared) => Ok((
                materialize_for_compile_from_shared_ref(shared),
                compiled_shared,
            )),
            None => Ok((get_or_rebuild_font_cache_owned()?, None)),
        };
    }
    let features_epoch = WorkerCompileCache::lock().features_epoch;
    if let (Some(key), Some(shared)) = (prepared_subset_key, shared_ref) {
        if let Some(fast_font) =
            try_assemble_subset_from_header_cache(shared, key, features_epoch, true)
        {
            return Ok((fast_font, compiled_shared));
        }
    }
    let header_revision = shared_ref.map(|s| s.header_revision).unwrap_or(0);
    // CW-146 / CW-153: On `SUBSET_HEADER_CACHE` miss (e.g. after `meta_changed && !invalidate_layout_closure`),
    // reuse cached pruned FEA from `SUBSET_PRUNED_FEATURES_CACHE` ONLY when `(key, features_epoch, closure_subset)`
    // all match so glyph delete / `exported` toggle / component-ref changes never serve stale FEA.
    let cached_pruned_features = prepared_subset_key.and_then(|key| {
        let cache = WorkerCompileCache::lock();
        cache
            .subset_pruned_features
            .as_ref()
            .filter(|e| {
                e.subset_key == key
                    && e.features_epoch == features_epoch
                    && e.closure_subset.as_slice() == closure_subset
            })
            .map(|e| Arc::clone(&e.features))
    });
    let (subset_font, decomposed_component_deps) = if let Some(pruned_features) =
        cached_pruned_features
    {
        let (mut subset_font, _source_header) =
            subset_source_font_with_header(closure_subset, false, shared_ref)?;
        let pre_retain_closure: Vec<SmolStr> =
            collect_component_closure(&subset_font.glyphs, closure_subset, true)
                .into_iter()
                .map(SmolStr::new)
                .collect();
        prepare_non_retained_components_before_retain(
            &mut subset_font,
            closure_subset,
            strip_dangling_components,
            true,
        )?;
        apply_retain_glyphs_preserving_kerning_masters(
            &RetainGlyphs::new(closure_subset.to_vec()),
            &mut subset_font,
        )
        .map_err(|error| JsValue::from_str(&format!("Subsetting failed: {:?}", error)))?;
        subset_font.features = (*pruned_features).clone();
        let decomposed: HashSet<SmolStr> = pre_retain_closure
            .into_iter()
            .filter(|n| subset_font.glyphs.get(n.as_str()).is_none())
            .collect();
        (subset_font, decomposed)
    } else {
        let (mut subset_font, source_header) =
            subset_source_font_with_header(closure_subset, true, shared_ref)?;
        let pre_retain_closure: Vec<SmolStr> =
            collect_component_closure(&subset_font.glyphs, closure_subset, true)
                .into_iter()
                .map(SmolStr::new)
                .collect();
        subset_font_using_source_features(
            &mut subset_font,
            &source_header.features,
            closure_subset,
            strip_dangling_components,
            true,
        )?;
        let decomposed: HashSet<SmolStr> = pre_retain_closure
            .into_iter()
            .filter(|n| subset_font.glyphs.get(n.as_str()).is_none())
            .collect();
        (subset_font, decomposed)
    };
    if let Some(key) = prepared_subset_key {
        store_subset_header_cache(
            key,
            features_epoch,
            header_revision,
            compiled_shared.as_deref().map(compute_non_kerning_header_fp),
            closure_subset,
            &subset_font,
            decomposed_component_deps,
        );
    }
    Ok((subset_font, compiled_shared))
}

fn build_subset_font_from_closure_subset_with_key(
    prepared_subset_key: Option<&str>,
    closure_subset: &[String],
    strip_dangling_components: bool,
) -> Result<babelfont::Font, JsValue> {
    build_subset_font_from_closure_subset_with_key_and_shared(
        prepared_subset_key,
        closure_subset,
        strip_dangling_components,
    )
    .map(|(font, _)| font)
}

#[cfg(test)]
fn build_subset_font_from_closure_subset(
    closure_subset: &[String],
) -> Result<babelfont::Font, JsValue> {
    build_subset_font_from_closure_subset_with_key(None, closure_subset, false)
}

/// Collect `roots` and all transitively referenced component glyphs present in
/// `glyphs` in O(|glyphs| + |closure|) using an up-front name index.
fn collect_component_closure<'a, S: AsRef<str>>(
    glyphs: &'a babelfont::GlyphList,
    roots: &[S],
    include_background: bool,
) -> HashSet<&'a str> {
    let glyph_index: HashMap<&'a str, &'a babelfont::Glyph> =
        glyphs.iter().map(|g| (g.name.as_str(), g)).collect();
    counterpunch_core::layer::collect_component_closure_with(roots, include_background, |name| {
        glyph_index.get(name).copied()
    })
}

/// CW-164: Build a compile-stripped `babelfont::GlyphList` from an iterator of `&Glyph`,
/// optionally inserting name-only stub glyphs for FEA parsing.
fn build_subset_glyph_list<'a>(
    glyphs: impl IntoIterator<Item = &'a babelfont::Glyph>,
    needed: &HashSet<&str>,
    include_name_stubs: bool,
) -> babelfont::GlyphList {
    babelfont::GlyphList(if include_name_stubs {
        glyphs
            .into_iter()
            .map(|glyph| {
                if needed.contains(glyph.name.as_str()) {
                    clone_glyph_for_compile(glyph, true)
                } else {
                    babelfont::Glyph::new(glyph.name.as_str())
                }
            })
            .collect()
    } else {
        glyphs
            .into_iter()
            .filter(|glyph| needed.contains(glyph.name.as_str()))
            .map(|glyph| clone_glyph_for_compile(glyph, true))
            .collect()
    })
}

/// The cached font as `RetainGlyphs` needs it to keep `closure_subset`:
/// the kept glyphs and every glyph their components reach in full (they are
/// decomposed from), every other glyph by name only. Those are dropped, and
/// feature subsetting reads only their names, so copying them is wasted work.
/// CW-28 / CW-164: Build the subset source font without cloning `cached.features`,
/// returning `(subset_font, source_header)` so feature subsetting reads
/// `&source_header.features` directly and assigns only the pruned `Features`.
fn subset_source_font_with_header(
    closure_subset: &[String],
    include_name_stubs: bool,
    shared_snapshot: Option<&counterpunch_core::doc_store::SharedUnifiedFont>,
) -> Result<(babelfont::Font, Arc<babelfont::Font>), JsValue> {
    if let Some(shared) = shared_snapshot {
        let needed = shared.collect_component_closure(closure_subset, true);
        let glyphs = build_subset_glyph_list(
            shared.glyphs.iter().map(Arc::as_ref),
            &needed,
            include_name_stubs,
        );
        let font =
            assemble_subset_font_from_header(shared.header.as_ref(), glyphs, closure_subset);
        return Ok((font, Arc::clone(&shared.header)));
    }
    let cached = get_or_rebuild_font_cache()?;
    let needed = collect_component_closure(&cached.glyphs, closure_subset, true);
    let glyphs = build_subset_glyph_list(cached.glyphs.iter(), &needed, include_name_stubs);
    let font = assemble_subset_font_from_header(&cached, glyphs, closure_subset);
    Ok((font, cached))
}

#[cfg(test)]
fn subset_source_font(closure_subset: &[String]) -> Result<babelfont::Font, JsValue> {
    let shared_snapshot = if lock_unpoisoned(&FONT_CACHE).is_none() {
        crate::model_bridge::SHARED_ACTIVE_FONT.load_full()
    } else {
        None
    };
    let (mut font, header) =
        subset_source_font_with_header(closure_subset, true, shared_snapshot.as_deref())?;
    font.features = header.features.clone();
    Ok(font)
}

fn assemble_subset_font_from_header(
    cached: &babelfont::Font,
    glyphs: babelfont::GlyphList,
    closure_subset: &[String],
) -> babelfont::Font {
    let mut retained: HashSet<SmolStr> = closure_subset
        .iter()
        .map(|name| SmolStr::from(name.as_str()))
        .collect();
    retained.insert(SmolStr::from(".notdef"));
    let mut font = babelfont::Font {
        upm: cached.upm,
        version: cached.version,
        axes: cached.axes.clone(),
        cross_axis_mappings: cached.cross_axis_mappings.clone(),
        instances: cached.instances.clone(),
        masters: Vec::with_capacity(cached.masters.len()),
        glyphs,
        note: cached.note.clone(),
        date: cached.date,
        names: cached.names.clone(),
        custom_ot_values: cached.custom_ot_values.clone(),
        variation_sequences: cached.variation_sequences.clone(),
        features: babelfont::Features::default(),
        first_kern_groups: prune_kern_groups(&cached.first_kern_groups, &retained),
        second_kern_groups: prune_kern_groups(&cached.second_kern_groups, &retained),
        format_specific: clone_font_format_specific_for_compile(&cached.format_specific),
        source: cached.source.clone(),
    };
    font.masters = clone_pruned_masters_with_retained(
        &cached.masters,
        default_master_id_for_font(cached),
        &retained,
        |name| font.first_kern_groups.contains_key(name),
        |name| font.second_kern_groups.contains_key(name),
    );
    font
}

/// Compute a fingerprint for compilation options that affect filtering.
/// If any of these change, the filtered cache must be invalidated.
/// Note: `produce_varc_table` is intentionally excluded — a font filtered
/// WITH RewriteSmartAxes applied can be compiled without VARC table
/// generation, so outline-only mode (produce_varc_table=false) reuses the
/// same cached filtered font as full mode (produce_varc_table=true).
fn options_filter_fingerprint(options: &CompilationOptions) -> u64 {
    let mut h: u64 = 0;
    if options.drop_incompatible_paths {
        h |= 1;
    }
    if options.dont_use_production_names {
        h |= 4;
    }
    h
}

fn options_compile_fingerprint(options: &CompilationOptions) -> u64 {
    let mut h: u64 = 0;
    if options.skip_kerning {
        h |= 1;
    }
    if options.skip_features {
        h |= 1 << 1;
    }
    if options.skip_metrics {
        h |= 1 << 2;
    }
    if options.skip_outlines {
        h |= 1 << 3;
    }
    if options.dont_use_production_names {
        h |= 1 << 4;
    }
    if options.drop_incompatible_paths {
        h |= 1 << 5;
    }
    if options.produce_varc_table {
        h |= 1 << 6;
    }
    h
}

fn make_debug_compile_settings_key(
    committed_font_fingerprint: &str,
    subset_key: &str,
    options: &CompilationOptions,
) -> String {
    let overlay_hash = {
        let guard = lock_unpoisoned(&COMPILE_FEATURE_OVERLAY);
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        guard.hash(&mut hasher);
        hasher.finish()
    };
    format!(
        "{}::{}::{:016x}::{:016x}",
        committed_font_fingerprint,
        subset_key,
        options_compile_fingerprint(options),
        overlay_hash
    )
}

#[cfg(test)]
fn collect_fea_parse_universe_names_from_json(
    value: &serde_json::Value,
    names: &mut HashSet<String>,
) {
    if let Some(glyphs) = value.get("glyphs").and_then(|v| v.as_array()) {
        for glyph in glyphs {
            if let Some(name) = glyph.get("name").and_then(|v| v.as_str()) {
                names.insert(name.to_string());
            }
        }
    }
    if let Some(order) = value.get("glyphOrder").and_then(|v| v.as_array()) {
        for name in order {
            if let Some(name) = name.as_str() {
                names.insert(name.to_string());
            }
        }
    }
    if let Some(catalog) = value.get("glyphCatalog").and_then(|v| v.as_object()) {
        for entry in catalog.values() {
            if entry.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                continue;
            }
            if let Some(name) = entry.get("name").and_then(|v| v.as_str()) {
                names.insert(name.to_string());
            }
        }
    }
}

fn collect_catalog_entry_name_from_any_map(
    map: &HashMap<String, yrs::Any>,
    names: &mut HashSet<String>,
) {
    if matches!(map.get("deleted"), Some(yrs::Any::Bool(true))) {
        return;
    }
    if let Some(yrs::Any::String(name)) = map.get("name") {
        names.insert(name.to_string());
    }
}

fn collect_catalog_entry_name_from_yrs<T: ReadTxn>(
    entry: yrs::types::Value,
    txn: &T,
    names: &mut HashSet<String>,
) {
    match entry {
        yrs::types::Value::YMap(map) => {
            if matches!(
                map.get(txn, "deleted"),
                Some(yrs::types::Value::Any(yrs::Any::Bool(true)))
            ) {
                return;
            }
            match map.get(txn, "name") {
                Some(yrs::types::Value::Any(yrs::Any::String(name))) => {
                    names.insert(name.to_string());
                }
                Some(yrs::types::Value::YText(text)) => {
                    names.insert(text.get_string(txn));
                }
                _ => {}
            }
        }
        yrs::types::Value::Any(yrs::Any::Map(map)) => {
            collect_catalog_entry_name_from_any_map(&map, names);
        }
        _ => {}
    }
}

fn collect_fea_parse_universe_names_from_ydoc(names: &mut HashSet<String>) {
    let core_guard = lock_unpoisoned(&Y_DOC);
    let Some(core) = core_guard.as_ref() else {
        return;
    };
    let txn = core.transact();
    let Some(font_map) = txn.get_map("font") else {
        return;
    };
    match font_map.get(&txn, "glyphOrder") {
        Some(yrs::types::Value::YArray(order)) => {
            for item in order.iter(&txn) {
                match item {
                    yrs::types::Value::Any(yrs::Any::String(name)) => {
                        names.insert(name.to_string());
                    }
                    yrs::types::Value::YText(text) => {
                        names.insert(text.get_string(&txn));
                    }
                    _ => {}
                }
            }
        }
        Some(yrs::types::Value::Any(yrs::Any::Array(order))) => {
            for item in order.iter() {
                if let yrs::Any::String(name) = item {
                    names.insert(name.to_string());
                }
            }
        }
        _ => {}
    }
    match font_map.get(&txn, "glyphCatalog") {
        Some(yrs::types::Value::YMap(catalog)) => {
            for (_, entry) in catalog.iter(&txn) {
                collect_catalog_entry_name_from_yrs(entry, &txn, names);
            }
        }
        Some(yrs::types::Value::Any(yrs::Any::Map(catalog))) => {
            for entry in catalog.values() {
                if let yrs::Any::Map(map) = entry {
                    collect_catalog_entry_name_from_any_map(map, names);
                }
            }
        }
        _ => {}
    }
}

fn collect_fea_class_glyph_tokens(code: &str, names: &mut HashSet<String>) {
    for line in code.lines() {
        let code_part = line.split('#').next().unwrap_or("");
        // Strip Glyphs predicate expressions `$[...]` before tokenizing.
        let mut rest = code_part;
        while !rest.is_empty() {
            let segment = if let Some(pred_start) = rest.find("$[") {
                let before = &rest[..pred_start];
                let after_open = &rest[pred_start + 2..];
                rest = after_open
                    .find(']')
                    .map(|end| &after_open[end + 1..])
                    .unwrap_or("");
                before
            } else {
                let all = rest;
                rest = "";
                all
            };
            for raw_token in segment.split_whitespace() {
                let token = raw_token.trim_matches(|c| matches!(c, '[' | ']' | ';'));
                if token.is_empty()
                    || token == "-"
                    || token.starts_with('@')
                    || token.starts_with('$')
                {
                    continue;
                }
                names.insert(token.to_string());
            }
        }
    }
}

fn finalize_fea_parse_universe_names(
    font: &babelfont::Font,
    mut names: HashSet<String>,
) -> Vec<String> {
    for class in font.features.classes.values() {
        collect_fea_class_glyph_tokens(&class.code, &mut names);
    }

    // Sorted so stub glyphs are added in the same order on every parse.
    let mut names: Vec<String> = names.into_iter().collect();
    names.sort_unstable();
    names
}

#[cfg(test)]
fn collect_fea_parse_universe_names(
    font: &babelfont::Font,
    json: Option<&serde_json::Value>,
) -> Vec<String> {
    let mut names: HashSet<String> = font
        .glyphs
        .iter()
        .map(|glyph| glyph.name.to_string())
        .collect();

    if let Some(value) = json {
        collect_fea_parse_universe_names_from_json(value, &mut names);
    } else {
        collect_fea_parse_universe_names_from_ydoc(&mut names);
    }

    finalize_fea_parse_universe_names(font, names)
}

fn collect_fea_parse_universe_names_from_caches(font: &babelfont::Font) -> Vec<String> {
    let mut names: HashSet<String> = font
        .glyphs
        .iter()
        .map(|glyph| glyph.name.to_string())
        .collect();
    if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref() {
        for name in shared.glyph_universe.iter() {
            names.insert(name.to_string());
        }
    }
    collect_fea_parse_universe_names_from_ydoc(&mut names);
    finalize_fea_parse_universe_names(font, names)
}

/// Marks a glyph that `inject_stub_glyphs_for_fea_parse` added only so the
/// feature source parses against the whole glyph universe. Such a stub has no
/// drawings and is never compiled, in the editing font or the exported one.
/// It is told apart from a real glyph set not to export by this key alone.
const FEA_PARSE_STUB_KEY: &str = "counterpunch.feaParseStub";

fn is_fea_parse_stub(glyph: &Glyph) -> bool {
    glyph.format_specific.contains_key(FEA_PARSE_STUB_KEY)
}

fn inject_stub_glyphs_for_fea_parse(font: &mut babelfont::Font, extra_names: &[String]) {
    let existing: HashSet<SmolStr> = font.glyphs.iter().map(|glyph| glyph.name.clone()).collect();
    for name in extra_names {
        if existing.contains(name.as_str()) {
            continue;
        }
        let mut stub = Glyph::new(name);
        stub.exported = false;
        stub.format_specific.insert(
            FEA_PARSE_STUB_KEY.to_string(),
            serde_json::Value::Bool(true),
        );
        font.glyphs.push(stub);
    }
}

/// `SubsetLayout` parses FEA against `font.glyphs` names. Sparse hydration only
/// loads bodies for the working set, so Arabic classes still name the rest of
/// the font and FeatureFile/fontc emit a huge "glyph not found" dump. Stub the
/// catalog/glyphOrder universe first; RetainGlyphs drops stubs not in the subset.
#[cfg(test)]
fn prepare_font_for_layout_subset(font: &mut babelfont::Font, json: Option<&serde_json::Value>) {
    let names = collect_fea_parse_universe_names(font, json);
    inject_stub_glyphs_for_fea_parse(font, &names);
}

fn prepare_font_for_layout_subset_from_caches(font: &mut babelfont::Font) {
    let names = collect_fea_parse_universe_names_from_caches(font);
    inject_stub_glyphs_for_fea_parse(font, &names);
}

fn drop_fea_parse_stub_glyphs(font: &mut babelfont::Font) {
    font.glyphs.retain(|glyph| !is_fea_parse_stub(glyph));
}

struct CachedParsedFeaForSubset {
    source: String,
    glyph_names: Vec<String>,
    project_root: Option<std::path::PathBuf>,
    feature_file: fea_rs_ast::FeatureFile,
}

static RECENT_SUBSET_PARSED_FEA: LazyLock<Mutex<Vec<CachedParsedFeaForSubset>>> =
    LazyLock::new(|| Mutex::new(Vec::new()));

/// CW-28: Subset `source_features` against `font`'s glyph universe without
/// cloning the full unpruned `babelfont::Features` onto `font` first.
fn subset_features_from_source(
    font: &babelfont::Font,
    source_features: &babelfont::Features,
    closure_subset: &[String],
) -> Result<babelfont::Features, JsValue> {
    use fea_rs_ast::{AsFea as _, LayoutVisitor as _};

    let old_glyphs: Vec<&str> = font.glyphs.iter().map(|g| g.name.as_str()).collect();
    let old_set: HashSet<&str> = old_glyphs.iter().copied().collect();
    let glyph_set: HashSet<&str> = closure_subset
        .iter()
        .map(String::as_str)
        .filter(|name| old_set.contains(name))
        .collect();
    let fea_text = source_features.to_compilable_fea(font.source.as_deref());
    let has_include = fea_text.match_indices("include").any(|(idx, _)| {
        fea_text[idx + "include".len()..]
            .trim_start()
            .starts_with('(')
    });
    let mut feature_file = if !has_include {
        let mut recent = lock_unpoisoned(&RECENT_SUBSET_PARSED_FEA);
        if let Some(pos) = recent.iter().position(|cached| {
            cached.source == fea_text
                && cached.project_root == font.source
                && cached.glyph_names.len() == old_glyphs.len()
                && cached
                    .glyph_names
                    .iter()
                    .zip(&old_glyphs)
                    .all(|(a, b)| a.as_str() == *b)
        }) {
            let entry = recent.remove(pos);
            let ff = entry.feature_file.clone();
            recent.insert(0, entry);
            Some(ff)
        } else {
            // CW-121(d): Clear old parsed FEA AST on miss BEFORE parsing the new one
            // so old + new ASTs never overlap in WASM linear memory.
            recent.clear();
            None
        }
    } else {
        None
    };
    let mut feature_file = match feature_file.take() {
        Some(ff) => ff,
        None => {
            let ff = fea_rs_ast::FeatureFile::new_from_fea(
                &fea_text,
                Some(&old_glyphs),
                font.source.clone(),
            )
            .map_err(err_ctx("Subsetting failed"))?;
            // CW-131 / CW-136: Skip caching parsed FEA ASTs in unified mode (where
            // SUBSET_HEADER_CACHE already caches the pruned Features) or when > 32 KiB.
            const MAX_CACHED_SUBSET_FEA_BYTES: usize = 32 * 1024;
            if !has_include
                && !crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed)
                && fea_text.len() <= MAX_CACHED_SUBSET_FEA_BYTES
            {
                let mut recent = lock_unpoisoned(&RECENT_SUBSET_PARSED_FEA);
                // CW-34: Keep at most 1 parsed FEA AST and drop the previous
                // entry BEFORE storing the replacement to bound linear memory.
                recent.clear();
                recent.push(CachedParsedFeaForSubset {
                    source: fea_text,
                    glyph_names: old_glyphs.iter().map(|s| (*s).to_string()).collect(),
                    project_root: font.source.clone(),
                    feature_file: ff.clone(),
                });
            } else {
                drop(fea_text);
            }
            ff
        }
    };
    let mut visitor = babelfont::filters::SubsetVisitor::new(font, glyph_set);
    visitor
        .visit(&mut feature_file)
        .map_err(err_ctx("Subsetting failed"))?;
    let pruned_fea = feature_file.as_fea("");
    // CW-150: Release the visitor and parsed FEA AST before re-parsing `pruned_fea`
    // into `babelfont::Features` so both ASTs never overlap in WASM linear memory.
    drop(visitor);
    drop(feature_file);
    Ok(babelfont::Features::from_fea(&pruned_fea))
}

fn subset_font_using_source_features(
    font: &mut babelfont::Font,
    source_features: &babelfont::Features,
    closure_subset: &[String],
    strip_dangling_components: bool,
    bake_auto_lsb: bool,
) -> Result<(), JsValue> {
    let universe_names = collect_fea_parse_universe_names_from_caches(font);
    inject_stub_glyphs_for_fea_parse(font, &universe_names);
    let pruned_features = subset_features_from_source(font, source_features, closure_subset)?;
    prepare_non_retained_components_before_retain(
        font,
        closure_subset,
        strip_dangling_components,
        bake_auto_lsb,
    )?;
    // `font.features` is empty here, so RetainGlyphs' internal SubsetLayout is a
    // fast no-op while component decomposition and glyph/kerning/master pruning
    // run identically.
    apply_retain_glyphs_preserving_kerning_masters(
        &RetainGlyphs::new(closure_subset.to_vec()),
        font,
    )
    .map_err(|error| JsValue::from_str(&format!("Subsetting failed: {:?}", error)))?;
    font.features = pruned_features;
    drop_fea_parse_stub_glyphs(font);
    Ok(())
}

/// C1: Apply RetainGlyphs to `font` using the cached FEA string to re-parse a
/// fresh FeatureFile for the SubsetLayout visitor.  Re-parsing from the cached
/// string avoids the expensive `font.features.to_fea()` round-trip (~100ms).
/// Falls back to the cold `RetainGlyphs::new()` path when the cache is empty.
fn subset_font_using_cached_fea(
    font: &mut babelfont::Font,
    closure_subset: &[String],
) -> Result<(), JsValue> {
    // Only glyph names are read from caches (never cloning canonical JSON or
    // nesting CANONICAL_JSON_CACHE -> Y_DOC locks).
    let universe_names = collect_fea_parse_universe_names_from_caches(font);
    inject_stub_glyphs_for_fea_parse(font, &universe_names);
    apply_retain_glyphs_preserving_kerning_masters(
        &RetainGlyphs::new(closure_subset.to_vec()),
        font,
    )
    .map_err(|error| JsValue::from_str(&format!("Subsetting failed: {:?}", error)))?;
    drop_fea_parse_stub_glyphs(font);
    Ok(())
}

/// Clone all font-level metadata from `src` with a caller-supplied `GlyphList`,
/// avoiding `Arc::get_mut` / `std::mem::take` on `FONT_CACHE` and avoiding any
/// full-font fallback clone when another `Arc` handle exists (CW-05).
fn clone_font_metadata(src: &babelfont::Font, glyphs: babelfont::GlyphList) -> babelfont::Font {
    babelfont::Font {
        upm: src.upm,
        version: src.version,
        axes: src.axes.clone(),
        cross_axis_mappings: src.cross_axis_mappings.clone(),
        instances: src.instances.clone(),
        masters: src.masters.clone(),
        glyphs,
        note: src.note.clone(),
        date: src.date,
        names: src.names.clone(),
        custom_ot_values: src.custom_ot_values.clone(),
        variation_sequences: src.variation_sequences.clone(),
        features: src.features.clone(),
        first_kern_groups: src.first_kern_groups.clone(),
        second_kern_groups: src.second_kern_groups.clone(),
        format_specific: clone_font_format_specific_for_compile(&src.format_specific),
        source: src.source.clone(),
    }
}

/// A copy of the cached font with every field but `glyphs` copied as is and
/// `glyphs` made by `make_glyphs` from the cached glyphs. Releases `FONT_CACHE`
/// before building `glyphs` (CW-05) so no lock is held during cloning.
fn cached_font_with_glyphs(
    make_glyphs: impl FnOnce(&babelfont::GlyphList) -> babelfont::GlyphList,
) -> Result<babelfont::Font, JsValue> {
    let cached = get_or_rebuild_font_cache()?;
    let glyphs = make_glyphs(&cached.glyphs);
    Ok(clone_font_metadata(&cached, glyphs))
}

use counterpunch_core::batch_ops::clone_master_without_kerning;

fn collect_component_refs(glyph: &babelfont::Glyph) -> Vec<SmolStr> {
    let mut refs: Vec<SmolStr> = glyph
        .layers
        .iter()
        .filter(|layer| !layer.is_background)
        .flat_map(|layer| layer.shapes.iter())
        .filter_map(|shape| match shape {
            babelfont::Shape::Component(comp) => Some(comp.reference.clone()),
            _ => None,
        })
        .collect();
    refs.sort();
    refs.dedup();
    refs
}

fn build_generation_font<'a, W>(
    header: &babelfont::Font,
    glyphs: impl IntoIterator<Item = &'a babelfont::Glyph>,
    wanted: &HashSet<W>,
) -> babelfont::Font
where
    W: std::borrow::Borrow<str> + Eq + std::hash::Hash,
{
    let mut copy = babelfont::Font::new();
    copy.upm = header.upm;
    copy.version = header.version;
    copy.axes = header.axes.clone();
    copy.cross_axis_mappings = header.cross_axis_mappings.clone();
    copy.format_specific = clone_font_format_specific_for_compile(&header.format_specific);
    copy.source = header.source.clone();
    copy.masters = header
        .masters
        .iter()
        .map(clone_master_without_kerning)
        .collect();
    copy.glyphs = babelfont::GlyphList(
        glyphs
            .into_iter()
            .filter(|glyph| wanted.contains(glyph.name.as_str()))
            .map(|glyph| clone_glyph_for_compile(glyph, true))
            .collect(),
    );
    copy
}

/// The cached font reduced to `roots` and every glyph their components use,
/// without background layers, kerning tables, features, kern groups, instances,
/// or names. Interpolating and drawing a glyph reads only `upm`, `axes`,
/// kerning-free `masters`, and these glyphs, so copying the rest of the font is
/// wasted work.
fn generation_font_for_glyphs<S: AsRef<str>>(roots: &[S]) -> Result<babelfont::Font, JsValue> {
    if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref() {
        if lock_unpoisoned(&FONT_CACHE).is_none() {
            let wanted = shared.collect_component_closure(roots, false);
            return Ok(build_generation_font(
                shared.header.as_ref(),
                shared.glyphs.iter().map(Arc::as_ref),
                &wanted,
            ));
        }
    }
    let cached = get_or_rebuild_font_cache()?;
    let wanted = collect_component_closure(&cached.glyphs, roots, false);
    Ok(build_generation_font(&cached, cached.glyphs.iter(), &wanted))
}

/// The cached font with every glyph, layer and component but no background
/// layers and no paths except FIP001 subtraction paths. The generation filters
/// decide glyph names and feature code without looking at paths (components
/// and subtraction paths do decide which glyphs stay), so feature validation
/// runs them on this much smaller copy.
fn path_free_cached_font() -> Result<babelfont::Font, JsValue> {
    // CW-92 / CW-174: Unified shared-memory fast path — build path-free glyphs directly from
    // `SHARED_ACTIVE_FONT` without calling `materialize_full()`.
    let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
    if let Some(shared) = shared_guard.as_deref() {
        let glyphs = babelfont::GlyphList(
            shared
                .glyphs
                .iter()
                .map(|g| clone_glyph_for_compile(g.as_ref(), false))
                .collect(),
        );
        return Ok(clone_font_metadata(&shared.header, glyphs));
    }
    cached_font_with_glyphs(|glyphs| {
        babelfont::GlyphList(
            glyphs
                .iter()
                .map(|g| clone_glyph_for_compile(g, false))
                .collect(),
        )
    })
}

fn remove_background_layers_for_generation(font: &mut babelfont::Font) {
    for glyph in font.glyphs.iter_mut() {
        glyph.layers.retain(|layer| !layer.is_background);
    }
}

/// Apply generation filters to a font already reduced by `RetainGlyphs`.
/// Repeating retention would re-parse the reduced feature source against the
/// subset glyph universe, where global references may no longer resolve.
#[cfg(test)]
fn apply_filter_pipeline_to_subset(
    font: &babelfont::Font,
    options: &CompilationOptions,
) -> Result<babelfont::Font, JsValue> {
    apply_filter_pipeline_owned(font.clone(), options, false)
}

fn apply_filter_pipeline_owned(
    filtered: babelfont::Font,
    options: &CompilationOptions,
    retain_exported_glyphs: bool,
) -> Result<babelfont::Font, JsValue> {
    apply_filter_pipeline_inner(filtered, options, retain_exported_glyphs, false)
}

/// Normalized axis-rule key for a feature-variation (bracket) layer, matching
/// `babelfont::filters::GlyphsBracketLayers`'s grouping by `DesignspaceRegion`.
fn variation_layer_group_key(
    layer: &babelfont::Layer,
    axes: &[babelfont::Axis],
) -> Option<Vec<(u64, u64)>> {
    if axes.is_empty() || axes.iter().any(|a| a.min.is_none() || a.max.is_none()) {
        return None;
    }
    let rules = layer.feature_variation_rules()?;
    let mut key = Vec::with_capacity(axes.len());
    for (rule, axis) in rules.iter().filter_map(|v| v.as_object()).zip(axes.iter()) {
        let min = rule
            .get("min")
            .and_then(|v| v.as_f64())
            .map(fontdrasil::coords::DesignCoord::new)
            .and_then(|d| axis.designspace_to_userspace(d).ok())
            .or(axis.min)?;
        let max = rule
            .get("max")
            .and_then(|v| v.as_f64())
            .map(fontdrasil::coords::DesignCoord::new)
            .and_then(|d| axis.designspace_to_userspace(d).ok())
            .or(axis.max)?;
        key.push((min.to_f64().to_bits(), max.to_f64().to_bits()));
    }
    Some(key)
}

/// Collect every interpolating layer group of `glyph` that `fontir` will build:
/// the base interpolating layers (`layer_should_interpolate`) plus each
/// complete feature-variation (bracket) layer group that `GlyphsBracketLayers`
/// will promote into a `<name>.VAR.<n>` glyph (CW-260).
fn glyph_interpolating_layer_groups(
    glyph: &babelfont::Glyph,
    axes: &[babelfont::Axis],
    master_ids: &[String],
) -> Vec<Vec<usize>> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let base_group: Vec<usize> = glyph
        .layers
        .iter()
        .enumerate()
        .filter_map(|(idx, layer)| layer_should_interpolate(layer).then_some(idx))
        .collect();
    if base_group.len() >= 2 {
        groups.push(base_group);
    }

    let mut variation_buckets: Vec<(Vec<(u64, u64)>, Vec<usize>)> = Vec::new();
    for (idx, layer) in glyph.layers.iter().enumerate() {
        if let Some(key) = variation_layer_group_key(layer, axes) {
            if let Some((_, indices)) = variation_buckets.iter_mut().find(|(k, _)| *k == key) {
                indices.push(idx);
            } else {
                variation_buckets.push((key, vec![idx]));
            }
        }
    }
    for (_, indices) in variation_buckets {
        let has_all_masters = !master_ids.is_empty()
            && master_ids.iter().all(|id| {
                indices.iter().any(|&idx| {
                    let l = &glyph.layers[idx];
                    l.location.is_none()
                        && matches!(&l.master, babelfont::LayerType::AssociatedWithMaster(m) if m == id)
                })
            });
        if has_all_masters && indices.len() >= 2 {
            groups.push(indices);
        }
    }
    groups
}

fn layer_group_has_incompatible_components(
    glyph: &babelfont::Glyph,
    group_indices: &[usize],
) -> bool {
    let Some((&first_idx, other_indices)) = group_indices.split_first() else {
        return false;
    };
    let first_layer = &glyph.layers[first_idx];
    other_indices.iter().any(|&idx| {
        !layer_component_refs(first_layer).eq(layer_component_refs(&glyph.layers[idx]))
    })
}

fn drop_incompatible_paths_in_layer_group(
    glyph: &mut babelfont::Glyph,
    group_indices: &[usize],
) {
    let Some((&first_idx, other_indices)) = group_indices.split_first() else {
        return;
    };
    if other_indices.is_empty() {
        return;
    }
    let first_path_count = glyph.layers[first_idx].paths().count();
    if other_indices
        .iter()
        .any(|&idx| glyph.layers[idx].paths().count() != first_path_count)
    {
        for &idx in group_indices {
            glyph.layers[idx]
                .shapes
                .retain(|shape| !matches!(shape, babelfont::Shape::Path(_)));
        }
        return;
    }
    let mut incompatible_path_indices: Vec<usize> = Vec::new();
    for path_index in 0..first_path_count {
        let Some(first_path) = glyph.layers[first_idx].paths().nth(path_index) else {
            continue;
        };
        let is_incompatible = other_indices.iter().any(|&idx| {
            let Some(other_path) = glyph.layers[idx].paths().nth(path_index) else {
                return true;
            };
            if first_path.closed != other_path.closed
                || first_path.nodes.len() != other_path.nodes.len()
            {
                return true;
            }
            first_path
                .nodes
                .iter()
                .zip(other_path.nodes.iter())
                .any(|(a, b)| a.nodetype != b.nodetype)
        });
        if is_incompatible {
            incompatible_path_indices.push(path_index);
        }
    }
    if !incompatible_path_indices.is_empty() {
        for &idx in group_indices {
            let mut path_counter = 0usize;
            glyph.layers[idx].shapes.retain(|shape| {
                if matches!(shape, babelfont::Shape::Path(_)) {
                    let keep = !incompatible_path_indices.contains(&path_counter);
                    path_counter += 1;
                    keep
                } else {
                    true
                }
            });
        }
    }
}

/// Local replacement for `babelfont::filters::DropIncompatiblePaths::apply`
/// that uses `continue` instead of `break` when a glyph's interpolating layers
/// disagree on path count (CW-259), mutates only the incompatible group's
/// layers so base-glyph drops never wipe compatible Variation (bracket) layers,
/// and checks each complete Variation layer group too (CW-260).
fn drop_incompatible_paths_in_font(font: &mut babelfont::Font) {
    let axes = font.axes.clone();
    let master_ids: Vec<String> = font.masters.iter().map(|m| m.id.clone()).collect();
    for glyph in font.glyphs.iter_mut() {
        let groups = glyph_interpolating_layer_groups(glyph, &axes, &master_ids);
        for group in groups {
            drop_incompatible_paths_in_layer_group(glyph, &group);
        }
    }
}

/// Drop incompatible paths and strip incompatible components in editing mode,
/// or preflight exported glyphs for incompatible component sets in strict/export
/// mode so `fontir` never hits a hard panic (`has N unique sets of components;
/// must have exactly 1`) (CW-258, CW-259, CW-260).
/// Checks both base interpolating layers and complete Variation (bracket) layer
/// groups across `apply_filter_pipeline_inner`, `compile_cached_font_inner`,
/// `compile_babelfont`, and `compile_and_splice_mini_font`.
fn drop_incompatible_paths_and_components_inner(
    font: &mut babelfont::Font,
    options: &CompilationOptions,
) -> Result<(), String> {
    let axes = font.axes.clone();
    let master_ids: Vec<String> = font.masters.iter().map(|m| m.id.clone()).collect();
    if !options.drop_incompatible_paths {
        let offending: Vec<String> = font
            .glyphs
            .iter()
            .filter(|glyph| {
                glyph.exported
                    && glyph_interpolating_layer_groups(glyph, &axes, &master_ids)
                        .iter()
                        .any(|group| layer_group_has_incompatible_components(glyph, group))
            })
            .map(|glyph| glyph.name.to_string())
            .collect();
        if !offending.is_empty() {
            return Err(format!(
                "Incompatible component sets across stations in glyph(s): {}",
                offending.join(", ")
            ));
        }
        return Ok(());
    }
    drop_incompatible_paths_in_font(font);
    // Strip `Shape::Component` from any interpolating group (base or Variation)
    // whose layers have incompatible component sets, keeping any compatible
    // `Shape::Path` contours intact; `fontir` panics otherwise.
    for glyph in font.glyphs.iter_mut() {
        let groups = glyph_interpolating_layer_groups(glyph, &axes, &master_ids);
        for group in groups {
            if layer_group_has_incompatible_components(glyph, &group) {
                for &idx in &group {
                    glyph.layers[idx]
                        .shapes
                        .retain(|shape| !matches!(shape, babelfont::Shape::Component(_)));
                }
            }
        }
    }
    Ok(())
}

fn drop_incompatible_paths_and_components(
    font: &mut babelfont::Font,
    options: &CompilationOptions,
) -> Result<(), JsValue> {
    drop_incompatible_paths_and_components_inner(font, options)
        .map_err(|msg| JsValue::from_str(&msg))
}

/// CW-195: Run `ExpandStrokes` followed by `Fip001Boolean` (optionally gated on
/// `font_has_fip001_boolean`).
fn apply_expand_strokes_and_booleans(
    font: &mut babelfont::Font,
    check_has_boolean: bool,
) -> Result<(), JsValue> {
    counterpunch_core::expand_strokes::ExpandStrokes::new(Vec::new())
        .apply(font)
        .map_err(|e| JsValue::from_str(&format!("ExpandStrokes failed: {:?}", e)))?;
    counterpunch_core::inktrap::apply_inktraps_to_font(font);
    if !check_has_boolean || font_has_fip001_boolean(font) {
        Fip001Boolean
            .apply(font)
            .map_err(|e| JsValue::from_str(&format!("Fip001Boolean failed: {:?}", e)))?;
    }
    Ok(())
}

/// CW-195: Shared pre-compile preparation for unfiltered fonts (dangling axis
/// sanitization, automatic sidebearing bake, stroke expansion, and FIP-001 booleans).
fn prepare_unfiltered_font_for_compile(font: &mut babelfont::Font) -> Result<(), JsValue> {
    sanitize_dangling_axis_references(font);
    bake_automatic_sidebearing_offsets_in_font(font, &HashSet::new());
    apply_expand_strokes_and_booleans(font, true)
}

/// `names_and_features_only` drops every shape once smart components have
/// decided which glyphs stay. The later filters choose glyph names and
/// feature code without looking at shapes, so the result has the same names
/// and features as the full pipeline, without the cost of decomposing.
fn apply_filter_pipeline_inner(
    mut filtered: babelfont::Font,
    options: &CompilationOptions,
    retain_exported_glyphs: bool,
    names_and_features_only: bool,
) -> Result<babelfont::Font, JsValue> {
    if options.skip_features {
        filtered.features = babelfont::Features::default();
    }
    remove_background_layers_for_generation(&mut filtered);
    sanitize_dangling_axis_references(&mut filtered);

    if !names_and_features_only {
        preflight_component_cycles(&mut filtered, options).map_err(err_to_js)?;
        apply_expand_strokes_and_booleans(&mut filtered, false)?;

        drop_incompatible_paths_and_components(&mut filtered, options)?;
    }

    if options.produce_varc_table && counterpunch_core::compile::font_has_smart_composites(&filtered) {
        RewriteSmartAxes
            .apply(&mut filtered)
            .map_err(|e| JsValue::from_str(&format!("RewriteSmartAxes failed: {:?}", e)))?;
    }

    if names_and_features_only {
        for glyph in filtered.glyphs.iter_mut() {
            for layer in glyph.layers.iter_mut() {
                layer.shapes.clear();
            }
        }
    }

    // Both the export and the editing compile contain only exported glyphs:
    // unexported glyphs and feature-parse stubs are dropped. The drop, and
    // the feature pruning that goes with it, happens before
    // `GlyphsBracketLayers` writes variation rules: a rule it generated for a
    // dropped glyph would name a glyph the compiler leaves out, and the
    // compiler's own pruning does not reach those rules. A font with nothing
    // to drop skips the re-parse.
    if retain_exported_glyphs || filtered.glyphs.iter().any(|glyph| !glyph.exported) {
        // CW-165: In editing mode (`drop_incompatible_paths`), a transient
        // multi-shard catch-up or live glyph deletion can leave an exported
        // glyph referencing a missing component target. `RetainGlyphs` tries
        // to decompose every non-retained component target and errors with
        // `GlyphNotFound` if the target is absent from `filtered.glyphs`.
        // Strip dangling component references before `RetainGlyphs` so editing
        // compiles never latch into `failed-latched` on transient shard order.
        if options.drop_incompatible_paths {
            strip_dangling_component_refs(&mut filtered);
        }
        let exported_names: Vec<String> = filtered
            .glyphs
            .iter()
            .filter(|g| g.exported)
            .map(|g| g.name.to_string())
            .collect();
        apply_retain_glyphs_preserving_kerning_masters(
            &RetainGlyphs::new(exported_names),
            &mut filtered,
        )
        .map_err(|e| JsValue::from_str(&format!("RetainGlyphs failed: {:?}", e)))?;
    }

    apply_glyphs_metadata_filters(&mut filtered, options.skip_features)?;

    Ok(filtered)
}

/// CW-204: Shared Glyphs metadata filter sequence (`GlyphsNumberValue`, `GlyphsData`,
/// `GlyphsStylisticSetLabel`, `GlyphsBracketLayers`) used by both full
/// `apply_filter_pipeline_inner` and CW-190's pathless live kerning preview.
fn apply_glyphs_metadata_filters(
    font: &mut babelfont::Font,
    skip_features: bool,
) -> Result<(), JsValue> {
    // `GlyphsNumberValue::apply` serializes `font.features.to_fea()` and parses
    // the full FEA AST before checking `com.schriftgestalt.Glyphs.numberNames`;
    // skip the filter entirely when features are stripped or the font defines
    // no Glyphs Number Values.
    if !skip_features
        && font
            .format_specific
            .contains_key("com.schriftgestalt.Glyphs.numberNames")
    {
        GlyphsNumberValue
            .apply(font)
            .map_err(|e| JsValue::from_str(&format!("GlyphsNumberValue failed: {:?}", e)))?;
    }
    GlyphsData
        .apply(font)
        .map_err(|e| JsValue::from_str(&format!("GlyphsData failed: {:?}", e)))?;
    GlyphsStylisticSetLabel
        .apply(font)
        .map_err(|e| JsValue::from_str(&format!("GlyphsStylisticSetLabel failed: {:?}", e)))?;
    GlyphsBracketLayers::new(vec![])
        .apply(font)
        .map_err(|e| JsValue::from_str(&format!("GlyphsBracketLayers failed: {:?}", e)))?;
    counterpunch_core::compile::suffix_bracket_layer_production_names(font);
    Ok(())
}

fn parse_usize_prefix(text: &str) -> Option<(usize, usize)> {
    let mut end = 0usize;
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            end += ch.len_utf8();
        } else {
            break;
        }
    }
    if end == 0 {
        return None;
    }
    let value = text[..end].parse::<usize>().ok()?;
    Some((value, end))
}

fn extract_span_from_feature_error_entry(entry: &str) -> Option<(usize, usize)> {
    let marker = "span: ";
    let start_idx = entry.find(marker)? + marker.len();
    let rest = &entry[start_idx..];
    let (start, consumed_start) = parse_usize_prefix(rest)?;
    let rest = &rest[consumed_start..];
    if !rest.starts_with("..") {
        return None;
    }
    let rest = &rest[2..];
    let (end, _consumed_end) = parse_usize_prefix(rest)?;
    Some((start, end))
}

fn extract_feature_error_span(error_text: &str) -> Option<(usize, usize)> {
    let mut first_with_span: Option<(usize, usize)> = None;
    let mut search_from = 0usize;

    while let Some(rel_idx) = error_text[search_from..].find("FeatureError {") {
        let entry_start = search_from + rel_idx;
        let entry_end = error_text[entry_start..]
            .find('}')
            .map(|idx| entry_start + idx + 1)
            .unwrap_or(error_text.len());
        let entry = &error_text[entry_start..entry_end];

        if let Some(span) = extract_span_from_feature_error_entry(entry) {
            if first_with_span.is_none() {
                first_with_span = Some(span);
            }
            if entry.contains("is_error: true") {
                return Some(span);
            }
        }

        if entry_end >= error_text.len() {
            break;
        }
        search_from = entry_end;
    }

    first_with_span
}

fn feature_span_debug_context(fea: &str, start: usize, end: usize) -> String {
    let bytes = fea.as_bytes();
    let len = bytes.len();
    if len == 0 {
        return "empty feature code".to_string();
    }

    let clamped_start = start.min(len);
    let clamped_end = end.max(clamped_start).min(len);

    let line_number = bytes[..clamped_start]
        .iter()
        .filter(|b| **b == b'\n')
        .count()
        + 1;
    let line_start = bytes[..clamped_start]
        .iter()
        .rposition(|b| *b == b'\n')
        .map(|idx| idx + 1)
        .unwrap_or(0);
    let line_end = bytes[clamped_start..]
        .iter()
        .position(|b| *b == b'\n')
        .map(|idx| clamped_start + idx)
        .unwrap_or(len);

    let window_start = clamped_start.saturating_sub(80);
    let window_end = (clamped_end + 160).min(len);

    let line_text = String::from_utf8_lossy(&bytes[line_start..line_end])
        .replace('\n', "\\n")
        .replace('\r', "\\r");
    let window_text = String::from_utf8_lossy(&bytes[window_start..window_end])
        .replace('\n', "\\n")
        .replace('\r', "\\r");

    format!(
        "span={}..{} line={} line_text=\"{}\" window=\"{}\"",
        clamped_start, clamped_end, line_number, line_text, window_text
    )
}

fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{}… [truncated, original {} bytes]",
        &text[..end],
        text.len()
    )
}

fn render_feature_parsing_error_entries(diagnostics: &[Diagnostic]) -> String {
    const MAX_ENTRIES: usize = 8;
    let mut rendered = String::new();
    let shown = diagnostics.len().min(MAX_ENTRIES);

    for (index, diagnostic) in diagnostics.iter().take(shown).enumerate() {
        if index > 0 {
            rendered.push_str(", ");
        }
        let span = diagnostic.span();
        let _ = write!(
            rendered,
            "FeatureError {{ message: {:?}, span: {}..{}, is_error: {} }}",
            diagnostic.message.text,
            span.start,
            span.end,
            diagnostic.is_error()
        );
    }

    if diagnostics.len() > shown {
        let _ = write!(
            rendered,
            ", … and {} more FeatureError entries",
            diagnostics.len() - shown
        );
    }

    rendered
}

fn feature_diagnostics_to_error_string(
    prefix: &str,
    diagnostics: &[fea_rs::Diagnostic],
    fea: &str,
    context: &str,
) -> String {
    let rendered = format!(
        "FeatureParsing([{}])",
        render_feature_parsing_error_entries(diagnostics)
    );
    let debug_context = diagnostics
        .iter()
        .find(|diagnostic| diagnostic.is_error())
        .or_else(|| diagnostics.first())
        .map(|diagnostic| {
            let span = diagnostic.span();
            feature_span_debug_context(fea, span.start, span.end)
        })
        .unwrap_or_else(|| "span not found in FeatureParsing payload".to_string());

    format!(
        "{}: {}\n[FeatureDebug:{}] {}",
        prefix, rendered, context, debug_context
    )
}

/// What the user reads. The canvas reads feature errors in their `Debug` form.
fn compile_error_text(err: &BabelfontError) -> String {
    match err {
        BabelfontError::FeatureParsing(_) | BabelfontError::General(_) => format!("{err:?}"),
        _ => err.to_string(),
    }
}

fn feature_debug_error_from_babelfont_error(
    prefix: &str,
    err: &BabelfontError,
    fea: &str,
    context: &str,
) -> JsValue {
    let error_text = compile_error_text(err);
    let error_text = truncate_utf8(&error_text, 4000);
    if error_text.contains("FeatureParsing(") {
        let debug_context = extract_feature_error_span(&error_text)
            .map(|(start, end)| feature_span_debug_context(fea, start, end))
            .unwrap_or_else(|| "span not found in FeatureParsing payload".to_string());
        return JsValue::from_str(&format!(
            "{}: {}\n[FeatureDebug:{}] {}",
            prefix, error_text, context, debug_context
        ));
    }

    JsValue::from_str(&format!("{}: {}", prefix, error_text))
}

struct InMemoryFeatureValidationResolver {
    content_path: PathBuf,
    content: Arc<str>,
    include_dir: Option<PathBuf>,
}

impl SourceResolver for InMemoryFeatureValidationResolver {
    fn get_contents(&self, rel_path: &Path) -> Result<Arc<str>, SourceLoadError> {
        if rel_path == &*self.content_path {
            return Ok(self.content.clone());
        }
        let Some(include_dir) = &self.include_dir else {
            return Err(SourceLoadError::new(
                rel_path.to_path_buf(),
                std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "No include path configured for feature validation",
                ),
            ));
        };
        let path = include_dir
            .join(rel_path)
            .canonicalize()
            .map_err(|error| SourceLoadError::new(rel_path.to_path_buf(), error))?;
        if !path.is_file() {
            return Err(SourceLoadError::new(
                rel_path.to_path_buf(),
                std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!("Feature include file not found: {}", path.display()),
                ),
            ));
        }
        let contents = fs::read_to_string(path)
            .map_err(|error| SourceLoadError::new(rel_path.to_path_buf(), error))?;
        Ok(Arc::from(contents.as_str()))
    }
}

fn feature_validation_resolver(
    fea: &str,
    include_dir: Option<PathBuf>,
) -> (Box<dyn SourceResolver>, PathBuf) {
    (
        Box::new(InMemoryFeatureValidationResolver {
            content_path: PathBuf::new(),
            content: Arc::from(fea),
            include_dir,
        }),
        PathBuf::new(),
    )
}

/// Document state a feature validation passed for: (Y.Doc epoch, font cache
/// epoch, filter options). Both epochs advance on every change that can reach
/// the validated font, so an equal key repeats the same validation.
static FEATURE_VALIDATION_PASSED: Mutex<Option<(u64, u64, u64)>> = Mutex::new(None);

fn feature_validation_key(options: &CompilationOptions) -> (u64, u64, u64) {
    let mut filter_options = options_filter_fingerprint(options);
    if options.skip_features {
        filter_options |= 1 << 8;
    }
    if options.produce_varc_table {
        filter_options |= 1 << 9;
    }
    (
        Y_DOC_EPOCH.load(Ordering::Relaxed),
        FONT_CACHE_EPOCH.load(Ordering::Relaxed),
        filter_options,
    )
}

/// The font's axes, for validating feature code: condition sets (a
/// variation's, among them) and variable values must name an axis the font
/// has. Validation computes no variation data.
struct ValidationVariationInfo {
    axes: Vec<fontdrasil::types::Axis>,
}

impl ValidationVariationInfo {
    fn for_font(font: &babelfont::Font) -> Self {
        let axes = font
            .fontdrasil_axes()
            .map(|axes| axes.iter().cloned().collect())
            .unwrap_or_default();
        ValidationVariationInfo { axes }
    }
}

/// Validation never computes variation data, so it never fails.
#[derive(Debug)]
struct ValidationOnly;

impl std::fmt::Display for ValidationOnly {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("feature validation computes no variation data")
    }
}

impl std::error::Error for ValidationOnly {}

impl fea_rs::compile::VariationInfo for ValidationVariationInfo {
    type Error = ValidationOnly;

    fn axis_count(&self) -> u16 {
        self.axes.len() as u16
    }

    fn axis(&self, axis_tag: write_fonts::types::Tag) -> Option<(usize, &fontdrasil::types::Axis)> {
        self.axes
            .iter()
            .enumerate()
            .find(|(_, axis)| axis.tag == axis_tag)
    }

    fn resolve_variable_metric(
        &self,
        _: &HashMap<fontdrasil::coords::NormalizedLocation, i16>,
    ) -> Result<
        (
            i16,
            Vec<(write_fonts::tables::variations::VariationRegion, i16)>,
        ),
        Self::Error,
    > {
        Ok((0, Vec::new()))
    }

    fn resolve_glyphs_number_value(
        &self,
        _: &str,
    ) -> Result<HashMap<fontdrasil::coords::NormalizedLocation, f64>, Self::Error> {
        Ok(HashMap::new())
    }
}

fn validate_feature_source_with_full_filter_pipeline_internal(
    options: &CompilationOptions,
) -> Result<(), String> {
    let validation_key = feature_validation_key(options);
    if *lock_unpoisoned(&FEATURE_VALIDATION_PASSED) == Some(validation_key) {
        return Ok(());
    }
    validate_feature_source_uncached(options)?;
    *lock_unpoisoned(&FEATURE_VALIDATION_PASSED) = Some(validation_key);
    Ok(())
}

fn features_use_glyph_predicates(features: &babelfont::Features) -> bool {
    features.classes.values().any(|c| c.code.contains("$["))
        || features.prefixes.values().any(|p| p.code.contains("$["))
        || features.features.iter().any(|(_, f)| f.code.contains("$["))
}

fn validate_feature_source_uncached(options: &CompilationOptions) -> Result<(), String> {
    let as_text = |error: JsValue| error.as_string().unwrap_or_else(|| format!("{:?}", error));
    // CW-92: Inspect `SHARED_ACTIVE_FONT.header.features` directly in unified mode
    // (zero glyph cloning); in legacy `FONT_CACHE` mode reuse the `Arc<Font>`.
    let (uses_glyph_predicates, legacy_arc) = {
        let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
        if let Some(shared) = shared_guard.as_deref() {
            (features_use_glyph_predicates(&shared.header.features), None)
        } else {
            let font = get_or_rebuild_font_cache().map_err(as_text)?;
            let uses = features_use_glyph_predicates(&font.features);
            (uses, Some(font))
        }
    };
    let mut validation_font = if uses_glyph_predicates {
        if let Some(arc) = legacy_arc {
            Arc::unwrap_or_clone(arc)
        } else if let Some(compile_font) = materialize_for_compile_from_shared() {
            compile_font
        } else {
            get_or_rebuild_font_cache_owned().map_err(as_text)?
        }
    } else {
        drop(legacy_arc);
        path_free_cached_font().map_err(as_text)?
    };
    // Sparse cloud hydration keeps full feature code while only loading the
    // working glyph set. Stub unloaded catalog glyphs before `RetainGlyphs`
    // parses the FEA so valid rules referencing unloaded glyphs do not fail
    // with "neither a known glyph" (matching `compile_cached_font`).
    prepare_font_for_layout_subset_from_caches(&mut validation_font);
    let filtered_font = if uses_glyph_predicates {
        apply_filter_pipeline_owned(validation_font, options, true)
    } else {
        apply_filter_pipeline_inner(validation_font, options, true, true)
    };
    let filtered_font = filtered_font.map_err(as_text)?;
    let fea = filtered_font
        .features
        .to_compilable_fea(filtered_font.source.as_deref());
    let glyph_map = GlyphMap::new(filtered_font.glyphs.iter().map(|glyph| glyph.name.as_str()))
        .map_err(|error| format!("Feature validation failed: {:?}", error))?;
    let include_dir = filtered_font
        .source
        .as_ref()
        .and_then(|path| path.parent().map(|parent| parent.to_path_buf()));
    // CW-150: Compute `ValidationVariationInfo` and drop `filtered_font` BEFORE
    // `parse_root` so the filtered font and FEA parse AST do not overlap in WASM memory.
    let var_info = ValidationVariationInfo::for_font(&filtered_font);
    drop(filtered_font);
    let (resolver, root_path) = feature_validation_resolver(&fea, include_dir);

    let (ast, parse_diagnostics) = parse_root(root_path, Some(&glyph_map), resolver)
        .map_err(|error| format!("Feature validation failed: {:?}", error))?;
    if parse_diagnostics.has_errors() {
        return Err(feature_diagnostics_to_error_string(
            "Feature validation failed",
            parse_diagnostics.diagnostics(),
            &fea,
            "validate_feature_source_with_full_filter_pipeline",
        ));
    }

    let validation_diagnostics = fea_rs::compile::validate(&ast, &glyph_map, Some(&var_info));
    if validation_diagnostics.has_errors() {
        return Err(feature_diagnostics_to_error_string(
            "Feature validation failed",
            validation_diagnostics.diagnostics(),
            &fea,
            "validate_feature_source_with_full_filter_pipeline",
        ));
    }

    Ok(())
}

#[wasm_bindgen]
pub fn validate_feature_source_with_full_filter_pipeline(options: &JsValue) -> Result<(), JsValue> {
    let compilation_options = parse_compilation_options(options);

    validate_feature_source_with_full_filter_pipeline_internal(&compilation_options)
        .map_err(|error| JsValue::from_str(&error))
}

fn drop_unresolved_components(font: &mut babelfont::Font) {
    let names: HashSet<SmolStr> = font.glyphs.iter().map(|glyph| glyph.name.clone()).collect();
    for glyph in font.glyphs.iter_mut() {
        for layer in glyph.layers.iter_mut() {
            layer.shapes.retain(|shape| match shape {
                babelfont::Shape::Component(component) => names.contains(&component.reference),
                babelfont::Shape::Path(_) | babelfont::Shape::FormatSpecific(_) => true,
            });
        }
    }
}

fn apply_compile_feature_overlay(font: &mut babelfont::Font) {
    let extra = lock_unpoisoned(&COMPILE_FEATURE_OVERLAY).clone();
    if extra.trim().is_empty() {
        return;
    }
    const MARKER: &str = "# Automatic Code";
    let block = format!("\n{extra}\n");
    if let Some((_, entry)) = font
        .features
        .features
        .iter_mut()
        .find(|(tag, _)| tag.as_str() == "mkmk")
    {
        if let Some(index) = entry.code.find(MARKER) {
            entry.code.insert_str(index + MARKER.len(), &block);
        } else {
            entry.code.push_str(&format!("\n{MARKER}{block}"));
        }
    } else {
        font.features
            .features
            .push((SmolStr::new_inline("mkmk"), Default::default()));
        if let Some((_, entry)) = font.features.features.last_mut() {
            entry.code = format!("{MARKER}{block}");
            entry.automatic = false;
        }
    }
}

#[wasm_bindgen]
pub fn set_compile_feature_overlay(text: &str) {
    let mut guard = lock_unpoisoned(&COMPILE_FEATURE_OVERLAY);
    if *guard != text {
        *guard = text.to_string();
        drop(guard);
        WorkerCompileCache::lock().subset_header = None;
        WorkerCompileCache::lock().subset_pruned_features = None;
        WorkerCompileCache::lock().bump_features_epoch();
        invalidate_last_compiled_ttf();
        lock_unpoisoned(&DEBUG_SETTINGS_TO_FONT_HASH_CACHE).clear();
    }
}

/// Before a compile, looks for components that lead back to their own glyph,
/// which fontc never returns from. An editing compile leaves out the ones that
/// close the cycle and says so; an export fails and names the glyphs.
fn preflight_component_cycles(
    font: &mut babelfont::Font,
    options: &CompilationOptions,
) -> Result<(), BabelfontError> {
    if !options.drop_incompatible_paths {
        return check_component_cycles(font);
    }
    for _cycle in break_component_cycles(font) {
        #[cfg(target_arch = "wasm32")]
        web_sys::console::warn_1(
            &format!(
                "[Rust] Left out a component that leads back to its own glyph: {}",
                _cycle.join(" → ")
            )
            .into(),
        );
    }
    Ok(())
}

/// Compiles a font that went through the filter pipeline. Every direct fontc
/// call is made here, the others by `BabelfontIrSource::compile`.
fn compile_filtered(
    mut font: babelfont::Font,
    options: CompilationOptions,
) -> Result<Vec<u8>, BabelfontError> {
    preflight_component_cycles(&mut font, &options)?;
    BabelfontIrSource::compile_filtered(font, options)
}

#[cfg(test)]
fn compiled_ttf_options_compatible(cached_fp: u64, requested_fp: u64) -> bool {
    // Must match exactly: skip_metrics (1<<2), skip_outlines (1<<3),
    // dont_use_production_names (1<<4), drop_incompatible_paths (1<<5).
    const EXACT_MASK: u64 = (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5);
    if (cached_fp & EXACT_MASK) != (requested_fp & EXACT_MASK) {
        return false;
    }
    // A cached TTF compiled WITH features/kerning/VARC is a strict superset of
    // an outline-only preview request that skips them (patching glyf/gvar/hmtx
    // into it preserves full GSUB/GPOS shaping during live drag too).
    let cached_skip_kern = (cached_fp & 1) != 0;
    let req_skip_kern = (requested_fp & 1) != 0;
    if cached_skip_kern && !req_skip_kern {
        return false;
    }
    let cached_skip_feat = (cached_fp & (1 << 1)) != 0;
    let req_skip_feat = (requested_fp & (1 << 1)) != 0;
    if cached_skip_feat && !req_skip_feat {
        return false;
    }
    let cached_varc = (cached_fp & (1 << 6)) != 0;
    let req_varc = (requested_fp & (1 << 6)) != 0;
    if !cached_varc && req_varc {
        return false;
    }
    true
}

fn ttf_has_varc_table(ttf_bytes: &[u8]) -> bool {
    read_fonts::FontRef::new(ttf_bytes)
        .ok()
        .is_some_and(|f| f.table_data(read_fonts::types::Tag::new(b"VARC")).is_some())
}

fn shared_subset_has_smart_composites(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    glyph_order: &[SmolStr],
    patch_state: Option<&CommittedTtfPatchState>,
) -> bool {
    let glyph_is_smart = |g: &babelfont::Glyph| {
        !g.component_axes.is_empty() || g.layers.iter().any(|l| l.is_smart_composite())
    };
    if let Some(state) = patch_state {
        state
            .glyph_signatures
            .keys()
            .any(|name| shared.get_glyph(name.as_str()).is_some_and(glyph_is_smart))
    } else {
        glyph_order
            .iter()
            .any(|name| shared.get_glyph(name.as_str()).is_some_and(glyph_is_smart))
    }
}

/// CW-14: Check whether a cached `CompiledTtfCacheEntry` satisfies `requested_fp`.
///
/// - `skip_metrics`, `skip_outlines`, `dont_use_production_names`, and
///   `drop_incompatible_paths` must match exactly.
/// - A cached TTF compiled WITH kerning/features (`skip_kerning: false` /
///   `skip_features: false`) satisfies requests with `skip_kerning: true` and/or
///   `skip_features: true`, never vice versa.
/// - Bit `1 << 6` (`produce_varc_table`) only affects output when smart composites
///   are present (`varc_rewritten` / `current_has_smart_composites`). When neither
///   the cached TTF nor the current subset has smart composites, `produce_varc_table`
///   is ignored because `true` and `false` produce bit-identical TTFs.
fn compiled_ttf_entry_options_compatible(
    entry: &CompiledTtfCacheEntry,
    requested_fp: u64,
    current_has_smart_composites: bool,
) -> bool {
    const EXACT_MASK: u64 = (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5);
    if (entry.options_compile_fp & EXACT_MASK) != (requested_fp & EXACT_MASK) {
        return false;
    }
    let cached_skip_kern = (entry.options_compile_fp & 1) != 0;
    let req_skip_kern = (requested_fp & 1) != 0;
    if cached_skip_kern && !req_skip_kern {
        return false;
    }
    let cached_skip_feat = (entry.options_compile_fp & (1 << 1)) != 0;
    let req_skip_feat = (requested_fp & (1 << 1)) != 0;
    if cached_skip_feat && !req_skip_feat {
        return false;
    }
    let cached_varc = (entry.options_compile_fp & (1 << 6)) != 0;
    let req_varc = (requested_fp & (1 << 6)) != 0;
    if cached_varc && !req_varc && entry.varc_rewritten {
        return false;
    }
    if !cached_varc && req_varc && current_has_smart_composites {
        return false;
    }
    true
}

fn invalidate_last_compiled_ttf() {
    WorkerCompileCache::lock().compiled_ttf = None;
}

fn anchor_partner_names(name: &str) -> Vec<String> {
    if name.is_empty() {
        return Vec::new();
    }
    if name == "entry" {
        return vec!["exit".to_string()];
    }
    if name == "exit" {
        return vec!["entry".to_string()];
    }
    if let Some(suffix) = name
        .strip_prefix("entry")
        .filter(|s| s.starts_with('.') || s.starts_with('_'))
    {
        return vec![format!("exit{}", suffix)];
    }
    if let Some(suffix) = name
        .strip_prefix("exit")
        .filter(|s| s.starts_with('.') || s.starts_with('_'))
    {
        return vec![format!("entry{}", suffix)];
    }
    if let Some(stripped) = name.strip_prefix('_') {
        // Mark anchor `_top` attaches to base `top` (and ligature `top_1`, etc.).
        return vec![stripped.to_string()];
    }
    let mut partners = vec![format!("_{}", name)];
    // Ligature anchor `top_1` -> mark partner `_top`.
    if let Some((base, suffix)) = name.rsplit_once('_') {
        if !base.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) {
            partners.push(format!("_{}", base));
        }
    }
    partners
}

fn subset_has_gpos_partner_for_anchors(
    base_font: &babelfont::Font,
    changed_anchor_names: &HashSet<String>,
) -> bool {
    if changed_anchor_names.is_empty() {
        return false;
    }
    let mut exact_partners: HashSet<String> = HashSet::new();
    let mut ligature_prefixes: Vec<String> = Vec::new();
    for name in changed_anchor_names {
        // Ligature caret anchors (`caret`, `caret_1`, `vcaret`, `vcaret_1`)
        // have no partner anchor — fontc compiles them directly into
        // `GDEF.LigatureCaretList`, so `fast_ttf_patch` must fall back.
        if name == "caret"
            || name == "vcaret"
            || name.starts_with("caret_")
            || name.starts_with("vcaret_")
        {
            return true;
        }
        for partner in anchor_partner_names(name) {
            if name.starts_with('_') {
                ligature_prefixes.push(format!("{}_", partner));
            }
            exact_partners.insert(partner);
        }
    }
    for glyph in base_font.glyphs.iter() {
        if !glyph.exported {
            continue;
        }
        for layer in &glyph.layers {
            if layer.is_background {
                continue;
            }
            for anchor in &layer.anchors {
                if exact_partners.contains(&anchor.name)
                    || ligature_prefixes
                        .iter()
                        .any(|prefix| anchor.name.starts_with(prefix))
                {
                    return true;
                }
            }
        }
    }
    false
}

fn collect_component_transitive_anchor_names(
    base_font: &babelfont::Font,
    seed_refs: &[&str],
    out: &mut HashSet<String>,
) {
    let mut visited: HashSet<&str> = HashSet::new();
    let mut stack: Vec<&str> = seed_refs.to_vec();
    while let Some(glyph_name) = stack.pop() {
        if !visited.insert(glyph_name) {
            continue;
        }
        let Some(glyph) = base_font.glyphs.get(glyph_name) else {
            continue;
        };
        for layer in &glyph.layers {
            if layer.is_background {
                continue;
            }
            for anchor in &layer.anchors {
                out.insert(anchor.name.clone());
            }
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(comp) = shape {
                    if !visited.contains(comp.reference.as_str()) {
                        stack.push(comp.reference.as_str());
                    }
                }
            }
        }
    }
}

fn component_transforms_differ(
    existing: &babelfont::Component,
    incoming: &babelfont::Component,
) -> bool {
    let a = existing.transform.as_affine().as_coeffs();
    let b = incoming.transform.as_affine().as_coeffs();
    a.iter().zip(b.iter()).any(|(x, y)| (x - y).abs() > 1e-6)
}

fn collect_changed_component_anchors(
    base_font: &babelfont::Font,
    existing_components: &[&babelfont::Component],
    incoming_components: &[&babelfont::Component],
    extra_refs: &[&str],
    force_changed: bool,
    changed_anchor_names: &mut HashSet<String>,
) {
    if existing_components.is_empty() && incoming_components.is_empty() && extra_refs.is_empty() {
        return;
    }
    let components_changed = force_changed
        || existing_components.len() != incoming_components.len()
        || existing_components
            .iter()
            .zip(incoming_components.iter())
            .any(|(existing, incoming)| {
                existing.reference != incoming.reference
                    || component_transforms_differ(existing, incoming)
            });
    if !components_changed {
        return;
    }
    let mut refs: Vec<&str> = existing_components
        .iter()
        .map(|comp| comp.reference.as_str())
        .collect();
    refs.extend(incoming_components.iter().map(|c| c.reference.as_str()));
    refs.extend_from_slice(extra_refs);
    collect_component_transitive_anchor_names(base_font, &refs, changed_anchor_names);
}

fn collect_changed_layer_anchors(
    existing_anchors: &[babelfont::Anchor],
    incoming_anchors: &[(&str, f64, f64)],
    changed_anchor_names: &mut HashSet<String>,
) {
    if existing_anchors.len() != incoming_anchors.len() {
        for existing in existing_anchors {
            changed_anchor_names.insert(existing.name.clone());
        }
        for &(inc_name, _, _) in incoming_anchors {
            changed_anchor_names.insert(inc_name.to_string());
        }
        return;
    }
    for (existing, &(inc_name, inc_x, inc_y)) in existing_anchors.iter().zip(incoming_anchors.iter())
    {
        if existing.name != inc_name
            || (existing.x - inc_x).abs() > 1e-6
            || (existing.y - inc_y).abs() > 1e-6
        {
            changed_anchor_names.insert(existing.name.clone());
            changed_anchor_names.insert(inc_name.to_string());
        }
    }
}


fn lookup_patchable_ttf_base_with_gpos_flag(
    prepared_subset_key: &str,
    current_base_epoch: u64,
    current_compile_fp: u64,
    dirty_glyph_names: Option<&[SmolStr]>,
    overlay_is_compile_filter: bool,
    will_overwrite_gpos: bool,
) -> Option<(Arc<Vec<u8>>, Arc<Vec<SmolStr>>, Arc<HashMap<SmolStr, u16>>)> {
    let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
    let ttf_guard_guard = WorkerCompileCache::lock(); let ttf_guard = &ttf_guard_guard.compiled_ttf;
    ttf_guard.as_ref().and_then(|entry| {
        let current_has_smart = shared_guard.as_deref().map_or(true, |shared| {
            shared_subset_has_smart_composites(
                shared,
                &entry.glyph_order,
                entry.committed_patch_state.as_ref(),
            )
        });
        if entry.subset_key == prepared_subset_key
            && entry.base_font_cache_epoch == current_base_epoch
            && compiled_ttf_entry_options_compatible(entry, current_compile_fp, current_has_smart)
            && entry.overlay.is_patchable_for(
                dirty_glyph_names,
                overlay_is_compile_filter,
                will_overwrite_gpos,
            )
        {
            Some((
                Arc::clone(&entry.ttf_bytes),
                Arc::clone(&entry.glyph_order),
                Arc::clone(&entry.name_to_gid),
            ))
        } else {
            None
        }
    })
}

fn lookup_patchable_ttf_base(
    prepared_subset_key: &str,
    current_base_epoch: u64,
    current_compile_fp: u64,
    dirty_glyph_names: Option<&[SmolStr]>,
    overlay_is_compile_filter: bool,
) -> Option<(Arc<Vec<u8>>, Arc<Vec<SmolStr>>, Arc<HashMap<SmolStr, u16>>)> {
    lookup_patchable_ttf_base_with_gpos_flag(
        prepared_subset_key,
        current_base_epoch,
        current_compile_fp,
        dirty_glyph_names,
        overlay_is_compile_filter,
        false,
    )
}

fn store_last_compiled_ttf_with_overlay_arc(
    subset_key: &str,
    base_font_cache_epoch: u64,
    options: &CompilationOptions,
    ttf_bytes: Arc<Vec<u8>>,
    overlay: CompiledTtfOverlayKind,
    compiled_shared: Option<&counterpunch_core::doc_store::SharedUnifiedFont>,
    expected_publish_seq: Option<u64>,
) {
    if options.skip_outlines {
        return;
    }
    let Some(glyph_order) = fast_ttf_patch::extract_ttf_glyph_order(ttf_bytes.as_slice()) else {
        return;
    };
    let name_to_gid = build_glyph_name_to_gid_map(&glyph_order);
    let ttf_hash = fnv1a_32_bytes(ttf_bytes.as_slice());
    let committed_patch_state = if matches!(overlay, CompiledTtfOverlayKind::Clean) {
        build_committed_ttf_patch_state_for_subset(subset_key, &glyph_order, compiled_shared)
    } else {
        None
    };
    let varc_rewritten = options.produce_varc_table
        && (ttf_has_varc_table(ttf_bytes.as_slice())
            || compiled_shared.is_some_and(|shared| {
                shared_subset_has_smart_composites(
                    shared,
                    &glyph_order,
                    committed_patch_state.as_ref(),
                )
            }));
    let effective_expected_publish_seq = expected_publish_seq
        .filter(|&seq| seq != 0)
        .or_else(|| compiled_shared.map(|s| s.publish_seq));
    let publish_seq = compiled_shared
        .map(|s| s.publish_seq)
        .or(effective_expected_publish_seq)
        .unwrap_or(0);
    let header_revision = compiled_shared.map(|s| s.header_revision).unwrap_or(0);
    let entry = CompiledTtfCacheEntry {
        subset_key: subset_key.to_string(),
        base_font_cache_epoch,
        publish_seq,
        header_revision,
        options_compile_fp: options_compile_fingerprint(options),
        varc_rewritten,
        glyph_order: Arc::new(glyph_order),
        name_to_gid: Arc::new(name_to_gid),
        ttf_bytes,
        ttf_hash,
        overlay,
        committed_patch_state,
    };
    WorkerCompileCache::lock().commit_compiled_ttf(effective_expected_publish_seq, entry);
}

#[cfg(test)]
fn store_last_compiled_ttf_with_overlay(
    subset_key: &str,
    base_font_cache_epoch: u64,
    options: &CompilationOptions,
    ttf_bytes: &[u8],
    overlay: CompiledTtfOverlayKind,
) {
    // CW-121(a): Drop old cached TTF bytes BEFORE allocating `ttf_bytes.to_vec()`.
    WorkerCompileCache::lock().compiled_ttf = None;
    let shared = crate::model_bridge::SHARED_ACTIVE_FONT.load_full();
    let expected_publish_seq = shared.as_ref().map(|s| s.publish_seq);
    store_last_compiled_ttf_with_overlay_arc(
        subset_key,
        base_font_cache_epoch,
        options,
        Arc::new(ttf_bytes.to_vec()),
        overlay,
        shared.as_deref(),
        expected_publish_seq,
    );
}

#[cfg(test)]
fn store_last_compiled_ttf(
    subset_key: &str,
    base_font_cache_epoch: u64,
    options: &CompilationOptions,
    ttf_bytes: &[u8],
) {
    store_last_compiled_ttf_with_overlay(
        subset_key,
        base_font_cache_epoch,
        options,
        ttf_bytes,
        CompiledTtfOverlayKind::Clean,
    );
}

/// The window asks this only to save a copy, so a cache in use is a miss.
/// CW-132: If `LAST_COMPILED_TTF_CACHE` holds identical bytes to `ttf_bytes`,
/// return a shared `Arc<Vec<u8>>` so `harfrust_create_font` drops its transient copy.
pub(crate) fn shared_last_compiled_ttf_if_eq(ttf_bytes: &[u8]) -> Option<Arc<Vec<u8>>> {
    let guard_guard = WorkerCompileCache::try_lock()?; let guard = &guard_guard.compiled_ttf;
    let entry = guard.as_ref()?;
    if entry.ttf_bytes.as_slice() == ttf_bytes {
        Some(Arc::clone(&entry.ttf_bytes))
    } else {
        None
    }
}

/// CW-137 / CW-145: Return a shared `Arc<Vec<u8>>` from `LAST_COMPILED_TTF_CACHE` when
/// BOTH its byte length and full-pass 32-bit FNV-1a content hash match so
/// `harfrust_create_font_from_last_compiled` avoids copying TTF bytes across JS/WASM
/// without risking silent aliasing between equal-length fonts.
pub(crate) fn shared_last_compiled_ttf_if_len_and_hash(
    expected_len: usize,
    expected_hash: u32,
) -> Option<Arc<Vec<u8>>> {
    let guard_guard = WorkerCompileCache::try_lock()?; let guard = &guard_guard.compiled_ttf;
    let entry = guard.as_ref()?;
    if entry.ttf_bytes.len() == expected_len && entry.ttf_hash == expected_hash {
        Some(Arc::clone(&entry.ttf_bytes))
    } else {
        None
    }
}

fn store_preview_compiled_ttf_if_needed_arc(
    subset_key: &str,
    base_font_cache_epoch: u64,
    options: &CompilationOptions,
    ttf_bytes: Arc<Vec<u8>>,
    overlay: CompiledTtfOverlayKind,
) {
    let requested_fp = options_compile_fingerprint(options);
    let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
    let (should_store, expected_publish_seq) = {
        let guard_guard = WorkerCompileCache::lock();
        let active_publish_seq = guard_guard.active_publish_seq;
        let guard = &guard_guard.compiled_ttf;
        let should_store = !guard.as_ref().is_some_and(|e| {
            let current_has_smart = shared_guard.as_deref().map_or(true, |shared| {
                shared_subset_has_smart_composites(
                    shared,
                    &e.glyph_order,
                    e.committed_patch_state.as_ref(),
                )
            });
            e.subset_key == subset_key
                && e.base_font_cache_epoch == base_font_cache_epoch
                && matches!(
                    e.overlay,
                    CompiledTtfOverlayKind::Clean | CompiledTtfOverlayKind::CompileFilter { .. }
                )
                && compiled_ttf_entry_options_compatible(e, requested_fp, current_has_smart)
        });
        let expected_publish_seq = (active_publish_seq != 0)
            .then_some(active_publish_seq)
            .or_else(|| shared_guard.as_deref().map(|s| s.publish_seq));
        (should_store, expected_publish_seq)
    };
    if should_store {
        store_last_compiled_ttf_with_overlay_arc(
            subset_key,
            base_font_cache_epoch,
            options,
            ttf_bytes,
            overlay,
            None,
            expected_publish_seq,
        );
    }
}

#[cfg(test)]
fn store_preview_compiled_ttf_if_needed(
    subset_key: &str,
    base_font_cache_epoch: u64,
    options: &CompilationOptions,
    ttf_bytes: &[u8],
    overlay: CompiledTtfOverlayKind,
) {
    store_preview_compiled_ttf_if_needed_arc(
        subset_key,
        base_font_cache_epoch,
        options,
        Arc::new(ttf_bytes.to_vec()),
        overlay,
    );
}

fn glyph_has_subtraction_or_smart_composite(glyph: &babelfont::Glyph) -> bool {
    glyph.layers.iter().any(|layer| {
        if layer.is_background {
            return false;
        }
        layer.is_smart_composite() || layer.shapes.iter().any(shape_has_fip001_boolean)
    })
}

fn layer_should_interpolate(layer: &babelfont::Layer) -> bool {
    !layer.is_background
        && !layer.is_feature_variation()
        && (matches!(layer.master, babelfont::LayerType::DefaultForMaster(_))
            || layer.location.is_some())
}

fn layer_component_refs(layer: &babelfont::Layer) -> impl Iterator<Item = &str> {
    layer.shapes.iter().filter_map(|shape| match shape {
        babelfont::Shape::Component(comp) => Some(comp.reference.as_str()),
        _ => None,
    })
}

/// True when a glyph's interpolating layers do not share a single component
/// reference sequence. `fontir::glyph::GlyphBuilder::try_build` asserts
/// `component_sets.len() == 1` and panics otherwise.
fn glyph_has_incompatible_components(glyph: &babelfont::Glyph) -> bool {
    let mut first_layer: Option<&babelfont::Layer> = None;
    for layer in &glyph.layers {
        if !layer_should_interpolate(layer) {
            continue;
        }
        match first_layer {
            None => first_layer = Some(layer),
            Some(expected) if !layer_component_refs(expected).eq(layer_component_refs(layer)) => {
                return true
            }
            _ => {}
        }
    }
    false
}

/// Precompute base glyph names that have `<name>.VAR.<n>` entries in
/// `base_glyph_order` (with their occurrence count) in a single
/// O(|base_glyph_order|) pass. For fonts without bracket layers (the common
/// case), returns `None` with zero heap allocations.
fn collect_var_suffix_base_names(base_glyph_order: &[SmolStr]) -> Option<HashMap<&str, usize>> {
    let mut bases: Option<HashMap<&str, usize>> = None;
    for entry in base_glyph_order {
        if let Some((base, _)) = entry.as_str().split_once(".VAR.") {
            *bases
                .get_or_insert_with(HashMap::new)
                .entry(base)
                .or_insert(0) += 1;
        }
    }
    bases
}

fn collect_fast_patch_mini_font_from_source(
    subset_font: &babelfont::Font,
    dirty_glyph_names: &[SmolStr],
    options: &CompilationOptions,
    var_suffix_bases: Option<&HashMap<&str, usize>>,
    extra_overlay_components: &[SmolStr],
    allow_single_var_ruleset: bool,
) -> Option<(babelfont::Font, Vec<SmolStr>)> {
    collect_fast_patch_mini_font_from_glyphs(
        subset_font,
        subset_font.glyphs.iter(),
        |name| subset_font.glyphs.get(name),
        dirty_glyph_names,
        options,
        var_suffix_bases,
        extra_overlay_components,
        allow_single_var_ruleset,
    )
}

#[allow(clippy::too_many_arguments)]
fn collect_fast_patch_mini_font_from_glyphs<'a>(
    header: &babelfont::Font,
    glyphs_for_rev_deps: impl IntoIterator<Item = &'a babelfont::Glyph>,
    get_glyph: impl Fn(&str) -> Option<&'a babelfont::Glyph>,
    dirty_glyph_names: &[SmolStr],
    options: &CompilationOptions,
    var_suffix_bases: Option<&HashMap<&str, usize>>,
    extra_overlay_components: &[SmolStr],
    allow_single_var_ruleset: bool,
) -> Option<(babelfont::Font, Vec<SmolStr>)> {
    if options.skip_outlines || dirty_glyph_names.is_empty() || dirty_glyph_names.len() > 32 {
        return None;
    }
    if !can_compile_already_filtered(header, options) {
        return None;
    }
    let effective_allow_single_var = allow_single_var_ruleset;

    // Bug 1B / CM-5: Single-pass reverse component adjacency map + O(V+E) BFS
    // to expand dirty glyphs to any reverse composite dependents in `subset_font`
    // (e.g. manual composites referencing an edited base glyph whose xMin/lsb
    // changed), avoiding repeated full-subset scans on every 60 fps drag frame.
    let mut reverse_component_deps: HashMap<&str, Vec<&SmolStr>> = HashMap::new();
    for glyph in glyphs_for_rev_deps {
        for layer in &glyph.layers {
            if layer.is_background {
                continue;
            }
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(comp) = shape {
                    reverse_component_deps
                        .entry(comp.reference.as_str())
                        .or_default()
                        .push(&glyph.name);
                }
            }
        }
    }
    let mut expanded_dirty_set: HashSet<SmolStr> = dirty_glyph_names.iter().cloned().collect();
    let mut bfs_queue: Vec<SmolStr> = dirty_glyph_names.to_vec();
    let mut bfs_idx = 0;
    while bfs_idx < bfs_queue.len() && expanded_dirty_set.len() <= 32 {
        let current = bfs_queue[bfs_idx].clone();
        bfs_idx += 1;
        if let Some(dependents) = reverse_component_deps.get(current.as_str()) {
            for &dep in dependents {
                if expanded_dirty_set.insert(dep.clone()) {
                    if expanded_dirty_set.len() > 32 {
                        break;
                    }
                    bfs_queue.push(dep.clone());
                }
            }
        }
    }
    if expanded_dirty_set.len() > 32 {
        return None;
    }
    let expanded_dirty_glyphs: Vec<SmolStr> = expanded_dirty_set.iter().cloned().collect();

    let push_component_refs =
        |glyph: &babelfont::Glyph, needed: &HashSet<SmolStr>, stack: &mut Vec<SmolStr>| {
            for layer in &glyph.layers {
                if layer.is_background {
                    continue;
                }
                for shape in &layer.shapes {
                    if let babelfont::Shape::Component(comp) = shape {
                        if !needed.contains(&comp.reference) {
                            stack.push(comp.reference.clone());
                        }
                    }
                }
            }
        };
    let collect_transitive_deps =
        |mut stack: Vec<SmolStr>, needed: &mut HashSet<SmolStr>| -> Option<()> {
            while let Some(name) = stack.pop() {
                if !needed.insert(name.clone()) {
                    continue;
                }
                let glyph = get_glyph(name.as_str())?;
                if !glyph_eligible_for_fast_patch(
                    glyph,
                    var_suffix_bases,
                    effective_allow_single_var,
                    options.drop_incompatible_paths,
                ) {
                    return None;
                }
                if !(options.drop_incompatible_paths && glyph_has_incompatible_components(glyph)) {
                    push_component_refs(glyph, needed, &mut stack);
                } else {
                    // CW-25: Base interpolating components will be stripped by
                    // `drop_incompatible_paths_and_components_inner`; skip pulling
                    // incompatible base component refs so dropped components cannot
                    // drag an ineligible target into `mini_font`. Still collect
                    // non-base (e.g. feature-variation) component refs if any.
                    for layer in &glyph.layers {
                        if layer.is_background || layer_should_interpolate(layer) {
                            continue;
                        }
                        for shape in &layer.shapes {
                            if let babelfont::Shape::Component(comp) = shape {
                                if !needed.contains(&comp.reference) {
                                    stack.push(comp.reference.clone());
                                }
                            }
                        }
                    }
                }
            }
            Some(())
        };

    // Collect dirty glyphs + transitive component targets.
    let mut needed: HashSet<SmolStr> = HashSet::new();
    let mut stack: Vec<SmolStr> = expanded_dirty_glyphs.clone();
    stack.extend(extra_overlay_components.iter().cloned());
    collect_transitive_deps(stack, &mut needed)?;
    if let Some(notdef) = get_glyph(".notdef") {
        if notdef.exported && !needed.contains(".notdef") {
            // `.notdef` is never spliced into `base_ttf` when not dirty, but
            // `fontc` still compiles it inside `mini_font`. Ensure it cannot
            // bring unfiltered boolean/smart-composite/variation layers or
            // dangling component references into `mini_font` (CW-261).
            if glyph_has_subtraction_or_smart_composite(notdef)
                || notdef.layers.iter().any(|layer| layer.is_feature_variation())
                || var_suffix_bases.is_some_and(|bases| bases.contains_key(".notdef"))
            {
                return None;
            }
            needed.insert(SmolStr::from(".notdef"));
            if !glyph_has_incompatible_components(notdef) {
                let mut notdef_stack: Vec<SmolStr> = Vec::new();
                push_component_refs(notdef, &needed, &mut notdef_stack);
                collect_transitive_deps(notdef_stack, &mut needed)?;
            } else if !options.drop_incompatible_paths {
                return None;
            }
        }
    }
    if needed.len() > 48 {
        return None;
    }

    // Build a tiny mini-font with ONLY `needed` glyphs and stripped kerning/features/names
    // (avoiding cloning all 50–120 subset glyphs, kerning tables, and 23 I18NDictionary
    // name maps on every 60 fps frame; `fast_ttf_patch` copies `name` from `base_ttf`).
    let mut mini_font = babelfont::Font::new();
    mini_font.upm = header.upm;
    mini_font.version = header.version;
    mini_font.axes = header.axes.clone();
    mini_font.date = header.date;
    // CW-272: Copy compile-relevant font format_specific (including `com.counterpunch.inktraps`)
    // so `compile_and_splice_mini_font` applies Automatic Inktraps identically to full compile.
    mini_font.format_specific = clone_font_format_specific_for_compile(&header.format_specific);
    if let Some(fv_prefix) = header.features.prefixes.get("Feature Variation") {
        mini_font
            .features
            .prefixes
            .insert("Feature Variation".into(), fv_prefix.clone());
    }
    mini_font.masters = header
        .masters
        .iter()
        .map(clone_master_without_kerning)
        .collect();
    let mut mini_glyphs = Vec::with_capacity(needed.len());
    for name in &needed {
        if let Some(g) = get_glyph(name.as_str()) {
            mini_glyphs.push(clone_glyph_for_compile(g, true));
        }
    }
    mini_font.glyphs = babelfont::GlyphList(mini_glyphs);
    Some((mini_font, expanded_dirty_glyphs))
}

fn glyph_eligible_for_fast_patch(
    glyph: &babelfont::Glyph,
    var_suffix_bases: Option<&HashMap<&str, usize>>,
    allow_single_var_ruleset: bool,
    drop_incompatible_paths: bool,
) -> bool {
    if !glyph.exported
        || glyph_has_subtraction_or_smart_composite(glyph)
        || (!drop_incompatible_paths && glyph_has_incompatible_components(glyph))
    {
        return false;
    }
    let var_ruleset_count = glyph_distinct_feature_variation_ruleset_count(glyph);
    let matching_var_glyphs = var_suffix_bases.map_or(0, |bases| {
        let by_name = bases.get(glyph.name.as_str()).copied().unwrap_or(0);
        let by_prod = glyph
            .production_name
            .as_deref()
            .filter(|&prod| prod != glyph.name.as_str())
            .and_then(|prod| bases.get(prod).copied())
            .unwrap_or(0);
        by_name + by_prod
    });
    if allow_single_var_ruleset {
        var_ruleset_count <= 1 && matching_var_glyphs <= 1
    } else {
        var_ruleset_count == 0 && matching_var_glyphs == 0
    }
}

fn compile_and_splice_mini_font(
    mut mini_font: babelfont::Font,
    expanded_dirty_glyphs: &[SmolStr],
    options: &CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    base_name_to_gid: Option<&HashMap<SmolStr, u16>>,
) -> Option<Vec<u8>> {
    remove_background_layers_for_generation(&mut mini_font);
    sanitize_dangling_axis_references(&mut mini_font);
    counterpunch_core::expand_strokes::ExpandStrokes::new(Vec::new())
        .apply(&mut mini_font)
        .ok()?;
    counterpunch_core::inktrap::apply_inktraps_to_font(&mut mini_font);
    drop_incompatible_paths_and_components_inner(&mut mini_font, options).ok()?;
    // Match `apply_filter_pipeline_inner`: run `GlyphsData` unconditionally
    // even when `dont_use_production_names` is true so `Unknown`-category marks
    // receive `GlyphCategory::Mark` (zeroing their `hmtx` advance in `fontir`)
    // identically between `fast_ttf_patch` preview and full compiles.
    GlyphsData.apply(&mut mini_font).ok()?;
    // CW-16: Synthesize `<name>.VAR.1` glyphs for single-ruleset FeatureVariations
    // so committed fast-patch compiles and splices both base and variation glyphs
    // while keeping `base_ttf`'s existing GSUB `rvrn` rules intact.
    let has_feature_variation = mini_font
        .glyphs
        .iter()
        .any(|g| g.layers.iter().any(|l| l.is_feature_variation()));
    if has_feature_variation {
        GlyphsBracketLayers::new(vec![])
            .apply(&mut mini_font)
            .ok()?;
        counterpunch_core::compile::suffix_bracket_layer_production_names(&mut mini_font);
    }
    let mut post_dirty_glyphs: Vec<SmolStr> = if options.dont_use_production_names {
        expanded_dirty_glyphs.to_vec()
    } else {
        expanded_dirty_glyphs
            .iter()
            .map(|name| {
                mini_font
                    .glyphs
                    .get(name.as_str())
                    .and_then(|g| g.production_name.clone())
                    .unwrap_or_else(|| name.clone())
            })
            .collect()
    };
    if has_feature_variation {
        let dirty_post_set: HashSet<SmolStr> = post_dirty_glyphs.iter().cloned().collect();
        for g in mini_font.glyphs.iter() {
            let post_name = if options.dont_use_production_names {
                g.name.as_str()
            } else {
                g.production_name.as_deref().unwrap_or(g.name.as_str())
            };
            if let Some((base, _)) = post_name.split_once(".VAR.") {
                if dirty_post_set.contains(base) {
                    post_dirty_glyphs.push(SmolStr::from(post_name));
                }
            }
        }
    }

    let mut mini_opts = options.clone();
    mini_opts.skip_features = true;
    mini_opts.skip_kerning = true;
    mini_opts.produce_varc_table = false;

    let mini_ttf = match compile_filtered(mini_font, mini_opts) {
        Ok(bytes) => bytes,
        Err(_e) => {
            #[cfg(test)]
            eprintln!("[fast_ttf_patch] mini_font compile err: {:?}", _e);
            return None;
        }
    };
    fast_ttf_patch::splice_glyphs_into_ttf_with_gid_map(
        base_ttf,
        base_glyph_order,
        base_name_to_gid,
        &mini_ttf,
        &post_dirty_glyphs,
    )
}

/// Compile `mini_font` and splice `expanded_dirty_glyphs` into `base_ttf` while
/// appending `appended_source_glyphs` at GIDs `N..N+k-1`.
fn compile_and_splice_or_append_mini_font(
    mini_font: babelfont::Font,
    expanded_dirty_glyphs: &[SmolStr],
    appended_source_glyphs: &[SmolStr],
    options: &CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    base_name_to_gid: Option<&HashMap<SmolStr, u16>>,
) -> Option<(Vec<u8>, Vec<SmolStr>)> {
    if appended_source_glyphs.is_empty() {
        return compile_and_splice_mini_font(
            mini_font,
            expanded_dirty_glyphs,
            options,
            base_ttf,
            base_glyph_order,
            base_name_to_gid,
        )
        .map(|bytes| (bytes, Vec::new()));
    }
    if mini_font
        .glyphs
        .iter()
        .any(|g| g.layers.iter().any(|l| l.is_feature_variation()))
    {
        return None;
    }
    let resolve_post_name = |name: &SmolStr| -> SmolStr {
        if options.dont_use_production_names {
            name.clone()
        } else {
            mini_font
                .glyphs
                .get(name.as_str())
                .and_then(|g| g.production_name.clone())
                .unwrap_or_else(|| name.clone())
        }
    };
    let post_dirty_glyphs: Vec<SmolStr> =
        expanded_dirty_glyphs.iter().map(&resolve_post_name).collect();
    let post_appended_glyphs: Vec<SmolStr> =
        appended_source_glyphs.iter().map(&resolve_post_name).collect();

    let mut mini_opts = options.clone();
    mini_opts.skip_features = true;
    mini_opts.skip_kerning = true;
    mini_opts.produce_varc_table = false;

    let mini_ttf = compile_filtered(mini_font, mini_opts).ok()?;
    fast_ttf_patch::splice_and_append_glyphs_into_ttf(
        base_ttf,
        base_glyph_order,
        base_name_to_gid,
        &mini_ttf,
        &post_dirty_glyphs,
        &post_appended_glyphs,
    )
}

enum FastPatchFromSubsetCacheOutcome {
    Patched(Vec<u8>),
    SubsetCacheCold,
    Ineligible,
}

/// Zero-full-subset-clone live-drag fast patch: borrows `SUBSET_FONT_CACHE`
/// briefly only to clone the 1–4 `needed` glyphs + font metadata into
/// `mini_font`, drops the mutex immediately (`CW-05`), then applies
/// `overlay_layers`, post-overlay guards, and `bake_automatic_sidebearing_offsets_in_font`
/// solely to `mini_font` before compiling and splicing.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn try_fast_patch_compiled_ttf_from_subset_cache(
    prepared_subset_key: &str,
    dirty_glyph_names: &[SmolStr],
    options: &CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
    skip_layers: &HashSet<LayerTarget>,
) -> FastPatchFromSubsetCacheOutcome {
    try_fast_patch_compiled_ttf_from_subset_cache_with_gid_map(
        prepared_subset_key,
        dirty_glyph_names,
        options,
        base_ttf,
        base_glyph_order,
        None,
        overlay_layers,
        skip_layers,
    )
}

#[allow(clippy::too_many_arguments)]
fn try_fast_patch_compiled_ttf_from_subset_cache_with_gid_map(
    prepared_subset_key: &str,
    dirty_glyph_names: &[SmolStr],
    options: &CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    base_name_to_gid: Option<&HashMap<SmolStr, u16>>,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
    skip_layers: &HashSet<LayerTarget>,
) -> FastPatchFromSubsetCacheOutcome {
    if options.skip_outlines || dirty_glyph_names.is_empty() || dirty_glyph_names.len() > 32 {
        return FastPatchFromSubsetCacheOutcome::Ineligible;
    }

    // Collect any component references present in incoming overlay layers
    // before locking SUBSET_FONT_CACHE so newly added components are included.
    let mut overlay_component_refs: Vec<SmolStr> = Vec::new();
    for (_, overlay_layer) in overlay_layers {
        overlay_layer.collect_component_refs(&mut overlay_component_refs);
    }

    let var_suffix_bases = collect_var_suffix_base_names(base_glyph_order);

    // CW-05: hold SUBSET_FONT_CACHE strictly for cloning the 1–4 needed glyphs
    // + metadata into `mini_font`; drop immediately before overlay patching,
    // baking, or fontc compilation.
    // CW-130: When `SUBSET_FONT_CACHE` is cold in unified mode, borrow
    // `SHARED_ACTIVE_FONT` directly to build the 1–4 glyph `mini_font`.
    let (mut mini_font, expanded_dirty_glyphs) =
        match with_fresh_subset_font_cache(prepared_subset_key, |subset_font| {
            collect_fast_patch_mini_font_from_source(
                subset_font,
                dirty_glyph_names,
                options,
                var_suffix_bases.as_ref(),
                &overlay_component_refs,
                false,
            )
        }) {
            Some(Some(pair)) => pair,
            Some(None) => return FastPatchFromSubsetCacheOutcome::Ineligible,
            None => {
                // CW-227: When `!options.dont_use_production_names`, `base_glyph_order`
                // holds production names, so `shared.get_glyph(name)` would miss composite
                // dependents whose production name differs from their glyph name.
                if !options.dont_use_production_names {
                    return FastPatchFromSubsetCacheOutcome::SubsetCacheCold;
                }
                if crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
                    if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref()
                    {
                        // CW-135: Collect O(|subset|) glyphs via `shared.get_glyph` over
                        // `base_glyph_order` (plus any transitively referenced unexported
                        // component targets) instead of scanning all `shared.glyphs`.
                        let mut subset_glyphs: Vec<&babelfont::Glyph> =
                            Vec::with_capacity(base_glyph_order.len());
                        let mut seen: HashSet<&str> = HashSet::with_capacity(base_glyph_order.len());
                        let mut stack: Vec<&str> =
                            base_glyph_order.iter().map(SmolStr::as_str).collect();
                        while let Some(name) = stack.pop() {
                            if !seen.insert(name) {
                                continue;
                            }
                            if let Some(g) = shared.get_glyph(name) {
                                subset_glyphs.push(g);
                                for l in &g.layers {
                                    if l.is_background {
                                        continue;
                                    }
                                    for s in &l.shapes {
                                        if let babelfont::Shape::Component(c) = s {
                                            if !seen.contains(c.reference.as_str()) {
                                                stack.push(c.reference.as_str());
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        match collect_fast_patch_mini_font_from_glyphs(
                            shared.header.as_ref(),
                            subset_glyphs,
                            |name| shared.get_glyph(name),
                            dirty_glyph_names,
                            options,
                            var_suffix_bases.as_ref(),
                            &overlay_component_refs,
                            false,
                        ) {
                            Some(pair) => pair,
                            None => return FastPatchFromSubsetCacheOutcome::Ineligible,
                        }
                    } else {
                        return FastPatchFromSubsetCacheOutcome::SubsetCacheCold;
                    }
                } else {
                    return FastPatchFromSubsetCacheOutcome::SubsetCacheCold;
                }
            }
        };

    for (target, overlay_layer) in overlay_layers {
        if replace_preview_overlay_layer_in_font_cache(
            &mut mini_font,
            &target.glyph_name,
            &target.layer_id,
            overlay_layer,
        )
        .is_err()
        {
            return FastPatchFromSubsetCacheOutcome::Ineligible;
        }
    }

    // Re-verify post-overlay invariants ONLY for glyphs actually modified by
    // `overlay_layers` (untouched component targets were already verified in
    // `collect_fast_patch_mini_font_from_source`).
    let overlay_glyph_names: HashSet<&str> = overlay_layers
        .iter()
        .map(|(target, _)| target.glyph_name.as_str())
        .collect();
    let mini_names: HashSet<&str> = mini_font.glyphs.iter().map(|g| g.name.as_str()).collect();
    for glyph in mini_font.glyphs.iter() {
        if !overlay_glyph_names.contains(glyph.name.as_str()) {
            continue;
        }
        if !glyph_eligible_for_fast_patch(
            glyph,
            var_suffix_bases.as_ref(),
            false,
            options.drop_incompatible_paths,
        ) {
            return FastPatchFromSubsetCacheOutcome::Ineligible;
        }
        if !(options.drop_incompatible_paths && glyph_has_incompatible_components(glyph)) {
            for layer in &glyph.layers {
                if layer.is_background {
                    continue;
                }
                for shape in &layer.shapes {
                    if let babelfont::Shape::Component(comp) = shape {
                        if !mini_names.contains(comp.reference.as_str()) {
                            return FastPatchFromSubsetCacheOutcome::Ineligible;
                        }
                    }
                }
            }
        }
    }

    // Identical to `materialize_preview_overlay_compile_font`: overlay layers
    // are already physical (`skip_layers`), remaining logical autos are baked.
    bake_automatic_sidebearing_offsets_in_font(&mut mini_font, skip_layers);

    match compile_and_splice_mini_font(
        mini_font,
        &expanded_dirty_glyphs,
        options,
        base_ttf,
        base_glyph_order,
        base_name_to_gid,
    ) {
        Some(patched) => FastPatchFromSubsetCacheOutcome::Patched(patched),
        None => FastPatchFromSubsetCacheOutcome::Ineligible,
    }
}

/// Attempt to surgically patch `dirty_glyph_names` into the cached compiled TTF
/// by compiling only a tiny mini-font containing `.notdef` + `dirty_glyph_names`
/// (plus any component references) and splicing `glyf`/`loca`/`gvar`/`hmtx`
/// while copying `GSUB`/`GPOS`/`GDEF`/`cmap`/`fvar`/`avar`/`STAT`/`name`/`OS/2`/`post`
/// verbatim. Returns `None` if any precondition is not met (caller falls back
/// cleanly to full `compile_filtered`).
#[cfg(test)]
fn try_fast_patch_compiled_ttf(
    subset_font: &babelfont::Font,
    dirty_glyph_names: &[SmolStr],
    options: &CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
) -> Option<Vec<u8>> {
    try_fast_patch_compiled_ttf_with_gid_map(
        subset_font,
        dirty_glyph_names,
        options,
        base_ttf,
        base_glyph_order,
        None,
    )
}

fn try_fast_patch_compiled_ttf_with_gid_map(
    subset_font: &babelfont::Font,
    dirty_glyph_names: &[SmolStr],
    options: &CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    base_name_to_gid: Option<&HashMap<SmolStr, u16>>,
) -> Option<Vec<u8>> {
    let var_suffix_bases = collect_var_suffix_base_names(base_glyph_order);
    let (mini_font, expanded_dirty_glyphs) = collect_fast_patch_mini_font_from_source(
        subset_font,
        dirty_glyph_names,
        options,
        var_suffix_bases.as_ref(),
        &[],
        false,
    )?;
    compile_and_splice_mini_font(
        mini_font,
        &expanded_dirty_glyphs,
        options,
        base_ttf,
        base_glyph_order,
        base_name_to_gid,
    )
}

/// Compile a font that has ALREADY passed `apply_filter_pipeline_owned`,
/// skipping the duplicate 8-filter + `RetainGlyphs`/FEA re-parse inside
/// `BabelfontIrSource::compile` whenever no rare post-compile table is needed.
fn prepare_features_for_compile(font: &mut babelfont::Font, options: &CompilationOptions) {
    if options.skip_features {
        font.features = babelfont::Features::default();
        drop_unresolved_components(font);
    } else {
        apply_compile_feature_overlay(font);
    }
}

fn finalize_compile_result(
    result: Result<Vec<u8>, BabelfontError>,
    features: &babelfont::Features,
    context: &str,
) -> Result<Vec<u8>, JsValue> {
    match result {
        Ok(compiled) => Ok(zero_head_timestamps(compiled)),
        Err(err) => Err(feature_debug_error_from_babelfont_error(
            "Compilation failed",
            &err,
            &features.to_fea(),
            context,
        )),
    }
}

fn cached_fea_text_for_error_context(
    options: &CompilationOptions,
    prefer_filtered: bool,
) -> String {
    if options.skip_features {
        return String::new();
    }
    // CW-05: acquire FILTERED_FONT_CACHE and FONT_CACHE strictly sequentially.
    let read_filtered = || {
        WorkerCompileCache::lock().filtered_font.as_ref()
            .map(|entry| entry.font.features.clone())
    };
    let read_full = || {
        lock_unpoisoned(&FONT_CACHE)
            .as_deref()
            .map(|font| font.features.clone())
    };
    let features = if prefer_filtered {
        read_filtered().or_else(read_full)
    } else {
        read_full().or_else(read_filtered)
    };
    let Some(features) = features else {
        return String::new();
    };
    let mut stub = babelfont::Font::new();
    stub.features = features;
    apply_compile_feature_overlay(&mut stub);
    stub.features.to_fea()
}

fn finalize_cached_compile_result(
    result: Result<Vec<u8>, BabelfontError>,
    options: &CompilationOptions,
    context: &str,
    prefer_filtered: bool,
) -> Result<Vec<u8>, JsValue> {
    match result {
        Ok(compiled) => Ok(zero_head_timestamps(compiled)),
        Err(err) => {
            let fea_text = cached_fea_text_for_error_context(options, prefer_filtered);
            Err(feature_debug_error_from_babelfont_error(
                "Compilation failed",
                &err,
                &fea_text,
                context,
            ))
        }
    }
}

fn compile_filtered_with_feature_debug_context(
    mut font: babelfont::Font,
    options: &CompilationOptions,
    context: &str,
) -> Result<Vec<u8>, JsValue> {
    sanitize_dangling_axis_references(&mut font);
    prepare_features_for_compile(&mut font, options);
    let result = if can_compile_already_filtered(&font, options) {
        compile_filtered(font, options.clone())
    } else {
        // Rare post-compile tables (avar2, cmap14, symbol_cmap, VARC smart composites):
        // delegate to BabelfontIrSource::compile.
        BabelfontIrSource::compile(font, options.clone())
    };
    finalize_cached_compile_result(result, options, context, true)
}

fn compile_with_feature_debug_context(
    mut font: babelfont::Font,
    options: &CompilationOptions,
    context: &str,
) -> Result<Vec<u8>, JsValue> {
    prepare_features_for_compile(&mut font, options);
    // Kept to explain a failure; skip cloning when features are skipped.
    let features = if options.skip_features {
        babelfont::Features::default()
    } else {
        font.features.clone()
    };
    let result = BabelfontIrSource::compile(font, options.clone());
    finalize_compile_result(result, &features, context)
}

/// Compile a cached font without cloning `font.features` on the happy path;
/// on error, reconstruct FEA text lazily from the worker cache (matching
/// `compile_filtered_with_feature_debug_context`).
#[cfg(test)]
fn compile_cached_with_feature_debug_context(
    mut font: babelfont::Font,
    options: &CompilationOptions,
    context: &str,
) -> Result<Vec<u8>, JsValue> {
    prepare_features_for_compile(&mut font, options);
    let result = BabelfontIrSource::compile(font, options.clone());
    finalize_cached_compile_result(result, options, context, false)
}

/// OpenType checksum: the sum of big-endian u32 words, zero-padded.
fn sfnt_checksum(bytes: &[u8]) -> u32 {
    bytes.chunks(4).fold(0u32, |sum, chunk| {
        let mut word = [0u8; 4];
        word[..chunk.len()].copy_from_slice(chunk);
        sum.wrapping_add(u32::from_be_bytes(word))
    })
}

/// Zero out the `head` table `created` and `modified` timestamps so that
/// compiling the same input produces byte-identical output.  Without this,
/// fontc embeds fresh timestamps on every compile, making pixel-level
/// canvas snapshot comparison across compiles impossible.
fn zero_head_timestamps(mut font_data: Vec<u8>) -> Vec<u8> {
    if font_data.len() < 12 {
        return font_data;
    }
    // Parse sfVersion + numTables (2) + searchRange (2) + entrySelector (2) + rangeShift (2) = 12
    let num_tables = u16::from_be_bytes([font_data[4], font_data[5]]) as usize;
    let dir_start = 12;
    let dir_end = dir_start + num_tables * 16;

    if font_data.len() < dir_end {
        return font_data;
    }

    // "head" table tag as big-endian u32
    let head_tag: u32 = u32::from_be_bytes([b'h', b'e', b'a', b'd']);
    let head_tag_bytes = head_tag.to_be_bytes();

    for i in 0..num_tables {
        let entry_offset = dir_start + i * 16;
        if entry_offset + 16 > font_data.len() {
            break;
        }
        let tag = &font_data[entry_offset..entry_offset + 4];
        if tag == head_tag_bytes {
            let offset = u32::from_be_bytes([
                font_data[entry_offset + 8],
                font_data[entry_offset + 9],
                font_data[entry_offset + 10],
                font_data[entry_offset + 11],
            ]) as usize;
            let length = u32::from_be_bytes([
                font_data[entry_offset + 12],
                font_data[entry_offset + 13],
                font_data[entry_offset + 14],
                font_data[entry_offset + 15],
            ]) as usize;

            let Some(timestamps_end) = offset.checked_add(36) else {
                break;
            };
            if timestamps_end > font_data.len() || length < 36 {
                break;
            }

            // head table layout (after the first 12 bytes of table header):
            // Offset 0:  version       (4 bytes, Fixed 16.16)
            // Offset 4:  fontRevision  (4 bytes, Fixed 16.16)
            // Offset 8:  checkSumAdjustment (4 bytes, uint32)
            // Offset 12: magicNumber   (4 bytes, uint32 = 0x5F0F3CF5)
            // Offset 16: flags         (2 bytes, uint16)
            // Offset 18: unitsPerEm    (2 bytes, uint16)
            // Offset 20: created       (8 bytes, LONGDATETIME)
            // Offset 28: modified      (8 bytes, LONGDATETIME)
            let old_dir_csum = u32::from_be_bytes([
                font_data[entry_offset + 4],
                font_data[entry_offset + 5],
                font_data[entry_offset + 6],
                font_data[entry_offset + 7],
            ]);
            let adjustment = offset + 8..offset + 12;
            let old_adj = u32::from_be_bytes([
                font_data[adjustment.start],
                font_data[adjustment.start + 1],
                font_data[adjustment.start + 2],
                font_data[adjustment.start + 3],
            ]);
            let old_ts_sum = sfnt_checksum(&font_data[offset + 20..timestamps_end]);

            font_data[offset + 20..offset + 28].fill(0);
            font_data[offset + 28..timestamps_end].fill(0);
            // The checksums fontc wrote cover the real timestamps; recompute
            // them so they match the file (and do not depend on the clock).
            font_data[adjustment.clone()].fill(0);
            let mut incremental_adj: Option<u32> = None;
            if let Some(table_end) = offset.checked_add(length) {
                if table_end <= font_data.len() {
                    let head_checksum = sfnt_checksum(&font_data[offset..table_end]);
                    font_data[entry_offset + 4..entry_offset + 8]
                        .copy_from_slice(&head_checksum.to_be_bytes());
                    // O(1) incremental checkSumAdjustment when head is 4-byte aligned
                    // and the incoming directory checksum matches the pre-zero head table.
                    if offset % 4 == 0
                        && old_adj != 0
                        && old_dir_csum == head_checksum.wrapping_add(old_ts_sum)
                    {
                        incremental_adj =
                            Some(old_adj.wrapping_add(old_ts_sum).wrapping_add(old_ts_sum));
                    }
                }
            }
            let file_adjustment = incremental_adj
                .unwrap_or_else(|| 0xB1B0_AFBAu32.wrapping_sub(sfnt_checksum(&font_data)));
            font_data[adjustment].copy_from_slice(&file_adjustment.to_be_bytes());
            return font_data;
        }
    }

    font_data
}

const PERF_PREFIX: &str = "cp:wasm";
#[cfg(target_arch = "wasm32")]
const PERF_TRACE_CONTEXT_GLOBAL_KEY: &str = "__cpPerfTraceContext";
#[cfg(target_arch = "wasm32")]
const PERF_TRACE_SUFFIX_GLOBAL_KEY: &str = "__cpPerfTraceSuffix";

#[cfg(target_arch = "wasm32")]
struct CachedJsPerformance {
    performance: JsValue,
    mark_fn: Option<js_sys::Function>,
    measure_fn: Option<js_sys::Function>,
}

#[cfg(target_arch = "wasm32")]
thread_local! {
    static CACHED_JS_PERFORMANCE: std::cell::RefCell<Option<CachedJsPerformance>> =
        const { std::cell::RefCell::new(None) };
    static JS_KEY_PERF_TRACE_SUFFIX: JsValue = JsValue::from_str(PERF_TRACE_SUFFIX_GLOBAL_KEY);
    static JS_KEY_PERF_TRACE_CONTEXT: JsValue = JsValue::from_str(PERF_TRACE_CONTEXT_GLOBAL_KEY);
}

#[cfg(target_arch = "wasm32")]
fn with_cached_js_performance<F: FnOnce(&CachedJsPerformance)>(f: F) {
    CACHED_JS_PERFORMANCE.with(|slot| {
        let mut borrow = slot.borrow_mut();
        if borrow.is_none() {
            let global = js_sys::global();
            let performance = match js_sys::Reflect::get(&global, &JsValue::from_str("performance"))
            {
                Ok(value) if !value.is_null() && !value.is_undefined() => value,
                _ => return,
            };
            let mark_fn = js_sys::Reflect::get(&performance, &JsValue::from_str("mark"))
                .ok()
                .and_then(|v| v.dyn_into::<js_sys::Function>().ok());
            let measure_fn = js_sys::Reflect::get(&performance, &JsValue::from_str("measure"))
                .ok()
                .and_then(|v| v.dyn_into::<js_sys::Function>().ok());
            *borrow = Some(CachedJsPerformance {
                performance,
                mark_fn,
                measure_fn,
            });
        }
        if let Some(ref perf) = *borrow {
            f(perf);
        }
    });
}

#[cfg(target_arch = "wasm32")]
fn sanitize_trace_part(value: &str) -> String {
    value
        .trim()
        .chars()
        .map(|ch| match ch {
            '|' | '=' | ':' | '#' | ' ' | '\t' | '\n' | '\r' => '_',
            _ => ch,
        })
        .collect()
}

#[cfg(target_arch = "wasm32")]
fn get_trace_context_value(context: &JsValue, key: &str) -> Option<String> {
    let value = js_sys::Reflect::get(context, &JsValue::from_str(key)).ok()?;
    let value = value.as_string()?;
    let sanitized = sanitize_trace_part(&value);
    if sanitized.is_empty() {
        None
    } else {
        Some(sanitized)
    }
}

#[cfg(target_arch = "wasm32")]
fn current_perf_trace_suffix() -> String {
    let global = js_sys::global();
    // Fast path: read the pre-formatted suffix written by `setWasmPerfTraceContext`
    // in a single Reflect::get (cleared on `setWasmPerfTraceContext(null)`).
    if let Some(preformatted) = JS_KEY_PERF_TRACE_SUFFIX.with(|key| {
        js_sys::Reflect::get(&global, key)
            .ok()
            .and_then(|value| value.as_string())
    }) {
        return preformatted;
    }

    let context = JS_KEY_PERF_TRACE_CONTEXT.with(|key| match js_sys::Reflect::get(&global, key) {
        Ok(value) if !value.is_null() && !value.is_undefined() => Some(value),
        _ => None,
    });
    let Some(context) = context else {
        return String::new();
    };

    let mut parts: Vec<String> = Vec::new();
    if let Some(process) = get_trace_context_value(&context, "process") {
        parts.push(format!("proc={}", process));
    }
    if let Some(trace_id) = get_trace_context_value(&context, "traceId") {
        parts.push(format!("trace={}", trace_id));
    }
    if let Some(parent) = get_trace_context_value(&context, "parentSpanId") {
        parts.push(format!("parent={}", parent));
    }
    if let Some(request_id) = get_trace_context_value(&context, "requestId") {
        parts.push(format!("req={}", request_id));
    }
    if let Some(revision) = get_trace_context_value(&context, "fontRevisionKey") {
        parts.push(format!("rev={}", revision));
    }

    if parts.is_empty() {
        String::new()
    } else {
        format!("|{}", parts.join("|"))
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn current_perf_trace_suffix() -> String {
    String::new()
}

#[cfg(target_arch = "wasm32")]
fn perf_mark(label: &str) {
    with_cached_js_performance(|perf| {
        if let Some(ref mark_fn) = perf.mark_fn {
            let _ = mark_fn.call1(&perf.performance, &JsValue::from_str(label));
        }
    });
}

#[cfg(not(target_arch = "wasm32"))]
fn perf_mark(_label: &str) {}

#[cfg(target_arch = "wasm32")]
fn perf_measure(name: &str, start: &str, end: &str) {
    with_cached_js_performance(|perf| {
        if let Some(ref measure_fn) = perf.measure_fn {
            let _ = measure_fn.call3(
                &perf.performance,
                &JsValue::from_str(name),
                &JsValue::from_str(start),
                &JsValue::from_str(end),
            );
        }
    });
}

#[cfg(not(target_arch = "wasm32"))]
fn perf_measure(_name: &str, _start: &str, _end: &str) {}

/// CW-238: Gate `PerfSpan` allocations and `performance.mark`/`measure` calls
/// behind an explicit flag (default `false`) so hot compile paths do zero tracing
/// allocations unless tracing is enabled.
static PERF_TRACE_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[wasm_bindgen]
pub fn set_perf_trace_enabled(enabled: bool) {
    PERF_TRACE_ENABLED.store(enabled, Ordering::Relaxed);
}

struct PerfSpan {
    active: Option<(String, String, String)>,
}

impl PerfSpan {
    fn start(stage: &str) -> Self {
        if !PERF_TRACE_ENABLED.load(Ordering::Relaxed) {
            return Self { active: None };
        }
        let span_id = PERF_SPAN_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
        let trace_suffix = current_perf_trace_suffix();
        let start_mark = format!(
            "{}:{}#{}:start{}",
            PERF_PREFIX, stage, span_id, trace_suffix
        );
        let end_mark = format!("{}:{}#{}:end{}", PERF_PREFIX, stage, span_id, trace_suffix);
        let measure_name = format!("{}:{}{}", PERF_PREFIX, stage, trace_suffix);
        perf_mark(&start_mark);

        Self {
            active: Some((measure_name, start_mark, end_mark)),
        }
    }
}

impl Drop for PerfSpan {
    fn drop(&mut self) {
        if let Some((measure_name, start_mark, end_mark)) = &self.active {
            perf_mark(end_mark);
            perf_measure(measure_name, start_mark, end_mark);
        }
    }
}

// Set up panic hook for better error messages
#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

fn parse_compilation_options(options: &JsValue) -> CompilationOptions {
    CompilationOptions {
        skip_kerning: get_option(options, "skip_kerning", false),
        skip_features: get_option(options, "skip_features", false),
        skip_metrics: get_option(options, "skip_metrics", false),
        skip_outlines: get_option(options, "skip_outlines", false),
        dont_use_production_names: get_option(options, "dont_use_production_names", false),
        drop_incompatible_paths: get_option(options, "drop_incompatible_paths", false),
        produce_varc_table: get_option(options, "produce_varc_table", false),
        debug_feature_file: None,
    }
}

fn get_option(options: &JsValue, key: &str, default: bool) -> bool {
    if options.is_undefined() || options.is_null() {
        return default;
    }
    js_sys::Reflect::get(options, &JsValue::from_str(key))
        .unwrap_or(JsValue::from_bool(default))
        .as_bool()
        .unwrap_or(default)
}

fn canonical_subset_key(mut glyph_names: Vec<String>) -> String {
    glyph_names.sort();
    glyph_names.dedup();
    glyph_names.join("\u{1F}")
}

fn canonical_subset_key_from_sorted_unique(glyph_names: &[String]) -> String {
    glyph_names.join("\u{1F}")
}

/// Expand a glyph closure to include all transitively referenced component glyphs.
///
/// `close_layout()` only computes the GSUB feature closure (substitution targets).
/// Glyphs that are only used as *components* inside composite glyphs (e.g.
/// `behDotless-ar` referenced by `nun-ar.medi` and `ba-ar.medi`) are not
/// discovered by GSUB closure alone.  If such component glyphs are missing
/// from the subset, `RetainGlyphs` decomposes the component references into
/// inline outlines.  After decomposition, incremental `update_cached_layer`
/// patches to the component glyph no longer propagate to the composites
/// because the component reference no longer exists in the subset font.
///
/// This function walks every glyph in the closure, collects `Shape::Component`
/// references, and transitively adds them — guaranteeing that component glyphs
/// stay in the subset and their references remain live for incremental patching.
fn expand_closure_with_component_deps_lookup<'a>(
    lookup: impl Fn(&str) -> Option<&'a babelfont::Glyph>,
    result: &mut Vec<String>,
) {
    let mut closure_set: HashSet<String> = result.iter().cloned().collect();
    let mut queue: Vec<String> = result.clone();

    while let Some(glyph_name) = queue.pop() {
        let Some(glyph) = lookup(glyph_name.as_str()) else {
            continue;
        };
        for layer in &glyph.layers {
            if layer.is_background {
                continue;
            }
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(component) = shape {
                    let ref_name = component.reference.to_string();
                    if closure_set.insert(ref_name.clone()) {
                        result.push(ref_name.clone());
                        queue.push(ref_name);
                    }
                }
            }
        }
    }
}

fn normalize_closure_result<'a>(
    closure_set: HashSet<SmolStr>,
    filter_to_loaded: bool,
    lookup: impl Fn(&str) -> Option<&'a babelfont::Glyph>,
) -> Vec<String> {
    let mut result: Vec<String> = if filter_to_loaded {
        closure_set
            .into_iter()
            .filter(|name| lookup(name.as_str()).is_some())
            .map(|s| s.to_string())
            .collect()
    } else {
        closure_set.into_iter().map(|s| s.to_string()).collect()
    };
    let _component_deps_span = PerfSpan::start("layout_closure_cached.normalize.component_deps");
    expand_closure_with_component_deps_lookup(lookup, &mut result);
    drop(_component_deps_span);
    result.sort();
    result.dedup();
    result
}

/// Shared GSUB layout-closure + transitive component-dependency expansion.
/// Uses `CANONICAL_GLYPH_INDEX_CACHE` (when populated) for O(1) glyph lookups
/// without building an O(|font|) `HashMap` on every miss (CW-05: caller must
/// not hold `FONT_CACHE` or any other cache lock).
fn close_and_expand_glyph_names(
    font: &babelfont::Font,
    glyph_set: HashSet<SmolStr>,
    filter_to_loaded: bool,
    fallback_to_seeds_on_err: bool,
) -> Result<Vec<String>, JsValue> {
    let _close_layout_span = PerfSpan::start("layout_closure_cached.compute.close_layout");
    let closure_set = if let Some(graph) = get_or_build_gsub_closure_graph(font) {
        graph.close(&glyph_set)
    } else if fallback_to_seeds_on_err {
        match babelfont::close_layout(font, glyph_set.clone()) {
            Ok(set) => set,
            Err(_) => glyph_set,
        }
    } else {
        babelfont::close_layout(font, glyph_set).map_err(|e| {
            JsValue::from_str(&format!("Layout closure computation failed: {:?}", e))
        })?
    };
    drop(_close_layout_span);

    let _normalize_span = PerfSpan::start("layout_closure_cached.normalize");
    // CW-05: acquire CANONICAL_GLYPH_INDEX_CACHE alone (no other lock held).
    let index_guard = lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE);
    let result = if let Some(index_map) = index_guard.as_ref() {
        let lookup = |name: &str| -> Option<&babelfont::Glyph> {
            if let Some(&idx) = index_map.get(name) {
                if let Some(glyph) = font
                    .glyphs
                    .get_by_index(idx)
                    .filter(|glyph| glyph.name.as_str() == name)
                {
                    return Some(glyph);
                }
            }
            font.glyphs.get(name)
        };
        normalize_closure_result(closure_set, filter_to_loaded, lookup)
    } else {
        drop(index_guard);
        let glyph_index: HashMap<&str, &babelfont::Glyph> =
            font.glyphs.iter().map(|g| (g.name.as_str(), g)).collect();
        normalize_closure_result(closure_set, filter_to_loaded, |name| {
            glyph_index.get(name).copied()
        })
    };
    drop(_normalize_span);
    Ok(result)
}

/// P3: Return the cached precomputed GSUB closure graph (in-memory integer BFS,
/// <0.1 ms, 0 `to_fea()` calls, 0 AST clones), building it once per FEA revision
/// against the full glyph universe (including unloaded sparse cloud catalog names
/// so classes referencing unloaded glyphs still parse). Returns `None` only on
/// unparseable FEA.
/// CW-05: collects `universe_names` before locking `GSUB_CLOSURE_GRAPH_CACHE`.
fn get_or_build_gsub_closure_graph(
    font: &babelfont::Font,
) -> Option<Arc<gsub_closure::GsubClosureGraph>> {
    let existing = WorkerCompileCache::lock().gsub_closure_graph.clone();
    if let Some(graph) = existing {
        return Some(graph);
    }
    let universe_names = collect_fea_parse_universe_names_from_caches(font);
    if let Ok(graph) = gsub_closure::GsubClosureGraph::build_with_universe(font, &universe_names) {
        let arc = Arc::new(graph);
        WorkerCompileCache::lock().gsub_closure_graph = Some(Arc::clone(&arc));
        Some(arc)
    } else {
        None
    }
}

/// Lock-free builder for `GsubClosureGraph` directly from `&SharedUnifiedFont`.
fn build_gsub_closure_graph_from_shared(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
) -> Option<Arc<gsub_closure::GsubClosureGraph>> {
    let mut seen: HashSet<String> =
        HashSet::with_capacity(shared.glyph_universe.len().max(shared.glyphs.len()));
    let mut universe_names: Vec<String> = Vec::with_capacity(seen.capacity());
    for name in shared.glyph_universe.iter() {
        let s = name.to_string();
        if seen.insert(s.clone()) {
            universe_names.push(s);
        }
    }
    for g in &shared.glyphs {
        let s = g.name.to_string();
        if seen.insert(s.clone()) {
            universe_names.push(s);
        }
    }
    gsub_closure::GsubClosureGraph::build_with_universe(&shared.header, &universe_names)
        .ok()
        .map(Arc::new)
}

/// Lazily build and cache `GSUB_CLOSURE_GRAPH_CACHE` directly from
/// `&SharedUnifiedFont` (avoiding conservative cache invalidation when the
/// graph is cold on off-subset glyph topology mutations).
fn get_or_build_gsub_closure_graph_from_shared(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
) -> Option<Arc<gsub_closure::GsubClosureGraph>> {
    let existing = WorkerCompileCache::lock().gsub_closure_graph.clone();
    if let Some(graph) = existing {
        return Some(graph);
    }
    if let Some(arc) = build_gsub_closure_graph_from_shared(shared) {
        WorkerCompileCache::lock().gsub_closure_graph = Some(Arc::clone(&arc));
        Some(arc)
    } else {
        None
    }
}

/// Zero-clone GSUB layout-closure + transitive component-dependency expansion
/// directly over `&SharedUnifiedFont` (CW-6: avoids `materialize_full()` deep
/// cloning every glyph in unified 1-copy mode).
fn close_and_expand_glyph_names_from_shared(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    glyph_set: HashSet<SmolStr>,
    filter_to_loaded: bool,
    fallback_to_seeds_on_err: bool,
) -> Result<Vec<String>, JsValue> {
    let _close_layout_span = PerfSpan::start("layout_closure_cached.compute.close_layout");
    let graph_opt = get_or_build_gsub_closure_graph_from_shared(shared);

    let closure_set = if let Some(graph) = graph_opt {
        graph.close(&glyph_set)
    } else {
        // Rare fallback for unparseable FEA: build stub font with header + empty glyph names
        let mut stub = (*shared.header).clone();
        let mut seen: HashSet<SmolStr> = HashSet::with_capacity(shared.glyphs.len());
        for g in &shared.glyphs {
            if seen.insert(g.name.clone()) {
                stub.glyphs.push(Glyph::new(g.name.as_str()));
            }
        }
        for name in shared.glyph_universe.iter() {
            if seen.insert(name.clone()) {
                stub.glyphs.push(Glyph::new(name.as_str()));
            }
        }
        if fallback_to_seeds_on_err {
            match babelfont::close_layout(&stub, glyph_set.clone()) {
                Ok(set) => set,
                Err(_) => glyph_set,
            }
        } else {
            babelfont::close_layout(&stub, glyph_set).map_err(|e| {
                JsValue::from_str(&format!("Layout closure computation failed: {:?}", e))
            })?
        }
    };
    drop(_close_layout_span);

    let _normalize_span = PerfSpan::start("layout_closure_cached.normalize");
    let result = normalize_closure_result(closure_set, filter_to_loaded, |name| {
        shared.get_glyph(name)
    });
    drop(_normalize_span);
    Ok(result)
}

/// Dispatch layout closure + component expansion against the active font,
/// preferring zero-clone `SHARED_ACTIVE_FONT` when `FONT_CACHE` is cold
/// (CW-05: checks `FONT_CACHE` and drops the guard before any closure work).
fn close_and_expand_active_font(
    glyph_set: HashSet<SmolStr>,
    filter_to_loaded: bool,
    fallback_to_seeds_on_err: bool,
) -> Result<Vec<String>, JsValue> {
    let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
    if let Some(shared) = shared_guard.as_deref() {
        if lock_unpoisoned(&FONT_CACHE).is_none() {
            return close_and_expand_glyph_names_from_shared(
                shared,
                glyph_set,
                filter_to_loaded,
                fallback_to_seeds_on_err,
            );
        }
    }
    drop(shared_guard);
    let font = get_or_rebuild_font_cache()?;
    close_and_expand_glyph_names(&font, glyph_set, filter_to_loaded, fallback_to_seeds_on_err)
}

fn compute_layout_closure_cached_internal(
    font_revision: &str,
    glyph_names_json: &str,
) -> Result<(String, Vec<String>), JsValue> {
    let _parse_span = PerfSpan::start("layout_closure_cached.parse_input");
    let mut glyph_names: Vec<String> = serde_json::from_str(glyph_names_json)
        .map_err(|e| JsValue::from_str(&format!("Failed to parse glyph names JSON: {}", e)))?;
    drop(_parse_span);

    let _key_span = PerfSpan::start("layout_closure_cached.compute_key");
    glyph_names.sort();
    glyph_names.dedup();
    let subset_key = canonical_subset_key_from_sorted_unique(&glyph_names);
    let cache_key = layout_closure_cache_key(font_revision, &subset_key);
    drop(_key_span);

    let _lookup_span = PerfSpan::start("layout_closure_cached.lookup");
    if let Some(cached) = WorkerCompileCache::lock().layout_closure.entries.get(&cache_key) {
        let output = cached.clone();
        drop(_lookup_span);
        return Ok((cache_key, output));
    }
    drop(_lookup_span);

    let _to_set_span = PerfSpan::start("layout_closure_cached.to_set");
    let glyph_set: HashSet<SmolStr> = glyph_names.into_iter().map(SmolStr::from).collect();
    drop(_to_set_span);

    let _compute_span = PerfSpan::start("layout_closure_cached.compute");
    let result = close_and_expand_active_font(glyph_set, true, true)?;
    drop(_compute_span);

    let _store_span = PerfSpan::start("layout_closure_cached.store");
    // CW-05: snapshot pinned keys before locking LAYOUT_CLOSURE_CACHE so no
    // cache mutex is ever acquired while holding LAYOUT_CLOSURE_CACHE.
    let mut closure_cache_guard = WorkerCompileCache::lock();
    let pinned_main = closure_cache_guard.layout_closure.last_key.clone();
    let pinned_debug = closure_cache_guard.layout_closure.last_debug_key.clone();
    let pinned_preview = closure_cache_guard.layout_closure.last_preview_key.clone();
    let pinned_refs = [
        pinned_main.as_deref(),
        pinned_debug.as_deref(),
        pinned_preview.as_deref(),
    ];
    let closure_cache = &mut closure_cache_guard.layout_closure.entries;
    prune_layout_closure_cache_for_subset(closure_cache, &subset_key, &pinned_refs);
    closure_cache.insert(cache_key.clone(), result.clone());
    if closure_cache.len() > MAX_LAYOUT_CLOSURE_CACHE_ENTRIES {
        let excess = closure_cache.len() - MAX_LAYOUT_CLOSURE_CACHE_ENTRIES;
        let to_evict: Vec<String> = closure_cache
            .keys()
            .filter(|k| {
                *k != &cache_key
                    && pinned_main.as_ref() != Some(*k)
                    && pinned_debug.as_ref() != Some(*k)
                    && pinned_preview.as_ref() != Some(*k)
            })
            .take(excess)
            .cloned()
            .collect();
        for key in to_evict {
            closure_cache.remove(&key);
        }
    }
    drop(_store_span);

    Ok((cache_key, result))
}

/// Compile a font from babelfont JSON directly to TTF
///
/// This is the main entry point that takes a .babelfont JSON string
/// and produces compiled TTF bytes.
///
/// # Arguments
/// * `babelfont_json` - JSON string in .babelfont format
/// * `options` - Compilation options:
///  - `skip_kerning`: bool - Skip creation of kern tables
///  - `skip_features`: bool - Skip OpenType feature compilation
///  - `skip_metrics`: bool - Skip metrics compilation
///  - `skip_outlines`: bool - Skip `glyf`/`gvar` table creation
///  - `dont_use_production_names`: bool - Don't use production names for glyphs
///  - `subset_glyphs`: String[] - List of glyph names to include
///  - `drop_incompatible_paths`: bool - Drop incompatible paths during compilation
///  - `produce_varc_table`: bool - Produce VARC table (variable fonts)
///
/// # Returns
/// * `Vec<u8>` - Compiled TTF font bytes
fn extract_subset_glyphs_option(options: &JsValue) -> Option<Vec<String>> {
    if options.is_undefined() || options.is_null() {
        return None;
    }
    let subset_val = js_sys::Reflect::get(options, &JsValue::from_str("subset_glyphs")).ok()?;
    if subset_val.is_undefined() || subset_val.is_null() {
        return None;
    }
    let array = subset_val.dyn_into::<js_sys::Array>().ok()?;
    let subset_glyphs: Vec<String> = array.iter().filter_map(|v| v.as_string()).collect();
    (!subset_glyphs.is_empty()).then_some(subset_glyphs)
}

#[wasm_bindgen]
pub fn compile_babelfont(babelfont_json: &str, options: &JsValue) -> Result<Vec<u8>, JsValue> {
    let _compile_span = PerfSpan::start("compile_babelfont.total");
    let subset_glyphs = extract_subset_glyphs_option(options);
    let options = parse_compilation_options(options);

    let _parse_span = PerfSpan::start("compile_babelfont.parse_json");
    // CW-269: Direct streaming deserialization without building a full-font
    // `serde_json::Value` DOM tree (cuts peak WASM heap ~50% on large fonts).
    let mut font: babelfont::Font = serde_json::from_str(babelfont_json)
        .map_err(|e| JsValue::from_str(&format!("JSON parse error: {}", e)))?;
    remove_background_layers_for_generation(&mut font);
    preflight_component_cycles(&mut font, &options).map_err(err_to_js)?;
    drop(_parse_span);

    let subset_pre_filtered = if let Some(subset_glyphs) = subset_glyphs {
        let _subset_span = PerfSpan::start("compile_babelfont.extract_subset_options");
        let _retain_span = PerfSpan::start("compile_babelfont.retain_glyphs");
        // Extract only optional `glyphOrder` / `glyphCatalog` without building a full DOM.
        #[derive(serde::Deserialize, Default)]
        struct SubsetCatalogHeader {
            #[serde(rename = "glyphOrder", default)]
            glyph_order: Option<Vec<String>>,
            #[serde(rename = "glyphCatalog", default)]
            glyph_catalog: Option<HashMap<String, serde_json::Value>>,
        }
        let mut names: HashSet<String> = font
            .glyphs
            .iter()
            .map(|glyph| glyph.name.to_string())
            .collect();
        if let Ok(header) = serde_json::from_str::<SubsetCatalogHeader>(babelfont_json) {
            if let Some(order) = header.glyph_order {
                names.extend(order);
            }
            if let Some(catalog) = header.glyph_catalog {
                for entry in catalog.values() {
                    if entry.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                        continue;
                    }
                    if let Some(name) = entry.get("name").and_then(|v| v.as_str()) {
                        names.insert(name.to_string());
                    }
                }
            }
        }
        let universe = finalize_fea_parse_universe_names(&font, names);
        inject_stub_glyphs_for_fea_parse(&mut font, &universe);
        // CW-177 / CW-195: Sanitize dangling axis refs, bake automatic sidebearing
        // offsets, and expand strokes/booleans BEFORE RetainGlyphs so composites
        // whose components are decomposed keep their baked offset and local strokes.
        prepare_unfiltered_font_for_compile(&mut font)?;
        let subsetter = babelfont::filters::RetainGlyphs::new(subset_glyphs);
        apply_retain_glyphs_preserving_kerning_masters(&subsetter, &mut font)
            .map_err(err_ctx("Subsetting failed"))?;
        drop_fea_parse_stub_glyphs(&mut font);
        drop(_retain_span);
        drop(_subset_span);
        true
    } else {
        false
    };

    if !subset_pre_filtered {
        prepare_unfiltered_font_for_compile(&mut font)?;
    }
    drop_incompatible_paths_and_components(&mut font, &options)?;

    let _ir_compile_span = PerfSpan::start("compile_babelfont.ir_compile");
    let compiled_font = compile_with_feature_debug_context(font, &options, "compile_babelfont")?;
    drop(_ir_compile_span);

    Ok(compiled_font)
}

/// Get version information
#[wasm_bindgen]
pub fn version() -> String {
    format!("babelfont-fontc-web v{}", env!("CARGO_PKG_VERSION"))
}

fn normalize_signature_node_type(node_type: NodeType) -> &'static str {
    match node_type {
        NodeType::Move => "Line",
        NodeType::Line => "Line",
        NodeType::OffCurve => "OffCurve",
        NodeType::Curve => "Curve",
        NodeType::QCurve => "QCurve",
        NodeType::Quartic => "Quartic",
        NodeType::Hobby => "Hobby",
        NodeType::Spiro => "Spiro",
        NodeType::RaphNewSpiral => "RaphNewSpiral",
    }
}

fn layer_identifier(layer: &babelfont::Layer) -> String {
    if let Some(id) = &layer.id {
        if !id.is_empty() {
            return id.clone();
        }
    }
    match &layer.master {
        LayerType::DefaultForMaster(master) | LayerType::AssociatedWithMaster(master) => {
            master.clone()
        }
        LayerType::FreeFloating => "[Unsafe-layer]".to_string(),
    }
}

fn layer_outline_fingerprint(layer: &babelfont::Layer) -> String {
    let component_signatures: Vec<String> = layer
        .components()
        .map(|component| format!("C:{}", component.reference))
        .collect();
    let path_signatures: Vec<String> = layer
        .paths()
        .map(|path| {
            let node_types: Vec<&str> = path
                .nodes
                .iter()
                .map(|node| normalize_signature_node_type(node.nodetype))
                .collect();
            let closed_flag = if path.closed { "1" } else { "0" };
            let boolean_suffix = if path_is_subtraction(path) {
                ":subtraction"
            } else {
                ""
            };
            format!(
                "P:{}:{}:{}{}",
                closed_flag,
                node_types.len(),
                node_types.join(","),
                boolean_suffix
            )
        })
        .collect();
    let mut anchor_signatures: Vec<String> = layer
        .anchors
        .iter()
        .map(|anchor| format!("A:{}", anchor.name))
        .collect();
    anchor_signatures.sort();
    format!(
        "components[{}];paths[{}];anchors[{}]",
        component_signatures.join("|"),
        path_signatures.join("|"),
        anchor_signatures.join("|")
    )
}

/// Destructive linesweeper boolean on closed path JSON. Independent of Fip001Boolean.
#[wasm_bindgen]
pub fn boolean_op_paths(op: &str, paths_json: &str) -> Result<String, JsValue> {
    path_boolean::apply_path_boolean(op, paths_json).map_err(|err| JsValue::from_str(&err))
}

/// Expand Glyphs 3 stroked paths from a JSON array of Babelfont `Path` objects.
/// Returns a JSON array of expanded closed `Path` objects (unstroked paths pass through).
#[wasm_bindgen]
pub fn expand_stroked_paths_json(paths_json: &str, remove_overlaps: bool) -> Result<String, JsValue> {
    let paths: Vec<babelfont::Path> = serde_json::from_str(paths_json)
        .map_err(|err| JsValue::from_str(&format!("Invalid paths JSON: {err}")))?;
    let mut out: Vec<babelfont::Path> = Vec::with_capacity(paths.len());
    for path in paths {
        match counterpunch_core::expand_strokes::expand_stroked_path_with_options(
            &path,
            remove_overlaps,
        )
        .map_err(|err| JsValue::from_str(&format!("ExpandStrokes failed: {err}")))?
        {
            Some(expanded) => out.extend(expanded),
            None => out.push(path),
        }
    }
    serde_json::to_string(&out)
        .map_err(|err| JsValue::from_str(&format!("JSON serialization error: {err}")))
}

/// Run FIP001 boolean subtraction on the cached font and return per-layer
/// outline fingerprints for `glyph_name`. Does not run DropIncompatiblePaths.
#[wasm_bindgen]
pub fn filtered_boolean_fingerprints(glyph_name: &str) -> Result<JsValue, JsValue> {
    let mut font = generation_font_for_glyphs(&[glyph_name])?;
    apply_expand_strokes_and_booleans(&mut font, false)?;
    let glyph = font.glyphs.get(glyph_name).ok_or_else(|| {
        JsValue::from_str(&format!(
            "filtered_boolean_fingerprints: glyph '{}' not found",
            glyph_name
        ))
    })?;
    let mut layers = serde_json::Map::new();
    for layer in &glyph.layers {
        if layer.is_background {
            continue;
        }
        layers.insert(
            layer_identifier(layer),
            serde_json::Value::String(layer_outline_fingerprint(layer)),
        );
    }
    let json = serde_json::to_string(&layers)
        .map_err(|e| JsValue::from_str(&format!("JSON serialization error: {}", e)))?;
    Ok(JsValue::from_str(&json))
}

/// Clear the cached font from memory
#[wasm_bindgen]
pub fn clear_font_cache() {
    LOCAL_SPARSE_BACKED_FONT.store(false, Ordering::Relaxed);
    crate::model_bridge::SHARED_ACTIVE_FONT.store(None);
    crate::model_bridge::SHARED_PREVIEW_GLYPHS.store(None);
    crate::preview_overlay::LAST_STAGED_SHARED_PREVIEW_GEN.store(0, Ordering::Release);
    *lock_unpoisoned(&FONT_CACHE) = None;
    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
    lock_unpoisoned(&PENDING_SHARD_PREV_NAMES).clear();
    clear_layout_closure_caches();
    lock_unpoisoned(&COMPILE_FEATURE_OVERLAY).clear();
    clear_derived_font_caches(true);
    reset_debug_font_caches_with_fingerprint(None);
    FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
    FONT_CACHE_BUILT_AT_EPOCH.store(0, Ordering::Relaxed);
    /* subset_font_built_at_epoch cleared with subset_font */
    FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
}

/// Hydrate a batch of glyphs directly from `FONT_CACHE` as a JSON array string.
#[wasm_bindgen]
pub fn get_glyphs_json_batch(glyph_names_json: &str) -> Result<String, JsValue> {
    let glyph_names: Vec<String> = serde_json::from_str(glyph_names_json)
        .map_err(|e| JsValue::from_str(&format!("Failed to parse glyph names: {}", e)))?;
    if glyph_names.is_empty() {
        return Ok("[]".to_string());
    }
    if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref() {
        if lock_unpoisoned(&FONT_CACHE).is_none() {
            let matched: Vec<&babelfont::Glyph> = glyph_names
                .iter()
                .filter_map(|name| shared.get_glyph(name.as_str()))
                .collect();
            return serde_json::to_string(&matched).map_err(|e| {
                JsValue::from_str(&format!("Failed to serialize glyph batch: {}", e))
            });
        }
    }
    let font = get_or_rebuild_font_cache()?;
    let matched: Vec<&babelfont::Glyph> = {
        let index_guard = lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE);
        if let Some(index_map) = index_guard.as_ref() {
            let mut out: Vec<Option<&babelfont::Glyph>> = Vec::with_capacity(glyph_names.len());
            let mut unresolved: Vec<(usize, &str)> = Vec::new();
            for name in &glyph_names {
                if let Some(glyph) = index_map
                    .get(name)
                    .copied()
                    .and_then(|idx| font.glyphs.get_by_index(idx))
                    .filter(|glyph| glyph.name.as_str() == name.as_str())
                {
                    out.push(Some(glyph));
                } else {
                    unresolved.push((out.len(), name.as_str()));
                    out.push(None);
                }
            }
            drop(index_guard);
            if !unresolved.is_empty() {
                if unresolved.len() <= 4 {
                    for (slot, name) in unresolved {
                        out[slot] = font.glyphs.get(name);
                    }
                } else {
                    let local_index: HashMap<&str, &babelfont::Glyph> = font
                        .glyphs
                        .iter()
                        .map(|glyph| (glyph.name.as_str(), glyph))
                        .collect();
                    for (slot, name) in unresolved {
                        out[slot] = local_index.get(name).copied();
                    }
                }
            }
            out.into_iter().flatten().collect()
        } else {
            drop(index_guard);
            let local_index: HashMap<&str, &babelfont::Glyph> = font
                .glyphs
                .iter()
                .map(|glyph| (glyph.name.as_str(), glyph))
                .collect();
            let mut out = Vec::with_capacity(glyph_names.len());
            for name in &glyph_names {
                if let Some(&glyph) = local_index.get(name.as_str()) {
                    out.push(glyph);
                }
            }
            out
        }
    };
    serde_json::to_string(&matched)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize glyph batch: {}", e)))
}

/// Interpolate a glyph at a specific location in design space
///
/// Requires that a font has been stored via store_font() first.
///
/// # Arguments
/// * `glyph_name` - Name of the glyph to interpolate
/// * `location_json` - JSON object with axis tags and values in USER SPACE, e.g., '{"wght": 550.0, "wdth": 100.0}'
///
/// # Returns
/// * `String` - JSON representation of the interpolated Layer
#[wasm_bindgen]
pub fn interpolate_glyph(
    glyph_name: &str,
    location_json: &str,
    extrapolate: bool,
    root_layer_ids_json: &str,
) -> Result<String, JsValue> {
    let mut root_layer_ids: Vec<String> = serde_json::from_str(root_layer_ids_json)
        .map_err(|e| JsValue::from_str(&format!("Root layer IDs parse error: {}", e)))?;
    root_layer_ids.sort();
    root_layer_ids.dedup();

    if !root_layer_ids.is_empty() {
        let mut interpolation_font = generation_font_for_glyphs(&[glyph_name])?;
        let domain = root_layer_ids.join(",");
        let root_layer_ids = root_layer_ids.into_iter().collect::<HashSet<_>>();
        let root_glyph = interpolation_font
            .glyphs
            .iter_mut()
            .find(|glyph| glyph.name.to_string() == glyph_name)
            .ok_or_else(|| {
                JsValue::from_str(&format!(
                    "Glyph not found for interpolation: {}",
                    glyph_name
                ))
            })?;
        root_glyph.layers.retain(|layer| {
            layer
                .id
                .as_ref()
                .is_some_and(|layer_id| root_layer_ids.contains(layer_id))
        });
        for layer in root_glyph.layers.iter_mut() {
            if let LayerType::AssociatedWithMaster(master_id) = &layer.master {
                layer.master = LayerType::DefaultForMaster(master_id.clone());
            }
        }
        if root_glyph.layers.is_empty() {
            return Err(JsValue::from_str(
                "Selected feature-variation layer family has no source layers.",
            ));
        }

        return glyph_outlines::interpolate_glyph_json_cached_for_domain(
            &interpolation_font,
            glyph_name,
            location_json,
            extrapolate,
            &domain,
        );
    }

    if crate::model_bridge::SHARED_ACTIVE_FONT.load().is_some()
        && lock_unpoisoned(&FONT_CACHE).is_none()
    {
        let interpolation_font = generation_font_for_glyphs(&[glyph_name])?;
        return glyph_outlines::interpolate_glyph_json_cached(
            &interpolation_font,
            glyph_name,
            location_json,
            extrapolate,
        );
    }

    let font = get_or_rebuild_font_cache()?;
    glyph_outlines::interpolate_glyph_json_cached(&font, glyph_name, location_json, extrapolate)
}

/// Get outlines for multiple glyphs with optional component flattening
///
/// Requires that a font has been stored via store_font() first.
///
/// # Arguments
/// * `glyph_names_json` - JSON array of glyph names, e.g., '["A", "B", "C"]'
/// * `location_json` - JSON object with axis tags and values in USER SPACE, e.g., '{"wght": 400.0}'. Empty object '{}' uses default location.
/// * `flatten_components` - If true, resolves and flattens all components into paths
///
/// # Returns
/// * `String` - JSON array of glyph outline data: '[{"name": "A", "width": 600, "shapes": [...], "bounds": {...}}, ...]'
fn resolve_outline_font_for_missing(missing: &[String]) -> Result<Arc<babelfont::Font>, JsValue> {
    if crate::model_bridge::SHARED_ACTIVE_FONT.load().is_some()
        && lock_unpoisoned(&FONT_CACHE).is_none()
    {
        generation_font_for_glyphs(missing).map(Arc::new)
    } else {
        get_or_rebuild_font_cache()
    }
}

#[wasm_bindgen]
pub fn expand_path_stroke_json(
    path_json: &str,
    remove_overlaps: bool,
) -> Result<String, JsValue> {
    counterpunch_core::expand_strokes::expand_path_stroke_json(path_json, remove_overlaps)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn evaluate_pen_point_handles_json(path_json: &str) -> Result<String, JsValue> {
    counterpunch_core::expand_strokes::evaluate_pen_point_handles_json(path_json)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn evaluate_pen_path_json(input_json: &str) -> Result<String, JsValue> {
    counterpunch_core::pen::evaluate_pen_path_json(input_json)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn evaluate_inktraps_json(input_json: &str) -> String {
    counterpunch_core::inktrap::evaluate_inktraps_json(input_json)
}

#[wasm_bindgen]
pub fn get_glyphs_outlines(
    glyph_names_json: &str,
    location_json: &str,
    flatten_components: bool,
) -> Result<String, JsValue> {
    let glyph_names: Vec<String> = parse_json_js(glyph_names_json, "Failed to parse glyph names")?;
    glyph_outlines::get_glyphs_outlines_lazy(
        &glyph_names,
        location_json,
        flatten_components,
        resolve_outline_font_for_missing,
    )
}

/// Compact binary overview outlines (direct Canvas2D path commands + bounds),
/// eliminating JSON serialization/parsing and duplicate component flattening.
#[wasm_bindgen]
pub fn get_glyphs_overview_binary(
    glyph_names_json: &str,
    location_json: &str,
) -> Result<Vec<u8>, JsValue> {
    let glyph_names: Vec<String> = parse_json_js(glyph_names_json, "Failed to parse glyph names")?;
    glyph_outlines::get_glyphs_overview_binary_lazy(
        &glyph_names,
        location_json,
        resolve_outline_font_for_missing,
    )
}

#[derive(serde::Deserialize)]
struct LayerDumpRequest {
    #[serde(rename = "glyphName")]
    glyph_name: String,
    #[serde(rename = "layerId")]
    layer_id: String,
}

const MAX_LAYER_DUMP_TARGETS: usize = 256;

/// Dump Rust-side layer state for one or more glyph/layer targets.
///
/// This is a debug/introspection facility for comparing the Rust caches against
/// the JavaScript state during live editing. For each requested target it
/// returns:
/// - `canonicalLayer`: the layer JSON currently stored in CANONICAL_JSON_CACHE
/// - `subsetLayer`: the layer JSON currently stored in SUBSET_JSON_CACHE, if any
/// - `fontCacheLayer`: the typed layer currently stored in FONT_CACHE, if any
/// - `ydocLayer`: the layer JSON currently readable from the Rust Y.Doc, if any
///
/// The payload also includes the current `fontCacheEpoch` and subset metadata.
/// CW-05: sequential snapshot of layout closure keys and optional last-key entry.
fn snapshot_layout_closure_state() -> (
    Option<String>,
    Option<String>,
    Option<String>,
    usize,
    Option<Vec<String>>,
) {
    let last_key = WorkerCompileCache::lock().layout_closure.last_key.clone();
    let last_debug_key = WorkerCompileCache::lock().layout_closure.last_debug_key.clone();
    let last_preview_key = WorkerCompileCache::lock().layout_closure.last_preview_key.clone();
    let (count, last_glyphs) = {
        let cache_guard = WorkerCompileCache::lock(); let cache = &cache_guard.layout_closure.entries;
        let glyphs = last_key.as_ref().and_then(|key| cache.get(key).cloned());
        (cache.len(), glyphs)
    };
    (
        last_key,
        last_debug_key,
        last_preview_key,
        count,
        last_glyphs,
    )
}

fn find_layer_in_font<'a>(
    font: &'a babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
) -> Option<&'a babelfont::Layer> {
    font.glyphs
        .get(glyph_name)?
        .layers
        .iter()
        .find(|layer| layer.id.as_deref() == Some(layer_id))
}

struct CacheEpochsSnapshot {
    document: u64,
    font_cache: u64,
    font_cache_built_at: u64,
    subset_font_cache_built_at: u64,
    filter: u64,
}

fn snapshot_cache_epochs() -> CacheEpochsSnapshot {
    CacheEpochsSnapshot {
        document: Y_DOC_EPOCH.load(Ordering::Relaxed),
        font_cache: FONT_CACHE_EPOCH.load(Ordering::Relaxed),
        font_cache_built_at: FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed),
        subset_font_cache_built_at: WorkerCompileCache::lock().subset_font_built_at_epoch(),
        filter: FILTER_EPOCH.load(Ordering::Relaxed),
    }
}

/// CW-05: snapshot `FONT_CACHE` (or unified `SHARED_ACTIVE_FONT`) without holding
/// any mutex across subsequent serialization or cache reads.
fn snapshot_active_font_cache() -> (
    Option<Arc<babelfont::Font>>,
    Option<Arc<counterpunch_core::doc_store::SharedUnifiedFont>>,
) {
    if let Some(font) = lock_unpoisoned(&FONT_CACHE).as_ref().map(Arc::clone) {
        (Some(font), None)
    } else {
        (None, crate::model_bridge::SHARED_ACTIVE_FONT.load_full())
    }
}

#[wasm_bindgen]
pub fn dump_layer_state_json(layer_targets_json: &str) -> Result<String, JsValue> {
    let targets: Vec<LayerDumpRequest> = serde_json::from_str(layer_targets_json)
        .map_err(|e| JsValue::from_str(&format!("Failed to parse layer targets: {}", e)))?;

    if targets.len() > MAX_LAYER_DUMP_TARGETS {
        return Err(JsValue::from_str(&format!(
            "Too many layer targets requested: {} (max {})",
            targets.len(),
            MAX_LAYER_DUMP_TARGETS
        )));
    }

    for target in &targets {
        if target.glyph_name.trim().is_empty() {
            return Err(JsValue::from_str(
                "Layer dump target glyphName must be non-empty",
            ));
        }
        if target.layer_id.trim().is_empty() {
            return Err(JsValue::from_str(
                "Layer dump target layerId must be non-empty",
            ));
        }
    }

    // CW-05: acquire each global cache mutex sequentially in its own short
    // block so no two cache locks are ever held simultaneously, and never hold
    // a global mutex across fallible JSON serialization.
    let shard_results: Vec<Result<Option<serde_json::Value>, String>> = targets
        .iter()
        .map(|target| ydoc_layer_json_from_shards(&target.glyph_name, &target.layer_id))
        .collect();

    let (has_ydoc, ydoc_layers): (bool, Vec<Option<serde_json::Value>>) = {
        let ydoc_lock = lock_unpoisoned(&Y_DOC);
        let has_ydoc = ydoc_lock.is_some();
        let layers = match ydoc_lock.as_ref() {
            Some(doc) => {
                let txn = doc.transact();
                targets
                    .iter()
                    .zip(shard_results.into_iter())
                    .map(|(target, shard_result)| {
                        let resolved = resolve_shard_or_core(shard_result, || {
                            ydoc_get_layer_json_from_core_txn(
                                &target.glyph_name,
                                &target.layer_id,
                                &txn,
                            )
                        });
                        match resolved.and_then(|incoming| {
                            incoming
                                .map(|incoming| {
                                    materialize_ydoc_layer_json(&target.layer_id, incoming)
                                })
                                .transpose()
                        }) {
                            Ok(layer) => layer,
                            Err(error) => Some(serde_json::json!({ "ydocError": error })),
                        }
                    })
                    .collect()
            }
            None => vec![None; targets.len()],
        };
        (has_ydoc, layers)
    };

    let canonical_index_entries: Vec<Option<usize>> = {
        let canonical_index_lock = lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE);
        match canonical_index_lock.as_ref() {
            Some(index) => targets
                .iter()
                .map(|target| index.get(&target.glyph_name).copied())
                .collect(),
            None => vec![None; targets.len()],
        }
    };

    let (font_cache_arc, shared_active_arc) = snapshot_active_font_cache();
    let has_font_cache = font_cache_arc.is_some() || shared_active_arc.is_some();
    let font_cache_layers: Vec<Option<serde_json::Value>> = targets
        .iter()
        .map(|target| {
            let layer_opt = match (&font_cache_arc, &shared_active_arc) {
                (Some(font), _) => find_layer_in_font(font, &target.glyph_name, &target.layer_id),
                (_, Some(shared)) => shared.get_glyph(&target.glyph_name).and_then(|g| {
                    g.layers
                        .iter()
                        .find(|l| l.id.as_deref() == Some(target.layer_id.as_str()))
                }),
                (None, None) => None,
            };
            layer_opt.and_then(|layer| serde_json::to_value(layer).ok())
        })
        .collect();
    let (has_ydoc, ydoc_layers) = if !has_ydoc && shared_active_arc.is_some() {
        (true, font_cache_layers.clone())
    } else {
        (has_ydoc, ydoc_layers)
    };

    // CW-05: snapshot only the matching subset layers under SUBSET_FONT_CACHE
    // and drop the lock before running fallible `serde_json::to_value`.
    let (mut has_subset_cache, mut subset_metadata, mut raw_subset_layers) = {
        let cache = WorkerCompileCache::lock();
        let subset_metadata = cache.subset_font.as_ref().map(|entry| {
            serde_json::json!({
                "subsetKey": entry.subset_key,
                "subsetEpoch": entry.subset_epoch,
            })
        });
        let layers: Vec<Option<babelfont::Layer>> = targets
            .iter()
            .map(|target| {
                cache
                    .subset_font
                    .as_ref()
                    .and_then(|entry| {
                        find_layer_in_font(&entry.font, &target.glyph_name, &target.layer_id)
                    })
                    .cloned()
            })
            .collect();
        (cache.subset_font.is_some(), subset_metadata, layers)
    };
    // CW-130 / CW-135 fallback: after `SUBSET_FONT_CACHE` is `.take()`'d during
    // editing compile (in both separate-worker `FONT_CACHE` mode and unified
    // `SHARED_ACTIVE_FONT` mode), `SUBSET_HEADER_CACHE` tracks the active
    // retained subset glyphs.
    if !has_subset_cache && has_font_cache {
        let header_info: Option<(String, Vec<SmolStr>)> = {
            let header_lock_guard = WorkerCompileCache::lock(); let header_lock = &header_lock_guard.subset_header;
            header_lock
                .as_ref()
                .map(|e| (e.subset_key.clone(), e.retained_glyph_names.clone()))
        };
        if let Some((subset_key, retained_names)) = header_info {
            has_subset_cache = true;
            subset_metadata = Some(serde_json::json!({
                "subsetKey": subset_key,
                "subsetEpoch": WorkerCompileCache::lock().subset_epoch,
            }));
            raw_subset_layers = targets
                .iter()
                .map(|target| {
                    if !retained_names
                        .iter()
                        .any(|n| n.as_str() == target.glyph_name)
                    {
                        return None;
                    }
                    match (&font_cache_arc, &shared_active_arc) {
                        (Some(font), _) => {
                            find_layer_in_font(font, &target.glyph_name, &target.layer_id).cloned()
                        }
                        (_, Some(shared)) => shared.get_glyph(&target.glyph_name).and_then(|g| {
                            g.layers
                                .iter()
                                .find(|l| l.id.as_deref() == Some(target.layer_id.as_str()))
                                .cloned()
                        }),
                        (None, None) => None,
                    }
                })
                .collect();
        }
    }
    let subset_layers: Vec<Option<serde_json::Value>> = raw_subset_layers
        .into_iter()
        .map(|maybe_layer| maybe_layer.and_then(|layer| serde_json::to_value(&layer).ok()))
        .collect();

    let (last_layout_closure_key, last_debug_key, last_preview_key, _, last_closure_glyphs) =
        snapshot_layout_closure_state();
    let preview_overlay_json = lock_unpoisoned(&PREVIEW_OVERLAY).as_ref().map(|overlay| {
        serde_json::json!({
            "generation": overlay.generation,
            "targetCount": overlay.layer_overrides.len(),
            "baseFontCacheEpoch": overlay.base_font_cache_epoch,
        })
    });
    let committed_font_fingerprint = lock_unpoisoned(&COMMITTED_FONT_FINGERPRINT).clone();

    let dumps: Vec<serde_json::Value> = targets
        .iter()
        .enumerate()
        .map(|(idx, target)| {
            let ydoc_layer = ydoc_layers[idx].clone();
            let font_cache_layer = font_cache_layers[idx].clone();
            let canonical_layer = ydoc_layer.clone().or_else(|| font_cache_layer.clone());
            let subset_layer = subset_layers[idx].clone();
            serde_json::json!({
                "glyphName": target.glyph_name,
                "layerId": target.layer_id,
                "canonicalPresent": canonical_layer.is_some(),
                "subsetPresent": subset_layer.is_some(),
                "ydocPresent": ydoc_layer.is_some(),
                "canonicalLayer": canonical_layer,
                "subsetLayer": subset_layer,
                "fontCacheLayer": font_cache_layer,
                "ydocLayer": ydoc_layer,
                "canonicalGlyphIndex": canonical_index_entries[idx],
                "subsetGlyphIndex": Option::<usize>::None,
            })
        })
        .collect();

    let epochs = snapshot_cache_epochs();
    let response = serde_json::json!({
        "targets": dumps,
        "documentEpoch": epochs.document,
        "fontCacheEpoch": epochs.font_cache,
        "fontCacheBuiltAtEpoch": epochs.font_cache_built_at,
        "subsetFontCacheBuiltAtEpoch": epochs.subset_font_cache_built_at,
        "filterEpoch": epochs.filter,
        "subset": subset_metadata,
        "layoutClosure": {
            "lastKey": last_layout_closure_key,
            "glyphCount": last_closure_glyphs.as_ref().map(Vec::len),
            "lastDebugKey": last_debug_key,
            "lastPreviewKey": last_preview_key,
        },
        "previewOverlay": preview_overlay_json,
        "committedFontFingerprint": committed_font_fingerprint,
        "hasYDoc": has_ydoc,
        "hasCanonicalCache": has_font_cache,
        "hasSubsetCache": has_subset_cache,
        "hasFontCache": has_font_cache,
    });

    serde_json::to_string(&response)
        .map_err(|e| JsValue::from_str(&format!("Layer dump serialization failed: {}", e)))
}

/// Return read-only summaries of every worker font cache for live diagnostics.
///
/// The dump intentionally includes the full feature payload and glyph-name
/// universes, which lets callers compare the Y.Doc, JSON, and native caches
/// after an incremental update without mutating any cache state.
#[wasm_bindgen]
pub fn dump_worker_cache_state_json() -> Result<String, JsValue> {
    // CW-05: acquire each cache mutex sequentially so no two locks overlap and
    // no global mutex is held across fallible JSON serialization.
    let shard_features = layout_features_json().map_err(|error| JsValue::from_str(&error))?;

    let (ydoc_present, ydoc_glyph_names, ydoc_features) = {
        let ydoc_lock = lock_unpoisoned(&Y_DOC);
        let ydoc_txn = ydoc_lock.as_ref().map(|doc| doc.transact());
        let ydoc_glyphs = match ydoc_txn.as_ref() {
            Some(txn) => txn
                .get_map("font")
                .and_then(|font_map| font_map.get(txn, "glyphs"))
                .map(|value| {
                    yrs_value_to_json(value, txn)
                        .map_err(|error| JsValue::from_str(&format!("font glyphs: {error}")))
                })
                .transpose()?,
            None => None,
        };
        let ydoc_features = match ydoc_txn.as_ref() {
            Some(txn) => match shard_features {
                Some(features) => Some(features),
                None => txn
                    .get_map("font")
                    .and_then(|font_map| font_map.get(txn, "features"))
                    .map(|value| {
                        yrs_value_to_json(value, txn)
                            .map_err(|error| JsValue::from_str(&format!("font features: {error}")))
                    })
                    .transpose()?,
            },
            None => None,
        };
        (
            ydoc_lock.is_some(),
            cache_glyph_names(ydoc_glyphs.as_ref()),
            ydoc_features,
        )
    };

    let (font_cache_arc, shared_active_arc) = snapshot_active_font_cache();
    let (canonical_glyph_names, canonical_features) = match (&font_cache_arc, &shared_active_arc) {
        (Some(font), _) => (
            native_font_glyph_names(font),
            serde_json::to_value(&font.features).ok(),
        ),
        (_, Some(shared)) => {
            let mut names: Vec<String> =
                shared.glyphs.iter().map(|g| g.name.to_string()).collect();
            names.sort();
            names.dedup();
            (names, serde_json::to_value(&shared.header.features).ok())
        }
        (None, None) => (Vec::new(), None),
    };
    let font_cache_summary = (font_cache_arc.is_some() || shared_active_arc.is_some())
        .then(|| serde_json::json!({ "glyphNames": &canonical_glyph_names }));
    let (ydoc_present, ydoc_glyph_names, ydoc_features) =
        if !ydoc_present && shared_active_arc.is_some() {
            (true, canonical_glyph_names.clone(), canonical_features.clone())
        } else {
            (ydoc_present, ydoc_glyph_names, ydoc_features)
        };

    let (
        mut subset_present,
        mut subset_key,
        mut subset_epoch,
        mut subset_glyph_names,
        mut subset_features_raw,
        mut subset_font_cache_summary,
    ) = {
        let cache = WorkerCompileCache::lock();
        match cache.subset_font.as_ref() {
            Some(entry) => {
                let names = native_font_glyph_names(&entry.font);
                let summary = serde_json::json!({
                    "key": entry.subset_key,
                    "epoch": entry.subset_epoch,
                    "glyphNames": names,
                });
                (
                    true,
                    Some(entry.subset_key.clone()),
                    Some(entry.subset_epoch),
                    names,
                    Some(entry.font.features.clone()),
                    Some(summary),
                )
            }
            None => (false, None, None, Vec::new(), None, None),
        }
    };
    // CW-130 / CW-135 unified-mode fallback: report active `SUBSET_HEADER_CACHE`
    // when `SUBSET_FONT_CACHE` is cold in unified mode (sequential lock, CW-05).
    if !subset_present {
        let header_snap: Option<(String, Vec<String>, babelfont::Features)> = {
            let header_lock_guard = WorkerCompileCache::lock(); let header_lock = &header_lock_guard.subset_header;
            header_lock.as_ref().map(|entry| {
                let mut names: Vec<String> = entry
                    .retained_glyph_names
                    .iter()
                    .map(ToString::to_string)
                    .collect();
                names.sort();
                names.dedup();
                (entry.subset_key.clone(), names, (*entry.features).clone())
            })
        };
        if let Some((key, names, features)) = header_snap {
            let epoch = WorkerCompileCache::lock().subset_epoch;
            let summary = serde_json::json!({
                "key": key,
                "epoch": epoch,
                "glyphNames": names,
            });
            subset_present = true;
            subset_key = Some(key);
            subset_epoch = Some(epoch);
            subset_glyph_names = names;
            subset_features_raw = Some(features);
            subset_font_cache_summary = Some(summary);
        }
    }
    let subset_summary = serde_json::json!({
        "present": subset_present,
        "key": subset_key,
        "epoch": subset_epoch,
        "glyphNames": subset_glyph_names,
        "features": subset_features_raw
            .as_ref()
            .and_then(|features| serde_json::to_value(features).ok()),
    });

    let filtered_summary = WorkerCompileCache::lock().filtered_font.as_ref().map(|entry| {
        serde_json::json!({
            "subsetKey": entry.subset_key,
            "filterEpoch": entry.filter_epoch,
            "fontCacheEpoch": entry.cache_epoch,
            "optionsFingerprint": entry.options_fingerprint,
            "glyphNames": native_font_glyph_names(&entry.font),
        })
    });

    let (
        last_layout_closure_key,
        last_debug_key,
        last_preview_key,
        layout_closure_count,
        last_layout_closure_glyphs,
    ) = snapshot_layout_closure_state();

    let epochs = snapshot_cache_epochs();
    let response = serde_json::json!({
        "epochs": {
            "document": epochs.document,
            "fontCache": epochs.font_cache,
            "fontCacheBuiltAt": epochs.font_cache_built_at,
            "subsetFontCacheBuiltAt": epochs.subset_font_cache_built_at,
            "filter": epochs.filter,
        },
        "ydoc": {
            "present": ydoc_present,
            "glyphNames": ydoc_glyph_names,
            "features": ydoc_features,
        },
        "canonical": {
            "present": font_cache_arc.is_some(),
            "glyphNames": canonical_glyph_names,
            "features": canonical_features,
        },
        "subset": subset_summary,
        "fontCache": font_cache_summary,
        "subsetFontCache": subset_font_cache_summary,
        "filteredFontCache": filtered_summary,
        "featureFeaCache": serde_json::Value::Null,
        "layoutClosure": {
            "cacheEntryCount": layout_closure_count,
            "lastKey": last_layout_closure_key,
            "lastGlyphNames": last_layout_closure_glyphs,
            "lastDebugKey": last_debug_key,
            "lastPreviewKey": last_preview_key,
        },
    });

    serde_json::to_string(&response)
        .map_err(|e| JsValue::from_str(&format!("Worker cache dump serialization failed: {}", e)))
}

fn estimate_json_value_bytes(value: &serde_json::Value) -> u64 {
    cache_memory::json_value_bytes(value)
}

fn wasm_linear_memory_bytes() -> u64 {
    #[cfg(target_arch = "wasm32")]
    {
        (core::arch::wasm32::memory_size(0) as u64).saturating_mul(65536)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

fn memory_stat_item(
    id: &str,
    label: &str,
    bytes: u64,
    method: &str,
    in_sum: bool,
    note: &str,
) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "label": label,
        "bytes": bytes,
        "method": method,
        "inSum": in_sum,
        "note": note,
    })
}

/// Read-only retained-size walks for Rust worker caches.
/// Does not serialize full font JSON, encode the Y.Doc, or mutate cache state.
#[wasm_bindgen]
pub fn get_cache_memory_stats() -> Result<String, JsValue> {
    let canonical_bytes = 0u64;
    let subset_bytes = 0u64;
    let native_font_bytes = {
        let cache = lock_unpoisoned(&FONT_CACHE);
        cache.as_deref().map(cache_memory::font_bytes).unwrap_or(0)
    };
    let cache_stats = WorkerCompileCache::lock().memory_stats();
    let subset_native_bytes = cache_stats.subset_native_bytes;
    let filtered_native_bytes = cache_stats.filtered_native_bytes;
    let ydoc_bytes = {
        let core_bytes = {
            let ydoc = lock_unpoisoned(&Y_DOC);
            ydoc.as_ref().map(cache_memory::yrs_doc_bytes).unwrap_or(0)
        };
        let live_glyph_bytes: u64 = lock_unpoisoned(&GLYPH_DOCS)
            .values()
            .map(|doc| cache_memory::yrs_doc_map_bytes(doc, "glyph"))
            .sum();
        let dormant_glyph_bytes: u64 = lock_unpoisoned(&DORMANT_GLYPH_STATES)
            .values()
            .map(|bytes| 24 + bytes.len() as u64)
            .sum();
        let features_bytes: u64 = lock_unpoisoned(&FEATURES_DOC)
            .as_ref()
            .map(cache_memory::yrs_doc_bytes)
            .unwrap_or(0);
        let kerning_bytes: u64 = lock_unpoisoned(&KERNING_DOCS)
            .values()
            .map(|doc| cache_memory::yrs_doc_map_bytes(doc, "kerning"))
            .sum();
        core_bytes + live_glyph_bytes + dormant_glyph_bytes + features_bytes + kerning_bytes
    };
    let compiled_ttf_bytes: u64 = cache_stats.compiled_ttf_bytes;
    let layout_closure_bytes = cache_stats.layout_closure_bytes;
    let debug_font_bytes = lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE).total_bytes as u64;
    let preview_bytes = {
        let overlay = lock_unpoisoned(&PREVIEW_OVERLAY);
        match overlay.as_ref() {
            Some(overlay) => overlay
                .layer_overrides
                .values()
                .map(PreviewOverlayLayer::estimated_bytes)
                .sum::<u64>(),
            None => 0,
        }
    };
    let glyph_index_bytes = {
        let canonical = lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE);
        canonical
            .as_ref()
            .map(cache_memory::string_usize_map_bytes)
            .unwrap_or(0)
    };
    let (outline_bytes, outline_entries, layer_bytes, layer_entries) =
        glyph_outlines::outline_cache_memory_stats();

    let exact_stat = |id, label, bytes, note| {
        memory_stat_item(
            id,
            label,
            bytes,
            "exact",
            true,
            if bytes == 0 { "empty" } else { note },
        )
    };
    let items = vec![
        exact_stat("canonicalJson", "Canonical JSON cache", canonical_bytes, "owned JSON payload"),
        exact_stat("subsetJson", "Subset JSON cache", subset_bytes, "owned JSON payload"),
        exact_stat("nativeFont", "Native babelfont::Font", native_font_bytes, "walked Font"),
        exact_stat("subsetNativeFont", "Subset babelfont::Font", subset_native_bytes, "walked Font"),
        exact_stat("filteredNativeFont", "Filtered babelfont::Font", filtered_native_bytes, "walked Font"),
        exact_stat("yrsDoc", "Yrs Y.Doc", ydoc_bytes, "live Yrs values"),
        exact_stat("featureFea", "Feature FEA string", 0, ""),
        memory_stat_item("featureFile", "Parsed FeatureFile AST", 0, "est.", true, "empty"),
        exact_stat("previewOverlay", "Live-drag preview overlay", preview_bytes, "overrides + preview fonts"),
        memory_stat_item(
            "outlineCache",
            "Overview outline cache",
            outline_bytes,
            "exact",
            true,
            if outline_entries == 0 { "empty" } else { "owned outline JSON" },
        ),
        memory_stat_item(
            "layerCache",
            "Interpolated layer cache",
            layer_bytes,
            "exact",
            true,
            if layer_entries == 0 { "empty" } else { "walked Layer copies" },
        ),
        exact_stat("layoutClosure", "Layout closure cache", layout_closure_bytes, ""),
        exact_stat("debugFontBytes", "Debug compiled-font cache", debug_font_bytes, ""),
        exact_stat("compiledTtf", "Last compiled TTF cache", compiled_ttf_bytes, "cached editing TTF"),
        exact_stat("glyphIndexes", "Glyph index maps", glyph_index_bytes, ""),
    ];
    let response = serde_json::json!({
        "linearMemoryBytes": wasm_linear_memory_bytes(),
        "items": items,
    });

    serde_json::to_string(&response)
        .map_err(|e| JsValue::from_str(&format!("Worker memory stats serialization failed: {}", e)))
}

/// Extract a stable glyph-name list from an array- or map-backed cache payload.
fn cache_glyph_names(font_json: Option<&serde_json::Value>) -> Vec<String> {
    let Some(glyphs) = font_json.and_then(|json| json.get("glyphs")) else {
        return Vec::new();
    };

    let mut names: Vec<String> = match glyphs {
        serde_json::Value::Array(glyphs) => glyphs
            .iter()
            .filter_map(|glyph| glyph.get("name").and_then(serde_json::Value::as_str))
            .map(str::to_owned)
            .collect(),
        serde_json::Value::Object(glyphs) => glyphs
            .iter()
            .filter_map(|(key, glyph)| {
                glyph
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| Some(key.clone()))
            })
            .collect(),
        _ => Vec::new(),
    };
    names.sort();
    names
}

/// Extract a stable glyph-name list from a native babelfont cache.
fn native_font_glyph_names(font: &babelfont::Font) -> Vec<String> {
    let mut names: Vec<String> = font
        .glyphs
        .iter()
        .map(|glyph| glyph.name.to_string())
        .collect();
    names.sort();
    names
}

#[cfg(test)]
mod tests;
