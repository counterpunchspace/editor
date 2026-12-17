//! Parallel-curve variable-width pen path materializer.
//!
//! Evaluates a Babelfont skeleton path + decoupled pen points into:
//! 1. Flat materialized Babelfont contours (closed filled paths) using:
//!    - $C^1$-smooth Fritsch–Carlson monotone cubic Hermite interpolation of
//!      perpendicular widths and angle across pen points (zero overshoot, smooth
//!      tangent continuity across pen handles).
//!    - Exact analytical offset derivatives $\mathbf{O}'(t)$ (no finite-difference
//!      bleeding across pen points).
//!    - Raph Levien-inspired cusp detection ($\mathbf{O}'(t)\cdot\mathbf{T}(t) = 0$),
//!      swallowtail trimming, and bounded adaptive `kurbo::fit_to_cubic` fitting.
//! 2. Evaluated pen-point handle geometry (center, left/right outer pen handles,
//!    normal, tangent) for canvas rendering and hit-testing.
//! 3. Optional pre-sized, pre-angled preview pen point at a queried `(segment_index, t)`.

use kurbo::{
    fit_to_cubic, CubicBez, Line, ParamCurve, ParamCurveDeriv, ParamCurveFit, PathSeg, Point,
    QuadBez, Vec2,
};
use serde::{Deserialize, Serialize};
use std::ops::Range;

/// Hard clamp for pen-point angle relative to skeleton normal (degrees).
/// Keeps `1 / cos(angle)` well-behaved (max ~3.86x at 75°).
pub const MAX_PEN_ANGLE_DEG: f64 = 75.0;

const FIT_TOLERANCE: f64 = 0.35;
const MAX_FIT_DEPTH: usize = 4;
const LUT_STEPS: usize = 16;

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

