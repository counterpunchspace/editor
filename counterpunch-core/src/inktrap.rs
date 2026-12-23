//! Non-boolean Automatic Inktrap compile filter for Counterpunch.
//!
//! Architecture:
//! 1. **Read-only winding-number oracle** detects genuinely exposed concave exterior corners
//!    (`< angle_threshold`, default `80°`) across on-vertex corners, self-intersections,
//!    cross-contour intersections, 3+ stroke hubs, clockwise (`-1`) inner counter holes,
//!    and reversed clockwise-drawn outlines — while discarding all buried internal crossings.
//! 2. **Zero booleans in the final outline:**
//!    - On-vertex sharp corners (including across `pen.rs` `0.0u` `Line(P, P)` placeholders)
//!      receive a smooth-in → 90° flat-cap → smooth-out pocket.
//!    - Self-intersections and separate intersecting contours receive symmetric **Mirror Detour**
//!      (both contours share the exact perpendicular flat end cap `C1 → C2` and tuck strictly
//!      behind it inside the mutual overlap).
//!    - 3rd-party **Bystander** contours crossing any inktrap pocket detour monotonically behind
//!      `C1 → C2`, preserving exact exposed geometry (`0.000u` exterior shift) and preserving
//!      cubic segment types (`[C, L, C, L, C]`) for variable-font interpolation.
//! 3. **Cross-station VF sync:**
//!    - Takes the union of active traps and active bystanders across all interpolating drawings
//!      of a glyph, emitting zero-depth collapsed pockets where `angle >= threshold` and
//!      span-preserving collapsed bystander slots where a bystander is clear in one station.

use babelfont::{FormatSpecific, Glyph, Layer, LayerType, Node, NodeType, Path, Shape};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::{BTreeMap, HashMap, HashSet};

pub const INKTRAP_FORMAT_SPECIFIC_KEY: &str = "com.counterpunch.inktraps";
const GLYPHS_USER_DATA_KEY: &str = "com.schriftgestalt.Glyphs.userData";
const GLYPHS_ATTR_KEY: &str = "com.schriftgestalt.Glyphs.attr";
const MAX_TURN_DEG: f64 = 22.0;
const BYSTANDER_MARGIN: f64 = 3.2;
const CROSS_STATION_MATCH_MAX_DEG: f64 = 115.0;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StationInktrapOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_cap_width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub angle_threshold: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InktrapConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_angle_threshold")]
    pub angle_threshold: f64,
    #[serde(default = "default_depth")]
    pub depth: f64,
    #[serde(default = "default_end_cap_width")]
    pub end_cap_width: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_length: Option<f64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub stations: BTreeMap<String, StationInktrapOverride>,
}

fn default_angle_threshold() -> f64 {
    80.0
}
fn default_depth() -> f64 {
    36.0
}
fn default_end_cap_width() -> f64 {
    14.0
}

impl Default for InktrapConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            angle_threshold: default_angle_threshold(),
            depth: default_depth(),
            end_cap_width: default_end_cap_width(),
            entry_length: None,
            stations: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct EffectiveInktrapParams {
    pub angle_threshold: f64,
    pub max_depth: f64,
    pub max_cap_width: f64,
    pub max_entry_length: f64,
}

impl InktrapConfig {
    pub fn for_station(&self, station_id: Option<&str>) -> EffectiveInktrapParams {
        let ov = station_id.and_then(|sid| self.stations.get(sid));
        let angle_threshold = ov
            .and_then(|o| o.angle_threshold)
            .unwrap_or(self.angle_threshold)
            .clamp(10.0, 120.0);
        let max_depth = ov
            .and_then(|o| o.depth)
            .unwrap_or(self.depth)
            .clamp(0.0, 200.0);
        let max_cap_width = ov
            .and_then(|o| o.end_cap_width)
            .unwrap_or(self.end_cap_width)
            .clamp(0.0, 120.0);
        let max_entry_length = self
            .entry_length
            .unwrap_or_else(|| (max_depth * 1.45).max(24.0))
            .clamp(8.0, 260.0);
        EffectiveInktrapParams {
            angle_threshold,
            max_depth,
            max_cap_width,
            max_entry_length,
        }
    }
}

/// Extract an enabled `InktrapConfig` from a font's `format_specific` map.
/// Returns `None` when disabled or absent (zero overhead when off).
pub fn inktrap_config_from_format_specific(fs: &FormatSpecific) -> Option<InktrapConfig> {
    let raw = fs
        .get(INKTRAP_FORMAT_SPECIFIC_KEY)
        .or_else(|| {
            fs.get(GLYPHS_USER_DATA_KEY)
                .and_then(|v| v.get(INKTRAP_FORMAT_SPECIFIC_KEY))
        })
        .or_else(|| {
            fs.get(GLYPHS_ATTR_KEY)
                .and_then(|v| v.get(INKTRAP_FORMAT_SPECIFIC_KEY))
        })?;
    let cfg: InktrapConfig = serde_json::from_value(raw.clone()).ok()?;
    if !cfg.enabled {
        return None;
    }
    Some(cfg)
}

/// Read an `InktrapConfig` (including when `enabled == false`) from a raw JSON
/// `format_specific` object, falling back to `InktrapConfig::default()`.
pub fn read_inktrap_config_from_json(val: &JsonValue) -> InktrapConfig {
    let Some(raw) = val
        .get(INKTRAP_FORMAT_SPECIFIC_KEY)
        .or_else(|| {
            val.get(GLYPHS_USER_DATA_KEY)
                .and_then(|v| v.get(INKTRAP_FORMAT_SPECIFIC_KEY))
        })
        .or_else(|| {
            val.get(GLYPHS_ATTR_KEY)
                .and_then(|v| v.get(INKTRAP_FORMAT_SPECIFIC_KEY))
        })
    else {
        return InktrapConfig::default();
    };
    let mut cfg: InktrapConfig = serde_json::from_value(raw.clone()).unwrap_or_default();
    let defaults = InktrapConfig::default();
    if !cfg.angle_threshold.is_finite() {
        cfg.angle_threshold = defaults.angle_threshold;
    }
    if !cfg.depth.is_finite() {
        cfg.depth = defaults.depth;
    }
    if !cfg.end_cap_width.is_finite() {
        cfg.end_cap_width = defaults.end_cap_width;
    }
    if let Some(el) = cfg.entry_length {
        if !el.is_finite() {
            cfg.entry_length = None;
        }
    }
    cfg.stations.retain(|_, ov| {
        if ov.depth.is_some_and(|v| !v.is_finite()) {
            return false;
        }
        if ov.end_cap_width.is_some_and(|v| !v.is_finite()) {
            return false;
        }
        if ov.angle_threshold.is_some_and(|v| !v.is_finite()) {
            return false;
        }
        ov.depth.is_some() || ov.end_cap_width.is_some() || ov.angle_threshold.is_some()
    });
    cfg
}

/// Extract an enabled `InktrapConfig` from a raw JSON `format_specific` object (e.g. WASM bridge).
pub fn inktrap_config_from_json(val: &JsonValue) -> Option<InktrapConfig> {
    let raw = val
        .get(INKTRAP_FORMAT_SPECIFIC_KEY)
        .or_else(|| {
            val.get(GLYPHS_USER_DATA_KEY)
                .and_then(|v| v.get(INKTRAP_FORMAT_SPECIFIC_KEY))
        })
        .or_else(|| {
            val.get(GLYPHS_ATTR_KEY)
                .and_then(|v| v.get(INKTRAP_FORMAT_SPECIFIC_KEY))
        })?;
    let cfg: InktrapConfig = serde_json::from_value(raw.clone()).ok()?;
    if !cfg.enabled {
        return None;
    }
    Some(cfg)
}

// ---------------------------------------------------------------------------
// 2D Vector & Cubic Bezier Primitives
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
struct Pt {
    x: f64,
    y: f64,
}

impl Pt {
    #[inline]
    fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }
    #[inline]
    fn add(self, o: Self) -> Self {
        Self::new(self.x + o.x, self.y + o.y)
    }
    #[inline]
    fn sub(self, o: Self) -> Self {
        Self::new(self.x - o.x, self.y - o.y)
    }
    #[inline]
    fn mul(self, s: f64) -> Self {
        Self::new(self.x * s, self.y * s)
    }
    #[inline]
    fn dot(self, o: Self) -> f64 {
        self.x * o.x + self.y * o.y
    }
    #[inline]
    fn cross(self, o: Self) -> f64 {
        self.x * o.y - self.y * o.x
    }
    #[inline]
    fn len(self) -> f64 {
        self.x.hypot(self.y)
    }
    #[inline]
    fn norm(self) -> Self {
        let l = self.len();
        if l > 1e-9 {
            Self::new(self.x / l, self.y / l)
        } else {
            Self::new(0.0, 0.0)
        }
    }
    #[inline]
    fn lerp(self, o: Self, t: f64) -> Self {
        Self::new(self.x + (o.x - self.x) * t, self.y + (o.y - self.y) * t)
    }
    #[inline]
    fn perp_left(self) -> Self {
        Self::new(-self.y, self.x)
    }
    #[inline]
    fn perp_right(self) -> Self {
        Self::new(self.y, -self.x)
    }
}

#[derive(Debug, Clone, Copy)]
struct Seg {
    p0: Pt,
    p1: Pt,
    p2: Pt,
    p3: Pt,
    is_line: bool,
    end_smooth: bool,
}

impl Seg {
    fn line(a: Pt, b: Pt) -> Self {
        Self {
            p0: a,
            p1: a.lerp(b, 1.0 / 3.0),
            p2: a.lerp(b, 2.0 / 3.0),
            p3: b,
            is_line: true,
            end_smooth: false,
        }
    }

    fn cubic(p0: Pt, p1: Pt, p2: Pt, p3: Pt) -> Self {
        Self {
            p0,
            p1,
            p2,
            p3,
            is_line: false,
            end_smooth: false,
        }
    }

    fn straight_matching_type(a: Pt, b: Pt, is_line: bool) -> Self {
        if is_line {
            Self::line(a, b)
        } else {
            Self::cubic(a, a.lerp(b, 1.0 / 3.0), a.lerp(b, 2.0 / 3.0), b)
        }
    }

    fn is_degenerate(&self) -> bool {
        self.p3.sub(self.p0).len() < 1e-3
            && self.p1.sub(self.p0).len() < 1e-3
            && self.p2.sub(self.p0).len() < 1e-3
    }

    fn bbox(&self) -> (f64, f64, f64, f64) {
        let min_x = self.p0.x.min(self.p1.x).min(self.p2.x).min(self.p3.x);
        let max_x = self.p0.x.max(self.p1.x).max(self.p2.x).max(self.p3.x);
        let min_y = self.p0.y.min(self.p1.y).min(self.p2.y).min(self.p3.y);
        let max_y = self.p0.y.max(self.p1.y).max(self.p2.y).max(self.p3.y);
        (min_x, min_y, max_x, max_y)
    }

    #[inline]
    fn eval(&self, t: f64) -> Pt {
        if self.is_line {
            return self.p0.lerp(self.p3, t);
        }
        let u = 1.0 - t;
        let u2 = u * u;
        let t2 = t * t;
        Pt::new(
            u2 * u * self.p0.x
                + 3.0 * u2 * t * self.p1.x
                + 3.0 * u * t2 * self.p2.x
                + t2 * t * self.p3.x,
            u2 * u * self.p0.y
                + 3.0 * u2 * t * self.p1.y
                + 3.0 * u * t2 * self.p2.y
                + t2 * t * self.p3.y,
        )
    }

    #[inline]
    fn deriv(&self, t: f64) -> Pt {
        if self.is_line {
            return self.p3.sub(self.p0);
        }
        let u = 1.0 - t;
        let d = Pt::new(
            3.0 * u * u * (self.p1.x - self.p0.x)
                + 6.0 * u * t * (self.p2.x - self.p1.x)
                + 3.0 * t * t * (self.p3.x - self.p2.x),
            3.0 * u * u * (self.p1.y - self.p0.y)
                + 6.0 * u * t * (self.p2.y - self.p1.y)
                + 3.0 * t * t * (self.p3.y - self.p2.y),
        );
        if d.len() > 1e-7 {
            d
        } else if t < 0.5 {
            let d2 = self.p2.sub(self.p0);
            if d2.len() > 1e-7 {
                d2
            } else {
                self.p3.sub(self.p0)
            }
        } else {
            let d2 = self.p3.sub(self.p1);
            if d2.len() > 1e-7 {
                d2
            } else {
                self.p3.sub(self.p0)
            }
        }
    }

