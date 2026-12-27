//! Automatic composite layout, cascading recomposition, and metrics-key propagation.
//!
//! Covers all automatic composite topologies:
//! - Base + attached mark(s) via anchor pairs (`top`/`_top`, `bottom`/`_bottom`, etc.)
//! - Transitive multi-hop composites (`a` -> `adieresis` -> `adieresis.dotbelow`)
//! - Automatic ligatures (consecutive non-mark bases positioned with LTR kerning)
//! - Standalone single non-mark components (`A.dup`)
//! - Relative `=+/-=` metrics-key offsets on automatic composites (`adieresis.offset`)
//! - Transitive metrics-key chains (`a` -> `adieresis` -> `m`, `a` -> `n`)
//! - Multi-station isolation (cascades only on matching station IDs)

use crate::kerning::{expand_kerning_operand, resolve_ltr_kerning, KerningSide};
use crate::layer::FontLayer;
use crate::metrics::{
    apply_direct_lsb_at_y_delta, apply_direct_rsb_at_y, drawing_bounds_transformed,
    drawing_horizontal_slice_bounds, drawing_lsb, drawing_rsb, drawing_station_id,
    effective_metrics_key, find_station_drawing, parse_metrics_key, parse_metrics_key_with_glyphs,
    round_metric, ParsedMetricsKey, SidebearingSide,
    COMPONENT_ALIGNMENT_KEY,
};
use babelfont::{Component, Glyph, GlyphCategory, Layer, Shape};
use kurbo::{Affine, Point};
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};

const METRIC_EPSILON: f64 = 1e-3;
pub const COMPONENT_ANCHOR_KEY: &str = "com.schriftgestalt.Glyphs.componentAnchor";
const CHAINED_BASE_ENTRY_ANCHOR: &str = "#entry";
const CHAINED_BASE_EXIT_ANCHOR: &str = "#exit";

/// Returns `true` when `component` explicitly carries `com.schriftgestalt.Glyphs.alignment == 1`.
pub fn is_component_automatic(component: &Component) -> bool {
    crate::metrics::component_has_explicit_automatic_alignment(component)
}

/// Set or clear explicit automatic alignment on `component`.
pub fn set_component_automatic(component: &mut Component, automatic: bool) {
    component.format_specific.insert(
        COMPONENT_ALIGNMENT_KEY.to_string(),
        serde_json::json!(if automatic { 1 } else { -1 }),
    );
}

/// Returns `true` when `drawing` is non-empty, contains only components, and
/// every component has explicit automatic alignment enabled.
pub fn is_automatic_aligned_drawing(drawing: &Layer) -> bool {
    if drawing.is_background || drawing.shapes.is_empty() {
        return false;
    }
    drawing.shapes.iter().all(|s| match s {
        Shape::Component(c) => is_component_automatic(c),
        _ => false,
    })
}

/// Computed placement for one component in an automatic composite layout.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ComponentPlacement {
    pub tx: f64,
    pub ty: f64,
    pub attached: bool,
    pub has_attachment: bool,
}

/// Result of computing automatic component placement for a drawing.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutomaticLayout {
    pub placements: Vec<ComponentPlacement>,
    pub base_bounds: Option<[f64; 4]>,
    pub base_advance_width: f64,
    pub derived_width: f64,
}

/// Anchor family name (strip leading `_`, take prefix before first `_`).
fn anchor_family(name: &str) -> Option<&str> {
    if name.is_empty() {
        return None;
    }
    let normalized = name.strip_prefix('_').unwrap_or(name);
    if normalized.is_empty() {
        return None;
    }
    Some(match normalized.find('_') {
        Some(idx) => &normalized[..idx],
        None => normalized,
    })
}

/// Ordered candidate outgoing anchor names matching `incoming_name`'s anchor family.
fn automatic_component_anchor_choices(
    incoming_name: &str,
    available_anchors: &HashMap<String, (f64, f64)>,
    override_anchor_name: Option<&str>,
) -> Vec<String> {
    let Some(family) = anchor_family(incoming_name) else {
        return Vec::new();
    };
    let mut matches: Vec<String> = available_anchors
        .keys()
        .filter(|name| anchor_family(name.as_str()) == Some(family))
        .cloned()
        .collect();
    if matches.len() <= 1 {
        return matches;
    }
    matches.sort_by(|left, right| {
        if override_anchor_name == Some(left.as_str()) {
            return std::cmp::Ordering::Less;
        }
        if override_anchor_name == Some(right.as_str()) {
            return std::cmp::Ordering::Greater;
        }
        if left == family {
            return std::cmp::Ordering::Less;
        }
        if right == family {
            return std::cmp::Ordering::Greater;
        }
        left.cmp(right)
    });
    matches
}

/// Collect effective anchors of a drawing (its own anchors plus anchors inherited
/// from its components, transformed into this drawing's coordinate space),
/// preserving insertion order so incoming-anchor resolution matches TS.
fn collect_effective_anchors_ordered(
    layer: &FontLayer,
    drawing: &Layer,
    station_id: Option<&str>,
    visited: &mut HashSet<String>,
) -> Vec<(String, (f64, f64))> {
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, (f64, f64)> = HashMap::new();
    let dx = crate::metrics::drawing_offset(drawing);

    // Inherit from components first (explicit anchors on the drawing override)
    for shape in &drawing.shapes {
        if let Shape::Component(comp) = shape {
            if !visited.insert(comp.reference.to_string()) {
                continue;
            }
            if let Some(ref_glyph) = layer.get_glyph(&comp.reference) {
                let ref_drawing = station_id
                    .and_then(|sid| find_station_drawing(ref_glyph, sid))
                    .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background));
                if let Some(rd) = ref_drawing {
                    let sub = collect_effective_anchors_ordered(layer, rd, station_id, visited);
                    let affine = if dx.abs() > 1e-9 {
                        Affine::translate((dx, 0.0)) * comp.transform.as_affine()
                    } else {
                        comp.transform.as_affine()
                    };
                    for (name, (ax, ay)) in sub {
                        if !name.starts_with('_') {
                            let pt = affine * Point::new(ax, ay);
                            if !map.contains_key(&name) {
                                order.push(name.clone());
                            }
                            map.insert(name, (pt.x, pt.y));
                        }
                    }
                }
            }
            visited.remove(comp.reference.as_str());
        }
    }

    for anc in &drawing.anchors {
        if !anc.name.is_empty() {
            if !map.contains_key(&anc.name) {
                order.push(anc.name.clone());
            }
            map.insert(anc.name.clone(), (anc.x + dx, anc.y));
        }
    }

    order
        .into_iter()
        .filter_map(|name| map.remove(&name).map(|pos| (name, pos)))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AttachmentKind {
    ChainedBase,
    Mark,
}

struct ResolvedAttachment {
    source_pos: (f64, f64),
    target_pos: (f64, f64),
    kind: AttachmentKind,
}

fn resolve_component_attachment(
    ref_anchors: &[(String, (f64, f64))],
    available_anchors: &HashMap<String, (f64, f64)>,
    override_anchor_name: Option<&str>,
) -> Option<ResolvedAttachment> {
    if let Some((_, entry_pos)) = ref_anchors
        .iter()
        .find(|(name, _)| name == CHAINED_BASE_ENTRY_ANCHOR)
    {
        if let Some(&exit_pos) = available_anchors.get(CHAINED_BASE_EXIT_ANCHOR) {
            return Some(ResolvedAttachment {
                source_pos: *entry_pos,
                target_pos: exit_pos,
                kind: AttachmentKind::ChainedBase,
            });
        }
    }

    for (name, pos) in ref_anchors {
        if !name.starts_with('_') {
            continue;
        }
        let choices =
            automatic_component_anchor_choices(name, available_anchors, override_anchor_name);
        if choices.is_empty() {
            continue;
        }
        let preferred = match override_anchor_name {
            Some(ov) if choices.iter().any(|c| c == ov) => ov,
            _ => choices[0].as_str(),
        };
        if let Some(&target_pos) = available_anchors.get(preferred) {
            return Some(ResolvedAttachment {
                source_pos: *pos,
                target_pos,
                kind: AttachmentKind::Mark,
            });
        }
    }

    None
}

fn component_override_anchor(comp: &Component) -> Option<&str> {
    comp.format_specific
        .get(COMPONENT_ANCHOR_KEY)
        .and_then(|v| v.as_str())
}

