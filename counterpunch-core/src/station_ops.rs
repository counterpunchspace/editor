//! Pure-Rust, cached-model station (master) addition and removal for `FontLayer`
//! and `batch_yjs_ops`.
//!
//! Single source of truth shared by:
//! - `SessionArena` (live font, copy-on-write preview clones, Python API)
//! - `babelfont-fontc-build` (`model_bridge.rs` and `batch_yjs_ops.rs`)

use crate::error::{CoreError, CoreResult};
use crate::layer::FontLayer;
use crate::metrics::locations::extend_axes_for_designspace_location;
use crate::recomposition::{
    is_automatic_aligned_drawing, recompute_single_glyph_automatic_drawings,
};
use babelfont::{
    Anchor, Axis, Component, DecomposedAffine, Glyph, I18NDictionary, Layer, LayerType, Master,
    Node, Path, Shape,
};
use fontdrasil::coords::{DesignCoord, DesignLocation, Location, NormalizedSpace};
use fontdrasil::types::Axes;
use fontdrasil::variations::{RoundingBehaviour, VariationModel};
use read_fonts::types::Tag;
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use smol_str::SmolStr;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const FORMER_FREE_DRAWING_KEY: &str = "com.counterpunch.formerFreeDrawing";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddStationRequest {
    /// Explicit Master record to add. When `None`, a default station is
    /// constructed from `location`, `metric_template_station_id`, `station_id`,
    /// and `station_name`.
    #[serde(default)]
    pub station: Option<Master>,
    /// Optional designspace location map (`{ "wght": 150 }`) used when `station` is `None`.
    #[serde(default)]
    pub location: Option<HashMap<String, f64>>,
    /// Optional station ID whose metrics are copied as template when `station` is `None`.
    #[serde(default)]
    pub metric_template_station_id: Option<String>,
    /// Optional explicit ID for the new station when `station` is `None`.
    #[serde(default)]
    pub station_id: Option<String>,
    /// Optional explicit display name for the new station when `station` is `None`.
    #[serde(default)]
    pub station_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddStationResult {
    pub station_id: String,
    pub station_name: String,
    pub axes_changed: bool,
    pub added_drawing_count: usize,
    pub promoted_free_drawing_count: usize,
    pub recomposed_glyph_count: usize,
    pub changed_glyphs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveStationsResult {
    pub removed_station_ids: Vec<String>,
    pub restored_free_drawing_count: usize,
    pub removed_drawing_count: usize,
    pub updated_background_count: usize,
    pub changed_glyphs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReinterpolateStationResult {
    pub station_id: String,
    pub reinterpolated_drawing_count: usize,
    pub recomposed_glyph_count: usize,
    pub changed_glyphs: Vec<String>,
}

/// Canonical cache key for a set of participating layer normalized locations.
type ModelCacheKey = Vec<Vec<(Tag, u64)>>;

fn normalized_location_key(loc: &Location<NormalizedSpace>) -> Vec<(Tag, u64)> {
    let mut entries: Vec<(Tag, u64)> = loc
        .iter()
        .map(|(tag, coord)| {
            let v = coord.to_f64();
            let bits = if v == 0.0 { 0.0_f64.to_bits() } else { v.to_bits() };
            (*tag, bits)
        })
        .collect();
    entries.sort_by_key(|(tag, _)| *tag);
    entries
}

fn strip_unknown_axes(axes: &[Axis], loc: &DesignLocation) -> DesignLocation {
    let mut cleaned = loc.clone();
    cleaned.retain(|tag, _| axes.iter().any(|axis| axis.tag == *tag));
    cleaned
}

fn build_fontdrasil_axes(axes: &[Axis], masters: &[Master]) -> Result<Axes, String> {
    let mut stub = babelfont::Font::new();
    stub.axes = axes.to_vec();
    stub.masters = masters
        .iter()
        .map(|m| Master {
            name: m.name.clone(),
            id: m.id.clone(),
            location: strip_unknown_axes(axes, &m.location),
            active: m.active,
            guides: Vec::new(),
            metrics: m.metrics.clone(),
            kerning: Default::default(),
            kerning_rtl: Default::default(),
            custom_ot_values: m.custom_ot_values.clone(),
            format_specific: m.format_specific.clone(),
        })
        .collect();
    stub.fontdrasil_axes().map_err(|e| format!("{:?}", e))
}

fn default_master_location(axes: &[Axis], masters: &[Master]) -> Option<DesignLocation> {
    let mut stub = babelfont::Font::new();
    stub.axes = axes.to_vec();
    stub.masters = masters
        .iter()
        .map(|m| Master {
            name: m.name.clone(),
            id: m.id.clone(),
            location: strip_unknown_axes(axes, &m.location),
            active: m.active,
            guides: Vec::new(),
            metrics: m.metrics.clone(),
            kerning: Default::default(),
            kerning_rtl: Default::default(),
            custom_ot_values: Default::default(),
            format_specific: Default::default(),
        })
        .collect();
    let idx = stub.default_master_index()?;
    stub.masters.get(idx).map(|m| m.location.clone())
}

/// Reusable, high-speed interpolator for batch station addition.
///
/// Precomputes `fontdrasil::types::Axes`, normalized master locations, and the
/// normalized target location once per batch, and caches `VariationModel`
/// instances keyed by the participating layer locations.
pub struct FastStationInterpolator {
    axes_raw: Vec<Axis>,
    fd_axes: Axes,
    default_master_loc: Option<DesignLocation>,
    master_loc_by_id: HashMap<String, (DesignLocation, Location<NormalizedSpace>)>,
    target_design: DesignLocation,
    target_norm: Location<NormalizedSpace>,
    extrapolate: bool,
    model_cache: HashMap<ModelCacheKey, Arc<VariationModel>>,
}

impl FastStationInterpolator {
    pub fn new(
        axes: &[Axis],
        masters: &[Master],
        target_location: &DesignLocation,
        extrapolate: bool,
    ) -> Result<Self, String> {
        let fd_axes = build_fontdrasil_axes(axes, masters)?;
        let default_master_loc = default_master_location(axes, masters);
        let cleaned_target = strip_unknown_axes(axes, target_location);
        let target_norm = cleaned_target
            .to_normalized(&fd_axes)
            .map_err(|e| format!("{:?}", e))?;

        let mut master_loc_by_id = HashMap::with_capacity(masters.len());
        for master in masters {
            let cleaned = strip_unknown_axes(axes, &master.location);
            let norm = cleaned
                .to_normalized(&fd_axes)
                .map_err(|e| format!("{:?}", e))?;
            master_loc_by_id.insert(master.id.clone(), (cleaned, norm));
        }

        Ok(Self {
            axes_raw: axes.to_vec(),
            fd_axes,
            default_master_loc,
            master_loc_by_id,
            target_design: cleaned_target,
            target_norm,
            extrapolate,
            model_cache: HashMap::new(),
        })
    }

    fn get_or_build_model(
        &mut self,
        norm_locs: &[Location<NormalizedSpace>],
    ) -> Arc<VariationModel> {
        let key: ModelCacheKey = norm_locs.iter().map(normalized_location_key).collect();
        if let Some(model) = self.model_cache.get(&key) {
            return Arc::clone(model);
        }
        let unique: HashSet<Location<NormalizedSpace>> = norm_locs.iter().cloned().collect();
        let model = if self.extrapolate {
            VariationModel::new_extrapolating(unique, self.fd_axes.axis_order())
        } else {
            VariationModel::new(unique, self.fd_axes.axis_order())
        };
        let arc = Arc::new(model);
        self.model_cache.insert(key, Arc::clone(&arc));
        arc
    }

    fn resolve_target_norm(
        &self,
        override_target: Option<&DesignLocation>,
    ) -> Result<Location<NormalizedSpace>, String> {
        match override_target {
            None => Ok(self.target_norm.clone()),
            Some(loc) => {
                let cleaned = strip_unknown_axes(&self.axes_raw, loc);
                if cleaned == self.target_design {
                    return Ok(self.target_norm.clone());
                }
                cleaned
                    .to_normalized(&self.fd_axes)
                    .map_err(|e| format!("{:?}", e))
            }
        }
    }

    /// Interpolate a single layer for `glyph` (either its default family or a
    /// specific feature-variation family) without cloning the glyph or building
    /// a temporary `babelfont::Font`.
    pub fn interpolate_layer(
        &mut self,
        glyph: &Glyph,
        variation_rules: Option<&[JsonValue]>,
        override_target: Option<&DesignLocation>,
    ) -> Result<Layer, String> {
        self.interpolate_layer_excluding(glyph, variation_rules, override_target, None)
    }

    /// Like `interpolate_layer`, optionally excluding a specific layer ID
    /// (used when reinterpolating an existing station's drawings from the
    /// remaining stations).
    pub fn interpolate_layer_excluding(
        &mut self,
        glyph: &Glyph,
        variation_rules: Option<&[JsonValue]>,
        override_target: Option<&DesignLocation>,
        excluded_layer_id: Option<&str>,
    ) -> Result<Layer, String> {
        let excluded_index = excluded_layer_id.and_then(|excl| {
            glyph
                .layers
                .iter()
                .position(|layer| layer.id.as_deref() == Some(excl))
        });
        self.interpolate_layer_excluding_index(
            glyph,
            variation_rules,
            override_target,
            excluded_index,
        )
    }

    /// Interpolate a layer while excluding a specific layer index (handling
    /// unnamed `id: None` drawings accurately).
    pub fn interpolate_layer_excluding_index(
        &mut self,
        glyph: &Glyph,
        variation_rules: Option<&[JsonValue]>,
        override_target: Option<&DesignLocation>,
        excluded_layer_index: Option<usize>,
    ) -> Result<Layer, String> {
        let glyph_name = glyph.name.as_str();
        let target_norm = self.resolve_target_norm(override_target)?;

        // Collect participating layers with their design & normalized locations.
        let mut entries: Vec<(DesignLocation, Location<NormalizedSpace>, &Layer)> =
            Vec::with_capacity(glyph.layers.len());

        for (li, layer) in glyph.layers.iter().enumerate() {
            if layer.is_background {
                continue;
            }
            if excluded_layer_index == Some(li) {
                continue;
            }
            if let Some(rules) = variation_rules {
                if layer.feature_variation_rules().map(Vec::as_slice) != Some(rules) {
                    continue;
                }
                // Variation layers map via AssociatedWithMaster -> master location
                // when they have no explicit location.
                let resolved = if let Some(loc) = &layer.location {
                    let cleaned = strip_unknown_axes(&self.axes_raw, loc);
                    let norm = cleaned
                        .to_normalized(&self.fd_axes)
                        .map_err(|e| format!("{:?}", e))?;
                    Some((cleaned, norm))
                } else {
                    match &layer.master {
                        LayerType::DefaultForMaster(id) | LayerType::AssociatedWithMaster(id) => {
                            self.master_loc_by_id.get(id).cloned()
                        }
                        LayerType::FreeFloating => None,
                    }
                };
                if let Some((dloc, nloc)) = resolved {
                    entries.push((dloc, nloc, layer));
                }
            } else {
                if layer.is_feature_variation() {
                    continue;
                }
                let resolved = match &layer.master {
                    LayerType::DefaultForMaster(master_id) => {
                        self.master_loc_by_id.get(master_id).cloned()
                    }
                    LayerType::AssociatedWithMaster(_) | LayerType::FreeFloating => None,
                }
                .or_else(|| {
                    layer
                        .id
                        .as_deref()
                        .and_then(|id| self.master_loc_by_id.get(id).cloned())
                })
                .or_else(|| {
                    layer.location.as_ref().and_then(|loc| {
                        let cleaned = strip_unknown_axes(&self.axes_raw, loc);
                        cleaned
                            .to_normalized(&self.fd_axes)
                            .ok()
                            .map(|norm| (cleaned, norm))
                    })
                });
                if let Some((dloc, nloc)) = resolved {
                    entries.push((dloc, nloc, layer));
                }
            }
        }

        if entries.is_empty() {
            return Err(format!("Glyph {} has no interpolatable layers", glyph_name));
        }

        // Put default master first, matching babelfont::Font::interpolate_glyph_with_extrapolation.
        if let Some(ref default_loc) = self.default_master_loc {
            entries.sort_by_key(|(dloc, _, _)| if dloc == default_loc { 0 } else { 1 });
        }

        let any_nonzero_offset = entries
            .iter()
            .any(|(_, _, l)| l.offset.is_finite() && l.offset.abs() > 1e-9);

        // Fast path: single participating layer (no VariationModel needed).
        if entries.len() == 1 {
            let src = entries[0].2;
            let mut out = Layer::new(src.width);
            out.shapes = src.shapes.clone();
            out.anchors = src
                .anchors
                .iter()
                .map(|a| Anchor {
                    id: None,
                    name: a.name.clone(),
                    x: a.x,
                    y: a.y,
                    format_specific: Default::default(),
                })
                .collect();
            if any_nonzero_offset {
                let off = src.offset;
                bake_offset_into_layer(&mut out, off);
            }
            return Ok(out);
        }

        let norm_locs: Vec<Location<NormalizedSpace>> =
            entries.iter().map(|(_, n, _)| n.clone()).collect();
        let model = self.get_or_build_model(&norm_locs);
        let first_layer = entries[0].2;

        // Validate shape compatibility and count packed slots.
        for (_, _, layer) in &entries[1..] {
            if layer.shapes.len() != first_layer.shapes.len() {
                return Err(format!(
                    "Glyph {}: layer {} has {} shapes, expected {}",
                    glyph_name,
                    layer.id.as_deref().unwrap_or("<unnamed>"),
                    layer.shapes.len(),
                    first_layer.shapes.len()
                ));
            }
        }
        let mut path_indices: Vec<usize> = Vec::new();
        let mut comp_indices: Vec<usize> = Vec::new();
        let mut total_path_coords: usize = 0;

        for (i, shape) in first_layer.shapes.iter().enumerate() {
            for (_, _, layer) in &entries[1..] {
                let other = layer.shapes.get(i).ok_or_else(|| {
                    format!(
                        "Glyph {}: layer {} missing shape index {}",
                        glyph_name,
                        layer.id.as_deref().unwrap_or("<unnamed>"),
                        i
                    )
                })?;
                if std::mem::discriminant(other) != std::mem::discriminant(shape) {
                    return Err(format!(
                        "Glyph {}: shape index {} has differing types across layers",
                        glyph_name, i
                    ));
                }
            }
            match shape {
                Shape::Path(first_path) => {
                    for (_, _, layer) in &entries[1..] {
                        if let Shape::Path(p) = &layer.shapes[i] {
                            if !paths_compatible(first_path, p) {
                                return Err(format!(
                                    "Glyph {}: path node types do not match at shape {}",
                                    glyph_name, i
                                ));
                            }
                        }
                    }
                    path_indices.push(i);
                    total_path_coords += first_path.nodes.len() * 2;
                }
                Shape::Component(first_comp) => {
                    for (_, _, layer) in &entries[1..] {
                        if let Shape::Component(c) = &layer.shapes[i] {
                            if c.reference != first_comp.reference {
                                return Err(format!(
                                    "Glyph {}: component references do not match at shape {}",
                                    glyph_name, i
                                ));
                            }
                        }
                    }
                    comp_indices.push(i);
                }
                Shape::FormatSpecific(_) => {}
            }
        }

        // Collect anchor names (must exist in all layers, matching babelfont).
        let mut anchor_names: Vec<String> = Vec::new();
        let mut seen_anchors: HashSet<&str> = HashSet::new();
        for (_, _, layer) in &entries {
            for a in &layer.anchors {
                if seen_anchors.insert(a.name.as_str()) {
                    anchor_names.push(a.name.clone());
                }
            }
        }
        for name in &anchor_names {
            if entries
                .iter()
                .any(|(_, _, l)| !l.anchors.iter().any(|a| a.name == *name))
            {
                return Err(format!(
                    "Glyph {}: anchor '{}' missing in some layers",
                    glyph_name, name
                ));
            }
        }

        // Pack [width, anchors (x, y)..., paths (x, y)...] into ONE Vec<f64> per layer
        // and run ONE VariationModel::deltas (RoundTiesEven) + interpolate_from_deltas.
        let rounded_len = 1 + anchor_names.len() * 2 + total_path_coords;
        let mut rounded_inputs: HashMap<Location<NormalizedSpace>, Vec<f64>> =
            HashMap::with_capacity(entries.len());

        for (_, nloc, layer) in &entries {
            let off = if any_nonzero_offset && layer.offset.is_finite() {
                layer.offset
            } else {
                0.0
            };
            let mut buf = Vec::with_capacity(rounded_len);
            buf.push(layer.width as f64);
            for name in &anchor_names {
                let anchor = layer.anchors.iter().find(|a| a.name == *name).unwrap();
                buf.push(anchor.x + off);
                buf.push(anchor.y);
            }
            for &shape_idx in &path_indices {
                if let Shape::Path(p) = &layer.shapes[shape_idx] {
                    for node in &p.nodes {
                        buf.push(node.x + off);
                        buf.push(node.y);
                    }
                }
            }
            rounded_inputs.insert(nloc.clone(), buf);
        }

        let rounded_deltas = model
            .deltas(&rounded_inputs)
            .map_err(|e| format!("Glyph {}: delta error {:?}", glyph_name, e))?;
        let rounded_out = model.interpolate_from_deltas(&target_norm, &rounded_deltas);

        // Unpack width & anchors.
        let mut new_layer = Layer::default();
        let mut cursor = 0;
        new_layer.width = rounded_out[cursor] as f32;
        cursor += 1;

        for name in anchor_names {
            let x = rounded_out[cursor];
            let y = rounded_out[cursor + 1];
            cursor += 2;
            new_layer.anchors.push(Anchor {
                id: None,
                name,
                x,
                y,
                format_specific: Default::default(),
            });
        }

        // Interpolate components (unrounded, matching babelfont::interpolate).
        let mut comp_results: HashMap<usize, Component> = HashMap::with_capacity(comp_indices.len());
        if !comp_indices.is_empty() {
            let mut compat_per_comp: Vec<(usize, Vec<DecomposedAffine>)> =
                Vec::with_capacity(comp_indices.len());
            for &shape_idx in &comp_indices {
                let mut transforms = Vec::with_capacity(entries.len());
                for (_, _, layer) in &entries {
                    if let Shape::Component(c) = &layer.shapes[shape_idx] {
                        let mut t = c.transform;
                        if any_nonzero_offset && layer.offset.is_finite() {
                            t.translation.0 += layer.offset;
                        }
                        transforms.push(t);
                    }
                }
                compat_per_comp.push((shape_idx, DecomposedAffine::compatible(&transforms)));
            }

            let mut unrounded_inputs: HashMap<Location<NormalizedSpace>, Vec<f64>> =
                HashMap::with_capacity(entries.len());
            for (layer_idx, (_, nloc, _)) in entries.iter().enumerate() {
                let mut buf = Vec::with_capacity(comp_indices.len() * 7);
                for (_, transforms) in &compat_per_comp {
                    let t = &transforms[layer_idx];
                    buf.push(t.translation.0);
                    buf.push(t.translation.1);
                    buf.push(t.scale.0);
                    buf.push(t.scale.1);
                    buf.push(t.rotation);
                    buf.push(t.skew.0);
                    buf.push(t.skew.1);
                }
                unrounded_inputs.insert(nloc.clone(), buf);
            }

            let unrounded_deltas = model
                .deltas_with_rounding(&unrounded_inputs, RoundingBehaviour::None)
                .map_err(|e| format!("Glyph {}: component delta error {:?}", glyph_name, e))?;
            let unrounded_out = model.interpolate_from_deltas(&target_norm, &unrounded_deltas);

            for (ci, (shape_idx, transforms)) in compat_per_comp.iter().enumerate() {
                if let Shape::Component(first_comp) = &first_layer.shapes[*shape_idx] {
                    let base = ci * 7;
                    let order = transforms
                        .first()
                        .map_or(first_comp.transform.order, |t| t.order);
                    comp_results.insert(
                        *shape_idx,
                        Component {
                            id: None,
                            reference: first_comp.reference.clone(),
                            transform: DecomposedAffine {
                                translation: (unrounded_out[base], unrounded_out[base + 1]),
                                scale: (unrounded_out[base + 2], unrounded_out[base + 3]),
                                rotation: unrounded_out[base + 4],
                                skew: (unrounded_out[base + 5], unrounded_out[base + 6]),
                                order,
                            },
                            location: first_comp.location.clone(),
                            format_specific: first_comp.format_specific.clone(),
                        },
                    );
                }
            }
        }

        // Reassemble shapes in original order.
        new_layer.shapes.reserve(first_layer.shapes.len());
        for (i, shape) in first_layer.shapes.iter().enumerate() {
            match shape {
                Shape::Path(first_path) => {
                    let mut nodes = Vec::with_capacity(first_path.nodes.len());
                    for node in &first_path.nodes {
                        let x = rounded_out[cursor];
                        let y = rounded_out[cursor + 1];
                        cursor += 2;
                        nodes.push(Node {
                            id: None,
                            x,
                            y,
                            nodetype: node.nodetype,
                            smooth: node.smooth,
                            format_specific: node.format_specific.clone(),
                        });
                    }
                    new_layer.shapes.push(Shape::Path(Path {
                        id: None,
                        nodes,
                        closed: first_path.closed,
                        format_specific: first_path.format_specific.clone(),
                    }));
                }
                Shape::Component(_) => {
                    if let Some(comp) = comp_results.remove(&i) {
                        new_layer.shapes.push(Shape::Component(comp));
                    }
                }
                Shape::FormatSpecific(fs) => {
                    new_layer.shapes.push(Shape::FormatSpecific(fs.clone()));
                }
            }
        }

        Ok(new_layer)
    }

    /// Build all new layers for `glyph` at `new_master` (default drawing or
    /// promoted free drawing, plus any feature-variation family drawings).
    /// Returns `(added_or_promoted_layers, removed_free_drawing_id)`.
    pub fn build_layers_for_new_station(
        &mut self,
        glyph: &Glyph,
        new_master: &Master,
        override_target: Option<&DesignLocation>,
    ) -> Result<(Vec<Layer>, Option<String>), String> {
        let station_id = new_master.id.as_str();
        let mut out: Vec<Layer> = Vec::new();
        let mut promoted_free_id: Option<String> = None;

        // Check for a free drawing already at the exact new station location.
        if let Some(free) = find_free_drawing_at_location(glyph, &self.axes_raw, &new_master.location)
        {
            if let Some(free_id) = free.id.clone().filter(|id| !id.is_empty()) {
                let mut promoted = free.clone();
                promoted.id = Some(station_id.to_string());
                promoted.master = LayerType::DefaultForMaster(station_id.to_string());
                if let Some(loc) = free.location.as_ref() {
                    let loc_json = design_location_to_json(loc);
                    promoted.format_specific.insert(
                        FORMER_FREE_DRAWING_KEY.to_string(),
                        serde_json::json!({ "location": loc_json }),
                    );
                }
                promoted.location = None;
                promoted_free_id = Some(free_id);
                out.push(promoted);
            }
        }

        if promoted_free_id.is_none() {
            let mut default_layer = if glyph.layers.is_empty() {
                Layer::new(500.0)
            } else {
                self.interpolate_layer(glyph, None, override_target)?
            };
            default_layer.id = Some(station_id.to_string());
            default_layer.master = LayerType::DefaultForMaster(station_id.to_string());
            default_layer.location = None;
            out.push(default_layer);
        }

        // Interpolate feature-variation families.
        let families = crate::batch_ops::variation_families(glyph);
        for (idx, family) in families.iter().enumerate() {
            let rules = family[0].feature_variation_rules().map(Vec::as_slice);
            let var_id = crate::batch_ops::unused_layer_id(
                glyph,
                &format!("{}.variation-{}", station_id, idx + 1),
            );
            let mut var_layer = self.interpolate_layer(glyph, rules, override_target)?;
            var_layer.id = Some(var_id);
            var_layer.master = LayerType::AssociatedWithMaster(station_id.to_string());
            var_layer.location = None;
            if let Some(attrs) = family[0]
                .format_specific
                .get(babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY)
            {
                var_layer.format_specific.insert(
                    babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(),
                    attrs.clone(),
                );
            }
            out.push(var_layer);
        }

        Ok((out, promoted_free_id))
    }
}

fn paths_compatible(a: &Path, b: &Path) -> bool {
    a.closed == b.closed
        && a.nodes.len() == b.nodes.len()
        && a.nodes
            .iter()
            .zip(b.nodes.iter())
            .all(|(na, nb)| na.nodetype == nb.nodetype)
}

fn bake_offset_into_layer(layer: &mut Layer, offset: f64) {
    if !offset.is_finite() || offset.abs() <= 1e-9 {
        return;
    }
    for shape in &mut layer.shapes {
        match shape {
            Shape::Path(p) => {
                for node in &mut p.nodes {
                    node.x += offset;
                }
            }
            Shape::Component(c) => {
                c.transform.translation.0 += offset;
            }
            Shape::FormatSpecific(_) => {}
        }
    }
    for anchor in &mut layer.anchors {
        anchor.x += offset;
    }
    layer.offset = 0.0;
}

fn design_location_to_json(loc: &DesignLocation) -> JsonValue {
    let mut map = JsonMap::new();
    for (tag, coord) in loc.iter() {
        map.insert(tag.to_string(), serde_json::json!(coord.to_f64()));
    }
    JsonValue::Object(map)
}

fn json_to_design_location(value: &JsonValue) -> Option<DesignLocation> {
    let obj = value.as_object()?;
    let mut loc = DesignLocation::new();
    for (tag_str, val) in obj {
        let coord = val.as_f64()?;
        let tag = Tag::new_checked(tag_str.as_bytes()).ok()?;
        loc.insert(tag, DesignCoord::new(coord));
    }
    Some(loc)
}

fn map_to_design_location(map: &HashMap<String, f64>) -> Result<DesignLocation, String> {
    let mut loc = DesignLocation::new();
    for (tag_str, &val) in map {
        if !val.is_finite() {
            return Err(format!("Non-finite coordinate for axis '{}'", tag_str));
        }
        let tag = Tag::new_checked(tag_str.as_bytes())
            .map_err(|_| format!("Invalid axis tag '{}'", tag_str))?;
        loc.insert(tag, DesignCoord::new(val));
    }
    Ok(loc)
}

fn same_design_location(
    axes: &[Axis],
    a: &DesignLocation,
    b: &DesignLocation,
) -> bool {
    axes.iter().all(|axis| {
        let default_val = axis.default.map(|c| c.to_f64());
        let va = a.get(axis.tag).map(|c| c.to_f64()).or(default_val);
        let vb = b.get(axis.tag).map(|c| c.to_f64()).or(default_val);
        va == vb
    })
}

fn find_free_drawing_at_location<'a>(
    glyph: &'a Glyph,
    axes: &[Axis],
    target: &DesignLocation,
) -> Option<&'a Layer> {
    glyph.layers.iter().find(|layer| {
        !layer.is_background
            && !matches!(layer.master, LayerType::DefaultForMaster(_))
            && !layer.is_feature_variation()
            && layer
                .location
                .as_ref()
                .is_some_and(|loc| same_design_location(axes, loc, target))
    })
}

fn next_station_location(layer: &FontLayer) -> DesignLocation {
    let mut loc = DesignLocation::new();
    for axis in layer.axes() {
        let max_val = axis
            .max
            .or(axis.default)
            .or(axis.min)
            .map(|c| c.to_f64())
            .unwrap_or(0.0);
        loc.insert(axis.tag, DesignCoord::new(max_val));
    }
    loc
}

fn build_default_master(layer: &FontLayer, req: &AddStationRequest) -> Result<Master, String> {
    let stations = layer.stations();
    let next_index = stations.len() + 1;
    let template = req
        .metric_template_station_id
        .as_deref()
        .and_then(|id| stations.iter().find(|s| s.id == id))
        .or_else(|| stations.last())
        .or_else(|| stations.first());

    let metrics = template.map(|s| s.metrics.clone()).unwrap_or_default();
    let location = match &req.location {
        Some(map) if !map.is_empty() => map_to_design_location(map)?,
        _ => next_station_location(layer),
    };
    let id = req
        .station_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("master-{}", uuid::Uuid::new_v4()));
    let name_str = req
        .station_name
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("Station {}", next_index));
    let mut name = I18NDictionary::new();
    name.set_default(name_str);

    Ok(Master {
        name,
        id,
        location,
        active: true,
        guides: Vec::new(),
        metrics,
        kerning: Default::default(),
        kerning_rtl: Default::default(),
        custom_ot_values: Default::default(),
        format_specific: Default::default(),
    })
}

