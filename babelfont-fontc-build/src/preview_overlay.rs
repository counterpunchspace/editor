//! Transient live-drag preview overlays (outline, anchor, and kerning) and
//! preview-specific subset/TTF compile helpers.

use super::*;

pub(crate) static PREVIEW_OVERLAY: Mutex<Option<PreviewOverlay>> = Mutex::new(None);
pub(crate) static PREVIEW_KERNING_OVERLAY: Mutex<Option<PreviewKerningOverlay>> = Mutex::new(None);

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewKerningOverlayEntry {
    pub(crate) master_id: String,
    pub(crate) is_rtl: bool,
    pub(crate) first_key: String,
    pub(crate) second_key: String,
    pub(crate) value: Option<i16>,
}

pub(crate) struct PreviewKerningOverlay {
    pub(crate) base_font_cache_epoch: u64,
    pub(crate) entries: Vec<PreviewKerningOverlayEntry>,
}

/// CW-38: Preview overlay layer payload. Shared-memory live drags store a typed
/// `Arc<babelfont::Layer>` directly (zero JSON roundtrips per frame), while the
/// legacy sparse JSON overlay path keeps `serde_json::Value` so partial layer
/// patches without `master` preserve existing `DefaultForMaster` links.
#[derive(Clone)]
pub(crate) enum PreviewOverlayLayer {
    Typed(Arc<babelfont::Layer>),
    Json(serde_json::Value),
}

impl PreviewOverlayLayer {
    pub(crate) fn is_feature_variation(&self) -> bool {
        match self {
            Self::Typed(layer) => layer.is_feature_variation(),
            Self::Json(val) => layer_json_is_feature_variation(val),
        }
    }

    pub(crate) fn collect_component_refs(&self, out: &mut Vec<SmolStr>) {
        match self {
            Self::Typed(layer) => {
                for shape in &layer.shapes {
                    if let babelfont::Shape::Component(comp) = shape {
                        out.push(comp.reference.clone());
                    }
                }
            }
            Self::Json(val) => {
                if let Some(shapes) = val.get("shapes").and_then(|v| v.as_array()) {
                    for shape in shapes {
                        if let Some(reference) = shape.get("reference").and_then(|v| v.as_str()) {
                            out.push(SmolStr::from(reference));
                        }
                    }
                }
            }
        }
    }

    pub(crate) fn estimated_bytes(&self) -> u64 {
        match self {
            Self::Typed(layer) => {
                std::mem::size_of::<babelfont::Layer>() as u64
                    + (layer.shapes.len() as u64) * 128
                    + (layer.anchors.len() as u64) * 64
            }
            Self::Json(val) => estimate_json_value_bytes(val),
        }
    }
}

pub(crate) struct PreviewOverlay {
    pub(crate) base_font_cache_epoch: u64,
    pub(crate) generation: u64,
    pub(crate) layer_overrides: HashMap<LayerTarget, PreviewOverlayLayer>,
    /// True when staged by a committed compile-filter pass (e.g. Harakat
    /// `anchorShifts`) rather than a transient live drag.
    pub(crate) is_compile_filter: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub(crate) struct LayerTarget {
    pub(crate) glyph_name: String,
    pub(crate) layer_id: String,
}

pub(crate) static LAST_STAGED_SHARED_PREVIEW_GEN: AtomicU64 = AtomicU64::new(0);

pub(crate) fn clear_preview_overlay_internal() {
    *lock_unpoisoned(&PREVIEW_OVERLAY) = None;
    *lock_unpoisoned(&PREVIEW_KERNING_OVERLAY) = None;
    WorkerCompileCache::lock().layout_closure.last_preview_key = None;
    // CW-22: Atomically clear SHARED_PREVIEW_GLYPHS via RCU only if its
    // bundled snapshot generation still matches what this worker staged,
    // preventing a stale drag #1 clear from wiping drag #2's snapshot.
    let expected_gen = LAST_STAGED_SHARED_PREVIEW_GEN.swap(0, Ordering::AcqRel);
    if expected_gen != 0 {
        crate::model_bridge::clear_shared_preview_glyphs_if_generation(expected_gen);
    }
    // CW-05: acquire LAST_COMPILED_TTF_CACHE sequentially after dropping the
    // preview locks, and drop only preview-only TTF entries (leaving
    // authoritative committed entries intact).
    let mut ttf_guard_guard = WorkerCompileCache::lock(); let ttf_guard = &mut ttf_guard_guard.compiled_ttf;
    if ttf_guard.as_ref().is_some_and(|entry| {
        matches!(
            entry.overlay,
            CompiledTtfOverlayKind::PreviewKerning
                | CompiledTtfOverlayKind::PreviewOutlines { .. }
                | CompiledTtfOverlayKind::PreviewAnchorOutlines { .. }
        )
    }) {
        *ttf_guard = None;
    }
}

pub(crate) fn snapshot_active_preview_layer_overrides_with_flags(
    current_base_epoch: u64,
) -> (Vec<(LayerTarget, PreviewOverlayLayer)>, bool) {
    let mut preview_lock = lock_unpoisoned(&PREVIEW_OVERLAY);
    if preview_lock
        .as_ref()
        .is_some_and(|overlay| overlay.base_font_cache_epoch != current_base_epoch)
    {
        *preview_lock = None;
    }
    preview_lock
        .as_ref()
        .filter(|overlay| !overlay.layer_overrides.is_empty())
        .map(|overlay| {
            let layers = overlay
                .layer_overrides
                .iter()
                .map(|(target, layer_data)| (target.clone(), layer_data.clone()))
                .collect();
            (layers, overlay.is_compile_filter)
        })
        .unwrap_or_else(|| (Vec::new(), false))
}

pub(crate) fn snapshot_active_preview_layer_overrides(
    current_base_epoch: u64,
) -> Vec<(LayerTarget, PreviewOverlayLayer)> {
    snapshot_active_preview_layer_overrides_with_flags(current_base_epoch).0
}

pub(crate) fn snapshot_active_preview_kerning_entries(
    current_base_epoch: u64,
) -> Vec<PreviewKerningOverlayEntry> {
    let mut kern_lock = lock_unpoisoned(&PREVIEW_KERNING_OVERLAY);
    if kern_lock
        .as_ref()
        .is_some_and(|overlay| overlay.base_font_cache_epoch != current_base_epoch)
    {
        *kern_lock = None;
    }
    kern_lock
        .as_ref()
        .map(|overlay| overlay.entries.clone())
        .unwrap_or_default()
}

pub(crate) fn replace_preview_overlay_layer_in_font_cache(
    font: &mut babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
    overlay_layer: &PreviewOverlayLayer,
) -> Result<bool, JsValue> {
    match overlay_layer {
        PreviewOverlayLayer::Typed(typed_layer) => Ok(replace_parsed_layer_in_font_cache_indexed(
            font,
            glyph_name,
            layer_id,
            Some((**typed_layer).clone()),
            None,
        )),
        PreviewOverlayLayer::Json(layer_json) => {
            replace_layer_in_font_cache(font, glyph_name, layer_id, Some(layer_json))
        }
    }
}

pub(crate) fn overlay_layers_change_anchors(
    base_font: &babelfont::Font,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
) -> bool {
    let mut changed_anchor_names: HashSet<String> = HashSet::new();
    for (target, overlay_layer) in overlay_layers {
        let Some(glyph) = base_font.glyphs.get(target.glyph_name.as_str()) else {
            return true;
        };
        let Some(existing_layer) = glyph
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some(target.layer_id.as_str()))
        else {
            return true;
        };
        let existing_components: Vec<&babelfont::Component> = existing_layer
            .shapes
            .iter()
            .filter_map(|shape| match shape {
                babelfont::Shape::Component(comp) => Some(comp),
                _ => None,
            })
            .collect();
        match overlay_layer {
            PreviewOverlayLayer::Typed(typed_layer) => {
                let incoming_components: Vec<&babelfont::Component> = typed_layer
                    .shapes
                    .iter()
                    .filter_map(|shape| match shape {
                        babelfont::Shape::Component(comp) => Some(comp),
                        _ => None,
                    })
                    .collect();
                collect_changed_component_anchors(
                    base_font,
                    &existing_components,
                    &incoming_components,
                    &[],
                    false,
                    &mut changed_anchor_names,
                );
                let incoming_anchors: Vec<(&str, f64, f64)> = typed_layer
                    .anchors
                    .iter()
                    .map(|a| (a.name.as_str(), a.x, a.y))
                    .collect();
                collect_changed_layer_anchors(
                    &existing_layer.anchors,
                    &incoming_anchors,
                    &mut changed_anchor_names,
                );
            }
            PreviewOverlayLayer::Json(layer_json) => {
                if let Some(shapes_arr) = layer_json.get("shapes").and_then(|v| v.as_array()) {
                    let incoming_component_jsons: Vec<&serde_json::Value> = shapes_arr
                        .iter()
                        .filter(|shape| shape.get("reference").and_then(|r| r.as_str()).is_some())
                        .collect();
                    if !existing_components.is_empty() || !incoming_component_jsons.is_empty() {
                        let mut incoming_parsed: Vec<babelfont::Component> =
                            Vec::with_capacity(incoming_component_jsons.len());
                        let mut parse_failed = false;
                        for shape_json in &incoming_component_jsons {
                            match serde_json::from_value::<babelfont::Component>(
                                (*shape_json).clone(),
                            ) {
                                Ok(comp) => incoming_parsed.push(comp),
                                Err(_) => {
                                    parse_failed = true;
                                    break;
                                }
                            }
                        }
                        let incoming_refs: Vec<&babelfont::Component> =
                            incoming_parsed.iter().collect();
                        let extra_refs: Vec<&str> = if parse_failed {
                            incoming_component_jsons
                                .iter()
                                .filter_map(|s| s.get("reference").and_then(|r| r.as_str()))
                                .collect()
                        } else {
                            Vec::new()
                        };
                        collect_changed_component_anchors(
                            base_font,
                            &existing_components,
                            &incoming_refs,
                            &extra_refs,
                            parse_failed,
                            &mut changed_anchor_names,
                        );
                    }
                }
                let Some(anchors_value) = layer_json.get("anchors") else {
                    continue;
                };
                let incoming_anchors: Vec<(&str, f64, f64)> = anchors_value
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|a| {
                                let name = a.get("name").and_then(|n| n.as_str()).unwrap_or("");
                                let x = a.get("x").and_then(|v| v.as_f64())?;
                                let y = a.get("y").and_then(|v| v.as_f64())?;
                                Some((name, x, y))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                collect_changed_layer_anchors(
                    &existing_layer.anchors,
                    &incoming_anchors,
                    &mut changed_anchor_names,
                );
            }
        }
    }
    if changed_anchor_names.is_empty() {
        return false;
    }
    subset_has_gpos_partner_for_anchors(base_font, &changed_anchor_names)
}

/// Zero-clone check against `SUBSET_FONT_CACHE`, falling back strictly
/// sequentially (CW-05 non-nested locks) to fresh `FILTERED_FONT_CACHE` and
/// fresh `FONT_CACHE` before pessimistically returning `true`.
pub(crate) fn overlay_layers_change_anchors_in_subset_cache(
    subset_key: &str,
    current_filter_epoch: u64,
    current_base_epoch: u64,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
) -> bool {
    if let Some(changed) = with_fresh_subset_font_cache(subset_key, |font| {
        overlay_layers_change_anchors(font, overlay_layers)
    }) {
        return changed;
    }
    // Fallback to FILTERED_FONT_CACHE (same subset, exact filter & base epochs).
    {
        let guard_guard = WorkerCompileCache::lock(); let guard = &guard_guard.filtered_font;
        if let Some(entry) = guard.as_ref() {
            if entry.subset_key == subset_key
                && entry.filter_epoch == current_filter_epoch
                && entry.cache_epoch == current_base_epoch
            {
                return overlay_layers_change_anchors(&entry.font, overlay_layers);
            }
        }
    }
    // Fallback to FONT_CACHE when fresh (`FONT_CACHE_BUILT_AT_EPOCH == current_base_epoch`).
    // FONT_CACHE is a superset of the subset, so partner lookup is conservatively safe.
    if current_base_epoch > 0
        && FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed) == current_base_epoch
    {
        let guard = lock_unpoisoned(&FONT_CACHE);
        if let Some(font) = guard.as_deref() {
            return overlay_layers_change_anchors(font, overlay_layers);
        }
    }
    true
}