/// Compute automatic placement for a component-only drawing (works for both already-automatic
/// drawings and manual preflight checks).
pub fn compute_automatic_layout(
    layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
) -> Option<AutomaticLayout> {
    if drawing.is_background || drawing.shapes.is_empty() {
        return None;
    }
    let components: Vec<&Component> = drawing
        .shapes
        .iter()
        .map(|s| match s {
            Shape::Component(c) => Some(c),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;

    let station_id = drawing_station_id(drawing);

    let left_offset = effective_metrics_key(glyph, drawing, SidebearingSide::Left)
        .and_then(|k| parse_metrics_key(&k))
        .and_then(|p| match p {
            ParsedMetricsKey::RelativeOffset(v) => Some(v),
            _ => None,
        })
        .unwrap_or(0.0);
    let right_offset = effective_metrics_key(glyph, drawing, SidebearingSide::Right)
        .and_then(|k| parse_metrics_key(&k))
        .and_then(|p| match p {
            ParsedMetricsKey::RelativeOffset(v) => Some(v),
            _ => None,
        })
        .unwrap_or(0.0);

    let mut placements = Vec::with_capacity(components.len());
    let mut available_anchors: HashMap<String, (f64, f64)> = HashMap::new();
    let mut base_bounds: Option<[f64; 4]> = None;
    let mut base_advance_width = 0.0_f64;
    let mut base_advance_cursor = 0.0_f64;
    let mut base_advance_min_x: Option<f64> = None;
    let mut base_advance_max_x: Option<f64> = None;
    let mut prev_unattached_base: Option<SmolStr> = None;

    for comp in &components {
        let Some(ref_glyph) = layer.get_glyph(&comp.reference) else {
            placements.push(ComponentPlacement {
                tx: 0.0,
                ty: 0.0,
                attached: false,
                has_attachment: false,
            });
            continue;
        };
        let Some(ref_drawing) = station_id
            .and_then(|sid| find_station_drawing(ref_glyph, sid))
            .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background))
        else {
            placements.push(ComponentPlacement {
                tx: 0.0,
                ty: 0.0,
                attached: false,
                has_attachment: false,
            });
            continue;
        };

        let mut visited = HashSet::new();
        let ref_anchors =
            collect_effective_anchors_ordered(layer, ref_drawing, station_id, &mut visited);

        let orig_coeffs = comp.transform.as_affine().as_coeffs();
        let base_affine = Affine::new([
            orig_coeffs[0],
            orig_coeffs[1],
            orig_coeffs[2],
            orig_coeffs[3],
            0.0,
            0.0,
        ]);

        let attachment = resolve_component_attachment(
            &ref_anchors,
            &available_anchors,
            component_override_anchor(comp),
        );

        let mut sticky_first_base_x = orig_coeffs[4] + crate::metrics::drawing_offset(drawing);
        if prev_unattached_base.is_none()
            && left_offset.abs() > METRIC_EPSILON
            && (sticky_first_base_x - left_offset).abs() <= METRIC_EPSILON
        {
            sticky_first_base_x = 0.0;
        }

        let is_unattached_base = attachment.is_none();
        let kern_delta = if is_unattached_base {
            match (&prev_unattached_base, station_id) {
                (Some(prev), Some(sid)) => resolve_ltr_kerning(layer, sid, prev, &comp.reference),
                _ => 0.0,
            }
        } else {
            0.0
        };

        let (tx, ty, attached, has_attachment, contributes_base_metrics) = match attachment {
            Some(att) => {
                let src_pt = base_affine * Point::new(att.source_pos.0, att.source_pos.1);
                (
                    att.target_pos.0 - src_pt.x,
                    att.target_pos.1 - src_pt.y,
                    att.kind == AttachmentKind::Mark,
                    true,
                    att.kind == AttachmentKind::ChainedBase,
                )
            }
            None => {
                // CW-129: Check `prev_unattached_base.is_none()` rather than
                // `base_advance_cursor == 0.0` so a zero-width first base still
                // applies kerning and places the second base deterministically.
                let tx = if prev_unattached_base.is_none() {
                    sticky_first_base_x
                } else {
                    round_metric(base_advance_cursor + kern_delta) as f64
                };
                (tx, orig_coeffs[5], false, false, true)
            }
        };

        let rounded_tx = round_metric(tx) as f64;
        let rounded_ty = round_metric(ty) as f64;

        placements.push(ComponentPlacement {
            tx: rounded_tx,
            ty: rounded_ty,
            attached,
            has_attachment,
        });

        if is_unattached_base {
            prev_unattached_base = Some(comp.reference.clone());
        }

        let applied_affine = Affine::new([
            orig_coeffs[0],
            orig_coeffs[1],
            orig_coeffs[2],
            orig_coeffs[3],
            tx,
            ty,
        ]);

        if contributes_base_metrics {
            if let Some((bx0, by0, bx1, by1)) =
                drawing_bounds_transformed(layer, ref_drawing, applied_affine)
            {
                base_bounds = Some(match base_bounds {
                    Some([x0, y0, x1, y1]) => [x0.min(bx0), y0.min(by0), x1.max(bx1), y1.max(by1)],
                    None => [bx0, by0, bx1, by1],
                });
            }

            let adv_start = applied_affine * Point::new(0.0, 0.0);
            let adv_end = applied_affine * Point::new(ref_drawing.width as f64, 0.0);
            let adv_min = adv_start.x.min(adv_end.x);
            let adv_max = adv_start.x.max(adv_end.x);

            base_advance_min_x = Some(match base_advance_min_x {
                Some(v) => v.min(adv_min),
                None => adv_min,
            });
            base_advance_max_x = Some(match base_advance_max_x {
                Some(v) => v.max(adv_max),
                None => adv_max,
            });
            base_advance_cursor = round_metric(base_advance_cursor.max(adv_max)) as f64;
            base_advance_width = round_metric(
                base_advance_max_x.unwrap_or(0.0) - base_advance_min_x.unwrap_or(0.0),
            ) as f64;
        }

        for (name, (ax, ay)) in ref_anchors {
            if !name.starts_with('_') {
                let pt = applied_affine * Point::new(ax, ay);
                available_anchors.insert(name, (pt.x, pt.y));
            }
        }
    }

    let derived_width = round_metric(base_advance_width + left_offset + right_offset) as f64;

    Some(AutomaticLayout {
        placements,
        base_bounds,
        base_advance_width,
        derived_width,
    })
}

/// Return the ordered list of candidate target anchor names on preceding components
/// for `comp_idx` in an automatic-aligned drawing.
pub fn automatic_component_target_anchor_options(
    layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
    comp_idx: usize,
) -> Vec<String> {
    if !is_automatic_aligned_drawing(drawing) {
        return Vec::new();
    }
    let components: Vec<&Component> = drawing
        .shapes
        .iter()
        .filter_map(|s| match s {
            Shape::Component(c) => Some(c),
            _ => None,
        })
        .collect();
    if comp_idx >= components.len() {
        return Vec::new();
    }
    let Some(layout) = compute_automatic_layout(layer, glyph, drawing) else {
        return Vec::new();
    };
    let station_id = drawing_station_id(drawing);
    let mut available_anchors: HashMap<String, (f64, f64)> = HashMap::new();

    for (idx, comp) in components.iter().take(comp_idx).enumerate() {
        let Some(placement) = layout.placements.get(idx) else {
            continue;
        };
        let Some(ref_glyph) = layer.get_glyph(&comp.reference) else {
            continue;
        };
        let Some(ref_drawing) = station_id
            .and_then(|sid| find_station_drawing(ref_glyph, sid))
            .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background))
        else {
            continue;
        };
        let mut coeffs = comp.transform.as_affine().as_coeffs();
        coeffs[4] = placement.tx;
        coeffs[5] = placement.ty;
        let applied = Affine::new(coeffs);
        let mut visited = HashSet::new();
        for (name, (ax, ay)) in
            collect_effective_anchors_ordered(layer, ref_drawing, station_id, &mut visited)
        {
            if !name.starts_with('_') {
                let pt = applied * Point::new(ax, ay);
                available_anchors.insert(name, (pt.x, pt.y));
            }
        }
    }

    let target_comp = components[comp_idx];
    let Some(ref_glyph) = layer.get_glyph(&target_comp.reference) else {
        return Vec::new();
    };
    let Some(ref_drawing) = station_id
        .and_then(|sid| find_station_drawing(ref_glyph, sid))
        .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background))
    else {
        return Vec::new();
    };
    let mut visited = HashSet::new();
    let ref_anchors =
        collect_effective_anchors_ordered(layer, ref_drawing, station_id, &mut visited);
    for (name, _) in &ref_anchors {
        if !name.starts_with('_') {
            continue;
        }
        let choices = automatic_component_anchor_choices(
            name,
            &available_anchors,
            component_override_anchor(target_comp),
        );
        if !choices.is_empty() {
            return choices;
        }
    }
    Vec::new()
}

/// Collect direct glyph names that reference `component_glyph_name`.
pub fn find_direct_component_dependents(
    layer: &FontLayer,
    component_glyph_name: &str,
) -> Vec<SmolStr> {
    let mut out = Vec::new();
    for gname in layer.glyph_order() {
        if let Some(glyph) = layer.get_glyph(&gname) {
            let uses = glyph.layers.iter().any(|d| {
                !d.is_background
                    && d.shapes.iter().any(|s| match s {
                        Shape::Component(c) => c.reference.as_str() == component_glyph_name,
                        _ => false,
                    })
            });
            if uses {
                out.push(gname);
            }
        }
    }
    out
}

