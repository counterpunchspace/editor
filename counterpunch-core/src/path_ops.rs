//! Canonical path editing operations backed by `kurbo` and `babelfont::Path`.

use crate::handles::generate_stable_id;
use babelfont::{Node, NodeType, Path};
use kurbo::{ParamCurve, Point};

fn make_node(p: Point, nodetype: NodeType, smooth: bool) -> Node {
    Node {
        x: p.x,
        y: p.y,
        nodetype,
        smooth,
        id: Some(generate_stable_id()),
        format_specific: Default::default(),
    }
}

#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct GlyphBoundsJson {
    #[serde(rename = "xMin")]
    pub x_min: f64,
    #[serde(rename = "yMin")]
    pub y_min: f64,
    #[serde(rename = "xMax")]
    pub x_max: f64,
    #[serde(rename = "yMax")]
    pub y_max: f64,
    pub width: f64,
    pub height: f64,
}

impl GlyphBoundsJson {
    fn from_rect(rect: kurbo::Rect) -> Option<Self> {
        if !rect.x0.is_finite()
            || !rect.y0.is_finite()
            || !rect.x1.is_finite()
            || !rect.y1.is_finite()
        {
            return None;
        }
        Some(Self {
            x_min: rect.x0,
            y_min: rect.y0,
            x_max: rect.x1,
            y_max: rect.y1,
            width: rect.x1 - rect.x0,
            height: rect.y1 - rect.y0,
        })
    }
}

/// Compute tight curve bounding box of an SVG path string using `kurbo::BezPath`.
pub fn svg_path_bounds(svg_d: &str) -> Option<GlyphBoundsJson> {
    use kurbo::Shape;
    let trimmed = svg_d.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bez = kurbo::BezPath::from_svg(trimmed).ok()?;
    if bez.elements().is_empty() {
        return None;
    }
    let mut union: Option<kurbo::Rect> = None;
    for seg in bez.segments() {
        let bb = seg.bounding_box();
        union = Some(match union {
            Some(acc) => acc.union(bb),
            None => bb,
        });
    }
    if union.is_none() {
        // Fallback for point-only MoveTo paths
        let bb = bez.bounding_box();
        if bb.x0 <= bb.x1 && bb.y0 <= bb.y1 {
            union = Some(bb);
        }
    }
    union.and_then(GlyphBoundsJson::from_rect)
}

/// Convert a `babelfont::Path` into a `kurbo::BezPath` (handling both cubic
/// and TrueType quadratic implied on-curve runs).
pub fn path_to_kurbo(path: &Path) -> Option<kurbo::BezPath> {
    path.to_kurbo().ok()
}

#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct LineIntersectionJson {
    pub x: f64,
    pub y: f64,
    pub t: f64,
}

/// Intersect a list of Babelfont paths with the line segment `(p1, p2)`,
/// returning intersections sorted by parameter `t ∈ [0, 1]` along the line
/// with near-duplicates deduplicated (matching `Drawing.intersectPathsWithLine`).
pub fn intersect_paths_with_line(
    paths: &[Path],
    p1: Point,
    p2: Point,
) -> Vec<LineIntersectionJson> {
    let line = kurbo::Line::new(p1, p2);
    let mut raw: Vec<LineIntersectionJson> = Vec::new();

    for path in paths {
        let Some(bez) = path_to_kurbo(path) else {
            continue;
        };
        for seg in bez.segments() {
            for hit in seg.intersect_line(line) {
                if hit.line_t >= -1e-6 && hit.line_t <= 1.0 + 1e-6 {
                    let t = hit.line_t.clamp(0.0, 1.0);
                    let pt = line.eval(t);
                    raw.push(LineIntersectionJson {
                        x: pt.x,
                        y: pt.y,
                        t,
                    });
                }
            }
        }
    }

    raw.sort_by(|a, b| a.t.total_cmp(&b.t));
    let mut deduped: Vec<LineIntersectionJson> = Vec::with_capacity(raw.len());
    for pt in raw {
        let is_dup = deduped.last().is_some_and(|prev| {
            (prev.x - pt.x).hypot(prev.y - pt.y) < 0.5
        });
        if !is_dup {
            deduped.push(pt);
        }
    }
    deduped
}

