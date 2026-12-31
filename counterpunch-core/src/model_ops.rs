//! Pure-Rust font, designspace, OpenType feature, kerning-group, and contour
//! domain operations shared across `SessionArena` (`counterpunch-py`) and WASM.

use crate::error::{CoreError, CoreResult};
use crate::handles::generate_stable_id;
use crate::kerning_groups::AUTOMATIC_KERNING_GROUPS_KEY;
use crate::layer::{interpolation::interpolate_glyph_layer, FontLayer};
use crate::path_ops::path_boolean::apply_path_boolean;
use babelfont::{
    Axis, Font, Glyph, GlyphCategory, GlyphList, I18NDictionary, Instance, Layer, LayerType,
    Master, MetricType, Node, NodeType, Path, Shape,
};
use chrono::Utc;
use fontdrasil::coords::{DesignCoord, DesignLocation, UserCoord};
use fontdrasil::types::Tag;
use indexmap::IndexMap;
use smol_str::SmolStr;
use std::collections::HashMap;
use std::str::FromStr;

const AXIS_RULES_KEY: &str = "com.glyphsapp.layer.axisRules";

/// Build a blank Babelfont matching the GUI **File → New** template:
/// 1000 UPM (or custom `upm`), one Regular station with standard Latin vertical
/// metrics, `.notdef` with a hollow rectangle, `space` (U+0020), and automatic
/// kerning groups enabled.
pub fn create_blank_font(family_name: Option<&str>, upm: u16) -> Font {
    let upm = if upm == 0 { 1000 } else { upm };
    let station_id = generate_stable_id();

    let mut metrics = IndexMap::new();
    metrics.insert(MetricType::Ascender, 800);
    metrics.insert(MetricType::CapHeight, 700);
    metrics.insert(MetricType::XHeight, 500);
    metrics.insert(MetricType::Descender, -200);

    let mut station_name = I18NDictionary::default();
    station_name.set_default("Regular".to_string());

    let station = Master {
        name: station_name,
        id: station_id.clone(),
        location: DesignLocation::new(),
        active: true,
        guides: Vec::new(),
        metrics,
        kerning: IndexMap::new(),
        kerning_rtl: IndexMap::new(),
        custom_ot_values: Default::default(),
        format_specific: Default::default(),
    };

    let make_rect = |x0: f64, y0: f64, x1: f64, y1: f64, cw: bool| -> Path {
        let pts = if cw {
            [(x0, y0), (x0, y1), (x1, y1), (x1, y0)]
        } else {
            [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
        };
        Path {
            id: Some(generate_stable_id()),
            closed: true,
            nodes: pts
                .into_iter()
                .map(|(x, y)| Node {
                    id: Some(generate_stable_id()),
                    x,
                    y,
                    nodetype: NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                })
                .collect(),
            format_specific: Default::default(),
        }
    };

    let notdef = Glyph {
        name: SmolStr::new(".notdef"),
        production_name: None,
        category: GlyphCategory::Base,
        codepoints: Vec::new(),
        layers: vec![Layer {
            id: Some(generate_stable_id()),
            width: 500.0,
            master: LayerType::DefaultForMaster(station_id.clone()),
            shapes: vec![
                Shape::Path(make_rect(50.0, 0.0, 450.0, 700.0, false)),
                Shape::Path(make_rect(100.0, 50.0, 400.0, 650.0, true)),
            ],
            ..Default::default()
        }],
        exported: true,
        direction: None,
        component_axes: Vec::new(),
        format_specific: Default::default(),
    };

    let space = Glyph {
        name: SmolStr::new("space"),
        production_name: None,
        category: GlyphCategory::Base,
        codepoints: vec![0x0020],
        layers: vec![Layer {
            id: Some(generate_stable_id()),
            width: 250.0,
            master: LayerType::DefaultForMaster(station_id),
            ..Default::default()
        }],
        exported: true,
        direction: None,
        component_axes: Vec::new(),
        format_specific: Default::default(),
    };

    let mut names = babelfont::Names::default();
    names
        .family_name
        .set_default(family_name.unwrap_or("New Font").to_string());

    let mut format_specific = babelfont::FormatSpecific::default();
    format_specific.insert(
        AUTOMATIC_KERNING_GROUPS_KEY.to_string(),
        serde_json::Value::Bool(true),
    );

    Font {
        upm,
        version: (1, 0),
        axes: Vec::new(),
        cross_axis_mappings: Vec::new(),
        instances: Vec::new(),
        masters: vec![station],
        glyphs: GlyphList(vec![notdef, space]),
        note: None,
        date: Utc::now(),
        names,
        custom_ot_values: Default::default(),
        variation_sequences: Default::default(),
        features: Default::default(),
        first_kern_groups: IndexMap::new(),
        second_kern_groups: IndexMap::new(),
        format_specific,
        source: None,
    }
}

// ── Axis operations ──────────────────────────────────────────────────────────

fn axis_id_of(axis: &Axis) -> Option<&str> {
    axis.format_specific
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
}

pub fn find_axis_index(axes: &[Axis], tag_or_id: &str) -> Option<usize> {
    axes.iter()
        .position(|a| axis_id_of(a) == Some(tag_or_id) || a.tag.to_string() == tag_or_id)
}

fn remap_axis_rules_value(
    rules: &serde_json::Value,
    old_to_new: &HashMap<usize, usize>,
    new_axis_count: usize,
) -> Option<serde_json::Value> {
    let arr = rules.as_array()?;
    let mut out = vec![serde_json::json!({}); new_axis_count];
    let mut any_rule = false;
    for (old_idx, entry) in arr.iter().enumerate() {
        if let Some(&new_idx) = old_to_new.get(&old_idx) {
            if new_idx < new_axis_count {
                if entry.as_object().is_some_and(|o| !o.is_empty()) {
                    any_rule = true;
                }
                out[new_idx] = entry.clone();
            }
        }
    }
    if any_rule {
        Some(serde_json::Value::Array(out))
    } else {
        None
    }
}

fn remap_all_glyph_axis_rules(
    layer: &mut FontLayer,
    old_to_new: &HashMap<usize, usize>,
    new_axis_count: usize,
) {
    let order = layer.glyph_order();
    for glyph_name in order {
        let needs_edit = layer.get_glyph(&glyph_name).is_some_and(|g| {
            g.layers
                .iter()
                .any(|d| d.format_specific.contains_key(AXIS_RULES_KEY))
        });
        if !needs_edit {
            continue;
        }
        if let Some(glyph) = layer.get_glyph_mut(&glyph_name) {
            for d in &mut glyph.layers {
                if let Some(existing) = d.format_specific.get(AXIS_RULES_KEY).cloned() {
                    match remap_axis_rules_value(&existing, old_to_new, new_axis_count) {
                        Some(remapped) => {
                            d.format_specific.insert(AXIS_RULES_KEY.to_string(), remapped);
                        }
                        None => {
                            d.format_specific.remove(AXIS_RULES_KEY);
                        }
                    }
                }
            }
        }
    }
}

fn remove_tag_from_location(loc: &mut DesignLocation, tag: Tag) -> bool {
    if !loc.iter().any(|(t, _)| *t == tag) {
        return false;
    }
    let kept: Vec<(Tag, DesignCoord)> = loc
        .iter()
        .filter(|(t, _)| **t != tag)
        .map(|(t, v)| (*t, *v))
        .collect();
    *loc = kept.into_iter().collect();
    true
}

fn rename_tag_in_location(loc: &mut DesignLocation, old_tag: Tag, new_tag: Tag) -> bool {
    if !loc.iter().any(|(t, _)| *t == old_tag) {
        return false;
    }
    let updated: Vec<(Tag, DesignCoord)> = loc
        .iter()
        .map(|(t, v)| (if *t == old_tag { new_tag } else { *t }, *v))
        .collect();
    *loc = updated.into_iter().collect();
    true
}

/// Remove an axis by ID or tag, cleaning up station/instance/drawing locations
/// and remapping feature-variation `axisRules` indices across all glyphs.
pub fn remove_axis_in_layer(layer: &mut FontLayer, tag_or_id: &str) -> CoreResult<()> {
    let idx = find_axis_index(layer.axes(), tag_or_id)
        .ok_or_else(|| CoreError::AxisNotFound(tag_or_id.to_string()))?;
    let removed = layer.axes_mut().remove(idx);
    let old_count = layer.axes().len() + 1;
    let new_count = layer.axes().len();
    let tag = removed.tag;

    for station in layer.stations_mut() {
        remove_tag_from_location(&mut station.location, tag);
    }
    for instance in layer.instances_mut() {
        remove_tag_from_location(&mut instance.location, tag);
    }
    let order = layer.glyph_order();
    for glyph_name in order {
        let needs_edit = layer.get_glyph(&glyph_name).is_some_and(|g| {
            g.layers.iter().any(|d| {
                d.location
                    .as_ref()
                    .is_some_and(|loc| loc.iter().any(|(t, _)| *t == tag))
            })
        });
        if needs_edit {
            if let Some(glyph) = layer.get_glyph_mut(&glyph_name) {
                for d in &mut glyph.layers {
                    if let Some(loc) = d.location.as_mut() {
                        remove_tag_from_location(loc, tag);
                    }
                }
            }
        }
    }

    let mut old_to_new = HashMap::new();
    for old_i in 0..old_count {
        if old_i < idx {
            old_to_new.insert(old_i, old_i);
        } else if old_i > idx {
            old_to_new.insert(old_i, old_i - 1);
        }
    }
    remap_all_glyph_axis_rules(layer, &old_to_new, new_count);
    Ok(())
}

/// Reorder axes to match `tags_or_ids` (must be a permutation of existing axes)
/// and remap feature-variation `axisRules` indices across all glyphs.
pub fn reorder_axes_in_layer(layer: &mut FontLayer, tags_or_ids: &[String]) -> CoreResult<()> {
    let current_len = layer.axes().len();
    if tags_or_ids.len() != current_len {
        return Err(CoreError::InvalidArgument(format!(
            "reorder_axes expected {current_len} axes, got {}",
            tags_or_ids.len()
        )));
    }
    let mut new_order_indices = Vec::with_capacity(current_len);
    let mut seen = vec![false; current_len];
    for key in tags_or_ids {
        let idx = find_axis_index(layer.axes(), key)
            .ok_or_else(|| CoreError::AxisNotFound(key.clone()))?;
        if seen[idx] {
            return Err(CoreError::InvalidArgument(format!(
                "Duplicate axis '{key}' in reorder_axes"
            )));
        }
        seen[idx] = true;
        new_order_indices.push(idx);
    }

    let old_axes = layer.axes().to_vec();
    let mut old_to_new = HashMap::new();
    let mut reordered = Vec::with_capacity(current_len);
    for (new_idx, old_idx) in new_order_indices.into_iter().enumerate() {
        old_to_new.insert(old_idx, new_idx);
        reordered.push(old_axes[old_idx].clone());
    }
    *layer.axes_mut() = reordered;
    remap_all_glyph_axis_rules(layer, &old_to_new, current_len);
    Ok(())
}

#[derive(Debug, Clone, Default)]
pub struct AxisUpdate {
    pub name: Option<I18NDictionary>,
    pub tag: Option<String>,
    pub min: Option<f64>,
    pub default: Option<f64>,
    pub max: Option<f64>,
    pub hidden: Option<bool>,
    /// `Some(None)` clears the map; `Some(Some(pairs))` replaces it.
    pub map: Option<Option<Vec<(f64, f64)>>>,
}

/// Update axis metadata. When `tag` changes, rewrites station, instance, and
/// drawing locations referencing the old tag.
pub fn update_axis_in_layer(
    layer: &mut FontLayer,
    tag_or_id: &str,
    update: AxisUpdate,
) -> CoreResult<()> {
    let idx = find_axis_index(layer.axes(), tag_or_id)
        .ok_or_else(|| CoreError::AxisNotFound(tag_or_id.to_string()))?;

    let new_tag_parsed = match &update.tag {
        Some(raw) => {
            let parsed = Tag::from_str(raw)
                .map_err(|e| CoreError::InvalidArgument(format!("Invalid axis tag '{raw}': {e}")))?;
            if layer
                .axes()
                .iter()
                .enumerate()
                .any(|(i, a)| i != idx && a.tag == parsed)
            {
                return Err(CoreError::InvalidArgument(format!(
                    "Axis with tag '{raw}' already exists"
                )));
            }
            Some(parsed)
        }
        None => None,
    };

    let old_tag = layer.axes()[idx].tag;
    {
        let axis = &mut layer.axes_mut()[idx];
        if let Some(name) = update.name {
            axis.name = name;
        }
        if let Some(tag) = new_tag_parsed {
            axis.tag = tag;
        }
        if let Some(min) = update.min {
            axis.min = Some(UserCoord::new(min));
        }
        if let Some(default) = update.default {
            axis.default = Some(UserCoord::new(default));
        }
        if let Some(max) = update.max {
            axis.max = Some(UserCoord::new(max));
        }
        if let Some(hidden) = update.hidden {
            axis.hidden = hidden;
        }
        if let Some(map_opt) = update.map {
            axis.map = map_opt.map(|mut pairs| {
                pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
                pairs
                    .into_iter()
                    .map(|(u, d)| (UserCoord::new(u), DesignCoord::new(d)))
                    .collect()
            });
        }
    }

    if let Some(new_tag) = new_tag_parsed {
        if new_tag != old_tag {
            for station in layer.stations_mut() {
                rename_tag_in_location(&mut station.location, old_tag, new_tag);
            }
            for instance in layer.instances_mut() {
                rename_tag_in_location(&mut instance.location, old_tag, new_tag);
            }
            let order = layer.glyph_order();
            for glyph_name in order {
                let needs_edit = layer.get_glyph(&glyph_name).is_some_and(|g| {
                    g.layers.iter().any(|d| {
                        d.location
                            .as_ref()
                            .is_some_and(|loc| loc.iter().any(|(t, _)| *t == old_tag))
                    })
                });
                if needs_edit {
                    if let Some(glyph) = layer.get_glyph_mut(&glyph_name) {
                        for d in &mut glyph.layers {
                            if let Some(loc) = d.location.as_mut() {
                                rename_tag_in_location(loc, old_tag, new_tag);
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

// ── Station & Instance operations ────────────────────────────────────────────

/// Reorder stations to match `station_ids` (must be a permutation of existing stations).
pub fn reorder_stations_in_layer(layer: &mut FontLayer, station_ids: &[String]) -> CoreResult<()> {
    let current = layer.stations();
    if station_ids.len() != current.len() {
        return Err(CoreError::InvalidArgument(format!(
            "reorder_stations expected {} stations, got {}",
            current.len(),
            station_ids.len()
        )));
    }
    let mut by_id: HashMap<&str, usize> = HashMap::with_capacity(current.len());
    for (i, s) in current.iter().enumerate() {
        by_id.insert(s.id.as_str(), i);
    }
    let mut seen = vec![false; current.len()];
    let mut reordered = Vec::with_capacity(current.len());
    for sid in station_ids {
        let &idx = by_id
            .get(sid.as_str())
            .ok_or_else(|| CoreError::StationNotFound(sid.clone()))?;
        if seen[idx] {
            return Err(CoreError::InvalidArgument(format!(
                "Duplicate station ID '{sid}' in reorder_stations"
            )));
        }
        seen[idx] = true;
        reordered.push(current[idx].clone());
    }
    *layer.stations_mut() = reordered;
    Ok(())
}

pub fn parse_design_location(entries: &[(String, f64)]) -> CoreResult<DesignLocation> {
    let mut loc = DesignLocation::new();
    for (tag_str, val) in entries {
        if !val.is_finite() {
            return Err(CoreError::InvalidArgument(format!(
                "Non-finite coordinate for axis '{tag_str}'"
            )));
        }
        let tag = Tag::from_str(tag_str)
            .map_err(|e| CoreError::InvalidArgument(format!("Invalid axis tag '{tag_str}': {e}")))?;
        loc.insert(tag, DesignCoord::new(*val));
    }
    Ok(loc)
}

pub fn add_instance_in_layer(
    layer: &mut FontLayer,
    name: I18NDictionary,
    location: DesignLocation,
    linked_style: Option<String>,
    requested_id: Option<String>,
) -> CoreResult<String> {
    let id = requested_id
        .filter(|s| !s.is_empty())
        .unwrap_or_else(generate_stable_id);
    if layer.instances().iter().any(|i| i.id == id) {
        return Err(CoreError::InvalidArgument(format!(
            "Instance with ID '{id}' already exists"
        )));
    }
    layer.instances_mut().push(Instance {
        id: id.clone(),
        name,
        location,
        custom_names: Default::default(),
        variable: false,
        linked_style,
        format_specific: Default::default(),
    });
    Ok(id)
}

pub fn remove_instance_in_layer(layer: &mut FontLayer, instance_id: &str) -> CoreResult<()> {
    let instances = layer.instances_mut();
    let idx = instances
        .iter()
        .position(|i| i.id == instance_id)
        .ok_or_else(|| CoreError::InvalidArgument(format!("Instance not found: {instance_id}")))?;
    instances.remove(idx);
    Ok(())
}

pub fn reorder_instances_in_layer(layer: &mut FontLayer, instance_ids: &[String]) -> CoreResult<()> {
    let current = layer.instances();
    if instance_ids.len() != current.len() {
        return Err(CoreError::InvalidArgument(format!(
            "reorder_instances expected {} instances, got {}",
            current.len(),
            instance_ids.len()
        )));
    }
    let mut by_id: HashMap<&str, usize> = HashMap::with_capacity(current.len());
    for (i, inst) in current.iter().enumerate() {
        by_id.insert(inst.id.as_str(), i);
    }
    let mut seen = vec![false; current.len()];
    let mut reordered = Vec::with_capacity(current.len());
    for iid in instance_ids {
        let &idx = by_id
            .get(iid.as_str())
            .ok_or_else(|| CoreError::InvalidArgument(format!("Instance not found: {iid}")))?;
        if seen[idx] {
            return Err(CoreError::InvalidArgument(format!(
                "Duplicate instance ID '{iid}' in reorder_instances"
            )));
        }
        seen[idx] = true;
        reordered.push(current[idx].clone());
    }
    *layer.instances_mut() = reordered;
    Ok(())
}

pub fn update_instance_in_layer(
    layer: &mut FontLayer,
    instance_id: &str,
    name: Option<I18NDictionary>,
    location: Option<DesignLocation>,
    linked_style: Option<Option<String>>,
) -> CoreResult<()> {
    let instances = layer.instances_mut();
    let inst = instances
        .iter_mut()
        .find(|i| i.id == instance_id)
        .ok_or_else(|| CoreError::InvalidArgument(format!("Instance not found: {instance_id}")))?;
    if let Some(n) = name {
        inst.name = n;
    }
    if let Some(loc) = location {
        inst.location = loc;
    }
    if let Some(ls) = linked_style {
        inst.linked_style = ls;
    }
    Ok(())
}

// ── OpenType Features operations ─────────────────────────────────────────────

fn is_fea_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

/// Rewrite `@old_name` references to `@new_name` in AFDKO feature code,
/// skipping `#` line comments and respecting FEA identifier boundaries.
pub fn rename_fea_class_references(code: &str, old_name: &str, new_name: &str) -> String {
    if old_name.is_empty() || old_name == new_name {
        return code.to_string();
    }
    let needle = format!("@{old_name}");
    let replacement = format!("@{new_name}");
    let mut out = String::with_capacity(code.len());
    for (line_idx, line) in code.split('\n').enumerate() {
        if line_idx > 0 {
            out.push('\n');
        }
        let comment_pos = line.find('#').unwrap_or(line.len());
        let code_part = &line[..comment_pos];
        let comment_part = &line[comment_pos..];

        let bytes = code_part.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if code_part[i..].starts_with(&needle) {
                let before_ok = i == 0 || !is_fea_ident_char(bytes[i - 1]);
                let end = i + needle.len();
                let after_ok = end == bytes.len() || !is_fea_ident_char(bytes[end]);
                if before_ok && after_ok {
                    out.push_str(&replacement);
                    i = end;
                    continue;
                }
            }
            let ch = code_part[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out.push_str(comment_part);
    }
    out
}

pub fn set_feature_class_in_layer(
    layer: &mut FontLayer,
    name: &str,
    code: String,
    automatic: bool,
) -> CoreResult<()> {
    let key = name.trim().trim_start_matches('@');
    if key.is_empty() {
        return Err(CoreError::InvalidArgument("Feature class name cannot be empty".into()));
    }
    let features = layer.features_mut();
    if let Some(entry) = features.classes.get_mut(key) {
        entry.code = code;
        entry.automatic = automatic;
    } else {
        let entry = serde_json::from_value(serde_json::json!({
            "code": code,
            "automatic": automatic,
        }))
        .map_err(|e| CoreError::Serialization(e.to_string()))?;
        features.classes.insert(SmolStr::new(key), entry);
    }
    Ok(())
}

pub fn remove_feature_class_in_layer(layer: &mut FontLayer, name: &str) -> CoreResult<()> {
    let key = name.trim().trim_start_matches('@');
    if layer.features_mut().classes.shift_remove(key).is_none() {
        return Err(CoreError::InvalidArgument(format!("Feature class not found: {key}")));
    }
    Ok(())
}

pub fn rename_feature_class_in_layer(
    layer: &mut FontLayer,
    old_name: &str,
    new_name: &str,
) -> CoreResult<()> {
    let old_key = old_name.trim().trim_start_matches('@');
    let new_key = new_name.trim().trim_start_matches('@');
    if new_key.is_empty() {
        return Err(CoreError::InvalidArgument("New feature class name cannot be empty".into()));
    }
    if old_key == new_key {
        return Ok(());
    }
    let features = layer.features_mut();
    if !features.classes.contains_key(old_key) {
        return Err(CoreError::InvalidArgument(format!("Feature class not found: {old_key}")));
    }
    if features.classes.contains_key(new_key) {
        return Err(CoreError::InvalidArgument(format!(
            "Feature class already exists: {new_key}"
        )));
    }
    let mut next_classes = IndexMap::with_capacity(features.classes.len());
    for (k, mut v) in features.classes.drain(..) {
        v.code = rename_fea_class_references(&v.code, old_key, new_key);
        if k.as_str() == old_key {
            next_classes.insert(SmolStr::new(new_key), v);
        } else {
            next_classes.insert(k, v);
        }
    }
    features.classes = next_classes;
    for (_, v) in features.prefixes.iter_mut() {
        v.code = rename_fea_class_references(&v.code, old_key, new_key);
    }
    for (_, v) in features.features.iter_mut() {
        v.code = rename_fea_class_references(&v.code, old_key, new_key);
    }
    Ok(())
}

pub fn set_feature_prefix_in_layer(
    layer: &mut FontLayer,
    name: &str,
    code: String,
    automatic: bool,
) -> CoreResult<()> {
    let key = name.trim();
    if key.is_empty() {
        return Err(CoreError::InvalidArgument("Feature prefix name cannot be empty".into()));
    }
    let features = layer.features_mut();
    if let Some(entry) = features.prefixes.get_mut(key) {
        entry.code = code;
        entry.automatic = automatic;
    } else {
        let entry = serde_json::from_value(serde_json::json!({
            "code": code,
            "automatic": automatic,
        }))
        .map_err(|e| CoreError::Serialization(e.to_string()))?;
        features.prefixes.insert(SmolStr::new(key), entry);
    }
    Ok(())
}

pub fn remove_feature_prefix_in_layer(layer: &mut FontLayer, name: &str) -> CoreResult<()> {
    let key = name.trim();
    if layer.features_mut().prefixes.shift_remove(key).is_none() {
        return Err(CoreError::InvalidArgument(format!("Feature prefix not found: {key}")));
    }
    Ok(())
}

pub fn rename_feature_prefix_in_layer(
    layer: &mut FontLayer,
    old_name: &str,
    new_name: &str,
) -> CoreResult<()> {
    let old_key = old_name.trim();
    let new_key = new_name.trim();
    if new_key.is_empty() {
        return Err(CoreError::InvalidArgument("New feature prefix name cannot be empty".into()));
    }
    if old_key == new_key {
        return Ok(());
    }
    let features = layer.features_mut();
    if !features.prefixes.contains_key(old_key) {
        return Err(CoreError::InvalidArgument(format!("Feature prefix not found: {old_key}")));
    }
    if features.prefixes.contains_key(new_key) {
        return Err(CoreError::InvalidArgument(format!(
            "Feature prefix already exists: {new_key}"
        )));
    }
    let mut next_prefixes = IndexMap::with_capacity(features.prefixes.len());
    for (k, v) in features.prefixes.drain(..) {
        if k.as_str() == old_key {
            next_prefixes.insert(SmolStr::new(new_key), v);
        } else {
            next_prefixes.insert(k, v);
        }
    }
    features.prefixes = next_prefixes;
    Ok(())
}

pub fn add_feature_in_layer(
    layer: &mut FontLayer,
    tag: &str,
    code: String,
    automatic: bool,
    index: Option<usize>,
) -> CoreResult<usize> {
    let tag_trimmed = tag.trim();
    if tag_trimmed.is_empty() {
        return Err(CoreError::InvalidArgument("Feature tag cannot be empty".into()));
    }
    let entry = serde_json::from_value(serde_json::json!({
        "code": code,
        "automatic": automatic,
    }))
    .map_err(|e| CoreError::Serialization(e.to_string()))?;
    let item = (SmolStr::new(tag_trimmed), entry);
    let list = &mut layer.features_mut().features;
    let insert_at = match index {
        Some(i) if i <= list.len() => i,
        _ => list.len(),
    };
    list.insert(insert_at, item);
    Ok(insert_at)
}

pub fn set_feature_in_layer(
    layer: &mut FontLayer,
    index: usize,
    tag: Option<String>,
    code: Option<String>,
    automatic: Option<bool>,
) -> CoreResult<()> {
    let list = &mut layer.features_mut().features;
    let entry = list
        .get_mut(index)
        .ok_or_else(|| CoreError::InvalidArgument(format!("Feature index {index} out of range")))?;
    if let Some(t) = tag {
        let trimmed = t.trim();
        if trimmed.is_empty() {
            return Err(CoreError::InvalidArgument("Feature tag cannot be empty".into()));
        }
        entry.0 = SmolStr::new(trimmed);
    }
    if let Some(c) = code {
        entry.1.code = c;
    }
    if let Some(a) = automatic {
        entry.1.automatic = a;
    }
    Ok(())
}

pub fn remove_feature_in_layer(layer: &mut FontLayer, index: usize) -> CoreResult<()> {
    let list = &mut layer.features_mut().features;
    if index >= list.len() {
        return Err(CoreError::InvalidArgument(format!(
            "Feature index {index} out of range"
        )));
    }
    list.remove(index);
    Ok(())
}

pub fn reorder_features_in_layer(layer: &mut FontLayer, indices: &[usize]) -> CoreResult<()> {
    let current_len = layer.features().features.len();
    if indices.len() != current_len {
        return Err(CoreError::InvalidArgument(format!(
            "reorder_features expected {current_len} indices, got {}",
            indices.len()
        )));
    }
    let mut seen = vec![false; current_len];
    for &idx in indices {
        if idx >= current_len || seen[idx] {
            return Err(CoreError::InvalidArgument(format!(
                "Invalid or duplicate feature index {idx}"
            )));
        }
        seen[idx] = true;
    }
    let old = layer.features().features.clone();
    layer.features_mut().features = indices.iter().map(|&i| old[i].clone()).collect();
    Ok(())
}

// ── Kerning group deletion ───────────────────────────────────────────────────

/// Delete a kerning group and remove every referencing LTR/RTL kerning pair
/// across all stations. Returns the number of kerning pairs removed.
pub fn delete_kerning_group_in_layer(
    layer: &mut FontLayer,
    is_first: bool,
    group_name: &str,
) -> CoreResult<usize> {
    let bare = group_name.trim().trim_start_matches('@');
    if bare.is_empty() {
        return Err(CoreError::InvalidArgument("Kerning group name cannot be empty".into()));
    }
    let existed = if is_first {
        layer.first_kern_groups_mut().shift_remove(bare).is_some()
    } else {
        layer.second_kern_groups_mut().shift_remove(bare).is_some()
    };
    if !existed {
        return Err(CoreError::InvalidArgument(format!(
            "Kerning group '{bare}' not found"
        )));
    }
    let at_name = format!("@{bare}");
    let mut removed_pairs = 0usize;
    for station in layer.stations_mut() {
        let before = station.kerning.len();
        station.kerning.retain(|(left, right), _| {
            if is_first {
                left.as_str() != at_name
            } else {
                right.as_str() != at_name
            }
        });
        removed_pairs += before - station.kerning.len();

        let before_rtl = station.kerning_rtl.len();
        station.kerning_rtl.retain(|(first, second), _| {
            if is_first {
                first.as_str() != at_name
            } else {
                second.as_str() != at_name
            }
        });
        removed_pairs += before_rtl - station.kerning_rtl.len();
    }
    Ok(removed_pairs)
}

// ── Path & Drawing geometry operations ───────────────────────────────────────

/// What a node that isn’t a `QCurve` ends after `off_count` handles. Two
/// handles before a `QCurve` are two quadratic segments and stay so.
fn curve_type(off_count: usize) -> NodeType {
    if off_count == 2 {
        NodeType::Curve
    } else {
        NodeType::QCurve
    }
}

/// Normalize on-curve node types based on their incoming off-curve count,
/// preserving `QCurve` where present and setting `Move` on open-path start.
pub fn normalize_path_nodes(path: &mut Path) {
    let n = path.nodes.len();
    if n == 0 {
        return;
    }
    if !path.closed {
        if path.nodes[0].nodetype != NodeType::OffCurve {
            path.nodes[0].nodetype = NodeType::Move;
            path.nodes[0].smooth = false;
        }
        let mut off_count = 0usize;
        for i in 1..n {
            if path.nodes[i].nodetype == NodeType::OffCurve {
                off_count += 1;
            } else {
                if off_count == 0 {
                    path.nodes[i].nodetype = NodeType::Line;
                } else if path.nodes[i].nodetype != NodeType::QCurve {
                    path.nodes[i].nodetype = curve_type(off_count);
                }
                off_count = 0;
            }
        }
        return;
    }

    // Closed path: find last on-curve node to seed incoming off-curve count for node 0.
    let Some(last_on) = (0..n).rev().find(|&i| path.nodes[i].nodetype != NodeType::OffCurve) else {
        return;
    };
    let mut off_count = n - 1 - last_on;
    for i in 0..n {
        if path.nodes[i].nodetype == NodeType::OffCurve {
            off_count += 1;
        } else {
            if off_count == 0 {
                path.nodes[i].nodetype = NodeType::Line;
            } else if path.nodes[i].nodetype != NodeType::QCurve {
                path.nodes[i].nodetype = curve_type(off_count);
            }
            off_count = 0;
        }
    }
}

/// Reverse the contour direction of `path` (closed or open), matching
/// `reversePathNodeArray` in the GUI outline editor.
pub fn reverse_path(path: &mut Path) {
    if path.nodes.len() < 2 {
        return;
    }
    // The node a run of handles began at now ends it, and takes over the type
    // that says what the handles mean. The first node of an open path begins
    // the first run; that of a closed path also ends the last one.
    let on_curve: Vec<usize> = (0..path.nodes.len())
        .filter(|&i| path.nodes[i].nodetype != NodeType::OffCurve)
        .collect();
    let types: Vec<NodeType> = on_curve.iter().map(|&i| path.nodes[i].nodetype).collect();
    for (run, &start) in on_curve.iter().enumerate() {
        path.nodes[start].nodetype = types[(run + 1) % types.len()];
    }
    if path.closed {
        path.nodes[1..].reverse();
    } else {
        path.nodes.reverse();
    }
    normalize_path_nodes(path);
}

/// Rotate a closed path so `node_index` (which must be an on-curve node)
/// becomes index 0.
pub fn set_path_start_node(path: &mut Path, node_index: usize) -> CoreResult<()> {
    if !path.closed {
        return Err(CoreError::InvalidArgument(
            "Cannot set start node on an open path".into(),
        ));
    }
    if node_index >= path.nodes.len() {
        return Err(CoreError::NodeNotFound(format!(
            "Node index {node_index} out of range"
        )));
    }
    if path.nodes[node_index].nodetype == NodeType::OffCurve {
        return Err(CoreError::InvalidArgument(
            "Start node must be an on-curve node".into(),
        ));
    }
    if node_index > 0 {
        path.nodes.rotate_left(node_index);
        normalize_path_nodes(path);
    }
    Ok(())
}

/// Apply a 2D affine matrix `[xx, xy, yx, yy, dx, dy]` (matching `kurbo::Affine`)
/// to all nodes of `path`.
pub fn transform_path(path: &mut Path, affine: [f64; 6]) {
    let aff = kurbo::Affine::new(affine);
    for node in &mut path.nodes {
        let p = aff * kurbo::Point::new(node.x, node.y);
        node.x = p.x;
        node.y = p.y;
    }
}

/// `affine`, which is about the origin the drawing shows, for the coordinates
/// the drawing stores: those leave its `offset` out.
pub fn affine_for_stored(drawing: &Layer, affine: [f64; 6]) -> [f64; 6] {
    let offset = crate::metrics::drawing_offset(drawing);
    let [xx, xy, yx, yy, dx, dy] = affine;
    [xx, xy, yx, yy, dx + (xx - 1.0) * offset, dy + xy * offset]
}

/// Apply a 2D affine matrix `[xx, xy, yx, yy, dx, dy]` to all paths, components,
/// and anchors of `drawing`.
pub fn transform_drawing(drawing: &mut Layer, affine: [f64; 6]) {
    let affine = affine_for_stored(drawing, affine);
    let aff = kurbo::Affine::new(affine);
    for shape in &mut drawing.shapes {
        match shape {
            Shape::Path(path) => transform_path(path, affine),
            Shape::Component(comp) => {
                let composed = aff * comp.transform.as_affine();
                comp.transform = babelfont::DecomposedAffine::from(composed);
            }
            _ => {}
        }
    }
    for anchor in &mut drawing.anchors {
        let p = aff * kurbo::Point::new(anchor.x, anchor.y);
        anchor.x = p.x;
        anchor.y = p.y;
    }
}

/// Run a destructive boolean operation (`union` / `remove_overlaps`, `difference`,
/// `intersection`, `xor`) on the selected paths (or all paths if `shape_indices`
/// is `None`) in a drawing, replacing them with the resulting paths.
pub fn apply_drawing_boolean(
    drawing: &mut Layer,
    op_name: &str,
    shape_indices: Option<&[usize]>,
) -> CoreResult<usize> {
    let normalized_op = match op_name.to_ascii_lowercase().as_str() {
        "union" | "removeoverlaps" | "remove_overlaps" => "union",
        "difference" | "subtract" => "difference",
        "intersection" | "intersect" => "intersection",
        "xor" | "exclusion" => "xor",
        other => {
            return Err(CoreError::InvalidArgument(format!(
                "Unknown boolean operation '{other}'"
            )))
        }
    };

    let target_indices: Vec<usize> = match shape_indices {
        Some(idxs) => {
            let mut out = Vec::with_capacity(idxs.len());
            for &idx in idxs {
                if idx >= drawing.shapes.len() {
                    return Err(CoreError::ShapeNotFound(format!(
                        "Shape index {idx} out of range"
                    )));
                }
                if !matches!(drawing.shapes[idx], Shape::Path(_)) {
                    return Err(CoreError::InvalidArgument(format!(
                        "Shape index {idx} is not a path"
                    )));
                }
                if !out.contains(&idx) {
                    out.push(idx);
                }
            }
            out
        }
        None => drawing
            .shapes
            .iter()
            .enumerate()
            .filter_map(|(i, s)| matches!(s, Shape::Path(_)).then_some(i))
            .collect(),
    };

    if target_indices.is_empty() {
        return Ok(0);
    }

    let input_paths: Vec<&Path> = target_indices
        .iter()
        .filter_map(|&i| match &drawing.shapes[i] {
            Shape::Path(p) => Some(p),
            _ => None,
        })
        .collect();
    let paths_json = serde_json::to_string(&input_paths)
        .map_err(|e| CoreError::Serialization(e.to_string()))?;
    let out_json = apply_path_boolean(normalized_op, &paths_json)
        .map_err(CoreError::InvalidArgument)?;
    let mut result_paths: Vec<Path> = serde_json::from_str(&out_json)
        .map_err(|e| CoreError::Serialization(e.to_string()))?;
    for p in &mut result_paths {
        if p.id.is_none() {
            p.id = Some(generate_stable_id());
        }
        for n in &mut p.nodes {
            if n.id.is_none() {
                n.id = Some(generate_stable_id());
            }
        }
    }

    let first_idx = *target_indices.iter().min().unwrap();
    let remove_set: std::collections::HashSet<usize> = target_indices.into_iter().collect();
    let mut new_shapes = Vec::with_capacity(drawing.shapes.len() + result_paths.len());
    let mut inserted = false;
    for (i, shape) in drawing.shapes.drain(..).enumerate() {
        if i == first_idx {
            for p in result_paths.drain(..) {
                new_shapes.push(Shape::Path(p));
            }
            inserted = true;
        }
        if !remove_set.contains(&i) {
            new_shapes.push(shape);
        }
    }
    if !inserted {
        for p in result_paths {
            new_shapes.push(Shape::Path(p));
        }
    }
    let count = new_shapes
        .iter()
        .filter(|s| matches!(s, Shape::Path(_)))
        .count();
    drawing.shapes = new_shapes;
    Ok(count)
}

/// Reinterpolate a single drawing in `glyph_name` from the glyph's other
/// station drawings at this drawing's location.
pub fn reinterpolate_drawing_in_layer(
    layer: &mut FontLayer,
    glyph_name: &str,
    drawing_id: &str,
) -> CoreResult<()> {
    let glyph = layer
        .get_glyph(glyph_name)
        .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?
        .clone();
    let target_idx = glyph
        .layers
        .iter()
        .position(|d| d.id.as_deref() == Some(drawing_id))
        .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
    let target = &glyph.layers[target_idx];

    // Resolve target location in designspace
    let mut target_loc = DesignLocation::new();
    if let Some(loc) = &target.location {
        target_loc = loc.clone();
    } else if let LayerType::DefaultForMaster(sid) | LayerType::AssociatedWithMaster(sid) =
        &target.master
    {
        if let Some(station) = layer.stations().iter().find(|s| s.id == *sid) {
            target_loc = station.location.clone();
        }
    }

    // Build a temporary font without the target drawing so it interpolates from siblings
    let mut temp_font = layer.materialize_font(None);
    if let Some(temp_glyph) = temp_font.glyphs.get_mut(glyph_name) {
        temp_glyph.layers.retain(|d| d.id.as_deref() != Some(drawing_id));
    }
    let interpolated = interpolate_glyph_layer(&temp_font, glyph_name, &target_loc, true)
        .map_err(CoreError::InvalidArgument)?;

    if let Some(g_mut) = layer.get_glyph_mut(glyph_name) {
        if let Some(d_mut) = g_mut
            .layers
            .iter_mut()
            .find(|d| d.id.as_deref() == Some(drawing_id))
        {
            d_mut.width = interpolated.width;
            d_mut.shapes = interpolated.shapes;
            d_mut.anchors = interpolated.anchors;
            // The outlines come with the offsets of their siblings applied.
            d_mut.offset = interpolated.offset;
        }
    }
    Ok(())
}

#[cfg(test)]
mod reverse_tests {
    use super::*;

    fn node(x: usize, nodetype: NodeType) -> babelfont::Node {
        babelfont::Node {
            x: x as f64,
            y: ((x * 37) % 50) as f64,
            nodetype,
            ..Default::default()
        }
    }

    fn nodes(path: &Path) -> Vec<(f64, f64, NodeType)> {
        path.nodes.iter().map(|n| (n.x, n.y, n.nodetype)).collect()
    }

    /// A run of `count` handles and the node that ends it.
    fn run(at: usize, count: usize, end: NodeType) -> Vec<babelfont::Node> {
        let mut nodes: Vec<_> = (0..count)
            .map(|i| node(at * 100 + i * 9, NodeType::OffCurve))
            .collect();
        nodes.push(node(at * 100 + 90, end));
        nodes
    }

    #[test]
    fn a_reversed_run_keeps_what_its_handles_mean() {
        let runs = [
            (0, NodeType::Line),
            (1, NodeType::QCurve),
            (2, NodeType::Curve),
            (2, NodeType::QCurve),
            (3, NodeType::QCurve),
            (4, NodeType::QCurve),
        ];
        for closed in [true, false] {
            for (first, first_type) in runs {
                for (second, second_type) in runs {
                    let start = if closed { second_type } else { NodeType::Move };
                    let mut all = vec![node(0, start)];
                    all.extend(run(1, first, first_type));
                    all.extend(run(2, 0, NodeType::Line));
                    all.extend(run(3, second, second_type));
                    if closed {
                        all.pop();
                    }
                    let mut path = Path {
                        nodes: all,
                        closed,
                        ..Default::default()
                    };
                    let original = nodes(&path);
                    reverse_path(&mut path);
                    // The first run’s handles now end at the node it began at.
                    let begin = path.nodes.iter().position(|n| n.x == 0.0).unwrap();
                    assert_eq!(path.nodes[begin].nodetype, first_type);
                    reverse_path(&mut path);
                    assert_eq!(nodes(&path), original);
                }
            }
        }
    }
}

/// Commands work in the coordinates the drawing shows, not in those it stores.
#[cfg(test)]
mod drawing_offset_tests {
    use crate::metrics::bake_drawing_offsets_in_font;
    use crate::{CoreResult, FontHandle, FontOpenOptions, SessionArena};

    /// Glyph “A” in three stations; each drawing shows the same outline either way.
    fn font(offsets: [f64; 3]) -> babelfont::Font {
        let stations = ["M1", "M2", "M3"];
        let layers: Vec<_> = stations
            .iter()
            .zip(offsets)
            .enumerate()
            .map(|(i, (id, offset))| {
                let x = i as f64 * 10.0 - offset;
                serde_json::json!({
                    "id": id, "width": 500, "offset": offset,
                    "master": { "type": "DefaultForMaster", "master": id },
                    "shapes": [{ "id": format!("p{id}"), "closed": true, "nodes": [
                        { "x": x + 100.0, "y": 0, "nodetype": "Line" },
                        { "x": x + 300.0, "y": 0, "nodetype": "Line" },
                        { "x": x + 200.0, "y": 400, "nodetype": "Line" }
                    ] }, { "id": format!("q{id}"), "closed": true, "nodes": [
                        { "x": x + 150.0, "y": -50, "nodetype": "Line" },
                        { "x": x + 250.0, "y": -50, "nodetype": "Line" },
                        { "x": x + 250.0, "y": 50, "nodetype": "Line" },
                        { "x": x + 150.0, "y": 50, "nodetype": "Line" }
                    ] }],
                    "anchors": [{ "id": format!("a{id}"), "name": "top", "x": x + 200.0, "y": 400 }]
                })
            })
            .collect();
        let masters: Vec<_> = stations
            .iter()
            .zip([100, 400, 900])
            .map(|(id, weight)| {
                serde_json::json!({
                    "id": id, "name": { "dflt": id }, "location": { "wght": weight },
                    "metrics": {}, "kerning": {}, "guides": []
                })
            })
            .collect();
        let mut font = babelfont::Font::new();
        font.axes = serde_json::from_value(serde_json::json!([
            { "name": { "dflt": "Weight" }, "tag": "wght", "id": "w", "min": 100, "default": 100, "max": 900 }
        ]))
        .unwrap();
        font.masters = serde_json::from_value(masters.into()).unwrap();
        let mut glyph = babelfont::Glyph::new("A");
        glyph.layers = serde_json::from_value(layers.into()).unwrap();
        font.glyphs.push(glyph);
        font
    }

    /// The drawing of station M2 as it shows after `run`.
    fn shown(
        offsets: [f64; 3],
        run: impl Fn(&mut SessionArena, FontHandle) -> CoreResult<()>,
    ) -> Vec<(i64, i64)> {
        let mut arena = SessionArena::new();
        let handle = arena.open_font(font(offsets), FontOpenOptions::speculative_clone(false));
        run(&mut arena, handle).unwrap();
        let mut font = arena.materialize_font(handle, None).unwrap();
        bake_drawing_offsets_in_font(&mut font);
        let drawing = &font.glyphs.get("A").unwrap().layers[1];
        let nodes = drawing
            .shapes
            .iter()
            .filter_map(babelfont::Shape::as_path)
            .flat_map(|path| path.nodes.iter().map(|node| (node.x, node.y)));
        nodes
            .chain(drawing.anchors.iter().map(|anchor| (anchor.x, anchor.y)))
            .map(|(x, y)| ((x * 1e3).round() as i64, (y * 1e3).round() as i64))
            .collect()
    }

    fn assert_same_with_offset(run: impl Fn(&mut SessionArena, FontHandle) -> CoreResult<()>) {
        assert_eq!(shown([20.0, 37.0, -5.0], &run), shown([0.0; 3], &run));
    }

    const SKEWED: [f64; 6] = [-1.5, 0.25, 0.5, 2.0, 30.0, -7.0];

    #[test]
    fn a_transformed_drawing() {
        assert_same_with_offset(|arena, font| arena.transform_drawing(font, "A", "M2", SKEWED));
    }

    #[test]
    fn a_transformed_path() {
        assert_same_with_offset(|arena, font| arena.transform_path(font, "A", "M2", 0, SKEWED));
    }

    #[test]
    fn a_reinterpolated_drawing() {
        assert_same_with_offset(|arena, font| arena.reinterpolate_drawing(font, "A", "M2"));
    }

    #[test]
    fn joined_paths() {
        assert_same_with_offset(|arena, font| {
            arena.apply_drawing_boolean(font, "A", "M2", "union", None).map(|_| ())
        });
    }
}
