//! Preflights, outline compatibility, glyph rename/delete, and OpenType code analysis.

use crate::error::{CoreError, CoreResult};
use crate::layer::FontLayer;
use babelfont::{Glyph, Shape};
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
use std::collections::{HashMap, HashSet};

/// Result of `Glyph.calculateOutlineCompatibility()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutlineCompatibility {
    pub compatible: bool,
    pub drawing_count: usize,
    pub reference_drawing_id: Option<String>,
    pub incompatible_drawing_ids: Vec<String>,
}

/// Batch outline-compatibility summary across all glyphs in a `FontLayer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchOutlineCompatibilitySummary {
    pub incompatible_glyph_names: Vec<String>,
    pub subtraction_glyph_names: Vec<String>,
}

fn glyph_tree_has_subtraction(
    layer: &FontLayer,
    glyph_name: &str,
    memo: &mut HashMap<SmolStr, bool>,
    visiting: &mut HashSet<SmolStr>,
) -> bool {
    if let Some(&cached) = memo.get(glyph_name) {
        return cached;
    }
    let key = SmolStr::new(glyph_name);
    if !visiting.insert(key.clone()) {
        return false;
    }
    let mut found = false;
    if let Some(glyph) = layer.get_glyph(glyph_name) {
        'layers: for drawing in &glyph.layers {
            if drawing.is_background {
                continue;
            }
            for shape in &drawing.shapes {
                match shape {
                    Shape::Path(path) => {
                        if path_has_subtraction_flag(&path.format_specific) {
                            found = true;
                            break 'layers;
                        }
                    }
                    Shape::Component(comp) => {
                        if glyph_tree_has_subtraction(layer, comp.reference.as_str(), memo, visiting)
                        {
                            found = true;
                            break 'layers;
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    visiting.remove(&key);
    memo.insert(key, found);
    found
}

/// Check outline compatibility for every glyph in `layer` in one Rust pass,
/// returning all incompatible glyph names plus any multi-drawing glyphs whose
/// outline/component tree contains a subtraction cutter.
pub fn batch_outline_compatibility_summary(layer: &FontLayer) -> BatchOutlineCompatibilitySummary {
    let inktrap_cfg = crate::inktrap::inktrap_config_from_format_specific(layer.format_specific());
    let mut incompatible_glyph_names = Vec::new();
    let mut subtraction_glyph_names = Vec::new();
    let mut subtraction_memo: HashMap<SmolStr, bool> = HashMap::new();
    let mut visiting: HashSet<SmolStr> = HashSet::new();

    for name in layer.glyph_order() {
        let Some(glyph) = layer.get_glyph(name.as_str()) else {
            continue;
        };
        let compat = calculate_outline_compatibility_with_inktraps(glyph, inktrap_cfg.as_ref());
        if !compat.compatible {
            incompatible_glyph_names.push(glyph.name.to_string());
        }
        if compat.drawing_count > 1
            && compat.reference_drawing_id.is_some()
            && glyph_tree_has_subtraction(
                layer,
                glyph.name.as_str(),
                &mut subtraction_memo,
                &mut visiting,
            )
        {
            subtraction_glyph_names.push(glyph.name.to_string());
        }
    }

    BatchOutlineCompatibilitySummary {
        incompatible_glyph_names,
        subtraction_glyph_names,
    }
}

struct QaContour {
    points: Vec<(f64, f64)>,
    area: f64,
    x_min: f64,
    y_min: f64,
    x_max: f64,
    y_max: f64,
}

fn qa_signed_area(points: &[(f64, f64)]) -> f64 {
    let mut area = 0.0;
    let n = points.len();
    for i in 0..n {
        let (ax, ay) = points[i];
        let (bx, by) = points[(i + 1) % n];
        area += ax * by - bx * ay;
    }
    area
}

fn qa_contains_point(polygon: &[(f64, f64)], px: f64, py: f64) -> bool {
    let mut inside = false;
    let n = polygon.len();
    let mut prev = n - 1;
    for i in 0..n {
        let (ax, ay) = polygon[i];
        let (bx, by) = polygon[prev];
        if (ay > py) != (by > py) && px < ((bx - ax) * (py - ay)) / (by - ay) + ax {
            inside = !inside;
        }
        prev = i;
    }
    inside
}

fn qa_is_nested_in(inner: &QaContour, outer: &QaContour) -> bool {
    inner.x_min >= outer.x_min
        && inner.x_max <= outer.x_max
        && inner.y_min >= outer.y_min
        && inner.y_max <= outer.y_max
        && inner.area.abs() < outer.area.abs()
        && inner
            .points
            .iter()
            .all(|&(px, py)| qa_contains_point(&outer.points, px, py))
}

fn drawing_has_wrong_contour_direction(drawing: &babelfont::Layer) -> bool {
    let mut contours: Vec<QaContour> = Vec::new();
    for shape in &drawing.shapes {
        let Shape::Path(path) = shape else {
            continue;
        };
        if !path.closed || path.nodes.len() < 3 {
            continue;
        }
        let mut points = Vec::with_capacity(path.nodes.len());
        let mut x_min = f64::INFINITY;
        let mut y_min = f64::INFINITY;
        let mut x_max = f64::NEG_INFINITY;
        let mut y_max = f64::NEG_INFINITY;
        for node in &path.nodes {
            let x = node.x;
            let y = node.y;
            points.push((x, y));
            if x < x_min {
                x_min = x;
            }
            if y < y_min {
                y_min = y;
            }
            if x > x_max {
                x_max = x;
            }
            if y > y_max {
                y_max = y;
            }
        }
        let area = qa_signed_area(&points);
        if area != 0.0 {
            contours.push(QaContour {
                points,
                area,
                x_min,
                y_min,
                x_max,
                y_max,
            });
        }
    }
    for (i, contour) in contours.iter().enumerate() {
        let mut depth = 0usize;
        for (j, other) in contours.iter().enumerate() {
            if i != j && qa_is_nested_in(contour, other) {
                depth += 1;
            }
        }
        let ccw = contour.area > 0.0;
        if ccw != (depth % 2 == 0) {
            return true;
        }
    }
    false
}

/// Return all glyph names in `layer` that have at least one foreground drawing
/// with a closed contour running in the wrong direction.
pub fn wrong_contour_direction_glyph_names(layer: &FontLayer) -> Vec<String> {
    let mut result = Vec::new();
    for name in layer.glyph_order() {
        let Some(glyph) = layer.get_glyph(name.as_str()) else {
            continue;
        };
        if glyph
            .layers
            .iter()
            .any(|d| !d.is_background && drawing_has_wrong_contour_direction(d))
        {
            result.push(glyph.name.to_string());
        }
    }
    result
}

/// Check whether all foreground drawings of `glyph` have compatible shape/path/node topology.
pub fn calculate_outline_compatibility(glyph: &Glyph) -> OutlineCompatibility {
    calculate_outline_compatibility_with_inktraps(glyph, None)
}

/// Check outline interpolation compatibility against the final compiled outline
/// (expanding any Pen paths and applying font-wide Automatic Inktraps when enabled).
pub fn calculate_outline_compatibility_for_layer(
    layer: &FontLayer,
    glyph: &Glyph,
) -> OutlineCompatibility {
    let inktrap_cfg = crate::inktrap::inktrap_config_from_format_specific(layer.format_specific());
    calculate_outline_compatibility_with_inktraps(glyph, inktrap_cfg.as_ref())
}

fn glyph_has_pen_paths(glyph: &Glyph) -> bool {
    glyph.layers.iter().any(|l| {
        !l.is_background
            && l.shapes.iter().any(|s| match s {
                Shape::Path(p) => crate::pen::path_has_pen(p),
                _ => false,
            })
    })
}

fn calculate_outline_compatibility_with_inktraps(
    glyph: &Glyph,
    inktrap_cfg: Option<&crate::inktrap::InktrapConfig>,
) -> OutlineCompatibility {
    let needs_effective_eval =
        inktrap_cfg.is_some_and(|c| c.enabled) || glyph_has_pen_paths(glyph);
    let owned_effective: Option<Glyph> = if needs_effective_eval {
        let mut eff = glyph.clone();
        for l in &mut eff.layers {
            if l.is_background {
                continue;
            }
            let mut next_shapes = Vec::with_capacity(l.shapes.len());
            for shape in l.shapes.drain(..) {
                match shape {
                    Shape::Path(p) => {
                        if let Some(pen_paths) = crate::pen::expand_pen_path(&p) {
                            next_shapes.extend(pen_paths.into_iter().map(Shape::Path));
                        } else {
                            next_shapes.push(Shape::Path(p));
                        }
                    }
                    other => next_shapes.push(other),
                }
            }
            l.shapes = next_shapes;
        }
        if let Some(cfg) = inktrap_cfg.filter(|c| c.enabled) {
            crate::inktrap::apply_inktraps_to_glyph(&mut eff, cfg);
        }
        Some(eff)
    } else {
        None
    };
    let target_glyph = owned_effective.as_ref().unwrap_or(glyph);

    // Only compare main interpolating drawings (default station drawings and
    // brace/intermediate drawings with an explicit designspace location),
    // skipping background and non-interpolating free-floating/bracket layers.
    let fg: Vec<_> = target_glyph
        .layers
        .iter()
        .filter(|d| {
            !d.is_background
                && !d.is_feature_variation()
                && match &d.master {
                    babelfont::LayerType::DefaultForMaster(_) => true,
                    babelfont::LayerType::AssociatedWithMaster(_) => d
                        .location
                        .as_ref()
                        .is_some_and(|loc| loc.iter().next().is_some()),
                    babelfont::LayerType::FreeFloating => false,
                }
        })
        .collect();
    if fg.len() <= 1 {
        return OutlineCompatibility {
            compatible: true,
            drawing_count: fg.len(),
            reference_drawing_id: fg.first().and_then(|d| d.id.clone()),
            incompatible_drawing_ids: Vec::new(),
        };
    }

    let ref_drawing = fg[0];
    let ref_sig = drawing_topology_signature(ref_drawing);
    let mut incompatible = Vec::new();
    for drawing in &fg[1..] {
        if drawing_topology_signature(drawing) != ref_sig {
            incompatible.push(drawing.id.clone().unwrap_or_default());
        }
    }

    OutlineCompatibility {
        compatible: incompatible.is_empty(),
        drawing_count: fg.len(),
        reference_drawing_id: ref_drawing.id.clone(),
        incompatible_drawing_ids: incompatible,
    }
}

#[derive(PartialEq, Eq)]
struct PathSig {
    closed: bool,
    node_types: Vec<u8>,
    is_subtraction: bool,
}

#[derive(PartialEq, Eq)]
struct DrawingSig {
    components: Vec<SmolStr>,
    paths: Vec<PathSig>,
    anchors: Vec<String>,
}

fn path_has_subtraction_flag(fs: &babelfont::FormatSpecific) -> bool {
    if fs.get("fip001-boolean").and_then(|v| v.as_str()) == Some("subtraction") {
        return true;
    }
    fs.get("com.schriftgestalt.Glyphs.attr")
        .and_then(|v| v.get("fip001-boolean"))
        .and_then(|v| v.as_str())
        == Some("subtraction")
}

fn drawing_topology_signature(drawing: &babelfont::Layer) -> DrawingSig {
    let mut components = Vec::new();
    let mut paths = Vec::new();
    for s in &drawing.shapes {
        match s {
            Shape::Path(p) => {
                paths.push(PathSig {
                    closed: p.closed,
                    node_types: p
                        .nodes
                        .iter()
                        .map(|n| match n.nodetype {
                            // Open-path endpoints can round-trip as either Move or Line
                            // while remaining structurally equivalent for interpolation.
                            babelfont::NodeType::Move | babelfont::NodeType::Line => 1,
                            babelfont::NodeType::OffCurve => 2,
                            babelfont::NodeType::Curve => 3,
                            babelfont::NodeType::QCurve => 4,
                            babelfont::NodeType::Quartic => 5,
                            babelfont::NodeType::Hobby => 6,
                            babelfont::NodeType::Spiro => 7,
                            babelfont::NodeType::RaphNewSpiral => 8,
                        })
                        .collect(),
                    is_subtraction: path_has_subtraction_flag(&p.format_specific),
                });
            }
            Shape::Component(c) => {
                components.push(c.reference.clone());
            }
            Shape::FormatSpecific(_) => {}
        }
    }
    let mut anchors: Vec<String> = drawing.anchors.iter().map(|a| a.name.clone()).collect();
    anchors.sort();
    DrawingSig {
        components,
        paths,
        anchors,
    }
}

/// Result of `Font.analyzeOpenTypeCode()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeatureTableAnalysis {
    pub has_gsub: bool,
    pub has_gpos: bool,
}

/// Lightweight lexical check for GSUB (`sub`/`rsub`) and GPOS (`pos`/`enum pos`) statements.
pub fn analyze_opentype_code(code: &str) -> FeatureTableAnalysis {
    let mut has_gsub = false;
    let mut has_gpos = false;
    for raw_line in code.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        for &tok in &tokens {
            if tok == "sub" || tok == "substitute" || tok == "rsub" || tok == "reversesub" {
                has_gsub = true;
            } else if tok == "pos" || tok == "position" {
                has_gpos = true;
            }
        }
    }
    FeatureTableAnalysis { has_gsub, has_gpos }
}

/// Summary of references affected by deleting a set of glyphs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlyphDeletePreflight {
    pub target_glyphs: Vec<String>,
    pub affected_component_glyphs: Vec<String>,
    pub affected_kerning_pairs: usize,
}

/// Inspect what deleting `names` would affect across components and kerning.
pub fn preflight_delete_glyphs(layer: &FontLayer, names: &[String]) -> GlyphDeletePreflight {
    let delete_set: HashSet<&str> = names.iter().map(String::as_str).collect();
    let mut affected_component_glyphs = Vec::new();
    for gname in layer.glyph_order() {
        if delete_set.contains(gname.as_str()) {
            continue;
        }
        if let Some(glyph) = layer.get_glyph(&gname) {
            let uses_deleted = glyph.layers.iter().any(|d| {
                d.shapes.iter().any(|s| match s {
                    Shape::Component(c) => delete_set.contains(c.reference.as_str()),
                    _ => false,
                })
            });
            if uses_deleted {
                affected_component_glyphs.push(gname.to_string());
            }
        }
    }

    let mut affected_kerning_pairs = 0usize;
    for station in layer.stations() {
        for (left, right) in station.kerning.keys() {
            if delete_set.contains(left.as_str()) || delete_set.contains(right.as_str()) {
                affected_kerning_pairs += 1;
            }
        }
        for (left, right) in station.kerning_rtl.keys() {
            if delete_set.contains(left.as_str()) || delete_set.contains(right.as_str()) {
                affected_kerning_pairs += 1;
            }
        }
    }

    GlyphDeletePreflight {
        target_glyphs: names.to_vec(),
        affected_component_glyphs,
        affected_kerning_pairs,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailedDeleteFeatureHit {
    pub kind: String,
    pub name: String,
    pub lines: Vec<GlyphDeleteFeatureLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailedDeleteMetricsHit {
    pub glyph_name: String,
    pub left_key: Option<String>,
    pub right_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailedDeleteKernStation {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailedDeleteKernPair {
    pub left: String,
    pub right: String,
    pub values: Vec<Option<f64>>,
    pub will_remove: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailedGlyphDeletePreflight {
    pub feature_references: usize,
    pub metrics_key_references: usize,
    pub component_references: usize,
    pub kerning_pair_references: usize,
    pub feature_hits: Vec<DetailedDeleteFeatureHit>,
    pub metrics_hits: Vec<DetailedDeleteMetricsHit>,
    pub component_glyph_names: Vec<String>,
    pub kerning_stations: Vec<DetailedDeleteKernStation>,
    pub kerning_ltr_hits: Vec<DetailedDeleteKernPair>,
    pub kerning_rtl_hits: Vec<DetailedDeleteKernPair>,
}

fn local_metrics_key_to_public(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("==") {
        Some(trimmed.to_string())
    } else if trimmed.starts_with('=') {
        Some(format!("={trimmed}"))
    } else {
        Some(format!("=={trimmed}"))
    }
}

fn metrics_key_refs_deleted(
    raw: Option<&str>,
    all_glyphs: &HashSet<&str>,
    deleted: &HashSet<&str>,
) -> bool {
    let Some(key) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(parsed) =
        crate::metrics::parse_metrics_key_with_glyphs(key, |name| all_glyphs.contains(name))
    else {
        return false;
    };
    match parsed {
        crate::metrics::ParsedMetricsKey::GlyphRef {
            glyph_name: Some(g),
            ..
        } => deleted.contains(g.as_str()),
        _ => false,
    }
}

pub fn preflight_delete_glyphs_detailed(
    layer: &FontLayer,
    names: &[String],
) -> DetailedGlyphDeletePreflight {
    let deleted: HashSet<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .collect();
    let mut out = DetailedGlyphDeletePreflight::default();
    if deleted.is_empty() {
        return out;
    }

    let mut push_fea = |kind: &str, name: String, code: &str| {
        let count = count_deleted_glyph_tokens_in_feature_code(code, &deleted);
        if count == 0 {
            return;
        }
        out.feature_references += count;
        let lines = collect_feature_lines_referencing_deleted_glyphs(code, &deleted);
        if !lines.is_empty() {
            out.feature_hits.push(DetailedDeleteFeatureHit {
                kind: kind.to_string(),
                name,
                lines,
            });
        }
    };
    let feats = layer.features();
    for (cname, cdata) in &feats.classes {
        if !cdata.code.is_empty() {
            push_fea("class", cname.to_string(), &cdata.code);
        }
    }
    for (ftag, fdata) in &feats.features {
        if !fdata.code.is_empty() {
            push_fea("feature", ftag.to_string(), &fdata.code);
        }
    }
    for (pname, pdata) in &feats.prefixes {
        if !pdata.code.is_empty() {
            push_fea("prefix", pname.to_string(), &pdata.code);
        }
    }

    let order = layer.glyph_order();
    let all_glyphs: HashSet<&str> = order.iter().map(SmolStr::as_str).collect();
    let mut comp_glyphs: HashSet<String> = HashSet::new();
    for gname in &order {
        if deleted.contains(gname.as_str()) {
            continue;
        }
        let Some(glyph) = layer.get_glyph(gname) else {
            continue;
        };
        let mut left_key: Option<String> = None;
        let mut right_key: Option<String> = None;
        let g_left = glyph
            .format_specific
            .get(crate::metrics::GLYPH_METRIC_LEFT_KEY)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let g_right = glyph
            .format_specific
            .get(crate::metrics::GLYPH_METRIC_RIGHT_KEY)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if metrics_key_refs_deleted(g_left, &all_glyphs, &deleted) {
            out.metrics_key_references += 1;
            left_key = g_left.map(str::to_string);
        }
        if metrics_key_refs_deleted(g_right, &all_glyphs, &deleted) {
            out.metrics_key_references += 1;
            right_key = g_right.map(str::to_string);
        }
        for drawing in &glyph.layers {
            let d_left = local_metrics_key_to_public(
                drawing
                    .format_specific
                    .get(crate::metrics::DRAWING_METRIC_LEFT_KEY)
                    .and_then(|v| v.as_str()),
            );
            let d_right = local_metrics_key_to_public(
                drawing
                    .format_specific
                    .get(crate::metrics::DRAWING_METRIC_RIGHT_KEY)
                    .and_then(|v| v.as_str()),
            );
            if metrics_key_refs_deleted(d_left.as_deref(), &all_glyphs, &deleted) {
                out.metrics_key_references += 1;
                if left_key.is_none() {
                    left_key = d_left;
                }
            }
            if metrics_key_refs_deleted(d_right.as_deref(), &all_glyphs, &deleted) {
                out.metrics_key_references += 1;
                if right_key.is_none() {
                    right_key = d_right;
                }
            }
            for shape in &drawing.shapes {
                if let Shape::Component(c) = shape {
                    if deleted.contains(c.reference.as_str()) {
                        out.component_references += 1;
                        comp_glyphs.insert(gname.to_string());
                    }
                }
            }
        }
        if left_key.is_some() || right_key.is_some() {
            out.metrics_hits.push(DetailedDeleteMetricsHit {
                glyph_name: gname.to_string(),
                left_key,
                right_key,
            });
        }
    }
    let mut comp_vec: Vec<String> = comp_glyphs.into_iter().collect();
    comp_vec.sort();
    out.component_glyph_names = comp_vec;

    let stations = layer.stations();
    out.kerning_stations = stations
        .iter()
        .map(|s| {
            let label = s
                .name
                .get_default()
                .filter(|v| !v.is_empty())
                .cloned()
                .unwrap_or_else(|| s.id.clone());
            DetailedDeleteKernStation {
                id: s.id.clone(),
                label,
            }
        })
        .collect();

    let mut rel_left: HashSet<String> = deleted.iter().map(|s| s.to_string()).collect();
    let mut rel_right = rel_left.clone();
    let mut rem_left = rel_left.clone();
    let mut rem_right = rel_left.clone();
    let add_groups = |groups: &indexmap::IndexMap<SmolStr, Vec<SmolStr>>,
                      rel: &mut HashSet<String>,
                      rem: &mut HashSet<String>| {
        for (gname, members) in groups {
            if !members.iter().any(|m| deleted.contains(m.as_str())) {
                continue;
            }
            let stripped = gname.strip_prefix('@').unwrap_or(gname.as_str());
            let key = format!("@{stripped}");
            rel.insert(key.clone());
            if !members.iter().any(|m| !deleted.contains(m.as_str())) {
                rem.insert(key);
            }
        }
    };
    add_groups(layer.first_kern_groups(), &mut rel_left, &mut rem_left);
    add_groups(layer.second_kern_groups(), &mut rel_right, &mut rem_right);

    let mut ltr_map: HashMap<(String, String), DetailedDeleteKernPair> = HashMap::new();
    let mut rtl_map: HashMap<(String, String), DetailedDeleteKernPair> = HashMap::new();
    let num_stations = stations.len();
    for (s_idx, station) in stations.iter().enumerate() {
        for ((l, r), &val) in &station.kerning {
            if !rel_left.contains(l.as_str()) && !rel_right.contains(r.as_str()) {
                continue;
            }
            let entry = ltr_map
                .entry((l.to_string(), r.to_string()))
                .or_insert_with(|| DetailedDeleteKernPair {
                    left: l.to_string(),
                    right: r.to_string(),
                    values: vec![None; num_stations],
                    will_remove: rem_left.contains(l.as_str()) || rem_right.contains(r.as_str()),
                });
            entry.values[s_idx] = Some(val as f64);
        }
        for ((l, r), &val) in &station.kerning_rtl {
            if !rel_right.contains(l.as_str()) && !rel_left.contains(r.as_str()) {
                continue;
            }
            let entry = rtl_map
                .entry((l.to_string(), r.to_string()))
                .or_insert_with(|| DetailedDeleteKernPair {
                    left: l.to_string(),
                    right: r.to_string(),
                    values: vec![None; num_stations],
                    will_remove: rem_right.contains(l.as_str()) || rem_left.contains(r.as_str()),
                });
            entry.values[s_idx] = Some(val as f64);
        }
    }
    let sort_hits = |m: HashMap<(String, String), DetailedDeleteKernPair>| {
        let mut v: Vec<_> = m.into_values().collect();
        v.sort_by(|a, b| {
            b.will_remove
                .cmp(&a.will_remove)
                .then_with(|| a.left.cmp(&b.left))
                .then_with(|| a.right.cmp(&b.right))
        });
        v
    };
    out.kerning_ltr_hits = sort_hits(ltr_map);
    out.kerning_rtl_hits = sort_hits(rtl_map);
    out.kerning_pair_references = out.kerning_ltr_hits.iter().filter(|h| h.will_remove).count()
        + out.kerning_rtl_hits.iter().filter(|h| h.will_remove).count();
    out
}

/// CW-88: Compute the exact `"components[...];paths[...];anchors[...]"` drawing
/// fingerprint directly from a typed `&babelfont::Layer` with zero JSON or
/// `format_specific` serialization.
pub fn compute_drawing_fingerprint_from_layer(layer: &babelfont::Layer) -> String {
    let mut comp_sigs = Vec::new();
    let mut path_sigs = Vec::new();
    for shape in &layer.shapes {
        match shape {
            babelfont::Shape::Component(c) => {
                comp_sigs.push(format!("C:{}", c.reference));
            }
            babelfont::Shape::Path(p) => {
                let ntypes: Vec<&'static str> = p
                    .nodes
                    .iter()
                    .map(|n| match n.nodetype {
                        babelfont::NodeType::Move | babelfont::NodeType::Line => "Line",
                        babelfont::NodeType::OffCurve => "OffCurve",
                        babelfont::NodeType::Curve => "Curve",
                        babelfont::NodeType::QCurve => "QCurve",
                        babelfont::NodeType::Quartic => "Quartic",
                        babelfont::NodeType::Hobby => "Hobby",
                        babelfont::NodeType::Spiro => "Spiro",
                        babelfont::NodeType::RaphNewSpiral => "RaphNewSpiral",
                    })
                    .collect();
                let closed = if p.closed { "1" } else { "0" };
                let is_sub = p
                    .format_specific
                    .get("fip001-boolean")
                    .and_then(|v| v.as_str())
                    == Some("subtraction")
                    || p.format_specific
                        .get("com.schriftgestalt.Glyphs.attr")
                        .and_then(|v| v.as_object())
                        .and_then(|a| a.get("fip001-boolean"))
                        .and_then(|v| v.as_str())
                        == Some("subtraction");
                let sub_suffix = if is_sub { ":subtraction" } else { "" };
                path_sigs.push(format!(
                    "P:{closed}:{}:{}{sub_suffix}",
                    ntypes.len(),
                    ntypes.join(",")
                ));
            }
            _ => {}
        }
    }
    let mut anchor_sigs: Vec<String> = layer
        .anchors
        .iter()
        .map(|a| format!("A:{}", a.name))
        .collect();
    anchor_sigs.sort();
    format!(
        "components[{}];paths[{}];anchors[{}]",
        comp_sigs.join("|"),
        path_sigs.join("|"),
        anchor_sigs.join("|")
    )
}

pub fn compute_drawing_fingerprint_from_json(drawing: &serde_json::Value) -> Option<String> {
    let rec = drawing.as_object()?;
    let shapes = rec.get("shapes").and_then(|v| v.as_array());
    let anchors = rec.get("anchors").and_then(|v| v.as_array());
    let mut comp_sigs = Vec::new();
    let mut path_sigs = Vec::new();
    if let Some(shapes) = shapes {
        for shape in shapes {
            let Some(sr) = shape.as_object() else { continue };
            let wrapped_comp = sr.get("Component").and_then(|v| v.as_object());
            if wrapped_comp.is_some() || sr.contains_key("reference") {
                let r = wrapped_comp
                    .and_then(|c| c.get("reference"))
                    .or_else(|| sr.get("reference"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                comp_sigs.push(format!("C:{r}"));
                continue;
            }
            let path_obj = sr
                .get("Path")
                .and_then(|v| v.as_object())
                .or_else(|| sr.get("nodes").and_then(|v| v.as_array()).map(|_| sr));
            if let Some(p) = path_obj {
                let nodes = p.get("nodes").and_then(|v| v.as_array());
                let ntypes: Vec<String> = nodes
                    .map(|arr| {
                        arr.iter()
                            .map(|n| match n.get("nodetype").and_then(|v| v.as_str()) {
                                Some("Move") | Some("Line") => "Line".to_string(),
                                Some("OffCurve") => "OffCurve".to_string(),
                                Some("Curve") => "Curve".to_string(),
                                Some("QCurve") => "QCurve".to_string(),
                                Some(other) if !other.is_empty() => other.to_string(),
                                _ => "Unknown".to_string(),
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let closed = if p.get("closed").and_then(|v| v.as_bool()) == Some(false) {
                    "0"
                } else {
                    "1"
                };
                let is_sub = p.get("format_specific").and_then(|v| v.as_object()).is_some_and(|fs| {
                    fs.get("fip001-boolean").and_then(|v| v.as_str()) == Some("subtraction")
                        || fs
                            .get("com.schriftgestalt.Glyphs.attr")
                            .and_then(|v| v.as_object())
                            .and_then(|a| a.get("fip001-boolean"))
                            .and_then(|v| v.as_str())
                            == Some("subtraction")
                });
                let sub_suffix = if is_sub { ":subtraction" } else { "" };
                path_sigs.push(format!(
                    "P:{closed}:{}:{}{sub_suffix}",
                    ntypes.len(),
                    ntypes.join(",")
                ));
            }
        }
    }
    let mut anchor_sigs: Vec<String> = anchors
        .map(|arr| {
            arr.iter()
                .map(|a| {
                    let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    format!("A:{name}")
                })
                .collect()
        })
        .unwrap_or_default();
    anchor_sigs.sort();
    Some(format!(
        "components[{}];paths[{}];anchors[{}]",
        comp_sigs.join("|"),
        path_sigs.join("|"),
        anchor_sigs.join("|")
    ))
}

/// Rename glyphs across the font layer, updating `glyph_order`, component references,
/// kerning pairs, and kerning groups.
pub fn rename_glyphs_in_layer(
    layer: &mut FontLayer,
    renames: &[(String, String)],
) -> CoreResult<Vec<(SmolStr, SmolStr)>> {
    let mut map: HashMap<SmolStr, SmolStr> = HashMap::new();
    for (old, new) in renames {
        if old == new {
            continue;
        }
        if layer.get_glyph(old).is_none() {
            return Err(CoreError::GlyphNotFound(old.clone()));
        }
        if new.is_empty() {
            return Err(CoreError::InvalidArgument(
                "Target glyph name cannot be empty".to_string(),
            ));
        }
        map.insert(SmolStr::new(old), SmolStr::new(new));
    }
    if map.is_empty() {
        return Ok(Vec::new());
    }

    // Check target collisions against glyphs not being renamed away, and reject duplicate targets
    let mut seen_targets: HashSet<&SmolStr> = HashSet::with_capacity(map.len());
    for new_name in map.values() {
        if !seen_targets.insert(new_name) {
            return Err(CoreError::InvalidArgument(format!(
                "Duplicate rename target glyph '{new_name}'"
            )));
        }
        if layer.get_glyph(new_name).is_some() && !map.contains_key(new_name) {
            return Err(CoreError::InvalidArgument(format!(
                "Cannot rename to existing glyph '{new_name}'"
            )));
        }
    }

    // Extract renamed glyphs in font glyph order.
    let mut moved: Vec<(SmolStr, SmolStr, Glyph)> = Vec::with_capacity(map.len());
    for old_name in layer.glyph_order() {
        if let Some(new_name) = map.get(&old_name) {
            if let Some(existing) = layer.get_glyph(&old_name) {
                let mut glyph = existing.clone();
                glyph.name = new_name.clone();
                moved.push((old_name, new_name.clone(), glyph));
            }
        }
    }

    // Apply removals and insertions in delta
    for (old_name, _, _) in &moved {
        layer.delta.glyphs.insert(old_name.clone(), None);
    }
    for (_, new_name, glyph) in &moved {
        layer
            .delta
            .glyphs
            .insert(new_name.clone(), Some(std::sync::Arc::new(glyph.clone())));
    }

    // Update glyph_order in place
    let order = layer.glyph_order_mut();
    for item in order.iter_mut() {
        if let Some(next) = map.get(item) {
            *item = next.clone();
        }
    }

    // Rewrite component references and metrics keys across all glyphs
    let all_names = layer.glyph_order();
    for gname in all_names {
        let needs_rewrite = layer.get_glyph(&gname).is_some_and(|g| {
            let has_glyph_mk = [
                crate::metrics::GLYPH_METRIC_LEFT_KEY,
                crate::metrics::GLYPH_METRIC_RIGHT_KEY,
            ]
            .iter()
            .any(|k| {
                g.format_specific
                    .get(*k)
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| rewrite_metrics_key_for_rename(s, &map).is_some())
            });
            has_glyph_mk
                || g.layers.iter().any(|d| {
                    let has_drawing_mk = [
                        crate::metrics::DRAWING_METRIC_LEFT_KEY,
                        crate::metrics::DRAWING_METRIC_RIGHT_KEY,
                    ]
                    .iter()
                    .any(|k| {
                        d.format_specific
                            .get(*k)
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| rewrite_metrics_key_for_rename(s, &map).is_some())
                    });
                    has_drawing_mk
                        || d.shapes.iter().any(|s| match s {
                            Shape::Component(c) => map.contains_key(&c.reference),
                            _ => false,
                        })
                })
        });
        if needs_rewrite {
            if let Some(g) = layer.get_glyph_mut(&gname) {
                for k in [
                    crate::metrics::GLYPH_METRIC_LEFT_KEY,
                    crate::metrics::GLYPH_METRIC_RIGHT_KEY,
                ] {
                    if let Some(next_val) = g
                        .format_specific
                        .get(k)
                        .and_then(|v| v.as_str())
                        .and_then(|s| rewrite_metrics_key_for_rename(s, &map))
                    {
                        g.format_specific
                            .insert(k.to_string(), serde_json::Value::String(next_val));
                    }
                }
                for d in &mut g.layers {
                    for k in [
                        crate::metrics::DRAWING_METRIC_LEFT_KEY,
                        crate::metrics::DRAWING_METRIC_RIGHT_KEY,
                    ] {
                        if let Some(next_val) = d
                            .format_specific
                            .get(k)
                            .and_then(|v| v.as_str())
                            .and_then(|s| rewrite_metrics_key_for_rename(s, &map))
                        {
                            d.format_specific
                                .insert(k.to_string(), serde_json::Value::String(next_val));
                        }
                    }
                    for s in &mut d.shapes {
                        if let Shape::Component(c) = s {
                            if let Some(next) = map.get(&c.reference) {
                                c.reference = next.clone();
                            }
                        }
                    }
                }
            }
        }
    }

    // Rewrite kerning groups
    for members in layer.first_kern_groups_mut().values_mut() {
        for m in members.iter_mut() {
            if let Some(next) = map.get(m) {
                *m = next.clone();
            }
        }
    }
    for members in layer.second_kern_groups_mut().values_mut() {
        for m in members.iter_mut() {
            if let Some(next) = map.get(m) {
                *m = next.clone();
            }
        }
    }

    update_ufo_groups(layer, |member| {
        Some(map.get(member).cloned().unwrap_or(member.into()))
    });

    // Rewrite station kerning pairs
    for station in layer.stations_mut() {
        let mut new_kern = indexmap::IndexMap::with_capacity(station.kerning.len());
        for ((l, r), v) in &station.kerning {
            let nl = map.get(l).cloned().unwrap_or_else(|| l.clone());
            let nr = map.get(r).cloned().unwrap_or_else(|| r.clone());
            new_kern.insert((nl, nr), *v);
        }
        station.kerning = new_kern;

        let mut new_rtl = indexmap::IndexMap::with_capacity(station.kerning_rtl.len());
        for ((l, r), v) in &station.kerning_rtl {
            let nl = map.get(l).cloned().unwrap_or_else(|| l.clone());
            let nr = map.get(r).cloned().unwrap_or_else(|| r.clone());
            new_rtl.insert((nl, nr), *v);
        }
        station.kerning_rtl = new_rtl;
    }

    // Rewrite OpenType feature, class, and prefix code (comment-, string-, and featureNames-aware)
    let features_changed = {
        let f = layer.features();
        f.classes
            .values()
            .any(|c| rewrite_feature_code_for_rename(&c.code, &map) != c.code)
            || f.features
                .iter()
                .any(|(_, c)| rewrite_feature_code_for_rename(&c.code, &map) != c.code)
            || f.prefixes
                .values()
                .any(|c| rewrite_feature_code_for_rename(&c.code, &map) != c.code)
    };
    if features_changed {
        let features = layer.features_mut();
        for c in features.classes.values_mut() {
            c.code = rewrite_feature_code_for_rename(&c.code, &map);
        }
        for (_, c) in features.features.iter_mut() {
            c.code = rewrite_feature_code_for_rename(&c.code, &map);
        }
        for c in features.prefixes.values_mut() {
            c.code = rewrite_feature_code_for_rename(&c.code, &map);
        }
    }

    Ok(moved.into_iter().map(|(o, n, _)| (o, n)).collect())
}

/// Follow renamed and deleted glyphs in the ordinary (not kerning) groups a UFO
/// keeps: the font's, and those of stations whose UFO has its own.
fn update_ufo_groups(layer: &mut FontLayer, rename: impl Fn(&str) -> Option<SmolStr>) {
    use babelfont::convertors::ufo::{updated_groups, KEY_GROUPS};
    if let Some(groups) = updated_groups(layer.format_specific(), &rename) {
        layer
            .format_specific_mut()
            .insert(KEY_GROUPS.into(), groups);
    }
    for station in layer.stations_mut() {
        if let Some(groups) = updated_groups(&station.format_specific, &rename) {
            station.format_specific.insert(KEY_GROUPS.into(), groups);
        }
    }
}

/// Rewrite a metrics key referencing a renamed glyph, preserving `=`/`==`/`|`
/// prefixes and arithmetic / `@y` suffixes. Returns `None` if unchanged.
pub fn rewrite_metrics_key_for_rename(
    raw: &str,
    map: &HashMap<SmolStr, SmolStr>,
) -> Option<String> {
    let parsed = crate::metrics::parse_metrics_key(raw)?;
    let crate::metrics::ParsedMetricsKey::GlyphRef {
        glyph_name: Some(ref ref_name),
        ..
    } = parsed
    else {
        return None;
    };
    let next_name = map.get(ref_name.as_str())?;
    if next_name.as_str() == ref_name.as_str() {
        return None;
    }
    let trimmed = raw.trim();
    let (prefix, rest) = if let Some(r) = trimmed.strip_prefix("==") {
        ("==", r)
    } else if let Some(r) = trimmed.strip_prefix('=') {
        ("=", r)
    } else {
        ("", trimmed)
    };
    let (mirror, body) = if let Some(r) = rest.strip_prefix('|') {
        ("|", r)
    } else {
        ("", rest)
    };
    let suffix = body.strip_prefix(ref_name.as_str())?;
    Some(format!("{prefix}{mirror}{next_name}{suffix}"))
}

/// Rewrite glyph-name tokens in OpenType FEA source for a simultaneous rename map,
/// preserving `#` comments, `@class` tokens, quoted strings, and `featureNames {}` blocks.
pub fn rewrite_feature_code_for_rename(
    code: &str,
    map: &HashMap<SmolStr, SmolStr>,
) -> String {
    if code.is_empty() || map.is_empty() {
        return code.to_string();
    }
    let mut fn_state = FeatureNamesScanState::default();
    let mut out = String::with_capacity(code.len());
    for (idx, line) in code.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        if fn_state.consume_line(line) {
            out.push_str(line);
            continue;
        }
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'#' {
                out.push_str(&line[i..]);
                break;
            }
            // Only `"` quotes in feature code: `'` marks a glyph (`sub a' b by c`).
            if b == b'"' {
                let start = i;
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    if bytes[i] == b'\\' {
                        i = (i + 2).min(bytes.len());
                        continue;
                    }
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
                out.push_str(&line[start..i]);
                continue;
            }
            if b == b'@' && i + 1 < bytes.len() && is_fea_ident_char(bytes[i + 1]) {
                let start = i;
                i += 1;
                while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                    i += 1;
                }
                out.push_str(&line[start..i]);
                continue;
            }
            if is_fea_ident_char(b) {
                let start = i;
                while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                    i += 1;
                }
                let tok = &line[start..i];
                if let Some(next) = map.get(tok) {
                    out.push_str(next.as_str());
                } else {
                    out.push_str(tok);
                }
                continue;
            }
            let ch = line[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

/// Atomically delete glyphs from `layer` and clean up all font-owned references:
/// component shapes, metrics keys, LTR/RTL kerning pairs, kerning groups, and
/// OpenType feature classes/features/prefixes.
pub fn delete_glyphs_in_layer(layer: &mut FontLayer, names: &[String]) -> CoreResult<usize> {
    let del_set: HashSet<String> = names
        .iter()
        .filter(|n| layer.get_glyph(n.as_str()).is_some())
        .cloned()
        .collect();
    if del_set.is_empty() {
        return Ok(0);
    }

    // 1. Remove the glyphs themselves.
    let mut removed_count = 0usize;
    for name in &del_set {
        if layer.remove_glyph(name) {
            removed_count += 1;
        }
    }

    // 2. Remove dangling component shapes and clear metrics keys referencing deleted glyphs.
    let remaining_names = layer.glyph_order();
    let is_deleted_mk = |raw: &str| -> bool {
        matches!(
            crate::metrics::parse_metrics_key(raw),
            Some(crate::metrics::ParsedMetricsKey::GlyphRef {
                glyph_name: Some(ref g),
                ..
            }) if del_set.contains(g.as_str())
        )
    };
    for gname in remaining_names {
        let needs_edit = layer.get_glyph(&gname).is_some_and(|g| {
            let has_glyph_mk = [
                crate::metrics::GLYPH_METRIC_LEFT_KEY,
                crate::metrics::GLYPH_METRIC_RIGHT_KEY,
            ]
            .iter()
            .any(|k| {
                g.format_specific
                    .get(*k)
                    .and_then(|v| v.as_str())
                    .is_some_and(is_deleted_mk)
            });
            has_glyph_mk
                || g.layers.iter().any(|d| {
                    let has_drawing_mk = [
                        crate::metrics::DRAWING_METRIC_LEFT_KEY,
                        crate::metrics::DRAWING_METRIC_RIGHT_KEY,
                    ]
                    .iter()
                    .any(|k| {
                        d.format_specific
                            .get(*k)
                            .and_then(|v| v.as_str())
                            .is_some_and(is_deleted_mk)
                    });
                    has_drawing_mk
                        || d.shapes.iter().any(|s| match s {
                            Shape::Component(c) => del_set.contains(c.reference.as_str()),
                            _ => false,
                        })
                })
        });
        if needs_edit {
            if let Some(g) = layer.get_glyph_mut(&gname) {
                for k in [
                    crate::metrics::GLYPH_METRIC_LEFT_KEY,
                    crate::metrics::GLYPH_METRIC_RIGHT_KEY,
                ] {
                    if g.format_specific
                        .get(k)
                        .and_then(|v| v.as_str())
                        .is_some_and(is_deleted_mk)
                    {
                        g.format_specific.remove(k);
                    }
                }
                for d in &mut g.layers {
                    for k in [
                        crate::metrics::DRAWING_METRIC_LEFT_KEY,
                        crate::metrics::DRAWING_METRIC_RIGHT_KEY,
                    ] {
                        if d.format_specific
                            .get(k)
                            .and_then(|v| v.as_str())
                            .is_some_and(is_deleted_mk)
                        {
                            d.format_specific.remove(k);
                        }
                    }
                    d.shapes.retain(|s| match s {
                        Shape::Component(c) => !del_set.contains(c.reference.as_str()),
                        _ => true,
                    });
                }
            }
        }
    }

    // 3. Prune kerning groups (tracking emptied groups) and strip affected LTR/RTL pairs.
    let mut rem_left: HashSet<String> = del_set.clone();
    let mut rem_right: HashSet<String> = del_set.clone();
    {
        let first_groups = layer.first_kern_groups_mut();
        let mut empty_keys = Vec::new();
        for (name, members) in first_groups.iter_mut() {
            let before = members.len();
            members.retain(|m| !del_set.contains(m.as_str()));
            if before > 0 && members.is_empty() {
                let k = format!("@{}", name.strip_prefix('@').unwrap_or(name.as_str()));
                rem_left.insert(k);
                empty_keys.push(name.clone());
            }
        }
        for k in empty_keys {
            first_groups.shift_remove(&k);
        }
    }
    {
        let second_groups = layer.second_kern_groups_mut();
        let mut empty_keys = Vec::new();
        for (name, members) in second_groups.iter_mut() {
            let before = members.len();
            members.retain(|m| !del_set.contains(m.as_str()));
            if before > 0 && members.is_empty() {
                let k = format!("@{}", name.strip_prefix('@').unwrap_or(name.as_str()));
                rem_right.insert(k);
                empty_keys.push(name.clone());
            }
        }
        for k in empty_keys {
            second_groups.shift_remove(&k);
        }
    }
    for station in layer.stations_mut() {
        station
            .kerning
            .retain(|(l, r), _| !rem_left.contains(l.as_str()) && !rem_right.contains(r.as_str()));
        station.kerning_rtl.retain(|(l, r), _| {
            !rem_right.contains(l.as_str()) && !rem_left.contains(r.as_str())
        });
    }

    update_ufo_groups(layer, |member| {
        (!del_set.contains(member)).then(|| member.into())
    });

    // 4. Clean OpenType feature classes, features, and prefixes.
    let del_refs: HashSet<&str> = del_set.iter().map(String::as_str).collect();
    let features_changed = {
        let f = layer.features();
        f.classes
            .values()
            .any(|c| strip_deleted_glyph_tokens_from_class_code(&c.code, &del_refs) != c.code)
            || f.features.iter().any(|(_, c)| {
                comment_out_feature_lines_referencing_deleted_glyphs(&c.code, &del_refs) != c.code
            })
            || f.prefixes.values().any(|c| {
                comment_out_feature_lines_referencing_deleted_glyphs(&c.code, &del_refs) != c.code
            })
    };
    if features_changed {
        let features = layer.features_mut();
        for c in features.classes.values_mut() {
            c.code = strip_deleted_glyph_tokens_from_class_code(&c.code, &del_refs);
        }
        for (_, c) in features.features.iter_mut() {
            c.code = comment_out_feature_lines_referencing_deleted_glyphs(&c.code, &del_refs);
        }
        for c in features.prefixes.values_mut() {
            c.code = comment_out_feature_lines_referencing_deleted_glyphs(&c.code, &del_refs);
        }
    }

    Ok(removed_count)
}

/// Canonical import normalization for raw Babelfont JSON drawings:
/// ensures `shapes` array, non-empty drawing `id`, and tagged `master` links
/// (matching `font-import-canonicalization.ts::normalizeImportedDrawings`).
pub fn normalize_imported_drawings_json(font: &mut serde_json::Value) {
    let Some(font_obj) = font.as_object_mut() else {
        return;
    };
    let known_station_ids: HashSet<String> = font_obj
        .get("masters")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(|id| id.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    let Some(glyphs) = font_obj.get_mut("glyphs").and_then(|v| v.as_array_mut()) else {
        return;
    };
    for glyph in glyphs {
        let Some(layers) = glyph.get_mut("layers").and_then(|v| v.as_array_mut()) else {
            continue;
        };
        for drawing in layers {
            let Some(d) = drawing.as_object_mut() else {
                continue;
            };
            if !d.contains_key("shapes") {
                d.insert("shapes".to_string(), serde_json::Value::Array(Vec::new()));
            }
            let needs_id = match d.get("id").and_then(|v| v.as_str()) {
                Some(s) if !s.is_empty() => false,
                _ => true,
            };
            if needs_id {
                d.insert(
                    "id".to_string(),
                    serde_json::Value::String(crate::handles::generate_stable_id()),
                );
            }
            let drawing_id = d
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let is_bg = d
                .get("is_background")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let names_its_station = !is_bg
                && drawing_id
                    .as_deref()
                    .is_some_and(|id| known_station_ids.contains(id));

            match d.get("master").cloned() {
                None => {
                    let next = if names_its_station {
                        serde_json::json!({
                            "type": "DefaultForMaster",
                            "master": drawing_id.unwrap(),
                        })
                    } else {
                        serde_json::json!({ "type": "FreeFloating" })
                    };
                    d.insert("master".to_string(), next);
                }
                Some(serde_json::Value::Null) => {
                    if names_its_station {
                        d.insert(
                            "master".to_string(),
                            serde_json::json!({
                                "type": "DefaultForMaster",
                                "master": drawing_id.unwrap(),
                            }),
                        );
                    }
                }
                Some(serde_json::Value::String(s)) => {
                    if s.is_empty() {
                        if names_its_station {
                            d.insert(
                                "master".to_string(),
                                serde_json::json!({
                                    "type": "DefaultForMaster",
                                    "master": drawing_id.unwrap(),
                                }),
                            );
                        }
                    } else {
                        d.insert(
                            "master".to_string(),
                            serde_json::json!({
                                "type": "DefaultForMaster",
                                "master": s,
                            }),
                        );
                    }
                }
                Some(serde_json::Value::Object(ref rec)) if !rec.contains_key("type") => {
                    let station_id = rec
                        .get("master")
                        .or_else(|| rec.get("DefaultForMaster"))
                        .or_else(|| rec.get("default_for_master"))
                        .and_then(|v| v.as_str());
                    if let Some(sid) = station_id {
                        d.insert(
                            "master".to_string(),
                            serde_json::json!({
                                "type": "DefaultForMaster",
                                "master": sid,
                            }),
                        );
                    } else if let Some(assoc_id) = rec
                        .get("associated_with_master")
                        .or_else(|| rec.get("AssociatedWithMaster"))
                        .and_then(|v| v.as_str())
                    {
                        d.insert(
                            "master".to_string(),
                            serde_json::json!({
                                "type": "AssociatedWithMaster",
                                "master": assoc_id,
                            }),
                        );
                    } else if rec.contains_key("FreeFloating") || rec.is_empty() {
                        d.insert(
                            "master".to_string(),
                            serde_json::json!({ "type": "FreeFloating" }),
                        );
                    }
                }
                _ => {}
            }
        }
    }
}

// ── Feature-Code Delete-Glyph Helpers (shared by delete-glyphs-preflight.ts) ─

const DELETED_GLYPH_COMMENT_MARKER: &str = "[deleted glyph]";

fn is_fea_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

fn strip_fea_comments_and_strings(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            break;
        }
        if b == b'"' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // Safe to copy UTF-8 char
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn contains_word_feature_names(s: &str) -> bool {
    let needle = "featureNames";
    let bytes = s.as_bytes();
    let mut start = 0;
    while let Some(pos) = s[start..].find(needle) {
        let abs = start + pos;
        let end = abs + needle.len();
        let before_ok = abs == 0 || !(bytes[abs - 1].is_ascii_alphanumeric() || bytes[abs - 1] == b'_');
        let after_ok = end == bytes.len() || !(bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_');
        if before_ok && after_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

#[derive(Default)]
struct FeatureNamesScanState {
    depth: usize,
    pending: bool,
}

impl FeatureNamesScanState {
    fn consume_line(&mut self, line: &str) -> bool {
        let stripped = strip_fea_comments_and_strings(line);
        let was_inside = self.depth > 0 || self.pending;
        if !was_inside && contains_word_feature_names(&stripped) {
            self.pending = true;
        }
        let inside = self.depth > 0 || self.pending;
        if !inside {
            return false;
        }
        for ch in stripped.chars() {
            if ch == '{' {
                self.depth += 1;
                self.pending = false;
            } else if ch == '}' {
                self.depth = self.depth.saturating_sub(1);
            }
        }
        was_inside || inside
    }
}

/// Iterate non-comment, non-@class glyph-name tokens in a FEA snippet.
fn visit_fea_glyph_tokens<'a>(code: &'a str, mut f: impl FnMut(&'a str)) {
    let bytes = code.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'@' && i + 1 < bytes.len() && is_fea_ident_char(bytes[i + 1]) {
            i += 1;
            while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                i += 1;
            }
            continue;
        }
        if is_fea_ident_char(b) {
            let start = i;
            while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                i += 1;
            }
            f(&code[start..i]);
            continue;
        }
        i += 1;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlyphDeleteFeatureLine {
    #[serde(rename = "lineNumber")]
    pub line_number: usize,
    pub text: String,
}

pub fn feature_code_references_deleted_glyph(code: &str, deleted: &HashSet<&str>) -> bool {
    if deleted.is_empty() {
        return false;
    }
    let mut found = false;
    visit_fea_glyph_tokens(code, |tok| {
        if deleted.contains(tok) {
            found = true;
        }
    });
    found
}

pub fn count_deleted_glyph_tokens_in_feature_code(code: &str, deleted: &HashSet<&str>) -> usize {
    if deleted.is_empty() {
        return 0;
    }
    let mut state = FeatureNamesScanState::default();
    let mut count = 0usize;
    for line in code.split('\n') {
        if state.consume_line(line) {
            continue;
        }
        visit_fea_glyph_tokens(line, |tok| {
            if deleted.contains(tok) {
                count += 1;
            }
        });
    }
    count
}

pub fn collect_feature_lines_referencing_deleted_glyphs(
    code: &str,
    deleted: &HashSet<&str>,
) -> Vec<GlyphDeleteFeatureLine> {
    let mut out = Vec::new();
    if deleted.is_empty() {
        return out;
    }
    let mut state = FeatureNamesScanState::default();
    for (idx, line) in code.split('\n').enumerate() {
        if state.consume_line(line) {
            continue;
        }
        let body = line.trim();
        if body.is_empty() || body.starts_with('#') {
            continue;
        }
        if feature_code_references_deleted_glyph(line, deleted) {
            out.push(GlyphDeleteFeatureLine {
                line_number: idx + 1,
                text: line.to_string(),
            });
        }
    }
    out
}

pub fn strip_deleted_glyph_tokens_from_class_code(code: &str, deleted: &HashSet<&str>) -> String {
    let bytes = code.as_bytes();
    let mut stripped = String::with_capacity(code.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            let start = i;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            stripped.push_str(&code[start..i]);
            continue;
        }
        if b == b'@' && i + 1 < bytes.len() && is_fea_ident_char(bytes[i + 1]) {
            let start = i;
            i += 1;
            while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                i += 1;
            }
            stripped.push_str(&code[start..i]);
            continue;
        }
        if is_fea_ident_char(b) {
            let start = i;
            while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                i += 1;
            }
            let tok = &code[start..i];
            if !deleted.contains(tok) {
                stripped.push_str(tok);
            }
            continue;
        }
        let ch = code[i..].chars().next().unwrap();
        stripped.push(ch);
        i += ch.len_utf8();
    }
    stripped
        .split('\n')
        .map(|line| {
            let mut collapsed = String::with_capacity(line.len());
            let mut prev_ws = false;
            for ch in line.trim_matches(|c| c == ' ' || c == '\t').chars() {
                if ch == ' ' || ch == '\t' {
                    if !prev_ws {
                        collapsed.push(' ');
                        prev_ws = true;
                    }
                } else {
                    collapsed.push(ch);
                    prev_ws = false;
                }
            }
            collapsed
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn comment_out_feature_lines_referencing_deleted_glyphs(
    code: &str,
    deleted: &HashSet<&str>,
) -> String {
    if code.is_empty() || deleted.is_empty() {
        return code.to_string();
    }
    let mut state = FeatureNamesScanState::default();
    let mut out = Vec::new();
    for line in code.split('\n') {
        if state.consume_line(line) {
            out.push(line.to_string());
            continue;
        }
        let body_start = line
            .find(|c: char| !c.is_whitespace())
            .unwrap_or(line.len());
        let leading = &line[..body_start];
        let body = &line[body_start..];
        if body.is_empty()
            || body.starts_with('#')
            || !feature_code_references_deleted_glyph(body, deleted)
            || body.contains(DELETED_GLYPH_COMMENT_MARKER)
        {
            out.push(line.to_string());
        } else {
            out.push(format!("{leading}# {DELETED_GLYPH_COMMENT_MARKER} {body}"));
        }
    }
    out.join("\n")
}

/// Build a canonical new glyph with a `500.0`-width `DefaultForMaster` drawing
/// for every station in `layer`. Shared by `SessionArena::add_glyph` and browser WASM.
pub fn build_new_glyph_in_layer(
    layer: &FontLayer,
    name: &str,
    category: babelfont::GlyphCategory,
    codepoints: Vec<u32>,
) -> Result<babelfont::Glyph, String> {
    if layer.get_glyph(name).is_some() {
        return Err(format!("Glyph '{name}' already exists"));
    }
    let layers: Vec<babelfont::Layer> = layer
        .stations()
        .iter()
        .map(|s| babelfont::Layer {
            id: Some(if s.id.is_empty() {
                crate::handles::generate_stable_id()
            } else {
                s.id.clone()
            }),
            width: 500.0,
            master: babelfont::LayerType::DefaultForMaster(s.id.clone()),
            ..Default::default()
        })
        .collect();
    Ok(babelfont::Glyph {
        name: SmolStr::new(name),
        category,
        codepoints,
        layers,
        exported: true,
        ..Default::default()
    })
}

/// Build a canonical duplicate of `source_name` named `new_name` (stripping
/// codepoints, assigning globally unique drawing IDs, and remapping
/// `background_layer_id`), returning `(insert_index, cloned_glyph)`.
/// Shared by `SessionArena::duplicate_glyph` and browser WASM.
pub fn build_duplicated_glyph_in_layer(
    layer: &FontLayer,
    source_name: &str,
    new_name: &str,
) -> Result<(usize, babelfont::Glyph), String> {
    if layer.get_glyph(new_name).is_some() {
        return Err(format!("Glyph '{new_name}' already exists"));
    }
    let source_idx = layer
        .glyph_order()
        .iter()
        .position(|n| n.as_str() == source_name)
        .ok_or_else(|| format!("Source glyph '{source_name}' not found"))?;
    let mut cloned = layer
        .get_glyph(source_name)
        .ok_or_else(|| format!("Source glyph '{source_name}' not found"))?
        .clone();
    cloned.name = SmolStr::new(new_name);
    cloned.codepoints.clear();

    let mut used_ids: HashSet<String> = HashSet::new();
    for gname in layer.glyph_order() {
        if let Some(g) = layer.get_glyph(&gname) {
            for l in &g.layers {
                if let Some(ref id) = l.id {
                    used_ids.insert(id.clone());
                }
            }
        }
    }
    let mut id_map: HashMap<String, String> = HashMap::with_capacity(cloned.layers.len());
    for d in &mut cloned.layers {
        let mut new_id = crate::handles::generate_stable_id();
        while !used_ids.insert(new_id.clone()) {
            new_id = crate::handles::generate_stable_id();
        }
        if let Some(old_id) = d.id.take() {
            id_map.insert(old_id, new_id.clone());
        }
        d.id = Some(new_id);
    }
    for d in &mut cloned.layers {
        if let Some(ref old_bg) = d.background_layer_id {
            if let Some(new_bg) = id_map.get(old_bg) {
                d.background_layer_id = Some(new_bg.clone());
            }
        }
    }
    Ok((source_idx + 1, cloned))
}

#[cfg(test)]
mod tests {
    use super::*;
    use babelfont::Font;
    use std::sync::Arc;

    #[test]
    fn cw12_rename_and_delete_follow_ordinary_ufo_groups() {
        use babelfont::convertors::ufo::KEY_GROUPS;
        let mut font = Font::new();
        for name in ["A", "B", "C"] {
            font.glyphs.push(Glyph::new(name));
        }
        font.format_specific.insert(
            KEY_GROUPS.into(),
            serde_json::json!({"caps": ["A", "B"], "one": ["A"]}),
        );
        for id in ["shared", "own"] {
            font.masters
                .push(babelfont::Master::new(id, id, Default::default()));
        }
        font.masters[1]
            .format_specific
            .insert(KEY_GROUPS.into(), serde_json::json!({"caps": ["C", "A"]}));
        let mut layer = FontLayer::from_base(Arc::new(font));

        rename_glyphs_in_layer(&mut layer, &[("A".into(), "B".into()), ("B".into(), "A".into())])
            .unwrap();
        delete_glyphs_in_layer(&mut layer, &["B".into()]).unwrap();
        assert_eq!(
            layer.format_specific().get(KEY_GROUPS),
            Some(&serde_json::json!({"caps": ["A"], "one": []}))
        );
        let stations = layer.stations();
        assert!(!stations[0].format_specific.contains_key(KEY_GROUPS));
        assert_eq!(
            stations[1].format_specific.get(KEY_GROUPS),
            Some(&serde_json::json!({"caps": ["C"]}))
        );
    }

    #[test]
    fn cw23_rename_glyphs_rejects_duplicate_targets() {
        let mut font = Font::new();
        font.glyphs.push(Glyph::new("A"));
        font.glyphs.push(Glyph::new("B"));
        let mut layer = FontLayer::from_base(Arc::new(font));

        let err = rename_glyphs_in_layer(
            &mut layer,
            &[
                ("A".to_string(), "C".to_string()),
                ("B".to_string(), "C".to_string()),
            ],
        )
        .unwrap_err();
        assert!(
            matches!(err, CoreError::InvalidArgument(_)),
            "expected InvalidArgument for duplicate rename targets, got: {err:?}"
        );
    }

    #[test]
    fn cw88_compute_drawing_fingerprint_from_layer_matches_json_exactly() {
        let mut layer = babelfont::Layer::new(600.0);
        layer.id = Some("M1".to_string());
        layer.shapes.push(babelfont::Shape::Component(babelfont::Component {
            reference: SmolStr::new("acute"),
            transform: Default::default(),
            location: Default::default(),
            id: None,
            format_specific: Default::default(),
        }));
        let mut p1 = babelfont::Path::default();
        p1.closed = true;
        p1.nodes.push(babelfont::Node {
            x: 0.0,
            y: 0.0,
            nodetype: babelfont::NodeType::Move,
            smooth: false,
            id: None,
            format_specific: Default::default(),
        });
        p1.nodes.push(babelfont::Node {
            x: 100.0,
            y: 0.0,
            nodetype: babelfont::NodeType::OffCurve,
            smooth: false,
            id: None,
            format_specific: Default::default(),
        });
        p1.nodes.push(babelfont::Node {
            x: 100.0,
            y: 100.0,
            nodetype: babelfont::NodeType::Curve,
            smooth: true,
            id: None,
            format_specific: Default::default(),
        });
        p1.format_specific.insert(
            "fip001-boolean".to_string(),
            serde_json::json!("subtraction"),
        );
        layer.shapes.push(babelfont::Shape::Path(p1));
        let mut p2 = babelfont::Path::default();
        p2.closed = false;
        p2.nodes.push(babelfont::Node {
            x: 10.0,
            y: 20.0,
            nodetype: babelfont::NodeType::QCurve,
            smooth: false,
            id: None,
            format_specific: Default::default(),
        });
        layer.shapes.push(babelfont::Shape::Path(p2));
        layer.anchors.push(babelfont::Anchor {
            x: 200.0,
            y: 500.0,
            name: "top".to_string(),
            id: None,
            format_specific: Default::default(),
        });
        layer.anchors.push(babelfont::Anchor {
            x: 200.0,
            y: 0.0,
            name: "bottom".to_string(),
            id: None,
            format_specific: Default::default(),
        });
        let json_val = serde_json::to_value(&layer).unwrap();
        let expected = compute_drawing_fingerprint_from_json(&json_val).unwrap();
        let actual = compute_drawing_fingerprint_from_layer(&layer);
        assert_eq!(actual, expected);
    }

    #[test]
    fn cw126_outline_compatibility_skips_feature_variation_layers() {
        let mut glyph = Glyph::new("dollar");
        let make_rect = |id: &str, master: babelfont::LayerType, extra_node: bool| -> babelfont::Layer {
            let mut l = babelfont::Layer::new(500.0);
            l.id = Some(id.to_string());
            l.master = master;
            let mut p = babelfont::Path {
                nodes: vec![
                    babelfont::Node { x: 0.0, y: 0.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                    babelfont::Node { x: 100.0, y: 0.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                    babelfont::Node { x: 100.0, y: 100.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                ],
                closed: true,
                ..Default::default()
            };
            if extra_node {
                p.nodes.push(babelfont::Node { x: 0.0, y: 100.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() });
            }
            l.shapes.push(babelfont::Shape::Path(p));
            l
        };
        glyph.layers.push(make_rect("M1", babelfont::LayerType::DefaultForMaster("M1".into()), false));
        glyph.layers.push(make_rect("M2", babelfont::LayerType::DefaultForMaster("M2".into()), false));
        // Add an AssociatedWithMaster feature-variation layer with incompatible topology + location.
        let mut fv = make_rect("FV1", babelfont::LayerType::AssociatedWithMaster("M1".into()), true);
        let mut loc = babelfont::DesignLocation::new();
        loc.insert(babelfont::Tag::new(b"wght"), babelfont::DesignCoord::new(700.0));
        fv.location = Some(loc);
        fv.format_specific.insert(
            babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(),
            serde_json::json!({ "axisRules": [{ "min": 600, "max": 900 }] }),
        );
        assert!(fv.is_feature_variation());
        glyph.layers.push(fv);

        let compat = calculate_outline_compatibility(&glyph);
        assert!(compat.compatible, "CW-126: feature variation layer must not mark base glyph incompatible");
        assert_eq!(compat.drawing_count, 2);
        assert!(compat.incompatible_drawing_ids.is_empty());
    }

    #[test]
    fn cw1_rewrite_feature_code_unterminated_string_trailing_backslash() {
        let mut map = HashMap::new();
        map.insert(SmolStr::new("A"), SmolStr::new("A_renamed"));
        let code_double = "sub A by B; \"unterminated\\";
        assert_eq!(
            rewrite_feature_code_for_rename(code_double, &map),
            "sub A_renamed by B; \"unterminated\\"
        );
        let code_single = "sub A by B; 'unterminated\\";
        assert_eq!(
            rewrite_feature_code_for_rename(code_single, &map),
            "sub A_renamed by B; 'unterminated\\"
        );
        // Trailing backslash on first line followed by another line should still rewrite line 2.
        let code_multiline = "sub A by B; \"unterminated\\\nsub A by C;";
        assert_eq!(
            rewrite_feature_code_for_rename(code_multiline, &map),
            "sub A_renamed by B; \"unterminated\\\nsub A_renamed by C;"
        );
    }

    #[test]
    fn cw49_rename_reaches_glyphs_after_a_context_mark() {
        let map = HashMap::from([
            (SmolStr::new("a"), SmolStr::new("a.new")),
            (SmolStr::new("b"), SmolStr::new("b.new")),
        ]);
        for (code, expected) in [
            ("sub a' b by c;", "sub a.new' b.new by c;"),
            ("sub a' b' by c;", "sub a.new' b.new' by c;"),
            ("sub [a b]' x a;", "sub [a.new b.new]' x a.new;"),
            ("pos x' 10 a' 20 b;", "pos x' 10 a.new' 20 b.new;"),
            ("sub a' lookup L b' b;", "sub a.new' lookup L b.new' b.new;"),
            ("name \"a's b\"; sub a by b;", "name \"a's b\"; sub a.new by b.new;"),
            ("sub a' b; # a' b", "sub a.new' b.new; # a' b"),
        ] {
            assert_eq!(rewrite_feature_code_for_rename(code, &map), expected);
        }
    }
}
