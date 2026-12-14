//! Canonical path editing operations backed by `kurbo` and `babelfont::Path`:
//! segment splitting (`insert_node_on_segment`), line-to-curve conversion
//! (`curve_line_segment`), curve-to-line collapse (`collapse_segment_to_line`),
//! shape-preserving node deletion (`babelfont::Path::delete_keeping_shape`),
//! and contour reversal (`babelfont::Path::reverse`).

use crate::handles::generate_stable_id;
use babelfont::{Node, NodeType, Path};
use kurbo::{CubicBez, ParamCurve, Point, QuadBez};

/// Descriptor of one logical segment in a `Path`'s `nodes` array.
#[derive(Debug, Clone)]
pub struct SegmentSpan {
    pub start_idx: usize,
    pub offcurve_indices: Vec<usize>,
    pub end_idx: usize,
    pub end_type: NodeType,
}

fn is_on_curve(nt: NodeType) -> bool {
    !matches!(nt, NodeType::OffCurve)
}

/// Enumerate logical segments of `path` matching Babelfont/Glyphs node ordering
/// (where a closed path's trailing off-curves wrap around to the first on-curve node).
pub fn list_path_segments(path: &Path) -> Vec<SegmentSpan> {
    let nodes = &path.nodes;
    let n = nodes.len();
    if n < 2 {
        return Vec::new();
    }
    let on_indices: Vec<usize> = nodes
        .iter()
        .enumerate()
        .filter(|(_, node)| is_on_curve(node.nodetype))
        .map(|(i, _)| i)
        .collect();
    if on_indices.len() < 2 {
        return Vec::new();
    }

    let mut segments = Vec::with_capacity(on_indices.len());
    let seg_count = if path.closed {
        on_indices.len()
    } else {
        on_indices.len() - 1
    };

    for s in 0..seg_count {
        let start_idx = on_indices[s];
        let end_idx = on_indices[(s + 1) % on_indices.len()];
        let mut offcurve_indices = Vec::new();
        let mut cursor = (start_idx + 1) % n;
        while cursor != end_idx {
            if !is_on_curve(nodes[cursor].nodetype) {
                offcurve_indices.push(cursor);
            }
            cursor = (cursor + 1) % n;
        }
        segments.push(SegmentSpan {
            start_idx,
            offcurve_indices,
            end_idx,
            end_type: nodes[end_idx].nodetype,
        });
    }
    segments
}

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

/// Split segment `segment_idx` at parameter `t ∈ (0, 1)` using `kurbo`
/// (exact de Casteljau subdivision for Line, QuadBez, and CubicBez).
/// Returns the index of the newly inserted on-curve node.
pub fn insert_node_on_segment(path: &mut Path, segment_idx: usize, t: f64) -> Option<usize> {
    let segs = list_path_segments(path);
    let seg = segs.get(segment_idx)?;
    let t = t.clamp(1e-4, 1.0 - 1e-4);

    let p0 = Point::new(path.nodes[seg.start_idx].x, path.nodes[seg.start_idx].y);
    let p_end = Point::new(path.nodes[seg.end_idx].x, path.nodes[seg.end_idx].y);

    let replacement: Vec<Node> = match seg.offcurve_indices.len() {
        0 => {
            let mid = p0.lerp(p_end, t);
            vec![make_node(mid, NodeType::Line, false)]
        }
        1 => {
            let c = Point::new(
                path.nodes[seg.offcurve_indices[0]].x,
                path.nodes[seg.offcurve_indices[0]].y,
            );
            let q = QuadBez::new(p0, c, p_end);
            let left = q.subsegment(0.0..t);
            let right = q.subsegment(t..1.0);
            vec![
                make_node(left.p1, NodeType::OffCurve, false),
                make_node(left.p2, NodeType::QCurve, true),
                make_node(right.p1, NodeType::OffCurve, false),
            ]
        }
        2 => {
            let c1 = Point::new(
                path.nodes[seg.offcurve_indices[0]].x,
                path.nodes[seg.offcurve_indices[0]].y,
            );
            let c2 = Point::new(
                path.nodes[seg.offcurve_indices[1]].x,
                path.nodes[seg.offcurve_indices[1]].y,
            );
            let cb = CubicBez::new(p0, c1, c2, p_end);
            let left = cb.subsegment(0.0..t);
            let right = cb.subsegment(t..1.0);
            vec![
                make_node(left.p1, NodeType::OffCurve, false),
                make_node(left.p2, NodeType::OffCurve, false),
                make_node(left.p3, NodeType::Curve, true),
                make_node(right.p1, NodeType::OffCurve, false),
                make_node(right.p2, NodeType::OffCurve, false),
            ]
        }
        _ => return None,
    };

    let inserted_on_offset = replacement
        .iter()
        .position(|n| is_on_curve(n.nodetype))
        .unwrap_or(0);

    // Replace the span strictly between `start_idx` and `end_idx`.
    let n = path.nodes.len();
    let wraps = seg.end_idx <= seg.start_idx;
    if !wraps {
        let splice_start = seg.start_idx + 1;
        path.nodes.splice(splice_start..seg.end_idx, replacement);
        Some(splice_start + inserted_on_offset)
    } else {
        // Wrap-around segment: remove trailing offcurves after start_idx and leading offcurves before end_idx.
        let mut new_nodes = Vec::with_capacity(n + replacement.len());
        new_nodes.extend_from_slice(&path.nodes[seg.end_idx..=seg.start_idx]);
        let insert_pos = new_nodes.len();
        new_nodes.extend(replacement);
        path.nodes = new_nodes;
        Some(insert_pos + inserted_on_offset)
    }
}

