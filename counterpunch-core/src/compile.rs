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
            // Always include `.notdef` if present in the font
            set.insert(SmolStr::new(".notdef"));
            // Include component dependencies so subset compiles remain self-contained
            let layer = arena.layer(handle).ok();
            if let Some(layer) = layer {
                let mut stack: Vec<SmolStr> = set.iter().cloned().collect();
                while let Some(gname) = stack.pop() {
                    if let Some(g) = layer.get_glyph(&gname) {
                        for d in &g.layers {
                            if d.is_background {
                                continue;
                            }
                            for s in &d.shapes {
                                if let babelfont::Shape::Component(c) = s {
                                    if set.insert(c.reference.clone()) {
                                        stack.push(c.reference.clone());
                                    }
                                }
                            }
                        }
                    }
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

/// Compile an already-materialized `babelfont::Font` to binary TTF bytes via `fontc`.
pub fn compile_materialized_font(
    mut font: babelfont::Font,
    request: &CompileRequest,
) -> CoreResult<Vec<u8>> {
    // CW-18 / CW-25: Compute `request.subset_glyphs` (plus component closure + `.notdef`)
    // without raw `font.glyphs.0.retain(...)` so `RetainGlyphs`/`SubsetLayout` sees
    // the full `old_glyphs` universe when subsetting OpenType features and kerning.
    let subset_keep: Option<HashSet<SmolStr>> = request.subset_glyphs.as_ref().map(|names| {
        let mut keep: HashSet<SmolStr> = names.iter().map(SmolStr::new).collect();
        keep.insert(SmolStr::new(".notdef"));
        let mut stack: Vec<SmolStr> = keep.iter().cloned().collect();
        while let Some(gname) = stack.pop() {
            if let Some(g) = font.glyphs.get(gname.as_str()) {
                for d in &g.layers {
                    if d.is_background {
                        continue;
                    }
                    for s in &d.shapes {
                        if let babelfont::Shape::Component(c) = s {
                            if keep.insert(c.reference.clone()) {
                                stack.push(c.reference.clone());
                            }
                        }
                    }
                }
            }
        }
        keep
    });

    sanitize_dangling_axis_references(&mut font);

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
    Fip001Boolean
        .apply(&mut font)
        .map_err(|e| CoreError::Compile(format!("Fip001Boolean failed: {e:?}")))?;

    DropIncompatiblePaths::new(Vec::<String>::new())
        .apply(&mut font)
        .map_err(|e| CoreError::Compile(format!("DropIncompatiblePaths failed: {e:?}")))?;

    if request.produce_varc_table {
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

    let mut opts = CompilationOptions::default();
    opts.skip_features = request.skip_features;
    opts.produce_varc_table = request.produce_varc_table;

    BabelfontIrSource::compile(font, opts)
        .map_err(|e| CoreError::Compile(format!("fontc compilation failed: {e:?}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handles::FontOpenOptions;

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
}
