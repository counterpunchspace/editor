//! Production `fontc` compilation pipeline for `counterpunch-core`.
//!
//! Runs the exact Counterpunch filter pipeline (background strip, relative
//! `=+/-=` automatic composite offset bake, `Fip001Boolean`, `DropIncompatiblePaths`,
//! `RewriteSmartAxes`, `RetainGlyphs`, `GlyphsNumberValue`, `GlyphsData`,
//! `GlyphsStylisticSetLabel`, `GlyphsBracketLayers`) before invoking
//! `BabelfontIrSource::compile`.

use crate::error::{CoreError, CoreResult};
use crate::handles::FontHandle;
use crate::metrics::to_compile_drawing;
use crate::recomposition::is_automatic_aligned_drawing;
use crate::session::SessionArena;
use babelfont::convertors::fontir::{BabelfontIrSource, CompilationOptions};
use babelfont::filters::{
    DropIncompatiblePaths, Fip001Boolean, FontFilter as _, GlyphsBracketLayers, GlyphsData,
    GlyphsNumberValue, GlyphsStylisticSetLabel, RetainGlyphs, RewriteSmartAxes,
};
use smol_str::SmolStr;
use std::collections::{HashMap, HashSet};

/// Options for compiling a `FontHandle` to TTF/OTF bytes via `fontc`.
#[derive(Debug, Clone, Default)]
pub struct CompileRequest {
    /// Optional glyph subset (when `None`, compiles all exported glyphs).
    pub subset_glyphs: Option<Vec<String>>,
    /// Skip OpenType feature compilation (fast outline-only compile).
    pub skip_features: bool,
    /// Emit VARC table for smart components.
    pub produce_varc_table: bool,
    /// Optional extra OpenType feature code appended for this compile only.
    pub feature_overlay: Option<String>,
}

/// Materialize a `babelfont::Font` snapshot from `arena` for compilation
/// (pre-subsetting with `.notdef` and component closure when `request.subset_glyphs`
/// is set) so callers can drop any arena lock / Python GIL before running `fontc`.
pub fn materialize_for_compile(
    arena: &SessionArena,
    handle: FontHandle,
    request: &CompileRequest,
) -> CoreResult<babelfont::Font> {
    // CW-25: When `skip_features` is false, keep the full glyph universe so
    // `RetainGlyphs`/`SubsetLayout` has the complete `old_glyphs` set when
    // parsing `font.features` before subsetting.
    let subset_set: Option<HashSet<SmolStr>> = if request.skip_features {
        request.subset_glyphs.as_ref().map(|names| {
            let mut set: HashSet<SmolStr> = names.iter().map(SmolStr::new).collect();
            set.insert(SmolStr::new(".notdef"));
            if let Ok(layer) = arena.layer(handle) {
                let roots: Vec<SmolStr> = set.iter().cloned().collect();
                for name in crate::layer::collect_component_closure_with(&roots, false, |n| {
                    layer.get_glyph(n)
                }) {
                    set.insert(SmolStr::new(name));
                }
            }
            set
        })
    } else {
        None
    };

    arena.materialize_font(handle, subset_set.as_ref())
}

/// Compile a live font or speculative `FontDelta` clone directly to binary TTF bytes.
#[cfg(test)]
pub fn compile_font_handle(
    arena: &SessionArena,
    handle: FontHandle,
    request: &CompileRequest,
) -> CoreResult<Vec<u8>> {
    let font = materialize_for_compile(arena, handle, request)?;
    compile_materialized_font(font, request)
}