/// Reuse `FILTERED_FONT_CACHE` for preview overlay compiles that cannot hit
/// `fast_ttf_patch` (e.g. anchor drags updating `GPOS`), avoiding all 7 filters
/// and both FEA re-parses (`RetainGlyphs` + `GlyphsNumberValue`) on every frame.
/// Populates `FILTERED_FONT_CACHE` from the base (pre-overlay) `subset_font` on
/// first miss so frames #2..#N all hit cleanly even when preview `optionOverrides`
/// (e.g. `VARC_OFF`) differ from the initial full compile.
pub(crate) fn try_build_filtered_preview_from_cache(
    prepared_subset_key: &str,
    current_filter_epoch: u64,
    current_base_epoch: u64,
    compilation_options: &CompilationOptions,
    closure_subset: &[String],
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
    skip_layers: &HashSet<LayerTarget>,
) -> Result<Option<babelfont::Font>, JsValue> {
    if overlay_layers
        .iter()
        .any(|(_, overlay_layer)| overlay_layer.is_feature_variation())
    {
        return Ok(None);
    }

    let overlay_dirty_names: Vec<&str> = overlay_layers
        .iter()
        .map(|(target, _)| target.glyph_name.as_str())
        .collect();
    // CW-150: In unified mode, take/build an owned filtered font without repopulating
    // `FILTERED_FONT_CACHE` or cloning `(*base_filtered_arc).clone()`.
    let mut font = if crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        if subset_font_has_fip001_boolean(prepared_subset_key)
            || subset_font_has_unexported_component_dep(prepared_subset_key, &overlay_dirty_names)
        {
            return Ok(None);
        }
        let (owned, _, _, _) = take_or_build_filtered_base_font_owned(
            prepared_subset_key,
            current_filter_epoch,
            current_base_epoch,
            compilation_options,
            closure_subset,
        )?;
        owned
    } else {
        // CW-67: Populate `SUBSET_FONT_CACHE` + `FILTERED_FONT_CACHE` first (releasing
        // all locks before returning `Arc`, preserving CW-05 non-nested mutex discipline)
        // so the FIP-001 boolean & unexported-component guards read a warm subset cache.
        let (base_filtered_arc, _) = get_or_populate_filtered_base_font(
            prepared_subset_key,
            current_filter_epoch,
            current_base_epoch,
            compilation_options,
            closure_subset,
        )?;
        if subset_font_has_fip001_boolean(prepared_subset_key)
            || subset_font_has_unexported_component_dep(prepared_subset_key, &overlay_dirty_names)
        {
            return Ok(None);
        }
        (*base_filtered_arc).clone()
    };

    if counterpunch_core::inktrap::inktrap_config_from_format_specific(&font.format_specific)
        .is_some()
    {
        return Ok(None);
    }

    let Some(parsed_layers) = parse_and_validate_filtered_overlay_patches(
        &font,
        overlay_layers
            .iter()
            .map(|(target, overlay_layer)| (target, overlay_layer)),
        Some(skip_layers),
    )?
    else {
        return Ok(None);
    };
    if !apply_parsed_layer_patches_to_filtered_font(&mut font, parsed_layers) {
        return Ok(None);
    }
    Ok(Some(font))
}

pub(crate) fn collect_overlay_dirty_glyphs(
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
) -> Vec<SmolStr> {
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for (target, _) in overlay_layers {
        if seen.insert(target.glyph_name.clone()) {
            names.push(SmolStr::from(target.glyph_name.as_str()));
        }
    }
    names
}

