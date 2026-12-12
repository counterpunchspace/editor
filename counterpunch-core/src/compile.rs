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
use std::collections::HashSet;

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

/// Compile a live font or speculative `FontDelta` clone directly to binary TTF bytes.
pub fn compile_font_handle(
    arena: &SessionArena,
    handle: FontHandle,
    request: &CompileRequest,
) -> CoreResult<Vec<u8>> {
    let subset_set: Option<HashSet<SmolStr>> = request.subset_glyphs.as_ref().map(|names| {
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
    });

    let font = arena.materialize_font(handle, subset_set.as_ref())?;
    compile_materialized_font(font, request)
}

/// Compile an already-materialized `babelfont::Font` to binary TTF bytes via `fontc`.
pub fn compile_materialized_font(
    mut font: babelfont::Font,
    request: &CompileRequest,
) -> CoreResult<Vec<u8>> {
    // Bake relative `=+/-=` metrics-key offsets on automatic composites and drop background layers
    for glyph in font.glyphs.0.iter_mut() {
        glyph.layers.retain(|l| !l.is_background);
        let glyph_snapshot = glyph.clone();
        for layer in glyph.layers.iter_mut() {
            let is_auto = is_automatic_aligned_drawing(layer);
            if is_auto {
                *layer = to_compile_drawing(&glyph_snapshot, layer, true);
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

    if font.glyphs.iter().any(|g| !g.exported) {
        let exported: Vec<String> = font
            .glyphs
            .iter()
            .filter(|g| g.exported)
            .map(|g| g.name.to_string())
            .collect();
        RetainGlyphs::new(exported)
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