/// Strip dangling references to axes that no longer exist in `font.axes`
/// (CW-14 / CW-256). Deleting an axis can leave stale axis tags in master/instance
/// locations, cross-axis mappings, free-drawing `layer.location` maps, and
/// positional `axisRules` arrays on feature-variation layers, which otherwise
/// cause `fontir` / `fontdrasil` to fail with `UnknownAxis` or
/// `BadGlyph(DuplicateLocation)`.
pub fn sanitize_dangling_axis_references(font: &mut babelfont::Font) {
    let valid_tags: HashSet<babelfont::Tag> = font.axes.iter().map(|axis| axis.tag).collect();
    let axis_count = font.axes.len();

    for master in &mut font.masters {
        master.location.retain(|tag, _| valid_tags.contains(tag));
    }
    for instance in &mut font.instances {
        instance.location.retain(|tag, _| valid_tags.contains(tag));
    }
    font.cross_axis_mappings.retain_mut(|mapping| {
        mapping.input.retain(|tag, _| valid_tags.contains(tag));
        mapping.output.retain(|tag, _| valid_tags.contains(tag));
        mapping.input.iter().next().is_some() && mapping.output.iter().next().is_some()
    });

    let master_locations: HashMap<String, fontdrasil::coords::DesignLocation> = font
        .masters
        .iter()
        .map(|master| (master.id.clone(), master.location.clone()))
        .collect();
    let drasil_axes = font.fontdrasil_axes().ok();

    let normalize = |loc: &fontdrasil::coords::DesignLocation|
     -> Option<fontdrasil::coords::NormalizedLocation> {
        drasil_axes
            .as_ref()
            .and_then(|axes| loc.to_normalized(axes).ok())
    };

    let effective_normalized_loc =
        |layer: &babelfont::Layer| -> Option<fontdrasil::coords::NormalizedLocation> {
            let loc = if let Some(loc) = layer.location.as_ref() {
                Some(loc)
            } else {
                match &layer.master {
                    babelfont::LayerType::DefaultForMaster(id) => master_locations.get(id),
                    babelfont::LayerType::AssociatedWithMaster(id)
                        if layer.is_feature_variation() =>
                    {
                        master_locations.get(id)
                    }
                    _ => None,
                }
            }?;
            normalize(loc)
        };

    let layer_group_key = |layer: &babelfont::Layer| -> Option<String> {
        layer
            .feature_variation_rules()
            .map(|rules| serde_json::to_string(rules).unwrap_or_default())
    };

    for glyph in font.glyphs.iter_mut() {
        glyph.layers.retain_mut(|layer| {
            let mut drop_layer = false;
            if let Some(mut attrs) = layer
                .format_specific
                .remove(babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY)
            {
                if let Some(rules) = attrs
                    .as_object_mut()
                    .and_then(|obj| obj.get_mut("axisRules"))
                    .and_then(|rules| rules.as_array_mut())
                {
                    if rules.len() > axis_count {
                        rules.truncate(axis_count);
                    }
                    while rules
                        .last()
                        .and_then(|entry| entry.as_object())
                        .is_some_and(|obj| obj.is_empty())
                    {
                        rules.pop();
                    }
                    if rules.is_empty()
                        && !layer.is_background
                        && matches!(layer.master, babelfont::LayerType::AssociatedWithMaster(_))
                    {
                        drop_layer = true;
                    }
                }
                if !drop_layer {
                    layer.format_specific.insert(
                        babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(),
                        attrs,
                    );
                }
            }
            !drop_layer
        });

        let mut stripped_indices: Vec<usize> = Vec::new();
        for (idx, layer) in glyph.layers.iter_mut().enumerate() {
            if let Some(loc) = layer.location.as_mut() {
                if loc.iter().any(|(tag, _)| !valid_tags.contains(tag)) {
                    loc.retain(|tag, _| valid_tags.contains(tag));
                    if loc.iter().next().is_none() {
                        layer.location = None;
                    } else {
                        stripped_indices.push(idx);
                    }
                }
            }
        }

        if !stripped_indices.is_empty() {
            let stripped_set: HashSet<usize> = stripped_indices.iter().copied().collect();
            let mut claimed: HashMap<
                Option<String>,
                HashSet<fontdrasil::coords::NormalizedLocation>,
            > = HashMap::new();
            for (idx, layer) in glyph.layers.iter().enumerate() {
                if layer.is_background {
                    continue;
                }
                let is_default_master =
                    matches!(layer.master, babelfont::LayerType::DefaultForMaster(_));
                if stripped_set.contains(&idx) && !is_default_master {
                    continue;
                }
                if let Some(norm) = effective_normalized_loc(layer) {
                    claimed
                        .entry(layer_group_key(layer))
                        .or_default()
                        .insert(norm);
                }
            }
            for idx in stripped_indices {
                let layer = &glyph.layers[idx];
                if layer.is_background
                    || matches!(layer.master, babelfont::LayerType::DefaultForMaster(_))
                {
                    continue;
                }
                let group = layer_group_key(layer);
                let collides = layer
                    .location
                    .as_ref()
                    .and_then(normalize)
                    .is_some_and(|norm| !claimed.entry(group).or_default().insert(norm));
                if collides {
                    glyph.layers[idx].location = None;
                }
            }
        }
    }
}

/// Return `true` when `font` defines any smart component axes or smart composite
/// layers that require `RewriteSmartAxes` for VARC export (CW-61).
pub fn font_has_smart_composites(font: &babelfont::Font) -> bool {
    font.glyphs.iter().any(|g| {
        !g.component_axes.is_empty() || g.layers.iter().any(|l| l.is_smart_composite())
    })
}

pub fn can_compile_already_filtered(font: &babelfont::Font, options: &CompilationOptions) -> bool {
    if !font.cross_axis_mappings.is_empty() || !font.variation_sequences.is_empty() {
        return false;
    }
    if font
        .format_specific
        .get("com.counterpunch.cmap.symbolEncoding")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return false;
    }
    if options.produce_varc_table
        && font
            .glyphs
            .iter()
            .any(|g| g.layers.iter().any(|l| l.is_smart_composite()))
    {
        return false;
    }
    true
}

