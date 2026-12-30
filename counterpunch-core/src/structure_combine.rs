//! Combines two simultaneous edits of a glyph's structure (CT-95).
//!
//! A drawing keeps its structure in one map entry, so of two simultaneous
//! edits one is lost whole. Its author may put it back on top of what stands.
//! That is offered only when both edits can stand side by side without a
//! doubt; the rule is `Refusal`. This only computes, and compares ids for
//! nothing but being equal.

use crate::drawing_geometry::{encode_geometry_topology, GeometryTopology, TopologyShape};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// One drawing of the glyph. A side that didn't edit it has the base there.
#[derive(Debug, Clone, Deserialize)]
pub struct DrawingVersions {
    /// What both edits were made from.
    pub base: GeometryTopology,
    /// The edit that was lost.
    pub ours: GeometryTopology,
    /// What stands now.
    pub theirs: GeometryTopology,
}

/// Why two edits aren't combined. Contours are compared by their place in
/// the base, over all drawings: a contour edited in Regular counts as edited
/// in Bold, or their points would no longer correspond.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Refusal {
    /// Nothing of ours is missing.
    NothingLost,
    /// Both edited or removed the shape at one place.
    SameShape,
    /// A shape was put before or behind others.
    Order,
    /// A point went to another shape, as when contours are connected or cut.
    PointMoved,
    /// One turned a contour or set its start point, and the other did so too
    /// or added a shape: which areas are filled may depend on both.
    Direction,
    /// A shape was added or removed where the order of shapes has a meaning.
    FixedOrder,
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CombinedDrawing {
    pub structure: GeometryTopology,
    /// Ids of the shapes our edit changed or added there.
    pub ours: Vec<String>,
}

fn nodes_of(shape: &TopologyShape) -> &[String] {
    match shape {
        TopologyShape::Path { n, .. } => n,
        TopologyShape::Component { .. } => &[],
    }
}

fn by_id(structure: &GeometryTopology) -> HashMap<&str, &TopologyShape> {
    let shapes = structure.shapes.iter();
    shapes.map(|shape| (shape.id(), shape)).collect()
}

/// The shape of each node.
fn owners(structure: &GeometryTopology) -> HashMap<&str, &str> {
    let shapes = structure.shapes.iter();
    shapes
        .flat_map(|shape| nodes_of(shape).iter().map(|node| (&**node, shape.id())))
        .collect()
}

/// Whether the points that are left follow each other in another order, or
/// one became a handle: releases before CT-101 kept ids by place when they
/// reversed a contour.
fn is_turned(was: &TopologyShape, is: &TopologyShape) -> bool {
    let (TopologyShape::Path { t: old_types, .. }, TopologyShape::Path { t: types, .. }) =
        (was, is)
    else {
        return was != is;
    };
    let is_handle = |kind: &String| kind.eq_ignore_ascii_case("offcurve");
    let places: HashMap<&str, (usize, bool)> = nodes_of(was)
        .iter()
        .zip(old_types)
        .enumerate()
        .map(|(place, (node, kind))| (node.as_str(), (place, is_handle(kind))))
        .collect();
    let mut last = None;
    for (node, kind) in nodes_of(is).iter().zip(types) {
        let Some(&(place, was_handle)) = places.get(node.as_str()) else {
            continue;
        };
        if was_handle != is_handle(kind) || last > Some(place) {
            return true;
        }
        last = Some(place);
    }
    false
}

/// What one side did, over all drawings.
#[derive(Default)]
struct Changes {
    /// Places in the base of the shapes it edited or removed.
    places: HashSet<usize>,
    adds: bool,
    removes: bool,
    turns: bool,
}

