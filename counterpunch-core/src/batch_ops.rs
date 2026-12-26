//! Pure-Rust batch station, axis, background-relink, and reinterpolation helpers.
//!
//! Shared between the browser WASM worker (`batch_yjs_ops.rs`) and standalone
//! `counterpunch-py` / `counterpunch-core::ydoc_write`.

use crate::interpolation::interpolate_glyph_layer;
use crate::ydoc_write::{
    drawing_station_link, set_json_map_entry, validate_drawing_identity,
};
use babelfont::{Layer, LayerType, Master};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::{HashMap, HashSet};
use yrs::Map;

pub const FORMER_FREE_DRAWING_KEY: &str = "com.counterpunch.formerFreeDrawing";

#[derive(Clone, Debug)]
pub struct ReinterpolationTarget {
    pub glyph_index: usize,
    pub glyph_name: String,
    pub layer_id: String,
    pub layer: Layer,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddMasterInterpolationLocation {
    pub glyph_name: String,
    pub design_location: fontdrasil::coords::DesignLocation,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddMasterBatchPayload {
    pub master: Master,
    #[serde(default)]
    pub interpolation_locations: Vec<AddMasterInterpolationLocation>,
    #[serde(default)]
    pub axes: Option<JsonValue>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MasterCopy {
    pub source_master_id: String,
    pub new_master_id: String,
    pub value: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AxisMasterCopyPlan {
    pub axes: JsonValue,
    pub masters: JsonValue,
    #[serde(default)]
    pub instances: Option<JsonValue>,
    pub axis_tag: String,
    pub existing_value: f64,
    #[serde(default)]
    pub copies: Vec<MasterCopy>,
    #[serde(default)]
    pub copy_intermediate_layers: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LayerEdit {
    pub layer_id: String,
    pub old_value: Option<JsonValue>,
    pub new_value: JsonValue,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BackgroundEntry {
    pub glyph_name: String,
    pub layer_id: String,
    pub owners: Vec<String>,
    pub names_removed_station: bool,
    pub surviving_owners: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum BackgroundAction {
    Keep,
    Remove,
    MoveTo(JsonValue),
    FollowOwners(Vec<String>),
}

/// CW-143: Clone a `Master` field-by-field without cloning `kerning`,
/// `kerning_rtl`, or `guides` (shared with `babelfont-fontc-build`).
pub fn clone_master_without_kerning(master: &Master) -> Master {
    Master {
        name: master.name.clone(),
        id: master.id.clone(),
        location: master.location.clone(),
        active: master.active,
        guides: Vec::new(),
        metrics: master.metrics.clone(),
        kerning: Default::default(),
        kerning_rtl: Default::default(),
        custom_ot_values: master.custom_ot_values.clone(),
        format_specific: master.format_specific.clone(),
    }
}

pub fn layer_id_for_batch(glyph_name: &str, layer: &Layer) -> Result<String, String> {
    layer.id.clone().ok_or_else(|| {
        format!(
            "Refusing to write glyph {}: one of its drawings has no id",
            glyph_name
        )
    })
}

pub fn target_location_for_layer(
    font: &babelfont::Font,
    layer: &Layer,
    forced_master: &LayerType,
    forced_location: Option<&fontdrasil::coords::DesignLocation>,
) -> Option<fontdrasil::coords::DesignLocation> {
    match forced_master {
        LayerType::AssociatedWithMaster(master_id) => {
            if let Some(location) = forced_location.cloned().or_else(|| layer.location.clone()) {
                return Some(location);
            }
            font.masters
                .iter()
                .find(|master| master.id == *master_id)
                .map(|master| master.location.clone())
        }
        LayerType::DefaultForMaster(master_id) => font
            .masters
            .iter()
            .find(|master| master.id == *master_id)
            .map(|master| master.location.clone())
            .or_else(|| forced_location.cloned().or_else(|| layer.location.clone())),
        LayerType::FreeFloating => None,
    }
}

pub fn collect_reinterpolation_targets(
    font: &babelfont::Font,
    master_id: &str,
) -> Result<Vec<ReinterpolationTarget>, String> {
    let mut targets = Vec::new();
    for (glyph_index, glyph) in font.glyphs.iter().enumerate() {
        let glyph_name = glyph.name.to_string();
        if glyph_name.is_empty() {
            continue;
        }
        for layer in &glyph.layers {
            let is_matching_master = match &layer.master {
                LayerType::DefaultForMaster(candidate) => candidate == master_id,
                LayerType::AssociatedWithMaster(candidate) => candidate == master_id,
                LayerType::FreeFloating => false,
            };
            if !is_matching_master || layer.is_background {
                continue;
            }
            let layer_id = layer_id_for_batch(&glyph_name, layer)?;
            targets.push(ReinterpolationTarget {
                glyph_index,
                glyph_name: glyph_name.clone(),
                layer_id,
                layer: layer.clone(),
            });
        }
    }
    Ok(targets)
}

pub fn find_reinterpolation_target(
    font: &babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
) -> Option<ReinterpolationTarget> {
    let (glyph_index, glyph) = font
        .glyphs
        .iter()
        .enumerate()
        .find(|(_, glyph)| glyph.name == glyph_name)?;
    let layer = glyph
        .layers
        .iter()
        .find(|layer| layer.id.as_deref() == Some(layer_id))?;
    Some(ReinterpolationTarget {
        glyph_index,
        glyph_name: glyph_name.to_string(),
        layer_id: layer_id.to_string(),
        layer: layer.clone(),
    })
}

pub fn require_reinterpolation_target(
    font: &babelfont::Font,
    glyph_name: &str,
    layer_id: &str,
) -> Result<ReinterpolationTarget, String> {
    find_reinterpolation_target(font, glyph_name, layer_id).ok_or_else(|| {
        format!(
            "Refusing to reinterpolate drawing {}::{}: the font has no such drawing",
            glyph_name, layer_id
        )
    })
}

pub fn regenerate_reinterpolation_targets<F>(
    targets: Vec<ReinterpolationTarget>,
    mut build: F,
) -> Result<Vec<(ReinterpolationTarget, JsonValue)>, String>
where
    F: FnMut(&ReinterpolationTarget) -> Result<JsonValue, String>,
{
    let mut regenerated = Vec::with_capacity(targets.len());
    for target in targets {
        let value = build(&target).map_err(|error| {
            format!(
                "drawing {}::{} cannot be rebuilt, so no drawing was changed: {}",
                target.glyph_name, target.layer_id, error
            )
        })?;
        regenerated.push((target, value));
    }
    Ok(regenerated)
}

pub fn interpolation_stub_font(
    font: &babelfont::Font,
    next_axes: Option<&JsonValue>,
) -> Result<babelfont::Font, String> {
    let mut stub = babelfont::Font::new();
    stub.upm = font.upm;
    stub.axes = match next_axes {
        Some(axes_json) => serde::Deserialize::deserialize(axes_json).map_err(|error| {
            format!(
                "Failed to apply extended axes for add-master interpolation: {}",
                error
            )
        })?,
        None => font.axes.clone(),
    };
    stub.masters = font
        .masters
        .iter()
        .map(clone_master_without_kerning)
        .collect();
    Ok(stub)
}

pub fn variation_families(glyph: &babelfont::Glyph) -> Vec<Vec<&Layer>> {
    let mut families: Vec<(&Vec<JsonValue>, Vec<&Layer>)> = Vec::new();
    for layer in &glyph.layers {
        let Some(rules) = layer.feature_variation_rules() else {
            continue;
        };
        match families.iter_mut().find(|(known, _)| *known == rules) {
            Some((_, layers)) => layers.push(layer),
            None => families.push((rules, vec![layer])),
        }
    }
    families.into_iter().map(|(_, layers)| layers).collect()
}

pub fn prepare_glyph_for_interpolation(
    glyph: &babelfont::Glyph,
    variation_rules: Option<&[JsonValue]>,
    excluded_layer_id: Option<&str>,
) -> babelfont::Glyph {
    let mut prepared = glyph.clone();
    if let Some(rules) = variation_rules {
        prepared.layers = prepared
            .layers
            .into_iter()
            .filter(|layer| layer.feature_variation_rules().map(Vec::as_slice) == Some(rules))
            .filter(|layer| excluded_layer_id.is_none() || layer.id.as_deref() != excluded_layer_id)
            .map(|mut layer| {
                layer
                    .format_specific
                    .remove(babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY);
                if layer.location.is_none() {
                    if let LayerType::AssociatedWithMaster(master_id) = &layer.master {
                        layer.master = LayerType::DefaultForMaster(master_id.clone());
                    }
                }
                layer
            })
            .collect();
    } else if let Some(layer_id) = excluded_layer_id {
        prepared
            .layers
            .retain(|candidate| candidate.id.as_deref() != Some(layer_id));
    }
    prepared
}

pub fn unused_layer_id(glyph: &babelfont::Glyph, base: &str) -> String {
    let taken = |id: &str| {
        glyph
            .layers
            .iter()
            .any(|layer| layer.id.as_deref() == Some(id))
    };
    let mut candidate = base.to_string();
    let mut suffix = 2;
    while taken(&candidate) {
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }
    candidate
}

pub fn layers_for_new_master_with_stub(
    stub: &mut babelfont::Font,
    glyph: &babelfont::Glyph,
    new_master: &Master,
    forced_location: fontdrasil::coords::DesignLocation,
) -> Result<Vec<(String, JsonValue)>, String> {
    let glyph_name = glyph.name.to_string();
    let layer_id = new_master.id.clone();
    let prototype_layer = Layer {
        id: Some(layer_id.clone()),
        master: LayerType::DefaultForMaster(new_master.id.clone()),
        location: Some(new_master.location.clone()),
        ..Layer::new(0.0)
    };
    let mut layers = vec![(
        layer_id.clone(),
        build_reinterpolated_layer_with_stub(
            stub,
            glyph,
            &glyph_name,
            &prototype_layer,
            &layer_id,
            LayerType::DefaultForMaster(new_master.id.clone()),
            Some(forced_location.clone()),
            None,
        )?,
    )];
    for (index, family) in variation_families(glyph).iter().enumerate() {
        let variation_id = unused_layer_id(glyph, &format!("{}.variation-{}", layer_id, index + 1));
        let prototype = Layer {
            id: Some(variation_id.clone()),
            master: LayerType::AssociatedWithMaster(new_master.id.clone()),
            location: None,
            format_specific: family[0].format_specific.clone(),
            ..Layer::new(0.0)
        };
        layers.push((
            variation_id.clone(),
            build_reinterpolated_layer_with_stub(
                stub,
                glyph,
                &glyph_name,
                &prototype,
                &variation_id,
                LayerType::AssociatedWithMaster(new_master.id.clone()),
                Some(forced_location.clone()),
                None,
            )?,
        ));
    }
    Ok(layers)
}

#[allow(clippy::too_many_arguments)]
pub fn build_reinterpolated_layer_with_stub(
    stub: &mut babelfont::Font,
    glyph: &babelfont::Glyph,
    glyph_name: &str,
    source_layer: &Layer,
    forced_layer_id: &str,
    forced_master: LayerType,
    forced_location: Option<fontdrasil::coords::DesignLocation>,
    excluded_layer_id: Option<&str>,
) -> Result<JsonValue, String> {
    let target_location =
        target_location_for_layer(stub, source_layer, &forced_master, forced_location.as_ref())
            .ok_or_else(|| {
                format!(
                    "No target design location for {}::{}",
                    glyph_name, forced_layer_id
                )
            })?;

    let variation_rules = source_layer.feature_variation_rules().cloned();
    let prepared_glyph =
        prepare_glyph_for_interpolation(glyph, variation_rules.as_deref(), excluded_layer_id);
    stub.glyphs.0.clear();
    stub.glyphs.0.push(prepared_glyph);

    let mut interpolated = interpolate_glyph_layer(stub, glyph_name, &target_location, true)
        .map_err(|error| {
            format!(
                "Interpolate {}::{} failed: {}",
                glyph_name, forced_layer_id, error
            )
        })?;

    interpolated.id = Some(forced_layer_id.to_string());
    interpolated.master = forced_master;
    interpolated.location = match &interpolated.master {
        LayerType::AssociatedWithMaster(_) => forced_location,
        LayerType::DefaultForMaster(_) | LayerType::FreeFloating => None,
    };
    if variation_rules.is_some() {
        interpolated.location = source_layer.location.clone();
        if let Some(attributes) = source_layer
            .format_specific
            .get(babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY)
        {
            interpolated.format_specific.insert(
                babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(),
                attributes.clone(),
            );
        }
    }

    let mut layer_json = serde_json::to_value(interpolated)
        .map_err(|error| format!("Layer serialization failed: {}", error))?;
    if let Some(object) = layer_json.as_object_mut() {
        object
            .entry("master")
            .or_insert_with(|| serde_json::json!({ "type": "FreeFloating" }));
    }
    Ok(layer_json)
}

pub fn merge_reinterpolated_layer(existing: &JsonValue, regenerated: JsonValue) -> JsonValue {
    let JsonValue::Object(regenerated) = regenerated else {
        return regenerated;
    };
    let JsonValue::Object(existing) = existing else {
        return JsonValue::Object(regenerated);
    };
    let mut merged = existing.clone();
    // CT-65: Babelfont serialization omits empty `shapes`/`anchors` and None vertical metrics;
    // explicitly clear them so stale fields from `existing` never survive re-interpolation.
    for list_key in ["shapes", "anchors"] {
        if !regenerated.contains_key(list_key) {
            merged.insert(list_key.to_string(), JsonValue::Array(Vec::new()));
        }
    }
    for opt_key in ["vertical_advance", "vertical_origin", "offset"] {
        if !regenerated.contains_key(opt_key) {
            merged.remove(opt_key);
        }
    }
    for (key, value) in regenerated {
        if key != "guides" {
            merged.insert(key, value);
        }
    }
    JsonValue::Object(merged)
}

pub fn parse_add_master_batch_payload(
    payload_json: &str,
) -> Result<
    (
        Master,
        HashMap<String, fontdrasil::coords::DesignLocation>,
        Option<JsonValue>,
    ),
    String,
> {
    if let Ok(payload) = serde_json::from_str::<AddMasterBatchPayload>(payload_json) {
        let locations = payload
            .interpolation_locations
            .into_iter()
            .map(|location| (location.glyph_name, location.design_location))
            .collect();
        return Ok((payload.master, locations, payload.axes));
    }
    let master: Master = serde_json::from_str(payload_json)
        .map_err(|error| format!("Master parse failed for Rust batch add-master: {}", error))?;
    Ok((master, HashMap::new(), None))
}

pub fn former_free_drawing(
    layer_id: &str,
    drawing: Option<&JsonValue>,
) -> Result<Option<JsonValue>, String> {
    let Some(drawing) = drawing else {
        return Ok(None);
    };
    let Some(marker) = drawing
        .get("format_specific")
        .and_then(|format_specific| format_specific.get(FORMER_FREE_DRAWING_KEY))
    else {
        return Ok(None);
    };
    let location = marker
        .get("location")
        .filter(|location| location.is_object())
        .cloned()
        .ok_or_else(|| {
            format!(
                "Refusing to restore drawing {}: “{}” has no location object",
                layer_id, FORMER_FREE_DRAWING_KEY
            )
        })?;
    let mut restored = drawing.clone();
    let object = restored
        .as_object_mut()
        .ok_or_else(|| format!("drawing {} is not an object", layer_id))?;
    object.insert(
        "master".into(),
        serde_json::json!({ "type": "FreeFloating" }),
    );
    object.insert("location".into(), location);
    if let Some(format_specific) = object
        .get_mut("format_specific")
        .and_then(JsonValue::as_object_mut)
    {
        format_specific.remove(FORMER_FREE_DRAWING_KEY);
    }
    if restored.get("geometryError").is_some() {
        return Err(format!(
            "Refusing to write drawing {} with a geometry error",
            layer_id
        ));
    }
    validate_drawing_identity(layer_id, &restored)
        .map_err(|error| format!("Refusing to write {}", error))?;
    Ok(Some(restored))
}

pub fn restore_free_drawing(
    txn: &mut yrs::TransactionMut,
    layers_map: &yrs::MapRef,
    layer_id: &str,
    restored: &JsonValue,
) -> Result<(), String> {
    let Some(yrs::types::Value::YMap(layer_map)) = layers_map.get(txn, layer_id) else {
        return Err(format!(
            "Refusing to restore drawing {}: it is not stored as a map",
            layer_id
        ));
    };
    for key in ["master", "location"] {
        set_json_map_entry(txn, &layer_map, key, &restored[key])?;
    }
    match layer_map.get(txn, "format_specific") {
        Some(yrs::types::Value::YMap(format_specific)) => {
            format_specific.remove(txn, FORMER_FREE_DRAWING_KEY);
        }
        _ => {
            return Err(format!(
                "Refusing to restore drawing {}: its format_specific is not stored as a map",
                layer_id
            ))
        }
    }
    Ok(())
}

pub fn layer_names_station(layer: &Layer, station_ids: &[String]) -> bool {
    match &layer.master {
        LayerType::DefaultForMaster(id) | LayerType::AssociatedWithMaster(id) => {
            station_ids.iter().any(|station_id| station_id == id)
        }
        LayerType::FreeFloating => false,
    }
}

pub fn collect_background_entries(
    font: &babelfont::Font,
    removed_station_ids: &[String],
    targets: &[ReinterpolationTarget],
) -> Result<Vec<BackgroundEntry>, String> {
    let target_keys: HashSet<(&str, &str)> = targets
        .iter()
        .map(|target| (target.glyph_name.as_str(), target.layer_id.as_str()))
        .collect();
    let mut entries = Vec::new();
    for glyph in font.glyphs.iter() {
        let glyph_name = glyph.name.to_string();
        for background in glyph.layers.iter().filter(|layer| layer.is_background) {
            let names_removed_station = layer_names_station(background, removed_station_ids);
            let Some(background_id) = background.id.as_deref().filter(|id| !id.is_empty()) else {
                if names_removed_station {
                    return Err(format!(
                        "Refusing to remove the station: glyph {} has a background drawing without an id linked to it",
                        glyph_name
                    ));
                }
                continue;
            };
            let mut owners = Vec::new();
            let mut surviving_owners = Vec::new();
            for owner in glyph.layers.iter().filter(|layer| {
                !layer.is_background && layer.background_layer_id.as_deref() == Some(background_id)
            }) {
                match owner.id.as_deref() {
                    Some(owner_id) if target_keys.contains(&(glyph_name.as_str(), owner_id)) => {
                        owners.push(owner_id.to_string())
                    }
                    Some(owner_id) if !owner_id.is_empty() => {
                        surviving_owners.push(owner_id.to_string())
                    }
                    _ if names_removed_station => {
                        return Err(format!(
                            "Refusing to remove the station: background drawing {}::{} is linked to it, and a drawing without an id that stays owns it",
                            glyph_name, background_id
                        ));
                    }
                    _ => surviving_owners.push(String::new()),
                }
            }
            if !surviving_owners.is_empty() && !names_removed_station {
                continue;
            }
            if owners.is_empty() && !names_removed_station {
                continue;
            }
            entries.push(BackgroundEntry {
                glyph_name: glyph_name.clone(),
                layer_id: background_id.to_string(),
                owners,
                names_removed_station,
                surviving_owners,
            });
        }
    }
    Ok(entries)
}

pub fn background_action(
    entry: &BackgroundEntry,
    restored: &HashMap<(String, String), Option<JsonValue>>,
) -> Result<BackgroundAction, String> {
    if !entry.surviving_owners.is_empty() {
        return Ok(BackgroundAction::FollowOwners(
            entry.surviving_owners.clone(),
        ));
    }
    let mut locations = Vec::new();
    for owner in &entry.owners {
        let outcome = restored
            .get(&(entry.glyph_name.clone(), owner.clone()))
            .ok_or_else(|| {
                format!(
                    "background drawing {}::{}: its drawing {} was not handled",
                    entry.glyph_name, entry.layer_id, owner
                )
            })?;
        if let Some(location) = outcome {
            locations.push(location);
        }
    }
    let Some(first) = locations.first() else {
        return Ok(BackgroundAction::Remove);
    };
    if !entry.names_removed_station {
        return Ok(BackgroundAction::Keep);
    }
    if locations.iter().any(|location| location != first) {
        return Err(format!(
            "Refusing to restore background drawing {}::{}: its drawings go back to different locations",
            entry.glyph_name, entry.layer_id
        ));
    }
    Ok(BackgroundAction::MoveTo((*first).clone()))
}

pub fn moved_background(
    layer_id: &str,
    old: Option<&JsonValue>,
    location: &JsonValue,
) -> Result<JsonValue, String> {
    if !location.is_object() {
        return Err(format!(
            "Refusing to restore background drawing {}: the location is not an object",
            layer_id
        ));
    }
    relinked_background(
        layer_id,
        old,
        &serde_json::json!({ "type": "FreeFloating" }),
        Some(location),
    )
}

pub fn owners_link(
    glyph_name: &str,
    background_id: &str,
    owners: &[(String, Option<JsonValue>)],
) -> Result<(JsonValue, Option<JsonValue>), String> {
    let mut link: Option<(JsonValue, Option<JsonValue>)> = None;
    for (owner_id, stored) in owners {
        let stored = stored.as_ref().ok_or_else(|| {
            format!(
                "Refusing to relink background drawing {}::{}: its drawing {} is not stored",
                glyph_name, background_id, owner_id
            )
        })?;
        let master = drawing_station_link(owner_id, stored).map_err(|error| {
            format!(
                "Refusing to relink background drawing {}::{}: {}",
                glyph_name, background_id, error
            )
        })?;
        let location = stored.get("location").cloned();
        match &link {
            None => link = Some((master, location)),
            Some((first_master, first_location)) => {
                if *first_master != master || *first_location != location {
                    return Err(format!(
                        "Refusing to relink background drawing {}::{}: the drawings that own it sit at different locations",
                        glyph_name, background_id
                    ));
                }
            }
        }
    }
    link.ok_or_else(|| {
        format!(
            "Refusing to relink background drawing {}::{}: no drawing owns it",
            glyph_name, background_id
        )
    })
}

pub fn relinked_background(
    layer_id: &str,
    old: Option<&JsonValue>,
    master: &JsonValue,
    location: Option<&JsonValue>,
) -> Result<JsonValue, String> {
    let old = old.ok_or_else(|| {
        format!(
            "Refusing to restore background drawing {}: it is not stored",
            layer_id
        )
    })?;
    let mut moved = old.clone();
    let object = moved
        .as_object_mut()
        .ok_or_else(|| format!("drawing {} is not an object", layer_id))?;
    object.insert("master".into(), master.clone());
    match location {
        Some(location) => {
            object.insert("location".into(), location.clone());
        }
        None => {
            object.remove("location");
        }
    }
    if moved.get("geometryError").is_some() {
        return Err(format!(
            "Refusing to write drawing {} with a geometry error",
            layer_id
        ));
    }
    validate_drawing_identity(layer_id, &moved)
        .map_err(|error| format!("Refusing to write {}", error))?;
    Ok(moved)
}

pub fn write_moved_background(
    txn: &mut yrs::TransactionMut,
    layers_map: &yrs::MapRef,
    layer_id: &str,
    moved: &JsonValue,
) -> Result<(), String> {
    let Some(yrs::types::Value::YMap(layer_map)) = layers_map.get(txn, layer_id) else {
        return Err(format!(
            "Refusing to restore background drawing {}: it is not stored as a map",
            layer_id
        ));
    };
    set_json_map_entry(txn, &layer_map, "master", &moved["master"])?;
    match moved.get("location") {
        Some(location) => set_json_map_entry(txn, &layer_map, "location", location)?,
        None => {
            layer_map.remove(txn, "location");
        }
    }
    Ok(())
}

pub fn resolve_background_entry_edit(
    entry: &BackgroundEntry,
    action: BackgroundAction,
    old_value: Option<&JsonValue>,
    owners: &[(String, Option<JsonValue>)],
) -> Result<Option<JsonValue>, String> {
    match action {
        BackgroundAction::Keep | BackgroundAction::Remove => Ok(None),
        BackgroundAction::MoveTo(location) => {
            moved_background(&entry.layer_id, old_value, &location).map(Some)
        }
        BackgroundAction::FollowOwners(_) => {
            let (master, location) = owners_link(&entry.glyph_name, &entry.layer_id, owners)?;
            relinked_background(&entry.layer_id, old_value, &master, location.as_ref()).map(Some)
        }
    }
}

pub fn layer_master_link(layer: &JsonValue) -> Option<(&str, &str)> {
    let master = layer.get("master")?;
    Some((
        master.get("type")?.as_str()?,
        master.get("master")?.as_str()?,
    ))
}

pub fn set_location_coordinate(layer: &mut JsonValue, tag: &str, value: f64) {
    if let Some(location) = layer.get_mut("location").and_then(JsonValue::as_object_mut) {
        location.insert(tag.to_string(), serde_json::json!(value));
    }
}

pub fn layer_copy_edits(
    layers: &[(String, JsonValue)],
    plan: &AxisMasterCopyPlan,
) -> Result<Vec<LayerEdit>, String> {
    for (layer_id, layer) in layers {
        validate_drawing_identity(layer_id, layer)?;
    }
    let mut edits = Vec::new();
    for (layer_id, layer) in layers {
        let has_location = layer.get("location").is_some_and(JsonValue::is_object);
        if has_location && layer["location"].get(&plan.axis_tag).is_none() {
            let mut next = layer.clone();
            set_location_coordinate(&mut next, &plan.axis_tag, plan.existing_value);
            edits.push(LayerEdit {
                layer_id: layer_id.clone(),
                old_value: Some(layer.clone()),
                new_value: next,
            });
        }
    }

    let by_id: HashMap<&str, &JsonValue> = layers
        .iter()
        .map(|(id, layer)| (id.as_str(), layer))
        .collect();
    for copy in &plan.copies {
        let mut selected: Vec<&str> = layers
            .iter()
            .filter(|(_, layer)| layer.get("is_background") != Some(&JsonValue::Bool(true)))
            .filter(|(_, layer)| match layer_master_link(layer) {
                Some(("DefaultForMaster", master)) => master == copy.source_master_id,
                Some(("AssociatedWithMaster", master)) => {
                    master == copy.source_master_id
                        && (plan.copy_intermediate_layers || layer.get("location").is_none())
                }
                _ => false,
            })
            .map(|(id, _)| id.as_str())
            .collect();
        let mut index = 0;
        while index < selected.len() {
            let background = by_id[selected[index]]
                .get("background_layer_id")
                .and_then(JsonValue::as_str);
            if let Some(background) = background {
                if by_id.contains_key(background) && !selected.contains(&background) {
                    selected.push(background);
                }
            }
            index += 1;
        }

        let new_ids: HashMap<&str, String> = selected
            .iter()
            .map(|&old_id| {
                let is_default = by_id[old_id].get("is_background") != Some(&JsonValue::Bool(true))
                    && layer_master_link(by_id[old_id]).is_some_and(|(kind, master)| {
                        kind == "DefaultForMaster" && master == copy.source_master_id
                    });
                let new_id = if is_default {
                    copy.new_master_id.clone()
                } else {
                    format!("{}-{}", copy.new_master_id, old_id)
                };
                (old_id, new_id)
            })
            .collect();

        for &old_id in &selected {
            let mut next = by_id[old_id].clone();
            let object = next
                .as_object_mut()
                .ok_or_else(|| format!("drawing {} is not an object", old_id))?;
            object.insert("id".into(), JsonValue::String(new_ids[old_id].clone()));
            if let Some(master) = object.get_mut("master").and_then(JsonValue::as_object_mut) {
                if master.get("master").and_then(JsonValue::as_str) == Some(&copy.source_master_id)
                {
                    master.insert(
                        "master".into(),
                        JsonValue::String(copy.new_master_id.clone()),
                    );
                }
            }
            match object
                .get("background_layer_id")
                .and_then(JsonValue::as_str)
            {
                Some(background) => match new_ids.get(background) {
                    Some(new_background) => {
                        object.insert(
                            "background_layer_id".into(),
                            JsonValue::String(new_background.clone()),
                        );
                    }
                    None => {
                        object.remove("background_layer_id");
                    }
                },
                None => {}
            }
            set_location_coordinate(&mut next, &plan.axis_tag, copy.value);
            validate_drawing_identity(&new_ids[old_id], &next)?;
            edits.push(LayerEdit {
                layer_id: new_ids[old_id].clone(),
                old_value: None,
                new_value: next,
            });
        }
    }
    Ok(edits)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchLayerTarget {
    pub glyph_name: String,
    pub layer_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchLayerOperation {
    pub glyph_name: String,
    pub layer_id: String,
    pub old_value: Option<JsonValue>,
    pub new_value: Option<JsonValue>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchValueOperation {
    pub old_value: Option<JsonValue>,
    pub new_value: JsonValue,
}

impl BatchValueOperation {
    pub fn to_json(&self) -> JsonValue {
        serde_json::json!({
            "oldValue": self.old_value,
            "newValue": self.new_value,
        })
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchMetadata {
    pub changed_glyphs: Vec<String>,
    pub layer_targets: Vec<BatchLayerTarget>,
    pub layer_operations: Vec<BatchLayerOperation>,
    pub masters_operation: Option<BatchValueOperation>,
    pub axes_operation: Option<BatchValueOperation>,
    pub instances_operation: Option<BatchValueOperation>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rust_complete: bool,
}

impl BatchMetadata {
    pub fn to_json(&self) -> JsonValue {
        let mut obj = serde_json::json!({
            "changedGlyphs": self.changed_glyphs,
            "layerTargets": self.layer_targets.iter().map(|t| serde_json::json!({
                "glyphName": t.glyph_name, "layerId": t.layer_id,
            })).collect::<Vec<JsonValue>>(),
            "layerOperations": self.layer_operations.iter().map(|op| serde_json::json!({
                "glyphName": op.glyph_name, "layerId": op.layer_id,
                "oldValue": op.old_value, "newValue": op.new_value,
            })).collect::<Vec<JsonValue>>(),
            "mastersOperation": self.masters_operation.as_ref().map(BatchValueOperation::to_json),
            "axesOperation": self.axes_operation.as_ref().map(BatchValueOperation::to_json),
            "instancesOperation": self.instances_operation.as_ref().map(BatchValueOperation::to_json),
        });
        if self.rust_complete {
            if let Some(map) = obj.as_object_mut() {
                map.insert("rustComplete".to_string(), JsonValue::Bool(true));
            }
        }
        obj
    }
}

pub struct ClonedGlyphDoc {
    pub glyph_id: String,
    pub glyph_name: String,
    pub doc: yrs::Doc,
    pub edits: EditRecorder,
}

pub fn glyph_document_id(glyph_id: &str) -> String {
    format!("glyph:{}", glyph_id)
}

pub fn encode_glyph_edits(clones: &[ClonedGlyphDoc]) -> Result<Vec<(String, Vec<u8>)>, String> {
    clones
        .iter()
        .filter(|c| c.edits.has_edits())
        .map(|c| Ok((glyph_document_id(&c.glyph_id), c.edits.packet()?)))
        .collect()
}

pub enum GlyphWriteStore<'doc> {
    Core {
        txn: yrs::TransactionMut<'doc>,
        font_map: yrs::MapRef,
    },
    Sharded {
        clones: Vec<ClonedGlyphDoc>,
        index: HashMap<String, usize>,
        context: &'static str,
        missing_verb: &'static str,
    },
}

impl<'doc> GlyphWriteStore<'doc> {
    pub fn core(txn: yrs::TransactionMut<'doc>, font_map: yrs::MapRef) -> Self {
        Self::Core { txn, font_map }
    }

    pub fn core_from_doc(doc: &'doc yrs::Doc) -> Result<Self, String> {
        use yrs::{ReadTxn, Transact};
        let txn = doc.transact_mut();
        let font_map = txn
            .get_map("font")
            .ok_or_else(|| "Missing font map in cloned Y.Doc".to_string())?;
        Ok(Self::Core { txn, font_map })
    }

    pub fn sharded(
        clones: Vec<ClonedGlyphDoc>,
        context: &'static str,
        missing_verb: &'static str,
    ) -> Self {
        let index: HashMap<String, usize> = clones
            .iter()
            .enumerate()
            .map(|(i, c)| (c.glyph_name.clone(), i))
            .collect();
        Self::Sharded {
            clones,
            index,
            context,
            missing_verb,
        }
    }

    pub fn is_sharded(&self) -> bool {
        matches!(self, Self::Sharded { .. })
    }

    pub fn shard_doc_index(&self, glyph_name: &str) -> Result<usize, String> {
        match self {
            Self::Sharded {
                index,
                context,
                missing_verb,
                ..
            } => index.get(glyph_name).copied().ok_or_else(|| {
                format!(
                    "{}: glyph {} has drawings to {} but its glyph document is not loaded",
                    context, glyph_name, missing_verb
                )
            }),
            Self::Core { .. } => unreachable!("shard_doc_index called on Core store"),
        }
    }

    pub fn require_glyph(&self, glyph_name: &str) -> Result<(), String> {
        if self.is_sharded() {
            self.shard_doc_index(glyph_name)?;
        }
        Ok(())
    }

    pub fn read_layer<F>(&self, glyph_name: &str, layer_id: &str, read_core: F) -> Result<Option<JsonValue>, String>
    where
        F: FnOnce(&yrs::TransactionMut<'doc>, &str, &str) -> Result<Option<JsonValue>, String>,
    {
        use yrs::{Map, ReadTxn, Transact};
        match self {
            Self::Core { txn, .. } => read_core(txn, glyph_name, layer_id),
            Self::Sharded { clones, .. } => {
                let idx = self.shard_doc_index(glyph_name)?;
                let txn = clones[idx].doc.transact();
                let Some(glyph_map) = txn.get_map("glyph") else {
                    return Ok(None);
                };
                let Some(yrs::types::Value::YMap(layers_map)) = glyph_map.get(&txn, "layers") else {
                    return Ok(None);
                };
                let Some(yrs::types::Value::YMap(layer_map)) = layers_map.get(&txn, layer_id) else {
                    return Ok(None);
                };
                let mut traces = Vec::new();
                let layer_json = crate::ydoc_read::from_ydrawing_map(
                    &txn,
                    &layer_map,
                    Some(glyph_name),
                    &mut traces,
                )
                .map_err(|e| format!("drawing {layer_id}: {}", e.prefixed()))?;
                crate::ydoc_write::validate_drawing_identity(layer_id, &layer_json)?;
                Ok(Some(layer_json))
            }
        }
    }

    fn with_shard_txn_mut(
        &mut self,
        glyph_name: &str,
        f: impl FnOnce(&mut yrs::TransactionMut) -> Result<(), String>,
    ) -> Result<(), String> {
        use yrs::Transact;
        let idx = self.shard_doc_index(glyph_name)?;
        if let Self::Sharded { clones, .. } = self {
            let mut txn = clones[idx].doc.transact_mut();
            f(&mut txn)?;
        }
        Ok(())
    }

    pub fn upsert_layer(
        &mut self,
        glyph_name: &str,
        layer_id: &str,
        value: &JsonValue,
    ) -> Result<(), String> {
        match self {
            Self::Core { txn, font_map } => {
                crate::ydoc_write::upsert_layer_json(txn, font_map, glyph_name, layer_id, value)
            }
            Self::Sharded { .. } => self.with_shard_txn_mut(glyph_name, |txn| {
                crate::ydoc_write::upsert_layer_on_glyph_root(txn, layer_id, value)
            }),
        }
    }

    pub fn upsert_and_record(
        &mut self,
        recorder: &mut BatchChangeRecorder,
        glyph_name: String,
        layer_id: String,
        old_value: Option<JsonValue>,
        new_value: JsonValue,
    ) -> Result<(), String> {
        self.upsert_layer(&glyph_name, &layer_id, &new_value)?;
        recorder.record(glyph_name, layer_id, old_value, Some(new_value));
        Ok(())
    }

    pub fn remove_layer(&mut self, glyph_name: &str, layer_id: &str) -> Result<(), String> {
        match self {
            Self::Core { txn, font_map } => {
                crate::ydoc_write::remove_layer_json(txn, font_map, glyph_name, layer_id)
            }
            Self::Sharded { .. } => self.with_shard_txn_mut(glyph_name, |txn| {
                crate::ydoc_write::remove_layer_on_glyph_root(txn, layer_id)
            }),
        }
    }

    pub fn with_layers_map_mut(
        &mut self,
        glyph_name: &str,
        f: impl FnOnce(&mut yrs::TransactionMut, &yrs::MapRef) -> Result<(), String>,
    ) -> Result<(), String> {
        match self {
            Self::Core { txn, font_map } => {
                let (_, layers_map) =
                    crate::ydoc_write::glyph_maps_for_layer_edit(txn, font_map, glyph_name)?;
                f(txn, &layers_map)
            }
            Self::Sharded { .. } => self.with_shard_txn_mut(glyph_name, |txn| {
                let (_, layers_map) = crate::ydoc_write::glyph_root_maps(txn)?;
                f(txn, &layers_map)
            }),
        }
    }

    pub fn into_shard_clones(self) -> Option<Vec<ClonedGlyphDoc>> {
        match self {
            Self::Core { .. } => None,
            Self::Sharded { clones, .. } => Some(clones),
        }
    }
}

pub fn apply_reinterpolated_layers<F>(
    store: &mut GlyphWriteStore<'_>,
    regenerated: Vec<(ReinterpolationTarget, JsonValue)>,
    read_core: F,
) -> Result<BatchMetadata, String>
where
    F: Fn(&yrs::TransactionMut<'_>, &str, &str) -> Result<Option<JsonValue>, String>,
{
    let mut recorder = BatchChangeRecorder::default();
    for (target, regenerated_value) in regenerated {
        let old_value = store
            .read_layer(&target.glyph_name, &target.layer_id, &read_core)?
            .ok_or_else(|| {
                format!(
                    "Missing raw Y.Doc layer {}::{} during reinterpolation",
                    target.glyph_name, target.layer_id
                )
            })?;
        let new_value = merge_reinterpolated_layer(&old_value, regenerated_value);
        store.upsert_and_record(
            &mut recorder,
            target.glyph_name,
            target.layer_id,
            Some(old_value),
            new_value,
        )?;
    }
    Ok(recorder.into_metadata(None, None, None))
}

pub fn apply_remove_masters_layers<F>(
    store: &mut GlyphWriteStore<'_>,
    targets: Vec<ReinterpolationTarget>,
    background_entries: &[BackgroundEntry],
    read_core: F,
) -> Result<BatchChangeRecorder, String>
where
    F: Fn(&yrs::TransactionMut<'_>, &str, &str) -> Result<Option<JsonValue>, String>,
{
    let mut restored_locations: HashMap<(String, String), Option<JsonValue>> = HashMap::new();
    let mut recorder = BatchChangeRecorder::default();
    for target in targets {
        let old_value = store.read_layer(&target.glyph_name, &target.layer_id, &read_core)?;
        let restored = former_free_drawing(&target.layer_id, old_value.as_ref())?;
        match &restored {
            Some(restored) => {
                store.with_layers_map_mut(&target.glyph_name, |txn, layers_map| {
                    restore_free_drawing(txn, layers_map, &target.layer_id, restored)
                })?;
            }
            None => store.remove_layer(&target.glyph_name, &target.layer_id)?,
        }
        restored_locations.insert(
            (target.glyph_name.clone(), target.layer_id.clone()),
            restored.as_ref().map(|r| r["location"].clone()),
        );
        recorder.record(target.glyph_name, target.layer_id, old_value, restored);
    }
    for entry in background_entries {
        let action = background_action(entry, &restored_locations)?;
        if action == BackgroundAction::Keep {
            continue;
        }
        let old_value = store.read_layer(&entry.glyph_name, &entry.layer_id, &read_core)?;
        let mut owners = Vec::new();
        if let BackgroundAction::FollowOwners(owner_ids) = &action {
            for owner_id in owner_ids {
                owners.push((
                    owner_id.clone(),
                    store.read_layer(&entry.glyph_name, owner_id, &read_core)?,
                ));
            }
        }
        let new_value = resolve_background_entry_edit(entry, action, old_value.as_ref(), &owners)?;
        match &new_value {
            Some(moved) => {
                store.with_layers_map_mut(&entry.glyph_name, |txn, layers_map| {
                    write_moved_background(txn, layers_map, &entry.layer_id, moved)
                })?;
            }
            None => store.remove_layer(&entry.glyph_name, &entry.layer_id)?,
        }
        recorder.record(
            entry.glyph_name.clone(),
            entry.layer_id.clone(),
            old_value,
            new_value,
        );
    }
    Ok(recorder)
}

pub fn apply_axis_copy_layers<F>(
    store: &mut GlyphWriteStore<'_>,
    glyph_layer_ids: &[(String, Vec<String>)],
    plan: &AxisMasterCopyPlan,
    read_core: F,
) -> Result<BatchChangeRecorder, String>
where
    F: Fn(&yrs::TransactionMut<'_>, &str, &str) -> Result<Option<JsonValue>, String>,
{
    let mut recorder = BatchChangeRecorder::default();
    for (glyph_name, layer_ids) in glyph_layer_ids {
        if store.is_sharded() && layer_ids.is_empty() {
            continue;
        }
        store.require_glyph(glyph_name)?;
        let layers: Vec<(String, JsonValue)> = layer_ids
            .iter()
            .map(|id| {
                Ok(store
                    .read_layer(glyph_name, id, &read_core)?
                    .map(|json| (id.clone(), json)))
            })
            .filter_map(Result::transpose)
            .collect::<Result<_, String>>()?;
        let layer_edits =
            layer_copy_edits(&layers, plan).map_err(|e| format!("{}: {}", glyph_name, e))?;
        for edit in layer_edits {
            store.upsert_and_record(
                &mut recorder,
                glyph_name.to_string(),
                edit.layer_id,
                edit.old_value,
                edit.new_value,
            )?;
        }
    }
    Ok(recorder)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerSnapshotOverride {
    pub glyph_name: String,
    pub layer_id: String,
    pub layer: JsonValue,
}

/// Records the update of every transaction committed on a batch clone after
/// it was loaded.
pub struct EditRecorder {
    pub updates: std::rc::Rc<std::cell::RefCell<Vec<Vec<u8>>>>,
    _subscription: yrs::Subscription,
}

impl EditRecorder {
    pub fn attach(doc: &yrs::Doc) -> Result<Self, String> {
        let updates: std::rc::Rc<std::cell::RefCell<Vec<Vec<u8>>>> =
            std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink = updates.clone();
        let subscription = doc
            .observe_update_v1(move |_, event| sink.borrow_mut().push(event.update.clone()))
            .map_err(|error| format!("Batch edit recorder failed to attach: {:?}", error))?;
        Ok(Self {
            updates,
            _subscription: subscription,
        })
    }

    pub fn has_edits(&self) -> bool {
        !self.updates.borrow().is_empty()
    }

    pub fn packet(&self) -> Result<Vec<u8>, String> {
        use yrs::updates::encoder::Encode;
        let updates = self.updates.borrow();
        match updates.len() {
            0 => Ok(yrs::Update::new().encode_v1()),
            1 => Ok(updates[0].clone()),
            _ => {
                let parts: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
                yrs::merge_updates_v1(&parts)
                    .map_err(|error| format!("Batch edit merge failed: {:?}", error))
            }
        }
    }
}

#[derive(Default)]
pub struct BatchChangeRecorder {
    pub changed_glyphs: HashSet<String>,
    pub layer_targets: Vec<BatchLayerTarget>,
    pub layer_operations: Vec<BatchLayerOperation>,
}

impl BatchChangeRecorder {
    pub fn record(
        &mut self,
        glyph_name: String,
        layer_id: String,
        old_value: Option<JsonValue>,
        new_value: Option<JsonValue>,
    ) {
        self.changed_glyphs.insert(glyph_name.clone());
        self.layer_targets.push(BatchLayerTarget {
            glyph_name: glyph_name.clone(),
            layer_id: layer_id.clone(),
        });
        self.layer_operations.push(BatchLayerOperation {
            glyph_name,
            layer_id,
            old_value,
            new_value,
        });
    }

    pub fn into_metadata(
        self,
        masters_operation: Option<BatchValueOperation>,
        axes_operation: Option<BatchValueOperation>,
        instances_operation: Option<BatchValueOperation>,
    ) -> BatchMetadata {
        BatchMetadata {
            changed_glyphs: self.changed_glyphs.into_iter().collect(),
            layer_targets: self.layer_targets,
            layer_operations: self.layer_operations,
            masters_operation,
            axes_operation,
            instances_operation,
            rust_complete: false,
        }
    }
}

pub fn stations_after_adding(
    stations: &[JsonValue],
    new_station: JsonValue,
) -> Result<JsonValue, String> {
    use crate::ydoc_write::keyed_entry_id;
    let new_id = keyed_entry_id(&new_station, "id")
        .ok_or_else(|| "Refusing to add a station without an id".to_string())?;
    for station in stations {
        let id = keyed_entry_id(station, "id")
            .ok_or_else(|| "Refusing to edit stations: a stored station has no id".to_string())?;
        if id == new_id {
            return Err(format!(
                "Refusing to add station {}: it is already stored",
                new_id
            ));
        }
    }
    let mut next = stations.to_vec();
    next.push(new_station);
    Ok(JsonValue::Array(next))
}

pub fn stations_after_removing(
    stations: &[JsonValue],
    removed_ids: &[String],
) -> Result<Option<JsonValue>, String> {
    use crate::ydoc_write::keyed_entry_id;
    let mut next = Vec::with_capacity(stations.len());
    for station in stations {
        let id = keyed_entry_id(station, "id")
            .ok_or_else(|| "Refusing to edit stations: a stored station has no id".to_string())?;
        if !removed_ids.iter().any(|removed| removed == id) {
            next.push(station.clone());
        }
    }
    Ok((next.len() != stations.len()).then_some(JsonValue::Array(next)))
}

pub fn masters_for_core_storage(masters: &JsonValue, is_layout_2: bool) -> JsonValue {
    if !is_layout_2 {
        return masters.clone();
    }
    let Some(items) = masters.as_array() else {
        return masters.clone();
    };
    JsonValue::Array(
        items
            .iter()
            .map(|station| {
                let Some(obj) = station.as_object() else {
                    return station.clone();
                };
                let mut stripped = obj.clone();
                stripped.remove("kerning");
                stripped.remove("kerning_rtl");
                JsonValue::Object(stripped)
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ct65_merge_reinterpolated_layer_clears_omitted_shapes_anchors_and_vertical_metrics() {
        let existing = serde_json::json!({
            "id": "L1",
            "width": 500.0,
            "guides": [{"pos": [0.0, 0.0]}],
            "shapes": [{"nodes": [], "closed": true}],
            "anchors": [{"name": "top", "x": 100.0, "y": 500.0}],
            "vertical_advance": 1000.0,
            "vertical_origin": 880.0
        });
        let regenerated = serde_json::json!({
            "id": "L1",
            "width": 600.0
        });
        let merged = merge_reinterpolated_layer(&existing, regenerated);
        assert_eq!(merged["width"], serde_json::json!(600.0));
        assert_eq!(merged["guides"], existing["guides"]);
        assert_eq!(merged["shapes"], serde_json::json!([]));
        assert_eq!(merged["anchors"], serde_json::json!([]));
        assert!(merged.get("vertical_advance").is_none());
        assert!(merged.get("vertical_origin").is_none());
    }

    #[test]
    fn cw247_batch_metadata_serialize_matches_to_json() {
        let meta = BatchMetadata {
            changed_glyphs: vec!["A".to_string(), "B".to_string()],
            layer_targets: vec![BatchLayerTarget {
                glyph_name: "A".to_string(),
                layer_id: "M1".to_string(),
            }],
            layer_operations: vec![BatchLayerOperation {
                glyph_name: "A".to_string(),
                layer_id: "M1".to_string(),
                old_value: Some(serde_json::json!({"width": 500})),
                new_value: None,
            }],
            masters_operation: Some(BatchValueOperation {
                old_value: None,
                new_value: serde_json::json!([{"id": "M1"}]),
            }),
            axes_operation: None,
            instances_operation: Some(BatchValueOperation {
                old_value: Some(serde_json::json!([])),
                new_value: serde_json::json!([{"name": "Reg"}]),
            }),
            rust_complete: false,
        };
        let serialized_val: JsonValue =
            serde_json::from_str(&crate::ydoc::to_json_string_presized(&meta).unwrap()).unwrap();
        assert_eq!(serialized_val, meta.to_json());
    }
}