use counterpunch_core::doc_store::hash_json_value;

pub(crate) fn hash_overlay_layers_iter<'a>(
    overlay_layers: impl IntoIterator<Item = (&'a LayerTarget, &'a PreviewOverlayLayer)>,
) -> u64 {
    struct HashWriter<'a, H: Hasher>(&'a mut H);
    impl<H: Hasher> std::io::Write for HashWriter<'_, H> {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.write(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut sorted: Vec<(&LayerTarget, &PreviewOverlayLayer)> =
        overlay_layers.into_iter().collect();
    if sorted.is_empty() {
        return 0;
    }
    sorted.sort_by(|(a, _), (b, _)| {
        a.glyph_name
            .cmp(&b.glyph_name)
            .then_with(|| a.layer_id.cmp(&b.layer_id))
    });
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    for (target, overlay_layer) in sorted {
        target.glyph_name.hash(&mut hasher);
        target.layer_id.hash(&mut hasher);
        match overlay_layer {
            PreviewOverlayLayer::Typed(layer) => {
                1u8.hash(&mut hasher);
                let _ = serde_json::to_writer(HashWriter(&mut hasher), layer.as_ref());
            }
            PreviewOverlayLayer::Json(layer_json) => {
                2u8.hash(&mut hasher);
                hash_json_value(layer_json, &mut hasher);
            }
        }
    }
    hasher.finish().max(1)
}

#[derive(serde::Deserialize)]
pub(crate) struct PreviewLayerOverlayUpdate {
    #[serde(rename = "glyphName")]
    glyph_name: String,
    #[serde(rename = "layerId")]
    layer_id: String,
    #[serde(rename = "layerData")]
    layer_data: serde_json::Value,
}

pub(crate) fn apply_preview_layer_updates_internal(
    layer_updates: Vec<(String, String, PreviewOverlayLayer)>,
    update_metadata_json: &str,
) -> Result<String, String> {
    let (
        metadata_changed_glyphs,
        non_glyph_change_hints,
        metadata_layer_targets,
        _glyph_renames,
        _,
    ) = parse_apply_yjs_update_metadata(update_metadata_json);
    let is_compile_filter = non_glyph_change_hints
        .iter()
        .any(|hint| hint == "compile-filter");

    // Validate and stage all updates before mutating PREVIEW_OVERLAY so an
    // invalid entry never leaves half-applied overlay state behind.
    let mut next_overrides: HashMap<LayerTarget, PreviewOverlayLayer> =
        HashMap::with_capacity(layer_updates.len());
    let mut changed_glyphs: HashSet<String> = metadata_changed_glyphs.into_iter().collect();
    let mut changed_layer_ids: Vec<String> = Vec::new();

    for (glyph_name, layer_id, layer_data) in layer_updates {
        if glyph_name.is_empty() || layer_id.is_empty() {
            return Err(
                "apply_preview_layer_overlay: glyphName and layerId are required".to_string(),
            );
        }
        if let PreviewOverlayLayer::Json(ref val) = layer_data {
            if val.get("shapes").is_some_and(|shapes| !shapes.is_array()) {
                return Err(format!(
                    "apply_preview_layer_overlay: {}::{} shapes must be an array",
                    glyph_name, layer_id
                ));
            }
        }

        changed_glyphs.insert(glyph_name.clone());
        changed_layer_ids.push(layer_id.clone());
        next_overrides.insert(
            LayerTarget {
                glyph_name,
                layer_id,
            },
            layer_data,
        );
    }

    for target in metadata_layer_targets {
        changed_glyphs.insert(target.glyph_name);
        changed_layer_ids.push(target.layer_id);
    }

    let current_epoch = FONT_CACHE_EPOCH.load(Ordering::Relaxed);
    // CW-05: acquire LAST_COMPILED_TTF_CACHE sequentially BEFORE moving
    // `next_overrides` into PREVIEW_OVERLAY so we can hash lazily only when
    // an existing `CompileFilter` entry requires a hash check (preserving
    // `Clean` committed bases on frame #1 and avoiding per-frame JSON hashing).
    if is_compile_filter {
        let mut ttf_guard_guard = WorkerCompileCache::lock(); let ttf_guard = &mut ttf_guard_guard.compiled_ttf;
        let should_invalidate = ttf_guard.as_ref().is_some_and(|entry| {
            entry.base_font_cache_epoch != current_epoch
                || entry
                    .overlay
                    .should_invalidate_for_compile_filter_overlay(&changed_glyphs, || {
                        hash_overlay_layers_iter(next_overrides.iter())
                    })
        });
        if should_invalidate {
            *ttf_guard = None;
        }
    }

    {
        let mut preview_lock = lock_unpoisoned(&PREVIEW_OVERLAY);
        let merged_overrides = if !is_compile_filter && !next_overrides.is_empty() {
            if let Some(existing) = preview_lock.as_ref().filter(|overlay| {
                overlay.base_font_cache_epoch == current_epoch && !overlay.is_compile_filter
            }) {
                let mut merged = existing.layer_overrides.clone();
                merged.extend(next_overrides);
                merged
            } else {
                next_overrides
            }
        } else {
            next_overrides
        };
        let next_generation = preview_lock
            .as_ref()
            .filter(|overlay| overlay.base_font_cache_epoch == current_epoch)
            .map_or(1, |overlay| overlay.generation.saturating_add(1));
        *preview_lock = Some(PreviewOverlay {
            base_font_cache_epoch: current_epoch,
            generation: next_generation,
            layer_overrides: merged_overrides,
            is_compile_filter,
        });
    }

    changed_layer_ids.sort();
    changed_layer_ids.dedup();
    let mut changed_glyphs: Vec<String> = changed_glyphs.into_iter().collect();
    changed_glyphs.sort();

    let result = serde_json::json!({
        "changedGlyphs": changed_glyphs,
        "changedLayerIds": changed_layer_ids
    });
    serde_json::to_string(&result)
        .map_err(|e| format!("apply_preview_layer_overlay: result serialisation failed: {e}"))
}

pub(crate) fn apply_preview_layer_overlay_internal(
    layer_updates_json: &str,
    update_metadata_json: &str,
) -> Result<String, String> {
    let layer_updates: Vec<PreviewLayerOverlayUpdate> = serde_json::from_str(layer_updates_json)
        .map_err(|e| format!("apply_preview_layer_overlay: layer update parse failed: {e}"))?;
    let wrapped = layer_updates
        .into_iter()
        .map(|u| (u.glyph_name, u.layer_id, PreviewOverlayLayer::Json(u.layer_data)))
        .collect();
    apply_preview_layer_updates_internal(wrapped, update_metadata_json)
}

/// Apply live-drag layer replacements to a transient preview overlay. This
/// keeps the authoritative Rust Y.Doc and committed caches untouched until
/// mouseup sends the real bridge packet through `apply_yjs_update`.
#[wasm_bindgen]
pub fn apply_preview_layer_overlay(
    layer_updates_json: &str,
    update_metadata_json: &str,
) -> Result<String, JsValue> {
    let _span = PerfSpan::start("apply_preview_layer_overlay.total");
    apply_preview_layer_overlay_internal(layer_updates_json, update_metadata_json)
        .map_err(|e| JsValue::from_str(&e))
}

#[derive(serde::Deserialize)]
pub(crate) struct SharedPreviewTarget {
    #[serde(rename = "glyphName")]
    glyph_name: String,
    #[serde(rename = "layerId")]
    layer_id: String,
}