impl Changes {
    fn note(&mut self, base: &GeometryTopology, edited: &GeometryTopology) -> Result<(), Refusal> {
        let (in_base, in_edited) = (by_id(base), by_id(edited));
        let mut removes = false;
        for (place, shape) in base.shapes.iter().enumerate() {
            match in_edited.get(shape.id()) {
                Some(now) if *now == shape => continue,
                Some(now) => self.turns |= is_turned(shape, now),
                None => removes = true,
            }
            self.places.insert(place);
        }
        let mut ids = edited.shapes.iter().map(TopologyShape::id);
        let adds = ids.any(|id| !in_base.contains_key(id));
        // A new shape may be a removed one, turned: a release before CT-101
        // gave all shapes new ids.
        self.turns |= adds && removes;
        self.adds |= adds;
        self.removes |= removes;
        let kept = |one: &GeometryTopology, other: &HashMap<&str, &TopologyShape>| -> Vec<String> {
            let ids = one.shapes.iter().map(TopologyShape::id);
            ids.filter(|id| other.contains_key(id))
                .map(String::from)
                .collect()
        };
        if kept(base, &in_edited) != kept(edited, &in_base) {
            return Err(Refusal::Order);
        }
        let owned = owners(base);
        for (node, shape) in owners(edited) {
            if owned.get(node).is_some_and(|before| *before != shape) {
                return Err(Refusal::PointMoved);
            }
        }
        Ok(())
    }
}

/// `theirs` with our edit: what we changed in its place, what we added
/// behind the shape we put it behind, and behind what they added there.
fn combine_drawing(drawing: &DrawingVersions) -> Result<CombinedDrawing, Refusal> {
    let DrawingVersions { base, ours, theirs } = drawing;
    let (in_base, in_ours, in_theirs) = (by_id(base), by_id(ours), by_id(theirs));
    let mut added: HashMap<Option<&str>, Vec<&TopologyShape>> = HashMap::new();
    let mut behind = None;
    for shape in &ours.shapes {
        if !in_base.contains_key(shape.id()) {
            added.entry(behind).or_default().push(shape);
        } else if in_theirs.contains_key(shape.id()) {
            behind = Some(shape.id());
        }
    }
    let mut shapes = Vec::new();
    let mut place = None;
    for shape in &theirs.shapes {
        let id = shape.id();
        if in_base.contains_key(id) {
            shapes.extend(added.remove(&place).unwrap_or_default());
            place = Some(id);
        }
        match (in_base.get(id), in_ours.get(id)) {
            (Some(was), Some(now)) if was != now => shapes.push(now),
            (Some(_), None) => {}
            _ => shapes.push(shape),
        }
    }
    shapes.extend(added.remove(&place).unwrap_or_default());
    let is_ours = |shape: &&&TopologyShape| in_theirs.get(shape.id()) != Some(*shape);
    let structure = GeometryTopology {
        v: theirs.v,
        g: theirs.g + 1,
        shapes: shapes.iter().map(|shape| (*shape).clone()).collect(),
    };
    encode_geometry_topology(&structure).map_err(|_| Refusal::Invalid)?;
    let ours = shapes.iter().filter(is_ours);
    Ok(CombinedDrawing {
        ours: ours.map(|shape| shape.id().to_string()).collect(),
        structure,
    })
}

/// Every drawing with both edits, or why not. `order_matters` when any
/// version has shapes whose order means something, such as a path that is
/// subtracted from those below it.
pub fn combine_structures(
    drawings: &[DrawingVersions],
    order_matters: bool,
) -> Result<Vec<CombinedDrawing>, Refusal> {
    let (mut ours, mut theirs) = (Changes::default(), Changes::default());
    for drawing in drawings {
        ours.note(&drawing.base, &drawing.ours)?;
        theirs.note(&drawing.base, &drawing.theirs)?;
    }
    if ours.places.is_empty() && !ours.adds {
        return Err(Refusal::NothingLost);
    }
    if !ours.places.is_disjoint(&theirs.places) {
        return Err(Refusal::SameShape);
    }
    if (ours.turns && (theirs.turns || theirs.adds)) || (theirs.turns && ours.adds) {
        return Err(Refusal::Direction);
    }
    if order_matters && (ours.adds || ours.removes || theirs.adds || theirs.removes) {
        return Err(Refusal::FixedOrder);
    }
    drawings.iter().map(combine_drawing).collect()
}

