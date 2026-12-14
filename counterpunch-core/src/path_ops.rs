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