/// Collect transitive glyph names that depend on any glyph in `seeds` via components.
pub fn collect_component_dependent_glyphs(
    layer: &FontLayer,
    seeds: &[SmolStr],
) -> BTreeSet<SmolStr> {
    let reverse = build_reverse_component_map(layer);
    let mut result = BTreeSet::new();
    let mut queue: VecDeque<SmolStr> = seeds.iter().cloned().collect();
    let mut seen: HashSet<SmolStr> = seeds.iter().cloned().collect();

    while let Some(curr) = queue.pop_front() {
        if let Some(deps) = reverse.get(&curr) {
            for dep in deps {
                result.insert(dep.clone());
                if seen.insert(dep.clone()) {
                    queue.push_back(dep.clone());
                }
            }
        }
    }
    result
}

fn build_reverse_glyph_ref_map(
    layer: &FontLayer,
    mut collect_refs: impl FnMut(&Glyph, &Layer, &mut HashSet<SmolStr>),
) -> HashMap<SmolStr, Vec<SmolStr>> {
    let mut reverse: HashMap<SmolStr, Vec<SmolStr>> = HashMap::new();
    for gname in layer.glyph_order() {
        if let Some(glyph) = layer.get_glyph(&gname) {
            let mut refs = HashSet::new();
            for d in &glyph.layers {
                if d.is_background {
                    continue;
                }
                collect_refs(glyph, d, &mut refs);
            }
            for r in refs {
                reverse.entry(r).or_default().push(gname.clone());
            }
        }
    }
    reverse
}

fn build_reverse_component_map(layer: &FontLayer) -> HashMap<SmolStr, Vec<SmolStr>> {
    build_reverse_glyph_ref_map(layer, |_, d, refs| {
        for s in &d.shapes {
            if let Shape::Component(c) = s {
                refs.insert(c.reference.clone());
            }
        }
    })
}

fn build_reverse_metrics_key_map(layer: &FontLayer) -> HashMap<SmolStr, Vec<SmolStr>> {
    build_reverse_glyph_ref_map(layer, |glyph, d, refs| {
        for side in [SidebearingSide::Left, SidebearingSide::Right] {
            let parsed = effective_metrics_key(glyph, d, side).and_then(|k| {
                parse_metrics_key_with_glyphs(&k, |name| layer.get_glyph(name).is_some())
                    .or_else(|| parse_metrics_key(&k))
            });
            if let Some(ParsedMetricsKey::GlyphRef {
                glyph_name: Some(ref_name),
                ..
            }) = parsed
            {
                refs.insert(SmolStr::new(ref_name));
            }
        }
    })
}

/// Recompute automatic composites and metrics-key dependents starting from `seed_glyphs`.
///
/// When `station_filter` is `Some(sid)`, only drawings matching `sid` are updated
/// Precomputed reverse component and metrics-key dependency maps so repeated
/// live-drag cascades (60–120 FPS) skip rescanning all glyphs on every tick.
#[derive(Debug, Clone, Default)]
pub struct DependencyMaps {
    pub comp_rev: HashMap<SmolStr, Vec<SmolStr>>,
    pub metrics_rev: HashMap<SmolStr, Vec<SmolStr>>,
}

/// Build reverse component and metrics-key dependency maps for `layer`.
pub fn build_dependency_maps(layer: &FontLayer) -> DependencyMaps {
    DependencyMaps {
        comp_rev: build_reverse_component_map(layer),
        metrics_rev: build_reverse_metrics_key_map(layer),
    }
}

/// Recompute all automatic composites and metrics-key dependents transitively
/// affected by mutations to `seed_glyphs`.
///
/// When `station_filter` is `Some(sid)`, only drawings matching `sid` are updated
/// (preserving multi-station isolation).
///
/// Returns the set of glyph names whose drawings were mutated.
pub fn recompose_cascade(
    layer: &mut FontLayer,
    seed_glyphs: &[SmolStr],
    station_filter: Option<&str>,
) -> BTreeSet<SmolStr> {
    if seed_glyphs.is_empty() {
        return BTreeSet::new();
    }
    let maps = build_dependency_maps(layer);
    recompose_cascade_with_maps(layer, seed_glyphs, station_filter, &maps)
}

/// Optional scope filters for [`recompose_cascade_with_options`], matching the
/// browser editor's visible-scope live-drag and preserve-glyph contracts.
#[derive(Debug, Clone, Default)]
pub struct RecomposeOptions<'a> {
    pub allowed_glyphs: Option<&'a HashSet<SmolStr>>,
    pub preserve_glyphs: Option<&'a HashSet<SmolStr>>,
    pub skip_self_glyphs: Option<&'a HashSet<SmolStr>>,
    pub skip_composites: bool,
}

/// Same as [`recompose_cascade`], but reuses precomputed [`DependencyMaps`] for
/// O(affected_glyphs) live-drag ticks without rescanning the entire font.
pub fn recompose_cascade_with_maps(
    layer: &mut FontLayer,
    seed_glyphs: &[SmolStr],
    station_filter: Option<&str>,
    maps: &DependencyMaps,
) -> BTreeSet<SmolStr> {
    recompose_cascade_with_options(
        layer,
        seed_glyphs,
        station_filter,
        maps,
        &RecomposeOptions::default(),
    )
}

/// Full-featured cascading recomposition with precomputed [`DependencyMaps`]
/// and optional `allowed_glyphs` / `preserve_glyphs` / `skip_self_glyphs` filters.
pub fn recompose_cascade_with_options(
    layer: &mut FontLayer,
    seed_glyphs: &[SmolStr],
    station_filter: Option<&str>,
    maps: &DependencyMaps,
    options: &RecomposeOptions<'_>,
) -> BTreeSet<SmolStr> {
    if seed_glyphs.is_empty() {
        return BTreeSet::new();
    }

    let comp_rev = &maps.comp_rev;
    let metrics_rev = &maps.metrics_rev;

    let mut mutated: BTreeSet<SmolStr> = BTreeSet::new();
    let mut queue: VecDeque<SmolStr> = VecDeque::new();
    let mut queued: HashSet<SmolStr> = HashSet::new();

    // First, if any seed itself is an automatic composite or carries its own
    // metrics keys (e.g. `=-20`, `=20`, `=o`), recompute it directly unless
    // skipped/preserved.
    for seed in seed_glyphs {
        let allow_self = options
            .allowed_glyphs
            .map_or(true, |set| set.contains(seed))
            && !options
                .preserve_glyphs
                .is_some_and(|set| set.contains(seed))
            && !options
                .skip_self_glyphs
                .is_some_and(|set| set.contains(seed));
        if allow_self {
            if !options.skip_composites
                && recompute_single_glyph_automatic_drawings(layer, seed, station_filter)
            {
                mutated.insert(seed.clone());
            }
            if recompute_single_glyph_metrics_keys(
                layer,
                seed,
                station_filter,
                options.preserve_glyphs,
            ) {
                mutated.insert(seed.clone());
            }
        }
        if queued.insert(seed.clone()) {
            queue.push_back(seed.clone());
        }
    }

    let max_iterations = layer.glyph_order().len().saturating_mul(8).max(64);
    let mut steps = 0usize;
    let mut propagated: HashSet<SmolStr> = HashSet::new();

    while let Some(source) = queue.pop_front() {
        queued.remove(&source);
        steps += 1;
        if steps > max_iterations {
            break;
        }

        let dep_allowed = |dep: &SmolStr| {
            !options.allowed_glyphs.is_some_and(|set| !set.contains(dep))
                && !options.preserve_glyphs.is_some_and(|set| set.contains(dep))
        };

        // 1. Component dependents of `source` (automatic, manual, or mixed-alignment).
        // CW-54: Always run BOTH automatic-drawing recomposition AND metrics-key
        // recomposition on every allowed component dependent, and pass-through
        // propagate once via `propagated` so `A -> A.manual -> B` cascades cleanly
        // without spinning on cyclic manual components.
        if !options.skip_composites {
            if let Some(comp_deps) = comp_rev.get(&source) {
                for dep in comp_deps.iter().filter(|d| dep_allowed(d)) {
                    let auto_changed =
                        recompute_single_glyph_automatic_drawings(layer, dep, station_filter);
                    let metrics_changed = recompute_single_glyph_metrics_keys(
                        layer,
                        dep,
                        station_filter,
                        options.preserve_glyphs,
                    );
                    if auto_changed || metrics_changed {
                        mutated.insert(dep.clone());
                        if queued.insert(dep.clone()) {
                            queue.push_back(dep.clone());
                        }
                    } else if propagated.insert(dep.clone()) && queued.insert(dep.clone()) {
                        queue.push_back(dep.clone());
                    }
                }
            }
        }

        // 2. Metrics-key dependents of `source`
        if let Some(metric_deps) = metrics_rev.get(&source) {
            for dep in metric_deps.iter().filter(|d| dep_allowed(d)) {
                if recompute_single_glyph_metrics_keys(
                    layer,
                    dep,
                    station_filter,
                    options.preserve_glyphs,
                ) {
                    mutated.insert(dep.clone());
                    if queued.insert(dep.clone()) {
                        queue.push_back(dep.clone());
                    }
                }
            }
        }
    }

    mutated
}

