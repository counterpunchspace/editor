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
/// Internal `format_specific` key storing a drawing's horizontal offset inside `babelfont::Layer`.
/// In Y.Doc and internal drawing JSON this is stored as top-level `"offset"`.
/// Never exported to external source formats (`.glyphs`, UFO, Designspace, `.babelfont`).
pub const DRAWING_OFFSET_FS_KEY: &str = "com.counterpunch.drawingOffset";

#[inline]
pub fn drawing_offset(drawing: &Layer) -> f64 {
    drawing
        .format_specific
        .get(DRAWING_OFFSET_FS_KEY)
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite())
        .map(|v| if v == 0.0 { 0.0 } else { v })
        .unwrap_or(0.0)
}

#[inline]
pub fn set_drawing_offset(drawing: &mut Layer, offset: f64) -> bool {
    if !offset.is_finite() {
        return false;
    }
    let canon = if offset == 0.0 { 0.0 } else { offset };
    if canon == 0.0 {
        drawing.format_specific.remove(DRAWING_OFFSET_FS_KEY);
    } else if let Some(num) = serde_json::Number::from_f64(canon) {
        drawing
            .format_specific
            .insert(DRAWING_OFFSET_FS_KEY.to_string(), serde_json::Value::Number(num));
    } else {
        return false;
    }
    true
}

/// Shift a drawing's horizontal `offset` by `dx` without modifying shapes, anchors, or `width`.
#[inline]
pub fn shift_drawing_offset(drawing: &mut Layer, dx: f64) -> bool {
    if !dx.is_finite() || dx.abs() <= 1e-6 {
        return false;
    }
    let next = drawing_offset(drawing) + dx;
    set_drawing_offset(drawing, next)
}

/// Bake `drawing.offset` into `drawing.shapes` and `drawing.anchors` and reset `offset` to `0.0`.
pub fn bake_drawing_offset_on_layer(drawing: &mut Layer) {
    let dx = drawing_offset(drawing);
    drawing.format_specific.remove(DRAWING_OFFSET_FS_KEY);
    if dx.is_finite() && dx.abs() > 1e-9 {
        translate_drawing_contents_x(drawing, dx);
    }
}

/// Bake drawing offsets across every layer of a glyph.
pub fn bake_drawing_offsets_in_glyph(glyph: &mut Glyph) {
    for layer in &mut glyph.layers {
        bake_drawing_offset_on_layer(layer);
    }
}

/// Bake drawing offsets across every glyph in a font.
pub fn bake_drawing_offsets_in_font(font: &mut babelfont::Font) {
    for glyph in font.glyphs.iter_mut() {
        bake_drawing_offsets_in_glyph(glyph);
    }
}

/// Hoist any internal `com.counterpunch.drawingOffset` out of `layer["format_specific"]`
/// into top-level `layer["offset"]` (omitting `offset` when 0 unless already present)
/// and remove `format_specific` if it becomes empty.
pub fn hoist_drawing_offset_in_layer_json(layer_val: &mut serde_json::Value) {
    let Some(obj) = layer_val.as_object_mut() else {
        return;
    };
    let mut fs_offset: Option<f64> = None;
    let mut remove_empty_fs = false;
    if let Some(fs_map) = obj
        .get_mut("format_specific")
        .and_then(serde_json::Value::as_object_mut)
    {
        if let Some(raw) = fs_map.remove(DRAWING_OFFSET_FS_KEY) {
            if let Some(v) = raw.as_f64().filter(|v| v.is_finite()) {
                fs_offset = Some(if v == 0.0 { 0.0 } else { v });
            }
            if fs_map.is_empty() {
                remove_empty_fs = true;
            }
        }
    }
    if remove_empty_fs {
        obj.remove("format_specific");
    }
    if !obj.contains_key("offset") {
        if let Some(off) = fs_offset {
            if off != 0.0 {
                if let Some(num) = serde_json::Number::from_f64(off) {
                    obj.insert("offset".to_string(), serde_json::Value::Number(num));
                }
            }
        }
    }
}

/// Hoist internal `com.counterpunch.drawingOffset` on every layer in a serialized glyph JSON object.
pub fn hoist_drawing_offsets_in_glyph_json(glyph_val: &mut serde_json::Value) {
    if let Some(layers) = glyph_val
        .get_mut("layers")
        .and_then(serde_json::Value::as_array_mut)
    {
        for layer in layers {
            hoist_drawing_offset_in_layer_json(layer);
        }
    }
}

/// Which horizontal sidebearing a metrics key targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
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

enum MetricsKeyPrefix<'a> {
    Resolved(ParsedMetricsKey),
    Expr { opposite_side: bool, expr: &'a str },
}

fn parse_metrics_key_prefix(raw: &str) -> Option<MetricsKeyPrefix<'_>> {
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
                .then_some(MetricsKeyPrefix::Resolved(ParsedMetricsKey::RelativeOffset(
                    offset,
                )));
        }
    }

    // Pure numeric: `=50`, `==50`
    if let Ok(val) = body.parse::<f64>() {
        return val
            .is_finite()
            .then_some(MetricsKeyPrefix::Resolved(ParsedMetricsKey::Absolute(val)));
    }

    let (opposite_side, expr) = match body.strip_prefix('|') {
        Some(rest) => (true, rest.trim()),
        None => (false, body),
    };

    // Self-mirror: `=|`, or self-mirror with suffix: `=|+10`, `=|-5`, `=|*0.5`, `=|@100`
    if expr.is_empty() {
        return opposite_side.then_some(MetricsKeyPrefix::Resolved(ParsedMetricsKey::GlyphRef {
            glyph_name: None,
            offset_y: None,
            op: None,
            opposite_side: true,
        }));
    }
    if opposite_side && expr.starts_with(['@', '+', '-', '*', '/']) {
        let (offset_y, op) = parse_suffix_tail(expr)?;
        return Some(MetricsKeyPrefix::Resolved(ParsedMetricsKey::GlyphRef {
            glyph_name: None,
            offset_y,
            op,
            opposite_side: true,
        }));
    }

    Some(MetricsKeyPrefix::Expr {
        opposite_side,
        expr,
    })
}

