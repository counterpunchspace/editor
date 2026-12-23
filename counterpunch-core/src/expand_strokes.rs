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
//!
//! Supports two expansion modes:
//! - `remove_overlaps = false` (**variable-font compatible**): uses a
//!   deterministic fixed-topology Tiller–Hanson offset per segment with no
//!   adaptive subdivision and no `linesweeper` boolean union, so compatible
//!   skeleton stations with varying `strokeWidth`/`strokeHeight` always expand
//!   to 100% point-for-point compatible contours for `glyf`/`gvar`.
//! - `remove_overlaps = true` (**baked clean**): unions overlapping strokes
//!   with `linesweeper` into clean non-overlapping silhouettes.

use babelfont::{BabelfontError, Font, Layer, Path, Shape};
use kurbo::{
    Affine, BezPath, CubicBez, ParamCurve, ParamCurveArclen, PathEl, PathSeg, Point,
    Shape as KurboShape, Vec2,
};
use linesweeper::{binary_op, BinaryOp, FillRule};
use smol_str::SmolStr;

/// `format_specific` key for Glyphs 3 path attributes.
pub const GLYPHS_ATTR_KEY: &str = "com.schriftgestalt.Glyphs.attr";
/// `format_specific` key for Glyphs 3/4 node userData (holds `penPoints`).
pub const GLYPHS_USER_DATA_KEY: &str = "com.schriftgestalt.Glyphs.userData";
/// Key inside `userData` storing Glyphs 4 `GSPenPoint` entries on a node.
pub const PEN_POINTS_KEY: &str = "penPoints";
/// Cubic Bezier approximation constant for a 90-degree circular arc: 4*(sqrt(2)-1)/3.
const KAPPA: f64 = 0.552_284_749_830_793_6;
const MITER_LIMIT: f64 = 10.0;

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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GlyphsJoin {
    Miter,
    Round,
    Bevel,
}