/// Topologically sort automatic composite glyphs (bases before composites) so
/// a single pass of `recompute_single_glyph_automatic_drawings` settles all
/// nested composites on `station_id`.
fn topo_sort_automatic_composites(layer: &FontLayer, station_id: &str) -> Vec<SmolStr> {
    let mut auto_refs: HashMap<SmolStr, Vec<SmolStr>> = HashMap::new();
    for name in layer.glyph_order() {
        let Some(glyph) = layer.get_glyph(&name) else {
            continue;
        };
        let mut refs: Vec<SmolStr> = Vec::new();
        let mut has_auto = false;
        for drawing in &glyph.layers {
            let sid = match &drawing.master {
                LayerType::DefaultForMaster(id) | LayerType::AssociatedWithMaster(id) => {
                    Some(id.as_str())
                }
                LayerType::FreeFloating => None,
            };
            if sid != Some(station_id) || !is_automatic_aligned_drawing(drawing) {
                continue;
            }
            has_auto = true;
            for shape in &drawing.shapes {
                if let Shape::Component(comp) = shape {
                    if !comp.reference.is_empty() && comp.reference != name {
                        refs.push(comp.reference.clone());
                    }
                }
            }
        }
        if has_auto {
            auto_refs.insert(name, refs);
        }
    }

    if auto_refs.is_empty() {
        return Vec::new();
    }

    let mut ordered = Vec::with_capacity(auto_refs.len());
    let mut remaining = auto_refs;
    while !remaining.is_empty() {
        let ready: Vec<SmolStr> = remaining
            .iter()
            .filter(|(_, refs)| !refs.iter().any(|r| remaining.contains_key(r)))
            .map(|(k, _)| k.clone())
            .collect();
        if ready.is_empty() {
            // Break cycle deterministically.
            let mut rest: Vec<SmolStr> = remaining.into_keys().collect();
            rest.sort();
            ordered.extend(rest);
            break;
        }
        let mut sorted_ready = ready;
        sorted_ready.sort();
        for k in sorted_ready {
            remaining.remove(&k);
            ordered.push(k);
        }
    }
    ordered
}

