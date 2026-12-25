//! Subset compilation, layout closure, fast-patch orchestration, and compile entrypoints.

use super::*;

/// Compute layout closure for a set of glyphs
///
/// Given a set of glyph names, returns all glyphs that are referenced
/// in OpenType layout features (GSUB substitutions only). This includes
/// substitution targets, ligature components, and alternate forms.
///
/// Requires that a font has been stored via store_font() first.
///
/// # Arguments
/// * `glyph_names_json` - JSON array of glyph names, e.g., '["A", "B", "C"]'
///
/// # Returns
/// * `String` - JSON array of all glyphs in the closure set (sorted)
///
/// # Example
/// ```javascript
/// // JavaScript usage:
/// const initialGlyphs = ["a", "b"];
/// const closure = JSON.parse(wasmModule.get_layout_closure(JSON.stringify(initialGlyphs)));
/// // closure might be: ["a", "b", "a.sc", "b.sc", "a.alt", ...]
/// ```
#[wasm_bindgen]
pub fn get_layout_closure(glyph_names_json: &str) -> Result<String, JsValue> {
    let _closure_total_span = PerfSpan::start("get_layout_closure.total");

    // Parse input glyph names from JSON array
    let _parse_span = PerfSpan::start("get_layout_closure.parse_input");
    let glyph_names: Vec<String> = serde_json::from_str(glyph_names_json)
        .map_err(|e| JsValue::from_str(&format!("Failed to parse glyph names JSON: {}", e)))?;
    drop(_parse_span);

    // Convert Vec<String> to HashSet<SmolStr> for close_layout
    let _to_set_span = PerfSpan::start("get_layout_closure.to_set");
    let glyph_set: HashSet<SmolStr> = glyph_names.into_iter().map(SmolStr::from).collect();
    drop(_to_set_span);

    // Compute the layout closure using the precomputed GSUB closure graph cache
    // (<0.1 ms), reading directly from SHARED_ACTIVE_FONT in unified mode without
    // deep-cloning all glyphs.
    let _compute_span = PerfSpan::start("get_layout_closure.compute");
    let result = close_and_expand_active_font(glyph_set, false, false)?;
    drop(_compute_span);

    let _result_span = PerfSpan::start("get_layout_closure.result_serialize");
    // Serialize to JSON array
    let output = serde_json::to_string(&result)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize closure result: {}", e)))?;
    drop(_result_span);

    Ok(output)
}

pub(crate) fn close_layout_from_fea_names(
    feature_code: &str,
    glyph_names: &[String],
    seed_names: &[String],
) -> Result<Vec<String>, String> {
    // `PossiblyAutomaticCode` is deliberately not a public babelfont type.
    // Roundtrip an EMPTY Font (0 glyphs) through JSON to attach feature_code
    // without serializing/deserializing thousands of Glyph structs.
    let mut font_value =
        serde_json::to_value(Font::new()).map_err(|e| format!("Failed to serialize font: {e}"))?;
    font_value["features"]["prefixes"]["anonymous"] = serde_json::json!({
        "code": feature_code,
        "automatic": false,
    });
    let mut font: Font =
        serde_json::from_value(font_value).map_err(|e| format!("Failed to construct font: {e}"))?;

    let glyph_set: HashSet<SmolStr> = seed_names.iter().cloned().map(SmolStr::from).collect();
    let closure_set = if let Ok(graph) =
        gsub_closure::GsubClosureGraph::build_with_universe(&font, glyph_names)
    {
        graph.close(&glyph_set)
    } else {
        for name in glyph_names {
            font.glyphs.push(Glyph::new(name));
        }
        babelfont::close_layout(&font, glyph_set)
            .map_err(|e| format!("Layout closure computation failed: {:?}", e))?
    };

    let mut result: Vec<String> = closure_set.into_iter().map(|s| s.to_string()).collect();
    result.sort();
    Ok(result)
}

/// Compute layout closure from AFDKO feature text and glyph names without a
/// cached full font. Used for sparse cloud hydration before glyph shards load.
#[wasm_bindgen]
pub fn close_layout_from_fea(
    feature_code: &str,
    glyph_names_json: &str,
    seed_names_json: &str,
) -> Result<String, JsValue> {
    let glyph_names: Vec<String> = serde_json::from_str(glyph_names_json)
        .map_err(|e| JsValue::from_str(&format!("Failed to parse glyph names JSON: {}", e)))?;
    let seed_names: Vec<String> = serde_json::from_str(seed_names_json)
        .map_err(|e| JsValue::from_str(&format!("Failed to parse seed names JSON: {}", e)))?;

    let result = close_layout_from_fea_names(feature_code, &glyph_names, &seed_names)
        .map_err(|e| JsValue::from_str(&e))?;
    serde_json::to_string(&result)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize closure result: {e}")))
}

/// Prime Rust layout-closure cache and mark it as the current closure subset.
/// Returns number of glyphs in the resolved closure subset.
#[wasm_bindgen]
pub fn prime_layout_closure_cache(
    font_revision: &str,
    glyph_names_json: &str,
) -> Result<u32, JsValue> {
    let _prime_span = PerfSpan::start("prime_layout_closure_cache.total");
    let (cache_key, result) =
        compute_layout_closure_cached_internal(font_revision, glyph_names_json)?;
    WorkerCompileCache::lock().layout_closure.last_key = Some(cache_key.clone());

    Ok(result.len() as u32)
}

/// Prime the transient live-drag preview layout-closure cache.
#[wasm_bindgen]
pub fn prime_preview_layout_closure_cache(
    font_revision: &str,
    glyph_names_json: &str,
) -> Result<u32, JsValue> {
    let _prime_span = PerfSpan::start("prime_preview_layout_closure_cache.total");
    let (cache_key, result) =
        compute_layout_closure_cached_internal(font_revision, glyph_names_json)?;
    WorkerCompileCache::lock().layout_closure.last_preview_key = Some(cache_key);

    Ok(result.len() as u32)
}

/// Point the live-drag preview compile lane at the already-primed
/// authoritative layout closure. Visual edits must not re-compute the closed
/// glyph set; a cold preview sentinel after overlay-clear would otherwise
/// rebuild a different subset and scramble HarfBuzz glyph IDs.
#[wasm_bindgen]
pub fn adopt_preview_layout_closure_from_last() -> bool {
    let last = WorkerCompileCache::lock().layout_closure.last_key.clone();
    match last {
        Some(key) => {
            WorkerCompileCache::lock().layout_closure.last_preview_key = Some(key);
            true
        }
        None => false,
    }
}

/// Prime the committed-state debug layout-closure cache on a lane isolated
/// from the normal editing compile's last-closure pointer.
#[wasm_bindgen]
pub fn prime_debug_layout_closure_cache(glyph_names_json: &str) -> Result<u32, JsValue> {
    let _prime_span = PerfSpan::start("prime_debug_layout_closure_cache.total");
    let committed_font_fingerprint = get_committed_font_fingerprint()?;
    let (cache_key, result) =
        compute_layout_closure_cached_internal(&committed_font_fingerprint, glyph_names_json)?;
    WorkerCompileCache::lock().layout_closure.last_debug_key = Some(cache_key);

    Ok(result.len() as u32)
}

pub(crate) fn load_primed_closure_subset(
    cache_key: &str,
    missing_msg: &str,
) -> Result<(Arc<Vec<String>>, Arc<str>), JsValue> {
    if let Some((ref k, ref subset, ref prepared_key)) =
        WorkerCompileCache::lock().layout_closure.last_primed_subset
    {
        if k == cache_key {
            return Ok((Arc::clone(subset), Arc::clone(prepared_key)));
        }
    }
    let closure_subset = WorkerCompileCache::lock().layout_closure.entries.get(cache_key)
        .cloned()
        .ok_or_else(|| JsValue::from_str(missing_msg))?;
    let prepared_subset_key: Arc<str> =
        canonical_subset_key_from_sorted_unique(&closure_subset).into();
    let subset_arc = Arc::new(closure_subset);
    WorkerCompileCache::lock().layout_closure.last_primed_subset = Some((
        cache_key.to_string(),
        Arc::clone(&subset_arc),
        Arc::clone(&prepared_subset_key),
    ));
    Ok((subset_arc, prepared_subset_key))
}

pub(crate) enum OverlayCompileOutcome {
    Patched(Vec<u8>),
    Filtered(babelfont::Font, Vec<SmolStr>),
}

/// CW-40: Return `(publish_seq, Arc<babelfont::Font>)` to avoid immediate deep clone on cache miss.
fn get_or_build_subset_font_with_seq(
    prepared_subset_key: &str,
    closure_subset: &[String],
    strip_dangling_components: bool,
) -> Result<(u64, Arc<babelfont::Font>), JsValue> {
    match get_or_rebuild_subset_font_cache_arc_with_seq(prepared_subset_key)? {
        Some(cached) => Ok(cached),
        None => {
            // CW-35: Drop the old SUBSET_FONT_CACHE entry BEFORE building its
            // replacement so old + new subset fonts never overlap in linear memory.
            WorkerCompileCache::lock().subset_font = None;
            /* subset_font_built_at_epoch cleared with subset_font */
            let (built_font, compiled_shared) =
                build_subset_font_from_closure_subset_with_key_and_shared(
                    Some(prepared_subset_key),
                    closure_subset,
                    strip_dangling_components,
                )?;
            let publish_seq = compiled_shared.as_ref().map(|s| s.publish_seq).unwrap_or(0);
            let built = Arc::new(built_font);
            // CW-273: Do not cache a subset font whose retained glyphs were already
            // pre-inktrapped (e.g. non-retained boolean decomposition), so later raw
            // overlay layers never mix with pre-inktrapped untouched layers.
            let has_pre_inktrapped_glyph = built.glyphs.iter().any(|g| {
                g.format_specific
                    .contains_key(counterpunch_core::inktrap::INKTRAP_APPLIED_MARKER)
            });
            if !has_pre_inktrapped_glyph {
                store_subset_font_cache_arc(prepared_subset_key, publish_seq, Arc::clone(&built))?;
            }
            Ok((publish_seq, built))
        }
    }
}