impl GlyphsJoin {
    fn from_code(code: i64) -> Self {
        match code {
            1 => Self::Round,
            2 => Self::Bevel,
            _ => Self::Miter,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct StrokeSettings {
    pub width: f64,
    pub height: f64,
    pub has_explicit_height: bool,
    pub pos: f64,
    cap_start: GlyphsCap,
    cap_end: GlyphsCap,
    join: GlyphsJoin,
}

#[derive(Debug, Clone, Copy)]
pub struct PenPointSpec {
    pub t: f64,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub angle: Option<f64>,
    pub stroke_pos: Option<f64>,
    pub prog_in: f64,
    pub prog_out: f64,
}

#[derive(Debug, Clone, Copy)]
struct NibState {
    width: f64,
    height: f64,
    angle_deg: f64,
    pos: f64,
    prog_in: f64,
    prog_out: f64,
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

/// Extract Glyphs 3 stroke settings from a raw JSON `format_specific` object
/// using the exact same parsing and clamping rules as `stroke_settings`.
pub fn stroke_settings_from_format_specific_json(
    val: &serde_json::Value,
) -> Option<serde_json::Value> {
    let attr = val.get(GLYPHS_ATTR_KEY)?;
    let width = attr.get("strokeWidth").and_then(json_as_f64)?;
    if !width.is_finite() || width <= 0.0 {
        return None;
    }
    let explicit_height = attr
        .get("strokeHeight")
        .and_then(json_as_f64)
        .filter(|h| h.is_finite() && *h > 0.0);
    let height = explicit_height.unwrap_or(width);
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
        .unwrap_or(GlyphsCap::Butt) as u8;
    let cap_end = attr
        .get("lineCapEnd")
        .and_then(json_as_i64)
        .map(GlyphsCap::from_code)
        .unwrap_or(GlyphsCap::Butt) as u8;
    let join = attr
        .get("lineJoin")
        .and_then(json_as_i64)
        .map(GlyphsJoin::from_code)
        .unwrap_or(GlyphsJoin::Miter) as u8;
    Some(serde_json::json!({
        "strokeWidth": width,
        "strokeHeight": height,
        "strokePos": pos,
        "lineCapStart": cap_start,
        "lineCapEnd": cap_end,
        "lineJoin": join,
    }))
}

/// Extract Glyphs 3 stroke settings from a Babelfont `Path`, if stroked.
pub fn stroke_settings(path: &Path) -> Option<StrokeSettings> {
    let attr = path.format_specific.get(GLYPHS_ATTR_KEY)?;
    let width = attr.get("strokeWidth").and_then(json_as_f64)?;
    if !width.is_finite() || width <= 0.0 {
        return None;
    }
    let explicit_height = attr
        .get("strokeHeight")
        .and_then(json_as_f64)
        .filter(|h| h.is_finite() && *h > 0.0);
    let height = explicit_height.unwrap_or(width);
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
    let join = attr
        .get("lineJoin")
        .and_then(json_as_i64)
        .map(GlyphsJoin::from_code)
        .unwrap_or(GlyphsJoin::Miter);
    Some(StrokeSettings {
        width,
        height,
        has_explicit_height: explicit_height.is_some(),
        pos,
        cap_start,
        cap_end,
        join,
    })
}

/// Extract Glyphs 4 `penPoints` from a single Babelfont `Node`.
/// Parse Glyphs 4 `penPoints` on `node`, preserving each entry's original
/// raw array index before sorting by `t` (CW-140).
pub fn node_pen_points_indexed(node: &babelfont::Node) -> Vec<(usize, PenPointSpec)> {
    let Some(arr) = node
        .format_specific
        .get(GLYPHS_USER_DATA_KEY)
        .and_then(|ud| ud.get(PEN_POINTS_KEY))
        .and_then(|v| v.as_array())
    else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for (raw_idx, item) in arr.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let t = obj
            .get("t")
            .and_then(json_as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 1.0))
            .unwrap_or(0.0);
        let width = obj
            .get("width")
            .and_then(json_as_f64)
            .filter(|v| v.is_finite() && *v > 0.0);
        let height = obj
            .get("height")
            .and_then(json_as_f64)
            .filter(|v| v.is_finite() && *v > 0.0);
        let angle = obj
            .get("angle")
            .and_then(json_as_f64)
            .filter(|v| v.is_finite());
        let stroke_pos = obj
            .get("strokePos")
            .and_then(json_as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 1.0));
        let prog_in = obj
            .get("progIn")
            .and_then(json_as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 4.0))
            .unwrap_or(1.0);
        let prog_out = obj
            .get("progOut")
            .and_then(json_as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 4.0))
            .unwrap_or(1.0);
        out.push((
            raw_idx,
            PenPointSpec {
                t,
                width,
                height,
                angle,
                stroke_pos,
                prog_in,
                prog_out,
            },
        ));
    }
    out.sort_by(|a, b| {
        a.1.t
            .partial_cmp(&b.1.t)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out
}

pub fn node_pen_points(node: &babelfont::Node) -> Vec<PenPointSpec> {
    node_pen_points_indexed(node)
        .into_iter()
        .map(|(_, spec)| spec)
        .collect()
}

/// True when any node on `path` carries Glyphs 4 `penPoints`.
pub fn path_has_pen_points(path: &Path) -> bool {
    path.nodes.iter().any(|n| !node_pen_points(n).is_empty())
}

/// True when the path has a positive `strokeWidth` in its Glyphs 3/4 attributes.
pub fn path_has_stroke(path: &Path) -> bool {
    stroke_settings(path).is_some() || crate::pen::path_has_pen(path)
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
                    let seg = CubicBez::new(p0, c1, c2, p1);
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
                    let seg = CubicBez::new(p0, c1, c2, p1);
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

#[inline]
fn left_normal(v: Vec2) -> Vec2 {
    let len = v.hypot();
    if len > 1e-9 {
        Vec2::new(-v.y / len, v.x / len)
    } else {
        Vec2::new(0.0, 1.0)
    }
}

#[inline]
fn unit_vec(v: Vec2) -> Vec2 {
    let len = v.hypot();
    if len > 1e-9 {
        v / len
    } else {
        Vec2::new(1.0, 0.0)
    }
}

/// Intersect lines `(a0, a0 + da)` and `(b0, b0 + db)`. Returns `None` if nearly parallel.
fn intersect_lines(a0: Point, da: Vec2, b0: Point, db: Vec2) -> Option<Point> {
    let denom = da.cross(db);
    if denom.abs() < 1e-6 {
        return None;
    }
    let t = (b0 - a0).cross(db) / denom;
    Some(a0 + da * t)
}

/// Deterministic offset segment (either a single Line or a single Cubic).
#[derive(Debug, Clone, Copy)]
enum OffsetSeg {
    Line(Point, Point),
    Cubic(Point, Point, Point, Point),
}

impl OffsetSeg {
    fn start(self) -> Point {
        match self {
            Self::Line(p0, _) | Self::Cubic(p0, _, _, _) => p0,
        }
    }

    fn end(self) -> Point {
        match self {
            Self::Line(_, p1) | Self::Cubic(_, _, _, p1) => p1,
        }
    }

    fn start_tangent(self) -> Vec2 {
        match self {
            Self::Line(p0, p1) => unit_vec(p1 - p0),
            Self::Cubic(p0, c1, c2, p1) => {
                let d1 = c1 - p0;
                if d1.hypot2() > 1e-9 {
                    unit_vec(d1)
                } else {
                    let d2 = c2 - p0;
                    if d2.hypot2() > 1e-9 {
                        unit_vec(d2)
                    } else {
                        unit_vec(p1 - p0)
                    }
                }
            }
        }
    }

    fn end_tangent(self) -> Vec2 {
        match self {
            Self::Line(p0, p1) => unit_vec(p1 - p0),
            Self::Cubic(p0, c1, c2, p1) => {
                let d1 = p1 - c2;
                if d1.hypot2() > 1e-9 {
                    unit_vec(d1)
                } else {
                    let d2 = p1 - c1;
                    if d2.hypot2() > 1e-9 {
                        unit_vec(d2)
                    } else {
                        unit_vec(p1 - p0)
                    }
                }
            }
        }
    }

    fn reversed(self) -> Self {
        match self {
            Self::Line(p0, p1) => Self::Line(p1, p0),
            Self::Cubic(p0, c1, c2, p1) => Self::Cubic(p1, c2, c1, p0),
        }
    }

    fn push_to(self, bp: &mut BezPath) {
        match self {
            Self::Line(_, p1) => bp.line_to(p1),
            Self::Cubic(_, c1, c2, p1) => bp.curve_to(c1, c2, p1),
        }
    }
}

/// Tiller–Hanson offset of a single cubic Bezier by signed distance `d` along left normal.
fn tiller_hanson_cubic(c: CubicBez, d: f64) -> OffsetSeg {
    let e0 = c.p1 - c.p0;
    let e1 = c.p2 - c.p1;
    let e2 = c.p3 - c.p2;

    let n0 = left_normal(if e0.hypot2() > 1e-9 {
        e0
    } else if (c.p2 - c.p0).hypot2() > 1e-9 {
        c.p2 - c.p0
    } else {
        c.p3 - c.p0
    });
    let n2 = left_normal(if e2.hypot2() > 1e-9 {
        e2
    } else if (c.p3 - c.p1).hypot2() > 1e-9 {
        c.p3 - c.p1
    } else {
        c.p3 - c.p0
    });
    let n1 = left_normal(if e1.hypot2() > 1e-9 { e1 } else { c.p3 - c.p0 });

    let q0 = c.p0 + n0 * d;
    let q3 = c.p3 + n2 * d;

    let a0 = c.p0 + n0 * d;
    let a1 = c.p1 + n0 * d;
    let b0 = c.p1 + n1 * d;
    let b1 = c.p2 + n1 * d;
    let d0 = c.p2 + n2 * d;
    let d1 = c.p3 + n2 * d;

    let max_dev = d.abs() * 4.0 + 1e-3;
    let q1 = intersect_lines(a0, a1 - a0, b0, b1 - b0)
        .filter(|p| (*p - (c.p1 + n0 * d)).hypot() < max_dev)
        .unwrap_or(c.p1 + n0 * d);
    let q2 = intersect_lines(b0, b1 - b0, d0, d1 - d0)
        .filter(|p| (*p - (c.p2 + n2 * d)).hypot() < max_dev)
        .unwrap_or(c.p2 + n2 * d);

    OffsetSeg::Cubic(q0, q1, q2, q3)
}

/// Convert a skeleton `PathSeg` into fixed-topology offset segments at signed left-normal distance `d`.
/// Every Line -> 1 OffsetSeg::Line; every Cubic/Quad -> 2 OffsetSeg::Cubic (split at t = 0.5).
fn offset_path_seg(seg: PathSeg, d: f64) -> Vec<OffsetSeg> {
    match seg {
        PathSeg::Line(l) => {
            let n = left_normal(l.p1 - l.p0);
            vec![OffsetSeg::Line(l.p0 + n * d, l.p1 + n * d)]
        }
        PathSeg::Quad(q) => {
            let c = q.raise();
            let c1 = c.subsegment(0.0..0.5);
            let c2 = c.subsegment(0.5..1.0);
            vec![tiller_hanson_cubic(c1, d), tiller_hanson_cubic(c2, d)]
        }
        PathSeg::Cubic(c) => {
            let c1 = c.subsegment(0.0..0.5);
            let c2 = c.subsegment(0.5..1.0);
            vec![tiller_hanson_cubic(c1, d), tiller_hanson_cubic(c2, d)]
        }
    }
}

/// Emit a deterministic join between `prev` and `next` around skeleton vertex `center`.
/// Always emits the exact same node topology for a given `GlyphsJoin` across stations.
fn emit_join(
    bp: &mut BezPath,
    prev: OffsetSeg,
    next: OffsetSeg,
    center: Point,
    radius: f64,
    join: GlyphsJoin,
) {
    let p_end = prev.end();
    let p_start = next.start();
    match join {
        GlyphsJoin::Bevel => {
            bp.line_to(p_start);
        }
        GlyphsJoin::Miter => {
            let t0 = prev.end_tangent();
            let t1 = next.start_tangent();
            let limit = radius.abs() * MITER_LIMIT;
            let miter = intersect_lines(p_end, t0, p_start, t1)
                .filter(|m| (*m - center).hypot() <= limit)
                .unwrap_or_else(|| p_end.midpoint(p_start));
            bp.line_to(miter);
            bp.line_to(p_start);
        }
        GlyphsJoin::Round => {
            let v0 = p_end - center;
            let v1 = p_start - center;
            let r0 = v0.hypot();
            let r1 = v1.hypot();
            if r0 > 1e-6 && r1 > 1e-6 {
                let a0 = v0.atan2();
                let a1 = v1.atan2();
                let mut da = a1 - a0;
                while da > std::f64::consts::PI {
                    da -= std::f64::consts::TAU;
                }
                while da < -std::f64::consts::PI {
                    da += std::f64::consts::TAU;
                }
                let k = (4.0 / 3.0) * (da / 4.0).tan();
                let c1 = p_end + Vec2::new(-v0.y, v0.x) * k;
                let c2 = p_start - Vec2::new(-v1.y, v1.x) * k;
                bp.curve_to(c1, c2, p_start);
            } else {
                bp.curve_to(p_end, p_start, p_start);
            }
        }
    }
}

/// Emit a deterministic cap from `from` to `to` with outward unit tangent `out_dir`.
fn emit_cap(
    bp: &mut BezPath,
    from: Point,
    to: Point,
    out_dir: Vec2,
    half_width: f64,
    cap: GlyphsCap,
) {
    match cap {
        GlyphsCap::Butt => {
            bp.line_to(to);
        }
        GlyphsCap::Square => {
            let ext = out_dir * half_width;
            bp.line_to(from + ext);
            bp.line_to(to + ext);
            bp.line_to(to);
        }
        GlyphsCap::Round | GlyphsCap::RoundInscribed => {
            let mid = from.midpoint(to);
            let r_vec = (from - mid).hypot();
            let apex = mid + out_dir * r_vec;
            let c1 = from + out_dir * (r_vec * KAPPA);
            let c2 = apex + (from - mid) * KAPPA;
            let c3 = apex + (to - mid) * KAPPA;
            let c4 = to + out_dir * (r_vec * KAPPA);
            bp.curve_to(c1, c2, apex);
            bp.curve_to(c3, c4, to);
        }
    }
}

/// Build deterministic, variable-font-compatible offset contours for `skeleton` in uniform space.
fn stroke_deterministic(skeleton: &BezPath, settings: StrokeSettings, closed: bool) -> Vec<BezPath> {
    let segs: Vec<PathSeg> = skeleton.segments().collect();
    if segs.is_empty() {
        return Vec::new();
    }

    let left_d = settings.width * settings.pos;
    let right_d = settings.width * (1.0 - settings.pos);

    // Group offset segments per skeleton segment so joins only occur at real skeleton vertices.
    let left_groups: Vec<Vec<OffsetSeg>> = segs
        .iter()
        .map(|&s| offset_path_seg(s, left_d))
        .collect();
    let right_groups: Vec<Vec<OffsetSeg>> = segs
        .iter()
        .map(|&s| offset_path_seg(s, -right_d))
        .collect();

    if closed {
        let mut left_bp = BezPath::new();
        let n = segs.len();
        left_bp.move_to(left_groups[0][0].start());
        for i in 0..n {
            for seg in &left_groups[i] {
                seg.push_to(&mut left_bp);
            }
            let next_i = (i + 1) % n;
            let prev_seg = *left_groups[i].last().unwrap();
            let next_seg = left_groups[next_i][0];
            emit_join(
                &mut left_bp,
                prev_seg,
                next_seg,
                segs[i].end(),
                left_d,
                settings.join,
            );
        }
        left_bp.close_path();

        // Right loop traversed in reverse so outer/inner have opposite winding
        let mut right_bp = BezPath::new();
        let rev_groups: Vec<Vec<OffsetSeg>> = right_groups
            .iter()
            .rev()
            .map(|grp| grp.iter().rev().map(|s| s.reversed()).collect())
            .collect();
        let rev_verts: Vec<Point> = segs.iter().rev().map(|s| s.start()).collect();
        right_bp.move_to(rev_groups[0][0].start());
        for i in 0..n {
            for seg in &rev_groups[i] {
                seg.push_to(&mut right_bp);
            }
            let next_i = (i + 1) % n;
            let prev_seg = *rev_groups[i].last().unwrap();
            let next_seg = rev_groups[next_i][0];
            emit_join(
                &mut right_bp,
                prev_seg,
                next_seg,
                rev_verts[i],
                right_d,
                settings.join,
            );
        }
        right_bp.close_path();

        // CW-103: Determine `[outer, inner]` ordering and deterministic winding strictly
        // from `skeleton.area() >= 0.0` (station-invariant) rather than offset contour
        // areas, so heavy variable stations whose inner contour self-inverts never flip
        // contour order or winding relative to lighter stations.
        // In `stroke_deterministic`, `left_bp` is traversed forward and `right_bp` in
        // reverse: reversing both maps CCW->CW (inner) and CW->CCW (outer).
        return if skeleton.area() >= 0.0 {
            vec![right_bp.reverse_subpaths(), left_bp.reverse_subpaths()]
        } else {
            vec![left_bp.reverse_subpaths(), right_bp.reverse_subpaths()]
        };
    }

    // Open path: left forward -> end cap -> right backward -> start cap -> close
    let n = segs.len();
    let mut bp = BezPath::new();
    let first_left = left_groups[0][0];
    bp.move_to(first_left.start());

    for i in 0..n {
        for seg in &left_groups[i] {
            seg.push_to(&mut bp);
        }
        if i + 1 < n {
            emit_join(
                &mut bp,
                *left_groups[i].last().unwrap(),
                left_groups[i + 1][0],
                segs[i].end(),
                left_d,
                settings.join,
            );
        }
    }

    // End cap from last left point to last right point
    let last_left = *left_groups[n - 1].last().unwrap();
    let last_right = *right_groups[n - 1].last().unwrap();
    emit_cap(
        &mut bp,
        last_left.end(),
        last_right.end(),
        last_left.end_tangent(),
        settings.width * 0.5,
        settings.cap_end,
    );

    // Right side backward
    for i in (0..n).rev() {
        for seg in right_groups[i].iter().rev() {
            seg.reversed().push_to(&mut bp);
        }
        if i > 0 {
            let prev_rev = right_groups[i][0].reversed();
            let next_rev = right_groups[i - 1].last().unwrap().reversed();
            emit_join(
                &mut bp,
                prev_rev,
                next_rev,
                segs[i].start(),
                right_d,
                settings.join,
            );
        }
    }

    // Start cap from first right point back to first left point
    let first_right = right_groups[0][0];
    emit_cap(
        &mut bp,
        first_right.start(),
        first_left.start(),
        -first_left.start_tangent(),
        settings.width * 0.5,
        settings.cap_start,
    );
    bp.close_path();

    // CW-219: Unconditionally reverse to emit deterministic CCW outer winding
    // across all variable stations (independent of signed area sign flips on
    // tight self-intersecting loops).
    bp = bp.reverse_subpaths();
    vec![bp]
}

fn base_nib_state(base: StrokeSettings) -> NibState {
    NibState {
        width: base.width,
        height: if base.has_explicit_height {
            base.height
        } else {
            base.width
        },
        angle_deg: 0.0,
        pos: base.pos,
        prog_in: 1.0,
        prog_out: 1.0,
    }
}

fn resolve_nib_state(spec: &PenPointSpec, base: StrokeSettings) -> NibState {
    let width = spec.width.unwrap_or(base.width);
    let height = spec.height.unwrap_or_else(|| {
        if base.has_explicit_height {
            base.height
        } else {
            width
        }
    });
    let angle_deg = spec.angle.unwrap_or(0.0);
    let pos = spec.stroke_pos.unwrap_or(base.pos);
    NibState {
        width,
        height,
        angle_deg,
        pos,
        prog_in: spec.prog_in,
        prog_out: spec.prog_out,
    }
}

struct ArcTable {
    cum_lengths: Vec<f64>,
    total_length: f64,
    sub_samples: Vec<Vec<f64>>,
}

fn build_arc_table(segs: &[PathSeg]) -> ArcTable {
    let mut cum_lengths = Vec::with_capacity(segs.len() + 1);
    let mut sub_samples = Vec::with_capacity(segs.len());
    cum_lengths.push(0.0);
    let mut total = 0.0;
    const SAMPLES: usize = 8;
    for &seg in segs {
        match seg {
            PathSeg::Line(l) => {
                let len = (l.p1 - l.p0).hypot();
                sub_samples.push(vec![0.0, len]);
                total += len;
            }
            PathSeg::Quad(_) | PathSeg::Cubic(_) => {
                let c = match seg {
                    PathSeg::Quad(q) => q.raise(),
                    PathSeg::Cubic(c) => c,
                    PathSeg::Line(_) => unreachable!(),
                };
                let mut samples = Vec::with_capacity(SAMPLES + 1);
                samples.push(0.0);
                let mut acc = 0.0;
                let mut prev = c.p0;
                for k in 1..=SAMPLES {
                    let pt = c.eval(k as f64 / SAMPLES as f64);
                    acc += (pt - prev).hypot();
                    samples.push(acc);
                    prev = pt;
                }
                sub_samples.push(samples);
                total += acc;
            }
        }
        cum_lengths.push(total);
    }
    ArcTable {
        cum_lengths,
        total_length: total,
        sub_samples,
    }
}

fn arc_length_at(table: &ArcTable, seg_idx: usize, t: f64) -> f64 {
    if seg_idx == 0 && t <= 0.0 {
        return 0.0;
    }
    if seg_idx >= table.sub_samples.len() {
        return table.total_length;
    }
    let base = table.cum_lengths[seg_idx];
    let tc = t.clamp(0.0, 1.0);
    let samples = &table.sub_samples[seg_idx];
    if samples.len() == 2 {
        return base + samples[1] * tc;
    }
    let scaled = tc * (samples.len() - 1) as f64;
    let idx = (scaled.floor() as usize).min(samples.len() - 2);
    let frac = scaled - idx as f64;
    base + samples[idx] + (samples[idx + 1] - samples[idx]) * frac
}

struct PchipChannel {
    xs: Vec<f64>,
    ys: Vec<f64>,
    ms: Vec<f64>,
    prog_in: Vec<f64>,
    prog_out: Vec<f64>,
    period: f64,
}

fn build_pchip_channel(
    xs: Vec<f64>,
    ys: Vec<f64>,
    prog_in: Vec<f64>,
    prog_out: Vec<f64>,
    closed_period: f64,
) -> PchipChannel {
    let n = xs.len();
    if n <= 1 {
        return PchipChannel {
            xs,
            ys,
            ms: vec![0.0; n],
            prog_in,
            prog_out,
            period: closed_period,
        };
    }
    if closed_period > 0.0 {
        let mut hs = Vec::with_capacity(n);
        let mut ds = Vec::with_capacity(n);
        for i in 0..n {
            let next = (i + 1) % n;
            let h = if next == 0 {
                xs[0] + closed_period - xs[i]
            } else {
                xs[next] - xs[i]
            };
            let safe_h = h.max(1e-9);
            hs.push(safe_h);
            ds.push((ys[next] - ys[i]) / safe_h);
        }
        let mut ms = vec![0.0; n];
        for i in 0..n {
            let prev = (i + n - 1) % n;
            let d0 = ds[prev];
            let d1 = ds[i];
            if d0 * d1 > 0.0 {
                let h0 = hs[prev];
                let h1 = hs[i];
                let w1 = 2.0 * h1 + h0;
                let w2 = h1 + 2.0 * h0;
                ms[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
            }
        }
        return PchipChannel {
            xs,
            ys,
            ms,
            prog_in,
            prog_out,
            period: closed_period,
        };
    }

    let mut hs = Vec::with_capacity(n - 1);
    let mut ds = Vec::with_capacity(n - 1);
    for i in 0..(n - 1) {
        let h = (xs[i + 1] - xs[i]).max(1e-9);
        hs.push(h);
        ds.push((ys[i + 1] - ys[i]) / h);
    }
    if n == 2 {
        return PchipChannel {
            xs,
            ys,
            ms: vec![ds[0], ds[0]],
            prog_in,
            prog_out,
            period: 0.0,
        };
    }
    let mut ms = vec![0.0; n];
    for i in 1..(n - 1) {
        let d0 = ds[i - 1];
        let d1 = ds[i];
        if d0 * d1 > 0.0 {
            let h0 = hs[i - 1];
            let h1 = hs[i];
            let w1 = 2.0 * h1 + h0;
            let w2 = h1 + 2.0 * h0;
            ms[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
        }
    }
    let end_slope = |h0: f64, h1: f64, d0: f64, d1: f64| -> f64 {
        if d0.abs() < 1e-12 {
            return 0.0;
        }
        let mut m = ((2.0 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
        if m * d0 <= 0.0 {
            return 0.0;
        }
        if m.abs() > 3.0 * d0.abs() {
            m = 3.0 * d0;
        }
        m
    };
    ms[0] = end_slope(hs[0], hs[1], ds[0], ds[1]);
    ms[n - 1] = end_slope(hs[n - 2], hs[n - 3], ds[n - 2], ds[n - 3]);
    PchipChannel {
        xs,
        ys,
        ms,
        prog_in,
        prog_out,
        period: 0.0,
    }
}

fn eval_pchip(ch: &PchipChannel, x: f64) -> f64 {
    let n = ch.xs.len();
    if n == 0 {
        return 0.0;
    }
    if n == 1 {
        return ch.ys[0];
    }
    let xq = if ch.period > 0.0 {
        let mut m = x % ch.period;
        if m < 0.0 {
            m += ch.period;
        }
        m
    } else {
        if x <= ch.xs[0] {
            return ch.ys[0];
        }
        if x >= ch.xs[n - 1] {
            return ch.ys[n - 1];
        }
        x
    };
    let mut prev = n - 1;
    let mut next = 0usize;
    let mut found = false;
    for i in 0..n {
        if ch.xs[i] >= xq - 1e-9 {
            next = i;
            prev = if i == 0 { n - 1 } else { i - 1 };
            found = true;
            break;
        }
    }
    if !found {
        prev = n - 1;
        next = 0;
    }
    let x0 = ch.xs[prev];
    let mut x1 = ch.xs[next];
    let mut xe = xq;
    if ch.period > 0.0 && x1 < x0 {
        x1 += ch.period;
        if xe < x0 {
            xe += ch.period;
        }
    }
    let h = x1 - x0;
    if h.abs() < 1e-9 {
        return ch.ys[next];
    }
    let r = ((xe - x0) / h).clamp(0.0, 1.0);
    let d = (ch.ys[next] - ch.ys[prev]) / h;
    let shape_slope = |m_pchip: f64, prog: f64| -> f64 {
        if prog <= 1.0 {
            d + (m_pchip - d) * prog.max(0.0)
        } else {
            m_pchip / prog
        }
    };
    let m0 = shape_slope(ch.ms[prev], ch.prog_out[prev]);
    let m1 = shape_slope(ch.ms[next], ch.prog_in[next]);
    let r2 = r * r;
    let r3 = r2 * r;
    let h00 = 2.0 * r3 - 3.0 * r2 + 1.0;
    let h10 = r3 - 2.0 * r2 + r;
    let h01 = -2.0 * r3 + 3.0 * r2;
    let h11 = r3 - r2;
    h00 * ch.ys[prev] + h10 * h * m0 + h01 * ch.ys[next] + h11 * h * m1
}

struct NibSpline {
    width: PchipChannel,
    height: PchipChannel,
    angle_deg: PchipChannel,
    pos: PchipChannel,
}

fn build_nib_spline(stops: &[(f64, NibState)], total_length: f64, closed: bool) -> NibSpline {
    let mut dedup: Vec<(f64, NibState)> = Vec::with_capacity(stops.len());
    for &(s, nib) in stops {
        if let Some(last) = dedup.last_mut() {
            if (s - last.0).abs() < 1e-6 {
                *last = (s, nib);
                continue;
            }
        }
        dedup.push((s, nib));
    }
    // CW-117: On closed paths, a stop at `s == total_length` duplicates the seam
    // stop at `s == 0.0` (zero wrap-around interval in periodic PCHIP); pop it.
    if closed
        && dedup.len() > 1
        && (total_length - dedup.last().unwrap().0 + dedup[0].0).abs() < 1e-6
    {
        dedup.pop();
    }
    let xs: Vec<f64> = dedup.iter().map(|d| d.0).collect();
    let ws: Vec<f64> = dedup.iter().map(|d| d.1.width).collect();
    let hs: Vec<f64> = dedup.iter().map(|d| d.1.height).collect();
    let ps: Vec<f64> = dedup.iter().map(|d| d.1.pos).collect();
    let pin: Vec<f64> = dedup.iter().map(|d| d.1.prog_in).collect();
    let pout: Vec<f64> = dedup.iter().map(|d| d.1.prog_out).collect();
    let mut angles: Vec<f64> = Vec::with_capacity(dedup.len());
    for (i, d) in dedup.iter().enumerate() {
        let mut a = d.1.angle_deg;
        if i > 0 {
            let mut delta = (a - angles[i - 1]) % 360.0;
            if delta > 180.0 {
                delta -= 360.0;
            } else if delta < -180.0 {
                delta += 360.0;
            }
            a = angles[i - 1] + delta;
        }
        angles.push(a);
    }
    let period = if closed { total_length.max(1e-6) } else { 0.0 };
    NibSpline {
        width: build_pchip_channel(xs.clone(), ws, pin.clone(), pout.clone(), period),
        height: build_pchip_channel(xs.clone(), hs, pin.clone(), pout.clone(), period),
        angle_deg: build_pchip_channel(xs.clone(), angles, pin.clone(), pout.clone(), period),
        pos: build_pchip_channel(xs, ps, pin, pout, period),
    }
}

fn eval_nib_spline(spline: &NibSpline, s: f64) -> NibState {
    NibState {
        width: eval_pchip(&spline.width, s).max(0.1),
        height: eval_pchip(&spline.height, s).max(0.1),
        angle_deg: eval_pchip(&spline.angle_deg, s),
        pos: eval_pchip(&spline.pos, s).clamp(0.0, 1.0),
        prog_in: 1.0,
        prog_out: 1.0,
    }
}

/// Compute left and right offset vectors at a skeleton point given unit tangent `t_hat` and `NibState`.
///
/// Matches Glyphs 4 `GSPenPoint` semantics:
/// - `angle_deg` rotates the left normal CCW by `+angle_deg` degrees, with `width` along that rotated nib axis.
/// - When `angle_deg == 0` and `height != width`, uses the axis-aligned elliptical nib support width.
fn nib_offset_vectors(t_hat: Vec2, nib: NibState) -> (Vec2, Vec2) {
    let n = left_normal(t_hat);
    let (dir, eff_w) = if nib.angle_deg.abs() > 1e-6 {
        let rad = nib.angle_deg.to_radians();
        let (sa, ca) = rad.sin_cos();
        let rot = Vec2::new(n.x * ca - n.y * sa, n.x * sa + n.y * ca);
        (rot, nib.width)
    } else if (nib.height - nib.width).abs() > 1e-4 {
        let rx = nib.width * 0.5;
        let ry = nib.height * 0.5;
        let eff = 2.0 * (rx * n.x).hypot(ry * n.y);
        (n, eff)
    } else {
        (n, nib.width)
    };
    let left = dir * (eff_w * nib.pos);
    let right = -dir * (eff_w * (1.0 - nib.pos));
    (left, right)
}

fn split_seg_at_params(seg: PathSeg, ts: &[f64]) -> Vec<(OffsetSeg, f64, f64)> {
    let base = match seg {
        PathSeg::Line(l) => OffsetSeg::Line(l.p0, l.p1),
        PathSeg::Quad(q) => {
            let c = q.raise();
            OffsetSeg::Cubic(c.p0, c.p1, c.p2, c.p3)
        }
        PathSeg::Cubic(c) => OffsetSeg::Cubic(c.p0, c.p1, c.p2, c.p3),
    };
    if ts.is_empty() {
        return vec![(base, 0.0, 1.0)];
    }
    let mut out = Vec::with_capacity(ts.len() + 1);
    let mut prev = 0.0;
    for &t in ts {
        if t <= prev + 1e-6 || t >= 1.0 - 1e-6 {
            continue;
        }
        let sub = match base {
            OffsetSeg::Line(p0, p1) => OffsetSeg::Line(p0.lerp(p1, prev), p0.lerp(p1, t)),
            OffsetSeg::Cubic(p0, p1, p2, p3) => {
                let c = CubicBez::new(p0, p1, p2, p3).subsegment(prev..t);
                OffsetSeg::Cubic(c.p0, c.p1, c.p2, c.p3)
            }
        };
        out.push((sub, prev, t));
        prev = t;
    }
    let last_sub = match base {
        OffsetSeg::Line(p0, p1) => OffsetSeg::Line(p0.lerp(p1, prev), p1),
        OffsetSeg::Cubic(p0, p1, p2, p3) => {
            let c = CubicBez::new(p0, p1, p2, p3).subsegment(prev..1.0);
            OffsetSeg::Cubic(c.p0, c.p1, c.p2, c.p3)
        }
    };
    out.push((last_sub, prev, 1.0));
    out
}

fn eval_cubic_tan(c: CubicBez, t: f64) -> Vec2 {
    let u = 1.0 - t;
    let dx = 3.0 * u * u * (c.p1.x - c.p0.x)
        + 6.0 * u * t * (c.p2.x - c.p1.x)
        + 3.0 * t * t * (c.p3.x - c.p2.x);
    let dy = 3.0 * u * u * (c.p1.y - c.p0.y)
        + 6.0 * u * t * (c.p2.y - c.p1.y)
        + 3.0 * t * t * (c.p3.y - c.p2.y);
    let len = dx.hypot(dy);
    if len > 1e-7 {
        return Vec2::new(dx / len, dy / len);
    }
    let eps = 1e-3;
    let t0 = (t - eps).max(0.0);
    let t1 = (t + eps).min(1.0);
    let raw = c.eval(t1) - c.eval(t0);
    if raw.hypot() > 1e-9 {
        unit_vec(raw)
    } else {
        Vec2::new(1.0, 0.0)
    }
}

fn offset_subseg_variable(
    seg: OffsetSeg,
    seg_idx: usize,
    ta: f64,
    tb: f64,
    arc_table: &ArcTable,
    spline: &NibSpline,
    side_left: bool,
) -> Vec<OffsetSeg> {
    let pick = |t_hat: Vec2, orig_t: f64| -> Vec2 {
        let s = arc_length_at(arc_table, seg_idx, orig_t);
        let nib = eval_nib_spline(spline, s);
        let (l, r) = nib_offset_vectors(t_hat, nib);
        if side_left {
            l
        } else {
            r
        }
    };
    match seg {
        OffsetSeg::Line(p0, p1) => {
            let t_hat = unit_vec(p1 - p0);
            if t_hat.hypot() < 1e-9 {
                return Vec::new();
            }
            let eval_q = |u: f64| -> Point {
                let orig_t = ta + (tb - ta) * u;
                p0.lerp(p1, u) + pick(t_hat, orig_t)
            };
            let h = 1e-3;
            let q0 = eval_q(0.0);
            let q3 = eval_q(1.0);
            let qh = eval_q(h);
            let q2h = eval_q(2.0 * h);
            let d0 = ((-3.0 * q0.to_vec2()) + (4.0 * qh.to_vec2()) - q2h.to_vec2()) / (2.0 * h);
            let q1h = eval_q(1.0 - h);
            let q12h = eval_q(1.0 - 2.0 * h);
            let d1 = ((3.0 * q3.to_vec2()) - (4.0 * q1h.to_vec2()) + q12h.to_vec2()) / (2.0 * h);
            vec![OffsetSeg::Cubic(
                q0,
                q0 + d0 * (1.0 / 3.0),
                q3 - d1 * (1.0 / 3.0),
                q3,
            )]
        }
        OffsetSeg::Cubic(p0, p1, p2, p3) => {
            let c = CubicBez::new(p0, p1, p2, p3);
            let eval_q = |u: f64| -> Point {
                let orig_t = ta + (tb - ta) * u;
                c.eval(u) + pick(eval_cubic_tan(c, u), orig_t)
            };
            const N: usize = 4;
            let dt = 1.0 / N as f64;
            let h = 1e-3;
            let mut out = Vec::with_capacity(N);
            for k in 0..N {
                let u0 = k as f64 * dt;
                let u1 = (k + 1) as f64 * dt;
                let q0 = eval_q(u0);
                let q3 = eval_q(u1);
                let qh = eval_q(u0 + h);
                let q2h = eval_q(u0 + 2.0 * h);
                let d0 =
                    ((-3.0 * q0.to_vec2()) + (4.0 * qh.to_vec2()) - q2h.to_vec2()) / (2.0 * h);
                let q1h = eval_q(u1 - h);
                let q12h = eval_q(u1 - 2.0 * h);
                let d1 =
                    ((3.0 * q3.to_vec2()) - (4.0 * q1h.to_vec2()) + q12h.to_vec2()) / (2.0 * h);
                out.push(OffsetSeg::Cubic(
                    q0,
                    q0 + d0 * (dt / 3.0),
                    q3 - d1 * (dt / 3.0),
                    q3,
                ));
            }
            out
        }
    }
}

/// Deterministic variable-width pen-point stroker for paths whose nodes carry
/// Glyphs 4 `penPoints`.
fn stroke_with_pen_points(
    path: &Path,
    skeleton: &BezPath,
    settings: StrokeSettings,
) -> Vec<BezPath> {
    let mut segs: Vec<PathSeg> = skeleton.segments().collect();
    if segs.is_empty() {
        return Vec::new();
    }
    let num_segs = segs.len();
    let arc_table = build_arc_table(&segs);

    // Map each on-curve node in `path.nodes` to its incoming segment index,
    // matching Glyphs 4 `GSPenPoint` semantics:
    // - Open path: `oc_idx == 0` has no incoming segment (ignored);
    //   `oc_idx >= 1` owns segment `oc_idx - 1` (`t = 0` at start, `t = 1` at end).
    // - Closed path: `Path::to_kurbo()` starts at the last on-curve node, so
    //   `segs[oc_idx]` ends at `on_curve_nodes[oc_idx]`.
    let on_curve_nodes: Vec<&babelfont::Node> = path
        .nodes
        .iter()
        .filter(|n| n.nodetype != babelfont::NodeType::OffCurve)
        .collect();

    let mut stops: Vec<(f64, NibState)> = Vec::new();
    let mut interior_ts: Vec<Vec<f64>> = vec![Vec::new(); num_segs];

    for (oc_idx, node) in on_curve_nodes.iter().enumerate() {
        let seg_idx = if path.closed {
            if oc_idx < num_segs {
                oc_idx
            } else {
                continue;
            }
        } else if oc_idx >= 1 && oc_idx - 1 < num_segs {
            oc_idx - 1
        } else {
            continue;
        };
        let pps = node_pen_points(node);
        for pp in pps {
            let nib = resolve_nib_state(&pp, settings);
            let s = arc_length_at(&arc_table, seg_idx, pp.t);
            stops.push((s, nib));
            if pp.t > 1e-6 && pp.t < 1.0 - 1e-6 {
                interior_ts[seg_idx].push(pp.t);
            }
        }
    }
    if stops.is_empty() {
        return stroke_uniform(skeleton, settings, path.closed);
    }
    stops.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    // On open paths, anchor endpoints without an explicit pen point to the path's
    // base `StrokeSettings`, matching Glyphs 4.
    if !path.closed {
        let base_nib = base_nib_state(settings);
        if stops.first().is_none_or(|(s, _)| *s > 1e-4) {
            stops.insert(0, (0.0, base_nib));
        }
        if stops
            .last()
            .is_none_or(|(s, _)| (arc_table.total_length - *s).abs() > 1e-4)
        {
            stops.push((arc_table.total_length, base_nib));
        }
    }
    let spline = build_nib_spline(&stops, arc_table.total_length, path.closed);

    // CW-116: Honor Glyphs inscribed round cap (`lineCapStart/End == 2`) on open
    // pen-point paths by insetting endpoints by `(nib.width * 0.5 - 2.0).max(0.0)`.
    if !path.closed {
        let trim_s = if settings.cap_start == GlyphsCap::RoundInscribed {
            (eval_nib_spline(&spline, 0.0).width * 0.5 - 2.0).max(0.0)
        } else {
            0.0
        };
        let trim_e = if settings.cap_end == GlyphsCap::RoundInscribed {
            (eval_nib_spline(&spline, arc_table.total_length).width * 0.5 - 2.0).max(0.0)
        } else {
            0.0
        };
        if trim_s > 0.0 || trim_e > 0.0 {
            let trimmed = trim_open_endpoints(skeleton, trim_s, trim_e);
            let trimmed_segs: Vec<PathSeg> = trimmed.segments().collect();
            if trimmed_segs.len() == segs.len() {
                segs = trimmed_segs;
            }
        }
    }

    // CW-141: Track original `seg_idx` alongside `(lg, rg)` so zero-length / degenerate
    // segments never misalign join vertex coordinates or `arc_table.cum_lengths` indices.
    let mut seg_groups: Vec<(usize, Vec<OffsetSeg>, Vec<OffsetSeg>)> = Vec::with_capacity(num_segs);
    for (seg_idx, &seg) in segs.iter().enumerate() {
        let subs = split_seg_at_params(seg, &interior_ts[seg_idx]);
        let mut lg = Vec::new();
        let mut rg = Vec::new();
        for (sub, ta, tb) in subs {
            lg.extend(offset_subseg_variable(
                sub, seg_idx, ta, tb, &arc_table, &spline, true,
            ));
            rg.extend(offset_subseg_variable(
                sub, seg_idx, ta, tb, &arc_table, &spline, false,
            ));
        }
        if !lg.is_empty() && !rg.is_empty() {
            seg_groups.push((seg_idx, lg, rg));
        }
    }
    if seg_groups.is_empty() {
        return Vec::new();
    }

    let n = seg_groups.len();
    if path.closed {
        let mut left_bp = BezPath::new();
        left_bp.move_to(seg_groups[0].1[0].start());
        for i in 0..n {
            for s in &seg_groups[i].1 {
                s.push_to(&mut left_bp);
            }
            let next_i = (i + 1) % n;
            let orig_seg_idx = seg_groups[i].0;
            let nib = eval_nib_spline(&spline, arc_table.cum_lengths[orig_seg_idx + 1]);
            emit_join(
                &mut left_bp,
                *seg_groups[i].1.last().unwrap(),
                seg_groups[next_i].1[0],
                segs[orig_seg_idx].end(),
                nib.width * nib.pos,
                settings.join,
            );
        }
        left_bp.close_path();

        let mut right_bp = BezPath::new();
        right_bp.move_to(seg_groups[0].2[0].start());
        for i in 0..n {
            for s in &seg_groups[i].2 {
                s.push_to(&mut right_bp);
            }
            let next_i = (i + 1) % n;
            let orig_seg_idx = seg_groups[i].0;
            let nib = eval_nib_spline(&spline, arc_table.cum_lengths[orig_seg_idx + 1]);
            emit_join(
                &mut right_bp,
                *seg_groups[i].2.last().unwrap(),
                seg_groups[next_i].2[0],
                segs[orig_seg_idx].end(),
                nib.width * (1.0 - nib.pos),
                settings.join,
            );
        }
        right_bp.close_path();

        // CW-103: Determine `[outer, inner]` ordering and deterministic winding strictly
        // from `skeleton.area() >= 0.0` (station-invariant). Both `left_bp` and `right_bp`
        // are traversed forward here, so CCW skeleton has `right_bp` outer (already CCW)
        // and `left_bp` inner (reverse to CW), while CW skeleton has `left_bp` outer
        // (reverse to CCW) and `right_bp` inner (already CW).
        return if skeleton.area() >= 0.0 {
            vec![right_bp, left_bp.reverse_subpaths()]
        } else {
            vec![left_bp.reverse_subpaths(), right_bp]
        };
    }

    let mut bp = BezPath::new();
    bp.move_to(seg_groups[0].1[0].start());
    for i in 0..n {
        for s in &seg_groups[i].1 {
            s.push_to(&mut bp);
        }
        if i + 1 < n {
            let orig_seg_idx = seg_groups[i].0;
            let nib = eval_nib_spline(&spline, arc_table.cum_lengths[orig_seg_idx + 1]);
            emit_join(
                &mut bp,
                *seg_groups[i].1.last().unwrap(),
                seg_groups[i + 1].1[0],
                segs[orig_seg_idx].end(),
                nib.width * nib.pos,
                settings.join,
            );
        }
    }

    let end_nib = eval_nib_spline(&spline, arc_table.total_length);
    let last_left = *seg_groups[n - 1].1.last().unwrap();
    let last_right = *seg_groups[n - 1].2.last().unwrap();
    emit_cap(
        &mut bp,
        last_left.end(),
        last_right.end(),
        last_left.end_tangent(),
        end_nib.width * 0.5,
        settings.cap_end,
    );

    for i in (0..n).rev() {
        for s in seg_groups[i].2.iter().rev() {
            s.reversed().push_to(&mut bp);
        }
        if i > 0 {
            let orig_seg_idx = seg_groups[i].0;
            let nib = eval_nib_spline(&spline, arc_table.cum_lengths[orig_seg_idx]);
            let prev_rev = seg_groups[i].2[0].reversed();
            let next_rev = seg_groups[i - 1].2.last().unwrap().reversed();
            emit_join(
                &mut bp,
                prev_rev,
                next_rev,
                segs[orig_seg_idx].start(),
                nib.width * (1.0 - nib.pos),
                settings.join,
            );
        }
    }

    let start_nib = eval_nib_spline(&spline, 0.0);
    let first_left = seg_groups[0].1[0];
    let first_right = seg_groups[0].2[0];
    emit_cap(
        &mut bp,
        first_right.start(),
        first_left.start(),
        -first_left.start_tangent(),
        start_nib.width * 0.5,
        settings.cap_start,
    );
    bp.close_path();

    // CW-219: Unconditionally reverse to emit deterministic CCW outer winding
    // across all variable stations.
    bp = bp.reverse_subpaths();
    vec![bp]
}

fn stamp_subtraction_if_needed(paths: &mut [Path], is_subtraction: bool) {
    if !is_subtraction {
        return;
    }
    for p in paths.iter_mut() {
        p.format_specific.insert(
            "fip001-boolean".to_string(),
            serde_json::json!("subtraction"),
        );
    }
}

/// Expand a single stroked `Path` into one or more closed filled `Path`s.
///
/// When `remove_overlaps` is `false`, uses deterministic fixed-topology
/// expansion suitable for variable font interpolation (`glyf`/`gvar`).
/// When `remove_overlaps` is `true`, cleans self-intersections with `linesweeper`.
pub fn expand_stroked_path_with_options(
    path: &Path,
    remove_overlaps: bool,
) -> Result<Option<Vec<Path>>, BabelfontError> {
    let is_subtraction = babelfont::filters::path_is_subtraction(path);
    let contours = if let Some(mut pen_contours) = crate::pen::expand_pen_path(path) {
        if !remove_overlaps {
            stamp_subtraction_if_needed(&mut pen_contours, is_subtraction);
            return Ok(Some(pen_contours));
        }
        // CW-169: When `remove_overlaps` is requested for a pen path, convert contours
        // to kurbo and fall through to the shared `linesweeper` union pass below.
        let mut bezs = Vec::with_capacity(pen_contours.len());
        for p in &pen_contours {
            bezs.push(p.to_kurbo()?);
        }
        bezs
    } else {
        // In Glyphs 4, `path.attr.strokeWidth > 0` (`Kontur`) is the master switch
        // and base stroke; `penPoints` are local overrides on top of it.
        let Some(settings) = stroke_settings(path) else {
            return Ok(None);
        };
        let has_pen_pts = path_has_pen_points(path);

        if path.nodes.is_empty() {
            return Ok(Some(Vec::new()));
        }

        // Single-node or zero-length path -> dot / ellipse.
        let is_point = path.nodes.len() == 1
            || (path.nodes.len() == 2
                && (path.nodes[0].x - path.nodes[1].x).hypot(path.nodes[0].y - path.nodes[1].y)
                    < 1e-4);
        if is_point {
            let center = Point::new(path.nodes[0].x, path.nodes[0].y);
            let bp = ellipse_bezpath(center, settings.width * 0.5, settings.height * 0.5);
            let mut out = vec![Path::from(bp)];
            stamp_subtraction_if_needed(&mut out, is_subtraction);
            return Ok(Some(out));
        }

        let skeleton = path.to_kurbo()?;

        if has_pen_pts {
            // Variable-width / calligraphic Glyphs 4 penPoints path:
            stroke_with_pen_points(path, &skeleton, settings)
        } else {
            stroke_uniform(&skeleton, settings, path.closed)
        }
    };

    if !remove_overlaps {
        let mut out: Vec<Path> = contours.into_iter().map(Path::from).collect();
        stamp_subtraction_if_needed(&mut out, is_subtraction);
        return Ok(Some(out));
    }

    let mut combined = BezPath::new();
    for c in contours {
        combined.extend(c);
    }
    let swept = binary_op(&combined, &BezPath::new(), FillRule::NonZero, BinaryOp::Union)
        .map_err(|e| BabelfontError::FilterError(format!("Failed to expand stroke: {e}")))?;

    let mut out = Vec::new();
    for contour in swept.contours() {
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
    stamp_subtraction_if_needed(&mut out, is_subtraction);
    Ok(Some(out))
}

/// Expand a single stroked `Path` (deterministic variable-compatible mode by default).
pub fn expand_stroked_path(path: &Path) -> Result<Option<Vec<Path>>, BabelfontError> {
    expand_stroked_path_with_options(path, false)
}

/// CW-209: Shared uniform stroke expansion (anisotropic scaling + inscribed
/// round-cap endpoint trim + `stroke_deterministic` + inverse scaling).
fn stroke_uniform(skeleton: &BezPath, settings: StrokeSettings, closed: bool) -> Vec<BezPath> {
    let aniso = (settings.height - settings.width).abs() > 1e-4;
    let y_scale = settings.width / settings.height;
    let mut work = skeleton.clone();
    if aniso {
        work.apply_affine(Affine::scale_non_uniform(1.0, y_scale));
    }

    // Handle Glyphs inscribed round cap (cap == 2): pulls endpoint back by r - 2.
    if !closed {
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
            work = trim_open_endpoints(&work, trim_s, trim_e);
        }
    }

    let mut contours = stroke_deterministic(&work, settings, closed);

    if aniso {
        let inv = Affine::scale_non_uniform(1.0, 1.0 / y_scale);
        for c in &mut contours {
            c.apply_affine(inv);
        }
    }
    contours
}

/// CW-208: Union and flush accumulated positive strokes into `new_shapes` in
/// shape-list order (called before any subtraction cutter and once at loop end).
fn flush_combined_strokes(
    combined_strokes: &mut BezPath,
    had_expanded: &mut bool,
    new_shapes: &mut Vec<Shape>,
) -> Result<(), BabelfontError> {
    if !*had_expanded {
        return Ok(());
    }
    let contours = binary_op(
        combined_strokes,
        &BezPath::new(),
        FillRule::NonZero,
        BinaryOp::Union,
    )
    .map_err(|e| {
        BabelfontError::FilterError(format!("Failed to union expanded strokes: {e}"))
    })?;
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
        new_shapes.push(Shape::Path(p));
    }
    combined_strokes.truncate(0);
    *had_expanded = false;
    Ok(())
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
        .any(path_has_stroke);
    if !has_stroked {
        return Ok(());
    }

    let shapes = std::mem::take(&mut layer.shapes);
    let mut new_shapes = Vec::with_capacity(shapes.len());
    let mut combined_strokes = BezPath::new();
    let mut had_expanded = false;

    for shape in shapes {
        match shape {
            // CW-114 / CW-178 / CW-208: When `remove_overlaps == true`, flush any
            // preceding positive strokes BEFORE emitting a subtraction cutter so
            // shapes after the cutter stay after the cutter for `Fip001Boolean`.
            Shape::Path(path) => {
                let is_sub = babelfont::filters::path_is_subtraction(&path);
                if remove_overlaps && is_sub {
                    flush_combined_strokes(&mut combined_strokes, &mut had_expanded, &mut new_shapes)?;
                    match expand_stroked_path_with_options(&path, true)? {
                        Some(expanded) => {
                            for p in expanded {
                                new_shapes.push(Shape::Path(p));
                            }
                        }
                        None => new_shapes.push(Shape::Path(path)),
                    }
                } else {
                    match expand_stroked_path_with_options(&path, false)? {
                        Some(expanded) => {
                            if remove_overlaps {
                                had_expanded = true;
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
                    }
                }
            }
            other => new_shapes.push(other),
        }
    }

    if remove_overlaps {
        flush_combined_strokes(&mut combined_strokes, &mut had_expanded, &mut new_shapes)?;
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
    /// Create a new ExpandStrokes filter (variable-font compatible, no overlap removal).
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

/// Evaluated on-canvas handle geometry for one Glyphs 4 `GSPenPoint` on a stroked path.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PenPointHandle {
    pub node_index: usize,
    pub on_curve_index: usize,
    pub seg_index: usize,
    pub pen_point_index: usize,
    pub t: f64,
    pub center: [f64; 2],
    pub left: [f64; 2],
    pub right: [f64; 2],
    pub tangent: [f64; 2],
    pub width: f64,
    pub height: f64,
    pub angle: f64,
    pub position: f64,
    pub prog_in: f64,
    pub prog_out: f64,
}

fn eval_seg_point_and_tan(seg: PathSeg, t: f64) -> (Point, Vec2) {
    let tc = t.clamp(0.0, 1.0);
    match seg {
        PathSeg::Line(l) => (l.p0.lerp(l.p1, tc), unit_vec(l.p1 - l.p0)),
        PathSeg::Quad(q) => {
            let c = q.raise();
            (c.eval(tc), eval_cubic_tan(c, tc))
        }
        PathSeg::Cubic(c) => (c.eval(tc), eval_cubic_tan(c, tc)),
    }
}

/// Evaluate handle geometry for all explicit Glyphs 4 `penPoints` on a stroked path.
///
/// Returns an empty list if the path does not have `strokeWidth > 0`.
pub fn evaluate_pen_point_handles(path: &Path) -> Vec<PenPointHandle> {
    let Some(settings) = stroke_settings(path) else {
        return Vec::new();
    };
    let Ok(skeleton) = path.to_kurbo() else {
        return Vec::new();
    };
    let segs: Vec<PathSeg> = skeleton.segments().collect();
    if segs.is_empty() {
        return Vec::new();
    }
    let num_segs = segs.len();
    let mut out = Vec::new();
    let mut oc_idx = 0usize;
    for (node_index, node) in path.nodes.iter().enumerate() {
        if node.nodetype == babelfont::NodeType::OffCurve {
            continue;
        }
        let this_oc = oc_idx;
        oc_idx += 1;
        let seg_index = if path.closed {
            if this_oc < num_segs {
                this_oc
            } else {
                continue;
            }
        } else if this_oc >= 1 && this_oc - 1 < num_segs {
            this_oc - 1
        } else {
            continue;
        };
        // CW-140: Emit original raw array index (`raw_idx`) rather than sorted index.
        let pps = node_pen_points_indexed(node);
        for (raw_idx, pp) in &pps {
            let nib = resolve_nib_state(pp, settings);
            let (pt, tan) = eval_seg_point_and_tan(segs[seg_index], pp.t);
            let (left, right) = nib_offset_vectors(tan, nib);
            let lp = pt + left;
            let rp = pt + right;
            out.push(PenPointHandle {
                node_index,
                on_curve_index: this_oc,
                seg_index,
                pen_point_index: *raw_idx,
                t: pp.t,
                center: [pt.x, pt.y],
                left: [lp.x, lp.y],
                right: [rp.x, rp.y],
                tangent: [tan.x, tan.y],
                width: nib.width,
                height: nib.height,
                angle: nib.angle_deg,
                position: nib.pos,
                prog_in: nib.prog_in,
                prog_out: nib.prog_out,
            });
        }
    }
    out
}

/// JSON helper for WASM / JS callers: expand a single Babelfont `Path` JSON into
/// a JSON array of expanded closed `Path`s (or `null` if not stroked).
pub fn expand_path_stroke_json(path_json: &str, remove_overlaps: bool) -> Result<String, String> {
    let path: Path =
        serde_json::from_str(path_json).map_err(|e| format!("Invalid path JSON: {e}"))?;
    let expanded = expand_stroked_path_with_options(&path, remove_overlaps)
        .map_err(|e| format!("Failed to expand stroke: {e}"))?;
    serde_json::to_string(&expanded).map_err(|e| format!("Failed to serialize contours: {e}"))
}

/// JSON helper for WASM / JS callers: evaluate pen-point handle geometry for a
/// single Babelfont `Path` JSON.
pub fn evaluate_pen_point_handles_json(path_json: &str) -> Result<String, String> {
    let path: Path =
        serde_json::from_str(path_json).map_err(|e| format!("Invalid path JSON: {e}"))?;
    let handles = evaluate_pen_point_handles(&path);
    serde_json::to_string(&handles).map_err(|e| format!("Failed to serialize handles: {e}"))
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

    fn make_cubic_path(attr: serde_json::Value) -> Path {
        let mut fs = FormatSpecific::default();
        fs.insert(GLYPHS_ATTR_KEY.into(), attr);
        Path {
            nodes: vec![
                Node { x: 100.0, y: 100.0, nodetype: NodeType::Line, smooth: false, format_specific: FormatSpecific::default(), id: None },
                Node { x: 100.0, y: 400.0, nodetype: NodeType::OffCurve, smooth: false, format_specific: FormatSpecific::default(), id: None },
                Node { x: 400.0, y: 400.0, nodetype: NodeType::OffCurve, smooth: false, format_specific: FormatSpecific::default(), id: None },
                Node { x: 400.0, y: 100.0, nodetype: NodeType::Curve, smooth: false, format_specific: FormatSpecific::default(), id: None },
            ],
            closed: false,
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
    fn mixed_start_end_caps() {
        // Butt at start (x=100), Round at end (x=300+20=320)
        let p = make_path(
            &[(100.0, 100.0), (300.0, 100.0)],
            false,
            json!({"strokeWidth": 40, "lineCapStart": 0, "lineCapEnd": 1}),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 100.0).abs() < 0.5, "x0={x0}");
        assert!((x1 - 320.0).abs() < 0.5, "x1={x1}");
        assert!((y0 - 80.0).abs() < 0.5);
        assert!((y1 - 120.0).abs() < 0.5);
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

    #[test]
    fn variable_font_station_topology_is_identical_across_widths() {
        let thin = make_cubic_path(json!({"strokeWidth": 24, "strokeHeight": 24, "lineCapStart": 0, "lineCapEnd": 1, "lineJoin": 1}));
        let bold = make_cubic_path(json!({"strokeWidth": 140, "strokeHeight": 96, "lineCapStart": 0, "lineCapEnd": 1, "lineJoin": 1}));
        let out_thin = expand_stroked_path(&thin).unwrap().unwrap();
        let out_bold = expand_stroked_path(&bold).unwrap().unwrap();
        assert_eq!(out_thin.len(), out_bold.len());
        assert_eq!(out_thin[0].nodes.len(), out_bold[0].nodes.len());
        let types_thin: Vec<_> = out_thin[0].nodes.iter().map(|n| n.nodetype).collect();
        let types_bold: Vec<_> = out_bold[0].nodes.iter().map(|n| n.nodetype).collect();
        assert_eq!(types_thin, types_bold, "Thin and Bold must have identical node topology for gvar");
    }

    fn attach_pen_points(node: &mut Node, pps: serde_json::Value) {
        node.format_specific.insert(
            GLYPHS_USER_DATA_KEY.to_string(),
            json!({ PEN_POINTS_KEY: pps }),
        );
    }

    #[test]
    fn pen_points_linear_taper() {
        // Incoming-segment ownership: node[1] owns segment 0 (node[0] -> node[1]),
        // so t=0 is at node[0] (100, 100) and t=1 is at node[1] (400, 100).
        let mut p = make_path(&[(100.0, 100.0), (400.0, 100.0)], false, json!({"strokeWidth": 40}));
        attach_pen_points(
            &mut p.nodes[1],
            json!([{"t": 0, "width": 20}, {"t": 1, "width": 100}]),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 100.0).abs() < 0.5);
        assert!((x1 - 400.0).abs() < 0.5);
        assert!((y0 - 50.0).abs() < 0.5, "y0={y0}");
        assert!((y1 - 150.0).abs() < 0.5, "y1={y1}");
    }

    #[test]
    fn pen_points_require_stroke_width_like_glyphs4() {
        let mut p = make_path(&[(100.0, 100.0), (400.0, 100.0)], false, json!({}));
        attach_pen_points(&mut p.nodes[1], json!([{"t": 0.5, "width": 80}]));
        assert!(expand_stroked_path(&p).unwrap().is_none());
        assert!(evaluate_pen_point_handles(&p).is_empty());
    }

    #[test]
    fn pen_points_broad_nib_angle_matches_glyphs4() {
        // Glyphs 4.1.1 benchmark: w=80, a=30° on (100,100)->(400,100) gives corners at (80.0, 134.6) and (120.0, 65.4)
        let mut p = make_path(&[(100.0, 100.0), (400.0, 100.0)], false, json!({"strokeWidth": 40}));
        attach_pen_points(
            &mut p.nodes[1],
            json!([
                {"t": 0, "width": 80, "height": 20, "angle": 30},
                {"t": 1, "width": 80, "height": 20, "angle": 30}
            ]),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let (x0, y0, x1, y1) = bbox(&out);
        assert!((x0 - 80.0).abs() < 0.5, "x0={x0}");
        assert!((x1 - 420.0).abs() < 0.5, "x1={x1}");
        assert!((y0 - 65.36).abs() < 0.5, "y0={y0}");
        assert!((y1 - 134.64).abs() < 0.5, "y1={y1}");
    }

    #[test]
    fn pen_points_mid_segment_swell_anchors_to_base_stroke_width() {
        // Only one pen point at t=0.5 on node[1]: start and end anchor to strokeWidth=20.
        let mut p = make_path(&[(100.0, 100.0), (400.0, 100.0)], false, json!({"strokeWidth": 20}));
        attach_pen_points(
            &mut p.nodes[1],
            json!([{"t": 0.5, "width": 120, "progIn": 0.5, "progOut": 0.5}]),
        );
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let (_, y0, _, y1) = bbox(&out);
        assert!((y0 - 40.0).abs() < 0.5, "y0={y0}");
        assert!((y1 - 160.0).abs() < 0.5, "y1={y1}");
        let handles = evaluate_pen_point_handles(&p);
        assert_eq!(handles.len(), 1);
        assert!((handles[0].center[0] - 250.0).abs() < 0.5);
        assert!((handles[0].prog_in - 0.5).abs() < 1e-6);
        assert!((handles[0].prog_out - 0.5).abs() < 1e-6);
    }

    #[test]
    fn pen_points_variable_font_topology_identical_across_stations() {
        let mut thin = make_cubic_path(json!({"strokeWidth": 24, "lineCapStart": 1, "lineCapEnd": 1}));
        attach_pen_points(
            &mut thin.nodes[3],
            json!([
                {"t": 0, "width": 16, "angle": 20},
                {"t": 0.5, "width": 44, "angle": 35},
                {"t": 1, "width": 18, "angle": 15}
            ]),
        );

        let mut bold = make_cubic_path(json!({"strokeWidth": 100, "lineCapStart": 1, "lineCapEnd": 1}));
        attach_pen_points(
            &mut bold.nodes[3],
            json!([
                {"t": 0, "width": 60, "angle": 30},
                {"t": 0.5, "width": 160, "angle": 45},
                {"t": 1, "width": 70, "angle": 25}
            ]),
        );

        let out_thin = expand_stroked_path(&thin).unwrap().unwrap();
        let out_bold = expand_stroked_path(&bold).unwrap().unwrap();
        assert_eq!(out_thin.len(), out_bold.len());
        let types_thin: Vec<_> = out_thin[0].nodes.iter().map(|n| n.nodetype).collect();
        let types_bold: Vec<_> = out_bold[0].nodes.iter().map(|n| n.nodetype).collect();
        assert_eq!(types_thin, types_bold, "Thin and Bold pen-point stations must have identical topology for gvar");
    }

    #[test]
    fn cw103_heavy_closed_stroke_preserves_station_invariant_order_and_winding() {
        // CCW smooth ellipse with rx=150, ry=30 centered at (150, 100) (area = +pi * 150 * 30).
        // When half-stroke is between ry (30) and rx (150), the inner offset inverts along Y
        // while staying positive along X (negative Jacobian determinant), flipping its signed area.
        let make_closed_ellipse = |width: f64, with_pen_points: bool| -> Path {
            let (cx, cy, rx, ry) = (150.0, 100.0, 150.0, 30.0);
            let kx = rx * 0.55228475;
            let ky = ry * 0.55228475;
            let node = |x: f64, y: f64, nodetype: NodeType| Node {
                x,
                y,
                nodetype,
                smooth: nodetype == NodeType::Curve,
                id: None,
                format_specific: Default::default(),
            };
            let mut p = Path {
                nodes: vec![
                    node(cx + rx, cy + ky, NodeType::OffCurve),
                    node(cx + kx, cy + ry, NodeType::OffCurve),
                    node(cx, cy + ry, NodeType::Curve),
                    node(cx - kx, cy + ry, NodeType::OffCurve),
                    node(cx - rx, cy + ky, NodeType::OffCurve),
                    node(cx - rx, cy, NodeType::Curve),
                    node(cx - rx, cy - ky, NodeType::OffCurve),
                    node(cx - kx, cy - ry, NodeType::OffCurve),
                    node(cx, cy - ry, NodeType::Curve),
                    node(cx + kx, cy - ry, NodeType::OffCurve),
                    node(cx + rx, cy - ky, NodeType::OffCurve),
                    node(cx + rx, cy, NodeType::Curve),
                ],
                closed: true,
                ..Default::default()
            };
            p.format_specific.insert(
                "com.schriftgestalt.Glyphs.attr".to_string(),
                json!({ "strokeWidth": width, "strokePos": 0.5 }),
            );
            if with_pen_points {
                attach_pen_points(
                    &mut p.nodes[2],
                    json!([{ "t": 0.5, "width": width }]),
                );
            }
            p
        };

        for with_pen_points in [false, true] {
            let light = make_closed_ellipse(20.0, with_pen_points);
            // Width 100 (half-width 50: > ry=30, < rx=150): inner offset flips area sign!
            let heavy = make_closed_ellipse(100.0, with_pen_points);
            let out_light = expand_stroked_path_with_options(&light, false).unwrap().unwrap();
            let out_heavy = expand_stroked_path_with_options(&heavy, false).unwrap().unwrap();
            assert_eq!(out_light.len(), 2);
            assert_eq!(out_heavy.len(), 2);

            // Outer contour (index 0) must stay CCW (>0) and larger than light outer.
            let light_outer_area = out_light[0].to_kurbo().unwrap().area();
            let heavy_outer_area = out_heavy[0].to_kurbo().unwrap().area();
            assert!(light_outer_area > 0.0, "light outer must be CCW");
            assert!(heavy_outer_area > light_outer_area, "heavy outer must remain index 0 and CCW");

            // Inner contour (index 1) must NOT flip vertex order when its signed area inverts:
            // light inner has negative area (CW); heavy single-axis-inverted inner naturally has
            // positive signed area because it crossed through y=cy without reversing vertex order.
            let light_inner_area = out_light[1].to_kurbo().unwrap().area();
            let heavy_inner_area = out_heavy[1].to_kurbo().unwrap().area();
            assert!(light_inner_area < 0.0, "light inner must be CW");
            assert!(
                heavy_inner_area > 0.0,
                "CW-103 (pen_points={with_pen_points}): self-inverted heavy inner must keep vertex order instead of reversing (got {heavy_inner_area})"
            );
            assert_eq!(out_light[1].nodes.len(), out_heavy[1].nodes.len());
        }
    }

    #[test]
    fn cw116_pen_points_open_path_honors_round_inscribed_cap() {
        let make_line = |cap: i64| -> Path {
            let mut p = Path {
                nodes: vec![
                    Node { x: 100.0, y: 100.0, nodetype: NodeType::Move, smooth: false, id: None, format_specific: Default::default() },
                    Node { x: 400.0, y: 100.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                ],
                closed: false,
                ..Default::default()
            };
            p.format_specific.insert(
                "com.schriftgestalt.Glyphs.attr".to_string(),
                json!({ "strokeWidth": 60, "lineCapStart": cap, "lineCapEnd": cap }),
            );
            attach_pen_points(
                &mut p.nodes[1],
                json!([{ "t": 0.0, "width": 60 }, { "t": 1.0, "width": 80 }]),
            );
            p
        };
        let round_out = expand_stroked_path(&make_line(1)).unwrap().unwrap();
        let inscribed_out = expand_stroked_path(&make_line(2)).unwrap().unwrap();
        let round_bbox = round_out[0].to_kurbo().unwrap().bounding_box();
        let ins_bbox = inscribed_out[0].to_kurbo().unwrap().bounding_box();
        // Round cap extends past x=100 by 30 (min_x=70) and past x=400 by 40 (max_x=440).
        // RoundInscribed pulls endpoints back by (r - 2) so min_x ~= 98, max_x ~= 402.
        assert!(round_bbox.x0 < 75.0 && round_bbox.x1 > 435.0);
        assert!(ins_bbox.x0 > 95.0 && ins_bbox.x0 < 101.0, "start cap must be inscribed: {ins_bbox:?}");
        assert!(ins_bbox.x1 > 399.0 && ins_bbox.x1 < 405.0, "end cap must be inscribed: {ins_bbox:?}");
    }

    #[test]
    fn cw117_closed_nib_spline_dedups_seam_stop_without_nan() {
        let base = NibState {
            width: 40.0,
            height: 40.0,
            angle_deg: 0.0,
            pos: 0.5,
            prog_in: 1.0,
            prog_out: 1.0,
        };
        let wide = NibState { width: 80.0, ..base };
        // Both s=0.0 and s=total_length=400.0 at the closed seam!
        let stops = vec![(0.0, base), (200.0, wide), (400.0, base)];
        let spline = build_nib_spline(&stops, 400.0, true);
        for s in [0.0, 50.0, 100.0, 200.0, 350.0, 399.9] {
            let nib = eval_nib_spline(&spline, s);
            assert!(
                nib.width.is_finite() && nib.width >= 39.0 && nib.width <= 81.0,
                "CW-117: closed seam duplicate stop must not produce NaN/overshoot at s={s}: {nib:?}"
            );
        }
    }

    #[test]
    fn cw140_evaluate_pen_point_handles_preserves_raw_indices() {
        let mut p = Path {
            nodes: vec![
                Node { x: 0.0, y: 0.0, nodetype: NodeType::Move, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 400.0, y: 0.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: false,
            ..Default::default()
        };
        p.format_specific.insert(
            "com.schriftgestalt.Glyphs.attr".to_string(),
            json!({ "strokeWidth": 40 }),
        );
        // Unsorted raw array: index 0 has t=0.8, index 1 has t=0.2.
        attach_pen_points(
            &mut p.nodes[1],
            json!([
                { "t": 0.8, "width": 60 },
                { "t": 0.2, "width": 30 }
            ]),
        );
        let handles = evaluate_pen_point_handles(&p);
        assert_eq!(handles.len(), 2);
        // Sorted by t, but pen_point_index must preserve the original raw indices (1 then 0)!
        assert!((handles[0].t - 0.2).abs() < 1e-6);
        assert_eq!(handles[0].pen_point_index, 1);
        assert!((handles[1].t - 0.8).abs() < 1e-6);
        assert_eq!(handles[1].pen_point_index, 0);
    }

    #[test]
    fn cw141_stroke_with_pen_points_handles_zero_length_segment_cleanly() {
        let mut p = Path {
            nodes: vec![
                Node { x: 0.0, y: 0.0, nodetype: NodeType::Move, smooth: false, id: None, format_specific: Default::default() },
                // Zero-length degenerate segment (0,0) -> (0,0) before real segments!
                Node { x: 0.0, y: 0.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 200.0, y: 0.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 200.0, y: 200.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: false,
            ..Default::default()
        };
        p.format_specific.insert(
            "com.schriftgestalt.Glyphs.attr".to_string(),
            json!({ "strokeWidth": 40, "lineJoin": 1 }),
        );
        attach_pen_points(&mut p.nodes[2], json!([{ "t": 0.5, "width": 50 }]));
        let out = expand_stroked_path(&p).unwrap().unwrap();
        assert_eq!(out.len(), 1);
        let bbox = out[0].to_kurbo().unwrap().bounding_box();
        assert!(bbox.x0.is_finite() && bbox.x1.is_finite() && bbox.y0.is_finite() && bbox.y1.is_finite());
        // Corner join at (200, 0) must stay near [180..220, -25..25], not jump back to (0, 0).
        assert!(bbox.x1 > 210.0 && bbox.y1 > 195.0, "unexpected bbox: {bbox:?}");
    }

    #[test]
    fn cw169_expand_pen_path_with_remove_overlaps_unions_self_intersection() {
        // Self-crossing figure-8 open pen path: with `remove_overlaps = true`,
        // `linesweeper` runs and produces clean closed non-empty contours.
        let mut p = Path {
            nodes: vec![
                Node { x: 0.0, y: 0.0, nodetype: NodeType::Move, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 200.0, y: 200.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 200.0, y: 0.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 0.0, y: 200.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: false,
            ..Default::default()
        };
        p.format_specific.insert(
            "com.counterpunch.pen".to_string(),
            json!({ "defaultWidth": 40.0 }),
        );
        let raw = expand_stroked_path_with_options(&p, false).unwrap().unwrap();
        let unioned = expand_stroked_path_with_options(&p, true).unwrap().unwrap();
        assert!(!raw.is_empty());
        assert!(!unioned.is_empty());
        assert!(unioned.iter().all(|c| c.closed && !c.nodes.is_empty()));
        // Self-crossing loop creates an inner hole contour after linesweeper union
        // (whereas raw expansion returns a single self-intersecting contour).
        assert!(
            unioned.len() > raw.len() || unioned[0].nodes.len() != raw[0].nodes.len(),
            "CW-169: remove_overlaps=true must run linesweeper union on pen contours"
        );
    }

    #[test]
    fn cw178_stroked_subtraction_path_preserves_fip001_boolean_tag() {
        let mut cutter = Path {
            nodes: vec![
                Node { x: 0.0, y: 100.0, nodetype: NodeType::Move, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 200.0, y: 100.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: false,
            ..Default::default()
        };
        cutter.format_specific.insert(
            "com.counterpunch.pen".to_string(),
            json!({ "defaultWidth": 30.0 }),
        );
        cutter.format_specific.insert(
            "fip001-boolean".to_string(),
            json!("subtraction"),
        );

        let expanded_raw = expand_stroked_path_with_options(&cutter, false).unwrap().unwrap();
        assert!(!expanded_raw.is_empty());
        assert!(
            expanded_raw.iter().all(babelfont::filters::path_is_subtraction),
            "CW-178: expanded subtraction stroke must keep fip001-boolean=subtraction"
        );

        // Layer with positive stroke + stroked subtraction cutter under remove_overlaps=true:
        // cutter must stay separate with its subtraction tag intact!
        let mut positive = Path {
            nodes: vec![
                Node { x: 100.0, y: 0.0, nodetype: NodeType::Move, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 100.0, y: 200.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: false,
            ..Default::default()
        };
        positive.format_specific.insert(
            "com.counterpunch.pen".to_string(),
            json!({ "defaultWidth": 40.0 }),
        );

        let mut layer = Layer::new(500.0);
        layer.shapes.push(Shape::Path(positive));
        layer.shapes.push(Shape::Path(cutter));
        expand_strokes_in_layer(&mut layer, true).unwrap();

        let sub_count = layer
            .shapes
            .iter()
            .filter_map(Shape::as_path)
            .filter(|p| babelfont::filters::path_is_subtraction(p))
            .count();
        let pos_count = layer
            .shapes
            .iter()
            .filter_map(Shape::as_path)
            .filter(|p| !babelfont::filters::path_is_subtraction(p))
            .count();
        assert!(pos_count >= 1, "positive stroke must remain non-subtraction");
        assert!(sub_count >= 1, "CW-178: subtraction cutter must remain separate with fip001-boolean tag");
    }

    #[test]
    fn cw208_stroked_path_after_cutter_stays_after_cutter_under_remove_overlaps() {
        use babelfont::filters::{Fip001Boolean, FontFilter};
        // [positive_rect (0..400 x 0..400), cutter (0..400 x 0..400), stroked_path_after_cutter]
        let rect = Path {
            nodes: vec![
                Node { x: 0.0, y: 0.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 400.0, y: 0.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 400.0, y: 400.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 0.0, y: 400.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: true,
            ..Default::default()
        };
        let mut cutter = rect.clone();
        cutter
            .format_specific
            .insert("fip001-boolean".to_string(), json!("subtraction"));

        let mut after_stroke = Path {
            nodes: vec![
                Node { x: 50.0, y: 200.0, nodetype: NodeType::Move, smooth: false, id: None, format_specific: Default::default() },
                Node { x: 350.0, y: 200.0, nodetype: NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: false,
            ..Default::default()
        };
        after_stroke.format_specific.insert(
            "com.schriftgestalt.Glyphs.attr".to_string(),
            json!({ "strokeWidth": 40 }),
        );

        let mut font = babelfont::Font::new();
        font.masters
            .push(babelfont::Master::new("Regular", "M1", Default::default()));
        let mut g = babelfont::Glyph::new("A");
        let mut l = Layer::new(500.0);
        l.id = Some("M1".to_string());
        l.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        l.shapes.push(Shape::Path(rect));
        l.shapes.push(Shape::Path(cutter));
        l.shapes.push(Shape::Path(after_stroke));
        g.layers.push(l);
        font.glyphs.push(g);

        expand_strokes_in_layer(&mut font.glyphs.get_mut("A").unwrap().layers[0], true).unwrap();
        Fip001Boolean.apply(&mut font).unwrap();
        // `cutter` completely erases `rect` (which precedes it), while `after_stroke`
        // (which follows `cutter`) MUST survive!
        let remaining = &font.glyphs.get("A").unwrap().layers[0].shapes;
        assert!(
            !remaining.is_empty(),
            "CW-208: stroked path after subtraction cutter must survive Fip001Boolean"
        );
    }

    #[test]
    fn cw209_pen_point_on_open_nodes0_fallback_preserves_aniso_and_inscribed_cap() {
        // Open path with penPoint only on nodes[0] (which has no segment_idx -> stops.is_empty()),
        // anisotropic strokeHeight != strokeWidth, and RoundInscribed caps (2).
        let mut n0 = Node {
            x: 0.0,
            y: 0.0,
            nodetype: NodeType::Move,
            smooth: false,
            id: None,
            format_specific: Default::default(),
        };
        n0.format_specific.insert(
            "com.schriftgestalt.Glyphs.userData".to_string(),
            json!({ "penPoints": [{ "t": 0.5, "width": 60.0 }] }),
        );
        let n1 = Node {
            x: 200.0,
            y: 0.0,
            nodetype: NodeType::Line,
            smooth: false,
            id: None,
            format_specific: Default::default(),
        };
        let mut with_n0_pp = Path {
            nodes: vec![n0, n1.clone()],
            closed: false,
            ..Default::default()
        };
        with_n0_pp.format_specific.insert(
            "com.schriftgestalt.Glyphs.attr".to_string(),
            json!({ "strokeWidth": 40, "strokeHeight": 80, "lineCapStart": 2, "lineCapEnd": 2 }),
        );

        let mut plain = with_n0_pp.clone();
        plain.nodes[0].format_specific = Default::default();

        let out_pp = expand_stroked_path_with_options(&with_n0_pp, false)
            .unwrap()
            .unwrap();
        let out_plain = expand_stroked_path_with_options(&plain, false)
            .unwrap()
            .unwrap();
        assert_eq!(out_pp.len(), out_plain.len());
        assert_eq!(
            out_pp[0].nodes.len(),
            out_plain[0].nodes.len(),
            "CW-209: nodes[0] penPoint fallback must match uniform anisotropic/inscribed-cap stroke"
        );
        for (a, b) in out_pp[0].nodes.iter().zip(out_plain[0].nodes.iter()) {
            assert!((a.x - b.x).abs() < 1e-4 && (a.y - b.y).abs() < 1e-4);
        }
    }

    #[test]
    fn cw219_open_stroke_winding_is_deterministic_ccw() {
        let mut path = Path {
            nodes: vec![
                Node {
                    x: 0.0,
                    y: 0.0,
                    nodetype: NodeType::Move,
                    ..Default::default()
                },
                Node {
                    x: 200.0,
                    y: 0.0,
                    nodetype: NodeType::Line,
                    ..Default::default()
                },
            ],
            closed: false,
            ..Default::default()
        };
        path.format_specific.insert(
            "com.schriftgestalt.Glyphs.attr".to_string(),
            json!({ "strokeWidth": 40 }),
        );
        let out = expand_stroked_path_with_options(&path, false)
            .unwrap()
            .unwrap();
        assert_eq!(out.len(), 1);
        let area = out[0].to_kurbo().unwrap().area();
        assert!(
            area > 0.0,
            "CW-219: open stroke must emit CCW outer winding (positive area), got {area}"
        );
    }
}