/// Evaluate `(point, unit_tangent, speed, signed_curvature)` at `t`.
fn seg_frame(seg: &PathSeg, t: f64) -> (Point, Vec2, f64, f64) {
    let tc = t.clamp(0.0, 1.0);
    let p = seg.eval(tc);
    let (v, a) = seg_derivs(seg, tc);
    let speed = v.hypot();
    if speed > 1e-5 {
        let tan = v / speed;
        let cross = v.x * a.y - v.y * a.x;
        let kappa = cross / (speed * speed * speed);
        (p, tan, speed, kappa)
    } else {
        let tan = seg_unit_tangent(seg, tc);
        (p, tan, speed.max(1e-5), 0.0)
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
    /// Fritsch–Carlson monotone cubic Hermite slopes (d/ds) for C1 continuity.
    dw_l_ds: f64,
    dw_r_ds: f64,
    dangle_ds: f64,
}

/// Compute Fritsch–Carlson monotone cubic Hermite tangents for a scalar series
/// defined over arc-length intervals `h[i]` (length `n` if closed, `n - 1` if open).
fn compute_monotone_tangents(ys: &[f64], hs: &[f64], closed: bool) -> Vec<f64> {
    let n = ys.len();
    if n < 2 {
        return vec![0.0; n];
    }
    let num_spans = if closed { n } else { n - 1 };
    let mut deltas = vec![0.0; num_spans];
    for i in 0..num_spans {
        let y0 = ys[i];
        let y1 = ys[(i + 1) % n];
        let h = hs[i];
        deltas[i] = if h > 1e-6 { (y1 - y0) / h } else { 0.0 };
    }

    let mut ms = vec![0.0; n];
    if closed {
        for i in 0..n {
            let prev = (i + n - 1) % n;
            let d_prev = deltas[prev];
            let d_next = deltas[i];
            if d_prev * d_next <= 0.0 {
                ms[i] = 0.0;
            } else {
                let h_prev = hs[prev].max(1e-6);
                let h_next = hs[i].max(1e-6);
                let w1 = 2.0 * h_next + h_prev;
                let w2 = h_next + 2.0 * h_prev;
                ms[i] = (w1 + w2) / (w1 / d_prev + w2 / d_next);
            }
        }
    } else {
        // Interior knots: weighted harmonic mean (strictly monotone, zero overshoot)
        for i in 1..(n - 1) {
            let d_prev = deltas[i - 1];
            let d_next = deltas[i];
            if d_prev * d_next <= 0.0 {
                ms[i] = 0.0;
            } else {
                let h_prev = hs[i - 1].max(1e-6);
                let h_next = hs[i].max(1e-6);
                let w1 = 2.0 * h_next + h_prev;
                let w2 = h_next + 2.0 * h_prev;
                ms[i] = (w1 + w2) / (w1 / d_prev + w2 / d_next);
            }
        }
        // Endpoints: natural one-sided slope (keeps 2-point ramps exact linear)
        if n == 2 {
            ms[0] = deltas[0];
            ms[1] = deltas[0];
        } else {
            let m0 = ((2.0 * hs[0] + hs[1]) * deltas[0] - hs[0] * deltas[1])
                / (hs[0] + hs[1]).max(1e-6);
            ms[0] = if m0 * deltas[0] <= 0.0 {
                0.0
            } else if m0.abs() > 3.0 * deltas[0].abs() {
                3.0 * deltas[0]
            } else {
                m0
            };

            let last = n - 2;
            let mn = ((2.0 * hs[last] + hs[last - 1]) * deltas[last]
                - hs[last] * deltas[last - 1])
                / (hs[last] + hs[last - 1]).max(1e-6);
            ms[n - 1] = if mn * deltas[last] <= 0.0 {
                0.0
            } else if mn.abs() > 3.0 * deltas[last].abs() {
                3.0 * deltas[last]
            } else {
                mn
            };
        }
    }
    ms
}

/// Evaluate cubic Hermite value and derivative `dy/ds` on span of length `h` at `u in [0, 1]`.
fn eval_hermite(y0: f64, y1: f64, m0: f64, m1: f64, h: f64, u: f64) -> (f64, f64) {
    if h <= 1e-6 {
        return (y0, 0.0);
    }
    let u2 = u * u;
    let u3 = u2 * u;
    let h00 = 2.0 * u3 - 3.0 * u2 + 1.0;
    let h10 = u3 - 2.0 * u2 + u;
    let h01 = -2.0 * u3 + 3.0 * u2;
    let h11 = u3 - u2;
    let val = h00 * y0 + h10 * (h * m0) + h01 * y1 + h11 * (h * m1);

    let dh00 = 6.0 * u2 - 6.0 * u;
    let dh10 = 3.0 * u2 - 4.0 * u + 1.0;
    let dh01 = -6.0 * u2 + 6.0 * u;
    let dh11 = 3.0 * u2 - 2.0 * u;
    let deriv = (dh00 * y0 + dh10 * (h * m0) + dh01 * y1 + dh11 * (h * m1)) / h;
    (val, deriv)
}

struct PenProfileSample {
    left_width: f64,
    right_width: f64,
    angle_rad: f64,
    dleft_ds: f64,
    dright_ds: f64,
    dangle_ds: f64,
}

struct PenProfile {
    sorted: Vec<SortedPenPoint>,
    total_len: f64,
    closed: bool,
    default_half_width: f64,
}

impl PenProfile {
    fn new(
        pen_points: &[PenPointInput],
        seg_starts: &[f64],
        luts: &[SegLut],
        total_len: f64,
        closed: bool,
        default_width: f64,
    ) -> Self {
        let total = total_len.max(1e-6);
        let mut sorted: Vec<SortedPenPoint> = pen_points
            .iter()
            .filter_map(|p| {
                if p.segment_index >= luts.len() {
                    return None;
                }
                let mut s = seg_starts[p.segment_index] + luts[p.segment_index].s_of_t(p.t);
                if closed {
                    s = s.rem_euclid(total);
                }
                let angle_deg = p.angle_deg.clamp(-MAX_PEN_ANGLE_DEG, MAX_PEN_ANGLE_DEG);
                let angle_rad = angle_deg.to_radians();
                let cos_a = angle_rad.cos().max(0.1);
                Some(SortedPenPoint {
                    s,
                    w_l_perp: p.left_width.max(0.0) * cos_a,
                    w_r_perp: p.right_width.max(0.0) * cos_a,
                    angle_rad,
                    dw_l_ds: 0.0,
                    dw_r_ds: 0.0,
                    dangle_ds: 0.0,
                })
            })
            .collect();

        sorted.sort_by(|a, b| a.s.partial_cmp(&b.s).unwrap_or(std::cmp::Ordering::Equal));
        // Deduplicate coincident pen points so spans have non-zero arc length
        sorted.dedup_by(|b, a| (b.s - a.s).abs() < 1e-4);

        let n = sorted.len();
        if n >= 2 {
            let num_spans = if closed { n } else { n - 1 };
            let mut hs = Vec::with_capacity(num_spans);
            for i in 0..num_spans {
                let next_i = (i + 1) % n;
                let h = if next_i == 0 {
                    (total - sorted[i].s) + sorted[0].s
                } else {
                    sorted[next_i].s - sorted[i].s
                };
                hs.push(h.max(1e-6));
            }
            let wls: Vec<f64> = sorted.iter().map(|p| p.w_l_perp).collect();
            let wrs: Vec<f64> = sorted.iter().map(|p| p.w_r_perp).collect();
            let angs: Vec<f64> = sorted.iter().map(|p| p.angle_rad).collect();

            let m_wl = compute_monotone_tangents(&wls, &hs, closed);
            let m_wr = compute_monotone_tangents(&wrs, &hs, closed);
            let m_ang = compute_monotone_tangents(&angs, &hs, closed);

            for i in 0..n {
                sorted[i].dw_l_ds = m_wl[i];
                sorted[i].dw_r_ds = m_wr[i];
                sorted[i].dangle_ds = m_ang[i];
            }
        }

        Self {
            sorted,
            total_len: total,
            closed,
            default_half_width: (default_width.max(0.0)) * 0.5,
        }
    }

    /// Evaluate `(left_width, right_width, angle_rad)` and their exact arc-length
    /// derivatives `(dleft_ds, dright_ds, dangle_ds)` using C1 monotone cubic Hermite.
    fn eval_sample(&self, s: f64) -> PenProfileSample {
        if self.sorted.is_empty() {
            return PenProfileSample {
                left_width: self.default_half_width,
                right_width: self.default_half_width,
                angle_rad: 0.0,
                dleft_ds: 0.0,
                dright_ds: 0.0,
                dangle_ds: 0.0,
            };
        }
        if self.sorted.len() == 1 {
            let p = &self.sorted[0];
            let cos_a = p.angle_rad.cos().max(0.1);
            return PenProfileSample {
                left_width: p.w_l_perp / cos_a,
                right_width: p.w_r_perp / cos_a,
                angle_rad: p.angle_rad,
                dleft_ds: 0.0,
                dright_ds: 0.0,
                dangle_ds: 0.0,
            };
        }

        let sc = if self.closed {
            s.rem_euclid(self.total_len)
        } else {
            s.clamp(0.0, self.total_len)
        };

        let n = self.sorted.len();
        let idx = self.sorted.partition_point(|p| p.s < sc);

        let (p0, p1, h, u) = if idx == 0 {
            if self.closed {
                let prev = &self.sorted[n - 1];
                let next = &self.sorted[0];
                let span = (self.total_len - prev.s) + next.s;
                let u = if span > 1e-6 {
                    ((self.total_len - prev.s) + sc) / span
                } else {
                    0.0
                };
                (prev, next, span, u.clamp(0.0, 1.0))
            } else {
                let p = &self.sorted[0];
                let cos_a = p.angle_rad.cos().max(0.1);
                return PenProfileSample {
                    left_width: p.w_l_perp / cos_a,
                    right_width: p.w_r_perp / cos_a,
                    angle_rad: p.angle_rad,
                    dleft_ds: 0.0,
                    dright_ds: 0.0,
                    dangle_ds: 0.0,
                };
            }
        } else if idx >= n {
            if self.closed {
                let prev = &self.sorted[n - 1];
                let next = &self.sorted[0];
                let span = (self.total_len - prev.s) + next.s;
                let u = if span > 1e-6 {
                    (sc - prev.s) / span
                } else {
                    0.0
                };
                (prev, next, span, u.clamp(0.0, 1.0))
            } else {
                let p = &self.sorted[n - 1];
                let cos_a = p.angle_rad.cos().max(0.1);
                return PenProfileSample {
                    left_width: p.w_l_perp / cos_a,
                    right_width: p.w_r_perp / cos_a,
                    angle_rad: p.angle_rad,
                    dleft_ds: 0.0,
                    dright_ds: 0.0,
                    dangle_ds: 0.0,
                };
            }
        } else {
            let prev = &self.sorted[idx - 1];
            let next = &self.sorted[idx];
            let span = next.s - prev.s;
            let u = if span > 1e-6 {
                (sc - prev.s) / span
            } else {
                0.0
            };
            (prev, next, span, u.clamp(0.0, 1.0))
        };

        let (w_l_perp, dw_l_perp) =
            eval_hermite(p0.w_l_perp, p1.w_l_perp, p0.dw_l_ds, p1.dw_l_ds, h, u);
        let (w_r_perp, dw_r_perp) =
            eval_hermite(p0.w_r_perp, p1.w_r_perp, p0.dw_r_ds, p1.dw_r_ds, h, u);
        let (angle_rad, dangle_ds) =
            eval_hermite(p0.angle_rad, p1.angle_rad, p0.dangle_ds, p1.dangle_ds, h, u);

        let max_rad = MAX_PEN_ANGLE_DEG.to_radians();
        let angle_clamped = angle_rad.clamp(-max_rad, max_rad);
        let (sin_a, cos_a) = angle_clamped.sin_cos();
        let cos_safe = cos_a.max(0.1);
        let inv_cos = 1.0 / cos_safe;
        let inv_cos2 = inv_cos * inv_cos;

        let wl_p = w_l_perp.max(0.0);
        let wr_p = w_r_perp.max(0.0);
        let left_width = wl_p * inv_cos;
        let right_width = wr_p * inv_cos;
        let dleft_ds = (dw_l_perp * cos_safe + wl_p * sin_a * dangle_ds) * inv_cos2;
        let dright_ds = (dw_r_perp * cos_safe + wr_p * sin_a * dangle_ds) * inv_cos2;

        PenProfileSample {
            left_width,
            right_width,
            angle_rad: angle_clamped,
            dleft_ds,
            dright_ds,
            dangle_ds,
        }
    }
}

struct OffsetSubSpan<'a> {
    seg: PathSeg,
    seg_start_s: f64,
    lut: &'a SegLut,
    profile: &'a PenProfile,
    /// `+1.0` for left side, `-1.0` for right side.
    side: f64,
}