pub(crate) fn recompute_single_glyph_automatic_drawings(
    layer: &mut FontLayer,
    glyph_name: &str,
    station_filter: Option<&str>,
) -> bool {
    let updates: Vec<(usize, AutomaticLayout)> = {
        let Some(glyph_ref) = layer.get_glyph(glyph_name) else {
            return false;
        };
        let mut updates = Vec::new();
        for (idx, drawing) in glyph_ref.layers.iter().enumerate() {
            if let Some(sid) = station_filter {
                if drawing_station_id(drawing) != Some(sid) {
                    continue;
                }
            }
            if !is_automatic_aligned_drawing(drawing) {
                continue;
            }
            if let Some(layout) = compute_automatic_layout(layer, glyph_ref, drawing) {
                let dx = crate::metrics::drawing_offset(drawing);
                let mut needs_update =
                    (drawing.width as f64 - layout.derived_width).abs() > METRIC_EPSILON;
                if !needs_update {
                    for (s, p) in drawing.shapes.iter().zip(layout.placements.iter()) {
                        if let Shape::Component(c) = s {
                            if ((c.transform.translation.0 + dx) - p.tx).abs() > METRIC_EPSILON
                                || (c.transform.translation.1 - p.ty).abs() > METRIC_EPSILON
                            {
                                needs_update = true;
                                break;
                            }
                        }
                    }
                }
                if needs_update {
                    updates.push((idx, layout));
                }
            }
        }
        updates
    };

    if updates.is_empty() {
        return false;
    }

    if let Some(glyph_mut) = layer.get_glyph_mut(glyph_name) {
        for (idx, layout) in updates {
            if let Some(drawing) = glyph_mut.layers.get_mut(idx) {
                let dx = crate::metrics::drawing_offset(drawing);
                for (s, p) in drawing.shapes.iter_mut().zip(layout.placements.iter()) {
                    if let Shape::Component(c) = s {
                        let stored_tx = p.tx - dx;
                        c.transform.translation.0 = if stored_tx == 0.0 { 0.0 } else { stored_tx };
                        c.transform.translation.1 = p.ty;
                    }
                }
                drawing.width = round_metric(layout.derived_width);
            }
        }
    }

    true
}

fn recompute_single_glyph_metrics_keys(
    layer: &mut FontLayer,
    glyph_name: &str,
    station_filter: Option<&str>,
    preserve_glyphs: Option<&HashSet<SmolStr>>,
) -> bool {
    let target_updates: Vec<(usize, Option<(f64, Option<f64>)>, Option<(f64, Option<f64>)>)> = {
        let Some(glyph_ref) = layer.get_glyph(glyph_name) else {
            return false;
        };
        let mut target_updates = Vec::new();
        for (idx, drawing) in glyph_ref.layers.iter().enumerate() {
            if drawing.is_background || is_automatic_aligned_drawing(drawing) {
                continue;
            }
            let is_default_station =
                matches!(&drawing.master, babelfont::LayerType::DefaultForMaster(_));
            let is_brace_drawing =
                matches!(&drawing.master, babelfont::LayerType::AssociatedWithMaster(_))
                    && drawing
                        .location
                        .as_ref()
                        .is_some_and(|loc| loc.iter().next().is_some());
            if !is_default_station && !is_brace_drawing {
                continue;
            }
            let sid = drawing_station_id(drawing);
            if let Some(filter_sid) = station_filter {
                let matches_default_station = matches!(
                    &drawing.master,
                    babelfont::LayerType::DefaultForMaster(id) if id == filter_sid
                );
                if !matches_default_station {
                    continue;
                }
            }

            let target_lsb = resolve_metrics_key_value(
                layer,
                glyph_ref,
                drawing,
                sid,
                SidebearingSide::Left,
                preserve_glyphs,
            );
            let target_rsb = resolve_metrics_key_value(
                layer,
                glyph_ref,
                drawing,
                sid,
                SidebearingSide::Right,
                preserve_glyphs,
            );
            if target_lsb.is_some() || target_rsb.is_some() {
                target_updates.push((idx, target_lsb, target_rsb));
            }
        }
        target_updates
    };

    if target_updates.is_empty() {
        return false;
    }

    // CW-25 / CW-49: Clone the single target glyph only when updates exist while
    // reading component bounds directly from immutable `layer`.
    let Some(mut edited_glyph) = layer.get_glyph(glyph_name).cloned() else {
        return false;
    };
    let mut any_changed = false;
    let mut bg_shifts: Vec<(String, f64)> = Vec::new();
    for (idx, target_lsb, target_rsb) in target_updates {
        if let Some(drawing) = edited_glyph.layers.get_mut(idx) {
            if let Some((lsb, offset_y)) = target_lsb {
                if let Some(dx) = apply_direct_lsb_at_y_delta(layer, drawing, lsb, offset_y) {
                    any_changed = true;
                    if let Some(ref bg_id) = drawing.background_layer_id {
                        bg_shifts.push((bg_id.clone(), dx));
                    }
                }
            }
            if let Some((rsb, offset_y)) = target_rsb {
                if apply_direct_rsb_at_y(layer, drawing, rsb, offset_y) {
                    any_changed = true;
                }
            }
        }
    }
    if !any_changed {
        return false;
    }
    for (bg_id, dx) in bg_shifts {
        if let Some(bg_drawing) = edited_glyph
            .layers
            .iter_mut()
            .find(|l| l.id.as_deref() == Some(bg_id.as_str()))
        {
            crate::metrics::shift_drawing_offset(bg_drawing, dx);
        }
    }
    if let Some(glyph_mut) = layer.get_glyph_mut(glyph_name) {
        *glyph_mut = edited_glyph;
    }

    true
}

fn find_matching_ref_drawing<'a>(
    layer: &FontLayer,
    ref_glyph: &'a Glyph,
    drawing: &Layer,
    station_id: Option<&str>,
) -> Option<&'a Layer> {
    // For free/brace drawings with a custom location, match a drawing on
    // `ref_glyph` with the exact same location, else fall back to the first
    // station drawing (`font.masters[0]`, matching `targetGlyph.drawings[0]`).
    if let Some(ref loc) = drawing.location {
        if loc.iter().next().is_some() {
            return ref_glyph
                .layers
                .iter()
                .find(|d| !d.is_background && d.location.as_ref().is_some_and(|dl| dl == loc))
                .or_else(|| {
                    layer
                        .stations()
                        .first()
                        .and_then(|m| find_station_drawing(ref_glyph, &m.id))
                })
                .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background));
        }
    }
    station_id
        .and_then(|sid| find_station_drawing(ref_glyph, sid))
        .or_else(|| {
            layer
                .stations()
                .first()
                .and_then(|m| find_station_drawing(ref_glyph, &m.id))
        })
        .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background))
}

fn resolve_metrics_key_value(
    layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
    station_id: Option<&str>,
    side: SidebearingSide,
    preserve_glyphs: Option<&HashSet<SmolStr>>,
) -> Option<(f64, Option<f64>)> {
    let mut visited = HashSet::new();
    resolve_metrics_key_value_inner(
        layer,
        glyph,
        drawing,
        station_id,
        side,
        preserve_glyphs,
        &mut visited,
    )
}

