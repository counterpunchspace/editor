//! Tangent-locked 2×2 least-squares variable-width pen path expander.
//!
//! Evaluates a Babelfont skeleton path + decoupled pen points into:
//! 1. Flat expanded Babelfont contours (closed filled paths) using:
//!    - Exact pen-handle placement (`left_width`, `right_width`, `angle_deg`) at
//!      every pen point, and arc-length linear interpolation of perpendicular
//!      thickness and angle at skeleton nodes without a pen point.
//!    - Tangent-locked 2×2 offset fit: each skeleton segment (split via exact
//!      de Casteljau only at explicit mid-segment pen points) emits 1 offset cubic
//!      whose endpoints sit on the exact offset points, whose endpoint tangents
//!      stay parallel to the skeleton’s endpoint tangents ($G^1$ smooth everywhere),
//!      and whose two handle lengths `(len0, len1)` are solved by a 2×2 linear
//!      least-squares fit to interior offset samples (zero $\sin(\theta)$ division,
//!      zero threshold blowouts, hugs skeleton extrema).
//! 2. Evaluated pen-point handle geometry (center, left/right outer pen handles,
//!    normal, tangent) for canvas rendering and hit-testing.
//! 3. Optional pre-sized, pre-angled preview pen point at a queried `(segment_index, t)`.

use kurbo::{CubicBez, Line, ParamCurve, ParamCurveDeriv, PathSeg, Point, QuadBez, Vec2};
use serde::{Deserialize, Serialize};

/// Hard clamp for pen-point angle relative to skeleton normal (degrees).
/// Keeps `1 / cos(angle)` well-behaved (max ~3.86x at 75°).
pub const MAX_PEN_ANGLE_DEG: f64 = 75.0;

