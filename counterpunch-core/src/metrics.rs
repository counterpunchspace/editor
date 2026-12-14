//! Drawing bounds, sidebearings (`lsb`/`rsb`), metrics-key parsing, and compile-facing baking.

use crate::layer::FontLayer;
use babelfont::{Glyph, Layer, LayerType, Shape};
use kurbo::{Affine, Point};
use std::collections::HashSet;

pub const GLYPH_METRIC_LEFT_KEY: &str = "metric_left";
pub const GLYPH_METRIC_RIGHT_KEY: &str = "metric_right";
pub const DRAWING_METRIC_LEFT_KEY: &str = "com.schriftgestalt.Glyphs.metricLeft";
pub const DRAWING_METRIC_RIGHT_KEY: &str = "com.schriftgestalt.Glyphs.metricRight";
pub const COMPONENT_ALIGNMENT_KEY: &str = "com.schriftgestalt.Glyphs.alignment";

/// Which horizontal sidebearing a metrics key targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidebearingSide {
    Left,
    Right,
}

/// Parsed Glyphs/Counterpunch metrics key expression.
#[derive(Debug, Clone, PartialEq)]
pub enum ParsedMetricsKey {
    /// Absolute value, e.g. `==50` or `=50`.
    Absolute(f64),
    /// Relative offset on an automatic composite, e.g. `=+25` or `=-15`.
    RelativeOffset(f64),
    /// Reference to another glyph's matching sidebearing with optional delta, e.g. `=a`, `=a+20`, `=a-10`.
    GlyphRef {
        glyph_name: String,
        delta: f64,
        /// When true (`=|a`), references the opposite sidebearing.
        opposite_side: bool,
    },
}

/// Parse a metrics key string (`=a`, `=a+20`, `=+25`, `=-15`, `==50`).
pub fn parse_metrics_key(raw: &str) -> Option<ParsedMetricsKey> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Accept `=`, `==`, or bare storage form (Glyphs stores drawing-local keys
    // in `com.schriftgestalt.Glyphs.metricLeft/Right` without a leading `=`).
    let body = trimmed.strip_prefix('=').unwrap_or(trimmed).trim();
    let body = body.strip_prefix('=').unwrap_or(body).trim();
    if body.is_empty() {
        return None;
    }

    // Relative offset: `=+25`, `=-15`, `==+25`, `==-15`
    if body.starts_with('+') || body.starts_with('-') {
        if let Ok(offset) = body.parse::<f64>() {
            return offset
                .is_finite()
                .then_some(ParsedMetricsKey::RelativeOffset(offset));
        }
    }

    // Pure numeric: `=50`, `==50`
    if let Ok(val) = body.parse::<f64>() {
        return val.is_finite().then_some(ParsedMetricsKey::Absolute(val));
    }

    let (opposite_side, expr) = match body.strip_prefix('|') {
        Some(rest) => (true, rest.trim()),
        None => (false, body),
    };

    // Split optional trailing `+N` or `-N`
    let mut split_idx: Option<usize> = None;
    for (idx, ch) in expr.char_indices().skip(1) {
        if ch == '+' || ch == '-' {
            if expr[idx..]
                .trim()
                .parse::<f64>()
                .is_ok_and(f64::is_finite)
            {
                split_idx = Some(idx);
                break;
            }
        }
    }

    let (glyph_name, delta) = match split_idx {
        Some(idx) => {
            let name = expr[..idx].trim();
            let d = expr[idx..]
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())?;
            (name, d)
        }
        None => (expr.trim(), 0.0),
    };

    if glyph_name.is_empty() {
        return None;
    }

    Some(ParsedMetricsKey::GlyphRef {
        glyph_name: glyph_name.to_string(),
        delta,
        opposite_side,
    })
}

/// Read the effective metrics key string for `(glyph, drawing, side)`.
/// Drawing-level keys override glyph-level keys.
pub fn effective_metrics_key(
    glyph: &Glyph,
    drawing: &Layer,
    side: SidebearingSide,
) -> Option<String> {
    let (drawing_key, glyph_key) = match side {
        SidebearingSide::Left => (DRAWING_METRIC_LEFT_KEY, GLYPH_METRIC_LEFT_KEY),
        SidebearingSide::Right => (DRAWING_METRIC_RIGHT_KEY, GLYPH_METRIC_RIGHT_KEY),
    };
    if let Some(val) = drawing
        .format_specific
        .get(drawing_key)
        .and_then(|v| v.as_str())
    {
        if !val.trim().is_empty() {
            return Some(val.to_string());
        }
    }
    if let Some(val) = glyph
        .format_specific
        .get(glyph_key)
        .and_then(|v| v.as_str())
    {
        if !val.trim().is_empty() {
            return Some(val.to_string());
        }
    }
    None
}