fn resolve_metrics_key_value_inner(
    layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
    station_id: Option<&str>,
    side: SidebearingSide,
    preserve_glyphs: Option<&HashSet<SmolStr>>,
    visited: &mut HashSet<(SmolStr, String, SidebearingSide)>,
) -> Option<(f64, Option<f64>)> {
    let visit_key = (
        glyph.name.clone(),
        drawing.id.clone().unwrap_or_default(),
        side,
    );
    if !visited.insert(visit_key.clone()) {
        return None;
    }
    let result = (|| {
        let raw = effective_metrics_key(glyph, drawing, side)?;
        let parsed = parse_metrics_key_with_glyphs(&raw, |name| layer.get_glyph(name).is_some())
            .or_else(|| parse_metrics_key(&raw))?;
        match parsed {
            ParsedMetricsKey::Absolute(v) => Some((v, None)),
            // On non-automatic drawings, `=-20` / `==-20` / `=+20` is a constant sidebearing value.
            ParsedMetricsKey::RelativeOffset(v) => Some((v, None)),
            ParsedMetricsKey::GlyphRef {
                glyph_name,
                offset_y,
                op,
                opposite_side,
            } => {
                let (ref_glyph, ref_drawing) = match glyph_name.as_deref() {
                    Some(name) => {
                        let rg = layer.get_glyph(name)?;
                        let rd = find_matching_ref_drawing(layer, rg, drawing, station_id)?;
                        (rg, rd)
                    }
                    None => (glyph, drawing),
                };
                let read_side = match (side, opposite_side) {
                    (SidebearingSide::Left, false) | (SidebearingSide::Right, true) => {
                        SidebearingSide::Left
                    }
                    (SidebearingSide::Right, false) | (SidebearingSide::Left, true) => {
                        SidebearingSide::Right
                    }
                };
                let ref_preserved =
                    preserve_glyphs.is_some_and(|set| set.contains(ref_glyph.name.as_str()));
                let direct_sidebearing = || match read_side {
                    SidebearingSide::Left => drawing_lsb(layer, ref_drawing),
                    SidebearingSide::Right => drawing_rsb(layer, ref_drawing),
                };
                let base_val = if let Some(y) = offset_y {
                    let (min_x, max_x) = drawing_horizontal_slice_bounds(layer, ref_drawing, y)?;
                    match read_side {
                        SidebearingSide::Left => min_x,
                        SidebearingSide::Right => ref_drawing.width as f64 - max_x,
                    }
                } else if !ref_preserved
                    && !is_automatic_aligned_drawing(ref_drawing)
                    && effective_metrics_key(ref_glyph, ref_drawing, read_side).is_some()
                {
                    match resolve_metrics_key_value_inner(
                        layer,
                        ref_glyph,
                        ref_drawing,
                        drawing_station_id(ref_drawing),
                        read_side,
                        preserve_glyphs,
                        visited,
                    )? {
                        (v, None) => v,
                        (_, Some(_)) => direct_sidebearing(),
                    }
                } else {
                    direct_sidebearing()
                };
                let resolved = match op {
                    Some((metrics_op, operand)) => metrics_op.apply(base_val, operand)?,
                    None => base_val,
                };
                Some((round_metric(resolved) as f64, offset_y))
            }
        }
    })();
    visited.remove(&visit_key);
    result
}

/// Rebuild automatic ligatures affected by a kerning pair edit `(first_key, second_key)`.
pub fn recompose_for_kerning_pair(
    layer: &mut FontLayer,
    first_key: &str,
    second_key: &str,
    station_filter: Option<&str>,
) -> BTreeSet<SmolStr> {
    let maps = build_dependency_maps(layer);
    recompose_for_kerning_pair_with_maps(layer, first_key, second_key, station_filter, &maps)
}

/// Same as [`recompose_for_kerning_pair`], but uses precomputed [`DependencyMaps`]
/// to restrict candidate composites via `maps.comp_rev` and cascade via
/// `recompose_cascade_with_maps` (CW-19).
pub fn recompose_for_kerning_pair_with_maps(
    layer: &mut FontLayer,
    first_key: &str,
    second_key: &str,
    station_filter: Option<&str>,
    maps: &DependencyMaps,
) -> BTreeSet<SmolStr> {
    let first_glyphs: HashSet<SmolStr> =
        expand_kerning_operand(layer, KerningSide::First, first_key)
            .into_iter()
            .collect();
    let second_glyphs: HashSet<SmolStr> =
        expand_kerning_operand(layer, KerningSide::Second, second_key)
            .into_iter()
            .collect();
    if first_glyphs.is_empty() || second_glyphs.is_empty() {
        return BTreeSet::new();
    }

    let mut candidates: BTreeSet<SmolStr> = BTreeSet::new();
    for fg in &first_glyphs {
        if let Some(deps) = maps.comp_rev.get(fg) {
            for dep in deps {
                candidates.insert(dep.clone());
            }
        }
    }

    let mut seeds = Vec::new();
    for gname in candidates {
        if let Some(glyph) = layer.get_glyph(&gname) {
            let matches = glyph.layers.iter().any(|d| {
                if !is_automatic_aligned_drawing(d) {
                    return false;
                }
                if let Some(sid) = station_filter {
                    if drawing_station_id(d) != Some(sid) {
                        return false;
                    }
                }
                let Some(layout) = compute_automatic_layout(layer, glyph, d) else {
                    return false;
                };
                let unattached_refs: Vec<&SmolStr> = d
                    .shapes
                    .iter()
                    .zip(layout.placements.iter())
                    .filter_map(|(s, p)| match s {
                        Shape::Component(c) if !p.has_attachment => Some(&c.reference),
                        _ => None,
                    })
                    .collect();
                unattached_refs.windows(2).any(|pair| {
                    first_glyphs.contains(pair[0]) && second_glyphs.contains(pair[1])
                })
            });
            if matches {
                seeds.push(gname);
            }
        }
    }

    recompose_cascade_with_maps(layer, &seeds, station_filter, maps)
}

/// Rebuild automatic ligatures affected by kerning group membership changes for `glyph_names`.
pub fn recompose_for_kerning_group_membership(
    layer: &mut FontLayer,
    glyph_names: &[SmolStr],
) -> BTreeSet<SmolStr> {
    let maps = build_dependency_maps(layer);
    recompose_for_kerning_group_membership_with_maps(layer, glyph_names, &maps)
}

/// Same as [`recompose_for_kerning_group_membership`], but uses precomputed
/// [`DependencyMaps`] (CW-19).
pub fn recompose_for_kerning_group_membership_with_maps(
    layer: &mut FontLayer,
    glyph_names: &[SmolStr],
    maps: &DependencyMaps,
) -> BTreeSet<SmolStr> {
    let target_set: HashSet<&str> = glyph_names.iter().map(SmolStr::as_str).collect();
    let mut candidates: BTreeSet<SmolStr> = BTreeSet::new();
    for name in glyph_names {
        if let Some(deps) = maps.comp_rev.get(name) {
            for dep in deps {
                candidates.insert(dep.clone());
            }
        }
    }
    let mut seeds = Vec::new();
    for gname in candidates {
        if let Some(glyph) = layer.get_glyph(&gname) {
            let matches = glyph.layers.iter().any(|d| {
                is_automatic_aligned_drawing(d)
                    && d.shapes.iter().any(|s| match s {
                        Shape::Component(c) => target_set.contains(c.reference.as_str()),
                        _ => false,
                    })
            });
            if matches {
                seeds.push(gname);
            }
        }
    }
    recompose_cascade_with_maps(layer, &seeds, None, maps)
}

/// Result of `Font.preflightManualComponentConversion()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManualConversionPreflight {
    pub convertible_glyph_names: Vec<String>,
    pub composite_glyph_count: usize,
}

/// Find manual composite glyphs whose stored component translations and widths
/// already match automatic composition placement.
pub fn preflight_manual_component_conversion(layer: &FontLayer) -> ManualConversionPreflight {
    let mut convertible = Vec::new();
    let mut composite_count = 0usize;

    for gname in layer.glyph_order() {
        let Some(glyph) = layer.get_glyph(&gname) else {
            continue;
        };
        let fg: Vec<&Layer> = glyph.layers.iter().filter(|d| !d.is_background).collect();
        let is_composite = !fg.is_empty()
            && fg.iter().all(|d| {
                !d.shapes.is_empty() && d.shapes.iter().all(|s| matches!(s, Shape::Component(_)))
            });
        if !is_composite {
            continue;
        }
        composite_count += 1;

        let already_auto = fg.iter().all(|d| is_automatic_aligned_drawing(d));
        if already_auto {
            continue;
        }

        let all_match = fg.iter().all(|d| {
            // Single standalone component must not be a Mark for manual-to-auto conversion
            if d.shapes.len() == 1 {
                if let Some(Shape::Component(c)) = d.shapes.first() {
                    if layer
                        .get_glyph(&c.reference)
                        .is_none_or(|rg| rg.category == GlyphCategory::Mark)
                    {
                        return false;
                    }
                }
            }
            let Some(layout) = compute_automatic_layout(layer, glyph, d) else {
                return false;
            };
            if (d.width as f64 - layout.derived_width).abs() > METRIC_EPSILON {
                return false;
            }
            let dx = crate::metrics::drawing_offset(d);
            d.shapes
                .iter()
                .zip(layout.placements.iter())
                .all(|(s, p)| match s {
                    Shape::Component(c) => {
                        ((c.transform.translation.0 + dx) - p.tx).abs() <= METRIC_EPSILON
                            && (c.transform.translation.1 - p.ty).abs() <= METRIC_EPSILON
                    }
                    _ => false,
                })
        });

        if all_match {
            convertible.push(gname.to_string());
        }
    }

    ManualConversionPreflight {
        convertible_glyph_names: convertible,
        composite_glyph_count: composite_count,
    }
}

/// Convert all matching manual composites to explicit automatic alignment (`alignment = 1`).
pub fn convert_matching_manual_components_to_automatic(
    layer: &mut FontLayer,
) -> ManualConversionPreflight {
    let preflight = preflight_manual_component_conversion(layer);
    for gname in &preflight.convertible_glyph_names {
        if let Some(glyph) = layer.get_glyph_mut(gname) {
            for d in &mut glyph.layers {
                if d.is_background {
                    continue;
                }
                for s in &mut d.shapes {
                    if let Shape::Component(c) = s {
                        set_component_automatic(c, true);
                    }
                }
            }
        }
    }
    preflight
}

