//! Merges two simultaneous edits of a drawing's structure by contour (CT-95).
//!
//! A drawing keeps its structure in one map entry, so of two simultaneous
//! edits one is lost whole. Given the structure both were made from, the
//! functions here put both edits into one structure, or say why they can't.
//! They only compute: who writes the result, and when, is the caller's.
//!
//! A shape is kept, removed or replaced whole. Wherever it can't be told what
//! both people meant, that is a conflict and never a guess. Ids are compared
//! for being equal and nothing else, so drawings that differ only in their
//! ids merge alike.

use crate::drawing_geometry::{GeometryTopology, TopologyShape};
use std::collections::{HashMap, HashSet};

/// One of the two edits, as the whole structure it left.
#[derive(Debug, Clone, Copy)]
pub struct StructureEdit<'a> {
    /// The Yjs client of the edit's first entry over the common structure.
    /// What both edits added at one place is ordered by it: both people know
    /// it, and it is the same for all drawings of the glyph.
    pub writer: u64,
    pub structure: &'a GeometryTopology,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StructureConflict {
    /// Both changed this shape, or one changed what the other removed.
    Contested(String),
    /// Both removed this shape and one drew something new, which may stand
    /// for it: an outline without overlaps, a decomposed component, or the
    /// same shape under a new id, as releases before CT-101 wrote it.
    Replaced(String),
    /// Both changed the order of the shapes.
    Order,
    /// One removed this node and the other moved it to another contour.
    Node(String),
    /// Both sides name the same writer, so nothing orders what they added.
    SameWriter,
    /// These two drawings were compatible on both sides and no longer are.
    Incompatible(usize, usize),
}

type ShapesById<'a> = HashMap<&'a str, &'a TopologyShape>;

fn by_id(structure: &GeometryTopology) -> ShapesById<'_> {
    structure
        .shapes
        .iter()
        .map(|shape| (shape.id(), shape))
        .collect()
}

fn nodes_of(shape: &TopologyShape) -> &[String] {
    match shape {
        TopologyShape::Path { n, .. } => n,
        TopologyShape::Component { .. } => &[],
    }
}

fn nodes(structure: &GeometryTopology) -> impl Iterator<Item = &str> {
    structure
        .shapes
        .iter()
        .flat_map(nodes_of)
        .map(String::as_str)
}

fn ids_in_order<'a>(structure: &'a GeometryTopology, keep: impl Fn(&str) -> bool) -> Vec<&'a str> {
    let ids = structure.shapes.iter().map(TopologyShape::id);
    ids.filter(|id| keep(id)).collect()
}

/// Whether `edited` turned round the order of a shape in `gone` and another
/// one of `base`.
fn moved_past(base: &GeometryTopology, edited: &GeometryTopology, gone: &HashSet<&str>) -> bool {
    let places: HashMap<&str, usize> = edited
        .shapes
        .iter()
        .enumerate()
        .map(|(place, shape)| (shape.id(), place))
        .collect();
    let kept: Vec<(usize, bool)> = base
        .shapes
        .iter()
        .filter_map(|shape| Some((*places.get(shape.id())?, gone.contains(shape.id()))))
        .collect();
    // The highest place so far, of all shapes and of those in `gone`.
    let mut highest: Option<usize> = None;
    let mut highest_gone: Option<usize> = None;
    for (place, is_gone) in kept {
        let before = if is_gone { highest } else { highest_gone };
        if before.is_some_and(|before| before > place) {
            return true;
        }
        highest = highest.max(Some(place));
        if is_gone {
            highest_gone = highest_gone.max(Some(place));
        }
    }
    false
}

