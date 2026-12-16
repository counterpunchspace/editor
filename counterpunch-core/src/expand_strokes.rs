//! Private filter that expands Glyphs 3 stroked paths into filled outlines.
//!
//! Reads Glyphs 3 stroke attributes stored in
//! `path.format_specific["com.schriftgestalt.Glyphs.attr"]`:
//!
//! - `strokeWidth`: horizontal stroke width (required, must be `> 0`)
//! - `strokeHeight`: vertical stroke height (defaults to `strokeWidth`)
//! - `strokePos`: position in `0.0..=1.0` (`0.5` centered, `0.0` right/outside,
//!   `1.0` left/inside; defaults to `0.5`)
//! - `lineCapStart`, `lineCapEnd`: `0` butt (default), `1` round, `2` round
//!   inscribed (pulls endpoint back by `r - 2`), `3` square
//! - `lineJoin`: `0` miter (default), `1` round, `2` bevel

use kurbo::{
    Affine, BezPath, Cap, Join, ParamCurve, ParamCurveArclen, PathEl, Point, Shape as KurboShape,
    Stroke, StrokeOpts, Vec2,
};
use linesweeper::{binary_op, BinaryOp, FillRule};
use smol_str::SmolStr;

use babelfont::{BabelfontError, Font, Layer, Path, Shape};

const GLYPHS_ATTR_KEY: &str = "com.schriftgestalt.Glyphs.attr";
const STROKE_TOLERANCE: f64 = 0.25;
/// Cubic Bezier approximation constant for a 90-degree circular arc: 4*(sqrt(2)-1)/3.
const KAPPA: f64 = 0.552_284_749_830_793_6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GlyphsCap {
    Butt,
    Round,
    RoundInscribed,
    Square,
}

impl GlyphsCap {
    fn from_code(code: i64) -> Self {
        match code {
            1 => Self::Round,
            2 => Self::RoundInscribed,
            3 => Self::Square,
            _ => Self::Butt,
        }
    }