impl<'a> OffsetSubSpan<'a> {
    fn eval_point_and_deriv(&self, t: f64) -> (Point, Vec2, Vec2) {
        let tc = t.clamp(0.0, 1.0);
        let (p, tan, speed, kappa) = seg_frame(&self.seg, tc);
        let normal = Vec2::new(-tan.y, tan.x);
        let s = self.seg_start_s + self.lut.s_of_t(tc);
        let prof = self.profile.eval_sample(s);
        let u_dir = rotate_vec(normal, prof.angle_rad);
        // 90 deg CCW rotation of u_dir
        let u_perp = Vec2::new(-u_dir.y, u_dir.x);
        let (w, dw_ds) = if self.side > 0.0 {
            (prof.left_width, prof.dleft_ds)
        } else {
            (prof.right_width, prof.dright_ds)
        };

        let pt = p + u_dir * (self.side * w);
        // Exact analytical derivative:
        // O'(t) = P'(t) + side * speed * (dw/ds * U + w * (kappa + dtheta/ds) * U_perp)
        let d_pt = tan * speed
            + (u_dir * dw_ds + u_perp * (w * (kappa + prof.dangle_ds))) * (self.side * speed);
        (pt, d_pt, tan)
    }

    fn eval_point(&self, t: f64) -> Point {
        self.eval_point_and_deriv(t).0
    }