fn glyph_ref_key(
    name: &str,
    offset_y: Option<f64>,
    op: Option<(MetricsOp, f64)>,
    opposite_side: bool,
) -> ParsedMetricsKey {
    ParsedMetricsKey::GlyphRef {
        glyph_name: Some(name.to_string()),
        offset_y,
        op,
        opposite_side,
    }
}

/// Parse a metrics key string using a glyph-name lookup predicate so glyph names
/// containing `-` or `+` (e.g. `=beh-ar+10`) match the longest valid glyph prefix.
pub fn parse_metrics_key_with_glyphs<F>(raw: &str, has_glyph: F) -> Option<ParsedMetricsKey>
where
    F: Fn(&str) -> bool,
{
    let (opposite_side, expr) = match parse_metrics_key_prefix(raw)? {
        MetricsKeyPrefix::Resolved(parsed) => return Some(parsed),
        MetricsKeyPrefix::Expr {
            opposite_side,
            expr,
        } => (opposite_side, expr),
    };

    // Exact glyph-name match first
    if has_glyph(expr) {
        return Some(glyph_ref_key(expr, None, None, opposite_side));
    }

    // Scan right-to-left for the longest valid glyph-name prefix before an operator
    for (idx, ch) in expr.char_indices().rev() {
        if idx == 0 || !is_suffix_op(ch) {
            continue;
        }
        let candidate = expr[..idx].trim();
        if !candidate.is_empty() && has_glyph(candidate) {
            if let Some((offset_y, op)) = parse_suffix_tail(&expr[idx..]) {
                return Some(glyph_ref_key(candidate, offset_y, op, opposite_side));
            }
        }
    }

    // Fallback without glyph-set match (for standalone parse_metrics_key)
    None
}

/// Parse a metrics key string (`=a`, `=a+20`, `=a@100-5`, `=a*0.5`, `=+25`, `=-15`, `==50`, `=|`).
pub fn parse_metrics_key(raw: &str) -> Option<ParsedMetricsKey> {
    let (opposite_side, expr) = match parse_metrics_key_prefix(raw)? {
        MetricsKeyPrefix::Resolved(parsed) => return Some(parsed),
        MetricsKeyPrefix::Expr {
            opposite_side,
            expr,
        } => (opposite_side, expr),
    };

    // Try splitting at `@` first, then right-to-left at `+`, `-`, `*`, `/`
    if let Some(at_idx) = expr.find('@') {
        if at_idx > 0 {
            let name = expr[..at_idx].trim();
            if let Some((offset_y, op)) = parse_suffix_tail(&expr[at_idx..]) {
                return Some(glyph_ref_key(name, offset_y, op, opposite_side));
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
                return Some(glyph_ref_key(name, offset_y, op, opposite_side));
            }
        }
    }

    Some(glyph_ref_key(expr, None, None, opposite_side))
}

/// CW-32: Returns `true` when `component` explicitly carries
/// `com.schriftgestalt.Glyphs.alignment == 1` (integer `1`, float `1.0`, or `"1"`).
pub fn component_has_explicit_automatic_alignment(component: &babelfont::Component) -> bool {
    match component.format_specific.get(COMPONENT_ALIGNMENT_KEY) {
        Some(serde_json::Value::Number(number)) => {
            number.as_i64() == Some(1) || number.as_f64() == Some(1.0)
        }
        Some(serde_json::Value::String(text)) => text.trim() == "1",
        _ => false,
    }
}

/// Extract a non-empty metrics-key string from a `format_specific` map, accepting
/// both JSON strings and JSON numbers (e.g. `50` -> `"50"`).
pub fn format_specific_metric_string(
    map: &babelfont::FormatSpecific,
    key: &str,
) -> Option<String> {
    map.get(key).and_then(|value| match value {
        serde_json::Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
        serde_json::Value::Number(number) => Some(number.to_string()),
        _ => None,
    })
}

/// Parse an automatic composite relative sidebearing offset (`=+40`, `=-15`, `==+12.5`,
/// or bare `+20`/`-15`). Returns `None` for absolute constants (`=100`), glyph references,
/// or non-finite values.
pub fn parse_automatic_sidebearing_delta(raw_key: &str) -> Option<f64> {
    match parse_metrics_key(raw_key) {
        Some(ParsedMetricsKey::RelativeOffset(delta)) => Some(delta),
        _ => None,
    }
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
    format_specific_metric_string(&drawing.format_specific, drawing_key)
        .or_else(|| format_specific_metric_string(&glyph.format_specific, glyph_key))
}