/// Convert a straight `Line` segment into a cubic `Curve` with off-curves at 1/3 and 2/3.
pub fn curve_line_segment(path: &mut Path, segment_idx: usize) -> bool {
    let segs = list_path_segments(path);
    let Some(seg) = segs.get(segment_idx) else {
        return false;
    };
    if !seg.offcurve_indices.is_empty() {
        return false;
    }
    let p0 = Point::new(path.nodes[seg.start_idx].x, path.nodes[seg.start_idx].y);
    let p1 = Point::new(path.nodes[seg.end_idx].x, path.nodes[seg.end_idx].y);
    let c1 = p0.lerp(p1, 1.0 / 3.0);
    let c2 = p0.lerp(p1, 2.0 / 3.0);
    path.nodes[seg.end_idx].nodetype = NodeType::Curve;
    let offs = vec![
        make_node(c1, NodeType::OffCurve, false),
        make_node(c2, NodeType::OffCurve, false),
    ];
    let wraps = seg.end_idx <= seg.start_idx;
    if !wraps {
        path.nodes
            .splice((seg.start_idx + 1)..seg.end_idx, offs);
    } else {
        path.nodes.extend(offs);
    }
    true
}

/// Collapse a curve segment back into a straight `Line` segment by removing its off-curves.
pub fn collapse_segment_to_line(path: &mut Path, segment_idx: usize) -> bool {
    let segs = list_path_segments(path);
    let Some(seg) = segs.get(segment_idx) else {
        return false;
    };
    if seg.offcurve_indices.is_empty() {
        return false;
    }
    path.nodes[seg.end_idx].nodetype = NodeType::Line;
    path.nodes[seg.end_idx].smooth = false;
    path.nodes[seg.start_idx].smooth = false;
    let mut to_remove = seg.offcurve_indices.clone();
    to_remove.sort_unstable_by(|a, b| b.cmp(a));
    for idx in to_remove {
        path.nodes.remove(idx);
    }
    true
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

/// Compute tight bounding box across a slice of Babelfont paths.
pub fn paths_bounds(paths: &[Path]) -> Option<GlyphBoundsJson> {
    use kurbo::Shape;
    let mut union: Option<kurbo::Rect> = None;
    for path in paths {
        if let Some(bez) = path_to_kurbo(path) {
            for seg in bez.segments() {
                let bb = seg.bounding_box();
                union = Some(match union {
                    Some(acc) => acc.union(bb),
                    None => bb,
                });
            }
        } else {
            for node in &path.nodes {
                let bb = kurbo::Rect::new(node.x, node.y, node.x, node.y);
                union = Some(match union {
                    Some(acc) => acc.union(bb),
                    None => bb,
                });
            }
        }
    }
    union.and_then(GlyphBoundsJson::from_rect)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn square_path() -> Path {
        Path {
            closed: true,
            nodes: vec![
                make_node(Point::new(0.0, 0.0), NodeType::Line, false),
                make_node(Point::new(100.0, 0.0), NodeType::Line, false),
                make_node(Point::new(100.0, 100.0), NodeType::Line, false),
                make_node(Point::new(0.0, 100.0), NodeType::Line, false),
            ],
            id: Some("p1".to_string()),
            format_specific: Default::default(),
        }
    }

    #[test]
    fn split_curve_and_collapse_roundtrip() {
        let mut p = square_path();
        assert!(curve_line_segment(&mut p, 0));
        assert_eq!(p.nodes.len(), 6);
        assert_eq!(p.nodes[3].nodetype, NodeType::Curve);

        let inserted = insert_node_on_segment(&mut p, 0, 0.5).expect("split cubic");
        assert_eq!(p.nodes[inserted].nodetype, NodeType::Curve);
        assert!((p.nodes[inserted].x - 50.0).abs() < 1e-6);
        assert_eq!(p.nodes.len(), 9);

        assert!(collapse_segment_to_line(&mut p, 0));
        assert_eq!(p.nodes.len(), 7);
    }
}