    /// Forward progress along the skeleton tangent: `O'(t) . T(t)`.
    /// Positive on normal offset arcs; crosses zero and goes negative inside a cusp/swallowtail.
    fn forward_dot(&self, t: f64) -> f64 {
        let (_, d_pt, tan) = self.eval_point_and_deriv(t);
        d_pt.dot(tan)
    }

    /// Find cusp roots in `(t0, t1)` where `O'(t) . T(t) == 0` via scan + bisection.
    fn find_cusps(&self, t0: f64, t1: f64) -> Vec<f64> {
        const PROBES: usize = 8;
        let mut cusps = Vec::new();
        let mut prev_t = t0;
        let mut prev_f = self.forward_dot(t0);
        for i in 1..=PROBES {
            let cur_t = t0 + (t1 - t0) * (i as f64 / PROBES as f64);
            let cur_f = self.forward_dot(cur_t);
            if prev_f * cur_f < 0.0 {
                let mut a = prev_t;
                let mut b = cur_t;
                let mut fa = prev_f;
                for _ in 0..12 {
                    let m = 0.5 * (a + b);
                    let fm = self.forward_dot(m);
                    if fa * fm <= 0.0 {
                        b = m;
                    } else {
                        a = m;
                        fa = fm;
                    }
                }
                let root = 0.5 * (a + b);
                if root > t0 + 1e-4 && root < t1 - 1e-4 {
                    cusps.push(root);
                }
            }
            prev_t = cur_t;
            prev_f = cur_f;
        }
        cusps
    }
}