/// Add a station to `layer` in pure Rust:
/// 1. Validates/builds the new station record and extends axes if needed.
/// 2. Interpolates drawings for every glyph using `FastStationInterpolator`
///    (promoting any free drawing already at the exact new station location).
/// 3. Recomposes all automatic-aligned composite drawings on the new station.
pub fn add_station_in_layer(
    layer: &mut FontLayer,
    req: &AddStationRequest,
) -> CoreResult<AddStationResult> {
    let new_master = match &req.station {
        Some(m) => m.clone(),
        None => build_default_master(layer, req).map_err(CoreError::InvalidArgument)?,
    };
    if new_master.id.is_empty() {
        return Err(CoreError::InvalidArgument(
            "Refusing to add a station without an id".to_string(),
        ));
    }
    if layer.stations().iter().any(|s| s.id == new_master.id) {
        return Err(CoreError::InvalidArgument(format!(
            "Refusing to add station {}: it is already stored",
            new_master.id
        )));
    }

    // Compute extended axes locally so a failed interpolation leaves `layer.axes` untouched.
    let mut pending_axes: Option<Vec<Axis>> = None;
    let mut axes_changed = false;
    if !layer.axes().is_empty() && new_master.location.iter().next().is_some() {
        let axes_json: Vec<JsonValue> = layer
            .axes()
            .iter()
            .map(|a| serde_json::to_value(a).map_err(|e| CoreError::Serialization(e.to_string())))
            .collect::<CoreResult<Vec<_>>>()?;
        let loc_json = design_location_to_json(&new_master.location);
        let ext = extend_axes_for_designspace_location(&axes_json, loc_json.as_object());
        if ext.get("changed").and_then(JsonValue::as_bool) == Some(true) {
            if let Some(next_axes_val) = ext.get("axes") {
                let next_axes: Vec<Axis> = serde_json::from_value(next_axes_val.clone())
                    .map_err(|e| CoreError::Serialization(e.to_string()))?;
                pending_axes = Some(next_axes);
                axes_changed = true;
            }
        }
    }

    // Precompute axes, normalized locations, and cached VariationModel before mutating anything.
    let effective_axes = pending_axes.as_deref().unwrap_or_else(|| layer.axes());
    let mut interpolator = FastStationInterpolator::new(
        effective_axes,
        layer.stations(),
        &new_master.location,
        true,
    )
    .map_err(CoreError::InvalidArgument)?;

    let station_id = new_master.id.clone();
    let station_name = new_master
        .name
        .get_default()
        .cloned()
        .unwrap_or_else(|| station_id.clone());

    // Build all updated glyphs before mutating anything so an interpolation error
    // leaves the font completely untouched.
    let glyph_names = layer.glyph_order();
    let mut updated_glyphs: Vec<Glyph> = Vec::with_capacity(glyph_names.len());
    let mut added_drawing_count: usize = 0;
    let mut promoted_free_drawing_count: usize = 0;
    let mut changed_glyphs: Vec<String> = Vec::with_capacity(glyph_names.len());

    for gname in &glyph_names {
        if gname.is_empty() {
            continue;
        }
        let Some(glyph) = layer.get_glyph(gname) else {
            continue;
        };
        let (new_layers, promoted_free_id) = interpolator
            .build_layers_for_new_station(glyph, &new_master, None)
            .map_err(CoreError::InvalidArgument)?;

        let mut next_glyph = glyph.clone();
        if let Some(free_id) = promoted_free_id {
            next_glyph
                .layers
                .retain(|l| l.id.as_deref() != Some(free_id.as_str()));
            promoted_free_drawing_count += 1;
        }
        added_drawing_count += new_layers.len();
        next_glyph.layers.extend(new_layers);
        changed_glyphs.push(gname.to_string());
        updated_glyphs.push(next_glyph);
    }

    // Commit axes + station + glyphs into FontLayer only after all interpolation succeeds.
    if let Some(next_axes) = pending_axes {
        *layer.axes_mut() = next_axes;
    }
    layer.stations_mut().push(new_master);
    for glyph in updated_glyphs {
        layer.put_glyph(glyph, None);
    }

    // Recompose automatic-aligned composites on the new station in topological order.
    let auto_order = topo_sort_automatic_composites(layer, &station_id);
    let mut recomposed_glyph_count: usize = 0;
    for gname in auto_order {
        if recompute_single_glyph_automatic_drawings(layer, gname.as_str(), Some(&station_id)) {
            recomposed_glyph_count += 1;
        }
    }

    Ok(AddStationResult {
        station_id,
        station_name,
        axes_changed,
        added_drawing_count,
        promoted_free_drawing_count,
        recomposed_glyph_count,
        changed_glyphs,
    })
}