/// CW-40: Return `Arc<babelfont::Font>` to avoid immediate deep clone on cache miss.
pub(crate) fn get_or_build_subset_font(
    prepared_subset_key: &str,
    closure_subset: &[String],
    strip_dangling_components: bool,
) -> Result<Arc<babelfont::Font>, JsValue> {
    get_or_build_subset_font_with_seq(prepared_subset_key, closure_subset, strip_dangling_components)
        .map(|(_, font)| font)
}


pub(crate) fn get_or_populate_filtered_base_font(
    prepared_subset_key: &str,
    current_filter_epoch: u64,
    current_base_epoch: u64,
    compilation_options: &CompilationOptions,
    closure_subset: &[String],
) -> Result<(Arc<babelfont::Font>, bool), JsValue> {
    {
        let guard_guard = WorkerCompileCache::lock(); let guard = &guard_guard.filtered_font;
        if let Some(entry) = guard.as_ref() {
            if entry.subset_key == prepared_subset_key
                && entry.filter_epoch == current_filter_epoch
                && entry.cache_epoch == current_base_epoch
                && filtered_font_options_compatible(entry, compilation_options)
            {
                return Ok((Arc::clone(&entry.font), true));
            }
        }
    }
    // CW-35: Drop the old FILTERED_FONT_CACHE entry BEFORE building its
    // replacement so old + new filtered fonts never overlap in linear memory.
    WorkerCompileCache::lock().filtered_font = None;
    let (publish_seq, base_subset) = get_or_build_subset_font_with_seq(
        prepared_subset_key,
        closure_subset,
        compilation_options.drop_incompatible_paths,
    )?;
    let base_compile = prepare_compile_facing_font(Arc::unwrap_or_clone(base_subset), &[])?;
    let varc_rewritten = compilation_options.produce_varc_table
        && counterpunch_core::compile::font_has_smart_composites(&base_compile);
    let mut filtered = apply_filter_pipeline_owned(base_compile, compilation_options, false)?;
    sanitize_dangling_axis_references(&mut filtered);
    let arc = Arc::new(filtered);
    WorkerCompileCache::lock().filtered_font = Some(FilteredFontCacheEntry {
        subset_key: prepared_subset_key.to_string(),
        filter_epoch: current_filter_epoch,
        cache_epoch: current_base_epoch,
        options_fingerprint: options_filter_fingerprint(compilation_options),
        skip_features: compilation_options.skip_features,
        produce_varc_table: compilation_options.produce_varc_table,
        varc_rewritten,
        publish_seq,
        font: Arc::clone(&arc),
    });
    Ok((arc, false))
}

/// CW-113: For empty-overlay compiles in `SHARED_MEMORY_UNIFIED_MODE`, take any
/// matching `FILTERED_FONT_CACHE` entry out (or build directly without caching a
/// duplicate `Arc` copy) so `fontc::generate_font` runs with at most 2 subset
/// `babelfont::Font` copies (`SUBSET_FONT_CACHE` + owned compile input) instead
/// of 3 (`SUBSET_FONT_CACHE` + `FILTERED_FONT_CACHE` + deep-cloned input).
/// Also returns the exact `Arc<SharedUnifiedFont>` snapshot the font was built
/// from (or `None` if a concurrent publish moved `SHARED_ACTIVE_FONT` past the
/// cached entry's `publish_seq`), eliminating TOCTOU races in `LAST_COMPILED_TTF_CACHE`.
pub(crate) fn take_or_build_filtered_base_font_owned(
    prepared_subset_key: &str,
    current_filter_epoch: u64,
    current_base_epoch: u64,
    compilation_options: &CompilationOptions,
    closure_subset: &[String],
) -> Result<
    (
        babelfont::Font,
        bool,
        Option<Arc<counterpunch_core::doc_store::SharedUnifiedFont>>,
        Option<u64>,
    ),
    JsValue,
> {
    if !crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        let (arc, was_hit) = get_or_populate_filtered_base_font(
            prepared_subset_key,
            current_filter_epoch,
            current_base_epoch,
            compilation_options,
            closure_subset,
        )?;
        let entry_seq = WorkerCompileCache::lock()
            .filtered_font
            .as_ref()
            .map(|e| e.publish_seq)
            .filter(|&seq| seq != 0);
        let compiled_shared = crate::model_bridge::SHARED_ACTIVE_FONT
            .load_full()
            .filter(|s| entry_seq == Some(s.publish_seq));
        return Ok((Arc::unwrap_or_clone(arc), was_hit, compiled_shared, entry_seq));
    }
    {
        let mut guard_guard = WorkerCompileCache::lock(); let guard = &mut guard_guard.filtered_font;
        let hit = guard.as_ref().is_some_and(|entry| {
            entry.subset_key == prepared_subset_key
                && entry.filter_epoch == current_filter_epoch
                && entry.cache_epoch == current_base_epoch
                && filtered_font_options_compatible(entry, compilation_options)
        });
        if hit {
            let entry = guard.take().unwrap();
            drop(guard_guard);
            let expected_publish_seq = (entry.publish_seq != 0).then_some(entry.publish_seq);
            let compiled_shared = crate::model_bridge::SHARED_ACTIVE_FONT
                .load_full()
                .filter(|s| s.publish_seq == entry.publish_seq);
            return Ok((
                Arc::unwrap_or_clone(entry.font),
                true,
                compiled_shared,
                expected_publish_seq,
            ));
        }
        // Drop stale FILTERED_FONT_CACHE entry before building the new one.
        *guard = None;
    }
    // CW-130: In unified mode, `.take()` a fresh `SUBSET_FONT_CACHE` hit so
    // `Arc::unwrap_or_clone` is zero-copy; on miss, drop stale `SUBSET_FONT_CACHE`
    // and build directly without storing a duplicate `Arc` (while `SUBSET_FEATURES_CACHE`
    // caches only the tiny pruned `babelfont::Features`).
    let taken_subset: Option<(u64, Arc<babelfont::Font>)> = {
        let mut cache = WorkerCompileCache::lock();
        let current_epoch = cache.subset_epoch;
        let hit = current_epoch != 0
            && cache.subset_font.as_ref().is_some_and(|e| {
                e.subset_key == prepared_subset_key && e.subset_epoch == current_epoch
            });
        if hit {
            cache
                .subset_font
                .take()
                .map(|e| (e.publish_seq, e.font))
        } else {
            cache.clear_subset_font();
            None
        }
    };
    let (subset_owned, compiled_shared, expected_publish_seq) = match taken_subset {
        Some((entry_publish_seq, arc)) => {
            let owned = Arc::unwrap_or_clone(arc);
            let expected_publish_seq = (entry_publish_seq != 0).then_some(entry_publish_seq);
            // Only pair with `SHARED_ACTIVE_FONT` and populate `SUBSET_HEADER_CACHE`
            // when `publish_seq` matches the taken subset font (eliminates Sibling C).
            let compiled_shared = crate::model_bridge::SHARED_ACTIVE_FONT
                .load_full()
                .filter(|s| s.publish_seq == entry_publish_seq);
            if let Some(ref shared) = compiled_shared {
                // CW-135 / CW-144: Ensure SUBSET_HEADER_CACHE is populated on `.take()` hit too.
                let features_epoch = WorkerCompileCache::lock().features_epoch;
                let header_revision = shared.header_revision;
                let already_cached = WorkerCompileCache::lock().subset_header.as_ref().is_some_and(
                    |e| {
                        e.subset_key == prepared_subset_key
                            && e.features_epoch == features_epoch
                            && e.header_revision == header_revision
                    },
                );
                if !already_cached {
                    store_subset_header_cache(
                        prepared_subset_key,
                        features_epoch,
                        header_revision,
                        Some(compute_non_kerning_header_fp(shared)),
                        closure_subset,
                        &owned,
                        HashSet::new(),
                    );
                }
            }
            (owned, compiled_shared, expected_publish_seq)
        }
        None => {
            let (owned, compiled_shared) =
                build_subset_font_from_closure_subset_with_key_and_shared(
                    Some(prepared_subset_key),
                    closure_subset,
                    compilation_options.drop_incompatible_paths,
                )?;
            let expected_publish_seq = compiled_shared
                .as_ref()
                .map(|s| s.publish_seq)
                .filter(|&seq| seq != 0);
            (owned, compiled_shared, expected_publish_seq)
        }
    };
    let base_compile = prepare_compile_facing_font(subset_owned, &[])?;
    let mut filtered = apply_filter_pipeline_owned(base_compile, compilation_options, false)?;
    sanitize_dangling_axis_references(&mut filtered);
    Ok((filtered, false, compiled_shared, expected_publish_seq))
}

pub(crate) fn font_has_exported_anchors(font: &babelfont::Font) -> bool {
    font.glyphs.iter().any(|glyph| {
        glyph.exported
            && glyph
                .layers
                .iter()
                .any(|layer| !layer.is_background && !layer.anchors.is_empty())
    })
}

/// Clone a filtered `babelfont::Font` for live kerning `GPOS`/`GDEF` compilation
/// without cloning path contours or unused metadata (`instances`, `names`, `note`,
/// `layer.guides`, `layer.format_specific`), keeping every glyph's `name`,
/// `exported`, `production_name`, `category`, `codepoints`, `anchors`, `width`,
/// `master`, `location`, and all `Font`-level `masters`, `axes`, `kerning`,
/// `kern_groups`, `features`, and `font.format_specific` (which carries RTL
/// kerning `kerningRTL`, CW-102) intact.
///
/// When `keep_components` is `true`, `Shape::Component` references are retained
/// (stripping only `Shape::Path` contours) so `fontir`/`fontbe` propagates
/// component anchors onto composites identically to full `fontc`.
fn clone_font_for_kerning_gpos(src: &babelfont::Font, keep_components: bool) -> babelfont::Font {
    let mut font = babelfont::Font::new();
    font.upm = src.upm;
    font.version = src.version;
    font.axes = src.axes.clone();
    font.masters = src.masters.clone();
    font.date = src.date;
    font.first_kern_groups = src.first_kern_groups.clone();
    font.second_kern_groups = src.second_kern_groups.clone();
    font.features = src.features.clone();
    font.format_specific = clone_font_format_specific_for_compile(&src.format_specific);
    font.source = src.source.clone();
    font.cross_axis_mappings = src.cross_axis_mappings.clone();
    font.variation_sequences = src.variation_sequences.clone();
    font.glyphs = babelfont::GlyphList(
        src.glyphs
            .iter()
            .map(|glyph| {
                let mut g = babelfont::Glyph::new(glyph.name.as_str());
                g.production_name = glyph.production_name.clone();
                g.category = glyph.category.clone();
                g.codepoints = glyph.codepoints.clone();
                g.exported = glyph.exported;
                g.direction = glyph.direction;
                g.format_specific = clone_format_specific_for_compile(&glyph.format_specific);
                g.layers = glyph
                    .layers
                    .iter()
                    .map(|layer| {
                        let mut l = babelfont::Layer::new(layer.width);
                        l.name = layer.name.clone();
                        l.id = layer.id.clone();
                        l.master = layer.master.clone();
                        l.anchors = layer.anchors.clone();
                        l.color = layer.color;
                        l.layer_index = layer.layer_index;
                        l.is_background = layer.is_background;
                        l.background_layer_id = layer.background_layer_id.clone();
                        l.location = layer.location.clone();
                        l.smart_component_location = layer.smart_component_location.clone();
                        if keep_components {
                            l.shapes = layer
                                .shapes
                                .iter()
                                .filter(|shape| matches!(shape, babelfont::Shape::Component(_)))
                                .cloned()
                                .collect();
                        }
                        l
                    })
                    .collect();
                g
            })
            .collect(),
    );
    font
}