/// A structure with places in its base for ids, which tell what corresponds
/// to what in another drawing. All that is new counts as the same.
fn places(base: &GeometryTopology, structure: &GeometryTopology) -> Vec<(String, Vec<String>)> {
    let mut known: HashMap<&str, String> = HashMap::new();
    for (place, shape) in base.shapes.iter().enumerate() {
        known.insert(shape.id(), place.to_string());
        for (node, id) in nodes_of(shape).iter().enumerate() {
            known.insert(id, format!("{place}/{node}"));
        }
    }
    let place = |id: &str| known.get(id).cloned().unwrap_or_default();
    let shapes = structure.shapes.iter();
    shapes
        .map(|shape| {
            let mut points: Vec<String> = Vec::new();
            if let TopologyShape::Path { c, n, t, .. } = shape {
                points.push(c.to_string());
                points.extend(n.iter().zip(t).map(|(id, kind)| place(id) + kind));
            }
            (place(shape.id()), points)
        })
        .collect()
}

/// The drawings that corresponded to another one after either edit alone, and
/// no longer do with one edit in some and the other in the rest.
pub fn drawings_apart(drawings: &[DrawingVersions]) -> Vec<usize> {
    let versions: Vec<_> = drawings
        .iter()
        .map(|DrawingVersions { base, ours, theirs }| {
            let standing = if theirs.shapes == base.shapes {
                ours
            } else {
                theirs
            };
            [base, ours, theirs, standing].map(|version| places(base, version))
        })
        .collect();
    let is_apart =
        |one: &[Vec<_>; 4], other: &[Vec<_>; 4]| one[..3] == other[..3] && one[3] != other[3];
    (0..versions.len())
        .filter(|&at| versions.iter().any(|other| is_apart(&versions[at], other)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drawing_geometry::decode_geometry_topology;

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
    }

    /// Names new shapes and points alike in every drawing an edit reaches, so
    /// a name tells which points correspond. `in_station` makes ids of them.
    struct Names(&'static str, usize);

    impl Names {
        fn id(&mut self) -> String {
            self.1 += 1;
            format!("{}{}", self.0, self.1)
        }
    }

    fn in_station(structure: &GeometryTopology, station: usize) -> GeometryTopology {
        let mut structure = structure.clone();
        rename(&mut structure, &|name| format!("{station}/{name}"));
        structure
    }

    fn names_in(structure: &GeometryTopology) -> GeometryTopology {
        let mut structure = structure.clone();
        rename(&mut structure, &|id| {
            id.split('/').last().unwrap().to_string()
        });
        // One drawing's own: it doesn't change what corresponds.
        for shape in &mut structure.shapes {
            if let TopologyShape::Path { s, .. } = shape {
                s.fill(false);
            }
        }
        structure
    }

    fn rename(structure: &mut GeometryTopology, new: &dyn Fn(&str) -> String) {
        for shape in &mut structure.shapes {
            match shape {
                TopologyShape::Component { id, .. } => *id = new(id),
                TopologyShape::Path { id, n, .. } => {
                    *id = new(id);
                    for node in n {
                        *node = new(node);
                    }
                }
            }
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

    fn segment(names: &mut Names, kind: &'static str) -> Segment {
        let handles = if kind == "Curve" { 2 } else { 0 };
        Segment {
            handles: (0..handles).map(|_| names.id()).collect(),
            point: names.id(),
            kind,
            smooth: false,
        }
    }

    fn contour(names: &mut Names, closed: bool, curves: &[bool]) -> Shape {
        let mut segments: Vec<Segment> = curves
            .iter()
            .map(|is_curve| segment(names, if *is_curve { "Curve" } else { "Line" }))
            .collect();
        if !closed {
            segments[0].kind = "Move";
            segments[0].handles.clear();
        }
        Shape::Contour {
            id: names.id(),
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

    fn apply(shapes: &mut Vec<Shape>, edit: &Edit, names: &mut Names) {
        let count = shapes.len();
        let place = |pick: usize| (count > 0).then(|| pick % count);
        match edit {
            Edit::AddContour(curves) => shapes.push(contour(names, true, curves)),
            Edit::AddComponent => shapes.push(Shape::Component(names.id())),
            Edit::AddBehind(pick) => {
                let added = contour(names, true, &[false, true, false]);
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
                let added = contour(names, true, &[true, false, true, false, false]);
                shapes.insert(one.min(other), added);
            }
            Edit::Renew => {
                for shape in shapes {
                    match shape {
                        Shape::Component(id) => *id = names.id(),
                        Shape::Contour { id, segments, .. } => {
                            *id = names.id();
                            for segment in segments {
                                segment.point = names.id();
                                segment.handles.fill_with(|| names.id());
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
                    edit_contour(shapes, at, edit, names);
                }
            }
        }
    }

    fn edit_contour(shapes: &mut Vec<Shape>, at: usize, edit: &Edit, names: &mut Names) {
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
                segments[at].handles.fill_with(|| names.id());
                let new = segment(names, kind);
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
        let names = &mut Names("b", 0);
        (0..1 + random.below(6))
            .map(|_| {
                if random.chance(25) {
                    return Shape::Component(names.id());
                }
                let curves: Vec<bool> = (0..2 + random.below(4))
                    .map(|_| random.chance(50))
                    .collect();
                let closed = random.chance(75);
                contour(names, closed, &curves)
            })
            .collect()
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

    /// Every change of `edited` is in `combined`.
    fn assert_present(
        base: &GeometryTopology,
        edited: &GeometryTopology,
        combined: &GeometryTopology,
        context: &str,
    ) {
        let (was, is, all) = (by_id(base), by_id(edited), by_id(combined));
        for (id, shape) in &is {
            if was.get(id) != Some(shape) {
                assert_eq!(all.get(id), Some(shape), "{context}: change of {id}");
            }
        }
        for id in was.keys().filter(|id| !is.contains_key(*id)) {
            assert!(!all.contains_key(id), "{context}: {id} is back");
        }
        let (left, there) = (owners(edited), owners(combined));
        for node in owners(base).keys().filter(|node| !left.contains_key(*node)) {
            assert!(!there.contains_key(node), "{context}: node {node} is back");
        }
        let order = |one: &GeometryTopology, other: &HashMap<&str, &TopologyShape>| {
            let ids: Vec<String> = one.shapes.iter().map(|shape| shape.id().into()).collect();
            let shared = ids.into_iter().filter(|id| other.contains_key(id.as_str()));
            shared.collect::<Vec<_>>()
        };
        assert_eq!(
            order(edited, &all),
            order(combined, &is),
            "{context}: order"
        );
    }

    fn edited(base: &[Shape], edits: &[Edit], side: &'static str) -> GeometryTopology {
        let mut shapes = base.to_vec();
        let names = &mut Names(side, 0);
        for edit in edits {
            apply(&mut shapes, edit, names);
        }
        structure(2, &shapes)
    }

    fn swapped(drawings: &[DrawingVersions]) -> Vec<DrawingVersions> {
        let swap = |drawing: &DrawingVersions| DrawingVersions {
            base: drawing.base.clone(),
            ours: drawing.theirs.clone(),
            theirs: drawing.ours.clone(),
        };
        drawings.iter().map(swap).collect()
    }

    fn structures(drawings: &[CombinedDrawing]) -> Vec<GeometryTopology> {
        drawings
            .iter()
            .map(|drawing| drawing.structure.clone())
            .collect()
    }

    #[test]
    fn random_edits_in_three_stations_are_all_kept_and_points_correspond() {
        let (mut combined_glyphs, mut refusals) = (0, HashMap::new());
        for seed in 0..2_500u64 {
            let random = &mut Random(seed);
            let base = random_drawing(random);
            let is_old = random.chance(10);
            let side = |random: &mut Random, is_old: bool| {
                let edits: Vec<Edit> = (0..1 + random.below(2))
                    .map(|_| random_edit(random, is_old))
                    .collect();
                // Smooth is set in one drawing; Python can edit one alone too.
                let only = (matches!(edits[..], [Edit::Smooth(..)]) || random.chance(10))
                    .then(|| random.below(3));
                (edits, only)
            };
            let (ours, theirs) = (side(random, false), side(random, is_old));
            let context = format!("seed {seed}: {ours:?} against {theirs:?}");
            let drawings: Vec<DrawingVersions> = (0..3)
                .map(|station| {
                    let made = |(edits, only): &(Vec<Edit>, Option<usize>), name| {
                        let is_edited = only.map_or(true, |only| only == station);
                        let edits = if is_edited { &edits[..] } else { &[] };
                        let edited = in_station(&edited(&base, edits, name), station);
                        assert_valid(&edited, &context);
                        edited
                    };
                    DrawingVersions {
                        base: in_station(&structure(1, &base), station),
                        ours: made(&ours, "o"),
                        theirs: made(&theirs, "t"),
                    }
                })
                .collect();
            let result = combine_structures(&drawings, false);
            let turned = combine_structures(&swapped(&drawings), false);
            let combined = match result {
                Ok(combined) => structures(&combined),
                Err(refusal) => {
                    *refusals.entry(refusal).or_insert(0) += 1;
                    let is_symmetrical = turned.is_err() || refusal == Refusal::NothingLost;
                    assert!(is_symmetrical, "{context}");
                    continue;
                }
            };
            combined_glyphs += 1;
            for (drawing, combined) in drawings.iter().zip(&combined) {
                assert_valid(combined, &context);
                assert_present(&drawing.base, &drawing.ours, combined, &context);
                assert_present(&drawing.base, &drawing.theirs, combined, &context);
            }
            // Whoever lost: only what both added at one place may change over.
            if let Ok(turned) = turned {
                for (one, other) in combined.iter().zip(structures(&turned)) {
                    assert_eq!(by_id(one), by_id(&other), "{context}");
                }
            }
            // Once more: nothing of ours is missing any more.
            let again: Vec<DrawingVersions> = drawings
                .iter()
                .zip(&combined)
                .map(|(drawing, combined)| DrawingVersions {
                    base: drawing.theirs.clone(),
                    ours: combined.clone(),
                    theirs: combined.clone(),
                })
                .collect();
            assert!(combine_structures(&again, false).is_err(), "{context}");
            for (left, right) in [(0, 1), (0, 2), (1, 2)] {
                let same = |of: &dyn Fn(usize) -> GeometryTopology| {
                    names_in(&of(left)).shapes == names_in(&of(right)).shapes
                };
                if same(&|at| drawings[at].ours.clone()) && same(&|at| drawings[at].theirs.clone())
                {
                    assert!(
                        same(&|at| combined[at].clone()),
                        "{context}: {left} and {right}"
                    );
                }
            }
        }
        assert!(combined_glyphs > 500, "{combined_glyphs} {refusals:?}");
        for refusal in [
            Refusal::NothingLost,
            Refusal::SameShape,
            Refusal::Order,
            Refusal::PointMoved,
            Refusal::Direction,
        ] {
            assert!(refusals.contains_key(&refusal), "{refusals:?}");
        }
    }

    #[test]
    fn edits_of_different_contours_always_combine() {
        for seed in 0..1_000u64 {
            let random = &mut Random(seed);
            let names = &mut Names("b", 0);
            let base: Vec<Shape> = (0..6)
                .map(|_| contour(names, true, &[true, false, true]))
                .collect();
            let mut on = |contours: [usize; 3], may_turn: bool| -> Vec<Edit> {
                contours
                    .into_iter()
                    .map(|at| match random.below(if may_turn { 6 } else { 4 }) {
                        0 => Edit::Insert(at, random.below(9)),
                        1 => Edit::DeletePoint(at, random.below(9)),
                        2 => Edit::Smooth(at, random.below(9)),
                        3 => Edit::Open(at),
                        4 => Edit::Reverse(at),
                        _ => Edit::Start(at, 1),
                    })
                    .collect()
            };
            let ours = edited(&base, &on([0, 1, 2], true), "o");
            let theirs = edited(&base, &on([3, 4, 5], false), "t");
            let both = [&ours.shapes[..3], &theirs.shapes[3..]].concat();
            let drawing = DrawingVersions {
                base: structure(1, &base),
                ours,
                theirs,
            };
            let combined = combine_structures(&[drawing], false).unwrap();
            assert_eq!(combined[0].structure.shapes, both, "seed {seed}");
        }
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

    fn versions(
        base: &GeometryTopology,
        ours: &GeometryTopology,
        theirs: &GeometryTopology,
    ) -> DrawingVersions {
        DrawingVersions {
            base: base.clone(),
            ours: ours.clone(),
            theirs: theirs.clone(),
        }
    }

    type Contour = (&'static str, &'static [&'static str]);
    const P: Contour = ("p", &["p0", "p1", "p2"]);
    const Q: Contour = ("q", &["q0", "q1", "q2"]);
    const T: Contour = ("t", &["t0", "t1", "t2"]);
    const R: Contour = ("r", &["r0", "r1", "r2"]);
    const S: Contour = ("s", &["s0", "s1", "s2"]);
    const P_TURNED: Contour = ("p", &["p2", "p1", "p0"]);
    const P_STARTED: Contour = ("p", &["p1", "p2", "p0"]);
    const Q_TURNED: Contour = ("q", &["q2", "q1", "q0"]);
    const P_CUT: Contour = ("p", &["p0", "p2"]);
    const Q_CUT: Contour = ("q", &["q0", "q2"]);

    fn combine(
        base: &[Contour],
        ours: &[Contour],
        theirs: &[Contour],
        order_matters: bool,
    ) -> Result<Vec<String>, Refusal> {
        let given = versions(&drawing(base), &drawing(ours), &drawing(theirs));
        let combined = combine_structures(&[given], order_matters)?;
        let shapes = combined[0].structure.shapes.iter();
        Ok(shapes.map(|shape| shape.id().to_string()).collect())
    }

    #[test]
    fn new_shapes_stay_where_they_were_put() {
        let after = |ours: &[Contour], theirs: &[Contour]| combine(&[P, Q], ours, theirs, false);
        assert_eq!(after(&[P, Q, S], &[P, Q, R]).unwrap(), ["p", "q", "r", "s"]);
        assert_eq!(after(&[R, P, Q], &[P, S, Q]).unwrap(), ["r", "p", "s", "q"]);
        // The shape it was put behind may be gone.
        assert_eq!(after(&[P, Q, S], &[P]).unwrap(), ["p", "s"]);
        assert_eq!(after(&[P], &[P, Q, S]).unwrap(), ["p", "s"]);
    }

    #[test]
    fn what_may_mean_two_things_is_refused() {
        let connected: Contour = ("p", &["p0", "p1", "p2", "q0", "q1", "q2"]);
        for (ours, theirs, refusal) in [
            (&[P_CUT, Q][..], &[P_TURNED, Q][..], Refusal::SameShape),
            (&[P_CUT, Q], &[Q], Refusal::SameShape),
            // Both removed it, or replaced it by another one.
            (&[P], &[P], Refusal::SameShape),
            (&[P, R], &[P, S], Refusal::SameShape),
            (&[Q, P], &[P_CUT, Q], Refusal::Order),
            (&[P, Q_CUT], &[Q, P], Refusal::Order),
            (&[connected], &[P, Q, S], Refusal::PointMoved),
            // Two that turn cancel each other out, or a counter gets filled.
            (&[P_TURNED, Q], &[P, Q_TURNED], Refusal::Direction),
            (&[P_STARTED, Q], &[P, Q_TURNED], Refusal::Direction),
            (&[P_TURNED, Q], &[P, Q, S], Refusal::Direction),
            (&[P, Q, S], &[P_STARTED, Q], Refusal::Direction),
            // New ids for all, as releases before CT-101 wrote.
            (&[P, Q, S], &[R, T], Refusal::Direction),
            (&[P, Q], &[P_CUT, Q], Refusal::NothingLost),
        ] {
            let result = combine(&[P, Q], ours, theirs, false);
            assert_eq!(result, Err(refusal), "{ours:?} against {theirs:?}");
        }
        assert!(combine(&[P, Q], &[P_TURNED, Q], &[P, Q_CUT], false).is_ok());
    }

    #[test]
    fn a_point_that_became_a_handle_counts_as_turned() {
        let mut base = drawing(&[P, Q]);
        let set_types = |structure: &mut GeometryTopology, types: [&str; 3]| {
            if let TopologyShape::Path { t, .. } = &mut structure.shapes[0] {
                *t = types.map(String::from).to_vec();
            }
        };
        set_types(&mut base, ["Line", "OffCurve", "QCurve"]);
        let mut turned = base.clone();
        set_types(&mut turned, ["OffCurve", "QCurve", "Line"]);
        let mut adds = base.clone();
        adds.shapes.extend(drawing(&[S]).shapes);
        let result = combine_structures(&[versions(&base, &turned, &adds)], false);
        assert_eq!(result, Err(Refusal::Direction));
    }

    #[test]
    fn shapes_come_and_go_only_where_their_order_means_nothing() {
        for (ours, theirs) in [
            (&[P, Q, S][..], &[P_CUT, Q][..]),
            (&[P_CUT, Q], &[P, Q, S]),
            (&[P], &[P_CUT, Q]),
            (&[P_CUT, Q], &[P]),
        ] {
            assert!(combine(&[P, Q], ours, theirs, false).is_ok());
            assert_eq!(
                combine(&[P, Q], ours, theirs, true),
                Err(Refusal::FixedOrder)
            );
        }
        assert!(combine(&[P, Q], &[P_CUT, Q], &[P, Q_CUT], true).is_ok());
    }

    #[test]
    fn a_contour_edited_in_one_drawing_counts_as_edited_in_all() {
        let mut smooth = drawing(&[P, Q]);
        if let TopologyShape::Path { s, .. } = &mut smooth.shapes[0] {
            s[2] = true;
        }
        let base = drawing(&[P, Q]);
        for ours in [P_CUT, P_TURNED, P_STARTED] {
            let ours = drawing(&[ours, Q]);
            let regular = versions(&base, &ours, &smooth);
            let bold = versions(&base, &ours, &base);
            for drawings in [[regular.clone(), bold.clone()], [bold, regular]] {
                let result = combine_structures(&drawings, false);
                assert_eq!(result, Err(Refusal::SameShape));
            }
        }
        // Contested in no single drawing.
        let ours = versions(&base, &drawing(&[P_TURNED, Q]), &base);
        let result = combine_structures(&[ours, versions(&base, &base, &smooth)], false);
        assert_eq!(result, Err(Refusal::SameShape));
    }

    #[test]
    fn drawings_with_one_edit_each_are_apart() {
        let station = |contours: &[Contour], station| in_station(&drawing(contours), station);
        let mut smooth = station(&[P, Q], 0);
        if let TopologyShape::Path { s, .. } = &mut smooth.shapes[0] {
            s[2] = true;
        }
        // Reversed, the node types still match; the points don't.
        for (edit, apart) in [(P_CUT, true), (P_TURNED, true), (P, false)] {
            let bold = |at| {
                let base = station(&[P, Q], at);
                versions(&base, &station(&[edit, Q], at), &base)
            };
            let base = station(&[P, Q], 0);
            let regular = versions(&base, &station(&[edit, Q], 0), &smooth);
            let other = station(&[P], 3);
            let other = versions(&other, &other, &other);
            let found = drawings_apart(&[bold(1), regular, bold(2), other]);
            assert_eq!(found, if apart { vec![0, 1, 2] } else { vec![] });
        }
    }

    #[test]
    fn the_shapes_our_edit_brings_are_named() {
        let given = versions(
            &drawing(&[P, Q, T]),
            &drawing(&[P_CUT, Q, S]),
            &drawing(&[P, Q_CUT, T]),
        );
        let combined = &combine_structures(&[given], false).unwrap()[0];
        assert_eq!(combined.ours, ["p", "s"]);
        assert_eq!(combined.structure.g, 2);
        assert_eq!(
            combined.structure.shapes,
            drawing(&[P_CUT, Q_CUT, S]).shapes
        );
    }
}