    fn split(&self, t: f64) -> (Self, Self) {
        let t = t.clamp(0.0, 1.0);
        if self.is_line {
            let m = self.p0.lerp(self.p3, t);
            let mut a = Self::line(self.p0, m);
            let mut b = Self::line(m, self.p3);
            a.end_smooth = false;
            b.end_smooth = self.end_smooth;
            return (a, b);
        }
        let q0 = self.p0.lerp(self.p1, t);
        let q1 = self.p1.lerp(self.p2, t);
        let q2 = self.p2.lerp(self.p3, t);
        let r0 = q0.lerp(q1, t);
        let r1 = q1.lerp(q2, t);
        let s = r0.lerp(r1, t);
        let mut a = Self::cubic(self.p0, q0, r0, s);
        let mut b = Self::cubic(s, r1, q2, self.p3);
        a.end_smooth = true;
        b.end_smooth = self.end_smooth;
        (a, b)
    }

    fn arclen(&self) -> f64 {
        if self.is_line {
            return self.p3.sub(self.p0).len();
        }
        let n = 16;
        let mut acc = 0.0;
        let mut prev = self.p0;
        for i in 1..=n {
            let cur = self.eval(i as f64 / n as f64);
            acc += cur.sub(prev).len();
            prev = cur;
        }
        acc
    }

    fn t_at_dist_from_start(&self, dist: f64) -> f64 {
        if dist <= 0.0 {
            return 0.0;
        }
        if self.is_line {
            let l = self.p3.sub(self.p0).len();
            return if l > 1e-9 { (dist / l).clamp(0.0, 1.0) } else { 0.0 };
        }
        let n = 48;
        let mut acc = 0.0;
        let mut prev = self.p0;
        for i in 1..=n {
            let t = i as f64 / n as f64;
            let cur = self.eval(t);
            let step = cur.sub(prev).len();
            if acc + step >= dist {
                let frac = (dist - acc) / step.max(1e-9);
                return (((i - 1) as f64) + frac) / n as f64;
            }
            acc += step;
            prev = cur;
        }
        1.0
    }

    fn t_at_dist_from_end(&self, dist: f64) -> f64 {
        if dist <= 0.0 {
            return 1.0;
        }
        if self.is_line {
            let l = self.p3.sub(self.p0).len();
            return if l > 1e-9 {
                (1.0 - dist / l).clamp(0.0, 1.0)
            } else {
                1.0
            };
        }
        let n = 48;
        let mut acc = 0.0;
        let mut prev = self.p3;
        for i in 1..=n {
            let t = 1.0 - i as f64 / n as f64;
            let cur = self.eval(t);
            let step = cur.sub(prev).len();
            if acc + step >= dist {
                let frac = (dist - acc) / step.max(1e-9);
                return 1.0 - (((i - 1) as f64) + frac) / n as f64;
            }
            acc += step;
            prev = cur;
        }
        0.0
    }

    fn bounded_entry_t_from_end(&self, target_dist: f64, max_turn_deg: f64) -> f64 {
        let max_d = target_dist.min(self.arclen() * 0.44);
        if self.is_line {
            return self.t_at_dist_from_end(max_d);
        }
        let tan0 = self.deriv(1.0).norm();
        let n = 64;
        let mut acc = 0.0;
        let mut prev = self.p3;
        for i in 1..=n {
            let t = 1.0 - i as f64 / n as f64;
            let cur = self.eval(t);
            acc += cur.sub(prev).len();
            let tc = self.deriv(t).norm();
            let turn = tan0.dot(tc).clamp(-1.0, 1.0).acos().to_degrees();
            if acc >= max_d || turn >= max_turn_deg {
                return t;
            }
            prev = cur;
        }
        0.56
    }

    fn bounded_entry_t_from_start(&self, target_dist: f64, max_turn_deg: f64) -> f64 {
        let max_d = target_dist.min(self.arclen() * 0.44);
        if self.is_line {
            return self.t_at_dist_from_start(max_d);
        }
        let tan0 = self.deriv(0.0).norm();
        let n = 64;
        let mut acc = 0.0;
        let mut prev = self.p0;
        for i in 1..=n {
            let t = i as f64 / n as f64;
            let cur = self.eval(t);
            acc += cur.sub(prev).len();
            let tc = self.deriv(t).norm();
            let turn = tan0.dot(tc).clamp(-1.0, 1.0).acos().to_degrees();
            if acc >= max_d || turn >= max_turn_deg {
                return t;
            }
            prev = cur;
        }
        0.44
    }
}

// ---------------------------------------------------------------------------
// Path <-> Segs Conversion
// ---------------------------------------------------------------------------

fn path_to_segs(path: &Path) -> Option<Vec<Seg>> {
    if !path.closed || path.nodes.len() < 2 {
        return None;
    }
    let nodes = &path.nodes;
    let n = nodes.len();
    let first_on = nodes
        .iter()
        .position(|nd| !matches!(nd.nodetype, NodeType::OffCurve))?;

    let mut segs = Vec::new();
    let mut cur = Pt::new(nodes[first_on].x, nodes[first_on].y);
    let mut off: Vec<Pt> = Vec::with_capacity(2);

    for step in 1..=n {
        let idx = (first_on + step) % n;
        let nd = &nodes[idx];
        let pt = Pt::new(nd.x, nd.y);
        if matches!(nd.nodetype, NodeType::OffCurve) {
            off.push(pt);
        } else {
            let mut seg = match off.len() {
                0 => Seg::line(cur, pt),
                1 => {
                    // Quadratic -> exact cubic degree elevation
                    let q = off[0];
                    Seg::cubic(cur, cur.lerp(q, 2.0 / 3.0), pt.lerp(q, 2.0 / 3.0), pt)
                }
                _ => Seg::cubic(cur, off[0], off[off.len() - 1], pt),
            };
            seg.end_smooth = nd.smooth;
            segs.push(seg);
            off.clear();
            cur = pt;
        }
    }
    if segs.len() < 2 {
        None
    } else {
        Some(segs)
    }
}

fn segs_to_path(segs: &[Seg], template: &Path) -> Path {
    let mut nodes: Vec<Node> = Vec::with_capacity(segs.len() * 3);
    for seg in segs {
        if seg.is_line {
            nodes.push(Node {
                x: seg.p3.x,
                y: seg.p3.y,
                nodetype: NodeType::Line,
                smooth: seg.end_smooth,
                format_specific: Default::default(),
                id: None,
            });
        } else {
            nodes.push(Node {
                x: seg.p1.x,
                y: seg.p1.y,
                nodetype: NodeType::OffCurve,
                smooth: false,
                format_specific: Default::default(),
                id: None,
            });
            nodes.push(Node {
                x: seg.p2.x,
                y: seg.p2.y,
                nodetype: NodeType::OffCurve,
                smooth: false,
                format_specific: Default::default(),
                id: None,
            });
            nodes.push(Node {
                x: seg.p3.x,
                y: seg.p3.y,
                nodetype: NodeType::Curve,
                smooth: seg.end_smooth,
                format_specific: Default::default(),
                id: None,
            });
        }
    }
    Path {
        nodes,
        closed: true,
        format_specific: template.format_specific.clone(),
        id: template.id.clone(),
    }
}

// ---------------------------------------------------------------------------
// Winding-Number Oracle & Segment-Segment Intersection
// ---------------------------------------------------------------------------

fn contour_to_poly(segs: &[Seg]) -> Vec<Pt> {
    let mut pts = Vec::with_capacity(segs.len() * 8);
    for s in segs {
        if s.is_degenerate() {
            continue;
        }
        let n = if s.is_line { 1 } else { 14 };
        for i in 0..n {
            pts.push(s.eval(i as f64 / n as f64));
        }
    }
    pts
}

fn poly_winding(pt: Pt, poly: &[Pt]) -> i32 {
    let n = poly.len();
    if n < 3 {
        return 0;
    }
    let mut wn = 0i32;
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        if a.y <= pt.y {
            if b.y > pt.y && (b.x - a.x) * (pt.y - a.y) - (pt.x - a.x) * (b.y - a.y) > 0.0 {
                wn += 1;
            }
        } else if b.y <= pt.y && (b.x - a.x) * (pt.y - a.y) - (pt.x - a.x) * (b.y - a.y) < 0.0 {
            wn -= 1;
        }
    }
    wn
}

fn total_winding(pt: Pt, polys: &[Vec<Pt>]) -> i32 {
    polys.iter().map(|p| poly_winding(pt, p)).sum()
}

fn raycast_black_thickness(p: Pt, bis: Pt, polys: &[Vec<Pt>]) -> f64 {
    let mut d = 1.5;
    while d < 320.0 {
        if total_winding(p.add(bis.mul(d)), polys) == 0 {
            return d;
        }
        d += 1.5;
    }
    320.0
}

fn raycast_overlap_thickness(p: Pt, bis: Pt, polys: &[Vec<Pt>]) -> f64 {
    let w_start = total_winding(p.add(bis.mul(1.5)), polys).abs();
    if w_start == 0 {
        return 0.0;
    }
    let mut d = 1.5;
    while d < 320.0 {
        if total_winding(p.add(bis.mul(d)), polys).abs() < w_start {
            return d;
        }
        d += 1.5;
    }
    320.0
}

fn bboxes_overlap(a: (f64, f64, f64, f64), b: (f64, f64, f64, f64), pad: f64) -> bool {
    a.0 <= b.2 + pad && a.2 + pad >= b.0 && a.1 <= b.3 + pad && a.3 + pad >= b.1
}

/// Inclusive `[0.0, 1.0]` segment-segment intersection (AABB-culled + Newton refined).
fn seg_intersect_inclusive(s1: &Seg, s2: &Seg) -> Vec<(f64, f64, Pt)> {
    if !bboxes_overlap(s1.bbox(), s2.bbox(), 1.0) {
        return Vec::new();
    }
    if s1.is_line && s2.is_line {
        let da = s1.p3.sub(s1.p0);
        let db = s2.p3.sub(s2.p0);
        let denom = da.cross(db);
        if denom.abs() < 1e-9 {
            return Vec::new();
        }
        let r = s2.p0.sub(s1.p0);
        let u = r.cross(db) / denom;
        let v = r.cross(da) / denom;
        if (-1e-4..=1.0 + 1e-4).contains(&u) && (-1e-4..=1.0 + 1e-4).contains(&v) {
            let uc = u.clamp(0.0, 1.0);
            let vc = v.clamp(0.0, 1.0);
            return vec![(uc, vc, s1.eval(uc))];
        }
        return Vec::new();
    }

    let n1 = if s1.is_line { 1 } else { 28 };
    let n2 = if s2.is_line { 1 } else { 28 };
    let pts1: Vec<Pt> = (0..=n1).map(|i| s1.eval(i as f64 / n1 as f64)).collect();
    let pts2: Vec<Pt> = (0..=n2).map(|j| s2.eval(j as f64 / n2 as f64)).collect();
    let mut hits: Vec<(f64, f64, Pt)> = Vec::new();

    for i in 0..n1 {
        let a0 = pts1[i];
        let da = pts1[i + 1].sub(a0);
        for j in 0..n2 {
            let b0 = pts2[j];
            let db = pts2[j + 1].sub(b0);
            let denom = da.cross(db);
            if denom.abs() < 1e-9 {
                continue;
            }
            let r = b0.sub(a0);
            let u = r.cross(db) / denom;
            let v = r.cross(da) / denom;
            if (-1e-3..=1.0 + 1e-3).contains(&u) && (-1e-3..=1.0 + 1e-3).contains(&v) {
                let mut t1 = (i as f64 + u.clamp(0.0, 1.0)) / n1 as f64;
                let mut t2 = (j as f64 + v.clamp(0.0, 1.0)) / n2 as f64;
                for _ in 0..7 {
                    let p1 = s1.eval(t1);
                    let d1 = s1.deriv(t1);
                    let p2 = s2.eval(t2);
                    let d2 = s2.deriv(t2);
                    let fx = p1.x - p2.x;
                    let fy = p1.y - p2.y;
                    let det = d1.x * (-d2.y) - (-d2.x) * d1.y;
                    if det.abs() < 1e-12 {
                        break;
                    }
                    let dt1 = (fx * (-d2.y) - (-d2.x) * fy) / det;
                    let dt2 = (d1.x * fy - fx * d1.y) / det;
                    t1 -= dt1;
                    t2 -= dt2;
                    if dt1.abs() + dt2.abs() < 1e-9 {
                        break;
                    }
                }
                if (-1e-4..=1.0 + 1e-4).contains(&t1) && (-1e-4..=1.0 + 1e-4).contains(&t2) {
                    let t1c = t1.clamp(0.0, 1.0);
                    let t2c = t2.clamp(0.0, 1.0);
                    let p = s1.eval(t1c);
                    if hits.iter().all(|h| p.sub(h.2).len() > 2.0) {
                        hits.push((t1c, t2c, p));
                    }
                }
            }
        }
    }
    hits
}