    fn to_kurbo(self) -> Cap {
        match self {
            Self::Butt => Cap::Butt,
            Self::Round | Self::RoundInscribed => Cap::Round,
            Self::Square => Cap::Square,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct StrokeSettings {
    width: f64,
    height: f64,
    pos: f64,
    cap_start: GlyphsCap,
    cap_end: GlyphsCap,
    join: Join,
}

fn json_as_f64(value: &serde_json::Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_i64().map(|n| n as f64))
        .or_else(|| value.as_u64().map(|n| n as f64))
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
}

fn json_as_i64(value: &serde_json::Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_u64().map(|n| n as i64))
        .or_else(|| value.as_f64().map(|n| n.round() as i64))
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
}

fn stroke_settings(path: &Path) -> Option<StrokeSettings> {
    let attr = path.format_specific.get(GLYPHS_ATTR_KEY)?;
    let width = attr.get("strokeWidth").and_then(json_as_f64)?;
    if !width.is_finite() || width <= 0.0 {
        return None;
    }
    let height = attr
        .get("strokeHeight")
        .and_then(json_as_f64)
        .filter(|h| h.is_finite() && *h > 0.0)
        .unwrap_or(width);
    let pos = attr
        .get("strokePos")
        .and_then(json_as_f64)
        .filter(|p| p.is_finite())
        .map(|p| p.clamp(0.0, 1.0))
        .unwrap_or(0.5);
    let cap_start = attr
        .get("lineCapStart")
        .and_then(json_as_i64)
        .map(GlyphsCap::from_code)
        .unwrap_or(GlyphsCap::Butt);
    let cap_end = attr
        .get("lineCapEnd")
        .and_then(json_as_i64)
        .map(GlyphsCap::from_code)
        .unwrap_or(GlyphsCap::Butt);
    let join = match attr.get("lineJoin").and_then(json_as_i64).unwrap_or(0) {
        1 => Join::Round,
        2 => Join::Bevel,
        _ => Join::Miter,
    };
    Some(StrokeSettings {
        width,
        height,
        pos,
        cap_start,
        cap_end,
        join,
    })
}

/// Build a closed CCW ellipse centered at `center` with radii `(rx, ry)`.
fn ellipse_bezpath(center: Point, rx: f64, ry: f64) -> BezPath {
    let kx = rx * KAPPA;
    let ky = ry * KAPPA;
    let mut bp = BezPath::new();
    bp.move_to(Point::new(center.x + rx, center.y));
    bp.curve_to(
        Point::new(center.x + rx, center.y + ky),
        Point::new(center.x + kx, center.y + ry),
        Point::new(center.x, center.y + ry),
    );
    bp.curve_to(
        Point::new(center.x - kx, center.y + ry),
        Point::new(center.x - rx, center.y + ky),
        Point::new(center.x - rx, center.y),
    );
    bp.curve_to(
        Point::new(center.x - rx, center.y - ky),
        Point::new(center.x - kx, center.y - ry),
        Point::new(center.x, center.y - ry),
    );
    bp.curve_to(
        Point::new(center.x + kx, center.y - ry),
        Point::new(center.x + rx, center.y - ky),
        Point::new(center.x + rx, center.y),
    );
    bp.close_path();
    bp
}

/// Trim the start and/or end of an open `BezPath` inward by `inset` along the
/// endpoint tangent for Glyphs's `lineCap == 2` (inscribed round cap).
fn trim_open_endpoints(bp: &BezPath, trim_start: f64, trim_end: f64) -> BezPath {
    if trim_start <= 0.0 && trim_end <= 0.0 {
        return bp.clone();
    }
    let mut els: Vec<PathEl> = bp.elements().to_vec();
    if els.len() < 2 {
        return bp.clone();
    }

    if trim_start > 0.0 {
        if let PathEl::MoveTo(p0) = els[0] {
            match els[1] {
                PathEl::LineTo(p1) => {
                    let v = p1 - p0;
                    let len = v.hypot();
                    if len > trim_start + 1e-3 {
                        els[0] = PathEl::MoveTo(p0 + v * (trim_start / len));
                    }
                }
                PathEl::CurveTo(c1, c2, p1) => {
                    let seg = kurbo::CubicBez::new(p0, c1, c2, p1);
                    let total = seg.arclen(0.1);
                    if total > trim_start + 1e-3 {
                        let t = (trim_start / total).clamp(0.0, 0.45);
                        let sub = seg.subsegment(t..1.0);
                        els[0] = PathEl::MoveTo(sub.p0);
                        els[1] = PathEl::CurveTo(sub.p1, sub.p2, sub.p3);
                    }
                }
                _ => {}
            }
        }
    }

    if trim_end > 0.0 {
        let last_idx = els.len() - 1;
        let prev_pt = match els[last_idx - 1] {
            PathEl::MoveTo(p) | PathEl::LineTo(p) => Some(p),
            PathEl::CurveTo(_, _, p) => Some(p),
            PathEl::QuadTo(_, p) => Some(p),
            PathEl::ClosePath => None,
        };
        if let Some(p0) = prev_pt {
            match els[last_idx] {
                PathEl::LineTo(p1) => {
                    let v = p1 - p0;
                    let len = v.hypot();
                    if len > trim_end + 1e-3 {
                        els[last_idx] = PathEl::LineTo(p1 - v * (trim_end / len));
                    }
                }
                PathEl::CurveTo(c1, c2, p1) => {
                    let seg = kurbo::CubicBez::new(p0, c1, c2, p1);
                    let total = seg.arclen(0.1);
                    if total > trim_end + 1e-3 {
                        let t = (1.0 - trim_end / total).clamp(0.55, 1.0);
                        let sub = seg.subsegment(0.0..t);
                        els[last_idx] = PathEl::CurveTo(sub.p1, sub.p2, sub.p3);
                    }
                }
                _ => {}
            }
        }
    }

    BezPath::from_vec(els)
}

/// Shift a `BezPath` by `delta` along its left-hand unit normal (for `strokePos != 0.5`).
fn offset_centerline(bp: &BezPath, delta: f64) -> BezPath {
    if delta.abs() < 1e-6 {
        return bp.clone();
    }
    let segs: Vec<kurbo::PathSeg> = bp.segments().collect();
    if segs.is_empty() {
        return bp.clone();
    }
    let closed = matches!(bp.elements().last(), Some(PathEl::ClosePath));

    // Compute per-segment shifted geometry using start/end normals.
    let seg_normal_start = |seg: &kurbo::PathSeg| -> Vec2 {
        let t = match *seg {
            kurbo::PathSeg::Line(l) => l.p1 - l.p0,
            kurbo::PathSeg::Quad(q) => {
                let d = q.p1 - q.p0;
                if d.hypot2() > 1e-9 { d } else { q.p2 - q.p0 }
            }
            kurbo::PathSeg::Cubic(c) => {
                let d = c.p1 - c.p0;
                if d.hypot2() > 1e-9 {
                    d
                } else {
                    let d2 = c.p2 - c.p0;
                    if d2.hypot2() > 1e-9 { d2 } else { c.p3 - c.p0 }
                }
            }
        };
        let len = t.hypot();
        if len > 1e-9 {
            Vec2::new(-t.y / len, t.x / len)
        } else {
            Vec2::ZERO
        }
    };

    let seg_normal_end = |seg: &kurbo::PathSeg| -> Vec2 {
        let t = match *seg {
            kurbo::PathSeg::Line(l) => l.p1 - l.p0,
            kurbo::PathSeg::Quad(q) => {
                let d = q.p2 - q.p1;
                if d.hypot2() > 1e-9 { d } else { q.p2 - q.p0 }
            }
            kurbo::PathSeg::Cubic(c) => {
                let d = c.p3 - c.p2;
                if d.hypot2() > 1e-9 {
                    d
                } else {
                    let d2 = c.p3 - c.p1;
                    if d2.hypot2() > 1e-9 { d2 } else { c.p3 - c.p0 }
                }
            }
        };
        let len = t.hypot();
        if len > 1e-9 {
            Vec2::new(-t.y / len, t.x / len)
        } else {
            Vec2::ZERO
        }
    };

    let miter_offset = |n1: Vec2, n2: Vec2| -> Vec2 {
        let sum = n1 + n2;
        let denom = n1.dot(sum);
        if denom.abs() > 0.25 {
            sum * (delta / denom)
        } else {
            n1 * delta
        }
    };

    let n_segs = segs.len();
    let mut start_offsets = vec![Vec2::ZERO; n_segs];
    let mut end_offsets = vec![Vec2::ZERO; n_segs];

    for i in 0..n_segs {
        let ns = seg_normal_start(&segs[i]);
        let ne = seg_normal_end(&segs[i]);
        start_offsets[i] = if i > 0 {
            miter_offset(seg_normal_end(&segs[i - 1]), ns)
        } else if closed {
            miter_offset(seg_normal_end(&segs[n_segs - 1]), ns)
        } else {
            ns * delta
        };
        end_offsets[i] = if i + 1 < n_segs {
            miter_offset(ne, seg_normal_start(&segs[i + 1]))
        } else if closed {
            miter_offset(ne, seg_normal_start(&segs[0]))
        } else {
            ne * delta
        };
    }

    let mut out = BezPath::new();
    for (i, seg) in segs.iter().enumerate() {
        let os = start_offsets[i];
        let oe = end_offsets[i];
        match *seg {
            kurbo::PathSeg::Line(l) => {
                if i == 0 {
                    out.move_to(l.p0 + os);
                }
                out.line_to(l.p1 + oe);
            }
            kurbo::PathSeg::Quad(q) => {
                let om = (os + oe) * 0.5;
                if i == 0 {
                    out.move_to(q.p0 + os);
                }
                out.quad_to(q.p1 + om, q.p2 + oe);
            }
            kurbo::PathSeg::Cubic(c) => {
                let n0 = seg_normal_start(seg) * delta;
                let n1 = seg_normal_end(seg) * delta;
                if i == 0 {
                    out.move_to(c.p0 + os);
                }
                out.curve_to(c.p1 + n0, c.p2 + n1, c.p3 + oe);
            }
        }
    }
    if closed {
        out.close_path();
    }
    out
}

/// Ensure every non-empty subpath in `bp` is closed (linesweeper requires closed subpaths).
fn ensure_closed_subpaths(bp: &BezPath) -> BezPath {
    let mut out = BezPath::new();
    let mut has_segments = false;
    let mut in_subpath = false;
    for el in bp.elements() {
        match *el {
            PathEl::MoveTo(p) => {
                if in_subpath && has_segments {
                    out.close_path();
                }
                out.move_to(p);
                in_subpath = true;
                has_segments = false;
            }
            PathEl::ClosePath => {
                if in_subpath && has_segments {
                    out.close_path();
                }
                in_subpath = false;
                has_segments = false;
            }
            other => {
                if in_subpath {
                    out.push(other);
                    has_segments = true;
                }
            }
        }
    }
    if in_subpath && has_segments {
        out.close_path();
    }
    out
}

/// Expand a single stroked `Path` into one or more closed filled `Path`s.
pub fn expand_stroked_path(path: &Path) -> Result<Option<Vec<Path>>, BabelfontError> {
    let Some(settings) = stroke_settings(path) else {
        return Ok(None);
    };

    if path.nodes.is_empty() {
        return Ok(Some(Vec::new()));
    }

    // Single-node or zero-length path -> dot / ellipse when round caps are used.
    let is_point = path.nodes.len() == 1
        || (path.nodes.len() == 2
            && (path.nodes[0].x - path.nodes[1].x).hypot(path.nodes[0].y - path.nodes[1].y) < 1e-4);
    if is_point {
        let center = Point::new(path.nodes[0].x, path.nodes[0].y);
        let bp = ellipse_bezpath(center, settings.width * 0.5, settings.height * 0.5);
        return Ok(Some(vec![Path::from(bp)]));
    }

    let mut skeleton = path.to_kurbo()?;

    // Apply anisotropic scaling if strokeHeight != strokeWidth.
    let aniso = (settings.height - settings.width).abs() > 1e-4;
    let y_scale = settings.width / settings.height;
    if aniso {
        skeleton.apply_affine(Affine::scale_non_uniform(1.0, y_scale));
    }

    // Apply strokePos offset (in scaled uniform space).
    let delta = (settings.pos - 0.5) * settings.width;
    if delta.abs() > 1e-6 {
        skeleton = offset_centerline(&skeleton, delta);
    }

    // Handle Glyphs inscribed round cap (cap == 2): pulls endpoint back by r - 2.
    if !path.closed {
        let r = settings.width * 0.5;
        let trim_s = if settings.cap_start == GlyphsCap::RoundInscribed {
            (r - 2.0).max(0.0)
        } else {
            0.0
        };
        let trim_e = if settings.cap_end == GlyphsCap::RoundInscribed {
            (r - 2.0).max(0.0)
        } else {
            0.0
        };
        if trim_s > 0.0 || trim_e > 0.0 {
            skeleton = trim_open_endpoints(&skeleton, trim_s, trim_e);
        }
    }

    let stroke = Stroke::new(settings.width)
        .with_start_cap(settings.cap_start.to_kurbo())
        .with_end_cap(settings.cap_end.to_kurbo())
        .with_join(settings.join)
        .with_miter_limit(10.0);

    let mut expanded = kurbo::stroke(skeleton, &stroke, &StrokeOpts::default(), STROKE_TOLERANCE);

    if aniso {
        expanded.apply_affine(Affine::scale_non_uniform(1.0, 1.0 / y_scale));
    }

    // Clean up self-intersections and normalize PostScript winding (CCW outer, CW holes).
    let closed_expanded = ensure_closed_subpaths(&expanded);
    let contours = binary_op(
        &closed_expanded,
        &BezPath::new(),
        FillRule::NonZero,
        BinaryOp::Union,
    )
    .map_err(|e| BabelfontError::FilterError(format!("Failed to expand stroke: {e}")))?;

    let mut out = Vec::new();
    for contour in contours.contours() {
        let mut p = Path::from(contour.path.clone());
        let area = contour.path.area();
        if contour.outer {
            if area < 0.0 {
                p.reverse();
            }
        } else if area > 0.0 {
            p.reverse();
        }
        out.push(p);
    }
    Ok(Some(out))
}

/// Expand all stroked paths in a single layer.
///
/// When `remove_overlaps` is true, all expanded strokes in the layer are
/// unioned together with `linesweeper` so crossing strokes merge cleanly.
pub fn expand_strokes_in_layer(
    layer: &mut Layer,
    remove_overlaps: bool,
) -> Result<(), BabelfontError> {
    let has_stroked = layer
        .shapes
        .iter()
        .filter_map(Shape::as_path)
        .any(|p| stroke_settings(p).is_some());
    if !has_stroked {
        return Ok(());
    }

    let shapes = std::mem::take(&mut layer.shapes);
    let mut new_shapes = Vec::with_capacity(shapes.len());
    let mut combined_strokes = BezPath::new();
    let mut had_expanded = false;

    for shape in shapes {
        match shape {
            Shape::Path(path) => match expand_stroked_path(&path)? {
                Some(expanded) => {
                    had_expanded = true;
                    if remove_overlaps {
                        for p in expanded {
                            combined_strokes.extend(p.to_kurbo()?);
                        }
                    } else {
                        for p in expanded {
                            new_shapes.push(Shape::Path(p));
                        }
                    }
                }
                None => new_shapes.push(Shape::Path(path)),
            },
            other => new_shapes.push(other),
        }
    }

    if remove_overlaps && had_expanded {
        let contours = binary_op(
            &combined_strokes,
            &BezPath::new(),
            FillRule::NonZero,
            BinaryOp::Union,
        )
        .map_err(|e| {
            BabelfontError::FilterError(format!("Failed to union expanded strokes: {e}"))
        })?;
        let mut merged = Vec::new();
        for contour in contours.contours() {
            let mut p = Path::from(contour.path.clone());
            let area = contour.path.area();
            if contour.outer {
                if area < 0.0 {
                    p.reverse();
                }
            } else if area > 0.0 {
                p.reverse();
            }
            merged.push(Shape::Path(p));
        }
        merged.extend(new_shapes);
        new_shapes = merged;
    }

    layer.shapes = new_shapes;
    Ok(())
}

/// Private filter that expands Glyphs 3 stroked paths into filled outlines.
#[derive(Debug, Clone, Default)]
pub struct ExpandStrokes {
    glyphs: Vec<SmolStr>,
    remove_overlaps: bool,
}

impl ExpandStrokes {
    /// Create a new ExpandStrokes filter.
    /// If `glyph_names` is empty, all glyphs are processed.
    pub fn new(glyph_names: Vec<String>) -> Self {
        Self {
            glyphs: glyph_names.into_iter().map(SmolStr::from).collect(),
            remove_overlaps: false,
        }
    }

