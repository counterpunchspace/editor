// Glyph interpolation module
//
// This module provides functions for interpolating glyphs at specific locations
// in the design space using babelfont's VariationModel-based multi-axis interpolation.
// Optimized with per-request caching for batch operations.

use babelfont::{Layer, Tag};
use fontdrasil::coords::{DesignCoord, DesignLocation, Location, NormalizedSpace, UserCoord};
use fontdrasil::variations::VariationModel;
use serde_json::Value as JsonValue;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Arc;
use wasm_bindgen::prelude::*;

fn location_has_unknown_axis(font: &babelfont::Font, location: &DesignLocation) -> bool {
    location
        .iter()
        .any(|(tag, _)| !font.axes.iter().any(|axis| axis.tag == *tag))
}

fn strip_unknown_axes_from_location(
    font: &babelfont::Font,
    location: &DesignLocation,
) -> DesignLocation {
    let mut cleaned = location.clone();
    cleaned.retain(|tag, _| font.axes.iter().any(|axis| axis.tag == *tag));
    cleaned
}

pub fn interpolate_glyph_layer(
    font: &babelfont::Font,
    glyph_name: &str,
    target_location: &DesignLocation,
    extrapolate: bool,
) -> Result<Layer, String> {
    let target_dirty = location_has_unknown_axis(font, target_location);
    let masters_dirty = font
        .masters
        .iter()
        .any(|master| location_has_unknown_axis(font, &master.location));
    let glyph_layers_dirty = font.glyphs.get(glyph_name).is_some_and(|glyph| {
        glyph.layers.iter().any(|layer| {
            !layer.is_background
                && !layer.is_feature_variation()
                && layer
                    .location
                    .as_ref()
                    .is_some_and(|loc| location_has_unknown_axis(font, loc))
        })
    });

    if !target_dirty && !masters_dirty && !glyph_layers_dirty {
        return font
            .interpolate_glyph_with_extrapolation(glyph_name, target_location, extrapolate)
            .map_err(|e| format!("{:?}", e));
    }

    let Some(glyph) = font.glyphs.get(glyph_name) else {
        return font
            .interpolate_glyph_with_extrapolation(glyph_name, target_location, extrapolate)
            .map_err(|e| format!("{:?}", e));
    };

    let mut stub = babelfont::Font {
        upm: font.upm,
        axes: font.axes.clone(),
        masters: font.masters.clone(),
        glyphs: babelfont::GlyphList(vec![glyph.clone()]),
        ..babelfont::Font::default()
    };
    crate::sanitize_dangling_axis_references(&mut stub);
    let cleaned_target = strip_unknown_axes_from_location(&stub, target_location);
    stub.interpolate_glyph_with_extrapolation(glyph_name, &cleaned_target, extrapolate)
        .map_err(|e| format!("{:?}", e))
}

/// Look up an interpolated glyph layer in `layer_cache`, or interpolate and
/// cache it on a miss. Returns `(Arc<Layer>, was_cache_hit)` so callers reuse
/// cached layers in O(1) without deep-cloning outlines or metadata.
pub(crate) fn get_or_interpolate_cached_layer(
    font: &babelfont::Font,
    glyph_name: &str,
    design_location: &DesignLocation,
    extrapolate: bool,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
) -> Result<(Arc<Layer>, bool), String> {
    if let Some(cached) = layer_cache.borrow().get(glyph_name) {
        return Ok((Arc::clone(cached), true));
    }
    let interpolated = Arc::new(interpolate_glyph_layer(
        font,
        glyph_name,
        design_location,
        extrapolate,
    )?);
    layer_cache
        .borrow_mut()
        .insert(glyph_name.to_string(), Arc::clone(&interpolated));
    Ok((interpolated, false))
}

fn normalize_vertical_metric_value(metric_name: &str, metric_value: f64) -> f64 {
    if metric_name == "WinDescent" && metric_value > 0.0 {
        -metric_value
    } else {
        metric_value
    }
}

pub(crate) fn parse_userspace_location(
    font: &babelfont::Font,
    location_json: &str,
) -> Result<(HashMap<String, f64>, DesignLocation), JsValue> {
    // Parse location from JSON (user space coordinates)
    let location_map: HashMap<String, f64> = serde_json::from_str(location_json)
        .map_err(|e| JsValue::from_str(&format!("Location parse error: {}", e)))?;

    // Convert user space to design space using axis mappings. Axes the font
    // does not define are skipped: normalize_location rejects them, and they
    // are stale data (another font, a removed axis, an old URL).
    let mut design_location = DesignLocation::new();
    for (tag_str, user_value) in &location_map {
        let tag = Tag::from_str(tag_str)
            .map_err(|e| JsValue::from_str(&format!("Invalid tag '{}': {}", tag_str, e)))?;
        let Some(axis) = font.axes.iter().find(|a| a.tag == tag) else {
            continue;
        };
        let design_value = match axis.userspace_to_designspace(UserCoord::new(*user_value)) {
            Ok(design_coord) => design_coord,
            Err(e) => {
                web_sys::console::warn_1(&format!("[Rust] Warning: Could not convert user space value {} for axis {}: {:?}. Using value as-is.", user_value, tag_str, e).into());
                DesignCoord::new(*user_value)
            }
        };
        design_location.insert(tag, design_value);
    }

    Ok((location_map, design_location))
}