fn layer_matches_stations(layer: &Layer, removed: &HashSet<&str>) -> bool {
    match &layer.master {
        LayerType::DefaultForMaster(id) | LayerType::AssociatedWithMaster(id) => {
            removed.contains(id.as_str())
        }
        LayerType::FreeFloating => false,
    }
}

fn restore_former_free_layer(layer: &Layer, glyph_name: &str) -> Result<Option<Layer>, String> {
    let Some(marker) = layer.format_specific.get(FORMER_FREE_DRAWING_KEY) else {
        return Ok(None);
    };
    let loc_val = marker.get("location").ok_or_else(|| {
        format!(
            "Refusing to restore drawing {}::{}: “{}” has no location object",
            glyph_name,
            layer.id.as_deref().unwrap_or(""),
            FORMER_FREE_DRAWING_KEY
        )
    })?;
    let loc = json_to_design_location(loc_val).ok_or_else(|| {
        format!(
            "Refusing to restore drawing {}::{}: “{}” has invalid location",
            glyph_name,
            layer.id.as_deref().unwrap_or(""),
            FORMER_FREE_DRAWING_KEY
        )
    })?;
    let mut restored = layer.clone();
    restored.master = LayerType::FreeFloating;
    restored.location = Some(loc);
    restored.format_specific.remove(FORMER_FREE_DRAWING_KEY);
    Ok(Some(restored))
}