fn edge_white_side(seg: &Seg, t: f64, polys: &[Vec<Pt>]) -> i32 {
    let pt = seg.eval(t);
    let d = seg.deriv(t).norm();
    let w_r = total_winding(pt.add(d.perp_right().mul(1.5)), polys);
    let w_l = total_winding(pt.add(d.perp_left().mul(1.5)), polys);
    if w_r == 0 && w_l != 0 {
        1
    } else if w_l == 0 && w_r != 0 {
        -1
    } else {
        0
    }
}

fn is_buried_general(seg: &Seg, t: f64, white_side: i32, polys: &[Vec<Pt>]) -> bool {
    let d = seg.deriv(t).norm();
    let side_v = if white_side == 1 {
        d.perp_right()
    } else {
        d.perp_left()
    };
    total_winding(seg.eval(t).add(side_v.mul(1.3)), polys) != 0
}

fn buried_fwd(seg: &Seg, t_start: f64, white_side: i32, polys: &[Vec<Pt>]) -> f64 {
    let steps = 48;
    let mut acc = 0.0;
    let mut prev = seg.eval(t_start);
    for i in 1..=steps {
        let t = t_start + (1.0 - t_start) * (i as f64 / steps as f64);
        let t_prev = t_start + (1.0 - t_start) * ((i - 1) as f64 / steps as f64);
        let cur = seg.eval(t);
        if !is_buried_general(seg, 0.5 * (t + t_prev), white_side, polys) {
            break;
        }
        acc += cur.sub(prev).len();
        prev = cur;
    }
    acc
}

fn buried_bwd(seg: &Seg, t_end: f64, white_side: i32, polys: &[Vec<Pt>]) -> f64 {
    let steps = 48;
    let mut acc = 0.0;
    let mut prev = seg.eval(t_end);
    for i in 1..=steps {
        let t = t_end * (1.0 - i as f64 / steps as f64);
        let t_prev = t_end * (1.0 - (i - 1) as f64 / steps as f64);
        let cur = seg.eval(t);
        if !is_buried_general(seg, 0.5 * (t + t_prev), white_side, polys) {
            break;
        }
        acc += cur.sub(prev).len();
        prev = cur;
    }
    acc
}

// ---------------------------------------------------------------------------
// Candidate Detection & Cross-Station Sync Keys
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum TrapKey {
    /// On-vertex concave corner between `s_in` and `s_out` on contour `c`.
    Vertex { c: usize, s_in: usize, s_out: usize },
    /// Segment-segment crossing between `(ca, sa)` (incoming) and `(cb, sb)` (outgoing).
    Crossing {
        ca: usize,
        sa: usize,
        cb: usize,
        sb: usize,
        rank: usize,
    },
}

#[derive(Debug, Clone)]
struct CandidateCorner {
    key: TrapKey,
    p: Pt,
    angle_deg: f64,
    bis: Pt,
    u1: Pt,
    u2: Pt,
    ws: i32,
    // For Crossing:
    ta: f64,
    tb: f64,
    // For Vertex with optional 0u join placeholder between s_in and s_out:
    zero_join_idx: Option<usize>,
}