impl<'a> ParamCurveFit for OffsetSubSpan<'a> {
    fn sample_pt_tangent(&self, t: f64, _sign: f64) -> kurbo::CurveFitSample {
        let (p, d, tan) = self.eval_point_and_deriv(t);
        let tangent = if d.hypot() > 1e-5 { d } else { tan };
        kurbo::CurveFitSample { p, tangent }
    }

    fn sample_pt_deriv(&self, t: f64) -> (Point, Vec2) {
        let (p, d, tan) = self.eval_point_and_deriv(t);
        let deriv = if d.hypot() > 1e-5 { d } else { tan };
        (p, deriv)
    }

    fn break_cusp(&self, range: Range<f64>) -> Option<f64> {
        self.find_cusps(range.start, range.end).into_iter().next()
    }
}

/// Bounded adaptive cubic fitting for a cusp-free forward span `[t0, t1]`.
fn fit_offset_adaptive(
    span: &OffsetSubSpan<'_>,
    t0: f64,
    t1: f64,
    depth: usize,
    out: &mut Vec<CubicBez>,
) {
    if (t1 - t0).abs() < 1e-6 {
        return;
    }

    if let Some((cubic, err_sq)) = fit_to_cubic(span, t0..t1, FIT_TOLERANCE) {
        if err_sq <= FIT_TOLERANCE * FIT_TOLERANCE || depth >= MAX_FIT_DEPTH {
            if cubic.p0.is_finite()
                && cubic.p1.is_finite()
                && cubic.p2.is_finite()
                && cubic.p3.is_finite()
            {
                // Guard against runaway handles near degenerate cusps
                let chord = cubic.p0.distance(cubic.p3).max(1.0);
                let h1 = cubic.p0.distance(cubic.p1);
                let h2 = cubic.p3.distance(cubic.p2);
                if h1 <= chord * 3.0 && h2 <= chord * 3.0 {
                    out.push(cubic);
                    return;
                }
            }
        }
    } else if depth >= MAX_FIT_DEPTH {
        let p0 = span.eval_point(t0);
        let p3 = span.eval_point(t1);
        out.push(line_cubic(p0, p3));
        return;
    }

    if depth >= MAX_FIT_DEPTH {
        let p0 = span.eval_point(t0);
        let p3 = span.eval_point(t1);
        out.push(line_cubic(p0, p3));
        return;
    }

    let tm = 0.5 * (t0 + t1);
    fit_offset_adaptive(span, t0, tm, depth + 1, out);
    fit_offset_adaptive(span, tm, t1, depth + 1, out);
}