/// Compile an already-materialized `babelfont::Font` to binary TTF bytes via `fontc`.
pub fn compile_materialized_font(
    mut font: babelfont::Font,
    request: &CompileRequest,
) -> CoreResult<Vec<u8>> {
    // Before the filters, which may take a cycle apart.
    babelfont::component_cycles::check_component_cycles(&font)
        .map_err(|e| CoreError::Compile(e.to_string()))?;
    // CW-18 / CW-25: Compute `request.subset_glyphs` (plus component closure + `.notdef`)
    // without raw `font.glyphs.0.retain(...)` so `RetainGlyphs`/`SubsetLayout` sees
    // the full `old_glyphs` universe when subsetting OpenType features and kerning.
    let subset_keep: Option<HashSet<SmolStr>> = request.subset_glyphs.as_ref().map(|names| {
        let mut keep: HashSet<SmolStr> = names.iter().map(SmolStr::new).collect();
        keep.insert(SmolStr::new(".notdef"));
        let roots: Vec<SmolStr> = keep.iter().cloned().collect();
        for name in
            crate::layer::collect_component_closure_with(&roots, false, |n| font.glyphs.get(n))
        {
            keep.insert(SmolStr::new(name));
        }
        keep
    });

    sanitize_dangling_axis_references(&mut font);

    // Bake drawing horizontal offsets into visual coordinates before automatic-composite baking.
    crate::metrics::bake_drawing_offsets_in_font(&mut font);

    // Bake relative `=+/-=` metrics-key offsets on automatic composites and drop background layers.
    // CW-19: Only clone `glyph` when at least one layer is an automatic aligned composite.
    for glyph in font.glyphs.0.iter_mut() {
        glyph.layers.retain(|l| !l.is_background);
        if glyph.layers.iter().any(is_automatic_aligned_drawing) {
            let glyph_snapshot = glyph.clone();
            for layer in glyph.layers.iter_mut() {
                if is_automatic_aligned_drawing(layer) {
                    *layer = to_compile_drawing(&glyph_snapshot, layer, true);
                }
            }
        }
    }

    if request.skip_features {
        font.features = babelfont::Features::default();
    } else if let Some(extra) = &request.feature_overlay {
        if !extra.trim().is_empty() {
            if let Ok(code) =
                serde_json::from_value(serde_json::json!({"code": extra, "automatic": false}))
            {
                font.features
                    .prefixes
                    .insert(SmolStr::new("__cp_overlay"), code);
            }
        }
    }

    // Production filter pipeline
    crate::expand_strokes::ExpandStrokes::new(Vec::new())
        .apply(&mut font)
        .map_err(|e| CoreError::Compile(format!("ExpandStrokes failed: {e:?}")))?;

    crate::inktrap::apply_inktraps_to_font(&mut font);

    Fip001Boolean
        .apply(&mut font)
        .map_err(|e| CoreError::Compile(format!("Fip001Boolean failed: {e:?}")))?;

    DropIncompatiblePaths::new(Vec::<String>::new())
        .apply(&mut font)
        .map_err(|e| CoreError::Compile(format!("DropIncompatiblePaths failed: {e:?}")))?;

    if request.produce_varc_table && font_has_smart_composites(&font) {
        RewriteSmartAxes
            .apply(&mut font)
            .map_err(|e| CoreError::Compile(format!("RewriteSmartAxes failed: {e:?}")))?;
    }

    if subset_keep.is_some() || font.glyphs.iter().any(|g| !g.exported) {
        let keep: Vec<String> = font
            .glyphs
            .iter()
            .filter(|g| {
                g.exported
                    && subset_keep
                        .as_ref()
                        .map_or(true, |set| set.contains(&g.name))
            })
            .map(|g| g.name.to_string())
            .collect();
        RetainGlyphs::new(keep)
            .apply(&mut font)
            .map_err(|e| CoreError::Compile(format!("RetainGlyphs failed: {e:?}")))?;
    }

    if !request.skip_features
        && font
            .format_specific
            .contains_key("com.schriftgestalt.Glyphs.numberNames")
    {
        GlyphsNumberValue
            .apply(&mut font)
            .map_err(|e| CoreError::Compile(format!("GlyphsNumberValue failed: {e:?}")))?;
    }

    GlyphsData
        .apply(&mut font)
        .map_err(|e| CoreError::Compile(format!("GlyphsData failed: {e:?}")))?;
    GlyphsStylisticSetLabel
        .apply(&mut font)
        .map_err(|e| CoreError::Compile(format!("GlyphsStylisticSetLabel failed: {e:?}")))?;
    GlyphsBracketLayers::new(vec![])
        .apply(&mut font)
        .map_err(|e| CoreError::Compile(format!("GlyphsBracketLayers failed: {e:?}")))?;
    suffix_bracket_layer_production_names(&mut font);

    let mut opts = CompilationOptions::default();
    opts.skip_features = request.skip_features;
    opts.produce_varc_table = request.produce_varc_table;

    // CW-37: Skip duplicate 8-filter + double FEA AST parse in `BabelfontIrSource::compile`
    // whenever no rare post-compile table (avar2, cmap14, symbolEncoding, VARC smart composites)
    // is needed.
    if can_compile_already_filtered(&font, &opts) {
        BabelfontIrSource::compile_filtered(font, opts)
            .map_err(|e| CoreError::Compile(format!("fontc compilation failed: {e:?}")))
    } else {
        BabelfontIrSource::compile(font, opts)
            .map_err(|e| CoreError::Compile(format!("fontc compilation failed: {e:?}")))
    }
}

const GLYPHS_GLYPH_METRIC_LEFT_KEY: &str = "metric_left";
const GLYPHS_LAYER_METRIC_LEFT_KEY: &str = "com.schriftgestalt.Glyphs.metricLeft";

pub use crate::metrics::{
    component_has_explicit_automatic_alignment,
    format_specific_metric_string as format_specific_string,
    parse_automatic_sidebearing_delta,
};

pub fn layer_is_automatic_aligned(layer: &babelfont::Layer) -> bool {
    if layer.shapes.is_empty() {
        return false;
    }
    let mut saw_component = false;
    for shape in &layer.shapes {
        match shape {
            babelfont::Shape::Component(component) => {
                saw_component = true;
                if !component_has_explicit_automatic_alignment(component) {
                    return false;
                }
            }
            babelfont::Shape::Path(_) => return false,
            babelfont::Shape::FormatSpecific(_) => {}
        }
    }
    saw_component
}