pub(crate) fn apply_shared_preview_layer_overlay_internal(
    targets_json: &str,
    update_metadata_json: &str,
) -> Result<String, String> {
    let targets: Vec<SharedPreviewTarget> = serde_json::from_str(targets_json).map_err(|e| {
        format!("apply_shared_preview_layer_overlay: targets parse failed: {e}")
    })?;
    let shared_guard = crate::model_bridge::SHARED_PREVIEW_GLYPHS.load();
    let active_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
    let shared_snap = shared_guard.as_deref();
    let active_font = active_guard.as_deref();
    if shared_snap.is_none() && active_font.is_none() {
        return Err(
            "apply_shared_preview_layer_overlay: SHARED_PREVIEW_GLYPHS is empty".to_string(),
        );
    }
    if let Some(snap) = shared_snap {
        LAST_STAGED_SHARED_PREVIEW_GEN.store(snap.generation, Ordering::Release);
    }
    let mut layer_updates: Vec<(String, String, PreviewOverlayLayer)> =
        Vec::with_capacity(targets.len());
    for target in targets {
        let glyph = shared_snap
            .and_then(|snap| snap.glyphs.get(&target.glyph_name))
            .or_else(|| {
                active_font.and_then(|af| {
                    af.glyph_index
                        .get(target.glyph_name.as_str())
                        .and_then(|&idx| af.glyphs.get(idx))
                })
            });
        let Some(glyph) = glyph else {
            return Err(format!(
                "apply_shared_preview_layer_overlay: missing shared glyph {}",
                target.glyph_name
            ));
        };
        let Some(layer) = glyph
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some(target.layer_id.as_str()))
        else {
            return Err(format!(
                "apply_shared_preview_layer_overlay: missing layer {}::{}",
                target.glyph_name, target.layer_id
            ));
        };
        let mut owned_layer = clone_layer_for_compile(layer, true);
        counterpunch_core::metrics::bake_drawing_offset_on_layer(&mut owned_layer);
        if layer_is_automatic_aligned(&owned_layer) {
            let glyph_left_key =
                format_specific_string(&glyph.format_specific, GLYPHS_GLYPH_METRIC_LEFT_KEY);
            bake_automatic_sidebearing_offset_on_layer(&mut owned_layer, &glyph_left_key);
        }
        layer_updates.push((
            target.glyph_name,
            target.layer_id,
            PreviewOverlayLayer::Typed(Arc::new(owned_layer)),
        ));
    }
    apply_preview_layer_updates_internal(layer_updates, update_metadata_json)
}

/// Stage `PREVIEW_OVERLAY` directly from `SHARED_PREVIEW_GLYPHS` in shared WASM
/// memory, avoiding JS proxy reads, `normalizeDrawingForRust`, `postMessage`
/// structured-cloning of layer geometry, and worker `JSON.stringify`.
#[wasm_bindgen]
pub fn apply_shared_preview_layer_overlay(
    targets_json: &str,
    update_metadata_json: &str,
) -> Result<String, JsValue> {
    let _span = PerfSpan::start("apply_shared_preview_layer_overlay.total");
    apply_shared_preview_layer_overlay_internal(targets_json, update_metadata_json)
        .map_err(|e| JsValue::from_str(&e))
}

/// CW-280: True when an overlay touches a glyph that already carries `INKTRAP_APPLIED_MARKER`
/// (from pre-retain helper decomposition) or introduces a `Shape::Component` whose reference
/// is absent from `subset_font.glyphs` (e.g. a non-retained helper/cutter decomposed by `RetainGlyphs`).
pub(crate) fn overlay_needs_pre_retain_rebuild(
    subset_font: &babelfont::Font,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
) -> bool {
    if overlay_layers.is_empty() {
        return false;
    }
    overlay_layers.iter().any(|(target, overlay_layer)| {
        let has_inktrap_marker = subset_font
            .glyphs
            .get(target.glyph_name.as_str())
            .and_then(|g| {
                g.format_specific
                    .get(counterpunch_core::inktrap::INKTRAP_APPLIED_MARKER)
                    .and_then(|v| v.as_bool())
            })
            == Some(true);
        if has_inktrap_marker {
            return true;
        }
        match overlay_layer {
            PreviewOverlayLayer::Typed(layer) => layer.shapes.iter().any(|s| {
                matches!(
                    s,
                    babelfont::Shape::Component(c) if subset_font.glyphs.get(c.reference.as_str()).is_none()
                )
            }),
            PreviewOverlayLayer::Json(v) => v
                .get("shapes")
                .and_then(|s| s.as_array())
                .is_some_and(|arr| {
                    arr.iter().any(|sh| {
                        sh.get("reference")
                            .and_then(|r| r.as_str())
                            .is_some_and(|r| subset_font.glyphs.get(r).is_none())
                    })
                }),
        }
    })
}

