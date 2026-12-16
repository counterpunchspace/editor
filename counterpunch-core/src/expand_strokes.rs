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
    pub pos: f64,
    cap_start: GlyphsCap,
    cap_end: GlyphsCap,
    join: GlyphsJoin,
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

/// Extract Glyphs 3 stroke settings from a Babelfont `Path`, if stroked.
pub fn stroke_settings(path: &Path) -> Option<StrokeSettings> {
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
    let join = attr
        .get("lineJoin")
        .and_then(json_as_i64)
        .map(GlyphsJoin::from_code)
        .unwrap_or(GlyphsJoin::Miter);
    Some(StrokeSettings {
        width,
        height,
        pos,
        cap_start,
        cap_end,
        join,
    })
}

/// True when the path has a positive `strokeWidth` in its Glyphs 3 attributes.
pub fn path_has_stroke(path: &Path) -> bool {
    stroke_settings(path).is_some()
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

        // Normalize outer CCW (positive area) and inner CW (negative area)
        let (a_left, a_right) = (left_bp.area(), right_bp.area());
        let mut out = if a_right.abs() >= a_left.abs() {
            vec![right_bp, left_bp]
        } else {
            vec![left_bp, right_bp]
        };
        if out[0].area() < 0.0 {
            out[0] = out[0].reverse_subpaths();
        }
        if out[1].area() > 0.0 {
            out[1] = out[1].reverse_subpaths();
        }
        return out;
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

    // Ensure CCW outer winding (positive area in y-up PostScript coordinates)
    if bp.area() < 0.0 {
        bp = bp.reverse_subpaths();
    }
    vec![bp]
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
    let Some(settings) = stroke_settings(path) else {
        return Ok(None);
    };

    if path.nodes.is_empty() {
        return Ok(Some(Vec::new()));
    }

    // Single-node or zero-length path -> dot / ellipse.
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

    let mut contours = stroke_deterministic(&skeleton, settings, path.closed);

    if aniso {
        let inv = Affine::scale_non_uniform(1.0, 1.0 / y_scale);
        for c in &mut contours {
            c.apply_affine(inv);
        }
    }

    if !remove_overlaps {
        return Ok(Some(contours.into_iter().map(Path::from).collect()));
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
    Ok(Some(out))
}

/// Expand a single stroked `Path` (deterministic variable-compatible mode by default).
pub fn expand_stroked_path(path: &Path) -> Result<Option<Vec<Path>>, BabelfontError> {
    expand_stroked_path_with_options(path, false)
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
            Shape::Path(path) => match expand_stroked_path_with_options(&path, remove_overlaps)? {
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
}