pub(crate) fn clone_font_without_shapes(src: &babelfont::Font) -> babelfont::Font {
    clone_font_for_kerning_gpos(src, false)
}

pub(crate) fn clone_font_without_paths(src: &babelfont::Font) -> babelfont::Font {
    clone_font_for_kerning_gpos(src, true)
}

pub(crate) fn feature_may_affect_gpos(tag: &str, code: &str) -> bool {
    matches!(
        tag,
        "kern"
            | "mark"
            | "mkmk"
            | "curs"
            | "dist"
            | "abvm"
            | "blwm"
            | "cpsp"
            | "palt"
            | "vpal"
            | "halt"
            | "vhal"
            | "vkrn"
    ) || code.contains("pos ")
        || code.contains("pos\t")
        || code.contains("pos\n")
        || code.contains("pos\r")
        || code.contains("position ")
        || code.contains("position\t")
        || code.contains("position\n")
        || code.contains("lookup ")
        || code.contains("lookup\t")
        || code.contains("lookup\n")
        || code.contains("feature ")
        || code.contains("feature\t")
        || code.contains("UseMarkFilteringSet")
        || code.contains("MarkAttachmentType")
}

/// Remove pure-GSUB feature blocks (e.g. `init`, `medi`, `fina`, `isol`,
/// `rlig`, `calt`, `ss01`..`ss20`) before a GPOS-only `splice_gpos_into_ttf`
/// compile. Preserves `classes`, `prefixes`, and any feature that contains
/// `pos`/`position`/`lookup` or a GPOS tag, keeping `GPOS`/`GDEF` output
/// identical while skipping all GSUB compilation work.
fn strip_gsub_only_features_for_gpos(font: &mut babelfont::Font) {
    font.features
        .features
        .retain(|(tag, code)| feature_may_affect_gpos(tag, &code.code));
}

/// CW-231: Shared tail for `prepare_gpos_font` and `prepare_gpos_font_owned`.
fn finalize_gpos_font(
    mut gpos_font: babelfont::Font,
    keep_anchors: bool,
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
    compilation_options: &CompilationOptions,
    mutate_font: impl FnOnce(&mut babelfont::Font) -> Option<()>,
) -> Option<(babelfont::Font, CompilationOptions)> {
    let mut gpos_opts = compilation_options.clone();
    gpos_opts.skip_outlines = !keep_anchors;
    gpos_opts.produce_varc_table = false;
    strip_gsub_only_features_for_gpos(&mut gpos_font);
    mutate_font(&mut gpos_font)?;
    if !kerning_overlay_entries.is_empty() {
        apply_kerning_overlay_entries_to_filtered_subset_font(
            &mut gpos_font,
            kerning_overlay_entries,
        );
    }
    prepare_features_for_compile(&mut gpos_font, &gpos_opts);
    Some((gpos_font, gpos_opts))
}

/// CW-171: Prepare a path-stripped `gpos_font` so callers can drop the full-outline
/// `base_filtered` font BEFORE `run_gpos_fontc_and_splice` invokes `fontc::generate_font`.
fn prepare_gpos_font(
    base_filtered: &babelfont::Font,
    keep_anchors: bool,
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
    compilation_options: &CompilationOptions,
    mutate_font: impl FnOnce(&mut babelfont::Font) -> Option<()>,
) -> Option<(babelfont::Font, CompilationOptions)> {
    if !can_compile_already_filtered(base_filtered, compilation_options) {
        return None;
    }
    let gpos_font = if keep_anchors {
        clone_font_without_paths(base_filtered)
    } else {
        clone_font_without_shapes(base_filtered)
    };
    finalize_gpos_font(
        gpos_font,
        keep_anchors,
        kerning_overlay_entries,
        compilation_options,
        mutate_font,
    )
}

/// Build a lightweight, shape-free `babelfont::Font` directly from
/// `CompileSnapshot` + `WorkerCompileCache::subset_header` for committed
/// anchor / kerning `GPOS` fast-patching.
///
/// Carries ONLY glyph `name`, `production_name`, `category`, `exported`,
/// `codepoints`, `direction`, `anchors`, `width`, `master`, `location`, and
/// (when `keep_anchors`) `Shape::Component` shapes — ZERO `Path` cloning and
/// ZERO `ExpandStrokes` / `apply_inktraps` / `drop_incompatible_paths` /
/// `bake_automatic_sidebearing_offsets`.
fn build_gpos_only_font_from_header_cache(
    snap: &CompileSnapshot,
    prepared_subset_key: &str,
    keep_anchors_hint: bool,
    compilation_options: &CompilationOptions,
) -> Option<(babelfont::Font, CompilationOptions)> {
    let shared = snap.shared();
    if !can_compile_already_filtered(shared.header.as_ref(), compilation_options) {
        return None;
    }

    let (retained_glyph_names, pruned_masters, first_kern_groups, second_kern_groups, features) = {
        let cache = WorkerCompileCache::lock();
        let entry = cache
            .warm_subset_header(snap.header_revision)
            .filter(|e| e.subset_key == prepared_subset_key)?;
        (
            entry.retained_glyph_names.clone(),
            entry.pruned_masters.clone(),
            entry.first_kern_groups.clone(),
            entry.second_kern_groups.clone(),
            Arc::clone(&entry.features),
        )
    };

    let retained_set: HashSet<&str> = retained_glyph_names.iter().map(SmolStr::as_str).collect();
    let header_stations: HashSet<&str> = pruned_masters.iter().map(|m| m.id.as_str()).collect();

    let mut has_exported_anchors = keep_anchors_hint;
    let mut source_glyphs: Vec<&babelfont::Glyph> = Vec::with_capacity(retained_glyph_names.len());
    for name in &retained_glyph_names {
        let g = shared.get_glyph(name.as_str())?;
        if !g.exported {
            return None;
        }
        if !g.component_axes.is_empty()
            || g.format_specific
                .contains_key("com.schriftgestalt.Glyphs.smartComponentAxes")
        {
            return None;
        }
        for l in &g.layers {
            if l.is_background {
                continue;
            }
            if layer_targets_missing_station(l, &header_stations) || l.is_feature_variation() {
                return None;
            }
            if !has_exported_anchors && !l.anchors.is_empty() {
                has_exported_anchors = true;
            }
            for s in &l.shapes {
                if let babelfont::Shape::Component(c) = s {
                    if !retained_set.contains(c.reference.as_str()) {
                        return None;
                    }
                }
            }
        }
        source_glyphs.push(g);
    }

    let keep_anchors = has_exported_anchors;
    let glyphs_vec: Vec<babelfont::Glyph> = source_glyphs
        .into_iter()
        .map(|glyph| {
            let mut g = babelfont::Glyph::new(glyph.name.as_str());
            g.production_name = glyph.production_name.clone();
            g.category = glyph.category.clone();
            g.codepoints = glyph.codepoints.clone();
            g.exported = glyph.exported;
            g.direction = glyph.direction;
            g.format_specific = clone_format_specific_for_compile(&glyph.format_specific);
            g.layers = glyph
                .layers
                .iter()
                .filter(|l| !l.is_background)
                .map(|layer| {
                    let mut l = babelfont::Layer::new(layer.width);
                    l.name = layer.name.clone();
                    l.id = layer.id.clone();
                    l.master = layer.master.clone();
                    l.anchors = layer.anchors.clone();
                    l.color = layer.color;
                    l.layer_index = layer.layer_index;
                    l.is_background = false;
                    l.location = layer.location.clone();
                    l.smart_component_location = layer.smart_component_location.clone();
                    if keep_anchors {
                        l.shapes = layer
                            .shapes
                            .iter()
                            .filter(|shape| matches!(shape, babelfont::Shape::Component(_)))
                            .cloned()
                            .collect();
                    }
                    l
                })
                .collect();
            g
        })
        .collect();

    let cached = shared.header.as_ref();
    let mut gpos_font = babelfont::Font::new();
    gpos_font.upm = cached.upm;
    gpos_font.version = cached.version;
    gpos_font.axes = cached.axes.clone();
    gpos_font.masters = pruned_masters;
    gpos_font.date = cached.date;
    gpos_font.first_kern_groups = first_kern_groups.into_iter().collect();
    gpos_font.second_kern_groups = second_kern_groups.into_iter().collect();
    gpos_font.features = (*features).clone();
    gpos_font.format_specific = clone_font_format_specific_for_compile(&cached.format_specific);
    gpos_font.source = cached.source.clone();
    gpos_font.cross_axis_mappings = cached.cross_axis_mappings.clone();
    gpos_font.variation_sequences = cached.variation_sequences.clone();
    gpos_font.glyphs = babelfont::GlyphList(glyphs_vec);

    sanitize_dangling_axis_references(&mut gpos_font);
    apply_glyphs_metadata_filters(&mut gpos_font, compilation_options.skip_features).ok()?;
    finalize_gpos_font(
        gpos_font,
        keep_anchors,
        &[],
        compilation_options,
        |_| Some(()),
    )
}