/// Detailed metrics-key resolution result matching the browser/Python API shape.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricsKeyResolution {
    pub input: String,
    pub value: Option<f64>,
    pub error: Option<String>,
    pub referenced_glyph_names: Vec<String>,
    pub is_local: bool,
}

/// Resolve the effective metrics key for `(glyph, drawing, side)` with full
/// diagnostic details (error messages, referenced glyph names, local flag,
/// automatic-derived sidebearing elision, and cycle detection).
pub fn resolve_metrics_key_detailed(
    layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
    side: SidebearingSide,
) -> MetricsKeyResolution {
    let mut visited = HashSet::new();
    resolve_metrics_key_detailed_inner(layer, glyph, drawing, side, &mut visited)
}

fn resolve_metrics_key_detailed_inner(
    layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
    side: SidebearingSide,
    visited: &mut HashSet<(SmolStr, String, SidebearingSide)>,
) -> MetricsKeyResolution {
    let is_local = crate::metrics::has_local_metrics_key(drawing, side);
    let direct_sb = |d: &Layer, s: SidebearingSide| -> f64 {
        match s {
            SidebearingSide::Left => drawing_lsb(layer, d),
            SidebearingSide::Right => drawing_rsb(layer, d),
        }
    };
    let Some(input) = effective_metrics_key(glyph, drawing, side) else {
        return MetricsKeyResolution {
            input: String::new(),
            value: Some(direct_sb(drawing, side)),
            error: None,
            referenced_glyph_names: Vec::new(),
            is_local: false,
        };
    };

    let visit_key = (
        glyph.name.clone(),
        drawing.id.clone().unwrap_or_default(),
        side,
    );
    if !visited.insert(visit_key.clone()) {
        return MetricsKeyResolution {
            input,
            value: None,
            error: Some("Metrics key cycle detected".to_string()),
            referenced_glyph_names: Vec::new(),
            is_local,
        };
    }

    let res = (|| {
        let parsed = match parse_metrics_key_with_glyphs(&input, |name| {
            layer.get_glyph(name).is_some()
        })
        .or_else(|| parse_metrics_key(&input))
        {
            Some(p) => p,
            None => {
                return MetricsKeyResolution {
                    input: input.clone(),
                    value: None,
                    error: Some(format!("Invalid metrics key: {input}")),
                    referenced_glyph_names: Vec::new(),
                    is_local,
                };
            }
        };

        let referenced_glyph_names = match &parsed {
            ParsedMetricsKey::GlyphRef {
                glyph_name: Some(name),
                ..
            } => vec![name.clone()],
            _ => Vec::new(),
        };

        let is_auto = is_automatic_aligned_drawing(drawing);
        let is_override_key = matches!(parsed, ParsedMetricsKey::RelativeOffset(_));
        let automatic_derived_sb = if is_auto && !is_override_key {
            compute_automatic_layout(layer, glyph, drawing).map(|layout| {
                match layout.base_bounds {
                    Some(bounds) => match side {
                        SidebearingSide::Left => round_metric(bounds[0]) as f64,
                        SidebearingSide::Right => {
                            round_metric(layout.base_advance_width - bounds[2]) as f64
                        }
                    },
                    None => match side {
                        SidebearingSide::Left => 0.0,
                        SidebearingSide::Right => round_metric(layout.base_advance_width) as f64,
                    },
                }
            })
        } else {
            None
        };

        let make_resolved_or_auto = |resolved_value: f64| -> MetricsKeyResolution {
            if automatic_derived_sb == Some(resolved_value) {
                MetricsKeyResolution {
                    input: String::new(),
                    value: Some(resolved_value),
                    error: None,
                    referenced_glyph_names: referenced_glyph_names.clone(),
                    is_local: false,
                }
            } else {
                MetricsKeyResolution {
                    input: input.clone(),
                    value: Some(resolved_value),
                    error: None,
                    referenced_glyph_names: referenced_glyph_names.clone(),
                    is_local,
                }
            }
        };

        match parsed {
            ParsedMetricsKey::Absolute(v) => make_resolved_or_auto(round_metric(v) as f64),
            ParsedMetricsKey::RelativeOffset(delta) => {
                if !is_auto {
                    return MetricsKeyResolution {
                        input: input.clone(),
                        value: Some(round_metric(delta) as f64),
                        error: None,
                        referenced_glyph_names: Vec::new(),
                        is_local,
                    };
                }
                let base_sb = compute_automatic_layout(layer, glyph, drawing)
                    .map(|layout| match layout.base_bounds {
                        Some(bounds) => match side {
                            SidebearingSide::Left => round_metric(bounds[0]) as f64,
                            SidebearingSide::Right => {
                                round_metric(layout.base_advance_width - bounds[2]) as f64
                            }
                        },
                        None => match side {
                            SidebearingSide::Left => 0.0,
                            SidebearingSide::Right => {
                                round_metric(layout.base_advance_width) as f64
                            }
                        },
                    })
                    .unwrap_or_else(|| {
                        let first_comp_ref = drawing.shapes.iter().find_map(|s| match s {
                            Shape::Component(c) => Some(c.reference.as_str()),
                            _ => None,
                        });
                        if let Some(ref_name) = first_comp_ref {
                            if let Some(rg) = layer.get_glyph(ref_name) {
                                if let Some(rd) = find_matching_ref_drawing(
                                    layer,
                                    rg,
                                    drawing,
                                    drawing_station_id(drawing),
                                )
                                .or_else(|| rg.layers.first())
                                {
                                    let nested = resolve_metrics_key_detailed_inner(
                                        layer, rg, rd, side, visited,
                                    );
                                    if nested.error.is_none() {
                                        if let Some(v) = nested.value {
                                            return v;
                                        }
                                    }
                                    return direct_sb(rd, side);
                                }
                            }
                        }
                        direct_sb(drawing, side)
                    });
                MetricsKeyResolution {
                    input: input.clone(),
                    value: Some(round_metric(base_sb + delta) as f64),
                    error: None,
                    referenced_glyph_names: Vec::new(),
                    is_local,
                }
            }
            ParsedMetricsKey::GlyphRef {
                glyph_name,
                offset_y,
                op,
                opposite_side,
            } => {
                let (ref_glyph, ref_drawing) = match glyph_name.as_deref() {
                    Some(name) => {
                        let Some(rg) = layer.get_glyph(name) else {
                            return MetricsKeyResolution {
                                input: input.clone(),
                                value: None,
                                error: Some(format!("Unknown glyph reference: {name}")),
                                referenced_glyph_names,
                                is_local,
                            };
                        };
                        let Some(rd) = find_matching_ref_drawing(
                            layer,
                            rg,
                            drawing,
                            drawing_station_id(drawing),
                        )
                        .or_else(|| rg.layers.first())
                        else {
                            return MetricsKeyResolution {
                                input: input.clone(),
                                value: None,
                                error: Some(format!("Could not resolve glyph {name}")),
                                referenced_glyph_names,
                                is_local,
                            };
                        };
                        (rg, rd)
                    }
                    None => (glyph, drawing),
                };

                let target_side = match (side, opposite_side) {
                    (SidebearingSide::Left, false) | (SidebearingSide::Right, true) => {
                        SidebearingSide::Left
                    }
                    (SidebearingSide::Right, false) | (SidebearingSide::Left, true) => {
                        SidebearingSide::Right
                    }
                };

                let base_value = if let Some(y) = offset_y {
                    let Some((min_x, max_x)) =
                        drawing_horizontal_slice_bounds(layer, ref_drawing, y)
                    else {
                        return MetricsKeyResolution {
                            input: input.clone(),
                            value: None,
                            error: Some(format!("Could not measure sidebearings at height {y}")),
                            referenced_glyph_names,
                            is_local,
                        };
                    };
                    match target_side {
                        SidebearingSide::Left => min_x,
                        SidebearingSide::Right => ref_drawing.width as f64 - max_x,
                    }
                } else if !is_automatic_aligned_drawing(ref_drawing)
                    && effective_metrics_key(ref_glyph, ref_drawing, target_side).is_some()
                {
                    let nested = resolve_metrics_key_detailed_inner(
                        layer,
                        ref_glyph,
                        ref_drawing,
                        target_side,
                        visited,
                    );
                    match (nested.error, nested.value) {
                        (None, Some(v)) => v,
                        (err, _) => {
                            return MetricsKeyResolution {
                                input: input.clone(),
                                value: None,
                                error: err,
                                referenced_glyph_names,
                                is_local,
                            };
                        }
                    }
                } else {
                    direct_sb(ref_drawing, target_side)
                };

                let resolved = match op {
                    Some((metrics_op, operand)) => match metrics_op.apply(base_value, operand) {
                        Some(v) if v.is_finite() => v,
                        _ => {
                            return MetricsKeyResolution {
                                input: input.clone(),
                                value: None,
                                error: Some("Invalid metrics-key calculation".to_string()),
                                referenced_glyph_names,
                                is_local,
                            };
                        }
                    },
                    None => base_value,
                };
                make_resolved_or_auto(round_metric(resolved) as f64)
            }
        }
    })();

    visited.remove(&visit_key);
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use babelfont::{Anchor, Component, Font, Glyph, GlyphCategory, Layer, LayerType, Master, Shape};
    use std::sync::Arc;

    #[test]
    fn cw22_recompose_for_kerning_pair_ignores_intervening_marks() {
        let mut font = Font::new();
        let mut m = Master::new("Regular", "m1", Default::default());
        m.kerning.insert((SmolStr::new("A"), SmolStr::new("V")), -80);
        font.masters.push(m);

        let mut g_a = Glyph::new("A");
        g_a.category = GlyphCategory::Base;
        let mut la = Layer::new(600.0);
        la.id = Some("la".to_string());
        la.master = LayerType::DefaultForMaster("m1".to_string());
        let a_top = Anchor {
            x: 300.0,
            y: 700.0,
            name: "top".to_string(),
            ..Default::default()
        };
        la.anchors.push(a_top);
        g_a.layers.push(la);

        let mut g_mark = Glyph::new("acutecomb");
        g_mark.category = GlyphCategory::Mark;
        let mut lm = Layer::new(0.0);
        lm.id = Some("lm".to_string());
        lm.master = LayerType::DefaultForMaster("m1".to_string());
        let m_top = Anchor {
            x: 0.0,
            y: 700.0,
            name: "_top".to_string(),
            ..Default::default()
        };
        lm.anchors.push(m_top);
        g_mark.layers.push(lm);

        let mut g_v = Glyph::new("V");
        g_v.category = GlyphCategory::Base;
        let mut lv = Layer::new(600.0);
        lv.id = Some("lv".to_string());
        lv.master = LayerType::DefaultForMaster("m1".to_string());
        g_v.layers.push(lv);

        // Ligature with components [A, acutecomb, V] — intervening mark between A and V
        let mut g_lig = Glyph::new("A_acute_V");
        g_lig.category = GlyphCategory::Ligature;
        let mut llig = Layer::new(1200.0);
        llig.id = Some("llig".to_string());
        llig.master = LayerType::DefaultForMaster("m1".to_string());
        for r in ["A", "acutecomb", "V"] {
            let mut c = Component {
                reference: r.into(),
                ..Default::default()
            };
            set_component_automatic(&mut c, true);
            llig.shapes.push(Shape::Component(c));
        }
        g_lig.layers.push(llig);

        font.glyphs.push(g_a);
        font.glyphs.push(g_mark);
        font.glyphs.push(g_v);
        font.glyphs.push(g_lig);

        let mut layer = FontLayer::from_base(Arc::new(font));
        let recomposed = recompose_for_kerning_pair(&mut layer, "A", "V", Some("m1"));
        assert!(
            recomposed.contains("A_acute_V"),
            "ligature with intervening mark between A and V must be recomposed when (A, V) kerning changes"
        );
    }

    #[test]
    fn cw23_self_mirror_and_opposite_side_metrics_keys_resolve_recursively_with_cycle_guard() {
        use crate::metrics::{
            drawing_lsb, drawing_rsb, GLYPH_METRIC_LEFT_KEY, GLYPH_METRIC_RIGHT_KEY,
        };
        use babelfont::{Node, NodeType, Path};

        let make_rect = |name: &str, x0: f64, x1: f64, width: f32| -> Glyph {
            let mut g = Glyph::new(name);
            let mut l = Layer::new(width);
            l.id = Some("m1".to_string());
            l.master = LayerType::DefaultForMaster("m1".to_string());
            l.shapes.push(Shape::Path(Path {
                nodes: vec![
                    Node { x: x0, y: 0.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: x1, y: 0.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: x1, y: 500.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: x0, y: 500.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                ],
                closed: true,
                ..Default::default()
            }));
            g.layers.push(l);
            g
        };

        let mut font = Font::new();
        font.masters.push(Master::new("Regular", "m1", Default::default()));

        // H has LSB=80, RSB=40 (width=420, rect 80..380)
        font.glyphs.push(make_rect("H", 80.0, 380.0, 420.0));

        // A has metric_left = "=H" and metric_right = "=|" (self-mirror of its own left key -> 80)
        let mut g_a = make_rect("A", 10.0, 310.0, 400.0);
        g_a.format_specific.insert(GLYPH_METRIC_LEFT_KEY.to_string(), serde_json::json!("=H"));
        g_a.format_specific.insert(GLYPH_METRIC_RIGHT_KEY.to_string(), serde_json::json!("=|"));
        font.glyphs.push(g_a);

        // Cycle glyph: metric_left = "=|", metric_right = "=|" (must not infinite-loop)
        let mut g_cyc = make_rect("Cycle", 30.0, 230.0, 300.0);
        g_cyc.format_specific.insert(GLYPH_METRIC_LEFT_KEY.to_string(), serde_json::json!("=|"));
        g_cyc.format_specific.insert(GLYPH_METRIC_RIGHT_KEY.to_string(), serde_json::json!("=|"));
        font.glyphs.push(g_cyc);

        let mut layer = FontLayer::from_base(Arc::new(font));
        recompose_cascade(&mut layer, &[SmolStr::new("H")], Some("m1"));

        let a_layer = &layer.get_glyph("A").unwrap().layers[0];
        assert_eq!(drawing_lsb(&layer, a_layer), 80.0);
        assert_eq!(
            drawing_rsb(&layer, a_layer),
            80.0,
            "CW-23: self-mirror `=|` must recursively resolve `=H` (80) in a single pass"
        );

        // Cycle glyph must terminate cleanly without stack overflow.
        let _ = recompose_cascade(&mut layer, &[SmolStr::new("Cycle")], Some("m1"));
    }

    #[test]
    fn cw13_component_cycles_end_recomposition_bounds_and_decomposition() {
        for (names, automatic) in [(&["A"][..], true), (&["A", "B"], true), (&["A", "B"], false)] {
            let mut font = Font::new();
            font.masters.push(Master::new("Regular", "m1", Default::default()));
            for (index, name) in names.iter().enumerate() {
                let mut glyph = Glyph::new(name);
                let mut drawing = Layer::new(400.0);
                drawing.id = Some("m1".to_string());
                drawing.master = LayerType::DefaultForMaster("m1".to_string());
                let mut component = Component {
                    reference: names[(index + 1) % names.len()].into(),
                    ..Default::default()
                };
                set_component_automatic(&mut component, automatic);
                drawing.shapes.push(Shape::Component(component));
                glyph.layers.push(drawing);
                font.glyphs.push(glyph);
            }
            let mut layer = FontLayer::from_base(Arc::new(font));
            recompose_cascade(&mut layer, &[SmolStr::new("A")], Some("m1"));
            let drawing = layer.get_glyph("A").unwrap().layers[0].clone();
            crate::metrics::drawing_bounds(&layer, &drawing);
            crate::metrics::to_compile_drawing_in_layer(
                &layer,
                layer.get_glyph("A").unwrap(),
                &drawing,
                automatic,
            );
        }
    }

    #[test]
    fn cw29_metrics_key_referencing_automatic_composite_reads_direct_sidebearing() {
        use babelfont::{Font, Glyph, Layer, LayerType, Master, Node, NodeType, Path, Shape};
        use std::sync::Arc;

        let mut font = Font::new();
        font.masters
            .push(Master::new("Regular", "m1", Default::default()));

        // Base `A`: LSB=60, width=400 (rect 60..340)
        let mut g_base = Glyph::new("A");
        let mut d_base = Layer::new(400.0);
        d_base.id = Some("m1".to_string());
        d_base.master = LayerType::DefaultForMaster("m1".to_string());
        d_base.shapes.push(Shape::Path(Path {
            nodes: vec![
                Node { x: 60.0, y: 0.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                Node { x: 340.0, y: 0.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                Node { x: 340.0, y: 500.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                Node { x: 60.0, y: 500.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
            ],
            closed: true,
            ..Default::default()
        }));
        g_base.layers.push(d_base);
        font.glyphs.push(g_base);

        // Automatic composite `A.comp` with relative offset `=+20` (so actual LSB is 60+20 = 80, not 20!)
        let mut g_comp = Glyph::new("A.comp");
        g_comp.format_specific.insert(
            crate::metrics::GLYPH_METRIC_LEFT_KEY.to_string(),
            serde_json::json!("=+20"),
        );
        let mut d_comp = Layer::new(420.0);
        d_comp.id = Some("m1".to_string());
        d_comp.master = LayerType::DefaultForMaster("m1".to_string());
        let mut comp = Component {
            reference: SmolStr::new("A"),
            ..Default::default()
        };
        set_component_automatic(&mut comp, true);
        comp.transform.translation = (20.0, 0.0);
        d_comp.shapes.push(Shape::Component(comp));
        g_comp.layers.push(d_comp);
        font.glyphs.push(g_comp);

        // Dependent `B` has `metric_left = "=A.comp"` — must read A.comp's direct LSB (80), NOT 20!
        let mut g_dep = Glyph::new("B");
        g_dep.format_specific.insert(
            crate::metrics::GLYPH_METRIC_LEFT_KEY.to_string(),
            serde_json::json!("=A.comp"),
        );
        let mut d_dep = Layer::new(400.0);
        d_dep.id = Some("m1".to_string());
        d_dep.master = LayerType::DefaultForMaster("m1".to_string());
        d_dep.shapes.push(Shape::Path(Path {
            nodes: vec![
                Node { x: 10.0, y: 0.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                Node { x: 210.0, y: 0.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                Node { x: 210.0, y: 500.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                Node { x: 10.0, y: 500.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
            ],
            closed: true,
            ..Default::default()
        }));
        g_dep.layers.push(d_dep);
        font.glyphs.push(g_dep);

        let mut layer = FontLayer::from_base(Arc::new(font));
        recompose_cascade(&mut layer, &[SmolStr::new("A")], Some("m1"));
        let comp_lsb = drawing_lsb(&layer, &layer.get_glyph("A.comp").unwrap().layers[0]);
        let b_lsb = drawing_lsb(&layer, &layer.get_glyph("B").unwrap().layers[0]);
        assert_eq!(
            b_lsb, comp_lsb,
            "CW-29: =A.comp must read automatic composite's direct LSB ({comp_lsb}), not recurse into its =+20 relative offset (20)"
        );
        assert_ne!(b_lsb, 20.0);
    }

    #[test]
    fn cw54_manual_component_passthrough_and_mixed_alignment_cascade() {
        use babelfont::{Node, NodeType, Path};
        let mut font = babelfont::Font::new();
        let mut m1 = babelfont::Master::new("Regular", "m1", babelfont::DesignLocation::new());
        m1.id = "m1".to_string();
        let mut m2 = babelfont::Master::new("Bold", "m2", babelfont::DesignLocation::new());
        m2.id = "m2".to_string();
        font.masters.push(m1);
        font.masters.push(m2);

        let rect_layer = |id: &str, x0: f64, x1: f64, width: f32| {
            let mut l = Layer::new(width);
            l.id = Some(id.to_string());
            l.master = LayerType::DefaultForMaster(id.to_string());
            l.shapes.push(Shape::Path(Path {
                nodes: vec![
                    Node { x: x0, y: 0.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: x1, y: 0.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: x1, y: 500.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                    Node { x: x0, y: 500.0, nodetype: NodeType::Line, smooth: false, ..Default::default() },
                ],
                closed: true,
                ..Default::default()
            }));
            l
        };

        // Base glyph A: LSB = 120 in m1, LSB = 80 in m2.
        let mut g_a = babelfont::Glyph::new("A");
        g_a.layers.push(rect_layer("m1", 120.0, 320.0, 440.0));
        g_a.layers.push(rect_layer("m2", 80.0, 280.0, 360.0));
        font.glyphs.push(g_a);

        // Manual composite A.manual referencing A (no metrics keys of its own, NOT auto-aligned).
        let mut g_manual = babelfont::Glyph::new("A.manual");
        let mut d_man_m1 = Layer::new(440.0);
        d_man_m1.id = Some("m1".to_string());
        d_man_m1.master = LayerType::DefaultForMaster("m1".to_string());
        d_man_m1.shapes.push(Shape::Component(babelfont::Component {
            reference: SmolStr::new("A"),
            transform: Default::default(),
            location: Default::default(),
            id: None,
            format_specific: Default::default(),
        }));
        g_manual.layers.push(d_man_m1);
        font.glyphs.push(g_manual);

        // Glyph B with metric_left = "=A.manual" (starts with LSB = 10; should cascade to 120 via A -> A.manual -> B).
        let mut g_b = babelfont::Glyph::new("B");
        g_b.format_specific
            .insert("metric_left".to_string(), serde_json::json!("=A.manual"));
        g_b.layers.push(rect_layer("m1", 10.0, 210.0, 400.0));
        font.glyphs.push(g_b);

        // Mixed-alignment composite C: m1 is auto-aligned, m2 is manual with metric_left = "=A".
        let mut g_c = babelfont::Glyph::new("C");
        g_c.format_specific.insert(
            crate::metrics::GLYPH_METRIC_LEFT_KEY.to_string(),
            serde_json::json!("=A"),
        );
        let mut d_c_m1 = Layer::new(200.0);
        d_c_m1.id = Some("m1".to_string());
        d_c_m1.master = LayerType::DefaultForMaster("m1".to_string());
        let mut auto_comp = Component {
            reference: SmolStr::new("A"),
            ..Default::default()
        };
        set_component_automatic(&mut auto_comp, true);
        d_c_m1.shapes.push(Shape::Component(auto_comp));
        let mut d_c_m2 = Layer::new(360.0);
        d_c_m2.id = Some("m2".to_string());
        d_c_m2.master = LayerType::DefaultForMaster("m2".to_string());
        let mut tf = babelfont::DecomposedAffine::default();
        tf.translation = (15.0, 0.0);
        d_c_m2.shapes.push(Shape::Component(babelfont::Component {
            reference: SmolStr::new("A"),
            transform: tf,
            location: Default::default(),
            id: None,
            format_specific: Default::default(),
        }));
        g_c.layers.push(d_c_m1);
        g_c.layers.push(d_c_m2);
        font.glyphs.push(g_c);

        let mut layer = FontLayer::from_base(Arc::new(font));
        recompose_cascade(&mut layer, &[SmolStr::new("A")], None);

        // Pass-through: A -> A.manual -> B updated B's LSB from 10 to 120.
        let b_lsb = drawing_lsb(&layer, &layer.get_glyph("B").unwrap().layers[0]);
        assert_eq!(b_lsb, 120.0, "CW-54: B must cascade through manual composite A.manual");

        // Mixed-alignment C: m1 auto-aligned width updated to 440 AND m2 manual LSB updated to 80!
        let c_glyph = layer.get_glyph("C").unwrap();
        assert_eq!(c_glyph.layers[0].width, 440.0, "CW-54: C/m1 auto-aligned width must update");
        let c_m2_lsb = drawing_lsb(&layer, &c_glyph.layers[1]);
        assert_eq!(c_m2_lsb, 80.0, "CW-54: C/m2 manual drawing must still apply metric_left =A");
    }

    #[test]
    fn cw129_zero_width_first_base_preserves_kerning_for_second_base() {
        let mut font = babelfont::Font::new();
        font.upm = 1000;
        let mut m1 = babelfont::Master::new("Regular", "m1", babelfont::DesignLocation::new());
        m1.id = "m1".to_string();
        m1.kerning
            .insert((SmolStr::new("zw"), SmolStr::new("A")), -40);
        font.masters.push(m1);

        // Zero-width first base `zw` + 500-width second base `A`.
        let mut g_zw = Glyph::new("zw");
        let mut l_zw = Layer::new(0.0);
        l_zw.id = Some("m1".into());
        l_zw.master = LayerType::DefaultForMaster("m1".into());
        g_zw.layers.push(l_zw);
        font.glyphs.push(g_zw);

        let mut g_a = Glyph::new("A");
        let mut l_a = Layer::new(500.0);
        l_a.id = Some("m1".into());
        l_a.master = LayerType::DefaultForMaster("m1".into());
        g_a.layers.push(l_a);
        font.glyphs.push(g_a);

        // Automatic composite `zw_A` = [zw, A] where A initially had stale translation x=999.
        let mut g_comp = Glyph::new("zw_A");
        let mut l_comp = Layer::new(500.0);
        l_comp.id = Some("m1".into());
        l_comp.master = LayerType::DefaultForMaster("m1".into());
        let mut c1 = babelfont::Component {
            reference: SmolStr::new("zw"),
            ..Default::default()
        };
        set_component_automatic(&mut c1, true);
        let mut c2 = babelfont::Component {
            reference: SmolStr::new("A"),
            ..Default::default()
        };
        c2.transform.translation = (999.0, 0.0);
        set_component_automatic(&mut c2, true);
        l_comp.shapes.push(Shape::Component(c1));
        l_comp.shapes.push(Shape::Component(c2));
        g_comp.layers.push(l_comp);
        font.glyphs.push(g_comp);

        let mut layer = FontLayer::from_base(Arc::new(font));
        recompose_cascade(&mut layer, &[SmolStr::new("zw")], None);

        let comp = layer.get_glyph("zw_A").unwrap();
        let l = &comp.layers[0];
        let Shape::Component(c2_out) = &l.shapes[1] else {
            panic!("expected component");
        };
        assert_eq!(
            c2_out.transform.translation.0, -40.0,
            "CW-129: second base after zero-width first base must apply kerning (-40), not sticky_first_base_x (999)"
        );
        assert_eq!(l.width, 500.0);
    }
}