/// Extract the station ID from a drawing's `LayerType`, if any.
pub fn drawing_station_id(drawing: &Layer) -> Option<&str> {
    match &drawing.master {
        LayerType::DefaultForMaster(id) | LayerType::AssociatedWithMaster(id) => Some(id.as_str()),
        LayerType::FreeFloating => None,
    }
}

/// Find the default drawing of `glyph` matching `station_id`.
pub fn find_station_drawing<'a>(glyph: &'a Glyph, station_id: &str) -> Option<&'a Layer> {
    glyph
        .layers
        .iter()
        .find(|d| {
            !d.is_background
                && matches!(&d.master, LayerType::DefaultForMaster(id) if id == station_id)
        })
        .or_else(|| {
            glyph
                .layers
                .iter()
                .find(|d| !d.is_background && drawing_station_id(d) == Some(station_id))
        })
}

/// Axis-aligned bounding box `(min_x, min_y, max_x, max_y)` of a drawing,
/// recursively resolving components with their affine transforms.
pub fn drawing_bounds(layer: &FontLayer, drawing: &Layer) -> Option<(f64, f64, f64, f64)> {
    let station_id = drawing_station_id(drawing);
    let mut visited = HashSet::new();
    let mut acc: Option<(f64, f64, f64, f64)> = None;
    accumulate_drawing_bounds(
        layer,
        drawing,
        station_id,
        Affine::IDENTITY,
        &mut visited,
        &mut acc,
    );
    acc
}

fn accumulate_drawing_bounds(
    layer: &FontLayer,
    drawing: &Layer,
    station_id: Option<&str>,
    transform: Affine,
    visited: &mut HashSet<String>,
    acc: &mut Option<(f64, f64, f64, f64)>,
) {
    for shape in &drawing.shapes {
        match shape {
            Shape::Path(path) => {
                for node in &path.nodes {
                    let pt = transform * Point::new(node.x, node.y);
                    *acc = Some(match *acc {
                        None => (pt.x, pt.y, pt.x, pt.y),
                        Some((x0, y0, x1, y1)) => {
                            (x0.min(pt.x), y0.min(pt.y), x1.max(pt.x), y1.max(pt.y))
                        }
                    });
                }
            }
            Shape::Component(comp) => {
                if !visited.insert(comp.reference.to_string()) {
                    continue;
                }
                if let Some(ref_glyph) = layer.get_glyph(&comp.reference) {
                    let ref_drawing = station_id
                        .and_then(|sid| find_station_drawing(ref_glyph, sid))
                        .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background));
                    if let Some(rd) = ref_drawing {
                        let next_transform = transform * comp.transform.as_affine();
                        accumulate_drawing_bounds(
                            layer,
                            rd,
                            station_id,
                            next_transform,
                            visited,
                            acc,
                        );
                    }
                }
                visited.remove(comp.reference.as_str());
            }
            Shape::FormatSpecific(_) => {}
        }
    }
}

/// Left sidebearing (`min_x`, or `0.0` when empty).
pub fn drawing_lsb(layer: &FontLayer, drawing: &Layer) -> f64 {
    drawing_bounds(layer, drawing)
        .map(|(x0, _, _, _)| x0)
        .unwrap_or(0.0)
}

/// Right sidebearing (`width - max_x`, or `width` when empty).
pub fn drawing_rsb(layer: &FontLayer, drawing: &Layer) -> f64 {
    match drawing_bounds(layer, drawing) {
        Some((_, _, x1, _)) => drawing.width as f64 - x1,
        None => drawing.width as f64,
    }
}

/// Round a metric value cleanly (matches `roundMetricValue` in `babelfont-model.ts`).
pub fn round_metric(value: f64) -> f32 {
    (value * 1000.0).round() as f32 / 1000.0
}

/// Translate all geometry (paths, components, anchors) horizontally by `dx` and adjust `width` by `dx`.
pub fn apply_direct_lsb(layer: &FontLayer, drawing: &mut Layer, target_lsb: f64) -> bool {
    let current_lsb = drawing_lsb(layer, drawing);
    let dx = target_lsb - current_lsb;
    if dx.abs() <= 1e-6 {
        return false;
    }
    for shape in &mut drawing.shapes {
        match shape {
            Shape::Path(path) => {
                for node in &mut path.nodes {
                    node.x += dx;
                }
            }
            Shape::Component(comp) => {
                comp.transform.translation.0 += dx;
            }
            Shape::FormatSpecific(_) => {}
        }
    }
    for anchor in &mut drawing.anchors {
        anchor.x += dx;
    }
    drawing.width = round_metric(drawing.width as f64 + dx);
    true
}