/// Both edits in one structure. The order of `one` and `other` makes no
/// difference. When one of them holds the other already, it is returned as
/// it is, its generation included.
pub fn merge_structures(
    base: &GeometryTopology,
    one: StructureEdit,
    other: StructureEdit,
) -> Result<GeometryTopology, StructureConflict> {
    if one.writer == other.writer {
        return Err(StructureConflict::SameWriter);
    }
    let (first, second) = if one.writer < other.writer {
        (one.structure, other.structure)
    } else {
        (other.structure, one.structure)
    };
    if first.shapes == base.shapes || first.shapes == second.shapes {
        return Ok(second.clone());
    }
    if second.shapes == base.shapes {
        return Ok(first.clone());
    }
    let (in_base, in_first, in_second) = (by_id(base), by_id(first), by_id(second));

    let mut merged: ShapesById = HashMap::new();
    let mut removed_by_both = None;
    let ids = [base, first, second]
        .into_iter()
        .flat_map(|structure| structure.shapes.iter().map(TopologyShape::id));
    for id in ids {
        let was = in_base.get(id);
        let shape = match (in_first.get(id), in_second.get(id)) {
            (mine, theirs) if mine == theirs => {
                if mine.is_none() {
                    removed_by_both.get_or_insert(id);
                }
                mine
            }
            (mine, theirs) if mine == was => theirs,
            (mine, theirs) if theirs == was => mine,
            _ => return Err(StructureConflict::Contested(id.to_string())),
        };
        if let Some(shape) = shape {
            merged.insert(id, shape);
        }
    }

    let (nodes_in_base, nodes_in_first, nodes_in_second): (HashSet<_>, HashSet<_>, HashSet<_>) = (
        nodes(base).collect(),
        nodes(first).collect(),
        nodes(second).collect(),
    );
    if let Some(id) = removed_by_both {
        let is_new = |id: &str| !in_base.contains_key(id);
        let drew_alone = in_first
            .keys()
            .any(|id| is_new(id) && !in_second.contains_key(id))
            || in_second
                .keys()
                .any(|id| is_new(id) && !in_first.contains_key(id))
            || nodes_in_first
                .symmetric_difference(&nodes_in_second)
                .any(|node| !nodes_in_base.contains(node));
        if drew_alone {
            return Err(StructureConflict::Replaced(id.to_string()));
        }
    }

    // The order of the shapes both left in.
    let is_kept = |id: &str| in_base.contains_key(id) && merged.contains_key(id);
    let order = {
        let was = ids_in_order(base, is_kept);
        let mine = ids_in_order(first, is_kept);
        let theirs = ids_in_order(second, is_kept);
        if mine == was || mine == theirs {
            theirs
        } else if theirs == was {
            mine
        } else {
            return Err(StructureConflict::Order);
        }
    };
    // Moved in front of or behind a shape that the other person replaced.
    for (edited, other, in_other) in [(first, second, &in_second), (second, first, &in_first)] {
        let draws_new = other
            .shapes
            .iter()
            .any(|shape| !in_base.contains_key(shape.id()));
        if !draws_new {
            continue;
        }
        let gone = base
            .shapes
            .iter()
            .map(TopologyShape::id)
            .filter(|id| !in_other.contains_key(id))
            .collect();
        if moved_past(base, edited, &gone) {
            return Err(StructureConflict::Order);
        }
    }

    // A new shape follows the kept one it was put behind, if any; at the same
    // place the first writer's come first.
    let mut following: HashMap<Option<&str>, Vec<&str>> = HashMap::new();
    let mut placed = HashSet::new();
    for structure in [first, second] {
        let mut behind = None;
        for shape in &structure.shapes {
            let id = shape.id();
            if is_kept(id) {
                behind = Some(id);
            } else if merged.contains_key(id) && placed.insert(id) {
                following.entry(behind).or_default().push(id);
            }
        }
    }
    let mut shapes = Vec::with_capacity(merged.len());
    for place in std::iter::once(None).chain(order.into_iter().map(Some)) {
        let new = following.remove(&place).unwrap_or_default();
        shapes.extend(place.into_iter().chain(new).map(|id| merged[id].clone()));
    }

    // By node, the result has to be what it is by shape.
    let mut found = HashSet::new();
    for node in shapes.iter().flat_map(nodes_of) {
        let node = node.as_str();
        let is_expected = !nodes_in_base.contains(node)
            || (nodes_in_first.contains(node) && nodes_in_second.contains(node));
        if !is_expected || !found.insert(node) {
            return Err(StructureConflict::Node(node.to_string()));
        }
    }

    for edited in [second, first] {
        if edited.shapes == shapes {
            return Ok(edited.clone());
        }
    }
    Ok(GeometryTopology {
        v: base.v,
        g: first.g.max(second.g) + 1,
        shapes,
    })
}

/// One drawing of a glyph; a side that didn't edit it has the base there.
#[derive(Debug, Clone)]
pub struct DrawingStructures {
    pub base: GeometryTopology,
    pub ours: GeometryTopology,
    /// What stands now in every drawing they edited.
    pub theirs: GeometryTopology,
}

#[derive(Debug, Clone, PartialEq)]
pub enum GlyphMerge {
    /// Per drawing, both edits.
    Merged(Vec<GeometryTopology>),
    /// Their edit stands.
    Conflict {
        /// The first drawing that can't be merged.
        drawing: usize,
        conflict: StructureConflict,
        /// The drawings only we edited that fit the others no longer with
        /// their edit alone. Back at their base they do.
        take_back: Vec<usize>,
    },
}

/// Whether two drawings interpolate, as far as the structure tells.
fn are_compatible(left: &GeometryTopology, right: &GeometryTopology) -> bool {
    left.shapes.len() == right.shapes.len()
        && left
            .shapes
            .iter()
            .zip(&right.shapes)
            .all(|pair| match pair {
                (
                    TopologyShape::Path { c, t, .. },
                    TopologyShape::Path {
                        c: closed,
                        t: types,
                        ..
                    },
                ) => c == closed && t == types,
                (TopologyShape::Component { .. }, TopologyShape::Component { .. }) => true,
                _ => false,
            })
}