pub fn automatic_left_sidebearing_delta(
    layer: &babelfont::Layer,
    glyph_left_key: &Option<String>,
) -> f64 {
    format_specific_string(&layer.format_specific, GLYPHS_LAYER_METRIC_LEFT_KEY)
        .or_else(|| glyph_left_key.clone())
        .as_deref()
        .and_then(parse_automatic_sidebearing_delta)
        .unwrap_or(0.0)
}

pub fn bake_automatic_sidebearing_offset_on_layer(
    layer: &mut babelfont::Layer,
    glyph_left_key: &Option<String>,
) {
    crate::metrics::bake_drawing_offset_on_layer(layer);
    if !layer_is_automatic_aligned(layer) {
        return;
    }
    let left_delta = automatic_left_sidebearing_delta(layer, glyph_left_key);
    if left_delta.abs() <= f64::EPSILON {
        return;
    }
    for shape in &mut layer.shapes {
        if let babelfont::Shape::Component(component) = shape {
            component.transform.translation.0 += left_delta;
        }
    }
}

/// Local-only compile-read bake of drawing offsets and logical automatic `=+/-=` layers.
pub fn bake_automatic_sidebearing_offsets_in_font(
    font: &mut babelfont::Font,
    skip_layers: &HashSet<(&str, &str)>,
) {
    let has_skips = !skip_layers.is_empty();
    for glyph in font.glyphs.iter_mut() {
        let mut glyph_left_key: Option<Option<String>> = None;
        for layer in &mut glyph.layers {
            if has_skips {
                if let Some(layer_id) = layer.id.as_deref() {
                    if skip_layers.contains(&(glyph.name.as_str(), layer_id)) {
                        continue;
                    }
                }
            }
            crate::metrics::bake_drawing_offset_on_layer(layer);
            if !layer_is_automatic_aligned(layer) {
                continue;
            }
            let left_key = glyph_left_key.get_or_insert_with(|| {
                format_specific_string(&glyph.format_specific, GLYPHS_GLYPH_METRIC_LEFT_KEY)
            });
            bake_automatic_sidebearing_offset_on_layer(layer, left_key);
        }
    }
}

/// CW-217: `GlyphsBracketLayers` clones `production_name` verbatim from the base
/// glyph onto synthesized `<base>.VAR.<n>` alternate glyphs. Suffix each
/// alternate's `production_name` with `.VAR.<n>` so `fontir` / `post` never
/// collide on duplicate production names.
pub fn suffix_bracket_layer_production_names(font: &mut babelfont::Font) {
    for glyph in font.glyphs.iter_mut() {
        let Some((_, var_suffix)) = glyph.name.as_str().split_once(".VAR.") else {
            continue;
        };
        if let Some(prod) = glyph.production_name.as_deref() {
            if !prod.contains(".VAR.") {
                glyph.production_name = Some(smol_str::SmolStr::from(format!(
                    "{prod}.VAR.{var_suffix}"
                )));
            }
        }
    }
}

/// CW-162 / CW-220: Strip known large editor-only font-level `format_specific` keys while
/// preserving all compile/filter-relevant font metadata (`com.schriftgestalt.Glyphs.*`,
/// custom parameters, kerningRTL, etc.).
pub fn is_non_compile_font_format_specific_key(key: &str) -> bool {
    key == "com.counterpunch.tabs"
        || key == "com.schriftgestalt.Glyphs.displayStrings"
        || key == "com.schriftgestalt.Glyphs.userData"
        || key.starts_with("fuzz.")
        || key.starts_with("norad.")
}

/// CW-183: Canonical predicate for glyph/layer `format_specific` keys that affect
/// compilation or filtering and must be retained in compile/subset caches and
/// pre-hydration memory-release publishes into `SHARED_ACTIVE_FONT`.
pub fn is_compile_relevant_glyph_or_layer_fs_key(key: &str) -> bool {
    key == babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY
        || key == "metric_left"
        || key == "metric_right"
        || key == "fip001-boolean"
        || key == "com.counterpunch.pen"
        || (key.starts_with("com.schriftgestalt.Glyphs.")
            && key != "com.schriftgestalt.Glyphs.userData"
            && key != "com.schriftgestalt.Glyphs.layer.userData"
            && key != "com.schriftgestalt.Glyphs.displayStrings")
}