fn metric_type_json_key(metric: &babelfont::MetricType) -> &str {
    use babelfont::MetricType;
    match metric {
        MetricType::XHeight => "XHeight",
        MetricType::CapHeight => "CapHeight",
        MetricType::Ascender => "Ascender",
        MetricType::Descender => "Descender",
        MetricType::ItalicAngle => "ItalicAngle",
        MetricType::HheaAscender => "HheaAscender",
        MetricType::HheaDescender => "HheaDescender",
        MetricType::HheaLineGap => "HheaLineGap",
        MetricType::WinAscent => "WinAscent",
        MetricType::WinDescent => "WinDescent",
        MetricType::TypoAscender => "TypoAscender",
        MetricType::TypoDescender => "TypoDescender",
        MetricType::TypoLineGap => "TypoLineGap",
        MetricType::SubscriptXSize => "SubscriptXSize",
        MetricType::SubscriptYSize => "SubscriptYSize",
        MetricType::SubscriptXOffset => "SubscriptXOffset",
        MetricType::SubscriptYOffset => "SubscriptYOffset",
        MetricType::SuperscriptXSize => "SuperscriptXSize",
        MetricType::SuperscriptYSize => "SuperscriptYSize",
        MetricType::SuperscriptXOffset => "SuperscriptXOffset",
        MetricType::SuperscriptYOffset => "SuperscriptYOffset",
        MetricType::StrikeoutSize => "StrikeoutSize",
        MetricType::StrikeoutPosition => "StrikeoutPosition",
        MetricType::UnderlinePosition => "UnderlinePosition",
        MetricType::UnderlineThickness => "UnderlineThickness",
        MetricType::HheaCaretSlopeRise => "HheaCaretSlopeRise",
        MetricType::HheaCaretSlopeRun => "HheaCaretSlopeRun",
        MetricType::HheaCaretOffset => "HheaCaretOffset",
        MetricType::VheaAscender => "VheaAscender",
        MetricType::VheaDescender => "VheaDescender",
        MetricType::VheaLineGap => "VheaLineGap",
        MetricType::VheaCaretSlopeRise => "VheaCaretSlopeRise",
        MetricType::VheaCaretSlopeRun => "VheaCaretSlopeRun",
        MetricType::VheaCaretOffset => "VheaCaretOffset",
        MetricType::Custom(name) => name.as_str(),
    }
}

pub(crate) fn interpolate_vertical_metrics(
    font: &babelfont::Font,
    target_location: &DesignLocation,
    extrapolate: bool,
) -> Result<JsonValue, String> {
    let axis_order: Vec<babelfont::Tag> = font.axes.iter().map(|axis| axis.tag).collect();
    let target_normalized = font
        .normalize_location(strip_unknown_axes_from_location(font, target_location))
        .map_err(|e| format!("Failed to normalize target location: {:?}", e))?;

    // Deduplicate normalized master locations (preserving last-master-wins
    // semantics when two masters share the same normalized location) and collect
    // metric values directly from `master.metrics` without JSON round-tripping.
    let mut unique_locations: Vec<Location<NormalizedSpace>> =
        Vec::with_capacity(font.masters.len());
    let mut loc_to_index: HashMap<Location<NormalizedSpace>, usize> =
        HashMap::with_capacity(font.masters.len());
    let mut metric_entries: HashMap<&str, HashMap<usize, f64>> = HashMap::new();

    for master in &font.masters {
        let normalized_location = font
            .normalize_location(strip_unknown_axes_from_location(font, &master.location))
            .map_err(|e| format!("Failed to normalize master location: {:?}", e))?;
        let loc_idx = if let Some(&idx) = loc_to_index.get(&normalized_location) {
            idx
        } else {
            let idx = unique_locations.len();
            unique_locations.push(normalized_location.clone());
            loc_to_index.insert(normalized_location, idx);
            idx
        };

        for (metric_type, &raw_value) in &master.metrics {
            let metric_name = metric_type_json_key(metric_type);
            let normalized_value = normalize_vertical_metric_value(metric_name, raw_value as f64);
            metric_entries
                .entry(metric_name)
                .or_default()
                .insert(loc_idx, normalized_value);
        }
    }

    let mut interpolated_metrics = serde_json::Map::with_capacity(metric_entries.len());

    // Group metrics that share the exact same set of present master locations so
    // we construct and evaluate a single `VariationModel` per unique location set
    // (typically 1 model total instead of 8–12 identical models per slider frame).
    let mut groups: HashMap<Vec<usize>, Vec<(&str, HashMap<usize, f64>)>> = HashMap::new();
    for (metric_name, loc_values) in metric_entries {
        if loc_values.is_empty() {
            continue;
        }
        if loc_values.len() == 1 {
            if let Some(&val) = loc_values.values().next() {
                if val.is_finite() {
                    interpolated_metrics.insert(metric_name.to_string(), JsonValue::from(val));
                }
            }
            continue;
        }
        let mut loc_indices: Vec<usize> = loc_values.keys().copied().collect();
        loc_indices.sort_unstable();
        groups
            .entry(loc_indices)
            .or_default()
            .push((metric_name, loc_values));
    }

    for (loc_indices, group_metrics) in groups {
        let locations_for_group: HashSet<Location<NormalizedSpace>> = loc_indices
            .iter()
            .map(|&idx| unique_locations[idx].clone())
            .collect();
        let model = if extrapolate {
            VariationModel::new_extrapolating(locations_for_group, axis_order.clone())
        } else {
            VariationModel::new(locations_for_group, axis_order.clone())
        };

        let mut values_by_location: HashMap<Location<NormalizedSpace>, Vec<f64>> =
            HashMap::with_capacity(loc_indices.len());
        for &idx in &loc_indices {
            let mut row = Vec::with_capacity(group_metrics.len());
            for (_, loc_values) in &group_metrics {
                row.push(loc_values[&idx]);
            }
            values_by_location.insert(unique_locations[idx].clone(), row);
        }

        let deltas = model
            .deltas(&values_by_location)
            .map_err(|e| format!("Failed computing metric deltas: {:?}", e))?;
        let interpolated = model.interpolate_from_deltas(&target_normalized, &deltas);

        for ((metric_name, _), value) in group_metrics.into_iter().zip(interpolated.into_iter()) {
            if value.is_finite() {
                interpolated_metrics.insert(metric_name.to_string(), JsonValue::from(value));
            }
        }
    }

    Ok(JsonValue::Object(interpolated_metrics))
}