/// Adjust `width` so that `rsb == target_rsb`.
/// On an empty drawing (no geometry bounds), matches `babelfont-model.ts` by
/// adding `target_rsb` to `width`.
pub fn apply_direct_rsb(layer: &FontLayer, drawing: &mut Layer, target_rsb: f64) -> bool {
    let dw = match drawing_bounds(layer, drawing) {
        Some((_, _, max_x, _)) => {
            let current_rsb = drawing.width as f64 - max_x;
            target_rsb - current_rsb
        }
        None => target_rsb,
    };
    if dw.abs() <= 1e-6 {
        return false;
    }
    drawing.width = round_metric(drawing.width as f64 + dw);
    true
}

/// Produce a compile-facing clone of `drawing`: for automatic composites with
/// relative `=+/-=` metrics keys, bake the left offset into component X translations
/// (leaving explicit anchors untouched, matching `Layer.toCompileJSON()` and
/// `bake_automatic_sidebearing_offset_on_layer()`), while resting `toJSON()` keeps
/// the logical drawing. (`drawing.width` already includes `left_offset + right_offset`
/// from recomposition.)
pub fn to_compile_drawing(glyph: &Glyph, drawing: &Layer, is_automatic: bool) -> Layer {
    let mut out = drawing.clone();
    if !is_automatic {
        return out;
    }
    let left_offset = effective_metrics_key(glyph, drawing, SidebearingSide::Left)
        .and_then(|k| parse_metrics_key(&k))
        .and_then(|parsed| match parsed {
            ParsedMetricsKey::RelativeOffset(v) => Some(v),
            _ => None,
        })
        .unwrap_or(0.0);

    if left_offset.abs() > 1e-6 {
        for shape in &mut out.shapes {
            if let Shape::Component(comp) = shape {
                comp.transform.translation.0 += left_offset;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_double_equals_drawing_level_metrics_keys() {
        assert_eq!(
            parse_metrics_key("==+15"),
            Some(ParsedMetricsKey::RelativeOffset(15.0))
        );
        assert_eq!(
            parse_metrics_key("==-10"),
            Some(ParsedMetricsKey::RelativeOffset(-10.0))
        );
        assert_eq!(
            parse_metrics_key("==100"),
            Some(ParsedMetricsKey::Absolute(100.0))
        );
        assert_eq!(
            parse_metrics_key("==a"),
            Some(ParsedMetricsKey::GlyphRef {
                glyph_name: "a".to_string(),
                delta: 0.0,
                opposite_side: false,
            })
        );
        assert_eq!(
            parse_metrics_key("==|a"),
            Some(ParsedMetricsKey::GlyphRef {
                glyph_name: "a".to_string(),
                delta: 0.0,
                opposite_side: true,
            })
        );
        assert_eq!(
            parse_metrics_key("==a+20"),
            Some(ParsedMetricsKey::GlyphRef {
                glyph_name: "a".to_string(),
                delta: 20.0,
                opposite_side: false,
            })
        );
        assert_eq!(parse_metrics_key("==NaN"), None);
    }

    #[test]
    fn cw40_to_compile_drawing_shifts_components_but_preserves_explicit_anchors() {
        let mut glyph = Glyph::new("adieresis");
        let mut drawing = Layer::new(520.0);
        drawing.format_specific.insert(
            DRAWING_METRIC_LEFT_KEY.to_string(),
            serde_json::json!("=+25"),
        );
        let mut comp = babelfont::Component::default();
        comp.reference = "a".into();
        comp.transform.translation = (10.0, 5.0);
        drawing.shapes.push(Shape::Component(comp));
        let mut anchor = babelfont::Anchor::default();
        anchor.name = "top".to_string();
        anchor.x = 250.0;
        anchor.y = 700.0;
        drawing.anchors.push(anchor);
        glyph.layers.push(drawing.clone());

        let compiled = to_compile_drawing(&glyph, &drawing, true);
        let Shape::Component(compiled_comp) = &compiled.shapes[0] else {
            panic!("expected component shape");
        };
        assert!((compiled_comp.transform.translation.0 - 35.0).abs() < 1e-6);
        assert!((compiled_comp.transform.translation.1 - 5.0).abs() < 1e-6);
        assert!(
            (compiled.anchors[0].x - 250.0).abs() < 1e-6,
            "CW-40: explicit anchor X must not be shifted by left_offset"
        );
        assert!((compiled.anchors[0].y - 700.0).abs() < 1e-6);
    }
}