/// CW-190: Owned variant of `prepare_gpos_font` that strips shapes/GSUB features
/// and applies `kerning_overlay_entries` in place without cloning `gpos_font`.
pub(crate) fn prepare_gpos_font_owned(
    mut gpos_font: babelfont::Font,
    keep_anchors: bool,
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
    compilation_options: &CompilationOptions,
) -> Option<(babelfont::Font, CompilationOptions)> {
    if !can_compile_already_filtered(&gpos_font, compilation_options) {
        return None;
    }
    for glyph in gpos_font.glyphs.iter_mut() {
        for layer in glyph.layers.iter_mut() {
            if keep_anchors {
                layer
                    .shapes
                    .retain(|shape| matches!(shape, babelfont::Shape::Component(_)));
            } else {
                layer.shapes.clear();
            }
        }
    }
    finalize_gpos_font(
        gpos_font,
        keep_anchors,
        kerning_overlay_entries,
        compilation_options,
        |_| Some(()),
    )
}

pub(crate) fn run_gpos_fontc_and_splice(
    gpos_font: babelfont::Font,
    gpos_opts: CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    drop_gdef_if_missing: bool,
) -> Option<Vec<u8>> {
    // `can_compile_already_filtered` was verified above, and `splice_gpos_into_ttf`
    // discards `gpos_ttf`'s `head` table (copying `head` from `base_ttf` with
    // zeroed timestamps), so invoke `fontc::generate_font` directly without a
    // redundant `zero_head_timestamps` checksum pass or error-context formatting.
    let mut fontc_opts = fontc::Options::default();
    fontc_opts.skip_features = gpos_opts.skip_features;
    let source = BabelfontIrSource::new(gpos_font, gpos_opts);
    let gpos_ttf = fontc::generate_font(Box::new(source), fontc_opts).ok()?;
    fast_ttf_patch::splice_gpos_into_ttf(
        base_ttf,
        base_glyph_order,
        &gpos_ttf,
        drop_gdef_if_missing,
    )
}

pub(crate) fn prepare_anchor_gpos_font(
    base_filtered: &babelfont::Font,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
    compilation_options: &CompilationOptions,
) -> Option<(babelfont::Font, CompilationOptions)> {
    prepare_gpos_font(
        base_filtered,
        true,
        kerning_overlay_entries,
        compilation_options,
        |gpos_font| {
            for (target, overlay_layer) in overlay_layers {
                let (parsed_anchors, parsed_width, overlay_comps): (
                    Option<Vec<babelfont::Anchor>>,
                    Option<f32>,
                    Option<Vec<babelfont::Component>>,
                ) = match overlay_layer {
                    PreviewOverlayLayer::Typed(typed_layer) => (
                        Some(typed_layer.anchors.clone()),
                        Some(typed_layer.width),
                        Some(
                            typed_layer
                                .shapes
                                .iter()
                                .filter_map(|s| match s {
                                    babelfont::Shape::Component(c) => Some(c.clone()),
                                    _ => None,
                                })
                                .collect(),
                        ),
                    ),
                    PreviewOverlayLayer::Json(layer_json) => {
                        let anchors = match layer_json.get("anchors") {
                            Some(v) => Some(serde_json::from_value(v.clone()).ok()?),
                            None => None,
                        };
                        let width = layer_json
                            .get("width")
                            .and_then(|v| v.as_f64())
                            .map(|w| w as f32);
                        let comps = if let Some(shapes_val) = layer_json.get("shapes") {
                            let shapes: Vec<babelfont::Shape> =
                                serde_json::from_value(shapes_val.clone()).ok()?;
                            Some(
                                shapes
                                    .into_iter()
                                    .filter_map(|s| match s {
                                        babelfont::Shape::Component(c) => Some(c),
                                        _ => None,
                                    })
                                    .collect(),
                            )
                        } else {
                            None
                        };
                        (anchors, width, comps)
                    }
                };
                let Some(glyph) = gpos_font.glyphs.get_mut(&target.glyph_name) else {
                    return None;
                };
                let mut matched_layer = false;
                for layer in &mut glyph.layers {
                    if layer.id.as_deref() == Some(target.layer_id.as_str()) {
                        matched_layer = true;
                        if let Some(ref anchors) = parsed_anchors {
                            layer.anchors = anchors.clone();
                        }
                        if let Some(w) = parsed_width {
                            layer.width = w;
                        }
                        if let Some(ref ov_comps) = overlay_comps {
                            let mut existing_comps: Vec<&mut babelfont::Component> = layer
                                .shapes
                                .iter_mut()
                                .filter_map(|s| match s {
                                    babelfont::Shape::Component(c) => Some(c),
                                    _ => None,
                                })
                                .collect();
                            if ov_comps.len() != existing_comps.len()
                                || ov_comps
                                    .iter()
                                    .zip(existing_comps.iter())
                                    .any(|(ov, ex)| ov.reference != ex.reference)
                            {
                                return None;
                            }
                            for (ov, ex) in ov_comps.iter().zip(existing_comps.iter_mut()) {
                                ex.transform = ov.transform.clone();
                            }
                        }
                    }
                }
                if !matched_layer {
                    return None;
                }
            }
            Some(())
        },
    )
}

pub(crate) fn try_fast_patch_anchor_gpos(
    base_filtered: &babelfont::Font,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
    compilation_options: &CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
) -> Option<Vec<u8>> {
    if compilation_options.skip_features {
        return Some(base_ttf.to_vec());
    }
    let (gpos_font, gpos_opts) = prepare_anchor_gpos_font(
        base_filtered,
        overlay_layers,
        kerning_overlay_entries,
        compilation_options,
    )?;
    run_gpos_fontc_and_splice(gpos_font, gpos_opts, base_ttf, base_glyph_order, true)
}

pub(crate) fn prepare_kerning_gpos_font(
    base_filtered: &babelfont::Font,
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
    compilation_options: &CompilationOptions,
) -> Option<(babelfont::Font, CompilationOptions)> {
    if compilation_options.skip_kerning || compilation_options.skip_features {
        return None;
    }
    // `babelfont-rs`'s `fontir/glyphs.rs` skips all anchors and all non-default
    // master layers when `skip_outlines == true`. Keep `skip_outlines = false`
    // (with path contours stripped via `clone_font_without_paths`) whenever any
    // exported glyph defines anchors so `mark`, `mkmk`, `curs`, and
    // `GDEF.LigatureCaretList` remain 100% point-identical to full `fontc`
    // during live kerning drags/bursts (CM-1).
    prepare_gpos_font(
        base_filtered,
        font_has_exported_anchors(base_filtered),
        kerning_overlay_entries,
        compilation_options,
        |_| Some(()),
    )
}

pub(crate) fn try_fast_patch_kerning_gpos(
    base_filtered: &babelfont::Font,
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
    compilation_options: &CompilationOptions,
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
) -> Option<Vec<u8>> {
    let (gpos_font, gpos_opts) = prepare_kerning_gpos_font(
        base_filtered,
        kerning_overlay_entries,
        compilation_options,
    )?;
    run_gpos_fontc_and_splice(gpos_font, gpos_opts, base_ttf, base_glyph_order, false)
}


/// Compile cached font using the last primed layout closure subset.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn compile_cached_font_from_last_layout_closure(
    options: &JsValue,
) -> Result<js_sys::Uint8Array, JsValue> {
    let arc = compile_cached_font_from_last_layout_closure_arc(parse_compilation_options(options))?;
    Ok(js_sys::Uint8Array::from(arc.as_slice()))
}

/// Compile cached font using the last primed layout closure subset.
#[cfg(not(target_arch = "wasm32"))]
#[wasm_bindgen]
pub fn compile_cached_font_from_last_layout_closure(options: &JsValue) -> Result<Vec<u8>, JsValue> {
    compile_cached_font_from_last_layout_closure_with_options(parse_compilation_options(options))
}

#[cfg(any(test, not(target_arch = "wasm32")))]
pub(crate) fn compile_cached_font_from_last_layout_closure_with_options(
    compilation_options: CompilationOptions,
) -> Result<Vec<u8>, JsValue> {
    compile_cached_font_from_last_layout_closure_arc(compilation_options).map(Arc::unwrap_or_clone)
}