fn detect_candidates(
    contours: &[Vec<Seg>],
    polys: &[Vec<Pt>],
    max_angle_deg: f64,
) -> Vec<CandidateCorner> {
    let mut out: Vec<CandidateCorner> = Vec::new();

    // Pass A: On-vertex concave corners (skipping 0u pen.rs join placeholders!)
    for (c_idx, contour) in contours.iter().enumerate() {
        let m = contour.len();
        let non_deg: Vec<usize> = (0..m).filter(|&i| !contour[i].is_degenerate()).collect();
        if non_deg.len() < 2 {
            continue;
        }
        for k in 0..non_deg.len() {
            let s_in_idx = non_deg[k];
            let s_out_idx = non_deg[(k + 1) % non_deg.len()];
            let s_in = &contour[s_in_idx];
            let s_out = &contour[s_out_idx];
            let p = s_in.p3;
            if p.sub(s_out.p0).len() > 1e-2 {
                continue;
            }
            let d_in = s_in.deriv(1.0).norm();
            let d_out = s_out.deriv(0.0).norm();
            let cr = d_in.cross(d_out);
            if cr.abs() < 1e-4 {
                continue;
            }
            let ws = edge_white_side(s_in, 0.90, polys);
            if ws == 0 {
                continue;
            }
            if (ws == 1 && cr >= 0.0) || (ws == -1 && cr <= 0.0) {
                continue;
            }
            let u1 = d_in.mul(-1.0);
            let u2 = d_out;
            let ang = u1.dot(u2).clamp(-1.0, 1.0).acos().to_degrees();
            if ang >= max_angle_deg || ang < 2.0 {
                continue;
            }
            let wb = u1.add(u2).norm();
            if wb.len() < 1e-6 {
                continue;
            }
            let bb = wb.mul(-1.0);
            if total_winding(p.add(wb.mul(2.5)), polys) != 0 {
                continue;
            }
            if total_winding(p.add(bb.mul(2.5)), polys) == 0 {
                continue;
            }
            let zero_join_idx = if (s_in_idx + 1) % m != s_out_idx {
                Some((s_in_idx + 1) % m)
            } else {
                None
            };
            out.push(CandidateCorner {
                key: TrapKey::Vertex {
                    c: c_idx,
                    s_in: s_in_idx,
                    s_out: s_out_idx,
                },
                p,
                angle_deg: ang,
                bis: bb,
                u1,
                u2,
                ws,
                ta: 1.0,
                tb: 0.0,
                zero_join_idx,
            });
        }
    }

    // Pass B: Segment-segment crossings (self & cross-contour)
    let mut pair_counts: HashMap<(usize, usize, usize, usize), usize> = HashMap::new();
    let num_c = contours.len();
    for c1 in 0..num_c {
        let m1 = contours[c1].len();
        for s1_idx in 0..m1 {
            let seg1 = &contours[c1][s1_idx];
            if seg1.is_degenerate() {
                continue;
            }
            for c2 in c1..num_c {
                let m2 = contours[c2].len();
                let s2_start = if c1 == c2 { s1_idx + 1 } else { 0 };
                for s2_idx in s2_start..m2 {
                    if c1 == c2 && (s2_idx == s1_idx + 1 || (s1_idx == 0 && s2_idx == m1 - 1)) {
                        continue;
                    }
                    let seg2 = &contours[c2][s2_idx];
                    if seg2.is_degenerate() {
                        continue;
                    }
                    for (t1, t2, p) in seg_intersect_inclusive(seg1, seg2) {
                        if out.iter().any(|c| p.sub(c.p).len() < 2.0) {
                            continue;
                        }
                        if c1 == c2
                            && seg1.p3.sub(seg2.p0).len() < 1e-2
                            && p.sub(seg1.p3).len() < 1e-2
                        {
                            continue;
                        }
                        let d1 = seg1.deriv(t1).norm();
                        let d2 = seg2.deriv(t2).norm();
                        for (ca, sa, s_in, ta, d_in, cb, sb, s_out, tb, d_out) in [
                            (c1, s1_idx, seg1, t1, d1, c2, s2_idx, seg2, t2, d2),
                            (c2, s2_idx, seg2, t2, d2, c1, s1_idx, seg1, t1, d1),
                        ] {
                            let ws_a = edge_white_side(s_in, (ta - 0.025).max(0.0), polys);
                            let ws_b = edge_white_side(s_out, (tb + 0.025).min(1.0), polys);
                            if ws_a == 0 || ws_b == 0 || ws_a != ws_b {
                                continue;
                            }
                            let cr = d_in.cross(d_out);
                            if (ws_a == 1 && cr >= -1e-4) || (ws_a == -1 && cr <= 1e-4) {
                                continue;
                            }
                            let u1 = d_in.mul(-1.0);
                            let u2 = d_out;
                            let ang = u1.dot(u2).clamp(-1.0, 1.0).acos().to_degrees();
                            if ang >= max_angle_deg || ang < 2.0 {
                                continue;
                            }
                            let wb = u1.add(u2).norm();
                            if wb.len() < 1e-6 {
                                continue;
                            }
                            let bb = wb.mul(-1.0);
                            if total_winding(p.add(wb.mul(2.5)), polys) != 0 {
                                continue;
                            }
                            if total_winding(p.add(bb.mul(2.5)), polys) == 0 {
                                continue;
                            }
                            let rank_entry = pair_counts.entry((ca, sa, cb, sb)).or_insert(0);
                            let rank = *rank_entry;
                            *rank_entry += 1;
                            out.push(CandidateCorner {
                                key: TrapKey::Crossing {
                                    ca,
                                    sa,
                                    cb,
                                    sb,
                                    rank,
                                },
                                p,
                                angle_deg: ang,
                                bis: bb,
                                u1,
                                u2,
                                ws: ws_a,
                                ta,
                                tb,
                                zero_join_idx: None,
                            });
                            break;
                        }
                    }
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
struct PlannedPocket {
    key: TrapKey,
    p: Pt,
    c1: Pt,
    c2: Pt,
    bis: Pt,
    owners: HashSet<(usize, usize)>,
    poly: Vec<Pt>,
}

fn angle_ramp(angle_deg: f64, threshold_deg: f64) -> f64 {
    if angle_deg >= threshold_deg || angle_deg < 3.0 {
        return 0.0;
    }
    let span = (threshold_deg - 30.0).max(15.0);
    let u = ((threshold_deg - angle_deg) / span).clamp(0.0, 1.0);
    u.powf(1.25)
}

fn build_trap_geometry_on_contours(
    contours: &[Vec<Seg>],
    polys: &[Vec<Pt>],
    cands: &[CandidateCorner],
    active_keys: &HashSet<TrapKey>,
    forced_bystanders: &HashSet<(TrapKey, usize, usize)>,
    params: EffectiveInktrapParams,
) -> (Vec<Vec<Seg>>, HashSet<(TrapKey, usize, usize)>) {
    let mut edits: HashMap<(usize, usize), Vec<(f64, f64, Vec<Seg>)>> = HashMap::new();
    let mut pockets: Vec<PlannedPocket> = Vec::new();
    let mut observed_bystanders: HashSet<(TrapKey, usize, usize)> = HashSet::new();
    let mut handled_keys: HashSet<TrapKey> = HashSet::new();

    for cand in cands {
        if !active_keys.contains(&cand.key) {
            continue;
        }
        handled_keys.insert(cand.key.clone());
        let rmp = angle_ramp(cand.angle_deg, params.angle_threshold);
        let is_collapsed = rmp <= 1e-5 || params.max_depth <= 1e-4;

        match cand.key {
            TrapKey::Vertex { c, s_in, s_out } => {
                let seg_in = &contours[c][s_in];
                let seg_out = &contours[c][s_out];
                let p = cand.p;

                if is_collapsed {
                    let c_in = Seg::cubic(p, p, p, p);
                    let f_cap = Seg::line(p, p);
                    let c_out = Seg::cubic(p, p, p, p);
                    if let Some(z_idx) = cand.zero_join_idx {
                        edits.entry((c, s_in)).or_default().push((1.0, 1.0, vec![c_in]));
                        edits.entry((c, z_idx)).or_default().push((0.0, 1.0, vec![f_cap]));
                        edits.entry((c, s_out)).or_default().push((0.0, 0.0, vec![c_out]));
                    } else {
                        edits
                            .entry((c, s_in))
                            .or_default()
                            .push((1.0, 1.0, vec![c_in, f_cap]));
                        edits.entry((c, s_out)).or_default().push((0.0, 0.0, vec![c_out]));
                    }
                    continue;
                }

                let d_sil = raycast_black_thickness(p, cand.bis, polys);
                let depth = (params.max_depth * rmp).min(d_sil * 0.44);
                let mut cap_w = params.max_cap_width * rmp.powf(0.7);
                let entry_l = params.max_entry_length * (0.45 + 0.55 * rmp);

                let t_s1 = seg_in.bounded_entry_t_from_end(entry_l, MAX_TURN_DEG);
                let t_s2 = seg_out.bounded_entry_t_from_start(entry_l, MAX_TURN_DEG);
                let s1 = seg_in.eval(t_s1);
                let s2 = seg_out.eval(t_s2);
                cap_w = cap_w.min(s2.sub(s1).len() * 0.62);

                let mut cap_dir = cand.bis.perp_right();
                if cap_dir.dot(cand.u2.sub(cand.u1)) < 0.0 {
                    cap_dir = cap_dir.mul(-1.0);
                }
                let cap_c = p.add(cand.bis.mul(depth));
                let c1 = cap_c.add(cap_dir.mul(-cap_w * 0.5));
                let c2 = cap_c.add(cap_dir.mul(cap_w * 0.5));

                let tan1 = seg_in.deriv(t_s1).norm();
                let tan2 = seg_out.deriv(t_s2).norm();
                let l_in = p.sub(s1).len();
                let l_out = s2.sub(p).len();
                let d1 = c1.sub(s1).len();
                let d2 = c2.sub(s2).len();

                let curve_in = Seg::cubic(
                    s1,
                    s1.add(tan1.mul((d1 * 0.52).min(l_in * 0.65))),
                    c1.sub(cand.bis.mul(d1 * 0.30)),
                    c1,
                );
                let flat_cap = Seg::line(c1, c2);
                let curve_out = Seg::cubic(
                    c2,
                    c2.sub(cand.bis.mul(d2 * 0.30)),
                    s2.sub(tan2.mul((d2 * 0.52).min(l_out * 0.65))),
                    s2,
                );

                if let Some(z_idx) = cand.zero_join_idx {
                    edits
                        .entry((c, s_in))
                        .or_default()
                        .push((t_s1, 1.0, vec![curve_in]));
                    edits
                        .entry((c, z_idx))
                        .or_default()
                        .push((0.0, 1.0, vec![flat_cap]));
                    edits
                        .entry((c, s_out))
                        .or_default()
                        .push((0.0, t_s2, vec![curve_out]));
                } else {
                    edits
                        .entry((c, s_in))
                        .or_default()
                        .push((t_s1, 1.0, vec![curve_in, flat_cap]));
                    edits
                        .entry((c, s_out))
                        .or_default()
                        .push((0.0, t_s2, vec![curve_out]));
                }

                let mut owners = HashSet::new();
                owners.insert((c, s_in));
                owners.insert((c, s_out));
                if let Some(z_idx) = cand.zero_join_idx {
                    owners.insert((c, z_idx));
                }
                pockets.push(PlannedPocket {
                    key: cand.key.clone(),
                    p,
                    c1,
                    c2,
                    bis: cand.bis,
                    owners,
                    poly: build_buffered_pocket_poly(
                        p,
                        cap_c,
                        cand.bis,
                        cap_dir,
                        cap_w,
                        &curve_in,
                        &curve_out,
                        s1,
                        s2,
                    ),
                });
            }
            TrapKey::Crossing { ca, sa, cb, sb, .. } => {
                let seg_a = &contours[ca][sa];
                let seg_b = &contours[cb][sb];
                let p = cand.p;

                if is_collapsed {
                    let c_in = Seg::cubic(p, p, p, p);
                    let f_cap = Seg::line(p, p);
                    let c_out = Seg::cubic(p, p, p, p);
                    edits.entry((ca, sa)).or_default().push((
                        cand.ta,
                        cand.ta,
                        vec![c_in, f_cap, Seg::line(p, p)],
                    ));
                    edits.entry((cb, sb)).or_default().push((
                        cand.tb,
                        cand.tb,
                        vec![Seg::line(p, p), f_cap, c_out],
                    ));
                    continue;
                }

                let mut cap_dir = cand.bis.perp_right();
                if cap_dir.dot(cand.u2.sub(cand.u1)) < 0.0 {
                    cap_dir = cap_dir.mul(-1.0);
                }
                let d_sil = raycast_black_thickness(p, cand.bis, polys);
                let d_ovl = raycast_overlap_thickness(p, cand.bis, polys);
                let mut depth = (params.max_depth * rmp).min(d_sil * 0.44).min(d_ovl * 0.72);
                let mut cap_w = params.max_cap_width * rmp.powf(0.7);
                let mut entry_l = params.max_entry_length * (0.45 + 0.55 * rmp);

                let mut avail_a = buried_fwd(seg_a, cand.ta, cand.ws, polys);
                let mut avail_b = buried_bwd(seg_b, cand.tb, cand.ws, polys);

                // Shared-edge convergence budget against other active crossings on the same segment
                for other in cands {
                    if !active_keys.contains(&other.key) || other.key == cand.key {
                        continue;
                    }
                    if let TrapKey::Crossing {
                        ca: oca,
                        sa: osa,
                        cb: ocb,
                        sb: osb,
                        ..
                    } = other.key
                    {
                        if oca == ca && osa == sa && other.ta > cand.ta {
                            avail_a = avail_a.min((other.ta - cand.ta) * seg_a.arclen() * 0.45);
                        }
                        if ocb == ca && osb == sa && other.tb > cand.ta {
                            avail_a = avail_a.min((other.tb - cand.ta) * seg_a.arclen() * 0.45);
                        }
                        if oca == cb && osa == sb && other.ta < cand.tb {
                            avail_b = avail_b.min((cand.tb - other.ta) * seg_b.arclen() * 0.45);
                        }
                        if ocb == cb && osb == sb && other.tb < cand.tb {
                            avail_b = avail_b.min((cand.tb - other.tb) * seg_b.arclen() * 0.45);
                        }
                    }
                }

                let cos_h = (cand.angle_deg * 0.5).to_radians().cos().max(0.25);
                let max_b = avail_a.min(avail_b) * 0.86;
                let need = (depth / cos_h) + cap_w * 0.60;
                if need > max_b && need > 1e-6 {
                    let sc = (max_b / need).clamp(0.0, 1.0);
                    depth *= sc;
                    cap_w *= sc;
                    entry_l *= sc.max(0.45);
                }

                let (a_pre, a_post) = seg_a.split(cand.ta);
                let (b_pre, b_post) = seg_b.split(cand.tb);
                let t_s1 = cand.ta * a_pre.bounded_entry_t_from_end(entry_l, MAX_TURN_DEG);
                let t_s2 =
                    cand.tb + (1.0 - cand.tb) * b_post.bounded_entry_t_from_start(entry_l, MAX_TURN_DEG);
                let s1 = seg_a.eval(t_s1);
                let s2 = seg_b.eval(t_s2);
                cap_w = cap_w.min(s2.sub(s1).len() * 0.62);

                let tuck_d = (depth / cos_h) + cap_w * 0.60;
                let t_tuck_a =
                    cand.ta + (1.0 - cand.ta) * a_post.t_at_dist_from_start(tuck_d.min(avail_a * 0.90));
                let t_tuck_b = cand.tb * b_pre.t_at_dist_from_end(tuck_d.min(avail_b * 0.90));

                let cap_c = p.add(cand.bis.mul(depth));
                let c1 = cap_c.add(cap_dir.mul(-cap_w * 0.5));
                let c2 = cap_c.add(cap_dir.mul(cap_w * 0.5));
                let tan1 = seg_a.deriv(t_s1).norm();
                let tan2 = seg_b.deriv(t_s2).norm();
                let l_in = p.sub(s1).len();
                let l_out = s2.sub(p).len();
                let d1 = c1.sub(s1).len();
                let d2 = c2.sub(s2).len();

                let curve_in = Seg::cubic(
                    s1,
                    s1.add(tan1.mul((d1 * 0.52).min(l_in * 0.65))),
                    c1.sub(cand.bis.mul(d1 * 0.30)),
                    c1,
                );
                let flat_cap = Seg::line(c1, c2);
                let curve_out = Seg::cubic(
                    c2,
                    c2.sub(cand.bis.mul(d2 * 0.30)),
                    s2.sub(tan2.mul((d2 * 0.52).min(l_out * 0.65))),
                    s2,
                );

                edits.entry((ca, sa)).or_default().push((
                    t_s1,
                    t_tuck_a,
                    vec![curve_in, flat_cap, Seg::line(c2, seg_a.eval(t_tuck_a))],
                ));
                edits.entry((cb, sb)).or_default().push((
                    t_tuck_b,
                    t_s2,
                    vec![Seg::line(seg_b.eval(t_tuck_b), c1), flat_cap, curve_out],
                ));

                let mut owners = HashSet::new();
                owners.insert((ca, sa));
                owners.insert((cb, sb));
                pockets.push(PlannedPocket {
                    key: cand.key.clone(),
                    p,
                    c1,
                    c2,
                    bis: cand.bis,
                    owners,
                    poly: build_buffered_pocket_poly(
                        p,
                        cap_c,
                        cand.bis,
                        cap_dir,
                        cap_w,
                        &curve_in,
                        &curve_out,
                        s1,
                        s2,
                    ),
                });
            }
        }
    }

    // CW-276: Emit zero-depth collapsed slots for any `active_keys` absent from `cands`
    // in this station (e.g., stations where angle >= 115°, corner is straight/convex,
    // or two segments no longer cross) so VF topology remains 100% compatible.
    let mut missing_keys: Vec<&TrapKey> = active_keys
        .iter()
        .filter(|k| !handled_keys.contains(*k))
        .collect();
    missing_keys.sort();
    for key in missing_keys {
        match key {
            TrapKey::Vertex { c, s_in, s_out } => {
                let Some(contour) = contours.get(*c) else {
                    continue;
                };
                if *s_in >= contour.len() || *s_out >= contour.len() {
                    continue;
                }
                let p = contour[*s_in].p3;
                let c_in = Seg::cubic(p, p, p, p);
                let f_cap = Seg::line(p, p);
                let c_out = Seg::cubic(p, p, p, p);
                let m = contour.len();
                let next_after_in = (*s_in + 1) % m;
                let zero_join_idx =
                    if next_after_in != *s_out && contour[next_after_in].is_degenerate() {
                        Some(next_after_in)
                    } else {
                        None
                    };
                if let Some(z_idx) = zero_join_idx {
                    edits
                        .entry((*c, *s_in))
                        .or_default()
                        .push((1.0, 1.0, vec![c_in]));
                    edits
                        .entry((*c, z_idx))
                        .or_default()
                        .push((0.0, 1.0, vec![f_cap]));
                    edits
                        .entry((*c, *s_out))
                        .or_default()
                        .push((0.0, 0.0, vec![c_out]));
                } else {
                    edits
                        .entry((*c, *s_in))
                        .or_default()
                        .push((1.0, 1.0, vec![c_in, f_cap]));
                    edits
                        .entry((*c, *s_out))
                        .or_default()
                        .push((0.0, 0.0, vec![c_out]));
                }
            }
            TrapKey::Crossing {
                ca,
                sa,
                cb,
                sb,
                rank,
            } => {
                let Some(seg_a) = contours.get(*ca).and_then(|c| c.get(*sa)) else {
                    continue;
                };
                let Some(seg_b) = contours.get(*cb).and_then(|c| c.get(*sb)) else {
                    continue;
                };
                let ta = (0.5 + (*rank as f64) * 0.01).clamp(0.1, 0.9);
                let tb = (0.5 + (*rank as f64) * 0.01).clamp(0.1, 0.9);
                let pa = seg_a.eval(ta);
                let pb = seg_b.eval(tb);
                edits.entry((*ca, *sa)).or_default().push((
                    ta,
                    ta,
                    vec![
                        Seg::cubic(pa, pa, pa, pa),
                        Seg::line(pa, pa),
                        Seg::line(pa, pa),
                    ],
                ));
                edits.entry((*cb, *sb)).or_default().push((
                    tb,
                    tb,
                    vec![
                        Seg::line(pb, pb),
                        Seg::line(pb, pb),
                        Seg::cubic(pb, pb, pb, pb),
                    ],
                ));
            }
        }
    }

    // Pass C: Universal Multi-Party Bystander Detours (including curved cubics & cross-station sync)
    let n_scan = 120usize;
    for pocket in &pockets {
        let b1_base = pocket.c1.add(pocket.bis.mul(BYSTANDER_MARGIN));
        let b2_base = pocket.c2.add(pocket.bis.mul(BYSTANDER_MARGIN));
        let cap_depth = pocket.c1.sub(pocket.p).dot(pocket.bis) + BYSTANDER_MARGIN;

        for (c_idx, contour) in contours.iter().enumerate() {
            for (s_idx, seg) in contour.iter().enumerate() {
                if seg.is_degenerate() || pocket.owners.contains(&(c_idx, s_idx)) {
                    continue;
                }
                let mut inside_ts: Vec<f64> = Vec::new();
                for i in 0..=n_scan {
                    let t = i as f64 / n_scan as f64;
                    if poly_winding(seg.eval(t), &pocket.poly) != 0 {
                        inside_ts.push(t);
                    }
                }
                let b_key = (pocket.key.clone(), c_idx, s_idx);
                if inside_ts.is_empty() {
                    if forced_bystanders.contains(&b_key) {
                        // Span-preserving collapsed bystander slot for VF compatibility
                        let t0 = 0.35;
                        let t1 = 0.65;
                        let (_, rem) = seg.split(t0);
                        let (mid, _) = rem.split((t1 - t0) / (1.0 - t0));
                        let q1 = seg.eval(t0);
                        let q2 = seg.eval(t1);
                        edits.entry((c_idx, s_idx)).or_default().push((
                            t0,
                            t1,
                            vec![Seg::line(q1, q1), mid, Seg::line(q2, q2)],
                        ));
                    }
                    continue;
                }

                observed_bystanders.insert(b_key);
                let p0_in = inside_ts.first().copied().unwrap_or(1.0) <= 1e-6;
                let p3_in = inside_ts.last().copied().unwrap_or(0.0) >= 1.0 - 1e-6;
                let push_pt = |pt: Pt| -> Pt {
                    let u = pt.sub(pocket.p).dot(pocket.bis);
                    pt.add(pocket.bis.mul((cap_depth - u).max(0.0)))
                };

                if !p0_in && !p3_in {
                    let min_t = inside_ts[0];
                    let max_t = *inside_ts.last().unwrap();
                    let mut t_in = (min_t - 1.5 / n_scan as f64).max(0.005);
                    let mut t_out = (max_t + 1.5 / n_scan as f64).min(0.995);
                    while t_in < min_t && total_winding(seg.eval(t_in), polys) == 0 {
                        t_in += 0.5 / n_scan as f64;
                    }
                    while t_out > max_t && total_winding(seg.eval(t_out), polys) == 0 {
                        t_out -= 0.5 / n_scan as f64;
                    }
                    let p_in = seg.eval(t_in);
                    let p_out = seg.eval(t_out);
                    let (b1, b2) = if b2_base.sub(b1_base).dot(p_out.sub(p_in)) >= 0.0 {
                        (b1_base, b2_base)
                    } else {
                        (b2_base, b1_base)
                    };
                    edits.entry((c_idx, s_idx)).or_default().push((
                        t_in,
                        t_out,
                        vec![
                            Seg::line(p_in, b1),
                            Seg::straight_matching_type(b1, b2, seg.is_line),
                            Seg::line(b2, p_out),
                        ],
                    ));
                } else if p0_in && !p3_in {
                    let t_out = (*inside_ts.last().unwrap() + 1.5 / n_scan as f64).min(0.995);
                    let p_start = push_pt(seg.p0);
                    let p_out = seg.eval(t_out);
                    let b_near = if p_out.sub(b1_base).len() < p_out.sub(b2_base).len() {
                        b1_base
                    } else {
                        b2_base
                    };
                    // CW-276: Normalize bystander output to [T, Line, T, Line, tail(T)] (5 segments)
                    // so all 4 bystander branches + forced_bystanders remain VF-compatible.
                    edits.entry((c_idx, s_idx)).or_default().push((
                        0.0,
                        t_out,
                        vec![
                            Seg::straight_matching_type(p_start, p_start, seg.is_line),
                            Seg::line(p_start, b_near),
                            Seg::straight_matching_type(b_near, b_near, seg.is_line),
                            Seg::line(b_near, p_out),
                        ],
                    ));
                } else if p3_in && !p0_in {
                    let t_in = (inside_ts[0] - 1.5 / n_scan as f64).max(0.005);
                    let p_in = seg.eval(t_in);
                    let p_end = push_pt(seg.p3);
                    let b_near = if p_in.sub(b1_base).len() < p_in.sub(b2_base).len() {
                        b1_base
                    } else {
                        b2_base
                    };
                    // CW-276: Normalize bystander output to [prefix(T), Line, T, Line, T] (5 segments).
                    edits.entry((c_idx, s_idx)).or_default().push((
                        t_in,
                        1.0,
                        vec![
                            Seg::line(p_in, b_near),
                            Seg::straight_matching_type(b_near, b_near, seg.is_line),
                            Seg::line(b_near, p_end),
                            Seg::straight_matching_type(p_end, p_end, seg.is_line),
                        ],
                    ));
                } else {
                    let p_start = push_pt(seg.p0);
                    let p_end = push_pt(seg.p3);
                    // CW-276: Normalize bystander output to [T, Line, T, Line, T] (5 segments).
                    edits.entry((c_idx, s_idx)).or_default().push((
                        0.0,
                        1.0,
                        vec![
                            Seg::straight_matching_type(p_start, p_start, seg.is_line),
                            Seg::line(p_start, p_start),
                            Seg::straight_matching_type(p_start, p_end, seg.is_line),
                            Seg::line(p_end, p_end),
                            Seg::straight_matching_type(p_end, p_end, seg.is_line),
                        ],
                    ));
                }
            }
        }
    }

    // CW-274 / CW-285: For any forced bystander whose pocket key had no pocket emitted in this
    // station, collect & deterministically sort by `(c_idx, s_idx, key)` and assign `k` disjoint
    // sub-intervals inside `(0.1..0.9)` when multiple absent forced bystanders target the same
    // segment, so VF topology matches across all stations without overlapping intervals.
    let mut absent_forced_by_seg: BTreeMap<(usize, usize), Vec<&TrapKey>> = BTreeMap::new();
    for (key, c_idx, s_idx) in forced_bystanders {
        if pockets.iter().any(|p| &p.key == key) {
            continue;
        }
        let Some(seg) = contours.get(*c_idx).and_then(|c| c.get(*s_idx)) else {
            continue;
        };
        if seg.is_degenerate() {
            continue;
        }
        absent_forced_by_seg
            .entry((*c_idx, *s_idx))
            .or_default()
            .push(key);
    }
    for ((c_idx, s_idx), mut keys) in absent_forced_by_seg {
        keys.sort();
        let seg = &contours[c_idx][s_idx];
        let k = keys.len();
        for idx in 0..k {
            let (t0, t1) = if k == 1 {
                (0.35, 0.65)
            } else {
                let slot_w = 0.8 / (k as f64);
                let start = 0.1 + (idx as f64) * slot_w;
                let a = start + slot_w * 0.15;
                let b = start + slot_w * 0.85;
                (a, b)
            };
            let (_, rem) = seg.split(t0);
            let (mid, _) = rem.split((t1 - t0) / (1.0 - t0).max(1e-9));
            let q1 = seg.eval(t0);
            let q2 = seg.eval(t1);
            edits.entry((c_idx, s_idx)).or_default().push((
                t0,
                t1,
                vec![Seg::line(q1, q1), mid, Seg::line(q2, q2)],
            ));
        }
    }

    // Splice sorted edits into each segment via De Casteljau subdivision
    let mut out_contours: Vec<Vec<Seg>> = Vec::with_capacity(contours.len());
    for (c_idx, contour) in contours.iter().enumerate() {
        let mut new_c: Vec<Seg> = Vec::with_capacity(contour.len() + 8);
        for (s_idx, seg) in contour.iter().enumerate() {
            let Some(mut seg_edits) = edits.remove(&(c_idx, s_idx)) else {
                new_c.push(*seg);
                continue;
            };
            // CW-285: Tie-break equal `t0` by `t1` so point edits at `t0 == 1.0` stay ordered
            // cleanly after any interval ending at `t1 == 1.0`.
            seg_edits.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
            let mut cur_seg = Some(*seg);
            let mut cur_t0 = 0.0f64;

            for (mut t0, t1, mid_segs) in seg_edits {
                let Some(cs) = cur_seg else {
                    // CW-285: Trailing point edits at `(1.0, 1.0)` (e.g. collapsed vertex inktrap
                    // after a bystander edit ending at `t1 = 1.0`) must still be emitted!
                    if t0 >= 1.0 - 1e-5 && t1 >= 1.0 - 1e-5 {
                        new_c.extend(mid_segs);
                    }
                    continue;
                };
                // CW-278: Skip non-point intervals already consumed by an earlier edit
                // so `cur_t0` remains strictly monotonic and never rewinds backward.
                if t1 > t0 && t1 <= cur_t0 + 1e-5 {
                    continue;
                }
                let rem = if t0 > 1e-5 {
                    if t0 < cur_t0 + 1e-5 {
                        t0 = cur_t0 + 1e-5;
                    }
                    let loc_t0 = ((t0 - cur_t0) / (1.0 - cur_t0).max(1e-9)).clamp(0.0, 1.0);
                    let (prefix, rest) = cs.split(loc_t0);
                    new_c.push(prefix);
                    rest
                } else {
                    t0 = cur_t0;
                    cs
                };
                new_c.extend(mid_segs);
                if t1 >= 1.0 - 1e-5 {
                    // CW-285: Do not `break` — set `cur_seg = None` and keep iterating so
                    // trailing `(1.0, 1.0)` point edits still emit `mid_segs`.
                    cur_seg = None;
                    cur_t0 = 1.0;
                    continue;
                }
                let loc_t1 = ((t1 - t0) / (1.0 - t0).max(1e-9)).clamp(0.0, 1.0);
                let (_, tail) = rem.split(loc_t1);
                cur_seg = Some(tail);
                cur_t0 = cur_t0.max(t1).max(t0);
            }
            if let Some(tail) = cur_seg {
                new_c.push(tail);
            }
        }
        out_contours.push(new_c);
    }

    (out_contours, observed_bystanders)
}

#[allow(clippy::too_many_arguments)]
fn build_buffered_pocket_poly(
    p: Pt,
    cap_c: Pt,
    bis: Pt,
    cap_dir: Pt,
    cap_w: f64,
    curve_in: &Seg,
    curve_out: &Seg,
    s1: Pt,
    s2: Pt,
) -> Vec<Pt> {
    let c1_buf = cap_c.add(bis.mul(2.0)).add(cap_dir.mul(-(cap_w * 0.5 + 2.2)));
    let c2_buf = cap_c.add(bis.mul(2.0)).add(cap_dir.mul(cap_w * 0.5 + 2.2));
    let mut poly = Vec::with_capacity(26);
    poly.push(p);
    poly.push(s1);
    for k in 1..10 {
        poly.push(curve_in.eval(k as f64 / 10.0).add(cap_dir.mul(-1.8)));
    }
    poly.push(c1_buf);
    poly.push(c2_buf);
    for k in 1..10 {
        poly.push(curve_out.eval(k as f64 / 10.0).add(cap_dir.mul(1.8)));
    }
    poly.push(s2);
    let mut area2 = 0.0;
    for i in 0..poly.len() {
        let a = poly[i];
        let b = poly[(i + 1) % poly.len()];
        area2 += a.x * b.y - b.x * a.y;
    }
    if area2 < 0.0 {
        poly.reverse();
    }
    poly
}

// ---------------------------------------------------------------------------
// Public Entry Points: Drawing, Glyph (Cross-Station Synced), Font, & JSON
// ---------------------------------------------------------------------------

fn drawing_station_id(layer: &Layer) -> Option<&str> {
    match &layer.master {
        LayerType::DefaultForMaster(id) | LayerType::AssociatedWithMaster(id) => Some(id.as_str()),
        LayerType::FreeFloating => None,
    }
}

fn is_interpolating_foreground(layer: &Layer) -> bool {
    !layer.is_background
        && !layer.is_feature_variation()
        && (matches!(layer.master, LayerType::DefaultForMaster(_))
            || layer
                .location
                .as_ref()
                .is_some_and(|loc| loc.iter().next().is_some()))
}

/// Apply automatic inktraps to a single drawing's already-expanded `Path` shapes.
pub fn apply_inktraps_to_paths(
    paths: &[Path],
    params: EffectiveInktrapParams,
) -> Vec<Path> {
    if params.max_depth <= 1e-4 || paths.is_empty() {
        return paths.to_vec();
    }
    let mut contour_indices: Vec<usize> = Vec::new();
    let mut contours: Vec<Vec<Seg>> = Vec::new();
    for (idx, p) in paths.iter().enumerate() {
        if let Some(segs) = path_to_segs(p) {
            contour_indices.push(idx);
            contours.push(segs);
        }
    }
    if contours.is_empty() {
        return paths.to_vec();
    }
    let polys: Vec<Vec<Pt>> = contours.iter().map(|c| contour_to_poly(c)).collect();
    let cands = detect_candidates(&contours, &polys, params.angle_threshold);
    if cands.is_empty() {
        return paths.to_vec();
    }
    let active_keys: HashSet<TrapKey> = cands.iter().map(|c| c.key.clone()).collect();
    let empty_byst = HashSet::new();
    let (new_contours, _) =
        build_trap_geometry_on_contours(&contours, &polys, &cands, &active_keys, &empty_byst, params);

    let mut out = paths.to_vec();
    for (ci, &path_idx) in contour_indices.iter().enumerate() {
        out[path_idx] = segs_to_path(&new_contours[ci], &paths[path_idx]);
    }
    out
}

/// Expand any Pen paths in `layer` and apply automatic inktraps (returning effective `Path`s).
pub fn effective_drawing_paths(layer: &Layer, cfg: Option<&InktrapConfig>) -> Vec<Path> {
    let mut expanded: Vec<Path> = Vec::new();
    for shape in &layer.shapes {
        if let Shape::Path(p) = shape {
            if let Some(pen_paths) = crate::pen::expand_pen_path(p) {
                expanded.extend(pen_paths);
            } else {
                expanded.push(p.clone());
            }
        }
    }
    match cfg {
        Some(c) if c.enabled => {
            apply_inktraps_to_paths(&expanded, c.for_station(drawing_station_id(layer)))
        }
        _ => expanded,
    }
}

/// Normalized key for grouping feature-variation drawings that share the same `axisRules`
/// so cross-station inktrap sync keeps each variation family VF-compatible across stations.
fn feature_variation_axis_rules_key(layer: &Layer) -> String {
    layer
        .feature_variation_rules()
        .and_then(|rules| serde_json::to_string(rules).ok())
        .unwrap_or_default()
}

/// Two-pass cross-station inktrap sync across a compatible group of foreground drawings
/// (either the base interpolating drawings or one `axisRules` feature-variation family).
fn apply_inktraps_to_layer_group(glyph: &mut Glyph, layer_indices: &[usize], cfg: &InktrapConfig) {
    if layer_indices.is_empty() {
        return;
    }

    struct DrawingContours {
        layer_idx: usize,
        shape_indices: Vec<usize>,
        contours: Vec<Vec<Seg>>,
        polys: Vec<Vec<Pt>>,
        params: EffectiveInktrapParams,
        cands: Vec<CandidateCorner>,
    }

    let mut prepared: Vec<DrawingContours> = Vec::with_capacity(layer_indices.len());
    let mut union_active_keys: HashSet<TrapKey> = HashSet::new();

    for &layer_idx in layer_indices {
        let layer = &glyph.layers[layer_idx];
        let params = cfg.for_station(drawing_station_id(layer));
        let mut shape_indices = Vec::new();
        let mut contours = Vec::new();
        for (si, shape) in layer.shapes.iter().enumerate() {
            if let Shape::Path(p) = shape {
                if let Some(segs) = path_to_segs(p) {
                    shape_indices.push(si);
                    contours.push(segs);
                }
            }
        }
        let polys: Vec<Vec<Pt>> = contours.iter().map(|c| contour_to_poly(c)).collect();
        let cands = detect_candidates(&contours, &polys, CROSS_STATION_MATCH_MAX_DEG);
        for c in &cands {
            if c.angle_deg < params.angle_threshold && params.max_depth > 1e-4 {
                union_active_keys.insert(c.key.clone());
            }
        }
        prepared.push(DrawingContours {
            layer_idx,
            shape_indices,
            contours,
            polys,
            params,
            cands,
        });
    }

    if union_active_keys.is_empty() {
        return;
    }

    // First pass: discover union of active bystanders across all stations in this group
    let empty_byst = HashSet::new();
    let mut union_bystanders: HashSet<(TrapKey, usize, usize)> = HashSet::new();
    for item in &prepared {
        let (_, byst) = build_trap_geometry_on_contours(
            &item.contours,
            &item.polys,
            &item.cands,
            &union_active_keys,
            &empty_byst,
            item.params,
        );
        union_bystanders.extend(byst);
    }

    // Second pass: emit cross-station-synced geometry on every drawing in this group.
    // CW-289: Preserve VF compatibility — if a contour was VF-compatible across all
    // stations before inktraps, only commit the inktrapped contour when all stations'
    // resulting `Path`s remain VF-compatible (same `closed` and `NodeType` sequence).
    let path_vf_compatible = |a: &Path, b: &Path| -> bool {
        a.closed == b.closed
            && a.nodes.len() == b.nodes.len()
            && a.nodes
                .iter()
                .zip(b.nodes.iter())
                .all(|(na, nb)| na.nodetype == nb.nodetype)
    };
    let mut candidate_paths: Vec<Vec<Path>> = Vec::with_capacity(prepared.len());
    for item in &prepared {
        let (new_contours, _) = build_trap_geometry_on_contours(
            &item.contours,
            &item.polys,
            &item.cands,
            &union_active_keys,
            &union_bystanders,
            item.params,
        );
        let layer = &glyph.layers[item.layer_idx];
        let mut built = Vec::with_capacity(item.shape_indices.len());
        for (ci, &shape_idx) in item.shape_indices.iter().enumerate() {
            if let Shape::Path(p) = &layer.shapes[shape_idx] {
                built.push(segs_to_path(&new_contours[ci], p));
            }
        }
        candidate_paths.push(built);
    }

    let same_contour_count = prepared.len() > 1
        && prepared
            .iter()
            .all(|item| item.shape_indices.len() == prepared[0].shape_indices.len());
    let mut skip_contour: Vec<bool> = vec![
        false;
        prepared
            .first()
            .map_or(0, |item| item.shape_indices.len())
    ];
    if same_contour_count {
        for ci in 0..skip_contour.len() {
            let orig_compat = prepared.windows(2).all(|w| {
                match (
                    &glyph.layers[w[0].layer_idx].shapes[w[0].shape_indices[ci]],
                    &glyph.layers[w[1].layer_idx].shapes[w[1].shape_indices[ci]],
                ) {
                    (Shape::Path(a), Shape::Path(b)) => path_vf_compatible(a, b),
                    _ => false,
                }
            });
            if orig_compat {
                let out_compat = candidate_paths
                    .windows(2)
                    .all(|w| path_vf_compatible(&w[0][ci], &w[1][ci]));
                if !out_compat {
                    skip_contour[ci] = true;
                }
            }
        }
    }

    for (pi, item) in prepared.iter().enumerate() {
        let layer = &mut glyph.layers[item.layer_idx];
        for (ci, &shape_idx) in item.shape_indices.iter().enumerate() {
            if same_contour_count && skip_contour[ci] {
                continue;
            }
            if let Shape::Path(p) = &mut layer.shapes[shape_idx] {
                *p = candidate_paths[pi][ci].clone();
            }
        }
    }
}

/// Apply automatic inktraps across all foreground drawings of `glyph` with Cross-Station VF Sync.
/// Assumes Pen paths have already been expanded (as in `compile.rs` after `ExpandStrokes`).
pub fn apply_inktraps_to_glyph(glyph: &mut Glyph, cfg: &InktrapConfig) {
    if !cfg.enabled {
        return;
    }

    // Collect indices of all interpolating base foreground drawings
    let fg_indices: Vec<usize> = glyph
        .layers
        .iter()
        .enumerate()
        .filter(|(_, d)| is_interpolating_foreground(d))
        .map(|(i, _)| i)
        .collect();

    apply_inktraps_to_layer_group(glyph, &fg_indices, cfg);

    // CW-276: Group feature-variation foreground drawings by normalized `axisRules` so
    // each variation family gets cross-station VF sync, and process any remaining
    // non-interpolating foreground drawings independently.
    let mut fv_groups: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut standalone_indices: Vec<usize> = Vec::new();
    for (idx, layer) in glyph.layers.iter().enumerate() {
        if layer.is_background || fg_indices.contains(&idx) {
            continue;
        }
        if layer.is_feature_variation() {
            let key = feature_variation_axis_rules_key(layer);
            fv_groups.entry(key).or_default().push(idx);
        } else {
            standalone_indices.push(idx);
        }
    }
    for group_indices in fv_groups.values() {
        apply_inktraps_to_layer_group(glyph, group_indices, cfg);
    }
    for idx in standalone_indices {
        apply_inktraps_to_layer_group(glyph, &[idx], cfg);
    }
}

pub const INKTRAP_APPLIED_MARKER: &str = "__cp_inktraps_applied";

/// CW-277: Apply automatic inktraps to glyphs matching `pred`, marking only matched glyphs
/// with `INKTRAP_APPLIED_MARKER`.
pub fn apply_inktraps_to_glyphs_matching<F>(font: &mut babelfont::Font, mut pred: F)
where
    F: FnMut(&Glyph) -> bool,
{
    let Some(cfg) = inktrap_config_from_format_specific(&font.format_specific) else {
        return;
    };
    for glyph in font.glyphs.iter_mut() {
        if !pred(glyph) {
            continue;
        }
        if glyph
            .format_specific
            .get(INKTRAP_APPLIED_MARKER)
            .and_then(|v| v.as_bool())
            == Some(true)
        {
            continue;
        }
        apply_inktraps_to_glyph(glyph, &cfg);
        glyph.format_specific.insert(
            INKTRAP_APPLIED_MARKER.to_string(),
            serde_json::Value::Bool(true),
        );
    }
}

/// Apply automatic inktraps across an entire `babelfont::Font` during compilation.
/// CW-273: Idempotent per glyph (marks `glyph.format_specific["__cp_inktraps_applied"]`
/// instead of a font-wide marker so overlaid/patched raw glyphs in a cached subset font
/// are never suppressed while already-inktrapped untouched glyphs are never double-applied).
pub fn apply_inktraps_to_font(font: &mut babelfont::Font) {
    apply_inktraps_to_glyphs_matching(font, |_| true);
}

// ---------------------------------------------------------------------------
// WASM JSON Evaluator (for live canvas preview in renderer.ts / punch-fill-contours.ts)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalInktrapsInput {
    contours: Vec<EvalContourInput>,
    #[serde(default)]
    config: InktrapConfig,
    #[serde(default)]
    station_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct EvalContourInput {
    nodes: Vec<EvalNode>,
    closed: bool,
}

#[derive(Deserialize, Serialize)]
struct EvalNode {
    x: f64,
    y: f64,
    nodetype: String,
    #[serde(default)]
    smooth: bool,
}

#[derive(Serialize)]
struct EvalInktrapsOutput {
    contours: Vec<EvalContourInput>,
}

/// Pure JSON entry point for WASM: takes already-expanded contours + `InktrapConfig` + `stationId`
/// and returns inktrapped contours.
pub fn evaluate_inktraps_json(input_json: &str) -> String {
    let Ok(input) = serde_json::from_str::<EvalInktrapsInput>(input_json) else {
        return "{\"contours\":[]}".to_string();
    };
    if !input.config.enabled {
        return serde_json::to_string(&EvalInktrapsOutput {
            contours: input.contours,
        })
        .unwrap_or_else(|_| "{\"contours\":[]}".to_string());
    }
    let paths: Vec<Path> = input
        .contours
        .iter()
        .map(|c| Path {
            closed: c.closed,
            nodes: c
                .nodes
                .iter()
                .map(|n| Node {
                    x: n.x,
                    y: n.y,
                    nodetype: match n.nodetype.as_str() {
                        "Move" => NodeType::Move,
                        "Line" => NodeType::Line,
                        "OffCurve" => NodeType::OffCurve,
                        "QCurve" => NodeType::QCurve,
                        _ => NodeType::Curve,
                    },
                    smooth: n.smooth,
                    format_specific: Default::default(),
                    id: None,
                })
                .collect(),
            format_specific: Default::default(),
            id: None,
        })
        .collect();

    let params = input.config.for_station(input.station_id.as_deref());
    let out_paths = apply_inktraps_to_paths(&paths, params);
    let out_contours: Vec<EvalContourInput> = out_paths
        .iter()
        .map(|p| EvalContourInput {
            closed: p.closed,
            nodes: p
                .nodes
                .iter()
                .map(|n| EvalNode {
                    x: n.x,
                    y: n.y,
                    nodetype: match n.nodetype {
                        NodeType::Move => "Move",
                        NodeType::Line => "Line",
                        NodeType::OffCurve => "OffCurve",
                        NodeType::QCurve => "QCurve",
                        _ => "Curve",
                    }
                    .to_string(),
                    smooth: n.smooth,
                })
                .collect(),
        })
        .collect();

    serde_json::to_string(&EvalInktrapsOutput {
        contours: out_contours,
    })
    .unwrap_or_else(|_| "{\"contours\":[]}".to_string())
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn poly_path(pts: &[(f64, f64)]) -> Path {
        Path {
            closed: true,
            nodes: pts
                .iter()
                .map(|&(x, y)| Node {
                    x,
                    y,
                    nodetype: NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                })
                .collect(),
            format_specific: Default::default(),
            id: None,
        }
    }

    fn make_v_with_zero_placeholder() -> Path {
        // CCW V with Corner Cut at bottom and a 0.0u Line(P,P) placeholder at the inner apex (0, 140)
        poly_path(&[
            (-240.0, 650.0),
            (-45.0, 0.0),
            (45.0, 0.0),
            (240.0, 650.0),
            (150.0, 650.0),
            (0.0, 140.0),
            (0.0, 140.0), // pen.rs zero-length join placeholder!
            (-150.0, 650.0),
        ])
    }

    fn make_x_paths(stroke_w: f64, half_w: f64, half_h: f64) -> Vec<Path> {
        let len = (2.0 * half_w).hypot(2.0 * half_h);
        let dy = (2.0 * half_h) / len;
        let dx_h = (stroke_w * 0.5) / dy;
        let s1 = poly_path(&[
            (-half_w - dx_h, -half_h),
            (-half_w + dx_h, -half_h),
            (half_w + dx_h, half_h),
            (half_w - dx_h, half_h),
        ]);
        let s2 = poly_path(&[
            (half_w - dx_h, -half_h),
            (half_w + dx_h, -half_h),
            (-half_w + dx_h, half_h),
            (-half_w - dx_h, half_h),
        ]);
        vec![s1, s2]
    }

    #[test]
    fn v_with_pen_zero_length_placeholder_carves_inner_inktrap() {
        let v = make_v_with_zero_placeholder();
        let params = EffectiveInktrapParams {
            angle_threshold: 80.0,
            max_depth: 50.0,
            max_cap_width: 18.0,
            max_entry_length: 60.0,
        };
        let out = apply_inktraps_to_paths(&[v.clone()], params);
        assert_eq!(out.len(), 1);
        // Should insert smooth cubic entry + exit curves around the reused flat cap
        let curve_count = out[0]
            .nodes
            .iter()
            .filter(|n| matches!(n.nodetype, NodeType::Curve))
            .count();
        assert_eq!(curve_count, 2, "Expected 2 smooth entry/exit curves on V inner trap");
        // Flat cap should sit strictly below original inner apex y=140
        let min_inner_y = out[0]
            .nodes
            .iter()
            .filter(|n| n.x.abs() < 30.0 && n.y > 20.0)
            .map(|n| n.y)
            .fold(f64::INFINITY, f64::min);
        assert!(min_inner_y < 120.0, "Inktrap should dig below y=140, got {min_inner_y}");
    }

    #[test]
    fn x_crossing_works_for_both_ccw_and_reversed_cw_outlines() {
        let x_ccw = make_x_paths(80.0, 195.0, 310.0);
        let x_cw: Vec<Path> = x_ccw
            .iter()
            .map(|p| Path {
                closed: true,
                nodes: p.nodes.iter().rev().cloned().collect(),
                format_specific: Default::default(),
                id: None,
            })
            .collect();
        let params = EffectiveInktrapParams {
            angle_threshold: 80.0,
            max_depth: 42.0,
            max_cap_width: 16.0,
            max_entry_length: 54.0,
        };
        let out_ccw = apply_inktraps_to_paths(&x_ccw, params);
        let out_cw = apply_inktraps_to_paths(&x_cw, params);
        assert_eq!(out_ccw.len(), 2);
        assert_eq!(out_cw.len(), 2);
        let curves_ccw: usize = out_ccw
            .iter()
            .flat_map(|p| &p.nodes)
            .filter(|n| matches!(n.nodetype, NodeType::Curve))
            .count();
        let curves_cw: usize = out_cw
            .iter()
            .flat_map(|p| &p.nodes)
            .filter(|n| matches!(n.nodetype, NodeType::Curve))
            .count();
        assert_eq!(curves_ccw, 4, "CCW X should carve 2 acute traps (4 smooth wall curves)");
        assert_eq!(curves_cw, 4, "Reversed CW X should carve the exact same 2 acute traps");
    }

    #[test]
    fn cross_station_sync_keeps_vf_compatibility_across_80_deg_threshold() {
        // Light X: wide (angle ~86 deg >= 80 deg -> trap collapses to 0!)
        // Bold X: narrow (angle ~64 deg < 80 deg -> full inktrap!)
        let x_light = make_x_paths(44.0, 290.0, 310.0);
        let x_bold = make_x_paths(90.0, 195.0, 310.0);

        let mut glyph = Glyph::new("X");
        let mut l_light = Layer::new(600.0);
        l_light.id = Some("light".into());
        l_light.master = LayerType::DefaultForMaster("light".into());
        l_light.shapes = x_light.into_iter().map(Shape::Path).collect();

        let mut l_bold = Layer::new(600.0);
        l_bold.id = Some("bold".into());
        l_bold.master = LayerType::DefaultForMaster("bold".into());
        l_bold.shapes = x_bold.into_iter().map(Shape::Path).collect();

        glyph.layers = vec![l_light, l_bold];

        let cfg = InktrapConfig {
            enabled: true,
            angle_threshold: 80.0,
            depth: 40.0,
            end_cap_width: 15.0,
            entry_length: Some(52.0),
            stations: BTreeMap::new(),
        };
        apply_inktraps_to_glyph(&mut glyph, &cfg);

        let compat = crate::preflight::calculate_outline_compatibility(&glyph);
        assert!(
            compat.compatible,
            "Cross-station inktrap sync must preserve 100% VF compatibility across 80° threshold!"
        );
    }

    #[test]
    fn three_bar_asterisk_bystander_detour_uncovers_all_six_flat_caps() {
        let mut bars = Vec::new();
        for deg in [0.0f64, 60.0, 120.0] {
            let rad = deg.to_radians();
            let (c, s) = (rad.cos(), rad.sin());
            let rot = |(x, y): (f64, f64)| (x * c - y * s, x * s + y * c);
            bars.push(poly_path(&[
                rot((-38.0, -240.0)),
                rot((38.0, -240.0)),
                rot((38.0, 240.0)),
                rot((-38.0, 240.0)),
            ]));
        }
        let params = EffectiveInktrapParams {
            angle_threshold: 80.0,
            max_depth: 90.0,
            max_cap_width: 18.0,
            max_entry_length: 56.0,
        };
        let out = apply_inktraps_to_paths(&bars, params);
        assert_eq!(out.len(), 3, "Zero boolean union: 3 separate bars remain 3 contours");
        let polys: Vec<Vec<Pt>> = out
            .iter()
            .filter_map(path_to_segs)
            .map(|s| contour_to_poly(&s))
            .collect();
        // Sample inside the right horizontal inktrap (corner at x=76, pocket digs inward to ~x=55)
        assert_eq!(
            total_winding(Pt::new(64.0, 0.0), &polys),
            0,
            "Asterisk +x inktrap pocket must be genuinely white (winding 0)"
        );
        // Center hub (0, 0) must remain solid black
        assert!(
            total_winding(Pt::new(0.0, 0.0), &polys) > 0,
            "Central hub of asterisk must remain solid black"
        );
    }

    #[test]
    fn three_stroke_k_bystander_detour_unblocks_lower_trap() {
        let stem = poly_path(&[(70.0, 0.0), (158.0, 0.0), (158.0, 660.0), (70.0, 660.0)]);
        let arm = poly_path(&[
            (104.0, 254.0),
            (146.0, 254.0),
            (402.0, 660.0),
            (304.0, 660.0),
            (104.0, 356.0),
        ]);
        let leg = poly_path(&[
            (308.0, 0.0),
            (412.0, 0.0),
            (200.0, 368.0),
            (112.0, 322.0),
        ]);
        let params = EffectiveInktrapParams {
            angle_threshold: 80.0,
            max_depth: 42.0,
            max_cap_width: 15.0,
            max_entry_length: 52.0,
        };
        let out = apply_inktraps_to_paths(&[stem, arm, leg], params);
        assert_eq!(out.len(), 3, "3 separate contours remain 3 contours (zero boolean union)");
        let polys: Vec<Vec<Pt>> = out
            .iter()
            .filter_map(path_to_segs)
            .map(|s| contour_to_poly(&s))
            .collect();
        // Lower corner Pk3 is at (158.0, 246.5); trap digs up-left into stem past buried arm at (146, 254)
        assert_eq!(
            total_winding(Pt::new(152.0, 256.0), &polys),
            0,
            "Bystander orange arm must detour behind lower K flat cap so (152, 256) is white"
        );
    }

    #[test]
    fn cw274_feature_variation_gets_inktraps_when_base_drawings_have_none() {
        let mut g = babelfont::Glyph::new("a");
        // Base drawing: plain rectangle (90° corners, no acute traps under 70° threshold).
        let mut base = babelfont::Layer::new(500.0);
        base.id = Some("M1".to_string());
        base.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        base.shapes.push(Shape::Path(poly_path(&[
            (0.0, 0.0),
            (400.0, 0.0),
            (400.0, 500.0),
            (0.0, 500.0),
        ])));
        // Feature variation drawing: sharp 30° V-notch that qualifies for an inktrap.
        let mut fv = babelfont::Layer::new(500.0);
        fv.id = Some("FV1".to_string());
        fv.master = babelfont::LayerType::AssociatedWithMaster("M1".to_string());
        fv.format_specific.insert(
            "com.schriftgestalt.Glyphs.attributes".to_string(),
            serde_json::json!({"axisRules": [{"min": 500}]}),
        );
        let fv_path = poly_path(&[
            (0.0, 0.0),
            (400.0, 0.0),
            (400.0, 500.0),
            (250.0, 500.0),
            (200.0, 200.0),
            (150.0, 500.0),
            (0.0, 500.0),
        ]);
        let orig_fv_nodes = fv_path.nodes.len();
        fv.shapes.push(Shape::Path(fv_path));
        g.layers.push(base);
        g.layers.push(fv);

        let cfg = InktrapConfig {
            enabled: true,
            angle_threshold: 70.0,
            depth: 40.0,
            end_cap_width: 15.0,
            entry_length: Some(50.0),
            stations: std::collections::BTreeMap::new(),
        };
        apply_inktraps_to_glyph(&mut g, &cfg);
        if let Shape::Path(ref p) = g.layers[1].shapes[0] {
            assert!(
                p.nodes.len() > orig_fv_nodes,
                "CW-274: feature variation drawing must receive inktraps even when base has none"
            );
        } else {
            panic!("expected path");
        }
    }

    #[test]
    fn cw276_vertex_absent_from_second_station_stays_vf_compatible() {
        let mut g = babelfont::Glyph::new("v");
        let mut l_light = babelfont::Layer::new(500.0);
        l_light.id = Some("M1".to_string());
        l_light.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        // Sharp 50° concave V-notch at (200, 200)
        l_light.shapes.push(Shape::Path(poly_path(&[
            (0.0, 0.0),
            (400.0, 0.0),
            (400.0, 500.0),
            (260.0, 500.0),
            (200.0, 200.0),
            (140.0, 500.0),
            (0.0, 500.0),
        ])));

        let mut l_bold = babelfont::Layer::new(500.0);
        l_bold.id = Some("M2".to_string());
        l_bold.master = babelfont::LayerType::DefaultForMaster("M2".to_string());
        // Same topology, but middle vertex at (200, 495) -> obtuse >150° (> CROSS_STATION_MATCH_MAX_DEG)
        // so it is absent from `cands` in M2!
        l_bold.shapes.push(Shape::Path(poly_path(&[
            (0.0, 0.0),
            (400.0, 0.0),
            (400.0, 500.0),
            (260.0, 500.0),
            (200.0, 495.0),
            (140.0, 500.0),
            (0.0, 500.0),
        ])));
        g.layers = vec![l_light, l_bold];

        let cfg = InktrapConfig {
            enabled: true,
            angle_threshold: 80.0,
            depth: 40.0,
            end_cap_width: 15.0,
            entry_length: Some(50.0),
            stations: BTreeMap::new(),
        };
        apply_inktraps_to_glyph(&mut g, &cfg);

        let compat = crate::preflight::calculate_outline_compatibility(&g);
        assert!(
            compat.compatible,
            "CW-276: station with vertex angle >= 115° (absent from cands) must stay VF-compatible"
        );
    }

    #[test]
    fn cw276_crossing_absent_from_second_station_stays_vf_compatible() {
        let mut g = babelfont::Glyph::new("x");
        // M1: two bars crossing at acute angle -> active TrapKey::Crossing
        let mut m1 = babelfont::Layer::new(600.0);
        m1.id = Some("M1".to_string());
        m1.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        m1.shapes.push(Shape::Path(poly_path(&[
            (100.0, 0.0),
            (180.0, 0.0),
            (180.0, 600.0),
            (100.0, 600.0),
        ])));
        m1.shapes.push(Shape::Path(poly_path(&[
            (120.0, 100.0),
            (190.0, 100.0),
            (420.0, 560.0),
            (350.0, 560.0),
        ])));

        // M2: same two bars shifted apart so they no longer cross -> Crossing absent from cands
        let mut m2 = babelfont::Layer::new(600.0);
        m2.id = Some("M2".to_string());
        m2.master = babelfont::LayerType::DefaultForMaster("M2".to_string());
        m2.shapes.push(Shape::Path(poly_path(&[
            (100.0, 0.0),
            (180.0, 0.0),
            (180.0, 600.0),
            (100.0, 600.0),
        ])));
        m2.shapes.push(Shape::Path(poly_path(&[
            (320.0, 100.0),
            (390.0, 100.0),
            (620.0, 560.0),
            (550.0, 560.0),
        ])));
        g.layers = vec![m1, m2];

        let cfg = InktrapConfig {
            enabled: true,
            angle_threshold: 80.0,
            depth: 35.0,
            end_cap_width: 14.0,
            entry_length: Some(48.0),
            stations: BTreeMap::new(),
        };
        apply_inktraps_to_glyph(&mut g, &cfg);

        let compat = crate::preflight::calculate_outline_compatibility(&g);
        assert!(
            compat.compatible,
            "CW-276: station where crossing contours separate must stay VF-compatible"
        );
    }

    #[test]
    fn cw276_feature_variation_axis_rules_group_stays_vf_compatible() {
        let mut g = babelfont::Glyph::new("p");
        let rules = serde_json::json!({ "axisRules": [{ "min": 500, "max": 900 }] });

        let mut fv1 = babelfont::Layer::new(500.0);
        fv1.id = Some("FV_M1".to_string());
        fv1.master = babelfont::LayerType::AssociatedWithMaster("M1".to_string());
        fv1.format_specific.insert(
            babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(),
            rules.clone(),
        );
        fv1.shapes.push(Shape::Path(poly_path(&[
            (0.0, 0.0),
            (400.0, 0.0),
            (400.0, 500.0),
            (260.0, 500.0),
            (200.0, 200.0),
            (140.0, 500.0),
            (0.0, 500.0),
        ])));

        let mut fv2 = babelfont::Layer::new(500.0);
        fv2.id = Some("FV_M2".to_string());
        fv2.master = babelfont::LayerType::AssociatedWithMaster("M2".to_string());
        fv2.format_specific
            .insert(babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(), rules);
        fv2.shapes.push(Shape::Path(poly_path(&[
            (0.0, 0.0),
            (400.0, 0.0),
            (400.0, 500.0),
            (260.0, 500.0),
            (200.0, 495.0),
            (140.0, 500.0),
            (0.0, 500.0),
        ])));
        g.layers = vec![fv1, fv2];

        let cfg = InktrapConfig {
            enabled: true,
            angle_threshold: 80.0,
            depth: 40.0,
            end_cap_width: 15.0,
            entry_length: Some(50.0),
            stations: BTreeMap::new(),
        };
        apply_inktraps_to_glyph(&mut g, &cfg);

        let (Shape::Path(p1), Shape::Path(p2)) = (&g.layers[0].shapes[0], &g.layers[1].shapes[0])
        else {
            panic!("expected paths");
        };
        assert_eq!(
            p1.nodes.len(),
            p2.nodes.len(),
            "CW-276: feature-variation layers in same axisRules group must have identical node counts"
        );
        for (n1, n2) in p1.nodes.iter().zip(p2.nodes.iter()) {
            assert_eq!(n1.nodetype, n2.nodetype);
        }
    }

    #[test]
    fn cw276_bystander_endpoint_branches_emit_uniform_segment_count() {
        // One pocket on a sharp V-notch, plus a bystander bar placed in two stations:
        // Station 1: bystander segment interior crosses pocket (!p0_in && !p3_in).
        // Station 2: bystander segment starts inside pocket (p0_in && !p3_in).
        let notch = poly_path(&[
            (0.0, 0.0),
            (400.0, 0.0),
            (400.0, 500.0),
            (260.0, 500.0),
            (200.0, 200.0),
            (140.0, 500.0),
            (0.0, 500.0),
        ]);
        let mut g = babelfont::Glyph::new("b");
        let mut m1 = babelfont::Layer::new(500.0);
        m1.id = Some("M1".to_string());
        m1.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        m1.shapes.push(Shape::Path(notch.clone()));
        m1.shapes.push(Shape::Path(poly_path(&[
            (120.0, 185.0),
            (280.0, 185.0),
            (280.0, 210.0),
            (120.0, 210.0),
        ])));

        let mut m2 = babelfont::Layer::new(500.0);
        m2.id = Some("M2".to_string());
        m2.master = babelfont::LayerType::DefaultForMaster("M2".to_string());
        m2.shapes.push(Shape::Path(notch));
        // Left endpoint (200, 190) starts directly inside the pocket at (200, 200) -> p0_in && !p3_in
        m2.shapes.push(Shape::Path(poly_path(&[
            (200.0, 190.0),
            (280.0, 190.0),
            (280.0, 210.0),
            (200.0, 210.0),
        ])));
        g.layers = vec![m1, m2];

        let cfg = InktrapConfig {
            enabled: true,
            angle_threshold: 80.0,
            depth: 40.0,
            end_cap_width: 15.0,
            entry_length: Some(50.0),
            stations: BTreeMap::new(),
        };
        apply_inktraps_to_glyph(&mut g, &cfg);

        let compat = crate::preflight::calculate_outline_compatibility(&g);
        assert!(
            compat.compatible,
            "CW-276: bystander endpoint-in-pocket branch must stay VF-compatible with interior/forced branches"
        );
    }

    #[test]
    fn cw285_multiple_absent_forced_bystanders_and_trailing_point_edit_preserve_vf_topology() {
        // 1. Two absent forced bystanders targeting the same segment `(0, 0)` must receive
        //    2 disjoint sub-intervals inside (0.1..0.9) and emit 1 + 2*4 = 9 segments total
        //    (instead of colliding at (0.35, 0.65) and dropping the second bystander).
        let bar = poly_path(&[
            (0.0, 0.0),
            (400.0, 0.0),
            (400.0, 100.0),
            (0.0, 100.0),
        ]);
        let contours = vec![path_to_segs(&bar).unwrap()];
        let polys = vec![contour_to_poly(&contours[0])];
        let params = EffectiveInktrapParams {
            angle_threshold: 80.0,
            max_depth: 35.0,
            max_cap_width: 14.0,
            max_entry_length: 48.0,
        };
        let mut forced: HashSet<(TrapKey, usize, usize)> = HashSet::new();
        forced.insert((TrapKey::Vertex { c: 1, s_in: 0, s_out: 1 }, 0, 0));
        forced.insert((TrapKey::Vertex { c: 1, s_in: 2, s_out: 3 }, 0, 0));
        let (out_multi, _) = build_trap_geometry_on_contours(
            &contours,
            &polys,
            &[],
            &HashSet::new(),
            &forced,
            params,
        );
        // Original contour had 4 segments; segment 0 expanded from 1 -> 9 (+8 segments) => 12 total.
        assert_eq!(
            out_multi[0].len(),
            12,
            "CW-285: 2 absent forced bystanders on same segment must emit 2 disjoint 4-seg expansions"
        );

        // 2. Trailing `(1.0, 1.0)` collapsed vertex inktrap edit on segment 0 must NOT be dropped
        //    when segment 0 also has a bystander edit ending at `t1 = 1.0`.
        let mut active = HashSet::new();
        active.insert(TrapKey::Vertex { c: 0, s_in: 0, s_out: 1 });
        // Station A: no bystander, only collapsed vertex edit at (0, 0)/(0, 1) -> seg 0 gains +2, seg 1 gains +1 => 7 segs.
        let (out_a, _) = build_trap_geometry_on_contours(
            &contours,
            &polys,
            &[],
            &active,
            &HashSet::new(),
            params,
        );
        assert_eq!(out_a[0].len(), 7);

        // Station B: forced bystander on seg 0 (+4 segs) AND collapsed vertex at (0, 0)/(0, 1) (+3 segs) => 11 segs.
        let mut forced_one = HashSet::new();
        forced_one.insert((TrapKey::Vertex { c: 1, s_in: 0, s_out: 1 }, 0, 0));
        let (out_b, _) = build_trap_geometry_on_contours(
            &contours,
            &polys,
            &[],
            &active,
            &forced_one,
            params,
        );
        assert_eq!(
            out_b[0].len(),
            11,
            "CW-285: trailing (1.0, 1.0) vertex edit must still emit after bystander on same segment"
        );
    }

    #[test]
    fn cw289_inktrap_preserves_vf_compatibility_when_contours_intersect_only_in_one_station() {
        let make_rect = |x0: f64, y0: f64, x1: f64, y1: f64| -> Shape {
            Shape::Path(Path {
                id: None,
                nodes: vec![
                    Node { id: None, x: x0, y: y0, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                    Node { id: None, x: x1, y: y0, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                    Node { id: None, x: x1, y: y1, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                    Node { id: None, x: x0, y: y1, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                ],
                closed: true,
                format_specific: Default::default(),
            })
        };
        let mut g = Glyph::new("p");
        // M1: two intersecting rectangles (creates cross-contour intersection inktraps)
        let mut l1 = Layer::new(600.0);
        l1.id = Some("M1".into());
        l1.master = LayerType::DefaultForMaster("M1".into());
        l1.shapes.push(make_rect(0.0, 0.0, 200.0, 400.0));
        l1.shapes.push(make_rect(100.0, 150.0, 350.0, 250.0));
        // M2: same two rectangles, but disjoint (no intersection)
        let mut l2 = Layer::new(600.0);
        l2.id = Some("M2".into());
        l2.master = LayerType::DefaultForMaster("M2".into());
        l2.shapes.push(make_rect(0.0, 0.0, 200.0, 400.0));
        l2.shapes.push(make_rect(260.0, 150.0, 510.0, 250.0));
        g.layers = vec![l1, l2];

        let cfg = InktrapConfig {
            enabled: true,
            angle_threshold: 110.0,
            depth: 35.0,
            end_cap_width: 16.0,
            entry_length: None,
            stations: Default::default(),
        };
        apply_inktraps_to_glyph(&mut g, &cfg);

        for ci in 0..2 {
            let (Shape::Path(p1), Shape::Path(p2)) = (&g.layers[0].shapes[ci], &g.layers[1].shapes[ci]) else {
                panic!("expected paths");
            };
            let t1: Vec<_> = p1.nodes.iter().map(|n| n.nodetype).collect();
            let t2: Vec<_> = p2.nodes.iter().map(|n| n.nodetype).collect();
            assert_eq!(t1, t2, "CW-289: contour {ci} must remain VF-compatible across M1 and M2");
        }
    }

    #[test]
    fn cw289b_free_floating_drawing_with_location_syncs_with_base_masters() {
        let mut g = Glyph::new("p");
        let make_l = |x_corner: f64, y_corner: f64| -> Shape {
            Shape::Path(Path {
                id: None,
                nodes: vec![
                    Node { id: None, x: 420.0, y: 0.0, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                    Node { id: None, x: 720.0, y: 0.0, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                    Node { id: None, x: 720.0, y: 180.0, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                    Node { id: None, x: x_corner, y: y_corner, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                    Node { id: None, x: 480.0, y: 460.0, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                    Node { id: None, x: 420.0, y: 460.0, nodetype: NodeType::Line, smooth: false, format_specific: Default::default() },
                ],
                closed: true,
                format_specific: Default::default(),
            })
        };
        let mut l1 = Layer::new(600.0);
        l1.id = Some("M1".into());
        l1.master = LayerType::DefaultForMaster("M1".into());
        l1.shapes.push(make_l(560.0, 180.0));

        let mut l2 = Layer::new(600.0);
        l2.id = Some("M2".into());
        l2.master = LayerType::DefaultForMaster("M2".into());
        l2.shapes.push(make_l(560.0, 300.0));

        let mut free = Layer::new(600.0);
        free.id = Some("free-500".into());
        free.master = LayerType::FreeFloating;
        let mut loc = babelfont::DesignLocation::new();
        loc.insert(babelfont::Tag::new(b"wght"), babelfont::DesignCoord::new(500.0));
        free.location = Some(loc);
        free.shapes.push(make_l(560.0, 290.0));

        g.layers = vec![l1, l2, free];
        let cfg = InktrapConfig {
            enabled: true,
            angle_threshold: 110.0,
            depth: 35.0,
            end_cap_width: 16.0,
            entry_length: None,
            stations: Default::default(),
        };
        apply_inktraps_to_glyph(&mut g, &cfg);

        let types: Vec<Vec<NodeType>> = g
            .layers
            .iter()
            .map(|ly| match &ly.shapes[0] {
                Shape::Path(p) => p.nodes.iter().map(|n| n.nodetype).collect(),
                _ => panic!("expected path"),
            })
            .collect();
        assert_eq!(types[0], types[1], "M1 and M2 must match");
        assert_eq!(types[0], types[2], "CW-289b: FreeFloating drawing with location must stay VF-compatible with M1/M2");
    }
}