/// Decides once for all drawings of a glyph, so that drawings which were
/// compatible on both sides stay so: every drawing gets both edits, or none
/// is merged.
pub fn merge_glyph_structures(
    drawings: &[DrawingStructures],
    our_writer: u64,
    their_writer: u64,
) -> GlyphMerge {
    let mut merged = Vec::with_capacity(drawings.len());
    let mut failed = None;
    for (index, drawing) in drawings.iter().enumerate() {
        let ours = StructureEdit {
            writer: our_writer,
            structure: &drawing.ours,
        };
        let theirs = StructureEdit {
            writer: their_writer,
            structure: &drawing.theirs,
        };
        match merge_structures(&drawing.base, ours, theirs) {
            Ok(structure) => merged.push(structure),
            Err(conflict) => {
                failed = Some((index, conflict));
                break;
            }
        }
    }
    let were_compatible = |left: usize, right: usize| {
        are_compatible(&drawings[left].ours, &drawings[right].ours)
            && are_compatible(&drawings[left].theirs, &drawings[right].theirs)
    };
    if failed.is_none() {
        failed = (0..drawings.len())
            .flat_map(|right| (0..right).map(move |left| (left, right)))
            .find(|&(left, right)| {
                were_compatible(left, right) && !are_compatible(&merged[left], &merged[right])
            })
            .map(|(left, right)| (left, StructureConflict::Incompatible(left, right)));
    }
    let Some((drawing, conflict)) = failed else {
        return GlyphMerge::Merged(merged);
    };
    let is_only_ours = |index: usize| {
        let DrawingStructures { base, ours, theirs } = &drawings[index];
        theirs.shapes == base.shapes && ours.shapes != base.shapes
    };
    let take_back = (0..drawings.len())
        .filter(|&index| {
            is_only_ours(index)
                && (0..drawings.len()).any(|other| {
                    !is_only_ours(other)
                        && were_compatible(index, other)
                        && !are_compatible(&drawings[index].ours, &drawings[other].theirs)
                })
        })
        .collect();
    GlyphMerge::Conflict {
        drawing,
        conflict,
        take_back,
    }
}

#[cfg(test)]
mod tests {
    use super::StructureConflict as Conflict;
    use super::*;
    use crate::drawing_geometry::{decode_geometry_topology, encode_geometry_topology};
    use std::collections::BTreeMap;

    /// SplitMix64: the same sequence for a seed, everywhere.
    struct Random(u64);