    /// Create a new ExpandStrokes filter with optional overlap removal across
    /// expanded strokes within each layer.
    pub fn with_remove_overlaps(glyph_names: Vec<String>, remove_overlaps: bool) -> Self {
        Self {
            glyphs: glyph_names.into_iter().map(SmolStr::from).collect(),
            remove_overlaps,
        }
    }
}

impl ExpandStrokes {
    /// Expand stroked paths across the font (skipping background layers).
    pub fn apply(&self, font: &mut Font) -> Result<(), BabelfontError> {
        for glyph in font.glyphs.iter_mut() {
            if !self.glyphs.is_empty() && !self.glyphs.contains(&glyph.name) {
                continue;
            }
            for layer in glyph.layers.iter_mut() {
                if layer.is_background {
                    continue;
                }
                expand_strokes_in_layer(layer, self.remove_overlaps)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use babelfont::{FormatSpecific, Node, NodeType};
    use serde_json::json;

    fn make_path(pts: &[(f64, f64)], closed: bool, attr: serde_json::Value) -> Path {
        let mut fs = FormatSpecific::default();
        fs.insert(GLYPHS_ATTR_KEY.into(), attr);
        Path {
            nodes: pts
                .iter()
                .map(|&(x, y)| Node {
                    x,
                    y,
                    nodetype: NodeType::Line,
                    smooth: false,
                    format_specific: FormatSpecific::default(),
                    id: None,
                })
                .collect(),
            closed,
            format_specific: fs,
            id: None,
        }
    }

    fn bbox(paths: &[Path]) -> (f64, f64, f64, f64) {
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for p in paths {
            let bp = p.to_kurbo().unwrap();
            let r = bp.bounding_box();
            min_x = min_x.min(r.x0);
            min_y = min_y.min(r.y0);
            max_x = max_x.max(r.x1);
            max_y = max_y.max(r.y1);
        }
        (min_x, min_y, max_x, max_y)
    }

    #[test]
    fn butt_cap_horizontal_line() {
        let p = make_path(&[(100.0, 100.0), (300.0, 100.0)], false, json!({"strokeWidth": 40}));
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 100.0).abs() < 0.5);
        assert!((x1 - 300.0).abs() < 0.5);
        assert!((y0 - 80.0).abs() < 0.5);
        assert!((y1 - 120.0).abs() < 0.5);
    }

    #[test]
    fn round_cap_horizontal_line() {
        let p = make_path(
            &[(100.0, 100.0), (300.0, 100.0)],
            false,
            json!({"strokeWidth": 40, "lineCapStart": 1, "lineCapEnd": 1}),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 80.0).abs() < 0.5, "x0={x0}");
        assert!((x1 - 320.0).abs() < 0.5, "x1={x1}");
        assert!((y0 - 80.0).abs() < 0.5, "y0={y0}");
        assert!((y1 - 120.0).abs() < 0.5, "y1={y1}");
    }