/// Join two connected cubic Bezier segments via `babelfont::Path::delete_keeping_shape`.
pub fn join_cubics_with_tolerance(
    a: [Point; 4],
    b: [Point; 4],
    tolerance: Option<f64>,
) -> Option<[Point; 4]> {
    let mut path = Path {
        closed: false,
        nodes: vec![
            make_node(a[0], NodeType::Move, false),
            make_node(a[1], NodeType::OffCurve, false),
            make_node(a[2], NodeType::OffCurve, false),
            make_node(a[3], NodeType::Curve, true),
            make_node(b[1], NodeType::OffCurve, false),
            make_node(b[2], NodeType::OffCurve, false),
            make_node(b[3], NodeType::Curve, false),
        ],
        id: None,
        format_specific: Default::default(),
    };
    let tol = tolerance.unwrap_or(1000.0);
    path.delete_keeping_shape(&[3], tol).ok()?;
    if path.nodes.len() == 4
        && path.nodes[1].nodetype == NodeType::OffCurve
        && path.nodes[2].nodetype == NodeType::OffCurve
        && path.nodes[3].nodetype == NodeType::Curve
    {
        Some([
            Point::new(path.nodes[0].x, path.nodes[0].y),
            Point::new(path.nodes[1].x, path.nodes[1].y),
            Point::new(path.nodes[2].x, path.nodes[2].y),
            Point::new(path.nodes[3].x, path.nodes[3].y),
        ])
    } else {
        None
    }
}

pub mod path_boolean {
// Destructive outline booleans for the editor property panel.
//
// Uses linesweeper directly. This is independent of babelfont's
// `Fip001Boolean` filter: path conversion and winding live here.

use kurbo::{BezPath, PathEl, Point, Shape};
use linesweeper::{binary_op, BinaryOp, FillRule};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathBooleanOp {
    Union,
    Intersection,
    Difference,
    Xor,
}

impl PathBooleanOp {
    pub fn parse(name: &str) -> Result<Self, String> {
        match name {
            "union" => Ok(Self::Union),
            "intersection" => Ok(Self::Intersection),
            "difference" => Ok(Self::Difference),
            "xor" | "exclusion" => Ok(Self::Xor),
            _ => Err(format!("Unknown boolean operation '{name}'")),
        }
    }