/// Fit `[t0, t1]` with Levien-style cusp splitting: splits at cusp roots where
/// `O'(t).T(t) == 0` and drops reversed (swallowtail) sub-spans.
fn fit_span_with_cusp_trimming(
    span: &OffsetSubSpan<'_>,
    t0: f64,
    t1: f64,
    out: &mut Vec<CubicBez>,
) {
    let cusps = span.find_cusps(t0, t1);
    let mut bounds = Vec::with_capacity(cusps.len() + 2);
    bounds.push(t0);
    bounds.extend(cusps);
    bounds.push(t1);

    for w in bounds.windows(2) {
        let a = w[0];
        let b = w[1];
        if (b - a) < 1e-5 {
            continue;
        }
        // Skip reversed (swallowtail) sub-spans where offset moves backward
        let mid_dot = span.forward_dot(0.5 * (a + b));
        if mid_dot < -1e-4 {
            continue;
        }
        let mut sub_cubics = Vec::new();
        fit_offset_adaptive(span, a, b, 0, &mut sub_cubics);
        append_joined_cubics(out, sub_cubics);
    }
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

    let preview = input.preview_query.as_ref().and_then(|q| {
        if q.segment_index >= segs.len() {
            return None;
        }
        let tc = q.t.clamp(0.0, 1.0);
        let s = seg_starts[q.segment_index] + luts[q.segment_index].s_of_t(tc);
        let prof = profile.eval_sample(s);
        evaluate_handle_at(
            "__preview__".to_string(),
            q.segment_index,
            tc,
            prof.left_width,
            prof.right_width,
            prof.angle_rad.to_degrees(),
            &segs,
        )
    });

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

    for (seg_idx, seg) in segs.iter().enumerate() {
        let splits = &seg_splits[seg_idx];
        let left_span = OffsetSubSpan {
            seg: *seg,
            seg_start_s: seg_starts[seg_idx],
            lut: &luts[seg_idx],
            profile: &profile,
            side: 1.0,
        };
        let right_span = OffsetSubSpan {
            seg: *seg,
            seg_start_s: seg_starts[seg_idx],
            lut: &luts[seg_idx],
            profile: &profile,
            side: -1.0,
        };

        let mut seg_left = Vec::new();
        let mut seg_right = Vec::new();
        for w in splits.windows(2) {
            fit_span_with_cusp_trimming(&left_span, w[0], w[1], &mut seg_left);
            fit_span_with_cusp_trimming(&right_span, w[0], w[1], &mut seg_right);
        }
        append_joined_cubics(&mut left_cubics, seg_left);
        append_joined_cubics(&mut right_cubics, seg_right);
    }

    let mut contours = Vec::new();
    if input.closed {
        if let Some(c_left) = cubics_to_closed_contour(left_cubics) {
            contours.push(c_left);
        }
        let rev_right: Vec<CubicBez> = right_cubics.into_iter().rev().map(reverse_cubic).collect();
        if let Some(c_right) = cubics_to_closed_contour(rev_right) {
            contours.push(c_right);
        }
    } else if !left_cubics.is_empty() && !right_cubics.is_empty() {
        let mut combined = Vec::with_capacity(left_cubics.len() + right_cubics.len() + 2);
        let l_end = left_cubics.last().unwrap().p3;
        let r_end = right_cubics.last().unwrap().p3;
        let r_start = right_cubics[0].p0;
        let l_start = left_cubics[0].p0;

        combined.extend(left_cubics);
        if l_end.distance(r_end) > 1e-3 {
            combined.push(line_cubic(l_end, r_end));
        }
        combined.extend(right_cubics.into_iter().rev().map(reverse_cubic));
        if r_start.distance(l_start) > 1e-3 {
            combined.push(line_cubic(r_start, l_start));
        }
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
    pen_points: Vec<PenPointInput>,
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
    let input = PenEvalInput {
        nodes: path
            .nodes
            .iter()
            .map(|n| PenSkeletonNode {
                x: n.x,
                y: n.y,
                nodetype: babelfont_nodetype_str(n.nodetype).to_string(),
            })
            .collect(),
        closed: path.closed,
        default_width: stored.default_width,
        pen_points: stored.pen_points,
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
    let output = evaluate_pen_path(&PenEvalInput {
        nodes,
        closed,
        default_width: stored.default_width,
        pen_points: stored.pen_points,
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
                    angle_deg: 0.0,
                },
                PenPointInput {
                    id: "p1".into(),
                    segment_index: 0,
                    t: 1.0,
                    left_width: 40.0,
                    right_width: 40.0,
                    angle_deg: 0.0,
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
    fn closed_circle_produces_two_closed_contours_with_valid_nodetypes() {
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
            for nd in &c.nodes {
                assert!(
                    matches!(nd.nodetype.as_str(), "Move" | "Line" | "Curve" | "QCurve" | "OffCurve"),
                    "invalid nodetype {}",
                    nd.nodetype
                );
            }
        }
        let prev = out.preview.expect("preview should be returned");
        assert!((prev.left_width - 40.0).abs() < 1e-3);
        assert!((prev.right_width - 40.0).abs() < 1e-3);
    }

    #[test]
    fn c1_monotone_hermite_has_zero_overshoot_and_smooth_derivative_across_pen_point() {
        // Width goes 20 -> 60 -> 60 along a 500u line.
        // Monotone Hermite must NEVER overshoot 60 on the flat second half,
        // and its derivative must be continuous (0) at the middle pen point!
        let segs = parse_skeleton_segments(&line_skeleton(), false);
        let luts: Vec<SegLut> = segs.iter().map(SegLut::new).collect();
        let profile = PenProfile::new(
            &[
                PenPointInput { id: "a".into(), segment_index: 0, t: 0.0, left_width: 20.0, right_width: 20.0, angle_deg: 0.0 },
                PenPointInput { id: "b".into(), segment_index: 0, t: 0.5, left_width: 60.0, right_width: 60.0, angle_deg: 0.0 },
                PenPointInput { id: "c".into(), segment_index: 0, t: 1.0, left_width: 60.0, right_width: 60.0, angle_deg: 0.0 },
            ],
            &[0.0],
            &luts,
            500.0,
            false,
            80.0,
        );
        // Check derivative continuity across s = 250 (the middle pen point)
        let left_of_mid = profile.eval_sample(249.99);
        let right_of_mid = profile.eval_sample(250.01);
        assert!((left_of_mid.dleft_ds - right_of_mid.dleft_ds).abs() < 1e-2);
        // Check zero overshoot on flat second half [250, 500]
        for k in 0..=20 {
            let s = 250.0 + 250.0 * (k as f64 / 20.0);
            let sample = profile.eval_sample(s);
            assert!((sample.left_width - 60.0).abs() < 1e-6);
        }
    }

    #[test]
    fn tight_inner_curve_cusp_is_detected_and_trimmed_without_runaway_handles() {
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
            // No runaway spike outside reasonable bounds around the 60x300 U-turn + 80 offset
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
                angle_deg: 0.0,
            },
            PenPointInput {
                id: "p1".into(),
                segment_index: 0,
                t: 1.0,
                left_width: 40.0 / 30.0_f64.to_radians().cos(),
                right_width: 40.0 / 30.0_f64.to_radians().cos(),
                angle_deg: 30.0,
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
}