/// CW-9: Attempt a surgical committed `fast_ttf_patch` (outlines/widths,
/// kerning GPOS, and/or cmap) against `LAST_COMPILED_TTF_CACHE` when its
/// `pending_delta` is eligible and reconciled to `current_cache_epoch`.
/// Returns `Ok(Some(ttf_arc))` on fast-patch hit, or `Ok(None)` to fall back
/// cleanly to full `fontc::generate_font`.
pub(crate) fn try_committed_fast_ttf_patch(
    prepared_subset_key: &str,
    current_filter_epoch: u64,
    current_cache_epoch: u64,
    compilation_options: &CompilationOptions,
    closure_subset: &[String],
) -> Result<Option<Arc<Vec<u8>>>, JsValue> {
    if compilation_options.skip_outlines {
        return Ok(None);
    }
    let options_fp = options_compile_fingerprint(compilation_options);

    let Some(snap) = CompileSnapshot::load_active() else {
        return Ok(None);
    };
    let shared = snap.shared();

    // CW-05: Snapshot cached TTF metadata and drop `LAST_COMPILED_TTF_CACHE`
    // immediately before touching any other cache or compiling.
    let cached = {
        let guard_guard = WorkerCompileCache::lock(); let guard = &guard_guard.compiled_ttf;
        guard.as_ref().and_then(|entry| {
            let current_has_smart = shared_subset_has_smart_composites(
                shared,
                &entry.glyph_order,
                entry.committed_patch_state.as_ref(),
            );
            if entry.subset_key.as_str() != prepared_subset_key
                || !matches!(entry.overlay, CompiledTtfOverlayKind::Clean)
                || !compiled_ttf_entry_options_compatible(entry, options_fp, current_has_smart)
            {
                return None;
            }
            let state = entry.committed_patch_state.as_ref()?;
            let delta = state.pending_delta.as_ref()?;
            if delta.ineligible || delta.reconciled_epoch != current_cache_epoch {
                return None;
            }
            // CW-14: Never clear a kerning/anchor pending delta without splicing GPOS
            // when the cached TTF retains full GPOS (`skip_features=false` / `skip_kerning=false`),
            // as doing so would leave stale GPOS in the cached entry.
            let cached_has_features = (entry.options_compile_fp & (1 << 1)) == 0;
            let cached_has_kerning = cached_has_features && (entry.options_compile_fp & 1) == 0;
            if ((delta.anchors_changed || delta.gdef_changed)
                && cached_has_features
                && compilation_options.skip_features)
                || (delta.kerning_changed
                    && cached_has_kerning
                    && (compilation_options.skip_features || compilation_options.skip_kerning))
            {
                return None;
            }
            Some((
                Arc::clone(&entry.ttf_bytes),
                Arc::clone(&entry.glyph_order),
                Arc::clone(&entry.name_to_gid),
                delta.clone(),
            ))
        })
    };
    let Some((base_ttf, base_glyph_order, base_name_to_gid, delta)) = cached else {
        return Ok(None);
    };

    if counterpunch_core::inktrap::inktrap_config_from_format_specific(
        &shared.header.format_specific,
    )
    .is_some()
    {
        return Ok(None);
    }
    if !can_compile_already_filtered(shared.header.as_ref(), compilation_options) {
        return Ok(None);
    }

    let mut patched_ttf: Option<Vec<u8>> = None;
    let mut working_glyph_order: Arc<Vec<SmolStr>> = Arc::clone(&base_glyph_order);
    let mut did_append_gids = false;

    // 1. Outline / width splice (`glyf` / `loca` / `gvar` / `hmtx` / `HVAR`)
    //    and optional append-GID splice (`+ post` / `maxp`) for newly added off-subset components.
    if !delta.dirty_outline_glyphs.is_empty() || !delta.added_component_glyphs.is_empty() {
        let mut dirty_vec: Vec<SmolStr> = delta.dirty_outline_glyphs.iter().cloned().collect();
        for dep in &delta.added_component_glyphs {
            if !dirty_vec.contains(dep) {
                dirty_vec.push(dep.clone());
            }
        }
        if dirty_vec.len() > 48 {
            return Ok(None);
        }
        let var_suffix_bases = collect_var_suffix_base_names(&base_glyph_order);
        let mini_pair = match if delta.added_component_glyphs.is_empty() {
            with_fresh_subset_font_cache_for_publish_seq(
                prepared_subset_key,
                snap.publish_seq,
                |subset_font| {
                    collect_fast_patch_mini_font_from_source(
                        subset_font,
                        &dirty_vec,
                        compilation_options,
                        var_suffix_bases.as_ref(),
                        &[],
                        true,
                    )
                },
            )
        } else {
            None
        } {
            Some(Some(pair)) => Some(pair),
            Some(None) => None,
            None => {
                // Read retained source glyph names from `subset_header` (if warm)
                // and release the lock before building `mini_font` from `shared`.
                let source_names: Option<Vec<SmolStr>> = {
                    let cache = WorkerCompileCache::lock();
                    cache
                        .warm_subset_header(snap.header_revision)
                        .filter(|e| e.subset_key == prepared_subset_key)
                        .map(|e| e.retained_glyph_names.clone())
                };
                let seed_names: Option<Vec<&str>> = if let Some(ref names) = source_names {
                    let mut v: Vec<&str> = names.iter().map(SmolStr::as_str).collect();
                    for dep in &delta.added_component_glyphs {
                        v.push(dep.as_str());
                    }
                    Some(v)
                } else if compilation_options.dont_use_production_names {
                    let mut v: Vec<&str> =
                        base_glyph_order.iter().map(SmolStr::as_str).collect();
                    for dep in &delta.added_component_glyphs {
                        v.push(dep.as_str());
                    }
                    Some(v)
                } else {
                    None
                };
                if let Some(seeds) = seed_names {
                    let mut subset_glyphs: Vec<&babelfont::Glyph> = Vec::with_capacity(seeds.len());
                    let mut seen: HashSet<&str> = HashSet::with_capacity(seeds.len());
                    let mut stack: Vec<&str> = seeds;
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
                    collect_fast_patch_mini_font_from_glyphs(
                        shared.header.as_ref(),
                        subset_glyphs,
                        |name| shared.get_glyph(name),
                        &dirty_vec,
                        compilation_options,
                        var_suffix_bases.as_ref(),
                        &[],
                        true,
                    )
                } else {
                    None
                }
            }
        };

        let Some((mut mini_font, expanded_dirty_glyphs)) = mini_pair else {
            return Ok(None);
        };

        // Conservative compile-filter guard: bail out if any glyph in `mini_font`
        // has stroked paths (pen/stroke) or booleans/smart-composites.
        let has_stroked_path = mini_font.glyphs.iter().any(|g| {
            g.layers.iter().any(|l| {
                !l.is_background
                    && l.shapes.iter().any(|s| {
                        matches!(
                            s,
                            babelfont::Shape::Path(p)
                                if counterpunch_core::expand_strokes::path_has_stroke(p)
                        )
                    })
            })
        });
        if has_stroked_path {
            return Ok(None);
        }

        bake_automatic_sidebearing_offsets_in_font(&mut mini_font, &HashSet::new());

        let input_slice = patched_ttf.as_deref().unwrap_or(base_ttf.as_slice());
        let Some((spliced, extended_order)) = compile_and_splice_or_append_mini_font(
            mini_font,
            &expanded_dirty_glyphs,
            &delta.added_component_glyphs,
            compilation_options,
            input_slice,
            &base_glyph_order,
            Some(&base_name_to_gid),
        ) else {
            return Ok(None);
        };
        if !extended_order.is_empty() {
            working_glyph_order = Arc::new(extended_order);
            did_append_gids = true;
        }
        patched_ttf = Some(spliced);
    }

    // 2. Kerning / anchor / GDEF category splice.
    let need_gpos_splice = !compilation_options.skip_features
        && ((delta.kerning_changed && !compilation_options.skip_kerning)
            || delta.anchors_changed
            || delta.gdef_changed);
    if need_gpos_splice {
        let prepared = match build_gpos_only_font_from_header_cache(
            &snap,
            prepared_subset_key,
            delta.anchors_changed,
            compilation_options,
        ) {
            Some(pair) => Some(pair),
            None => {
                let (owned, _, gpos_shared, _) = take_or_build_filtered_base_font_owned(
                    prepared_subset_key,
                    current_filter_epoch,
                    current_cache_epoch,
                    compilation_options,
                    closure_subset,
                )?;
                if gpos_shared.as_ref().map(|s| s.publish_seq) != Some(snap.publish_seq) {
                    return Ok(None);
                }
                let keep_anchors = delta.anchors_changed || font_has_exported_anchors(&owned);
                prepare_gpos_font_owned(owned, keep_anchors, &[], compilation_options)
            }
        };
        let Some((gpos_font, gpos_opts)) = prepared else {
            return Ok(None);
        };
        let input_slice = patched_ttf.as_deref().unwrap_or(base_ttf.as_slice());
        let drop_gdef_if_missing = delta.gdef_changed || delta.anchors_changed;
        let Some(spliced) = run_gpos_fontc_and_splice(
            gpos_font,
            gpos_opts,
            input_slice,
            &working_glyph_order,
            drop_gdef_if_missing,
        ) else {
            return Ok(None);
        };
        patched_ttf = Some(spliced);
    }

    // 3. Codepoints-only cmap splice.
    if delta.codepoints_changed {
        let mut prod_name_to_source: Option<HashMap<&str, &babelfont::Glyph>> = None;
        let mut mappings: Vec<(u32, u16)> = Vec::new();
        for (gid, post_name) in working_glyph_order.iter().enumerate() {
            let pname = post_name.as_str();
            if pname == ".notdef" || pname.contains(".VAR.") {
                continue;
            }
            let glyph = if let Some(g) = shared.get_glyph(pname) {
                g
            } else {
                let map = prod_name_to_source.get_or_insert_with(|| {
                    let mut m = HashMap::with_capacity(
                        closure_subset.len() + delta.added_component_glyphs.len(),
                    );
                    for src_name in closure_subset
                        .iter()
                        .map(String::as_str)
                        .chain(delta.added_component_glyphs.iter().map(SmolStr::as_str))
                    {
                        if let Some(g) = shared.get_glyph(src_name) {
                            if let Some(ref pn) = g.production_name {
                                m.insert(pn.as_str(), g);
                            }
                        }
                    }
                    m
                });
                let Some(&g) = map.get(pname) else {
                    return Ok(None);
                };
                g
            };
            if !glyph.exported {
                return Ok(None);
            }
            for &cp in &glyph.codepoints {
                mappings.push((cp, gid as u16));
            }
        }
        let input_slice = patched_ttf.as_deref().unwrap_or(base_ttf.as_slice());
        let Ok(spliced) = fast_ttf_patch::splice_cmap_into_ttf(input_slice, &mappings) else {
            return Ok(None);
        };
        patched_ttf = Some(spliced);
    }

    let result_arc = match patched_ttf {
        Some(bytes) => Arc::new(bytes),
        None => Arc::clone(&base_ttf),
    };
    // CW-13(A): Update `LAST_COMPILED_TTF_CACHE` in place instead of calling
    // `store_last_compiled_ttf_with_overlay_arc` (avoids re-parsing
    // `extract_ttf_glyph_order`, rebuilding `name_to_gid`, and re-hashing
    // every glyph in the subset).
    // Merge ONLY the spliced aspects into each existing `state.glyph_signatures[name]`
    // entry so unspliced concurrent edits (e.g. an outline edit on a glyph that was
    // only in `dirty_meta_glyphs`, Sibling A) are never silently marked clean.
    let mut updated_sigs: Vec<(SmolStr, CachedGlyphPatchSignature, bool)> =
        Vec::with_capacity(delta.dirty_outline_glyphs.len() + delta.dirty_meta_glyphs.len());
    for name in delta.dirty_outline_glyphs.iter() {
        if let Some(g) = shared.get_glyph(name.as_str()) {
            updated_sigs.push((name.clone(), compute_glyph_patch_signature(g), true));
        }
    }
    for name in delta
        .dirty_meta_glyphs
        .iter()
        .filter(|n| !delta.dirty_outline_glyphs.contains(*n))
    {
        if let Some(g) = shared.get_glyph(name.as_str()) {
            updated_sigs.push((name.clone(), compute_glyph_patch_signature(g), false));
        }
    }
    let mut appended_sigs: Vec<(SmolStr, CachedGlyphPatchSignature)> =
        Vec::with_capacity(delta.added_component_glyphs.len());
    for name in &delta.added_component_glyphs {
        if let Some(g) = shared.get_glyph(name.as_str()) {
            appended_sigs.push((name.clone(), compute_glyph_patch_signature(g)));
        }
    }
    let extended_name_to_gid = if did_append_gids {
        Some(Arc::new(build_glyph_name_to_gid_map(&working_glyph_order)))
    } else {
        None
    };
    let new_ttf_hash = if !Arc::ptr_eq(&result_arc, &base_ttf) {
        Some(fnv1a_32_bytes(result_arc.as_slice()))
    } else {
        None
    };
    let (updated_in_place, stale_publish) = {
        let mut cache = WorkerCompileCache::lock();
        let stale_publish = snap.publish_seq != 0
            && cache.active_publish_seq != 0
            && snap.publish_seq < cache.active_publish_seq;
        let updated = if stale_publish {
            false
        } else if let Some(ref mut entry) = cache.compiled_ttf {
            let current_has_smart = shared_subset_has_smart_composites(
                shared,
                &working_glyph_order,
                entry.committed_patch_state.as_ref(),
            );
            if entry.subset_key.as_str() == prepared_subset_key
                && compiled_ttf_entry_options_compatible(entry, options_fp, current_has_smart)
                && matches!(entry.overlay, CompiledTtfOverlayKind::Clean)
                && entry.committed_patch_state.is_some()
            {
                entry.ttf_bytes = Arc::clone(&result_arc);
                if let Some(h) = new_ttf_hash {
                    entry.ttf_hash = h;
                }
                entry.base_font_cache_epoch = current_cache_epoch;
                if snap.publish_seq != 0 {
                    entry.publish_seq = snap.publish_seq;
                }
                entry.header_revision = snap.header_revision;
                if let Some(new_map) = extended_name_to_gid {
                    entry.glyph_order = Arc::clone(&working_glyph_order);
                    entry.name_to_gid = new_map;
                }
                if let Some(ref mut state) = entry.committed_patch_state {
                    for (name, fresh) in appended_sigs {
                        state.glyph_signatures.insert(name, fresh);
                    }
                    for (name, fresh, is_outline_dirty) in updated_sigs {
                        if let Some(existing) = state.glyph_signatures.get_mut(&name) {
                            if is_outline_dirty {
                                existing.exported = fresh.exported;
                                existing.category = fresh.category;
                                existing.production_name = fresh.production_name;
                                existing.metric_left = fresh.metric_left;
                                existing.component_refs = fresh.component_refs;
                                existing.has_component_axes = fresh.has_component_axes;
                                existing.has_smart_component_axes = fresh.has_smart_component_axes;
                                existing.has_fip001_or_smart = fresh.has_fip001_or_smart;
                                existing.has_feature_variation = fresh.has_feature_variation;
                                existing.has_multi_var_rulesets = fresh.has_multi_var_rulesets;
                                existing.has_compile_filter_attrs = fresh.has_compile_filter_attrs;
                                existing.layer_structure_fp = fresh.layer_structure_fp;
                                existing.outline_width_fp = fresh.outline_width_fp;
                                if need_gpos_splice {
                                    existing.anchors_fp = fresh.anchors_fp;
                                }
                                if delta.codepoints_changed {
                                    existing.codepoints = fresh.codepoints;
                                }
                            } else {
                                if need_gpos_splice {
                                    existing.anchors_fp = fresh.anchors_fp;
                                    existing.category = fresh.category;
                                } else if delta.gdef_changed && compilation_options.skip_features {
                                    existing.category = fresh.category;
                                }
                                if delta.codepoints_changed {
                                    existing.codepoints = fresh.codepoints;
                                }
                            }
                        }
                    }
                    state.pending_delta = None;
                }
                true
            } else {
                false
            }
        } else {
            false
        };
        (updated, stale_publish)
    };
    if !updated_in_place && !stale_publish {
        store_last_compiled_ttf_with_overlay_arc(
            prepared_subset_key,
            current_cache_epoch,
            compilation_options,
            Arc::clone(&result_arc),
            CompiledTtfOverlayKind::Clean,
            None,
            (snap.publish_seq != 0).then_some(snap.publish_seq),
        );
    }
    #[cfg(test)]
    LAST_COMMITTED_COMPILE_USED_FAST_PATCH.store(true, Ordering::Relaxed);
    perf_mark(&format!(
        "{}:compile_cached_font_from_last_layout_closure.committed_fast_patch.hit{}",
        PERF_PREFIX,
        current_perf_trace_suffix()
    ));
    Ok(Some(result_arc))
}

