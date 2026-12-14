//! Drawing bounds, sidebearings (`lsb`/`rsb`), metrics-key parsing, and compile-facing baking.

use crate::layer::FontLayer;
use babelfont::{Glyph, Layer, LayerType, NodeType, Shape};
use kurbo::{Affine, CubicBez, Line, ParamCurve, PathSeg, Point, QuadBez, Shape as KurboShape};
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

/// Arithmetic suffix operator on a reference metrics key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetricsOp {
    Add,
    Sub,
    Mul,
    Div,
}

impl MetricsOp {
    pub fn apply(self, base: f64, operand: f64) -> Option<f64> {
        let out = match self {
            MetricsOp::Add => base + operand,
            MetricsOp::Sub => base - operand,
            MetricsOp::Mul => base * operand,
            MetricsOp::Div => {
                if operand.abs() <= 1e-12 {
                    return None;
                }
                base / operand
            }
        };
        out.is_finite().then_some(out)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            MetricsOp::Add => "+",
            MetricsOp::Sub => "-",
            MetricsOp::Mul => "*",
            MetricsOp::Div => "/",
        }
    }
}

/// Parsed Glyphs/Counterpunch metrics key expression.
#[derive(Debug, Clone, PartialEq)]
pub enum ParsedMetricsKey {
    /// Absolute value, e.g. `==50` or `=50`.
    Absolute(f64),
    /// Relative offset on an automatic composite, e.g. `=+25` or `=-15`.
    RelativeOffset(f64),
    /// Reference to another glyph's (or self when `glyph_name` is `None`, e.g. `=|`)
    /// matching/opposite sidebearing with optional `@y` slice and arithmetic op.
    GlyphRef {
        glyph_name: Option<String>,
        offset_y: Option<f64>,
        op: Option<(MetricsOp, f64)>,
        /// When true (`=|a` or `=|`), references the opposite sidebearing.
        opposite_side: bool,
    },
}

fn is_suffix_op(ch: char) -> bool {
    matches!(ch, '@' | '+' | '-' | '*' | '/')
}

fn parse_suffix_tail(rest: &str) -> Option<(Option<f64>, Option<(MetricsOp, f64)>)> {
    let mut s = rest.trim();
    let mut offset_y: Option<f64> = None;

    if let Some(after_at) = s.strip_prefix('@') {
        // Parse numeric value after '@', stopping before any trailing +, -, *, /
        // (skip index 0 so leading +/- on the Y coordinate itself is allowed).
        let mut end = after_at.len();
        for (idx, ch) in after_at.char_indices().skip(1) {
            if matches!(ch, '+' | '-' | '*' | '/') {
                end = idx;
                break;
            }
        }
        let y_val = after_at[..end].trim().parse::<f64>().ok()?;
        if !y_val.is_finite() {
            return None;
        }
        offset_y = Some(y_val);
        s = after_at[end..].trim();
    }

    let op = if s.is_empty() {
        None
    } else {
        let mut chars = s.chars();
        let first = chars.next()?;
        let kind = match first {
            '+' => MetricsOp::Add,
            '-' => MetricsOp::Sub,
            '*' => MetricsOp::Mul,
            '/' => MetricsOp::Div,
            _ => return None,
        };
        let num = chars.as_str().trim().parse::<f64>().ok()?;
        if !num.is_finite() {
            return None;
        }
        Some((kind, num))
    };

    Some((offset_y, op))
}

/// Parse a metrics key string using a glyph-name lookup predicate so glyph names
/// containing `-` or `+` (e.g. `=beh-ar+10`) match the longest valid glyph prefix.
pub fn parse_metrics_key_with_glyphs<F>(raw: &str, has_glyph: F) -> Option<ParsedMetricsKey>
where
    F: Fn(&str) -> bool,
{
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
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

    // Self-mirror: `=|`
    if expr.is_empty() {
        return opposite_side.then_some(ParsedMetricsKey::GlyphRef {
            glyph_name: None,
            offset_y: None,
            op: None,
            opposite_side: true,
        });
    }

    // Exact glyph-name match first
    if has_glyph(expr) {
        return Some(ParsedMetricsKey::GlyphRef {
            glyph_name: Some(expr.to_string()),
            offset_y: None,
            op: None,
            opposite_side,
        });
    }

    // Scan right-to-left for the longest valid glyph-name prefix before an operator
    for (idx, ch) in expr.char_indices().rev() {
        if idx == 0 || !is_suffix_op(ch) {
            continue;
        }
        let candidate = expr[..idx].trim();
        if !candidate.is_empty() && has_glyph(candidate) {
            if let Some((offset_y, op)) = parse_suffix_tail(&expr[idx..]) {
                return Some(ParsedMetricsKey::GlyphRef {
                    glyph_name: Some(candidate.to_string()),
                    offset_y,
                    op,
                    opposite_side,
                });
            }
        }
    }

    // Fallback without glyph-set match (for standalone parse_metrics_key)
    None
}

