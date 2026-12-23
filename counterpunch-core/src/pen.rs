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
/// Keeps `1 / cos(angle)` well-behaved (max 2.0x at 60°) and avoids neighbor crossings.
pub const MAX_PEN_ANGLE_DEG: f64 = 60.0;
pub const MIN_PEN_TENSION: f64 = 0.2;
pub const MAX_PEN_TENSION: f64 = 2.5;

fn default_pen_tension() -> f64 {
    1.0
}

const LUT_STEPS: usize = 64;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PenSkeletonNode {
    pub x: f64,
    pub y: f64,
    pub nodetype: std::borrow::Cow<'static, str>,
    #[serde(default)]
    pub smooth: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PenPointInput {
    pub id: String,
    pub segment_index: usize,
    pub t: f64,
    pub left_width: f64,
    pub right_width: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_width_in: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub right_width_in: Option<f64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub corner_cut: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cut_depth: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cut_angle_deg: Option<f64>,
    #[serde(default)]
    pub angle_deg: f64,
    #[serde(default = "default_pen_tension")]
    pub tension_in: f64,
    #[serde(default = "default_pen_tension")]
    pub tension_out: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
    pub nodetype: std::borrow::Cow<'static, str>,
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
    pub left_width_in: f64,
    pub right_width_in: f64,
    pub is_corner: bool,
    pub corner_cut: bool,
    pub outer_is_left: bool,
    pub cut_depth: f64,
    pub cut_angle_deg: f64,
    pub cut_q1x: f64,
    pub cut_q1y: f64,
    pub cut_q2x: f64,
    pub cut_q2y: f64,
    pub bis_x: f64,
    pub bis_y: f64,
    pub angle_deg: f64,
    pub tension_in: f64,
    pub tension_out: f64,
    pub nx: f64,
    pub ny: f64,
    pub n_in_x: f64,
    pub n_in_y: f64,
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

/// CW-199: Sanitize non-finite floats (NaN/Inf) before clamping/arithmetic.
#[inline]
fn sanitize_finite(v: f64, fallback: f64) -> f64 {
    if v.is_finite() {
        v
    } else {
        fallback
    }
}

/// CW-199: Clamp pen tension safely (non-finite inputs fall back to `1.0`).
#[inline]
fn clamp_pen_tension(v: f64) -> f64 {
    if v.is_finite() {
        v.clamp(MIN_PEN_TENSION, MAX_PEN_TENSION)
    } else {
        1.0
    }
}

fn is_off_curve(nodetype: &str) -> bool {
    nodetype == "OffCurve" || nodetype == "o"
}

/// Parse Babelfont skeleton nodes into a list of `(PathSeg, end_node_is_smooth)` pairs.
fn parse_skeleton_segments_with_smooth(
    nodes: &[PenSkeletonNode],
    closed: bool,
) -> Vec<(PathSeg, bool)> {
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

    let num_on = on_curve_indices.len();
    let seg_count = if closed { num_on } else { num_on - 1 };
    let mut segs = Vec::with_capacity(seg_count);

    for k in 0..seg_count {
        let start_idx = on_curve_indices[k];
        let end_idx = on_curve_indices[(k + 1) % num_on];
        let p0 = Point::new(nodes[start_idx].x, nodes[start_idx].y);
        let p_end = Point::new(nodes[end_idx].x, nodes[end_idx].y);

        // CW-200: Track first/last off-curve on the stack (zero heap `Vec` per segment).
        let mut first_off: Option<Point> = None;
        let mut last_off: Option<Point> = None;
        let mut off_count: usize = 0;
        let mut cur = (start_idx + 1) % n;
        while cur != end_idx {
            if is_off_curve(&nodes[cur].nodetype) {
                let pt = Point::new(nodes[cur].x, nodes[cur].y);
                if first_off.is_none() {
                    first_off = Some(pt);
                }
                last_off = Some(pt);
                off_count += 1;
            }
            cur = (cur + 1) % n;
        }

        let seg = match off_count {
            0 => PathSeg::Line(Line::new(p0, p_end)),
            1 => PathSeg::Quad(QuadBez::new(p0, first_off.unwrap(), p_end)),
            _ => PathSeg::Cubic(CubicBez::new(p0, first_off.unwrap(), last_off.unwrap(), p_end)),
        };
        segs.push((seg, nodes[end_idx].smooth));
    }

    segs
}

/// Parse Babelfont skeleton nodes into a list of `PathSeg`s.
fn parse_skeleton_segments(nodes: &[PenSkeletonNode], closed: bool) -> Vec<PathSeg> {
    parse_skeleton_segments_with_smooth(nodes, closed)
        .into_iter()
        .map(|(s, _)| s)
        .collect()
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
        let tc = sanitize_finite(t, 0.0).clamp(0.0, 1.0);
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
            let mut s = seg_starts[p.segment_index] + luts[p.segment_index].s_of_t(p.t);
            // CW-168: On closed paths, normalize wrap-around arc-length positions onto [0, total_len)
            // and snap points within 1e-4 of `total_len` onto `0.0`.
            if closed && total_len > 1e-6 {
                s = s.rem_euclid(total_len);
                if (total_len - s).abs() < 1e-4 {
                    s = 0.0;
                }
            }
            let angle_rad = sanitize_finite(p.angle_deg, 0.0)
                .clamp(-MAX_PEN_ANGLE_DEG, MAX_PEN_ANGLE_DEG)
                .to_radians();
            let cos_a = angle_rad.cos().max(0.1);
            pts.push(SortedPenPoint {
                s,
                w_l_perp: sanitize_finite(p.left_width, 0.0).max(0.0) * cos_a,
                w_r_perp: sanitize_finite(p.right_width, 0.0).max(0.0) * cos_a,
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
        // CW-168: Check wrap-around collision between the tail and head on closed paths.
        if closed && total_len > 1e-6 && deduped.len() >= 2 {
            let wrap_gap = (total_len - deduped.last().unwrap().s) + deduped[0].s;
            if wrap_gap < 1e-4 {
                let tail = deduped.pop().unwrap();
                deduped[0] = tail;
            }
        }

        Self {
            points: deduped,
            total_len: sanitize_finite(total_len, 0.0).max(1e-6),
            closed,
            default_half: sanitize_finite(default_width, 0.0).max(0.0) * 0.5,
        }
    }

    fn single_point_sample(p: &SortedPenPoint) -> PenSample {
        let cos_a = p.angle_rad.cos().max(0.1);
        PenSample {
            left_width: p.w_l_perp / cos_a,
            right_width: p.w_r_perp / cos_a,
            angle_rad: p.angle_rad,
        }
    }

    fn bracket_interior(&self, s: f64) -> (&SortedPenPoint, &SortedPenPoint, f64) {
        let idx = self
            .points
            .partition_point(|p| p.s <= s)
            .saturating_sub(1)
            .min(self.points.len() - 2);
        let pa = &self.points[idx];
        let pb = &self.points[idx + 1];
        let span = (pb.s - pa.s).max(1e-6);
        (pa, pb, ((s - pa.s) / span).clamp(0.0, 1.0))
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
            return Self::single_point_sample(&self.points[0]);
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
                self.bracket_interior(s)
            }
        } else {
            let s = s_in.clamp(0.0, self.total_len);
            if s <= self.points[0].s {
                return Self::single_point_sample(&self.points[0]);
            }
            if s >= self.points[n - 1].s {
                return Self::single_point_sample(&self.points[n - 1]);
            }
            self.bracket_interior(s)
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

/// Pure axis-aligned rectangle copy/paste mapping from skeleton segment `sub` into `(q0, q3)`:
/// - Open terminal ends map handles purely by `(h.x * sx, h.y * sy)` so diagonal terminal handles
///   never poke outside the outline rectangle.
/// - Interior nodes keep the exact skeleton handle angle (projected from `(h.x * sx, h.y * sy)`),
///   so horizontal stays strictly horizontal and vertical stays strictly vertical.
fn offset_subsegment_pure_rect(
    sub: &PathSeg,
    q0: Point,
    q3: Point,
    start_is_open_term: bool,
    end_is_open_term: bool,
) -> CubicBez {
    let c = match sub {
        PathSeg::Line(_) => return line_cubic(q0, q3),
        PathSeg::Quad(q) => q.raise(),
        PathSeg::Cubic(c) => *c,
    };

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

    let t0 = seg_unit_tangent(sub, 0.0);
    let t1 = seg_unit_tangent(sub, 1.0);

    let map_handle = |hv: Vec2, dir: Vec2, is_open_term: bool| -> Vec2 {
        let mapped = Vec2::new(hv.x * sx, hv.y * sy);
        if is_open_term {
            mapped
        } else {
            dir * mapped.dot(dir).max(0.0)
        }
    };

    let p1 = q0 + map_handle(h0_vec, t0, start_is_open_term);
    let p2 = q3 + map_handle(h1_vec, -t1, end_is_open_term);
    CubicBez::new(q0, p1, p2, q3)
}

/// CW-205: Shared tangent-triangle convexity bound for cubic handle lengths.
fn tangent_triangle_max_handles(dq: Vec2, t0: Vec2, t1: Vec2, tri_cap: f64) -> (f64, f64) {
    let chord = dq.hypot();
    let det_tri = t0.x * t1.y - t0.y * t1.x;
    if det_tri.abs() > 1e-4 {
        let s_int = (dq.x * t1.y - dq.y * t1.x) / det_tri;
        let r_int = (t0.x * dq.y - t0.y * dq.x) / det_tri;
        if s_int > 4.0 && r_int > 4.0 {
            return (
                (tri_cap * s_int).min(chord * 1.15),
                (tri_cap * r_int).min(chord * 1.15),
            );
        }
    }
    (chord * 1.15, chord * 1.15)
}

/// Apply per-pen-point incoming/outgoing tension (`tension_out` at start, `tension_in` at end)
/// to an offset cubic:
/// - `tension > 1.0` makes the stroke fuller/thicker near that pen point (lengthens the
///   convex/outer handle and shortens the concave/inner handle, both working together).
/// - `tension < 1.0` makes the stroke leaner/thinner near that pen point.
/// - Strictly clamped inside the `0.90` tangent-triangle convexity bound so tension never
///   causes an inflection.
fn apply_tension_to_cubic(
    c: CubicBez,
    sub: &PathSeg,
    tension_out: f64,
    tension_in: f64,
    is_left: bool,
) -> CubicBez {
    let t_out = clamp_pen_tension(tension_out);
    let t_in = clamp_pen_tension(tension_in);
    if (t_out - 1.0).abs() < 1e-4 && (t_in - 1.0).abs() < 1e-4 {
        return c;
    }
    let h0_vec = c.p1 - c.p0;
    let h1_vec = c.p3 - c.p2;
    let len0_base = h0_vec.hypot();
    let len1_base = h1_vec.hypot();
    let has_h0 = len0_base >= 1e-5;
    let has_h1 = len1_base >= 1e-5;
    if !has_h0 && !has_h1 {
        return c;
    }

    // CW-197: Sample midpoint tangent `skel_tm` so 180° / >180° arches don't vanish
    // or flip convex/concave side.
    let skel_t0 = seg_unit_tangent(sub, 0.0);
    let skel_tm = seg_unit_tangent(sub, 0.5);
    let skel_t1 = seg_unit_tangent(sub, 1.0);
    let bend = skel_t0.cross(skel_tm) + skel_tm.cross(skel_t1);
    let is_convex_side = if bend < -1e-4 {
        is_left
    } else if bend > 1e-4 {
        !is_left
    } else {
        true
    };

    let scale_out = if is_convex_side { t_out } else { 1.0 / t_out };
    let scale_in = if is_convex_side { t_in } else { 1.0 / t_in };

    let dq = c.p3 - c.p0;
    let chord = dq.hypot();
    let (max_len0, max_len1) = if has_h0 && has_h1 {
        let t0 = h0_vec / len0_base;
        let t1 = h1_vec / len1_base;
        tangent_triangle_max_handles(dq, t0, t1, 0.90)
    } else {
        (chord * 1.15, chord * 1.15)
    };

    let p1 = if has_h0 {
        let t0 = h0_vec / len0_base;
        let min0 = len0_base.min(2.0);
        let len0 = (len0_base * scale_out).clamp(min0, max_len0.max(min0));
        c.p0 + t0 * len0
    } else {
        c.p1
    };
    let p2 = if has_h1 {
        let t1 = h1_vec / len1_base;
        let min1 = len1_base.min(2.0);
        let len1 = (len1_base * scale_in).clamp(min1, max_len1.max(min1));
        c.p3 - t1 * len1
    } else {
        c.p2
    };
    CubicBez::new(c.p0, p1, p2, c.p3)
}

#[derive(Debug, Clone, Copy)]
struct OutSeg {
    cubic: CubicBez,
    /// Strictly derived from the skeleton segment type (or end cap / corner join),
    /// NEVER from geometric flatness — guarantees identical node types across stations.
    is_line: bool,
}

impl OutSeg {
    fn line(a: Point, b: Point) -> Self {
        Self {
            cubic: line_cubic(a, b),
            is_line: true,
        }
    }

    fn reversed(self) -> Self {
        Self {
            cubic: reverse_cubic(self.cubic),
            is_line: self.is_line,
        }
    }
}

fn reverse_cubic(c: CubicBez) -> CubicBez {
    CubicBez::new(c.p3, c.p2, c.p1, c.p0)
}

fn reverse_out_segs(segs: Vec<OutSeg>) -> Vec<OutSeg> {
    segs.into_iter().rev().map(OutSeg::reversed).collect()
}

/// Exact signed area of a closed skeleton `PathSeg` chain (Green’s theorem).
/// Used to pick outer vs. inner contour order deterministically across stations
/// (even when a Hairline station has zero stroke width).
fn skeleton_signed_area(segs: &[PathSeg]) -> f64 {
    let mut area2 = 0.0;
    for s in segs {
        let c = match s {
            PathSeg::Line(l) => line_cubic(l.p0, l.p1),
            PathSeg::Quad(q) => q.raise(),
            PathSeg::Cubic(c) => *c,
        };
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

/// Deterministic fixed-topology join between consecutive offset segments:
/// - At a smooth skeleton node (`prev_end_smooth == true`), emits 0 extra segments
///   and snaps endpoints to their midpoint.
/// - At a corner skeleton node (`prev_end_smooth == false`), ALWAYS emits 1 bevel
///   `Line` segment (even when length is 0 in a Hairline station), guaranteeing
///   identical point counts across every variable-font station.
fn append_fixed_join(acc: &mut Vec<OutSeg>, mut seg_out: OutSeg, prev_end_smooth: bool) {
    if let Some(&prev) = acc.last() {
        if prev_end_smooth {
            let mid = prev.cubic.p3.midpoint(seg_out.cubic.p0);
            acc.last_mut().unwrap().cubic.p3 = mid;
            seg_out.cubic.p0 = mid;
        } else {
            acc.push(OutSeg::line(prev.cubic.p3, seg_out.cubic.p0));
        }
    }
    acc.push(seg_out);
}

/// Compute endpoint curvature magnitude `|kappa|` of a `PathSeg` at `t` (`0.0` or `1.0`).
fn seg_endpoint_curvature(seg: &PathSeg, t: f64) -> f64 {
    let c = match seg {
        PathSeg::Line(_) => return 0.0,
        PathSeg::Quad(q) => q.raise(),
        PathSeg::Cubic(c) => *c,
    };
    let d1 = c.deriv().eval(t).to_vec2();
    let d2 = c.deriv().deriv().eval(t).to_vec2();
    let sp = d1.hypot();
    if sp < 1e-6 {
        return 0.0;
    }
    ((d1.x * d2.y - d1.y * d2.x) / (sp * sp * sp)).abs()
}

/// Helper: absolute endpoint curvature of a `CubicBez` at `t` (`0.0` or `1.0`).
fn cubic_endpoint_curvature(c: &CubicBez, t: f64) -> f64 {
    let d1 = c.deriv().eval(t).to_vec2();
    let d2 = c.deriv().deriv().eval(t).to_vec2();
    let sp = d1.hypot();
    if sp < 1e-6 {
        return 0.0;
    }
    ((d1.x * d2.y - d1.y * d2.x) / (sp * sp * sp)).abs()
}

/// Panel A — Simultaneous Relative-$G^2$ Node Placement + Exact Skeleton Handle Ratios
/// + Far-Handle Tangent Re-Mapping:
///
/// At every smooth curved join (`!prev.is_line && !next.is_line`), places `new_q` at the
/// unique closed-form spot along the (axis-locked) join tangent where BOTH adjacent segments
/// keep their exact skeleton relative handle lengths (`alpha_in * w_in`, `alpha_out * w_out`,
/// preserving any explicit user tension/free-point scaling) AND satisfy `k_out / k_in = r_skel`.
/// Also scales each segment’s far handle along `tan` by `w_new / w_old` (leaving perpendicular
/// Handle-First + Residual Nudge Relative-$G^2$ smooth-join solver:
///
/// 1. Keeps every outline node `q` pinned at its tilted pen handle so calligraphic broad-nib
///    contrast (e.g. tilted `o`) is preserved 100% instead of sliding extremes back to center.
/// 2. Rebalances the two adjacent handle lengths `(h_in, h_out)` around their geometric mean
///    (preserving explicit user `tensionIn`/`tensionOut`) so `k_out / k_in = r_target`, scaling
///    both down proportionally if either exceeds `0.85 * w`.
/// 3. Only on extreme tight turns where scaling down pushes the opposite handle below `0.18 * w`,
///    gently nudges `q` along the tangent to absorb the residual (and scales open-terminal far
///    handles along `tan` to keep `d_in / d_out` invariant).
/// Zero extra nodes — 100% variable-font topology compatible.
fn solve_panel_a_relative_g2(
    segs: &mut [OutSeg],
    skel_segs: &[PathSeg],
    join_target_ratios: &[Option<f64>],
    _seg_t_out: &[f64],
    _seg_t_in: &[f64],
    _is_left: bool,
    closed: bool,
) {
    let m = segs.len();
    if m < 2 || skel_segs.len() != m {
        return;
    }
    let num_joins = if closed { m } else { m - 1 };
    let passes = if closed { 6 } else { 2 };
    for _pass in 0..passes {
        for j in 0..num_joins {
            let Some(r_target) = join_target_ratios.get(j).copied().flatten() else {
                continue;
            };
            if !r_target.is_finite() || r_target <= 1e-4 {
                continue;
            }
            let prev_idx = j;
            let next_idx = (j + 1) % m;
            if segs[prev_idx].is_line || segs[next_idx].is_line {
                continue;
            }
            let s_prev = &skel_segs[prev_idx];

            let prev = segs[prev_idx].cubic;
            let next = segs[next_idx].cubic;
            let q = next.p0;

            // Smooth axis-aligned tangent lock: full lock within 1.5° (0.026), smooth blend out to 3° (0.052)
            let raw_tan = seg_unit_tangent(s_prev, 1.0);
            let tan = if raw_tan.y.abs() < 0.052 {
                let axis = Vec2::new(if raw_tan.x >= 0.0 { 1.0 } else { -1.0 }, 0.0);
                let w = ((0.052 - raw_tan.y.abs()) / 0.026).clamp(0.0, 1.0);
                let b = raw_tan * (1.0 - w) + axis * w;
                let bl = b.hypot();
                if bl > 1e-6 { b / bl } else { axis }
            } else if raw_tan.x.abs() < 0.052 {
                let axis = Vec2::new(0.0, if raw_tan.y >= 0.0 { 1.0 } else { -1.0 });
                let w = ((0.052 - raw_tan.x.abs()) / 0.026).clamp(0.0, 1.0);
                let b = raw_tan * (1.0 - w) + axis * w;
                let bl = b.hypot();
                if bl > 1e-6 { b / bl } else { axis }
            } else {
                raw_tan
            };
            let normal = Vec2::new(-tan.y, tan.x);

            let w_in0 = (q - prev.p0).dot(tan);
            let w_out0 = (next.p3 - q).dot(tan);
            let w_tot = w_in0 + w_out0;
            if w_tot < 2.0 || w_in0 < 2.0 || w_out0 < 2.0 {
                continue;
            }

            let d_in_s = (prev.p1 - q).dot(normal);
            let d_out_s = (next.p2 - q).dot(normal);
            if d_in_s * d_out_s <= 0.0 {
                continue;
            }
            let d_in = d_in_s.abs();
            let d_out = d_out_s.abs();
            if d_in < 1e-4 || d_out < 1e-4 {
                continue;
            }

            // Smooth fade as either perpendicular height approaches 0 (prevents sudden bailout cliffs)
            let d_ratio = (d_in.min(d_out) / d_in.max(d_out).max(1e-4)).clamp(0.0, 1.0);
            let fade = (d_ratio / 0.05).clamp(0.0, 1.0);

            let h_in0 = (q - prev.p2).dot(tan).abs().max(2.0);
            let h_out0 = (next.p1 - q).dot(tan).abs().max(2.0);

            // Target handle length ratio R_h = h_in / h_out so k_out / k_in = r_target
            let r_h = (r_target * (d_in / d_out)).sqrt();
            if !r_h.is_finite() || r_h <= 1e-4 {
                continue;
            }

            let g = (h_in0 * h_out0).sqrt();
            let mut h_in = g * r_h.sqrt();
            let mut h_out = g / r_h.sqrt();

            let max_in = w_in0 * 0.85;
            let max_out = w_out0 * 0.85;
            let min_in = w_in0 * 0.18;
            let min_out = w_out0 * 0.18;

            // Scale both proportionally if either exceeds its box ceiling (preserves exact r_h and keeps q pinned)
            let mut s_down = 1.0_f64;
            if h_in > max_in {
                s_down = s_down.min(max_in / h_in);
            }
            if h_out > max_out {
                s_down = s_down.min(max_out / h_out);
            }
            h_in *= s_down;
            h_out *= s_down;

            let mut w_in_new = w_in0;
            let mut w_out_new = w_out0;
            let mut new_q = q;

            // Only if scaling down pushed the opposite side below min, gently nudge q for the residual
            if h_in < min_in || h_out < min_out {
                let alpha_in = (h_in / w_in0).clamp(0.18, 0.82);
                let alpha_out = (h_out / w_out0).clamp(0.18, 0.82);
                let rho = (alpha_in / alpha_out) * (d_out / (d_in * r_target)).sqrt();
                if rho.is_finite() && rho > 0.0 {
                    let w_in_target = (w_tot / (1.0 + rho)).clamp(w_tot * 0.12, w_tot * 0.88);
                    w_in_new = w_in0 + (w_in_target - w_in0) * 0.5 * fade;
                    w_out_new = w_tot - w_in_new;
                    new_q = q + tan * (w_in_new - w_in0);
                    let g2 = ((alpha_in * w_in_new).clamp(2.0, (w_in_new * 0.85).max(2.0))
                        * (alpha_out * w_out_new).clamp(2.0, (w_out_new * 0.85).max(2.0)))
                    .sqrt();
                    h_in = (g2 * r_h.sqrt()).clamp(2.0, (w_in_new * 0.88).max(2.0));
                    h_out = (g2 / r_h.sqrt()).clamp(2.0, (w_out_new * 0.88).max(2.0));
                }
            } else {
                h_in = h_in0 + (h_in - h_in0) * fade;
                h_out = h_out0 + (h_out - h_out0) * fade;
            }

            if (w_in_new - w_in0).abs() > 1e-4 {
                let scale_far = |p_far: Point, p_anchor: Point, w_old: f64, w_new: f64| -> Point {
                    if w_old < 1e-3 {
                        return p_far;
                    }
                    let v = p_far - p_anchor;
                    let vt = v.dot(tan);
                    let vn = v.dot(normal);
                    p_anchor + tan * (vt * (w_new / w_old)) + normal * vn
                };
                if !closed && prev_idx == 0 {
                    segs[prev_idx].cubic.p1 = scale_far(prev.p1, prev.p0, w_in0, w_in_new);
                }
                if !closed && next_idx + 1 == m {
                    segs[next_idx].cubic.p2 = scale_far(next.p2, next.p3, w_out0, w_out_new);
                }
            }

            segs[prev_idx].cubic.p3 = new_q;
            segs[prev_idx].cubic.p2 = new_q - tan * h_in;
            segs[next_idx].cubic.p0 = new_q;
            segs[next_idx].cubic.p1 = new_q + tan * h_out;
        }
    }
}

/// Panel 2 — Curvature-Aware Integer Rounding:
///
/// Rounds all outline coordinates to exact integers, and at every smooth axis-aligned join
/// enforces the exact shared integer X or Y across `(prev.p2, q, next.p1)` while selecting the
/// `floor`/`ceil` integer combination that minimizes `|(k_out / k_in) - r_skel| / r_skel`.
fn curvature_aware_round_out_segs(
    segs: &mut [OutSeg],
    skel_segs: &[PathSeg],
    join_target_ratios: &[Option<f64>],
    closed: bool,
) {
    let m = segs.len();
    if m == 0 {
        return;
    }
    let orig: Vec<CubicBez> = segs.iter().map(|s| s.cubic).collect();
    let round_pt = |p: Point| Point::new(p.x.round(), p.y.round());
    for s in segs.iter_mut() {
        s.cubic = CubicBez::new(
            round_pt(s.cubic.p0),
            round_pt(s.cubic.p1),
            round_pt(s.cubic.p2),
            round_pt(s.cubic.p3),
        );
    }

    if m < 2 || skel_segs.len() != m {
        return;
    }
    let num_joins = if closed { m } else { m - 1 };
    for j in 0..num_joins {
        let Some(r_target) = join_target_ratios.get(j).copied().flatten() else {
            continue;
        };
        if !r_target.is_finite() || r_target <= 1e-4 {
            continue;
        }
        let prev_idx = j;
        let next_idx = (j + 1) % m;
        if segs[prev_idx].is_line || segs[next_idx].is_line {
            continue;
        }

        let tan = seg_unit_tangent(&skel_segs[prev_idx], 1.0);
        let is_horiz = tan.y.abs() < 0.026;
        let is_vert = tan.x.abs() < 0.026;
        if !is_horiz && !is_vert {
            continue;
        }

        let q_f = orig[next_idx].p0;
        let p2_f = orig[prev_idx].p2;
        let p1_f = orig[next_idx].p1;

        let shared = if is_horiz {
            q_f.y.round()
        } else {
            q_f.x.round()
        };
        let q_cands = if is_horiz {
            [q_f.x.floor(), q_f.x.ceil()]
        } else {
            [q_f.y.floor(), q_f.y.ceil()]
        };
        let p2_cands = if is_horiz {
            [p2_f.x.floor(), p2_f.x.ceil()]
        } else {
            [p2_f.y.floor(), p2_f.y.ceil()]
        };
        let p1_cands = if is_horiz {
            [p1_f.x.floor(), p1_f.x.ceil()]
        } else {
            [p1_f.y.floor(), p1_f.y.ceil()]
        };

        let mut best: Option<(f64, Point, Point, Point)> = None;
        for qa in q_cands {
            for a2 in p2_cands {
                for a1 in p1_cands {
                    let (q_c, p2_c, p1_c) = if is_horiz {
                        (
                            Point::new(qa, shared),
                            Point::new(a2, shared),
                            Point::new(a1, shared),
                        )
                    } else {
                        (
                            Point::new(shared, qa),
                            Point::new(shared, a2),
                            Point::new(shared, a1),
                        )
                    };
                    let mut c_prev = segs[prev_idx].cubic;
                    c_prev.p2 = p2_c;
                    c_prev.p3 = q_c;
                    let mut c_next = segs[next_idx].cubic;
                    c_next.p0 = q_c;
                    c_next.p1 = p1_c;
                    let k_in = cubic_endpoint_curvature(&c_prev, 1.0);
                    let k_out = cubic_endpoint_curvature(&c_next, 0.0);
                    if k_in < 1e-9 {
                        continue;
                    }
                    let g2_err = ((k_out / k_in) - r_target).abs() / r_target;
                    let drift = q_c.distance(q_f)
                        + 0.5 * (p2_c.distance(p2_f) + p1_c.distance(p1_f));
                    let score = g2_err + drift * 0.005;
                    if best.is_none_or(|(bs, _, _, _)| score < bs) {
                        best = Some((score, q_c, p2_c, p1_c));
                    }
                }
            }
        }
        if let Some((_, q_c, p2_c, p1_c)) = best {
            segs[prev_idx].cubic.p3 = q_c;
            segs[prev_idx].cubic.p2 = p2_c;
            segs[next_idx].cubic.p0 = q_c;
            segs[next_idx].cubic.p1 = p1_c;
        }
    }
}

/// Convert a closed chain of fixed-topology `OutSeg`s into a Babelfont `PenOutputContour`.
/// Never drops zero-length segments and never converts `Curve` to `Line`, ensuring
/// 100% variable-font point and node-type compatibility across all stations.
fn out_segs_to_closed_contour(
    mut segs: Vec<OutSeg>,
    seam_is_smooth: bool,
) -> Option<PenOutputContour> {
    if segs.is_empty() {
        return None;
    }

    let first_start = segs[0].cubic.p0;
    let last_end = segs.last().unwrap().cubic.p3;
    if seam_is_smooth {
        let mid = last_end.midpoint(first_start);
        segs[0].cubic.p0 = mid;
        segs.last_mut().unwrap().cubic.p3 = mid;
    } else {
        segs.push(OutSeg::line(last_end, first_start));
    }

    let mut nodes: Vec<PenOutputNode> = Vec::with_capacity(segs.len() * 3);
    let m = segs.len();
    for i in 0..m {
        let s = &segs[i];
        let next = &segs[(i + 1) % m];
        let c = &s.cubic;
        if !s.is_line {
            nodes.push(PenOutputNode {
                x: c.p1.x,
                y: c.p1.y,
                nodetype: std::borrow::Cow::Borrowed("OffCurve"),
                smooth: None,
            });
            nodes.push(PenOutputNode {
                x: c.p2.x,
                y: c.p2.y,
                nodetype: std::borrow::Cow::Borrowed("OffCurve"),
                smooth: None,
            });
        }
        let in_dir = if s.is_line {
            c.p3 - c.p0
        } else {
            c.p3 - c.p2
        };
        let out_dir = if next.is_line {
            next.cubic.p3 - next.cubic.p0
        } else {
            next.cubic.p1 - next.cubic.p0
        };
        let is_smooth = !s.is_line && !next.is_line && {
            let il = in_dir.hypot();
            let ol = out_dir.hypot();
            if il > 1e-5 && ol > 1e-5 {
                let cos_a = (in_dir.x * out_dir.x + in_dir.y * out_dir.y) / (il * ol);
                cos_a > 0.996
            } else {
                false
            }
        };

        let nodetype = if s.is_line { "Line" } else { "Curve" };
        nodes.push(PenOutputNode {
            x: c.p3.x,
            y: c.p3.y,
            nodetype: std::borrow::Cow::Borrowed(nodetype),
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
    tension_in: f64,
    tension_out: f64,
    segs: &[PathSeg],
) -> Option<PenEvaluatedHandle> {
    let seg = segs.get(segment_index)?;
    let tc = sanitize_finite(t, 0.0).clamp(0.0, 1.0);
    let c = seg.eval(tc);
    let tan = seg_unit_tangent(seg, tc);
    let normal = Vec2::new(-tan.y, tan.x);
    let clamped_deg = sanitize_finite(angle_deg, 0.0).clamp(-MAX_PEN_ANGLE_DEG, MAX_PEN_ANGLE_DEG);
    let lw = sanitize_finite(left_width, 0.0).max(0.0);
    let rw = sanitize_finite(right_width, 0.0).max(0.0);
    let dir = rotate_vec(normal, clamped_deg.to_radians());
    let l = c + dir * lw;
    let r = c - dir * rw;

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
        left_width: lw,
        right_width: rw,
        left_width_in: lw,
        right_width_in: rw,
        is_corner: false,
        corner_cut: false,
        outer_is_left: false,
        cut_depth: 0.0,
        cut_angle_deg: 0.0,
        cut_q1x: c.x,
        cut_q1y: c.y,
        cut_q2x: c.x,
        cut_q2y: c.y,
        bis_x: normal.x,
        bis_y: normal.y,
        angle_deg: clamped_deg,
        tension_in: clamp_pen_tension(tension_in),
        tension_out: clamp_pen_tension(tension_out),
        nx: normal.x,
        ny: normal.y,
        n_in_x: normal.x,
        n_in_y: normal.y,
        tx: tan.x,
        ty: tan.y,
    })
}

const CORNER_MITER_LIMIT: f64 = 2.2;

#[derive(Debug, Clone, Copy)]
struct CornerMiterInfo {
    in_l: Point,
    out_l: Point,
    in_r: Point,
    out_r: Point,
    handle_l: Point,
    handle_r: Point,
    lw_in: f64,
    rw_in: f64,
    lw_out: f64,
    rw_out: f64,
    n_in: Vec2,
    n_out: Vec2,
    corner_cut: bool,
    outer_is_left: bool,
    cut_depth: f64,
    cut_angle_deg: f64,
    q1: Point,
    q2: Point,
    bis_out: Vec2,
}

fn line_intersect_pt(p1: Point, d1: Vec2, p2: Point, d2: Vec2) -> Point {
    let det = d1.x * d2.y - d1.y * d2.x;
    if det.abs() < 1e-6 {
        return p1.lerp(p2, 0.5);
    }
    let rhs = p2 - p1;
    let u = (rhs.x * d2.y - rhs.y * d2.x) / det;
    p1 + d1 * u
}

/// Intersect incoming edge `(c + n_in*side*w_in) + u*t_in` with outgoing edge
/// `(c + n_out*side*w_out) + v*t_out`, clamped smoothly along the miter ray at
/// `CORNER_MITER_LIMIT * max(w_in, w_out)` so acute tips (`A`, `M`, `N`, `V`, `W`, `Z`)
/// never shoot out or twist into bow-ties, with zero extra nodes (100% VF compatible).
fn compute_corner_miter_point(
    c: Point,
    t_in: Vec2,
    t_out: Vec2,
    w_in: f64,
    w_out: f64,
    side_sign: f64,
) -> Point {
    let n_in = Vec2::new(-t_in.y, t_in.x) * side_sign;
    let n_out = Vec2::new(-t_out.y, t_out.x) * side_sign;
    let p_in = c + n_in * w_in.max(0.0);
    let p_out = c + n_out * w_out.max(0.0);
    let det = t_in.x * t_out.y - t_in.y * t_out.x;
    if det.abs() < 1e-6 {
        return p_in.lerp(p_out, 0.5);
    }
    let rhs = p_out - p_in;
    let u = (rhs.x * t_out.y - rhs.y * t_out.x) / det;
    let mut m = p_in + t_in * u;
    let max_dist = CORNER_MITER_LIMIT * w_in.max(w_out).max(1.0);
    let dv = m - c;
    let dist = dv.hypot();
    if dist > max_dist {
        m = c + dv * (max_dist / dist);
    }
    m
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
    segs: &[OutSeg],
    expected_d: f64,
) -> Option<f64> {
    let mut best: Option<(f64, f64)> = None; // (|d - expected_d|, d)
    for seg in segs {
        if let Some(d) = ray_intersect_cubic_distance(origin, dir, &seg.cubic, 0.5) {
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
    let segs_with_smooth = parse_skeleton_segments_with_smooth(&input.nodes, input.closed);
    if segs_with_smooth.is_empty() {
        return PenEvalOutput {
            contours: Vec::new(),
            handles: Vec::new(),
            preview: None,
        };
    }
    let segs: Vec<PathSeg> = segs_with_smooth.iter().map(|(s, _)| *s).collect();
    let end_smooth: Vec<bool> = segs_with_smooth.iter().map(|(_, sm)| *sm).collect();

    let luts: Vec<SegLut> = segs.iter().map(SegLut::new).collect();
    let mut seg_starts = Vec::with_capacity(segs.len());
    let mut total_len = 0.0;
    for lut in &luts {
        seg_starts.push(total_len);
        total_len += lut.total_len;
    }

    // Pen points live strictly on skeleton nodes (`t <= 1e-4` or `t >= 1 - 1e-4`);
    // ignore any stray mid-segment points from earlier files.
    let node_pen_points: Vec<PenPointInput> = input
        .pen_points
        .iter()
        .filter(|p| {
            let tc = p.t.clamp(0.0, 1.0);
            tc <= 1e-4 || tc >= 1.0 - 1e-4
        })
        .cloned()
        .collect();

    let profile = PenProfile::new(
        &node_pen_points,
        &seg_starts,
        &luts,
        total_len,
        input.closed,
        input.default_width,
    );

    // Precompute Corner Miter intersections for every non-smooth, non-collinear interior join.
    // Join `j` connects `segs[j]` (end) -> `segs[(j + 1) % m]` (start).
    let m_segs = segs.len();
    let num_joins = if input.closed {
        m_segs
    } else {
        m_segs.saturating_sub(1)
    };
    let mut corner_miters: Vec<Option<CornerMiterInfo>> = vec![None; num_joins];
    for j in 0..num_joins {
        if end_smooth[j] {
            continue;
        }
        let next_idx = (j + 1) % m_segs;
        let t_in = seg_unit_tangent(&segs[j], 1.0);
        let t_out = seg_unit_tangent(&segs[next_idx], 0.0);
        let cross = (t_in.x * t_out.y - t_in.y * t_out.x).abs();
        if cross <= 0.14 {
            continue;
        }
        let c = segs[next_idx].start();
        let explicit = node_pen_points.iter().find(|p| {
            let tc = p.t.clamp(0.0, 1.0);
            (p.segment_index == next_idx && tc <= 1e-4)
                || (p.segment_index == j && tc >= 1.0 - 1e-4)
        });
        let (lw_out, rw_out, lw_in, rw_in, corner_cut, cut_depth_raw, cut_angle_opt) =
            if let Some(p) = explicit {
                // CW-278: Sanitize non-finite widths before corner miter math.
                let lo = sanitize_finite(p.left_width, 0.0).max(0.0);
                let ro = sanitize_finite(p.right_width, 0.0).max(0.0);
                let li = sanitize_finite(p.left_width_in.unwrap_or(lo), lo).max(0.0);
                let ri = sanitize_finite(p.right_width_in.unwrap_or(ro), ro).max(0.0);
                (lo, ro, li, ri, p.corner_cut, p.cut_depth.unwrap_or(0.0), p.cut_angle_deg)
            } else {
                let st = profile.eval_sample(seg_starts[next_idx]);
                (st.left_width, st.right_width, st.left_width, st.right_width, false, 0.0, None)
            };
        let n_in = Vec2::new(-t_in.y, t_in.x);
        let n_out = Vec2::new(-t_out.y, t_out.x);
        let m_l = compute_corner_miter_point(c, t_in, t_out, lw_in, lw_out, 1.0);
        let m_r = compute_corner_miter_point(c, t_in, t_out, rw_in, rw_out, -1.0);

        let det = t_in.x * t_out.y - t_in.y * t_out.x;
        let outer_is_left = det < 0.0;
        let outer_side = if outer_is_left { 1.0 } else { -1.0 };
        let (w_in_o, w_out_o) = if outer_is_left {
            (lw_in, lw_out)
        } else {
            (rw_in, rw_out)
        };
        // Unclamped miter point on the outer side for exact bisector direction & max cut depth
        let p_in_o = c + n_in * (outer_side * w_in_o);
        let p_out_o = c + n_out * (outer_side * w_out_o);
        let m_outer_unclamped = line_intersect_pt(p_in_o, t_in, p_out_o, t_out);
        let bis_raw = m_outer_unclamped - c;
        let miter_dist = bis_raw.hypot();
        let bis_out = if miter_dist > 1e-6 {
            bis_raw / miter_dist
        } else {
            n_out * outer_side
        };

        // Default world-space cut angle: 0° (horizontal) for up/down corners (V/W/A/M/N),
        // 90° (vertical) for left/right corners (Z).
        let default_world_angle = if bis_out.y.abs() >= bis_out.x.abs() {
            0.0
        } else {
            90.0
        };

        let (in_l, out_l, in_r, out_r, handle_l, handle_r, eff_depth, eff_angle, q1, q2, cut_axis_n) =
            if corner_cut {
                let w_max = w_in_o.max(w_out_o).max(1.0);
                // CW-275: Sanitize non-finite inputs and normalize angle into (-90, 90] in O(1).
                let raw_ang = sanitize_finite(
                    cut_angle_opt.unwrap_or(default_world_angle),
                    default_world_angle,
                );
                let mut ang = (raw_ang + 90.0).rem_euclid(180.0) - 90.0;
                if ang <= -90.0 {
                    ang = 90.0;
                }
                let rad = ang.to_radians();
                let cut_dir = Vec2::new(rad.cos(), rad.sin());
                let raw_n = Vec2::new(-cut_dir.y, cut_dir.x);
                let cut_n = if raw_n.dot(bis_out) >= 0.0 {
                    raw_n
                } else {
                    -raw_n
                };
                let max_depth = (m_outer_unclamped - c).dot(cut_n).max(0.0);
                let depth = sanitize_finite(cut_depth_raw, 0.0).clamp(-0.5 * w_max, max_depth);
                let cut_center = c + cut_n * depth;
                let mut q1 = line_intersect_pt(p_in_o, t_in, cut_center, cut_dir);
                let mut q2 = line_intersect_pt(p_out_o, t_out, cut_center, cut_dir);
                // Guard against pathological cut angles flipping Q1/Q2 past the miter spike
                let max_span = 3.0 * w_max;
                if (q1 - cut_center).hypot() > max_span || (q2 - cut_center).hypot() > max_span {
                    q1 = m_outer_unclamped;
                    q2 = m_outer_unclamped;
                }
                let mid = q1.midpoint(q2);
                if outer_is_left {
                    (q1, q2, m_r, m_r, mid, m_r, depth, ang, q1, q2, cut_n)
                } else {
                    (m_l, m_l, q1, q2, m_l, mid, depth, ang, q1, q2, cut_n)
                }
            } else {
                (m_l, m_l, m_r, m_r, m_l, m_r, 0.0, default_world_angle, m_outer_unclamped, m_outer_unclamped, bis_out)
            };

        corner_miters[j] = Some(CornerMiterInfo {
            in_l,
            out_l,
            in_r,
            out_r,
            handle_l,
            handle_r,
            lw_in,
            rw_in,
            lw_out,
            rw_out,
            n_in,
            n_out,
            corner_cut,
            outer_is_left,
            cut_depth: eff_depth,
            cut_angle_deg: eff_angle,
            q1,
            q2,
            bis_out: cut_axis_n,
        });
    }

    let join_for_node = |seg_idx: usize, tc: f64| -> Option<usize> {
        if tc <= 1e-4 {
            if seg_idx > 0 {
                Some(seg_idx - 1)
            } else if input.closed && num_joins > 0 {
                Some(num_joins - 1)
            } else {
                None
            }
        } else if tc >= 1.0 - 1e-4 {
            if seg_idx < num_joins {
                Some(seg_idx)
            } else {
                None
            }
        } else {
            None
        }
    };

    let mut handles = Vec::with_capacity(node_pen_points.len());
    for p in &node_pen_points {
        if let Some(mut h) = evaluate_handle_at(
            p.id.clone(),
            p.segment_index,
            p.t,
            p.left_width,
            p.right_width,
            p.angle_deg,
            p.tension_in,
            p.tension_out,
            &segs,
        ) {
            if let Some(j) = join_for_node(p.segment_index, p.t.clamp(0.0, 1.0)) {
                if let Some(cm) = corner_miters[j] {
                    h.is_corner = true;
                    h.corner_cut = cm.corner_cut;
                    h.outer_is_left = cm.outer_is_left;
                    h.cut_depth = cm.cut_depth;
                    h.cut_angle_deg = cm.cut_angle_deg;
                    h.cut_q1x = cm.q1.x;
                    h.cut_q1y = cm.q1.y;
                    h.cut_q2x = cm.q2.x;
                    h.cut_q2y = cm.q2.y;
                    h.bis_x = cm.bis_out.x;
                    h.bis_y = cm.bis_out.y;
                    h.lx = cm.handle_l.x;
                    h.ly = cm.handle_l.y;
                    h.rx = cm.handle_r.x;
                    h.ry = cm.handle_r.y;
                    h.left_width = cm.lw_out;
                    h.right_width = cm.rw_out;
                    h.left_width_in = cm.lw_in;
                    h.right_width_in = cm.rw_in;
                    h.nx = cm.n_out.x;
                    h.ny = cm.n_out.y;
                    h.n_in_x = cm.n_in.x;
                    h.n_in_y = cm.n_in.y;
                }
            }
            handles.push(h);
        }
    }

    // Resolve per-segment start (`tension_out`) and end (`tension_in`) tensions from node pen points.
    let mut seg_tension_out: Vec<f64> = vec![1.0; segs.len()];
    let mut seg_tension_in: Vec<f64> = vec![1.0; segs.len()];
    for p in &node_pen_points {
        if p.segment_index >= segs.len() {
            continue;
        }
        let tc = sanitize_finite(p.t, 0.0).clamp(0.0, 1.0);
        let t_in = clamp_pen_tension(p.tension_in);
        let t_out = clamp_pen_tension(p.tension_out);
        if tc <= 1e-4 {
            seg_tension_out[p.segment_index] = t_out;
            if p.segment_index > 0 {
                seg_tension_in[p.segment_index - 1] = t_in;
            } else if input.closed && !segs.is_empty() {
                seg_tension_in[segs.len() - 1] = t_in;
            }
        } else if tc >= 1.0 - 1e-4 {
            seg_tension_in[p.segment_index] = t_in;
            if p.segment_index + 1 < segs.len() {
                seg_tension_out[p.segment_index + 1] = t_out;
            } else if input.closed && !segs.is_empty() {
                seg_tension_out[0] = t_out;
            }
        }
    }

    let mut left_segs: Vec<OutSeg> = Vec::with_capacity(segs.len());
    let mut right_segs: Vec<OutSeg> = Vec::with_capacity(segs.len());
    let mut skel_sub_segs: Vec<PathSeg> = Vec::with_capacity(segs.len());
    let mut sub_t_out: Vec<f64> = Vec::with_capacity(segs.len());
    let mut sub_t_in: Vec<f64> = Vec::with_capacity(segs.len());
    let mut join_is_smooth_flags: Vec<bool> = Vec::with_capacity(segs.len());
    let mut preview_seg_slot: Option<(usize, f64)> = None;

    for (seg_idx, seg) in segs.iter().enumerate() {
        let is_line = matches!(seg, PathSeg::Line(_));
        let s0 = seg_starts[seg_idx];
        let s1 = seg_starts[seg_idx] + luts[seg_idx].total_len;
        let st0 = profile.eval_sample(s0);
        let st1 = profile.eval_sample(s1);

        let tan0 = seg_unit_tangent(seg, 0.0);
        let tan1 = seg_unit_tangent(seg, 1.0);
        let n0 = Vec2::new(-tan0.y, tan0.x);
        let n1 = Vec2::new(-tan1.y, tan1.x);
        let d0 = rotate_vec(n0, st0.angle_rad);
        let d1 = rotate_vec(n1, st1.angle_rad);

        let p0 = seg.start();
        let p3 = seg.end();
        let start_miter = join_for_node(seg_idx, 0.0).and_then(|j| corner_miters[j]);
        let end_miter = join_for_node(seg_idx, 1.0).and_then(|j| corner_miters[j]);
        let (l0, r0) = if let Some(cm) = start_miter {
            (cm.out_l, cm.out_r)
        } else {
            (p0 + d0 * st0.left_width, p0 - d0 * st0.right_width)
        };
        let (l3, r3) = if let Some(cm) = end_miter {
            (cm.in_l, cm.in_r)
        } else {
            (p3 + d1 * st1.left_width, p3 - d1 * st1.right_width)
        };

        // Pure rectangle copy/paste mapping: open terminal ends map freely into `(q0, q3)`
        // via `(hx*sx, hy*sy)`; interior nodes stay strictly locked to skeleton angles.
        let is_open_start = !input.closed && seg_idx == 0 && !is_line;
        let is_open_end = !input.closed && seg_idx + 1 == segs.len() && !is_line;
        let lc_raw = offset_subsegment_pure_rect(seg, l0, l3, is_open_start, is_open_end);
        let rc_raw = offset_subsegment_pure_rect(seg, r0, r3, is_open_start, is_open_end);
        let (lc, rc) = if is_line {
            (lc_raw, rc_raw)
        } else {
            (
                apply_tension_to_cubic(
                    lc_raw,
                    seg,
                    seg_tension_out[seg_idx],
                    seg_tension_in[seg_idx],
                    true,
                ),
                apply_tension_to_cubic(
                    rc_raw,
                    seg,
                    seg_tension_out[seg_idx],
                    seg_tension_in[seg_idx],
                    false,
                ),
            )
        };

        let prev_end_smooth = if seg_idx > 0 {
            end_smooth[seg_idx - 1]
        } else {
            true
        };

        if let Some(q) = &input.preview_query {
            if q.segment_index == seg_idx && preview_seg_slot.is_none() {
                let join_extra = if !left_segs.is_empty() && seg_idx > 0 && !prev_end_smooth {
                    1
                } else {
                    0
                };
                preview_seg_slot = Some((
                    left_segs.len() + join_extra,
                    sanitize_finite(q.t, 0.0).clamp(0.0, 1.0),
                ));
            }
        }

        if !left_segs.is_empty() {
            if prev_end_smooth {
                join_is_smooth_flags.push(true);
            } else {
                // Corner bevel line adds one extra OutSeg between previous and next
                join_is_smooth_flags.push(false);
                join_is_smooth_flags.push(false);
                skel_sub_segs.push(PathSeg::Line(Line::new(Point::ZERO, Point::ZERO)));
                sub_t_out.push(1.0);
                sub_t_in.push(1.0);
            }
        }

        skel_sub_segs.push(*seg);
        sub_t_out.push(seg_tension_out[seg_idx]);
        sub_t_in.push(seg_tension_in[seg_idx]);

        append_fixed_join(&mut left_segs, OutSeg { cubic: lc, is_line }, prev_end_smooth);
        append_fixed_join(&mut right_segs, OutSeg { cubic: rc, is_line }, prev_end_smooth);
    }

    // Panel A (Simultaneous G2 Node Placement + Exact Skeleton Handle Ratios + Far-Handle
    // Re-Mapping) followed by Panel 2 (Curvature-Aware Integer Rounding).
    if left_segs.len() >= 2 && left_segs.len() == skel_sub_segs.len() {
        let seam_smooth = input.closed && *end_smooth.last().unwrap_or(&true);
        if input.closed {
            join_is_smooth_flags.push(seam_smooth);
        }
        let m = skel_sub_segs.len();
        let num_joins = if input.closed { m } else { m - 1 };
        let mut target_ratios: Vec<Option<f64>> = Vec::with_capacity(num_joins);
        for j in 0..num_joins {
            let is_sm = join_is_smooth_flags.get(j).copied().unwrap_or(false);
            if !is_sm {
                target_ratios.push(None);
                continue;
            }
            let s_prev = &skel_sub_segs[j];
            let s_next = &skel_sub_segs[(j + 1) % m];
            let k_in = seg_endpoint_curvature(s_prev, 1.0);
            let k_out = seg_endpoint_curvature(s_next, 0.0);
            if k_in > 1e-6 && k_out > 1e-6 {
                target_ratios.push(Some(k_out / k_in));
            } else {
                target_ratios.push(None);
            }
        }
        solve_panel_a_relative_g2(
            &mut left_segs,
            &skel_sub_segs,
            &target_ratios,
            &sub_t_out,
            &sub_t_in,
            true,
            input.closed,
        );
        solve_panel_a_relative_g2(
            &mut right_segs,
            &skel_sub_segs,
            &target_ratios,
            &sub_t_out,
            &sub_t_in,
            false,
            input.closed,
        );
        curvature_aware_round_out_segs(
            &mut left_segs,
            &skel_sub_segs,
            &target_ratios,
            input.closed,
        );
        curvature_aware_round_out_segs(
            &mut right_segs,
            &skel_sub_segs,
            &target_ratios,
            input.closed,
        );
    } else {
        // Single-segment paths still round cleanly to integer coordinates
        curvature_aware_round_out_segs(&mut left_segs, &skel_sub_segs, &[], input.closed);
        curvature_aware_round_out_segs(&mut right_segs, &skel_sub_segs, &[], input.closed);
    }

    // Fit preview pen point directly to the actual rendered left/right offset outlines
    // along the interpolated pen ray so freely added pen points stay locked to the outline.
    let preview = input.preview_query.as_ref().and_then(|q| {
        if q.segment_index >= segs.len() {
            return None;
        }
        let tc = sanitize_finite(q.t, 0.0).clamp(0.0, 1.0);
        let s = seg_starts[q.segment_index] + luts[q.segment_index].s_of_t(tc);
        let prof = profile.eval_sample(s);
        let seg = &segs[q.segment_index];
        let origin = seg.eval(tc);
        let tan = seg_unit_tangent(seg, tc);
        let normal = Vec2::new(-tan.y, tan.x);
        let dir = rotate_vec(normal, prof.angle_rad);

        let fit_side_width = |ray_dir: Vec2, side_segs: &[OutSeg], fallback: f64| -> f64 {
            preview_seg_slot
                .and_then(|(slot, u_guess)| {
                    side_segs
                        .get(slot)
                        .and_then(|s| ray_intersect_cubic_distance(origin, ray_dir, &s.cubic, u_guess))
                })
                .or_else(|| ray_intersect_chain_distance(origin, ray_dir, side_segs, fallback))
                .unwrap_or(fallback)
        };
        let left_width = fit_side_width(dir, &left_segs, prof.left_width);
        let right_width = fit_side_width(-dir, &right_segs, prof.right_width);

        evaluate_handle_at(
            "__preview__".to_string(),
            q.segment_index,
            tc,
            left_width,
            right_width,
            prof.angle_rad.to_degrees(),
            1.0,
            1.0,
            &segs,
        )
    });

    let mut contours = Vec::new();
    if input.closed {
        let seam_smooth = *end_smooth.last().unwrap_or(&true);
        // Determine outer vs. inner deterministically from skeleton winding (never from
        // offset area, which could tie at zero width in a Hairline station).
        let skel_ccw = skeleton_signed_area(&segs) >= 0.0;
        let (outer, inner) = if skel_ccw {
            (right_segs, reverse_out_segs(left_segs))
        } else {
            (reverse_out_segs(left_segs), right_segs)
        };
        if let Some(c_outer) = out_segs_to_closed_contour(outer, seam_smooth) {
            contours.push(c_outer);
        }
        if let Some(c_inner) = out_segs_to_closed_contour(inner, seam_smooth) {
            contours.push(c_inner);
        }
    } else if !left_segs.is_empty() && !right_segs.is_empty() {
        let mut combined = Vec::with_capacity(left_segs.len() + right_segs.len() + 2);
        let r_end = right_segs.last().unwrap().cubic.p3;
        let l_end = left_segs.last().unwrap().cubic.p3;
        let l_start = left_segs[0].cubic.p0;
        let r_start = right_segs[0].cubic.p0;

        // Right side forward -> end cap -> left side reversed -> start cap is always CCW
        // and always emits both caps unconditionally for fixed variable-font topology.
        combined.extend(right_segs);
        combined.push(OutSeg::line(r_end, l_end));
        combined.extend(reverse_out_segs(left_segs));
        combined.push(OutSeg::line(l_start, r_start));
        // Seam is already closed explicitly by the start cap (`l_start -> r_start`).
        if let Some(c) = out_segs_to_closed_contour(combined, true) {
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

    // CW-226: Mirror `pen-engine.ts::remapPenPointsToSkeleton` — snap remapped
    // pen points to skeleton nodes (`t == 0.0` for each segment, plus `(segs.len()-1, 1.0)`
    // for open paths) and deduplicate by node index so `evaluate_pen_path` never drops them.
    let mut node_candidates: Vec<(usize, f64, Point)> = Vec::with_capacity(segs.len() + 1);
    for (si, seg) in segs.iter().enumerate() {
        node_candidates.push((si, 0.0, seg.eval(0.0)));
    }
    if !closed {
        let last_idx = segs.len() - 1;
        node_candidates.push((last_idx, 1.0, segs[last_idx].eval(1.0)));
    }

    // Snap each stored pen point to its nearest skeleton node, then keep the
    // closest pen point per node (order-independent deduplication, CW-226).
    let mut snapped: Vec<(usize, usize, f64)> = Vec::with_capacity(stored.pen_points.len());
    for (pi, p) in stored.pen_points.iter().enumerate() {
        if let Some([lx, ly]) = p.last_pos {
            let target = Point::new(lx, ly);
            let mut best_ni = 0usize;
            let mut best_dist_sq = f64::INFINITY;
            for (ni, &(_, _, pt)) in node_candidates.iter().enumerate() {
                let dx = pt.x - target.x;
                let dy = pt.y - target.y;
                let d2 = dx * dx + dy * dy;
                if d2 < best_dist_sq {
                    best_dist_sq = d2;
                    best_ni = ni;
                }
            }
            snapped.push((pi, best_ni, best_dist_sq));
        } else {
            let clamped_seg = p.segment_index.min(segs.len() - 1);
            let snap_end = p.t >= 0.5 && !closed && clamped_seg == segs.len() - 1;
            let node_idx = if snap_end { segs.len() } else { clamped_seg };
            snapped.push((pi, node_idx, 0.0));
        }
    }
    snapped.sort_by(|a, b| a.2.total_cmp(&b.2).then_with(|| a.0.cmp(&b.0)));

    let mut assigned: Vec<Option<PenPointInput>> = vec![None; node_candidates.len()];
    for (pi, ni, _) in snapped {
        if assigned[ni].is_some() {
            continue;
        }
        let (seg_idx, t, _) = node_candidates[ni];
        let mut p = stored.pen_points[pi].clone();
        p.segment_index = seg_idx;
        p.t = t;
        assigned[ni] = Some(p);
    }
    let remapped: Vec<PenPointInput> = assigned.into_iter().flatten().collect();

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
    StoredPathPenData::deserialize(raw).ok()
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
            nodetype: std::borrow::Cow::Borrowed(babelfont_nodetype_str(n.nodetype)),
            smooth: n.smooth,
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
    let stored = StoredPathPenData::deserialize(raw).ok()?;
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
        let nodetype = match n.get("nodetype").and_then(serde_json::Value::as_str) {
            Some("Move") => std::borrow::Cow::Borrowed("Move"),
            Some("Line") | None => std::borrow::Cow::Borrowed("Line"),
            Some("Curve") => std::borrow::Cow::Borrowed("Curve"),
            Some("QCurve") => std::borrow::Cow::Borrowed("QCurve"),
            Some("OffCurve") => std::borrow::Cow::Borrowed("OffCurve"),
            Some(other) => std::borrow::Cow::Owned(other.to_string()),
        };
        let smooth = n.get("smooth").and_then(serde_json::Value::as_bool).unwrap_or(false);
        nodes.push(PenSkeletonNode { x, y, nodetype, smooth });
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

/// Remap existing pen points onto a mutated skeleton path using global closest-pair
/// 1:1 matching and linearly interpolating widths/angles for any unmatched slot.
pub fn remap_pen_points_to_skeleton(
    pen_points: &[PenPointInput],
    nodes: &[PenSkeletonNode],
    closed: bool,
    default_width: f64,
) -> Vec<PenPointInput> {
    let segs = parse_skeleton_segments(nodes, closed);
    if segs.is_empty() {
        return Vec::new();
    }
    struct Slot {
        segment_index: usize,
        t: f64,
        x: f64,
        y: f64,
    }
    let mut slots: Vec<Slot> = Vec::with_capacity(segs.len() + 1);
    for (i, seg) in segs.iter().enumerate() {
        let p0 = seg.eval(0.0);
        slots.push(Slot {
            segment_index: i,
            t: 0.0,
            x: p0.x,
            y: p0.y,
        });
    }
    if !closed {
        let last_idx = segs.len() - 1;
        let p1 = segs[last_idx].eval(1.0);
        slots.push(Slot {
            segment_index: last_idx,
            t: 1.0,
            x: p1.x,
            y: p1.y,
        });
    }
    if slots.is_empty() {
        return Vec::new();
    }

    let mut candidates: Vec<(usize, usize, f64)> =
        Vec::with_capacity(pen_points.len() * slots.len());
    for (pi, p) in pen_points.iter().enumerate() {
        let (ref_x, ref_y) = if let Some(lp) = p.last_pos {
            (lp[0], lp[1])
        } else {
            let clamped_seg = p.segment_index.min(segs.len() - 1);
            let clamped_t = if p.t >= 0.5 && !closed && clamped_seg == segs.len() - 1 {
                1.0
            } else {
                0.0
            };
            let pt = segs[clamped_seg].eval(clamped_t);
            (pt.x, pt.y)
        };
        for (si, slot) in slots.iter().enumerate() {
            let dx = slot.x - ref_x;
            let dy = slot.y - ref_y;
            candidates.push((pi, si, dx * dx + dy * dy));
        }
    }
    candidates.sort_by(|a, b| a.2.total_cmp(&b.2));

    let mut assigned: Vec<Option<PenPointInput>> = vec![None; slots.len()];
    let mut used_pen = vec![false; pen_points.len()];
    for (pi, si, _) in candidates {
        if used_pen[pi] || assigned[si].is_some() {
            continue;
        }
        used_pen[pi] = true;
        let slot = &slots[si];
        let mut cloned = pen_points[pi].clone();
        cloned.segment_index = slot.segment_index;
        cloned.t = slot.t;
        cloned.last_pos = Some([slot.x, slot.y]);
        assigned[si] = Some(cloned);
    }

    let half_default = (default_width.max(1.0) * 0.5).max(1.0);
    let n = slots.len();
    let mut out = Vec::with_capacity(n);
    for si in 0..n {
        if let Some(existing) = assigned[si].clone() {
            out.push(existing);
            continue;
        }
        // Find nearest assigned neighbors before and after `si` for interpolation.
        let mut prev_idx: Option<(usize, usize)> = None;
        let mut next_idx: Option<(usize, usize)> = None;
        for step in 1..n {
            if prev_idx.is_none() {
                let candidate = if si >= step {
                    Some(si - step)
                } else if closed {
                    Some(n + si - step)
                } else {
                    None
                };
                if let Some(ci) = candidate {
                    if assigned[ci].is_some() {
                        prev_idx = Some((ci, step));
                    }
                }
            }
            if next_idx.is_none() {
                let candidate = if si + step < n {
                    Some(si + step)
                } else if closed {
                    Some((si + step) % n)
                } else {
                    None
                };
                if let Some(ci) = candidate {
                    if assigned[ci].is_some() {
                        next_idx = Some((ci, step));
                    }
                }
            }
            if prev_idx.is_some() && next_idx.is_some() {
                break;
            }
        }
        let (lw, rw, angle) = match (prev_idx, next_idx) {
            (Some((pi, d_prev)), Some((ni, d_next))) => {
                let a = assigned[pi].as_ref().unwrap();
                let b = assigned[ni].as_ref().unwrap();
                let frac = d_prev as f64 / (d_prev + d_next) as f64;
                (
                    a.left_width + (b.left_width - a.left_width) * frac,
                    a.right_width + (b.right_width - a.right_width) * frac,
                    a.angle_deg + (b.angle_deg - a.angle_deg) * frac,
                )
            }
            (Some((pi, _)), None) => {
                let a = assigned[pi].as_ref().unwrap();
                (a.left_width, a.right_width, a.angle_deg)
            }
            (None, Some((ni, _))) => {
                let b = assigned[ni].as_ref().unwrap();
                (b.left_width, b.right_width, b.angle_deg)
            }
            (None, None) => (half_default, half_default, 0.0),
        };
        let slot = &slots[si];
        out.push(PenPointInput {
            id: crate::handles::generate_stable_id(),
            segment_index: slot.segment_index,
            t: slot.t,
            left_width: lw,
            right_width: rw,
            left_width_in: None,
            right_width_in: None,
            corner_cut: false,
            cut_depth: None,
            cut_angle_deg: None,
            angle_deg: angle,
            tension_in: 1.0,
            tension_out: 1.0,
            last_pos: Some([slot.x, slot.y]),
        });
    }
    out
}

/// JSON entry point for WASM / JS callers of `remap_pen_points_to_skeleton`.
pub fn remap_pen_points_to_skeleton_json(
    pen_points_json: &str,
    nodes_json: &str,
    closed: bool,
    default_width: f64,
) -> Result<String, String> {
    let pen_points: Vec<PenPointInput> = serde_json::from_str(pen_points_json)
        .map_err(|e| format!("Invalid pen points JSON: {e}"))?;
    let nodes: Vec<PenSkeletonNode> =
        serde_json::from_str(nodes_json).map_err(|e| format!("Invalid skeleton nodes JSON: {e}"))?;
    let remapped = remap_pen_points_to_skeleton(&pen_points, &nodes, closed, default_width);
    serde_json::to_string(&remapped).map_err(|e| format!("Failed to serialize pen points: {e}"))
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
                smooth: false,
            },
            PenSkeletonNode {
                x: 0.0,
                y: 500.0,
                nodetype: "Line".into(),
                smooth: false,
            },
        ]
    }

    fn circle_skeleton() -> Vec<PenSkeletonNode> {
        let k = 110.0;
        let r = 200.0;
        vec![
            PenSkeletonNode { x: 250.0, y: 250.0 - r, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 250.0 + k, y: 250.0 - r, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 250.0 + r, y: 250.0 - k, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 250.0 + r, y: 250.0, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 250.0 + r, y: 250.0 + k, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 250.0 + k, y: 250.0 + r, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 250.0, y: 250.0 + r, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 250.0 - k, y: 250.0 + r, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 250.0 - r, y: 250.0 + k, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 250.0 - r, y: 250.0, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 250.0 - r, y: 250.0 - k, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 250.0 - k, y: 250.0 - r, nodetype: "OffCurve".into(), smooth: false },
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
                    right_width: 40.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None,
                    angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None,
                },
                PenPointInput {
                    id: "p1".into(),
                    segment_index: 0,
                    t: 1.0,
                    left_width: 40.0,
                    right_width: 40.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None,
                    angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None,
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
                    matches!(nd.nodetype.as_ref(), "Move" | "Line" | "Curve" | "QCurve" | "OffCurve"),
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
            PenSkeletonNode { x: 0.0, y: 0.0, nodetype: "Move".into(), smooth: false },
            PenSkeletonNode { x: 0.0, y: k, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: r - k, y: r, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: r, y: r, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: r + k, y: r, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 2.0 * r, y: k, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 2.0 * r, y: 0.0, nodetype: "Curve".into(), smooth: true },
        ];
        let out = evaluate_pen_path(&PenEvalInput {
            nodes: arch,
            closed: false,
            default_width: 80.0,
            pen_points: vec![
                PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 20.0, right_width: 20.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
                PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 50.0, right_width: 50.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: -35.0 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
                PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 30.0, right_width: 30.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 15.0 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
            ],
            preview_query: None,
        });
        assert_eq!(out.contours.len(), 1);
        let h1 = &out.handles[1];
        // Under Column B (Relative-G2 node slide), the smooth 12 o'clock node slides
        // horizontally along its tangent line, preserving the exact optical Y extremum
        // (`y == h1.ly` / `y == h1.ry`) and G1 smoothness.
        let hits_l_tangent = out.contours[0]
            .nodes
            .iter()
            .any(|n| n.nodetype == "Curve" && n.smooth == Some(true) && (n.y - h1.ly.round()).abs() < 1e-2);
        let hits_r_tangent = out.contours[0]
            .nodes
            .iter()
            .any(|n| n.nodetype == "Curve" && n.smooth == Some(true) && (n.y - h1.ry.round()).abs() < 1e-2);
        assert!(hits_l_tangent, "outer contour must stay smooth on tilted left tangent line");
        assert!(hits_r_tangent, "inner contour must stay smooth on tilted right tangent line");
    }

    #[test]
    fn tight_inner_curve_clamps_handles_without_loops_or_runaway() {
        // Sharp U-turn where inner radius (~25) is much smaller than offset width (80)
        let u_turn = vec![
            PenSkeletonNode { x: 0.0, y: 0.0, nodetype: "Move".into(), smooth: false },
            PenSkeletonNode { x: 0.0, y: 300.0, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 60.0, y: 300.0, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 60.0, y: 0.0, nodetype: "Curve".into(), smooth: true },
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
                right_width: 40.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None,
                angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None,
            },
            PenPointInput {
                id: "p1".into(),
                segment_index: 0,
                t: 1.0,
                left_width: 40.0 / 30.0_f64.to_radians().cos(),
                right_width: 40.0 / 30.0_f64.to_radians().cos(),
                left_width_in: None,
                right_width_in: None,
                corner_cut: false,
                cut_depth: None,
                cut_angle_deg: None,
                angle_deg: 30.0, tension_in: 1.0, tension_out: 1.0, last_pos: None,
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
                PenSkeletonNode { x: 444.17, y: 302.29, nodetype: "Line".into(), smooth: false },
                PenSkeletonNode { x: 322.17, y: 256.29, nodetype: "OffCurve".into(), smooth: false },
                PenSkeletonNode { x: 109.71, y: 265.58 + d, nodetype: "OffCurve".into(), smooth: false },
                PenSkeletonNode { x: 109.71, y: 149.20 + d, nodetype: "Curve".into(), smooth: true },
                PenSkeletonNode { x: 109.71, y: 85.70 + d, nodetype: "OffCurve".into(), smooth: false },
                PenSkeletonNode { x: 189.11, y: 23.08, nodetype: "OffCurve".into(), smooth: false },
                PenSkeletonNode { x: 262.55, y: 23.08, nodetype: "Curve".into(), smooth: true },
                PenSkeletonNode { x: 332.90, y: 23.08, nodetype: "OffCurve".into(), smooth: false },
                PenSkeletonNode { x: 395.31, y: 63.39, nodetype: "OffCurve".into(), smooth: false },
                PenSkeletonNode { x: 471.31, y: 126.39, nodetype: "Curve".into(), smooth: true },
            ];
            let out = evaluate_pen_path(&PenEvalInput {
                nodes: bowl,
                closed: false,
                default_width: 85.0,
                pen_points: vec![
                    PenPointInput { id: "p6".into(), segment_index: 0, t: 0.0, left_width: 23.12, right_width: 23.12, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: -26.09 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
                    PenPointInput { id: "p7".into(), segment_index: 1, t: 0.1272, left_width: 45.31, right_width: 46.32, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 9.01 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
                    PenPointInput { id: "p8".into(), segment_index: 1, t: 0.9335, left_width: 44.46, right_width: 44.46, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: -19.48 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
                    PenPointInput { id: "p9".into(), segment_index: 2, t: 1.0, left_width: 29.94, right_width: 29.94, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: -60.77 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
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
            PenSkeletonNode { x: 444.17, y: 302.29, nodetype: "Line".into(), smooth: false },
            PenSkeletonNode { x: 322.17, y: 256.29, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 126.45, y: 244.09, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 126.45, y: 119.70, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 126.45, y: 48.20, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 189.11, y: 23.08, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 252.55, y: 23.08, nodetype: "Curve".into(), smooth: true },
        ];
        let pen_pts = vec![
            PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 23.1, right_width: 23.1, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: -26.0 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
            PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 50.0, right_width: 51.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 23.4 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
            PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 44.5, right_width: 44.5, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: -19.5 , tension_in: 1.0, tension_out: 1.0, last_pos: None},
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
                    .map(|n| PenSkeletonNode { x: n.x, y: n.y, nodetype: n.nodetype.clone(), smooth: false })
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

    #[cfg(feature = "compiler")]
    #[test]
    fn two_station_variable_font_hairline_to_heavy_compiles_with_gvar() {
        use crate::compile::{compile_materialized_font, CompileRequest};
        use babelfont::{Axis, Node, NodeType, Path, Shape};
        use fontdrasil::coords::{DesignCoord, Location, UserCoord};
        use read_fonts::{types::Tag, FontRef, TableProvider};

        let mut font = babelfont::Font::new();
        font.upm = 1000;
        let wght_tag = Tag::new(b"wght");
        let mut wght = Axis::new("Weight", wght_tag);
        wght.min = Some(UserCoord::new(100.0));
        wght.default = Some(UserCoord::new(100.0));
        wght.max = Some(UserCoord::new(900.0));
        font.axes.push(wght);

        let mut loc_light = Location::default();
        loc_light.insert(wght_tag, DesignCoord::new(100.0));
        let mut m_light = babelfont::Master::new("Hairline", "m_light", loc_light);
        m_light.metrics.insert(babelfont::MetricType::Ascender, 800);
        m_light.metrics.insert(babelfont::MetricType::Descender, -200);
        font.masters.push(m_light);

        let mut loc_heavy = Location::default();
        loc_heavy.insert(wght_tag, DesignCoord::new(900.0));
        let mut m_heavy = babelfont::Master::new("Heavy", "m_heavy", loc_heavy);
        m_heavy.metrics.insert(babelfont::MetricType::Ascender, 800);
        m_heavy.metrics.insert(babelfont::MetricType::Descender, -200);
        font.masters.push(m_heavy);

        let mut notdef = babelfont::Glyph::new(".notdef");
        notdef.exported = true;
        for mid in ["m_light", "m_heavy"] {
            let mut l = babelfont::Layer::new(500.0);
            l.id = Some(mid.to_string());
            l.master = babelfont::LayerType::DefaultForMaster(mid.to_string());
            notdef.layers.push(l);
        }
        font.glyphs.push(notdef);

        // Glyph "a": open path with BOTH a sharp corner (smooth=false) and a smooth curve (smooth=true),
        // going from Hairline (width=0, flat curve) to Heavy (width=120, strongly curved).
        let make_layer = |mid: &str, half_w: f64, angle: f64| {
            let mut layer = babelfont::Layer::new(600.0);
            layer.id = Some(mid.to_string());
            layer.master = babelfont::LayerType::DefaultForMaster(mid.to_string());
            let mut fs = babelfont::FormatSpecific::default();
            fs.insert(
                PEN_DATA_KEY.to_string(),
                serde_json::json!({
                    "version": 1,
                    "defaultWidth": half_w * 2.0,
                    "segmentCount": 2,
                    "penPoints": [
                        { "id": "p0", "segmentIndex": 0, "t": 0.0, "leftWidth": half_w, "rightWidth": half_w, "angleDeg": angle },
                        { "id": "p1", "segmentIndex": 1, "t": 0.0, "leftWidth": half_w, "rightWidth": half_w, "angleDeg": -angle },
                        { "id": "p2", "segmentIndex": 1, "t": 1.0, "leftWidth": half_w, "rightWidth": half_w, "angleDeg": angle }
                    ]
                }),
            );
            layer.shapes.push(Shape::Path(Path {
                nodes: vec![
                    Node { x: 100.0, y: 0.0, nodetype: NodeType::Move, smooth: false, ..Default::default() },
                    Node { x: 100.0, y: 300.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: 200.0, y: 300.0, nodetype: NodeType::OffCurve, smooth: false, ..Default::default() },
                    Node { x: 350.0, y: 300.0, nodetype: NodeType::OffCurve, smooth: false, ..Default::default() },
                    Node { x: 400.0, y: 150.0, nodetype: NodeType::Curve, smooth: true, ..Default::default() },
                ],
                closed: false,
                format_specific: fs,
                ..Default::default()
            }));
            layer
        };

        let mut glyph_a = babelfont::Glyph::new("a");
        glyph_a.exported = true;
        glyph_a.codepoints.push(0x0061);
        glyph_a.layers.push(make_layer("m_light", 0.0, 0.0));
        glyph_a.layers.push(make_layer("m_heavy", 60.0, 25.0));
        font.glyphs.push(glyph_a);

        // Verify expanded paths have identical node count and exact matching node types
        let exp_light = match &font.glyphs.0[1].layers[0].shapes[0] {
            Shape::Path(p) => expand_pen_path(p).unwrap(),
            _ => unreachable!(),
        };
        let exp_heavy = match &font.glyphs.0[1].layers[1].shapes[0] {
            Shape::Path(p) => expand_pen_path(p).unwrap(),
            _ => unreachable!(),
        };
        assert_eq!(exp_light.len(), exp_heavy.len());
        assert_eq!(exp_light[0].nodes.len(), exp_heavy[0].nodes.len());
        for (a, b) in exp_light[0].nodes.iter().zip(exp_heavy[0].nodes.iter()) {
            assert_eq!(a.nodetype, b.nodetype, "node types must match across Hairline and Heavy");
        }

        let ttf = compile_materialized_font(font, &CompileRequest::default())
            .expect("two-station variable font with Pen paths must compile cleanly");
        let parsed = FontRef::new(&ttf).expect("compiled variable TTF must parse");
        assert!(parsed.fvar().is_ok(), "compiled variable TTF must contain fvar");
        assert!(parsed.gvar().is_ok(), "compiled variable TTF must contain gvar");
    }

    #[test]
    fn o_lat_slide_node_matches_skeleton_curvature_ratios() {
        // Exact o-lat from Pen.glyphs with heavily tilted pen points (-41°, +30°, -37°, +30°).
        // Column B must match the skeleton's curvature ratio across all 4 smooth nodes
        // on both outer and inner contours to < 1%.
        let nodes = vec![
            PenSkeletonNode { x: 306.53, y: 454.73, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 207.48, y: 454.73, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 135.54, y: 377.85, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 135.54, y: 250.66, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 135.54, y: 135.35, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 197.37, y: 47.75, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 304.82, y: 47.75, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 408.09, y: 47.75, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 479.93, y: 127.35, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 479.93, y: 246.06, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 479.93, y: 364.44, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 413.31, y: 454.73, nodetype: "OffCurve".into(), smooth: false },
        ];
        let pen_points = vec![
            PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 76.93, right_width: 76.93, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: -41.61, tension_in: 1.0, tension_out: 1.0, last_pos: None },
            PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 83.91, right_width: 83.91, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 30.55, tension_in: 1.0, tension_out: 1.0, last_pos: None },
            PenPointInput { id: "p2".into(), segment_index: 2, t: 0.0, left_width: 74.12, right_width: 74.12, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: -37.28, tension_in: 1.0, tension_out: 1.0, last_pos: None },
            PenPointInput { id: "p3".into(), segment_index: 3, t: 0.0, left_width: 85.05, right_width: 85.05, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 30.71, tension_in: 1.0, tension_out: 1.0, last_pos: None },
        ];
        let skel_segs = parse_skeleton_segments(&nodes, true);
        let skel_ratios: Vec<f64> = (0..4)
            .map(|i| {
                let k_in = seg_endpoint_curvature(&skel_segs[(i + 3) % 4], 1.0);
                let k_out = seg_endpoint_curvature(&skel_segs[i], 0.0);
                k_out / k_in
            })
            .collect();

        let out = evaluate_pen_path(&PenEvalInput {
            nodes,
            closed: true,
            default_width: 85.0,
            pen_points,
            preview_query: None,
        });
        assert_eq!(out.contours.len(), 2);

        // Verify outer contour (forward order) matches skeleton curvature ratios < 1%
        let outer_segs = parse_skeleton_segments(
            &out.contours[0]
                .nodes
                .iter()
                .map(|n| PenSkeletonNode { x: n.x, y: n.y, nodetype: n.nodetype.clone(), smooth: n.smooth.unwrap_or(false) })
                .collect::<Vec<_>>(),
            true,
        );
        assert_eq!(outer_segs.len(), 4);
        for i in 0..4 {
            let k_in = seg_endpoint_curvature(&outer_segs[(i + 3) % 4], 1.0);
            let k_out = seg_endpoint_curvature(&outer_segs[i], 0.0);
            let ratio = k_out / k_in;
            // Contour may start at segment 0 or shifted by 1 depending on cubics_to_closed_contour node ordering
            let best_err = skel_ratios
                .iter()
                .map(|&sr| ((ratio / sr).ln()).abs())
                .fold(f64::INFINITY, f64::min);
            assert!(best_err < 0.02, "outer curvature ratio {} diverged from skeleton ratios {:?}", ratio, skel_ratios);
        }

        // Verify broad-nib diagonal contrast is preserved (top-left thin vs top-right thick >= 1.45×)
        let inner_segs = parse_skeleton_segments(
            &out.contours[1]
                .nodes
                .iter()
                .map(|n| PenSkeletonNode { x: n.x, y: n.y, nodetype: n.nodetype.clone(), smooth: n.smooth.unwrap_or(false) })
                .collect::<Vec<_>>(),
            true,
        );
        let min_seg_dist = |a: &PathSeg, b: &PathSeg| -> f64 {
            let mut best = f64::INFINITY;
            for i in 0..=32 {
                let pa = a.eval(i as f64 / 32.0);
                for j in 0..=32 {
                    best = best.min(pa.distance(b.eval(j as f64 / 32.0)));
                }
            }
            best
        };
        let mut quadrant_widths = Vec::new();
        for o_seg in &outer_segs {
            let mut best = f64::INFINITY;
            for i_seg in &inner_segs {
                best = best.min(min_seg_dist(o_seg, i_seg));
            }
            quadrant_widths.push(best);
        }
        let min_w = quadrant_widths.iter().copied().fold(f64::INFINITY, f64::min);
        let max_w = quadrant_widths.iter().copied().fold(0.0_f64, f64::max);
        assert!(
            max_w / min_w.max(1.0) >= 1.45,
            "tilted o broad-nib contrast was crushed: min={:.1}u max={:.1}u (ratio {:.2}×)",
            min_w,
            max_w,
            max_w / min_w.max(1.0)
        );
    }

    #[test]
    fn cw168_closed_pen_profile_dedups_seam_wrap_around() {
        let segs = parse_skeleton_segments(&circle_skeleton(), true);
        let luts: Vec<SegLut> = segs.iter().map(SegLut::new).collect();
        let mut seg_starts = Vec::with_capacity(segs.len());
        let mut total_len = 0.0;
        for lut in &luts {
            seg_starts.push(total_len);
            total_len += lut.total_len;
        }
        // Place one point at s = 0 (seg 0, t = 0) and another at s = total_len (last seg, t = 1).
        let raw = vec![
            PenPointInput {
                id: "p0".to_string(),
                segment_index: 0,
                t: 0.0,
                left_width: 20.0,
                right_width: 20.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None,
                angle_deg: 0.0,
                tension_in: 1.0, tension_out: 1.0, last_pos: None,
            },
            PenPointInput {
                id: "p_mid".to_string(),
                segment_index: 2,
                t: 0.5,
                left_width: 50.0,
                right_width: 50.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None,
                angle_deg: 0.0,
                tension_in: 1.0, tension_out: 1.0, last_pos: None,
            },
            PenPointInput {
                id: "p_end".to_string(),
                segment_index: luts.len() - 1,
                t: 1.0,
                left_width: 40.0,
                right_width: 40.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None,
                angle_deg: 0.0,
                tension_in: 1.0, tension_out: 1.0, last_pos: None,
            },
        ];
        let profile = PenProfile::new(&raw, &seg_starts, &luts, total_len, true, 85.0);
        // p0 and p_end collide at the closed seam -> deduplicated to 2 points (keeping latest = 40.0).
        assert_eq!(profile.points.len(), 2);
        let at_seam = profile.eval_sample(0.0);
        assert!((at_seam.left_width - 40.0).abs() < 1e-3, "got {}", at_seam.left_width);
        let near_end = profile.eval_sample(total_len - 1e-6);
        assert!(
            (near_end.left_width - 40.0).abs() < 1e-2,
            "seam wrap-around must be smooth, got {}",
            near_end.left_width
        );
    }

    #[test]
    fn sparse_node_bound_pen_points_inherit_and_preserve_g2_and_ignore_mid_segment() {
        let nodes = vec![
            PenSkeletonNode { x: 119.941734, y: 344.575317, nodetype: "Line".into(), smooth: false },
            PenSkeletonNode { x: 138.805908, y: 447.712891, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 215.287491, y: 454.518188, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 298.828888, y: 454.518188, nodetype: "Curve".into(), smooth: true },
            PenSkeletonNode { x: 368.895874, y: 454.518188, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 450.726898, y: 445.273926, nodetype: "OffCurve".into(), smooth: false },
            PenSkeletonNode { x: 452.357605, y: 307.170654, nodetype: "Curve".into(), smooth: false },
        ];
        let skel_segs = parse_skeleton_segments(&nodes, false);
        let r_skel = seg_endpoint_curvature(&skel_segs[1], 0.0)
            / seg_endpoint_curvature(&skel_segs[0], 1.0);

        // Omit the interior node's pen point (sparse) and include a stray mid-segment entry
        // that must be ignored.
        let pen_points = vec![
            PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 26.0, right_width: 26.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
            PenPointInput { id: "stray".into(), segment_index: 0, t: 0.35, left_width: 80.0, right_width: 80.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 25.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
            PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 66.0, right_width: 66.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 20.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
        ];
        let out = evaluate_pen_path(&PenEvalInput {
            nodes,
            closed: false,
            default_width: 85.0,
            pen_points,
            preview_query: None,
        });
        assert_eq!(out.contours.len(), 1);
        assert_eq!(out.handles.len(), 2, "mid-segment stray pen point must be ignored");
        let out_segs = parse_skeleton_segments(
            &out.contours[0]
                .nodes
                .iter()
                .map(|n| PenSkeletonNode { x: n.x, y: n.y, nodetype: n.nodetype.clone(), smooth: n.smooth.unwrap_or(false) })
                .collect::<Vec<_>>(),
            true,
        );
        assert_eq!(out_segs.len(), 6, "1-cubic-per-segment topology must hold");
        let k_in_r = seg_endpoint_curvature(&out_segs[5], 1.0);
        let k_out_r = seg_endpoint_curvature(&out_segs[0], 0.0);
        let err_r = ((k_out_r / k_in_r) - r_skel).abs() / r_skel;
        assert!(err_r < 0.05, "inner top-arch G2 ratio error too large: {}", err_r);
    }

    #[test]
    fn cw197_tension_on_180_arch_is_monotonic_and_supports_half_handle_cubics() {
        // Build a clockwise arch sweeping ~179.5°, 180.0°, and 180.5°:
        // start tangent is (0, +1); end tangent sweeps across (0, -1).
        let arch_handle_len = |deg: f64, is_left: bool| -> f64 {
            let rad = deg.to_radians();
            // Tangent at t=1 rotated clockwise from (0, 1) by `rad`
            let t1 = Vec2::new(rad.sin(), rad.cos());
            let sub = PathSeg::Cubic(CubicBez::new(
                Point::new(0.0, 0.0),
                Point::new(0.0, 160.0),
                Point::new(200.0, 0.0) - t1 * 160.0,
                Point::new(200.0, 0.0),
            ));
            let c = CubicBez::new(
                Point::new(-20.0, 0.0),
                Point::new(-20.0, 160.0),
                Point::new(220.0, 0.0) - t1 * 160.0,
                Point::new(220.0, 0.0),
            );
            let out = apply_tension_to_cubic(c, &sub, 1.4, 1.4, is_left);
            (out.p1 - out.p0).hypot()
        };
        // On a clockwise arch, left is convex (lengthened) and right is concave (shortened),
        // continuously across 179.5° / 180.0° / 180.5° with no flip!
        for deg in [179.5, 180.0, 180.5] {
            let l_len = arch_handle_len(deg, true);
            let r_len = arch_handle_len(deg, false);
            assert!(
                l_len > 160.0 && r_len < 160.0,
                "CW-197: at {deg}°, convex left ({l_len}) must lengthen and concave right ({r_len}) must shorten"
            );
        }

        // Half-handle cubic: p1 == p0 (zero outgoing handle), non-zero incoming handle p2 -> p3.
        let sub = PathSeg::Cubic(CubicBez::new(
            Point::new(0.0, 0.0),
            Point::new(0.0, 0.0),
            Point::new(100.0, 80.0),
            Point::new(200.0, 0.0),
        ));
        let half = CubicBez::new(
            Point::new(0.0, 0.0),
            Point::new(0.0, 0.0),
            Point::new(100.0, 80.0),
            Point::new(200.0, 0.0),
        );
        let out_half = apply_tension_to_cubic(half, &sub, 1.5, 1.5, true);
        assert_eq!(out_half.p1, half.p0, "zero handle must stay zero");
        assert!(
            (out_half.p3 - out_half.p2).hypot() > (half.p3 - half.p2).hypot(),
            "CW-197: non-zero handle on half-handle cubic must still scale"
        );
    }

    #[test]
    fn cw199_non_finite_pen_point_inputs_produce_finite_contours_and_handles() {
        let out = evaluate_pen_path(&PenEvalInput {
            nodes: vec![
                PenSkeletonNode { x: 0.0, y: 0.0, nodetype: "Line".into(), smooth: false },
                PenSkeletonNode { x: 0.0, y: 200.0, nodetype: "OffCurve".into(), smooth: false },
                PenSkeletonNode { x: 200.0, y: 200.0, nodetype: "OffCurve".into(), smooth: false },
                PenSkeletonNode { x: 200.0, y: 0.0, nodetype: "Curve".into(), smooth: false },
            ],
            closed: false,
            default_width: f64::NAN,
            pen_points: vec![
                PenPointInput {
                    id: "p0".into(),
                    segment_index: 0,
                    t: f64::NAN,
                    left_width: f64::INFINITY,
                    right_width: f64::NAN,
                    left_width_in: None,
                    right_width_in: None,
                    corner_cut: false,
                    cut_depth: None,
                    cut_angle_deg: None,
                    angle_deg: f64::NEG_INFINITY,
                    tension_in: f64::NAN,
                    tension_out: f64::INFINITY,
                    last_pos: None,
                },
                PenPointInput {
                    id: "p1".into(),
                    segment_index: 0,
                    t: 0.5,
                    left_width: 30.0,
                    right_width: 30.0,
                    left_width_in: None,
                    right_width_in: None,
                    corner_cut: false,
                    cut_depth: None,
                    cut_angle_deg: None,
                    angle_deg: 0.0,
                    tension_in: 1.0,
                    tension_out: 1.0,
                    last_pos: None,
                },
            ],
            preview_query: Some(PenPreviewQuery {
                segment_index: 0,
                t: f64::NAN,
            }),
        });
        assert!(!out.contours.is_empty());
        for c in &out.contours {
            for n in &c.nodes {
                assert!(n.x.is_finite() && n.y.is_finite(), "non-finite node: {n:?}");
            }
        }
        for h in &out.handles {
            assert!(
                h.cx.is_finite()
                    && h.cy.is_finite()
                    && h.lx.is_finite()
                    && h.ly.is_finite()
                    && h.rx.is_finite()
                    && h.ry.is_finite()
                    && h.tension_in.is_finite()
                    && h.tension_out.is_finite(),
                "non-finite handle: {h:?}"
            );
        }
        let prev = out.preview.expect("preview present");
        assert!(prev.cx.is_finite() && prev.lx.is_finite() && prev.rx.is_finite());
    }

    #[test]
    fn cw226_resolve_stored_pen_points_snaps_to_nodes_and_survives_evaluate_pen_path() {
        let nodes = vec![
            PenSkeletonNode { x: 0.0, y: 0.0, nodetype: "Move".into(), smooth: false },
            PenSkeletonNode { x: 100.0, y: 0.0, nodetype: "Line".into(), smooth: false },
            PenSkeletonNode { x: 200.0, y: 0.0, nodetype: "Line".into(), smooth: false },
        ];
        // Stored with stale segment_count (1 vs 2) and last_pos slightly off node 1 (100, 0).
        let stored = StoredPathPenData {
            default_width: 40.0,
            segment_count: Some(1),
            pen_points: vec![
                PenPointInput {
                    id: "p1".into(),
                    segment_index: 0,
                    t: 0.5,
                    left_width: 60.0,
                    right_width: 60.0,
                    left_width_in: None,
                    right_width_in: None,
                    corner_cut: false,
                    cut_depth: None,
                    cut_angle_deg: None,
                    angle_deg: 0.0,
                    tension_in: 1.0,
                    tension_out: 1.0,
                    last_pos: Some([103.0, 2.0]),
                },
                // Duplicate snapping to the same node should be deduplicated.
                PenPointInput {
                    id: "p1_dup".into(),
                    segment_index: 0,
                    t: 0.5,
                    left_width: 20.0,
                    right_width: 20.0,
                    left_width_in: None,
                    right_width_in: None,
                    corner_cut: false,
                    cut_depth: None,
                    cut_angle_deg: None,
                    angle_deg: 0.0,
                    tension_in: 1.0,
                    tension_out: 1.0,
                    last_pos: Some([98.0, -1.0]),
                },
                // Open-path end node without last_pos should snap to (last_seg, 1.0).
                PenPointInput {
                    id: "p_end".into(),
                    segment_index: 5,
                    t: 0.8,
                    left_width: 30.0,
                    right_width: 30.0,
                    left_width_in: None,
                    right_width_in: None,
                    corner_cut: false,
                    cut_depth: None,
                    cut_angle_deg: None,
                    angle_deg: 0.0,
                    tension_in: 1.0,
                    tension_out: 1.0,
                    last_pos: None,
                },
            ],
        };
        let (default_width, remapped) = resolve_stored_pen_points(&nodes, false, stored);
        assert_eq!(remapped.len(), 2, "duplicate node snap must be deduplicated");
        assert_eq!(remapped[0].segment_index, 1);
        assert_eq!(remapped[0].t, 0.0);
        assert_eq!(remapped[1].segment_index, 1);
        assert_eq!(remapped[1].t, 1.0);

        let eval = evaluate_pen_path(&PenEvalInput {
            nodes,
            closed: false,
            default_width,
            pen_points: remapped,
            preview_query: None,
        });
        assert_eq!(
            eval.handles.len(),
            2,
            "CW-226: snapped remapped pen points must NOT be dropped by evaluate_pen_path"
        );
    }

    #[test]
    fn corner_miter_e_crossbar_independent_of_stem() {
        let nodes = vec![
            PenSkeletonNode { x: 0.0, y: 250.0, nodetype: "Move".into(), smooth: false },
            PenSkeletonNode { x: 400.0, y: 250.0, nodetype: "Line".into(), smooth: false },
            PenSkeletonNode { x: 400.0, y: 500.0, nodetype: "Line".into(), smooth: false },
        ];
        let pen_points = vec![
            PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 25.0, right_width: 25.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
            PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 55.0, right_width: 55.0, left_width_in: Some(25.0), right_width_in: Some(25.0), corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
            PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 55.0, right_width: 55.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
        ];
        let out = evaluate_pen_path(&PenEvalInput {
            nodes,
            closed: false,
            default_width: 85.0,
            pen_points,
            preview_query: None,
        });
        assert_eq!(out.contours.len(), 1);
        let h1 = &out.handles[1];
        assert!(h1.is_corner, "90° non-smooth node must be flagged is_corner");
        assert!((h1.lx - 345.0).abs() < 1e-3 && (h1.ly - 275.0).abs() < 1e-3, "inner miter wrong: ({}, {})", h1.lx, h1.ly);
        assert!((h1.rx - 455.0).abs() < 1e-3 && (h1.ry - 225.0).abs() < 1e-3, "outer miter wrong: ({}, {})", h1.rx, h1.ry);
    }

    #[test]
    fn corner_cut_v_bottom_slices_flat_and_preserves_vf_topology() {
        let nodes = vec![
            PenSkeletonNode { x: 80.0, y: 660.0, nodetype: "Move".into(), smooth: false },
            PenSkeletonNode { x: 255.0, y: 0.0, nodetype: "Line".into(), smooth: false },
            PenSkeletonNode { x: 430.0, y: 660.0, nodetype: "Line".into(), smooth: false },
        ];
        let mk = |corner_cut: bool| {
            evaluate_pen_path(&PenEvalInput {
                nodes: nodes.clone(),
                closed: false,
                default_width: 85.0,
                pen_points: vec![
                    PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 45.0, right_width: 45.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                    PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 45.0, right_width: 45.0, left_width_in: Some(45.0), right_width_in: Some(45.0), corner_cut, cut_depth: Some(0.0), cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                    PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 45.0, right_width: 45.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                ],
                preview_query: None,
            })
        };
        let out_miter = mk(false);
        let out_cut = mk(true);
        assert_eq!(
            out_miter.contours[0].nodes.len(),
            out_cut.contours[0].nodes.len(),
            "Cut ON and Cut OFF must keep identical node count for VF compatibility"
        );
        let h1 = &out_cut.handles[1];
        assert!(h1.is_corner && h1.corner_cut);
        assert!(h1.cut_q1y.abs() < 1e-3 && h1.cut_q2y.abs() < 1e-3, "V cut must be flat on baseline y=0");
        assert!((h1.cut_q2x - h1.cut_q1x).abs() > 60.0, "V flat bottom should have real width");

        // Asymmetric V (skewed leg + unequal leg widths) must STILL stay dead-flat at y=0 (world-space 0°)
        let asym_nodes = vec![
            PenSkeletonNode { x: 80.0, y: 660.0, nodetype: "Move".into(), smooth: false },
            PenSkeletonNode { x: 255.0, y: 0.0, nodetype: "Line".into(), smooth: false },
            PenSkeletonNode { x: 520.0, y: 660.0, nodetype: "Line".into(), smooth: false },
        ];
        let out_asym = evaluate_pen_path(&PenEvalInput {
            nodes: asym_nodes,
            closed: false,
            default_width: 85.0,
            pen_points: vec![
                PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 60.0, right_width: 60.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 25.0, right_width: 25.0, left_width_in: Some(60.0), right_width_in: Some(60.0), corner_cut: true, cut_depth: Some(0.0), cut_angle_deg: Some(0.0), angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 25.0, right_width: 25.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
            ],
            preview_query: None,
        });
        let ah1 = &out_asym.handles[1];
        assert!(ah1.cut_q1y.abs() < 1e-3 && ah1.cut_q2y.abs() < 1e-3, "asymmetric V cut must stay dead-flat on baseline y=0, got ({}, {})", ah1.cut_q1y, ah1.cut_q2y);
    }

    #[test]
    fn cw275_non_finite_and_huge_cut_angle_and_depth_terminate_with_finite_output() {
        let nodes = vec![
            PenSkeletonNode { x: 80.0, y: 660.0, nodetype: "Move".into(), smooth: false },
            PenSkeletonNode { x: 255.0, y: 0.0, nodetype: "Line".into(), smooth: false },
            PenSkeletonNode { x: 430.0, y: 660.0, nodetype: "Line".into(), smooth: false },
        ];
        for bad_angle in [f64::INFINITY, f64::NEG_INFINITY, f64::NAN, 1e30, -90.0] {
            let out = evaluate_pen_path(&PenEvalInput {
                nodes: nodes.clone(),
                closed: false,
                default_width: 85.0,
                pen_points: vec![
                    PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 45.0, right_width: 45.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                    PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: 45.0, right_width: 45.0, left_width_in: Some(45.0), right_width_in: Some(45.0), corner_cut: true, cut_depth: Some(f64::NAN), cut_angle_deg: Some(bad_angle), angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                    PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 45.0, right_width: 45.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                ],
                preview_query: None,
            });
            let h1 = &out.handles[1];
            assert!(h1.cut_angle_deg > -90.0 && h1.cut_angle_deg <= 90.0 && h1.cut_angle_deg.is_finite());
            assert!(h1.cut_depth.is_finite() && h1.cut_q1x.is_finite() && h1.cut_q2y.is_finite());
        }
    }

    #[test]
    fn cw278_non_finite_pen_point_widths_are_sanitized_in_corner_miter() {
        let nodes = vec![
            PenSkeletonNode { x: 80.0, y: 660.0, nodetype: "Move".into(), smooth: false },
            PenSkeletonNode { x: 255.0, y: 0.0, nodetype: "Line".into(), smooth: false },
            PenSkeletonNode { x: 430.0, y: 660.0, nodetype: "Line".into(), smooth: false },
        ];
        for bad_w in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -20.0] {
            let out = evaluate_pen_path(&PenEvalInput {
                nodes: nodes.clone(),
                closed: false,
                default_width: 80.0,
                pen_points: vec![
                    PenPointInput { id: "p0".into(), segment_index: 0, t: 0.0, left_width: 40.0, right_width: 40.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                    PenPointInput { id: "p1".into(), segment_index: 1, t: 0.0, left_width: bad_w, right_width: bad_w, left_width_in: Some(bad_w), right_width_in: Some(bad_w), corner_cut: true, cut_depth: Some(0.0), cut_angle_deg: Some(0.0), angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                    PenPointInput { id: "p2".into(), segment_index: 1, t: 1.0, left_width: 40.0, right_width: 40.0, left_width_in: None, right_width_in: None, corner_cut: false, cut_depth: None, cut_angle_deg: None, angle_deg: 0.0, tension_in: 1.0, tension_out: 1.0, last_pos: None },
                ],
                preview_query: None,
            });
            for c in &out.contours {
                for n in &c.nodes {
                    assert!(n.x.is_finite() && n.y.is_finite(), "CW-278: node must be finite for width {bad_w}");
                }
            }
        }
    }
}