/// CW-280: Build a subset compile font by merging `overlay_layers` BEFORE
/// `prepare_non_retained_components_before_retain` and `RetainGlyphs`, so overlaid glyphs
/// referencing non-retained helpers/cutters decompose cleanly without `GlyphNotFound` or
/// stale pre-inktrapped geometry.
pub(crate) fn build_subset_font_with_overlay_before_retain(
    prepared_subset_key: Option<&str>,
    closure_subset: &[String],
    strip_dangling_components: bool,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
) -> Result<babelfont::Font, JsValue> {
    if closure_subset.is_empty() {
        let full = match materialize_for_compile_from_shared() {
            Some(f) => f,
            None => get_or_rebuild_font_cache_owned()?,
        };
        return prepare_compile_facing_font(full, overlay_layers);
    }

    // Collect any component references introduced by `overlay_layers` so
    // `subset_source_font_with_header` includes their transitive component closure
    // in the pre-retain font before `RetainGlyphs` decomposes them.
    let mut source_seeds: Vec<String> = closure_subset.to_vec();
    let mut seed_set: HashSet<String> = closure_subset.iter().cloned().collect();
    for (_, overlay_layer) in overlay_layers {
        match overlay_layer {
            PreviewOverlayLayer::Typed(layer) => {
                for shape in &layer.shapes {
                    if let babelfont::Shape::Component(c) = shape {
                        if seed_set.insert(c.reference.to_string()) {
                            source_seeds.push(c.reference.to_string());
                        }
                    }
                }
            }
            PreviewOverlayLayer::Json(v) => {
                if let Some(arr) = v.get("shapes").and_then(|s| s.as_array()) {
                    for sh in arr {
                        if let Some(r) = sh.get("reference").and_then(|r| r.as_str()) {
                            if seed_set.insert(r.to_string()) {
                                source_seeds.push(r.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    let features_epoch = WorkerCompileCache::lock().features_epoch;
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

    let shared_snapshot = if lock_unpoisoned(&FONT_CACHE).is_none() {
        crate::model_bridge::SHARED_ACTIVE_FONT.load_full()
    } else {
        None
    };

    if let Some(pruned_features) = cached_pruned_features {
        let (pre_retain_font, _source_header) =
            subset_source_font_with_header(&source_seeds, false, shared_snapshot.as_deref())?;
        let mut font = prepare_compile_facing_font(pre_retain_font, overlay_layers)?;
        prepare_non_retained_components_before_retain(
            &mut font,
            closure_subset,
            strip_dangling_components,
            false,
        )?;
        apply_retain_glyphs_preserving_kerning_masters(
            &RetainGlyphs::new(closure_subset.to_vec()),
            &mut font,
        )
        .map_err(|error| JsValue::from_str(&format!("Subsetting failed: {:?}", error)))?;
        font.features = (*pruned_features).clone();
        Ok(font)
    } else {
        let (pre_retain_font, source_header) =
            subset_source_font_with_header(&source_seeds, true, shared_snapshot.as_deref())?;
        let mut font = prepare_compile_facing_font(pre_retain_font, overlay_layers)?;
        subset_font_using_source_features(
            &mut font,
            &source_header.features,
            closure_subset,
            strip_dangling_components,
            false,
        )?;
        Ok(font)
    }
}

/// CW-287: Cheap pre-check before building `subset_owned` in `build_filtered_overlay_fallback`
/// (unified mode). Returns `true` if any overlay layer references a component outside
/// `closure_subset` (and `.notdef`) OR if Automatic Inktraps are enabled on `SHARED_ACTIVE_FONT`
/// and an overlaid glyph directly/transitively references a non-retained component.
pub(crate) fn overlay_precheck_needs_pre_retain_unified(
    closure_subset: &[String],
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
) -> bool {
    if overlay_layers.is_empty() || closure_subset.is_empty() {
        return false;
    }
    let retained: HashSet<&str> = closure_subset
        .iter()
        .map(String::as_str)
        .chain(std::iter::once(".notdef"))
        .collect();
    for (_, overlay_layer) in overlay_layers {
        let has_non_retained_ref = match overlay_layer {
            PreviewOverlayLayer::Typed(layer) => layer.shapes.iter().any(|s| {
                matches!(
                    s,
                    babelfont::Shape::Component(c) if !retained.contains(c.reference.as_str())
                )
            }),
            PreviewOverlayLayer::Json(v) => v
                .get("shapes")
                .and_then(|s| s.as_array())
                .is_some_and(|arr| {
                    arr.iter().any(|sh| {
                        sh.get("reference")
                            .and_then(|r| r.as_str())
                            .is_some_and(|r| !retained.contains(r))
                    })
                }),
        };
        if has_non_retained_ref {
            return true;
        }
    }
    let shared_guard = crate::model_bridge::SHARED_ACTIVE_FONT.load();
    let Some(shared) = shared_guard.as_deref() else {
        return false;
    };
    if counterpunch_core::inktrap::inktrap_config_from_format_specific(
        &shared.header.format_specific,
    )
    .is_none()
    {
        return false;
    }
    // Check whether any overlaid glyph in `SHARED_ACTIVE_FONT` directly or transitively
    // references a non-retained component (which would cause `prepare_non_retained_components_before_retain`
    // to mark the overlaid glyph with `INKTRAP_APPLIED_MARKER`).
    let mut visited: HashSet<&str> = HashSet::new();
    let mut queue: Vec<&str> = overlay_layers
        .iter()
        .map(|(t, _)| t.glyph_name.as_str())
        .collect();
    while let Some(name) = queue.pop() {
        if !visited.insert(name) {
            continue;
        }
        let Some(glyph) = shared.get_glyph(name) else {
            continue;
        };
        for layer in &glyph.layers {
            if layer.is_background {
                continue;
            }
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(c) = shape {
                    if !retained.contains(c.reference.as_str()) {
                        return true;
                    }
                    queue.push(c.reference.as_str());
                }
            }
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_filtered_overlay_fallback(
    prepared_subset_key: &str,
    current_filter_epoch: u64,
    current_base_epoch: u64,
    options: &CompilationOptions,
    closure_subset: &[String],
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
    skip_layers: &HashSet<LayerTarget>,
    materialized_compile_font: Option<babelfont::Font>,
) -> Result<babelfont::Font, JsValue> {
    // CW-136: In unified mode, avoid repopulating `SUBSET_FONT_CACHE` /
    // `FILTERED_FONT_CACHE` on overlay fallback; build owned directly via
    // `SUBSET_HEADER_CACHE` O(|subset|) assembly.
    if crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        let compile_font = match materialized_compile_font {
            Some(font) => font,
            None => {
                // CW-287: Pre-check cheaply against `closure_subset` & `SHARED_ACTIVE_FONT`
                // so overlays needing pre-retain rebuild skip building & discarding `subset_owned`.
                if overlay_precheck_needs_pre_retain_unified(closure_subset, overlay_layers) {
                    build_subset_font_with_overlay_before_retain(
                        Some(prepared_subset_key),
                        closure_subset,
                        options.drop_incompatible_paths,
                        overlay_layers,
                    )?
                } else {
                    let subset_owned = build_subset_font_from_closure_subset_with_key(
                        Some(prepared_subset_key),
                        closure_subset,
                        options.drop_incompatible_paths,
                    )?;
                    if overlay_needs_pre_retain_rebuild(&subset_owned, overlay_layers) {
                        drop(subset_owned);
                        build_subset_font_with_overlay_before_retain(
                            Some(prepared_subset_key),
                            closure_subset,
                            options.drop_incompatible_paths,
                            overlay_layers,
                        )?
                    } else {
                        prepare_compile_facing_font(subset_owned, overlay_layers)?
                    }
                }
            }
        };
        return apply_filter_pipeline_owned(compile_font, options, false);
    }
    match try_build_filtered_preview_from_cache(
        prepared_subset_key,
        current_filter_epoch,
        current_base_epoch,
        options,
        closure_subset,
        overlay_layers,
        skip_layers,
    )? {
        Some(patched_filtered) => Ok(patched_filtered),
        None => {
            let compile_font = match materialized_compile_font {
                Some(font) => font,
                None => {
                    let subset_font =
                        get_or_build_subset_font(
                            prepared_subset_key,
                            closure_subset,
                            options.drop_incompatible_paths,
                        )?;
                    if overlay_needs_pre_retain_rebuild(&subset_font, overlay_layers) {
                        drop(subset_font);
                        build_subset_font_with_overlay_before_retain(
                            Some(prepared_subset_key),
                            closure_subset,
                            options.drop_incompatible_paths,
                            overlay_layers,
                        )?
                    } else {
                        prepare_compile_facing_font(Arc::unwrap_or_clone(subset_font), overlay_layers)?
                    }
                }
            };
            apply_filter_pipeline_owned(compile_font, options, false)
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn try_fast_patch_or_build_filtered_overlay(
    prepared_subset_key: &str,
    current_filter_epoch: u64,
    current_base_epoch: u64,
    compilation_options: &CompilationOptions,
    closure_subset: &[String],
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
    skip_layers: &HashSet<LayerTarget>,
    anchors_changed_by_overlay: bool,
    touches_feature_variation: bool,
    overlay_is_compile_filter: bool,
) -> Result<OverlayCompileOutcome, JsValue> {
    let dirty_glyph_names = collect_overlay_dirty_glyphs(overlay_layers);
    let current_compile_fp = options_compile_fingerprint(compilation_options);
    let needs_gpos_splice = anchors_changed_by_overlay || !kerning_overlay_entries.is_empty();
    let cached_base_ttf = if touches_feature_variation {
        None
    } else {
        lookup_patchable_ttf_base_with_gpos_flag(
            prepared_subset_key,
            current_base_epoch,
            current_compile_fp,
            Some(&dirty_glyph_names),
            overlay_is_compile_filter,
            needs_gpos_splice,
        )
    };
    let mut materialized_compile_font: Option<babelfont::Font> = None;
    let finalize_patched_ttf = |patched_outlines: Vec<u8>,
                                base_glyph_order: &[SmolStr]|
     -> Result<Option<Vec<u8>>, JsValue> {
        if !needs_gpos_splice {
            return Ok(Some(patched_outlines));
        }
        // CW-136 / CW-171: In unified mode, build owned without populating
        // `FILTERED_FONT_CACHE`, prepare the path-stripped `gpos_font`, and drop
        // `base_filtered` BEFORE `fontc::generate_font` runs.
        if crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
            if compilation_options.skip_features {
                return Ok(Some(patched_outlines));
            }
            let (base_filtered, _, _, _) = take_or_build_filtered_base_font_owned(
                prepared_subset_key,
                current_filter_epoch,
                current_base_epoch,
                compilation_options,
                closure_subset,
            )?;
            let prepared = prepare_anchor_gpos_font(
                &base_filtered,
                overlay_layers,
                kerning_overlay_entries,
                compilation_options,
            );
            drop(base_filtered);
            return Ok(prepared.and_then(|(gpos_font, gpos_opts)| {
                run_gpos_fontc_and_splice(
                    gpos_font,
                    gpos_opts,
                    &patched_outlines,
                    base_glyph_order,
                    true,
                )
            }));
        }
        let (base_filtered_arc, _) = get_or_populate_filtered_base_font(
            prepared_subset_key,
            current_filter_epoch,
            current_base_epoch,
            compilation_options,
            closure_subset,
        )?;
        Ok(try_fast_patch_anchor_gpos(
            &base_filtered_arc,
            overlay_layers,
            kerning_overlay_entries,
            compilation_options,
            &patched_outlines,
            base_glyph_order,
        ))
    };
    if let Some((base_ttf, base_glyph_order, base_name_to_gid)) = cached_base_ttf {
        // Fast path: clone only the 1–4 `needed` glyphs directly from
        // `SUBSET_FONT_CACHE` without cloning the entire 50–120+ glyph subset
        // font or baking untouched glyphs.
        match try_fast_patch_compiled_ttf_from_subset_cache_with_gid_map(
            prepared_subset_key,
            &dirty_glyph_names,
            compilation_options,
            &base_ttf,
            &base_glyph_order,
            Some(&base_name_to_gid),
            overlay_layers,
            skip_layers,
        ) {
            FastPatchFromSubsetCacheOutcome::Patched(patched) => {
                if let Some(final_ttf) = finalize_patched_ttf(patched, &base_glyph_order)? {
                    return Ok(OverlayCompileOutcome::Patched(final_ttf));
                }
            }
            FastPatchFromSubsetCacheOutcome::SubsetCacheCold => {
                // Fallback only when `SUBSET_FONT_CACHE` was cold for this
                // subset_key: populate it and retry fast-patch once so frame #1
                // still hits `fast_ttf_patch` when eligible.
                let subset_font = get_or_build_subset_font(
                    prepared_subset_key,
                    closure_subset,
                    compilation_options.drop_incompatible_paths,
                )?;
                let compile_font = if overlay_needs_pre_retain_rebuild(&subset_font, overlay_layers)
                {
                    drop(subset_font);
                    build_subset_font_with_overlay_before_retain(
                        Some(prepared_subset_key),
                        closure_subset,
                        compilation_options.drop_incompatible_paths,
                        overlay_layers,
                    )?
                } else {
                    prepare_compile_facing_font(Arc::unwrap_or_clone(subset_font), overlay_layers)?
                };
                if let Some(patched) = try_fast_patch_compiled_ttf_with_gid_map(
                    &compile_font,
                    &dirty_glyph_names,
                    compilation_options,
                    &base_ttf,
                    &base_glyph_order,
                    Some(&base_name_to_gid),
                ) {
                    // CW-180: Drop `compile_font` before `finalize_patched_ttf`
                    // (which may run GPOS `fontc::generate_font`).
                    drop(compile_font);
                    if let Some(final_ttf) = finalize_patched_ttf(patched, &base_glyph_order)? {
                        return Ok(OverlayCompileOutcome::Patched(final_ttf));
                    }
                } else {
                    materialized_compile_font = Some(compile_font);
                }
            }
            FastPatchFromSubsetCacheOutcome::Ineligible => {
                // `SUBSET_FONT_CACHE` is already warm, and this glyph/overlay is
                // ineligible for `fast_ttf_patch` (e.g. smart composite,
                // fip001-boolean, incompatible components, >32 dependents).
                // Jump straight to `try_build_filtered_preview_from_cache` without
                // wasting a full subset clone + sidebearing bake + duplicate check.
            }
        }
    }
    // When `fast_ttf_patch` misses (cold `LAST_COMPILED_TTF_CACHE` or ineligible
    // glyph), never strip features/kerning on the fallback compile — doing so
    // unshapes complex scripts and violates Overlay-to-Full-Compile parity.
    let mut fallback_options = compilation_options.clone();
    fallback_options.skip_features = false;
    fallback_options.skip_kerning = false;
    let filtered = build_filtered_overlay_fallback(
        prepared_subset_key,
        current_filter_epoch,
        current_base_epoch,
        &fallback_options,
        closure_subset,
        overlay_layers,
        skip_layers,
        materialized_compile_font,
    )?;
    Ok(OverlayCompileOutcome::Filtered(filtered, dirty_glyph_names))
}

/// Compile the transient live-drag preview cached font using the last primed
pub(crate) fn inspect_overlay_layers(
    prepared_subset_key: &str,
    current_filter_epoch: u64,
    current_base_epoch: u64,
    overlay_layers: &[(LayerTarget, PreviewOverlayLayer)],
    has_kerning_overlay: bool,
) -> (HashSet<LayerTarget>, bool, bool) {
    let skip_layers: HashSet<LayerTarget> = overlay_layers
        .iter()
        .map(|(target, _)| target.clone())
        .collect();
    let anchors_changed = has_kerning_overlay
        || overlay_layers_change_anchors_in_subset_cache(
            prepared_subset_key,
            current_filter_epoch,
            current_base_epoch,
            overlay_layers,
        );
    let touches_feature_variation = overlay_layers
        .iter()
        .any(|(_, overlay_layer)| overlay_layer.is_feature_variation());
    (skip_layers, anchors_changed, touches_feature_variation)
}

/// preview layout closure subset.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn compile_preview_cached_font_from_last_layout_closure(
    options: &JsValue,
) -> Result<js_sys::Uint8Array, JsValue> {
    let skip_anchor_gpos_splice = get_option(options, "skip_anchor_gpos_splice", false);
    let arc = compile_preview_cached_font_from_last_layout_closure_arc(
        parse_compilation_options(options),
        skip_anchor_gpos_splice,
    )?;
    Ok(js_sys::Uint8Array::from(arc.as_slice()))
}

/// preview layout closure subset.
#[cfg(not(target_arch = "wasm32"))]
#[wasm_bindgen]
pub fn compile_preview_cached_font_from_last_layout_closure(
    options: &JsValue,
) -> Result<Vec<u8>, JsValue> {
    let skip_anchor_gpos_splice = get_option(options, "skip_anchor_gpos_splice", false);
    compile_preview_cached_font_from_last_layout_closure_with_options_and_flags(
        parse_compilation_options(options),
        skip_anchor_gpos_splice,
    )
}

#[cfg(any(test, not(target_arch = "wasm32")))]
pub(crate) fn compile_preview_cached_font_from_last_layout_closure_with_options_and_flags(
    compilation_options: CompilationOptions,
    skip_anchor_gpos_splice: bool,
) -> Result<Vec<u8>, JsValue> {
    compile_preview_cached_font_from_last_layout_closure_arc(
        compilation_options,
        skip_anchor_gpos_splice,
    )
    .map(Arc::unwrap_or_clone)
}

/// CW-185: Snapshot active preview layer overrides filtered to `closure_subset`.
pub(crate) fn snapshot_closure_overlay_layers(
    base_epoch: u64,
    closure_subset: &[String],
) -> (Vec<(LayerTarget, PreviewOverlayLayer)>, bool) {
    let (raw_overlay_layers, overlay_is_compile_filter) =
        snapshot_active_preview_layer_overrides_with_flags(base_epoch);
    let closure_set: HashSet<&str> = closure_subset.iter().map(String::as_str).collect();
    let overlay_layers = raw_overlay_layers
        .into_iter()
        .filter(|(target, _)| closure_set.contains(target.glyph_name.as_str()))
        .collect();
    (overlay_layers, overlay_is_compile_filter)
}

/// CW-185 / CW-225: Load an owned filtered subset base font and apply
/// `kerning_overlay_entries` onto it.
pub(crate) fn load_filtered_base_font_with_kerning_overlay(
    prepared_subset_key: &str,
    current_filter_epoch: u64,
    current_base_epoch: u64,
    compilation_options: &CompilationOptions,
    closure_subset: &[String],
    kerning_overlay_entries: &[PreviewKerningOverlayEntry],
) -> Result<babelfont::Font, JsValue> {
    let (mut kerning_font, _, _, _) = take_or_build_filtered_base_font_owned(
        prepared_subset_key,
        current_filter_epoch,
        current_base_epoch,
        compilation_options,
        closure_subset,
    )?;
    apply_kerning_overlay_entries_to_filtered_subset_font(
        &mut kerning_font,
        kerning_overlay_entries,
    );
    Ok(kerning_font)
}

/// CW-185 / CW-121 / CW-131 / CW-136 / CW-194: Drop cached TTF, parsed FEA AST,
/// transient outline/layer caches, and debug font cache before `fontc::generate_font`
/// so they never overlap in WASM linear memory.
pub(crate) fn clear_unified_pre_compile_caches(clear_last_ttf_always: bool) {
    let unified = crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed);
    if clear_last_ttf_always || unified {
        WorkerCompileCache::lock().compiled_ttf = None;
        if unified {
            lock_unpoisoned(&RECENT_SUBSET_PARSED_FEA).clear();
            glyph_outlines::clear_transient_outline_caches_for_compile();
            lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE).clear();
        }
    }
}

pub(crate) fn compile_preview_cached_font_from_last_layout_closure_arc(
    compilation_options: CompilationOptions,
    skip_anchor_gpos_splice: bool,
) -> Result<Arc<Vec<u8>>, JsValue> {
    let _compile_span =
        PerfSpan::start("compile_preview_cached_font_from_last_layout_closure.total");

    let cache_key = {
        let last_layout = WorkerCompileCache::lock().layout_closure.last_key.clone();
        let mut preview_key_guard = WorkerCompileCache::lock(); let preview_key = &mut preview_key_guard.layout_closure.last_preview_key;
        if preview_key.is_none() {
            *preview_key = last_layout;
        }
        preview_key.clone().ok_or_else(|| {
            JsValue::from_str(
                "No primed preview layout closure. Call prime_preview_layout_closure_cache() first.",
            )
        })?
    };
    let (closure_subset, prepared_subset_key) = load_primed_closure_subset(
        &cache_key,
        "Primed preview layout closure key not found in cache.",
    )?;

    let current_base_epoch = FONT_CACHE_EPOCH.load(Ordering::Relaxed);
    let current_filter_epoch = FILTER_EPOCH.load(Ordering::Relaxed);
    let kerning_overlay_entries = snapshot_active_preview_kerning_entries(current_base_epoch);

    let mut preview_dirty_glyphs_for_cache: Option<Vec<SmolStr>> = None;
    let mut gpos_or_variation_mutated_by_preview = !kerning_overlay_entries.is_empty();
    let mut preview_touches_feature_variation = false;
    // Out-of-subset overlay layers (e.g. accented composites not present in the
    // compiled editing text) can never affect the subset TTF; drop them before
    // `fast_ttf_patch` eligibility checks so they never force a full-subset
    // `fontc` fallback.
    let (overlay_layers, overlay_is_compile_filter) =
        snapshot_closure_overlay_layers(current_base_epoch, &closure_subset);

    let mut filtered_font = {
        if !overlay_layers.is_empty() {
            let (skip_layers, anchors_changed_by_overlay, touches_feature_variation) =
                inspect_overlay_layers(
                    &prepared_subset_key,
                    current_filter_epoch,
                    current_base_epoch,
                    &overlay_layers,
                    !kerning_overlay_entries.is_empty(),
                );
            let effective_anchors_changed =
                anchors_changed_by_overlay && !skip_anchor_gpos_splice;
            preview_touches_feature_variation = touches_feature_variation;
            // CW-30: track raw `anchors_changed_by_overlay` (not `effective_anchors_changed`)
            // so a full-compile fallback with `skip_anchor_gpos_splice == true` still tags
            // its transient-anchor TTF as `PreviewAnchorOutlines` instead of `PreviewOutlines`.
            gpos_or_variation_mutated_by_preview |=
                anchors_changed_by_overlay || touches_feature_variation;
            match try_fast_patch_or_build_filtered_overlay(
                &prepared_subset_key,
                current_filter_epoch,
                current_base_epoch,
                &compilation_options,
                &closure_subset,
                &overlay_layers,
                &kerning_overlay_entries,
                &skip_layers,
                effective_anchors_changed,
                touches_feature_variation,
                overlay_is_compile_filter,
            )? {
                OverlayCompileOutcome::Patched(patched) => return Ok(Arc::new(patched)),
                OverlayCompileOutcome::Filtered(filtered, dirty_glyph_names) => {
                    preview_dirty_glyphs_for_cache = Some(dirty_glyph_names);
                    filtered
                }
            }
        } else if !kerning_overlay_entries.is_empty() {
            // Fast kerning preview path (LTR + RTL + all group members):
            // CW-110 / CW-171: Check `lookup_patchable_ttf_base_with_gpos_flag` BEFORE
            // `take_or_build_filtered_base_font_owned`, and in unified mode strip outlines
            // and drop `kerning_font` BEFORE `fontc::generate_font` runs.
            let current_compile_fp = options_compile_fingerprint(&compilation_options);
            let cached_base_ttf = lookup_patchable_ttf_base_with_gpos_flag(
                &prepared_subset_key,
                current_base_epoch,
                current_compile_fp,
                None,
                overlay_is_compile_filter,
                true,
            );
            let unified = crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed);
            if let Some((base_ttf, base_glyph_order, _)) = cached_base_ttf {
                if compilation_options.skip_features {
                    return Ok(base_ttf);
                }
                if unified {
                    // CW-190: Fast path for unified-mode live kerning preview:
                    // when `SUBSET_HEADER_CACHE` hits and there are no FIP-001
                    // booleans or smart composites, assemble without path outlines
                    // and run only metadata/Glyphs filters + in-place GPOS prep.
                    let features_epoch = WorkerCompileCache::lock().features_epoch;
                    if !subset_font_has_fip001_boolean(&prepared_subset_key) {
                        let shared_snap = if lock_unpoisoned(&FONT_CACHE).is_none() {
                            crate::model_bridge::SHARED_ACTIVE_FONT.load_full()
                        } else {
                            None
                        };
                        if let Some(mut fast_font) = shared_snap.as_deref().and_then(|shared| {
                            try_assemble_subset_from_header_cache(
                                shared,
                                &prepared_subset_key,
                                features_epoch,
                                false,
                            )
                        }) {
                            if !counterpunch_core::compile::font_has_smart_composites(&fast_font)
                                && fast_font.glyphs.iter().all(|g| g.exported)
                            {
                                sanitize_dangling_axis_references(&mut fast_font);
                                bake_automatic_sidebearing_offsets_in_font(
                                    &mut fast_font,
                                    &HashSet::new(),
                                );
                                let filters_ok = apply_glyphs_metadata_filters(
                                    &mut fast_font,
                                    compilation_options.skip_features,
                                )
                                .is_ok();
                                if filters_ok {
                                    let keep_anchors = font_has_exported_anchors(&fast_font);
                                    if let Some((gpos_font, gpos_opts)) = prepare_gpos_font_owned(
                                        fast_font,
                                        keep_anchors,
                                        &kerning_overlay_entries,
                                        &compilation_options,
                                    ) {
                                        if let Some(patched) = run_gpos_fontc_and_splice(
                                            gpos_font,
                                            gpos_opts,
                                            &base_ttf,
                                            &base_glyph_order,
                                            false,
                                        ) {
                                            return Ok(Arc::new(patched));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    let (owned, _, _, _) = take_or_build_filtered_base_font_owned(
                        &prepared_subset_key,
                        current_filter_epoch,
                        current_base_epoch,
                        &compilation_options,
                        &closure_subset,
                    )?;
                    let prepared = prepare_kerning_gpos_font(
                        &owned,
                        &kerning_overlay_entries,
                        &compilation_options,
                    );
                    if let Some((gpos_font, gpos_opts)) = prepared {
                        // CW-171: Release full-outline `owned` before GPOS `fontc::generate_font`.
                        drop(owned);
                        if let Some(patched) = run_gpos_fontc_and_splice(
                            gpos_font,
                            gpos_opts,
                            &base_ttf,
                            &base_glyph_order,
                            false,
                        ) {
                            return Ok(Arc::new(patched));
                        }
                        // Rare splice failure fallback: rebuild owned font for full compile.
                        load_filtered_base_font_with_kerning_overlay(
                            &prepared_subset_key,
                            current_filter_epoch,
                            current_base_epoch,
                            &compilation_options,
                            &closure_subset,
                            &kerning_overlay_entries,
                        )?
                    } else {
                        let mut kerning_font = owned;
                        apply_kerning_overlay_entries_to_filtered_subset_font(
                            &mut kerning_font,
                            &kerning_overlay_entries,
                        );
                        kerning_font
                    }
                } else {
                    let (arc, _) = get_or_populate_filtered_base_font(
                        &prepared_subset_key,
                        current_filter_epoch,
                        current_base_epoch,
                        &compilation_options,
                        &closure_subset,
                    )?;
                    if let Some(patched) = try_fast_patch_kerning_gpos(
                        &arc,
                        &kerning_overlay_entries,
                        &compilation_options,
                        &base_ttf,
                        &base_glyph_order,
                    ) {
                        return Ok(Arc::new(patched));
                    }
                    let mut kerning_font = (*arc).clone();
                    apply_kerning_overlay_entries_to_filtered_subset_font(
                        &mut kerning_font,
                        &kerning_overlay_entries,
                    );
                    kerning_font
                }
            } else {
                load_filtered_base_font_with_kerning_overlay(
                    &prepared_subset_key,
                    current_filter_epoch,
                    current_base_epoch,
                    &compilation_options,
                    &closure_subset,
                    &kerning_overlay_entries,
                )?
            }
        } else {
            let current_compile_fp = options_compile_fingerprint(&compilation_options);
            if let Some((base_ttf, _, _)) = lookup_patchable_ttf_base(
                &prepared_subset_key,
                current_base_epoch,
                current_compile_fp,
                None,
                overlay_is_compile_filter,
            ) {
                return Ok(base_ttf);
            }
            let (filtered, _, _, _) = take_or_build_filtered_base_font_owned(
                &prepared_subset_key,
                current_filter_epoch,
                current_base_epoch,
                &compilation_options,
                &closure_subset,
            )?;
            filtered
        }
    };
    if !kerning_overlay_entries.is_empty() && preview_dirty_glyphs_for_cache.is_some() {
        apply_kerning_overlay_entries_to_filtered_subset_font(
            &mut filtered_font,
            &kerning_overlay_entries,
        );
    }

    let mut fallback_compile_options = compilation_options.clone();
    if preview_dirty_glyphs_for_cache.is_some() {
        fallback_compile_options.skip_features = false;
        fallback_compile_options.skip_kerning = false;
    }

    clear_unified_pre_compile_caches(false);
    let compiled = compile_filtered_with_feature_debug_context(
        filtered_font,
        &fallback_compile_options,
        "compile_preview_cached_font_from_last_layout_closure",
    )?;
    // Populate LAST_COMPILED_TTF_CACHE on preview miss (e.g. after sparse
    // glyph hydration invalidated the previous cache) so nudges #2..#N all
    // hit the fast binary TTF patch path. Never overwrite an existing full
    // committed cache for the same (subset_key, base_epoch), and never store
    // a preview TTF whose GPOS or feature-variation glyphs/GSUB were mutated
    // (overlay_dirty_glyphs tracks base glyf glyphs only).
    let preview_kind = if !gpos_or_variation_mutated_by_preview {
        preview_dirty_glyphs_for_cache
            .map(|dirty_glyphs| CompiledTtfOverlayKind::PreviewOutlines { dirty_glyphs })
    } else if !preview_touches_feature_variation {
        if let Some(dirty_glyphs) = preview_dirty_glyphs_for_cache {
            Some(CompiledTtfOverlayKind::PreviewAnchorOutlines { dirty_glyphs })
        } else if !kerning_overlay_entries.is_empty() {
            Some(CompiledTtfOverlayKind::PreviewKerning)
        } else {
            None
        }
    } else {
        None
    };
    // CW-172: Move `compiled` directly into `Arc` without duplicating bytes via `to_vec()`.
    let compiled_arc = Arc::new(compiled);
    if let Some(kind) = preview_kind {
        store_preview_compiled_ttf_if_needed_arc(
            &prepared_subset_key,
            current_base_epoch,
            &fallback_compile_options,
            Arc::clone(&compiled_arc),
            kind,
        );
    }
    Ok(compiled_arc)
}

pub(crate) fn apply_kerning_overlay_entries_to_font_inner(
    font: &mut babelfont::Font,
    entries: &[PreviewKerningOverlayEntry],
    prune_to_retained: bool,
) {
    let retained: Option<HashSet<SmolStr>> = if prune_to_retained {
        Some(font.glyphs.iter().map(|g| g.name.clone()).collect())
    } else {
        None
    };
    for entry in entries {
        let key = (
            SmolStr::from(entry.first_key.as_str()),
            SmolStr::from(entry.second_key.as_str()),
        );
        if entry.value.is_some() {
            if let Some(ref retained_glyphs) = retained {
                if !kerning_pair_retained(
                    entry.is_rtl,
                    &key.0,
                    &key.1,
                    retained_glyphs,
                    |name| font.first_kern_groups.contains_key(name),
                    |name| font.second_kern_groups.contains_key(name),
                ) {
                    continue;
                }
            }
        }
        let Some(master) = font.masters.iter_mut().find(|m| m.id == entry.master_id) else {
            continue;
        };
        let target = if entry.is_rtl {
            &mut master.kerning_rtl
        } else {
            &mut master.kerning
        };
        match entry.value {
            Some(val) => {
                target.insert(key, val);
            }
            None => {
                target.shift_remove(&key);
            }
        }
    }
}

pub(crate) fn apply_kerning_overlay_entries_to_font(
    font: &mut babelfont::Font,
    entries: &[PreviewKerningOverlayEntry],
) {
    apply_kerning_overlay_entries_to_font_inner(font, entries, false);
}

pub(crate) fn apply_kerning_overlay_entries_to_filtered_subset_font(
    font: &mut babelfont::Font,
    entries: &[PreviewKerningOverlayEntry],
) {
    apply_kerning_overlay_entries_to_font_inner(font, entries, true);
}

pub(crate) fn drop_preview_kerning_ttf_cache() {
    let mut ttf_guard_guard = WorkerCompileCache::lock(); let ttf_guard = &mut ttf_guard_guard.compiled_ttf;
    if ttf_guard.as_ref().is_some_and(|entry| {
        matches!(
            entry.overlay,
            CompiledTtfOverlayKind::PreviewKerning
                | CompiledTtfOverlayKind::PreviewAnchorOutlines { .. }
        )
    }) {
        *ttf_guard = None;
    }
}

/// Set transient live-drag / keyboard-burst kerning pair overrides without
/// mutating Y.Doc or invalidating authoritative font caches.
#[wasm_bindgen]
pub fn set_preview_kerning_overlay(entries_json: &str) -> Result<String, JsValue> {
    let entries: Vec<PreviewKerningOverlayEntry> =
        serde_json::from_str(entries_json).map_err(|e| {
            JsValue::from_str(&format!("set_preview_kerning_overlay: parse failed: {}", e))
        })?;
    let count = entries.len();
    let current_epoch = FONT_CACHE_EPOCH.load(Ordering::Relaxed);
    *lock_unpoisoned(&PREVIEW_KERNING_OVERLAY) = if entries.is_empty() {
        None
    } else {
        Some(PreviewKerningOverlay {
            base_font_cache_epoch: current_epoch,
            entries,
        })
    };
    if count == 0 {
        drop_preview_kerning_ttf_cache();
    }
    Ok(format!("{{\"count\":{}}}", count))
}

/// Drop transient live kerning preview overrides.
#[wasm_bindgen]
pub fn clear_preview_kerning_overlay() {
    *lock_unpoisoned(&PREVIEW_KERNING_OVERLAY) = None;
    drop_preview_kerning_ttf_cache();
}

/// Drop all transient live-drag preview overlay state.
#[wasm_bindgen]
pub fn clear_preview_layer_overlay() {
    clear_preview_overlay_internal();
}