/// Return `true` if `drawing` has a local (drawing-level) metrics key on `side`.
pub fn has_local_metrics_key(drawing: &Layer, side: SidebearingSide) -> bool {
    let drawing_key = match side {
        SidebearingSide::Left => DRAWING_METRIC_LEFT_KEY,
        SidebearingSide::Right => DRAWING_METRIC_RIGHT_KEY,
    };
    format_specific_metric_string(&drawing.format_specific, drawing_key).is_some()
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

/// Canonical axis-aligned bounding box `(min_x, min_y, max_x, max_y)` of a drawing,
/// optionally including explicit drawing anchors.
pub fn drawing_bounds_with_anchors(
    layer: &FontLayer,
    drawing: &Layer,
    include_anchors: bool,
) -> Option<(f64, f64, f64, f64)> {
    let mut acc = drawing_bounds_transformed(layer, drawing, Affine::IDENTITY);
    if include_anchors {
        let dx = drawing_offset(drawing);
        for a in &drawing.anchors {
            if a.x.is_finite() && a.y.is_finite() {
                push_point_bounds(&mut acc, Point::new(a.x + dx, a.y));
            }
        }
    }
    acc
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

enum DrawingGeomItem {
    Point(Point),
    Seg(PathSeg),
}

fn emit_path_geom_items(
    path: &babelfont::Path,
    transform: Affine,
    on_item: &mut impl FnMut(DrawingGeomItem),
) {
    let nodes = &path.nodes;
    if nodes.is_empty() {
        return;
    }
    let n = nodes.len();
    let Some(first_on) = nodes
        .iter()
        .position(|nd| !matches!(nd.nodetype, NodeType::OffCurve))
    else {
        for node in nodes {
            on_item(DrawingGeomItem::Point(
                transform * Point::new(node.x, node.y),
            ));
        }
        return;
    };
    let mut idx = first_on;
    let mut cur_pt = transform * Point::new(nodes[idx].x, nodes[idx].y);
    on_item(DrawingGeomItem::Point(cur_pt));
    if n < 2 {
        return;
    }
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
            on_item(DrawingGeomItem::Seg(PathSeg::Line(Line::new(cur_pt, p1))));
            cur_pt = p1;
            idx = next_idx;
            steps += 1;
        } else {
            let mut offs = Vec::with_capacity(2);
            let mut k = next_idx;
            let mut k_steps = 1usize;
            while matches!(nodes[k].nodetype, NodeType::OffCurve) && steps + k_steps <= max_steps {
                offs.push(transform * Point::new(nodes[k].x, nodes[k].y));
                k = (k + 1) % n;
                k_steps += 1;
            }
            if matches!(nodes[k].nodetype, NodeType::OffCurve) {
                break;
            }
            let end_pt = transform * Point::new(nodes[k].x, nodes[k].y);
            match offs.len() {
                1 => on_item(DrawingGeomItem::Seg(PathSeg::Quad(QuadBez::new(
                    cur_pt, offs[0], end_pt,
                )))),
                2 => on_item(DrawingGeomItem::Seg(PathSeg::Cubic(CubicBez::new(
                    cur_pt, offs[0], offs[1], end_pt,
                )))),
                _ => {
                    let mut prev = cur_pt;
                    for w in 0..offs.len() {
                        let p_end = if w + 1 < offs.len() {
                            offs[w].midpoint(offs[w + 1])
                        } else {
                            end_pt
                        };
                        on_item(DrawingGeomItem::Seg(PathSeg::Quad(QuadBez::new(
                            prev, offs[w], p_end,
                        ))));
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

fn for_each_drawing_path_segment(
    layer: &FontLayer,
    drawing: &Layer,
    station_id: Option<&str>,
    transform: Affine,
    visited: &mut HashSet<String>,
    on_item: &mut impl FnMut(DrawingGeomItem),
) {
    let dx = drawing_offset(drawing);
    let effective_transform = if dx.abs() > 1e-9 {
        transform * Affine::translate((dx, 0.0))
    } else {
        transform
    };
    let inktrap_cfg = crate::inktrap::inktrap_config_from_format_specific(layer.format_specific());
    let inktrapped_paths: Option<Vec<babelfont::Path>> = inktrap_cfg
        .as_ref()
        .map(|cfg| crate::inktrap::effective_drawing_paths(drawing, Some(cfg)));
    if let Some(paths) = &inktrapped_paths {
        for path in paths {
            emit_path_geom_items(path, effective_transform, on_item);
        }
    }
    for shape in &drawing.shapes {
        match shape {
            Shape::Path(path) => {
                if inktrapped_paths.is_some() {
                    continue;
                }
                let expanded_pen = crate::pen::expand_pen_path(path);
                let paths_slice: &[babelfont::Path] = match &expanded_pen {
                    Some(v) => v.as_slice(),
                    None => std::slice::from_ref(path),
                };
                for path in paths_slice {
                    emit_path_geom_items(path, effective_transform, on_item);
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
                        let next_transform = effective_transform * comp.transform.as_affine();
                        for_each_drawing_path_segment(
                            layer,
                            rd,
                            station_id,
                            next_transform,
                            visited,
                            on_item,
                        );
                    }
                }
                visited.remove(comp.reference.as_str());
            }
            Shape::FormatSpecific(_) => {}
        }
    }
}

fn accumulate_drawing_bounds(
    layer: &FontLayer,
    drawing: &Layer,
    station_id: Option<&str>,
    transform: Affine,
    visited: &mut HashSet<String>,
    acc: &mut Option<(f64, f64, f64, f64)>,
) {
    for_each_drawing_path_segment(layer, drawing, station_id, transform, visited, &mut |item| {
        match item {
            DrawingGeomItem::Point(pt) => push_point_bounds(acc, pt),
            DrawingGeomItem::Seg(seg) => push_rect_bounds(acc, seg.bounding_box()),
        }
    });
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
    for_each_drawing_path_segment(
        layer,
        drawing,
        station_id,
        Affine::IDENTITY,
        &mut visited,
        &mut |item| {
            if let DrawingGeomItem::Seg(seg) = item {
                for hit in seg.intersect_line(slice_line) {
                    push_slice_x(&mut acc, seg.eval(hit.segment_t).x);
                }
            }
        },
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

/// Round a metric value to nearest integer, with `.5` rounding toward `+∞`
/// (matches `roundMetricValue` / `Math.round` in `babelfont-model.ts`).
pub fn round_metric(value: f64) -> f32 {
    if !value.is_finite() {
        return value as f32;
    }
    (value + 0.5).floor() as f32
}

/// Translate all geometry (paths, components, anchors) horizontally by `dx` without changing `width`.
pub fn translate_drawing_contents_x(drawing: &mut Layer, dx: f64) {
    if !dx.is_finite() || dx.abs() <= 1e-6 {
        return;
    }
    let canon = |v: f64| if v == 0.0 { 0.0 } else { v };
    for shape in &mut drawing.shapes {
        match shape {
            Shape::Path(path) => {
                for node in &mut path.nodes {
                    node.x = canon(node.x + dx);
                }
            }
            Shape::Component(comp) => {
                comp.transform.translation.0 = canon(comp.transform.translation.0 + dx);
            }
            Shape::FormatSpecific(_) => {}
        }
    }
    for anchor in &mut drawing.anchors {
        anchor.x = canon(anchor.x + dx);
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
    if !target_lsb.is_finite() || offset_y.is_some_and(|y| !y.is_finite()) {
        return None;
    }
    let current_lsb = match offset_y {
        Some(y) => match drawing_horizontal_slice_bounds(layer, drawing, y) {
            Some((min_x, _)) => round_metric(min_x) as f64,
            None => return None,
        },
        None => drawing_lsb(layer, drawing),
    };
    let dx = target_lsb - current_lsb;
    if !dx.is_finite() || dx.abs() <= 1e-6 {
        return None;
    }
    // CW-261: Verify the resulting `f32` width is finite BEFORE shifting offset.
    let next_width = round_metric(drawing.width as f64 + dx);
    if !next_width.is_finite() {
        return None;
    }
    shift_drawing_offset(drawing, dx);
    drawing.width = if next_width == 0.0 { 0.0 } else { next_width };
    Some(dx)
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
    if !target_rsb.is_finite() || offset_y.is_some_and(|y| !y.is_finite()) {
        return false;
    }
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
    if !dw.is_finite() || dw.abs() <= 1e-6 {
        return false;
    }
    let next_width = round_metric(drawing.width as f64 + dw);
    if !next_width.is_finite() {
        return false;
    }
    drawing.width = if next_width == 0.0 { 0.0 } else { next_width };
    true
}

/// Baked compile-facing overrides for an automatic composite with relative
/// `=+/-=` metrics keys.
#[derive(Debug, Clone)]
pub struct CompileDrawingBake {
    pub width: f32,
    pub placements: Vec<(f64, f64)>,
}

/// Compute compile-facing baked width and component translations for an
/// automatic composite drawing with relative `=+/-=` metrics keys.
/// Returns `None` when the drawing needs no compile-facing adjustment.
pub fn compute_compile_drawing_bake(
    font_layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
    is_automatic: bool,
) -> Option<CompileDrawingBake> {
    if !is_automatic {
        return None;
    }
    let left_offset = effective_metrics_key(glyph, drawing, SidebearingSide::Left)
        .and_then(|k| parse_metrics_key(&k))
        .and_then(|parsed| match parsed {
            ParsedMetricsKey::RelativeOffset(v) => Some(v),
            _ => None,
        })
        .unwrap_or(0.0);
    let right_offset = effective_metrics_key(glyph, drawing, SidebearingSide::Right)
        .and_then(|k| parse_metrics_key(&k))
        .and_then(|parsed| match parsed {
            ParsedMetricsKey::RelativeOffset(v) => Some(v),
            _ => None,
        })
        .unwrap_or(0.0);

    if left_offset.abs() <= 1e-6 && right_offset.abs() <= 1e-6 {
        return None;
    }

    if let Some(layout) =
        crate::recomposition::compute_automatic_layout(font_layer, glyph, drawing)
    {
        let placements = layout
            .placements
            .iter()
            .map(|p| {
                let tx = round_metric(p.tx + left_offset) as f64;
                let ty = round_metric(p.ty) as f64;
                (if tx == 0.0 { 0.0 } else { tx }, if ty == 0.0 { 0.0 } else { ty })
            })
            .collect();
        let width = round_metric(layout.derived_width);
        return Some(CompileDrawingBake {
            width: if width == 0.0 { 0.0 } else { width },
            placements,
        });
    }

    if left_offset.abs() > 1e-6 {
        let off = drawing_offset(drawing);
        let mut placements = Vec::new();
        for shape in &drawing.shapes {
            if let Shape::Component(comp) = shape {
                let tx = comp.transform.translation.0 + off + left_offset;
                let ty = comp.transform.translation.1;
                placements.push((if tx == 0.0 { 0.0 } else { tx }, if ty == 0.0 { 0.0 } else { ty }));
            }
        }
        return Some(CompileDrawingBake {
            width: drawing.width,
            placements,
        });
    }

    None
}

/// Recursively decompose a single component shape at `comp_idx` into transformed
/// `babelfont::Path` contours using `babelfont::DecomposedAffine::as_affine()`.
pub fn decompose_component_in_layer(
    layer: &FontLayer,
    drawing: &Layer,
    comp_idx: usize,
) -> Option<Vec<babelfont::Path>> {
    let Shape::Component(comp) = drawing.shapes.get(comp_idx)? else {
        return None;
    };
    let station_id = drawing_station_id(drawing);
    let mut visited = HashSet::new();
    let mut out = Vec::new();
    collect_decomposed_component_paths(
        layer,
        comp,
        station_id,
        Affine::IDENTITY,
        &mut visited,
        &mut out,
    );
    Some(out)
}

fn collect_decomposed_component_paths(
    layer: &FontLayer,
    comp: &babelfont::Component,
    station_id: Option<&str>,
    parent_affine: Affine,
    visited: &mut HashSet<String>,
    out: &mut Vec<babelfont::Path>,
) {
    if !visited.insert(comp.reference.to_string()) {
        return;
    }
    if let Some(ref_glyph) = layer.get_glyph(&comp.reference) {
        let ref_drawing = station_id
            .and_then(|sid| find_station_drawing(ref_glyph, sid))
            .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background));
        if let Some(rd) = ref_drawing {
            let dx = drawing_offset(rd);
            let mut affine = parent_affine * comp.transform.as_affine();
            if dx.abs() > 1e-9 {
                affine *= Affine::translate((dx, 0.0));
            }
            for shape in &rd.shapes {
                match shape {
                    Shape::Path(path) => {
                        let mut cloned = path.clone();
                        for node in &mut cloned.nodes {
                            let pt = affine * Point::new(node.x, node.y);
                            node.x = if pt.x == 0.0 { 0.0 } else { pt.x };
                            node.y = if pt.y == 0.0 { 0.0 } else { pt.y };
                        }
                        out.push(cloned);
                    }
                    Shape::Component(nested) => {
                        collect_decomposed_component_paths(
                            layer,
                            nested,
                            station_id,
                            affine,
                            visited,
                            out,
                        );
                    }
                    Shape::FormatSpecific(_) => {}
                }
            }
        }
    }
    visited.remove(comp.reference.as_str());
}

/// Produce a compile-facing clone of `drawing` using full font context:
/// recomputes automatic layout for relative `=+/-=` metrics keys so both
/// component translations and advance width are canonical (never double-adding
/// on recomposed drawings, and self-healing unrecomposed drawings).
pub fn to_compile_drawing_in_layer(
    font_layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
    is_automatic: bool,
) -> Layer {
    let mut out = drawing.clone();
    bake_drawing_offset_on_layer(&mut out);
    let Some(bake) = compute_compile_drawing_bake(font_layer, glyph, drawing, is_automatic) else {
        return out;
    };
    let mut comp_idx = 0usize;
    for shape in &mut out.shapes {
        if let Shape::Component(comp) = shape {
            if let Some(&(tx, ty)) = bake.placements.get(comp_idx) {
                comp.transform.translation.0 = tx;
                comp.transform.translation.1 = ty;
            }
            comp_idx += 1;
        }
    }
    out.width = bake.width;
    out
}

/// Produce a compile-facing clone of `drawing` without full font context:
/// bakes the left offset into component X translations (leaving explicit anchors
/// untouched). Prefer [`to_compile_drawing_in_layer`] whenever a [`FontLayer`] is available.
pub fn to_compile_drawing(glyph: &Glyph, drawing: &Layer, is_automatic: bool) -> Layer {
    let mut out = drawing.clone();
    bake_drawing_offset_on_layer(&mut out);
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

/// Find all `@group` keys in `groups` containing `glyph_name`, sorted alphabetically.
pub fn collect_kern_group_keys(
    groups: &indexmap::IndexMap<SmolStr, Vec<SmolStr>>,
    glyph_name: &str,
) -> Vec<SmolStr> {
    let mut keys: Vec<SmolStr> = groups
        .iter()
        .filter(|(_, members)| members.iter().any(|m| m.as_str() == glyph_name))
        .map(|(group_name, _)| {
            let stripped = group_name.strip_prefix('@').unwrap_or(group_name.as_str());
            SmolStr::new(format!("@{stripped}"))
        })
        .collect();
    keys.sort();
    keys
}

/// Find the first `@group` key in `first_kern_groups` containing `glyph_name`, if any.
pub fn first_kern_group_key(layer: &FontLayer, glyph_name: &str) -> Option<SmolStr> {
    collect_kern_group_keys(layer.first_kern_groups(), glyph_name)
        .into_iter()
        .next()
}

/// Find the first `@group` key in `second_kern_groups` containing `glyph_name`, if any.
pub fn second_kern_group_key(layer: &FontLayer, glyph_name: &str) -> Option<SmolStr> {
    collect_kern_group_keys(layer.second_kern_groups(), glyph_name)
        .into_iter()
        .next()
}

/// Resolve the effective LTR or RTL kerning value between two glyph names at `station_id`.
///
/// Supports multi-group membership (sorted alphabetically) and full 4-tier precedence:
/// 1. `(first, second)`
/// 2. `(first, @second_group)`
/// 3. `(@first_group, second)`
/// 4. `(@first_group, @second_group)`
///
/// Returns `Some(0.0)` when an explicit `0` exception matches, and `None` when absent.
pub fn resolve_kerning(
    layer: &FontLayer,
    station_id: &str,
    first_glyph: &str,
    second_glyph: &str,
    is_rtl: bool,
) -> Option<f64> {
    let station = layer.stations().iter().find(|s| s.id == station_id)?;
    let table = if is_rtl {
        &station.kerning_rtl
    } else {
        &station.kerning
    };

    let f_key = SmolStr::new(first_glyph);
    let s_key = SmolStr::new(second_glyph);
    if let Some(&val) = table.get(&(f_key.clone(), s_key.clone())) {
        return Some(val as f64);
    }

    // In LTR: first uses first_kern_groups, second uses second_kern_groups.
    // In RTL: first uses second_kern_groups, second uses first_kern_groups.
    let (first_groups_map, second_groups_map) = if is_rtl {
        (layer.second_kern_groups(), layer.first_kern_groups())
    } else {
        (layer.first_kern_groups(), layer.second_kern_groups())
    };

    let second_groups = collect_kern_group_keys(second_groups_map, second_glyph);
    for sg in &second_groups {
        if let Some(&val) = table.get(&(f_key.clone(), sg.clone())) {
            return Some(val as f64);
        }
    }

    let first_groups = collect_kern_group_keys(first_groups_map, first_glyph);
    for fg in &first_groups {
        if let Some(&val) = table.get(&(fg.clone(), s_key.clone())) {
            return Some(val as f64);
        }
    }

    for fg in &first_groups {
        for sg in &second_groups {
            if let Some(&val) = table.get(&(fg.clone(), sg.clone())) {
                return Some(val as f64);
            }
        }
    }

    None
}

/// Resolve the effective LTR kerning value between two glyph names at `station_id`
/// (returning `0.0` when absent).
pub fn resolve_ltr_kerning(
    layer: &FontLayer,
    station_id: &str,
    first_glyph: &str,
    second_glyph: &str,
) -> f64 {
    resolve_kerning(layer, station_id, first_glyph, second_glyph, false).unwrap_or(0.0)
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
            // CW-127: Update both bounds with finite guards so mapped axes without
            // min/max never emit `null` and negatively sloped maps extend both bounds.
            if userspace.is_finite() {
                next_min = if next_min.is_finite() {
                    next_min.min(userspace)
                } else {
                    userspace
                };
                next_max = if next_max.is_finite() {
                    next_max.max(userspace)
                } else {
                    userspace
                };
            }
            changed = true;
        } else {
            let userspace_at = piecewise_linear_designspace_to_userspace(&map, design_value);
            if userspace_at.is_finite() {
                let updated_min = if next_min.is_finite() {
                    next_min.min(userspace_at)
                } else {
                    userspace_at
                };
                let updated_max = if next_max.is_finite() {
                    next_max.max(userspace_at)
                } else {
                    userspace_at
                };
                if !next_min.is_finite() || updated_min != next_min {
                    next_min = updated_min;
                    changed = true;
                }
                if !next_max.is_finite() || updated_max != next_max {
                    next_max = updated_max;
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

fn axis_map_pairs(axis: &JsonValue) -> Vec<(f64, f64)> {
    axis.get("map")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|pair| {
                    let a = pair.as_array()?;
                    let u = a.first()?.as_f64()?;
                    let d = a.get(1)?.as_f64()?;
                    if u.is_finite() && d.is_finite() {
                        Some((u, d))
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn piecewise_linear_eval(pairs: &[(f64, f64)], value: f64) -> f64 {
    if pairs.is_empty() {
        return value;
    }
    let mut sorted = pairs.to_vec();
    sorted.sort_by(|a, b| a.0.total_cmp(&b.0));
    if sorted.len() == 1 {
        return sorted[0].1;
    }
    if value <= sorted[0].0 {
        return sorted[0].1;
    }
    if value >= sorted[sorted.len() - 1].0 {
        return sorted[sorted.len() - 1].1;
    }
    for w in sorted.windows(2) {
        let (x0, y0) = w[0];
        let (x1, y1) = w[1];
        if value >= x0 && value <= x1 {
            if (x1 - x0).abs() <= f64::EPSILON {
                return y1;
            }
            return y0 + ((value - x0) * (y1 - y0)) / (x1 - x0);
        }
    }
    sorted[sorted.len() - 1].1
}

/// Canonical userspace -> designspace location conversion shared by browser and Python.
pub fn userspace_to_designspace(
    loc: &JsonMap<String, JsonValue>,
    axes: &[JsonValue],
) -> JsonMap<String, JsonValue> {
    let mut out = JsonMap::new();
    for axis in axes {
        let Some(tag) = axis.get("tag").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(u) = loc.get(tag).and_then(|v| v.as_f64()) else {
            continue;
        };
        let map = axis_map_pairs(axis);
        let d = if map.is_empty() {
            u
        } else {
            piecewise_linear_eval(&map, u)
        };
        out.insert(tag.to_string(), serde_json::json!(d));
    }
    out
}

/// Canonical designspace -> userspace location conversion shared by browser and Python.
pub fn designspace_to_userspace(
    loc: &JsonMap<String, JsonValue>,
    axes: &[JsonValue],
) -> JsonMap<String, JsonValue> {
    let mut out = JsonMap::new();
    for axis in axes {
        let Some(tag) = axis.get("tag").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(d) = loc.get(tag).and_then(|v| v.as_f64()) else {
            continue;
        };
        let map = axis_map_pairs(axis);
        let u = if map.is_empty() {
            d
        } else {
            let inv: Vec<(f64, f64)> = map.into_iter().map(|(u, d)| (d, u)).collect();
            piecewise_linear_eval(&inv, d)
        };
        out.insert(tag.to_string(), serde_json::json!(u));
    }
    out
}

/// Canonical single-axis designspace value normalization into `[-1.0, 1.0]`.
pub fn normalize_value(v: f64, axis: &JsonValue, extrapolate: bool) -> f64 {
    let def_u = axis
        .get("default")
        .or_else(|| axis.get("min"))
        .or_else(|| axis.get("max"))
        .and_then(|x| x.as_f64())
        .unwrap_or(0.0);
    let min_u = axis.get("min").and_then(|x| x.as_f64()).unwrap_or(def_u);
    let max_u = axis.get("max").and_then(|x| x.as_f64()).unwrap_or(def_u);
    let map = axis_map_pairs(axis);
    let map_u = |u: f64| {
        if map.is_empty() {
            u
        } else {
            piecewise_linear_eval(&map, u)
        }
    };
    let min_d = map_u(min_u);
    let def_d = map_u(def_u);
    let max_d = map_u(max_u);
    let clamped = if extrapolate {
        v
    } else {
        v.clamp(min_d.min(max_d), min_d.max(max_d))
    };
    if (clamped - def_d).abs() <= f64::EPSILON {
        return 0.0;
    }
    if clamped < def_d {
        let span = def_d - min_d;
        if span.abs() <= f64::EPSILON {
            0.0
        } else {
            (clamped - def_d) / span
        }
    } else {
        let span = max_d - def_d;
        if span.abs() <= f64::EPSILON {
            0.0
        } else {
            (clamped - def_d) / span
        }
    }
}

/// Canonical designspace -> normalized `[-1.0, 1.0]` location conversion.
pub fn normalize_location(
    loc: &JsonMap<String, JsonValue>,
    axes: &[JsonValue],
) -> JsonMap<String, JsonValue> {
    let mut out = JsonMap::new();
    for axis in axes {
        let Some(tag) = axis.get("tag").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(d) = loc.get(tag).and_then(|v| v.as_f64()) else {
            continue;
        };
        out.insert(
            tag.to_string(),
            serde_json::json!(normalize_value(d, axis, false)),
        );
    }
    out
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

    #[test]
    fn cw17_round_metric_matches_js_math_round_for_negative_halves() {
        assert_eq!(round_metric(0.5), 1.0);
        assert_eq!(round_metric(2.5), 3.0);
        assert_eq!(round_metric(-0.5), 0.0);
        assert_eq!(round_metric(-1.5), -1.0);
        assert_eq!(round_metric(-1.51), -2.0);
        assert_eq!(round_metric(-2.5), -2.0);
        assert!(round_metric(f64::NAN).is_nan());
        assert_eq!(round_metric(f64::INFINITY), f32::INFINITY);
        assert_eq!(round_metric(f64::NEG_INFINITY), f32::NEG_INFINITY);
    }

    #[test]
    fn cw31_self_mirror_with_arithmetic_or_offset_suffix_parses_as_self_ref() {
        for (raw, exp_y, exp_op) in [
            ("=|+10", None, Some((MetricsOp::Add, 10.0))),
            ("=|-5", None, Some((MetricsOp::Sub, 5.0))),
            ("=|*0.5", None, Some((MetricsOp::Mul, 0.5))),
            ("=|@100", Some(100.0), None),
        ] {
            let expected = Some(ParsedMetricsKey::GlyphRef {
                glyph_name: None,
                offset_y: exp_y,
                op: exp_op,
                opposite_side: true,
            });
            assert_eq!(parse_metrics_key(raw), expected, "parse_metrics_key({raw})");
            assert_eq!(
                parse_metrics_key_with_glyphs(raw, |_| false),
                expected,
                "parse_metrics_key_with_glyphs({raw})"
            );
        }
    }

    #[test]
    fn cw127_extend_axes_handles_missing_bounds_and_negative_slope_maps() {
        // 1. Mapped axis with missing min/max and in-range design value must emit finite bounds (not null).
        let axes_missing = vec![serde_json::json!({
            "tag": "wght",
            "map": [[400.0, 0.0], [700.0, 100.0]]
        })];
        let loc1 = serde_json::json!({ "wght": 50.0 });
        let res = locations::extend_axes_for_designspace_location(
            &axes_missing,
            loc1.as_object(),
        );
        assert_eq!(res["changed"], serde_json::json!(true));
        assert_eq!(res["axes"][0]["min"], serde_json::json!(550.0));
        assert_eq!(res["axes"][0]["max"], serde_json::json!(550.0));

        // 2. Negatively sloped map: design_value > max_design extrapolates to smaller userspace -> extends min!
        let axes_neg = vec![serde_json::json!({
            "tag": "slnt",
            "min": -12.0,
            "max": 0.0,
            "map": [[-12.0, 100.0], [0.0, 0.0]]
        })];
        let loc2 = serde_json::json!({ "slnt": 150.0 });
        let res2 = locations::extend_axes_for_designspace_location(
            &axes_neg,
            loc2.as_object(),
        );
        assert_eq!(res2["changed"], serde_json::json!(true));
        assert_eq!(res2["axes"][0]["min"], serde_json::json!(-18.0));
        assert_eq!(res2["axes"][0]["max"], serde_json::json!(0.0));
    }

    #[test]
    fn cw254_non_finite_metrics_and_translate_are_noops() {
        let mut font = babelfont::Font::new();
        let mut g = babelfont::Glyph::new("a");
        let mut l = babelfont::Layer::new(500.0);
        l.id = Some("M1".to_string());
        l.shapes.push(babelfont::Shape::Path(babelfont::Path {
            nodes: vec![
                babelfont::Node {
                    x: 50.0,
                    y: 0.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                },
                babelfont::Node {
                    x: 450.0,
                    y: 500.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                },
            ],
            closed: true,
            format_specific: Default::default(),
            id: None,
        }));
        g.layers.push(l.clone());
        font.glyphs.push(g);
        let layer = FontLayer::from_base(std::sync::Arc::new(font));

        translate_drawing_contents_x(&mut l, f64::NAN);
        translate_drawing_contents_x(&mut l, f64::INFINITY);
        assert_eq!(l.width, 500.0);
        assert!(apply_direct_lsb_at_y_delta(&layer, &mut l, f64::NAN, None).is_none());
        assert!(apply_direct_lsb_at_y_delta(&layer, &mut l, f64::INFINITY, None).is_none());
        assert!(apply_direct_lsb_at_y_delta(&layer, &mut l, 100.0, Some(f64::NAN)).is_none());
        assert!(!apply_direct_rsb_at_y(&layer, &mut l, f64::NAN, None));
        assert!(!apply_direct_rsb_at_y(&layer, &mut l, f64::NEG_INFINITY, None));
        assert!(!apply_direct_rsb_at_y(&layer, &mut l, 100.0, Some(f64::NAN)));
        // CW-261: Overflowing f32 width must bail out before translating geometry.
        assert!(apply_direct_lsb_at_y_delta(&layer, &mut l, 1e39, None).is_none());
        assert!(!apply_direct_rsb_at_y(&layer, &mut l, 1e39, None));
        assert_eq!(l.width, 500.0);
        if let Shape::Path(ref p) = l.shapes[0] {
            assert_eq!(p.nodes[0].x, 50.0, "CW-261: geometry must not translate on width overflow");
        }
    }

    #[test]
    fn drawing_offset_lsb_keeps_nodes_untouched_and_bakes_cleanly() {
        let mut font = babelfont::Font::new();
        let mut g = babelfont::Glyph::new("A");
        let mut l = babelfont::Layer::new(500.0);
        l.id = Some("m1".to_string());
        l.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        l.shapes.push(Shape::Path(babelfont::Path {
            nodes: vec![
                babelfont::Node {
                    x: 50.0,
                    y: 0.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                },
                babelfont::Node {
                    x: 450.0,
                    y: 500.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                },
            ],
            closed: true,
            format_specific: Default::default(),
            id: None,
        }));
        l.anchors.push(babelfont::Anchor {
            x: 250.0,
            y: 500.0,
            name: "top".to_string(),
            format_specific: Default::default(),
            id: None,
        });
        g.layers.push(l.clone());
        font.glyphs.push(g);
        let layer = FontLayer::from_base(std::sync::Arc::new(font));

        // Setting LSB from 50 -> 80 updates offset (+30) and width (+30) without rewriting nodes or anchors.
        let dx = apply_direct_lsb_at_y_delta(&layer, &mut l, 80.0, None);
        assert_eq!(dx, Some(30.0));
        assert_eq!(drawing_offset(&l), 30.0);
        assert_eq!(l.width, 530.0);
        if let Shape::Path(ref p) = l.shapes[0] {
            assert_eq!(p.nodes[0].x, 50.0, "stored node x stays untouched");
            assert_eq!(p.nodes[1].x, 450.0, "stored node x stays untouched");
        }
        assert_eq!(l.anchors[0].x, 250.0, "stored anchor x stays untouched");
        assert_eq!(drawing_lsb(&layer, &l), 80.0);
        assert_eq!(drawing_rsb(&layer, &l), 50.0);
        assert_eq!(
            drawing_bounds_with_anchors(&layer, &l, true),
            Some((80.0, 0.0, 480.0, 500.0))
        );

        // Baking folds offset into shapes/anchors and resets offset to 0.
        bake_drawing_offset_on_layer(&mut l);
        assert_eq!(drawing_offset(&l), 0.0);
        if let Shape::Path(ref p) = l.shapes[0] {
            assert_eq!(p.nodes[0].x, 80.0);
            assert_eq!(p.nodes[1].x, 480.0);
        }
        assert_eq!(l.anchors[0].x, 280.0);
        assert_eq!(drawing_lsb(&layer, &l), 80.0);
        assert_eq!(drawing_rsb(&layer, &l), 50.0);
    }

    #[test]
    fn decompose_component_and_to_compile_drawing_apply_drawing_offset() {
        let mut font = babelfont::Font::new();
        let mut base = babelfont::Glyph::new("base");
        let mut base_l = Layer::new(500.0);
        base_l.id = Some("m1".to_string());
        base_l.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        base_l.shapes.push(Shape::Path(babelfont::Path {
            nodes: vec![
                babelfont::Node {
                    x: 10.0,
                    y: 0.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                },
                babelfont::Node {
                    x: 50.0,
                    y: 100.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                },
            ],
            closed: true,
            format_specific: Default::default(),
            id: None,
        }));
        set_drawing_offset(&mut base_l, 20.0);
        base.layers.push(base_l.clone());
        font.glyphs.push(base.clone());

        let mut comp_glyph = babelfont::Glyph::new("comp");
        let mut comp_l = Layer::new(600.0);
        comp_l.id = Some("m1".to_string());
        comp_l.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        let mut c = babelfont::Component::default();
        c.reference = smol_str::SmolStr::new("base");
        c.transform.translation = (100.0, 0.0);
        comp_l.shapes.push(Shape::Component(c));
        comp_glyph.layers.push(comp_l.clone());
        font.glyphs.push(comp_glyph);

        let font_layer = FontLayer::from_base(std::sync::Arc::new(font));
        let decomposed = decompose_component_in_layer(&font_layer, &comp_l, 0).unwrap();
        assert_eq!(decomposed.len(), 1);
        assert_eq!(decomposed[0].nodes[0].x, 130.0);
        assert_eq!(decomposed[0].nodes[1].x, 170.0);

        // `to_compile_drawing` and `to_compile_drawing_in_layer` bake drawing_offset
        // even on non-automatic drawings.
        let compiled_a = to_compile_drawing(&base, &base_l, false);
        assert_eq!(drawing_offset(&compiled_a), 0.0);
        if let Shape::Path(ref p) = compiled_a.shapes[0] {
            assert_eq!(p.nodes[0].x, 30.0);
            assert_eq!(p.nodes[1].x, 70.0);
        }
        let compiled_b = to_compile_drawing_in_layer(&font_layer, &base, &base_l, false);
        assert_eq!(drawing_offset(&compiled_b), 0.0);
        if let Shape::Path(ref p) = compiled_b.shapes[0] {
            assert_eq!(p.nodes[0].x, 30.0);
            assert_eq!(p.nodes[1].x, 70.0);
        }
    }
}
