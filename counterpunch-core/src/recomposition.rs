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
    apply_direct_lsb_at_y_delta, apply_direct_rsb_at_y, drawing_horizontal_slice_bounds,
    drawing_lsb, drawing_rsb, drawing_station_id, effective_metrics_key, find_station_drawing,
    parse_metrics_key, parse_metrics_key_with_glyphs, round_metric, translate_drawing_contents_x,
    ParsedMetricsKey, SidebearingSide, COMPONENT_ALIGNMENT_KEY,
};
use babelfont::{Component, Glyph, GlyphCategory, Layer, Shape};
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};

const METRIC_EPSILON: f64 = 1e-3;

/// Returns `true` when `component` explicitly carries `com.schriftgestalt.Glyphs.alignment == 1`.
pub fn is_component_automatic(component: &Component) -> bool {
    component
        .format_specific
        .get(COMPONENT_ALIGNMENT_KEY)
        .and_then(|v| v.as_i64())
        == Some(1)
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
#[derive(Debug, Clone, Copy)]
pub struct ComponentPlacement {
    pub tx: f64,
    pub ty: f64,
    pub attached: bool,
}

/// Result of computing automatic component placement for a drawing.
#[derive(Debug, Clone)]
pub struct AutomaticLayout {
    pub placements: Vec<ComponentPlacement>,
    pub derived_width: f64,
}

/// Collect effective anchors of a drawing (its own anchors plus anchors inherited
/// from its components, transformed into this drawing's coordinate space).
pub fn effective_anchors(
    layer: &FontLayer,
    drawing: &Layer,
    station_id: Option<&str>,
) -> HashMap<String, (f64, f64)> {
    let mut visited = HashSet::new();
    collect_effective_anchors(layer, drawing, station_id, &mut visited)
}

fn collect_effective_anchors(
    layer: &FontLayer,
    drawing: &Layer,
    station_id: Option<&str>,
    visited: &mut HashSet<String>,
) -> HashMap<String, (f64, f64)> {
    let mut anchors: HashMap<String, (f64, f64)> = HashMap::new();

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
                    let sub = collect_effective_anchors(layer, rd, station_id, visited);
                    let affine = comp.transform.as_affine();
                    for (name, (ax, ay)) in sub {
                        if !name.starts_with('_') {
                            let pt = affine * kurbo::Point::new(ax, ay);
                            anchors.insert(name, (pt.x, pt.y));
                        }
                    }
                }
            }
            visited.remove(comp.reference.as_str());
        }
    }

    for anc in &drawing.anchors {
        if !anc.name.is_empty() {
            anchors.insert(anc.name.clone(), (anc.x, anc.y));
        }
    }

    anchors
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

    // Single standalone component must not be a Mark
    if components.len() == 1 {
        let ref_glyph = layer.get_glyph(&components[0].reference)?;
        if ref_glyph.category == GlyphCategory::Mark {
            return None;
        }
    }

    let mut placements = Vec::with_capacity(components.len());
    let mut accumulated_anchors: HashMap<String, (f64, f64)> = HashMap::new();
    let mut cursor_x = 0.0_f64;
    let mut last_base_name: Option<SmolStr> = None;

    for (idx, comp) in components.iter().enumerate() {
        let ref_glyph = layer.get_glyph(&comp.reference)?;
        let ref_drawing = station_id
            .and_then(|sid| find_station_drawing(ref_glyph, sid))
            .or_else(|| ref_glyph.layers.iter().find(|d| !d.is_background))?;

        let ref_anchors = effective_anchors(layer, ref_drawing, station_id);

        if idx == 0 {
            placements.push(ComponentPlacement {
                tx: 0.0,
                ty: 0.0,
                attached: false,
            });
            cursor_x = ref_drawing.width as f64;
            last_base_name = Some(comp.reference.clone());
            for (name, pos) in ref_anchors {
                if !name.starts_with('_') {
                    accumulated_anchors.insert(name, pos);
                }
            }
            continue;
        }

        // Look for matching `_<anchor>` -> `<anchor>` attachment
        let mut attachment: Option<(f64, f64)> = None;
        let mut mark_entry_names: Vec<&String> =
            ref_anchors.keys().filter(|k| k.starts_with('_')).collect();
        mark_entry_names.sort();
        for mark_anc_name in mark_entry_names {
            let base_anc_name = &mark_anc_name[1..];
            if let (Some(&(bx, by)), Some(&(mx, my))) = (
                accumulated_anchors.get(base_anc_name),
                ref_anchors.get(mark_anc_name),
            ) {
                attachment = Some((bx - mx, by - my));
                break;
            }
        }

        if let Some((tx, ty)) = attachment {
            placements.push(ComponentPlacement {
                tx,
                ty,
                attached: true,
            });
            for (name, (ax, ay)) in ref_anchors {
                if !name.starts_with('_') {
                    accumulated_anchors.insert(name, (ax + tx, ay + ty));
                }
            }
        } else if ref_glyph.category != GlyphCategory::Mark {
            // Unattached consecutive non-mark base (automatic ligature)
            let kern = match (&last_base_name, station_id) {
                (Some(prev), Some(sid)) => resolve_ltr_kerning(layer, sid, prev, &comp.reference),
                _ => 0.0,
            };
            let tx = cursor_x + kern;
            let ty = 0.0;
            placements.push(ComponentPlacement {
                tx,
                ty,
                attached: false,
            });
            cursor_x = tx + ref_drawing.width as f64;
            last_base_name = Some(comp.reference.clone());
            for (name, (ax, ay)) in ref_anchors {
                if !name.starts_with('_') {
                    accumulated_anchors.insert(name, (ax + tx, ay + ty));
                }
            }
        } else {
            // Unattached mark with no matching anchor: preserve current translation
            placements.push(ComponentPlacement {
                tx: comp.transform.translation.0,
                ty: comp.transform.translation.1,
                attached: false,
            });
        }
    }

    // Apply relative `=+/-=` metrics-key width offsets if present on this automatic composite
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

    let derived_width = cursor_x + left_offset + right_offset;

    Some(AutomaticLayout {
        placements,
        derived_width,
    })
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
            if recompute_single_glyph_automatic_drawings(layer, seed, station_filter) {
                mutated.insert(seed.clone());
            }
            if recompute_single_glyph_metrics_keys(layer, seed, station_filter) {
                mutated.insert(seed.clone());
            }
        }
        if queued.insert(seed.clone()) {
            queue.push_back(seed.clone());
        }
    }

    let max_iterations = layer.glyph_order().len().saturating_mul(8).max(64);
    let mut steps = 0usize;

    while let Some(source) = queue.pop_front() {
        queued.remove(&source);
        steps += 1;
        if steps > max_iterations {
            break;
        }

        // 1. Automatic composite dependents of `source`
        if let Some(comp_deps) = comp_rev.get(&source) {
            for dep in comp_deps {
                if options
                    .allowed_glyphs
                    .is_some_and(|set| !set.contains(dep))
                {
                    continue;
                }
                if options
                    .preserve_glyphs
                    .is_some_and(|set| set.contains(dep))
                {
                    continue;
                }
                let is_auto = layer.get_glyph(dep).is_some_and(|g| {
                    g.layers.iter().any(|d| {
                        station_filter.map_or(true, |sid| drawing_station_id(d) == Some(sid))
                            && is_automatic_aligned_drawing(d)
                    })
                });
                if !is_auto {
                    let metrics_changed =
                        recompute_single_glyph_metrics_keys(layer, dep, station_filter);
                    if metrics_changed {
                        mutated.insert(dep.clone());
                        if queued.insert(dep.clone()) {
                            queue.push_back(dep.clone());
                        }
                    }
                    continue;
                }
                let changed = recompute_single_glyph_automatic_drawings(layer, dep, station_filter);
                if changed {
                    mutated.insert(dep.clone());
                }
                if queued.insert(dep.clone()) {
                    queue.push_back(dep.clone());
                }
            }
        }

        // 2. Metrics-key dependents of `source`
        if let Some(metric_deps) = metrics_rev.get(&source) {
            for dep in metric_deps {
                if options
                    .allowed_glyphs
                    .is_some_and(|set| !set.contains(dep))
                {
                    continue;
                }
                if options
                    .preserve_glyphs
                    .is_some_and(|set| set.contains(dep))
                {
                    continue;
                }
                if recompute_single_glyph_metrics_keys(layer, dep, station_filter) {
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

fn recompute_single_glyph_automatic_drawings(
    layer: &mut FontLayer,
    glyph_name: &str,
    station_filter: Option<&str>,
) -> bool {
    let Some(glyph_snapshot) = layer.get_glyph(glyph_name).cloned() else {
        return false;
    };

    let mut updates: Vec<(usize, AutomaticLayout)> = Vec::new();
    for (idx, drawing) in glyph_snapshot.layers.iter().enumerate() {
        if let Some(sid) = station_filter {
            if drawing_station_id(drawing) != Some(sid) {
                continue;
            }
        }
        if !is_automatic_aligned_drawing(drawing) {
            continue;
        }
        if let Some(layout) = compute_automatic_layout(layer, &glyph_snapshot, drawing) {
            let mut needs_update =
                (drawing.width as f64 - layout.derived_width).abs() > METRIC_EPSILON;
            if !needs_update {
                for (s, p) in drawing.shapes.iter().zip(layout.placements.iter()) {
                    if let Shape::Component(c) = s {
                        if (c.transform.translation.0 - p.tx).abs() > METRIC_EPSILON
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

    if updates.is_empty() {
        return false;
    }

    if let Some(glyph_mut) = layer.get_glyph_mut(glyph_name) {
        for (idx, layout) in updates {
            if let Some(drawing) = glyph_mut.layers.get_mut(idx) {
                for (s, p) in drawing.shapes.iter_mut().zip(layout.placements.iter()) {
                    if let Shape::Component(c) = s {
                        c.transform.translation.0 = p.tx;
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
) -> bool {
    let Some(glyph_snapshot) = layer.get_glyph(glyph_name).cloned() else {
        return false;
    };

    let mut target_updates: Vec<(usize, Option<(f64, Option<f64>)>, Option<(f64, Option<f64>)>)> =
        Vec::new();
    for (idx, drawing) in glyph_snapshot.layers.iter().enumerate() {
        if drawing.is_background || is_automatic_aligned_drawing(drawing) {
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

        let target_lsb =
            resolve_metrics_key_value(layer, &glyph_snapshot, drawing, sid, SidebearingSide::Left);
        let target_rsb =
            resolve_metrics_key_value(layer, &glyph_snapshot, drawing, sid, SidebearingSide::Right);
        if target_lsb.is_some() || target_rsb.is_some() {
            target_updates.push((idx, target_lsb, target_rsb));
        }
    }

    if target_updates.is_empty() {
        return false;
    }

    // Apply updates against a read snapshot of layer bounds
    let read_layer = layer.clone();
    let mut any_changed = false;
    let mut bg_shifts: Vec<(String, f64)> = Vec::new();
    if let Some(glyph_mut) = layer.get_glyph_mut(glyph_name) {
        for (idx, target_lsb, target_rsb) in target_updates {
            if let Some(drawing) = glyph_mut.layers.get_mut(idx) {
                if let Some((lsb, offset_y)) = target_lsb {
                    if let Some(dx) = apply_direct_lsb_at_y_delta(&read_layer, drawing, lsb, offset_y) {
                        any_changed = true;
                        if let Some(ref bg_id) = drawing.background_layer_id {
                            bg_shifts.push((bg_id.clone(), dx));
                        }
                    }
                }
                if let Some((rsb, offset_y)) = target_rsb {
                    if apply_direct_rsb_at_y(&read_layer, drawing, rsb, offset_y) {
                        any_changed = true;
                    }
                }
            }
        }
        for (bg_id, dx) in bg_shifts {
            if let Some(bg_drawing) = glyph_mut
                .layers
                .iter_mut()
                .find(|l| l.id.as_deref() == Some(bg_id.as_str()))
            {
                translate_drawing_contents_x(bg_drawing, dx);
            }
        }
    }

    any_changed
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
) -> Option<(f64, Option<f64>)> {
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
            let ref_drawing = match glyph_name.as_deref() {
                Some(name) => {
                    let ref_glyph = layer.get_glyph(name)?;
                    find_matching_ref_drawing(layer, ref_glyph, drawing, station_id)?
                }
                None => drawing,
            };
            let read_side = match (side, opposite_side) {
                (SidebearingSide::Left, false) | (SidebearingSide::Right, true) => {
                    SidebearingSide::Left
                }
                (SidebearingSide::Right, false) | (SidebearingSide::Left, true) => {
                    SidebearingSide::Right
                }
            };
            let base_val = if let Some(y) = offset_y {
                let (min_x, max_x) = drawing_horizontal_slice_bounds(layer, ref_drawing, y)?;
                match read_side {
                    SidebearingSide::Left => min_x,
                    SidebearingSide::Right => ref_drawing.width as f64 - max_x,
                }
            } else {
                match read_side {
                    SidebearingSide::Left => drawing_lsb(layer, ref_drawing),
                    SidebearingSide::Right => drawing_rsb(layer, ref_drawing),
                }
            };
            let resolved = match op {
                Some((metrics_op, operand)) => metrics_op.apply(base_val, operand)?,
                None => base_val,
            };
            Some((resolved, offset_y))
        }
    }
}

/// Rebuild automatic ligatures affected by a kerning pair edit `(first_key, second_key)`.
pub fn recompose_for_kerning_pair(
    layer: &mut FontLayer,
    first_key: &str,
    second_key: &str,
    station_filter: Option<&str>,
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

    let mut seeds = Vec::new();
    for gname in layer.glyph_order() {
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
                let comps: Vec<&Component> = d
                    .shapes
                    .iter()
                    .filter_map(|s| match s {
                        Shape::Component(c) => Some(c),
                        _ => None,
                    })
                    .filter(|c| {
                        layer
                            .get_glyph(&c.reference)
                            .is_some_and(|g| g.category != babelfont::GlyphCategory::Mark)
                    })
                    .collect();
                comps.windows(2).any(|pair| {
                    first_glyphs.contains(&pair[0].reference)
                        && second_glyphs.contains(&pair[1].reference)
                })
            });
            if matches {
                seeds.push(gname);
            }
        }
    }

    recompose_cascade(layer, &seeds, station_filter)
}

/// Rebuild automatic ligatures affected by kerning group membership changes for `glyph_names`.
pub fn recompose_for_kerning_group_membership(
    layer: &mut FontLayer,
    glyph_names: &[SmolStr],
) -> BTreeSet<SmolStr> {
    let target_set: HashSet<&str> = glyph_names.iter().map(SmolStr::as_str).collect();
    let mut seeds = Vec::new();
    for gname in layer.glyph_order() {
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
    recompose_cascade(layer, &seeds, None)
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
            let Some(layout) = compute_automatic_layout(layer, glyph, d) else {
                return false;
            };
            if (d.width as f64 - layout.derived_width).abs() > METRIC_EPSILON {
                return false;
            }
            d.shapes
                .iter()
                .zip(layout.placements.iter())
                .all(|(s, p)| match s {
                    Shape::Component(c) => {
                        (c.transform.translation.0 - p.tx).abs() <= METRIC_EPSILON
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
}