/// CW-223: Clone only compile/filter-relevant glyph or layer `format_specific` keys.
pub fn clone_compile_relevant_format_specific(
    fs: &babelfont::FormatSpecific,
) -> babelfont::FormatSpecific {
    if babelfont::FormatSpecific::is_empty(fs) {
        return babelfont::FormatSpecific::default();
    }
    let mut out = babelfont::FormatSpecific::default();
    for (k, v) in fs.iter() {
        if is_compile_relevant_glyph_or_layer_fs_key(k.as_str()) {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

/// CW-223: Clone a `babelfont::Layer` with caller-supplied `guides`, `shapes`, and `format_specific`.
pub fn clone_layer_with(
    layer: &babelfont::Layer,
    guides: Vec<babelfont::Guide>,
    shapes: Vec<babelfont::Shape>,
    format_specific: babelfont::FormatSpecific,
) -> babelfont::Layer {
    babelfont::Layer {
        width: layer.width,
        offset: layer.offset,
        name: layer.name.clone(),
        id: layer.id.clone(),
        master: layer.master.clone(),
        guides,
        shapes,
        anchors: layer.anchors.clone(),
        color: layer.color,
        layer_index: layer.layer_index,
        is_background: layer.is_background,
        background_layer_id: layer.background_layer_id.clone(),
        location: layer.location.clone(),
        smart_component_location: layer.smart_component_location.clone(),
        active: layer.active,
        vertical_advance: layer.vertical_advance,
        vertical_origin: layer.vertical_origin,
        format_specific,
    }
}

/// CW-223: Clone a `babelfont::Glyph` with caller-supplied `layers` and `format_specific`.
pub fn clone_glyph_with(
    glyph: &babelfont::Glyph,
    layers: Vec<babelfont::Layer>,
    format_specific: babelfont::FormatSpecific,
) -> babelfont::Glyph {
    babelfont::Glyph {
        name: glyph.name.clone(),
        production_name: glyph.production_name.clone(),
        category: glyph.category.clone(),
        codepoints: glyph.codepoints.clone(),
        layers,
        exported: glyph.exported,
        direction: glyph.direction,
        component_axes: glyph.component_axes.clone(),
        format_specific,
    }
}

pub fn shape_has_fip001_boolean(shape: &babelfont::Shape) -> bool {
    match shape {
        babelfont::Shape::Path(path) => {
            babelfont::filters::path_is_subtraction(path)
                || path.format_specific.contains_key("fip001-boolean")
        }
        babelfont::Shape::Component(comp) => comp.format_specific.contains_key("fip001-boolean"),
        babelfont::Shape::FormatSpecific(fs) => fs.contains_key("fip001-boolean"),
    }
}

pub fn font_has_fip001_boolean(font: &babelfont::Font) -> bool {
    font.glyphs.iter().any(|glyph| {
        glyph
            .layers
            .iter()
            .any(|layer| layer.shapes.iter().any(shape_has_fip001_boolean))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handles::FontOpenOptions;

    #[test]
    fn cw217_suffix_bracket_layer_production_names_preserves_var_suffix() {
        let mut font = babelfont::Font::new();
        let mut base = babelfont::Glyph::new("dollar");
        base.production_name = Some("uni0024".into());
        font.glyphs.push(base);

        let mut alt = babelfont::Glyph::new("dollar.VAR.1");
        alt.production_name = Some("uni0024".into());
        font.glyphs.push(alt);

        let mut already = babelfont::Glyph::new("cent.VAR.2");
        already.production_name = Some("uni00A2.VAR.2".into());
        font.glyphs.push(already);

        let mut no_prod = babelfont::Glyph::new("euro.VAR.1");
        no_prod.production_name = None;
        font.glyphs.push(no_prod);

        suffix_bracket_layer_production_names(&mut font);

        assert_eq!(font.glyphs.get("dollar").unwrap().production_name.as_deref(), Some("uni0024"));
        assert_eq!(
            font.glyphs.get("dollar.VAR.1").unwrap().production_name.as_deref(),
            Some("uni0024.VAR.1")
        );
        assert_eq!(
            font.glyphs.get("cent.VAR.2").unwrap().production_name.as_deref(),
            Some("uni00A2.VAR.2")
        );
        assert_eq!(font.glyphs.get("euro.VAR.1").unwrap().production_name, None);
    }

    #[test]
    fn cw13_component_cycle_fails_to_compile_and_names_the_glyphs() {
        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "m1", Default::default());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        master.metrics.insert(babelfont::MetricType::Descender, -200);
        font.masters.push(master);
        for (name, used) in [("A", "B"), ("B", "A")] {
            let mut glyph = babelfont::Glyph::new(name);
            glyph.exported = name == "A";
            let mut layer = babelfont::Layer::new(500.0);
            layer.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
            layer.shapes.push(babelfont::Shape::Component(babelfont::Component {
                reference: used.into(),
                ..Default::default()
            }));
            glyph.layers.push(layer);
            font.glyphs.push(glyph);
        }
        let error = compile_materialized_font(font, &CompileRequest::default()).unwrap_err();
        assert!(error.to_string().contains("A → B → A"), "{error}");
    }

    #[test]
    fn subset_compile_with_features_referencing_excluded_glyph_succeeds() {
        let mut font = babelfont::Font::new();
        font.upm = 1000;
        let mut master = babelfont::Master::new("Regular", "m1", Default::default());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        master.metrics.insert(babelfont::MetricType::Descender, -200);
        font.masters.push(master);

        let make_glyph = |name: &str, cp: Option<u32>| {
            let mut g = babelfont::Glyph::new(name);
            g.exported = true;
            if let Some(c) = cp {
                g.codepoints.push(c);
            }
            let mut l = babelfont::Layer::new(500.0);
            l.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
            g.layers.push(l);
            g
        };

        font.glyphs.push(make_glyph(".notdef", None));
        font.glyphs.push(make_glyph("a", Some(0x0061)));
        font.glyphs.push(make_glyph("a.alt", None));
        let fea_code = serde_json::from_value(serde_json::json!({
            "code": "sub a by a.alt;\n",
            "automatic": false
        }))
        .unwrap();
        font.features.features.push((SmolStr::new("ss01"), fea_code));

        let mut arena = SessionArena::new();
        let handle = arena.open_font(font, FontOpenOptions::live_editable(false));
        let bytes = compile_font_handle(
            &arena,
            handle,
            &CompileRequest {
                subset_glyphs: Some(vec!["a".to_string()]),
                skip_features: false,
                ..Default::default()
            },
        )
        .expect("subset compile with feature referencing excluded glyph should succeed");
        assert!(bytes.len() > 100);
    }

    fn zero_head_timestamps_for_test(mut font_data: Vec<u8>) -> Vec<u8> {
        let sfnt_checksum = |bytes: &[u8]| -> u32 {
            bytes.chunks(4).fold(0u32, |sum, chunk| {
                let mut word = [0u8; 4];
                word[..chunk.len()].copy_from_slice(chunk);
                sum.wrapping_add(u32::from_be_bytes(word))
            })
        };
        let num_tables = u16::from_be_bytes([font_data[4], font_data[5]]) as usize;
        let head_tag = u32::from_be_bytes(*b"head").to_be_bytes();
        for i in 0..num_tables {
            let entry_offset = 12 + i * 16;
            if font_data[entry_offset..entry_offset + 4] == head_tag {
                let table_offset = u32::from_be_bytes([
                    font_data[entry_offset + 8],
                    font_data[entry_offset + 9],
                    font_data[entry_offset + 10],
                    font_data[entry_offset + 11],
                ]) as usize;
                let table_len = u32::from_be_bytes([
                    font_data[entry_offset + 12],
                    font_data[entry_offset + 13],
                    font_data[entry_offset + 14],
                    font_data[entry_offset + 15],
                ]) as usize;
                // Zero checkSumAdjustment (8..12) and created/modified timestamps (20..36)
                font_data[table_offset + 8..table_offset + 12].fill(0);
                font_data[table_offset + 20..table_offset + 36].fill(0);
                let head_cs = sfnt_checksum(&font_data[table_offset..table_offset + table_len]);
                font_data[entry_offset + 4..entry_offset + 8]
                    .copy_from_slice(&head_cs.to_be_bytes());
                let font_cs = sfnt_checksum(&font_data);
                let adjustment = 0xB1B0AFBAu32.wrapping_sub(font_cs);
                font_data[table_offset + 8..table_offset + 12]
                    .copy_from_slice(&adjustment.to_be_bytes());
                break;
            }
        }
        font_data
    }

    #[test]
    fn cw37_compile_materialized_font_matches_babelfont_ir_source_compile_byte_for_byte() {
        let mut font = babelfont::Font::new();
        font.upm = 1000;
        let mut master = babelfont::Master::new("Regular", "m1", Default::default());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        master.metrics.insert(babelfont::MetricType::Descender, -200);
        font.masters.push(master);

        let make_glyph = |name: &str, cp: Option<u32>, exported: bool| {
            let mut g = babelfont::Glyph::new(name);
            g.exported = exported;
            if let Some(c) = cp {
                g.codepoints.push(c);
            }
            let mut l = babelfont::Layer::new(500.0);
            l.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
            g.layers.push(l);
            g
        };

        font.glyphs.push(make_glyph(".notdef", None, true));
        font.glyphs.push(make_glyph("a", Some(0x0061), true));
        font.glyphs.push(make_glyph("a.alt", None, true));
        font.glyphs.push(make_glyph("_helper", None, false));
        let fea_code = serde_json::from_value(serde_json::json!({
            "code": "sub a by a.alt;\n",
            "automatic": false
        }))
        .unwrap();
        font.features.features.push((SmolStr::new("ss01"), fea_code));

        let opts = CompilationOptions::default();
        assert!(can_compile_already_filtered(&font, &opts));

        let fast_ttf = zero_head_timestamps_for_test(
            compile_materialized_font(font.clone(), &CompileRequest::default())
                .expect("CW-37 direct fontc compile_materialized_font"),
        );
        let ref_ttf = zero_head_timestamps_for_test(
            BabelfontIrSource::compile(font, opts).expect("reference BabelfontIrSource::compile"),
        );

        assert_eq!(
            fast_ttf, ref_ttf,
            "CW-37: direct fontc::generate_font in compile_materialized_font must match BabelfontIrSource::compile byte-for-byte"
        );
    }

    #[test]
    fn cw4_compile_materialized_font_bakes_automatic_left_offset_once() {
        use babelfont::{Component, Node, NodeType, Path, Shape};
        use read_fonts::{FontRef, TableProvider};

        let mut font = babelfont::Font::new();
        font.upm = 1000;
        let mut master = babelfont::Master::new("Regular", "m1", Default::default());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        master.metrics.insert(babelfont::MetricType::Descender, -200);
        font.masters.push(master);

        let mut notdef = babelfont::Glyph::new(".notdef");
        notdef.exported = true;
        let mut notdef_layer = babelfont::Layer::new(500.0);
        notdef_layer.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        notdef.layers.push(notdef_layer);
        font.glyphs.push(notdef);

        // Base glyph "A" with a simple closed triangle whose x_min = 50, x_max = 150.
        let mut glyph_a = babelfont::Glyph::new("A");
        glyph_a.exported = true;
        glyph_a.codepoints.push(0x0041);
        let mut layer_a = babelfont::Layer::new(200.0);
        layer_a.id = Some("m1".to_string());
        layer_a.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        layer_a.shapes.push(Shape::Path(Path {
            nodes: vec![
                Node {
                    x: 50.0,
                    y: 0.0,
                    nodetype: NodeType::Line,
                    smooth: false,
                    ..Default::default()
                },
                Node {
                    x: 150.0,
                    y: 0.0,
                    nodetype: NodeType::Line,
                    smooth: false,
                    ..Default::default()
                },
                Node {
                    x: 100.0,
                    y: 700.0,
                    nodetype: NodeType::Line,
                    smooth: false,
                    ..Default::default()
                },
            ],
            closed: true,
            ..Default::default()
        }));
        glyph_a.layers.push(layer_a);
        font.glyphs.push(glyph_a);

        // Automatic-aligned composite "A.comp" with metric_left = "=+25" and alignment == 1.
        let mut glyph_comp = babelfont::Glyph::new("A.comp");
        glyph_comp.exported = true;
        glyph_comp.codepoints.push(0x0042);
        glyph_comp.format_specific.insert(
            GLYPHS_GLYPH_METRIC_LEFT_KEY.to_string(),
            serde_json::json!("=+25"),
        );
        let mut layer_comp = babelfont::Layer::new(225.0);
        layer_comp.id = Some("m1".to_string());
        layer_comp.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        let mut comp = Component {
            reference: SmolStr::new("A"),
            ..Default::default()
        };
        comp.format_specific.insert(
            crate::metrics::COMPONENT_ALIGNMENT_KEY.to_string(),
            serde_json::json!(1),
        );
        layer_comp.shapes.push(Shape::Component(comp));
        glyph_comp.layers.push(layer_comp);
        font.glyphs.push(glyph_comp);

        let ttf = compile_materialized_font(font, &CompileRequest::default())
            .expect("CW-4: compile_materialized_font should succeed");
        let font_ref = FontRef::new(&ttf).expect("valid compiled TTF");
        let cmap = font_ref.cmap().expect("cmap table");
        let loca = font_ref.loca(None).expect("loca table");
        let glyf = font_ref.glyf().expect("glyf table");

        let gid_comp = cmap.map_codepoint(0x0042u32).expect("A.comp in cmap");
        let compiled_glyph = loca
            .get_glyf(gid_comp, &glyf)
            .expect("loca lookup")
            .expect("A.comp has glyf entry");

        // Base A has x_min = 50. With metric_left = "=+25" baked ONCE, A.comp x_min must be 75
        // (not 100 from double-baking).
        assert_eq!(
            compiled_glyph.x_min(),
            75,
            "CW-4: automatic left offset must be baked once (+25 -> x_min 75), not twice (+50 -> 100)"
        );
    }

    #[test]
    fn cw14_automatic_left_sidebearing_delta_normalizes_bare_layer_metrics_keys() {
        let mut layer = babelfont::Layer::new(500.0);
        layer.format_specific.insert(
            GLYPHS_LAYER_METRIC_LEFT_KEY.to_string(),
            serde_json::json!("+20"),
        );
        assert_eq!(automatic_left_sidebearing_delta(&layer, &None), 20.0);

        layer.format_specific.insert(
            GLYPHS_LAYER_METRIC_LEFT_KEY.to_string(),
            serde_json::json!("-15"),
        );
        assert_eq!(automatic_left_sidebearing_delta(&layer, &None), -15.0);

        layer.format_specific.insert(
            GLYPHS_LAYER_METRIC_LEFT_KEY.to_string(),
            serde_json::json!("=+30"),
        );
        assert_eq!(automatic_left_sidebearing_delta(&layer, &None), 30.0);

        // CW-24: Glyph-level bare `+20` and JSON numbers consolidate through the shared parser.
        layer.format_specific.remove(GLYPHS_LAYER_METRIC_LEFT_KEY);
        assert_eq!(
            automatic_left_sidebearing_delta(&layer, &Some("+20".to_string())),
            20.0
        );
        assert_eq!(
            automatic_left_sidebearing_delta(&layer, &Some("=+25".to_string())),
            25.0
        );
        assert_eq!(
            automatic_left_sidebearing_delta(&layer, &Some("=100".to_string())),
            0.0
        );
        layer.format_specific.insert(
            GLYPHS_LAYER_METRIC_LEFT_KEY.to_string(),
            serde_json::json!(-15),
        );
        assert_eq!(automatic_left_sidebearing_delta(&layer, &None), -15.0);
    }

    #[test]
    fn variable_font_stroked_paths_compile_with_gvar() {
        use babelfont::{Axis, FormatSpecific, Node, NodeType, Path, Shape};
        use fontdrasil::coords::{DesignCoord, DesignLocation, UserCoord};
        use read_fonts::{FontRef, TableProvider};

        let mut font = babelfont::Font::new();
        font.upm = 1000;

        let wght_tag = babelfont::Tag::new(b"wght");
        let mut axis = Axis::new("Weight".to_string(), wght_tag);
        axis.min = Some(UserCoord::new(200.0));
        axis.default = Some(UserCoord::new(200.0));
        axis.max = Some(UserCoord::new(800.0));
        font.axes.push(axis);

        let mut thin_loc = DesignLocation::new();
        thin_loc.insert(wght_tag, DesignCoord::new(200.0));
        let mut thin_master = babelfont::Master::new("Thin", "m_thin", thin_loc);
        thin_master
            .metrics
            .insert(babelfont::MetricType::Ascender, 800);
        thin_master
            .metrics
            .insert(babelfont::MetricType::Descender, -200);
        font.masters.push(thin_master);

        let mut bold_loc = DesignLocation::new();
        bold_loc.insert(wght_tag, DesignCoord::new(800.0));
        let mut bold_master = babelfont::Master::new("Bold", "m_bold", bold_loc);
        bold_master
            .metrics
            .insert(babelfont::MetricType::Ascender, 800);
        bold_master
            .metrics
            .insert(babelfont::MetricType::Descender, -200);
        font.masters.push(bold_master);

        // .notdef
        let mut notdef = babelfont::Glyph::new(".notdef");
        notdef.exported = true;
        for m in ["m_thin", "m_bold"] {
            let mut l = babelfont::Layer::new(500.0);
            l.master = babelfont::LayerType::DefaultForMaster(m.to_string());
            notdef.layers.push(l);
        }
        font.glyphs.push(notdef);

        // Open stroked cubic path ("A") with mixed Start/End caps and varying strokeWidth/strokeHeight
        let make_open_cubic = |w: f64, h: f64| -> Path {
            let mut fs = FormatSpecific::default();
            fs.insert(
                crate::expand_strokes::GLYPHS_ATTR_KEY.to_string(),
                serde_json::json!({
                    "strokeWidth": w,
                    "strokeHeight": h,
                    "strokePos": 0.5,
                    "lineCapStart": 0,
                    "lineCapEnd": 1,
                    "lineJoin": 1
                }),
            );
            Path {
                nodes: vec![
                    Node {
                        x: 100.0,
                        y: 100.0,
                        nodetype: NodeType::Line,
                        smooth: false,
                        ..Default::default()
                    },
                    Node {
                        x: 100.0,
                        y: 600.0,
                        nodetype: NodeType::OffCurve,
                        smooth: false,
                        ..Default::default()
                    },
                    Node {
                        x: 400.0,
                        y: 600.0,
                        nodetype: NodeType::OffCurve,
                        smooth: false,
                        ..Default::default()
                    },
                    Node {
                        x: 400.0,
                        y: 100.0,
                        nodetype: NodeType::Curve,
                        smooth: false,
                        ..Default::default()
                    },
                ],
                closed: false,
                format_specific: fs,
                id: None,
            }
        };

        let mut glyph_a = babelfont::Glyph::new("A");
        glyph_a.exported = true;
        glyph_a.codepoints.push(0x0041);
        for (m, w, h) in [("m_thin", 24.0, 24.0), ("m_bold", 140.0, 96.0)] {
            let mut l = babelfont::Layer::new(500.0);
            l.master = babelfont::LayerType::DefaultForMaster(m.to_string());
            l.shapes.push(Shape::Path(make_open_cubic(w, h)));
            glyph_a.layers.push(l);
        }
        font.glyphs.push(glyph_a);

        // Closed stroked rectangle ("O") with varying strokeWidth
        let make_closed_rect = |w: f64| -> Path {
            let mut fs = FormatSpecific::default();
            fs.insert(
                crate::expand_strokes::GLYPHS_ATTR_KEY.to_string(),
                serde_json::json!({
                    "strokeWidth": w,
                    "strokePos": 0.5,
                    "lineJoin": 0
                }),
            );
            Path {
                nodes: vec![
                    Node { x: 100.0, y: 100.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: 400.0, y: 100.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: 400.0, y: 600.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: 100.0, y: 600.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                ],
                closed: true,
                format_specific: fs,
                id: None,
            }
        };

        let mut glyph_o = babelfont::Glyph::new("O");
        glyph_o.exported = true;
        glyph_o.codepoints.push(0x004F);
        for (m, w) in [("m_thin", 30.0), ("m_bold", 110.0)] {
            let mut l = babelfont::Layer::new(500.0);
            l.master = babelfont::LayerType::DefaultForMaster(m.to_string());
            l.shapes.push(Shape::Path(make_closed_rect(w)));
            glyph_o.layers.push(l);
        }
        font.glyphs.push(glyph_o);

        let ttf = compile_materialized_font(font, &CompileRequest::default())
            .expect("variable font with stroked paths should compile");
        let font_ref = FontRef::new(&ttf).expect("valid compiled variable TTF");
        assert!(font_ref.fvar().is_ok(), "compiled variable font must have fvar table");
        let gvar = font_ref.gvar().expect("compiled variable font must have gvar table");
        let cmap = font_ref.cmap().expect("cmap table");
        let loca = font_ref.loca(None).expect("loca table");
        let glyf = font_ref.glyf().expect("glyf table");

        for (name, cp) in [("A", 0x0041u32), ("O", 0x004Fu32)] {
            let gid = cmap.map_codepoint(cp).unwrap_or_else(|| panic!("{name} in cmap"));
            let glyph = loca
                .get_glyf(gid, &glyf)
                .expect("loca lookup")
                .unwrap_or_else(|| panic!("{name} must have non-empty glyf outline"));
            assert!(
                glyph.x_max() > glyph.x_min() && glyph.y_max() > glyph.y_min(),
                "{name} must have non-degenerate bounding box"
            );
            let var_data = gvar
                .glyph_variation_data(gid)
                .expect("gvar lookup")
                .unwrap_or_else(|| panic!("{name} must have gvar variation deltas across stations"));
            assert!(
                var_data.tuples().count() > 0,
                "{name} must have at least one gvar tuple"
            );
        }
    }
}