    fn as_linesweeper(self) -> BinaryOp {
        match self {
            Self::Union => BinaryOp::Union,
            Self::Intersection => BinaryOp::Intersection,
            Self::Difference => BinaryOp::Difference,
            Self::Xor => BinaryOp::Xor,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
struct InPath {
    #[serde(default)]
    closed: bool,
    nodes: Vec<InNode>,
}

#[derive(Debug, Clone, Deserialize)]
struct InNode {
    x: f64,
    y: f64,
    nodetype: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct OutPath {
    closed: bool,
    nodes: Vec<OutNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct OutNode {
    x: f64,
    y: f64,
    nodetype: String,
}

/// Apply `op` to closed paths in ascending operand order.
/// Difference keeps the first path and subtracts each later path.
pub fn apply_path_boolean(op_name: &str, paths_json: &str) -> Result<String, String> {
    let op = PathBooleanOp::parse(op_name)?;
    let inputs: Vec<InPath> =
        serde_json::from_str(paths_json).map_err(|err| format!("Invalid path JSON: {err}"))?;
    if inputs.len() < 2 {
        return Err("Select at least two closed paths".to_string());
    }
    let bez_paths = inputs
        .iter()
        .map(path_to_bez)
        .collect::<Result<Vec<_>, _>>()?;
    let result = fold_boolean(op, bez_paths)?;
    let out: Vec<OutPath> = result.into_iter().map(bez_to_path).collect();
    serde_json::to_string(&out).map_err(|err| format!("JSON serialization error: {err}"))
}

fn fold_boolean(op: PathBooleanOp, paths: Vec<BezPath>) -> Result<Vec<BezPath>, String> {
    let mut acc = vec![paths[0].clone()];
    for next in paths.into_iter().skip(1) {
        if acc.is_empty() {
            acc = match op {
                PathBooleanOp::Union | PathBooleanOp::Xor => vec![next],
                PathBooleanOp::Intersection | PathBooleanOp::Difference => Vec::new(),
            };
            continue;
        }
        let subject = compound(&acc);
        let contours = binary_op(&subject, &next, FillRule::NonZero, op.as_linesweeper())
            .map_err(|err| format!("Boolean operation failed: {err}"))?;
        acc = contours
            .contours()
            .map(contour_to_bez)
            .collect::<Result<Vec<_>, _>>()?;
    }
    Ok(acc)
}

fn compound(paths: &[BezPath]) -> BezPath {
    let mut compound = BezPath::new();
    for path in paths {
        compound.extend(path.elements().iter().copied());
    }
    compound
}

fn contour_to_bez(contour: &linesweeper::topology::Contour) -> Result<BezPath, String> {
    let mut path = contour.path.clone();
    if path.elements().is_empty() {
        return Err("Boolean operation returned an empty contour".to_string());
    }
    let area = path.area();
    // linesweeper's `outer` flag is in y-down space. Font outlines are y-up:
    // outer contours are counter-clockwise (positive area), holes clockwise.
    if contour.outer {
        if area < 0.0 {
            path = path.reverse_subpaths();
        }
    } else if area > 0.0 {
        path = path.reverse_subpaths();
    }
    if !path
        .elements()
        .iter()
        .any(|el| matches!(el, PathEl::ClosePath))
    {
        path.close_path();
    }
    Ok(path)
}

fn path_to_bez(path: &InPath) -> Result<BezPath, String> {
    if !path.closed {
        return Err("Boolean operations require closed paths".to_string());
    }
    if path.nodes.is_empty() {
        return Err("Boolean operations require paths with nodes".to_string());
    }
    for node in &path.nodes {
        if !node.x.is_finite() || !node.y.is_finite() {
            return Err("Boolean operations reject non-finite coordinates".to_string());
        }
    }

    let Some(rotate) = path.nodes.iter().rposition(|node| !is_offcurve(node)) else {
        // Valid TrueType quadratic contour with only off-curve points: every
        // on-curve point is implied at the midpoint between adjacent off-curves.
        let offs: Vec<Point> = path.nodes.iter().map(point_of).collect();
        if offs.len() < 2 {
            return Err("All-offcurve closed path needs at least two off-curve nodes".to_string());
        }
        let first = offs[0];
        let last = offs[offs.len() - 1];
        let start = Point::new((last.x + first.x) / 2.0, (last.y + first.y) / 2.0);
        let mut bez = BezPath::new();
        bez.move_to(start);
        emit_qcurve_from_offs(
            &mut bez,
            &offs,
            start,
            "All-offcurve closed path needs off-curve nodes",
        )?;
        bez.close_path();
        return Ok(bez);
    };
    let nodes: Vec<&InNode> = path
        .nodes
        .iter()
        .cycle()
        .skip(rotate)
        .take(path.nodes.len())
        .collect();
    let start_node = nodes[0];
    let start = point_of(start_node);
    let mut bez = BezPath::new();
    bez.move_to(start);
    let mut offs: Vec<Point> = Vec::new();

    for node in nodes.iter().skip(1) {
        push_node(&mut bez, node, &mut offs)?;
    }
    if !offs.is_empty() {
        close_with_offs(&mut bez, start_node, start, &mut offs)?;
    }
    bez.close_path();
    Ok(bez)
}

fn push_node(bez: &mut BezPath, node: &InNode, offs: &mut Vec<Point>) -> Result<(), String> {
    let point = point_of(node);
    match node_kind(node)? {
        NodeKind::Move => {
            if !offs.is_empty() {
                return Err("Open move inside a closed path".to_string());
            }
            bez.move_to(point);
        }
        NodeKind::Line => {
            if !offs.is_empty() {
                return Err("Line node cannot follow off-curve nodes".to_string());
            }
            bez.line_to(point);
        }
        NodeKind::OffCurve => offs.push(point),
        NodeKind::Curve => {
            match offs.as_slice() {
                [p1] => bez.quad_to(*p1, point),
                [p1, p2] => bez.curve_to(*p1, *p2, point),
                _ => {
                    return Err("Curve node needs one or two preceding off-curve nodes".to_string())
                }
            }
            offs.clear();
        }
        NodeKind::QCurve => {
            emit_qcurve_from_offs(
                bez,
                offs,
                point,
                "Quadratic node needs a preceding off-curve node",
            )?;
            offs.clear();
        }
    }
    Ok(())
}

fn emit_qcurve_from_offs(
    bez: &mut BezPath,
    offs: &[Point],
    target: Point,
    empty_error: &str,
) -> Result<(), String> {
    if offs.is_empty() {
        return Err(empty_error.to_string());
    }
    for (index, control) in offs.iter().copied().enumerate() {
        if index + 1 < offs.len() {
            let next = offs[index + 1];
            let implied = Point::new((control.x + next.x) / 2.0, (control.y + next.y) / 2.0);
            bez.quad_to(control, implied);
        } else {
            bez.quad_to(control, target);
        }
    }
    Ok(())
}

fn close_with_offs(
    bez: &mut BezPath,
    start_node: &InNode,
    start: Point,
    offs: &mut Vec<Point>,
) -> Result<(), String> {
    match node_kind(start_node)? {
        NodeKind::Curve => match offs.as_slice() {
            [p1] => bez.quad_to(*p1, start),
            [p1, p2] => bez.curve_to(*p1, *p2, start),
            _ => {
                return Err(
                    "Closing curve needs one or two off-curve nodes before the start".to_string(),
                )
            }
        },
        NodeKind::QCurve => {
            emit_qcurve_from_offs(
                bez,
                offs,
                start,
                "Closing quadratic needs an off-curve node",
            )?;
        }
        _ => return Err("Off-curve nodes are left over at the end of the path".to_string()),
    }
    offs.clear();
    Ok(())
}

fn bez_to_path(path: BezPath) -> OutPath {
    let mut closed = false;
    let mut nodes = Vec::new();
    for element in path.elements() {
        match element {
            PathEl::MoveTo(point) => nodes.push(out_node(point, "Move")),
            PathEl::LineTo(point) => nodes.push(out_node(point, "Line")),
            PathEl::QuadTo(control, point) => {
                nodes.push(out_node(control, "OffCurve"));
                nodes.push(out_node(point, "QCurve"));
            }
            PathEl::CurveTo(control1, control2, point) => {
                nodes.push(out_node(control1, "OffCurve"));
                nodes.push(out_node(control2, "OffCurve"));
                nodes.push(out_node(point, "Curve"));
            }
            PathEl::ClosePath => closed = true,
        }
    }
    if closed {
        if nodes.len() > 1 {
            if let Some(last) = nodes.last().cloned() {
                let first = &nodes[0];
                if (first.x - last.x).abs() < 1e-6 && (first.y - last.y).abs() < 1e-6 {
                    nodes.remove(0);
                }
            }
        }
        for node in &mut nodes {
            if node.nodetype == "Move" {
                node.nodetype = "Line".to_string();
            }
        }
    }
    OutPath { closed, nodes }
}

fn out_node(point: &Point, nodetype: &str) -> OutNode {
    OutNode {
        x: point.x,
        y: point.y,
        nodetype: nodetype.to_string(),
    }
}

#[derive(Clone, Copy)]
enum NodeKind {
    Move,
    Line,
    OffCurve,
    Curve,
    QCurve,
}

fn node_kind(node: &InNode) -> Result<NodeKind, String> {
    match node.nodetype.to_ascii_lowercase().as_str() {
        "move" | "moveto" => Ok(NodeKind::Move),
        "line" | "lineto" => Ok(NodeKind::Line),
        "offcurve" | "off" => Ok(NodeKind::OffCurve),
        "curve" | "curveto" => Ok(NodeKind::Curve),
        "qcurve" | "qcurveto" => Ok(NodeKind::QCurve),
        other => Err(format!("Unknown node type '{other}'")),
    }
}

fn is_offcurve(node: &InNode) -> bool {
    matches!(node_kind(node), Ok(NodeKind::OffCurve))
}

fn point_of(node: &InNode) -> Point {
    Point::new(node.x, node.y)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> String {
        format!(
            r#"[{{"closed":true,"nodes":[
                {{"x":{x0},"y":{y0},"nodetype":"Line"}},
                {{"x":{x1},"y":{y0},"nodetype":"Line"}},
                {{"x":{x1},"y":{y1},"nodetype":"Line"}},
                {{"x":{x0},"y":{y1},"nodetype":"Line"}}
            ]}}]"#
        )
    }

    fn two_rects(a: &str, b: &str) -> String {
        let a = a.trim_start_matches('[').trim_end_matches(']');
        let b = b.trim_start_matches('[').trim_end_matches(']');
        format!("[{a},{b}]")
    }

    fn total_area(json: &str) -> f64 {
        let paths: Vec<InPath> = serde_json::from_str(json).unwrap();
        paths
            .iter()
            .map(|path| path_to_bez(path).unwrap().area())
            .sum()
    }

    fn contour_count(json: &str) -> usize {
        let paths: Vec<OutPath> = serde_json::from_str(json).unwrap();
        paths.len()
    }

    #[test]
    fn union_of_overlapping_rectangles_is_one_contour() {
        let json = two_rects(
            &rect(0.0, 0.0, 100.0, 100.0),
            &rect(50.0, 50.0, 150.0, 150.0),
        );
        let result = apply_path_boolean("union", &json).unwrap();
        assert_eq!(contour_count(&result), 1);
        let area = total_area(&result);
        assert!((area - 17500.0).abs() < 1.0, "area {area}");
    }

    #[test]
    fn difference_of_overlapping_rectangles_keeps_the_subject() {
        let json = two_rects(
            &rect(0.0, 0.0, 100.0, 100.0),
            &rect(50.0, 50.0, 150.0, 150.0),
        );
        let result = apply_path_boolean("difference", &json).unwrap();
        assert_eq!(contour_count(&result), 1);
        let area = total_area(&result);
        assert!((area - 7500.0).abs() < 1.0, "area {area}");
    }

    #[test]
    fn difference_punches_a_hole() {
        let json = two_rects(&rect(0.0, 0.0, 100.0, 100.0), &rect(25.0, 25.0, 75.0, 75.0));
        let result = apply_path_boolean("difference", &json).unwrap();
        assert_eq!(contour_count(&result), 2);
        let area = total_area(&result);
        assert!((area - 7500.0).abs() < 1.0, "area {area}");
        let paths: Vec<OutPath> = serde_json::from_str(&result).unwrap();
        assert!(paths.iter().all(|path| path.closed));
    }

    #[test]
    fn intersection_of_overlapping_rectangles_is_the_overlap() {
        let json = two_rects(
            &rect(0.0, 0.0, 100.0, 100.0),
            &rect(50.0, 50.0, 150.0, 150.0),
        );
        let result = apply_path_boolean("intersection", &json).unwrap();
        assert_eq!(contour_count(&result), 1);
        let area = total_area(&result);
        assert!((area - 2500.0).abs() < 1.0, "area {area}");
    }

    #[test]
    fn intersection_of_a_contained_rectangle_is_the_inner_one() {
        let json = two_rects(&rect(0.0, 0.0, 100.0, 100.0), &rect(25.0, 25.0, 75.0, 75.0));
        let result = apply_path_boolean("intersection", &json).unwrap();
        assert_eq!(contour_count(&result), 1);
        let area = total_area(&result);
        assert!((area - 2500.0).abs() < 1.0, "area {area}");
    }

    #[test]
    fn exclusion_of_overlapping_rectangles_drops_the_overlap() {
        let json = two_rects(
            &rect(0.0, 0.0, 100.0, 100.0),
            &rect(50.0, 50.0, 150.0, 150.0),
        );
        let xor = apply_path_boolean("xor", &json).unwrap();
        let exclusion = apply_path_boolean("exclusion", &json).unwrap();
        assert_eq!(xor, exclusion);
        let area = total_area(&xor);
        assert!((area - 15000.0).abs() < 1.0, "area {area}");
        let paths: Vec<OutPath> = serde_json::from_str(&xor).unwrap();
        assert!(paths.iter().all(|path| path.closed));
    }

    #[test]
    fn exclusion_of_a_contained_rectangle_punches_a_hole() {
        let json = two_rects(&rect(0.0, 0.0, 100.0, 100.0), &rect(25.0, 25.0, 75.0, 75.0));
        let result = apply_path_boolean("exclusion", &json).unwrap();
        assert_eq!(contour_count(&result), 2);
        let area = total_area(&result);
        assert!((area - 7500.0).abs() < 1.0, "area {area}");
        let paths: Vec<OutPath> = serde_json::from_str(&result).unwrap();
        assert!(paths.iter().all(|path| path.closed));
    }

    #[test]
    fn open_path_is_rejected() {
        let json = r#"[{"closed":true,"nodes":[{"x":0,"y":0,"nodetype":"Line"},{"x":10,"y":0,"nodetype":"Line"},{"x":10,"y":10,"nodetype":"Line"},{"x":0,"y":10,"nodetype":"Line"}]},{"closed":false,"nodes":[{"x":0,"y":0,"nodetype":"Line"},{"x":5,"y":5,"nodetype":"Line"}]}]"#;
        let err = apply_path_boolean("union", json).unwrap_err();
        assert!(err.contains("closed"), "{err}");
    }

    #[test]
    fn m33_bez_to_path_preserves_single_node_closed_contour() {
        let mut bez = BezPath::new();
        bez.move_to(Point::new(10.0, 20.0));
        bez.close_path();
        let out = bez_to_path(bez);
        assert!(out.closed);
        assert_eq!(out.nodes.len(), 1);
        assert_eq!(out.nodes[0].x, 10.0);
        assert_eq!(out.nodes[0].y, 20.0);
        assert_eq!(out.nodes[0].nodetype, "Line");
    }

    #[test]
    fn m36_all_offcurve_quadratic_closed_contour_succeeds_in_boolean_ops() {
        // Four off-curve nodes forming a rounded diamond/circle with implied midpoints
        // at (50,0), (100,50), (50,100), (0,50).
        let quad_circle = r#"[{"closed":true,"nodes":[{"x":0,"y":0,"nodetype":"OffCurve"},{"x":100,"y":0,"nodetype":"OffCurve"},{"x":100,"y":100,"nodetype":"OffCurve"},{"x":0,"y":100,"nodetype":"OffCurve"}]}]"#;
        let json = two_rects(quad_circle, &rect(50.0, 0.0, 150.0, 100.0));
        let result = apply_path_boolean("union", &json).unwrap();
        assert_eq!(contour_count(&result), 1);
        let area = total_area(&result);
        // Right half of the quadratic contour overlaps the 100x100 rect, so union area > 10000.
        assert!(area > 12000.0 && area < 15000.0, "area {area}");
    }

    #[test]
    fn m36_single_offcurve_closed_contour_is_rejected() {
        let single_off = r#"[{"closed":true,"nodes":[{"x":10,"y":20,"nodetype":"OffCurve"}]}]"#;
        let json = two_rects(single_off, &rect(0.0, 0.0, 100.0, 100.0));
        let err = apply_path_boolean("union", &json).unwrap_err();
        assert!(err.contains("at least two"), "{err}");
    }
}

}