/// Remove one or more stations from `layer` in pure Rust:
/// 1. Validates all glyphs before mutating (atomic refusal on error).
/// 2. Restores any `former_free_drawing` layers back to free drawings.
/// 3. Removes remaining layers bound to the removed stations.
/// 4. Relinks, moves, or removes background layers according to surviving/restored owners.
pub fn remove_stations_in_layer(
    layer: &mut FontLayer,
    station_ids: &[String],
) -> CoreResult<RemoveStationsResult> {
    let mut removed_set: HashSet<&str> = HashSet::new();
    let mut removed_list: Vec<String> = Vec::new();
    for id in station_ids {
        if !id.is_empty()
            && layer.stations().iter().any(|s| s.id == *id)
            && removed_set.insert(id.as_str())
        {
            removed_list.push(id.clone());
        }
    }
    if removed_list.is_empty() {
        return Ok(RemoveStationsResult {
            removed_station_ids: Vec::new(),
            restored_free_drawing_count: 0,
            removed_drawing_count: 0,
            updated_background_count: 0,
            changed_glyphs: Vec::new(),
        });
    }

    let mut planned_glyphs: Vec<Glyph> = Vec::new();
    let mut changed_glyphs: Vec<String> = Vec::new();
    let mut restored_free_drawing_count: usize = 0;
    let mut removed_drawing_count: usize = 0;
    let mut updated_background_count: usize = 0;

    for gname in layer.glyph_order() {
        let Some(glyph) = layer.get_glyph(&gname) else {
            continue;
        };
        let mut next_layers: Vec<Layer> = Vec::with_capacity(glyph.layers.len());
        let mut glyph_changed = false;

        // Pass 1: handle non-background layers and record restored locations by layer id.
        let mut removed_owner_ids: HashSet<String> = HashSet::new();
        let mut restored_owner_loc: HashMap<String, DesignLocation> = HashMap::new();
        let mut surviving_owners_by_bg: HashMap<String, Vec<usize>> = HashMap::new();

        for l in &glyph.layers {
            if l.is_background {
                continue;
            }
            if layer_matches_stations(l, &removed_set) {
                glyph_changed = true;
                if let Some(restored) =
                    restore_former_free_layer(l, gname.as_str()).map_err(CoreError::InvalidArgument)?
                {
                    if let (Some(id), Some(loc)) = (restored.id.clone(), restored.location.clone()) {
                        restored_owner_loc.insert(id, loc);
                    }
                    restored_free_drawing_count += 1;
                    next_layers.push(restored);
                } else {
                    if let Some(id) = l.id.as_deref() {
                        removed_owner_ids.insert(id.to_string());
                    }
                    removed_drawing_count += 1;
                }
            } else {
                let idx = next_layers.len();
                if let Some(bg_id) = l.background_layer_id.as_deref().filter(|s| !s.is_empty()) {
                    surviving_owners_by_bg
                        .entry(bg_id.to_string())
                        .or_default()
                        .push(idx);
                }
                next_layers.push(l.clone());
            }
        }

        // Pass 2: handle background layers.
        for bg in glyph.layers.iter().filter(|l| l.is_background) {
            let names_removed = layer_matches_stations(bg, &removed_set);
            let Some(bg_id) = bg.id.as_deref().filter(|s| !s.is_empty()) else {
                if names_removed {
                    return Err(CoreError::InvalidArgument(format!(
                        "Refusing to remove the station: glyph {} has a background drawing without an id linked to it",
                        gname
                    )));
                }
                next_layers.push(bg.clone());
                continue;
            };

            let surviving_indices = surviving_owners_by_bg.get(bg_id);
            if let Some(indices) = surviving_indices {
                if names_removed {
                    // Relink background to surviving owner's master/location.
                    let first_owner = &next_layers[indices[0]];
                    let mut relinked = bg.clone();
                    relinked.master = first_owner.master.clone();
                    relinked.location = first_owner.location.clone();
                    next_layers.push(relinked);
                    updated_background_count += 1;
                    glyph_changed = true;
                } else {
                    next_layers.push(bg.clone());
                }
                continue;
            }

            // No surviving non-removed owners: check restored vs removed owners.
            let mut restored_locs: Vec<&DesignLocation> = Vec::new();
            let mut had_removed_owner = false;
            for orig in glyph.layers.iter().filter(|l| {
                !l.is_background && l.background_layer_id.as_deref() == Some(bg_id)
            }) {
                if let Some(oid) = orig.id.as_deref() {
                    if let Some(loc) = restored_owner_loc.get(oid) {
                        restored_locs.push(loc);
                    } else if removed_owner_ids.contains(oid) {
                        had_removed_owner = true;
                    }
                }
            }

            if !restored_locs.is_empty() {
                if names_removed {
                    let first = restored_locs[0];
                    if restored_locs.iter().any(|l| *l != first) {
                        return Err(CoreError::InvalidArgument(format!(
                            "Refusing to restore background drawing {}::{}: its drawings go back to different locations",
                            gname, bg_id
                        )));
                    }
                    let mut moved = bg.clone();
                    moved.master = LayerType::FreeFloating;
                    moved.location = Some(first.clone());
                    next_layers.push(moved);
                    updated_background_count += 1;
                    glyph_changed = true;
                } else {
                    next_layers.push(bg.clone());
                }
            } else if had_removed_owner || names_removed {
                // Drop background whose owners were all removed or that named the removed station.
                removed_drawing_count += 1;
                glyph_changed = true;
            } else {
                next_layers.push(bg.clone());
            }
        }

        if glyph_changed {
            let mut updated = glyph.clone();
            updated.layers = next_layers;
            changed_glyphs.push(gname.to_string());
            planned_glyphs.push(updated);
        }
    }

    // Apply all mutations atomically.
    let removed_owned: HashSet<String> = removed_list.iter().cloned().collect();
    layer
        .stations_mut()
        .retain(|s| !removed_owned.contains(&s.id));
    for glyph in planned_glyphs {
        layer.put_glyph(glyph, None);
    }

    Ok(RemoveStationsResult {
        removed_station_ids: removed_list,
        restored_free_drawing_count,
        removed_drawing_count,
        updated_background_count,
        changed_glyphs,
    })
}

#[derive(Debug, Clone)]
pub struct NewStationGlyphPlan {
    pub glyph_name: String,
    pub added_layers: Vec<(String, Layer)>,
    pub removed_free_layer_id: Option<String>,
}