/// Serialize a layer with cached interpolation - for batch operations
/// Uses shared caches for interpolated layers and serialized JSON to avoid redundant work
pub fn serialize_layer_with_components_cached(
    layer: &Layer,
    font: &babelfont::Font,
    location: &DesignLocation,
    extrapolate: bool,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
    json_cache: &RefCell<HashMap<String, JsonValue>>,
) -> Result<JsonValue, String> {
    // Track visited glyphs to prevent infinite recursion in this call
    let mut visited = HashSet::new();
    serialize_layer_recursive_cached(
        layer,
        font,
        location,
        extrapolate,
        &mut visited,
        layer_cache,
        json_cache,
    )
}

/// Recursive helper with caching
fn serialize_layer_recursive_cached(
    layer: &Layer,
    font: &babelfont::Font,
    location: &DesignLocation,
    extrapolate: bool,
    visited: &mut HashSet<String>,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
    json_cache: &RefCell<HashMap<String, JsonValue>>,
) -> Result<JsonValue, String> {
    // First serialize the layer to JSON
    let mut layer_json: JsonValue =
        serde_json::to_value(layer).map_err(|e| format!("Failed to serialize layer: {}", e))?;

    // Get mutable access to shapes array
    if let Some(shapes) = layer_json.get_mut("shapes") {
        if let Some(shapes_array) = shapes.as_array_mut() {
            // Process each shape
            for shape_json in shapes_array.iter_mut() {
                // Check if this is a component (serde(untagged) so no wrapper)
                // Components have "reference" field, paths have "nodes" field
                if let Some(component) = shape_json.as_object_mut() {
                    let cached_or_missing: Option<Result<JsonValue, String>> =
                        match component.get("reference").and_then(|r| r.as_str()) {
                            Some(reference) if visited.contains(reference) => None,
                            Some(reference) => {
                                let cache = json_cache.borrow();
                                if let Some(cached_json) = cache.get(reference) {
                                    Some(Ok(cached_json.clone()))
                                } else {
                                    Some(Err(reference.to_string()))
                                }
                            }
                            None => None,
                        };

                    let reference = match cached_or_missing {
                        Some(Ok(cached_json)) => {
                            component.insert("layerData".to_string(), cached_json);
                            continue;
                        }
                        Some(Err(reference)) => reference,
                        None => continue,
                    };

                    visited.insert(reference.clone());

                    // Get interpolated layer from cache or interpolate
                    let component_layer = match get_or_interpolate_cached_layer(
                        font,
                        &reference,
                        location,
                        extrapolate,
                        layer_cache,
                    ) {
                        Ok((layer, _)) => layer,
                        Err(_) => {
                            visited.remove(&reference);
                            continue;
                        }
                    };

                    // Recursively serialize - returns full layer JSON
                    if let Ok(component_layer_json) = serialize_layer_recursive_cached(
                        &component_layer,
                        font,
                        location,
                        extrapolate,
                        visited,
                        layer_cache,
                        json_cache,
                    ) {
                        // Cache and insert the full layer JSON as layerData
                        visited.remove(&reference);
                        json_cache
                            .borrow_mut()
                            .insert(reference, component_layer_json.clone());
                        component.insert("layerData".to_string(), component_layer_json);
                    } else {
                        visited.remove(&reference);
                    }
                }
            }
        }
    }

    // Return the full layer JSON object (not just shapes)
    // Note: layerData fields added to components are for runtime rendering only
    // and must be stripped before passing font data to compile_babelfont()
    Ok(layer_json)
}