    #[test]
    fn round_inscribed_cap_horizontal_line() {
        let p = make_path(
            &[(100.0, 100.0), (300.0, 100.0)],
            false,
            json!({"strokeWidth": 40, "lineCapStart": 2, "lineCapEnd": 2}),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 98.0).abs() < 0.5, "x0={x0}");
        assert!((x1 - 302.0).abs() < 0.5, "x1={x1}");
        assert!((y0 - 80.0).abs() < 0.5);
        assert!((y1 - 120.0).abs() < 0.5);
    }

    #[test]
    fn stroke_pos_offset() {
        let p = make_path(
            &[(100.0, 100.0), (300.0, 100.0)],
            false,
            json!({"strokeWidth": 40, "strokePos": 0.25}),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        let (_, y0, _, y1) = bbox(&out);
        assert!((y0 - 70.0).abs() < 0.5, "y0={y0}");
        assert!((y1 - 110.0).abs() < 0.5, "y1={y1}");
    }

    #[test]
    fn anisotropic_stroke_height() {
        let p = make_path(
            &[(100.0, 100.0), (300.0, 100.0), (300.0, 300.0)],
            false,
            json!({"strokeWidth": 40, "strokeHeight": 80}),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 100.0).abs() < 0.5, "x0={x0}");
        assert!((x1 - 320.0).abs() < 0.5, "x1={x1}");
        assert!((y0 - 60.0).abs() < 0.5, "y0={y0}");
        assert!((y1 - 300.0).abs() < 0.5, "y1={y1}");
    }

    #[test]
    fn closed_rectangle_has_outer_and_hole() {
        let p = make_path(
            &[(100.0, 100.0), (300.0, 100.0), (300.0, 300.0), (100.0, 300.0)],
            true,
            json!({"strokeWidth": 40}),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 2);
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 80.0).abs() < 0.5);
        assert!((x1 - 320.0).abs() < 0.5);
        assert!((y0 - 80.0).abs() < 0.5);
        assert!((y1 - 320.0).abs() < 0.5);
    }

    #[test]
    fn single_node_dot_expands_to_circle() {
        let p = make_path(
            &[(200.0, 500.0)],
            false,
            json!({"strokeWidth": 90, "lineCapStart": 1, "lineCapEnd": 1}),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 155.0).abs() < 0.5);
        assert!((x1 - 245.0).abs() < 0.5);
        assert!((y0 - 455.0).abs() < 0.5);
        assert!((y1 - 545.0).abs() < 0.5);
    }
}