/// Compute all new/promoted/recomposed drawings for a new station across
/// `glyphs` in a single pure-Rust pass using `FastStationInterpolator` and
/// `recomposition::recompute_single_glyph_automatic_drawings`.
///
/// Used by `batch_yjs_ops::add_master_with_interpolated_layers_yjs` so the
/// Yjs worker batch gets the exact same cached interpolation, free-drawing
/// promotion, and automatic composite recomposition as `add_station_in_layer`
/// without any JS overlay clone or second worker round-trip.
pub fn build_new_station_drawings_batch(
    axes: &[Axis],
    existing_masters: &[Master],
    new_master: &Master,
    glyphs: &[(String, &Glyph)],
    override_locations: &HashMap<String, DesignLocation>,
) -> Result<Vec<NewStationGlyphPlan>, String> {
    let mut interpolator =
        FastStationInterpolator::new(axes, existing_masters, &new_master.location, true)?;

    let mut plans: Vec<NewStationGlyphPlan> = Vec::with_capacity(glyphs.len());
    let mut any_auto_composite = false;

    for (glyph_name, glyph) in glyphs {
        if glyph_name.is_empty() || glyph.layers.is_empty() {
            continue;
        }
        let override_target = override_locations.get(glyph_name);
        let (new_layers, removed_free_layer_id) =
            interpolator.build_layers_for_new_station(glyph, new_master, override_target)?;
        if !any_auto_composite && new_layers.iter().any(is_automatic_aligned_drawing) {
            any_auto_composite = true;
        }
        let added_layers = new_layers
            .into_iter()
            .filter_map(|l| {
                let id = l.id.clone()?;
                Some((id, l))
            })
            .collect();
        plans.push(NewStationGlyphPlan {
            glyph_name: glyph_name.clone(),
            added_layers,
            removed_free_layer_id,
        });
    }

    if any_auto_composite {
        // Build a pruned temporary FontLayer containing ONLY `station_id` layers
        // for automatic composites and their transitive component base glyphs.
        let station_id = new_master.id.as_str();
        let plan_idx_by_name: HashMap<String, usize> = plans
            .iter()
            .enumerate()
            .map(|(i, p)| (p.glyph_name.clone(), i))
            .collect();
        let glyph_by_name: HashMap<&str, &Glyph> = glyphs
            .iter()
            .map(|(name, g)| (name.as_str(), *g))
            .collect();

        let mut needed: HashSet<String> = HashSet::new();
        let mut pending: Vec<String> = Vec::new();
        for plan in &plans {
            if plan
                .added_layers
                .iter()
                .any(|(_, l)| is_automatic_aligned_drawing(l))
            {
                if needed.insert(plan.glyph_name.clone()) {
                    pending.push(plan.glyph_name.clone());
                }
            }
        }
        while let Some(gname) = pending.pop() {
            if let Some(&pidx) = plan_idx_by_name.get(gname.as_str()) {
                for (_, l) in &plans[pidx].added_layers {
                    for shape in &l.shapes {
                        if let Shape::Component(c) = shape {
                            if !c.reference.is_empty() && needed.insert(c.reference.to_string()) {
                                pending.push(c.reference.to_string());
                            }
                        }
                    }
                }
            } else if let Some(g) = glyph_by_name.get(gname.as_str()) {
                for l in &g.layers {
                    if !l.is_background
                        && crate::metrics::drawing_station_id(l) == Some(station_id)
                    {
                        for shape in &l.shapes {
                            if let Shape::Component(c) = shape {
                                if !c.reference.is_empty() && needed.insert(c.reference.to_string()) {
                                    pending.push(c.reference.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }

        let mut temp_font = babelfont::Font::new();
        temp_font.axes = axes.to_vec();
        temp_font.masters = existing_masters
            .iter()
            .map(crate::batch_ops::clone_master_without_kerning)
            .collect();
        temp_font
            .masters
            .push(crate::batch_ops::clone_master_without_kerning(new_master));

        temp_font.glyphs.0.reserve(needed.len());
        for (glyph_name, glyph) in glyphs {
            if !needed.contains(glyph_name.as_str()) {
                continue;
            }
            let station_layers: Vec<Layer> = if let Some(&pidx) =
                plan_idx_by_name.get(glyph_name.as_str())
            {
                plans[pidx]
                    .added_layers
                    .iter()
                    .map(|(_, l)| l.clone())
                    .collect()
            } else {
                glyph
                    .layers
                    .iter()
                    .filter(|l| {
                        !l.is_background
                            && crate::metrics::drawing_station_id(l) == Some(station_id)
                    })
                    .cloned()
                    .collect()
            };
            temp_font.glyphs.0.push(crate::compile::clone_glyph_with(
                glyph,
                station_layers,
                glyph.format_specific.clone(),
            ));
        }

        let mut temp_layer =
            FontLayer::from_shared(Arc::new(crate::layer::SharedUnifiedFont::from_font(
                temp_font,
            )));
        let auto_order = topo_sort_automatic_composites(&temp_layer, station_id);
        for gname in auto_order {
            if recompute_single_glyph_automatic_drawings(
                &mut temp_layer,
                gname.as_str(),
                Some(station_id),
            ) {
                if let Some(&pidx) = plan_idx_by_name.get(gname.as_str()) {
                    if let Some(updated_glyph) = temp_layer.get_glyph(gname.as_str()) {
                        for (lid, layer_slot) in &mut plans[pidx].added_layers {
                            if let Some(recomposed) = updated_glyph
                                .layers
                                .iter()
                                .find(|l| l.id.as_deref() == Some(lid.as_str()))
                            {
                                *layer_slot = recomposed.clone();
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(plans)
}

fn apply_interpolated_geometry(existing: &Layer, interpolated: Layer) -> Layer {
    let mut next = existing.clone();
    next.width = interpolated.width;
    next.shapes = interpolated.shapes;
    next.anchors = interpolated.anchors;
    if interpolated.vertical_advance.is_some() {
        next.vertical_advance = interpolated.vertical_advance;
    }
    if interpolated.vertical_origin.is_some() {
        next.vertical_origin = interpolated.vertical_origin;
    }
    next.offset = interpolated.offset;
    next
}

/// Reinterpolate every non-background drawing belonging to `station_id` from
/// the remaining stations using `FastStationInterpolator`, preserving guides,
/// background links, and layer metadata, then recompose automatic composites.
pub fn reinterpolate_station_in_layer(
    layer: &mut FontLayer,
    station_id: &str,
) -> CoreResult<ReinterpolateStationResult> {
    let Some(master) = layer.stations().iter().find(|s| s.id == station_id).cloned() else {
        return Err(CoreError::StationNotFound(format!(
            "Station '{}' not found",
            station_id
        )));
    };

    let mut interpolator =
        FastStationInterpolator::new(layer.axes(), layer.stations(), &master.location, true)
            .map_err(CoreError::InvalidArgument)?;

    let glyph_names = layer.glyph_order();
    let mut updated_glyphs: Vec<Glyph> = Vec::new();
    let mut changed_glyphs: Vec<String> = Vec::new();
    let mut reinterpolated_drawing_count: usize = 0;

    for gname in &glyph_names {
        if gname.is_empty() {
            continue;
        }
        let Some(glyph) = layer.get_glyph(gname) else {
            continue;
        };
        let mut next_glyph: Option<Glyph> = None;
        for (li, existing) in glyph.layers.iter().enumerate() {
            if existing.is_background {
                continue;
            }
            let matches_station = match &existing.master {
                LayerType::DefaultForMaster(id) | LayerType::AssociatedWithMaster(id) => {
                    id == station_id
                }
                LayerType::FreeFloating => false,
            };
            if !matches_station {
                continue;
            }
            let rules = existing.feature_variation_rules().map(Vec::as_slice);
            let override_loc = existing.location.as_ref();
            let interpolated = interpolator
                .interpolate_layer_excluding_index(glyph, rules, override_loc, Some(li))
                .map_err(|e| {
                    CoreError::InvalidArgument(format!(
                        "Interpolate {}::{} failed: {}",
                        gname,
                        existing.id.as_deref().unwrap_or("<unnamed>"),
                        e
                    ))
                })?;
            let merged = apply_interpolated_geometry(existing, interpolated);
            let target_glyph = next_glyph.get_or_insert_with(|| glyph.clone());
            target_glyph.layers[li] = merged;
            reinterpolated_drawing_count += 1;
        }
        if let Some(updated) = next_glyph {
            changed_glyphs.push(gname.to_string());
            updated_glyphs.push(updated);
        }
    }

    for glyph in updated_glyphs {
        layer.put_glyph(glyph, None);
    }

    let auto_order = topo_sort_automatic_composites(layer, station_id);
    let mut recomposed_glyph_count: usize = 0;
    for gname in auto_order {
        if recompute_single_glyph_automatic_drawings(layer, gname.as_str(), Some(station_id)) {
            recomposed_glyph_count += 1;
        }
    }

    Ok(ReinterpolateStationResult {
        station_id: station_id.to_string(),
        reinterpolated_drawing_count,
        recomposed_glyph_count,
        changed_glyphs,
    })
}

/// Fast batch reinterpolation for `batch_yjs_ops::reinterpolate_master_layers_yjs`.
/// Uses `FastStationInterpolator` + pure-Rust automatic composite recomposition
/// and returns `(target, regenerated_layer_json)` pairs ready for
/// `apply_reinterpolated_layers`.
pub fn build_reinterpolated_station_drawings_batch(
    axes: &[Axis],
    masters: &[Master],
    station_id: &str,
    glyphs: &[(String, &Glyph)],
    targets: Vec<crate::batch_ops::ReinterpolationTarget>,
) -> Result<Vec<(crate::batch_ops::ReinterpolationTarget, JsonValue)>, String> {
    let master = masters
        .iter()
        .find(|m| m.id == station_id)
        .ok_or_else(|| format!("Station '{}' not found", station_id))?;
    let mut interpolator =
        FastStationInterpolator::new(axes, masters, &master.location, true)?;

    let glyph_by_name: HashMap<&str, &Glyph> = glyphs
        .iter()
        .map(|(name, g)| (name.as_str(), *g))
        .collect();

    let mut pairs: Vec<(crate::batch_ops::ReinterpolationTarget, Layer)> =
        Vec::with_capacity(targets.len());
    let mut any_auto_composite = false;

    for target in targets {
        let glyph = glyph_by_name
            .get(target.glyph_name.as_str())
            .copied()
            .ok_or_else(|| format!("Missing glyph {}", target.glyph_name))?;
        let rules = target.layer.feature_variation_rules().map(Vec::as_slice);
        let override_loc = target.layer.location.as_ref();
        let interpolated = interpolator
            .interpolate_layer_excluding(
                glyph,
                rules,
                override_loc,
                Some(target.layer_id.as_str()),
            )
            .map_err(|e| {
                format!(
                    "Interpolate {}::{} failed: {}",
                    target.glyph_name, target.layer_id, e
                )
            })?;
        let merged = apply_interpolated_geometry(&target.layer, interpolated);
        if !any_auto_composite && is_automatic_aligned_drawing(&merged) {
            any_auto_composite = true;
        }
        pairs.push((target, merged));
    }

    if any_auto_composite {
        let mut pair_indices_by_glyph: HashMap<String, Vec<usize>> = HashMap::new();
        let mut needed: HashSet<String> = HashSet::new();
        let mut pending: Vec<String> = Vec::new();
        for (idx, (target, merged)) in pairs.iter().enumerate() {
            pair_indices_by_glyph
                .entry(target.glyph_name.clone())
                .or_default()
                .push(idx);
            if is_automatic_aligned_drawing(merged) && needed.insert(target.glyph_name.clone()) {
                pending.push(target.glyph_name.clone());
            }
        }

        while let Some(gname) = pending.pop() {
            let Some(glyph) = glyph_by_name.get(gname.as_str()).copied() else {
                continue;
            };
            let replaced = pair_indices_by_glyph.get(gname.as_str());
            for l in &glyph.layers {
                if l.is_background || crate::metrics::drawing_station_id(l) != Some(station_id) {
                    continue;
                }
                let effective = replaced
                    .and_then(|pidxs| {
                        pidxs
                            .iter()
                            .find(|&&pidx| l.id.as_deref() == Some(pairs[pidx].0.layer_id.as_str()))
                            .map(|&pidx| &pairs[pidx].1)
                    })
                    .unwrap_or(l);
                for shape in &effective.shapes {
                    if let Shape::Component(c) = shape {
                        if !c.reference.is_empty() && needed.insert(c.reference.to_string()) {
                            pending.push(c.reference.to_string());
                        }
                    }
                }
            }
        }

        let mut temp_font = babelfont::Font::new();
        temp_font.axes = axes.to_vec();
        temp_font.masters = masters
            .iter()
            .map(crate::batch_ops::clone_master_without_kerning)
            .collect();

        temp_font.glyphs.0.reserve(needed.len());
        for (gname, glyph) in glyphs {
            if !needed.contains(gname.as_str()) {
                continue;
            }
            let pidxs = pair_indices_by_glyph.get(gname.as_str());
            let mut station_layers: Vec<Layer> = Vec::new();
            for l in &glyph.layers {
                if l.is_background || crate::metrics::drawing_station_id(l) != Some(station_id) {
                    continue;
                }
                if let Some(pidx) = pidxs.and_then(|list| {
                    list.iter()
                        .copied()
                        .find(|&i| l.id.as_deref() == Some(pairs[i].0.layer_id.as_str()))
                }) {
                    station_layers.push(pairs[pidx].1.clone());
                } else {
                    station_layers.push(l.clone());
                }
            }
            temp_font.glyphs.0.push(crate::compile::clone_glyph_with(
                glyph,
                station_layers,
                glyph.format_specific.clone(),
            ));
        }

        let mut temp_layer =
            FontLayer::from_shared(Arc::new(crate::layer::SharedUnifiedFont::from_font(
                temp_font,
            )));
        let auto_order = topo_sort_automatic_composites(&temp_layer, station_id);
        for gname in auto_order {
            if recompute_single_glyph_automatic_drawings(
                &mut temp_layer,
                gname.as_str(),
                Some(station_id),
            ) {
                if let Some(pidxs) = pair_indices_by_glyph.get(gname.as_str()) {
                    if let Some(updated_glyph) = temp_layer.get_glyph(gname.as_str()) {
                        for &pidx in pidxs {
                            let lid = pairs[pidx].0.layer_id.clone();
                            if let Some(recomposed) = updated_glyph
                                .layers
                                .iter()
                                .find(|l| l.id.as_deref() == Some(lid.as_str()))
                            {
                                pairs[pidx].1 = recomposed.clone();
                            }
                        }
                    }
                }
            }
        }
    }

    let mut out = Vec::with_capacity(pairs.len());
    for (target, layer) in pairs {
        let mut layer_json = serde_json::to_value(layer)
            .map_err(|e| format!("Layer serialization failed: {}", e))?;
        if let Some(obj) = layer_json.as_object_mut() {
            obj.entry("master")
                .or_insert_with(|| serde_json::json!({ "type": "FreeFloating" }));
        }
        out.push((target, layer_json));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layer::SharedUnifiedFont;
    use babelfont::{Axis, Font, Glyph, Layer, LayerType, Master, Node, NodeType, Path, Shape};
    use fontdrasil::coords::{DesignCoord, UserCoord};
    use std::sync::Arc;

    fn make_two_master_font() -> Font {
        let mut font = Font::new();
        font.upm = 1000;
        let mut axis = Axis::new("Weight".to_string(), Tag::new(b"wght"));
        axis.min = Some(UserCoord::new(100.0));
        axis.default = Some(UserCoord::new(400.0));
        axis.max = Some(UserCoord::new(900.0));
        font.axes.push(axis);

        let mut m1 = Master::new("Light", "m-light", {
            let mut l = DesignLocation::new();
            l.insert(Tag::new(b"wght"), DesignCoord::new(100.0));
            l
        });
        m1.metrics.insert(babelfont::MetricType::CapHeight, 700);
        let mut m2 = Master::new("Bold", "m-bold", {
            let mut l = DesignLocation::new();
            l.insert(Tag::new(b"wght"), DesignCoord::new(900.0));
            l
        });
        m2.metrics.insert(babelfont::MetricType::CapHeight, 720);
        font.masters.push(m1);
        font.masters.push(m2);

        let mut g = Glyph::new("A");
        let mut l1 = Layer::new(500.0);
        l1.id = Some("m-light".to_string());
        l1.master = LayerType::DefaultForMaster("m-light".to_string());
        l1.shapes.push(Shape::Path(Path {
            id: None,
            nodes: vec![
                Node {
                    id: None,
                    x: 10.0,
                    y: 0.0,
                    nodetype: NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                },
                Node {
                    id: None,
                    x: 490.0,
                    y: 700.0,
                    nodetype: NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                },
            ],
            closed: true,
            format_specific: Default::default(),
        }));
        l1.anchors.push(Anchor {
            id: None,
            name: "top".to_string(),
            x: 250.0,
            y: 700.0,
            format_specific: Default::default(),
        });

        let mut l2 = Layer::new(700.0);
        l2.id = Some("m-bold".to_string());
        l2.master = LayerType::DefaultForMaster("m-bold".to_string());
        l2.shapes.push(Shape::Path(Path {
            id: None,
            nodes: vec![
                Node {
                    id: None,
                    x: 30.0,
                    y: 0.0,
                    nodetype: NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                },
                Node {
                    id: None,
                    x: 670.0,
                    y: 720.0,
                    nodetype: NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                },
            ],
            closed: true,
            format_specific: Default::default(),
        }));
        l2.anchors.push(Anchor {
            id: None,
            name: "top".to_string(),
            x: 350.0,
            y: 720.0,
            format_specific: Default::default(),
        });

        g.layers.push(l1);
        g.layers.push(l2);
        font.glyphs.0.push(g);
        font
    }

    #[test]
    fn fast_interpolator_matches_babelfont_exactly() {
        let font = make_two_master_font();
        let mut target = DesignLocation::new();
        target.insert(Tag::new(b"wght"), DesignCoord::new(500.0));

        let expected = font
            .interpolate_glyph_with_extrapolation("A", &target, true)
            .expect("babelfont interpolate");
        let mut fast =
            FastStationInterpolator::new(&font.axes, &font.masters, &target, true).unwrap();
        let actual = fast
            .interpolate_layer(font.glyphs.get("A").unwrap(), None, None)
            .expect("fast interpolate");

        assert_eq!(actual.width, expected.width);
        assert_eq!(actual.anchors.len(), expected.anchors.len());
        assert_eq!(actual.anchors[0].x, expected.anchors[0].x);
        assert_eq!(actual.anchors[0].y, expected.anchors[0].y);
        assert_eq!(actual.shapes.len(), expected.shapes.len());
        match (&actual.shapes[0], &expected.shapes[0]) {
            (Shape::Path(ap), Shape::Path(ep)) => {
                assert_eq!(ap.nodes.len(), ep.nodes.len());
                for (an, en) in ap.nodes.iter().zip(ep.nodes.iter()) {
                    assert_eq!(an.x, en.x);
                    assert_eq!(an.y, en.y);
                }
            }
            _ => panic!("expected Path"),
        }
    }

    #[test]
    fn add_and_remove_station_roundtrip_with_free_drawing_promotion() {
        let mut font = make_two_master_font();
        // Add a free drawing at wght=500 with custom width=612.
        let mut free = Layer::new(612.0);
        free.id = Some("free-500".to_string());
        free.master = LayerType::FreeFloating;
        let mut free_loc = DesignLocation::new();
        free_loc.insert(Tag::new(b"wght"), DesignCoord::new(500.0));
        free.location = Some(free_loc);
        font.glyphs.0[0].layers.push(free);

        let mut layer = FontLayer::from_shared(Arc::new(SharedUnifiedFont::from_font(font)));
        let res = add_station_in_layer(
            &mut layer,
            &AddStationRequest {
                location: Some(HashMap::from([("wght".to_string(), 500.0)])),
                station_id: Some("m-mid".to_string()),
                station_name: Some("Regular".to_string()),
                ..Default::default()
            },
        )
        .expect("add station");

        assert_eq!(res.station_id, "m-mid");
        assert_eq!(res.promoted_free_drawing_count, 1);
        assert_eq!(layer.stations().len(), 3);
        let g = layer.get_glyph("A").unwrap();
        assert!(g.layers.iter().all(|l| l.id.as_deref() != Some("free-500")));
        let promoted = g
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-mid"))
            .unwrap();
        assert_eq!(promoted.width, 612.0);
        assert!(promoted
            .format_specific
            .contains_key(FORMER_FREE_DRAWING_KEY));

        // Removing the station restores the former free drawing.
        let rm = remove_stations_in_layer(&mut layer, &["m-mid".to_string()])
            .expect("remove station");
        assert_eq!(rm.removed_station_ids, vec!["m-mid".to_string()]);
        assert_eq!(rm.restored_free_drawing_count, 1);
        assert_eq!(layer.stations().len(), 2);
        let g_after = layer.get_glyph("A").unwrap();
        let restored = g_after
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-mid"))
            .unwrap();
        assert_eq!(restored.master, LayerType::FreeFloating);
        assert_eq!(restored.width, 612.0);
        assert!(!restored
            .format_specific
            .contains_key(FORMER_FREE_DRAWING_KEY));
    }

    #[test]
    fn add_station_extends_axes_when_extrapolating() {
        let mut font = make_two_master_font();
        font.axes[0].default = Some(UserCoord::new(100.0));
        let mut layer = FontLayer::from_shared(Arc::new(SharedUnifiedFont::from_font(font)));
        let res = add_station_in_layer(
            &mut layer,
            &AddStationRequest {
                location: Some(HashMap::from([("wght".to_string(), 1000.0)])),
                station_id: Some("m-black".to_string()),
                station_name: Some("Black".to_string()),
                ..Default::default()
            },
        )
        .expect("add extrapolated station");

        assert!(res.axes_changed);
        assert_eq!(layer.axes()[0].max.map(|c| c.to_f64()), Some(1000.0));
        let g = layer.get_glyph("A").unwrap();
        let black = g
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-black"))
            .unwrap();
        assert_eq!(black.width, 725.0);
    }

    #[test]
    fn reinterpolate_station_restores_interpolated_geometry_and_preserves_guides() {
        let font = make_two_master_font();
        let mut layer = FontLayer::from_shared(Arc::new(SharedUnifiedFont::from_font(font)));
        add_station_in_layer(
            &mut layer,
            &AddStationRequest {
                location: Some(HashMap::from([("wght".to_string(), 500.0)])),
                station_id: Some("m-mid".to_string()),
                station_name: Some("Regular".to_string()),
                ..Default::default()
            },
        )
        .expect("add mid station");

        // Perturb the mid station's drawing width & attach a guide.
        let mut g = layer.get_glyph("A").unwrap().clone();
        let mid_layer = g
            .layers
            .iter_mut()
            .find(|l| l.id.as_deref() == Some("m-mid"))
            .unwrap();
        let expected_width = mid_layer.width;
        mid_layer.width = 999.0;
        mid_layer.guides.push(babelfont::Guide {
            id: Some("g1".to_string()),
            name: Some("ref".to_string()),
            pos: babelfont::Position {
                x: 0.0,
                y: 350.0,
                angle: 0.0,
            },
            color: None,
            format_specific: Default::default(),
        });
        layer.put_glyph(g, None);

        let res = reinterpolate_station_in_layer(&mut layer, "m-mid").expect("reinterpolate");
        assert_eq!(res.station_id, "m-mid");
        assert_eq!(res.reinterpolated_drawing_count, 1);
        let g_after = layer.get_glyph("A").unwrap();
        let mid_after = g_after
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-mid"))
            .unwrap();
        assert_eq!(mid_after.width, expected_width);
        assert_eq!(mid_after.guides.len(), 1);
        assert_eq!(mid_after.guides[0].name.as_deref(), Some("ref"));
    }

    #[test]
    fn cw2_failed_extrapolated_add_station_leaves_axes_unchanged() {
        let mut font = make_two_master_font();
        // Make layer 1 incompatible with layer 0 (extra path) so interpolation fails.
        font.glyphs.0[0].layers[1].shapes.push(Shape::Path(Path {
            id: None,
            nodes: vec![Node {
                id: None,
                x: 10.0,
                y: 10.0,
                nodetype: babelfont::NodeType::Line,
                smooth: false,
                format_specific: Default::default(),
            }],
            closed: true,
            format_specific: Default::default(),
        }));
        let mut layer = FontLayer::from_shared(Arc::new(SharedUnifiedFont::from_font(font)));
        let axes_before = layer.axes().to_vec();
        let stations_before = layer.stations().len();

        let err = add_station_in_layer(
            &mut layer,
            &AddStationRequest {
                location: Some(HashMap::from([("wght".to_string(), 1000.0)])),
                station_id: Some("m-black".to_string()),
                station_name: Some("Black".to_string()),
                ..Default::default()
            },
        )
        .expect_err("incompatible shapes must fail add_station_in_layer");

        assert!(err.to_string().contains("shapes"));
        assert_eq!(layer.axes()[0].max, axes_before[0].max);
        assert_eq!(layer.stations().len(), stations_before);
    }

    #[test]
    fn cw3_shape_count_closed_mismatch_vertical_metrics_and_unnamed_exclusion() {
        let mut font = make_two_master_font();
        let make_box = |closed: bool| {
            Shape::Path(Path {
                id: None,
                nodes: vec![
                    Node {
                        id: None,
                        x: 0.0,
                        y: 0.0,
                        nodetype: babelfont::NodeType::Line,
                        smooth: false,
                        format_specific: Default::default(),
                    },
                    Node {
                        id: None,
                        x: 100.0,
                        y: 0.0,
                        nodetype: babelfont::NodeType::Line,
                        smooth: false,
                        format_specific: Default::default(),
                    },
                ],
                closed,
                format_specific: Default::default(),
            })
        };

        // 1. Mismatched `closed` flag must fail interpolation.
        font.glyphs.0[0].layers[0].shapes = vec![make_box(true)];
        font.glyphs.0[0].layers[1].shapes = vec![make_box(false)];
        let mut target_mid = DesignLocation::new();
        target_mid.insert(Tag::new(b"wght"), DesignCoord::new(500.0));
        let mut interp =
            FastStationInterpolator::new(&font.axes, &font.masters, &target_mid, true).unwrap();
        assert!(interp
            .interpolate_layer(&font.glyphs.0[0], None, None)
            .is_err());

        // 2. Extra trailing shape on non-default layer must fail interpolation.
        font.glyphs.0[0].layers[1].shapes = vec![make_box(true), make_box(true)];
        assert!(interp
            .interpolate_layer(&font.glyphs.0[0], None, None)
            .is_err());

        // 3. Compatible layers: reinterpolate preserves vertical metrics & excludes unnamed (`id: None`) drawing.
        font.glyphs.0[0].layers[1].shapes = vec![make_box(true)];
        let mut layer = FontLayer::from_shared(Arc::new(SharedUnifiedFont::from_font(font)));
        add_station_in_layer(
            &mut layer,
            &AddStationRequest {
                location: Some(HashMap::from([("wght".to_string(), 500.0)])),
                station_id: Some("m-mid".to_string()),
                station_name: Some("Regular".to_string()),
                ..Default::default()
            },
        )
        .expect("add mid station");

        let mut g = layer.get_glyph("A").unwrap().clone();
        let mid_idx = g
            .layers
            .iter()
            .position(|l| l.id.as_deref() == Some("m-mid"))
            .unwrap();
        let expected_width = g.layers[mid_idx].width;
        g.layers[mid_idx].id = None; // unnamed drawing!
        g.layers[mid_idx].width = 999.0;
        g.layers[mid_idx].vertical_advance = Some(1000.0);
        g.layers[mid_idx].vertical_origin = Some(880.0);
        layer.put_glyph(g, None);

        let res = reinterpolate_station_in_layer(&mut layer, "m-mid").expect("reinterpolate");
        assert_eq!(res.reinterpolated_drawing_count, 1);
        let g_after = layer.get_glyph("A").unwrap();
        let mid_after = &g_after.layers[mid_idx];
        assert_eq!(
            mid_after.width, expected_width,
            "unnamed drawing must be excluded from its own interpolation"
        );
        assert_eq!(mid_after.vertical_advance, Some(1000.0));
        assert_eq!(mid_after.vertical_origin, Some(880.0));
    }
}