    impl Random {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ (z >> 31)
        }
        fn below(&mut self, end: usize) -> usize {
            (self.next() % end as u64) as usize
        }
        fn chance(&mut self, percent: usize) -> bool {
            self.below(100) < percent
        }
        /// Like stored ids: they sort in no meaningful order.
        fn id(&mut self) -> String {
            format!("{:016x}", self.next())
        }
    }

    /// A point with the handles of the segment that ends in it.
    #[derive(Clone)]
    struct Segment {
        handles: Vec<String>,
        point: String,
        kind: &'static str,
        smooth: bool,
    }

    #[derive(Clone)]
    enum Shape {
        Contour {
            id: String,
            closed: bool,
            segments: Vec<Segment>,
        },
        Component(String),
    }

    fn segment(random: &mut Random, kind: &'static str) -> Segment {
        let handles = if kind == "Curve" { 2 } else { 0 };
        Segment {
            handles: (0..handles).map(|_| random.id()).collect(),
            point: random.id(),
            kind,
            smooth: false,
        }
    }

    fn contour(random: &mut Random, closed: bool, curves: &[bool]) -> Shape {
        let mut segments: Vec<Segment> = curves
            .iter()
            .map(|is_curve| segment(random, if *is_curve { "Curve" } else { "Line" }))
            .collect();
        if !closed {
            segments[0].kind = "Move";
            segments[0].handles.clear();
        }
        Shape::Contour {
            id: random.id(),
            closed,
            segments,
        }
    }

    fn structure(g: u64, shapes: &[Shape]) -> GeometryTopology {
        let shapes = shapes
            .iter()
            .map(|shape| match shape {
                Shape::Component(id) => TopologyShape::Component {
                    id: id.clone(),
                    k: "C".to_string(),
                },
                Shape::Contour {
                    id,
                    closed,
                    segments,
                } => {
                    let (mut n, mut t, mut s) = (Vec::new(), Vec::new(), Vec::new());
                    for segment in segments {
                        for handle in &segment.handles {
                            n.push(handle.clone());
                            t.push("OffCurve".to_string());
                            s.push(false);
                        }
                        n.push(segment.point.clone());
                        t.push(segment.kind.to_string());
                        s.push(segment.smooth);
                    }
                    TopologyShape::Path {
                        id: id.clone(),
                        k: "P".to_string(),
                        c: *closed,
                        n,
                        t,
                        s,
                    }
                }
            })
            .collect();
        GeometryTopology { v: 1, g, shapes }
    }

    /// What a person does; numbers pick a shape or point, whatever is there,
    /// so that an edit does the same in every compatible drawing.
    #[derive(Clone, Debug)]
    enum Edit {
        Insert(usize, usize),
        DeletePoint(usize, usize),
        Smooth(usize, usize),
        Start(usize, usize),
        Reverse(usize),
        DeleteShape(usize),
        AddContour(Vec<bool>),
        AddComponent,
        /// Paste, or drawing below the others.
        AddBehind(usize),
        Move(usize, usize),
        Open(usize),
        /// Two contours become one, with the points of both.
        Connect(usize, usize),
        /// Two shapes become a new one, as without overlaps.
        Replace(usize, usize),
        /// All ids renewed, as releases before CT-101 did.
        Renew,
    }

    fn random_edit(random: &mut Random, from_old_release: bool) -> Edit {
        let (x, y) = (random.below(60), random.below(60));
        if from_old_release && random.chance(40) {
            return Edit::Renew;
        }
        match random.below(17) {
            0..=2 => Edit::Insert(x, y),
            3 | 4 => Edit::DeletePoint(x, y),
            5 => Edit::Smooth(x, y),
            6 => Edit::Start(x, y),
            7 => Edit::Reverse(x),
            8 | 9 => Edit::DeleteShape(x),
            10 => Edit::AddContour((0..2 + x % 4).map(|bit| (y >> bit) & 1 == 1).collect()),
            11 => Edit::AddComponent,
            12 => Edit::AddBehind(x),
            13 => Edit::Move(x, y),
            14 => Edit::Open(x),
            15 => Edit::Connect(x, y),
            _ => Edit::Replace(x, y),
        }
    }

    fn apply(shapes: &mut Vec<Shape>, edit: &Edit, random: &mut Random) {
        let count = shapes.len();
        let place = |pick: usize| (count > 0).then(|| pick % count);
        match edit {
            Edit::AddContour(curves) => shapes.push(contour(random, true, curves)),
            Edit::AddComponent => shapes.push(Shape::Component(random.id())),
            Edit::AddBehind(pick) => {
                let added = contour(random, true, &[false, true, false]);
                shapes.insert(pick % (count + 1), added);
            }
            Edit::DeleteShape(pick) => {
                if let Some(at) = place(*pick) {
                    shapes.remove(at);
                }
            }
            Edit::Move(from, to) => {
                if let Some((from, to)) = place(*from).zip(place(*to)) {
                    let moved = shapes.remove(from);
                    shapes.insert(to, moved);
                }
            }
            Edit::Connect(one, other) => {
                let Some((one, other)) = place(*one).zip(place(*other)) else {
                    return;
                };
                if one == other {
                    return;
                }
                let Shape::Contour {
                    segments: added, ..
                } = shapes[other].clone()
                else {
                    return;
                };
                let Shape::Contour { segments, .. } = &mut shapes[one] else {
                    return;
                };
                segments.extend(added.into_iter().map(|mut segment| {
                    if segment.kind == "Move" {
                        segment.kind = "Line";
                    }
                    segment
                }));
                shapes.remove(other);
            }
            Edit::Replace(one, other) => {
                let Some((one, other)) = place(*one).zip(place(*other)) else {
                    return;
                };
                shapes.remove(one.max(other));
                if one != other {
                    shapes.remove(one.min(other));
                }
                let added = contour(random, true, &[true, false, true, false, false]);
                shapes.insert(one.min(other), added);
            }
            Edit::Renew => {
                for shape in shapes {
                    match shape {
                        Shape::Component(id) => *id = random.id(),
                        Shape::Contour { id, segments, .. } => {
                            *id = random.id();
                            for segment in segments {
                                segment.point = random.id();
                                segment.handles.fill_with(|| random.id());
                            }
                        }
                    }
                }
            }
            Edit::Insert(pick, _)
            | Edit::DeletePoint(pick, _)
            | Edit::Smooth(pick, _)
            | Edit::Start(pick, _)
            | Edit::Reverse(pick)
            | Edit::Open(pick) => {
                if let Some(at) = place(*pick) {
                    edit_contour(shapes, at, edit, random);
                }
            }
        }
    }

    fn edit_contour(shapes: &mut Vec<Shape>, at: usize, edit: &Edit, random: &mut Random) {
        let Shape::Contour {
            closed, segments, ..
        } = &mut shapes[at]
        else {
            return;
        };
        let count = segments.len();
        match edit {
            Edit::Insert(_, pick) => {
                let first = usize::from(!*closed);
                if count == first {
                    return;
                }
                let at = first + pick % (count - first);
                let kind = segments[at].kind;
                // A split curve gets new handles on both sides.
                segments[at].handles.fill_with(|| random.id());
                let new = segment(random, kind);
                segments.insert(at, new);
            }
            Edit::DeletePoint(_, pick) => {
                let point = pick % count;
                segments.remove(point);
                if segments.is_empty() {
                    shapes.remove(at);
                } else if !*closed && point == 0 {
                    segments[0].kind = "Move";
                    segments[0].handles.clear();
                }
            }
            Edit::Smooth(_, pick) => {
                let segment = &mut segments[pick % count];
                segment.smooth = !segment.smooth;
            }
            Edit::Start(_, pick) if *closed => segments.rotate_left(pick % count),
            Edit::Reverse(_) => {
                let old = segments.clone();
                let turned = |from: usize, to: usize| Segment {
                    handles: old[from].handles.iter().rev().cloned().collect(),
                    kind: old[from].kind,
                    ..old[to].clone()
                };
                *segments = if *closed {
                    (0..count)
                        .rev()
                        .map(|from| turned(from, (from + count - 1) % count))
                        .collect()
                } else {
                    // The first segment is the move.
                    let mut last = old[count - 1].clone();
                    last.kind = "Move";
                    last.handles.clear();
                    std::iter::once(last)
                        .chain((1..count).rev().map(|from| turned(from, from - 1)))
                        .collect()
                };
            }
            Edit::Open(_) if *closed => {
                *closed = false;
                segments[0].kind = "Move";
                segments[0].handles.clear();
            }
            _ => {}
        }
    }

    fn random_drawing(random: &mut Random) -> Vec<Shape> {
        (0..1 + random.below(6))
            .map(|_| {
                if random.chance(25) {
                    return Shape::Component(random.id());
                }
                let curves: Vec<bool> = (0..2 + random.below(4))
                    .map(|_| random.chance(50))
                    .collect();
                let closed = random.chance(75);
                contour(random, closed, &curves)
            })
            .collect()
    }

    /// The same outline with ids of its own.
    fn station_of(shapes: &[Shape], random: &mut Random) -> Vec<Shape> {
        let mut station = shapes.to_vec();
        apply(&mut station, &Edit::Renew, random);
        station
    }

    fn assert_valid(structure: &GeometryTopology, context: &str) {
        let encoded = encode_geometry_topology(structure).expect(context);
        assert_eq!(&decode_geometry_topology(&encoded).unwrap(), structure);
        for shape in &structure.shapes {
            let TopologyShape::Path { c, t, .. } = shape else {
                continue;
            };
            let handles_before = |at: usize| {
                (1..t.len())
                    .take_while(|back| {
                        (*c || *back <= at) && t[(at + t.len() - back) % t.len()] == "OffCurve"
                    })
                    .count()
            };
            assert!(t.iter().any(|kind| kind != "OffCurve"), "{context}");
            assert!(*c || t[0] == "Move", "{context}: {t:?}");
            for (at, kind) in t.iter().enumerate() {
                let expected = match kind.as_str() {
                    "OffCurve" => continue,
                    "Curve" => 2,
                    _ => 0,
                };
                assert_eq!(handles_before(at), expected, "{context}: {t:?}");
                assert!(kind != "Move" || (!*c && at == 0), "{context}: {t:?}");
            }
        }
    }

    fn is_part_in_order(part: &[&str], whole: &[&str]) -> bool {
        let mut rest = whole.iter();
        part.iter().all(|id| rest.any(|other| other == id))
    }

    /// Every change of `edited` is in `merged`; `others` is the other side.
    fn assert_present(
        base: &GeometryTopology,
        edited: &GeometryTopology,
        others: &GeometryTopology,
        merged: &GeometryTopology,
        context: &str,
    ) {
        let (was, is, all) = (by_id(base), by_id(edited), by_id(merged));
        for (id, shape) in &is {
            if was.get(id) != Some(shape) {
                assert_eq!(all.get(id), Some(shape), "{context}: change of {id}");
            }
        }
        for id in was.keys().filter(|id| !is.contains_key(*id)) {
            assert!(!all.contains_key(id), "{context}: {id} is back");
        }
        let left: HashSet<&str> = nodes(edited).collect();
        let there: HashSet<&str> = nodes(merged).collect();
        for node in nodes(base).filter(|node| !left.contains(node)) {
            assert!(!there.contains(node), "{context}: node {node} is back");
        }
        // Its order too, unless only the other side changed that.
        let theirs = by_id(others);
        let stays = |id: &str| was.contains_key(id) && all.contains_key(id);
        let has_new_order =
            |one: &GeometryTopology| ids_in_order(one, stays) != ids_in_order(base, stays);
        if has_new_order(edited) || !has_new_order(others) {
            let mine = ids_in_order(edited, |id| all.contains_key(id));
            let whole = ids_in_order(merged, |_| true);
            assert!(is_part_in_order(&mine, &whole), "{context}: order");
        }
        for (id, shape) in &all {
            let is_known = is.get(id) == Some(shape) || theirs.get(id) == Some(shape);
            assert!(is_known, "{context}: {id} is from neither side");
        }
    }

    fn edited(shapes: &[Shape], edits: &[Edit], random: &mut Random) -> Vec<Shape> {
        let mut shapes = shapes.to_vec();
        for edit in edits {
            apply(&mut shapes, edit, random);
        }
        shapes
    }

    const LOW: u64 = 7;
    const HIGH: u64 = 9;

    fn merge(
        base: &GeometryTopology,
        low: &GeometryTopology,
        high: &GeometryTopology,
    ) -> Result<GeometryTopology, Conflict> {
        let side = |writer, structure| StructureEdit { writer, structure };
        let merged = merge_structures(base, side(LOW, low), side(HIGH, high));
        let turned = merge_structures(base, side(HIGH, high), side(LOW, low));
        assert_eq!(merged, turned, "not symmetrical");
        merged
    }

    fn name(conflict: &Conflict) -> &'static str {
        match conflict {
            Conflict::Contested(_) => "contested",
            Conflict::Replaced(_) => "replaced",
            Conflict::Order => "order",
            Conflict::Node(_) => "node",
            Conflict::SameWriter => "same writer",
            Conflict::Incompatible(..) => "incompatible",
        }
    }

    #[test]
    fn two_random_edits_are_both_kept_or_none_is_merged() {
        let mut outcomes: BTreeMap<&str, usize> = BTreeMap::new();
        for seed in 0..6_000u64 {
            let random = &mut Random(seed);
            let base = random_drawing(random);
            let is_old = random.chance(10);
            let ours: Vec<Edit> = (0..1 + random.below(3))
                .map(|_| random_edit(random, false))
                .collect();
            let theirs: Vec<Edit> = (0..1 + random.below(3))
                .map(|_| random_edit(random, is_old))
                .collect();
            let context = format!("seed {seed}: {ours:?} against {theirs:?}");
            let low = structure(5, &edited(&base, &ours, random));
            let high = structure(6, &edited(&base, &theirs, random));
            let base = structure(4, &base);
            for side in [&base, &low, &high] {
                assert_valid(side, &context);
            }
            let merged = match merge(&base, &low, &high) {
                Ok(merged) => merged,
                Err(conflict) => {
                    *outcomes.entry(name(&conflict)).or_default() += 1;
                    continue;
                }
            };
            *outcomes.entry("merged").or_default() += 1;
            assert_valid(&merged, &context);
            assert_present(&base, &low, &high, &merged, &context);
            assert_present(&base, &high, &low, &merged, &context);

            // Again, over any structure the document may have by then.
            for (base, one, other) in [
                (&high, &merged, &high),
                (&low, &low, &merged),
                (&high, &merged, &merged),
                (&base, &merged, &merged),
            ] {
                let again = merge(base, one, other);
                assert_eq!(again.as_ref(), Ok(&merged), "{context}");
            }
            // From the first base, a shape both removed can look replaced.
            for (one, other) in [(&low, &merged), (&merged, &high)] {
                match merge(&base, one, other) {
                    Ok(again) => assert_eq!(again.shapes, merged.shapes, "{context}"),
                    Err(Conflict::Replaced(_) | Conflict::Order) => {}
                    Err(conflict) => panic!("{context}: {conflict:?}"),
                }
            }
        }
        for outcome in ["contested", "replaced", "order", "node"] {
            assert!(outcomes.get(outcome).is_some(), "{outcomes:?}");
        }
        assert!(outcomes["merged"] > 2_500, "{outcomes:?}");
    }

    #[test]
    fn edits_of_different_contours_always_merge() {
        for seed in 0..1_000u64 {
            let random = &mut Random(seed);
            let base: Vec<Shape> = (0..6)
                .map(|_| contour(random, true, &[true, false, true]))
                .collect();
            let mut on = |contours: [usize; 3]| -> Vec<Edit> {
                contours
                    .into_iter()
                    .map(|at| match random.below(5) {
                        0 => Edit::Insert(at, random.below(9)),
                        1 => Edit::DeletePoint(at, random.below(9)),
                        2 => Edit::Reverse(at),
                        3 => Edit::Open(at),
                        _ => Edit::Start(at, 1),
                    })
                    .collect()
            };
            let (ours, theirs) = (on([0, 1, 2]), on([3, 4, 5]));
            let low = edited(&base, &ours, random);
            let high = edited(&base, &theirs, random);
            let both = [&low[..3], &high[3..]].concat();
            let merged = merge(
                &structure(1, &base),
                &structure(2, &low),
                &structure(2, &high),
            );
            assert_eq!(merged, Ok(structure(3, &both)), "seed {seed}");
        }
    }

    #[test]
    fn stations_stay_compatible_with_random_edits() {
        let (mut merged_glyphs, mut conflicts, mut taken_back) = (0, 0, 0);
        for seed in 0..3_000u64 {
            let random = &mut Random(seed);
            let first = random_drawing(random);
            let stations: Vec<Vec<Shape>> = (0..3).map(|_| station_of(&first, random)).collect();
            let side = |random: &mut Random| {
                let edits: Vec<Edit> = (0..1 + random.below(2))
                    .map(|_| random_edit(random, false))
                    .collect();
                // Smooth is set in one drawing; now and then others are left
                // alone too, as Python can.
                let only = (matches!(edits[..], [Edit::Smooth(..)]) || random.chance(10))
                    .then(|| random.below(3));
                (edits, only)
            };
            let (ours, theirs) = (side(random), side(random));
            let context = format!("seed {seed}: {ours:?} against {theirs:?}");
            let drawings: Vec<DrawingStructures> = stations
                .iter()
                .enumerate()
                .map(|(index, station)| {
                    let mut made = |(edits, only): &(Vec<Edit>, Option<usize>)| {
                        let is_edited = only.map_or(true, |only| only == index);
                        let edits = if is_edited { &edits[..] } else { &[] };
                        structure(2, &edited(station, edits, random))
                    };
                    DrawingStructures {
                        ours: made(&ours),
                        theirs: made(&theirs),
                        base: structure(1, station),
                    }
                })
                .collect();
            let standing: Vec<GeometryTopology> = match merge_glyph_structures(&drawings, LOW, HIGH)
            {
                GlyphMerge::Merged(merged) => {
                    merged_glyphs += 1;
                    for (drawing, merged) in drawings.iter().zip(&merged) {
                        assert_valid(merged, &context);
                        let DrawingStructures { base, ours, theirs } = drawing;
                        assert_present(base, ours, theirs, merged, &context);
                        assert_present(base, theirs, ours, merged, &context);
                    }
                    merged
                }
                GlyphMerge::Conflict { take_back, .. } => {
                    conflicts += 1;
                    taken_back += usize::from(!take_back.is_empty());
                    drawings
                        .iter()
                        .enumerate()
                        .map(|(index, drawing)| {
                            let is_theirs = drawing.theirs.shapes != drawing.base.shapes
                                || take_back.contains(&index);
                            let standing = if is_theirs {
                                &drawing.theirs
                            } else {
                                &drawing.ours
                            };
                            standing.clone()
                        })
                        .collect()
                }
            };
            for (left, right) in [(0, 1), (0, 2), (1, 2)] {
                let [one, other] = [&drawings[left], &drawings[right]];
                if are_compatible(&one.ours, &other.ours)
                    && are_compatible(&one.theirs, &other.theirs)
                {
                    let fits = are_compatible(&standing[left], &standing[right]);
                    assert!(fits, "{context}: {left} and {right}");
                }
            }
        }
        assert!(merged_glyphs > 1_500 && conflicts > 400 && taken_back > 10);
    }

    // The cases named in the design.

    fn drawing(contours: &[(&str, &[&str])]) -> GeometryTopology {
        let shapes = contours
            .iter()
            .map(|(id, points)| match points {
                [] => TopologyShape::Component {
                    id: id.to_string(),
                    k: "C".to_string(),
                },
                _ => TopologyShape::Path {
                    id: id.to_string(),
                    k: "P".to_string(),
                    c: true,
                    n: points.iter().map(|point| point.to_string()).collect(),
                    t: vec!["Line".to_string(); points.len()],
                    s: vec![false; points.len()],
                },
            })
            .collect();
        GeometryTopology { v: 1, g: 1, shapes }
    }

    fn order_of(structure: &GeometryTopology) -> Vec<&str> {
        ids_in_order(structure, |_| true)
    }

    const P: (&str, &[&str]) = ("p", &["p0", "p1", "p2"]);
    const Q: (&str, &[&str]) = ("q", &["q0", "q1", "q2"]);
    const T: (&str, &[&str]) = ("t", &["t0", "t1", "t2"]);
    const R: (&str, &[&str]) = ("r", &["r0", "r1", "r2"]);
    const S: (&str, &[&str]) = ("s", &["s0", "s1", "s2"]);

    #[test]
    fn what_both_add_is_ordered_by_writer() {
        let base = drawing(&[P, Q]);
        let merged = merge(&base, &drawing(&[P, Q, S]), &drawing(&[P, Q, R])).unwrap();
        assert_eq!(order_of(&merged), ["p", "q", "s", "r"]);
        // Each stays where it was put.
        let merged = merge(&base, &drawing(&[R, P, Q]), &drawing(&[P, S, Q])).unwrap();
        assert_eq!(order_of(&merged), ["r", "p", "s", "q"]);
        // The shape it was put behind may be gone.
        let merged = merge(&base, &drawing(&[P]), &drawing(&[P, Q, S])).unwrap();
        assert_eq!(order_of(&merged), ["p", "s"]);
    }

    #[test]
    fn one_new_order_is_kept_and_two_are_a_conflict() {
        let base = drawing(&[P, Q, T]);
        let front = drawing(&[Q, T, P]);
        let merged = merge(&base, &front, &drawing(&[P, Q, S, T])).unwrap();
        assert_eq!(order_of(&merged), ["q", "s", "t", "p"]);
        assert_eq!(
            merge(&base, &front, &drawing(&[T, P, Q])),
            Err(Conflict::Order)
        );
        assert_eq!(merge(&base, &front, &front.clone()).unwrap(), front);
        // Moved over a shape that is gone: nothing is left of that. But the
        // new shape may stand for the one that is gone.
        let merged = merge(&base, &drawing(&[Q, P, T]), &drawing(&[P, T])).unwrap();
        assert_eq!(order_of(&merged), ["p", "t"]);
        let replaced = merge(&base, &drawing(&[Q, P, T]), &drawing(&[P, S, T]));
        assert_eq!(replaced, Err(Conflict::Order));
    }

    #[test]
    fn what_one_removed_and_the_other_used_is_a_conflict() {
        let base = drawing(&[P, Q, T]);
        let connected = |id, points: &'static [&'static str]| (id, points);
        let p_and_q = connected("p", &["p0", "p1", "p2", "q0", "q1", "q2"]);
        let t_and_q = connected("t", &["t0", "t1", "t2", "q0", "q1", "q2"]);
        let connect = drawing(&[p_and_q, T]);
        // Against an edit of the second contour, its removal, and connecting
        // it with another one.
        let edit = drawing(&[P, ("q", &["q0", "q2"]), T]);
        assert_eq!(
            merge(&base, &connect, &edit),
            Err(Conflict::Contested("q".into()))
        );
        let remove = drawing(&[P, T]);
        assert_eq!(
            merge(&base, &connect, &remove),
            Err(Conflict::Node("q0".into()))
        );
        let other = drawing(&[P, t_and_q]);
        assert_eq!(
            merge(&base, &connect, &other),
            Err(Conflict::Node("q0".into()))
        );
        // An edit of the third one is none of its business.
        let merged = merge(&base, &connect, &drawing(&[P, Q, ("t", &["t0", "t2"])])).unwrap();
        assert_eq!(
            merged.shapes,
            drawing(&[p_and_q, ("t", &["t0", "t2"])]).shapes
        );
    }

    #[test]
    fn two_replacements_of_one_shape_never_both_stay() {
        // Both remove overlaps, or decompose the same component.
        for gone in [Q, ("c", &[][..])] {
            let base = drawing(&[P, gone]);
            let merged = merge(&base, &drawing(&[P, R]), &drawing(&[P, S]));
            assert_eq!(merged, Err(Conflict::Replaced(gone.0.into())));
        }
        // One removes what the other replaced.
        let merged = merge(&drawing(&[P, Q]), &drawing(&[P, R]), &drawing(&[P]));
        assert_eq!(merged, Err(Conflict::Replaced("q".into())));
    }

    #[test]
    fn a_smooth_point_against_its_removal_in_all_stations_is_taken_back() {
        let mut smooth = drawing(&[P]);
        if let TopologyShape::Path { s, .. } = &mut smooth.shapes[0] {
            s[2] = true;
        }
        let base = drawing(&[P]);
        let removed = drawing(&[("p", &["p0", "p2"])]);
        let regular = DrawingStructures {
            base: base.clone(),
            ours: removed.clone(),
            theirs: smooth,
        };
        let bold = DrawingStructures {
            theirs: base.clone(),
            base,
            ours: removed,
        };
        let merged = merge_glyph_structures(&[bold.clone(), regular.clone(), bold], LOW, HIGH);
        let expected = GlyphMerge::Conflict {
            drawing: 1,
            conflict: Conflict::Contested("p".into()),
            take_back: vec![0, 2],
        };
        assert_eq!(merged, expected);
        // The other way round they fit: smooth doesn't change that.
        let turned = DrawingStructures {
            base: regular.base,
            ours: regular.theirs,
            theirs: regular.ours,
        };
        let merged = merge_glyph_structures(&[turned], LOW, HIGH);
        assert!(matches!(merged, GlyphMerge::Conflict { take_back, .. } if take_back.is_empty()));
    }

    #[test]
    fn nothing_orders_two_edits_of_one_writer() {
        let base = drawing(&[P]);
        let structure = &base;
        let side = StructureEdit {
            writer: LOW,
            structure,
        };
        assert_eq!(
            merge_structures(&base, side, side),
            Err(Conflict::SameWriter)
        );
    }
}