pub(crate) fn compile_cached_font_from_last_layout_closure_arc(
    compilation_options: CompilationOptions,
) -> Result<Arc<Vec<u8>>, JsValue> {
    let _compile_span = PerfSpan::start("compile_cached_font_from_last_layout_closure.total");
    #[cfg(test)]
    LAST_COMMITTED_COMPILE_USED_FAST_PATCH.store(false, Ordering::Relaxed);

    let _closure_fetch_span =
        PerfSpan::start("compile_cached_font_from_last_layout_closure.fetch_last_closure");
    let cache_key = WorkerCompileCache::lock().layout_closure.last_key.clone()
        .ok_or_else(|| {
            JsValue::from_str("No primed layout closure. Call prime_layout_closure_cache() first.")
        })?;
    drop(_closure_fetch_span);

    let _subset_fetch_span =
        PerfSpan::start("compile_cached_font_from_last_layout_closure.fetch_closure_subset");
    let (closure_subset, prepared_subset_key) =
        load_primed_closure_subset(&cache_key, "Primed layout closure key not found in cache.")?;
    drop(_subset_fetch_span);

    // Preview overlay layers are already physical (`Layer.toCompileJSON`).
    // Remaining logical automatic `=+/-=` layers are baked only into this local
    // clone — never into Y_DOC / CANONICAL_JSON_CACHE / SUBSET_JSON_CACHE.
    // `apply_yjs_update` clears the overlay; bake is what keeps post-commit RSB
    // correct without relying on overlay retention.
    let current_filter_epoch = FILTER_EPOCH.load(Ordering::Relaxed);
    let current_cache_epoch = FONT_CACHE_EPOCH.load(Ordering::Relaxed);
    let (overlay_layers, overlay_is_compile_filter) =
        snapshot_closure_overlay_layers(current_cache_epoch, &closure_subset);

    // CW-301: Clean steady-state compiles (no overlay layers, no preview kerning
    // overlay, full outlines) can return cached `LAST_COMPILED_TTF_CACHE` directly
    // when `subset_key`, `base_font_cache_epoch`, `Clean` overlay kind, and
    // `options_compile_fp` all match (e.g. after off-subset edits/glyph-adds
    // reconciled by `reconcile_off_subset_compiled_caches`).
    if overlay_layers.is_empty()
        && !compilation_options.skip_outlines
        && lock_unpoisoned(&PREVIEW_KERNING_OVERLAY).is_none()
    {
        let options_fp = options_compile_fingerprint(&compilation_options);
        let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
        let cached_ttf = {
            let guard_guard = WorkerCompileCache::lock(); let guard = &guard_guard.compiled_ttf;
            guard.as_ref().and_then(|entry| {
                let has_pending_delta = entry
                    .committed_patch_state
                    .as_ref()
                    .is_some_and(|s| s.pending_delta.is_some());
                let current_has_smart = shared_guard.as_deref().map_or(true, |shared| {
                    shared_subset_has_smart_composites(
                        shared,
                        &entry.glyph_order,
                        entry.committed_patch_state.as_ref(),
                    )
                });
                if entry.subset_key.as_str() == prepared_subset_key.as_ref()
                    && entry.base_font_cache_epoch == current_cache_epoch
                    && !has_pending_delta
                    && matches!(entry.overlay, CompiledTtfOverlayKind::Clean)
                    && compiled_ttf_entry_options_compatible(entry, options_fp, current_has_smart)
                {
                    Some(Arc::clone(&entry.ttf_bytes))
                } else {
                    None
                }
            })
        };
        if let Some(ttf_arc) = cached_ttf {
            perf_mark(&format!(
                "{}:compile_cached_font_from_last_layout_closure.ttf_cache.hit{}",
                PERF_PREFIX,
                current_perf_trace_suffix()
            ));
            return Ok(ttf_arc);
        }

        // CW-9: Surgical committed `fast_ttf_patch` for eligible outline/width,
        // kerning-only, and codepoints-only edits, falling back seamlessly to
        // full `fontc::generate_font` on any cache miss, filter, or splice error.
        if !overlay_is_compile_filter {
            if let Some(patched_arc) = try_committed_fast_ttf_patch(
                &prepared_subset_key,
                current_filter_epoch,
                current_cache_epoch,
                &compilation_options,
                &closure_subset,
            )? {
                return Ok(patched_arc);
            }
        }
    }

    let mut overlay_dirty_glyphs_for_cache: Option<Vec<SmolStr>> = None;
    let mut compiled_shared_for_cache: Option<Arc<counterpunch_core::doc_store::SharedUnifiedFont>> =
        None;
    let expected_publish_seq_for_cache: Option<u64>;
    let mut overlay_mutates_anchors = false;
    let mut overlay_touches_feature_variation = false;
    let _filter_cache_span =
        PerfSpan::start("compile_cached_font_from_last_layout_closure.filter_cache");
    let filtered_font = if !overlay_layers.is_empty() {
        let active_seq = WorkerCompileCache::lock().active_publish_seq;
        expected_publish_seq_for_cache = (active_seq != 0).then_some(active_seq);
        // Authoritative/committed compiles (e.g. linked compile-filter
        // drawing updates) MUST NEVER splice via `fast_ttf_patch` — direct TTF
        // splicing is strictly live-preview only (`compile_preview_*`).
        let (skip_layers, anchors_changed, touches_variation) = inspect_overlay_layers(
            &prepared_subset_key,
            current_filter_epoch,
            current_cache_epoch,
            &overlay_layers,
            false,
        );
        overlay_mutates_anchors = anchors_changed;
        overlay_touches_feature_variation = touches_variation;
        let dirty_glyph_names = collect_overlay_dirty_glyphs(&overlay_layers);
        let filtered_preview = build_filtered_overlay_fallback(
            &prepared_subset_key,
            current_filter_epoch,
            current_cache_epoch,
            &compilation_options,
            &closure_subset,
            &overlay_layers,
            &skip_layers,
            None,
        )?;
        overlay_dirty_glyphs_for_cache = Some(dirty_glyph_names);
        filtered_preview
    } else {
        // Check FILTERED_FONT_CACHE BEFORE fetching/cloning SUBSET_FONT_CACHE
        // so steady-state visual commits never waste a full subset Font clone.
        // CW-113: In unified mode, take/build owned without holding a 3rd copy in FILTERED_FONT_CACHE.
        let (filtered_owned, was_hit, compiled_shared, expected_publish_seq) =
            take_or_build_filtered_base_font_owned(
                &prepared_subset_key,
                current_filter_epoch,
                current_cache_epoch,
                &compilation_options,
                &closure_subset,
            )?;
        compiled_shared_for_cache = compiled_shared;
        expected_publish_seq_for_cache = expected_publish_seq;
        perf_mark(&format!(
            "{}:compile_cached_font_from_last_layout_closure.filter_cache.{}{}",
            PERF_PREFIX,
            if was_hit { "hit" } else { "miss" },
            current_perf_trace_suffix()
        ));
        filtered_owned
    };
    drop(_filter_cache_span);

    let _ir_compile_span =
        PerfSpan::start("compile_cached_font_from_last_layout_closure.ir_compile");

    // Authoritative post-commit compiles (`overlay_layers.is_empty()`) ALWAYS
    // run full `fontc::generate_font` — direct TTF splicing (`fast_ttf_patch`)
    // is strictly limited to live-editing preview overlays.
    clear_unified_pre_compile_caches(overlay_layers.is_empty());
    let compiled_font = compile_filtered_with_feature_debug_context(
        filtered_font,
        &compilation_options,
        "compile_cached_font_from_last_layout_closure",
    )?;
    // CW-172: Move `compiled_font` directly into `Arc` and store via `*_arc` so
    // `LAST_COMPILED_TTF_CACHE` never duplicates the compiled TTF bytes via `to_vec()`.
    let compiled_arc = Arc::new(compiled_font);
    if overlay_layers.is_empty() {
        store_last_compiled_ttf_with_overlay_arc(
            &prepared_subset_key,
            current_cache_epoch,
            &compilation_options,
            Arc::clone(&compiled_arc),
            CompiledTtfOverlayKind::Clean,
            compiled_shared_for_cache.as_deref(),
            expected_publish_seq_for_cache,
        );
    } else if overlay_is_compile_filter && !overlay_touches_feature_variation {
        let overlay_hash = hash_overlay_layers_iter(overlay_layers.iter().map(|(t, v)| (t, v)));
        let dirty_glyphs = overlay_dirty_glyphs_for_cache.unwrap_or_default();
        let anchor_dirty_glyphs = if overlay_mutates_anchors {
            dirty_glyphs.clone()
        } else {
            Vec::new()
        };
        store_last_compiled_ttf_with_overlay_arc(
            &prepared_subset_key,
            current_cache_epoch,
            &compilation_options,
            Arc::clone(&compiled_arc),
            CompiledTtfOverlayKind::CompileFilter {
                overlay_hash,
                dirty_glyphs,
                anchor_dirty_glyphs,
            },
            None,
            expected_publish_seq_for_cache,
        );
    } else if !overlay_mutates_anchors && !overlay_touches_feature_variation {
        if let Some(dirty_glyphs) = overlay_dirty_glyphs_for_cache {
            store_preview_compiled_ttf_if_needed_arc(
                &prepared_subset_key,
                current_cache_epoch,
                &compilation_options,
                Arc::clone(&compiled_arc),
                CompiledTtfOverlayKind::PreviewOutlines { dirty_glyphs },
            );
        }
    }
    drop(_ir_compile_span);

    Ok(compiled_arc)
}