/// Parse a metrics key string (`=a`, `=a+20`, `=a@100-5`, `=a*0.5`, `=+25`, `=-15`, `==50`, `=|`).
pub fn parse_metrics_key(raw: &str) -> Option<ParsedMetricsKey> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let body = trimmed.strip_prefix('=').unwrap_or(trimmed).trim();
    let body = body.strip_prefix('=').unwrap_or(body).trim();
    if body.is_empty() {
        return None;
    }

    if body.starts_with('+') || body.starts_with('-') {
        if let Ok(offset) = body.parse::<f64>() {
            return offset
                .is_finite()
                .then_some(ParsedMetricsKey::RelativeOffset(offset));
        }
    }

    if let Ok(val) = body.parse::<f64>() {
        return val.is_finite().then_some(ParsedMetricsKey::Absolute(val));
    }

    let (opposite_side, expr) = match body.strip_prefix('|') {
        Some(rest) => (true, rest.trim()),
        None => (false, body),
    };

    if expr.is_empty() {
        return opposite_side.then_some(ParsedMetricsKey::GlyphRef {
            glyph_name: None,
            offset_y: None,
            op: None,
            opposite_side: true,
        });
    }

    // Try splitting at `@` first, then right-to-left at `+`, `-`, `*`, `/`
    if let Some(at_idx) = expr.find('@') {
        if at_idx > 0 {
            let name = expr[..at_idx].trim();
            if let Some((offset_y, op)) = parse_suffix_tail(&expr[at_idx..]) {
                return Some(ParsedMetricsKey::GlyphRef {
                    glyph_name: Some(name.to_string()),
                    offset_y,
                    op,
                    opposite_side,
                });
            }
        }
    }

    for (idx, ch) in expr.char_indices().rev() {
        if idx == 0 || !matches!(ch, '+' | '-' | '*' | '/') {
            continue;
        }
        if let Some((offset_y, op)) = parse_suffix_tail(&expr[idx..]) {
            let name = expr[..idx].trim();
            if !name.is_empty() {
                return Some(ParsedMetricsKey::GlyphRef {
                    glyph_name: Some(name.to_string()),
                    offset_y,
                    op,
                    opposite_side,
                });
            }
        }
    }

    Some(ParsedMetricsKey::GlyphRef {
        glyph_name: Some(expr.to_string()),
        offset_y: None,
        op: None,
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
    drawing_bounds_transformed(layer, drawing, Affine::IDENTITY)
}

/// Axis-aligned bounding box of `drawing` under an additional affine `transform`.
pub(crate) fn drawing_bounds_transformed(
    layer: &FontLayer,
    drawing: &Layer,
    transform: Affine,
) -> Option<(f64, f64, f64, f64)> {
    let station_id = drawing_station_id(drawing);
    let mut visited = HashSet::new();
    let mut acc: Option<(f64, f64, f64, f64)> = None;
    accumulate_drawing_bounds(
        layer,
        drawing,
        station_id,
        transform,
        &mut visited,
        &mut acc,
    );
    acc
}

fn push_rect_bounds(acc: &mut Option<(f64, f64, f64, f64)>, r: kurbo::Rect) {
    *acc = Some(match *acc {
        None => (r.x0, r.y0, r.x1, r.y1),
        Some((x0, y0, x1, y1)) => (x0.min(r.x0), y0.min(r.y0), x1.max(r.x1), y1.max(r.y1)),
    });
}

fn push_point_bounds(acc: &mut Option<(f64, f64, f64, f64)>, pt: Point) {
    *acc = Some(match *acc {
        None => (pt.x, pt.y, pt.x, pt.y),
        Some((x0, y0, x1, y1)) => (x0.min(pt.x), y0.min(pt.y), x1.max(pt.x), y1.max(pt.y)),
    });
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
                let nodes = &path.nodes;
                if nodes.is_empty() {
                    continue;
                }
                let n = nodes.len();
                let Some(first_on) = nodes
                    .iter()
                    .position(|nd| !matches!(nd.nodetype, NodeType::OffCurve))
                else {
                    for node in nodes {
                        push_point_bounds(acc, transform * Point::new(node.x, node.y));
                    }
                    continue;
                };
                let mut idx = first_on;
                let mut cur_pt = transform * Point::new(nodes[idx].x, nodes[idx].y);
                push_point_bounds(acc, cur_pt);
                let mut steps = 0usize;
                let is_closed = path.closed;
                let max_steps = if is_closed { n } else { n - 1 - first_on };
                while steps < max_steps {
                    let next_idx = (idx + 1) % n;
                    if !is_closed && next_idx <= idx {
                        break;
                    }
                    let next_node = &nodes[next_idx];
                    if !matches!(next_node.nodetype, NodeType::OffCurve) {
                        let p1 = transform * Point::new(next_node.x, next_node.y);
                        push_point_bounds(acc, p1);
                        cur_pt = p1;
                        idx = next_idx;
                        steps += 1;
                    } else {
                        let mut offs = Vec::with_capacity(2);
                        let mut k = next_idx;
                        let mut k_steps = 1usize;
                        while matches!(nodes[k].nodetype, NodeType::OffCurve)
                            && steps + k_steps <= max_steps
                        {
                            offs.push(transform * Point::new(nodes[k].x, nodes[k].y));
                            k = (k + 1) % n;
                            k_steps += 1;
                        }
                        if matches!(nodes[k].nodetype, NodeType::OffCurve) {
                            break;
                        }
                        let end_pt = transform * Point::new(nodes[k].x, nodes[k].y);
                        match offs.len() {
                            1 => {
                                push_rect_bounds(
                                    acc,
                                    QuadBez::new(cur_pt, offs[0], end_pt).bounding_box(),
                                );
                            }
                            2 => {
                                push_rect_bounds(
                                    acc,
                                    CubicBez::new(cur_pt, offs[0], offs[1], end_pt).bounding_box(),
                                );
                            }
                            _ => {
                                let mut prev = cur_pt;
                                for w in 0..offs.len() {
                                    let p_end = if w + 1 < offs.len() {
                                        offs[w].midpoint(offs[w + 1])
                                    } else {
                                        end_pt
                                    };
                                    push_rect_bounds(
                                        acc,
                                        QuadBez::new(prev, offs[w], p_end).bounding_box(),
                                    );
                                    prev = p_end;
                                }
                            }
                        }
                        cur_pt = end_pt;
                        idx = k;
                        steps += k_steps;
                    }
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

/// Horizontal slice intersections `(min_x, max_x)` of a drawing at baseline offset `y`,
/// recursively resolving components with their affine transforms.
pub fn drawing_horizontal_slice_bounds(
    layer: &FontLayer,
    drawing: &Layer,
    y: f64,
) -> Option<(f64, f64)> {
    let station_id = drawing_station_id(drawing);
    let mut visited = HashSet::new();
    let mut acc: Option<(f64, f64)> = None;
    let slice_line = Line::new(Point::new(-1e6, y), Point::new(1e6, y));
    accumulate_horizontal_slice_bounds(
        layer,
        drawing,
        station_id,
        Affine::IDENTITY,
        slice_line,
        &mut visited,
        &mut acc,
    );
    acc
}

fn push_slice_x(acc: &mut Option<(f64, f64)>, x: f64) {
    if !x.is_finite() {
        return;
    }
    *acc = Some(match *acc {
        None => (x, x),
        Some((x0, x1)) => (x0.min(x), x1.max(x)),
    });
}

fn accumulate_horizontal_slice_bounds(
    layer: &FontLayer,
    drawing: &Layer,
    station_id: Option<&str>,
    transform: Affine,
    slice_line: Line,
    visited: &mut HashSet<String>,
    acc: &mut Option<(f64, f64)>,
) {
    for shape in &drawing.shapes {
        match shape {
            Shape::Path(path) => {
                let nodes = &path.nodes;
                if nodes.len() < 2 {
                    continue;
                }
                let n = nodes.len();
                let is_closed = path.closed;
                // Find first on-curve node
                let Some(first_on) = nodes
                    .iter()
                    .position(|nd| !matches!(nd.nodetype, NodeType::OffCurve))
                else {
                    continue;
                };
                let mut idx = first_on;
                let mut cur_pt = transform * Point::new(nodes[idx].x, nodes[idx].y);
                let mut steps = 0usize;
                let max_steps = if is_closed { n } else { n - 1 - first_on };
                while steps < max_steps {
                    let next_idx = (idx + 1) % n;
                    if !is_closed && next_idx <= idx {
                        break;
                    }
                    let next_node = &nodes[next_idx];
                    if !matches!(next_node.nodetype, NodeType::OffCurve) {
                        let p1 = transform * Point::new(next_node.x, next_node.y);
                        let seg = Line::new(cur_pt, p1);
                        for hit in PathSeg::Line(seg).intersect_line(slice_line) {
                            push_slice_x(acc, seg.eval(hit.segment_t).x);
                        }
                        cur_pt = p1;
                        idx = next_idx;
                        steps += 1;
                    } else {
                        // Collect consecutive off-curve nodes (1 = quad, 2 = cubic)
                        let mut offs = Vec::with_capacity(2);
                        let mut k = next_idx;
                        let mut k_steps = 1usize;
                        while matches!(nodes[k].nodetype, NodeType::OffCurve)
                            && steps + k_steps <= max_steps
                        {
                            offs.push(transform * Point::new(nodes[k].x, nodes[k].y));
                            k = (k + 1) % n;
                            k_steps += 1;
                        }
                        if matches!(nodes[k].nodetype, NodeType::OffCurve) {
                            break;
                        }
                        let end_pt = transform * Point::new(nodes[k].x, nodes[k].y);
                        match offs.len() {
                            1 => {
                                let q = QuadBez::new(cur_pt, offs[0], end_pt);
                                for hit in PathSeg::Quad(q).intersect_line(slice_line) {
                                    push_slice_x(acc, q.eval(hit.segment_t).x);
                                }
                            }
                            2 => {
                                let c = CubicBez::new(cur_pt, offs[0], offs[1], end_pt);
                                for hit in PathSeg::Cubic(c).intersect_line(slice_line) {
                                    push_slice_x(acc, c.eval(hit.segment_t).x);
                                }
                            }
                            _ => {
                                // TrueType implied on-curve midpoints for >2 off-curves
                                let mut prev = cur_pt;
                                for w in 0..offs.len() {
                                    let p_end = if w + 1 < offs.len() {
                                        offs[w].midpoint(offs[w + 1])
                                    } else {
                                        end_pt
                                    };
                                    let q = QuadBez::new(prev, offs[w], p_end);
                                    for hit in PathSeg::Quad(q).intersect_line(slice_line) {
                                        push_slice_x(acc, q.eval(hit.segment_t).x);
                                    }
                                    prev = p_end;
                                }
                            }
                        }
                        cur_pt = end_pt;
                        idx = k;
                        steps += k_steps;
                    }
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
                        accumulate_horizontal_slice_bounds(
                            layer,
                            rd,
                            station_id,
                            next_transform,
                            slice_line,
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

/// Left sidebearing (`round(min_x)`, or `0.0` when empty).
pub fn drawing_lsb(layer: &FontLayer, drawing: &Layer) -> f64 {
    drawing_bounds(layer, drawing)
        .map(|(x0, _, _, _)| round_metric(x0) as f64)
        .unwrap_or(0.0)
}

/// Right sidebearing (`round(width - max_x)`, or `round(width)` when empty).
pub fn drawing_rsb(layer: &FontLayer, drawing: &Layer) -> f64 {
    match drawing_bounds(layer, drawing) {
        Some((_, _, x1, _)) => round_metric(drawing.width as f64 - x1) as f64,
        None => round_metric(drawing.width as f64) as f64,
    }
}

/// Round a metric value to nearest integer (matches `roundMetricValue` / `Math.round` in `babelfont-model.ts`).
pub fn round_metric(value: f64) -> f32 {
    value.round() as f32
}

/// Translate all geometry (paths, components, anchors) horizontally by `dx` and adjust `width` by `dx`.
pub fn apply_direct_lsb(layer: &FontLayer, drawing: &mut Layer, target_lsb: f64) -> bool {
    apply_direct_lsb_at_y(layer, drawing, target_lsb, None)
}

/// Translate all geometry (paths, components, anchors) horizontally by `dx` without changing `width`.
pub fn translate_drawing_contents_x(drawing: &mut Layer, dx: f64) {
    if dx.abs() <= 1e-6 {
        return;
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
}

/// Apply target LSB, optionally measuring at horizontal baseline offset `y`.
/// Returns `Some(dx)` when shifted, `None` when unchanged.
pub fn apply_direct_lsb_at_y_delta(
    layer: &FontLayer,
    drawing: &mut Layer,
    target_lsb: f64,
    offset_y: Option<f64>,
) -> Option<f64> {
    let current_lsb = match offset_y {
        Some(y) => match drawing_horizontal_slice_bounds(layer, drawing, y) {
            Some((min_x, _)) => round_metric(min_x) as f64,
            None => return None,
        },
        None => drawing_lsb(layer, drawing),
    };
    let dx = target_lsb - current_lsb;
    if dx.abs() <= 1e-6 {
        return None;
    }
    translate_drawing_contents_x(drawing, dx);
    drawing.width = round_metric(drawing.width as f64 + dx);
    Some(dx)
}

/// Apply target LSB, optionally measuring at horizontal baseline offset `y`.
pub fn apply_direct_lsb_at_y(
    layer: &FontLayer,
    drawing: &mut Layer,
    target_lsb: f64,
    offset_y: Option<f64>,
) -> bool {
    apply_direct_lsb_at_y_delta(layer, drawing, target_lsb, offset_y).is_some()
}

/// Adjust `width` so that `rsb == target_rsb`.
/// On an empty drawing (no geometry bounds), matches `babelfont-model.ts` by
/// setting `width` to `round_metric(target_rsb)`.
pub fn apply_direct_rsb(layer: &FontLayer, drawing: &mut Layer, target_rsb: f64) -> bool {
    apply_direct_rsb_at_y(layer, drawing, target_rsb, None)
}

/// Apply target RSB, optionally measuring at horizontal baseline offset `y`.
pub fn apply_direct_rsb_at_y(
    layer: &FontLayer,
    drawing: &mut Layer,
    target_rsb: f64,
    offset_y: Option<f64>,
) -> bool {
    let dw = match offset_y {
        Some(y) => match drawing_horizontal_slice_bounds(layer, drawing, y) {
            Some((_, max_x)) => {
                let current_rsb = round_metric(drawing.width as f64 - max_x) as f64;
                target_rsb - current_rsb
            }
            None => return false,
        },
        None => match drawing_bounds(layer, drawing) {
            Some((_, _, max_x, _)) => {
                let current_rsb = round_metric(drawing.width as f64 - max_x) as f64;
                target_rsb - current_rsb
            }
            None => target_rsb - round_metric(drawing.width as f64) as f64,
        },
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
                glyph_name: Some("a".to_string()),
                offset_y: None,
                op: None,
                opposite_side: false,
            })
        );
        assert_eq!(
            parse_metrics_key("==|a"),
            Some(ParsedMetricsKey::GlyphRef {
                glyph_name: Some("a".to_string()),
                offset_y: None,
                op: None,
                opposite_side: true,
            })
        );
        assert_eq!(
            parse_metrics_key("==a+20"),
            Some(ParsedMetricsKey::GlyphRef {
                glyph_name: Some("a".to_string()),
                offset_y: None,
                op: Some((MetricsOp::Add, 20.0)),
                opposite_side: false,
            })
        );
        assert_eq!(
            parse_metrics_key("=|"),
            Some(ParsedMetricsKey::GlyphRef {
                glyph_name: None,
                offset_y: None,
                op: None,
                opposite_side: true,
            })
        );
        assert_eq!(
            parse_metrics_key("=n@100-5"),
            Some(ParsedMetricsKey::GlyphRef {
                glyph_name: Some("n".to_string()),
                offset_y: Some(100.0),
                op: Some((MetricsOp::Sub, 5.0)),
                opposite_side: false,
            })
        );
        assert_eq!(
            parse_metrics_key_with_glyphs("=beh-ar+10", |g| g == "beh-ar"),
            Some(ParsedMetricsKey::GlyphRef {
                glyph_name: Some("beh-ar".to_string()),
                offset_y: None,
                op: Some((MetricsOp::Add, 10.0)),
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


pub mod kerning {
// Kerning lookup, group resolution, and pair-key helpers.

use crate::layer::FontLayer;
use smol_str::SmolStr;

/// Parse a `"left:right"` pair key into `(left, right)`.
pub fn parse_pair_key(key: &str) -> Option<(SmolStr, SmolStr)> {
    let sep = key.find(':')?;
    if sep == 0 || sep + 1 >= key.len() {
        return None;
    }
    Some((SmolStr::new(&key[..sep]), SmolStr::new(&key[sep + 1..])))
}

/// Find the `@group` key in `first_kern_groups` containing `glyph_name`, if any.
pub fn first_kern_group_key(layer: &FontLayer, glyph_name: &str) -> Option<SmolStr> {
    for (group_name, members) in layer.first_kern_groups() {
        if members.iter().any(|m| m.as_str() == glyph_name) {
            return Some(SmolStr::new(format!("@{group_name}")));
        }
    }
    None
}

/// Find the `@group` key in `second_kern_groups` containing `glyph_name`, if any.
pub fn second_kern_group_key(layer: &FontLayer, glyph_name: &str) -> Option<SmolStr> {
    for (group_name, members) in layer.second_kern_groups() {
        if members.iter().any(|m| m.as_str() == glyph_name) {
            return Some(SmolStr::new(format!("@{group_name}")));
        }
    }
    None
}

/// Resolve the effective LTR kerning value between two glyph names at `station_id`.
///
/// Precedence (highest to lowest):
/// 1. `(first, second)`
/// 2. `(first, @second_group)`
/// 3. `(@first_group, second)`
/// 4. `(@first_group, @second_group)`
pub fn resolve_ltr_kerning(
    layer: &FontLayer,
    station_id: &str,
    first_glyph: &str,
    second_glyph: &str,
) -> f64 {
    let Some(station) = layer.stations().iter().find(|s| s.id == station_id) else {
        return 0.0;
    };

    let f_key = SmolStr::new(first_glyph);
    let s_key = SmolStr::new(second_glyph);
    if let Some(&val) = station.kerning.get(&(f_key.clone(), s_key.clone())) {
        return val as f64;
    }

    let second_group = second_kern_group_key(layer, second_glyph);
    if let Some(sg) = &second_group {
        if let Some(&val) = station.kerning.get(&(f_key.clone(), sg.clone())) {
            return val as f64;
        }
    }

    let first_group = first_kern_group_key(layer, first_glyph);
    if let Some(fg) = &first_group {
        if let Some(&val) = station.kerning.get(&(fg.clone(), s_key)) {
            return val as f64;
        }
    }

    if let (Some(fg), Some(sg)) = (first_group, second_group) {
        if let Some(&val) = station.kerning.get(&(fg, sg)) {
            return val as f64;
        }
    }

    0.0
}

/// Return all glyph names represented by a kerning operand (`"A"` or `"@kern1_A"`).
pub fn expand_kerning_operand(layer: &FontLayer, side: KerningSide, operand: &str) -> Vec<SmolStr> {
    if let Some(group_name) = operand.strip_prefix('@') {
        let groups = match side {
            KerningSide::First => layer.first_kern_groups(),
            KerningSide::Second => layer.second_kern_groups(),
        };
        groups.get(group_name).cloned().unwrap_or_default()
    } else if operand.is_empty() {
        Vec::new()
    } else {
        vec![SmolStr::new(operand)]
    }
}

/// Which side of a kerning pair a group belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KerningSide {
    First,
    Second,
}

}


pub mod locations {
// Designspace / userspace axis range extension helpers shared between
// the browser UI (`locations.ts`) and standalone `counterpunch-py`.

use serde_json::{Map as JsonMap, Value as JsonValue};

fn extrapolate_userspace_for_designspace(map: &[(f64, f64)], design_value: f64) -> f64 {
    let mut sorted = map.to_vec();
    sorted.sort_by(|a, b| a.1.total_cmp(&b.1));
    if sorted.is_empty() {
        return design_value;
    }
    if sorted.len() == 1 {
        let (u, d) = sorted[0];
        return u + (design_value - d);
    }
    let min_design = sorted[0].1;
    let max_design = sorted[sorted.len() - 1].1;
    if design_value >= max_design {
        let (u0, d0) = sorted[sorted.len() - 2];
        let (u1, d1) = sorted[sorted.len() - 1];
        if d1 == d0 {
            return u1 + (design_value - d1);
        }
        return u0 + ((design_value - d0) * (u1 - u0)) / (d1 - d0);
    }
    if design_value <= min_design {
        let (u0, d0) = sorted[0];
        let (u1, d1) = sorted[1];
        if d1 == d0 {
            return u0 + (design_value - d0);
        }
        return u0 + ((design_value - d0) * (u1 - u0)) / (d1 - d0);
    }
    for pair in sorted.windows(2) {
        let (u0, d0) = pair[0];
        let (u1, d1) = pair[1];
        let min_seg = d0.min(d1);
        let max_seg = d0.max(d1);
        if design_value < min_seg || design_value > max_seg || d0 == d1 {
            continue;
        }
        return u0 + ((design_value - d0) * (u1 - u0)) / (d1 - d0);
    }
    sorted[sorted.len() - 1].0
}

fn piecewise_linear_designspace_to_userspace(map: &[(f64, f64)], design_value: f64) -> f64 {
    if map.is_empty() {
        return design_value;
    }
    let mut sorted = map.to_vec();
    sorted.sort_by(|a, b| a.1.total_cmp(&b.1));
    if design_value <= sorted[0].1 {
        return sorted[0].0;
    }
    if design_value >= sorted[sorted.len() - 1].1 {
        return sorted[sorted.len() - 1].0;
    }
    for pair in sorted.windows(2) {
        let (u0, d0) = pair[0];
        let (u1, d1) = pair[1];
        if design_value >= d0 && design_value <= d1 {
            if d1 == d0 {
                return u0;
            }
            return u0 + ((design_value - d0) * (u1 - u0)) / (d1 - d0);
        }
    }
    sorted[sorted.len() - 1].0
}

/// Extend axis userspace min/max (and map endpoints when present) so a station
/// designspace location is inside the declared axis range.
/// Returns `{ "axes": [...], "changed": bool }`.
pub fn extend_axes_for_designspace_location(
    axes: &[JsonValue],
    design_location: Option<&JsonMap<String, JsonValue>>,
) -> JsonValue {
    let Some(design_location) = design_location else {
        return serde_json::json!({ "axes": axes, "changed": false });
    };
    if axes.is_empty() || design_location.is_empty() {
        return serde_json::json!({ "axes": axes, "changed": false });
    }

    let mut changed = false;
    let mut next_axes = Vec::with_capacity(axes.len());

    for axis in axes {
        let Some(mut obj) = axis.as_object().cloned() else {
            next_axes.push(axis.clone());
            continue;
        };
        let Some(tag) = obj.get("tag").and_then(JsonValue::as_str).filter(|s| !s.is_empty()) else {
            next_axes.push(JsonValue::Object(obj));
            continue;
        };
        let Some(design_value) = design_location
            .get(tag)
            .and_then(JsonValue::as_f64)
            .filter(|v| v.is_finite())
        else {
            next_axes.push(JsonValue::Object(obj));
            continue;
        };

        let map: Vec<(f64, f64)> = obj
            .get("map")
            .and_then(JsonValue::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|pair| {
                        let p = pair.as_array()?;
                        let u = p.first()?.as_f64()?;
                        let d = p.get(1)?.as_f64()?;
                        if u.is_finite() && d.is_finite() {
                            Some((u, d))
                        } else {
                            None
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();

        let current_min = obj.get("min").and_then(JsonValue::as_f64).filter(|v| v.is_finite());
        let current_max = obj.get("max").and_then(JsonValue::as_f64).filter(|v| v.is_finite());

        if map.is_empty() {
            let mut next_min = current_min.unwrap_or(design_value);
            let mut next_max = current_max.unwrap_or(design_value);
            if design_value < next_min {
                next_min = design_value;
                changed = true;
            }
            if design_value > next_max {
                next_max = design_value;
                changed = true;
            }
            obj.insert("min".into(), serde_json::json!(next_min));
            obj.insert("max".into(), serde_json::json!(next_max));
            next_axes.push(JsonValue::Object(obj));
            continue;
        }

        let min_design = map.iter().map(|(_, d)| *d).fold(f64::INFINITY, f64::min);
        let max_design = map.iter().map(|(_, d)| *d).fold(f64::NEG_INFINITY, f64::max);
        let mut next_min = current_min.or(current_max).unwrap_or(f64::NAN);
        let mut next_max = current_max.or(current_min).unwrap_or(f64::NAN);
        let mut next_map = map.clone();

        if design_value < min_design || design_value > max_design {
            let userspace = extrapolate_userspace_for_designspace(&map, design_value);
            next_map.retain(|(u, d)| *u != userspace && *d != design_value);
            next_map.push((userspace, design_value));
            next_map.sort_by(|a, b| a.0.total_cmp(&b.0));
            if design_value > max_design {
                next_max = next_max.max(userspace);
            } else {
                next_min = next_min.min(userspace);
            }
            changed = true;
        } else {
            let userspace_at = piecewise_linear_designspace_to_userspace(&map, design_value);
            if userspace_at.is_finite() {
                if userspace_at < next_min {
                    next_min = userspace_at;
                    changed = true;
                }
                if userspace_at > next_max {
                    next_max = userspace_at;
                    changed = true;
                }
            }
        }

        obj.insert("min".into(), serde_json::json!(next_min));
        obj.insert("max".into(), serde_json::json!(next_max));
        obj.insert(
            "map".into(),
            JsonValue::Array(
                next_map
                    .into_iter()
                    .map(|(u, d)| serde_json::json!([u, d]))
                    .collect(),
            ),
        );
        next_axes.push(JsonValue::Object(obj));
    }

    serde_json::json!({ "axes": next_axes, "changed": changed })
}

}

#[cfg(test)]
mod cw1_tests {
    use super::*;
    use crate::recomposition::recompose_cascade;
    use babelfont::{Component, Font, Glyph, Layer, LayerType, Master, Shape};
    use smol_str::SmolStr;
    use std::sync::Arc;

    #[test]
    fn cw1_apply_direct_rsb_on_empty_drawing_is_idempotent() {
        let mut font = Font::new();
        font.masters
            .push(Master::new("Regular", "m1", Default::default()));

        let mut g_empty_ref = Glyph::new("empty_ref");
        let mut l_ref = Layer::new(500.0);
        l_ref.id = Some("m1".to_string());
        l_ref.master = LayerType::DefaultForMaster("m1".to_string());
        g_empty_ref.layers.push(l_ref);

        let mut g_comp = Glyph::new("empty_comp");
        g_comp.format_specific.insert(
            GLYPH_METRIC_RIGHT_KEY.to_string(),
            serde_json::json!("=empty_ref"),
        );
        let mut l_comp = Layer::new(200.0);
        l_comp.id = Some("m1".to_string());
        l_comp.master = LayerType::DefaultForMaster("m1".to_string());
        l_comp.shapes.push(Shape::Component(Component {
            reference: SmolStr::new("empty_ref"),
            ..Default::default()
        }));
        g_comp.layers.push(l_comp);

        font.glyphs.push(g_empty_ref);
        font.glyphs.push(g_comp);

        let mut layer = FontLayer::from_base(Arc::new(font));

        // Direct apply_direct_rsb on an empty drawing sets width = target_rsb idempotently.
        let mut d = layer.get_glyph("empty_comp").unwrap().layers[0].clone();
        assert!(
            apply_direct_rsb(&layer, &mut d, 500.0),
            "CW-1: first apply_direct_rsb should update width from 200 to 500"
        );
        assert_eq!(d.width, 500.0);
        assert!(
            !apply_direct_rsb(&layer, &mut d, 500.0),
            "CW-1: second apply_direct_rsb with same target must be a no-op"
        );
        assert_eq!(d.width, 500.0);

        // Cascading recomposition with metric_right = "=empty_ref" must converge to 500
        // without runaway width growth across repeated cascade passes.
        let changed1 = recompose_cascade(&mut layer, &[SmolStr::new("empty_ref")], Some("m1"));
        assert!(changed1.contains("empty_comp"));
        assert_eq!(
            layer.get_glyph("empty_comp").unwrap().layers[0].width,
            500.0
        );

        let changed2 = recompose_cascade(&mut layer, &[SmolStr::new("empty_ref")], Some("m1"));
        assert!(
            !changed2.contains("empty_comp"),
            "CW-1: second recompose_cascade pass must not mutate empty_comp again"
        );
        assert_eq!(
            layer.get_glyph("empty_comp").unwrap().layers[0].width,
            500.0
        );
    }
}