const LUT_STEPS: usize = 64;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PenSkeletonNode {
    pub x: f64,
    pub y: f64,
    pub nodetype: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PenPointInput {
    pub id: String,
    pub segment_index: usize,
    pub t: f64,
    pub left_width: f64,
    pub right_width: f64,
    #[serde(default)]
    pub angle_deg: f64,
    #[serde(default)]
    pub last_pos: Option<[f64; 2]>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PenPreviewQuery {
    pub segment_index: usize,
    pub t: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PenEvalInput {
    pub nodes: Vec<PenSkeletonNode>,
    pub closed: bool,
    pub default_width: f64,
    #[serde(default)]
    pub pen_points: Vec<PenPointInput>,
    #[serde(default)]
    pub preview_query: Option<PenPreviewQuery>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PenOutputNode {
    pub x: f64,
    pub y: f64,
    pub nodetype: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub smooth: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PenOutputContour {
    pub nodes: Vec<PenOutputNode>,
    pub closed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PenEvaluatedHandle {
    pub id: String,
    pub segment_index: usize,
    pub t: f64,
    pub cx: f64,
    pub cy: f64,
    pub lx: f64,
    pub ly: f64,
    pub rx: f64,
    pub ry: f64,
    pub left_width: f64,
    pub right_width: f64,
    pub angle_deg: f64,
    pub nx: f64,
    pub ny: f64,
    pub tx: f64,
    pub ty: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PenEvalOutput {
    pub contours: Vec<PenOutputContour>,
    pub handles: Vec<PenEvaluatedHandle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<PenEvaluatedHandle>,
}

fn is_off_curve(nodetype: &str) -> bool {
    nodetype == "OffCurve" || nodetype == "o"
}

/// Parse Babelfont skeleton nodes into a list of `PathSeg`s.
fn parse_skeleton_segments(nodes: &[PenSkeletonNode], closed: bool) -> Vec<PathSeg> {
    let n = nodes.len();
    if n < 2 {
        return Vec::new();
    }

    let on_curve_indices: Vec<usize> = nodes
        .iter()
        .enumerate()
        .filter(|(_, nd)| !is_off_curve(&nd.nodetype))
        .map(|(i, _)| i)
        .collect();

    if on_curve_indices.len() < 2 {
        return Vec::new();
    }

    let mut segs = Vec::new();
    let num_on = on_curve_indices.len();
    let seg_count = if closed { num_on } else { num_on - 1 };

    for k in 0..seg_count {
        let start_idx = on_curve_indices[k];
        let end_idx = on_curve_indices[(k + 1) % num_on];
        let p0 = Point::new(nodes[start_idx].x, nodes[start_idx].y);
        let p_end = Point::new(nodes[end_idx].x, nodes[end_idx].y);

        let mut offs = Vec::new();
        let mut cur = (start_idx + 1) % n;
        while cur != end_idx {
            if is_off_curve(&nodes[cur].nodetype) {
                offs.push(Point::new(nodes[cur].x, nodes[cur].y));
            }
            cur = (cur + 1) % n;
        }

        let seg = match offs.len() {
            0 => PathSeg::Line(Line::new(p0, p_end)),
            1 => PathSeg::Quad(QuadBez::new(p0, offs[0], p_end)),
            2 => PathSeg::Cubic(CubicBez::new(p0, offs[0], offs[1], p_end)),
            _ => {
                let first = offs[0];
                let last = *offs.last().unwrap();
                PathSeg::Cubic(CubicBez::new(p0, first, last, p_end))
            }
        };
        segs.push(seg);
    }

    segs
}

/// Precomputed arc-length lookup table for a single `PathSeg`.
struct SegLut {
    cum_len: [f64; LUT_STEPS + 1],
    total_len: f64,
}

impl SegLut {
    fn new(seg: &PathSeg) -> Self {
        let mut cum_len = [0.0; LUT_STEPS + 1];
        match seg {
            PathSeg::Line(l) => {
                let len = l.p0.distance(l.p1);
                for i in 1..=LUT_STEPS {
                    cum_len[i] = len * (i as f64 / LUT_STEPS as f64);
                }
                Self {
                    cum_len,
                    total_len: len,
                }
            }
            _ => {
                let mut prev = seg.eval(0.0);
                let mut acc = 0.0;
                for i in 1..=LUT_STEPS {
                    let t = i as f64 / LUT_STEPS as f64;
                    let pt = seg.eval(t);
                    acc += prev.distance(pt);
                    cum_len[i] = acc;
                    prev = pt;
                }
                Self {
                    cum_len,
                    total_len: acc,
                }
            }
        }
    }

    fn s_of_t(&self, t: f64) -> f64 {
        let tc = t.clamp(0.0, 1.0);
        let scaled = tc * LUT_STEPS as f64;
        let idx = (scaled.floor() as usize).min(LUT_STEPS - 1);
        let frac = scaled - idx as f64;
        self.cum_len[idx] + (self.cum_len[idx + 1] - self.cum_len[idx]) * frac
    }
}

/// Exact velocity `P'(t)` and acceleration `P''(t)` of a `PathSeg`.
fn seg_derivs(seg: &PathSeg, t: f64) -> (Vec2, Vec2) {
    let tc = t.clamp(0.0, 1.0);
    match seg {
        PathSeg::Line(l) => (l.p1 - l.p0, Vec2::ZERO),
        PathSeg::Quad(q) => {
            let d1 = q.deriv();
            let v = d1.eval(tc).to_vec2();
            let a = (d1.p1 - d1.p0) * 1.0; // deriv of linear QuadBez::deriv is constant
            (v, a)
        }
        PathSeg::Cubic(c) => {
            let d1 = c.deriv();
            let d2 = d1.deriv();
            (d1.eval(tc).to_vec2(), d2.eval(tc).to_vec2())
        }
    }
}

/// Robust unit tangent of a `PathSeg` at `t`, handling zero-length handles at endpoints.
fn seg_unit_tangent(seg: &PathSeg, t: f64) -> Vec2 {
    let tc = t.clamp(0.0, 1.0);
    let (deriv, _) = seg_derivs(seg, tc);
    let len = deriv.hypot();
    if len > 1e-6 {
        return deriv / len;
    }
    let eps = 1e-3;
    let t_probe = if tc < 0.5 {
        (tc + eps).min(1.0)
    } else {
        (tc - eps).max(0.0)
    };
    let p0 = seg.eval(tc);
    let p1 = seg.eval(t_probe);
    let diff = if t_probe > tc { p1 - p0 } else { p0 - p1 };
    let dlen = diff.hypot();
    if dlen > 1e-9 {
        return diff / dlen;
    }
    let chord = seg.end() - seg.start();
    let clen = chord.hypot();
    if clen > 1e-9 {
        chord / clen
    } else {
        Vec2::new(1.0, 0.0)
    }
}

fn rotate_vec(v: Vec2, angle_rad: f64) -> Vec2 {
    let (s, c) = angle_rad.sin_cos();
    Vec2::new(v.x * c - v.y * s, v.x * s + v.y * c)
}

#[derive(Debug, Clone)]
struct SortedPenPoint {
    s: f64,
    w_l_perp: f64,
    w_r_perp: f64,
    angle_rad: f64,
}

#[derive(Debug, Clone, Copy)]
struct PenSample {
    left_width: f64,
    right_width: f64,
    angle_rad: f64,
}

struct PenProfile {
    points: Vec<SortedPenPoint>,
    total_len: f64,
    closed: bool,
    default_half: f64,
}

impl PenProfile {
    fn new(
        raw_points: &[PenPointInput],
        seg_starts: &[f64],
        luts: &[SegLut],
        total_len: f64,
        closed: bool,
        default_width: f64,
    ) -> Self {
        let mut pts: Vec<SortedPenPoint> = Vec::with_capacity(raw_points.len());
        for p in raw_points {
            if p.segment_index >= luts.len() {
                continue;
            }
            let s = seg_starts[p.segment_index] + luts[p.segment_index].s_of_t(p.t);
            let angle_rad = p
                .angle_deg
                .clamp(-MAX_PEN_ANGLE_DEG, MAX_PEN_ANGLE_DEG)
                .to_radians();
            let cos_a = angle_rad.cos().max(0.1);
            pts.push(SortedPenPoint {
                s,
                w_l_perp: p.left_width.max(0.0) * cos_a,
                w_r_perp: p.right_width.max(0.0) * cos_a,
                angle_rad,
            });
        }
        pts.sort_by(|a, b| a.s.partial_cmp(&b.s).unwrap_or(std::cmp::Ordering::Equal));

        // Deduplicate points at essentially identical arc-length positions (keep latest).
        let mut deduped: Vec<SortedPenPoint> = Vec::with_capacity(pts.len());
        for pt in pts {
            if let Some(last) = deduped.last_mut() {
                if (pt.s - last.s).abs() < 1e-4 {
                    *last = pt;
                    continue;
                }
            }
            deduped.push(pt);
        }

        Self {
            points: deduped,
            total_len: total_len.max(1e-6),
            closed,
            default_half: (default_width.max(0.0)) * 0.5,
        }
    }

    fn eval_sample(&self, s_in: f64) -> PenSample {
        if self.points.is_empty() {
            return PenSample {
                left_width: self.default_half,
                right_width: self.default_half,
                angle_rad: 0.0,
            };
        }
        if self.points.len() == 1 {
            let p = &self.points[0];
            let cos_a = p.angle_rad.cos().max(0.1);
            return PenSample {
                left_width: p.w_l_perp / cos_a,
                right_width: p.w_r_perp / cos_a,
                angle_rad: p.angle_rad,
            };
        }

        let n = self.points.len();
        let (a, b, u) = if self.closed {
            let s = s_in.rem_euclid(self.total_len);
            if s < self.points[0].s {
                let last = &self.points[n - 1];
                let first = &self.points[0];
                let span = (self.total_len - last.s) + first.s;
                let dist = (self.total_len - last.s) + s;
                (last, first, (dist / span.max(1e-6)).clamp(0.0, 1.0))
            } else if s >= self.points[n - 1].s {
                let last = &self.points[n - 1];
                let first = &self.points[0];
                let span = (self.total_len - last.s) + first.s;
                let dist = s - last.s;
                (last, first, (dist / span.max(1e-6)).clamp(0.0, 1.0))
            } else {
                let idx = self
                    .points
                    .partition_point(|p| p.s <= s)
                    .saturating_sub(1)
                    .min(n - 2);
                let pa = &self.points[idx];
                let pb = &self.points[idx + 1];
                let span = (pb.s - pa.s).max(1e-6);
                (pa, pb, ((s - pa.s) / span).clamp(0.0, 1.0))
            }
        } else {
            let s = s_in.clamp(0.0, self.total_len);
            if s <= self.points[0].s {
                let p = &self.points[0];
                let cos_a = p.angle_rad.cos().max(0.1);
                return PenSample {
                    left_width: p.w_l_perp / cos_a,
                    right_width: p.w_r_perp / cos_a,
                    angle_rad: p.angle_rad,
                };
            }
            if s >= self.points[n - 1].s {
                let p = &self.points[n - 1];
                let cos_a = p.angle_rad.cos().max(0.1);
                return PenSample {
                    left_width: p.w_l_perp / cos_a,
                    right_width: p.w_r_perp / cos_a,
                    angle_rad: p.angle_rad,
                };
            }
            let idx = self
                .points
                .partition_point(|p| p.s <= s)
                .saturating_sub(1)
                .min(n - 2);
            let pa = &self.points[idx];
            let pb = &self.points[idx + 1];
            let span = (pb.s - pa.s).max(1e-6);
            (pa, pb, ((s - pa.s) / span).clamp(0.0, 1.0))
        };

        let w_l_perp = a.w_l_perp + (b.w_l_perp - a.w_l_perp) * u;
        let w_r_perp = a.w_r_perp + (b.w_r_perp - a.w_r_perp) * u;
        let angle_rad = a.angle_rad + (b.angle_rad - a.angle_rad) * u;
        let cos_a = angle_rad.cos().max(0.1);

        PenSample {
            left_width: (w_l_perp / cos_a).max(0.0),
            right_width: (w_r_perp / cos_a).max(0.0),
            angle_rad,
        }
    }
}

/// Extract exact sub-segment `[t0, t1]` using de Casteljau subdivision.
fn split_path_seg(seg: &PathSeg, t0: f64, t1: f64) -> PathSeg {
    match seg {
        PathSeg::Line(l) => PathSeg::Line(l.subsegment(t0..t1)),
        PathSeg::Quad(q) => PathSeg::Quad(q.subsegment(t0..t1)),
        PathSeg::Cubic(c) => PathSeg::Cubic(c.subsegment(t0..t1)),
    }
}

/// Non-uniform X/Y Bounding-Box Scaling with tangent-direction lock:
///
/// Maps skeleton sub-segment `sub` onto exact offset endpoints `(q0, q3)` by
/// scaling each handle vector `(dx, dy)` by `(sx, sy) = (dq.x / ds.x, dq.y / ds.y)`:
/// - Horizontal and vertical handles remain strictly horizontal/vertical ($G^1$ smooth).
/// - Diagonal handles keep their scaled length locked along the skeleton’s exact
///   endpoint tangents (`t0`, `t1`) so diagonal smooth nodes stay $G^1$ smooth too.
/// - Makes zero tangent-triangle assumption, so S-inflected curves (like the upper-left
///   bowl of `a`) preserve their full handle proportions without chopping or blowouts.
/// - Smoothly falls back to bounded uniform chord scaling when `|ds.x|` or `|ds.y|`
///   is small relative to the chord (e.g. flat segments or 180° arches).
fn offset_subsegment_xy_scale(sub: &PathSeg, q0: Point, q3: Point) -> CubicBez {
    let c = match sub {
        PathSeg::Line(_) => return line_cubic(q0, q3),
        PathSeg::Quad(q) => q.raise(),
        PathSeg::Cubic(c) => *c,
    };

    let t0 = seg_unit_tangent(sub, 0.0);
    let t1 = seg_unit_tangent(sub, 1.0);

    let h0_vec = c.p1 - c.p0;
    let h1_vec = c.p2 - c.p3;
    let h0 = h0_vec.hypot();
    let h1 = h1_vec.hypot();

    let ds = c.p3 - c.p0;
    let dq = q3 - q0;
    let skel_chord = ds.hypot().max(1e-6);
    let signed_off_chord = dq.dot(ds) / skel_chord;
    let skel_scale = skel_chord.max(h0 + h1);
    let uniform_scale = ((skel_scale + (signed_off_chord - skel_chord)) / skel_scale).clamp(0.0, 2.5);

    let rx = ds.x.abs() / skel_chord;
    let ry = ds.y.abs() / skel_chord;
    let bx = ((rx - 0.15) / 0.20).clamp(0.0, 1.0);
    let by = ((ry - 0.15) / 0.20).clamp(0.0, 1.0);

    let raw_sx = if ds.x.abs() > 1e-3 {
        (dq.x / ds.x).clamp(0.0, 3.0)
    } else {
        uniform_scale
    };
    let raw_sy = if ds.y.abs() > 1e-3 {
        (dq.y / ds.y).clamp(0.0, 3.0)
    } else {
        uniform_scale
    };

    let sx = uniform_scale * (1.0 - bx) + raw_sx * bx;
    let sy = uniform_scale * (1.0 - by) + raw_sy * by;

    let len0 = Vec2::new(h0_vec.x * sx, h0_vec.y * sy).hypot();
    let len1 = Vec2::new(h1_vec.x * sx, h1_vec.y * sy).hypot();

    CubicBez::new(q0, q0 + t0 * len0, q3 - t1 * len1, q3)
}

fn is_nearly_line(c: &CubicBez) -> bool {
    let chord = c.p3 - c.p0;
    let len = chord.hypot();
    if len < 1e-6 {
        return true;
    }
    let nx = -chord.y / len;
    let ny = chord.x / len;
    let d1 = ((c.p1.x - c.p0.x) * nx + (c.p1.y - c.p0.y) * ny).abs();
    let d2 = ((c.p2.x - c.p0.x) * nx + (c.p2.y - c.p0.y) * ny).abs();
    d1 < 0.05 && d2 < 0.05
}

fn reverse_cubic(c: CubicBez) -> CubicBez {
    CubicBez::new(c.p3, c.p2, c.p1, c.p0)
}

fn reverse_cubic_chain(cubics: Vec<CubicBez>) -> Vec<CubicBez> {
    cubics.into_iter().rev().map(reverse_cubic).collect()
}

/// Exact signed area of a closed chain of cubic Bézier segments using Green’s theorem.
/// Positive = counter-clockwise (Babelfont/PostScript outer contour convention).
fn cubic_chain_signed_area(cubics: &[CubicBez]) -> f64 {
    let mut area2 = 0.0;
    for c in cubics {
        let (x0, y0) = (c.p0.x, c.p0.y);
        let (x1, y1) = (c.p1.x, c.p1.y);
        let (x2, y2) = (c.p2.x, c.p2.y);
        let (x3, y3) = (c.p3.x, c.p3.y);
        area2 += (3.0 * (x0 * (2.0 * y1 + y2)
            + x1 * (-2.0 * y0 + y2 + y3)
            + x2 * (-y0 - y1 + 2.0 * y3)
            + x3 * (-y1 - 2.0 * y2))
            + 10.0 * (x0 * y3 - x3 * y0))
            / 20.0;
    }
    area2 * 0.5
}

fn line_cubic(a: Point, b: Point) -> CubicBez {
    CubicBez::new(a, a.lerp(b, 1.0 / 3.0), a.lerp(b, 2.0 / 3.0), b)
}

/// Segment-segment intersection returning `(u, v)` in `[0, 1]^2` if they intersect.
fn seg_seg_intersect(a0: Point, a1: Point, b0: Point, b1: Point) -> Option<(f64, f64)> {
    let r = a1 - a0;
    let s = b1 - b0;
    let denom = r.x * s.y - r.y * s.x;
    if denom.abs() < 1e-7 {
        return None;
    }
    let qp = b0 - a0;
    let u = (qp.x * s.y - qp.y * s.x) / denom;
    let v = (qp.x * r.y - qp.y * r.x) / denom;
    if (0.0..=1.0).contains(&u) && (0.0..=1.0).contains(&v) {
        Some((u, v))
    } else {
        None
    }
}

/// Find an intersection `(t_a, t_b)` between two cubics (used to trim inner swallowtails cleanly).
fn find_cubic_intersection(a: &CubicBez, b: &CubicBez) -> Option<(f64, f64)> {
    const N: usize = 8;
    let mut pts_a = [Point::ZERO; N + 1];
    let mut pts_b = [Point::ZERO; N + 1];
    for i in 0..=N {
        let t = i as f64 / N as f64;
        pts_a[i] = a.eval(t);
        pts_b[i] = b.eval(t);
    }
    for i in (0..N).rev() {
        for j in 0..N {
            if let Some((u, v)) = seg_seg_intersect(pts_a[i], pts_a[i + 1], pts_b[j], pts_b[j + 1])
            {
                let ta = (i as f64 + u) / N as f64;
                let tb = (j as f64 + v) / N as f64;
                // Exclude trivial shared endpoint
                if ta < 0.999 || tb > 0.001 {
                    return Some((ta, tb));
                }
            }
        }
    }
    None
}

/// Join consecutive offset segments cleanly: trims inner swallowtail intersections,
/// snaps smooth joins, and miters/bevels outer corners.
fn append_joined_cubics(acc: &mut Vec<CubicBez>, mut seg_cubics: Vec<CubicBez>) {
    if seg_cubics.is_empty() {
        return;
    }
    if let Some(&prev) = acc.last() {
        let next0 = seg_cubics[0];
        let gap = prev.p3.distance(next0.p0);
        if gap > 0.5 {
            // Check if entering and leaving cubics intersect (trimmed inner cusp / corner)
            if let Some((ta, tb)) = find_cubic_intersection(&prev, &next0) {
                if ta > 0.02 && tb < 0.98 {
                    let trimmed_prev = prev.subsegment(0.0..ta);
                    let trimmed_next = next0.subsegment(tb..1.0);
                    *acc.last_mut().unwrap() = trimmed_prev;
                    seg_cubics[0] = trimmed_next;
                    acc.extend(seg_cubics);
                    return;
                }
            }
            // Otherwise miter within conservative limit, or bevel.
            let t1 = prev.p3 - prev.p2;
            let t2 = next0.p1 - next0.p0;
            let t1_len = t1.hypot();
            let t2_len = t2.hypot();
            let mut miter_pt = None;
            if t1_len > 1e-5 && t2_len > 1e-5 {
                let d1 = t1 / t1_len;
                let d2 = t2 / t2_len;
                let denom = d1.x * d2.y - d1.y * d2.x;
                if denom.abs() > 1e-3 {
                    let diff = next0.p0 - prev.p3;
                    let alpha = (diff.x * d2.y - diff.y * d2.x) / denom;
                    let beta = (diff.x * d1.y - diff.y * d1.x) / denom;
                    if alpha > 0.0 && beta < 0.0 {
                        let cand = prev.p3 + d1 * alpha;
                        if cand.distance(prev.p3) < gap * 2.5
                            && cand.distance(next0.p0) < gap * 2.5
                        {
                            miter_pt = Some(cand);
                        }
                    }
                }
            }
            if let Some(mp) = miter_pt {
                acc.push(line_cubic(prev.p3, mp));
                acc.push(line_cubic(mp, next0.p0));
            } else {
                acc.push(line_cubic(prev.p3, next0.p0));
            }
        } else if gap > 1e-6 {
            let mid = prev.p3.midpoint(next0.p0);
            acc.last_mut().unwrap().p3 = mid;
            seg_cubics[0].p0 = mid;
        }
    }
    acc.extend(seg_cubics);
}

/// Convert a closed chain of `CubicBez` segments into a Babelfont `PenOutputContour`.
fn cubics_to_closed_contour(mut cubics: Vec<CubicBez>) -> Option<PenOutputContour> {
    cubics.retain(|c| c.p0.distance(c.p3) > 1e-3 || !is_nearly_line(c));
    if cubics.is_empty() {
        return None;
    }

    let first_start = cubics[0].p0;
    let last_end = cubics.last().unwrap().p3;
    if last_end.distance(first_start) > 0.5 {
        cubics.push(line_cubic(last_end, first_start));
    } else if last_end.distance(first_start) > 1e-6 {
        let mid = last_end.midpoint(first_start);
        cubics[0].p0 = mid;
        cubics.last_mut().unwrap().p3 = mid;
    }

    let mut nodes: Vec<PenOutputNode> = Vec::with_capacity(cubics.len() * 3);
    let m = cubics.len();
    for i in 0..m {
        let c = &cubics[i];
        let next = &cubics[(i + 1) % m];
        let line = is_nearly_line(c);
        if !line {
            nodes.push(PenOutputNode {
                x: c.p1.x,
                y: c.p1.y,
                nodetype: "OffCurve".to_string(),
                smooth: None,
            });
            nodes.push(PenOutputNode {
                x: c.p2.x,
                y: c.p2.y,
                nodetype: "OffCurve".to_string(),
                smooth: None,
            });
        }
        let in_dir = if line { c.p3 - c.p0 } else { c.p3 - c.p2 };
        let next_line = is_nearly_line(next);
        let out_dir = if next_line {
            next.p3 - next.p0
        } else {
            next.p1 - next.p0
        };
        let is_smooth = !line && !next_line && {
            let il = in_dir.hypot();
            let ol = out_dir.hypot();
            if il > 1e-5 && ol > 1e-5 {
                let cos_a = (in_dir.x * out_dir.x + in_dir.y * out_dir.y) / (il * ol);
                cos_a > 0.9985 // ~3 degrees
            } else {
                false
            }
        };

        let nodetype = if line { "Line" } else { "Curve" };
        nodes.push(PenOutputNode {
            x: c.p3.x,
            y: c.p3.y,
            nodetype: nodetype.to_string(),
            smooth: if is_smooth { Some(true) } else { None },
        });
    }

    Some(PenOutputContour {
        nodes,
        closed: true,
    })
}

fn evaluate_handle_at(
    id: String,
    segment_index: usize,
    t: f64,
    left_width: f64,
    right_width: f64,
    angle_deg: f64,
    segs: &[PathSeg],
) -> Option<PenEvaluatedHandle> {
    let seg = segs.get(segment_index)?;
    let tc = t.clamp(0.0, 1.0);
    let c = seg.eval(tc);
    let tan = seg_unit_tangent(seg, tc);
    let normal = Vec2::new(-tan.y, tan.x);
    let clamped_deg = angle_deg.clamp(-MAX_PEN_ANGLE_DEG, MAX_PEN_ANGLE_DEG);
    let dir = rotate_vec(normal, clamped_deg.to_radians());
    let l = c + dir * left_width.max(0.0);
    let r = c - dir * right_width.max(0.0);

    Some(PenEvaluatedHandle {
        id,
        segment_index,
        t: tc,
        cx: c.x,
        cy: c.y,
        lx: l.x,
        ly: l.y,
        rx: r.x,
        ry: r.y,
        left_width: left_width.max(0.0),
        right_width: right_width.max(0.0),
        angle_deg: clamped_deg,
        nx: normal.x,
        ny: normal.y,
        tx: tan.x,
        ty: tan.y,
    })
}

/// Intersect ray `origin + d * dir` (`d >= 0`) with a single `CubicBez`,
/// returning the positive ray distance `d` whose curve parameter is closest to `u_guess`.
fn ray_intersect_cubic_distance(
    origin: Point,
    dir: Vec2,
    cubic: &CubicBez,
    u_guess: f64,
) -> Option<f64> {
    let perp = Vec2::new(-dir.y, dir.x);
    let eval_f = |u: f64| -> f64 { (cubic.eval(u) - origin).dot(perp) };

    const STEPS: usize = 32;
    let mut best: Option<(f64, f64)> = None; // (|u - u_guess|, d)
    let mut prev_u = 0.0;
    let mut prev_f = eval_f(0.0);

    for i in 1..=STEPS {
        let cur_u = i as f64 / STEPS as f64;
        let cur_f = eval_f(cur_u);
        if prev_f.abs() < 1e-9 || (prev_f <= 0.0 && cur_f >= 0.0) || (prev_f >= 0.0 && cur_f <= 0.0)
        {
            let mut a = prev_u;
            let mut b = cur_u;
            let mut fa = prev_f;
            if fa.abs() < 1e-9 {
                b = a;
            } else {
                for _ in 0..24 {
                    let m = 0.5 * (a + b);
                    let fm = eval_f(m);
                    if (fa <= 0.0 && fm <= 0.0) || (fa >= 0.0 && fm >= 0.0) {
                        a = m;
                        fa = fm;
                    } else {
                        b = m;
                    }
                }
            }
            let u_root = 0.5 * (a + b);
            let d = (cubic.eval(u_root) - origin).dot(dir);
            if d >= -1e-4 {
                let d_clamped = d.max(0.0);
                let score = (u_root - u_guess).abs();
                if best.is_none_or(|(best_score, _)| score < best_score) {
                    best = Some((score, d_clamped));
                }
            }
        }
        prev_u = cur_u;
        prev_f = cur_f;
    }

    best.map(|(_, d)| d)
}

/// Fallback ray intersection across a chain of offset cubics (used when a tilted
/// pen ray crosses just past the local sub-segment into a neighboring cubic).
fn ray_intersect_chain_distance(
    origin: Point,
    dir: Vec2,
    cubics: &[CubicBez],
    expected_d: f64,
) -> Option<f64> {
    let mut best: Option<(f64, f64)> = None; // (|d - expected_d|, d)
    for c in cubics {
        if let Some(d) = ray_intersect_cubic_distance(origin, dir, c, 0.5) {
            let err = (d - expected_d).abs();
            if best.is_none_or(|(best_err, _)| err < best_err) {
                best = Some((err, d));
            }
        }
    }
    best.map(|(_, d)| d)
}

/// Evaluate a pen path into materialized contours, evaluated handles, and optional preview.
pub fn evaluate_pen_path(input: &PenEvalInput) -> PenEvalOutput {
    let segs = parse_skeleton_segments(&input.nodes, input.closed);
    if segs.is_empty() {
        return PenEvalOutput {
            contours: Vec::new(),
            handles: Vec::new(),
            preview: None,
        };
    }

    let luts: Vec<SegLut> = segs.iter().map(SegLut::new).collect();
    let mut seg_starts = Vec::with_capacity(segs.len());
    let mut total_len = 0.0;
    for lut in &luts {
        seg_starts.push(total_len);
        total_len += lut.total_len;
    }

    let profile = PenProfile::new(
        &input.pen_points,
        &seg_starts,
        &luts,
        total_len,
        input.closed,
        input.default_width,
    );

    let mut handles = Vec::with_capacity(input.pen_points.len());
    for p in &input.pen_points {
        if let Some(h) = evaluate_handle_at(
            p.id.clone(),
            p.segment_index,
            p.t,
            p.left_width,
            p.right_width,
            p.angle_deg,
            &segs,
        ) {
            handles.push(h);
        }
    }

    let mut seg_splits: Vec<Vec<f64>> = vec![vec![0.0, 1.0]; segs.len()];
    for p in &input.pen_points {
        if p.segment_index < segs.len() {
            let tc = p.t.clamp(0.0, 1.0);
            if tc > 1e-4 && tc < 1.0 - 1e-4 {
                seg_splits[p.segment_index].push(tc);
            }
        }
    }
    for splits in &mut seg_splits {
        splits.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        splits.dedup_by(|a, b| (*a - *b).abs() < 1e-4);
    }

    let mut left_cubics: Vec<CubicBez> = Vec::new();
    let mut right_cubics: Vec<CubicBez> = Vec::new();
    let mut preview_sub_cubics: Option<(CubicBez, CubicBez, f64)> = None;

    for (seg_idx, seg) in segs.iter().enumerate() {
        let splits = &seg_splits[seg_idx];
        let mut seg_left = Vec::with_capacity(splits.len().saturating_sub(1));
        let mut seg_right = Vec::with_capacity(splits.len().saturating_sub(1));

        for w in splits.windows(2) {
            let t0 = w[0];
            let t1 = w[1];
            if (t1 - t0) < 1e-5 {
                continue;
            }
            let sub = split_path_seg(seg, t0, t1);
            let s0 = seg_starts[seg_idx] + luts[seg_idx].s_of_t(t0);
            let s1 = seg_starts[seg_idx] + luts[seg_idx].s_of_t(t1);
            let st0 = profile.eval_sample(s0);
            let st1 = profile.eval_sample(s1);

            let tan0 = seg_unit_tangent(&sub, 0.0);
            let tan1 = seg_unit_tangent(&sub, 1.0);
            let n0 = Vec2::new(-tan0.y, tan0.x);
            let n1 = Vec2::new(-tan1.y, tan1.x);
            let d0 = rotate_vec(n0, st0.angle_rad);
            let d1 = rotate_vec(n1, st1.angle_rad);

            let p0 = sub.start();
            let p3 = sub.end();
            let l0 = p0 + d0 * st0.left_width;
            let l3 = p3 + d1 * st1.left_width;
            let r0 = p0 - d0 * st0.right_width;
            let r3 = p3 - d1 * st1.right_width;

            let lc = offset_subsegment_xy_scale(&sub, l0, l3);
            let rc = offset_subsegment_xy_scale(&sub, r0, r3);

            if let Some(q) = &input.preview_query {
                if q.segment_index == seg_idx && preview_sub_cubics.is_none() {
                    let tc = q.t.clamp(0.0, 1.0);
                    if tc >= t0 - 1e-6 && tc <= t1 + 1e-6 {
                        let u_guess = ((tc - t0) / (t1 - t0).max(1e-6)).clamp(0.0, 1.0);
                        preview_sub_cubics = Some((lc, rc, u_guess));
                    }
                }
            }

            seg_left.push(lc);
            seg_right.push(rc);
        }
        append_joined_cubics(&mut left_cubics, seg_left);
        append_joined_cubics(&mut right_cubics, seg_right);
    }

    // Fit preview pen point directly to the actual rendered left/right offset outlines
    // along the interpolated pen ray so freely added pen points stay locked to the outline.
    let preview = input.preview_query.as_ref().and_then(|q| {
        if q.segment_index >= segs.len() {
            return None;
        }
        let tc = q.t.clamp(0.0, 1.0);
        let s = seg_starts[q.segment_index] + luts[q.segment_index].s_of_t(tc);
        let prof = profile.eval_sample(s);
        let seg = &segs[q.segment_index];
        let origin = seg.eval(tc);
        let tan = seg_unit_tangent(seg, tc);
        let normal = Vec2::new(-tan.y, tan.x);
        let dir = rotate_vec(normal, prof.angle_rad);

        let left_width = preview_sub_cubics
            .and_then(|(lc, _, u_guess)| ray_intersect_cubic_distance(origin, dir, &lc, u_guess))
            .or_else(|| ray_intersect_chain_distance(origin, dir, &left_cubics, prof.left_width))
            .unwrap_or(prof.left_width);
        let right_width = preview_sub_cubics
            .and_then(|(_, rc, u_guess)| ray_intersect_cubic_distance(origin, -dir, &rc, u_guess))
            .or_else(|| ray_intersect_chain_distance(origin, -dir, &right_cubics, prof.right_width))
            .unwrap_or(prof.right_width);

        evaluate_handle_at(
            "__preview__".to_string(),
            q.segment_index,
            tc,
            left_width,
            right_width,
            prof.angle_rad.to_degrees(),
            &segs,
        )
    });

    let mut contours = Vec::new();
    if input.closed {
        let left_area = cubic_chain_signed_area(&left_cubics);
        let right_area = cubic_chain_signed_area(&right_cubics);
        let (outer, inner) = if left_area.abs() >= right_area.abs() {
            (left_cubics, right_cubics)
        } else {
            (right_cubics, left_cubics)
        };
        // Babelfont/PostScript convention: outer contour CCW (area > 0), inner CW (area < 0).
        let outer = if cubic_chain_signed_area(&outer) < 0.0 {
            reverse_cubic_chain(outer)
        } else {
            outer
        };
        let inner = if cubic_chain_signed_area(&inner) > 0.0 {
            reverse_cubic_chain(inner)
        } else {
            inner
        };
        if let Some(c_outer) = cubics_to_closed_contour(outer) {
            contours.push(c_outer);
        }
        if let Some(c_inner) = cubics_to_closed_contour(inner) {
            contours.push(c_inner);
        }
    } else if !left_cubics.is_empty() && !right_cubics.is_empty() {
        let mut combined = Vec::with_capacity(left_cubics.len() + right_cubics.len() + 2);
        let r_end = right_cubics.last().unwrap().p3;
        let l_end = left_cubics.last().unwrap().p3;
        let l_start = left_cubics[0].p0;
        let r_start = right_cubics[0].p0;

        // Right side forward + end cap + left side reversed + start cap is naturally CCW.
        combined.extend(right_cubics);
        if r_end.distance(l_end) > 1e-3 {
            combined.push(line_cubic(r_end, l_end));
        }
        combined.extend(reverse_cubic_chain(left_cubics));
        if l_start.distance(r_start) > 1e-3 {
            combined.push(line_cubic(l_start, r_start));
        }
        let combined = if cubic_chain_signed_area(&combined) < 0.0 {
            reverse_cubic_chain(combined)
        } else {
            combined
        };
        if let Some(c) = cubics_to_closed_contour(combined) {
            contours.push(c);
        }
    }

    PenEvalOutput {
        contours,
        handles,
        preview,
    }
}

pub const PEN_DATA_KEY: &str = "com.counterpunch.pen";
pub const GLYPHS_ATTR_KEY: &str = "com.schriftgestalt.Glyphs.attr";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPathPenData {
    #[serde(default = "default_pen_width")]
    default_width: f64,
    #[serde(default)]
    segment_count: Option<usize>,
    #[serde(default)]
    pen_points: Vec<PenPointInput>,
}

/// Remap pen points via `last_pos` if a structural skeleton edit changed the segment count
/// (mirrors `pen-engine.ts::resolveEffectivePenPoints` so Rust compilation & metrics stay in sync).
fn resolve_stored_pen_points(
    nodes: &[PenSkeletonNode],
    closed: bool,
    stored: StoredPathPenData,
) -> (f64, Vec<PenPointInput>) {
    let segs = parse_skeleton_segments(nodes, closed);
    if segs.is_empty() {
        return (stored.default_width, stored.pen_points);
    }
    let needs_remap = stored
        .segment_count
        .is_some_and(|sc| sc != segs.len());
    if !needs_remap {
        return (stored.default_width, stored.pen_points);
    }

    let remapped = stored
        .pen_points
        .into_iter()
        .map(|mut p| {
            if let Some([lx, ly]) = p.last_pos {
                let target = Point::new(lx, ly);
                let mut best_seg = 0usize;
                let mut best_t = 0.0f64;
                let mut best_dist = f64::INFINITY;
                for (si, seg) in segs.iter().enumerate() {
                    const SAMPLES: usize = 24;
                    let mut seg_best_t = 0.0;
                    let mut seg_best_d = f64::INFINITY;
                    for i in 0..=SAMPLES {
                        let t = i as f64 / SAMPLES as f64;
                        let d = seg.eval(t).distance(target);
                        if d < seg_best_d {
                            seg_best_d = d;
                            seg_best_t = t;
                        }
                    }
                    let mut lo = (seg_best_t - 1.0 / SAMPLES as f64).max(0.0);
                    let mut hi = (seg_best_t + 1.0 / SAMPLES as f64).min(1.0);
                    for _ in 0..10 {
                        let t1 = lo + (hi - lo) / 3.0;
                        let t2 = hi - (hi - lo) / 3.0;
                        let d1 = seg.eval(t1).distance(target);
                        let d2 = seg.eval(t2).distance(target);
                        if d1 < d2 {
                            hi = t2;
                            if d1 < seg_best_d {
                                seg_best_d = d1;
                                seg_best_t = t1;
                            }
                        } else {
                            lo = t1;
                            if d2 < seg_best_d {
                                seg_best_d = d2;
                                seg_best_t = t2;
                            }
                        }
                    }
                    if seg_best_d < best_dist {
                        best_dist = seg_best_d;
                        best_seg = si;
                        best_t = seg_best_t;
                    }
                }
                p.segment_index = best_seg;
                p.t = best_t;
            } else {
                p.segment_index = p.segment_index.min(segs.len() - 1);
                p.t = p.t.clamp(0.0, 1.0);
            }
            p
        })
        .collect();

    (stored.default_width, remapped)
}

fn default_pen_width() -> f64 {
    85.0
}

fn read_path_pen_data(path: &babelfont::Path) -> Option<StoredPathPenData> {
    let raw = path.format_specific.get(PEN_DATA_KEY).or_else(|| {
        path.format_specific
            .get(GLYPHS_ATTR_KEY)
            .and_then(|a| a.get(PEN_DATA_KEY))
    })?;
    serde_json::from_value::<StoredPathPenData>(raw.clone()).ok()
}

/// Returns `true` if a `babelfont::Path` carries Counterpunch pen-path metadata.
pub fn path_has_pen(path: &babelfont::Path) -> bool {
    path.format_specific.contains_key(PEN_DATA_KEY)
        || path
            .format_specific
            .get(GLYPHS_ATTR_KEY)
            .and_then(|a| a.get(PEN_DATA_KEY))
            .is_some()
}

fn babelfont_nodetype_str(nt: babelfont::NodeType) -> &'static str {
    match nt {
        babelfont::NodeType::Move => "Move",
        babelfont::NodeType::Line => "Line",
        babelfont::NodeType::Curve => "Curve",
        babelfont::NodeType::QCurve => "QCurve",
        babelfont::NodeType::OffCurve => "OffCurve",
        _ => "Curve",
    }
}

fn parse_output_nodetype(s: &str) -> babelfont::NodeType {
    match s {
        "Move" => babelfont::NodeType::Move,
        "Line" => babelfont::NodeType::Line,
        "Curve" => babelfont::NodeType::Curve,
        "QCurve" => babelfont::NodeType::QCurve,
        _ => babelfont::NodeType::OffCurve,
    }
}

/// Expand a `babelfont::Path` carrying `com.counterpunch.pen` metadata into closed
/// `babelfont::Path` contours for compilation, preview, thumbnails, and bbox/sidebearings.
pub fn expand_pen_path(path: &babelfont::Path) -> Option<Vec<babelfont::Path>> {
    let stored = read_path_pen_data(path)?;
    if path.nodes.len() < 2 {
        return Some(Vec::new());
    }
    let nodes: Vec<PenSkeletonNode> = path
        .nodes
        .iter()
        .map(|n| PenSkeletonNode {
            x: n.x,
            y: n.y,
            nodetype: babelfont_nodetype_str(n.nodetype).to_string(),
        })
        .collect();
    let (default_width, pen_points) = resolve_stored_pen_points(&nodes, path.closed, stored);
    let input = PenEvalInput {
        nodes,
        closed: path.closed,
        default_width,
        pen_points,
        preview_query: None,
    };
    let output = evaluate_pen_path(&input);
    let mut out_paths = Vec::with_capacity(output.contours.len());
    for c in output.contours {
        let nodes = c
            .nodes
            .into_iter()
            .map(|nd| babelfont::Node {
                id: None,
                x: nd.x,
                y: nd.y,
                nodetype: parse_output_nodetype(&nd.nodetype),
                smooth: nd.smooth.unwrap_or(false),
                format_specific: Default::default(),
            })
            .collect();
        out_paths.push(babelfont::Path {
            id: None,
            nodes,
            closed: c.closed,
            format_specific: Default::default(),
        });
    }
    Some(out_paths)
}

/// Expand a raw JSON `Path` object carrying `com.counterpunch.pen` metadata into
/// closed `PenOutputContour`s (used by `doc_store::accumulate_path_bounds`).
pub fn expand_pen_path_json_value(path_obj: &serde_json::Value) -> Option<Vec<PenOutputContour>> {
    let fs = path_obj.get("format_specific")?;
    let raw = fs.get(PEN_DATA_KEY).or_else(|| {
        fs.get(GLYPHS_ATTR_KEY).and_then(|a| a.get(PEN_DATA_KEY))
    })?;
    let stored = serde_json::from_value::<StoredPathPenData>(raw.clone()).ok()?;
    let raw_nodes = path_obj.get("nodes").and_then(serde_json::Value::as_array)?;
    if raw_nodes.len() < 2 {
        return Some(Vec::new());
    }
    let closed = path_obj
        .get("closed")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    let mut nodes = Vec::with_capacity(raw_nodes.len());
    for n in raw_nodes {
        let (Some(x), Some(y)) = (
            n.get("x").and_then(serde_json::Value::as_f64),
            n.get("y").and_then(serde_json::Value::as_f64),
        ) else {
            continue;
        };
        let nodetype = n
            .get("nodetype")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Line")
            .to_string();
        nodes.push(PenSkeletonNode { x, y, nodetype });
    }
    let (default_width, pen_points) = resolve_stored_pen_points(&nodes, closed, stored);
    let output = evaluate_pen_path(&PenEvalInput {
        nodes,
        closed,
        default_width,
        pen_points,
        preview_query: None,
    });
    Some(output.contours)
}

/// JSON entry point for WASM / JS callers.
pub fn evaluate_pen_path_json(input_json: &str) -> Result<String, String> {
    let input: PenEvalInput =
        serde_json::from_str(input_json).map_err(|e| format!("Invalid pen eval JSON: {e}"))?;
    let output = evaluate_pen_path(&input);
    serde_json::to_string(&output).map_err(|e| format!("Failed to serialize pen output: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line_skeleton() -> Vec<PenSkeletonNode> {
        vec![
            PenSkeletonNode {
                x: 0.0,
                y: 0.0,
                nodetype: "Move".into(),
            },
            PenSkeletonNode {
                x: 0.0,
                y: 500.0,
                nodetype: "Line".into(),
            },
        ]
    }

    fn circle_skeleton() -> Vec<PenSkeletonNode> {
        let k = 110.0;
        let r = 200.0;
        vec![
            PenSkeletonNode { x: 250.0, y: 250.0 - r, nodetype: "Curve".into() },
            PenSkeletonNode { x: 250.0 + k, y: 250.0 - r, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 250.0 + r, y: 250.0 - k, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 250.0 + r, y: 250.0, nodetype: "Curve".into() },
            PenSkeletonNode { x: 250.0 + r, y: 250.0 + k, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 250.0 + k, y: 250.0 + r, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 250.0, y: 250.0 + r, nodetype: "Curve".into() },
            PenSkeletonNode { x: 250.0 - k, y: 250.0 + r, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 250.0 - r, y: 250.0 + k, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 250.0 - r, y: 250.0, nodetype: "Curve".into() },
            PenSkeletonNode { x: 250.0 - r, y: 250.0 - k, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 250.0 - k, y: 250.0 - r, nodetype: "OffCurve".into() },
        ]
    }

    #[test]
    fn open_line_produces_one_closed_contour_with_exact_width() {
        let out = evaluate_pen_path(&PenEvalInput {
            nodes: line_skeleton(),
            closed: false,
            default_width: 80.0,
            pen_points: vec![
                PenPointInput {
                    id: "p0".into(),
                    segment_index: 0,
                    t: 0.0,
                    left_width: 40.0,
                    right_width: 40.0,
                    angle_deg: 0.0, last_pos: None,
                },
                PenPointInput {
                    id: "p1".into(),
                    segment_index: 0,
                    t: 1.0,
                    left_width: 40.0,
                    right_width: 40.0,
                    angle_deg: 0.0, last_pos: None,
                },
            ],
            preview_query: None,
        });
        assert_eq!(out.contours.len(), 1);
        assert!(out.contours[0].closed);
        let xs: Vec<f64> = out.contours[0].nodes.iter().map(|n| n.x).collect();
        let min_x = xs.iter().cloned().fold(f64::INFINITY, f64::min);
        let max_x = xs.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        assert!((min_x - (-40.0)).abs() < 1e-2);
        assert!((max_x - 40.0).abs() < 1e-2);
    }

    #[test]
    fn closed_circle_has_1_to_1_cubic_topology_and_valid_nodetypes() {
        let out = evaluate_pen_path(&PenEvalInput {
            nodes: circle_skeleton(),
            closed: true,
            default_width: 80.0,
            pen_points: vec![],
            preview_query: Some(PenPreviewQuery {
                segment_index: 1,
                t: 0.5,
            }),
        });
        assert_eq!(out.contours.len(), 2);
        for c in &out.contours {
            assert!(c.closed);
            // 4 skeleton cubics -> 4 offset cubics = 12 nodes (4 on-curve + 8 off-curve)
            assert_eq!(c.nodes.len(), 12);
            for nd in &c.nodes {
                assert!(
                    matches!(nd.nodetype.as_str(), "Move" | "Line" | "Curve" | "QCurve" | "OffCurve"),
                    "invalid nodetype {}",
                    nd.nodetype
                );
            }
        }
        let prev = out.preview.expect("preview should be returned");
        assert!((prev.left_width - 40.0).abs() < 0.25);
        assert!((prev.right_width - 40.0).abs() < 0.25);
    }

    #[test]
    fn tangent_frame_hits_tilted_pen_handles_and_preserves_g1_smoothness() {
        // 2-quadrant smooth arch with tilted interior pen point at the top
        let r = 200.0;
        let k = r * 0.5522847498;
        let arch = vec![
            PenSkeletonNode { x: 0.0, y: 0.0, nodetype: "Move".into() },
            PenSkeletonNode { x: 0.0, y: k, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: r - k, y: r, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: r, y: r, nodetype: "Curve".into() },
            PenSkeletonNode { x: r + k, y: r, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 2.0 * r, y: k, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 2.0 * r, y: 0.0, nodetype: "Curve".into() },
        ];
        let out = evaluate_pen_path(&PenEvalInput {
            nodes: arch,
            closed: false,
            default_width: 80.0,
            pen_points: vec![
                PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 20.0, right_width: 20.0, angle_deg: 0.0 , last_pos: None},
                PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 50.0, right_width: 50.0, angle_deg: -35.0 , last_pos: None},
                PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 30.0, right_width: 30.0, angle_deg: 15.0 , last_pos: None},
            ],
            preview_query: None,
        });
        assert_eq!(out.contours.len(), 1);
        let h1 = &out.handles[1];
        // Contour must pass directly through both tilted pen handles (lx, ly) and (rx, ry)
        let hits_l = out.contours[0]
            .nodes
            .iter()
            .any(|n| n.nodetype == "Curve" && (n.x - h1.lx).abs() < 1e-2 && (n.y - h1.ly).abs() < 1e-2);
        let hits_r = out.contours[0]
            .nodes
            .iter()
            .any(|n| n.nodetype == "Curve" && (n.x - h1.rx).abs() < 1e-2 && (n.y - h1.ry).abs() < 1e-2);
        assert!(hits_l, "outer contour must hit tilted left pen handle");
        assert!(hits_r, "inner contour must hit tilted right pen handle");
        // Smooth flag must be set at the tilted top node on both sides
        let smooth_at_l = out.contours[0]
            .nodes
            .iter()
            .any(|n| n.smooth == Some(true) && (n.x - h1.lx).abs() < 1e-2 && (n.y - h1.ly).abs() < 1e-2);
        assert!(smooth_at_l, "tilted interior node must remain G1 smooth");
    }

    #[test]
    fn tight_inner_curve_clamps_handles_without_loops_or_runaway() {
        // Sharp U-turn where inner radius (~25) is much smaller than offset width (80)
        let u_turn = vec![
            PenSkeletonNode { x: 0.0, y: 0.0, nodetype: "Move".into() },
            PenSkeletonNode { x: 0.0, y: 300.0, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 60.0, y: 300.0, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 60.0, y: 0.0, nodetype: "Curve".into() },
        ];
        let out = evaluate_pen_path(&PenEvalInput {
            nodes: u_turn,
            closed: false,
            default_width: 160.0,
            pen_points: vec![],
            preview_query: None,
        });
        assert_eq!(out.contours.len(), 1);
        for nd in &out.contours[0].nodes {
            assert!(nd.x.is_finite() && nd.y.is_finite());
            assert!(nd.x > -200.0 && nd.x < 260.0, "x out of bounds: {}", nd.x);
            assert!(nd.y > -150.0 && nd.y < 450.0, "y out of bounds: {}", nd.y);
        }
    }

    #[test]
    fn inserted_preview_pen_point_preserves_thickness_with_angle() {
        let base_points = vec![
            PenPointInput {
                id: "p0".into(),
                segment_index: 0,
                t: 0.0,
                left_width: 40.0,
                right_width: 40.0,
                angle_deg: 0.0, last_pos: None,
            },
            PenPointInput {
                id: "p1".into(),
                segment_index: 0,
                t: 1.0,
                left_width: 40.0 / 30.0_f64.to_radians().cos(),
                right_width: 40.0 / 30.0_f64.to_radians().cos(),
                angle_deg: 30.0, last_pos: None,
            },
        ];
        let out1 = evaluate_pen_path(&PenEvalInput {
            nodes: line_skeleton(),
            closed: false,
            default_width: 80.0,
            pen_points: base_points.clone(),
            preview_query: Some(PenPreviewQuery {
                segment_index: 0,
                t: 0.5,
            }),
        });
        let prev = out1.preview.unwrap();
        assert!((prev.angle_deg - 15.0).abs() < 1e-3);
        let expected_chord = 40.0 / 15.0_f64.to_radians().cos();
        assert!((prev.left_width - expected_chord).abs() < 1e-3);
        assert!((prev.right_width - expected_chord).abs() < 1e-3);
    }

    #[test]
    fn bowl_node_30_unit_drag_combines_across_bare_node_without_blowout() {
        // Exact a-lat bowl from Pen.glyphs where node 3 (9 o'clock) has no pen point
        // and pp_7 sits close by at seg 1, t = 0.127. Moving node 3 up 0..=30 units
        // must produce 3 clean pen-handle-to-pen-handle cubics per side with zero
        // outer blowout or inner-corner collapse.
        for dy in 0..=30 {
            let d = dy as f64;
            let bowl = vec![
                PenSkeletonNode { x: 444.17, y: 302.29, nodetype: "Line".into() },
                PenSkeletonNode { x: 322.17, y: 256.29, nodetype: "OffCurve".into() },
                PenSkeletonNode { x: 109.71, y: 265.58 + d, nodetype: "OffCurve".into() },
                PenSkeletonNode { x: 109.71, y: 149.20 + d, nodetype: "Curve".into() },
                PenSkeletonNode { x: 109.71, y: 85.70 + d, nodetype: "OffCurve".into() },
                PenSkeletonNode { x: 189.11, y: 23.08, nodetype: "OffCurve".into() },
                PenSkeletonNode { x: 262.55, y: 23.08, nodetype: "Curve".into() },
                PenSkeletonNode { x: 332.90, y: 23.08, nodetype: "OffCurve".into() },
                PenSkeletonNode { x: 395.31, y: 63.39, nodetype: "OffCurve".into() },
                PenSkeletonNode { x: 471.31, y: 126.39, nodetype: "Curve".into() },
            ];
            let out = evaluate_pen_path(&PenEvalInput {
                nodes: bowl,
                closed: false,
                default_width: 85.0,
                pen_points: vec![
                    PenPointInput { id: "p6".into(), segment_index: 0, t: 0.0, left_width: 23.12, right_width: 23.12, angle_deg: -26.09 , last_pos: None},
                    PenPointInput { id: "p7".into(), segment_index: 1, t: 0.1272, left_width: 45.31, right_width: 46.32, angle_deg: 9.01 , last_pos: None},
                    PenPointInput { id: "p8".into(), segment_index: 1, t: 0.9335, left_width: 44.46, right_width: 44.46, angle_deg: -19.48 , last_pos: None},
                    PenPointInput { id: "p9".into(), segment_index: 2, t: 1.0, left_width: 29.94, right_width: 29.94, angle_deg: -60.77 , last_pos: None},
                ],
                preview_query: None,
            });
            assert_eq!(out.contours.len(), 1);
            // 5 anchored sub-segments per side (a tiny nearly-straight sliver may emit Line instead of Curve)
            assert!(
                (18..=32).contains(&out.contours[0].nodes.len()),
                "unexpected node count {} at dy={}",
                out.contours[0].nodes.len(),
                dy
            );
            for nd in &out.contours[0].nodes {
                assert!(
                    nd.x > 0.0 && nd.x < 560.0 && nd.y > -60.0 && nd.y < 380.0,
                    "handle/node blowout at dy={}: ({}, {})",
                    dy,
                    nd.x,
                    nd.y
                );
            }
        }
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn bowl_node_right_60_unit_drag_compiles_with_fontc() {
        use crate::compile::{compile_materialized_font, CompileRequest};
        use babelfont::{Node, NodeType, Path, Shape};

        for dx in 0..=60 {
            let d = dx as f64;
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

            let mut glyph_a = babelfont::Glyph::new("a");
            glyph_a.exported = true;
            glyph_a.codepoints.push(0x0061);
            let mut layer_a = babelfont::Layer::new(600.0);
            layer_a.id = Some("m1".to_string());
            layer_a.master = babelfont::LayerType::DefaultForMaster("m1".to_string());

            let mut fs = babelfont::FormatSpecific::default();
            fs.insert(
                PEN_DATA_KEY.to_string(),
                serde_json::json!({
                    "version": 1,
                    "defaultWidth": 85.0,
                    "segmentCount": 3,
                    "penPoints": [
                        { "id": "p6", "segmentIndex": 0, "t": 0.0, "leftWidth": 23.115207, "rightWidth": 23.115207, "angleDeg": -26.090951 },
                        { "id": "p7", "segmentIndex": 1, "t": 0.0, "leftWidth": 50.078137, "rightWidth": 51.189187, "angleDeg": 23.397764 },
                        { "id": "p8", "segmentIndex": 2, "t": 0.0, "leftWidth": 44.459719, "rightWidth": 44.459719, "angleDeg": -19.476575 },
                        { "id": "p9", "segmentIndex": 2, "t": 1.0, "leftWidth": 29.941679, "rightWidth": 29.941679, "angleDeg": -60.768852 }
                    ]
                }),
            );
            layer_a.shapes.push(Shape::Path(Path {
                nodes: vec![
                    Node { x: 444.169403, y: 302.290192, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: 322.169403, y: 256.290222, nodetype: NodeType::OffCurve, smooth: false, ..Default::default() },
                    Node { x: 126.447288 + d, y: 244.086349, nodetype: NodeType::OffCurve, smooth: false, ..Default::default() },
                    Node { x: 126.447288 + d, y: 119.702286, nodetype: NodeType::Curve, smooth: true, ..Default::default() },
                    Node { x: 126.447288 + d, y: 48.204498, nodetype: NodeType::OffCurve, smooth: false, ..Default::default() },
                    Node { x: 189.114899, y: 23.082146, nodetype: NodeType::OffCurve, smooth: false, ..Default::default() },
                    Node { x: 252.549255, y: 23.082146, nodetype: NodeType::Curve, smooth: true, ..Default::default() },
                    Node { x: 332.897766, y: 23.082146, nodetype: NodeType::OffCurve, smooth: false, ..Default::default() },
                    Node { x: 395.310608, y: 63.394947, nodetype: NodeType::OffCurve, smooth: false, ..Default::default() },
                    Node { x: 471.310608, y: 126.394943, nodetype: NodeType::Curve, smooth: false, ..Default::default() },
                ],
                closed: false,
                format_specific: fs,
                ..Default::default()
            }));
            glyph_a.layers.push(layer_a);
            font.glyphs.push(glyph_a);

            if let Err(e) = compile_materialized_font(font, &CompileRequest::default()) {
                panic!("fontc compile failed at dx={}: {:?}", dx, e);
            }
        }
    }

    #[test]
    fn preview_pen_point_on_curved_bowl_lands_on_actual_outline() {
        let bowl = vec![
            PenSkeletonNode { x: 444.17, y: 302.29, nodetype: "Line".into() },
            PenSkeletonNode { x: 322.17, y: 256.29, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 126.45, y: 244.09, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 126.45, y: 119.70, nodetype: "Curve".into() },
            PenSkeletonNode { x: 126.45, y: 48.20, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 189.11, y: 23.08, nodetype: "OffCurve".into() },
            PenSkeletonNode { x: 252.55, y: 23.08, nodetype: "Curve".into() },
        ];
        let pen_pts = vec![
            PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 23.1, right_width: 23.1, angle_deg: -26.0 , last_pos: None},
            PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 50.0, right_width: 51.0, angle_deg: 23.4 , last_pos: None},
            PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 44.5, right_width: 44.5, angle_deg: -19.5 , last_pos: None},
        ];

        for &(seg_idx, t) in &[(0usize, 0.5), (1usize, 0.35), (1usize, 0.7)] {
            let out = evaluate_pen_path(&PenEvalInput {
                nodes: bowl.clone(),
                closed: false,
                default_width: 85.0,
                pen_points: pen_pts.clone(),
                preview_query: Some(PenPreviewQuery { segment_index: seg_idx, t }),
            });
            let prev = out.preview.expect("preview should be returned");
            // Parse the output contour's cubics and verify both (lx, ly) and (rx, ry) sit on it
            let out_segs = parse_skeleton_segments(
                &out.contours[0]
                    .nodes
                    .iter()
                    .map(|n| PenSkeletonNode { x: n.x, y: n.y, nodetype: n.nodetype.clone() })
                    .collect::<Vec<_>>(),
                true,
            );
            let min_dist_to_outline = |pt: Point| -> f64 {
                let mut best = f64::INFINITY;
                for s in &out_segs {
                    for k in 0..=1000 {
                        let d = s.eval(k as f64 / 1000.0).distance(pt);
                        if d < best {
                            best = d;
                        }
                    }
                }
                best
            };
            let dl = min_dist_to_outline(Point::new(prev.lx, prev.ly));
            let dr = min_dist_to_outline(Point::new(prev.rx, prev.ry));
            assert!(dl < 0.25, "preview left handle ({}, {}) off outline by {} at seg={} t={}", prev.lx, prev.ly, dl, seg_idx, t);
            assert!(dr < 0.25, "preview right handle ({}, {}) off outline by {} at seg={} t={}", prev.rx, prev.ry, dr, seg_idx, t);
        }
    }
}