/// Configure the maximum total size of the dedicated debug compiled-font bytes
/// cache. The caller should pass one eighth of the app memory budget.
#[wasm_bindgen]
pub fn set_debug_font_cache_max_bytes(max_bytes: u32) {
    lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE).set_max_bytes(max_bytes as usize);
}

pub(crate) const MAX_DEBUG_SETTINGS_TO_FONT_HASH_ENTRIES: usize = 256;

/// CW-05: non-nested debug cache lookup (drop settings lock before bytes lock).
/// CW-9: prune stale settings keys whose font bytes were evicted.
pub(crate) fn lookup_debug_cached_font_hash(settings_key: &str) -> Option<String> {
    let font_hash = lock_unpoisoned(&DEBUG_SETTINGS_TO_FONT_HASH_CACHE)
        .get(settings_key)
        .cloned()?;
    if lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE).touch_if_present(&font_hash) {
        Some(font_hash)
    } else {
        let mut settings_cache = lock_unpoisoned(&DEBUG_SETTINGS_TO_FONT_HASH_CACHE);
        if settings_cache.get(settings_key).map(String::as_str) == Some(font_hash.as_str()) {
            settings_cache.remove(settings_key);
        }
        None
    }
}

/// CW-05: non-nested debug cache insert (drop bytes lock before settings lock).
/// CW-9: bound `DEBUG_SETTINGS_TO_FONT_HASH_CACHE` at 256 entries by pruning
/// evicted hashes first, or clearing if still over cap.
pub(crate) fn store_debug_cached_font(settings_key: Option<String>, compiled_font: Vec<u8>) -> String {
    let font_hash = stable_hash_bytes(&compiled_font);
    lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE).insert(font_hash.clone(), compiled_font);
    if let Some(key) = settings_key {
        let over_cap = {
            let mut settings_cache = lock_unpoisoned(&DEBUG_SETTINGS_TO_FONT_HASH_CACHE);
            settings_cache.insert(key.clone(), font_hash.clone());
            settings_cache.len() > MAX_DEBUG_SETTINGS_TO_FONT_HASH_ENTRIES
        };
        if over_cap {
            let live_hashes: HashSet<String> = lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE)
                .entries
                .keys()
                .cloned()
                .collect();
            let mut settings_cache = lock_unpoisoned(&DEBUG_SETTINGS_TO_FONT_HASH_CACHE);
            settings_cache.retain(|_, hash| live_hashes.contains(hash));
            if settings_cache.len() > MAX_DEBUG_SETTINGS_TO_FONT_HASH_ENTRIES {
                settings_cache.clear();
                settings_cache.insert(key, font_hash.clone());
            }
        }
    }
    font_hash
}

/// Compile the committed-state debug cached font using the last primed debug
/// layout closure subset. Returns a stable hash key for retrieving the cached
/// font bytes via get_debug_cached_font_bytes().
#[wasm_bindgen]
pub fn compile_debug_cached_font_from_last_layout_closure(
    options: &JsValue,
) -> Result<String, JsValue> {
    let _compile_span = PerfSpan::start("compile_debug_cached_font_from_last_layout_closure.total");

    let cache_key = WorkerCompileCache::lock().layout_closure.last_debug_key.clone()
        .ok_or_else(|| {
            JsValue::from_str(
                "No primed debug layout closure. Call prime_debug_layout_closure_cache() first.",
            )
        })?;

    let (closure_subset, prepared_subset_key) = load_primed_closure_subset(
        &cache_key,
        "Primed debug layout closure key not found in cache.",
    )?;
    let compilation_options = parse_compilation_options(options);

    let committed_font_fingerprint = get_committed_font_fingerprint()?;
    let settings_key = make_debug_compile_settings_key(
        &committed_font_fingerprint,
        &prepared_subset_key,
        &compilation_options,
    );

    if let Some(font_hash) = lookup_debug_cached_font_hash(&settings_key) {
        return Ok(font_hash);
    }

    let current_filter_epoch = FILTER_EPOCH.load(Ordering::Relaxed);
    let current_base_epoch = FONT_CACHE_EPOCH.load(Ordering::Relaxed);
    // CW-121(b): Match CW-113 in debug compile to avoid a 3rd simultaneous subset Font copy.
    let (filtered_owned, _, _, _) = take_or_build_filtered_base_font_owned(
        &prepared_subset_key,
        current_filter_epoch,
        current_base_epoch,
        &compilation_options,
        &closure_subset,
    )?;
    // CW-214: In unified mode, drop cached TTF, parsed FEA AST, and transient
    // outline caches before debug `fontc::generate_font` so they never overlap
    // in WASM linear memory (preserving `DEBUG_FONT_BYTES_CACHE`).
    if crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        WorkerCompileCache::lock().compiled_ttf = None;
        lock_unpoisoned(&RECENT_SUBSET_PARSED_FEA).clear();
        glyph_outlines::clear_transient_outline_caches_for_compile();
    }
    let compiled_font = compile_filtered_with_feature_debug_context(
        filtered_owned,
        &compilation_options,
        "compile_debug_cached_font_from_last_layout_closure",
    )?;
    Ok(store_debug_cached_font(Some(settings_key), compiled_font))
}

fn get_debug_cached_font_bytes_arc(font_hash: &str) -> Result<Arc<Vec<u8>>, JsValue> {
    lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE)
        .get_arc(font_hash)
        .ok_or_else(|| {
            JsValue::from_str(&format!(
                "Debug cached font bytes not found for hash {}",
                font_hash
            ))
        })
}

/// Retrieve compiled font bytes from the dedicated debug bytes cache.
#[wasm_bindgen]
pub fn get_debug_cached_font_bytes(font_hash: &str) -> Result<Vec<u8>, JsValue> {
    get_debug_cached_font_bytes_arc(font_hash).map(|bytes| (*bytes).clone())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BinaryFontInspectionRequest {
    #[serde(default)]
    font_index: u32,
    paths: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BinaryFontChildrenRequest {
    #[serde(default)]
    font_index: u32,
    path: String,
    #[serde(default)]
    limit: usize,
}

fn parse_debug_font_request<T: serde::de::DeserializeOwned>(
    request_json: &str,
    label: &str,
) -> Result<T, JsValue> {
    if request_json.len() > MAX_REQUEST_BYTES {
        return Err(JsValue::from_str(&format!("{label} is too large")));
    }
    serde_json::from_str(request_json)
        .map_err(|error| JsValue::from_str(&format!("invalid {label}: {error}")))
}

/// Inspect a previously compiled debug font by stable hash and return compact
/// deterministic JSON values in the same order as the requested paths.
#[wasm_bindgen]
pub fn inspect_debug_cached_font(font_hash: &str, request_json: &str) -> Result<String, JsValue> {
    let request: BinaryFontInspectionRequest =
        parse_debug_font_request(request_json, "binary font inspection request")?;
    if request.paths.len() > MAX_QUERY_COUNT {
        return Err(JsValue::from_str("inspection query limit exceeded"));
    }

    let paths = request
        .paths
        .iter()
        .map(|path| font_introspection::parse_path(path))
        .collect::<Result<Vec<_>, _>>()
        .map_err(err_to_js)?;
    let bytes = get_debug_cached_font_bytes_arc(font_hash)?;
    font_introspection::inspect_font_bytes_json(&bytes, request.font_index, &paths)
        .map_err(err_to_js)
}

/// List the immediate children beneath a supported binary-font collection path.
#[wasm_bindgen]
pub fn list_debug_cached_font_children(
    font_hash: &str,
    request_json: &str,
) -> Result<String, JsValue> {
    let request: BinaryFontChildrenRequest =
        parse_debug_font_request(request_json, "binary font child-list request")?;
    let limit = if request.limit == 0 {
        MAX_LIST_SIZE
    } else {
        request.limit.min(MAX_LIST_SIZE)
    };

    let bytes = get_debug_cached_font_bytes_arc(font_hash)?;
    font_introspection::list_font_children_json(&bytes, request.font_index, &request.path, limit)
        .map_err(err_to_js)
}

/// Compile the current cached font, store its bytes in the debug cache, and
/// return only the stable hash used to retrieve those bytes later.
#[wasm_bindgen]
pub fn compile_cached_font_to_debug_hash(options: &JsValue) -> Result<String, JsValue> {
    let apply_preview = get_option(options, "apply_preview_overlay", false);
    let settings_key = if !apply_preview {
        let subset_key = match extract_subset_glyphs_option(options) {
            Some(subset_glyphs) => canonical_subset_key(subset_glyphs),
            None => "__full__".to_string(),
        };
        let compilation_options = parse_compilation_options(options);
        let committed_font_fingerprint = get_committed_font_fingerprint()?;
        let key = make_debug_compile_settings_key(
            &committed_font_fingerprint,
            &subset_key,
            &compilation_options,
        );
        if let Some(font_hash) = lookup_debug_cached_font_hash(&key) {
            return Ok(font_hash);
        }
        Some(key)
    } else {
        None
    };

    let compiled_font = compile_cached_font(options)?;
    Ok(store_debug_cached_font(settings_key, compiled_font))
}

/// Compile the cached font to TTF
///
/// This is a convenience function that compiles the currently cached font
/// without needing to pass the JSON again.
///
/// # Arguments
/// * `options` - Compilation options (same as compile_babelfont)
///
/// # Returns
/// * `Vec<u8>` - Compiled TTF font bytes
#[wasm_bindgen]
pub fn compile_cached_font(options: &JsValue) -> Result<Vec<u8>, JsValue> {
    let apply_preview = get_option(options, "apply_preview_overlay", false);
    let subset_glyphs = extract_subset_glyphs_option(options);
    let compilation_options = parse_compilation_options(options);
    compile_cached_font_inner(compilation_options, apply_preview, subset_glyphs)
}

pub(crate) fn compile_cached_font_inner(
    compilation_options: CompilationOptions,
    apply_preview: bool,
    subset_glyphs: Option<Vec<String>>,
) -> Result<Vec<u8>, JsValue> {
    let _compile_span = PerfSpan::start("compile_cached_font.total");

    let _cache_read_span = PerfSpan::start("compile_cached_font.cache_read");
    let current_base_epoch = FONT_CACHE_EPOCH.load(Ordering::Relaxed);
    let (overlay_layers, kerning_overlay_entries) = if apply_preview {
        (
            snapshot_active_preview_layer_overrides(current_base_epoch),
            snapshot_active_preview_kerning_entries(current_base_epoch),
        )
    } else {
        (Vec::new(), Vec::new())
    };
    let (mut font_clone, subset_source_header) = match subset_glyphs.as_deref() {
        Some(subset) if !subset.is_empty() => {
            let shared_snapshot = if lock_unpoisoned(&FONT_CACHE).is_none() {
                crate::model_bridge::SHARED_ACTIVE_FONT.load_full()
            } else {
                None
            };
            if overlay_layers.is_empty() {
                let (f, h) =
                    subset_source_font_with_header(subset, true, shared_snapshot.as_deref())?;
                (f, Some(h))
            } else {
                let mut source_subset: Vec<String> = subset.to_vec();
                let mut seen: HashSet<String> = subset.iter().cloned().collect();
                for (target, overlay_layer) in &overlay_layers {
                    if seen.insert(target.glyph_name.clone()) {
                        source_subset.push(target.glyph_name.clone());
                    }
                    let mut refs = Vec::new();
                    overlay_layer.collect_component_refs(&mut refs);
                    for reference in refs {
                        let ref_str = reference.to_string();
                        if seen.insert(ref_str.clone()) {
                            source_subset.push(ref_str);
                        }
                    }
                }
                let (f, h) =
                    subset_source_font_with_header(&source_subset, true, shared_snapshot.as_deref())?;
                (f, Some(h))
            }
        }
        _ => {
            // CW-44 / CW-121(c) / CW-204 / CW-257: Before full-font export, drop transient
            // caches (preserving preview overlays) and materialize compile-only fields
            // directly from `SHARED_ACTIVE_FONT` when available.
            clear_derived_font_caches(false);
            lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE).clear();
            let full_font = match materialize_for_compile_from_shared() {
                Some(f) => f,
                None => get_or_rebuild_font_cache_owned()?,
            };
            (full_font, None)
        }
    };
    // Always bake logical automatic `=+/-=` sidebearing offsets into the
    // compile-facing clone (even when no preview overlay is applied) so
    // exported TTFs and assistant analysis match the editing canvas.
    font_clone = prepare_compile_facing_font(font_clone, &overlay_layers)?;
    if !kerning_overlay_entries.is_empty() {
        apply_kerning_overlay_entries_to_font(&mut font_clone, &kerning_overlay_entries);
    }
    // Strip background layers and dangling axis references before subsetting;
    // `apply_filter_pipeline_owned` below runs the single-pass filter pipeline.
    remove_background_layers_for_generation(&mut font_clone);
    sanitize_dangling_axis_references(&mut font_clone);
    drop(_cache_read_span);

    // Handle subset_glyphs option if present
    let _subset_span = PerfSpan::start("compile_cached_font.extract_subset_options");
    let mut subset_applied = false;
    if let Some(subset_glyphs) = subset_glyphs {
        let _retain_span = PerfSpan::start("compile_cached_font.retain_glyphs");
        // CW-102: Expand strokes BEFORE RetainGlyphs so kept composites referencing
        // dropped stroked components decompose cleanly in component-local space.
        counterpunch_core::expand_strokes::ExpandStrokes::new(Vec::new())
            .apply(&mut font_clone)
            .map_err(|e| JsValue::from_str(&format!("ExpandStrokes failed: {:?}", e)))?;
        if let Some(source_header) = subset_source_header.as_deref() {
            subset_font_using_source_features(
                &mut font_clone,
                &source_header.features,
                &subset_glyphs,
                compilation_options.drop_incompatible_paths,
                false,
            )?;
        } else {
            subset_font_using_cached_fea(&mut font_clone, &subset_glyphs)?;
        }
        subset_applied = true;
        drop(_retain_span);
    }
    drop(subset_source_header);
    if !subset_applied {
        // Sparse hydration keeps full feature classes while only loading the
        // working glyph set. RetainGlyphs parses that FEA against font.glyphs
        // and otherwise fails with "neither a known glyph" for names such as
        // alef-ar.fina. Stub the catalog universe first; the compile retain
        // pass drops those unexported stubs and prunes the feature source.
        prepare_font_for_layout_subset_from_caches(&mut font_clone);
    }
    drop(_subset_span);

    // CW-37: Run `prepare_features_for_compile` + `apply_filter_pipeline_owned` once,
    // then invoke `fontc::generate_font` directly whenever no rare post-compile table
    // is needed, avoiding the duplicate 8-filter + double FEA AST parse in
    // `BabelfontIrSource::compile`.
    prepare_features_for_compile(&mut font_clone, &compilation_options);
    let filtered = apply_filter_pipeline_owned(font_clone, &compilation_options, false)?;

    // CW-136 / CW-180: In unified mode, drop cached TTF, parsed FEA AST, and
    // subset/filtered caches before `fontc::generate_font` on subsetted
    // `compile_cached_font_inner` too.
    if subset_applied
        && crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed)
    {
        clear_unified_pre_compile_caches(false);
        WorkerCompileCache::lock().filtered_font = None;
        WorkerCompileCache::lock().subset_font = None;
        /* subset_font_built_at_epoch cleared with subset_font */
    }

    let _ir_compile_span = PerfSpan::start("compile_cached_font.ir_compile");
    let result = if can_compile_already_filtered(&filtered, &compilation_options) {
        let mut fontc_opts = fontc::Options::default();
        fontc_opts.skip_features = compilation_options.skip_features;
        let source = BabelfontIrSource::new(filtered, compilation_options.clone());
        fontc::generate_font(Box::new(source), fontc_opts).map_err(convert_fontc_error)
    } else {
        // Rare post-compile tables (avar2, cmap14, symbol_cmap, VARC smart composites):
        // delegate to BabelfontIrSource::compile.
        BabelfontIrSource::compile(filtered, compilation_options.clone())
    };
    let compiled_font = finalize_cached_compile_result(
        result,
        &compilation_options,
        "compile_cached_font",
        false,
    )?;
    drop(_ir_compile_span);

    Ok(compiled_font)
}
