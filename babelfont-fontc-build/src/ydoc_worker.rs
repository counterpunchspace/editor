//! Worker-side Y.Doc / doc-store / cloud hydration / patch-apply logic.

use super::*;

// ── Yjs / yrs helpers (delegated to `counterpunch_core::ydoc`) ───────────────

pub(crate) fn yrs_value_to_json<T: ReadTxn>(
    value: yrs::types::Value,
    txn: &T,
) -> Result<serde_json::Value, String> {
    Ok(match value {
        yrs::types::Value::Any(any) => counterpunch_core::ydoc::yval_to_json(txn, yrs::types::Value::Any(any)),
        yrs::types::Value::YMap(map_ref) => yrs_map_to_json(&map_ref, txn)?,
        yrs::types::Value::YArray(arr_ref) => arr_ref
            .iter(txn)
            .map(|v| yrs_value_to_json(v, txn))
            .collect::<Result<Vec<_>, _>>()
            .map(serde_json::Value::Array)?,
        yrs::types::Value::YText(text_ref) => serde_json::Value::String(text_ref.get_string(txn)),
        _ => serde_json::Value::Null,
    })
}

fn yrs_map_to_json<T: ReadTxn>(
    map_ref: &yrs::MapRef,
    txn: &T,
) -> Result<serde_json::Value, String> {
    let mut obj = serde_json::Map::new();
    for (k, v) in map_ref.iter(txn) {
        obj.insert(k.to_string(), yrs_value_to_json(v, txn)?);
    }
    if obj.contains_key("featuresById") || obj.contains_key("featureOrder") {
        reconstruct_features_indexed_map(&mut obj)?;
    }
    if is_babelfont_features_object(&obj) {
        let mut features = serde_json::Value::Object(obj);
        normalize_babelfont_feature_code(&mut features);
        return Ok(features);
    }
    Ok(serde_json::Value::Object(obj))
}

pub(crate) fn ydoc_layer_to_json<T: ReadTxn>(
    layer_id: &str,
    layer_val: yrs::types::Value,
    txn: &T,
) -> Result<serde_json::Value, String> {
    let layer_json = yrs_value_to_json(layer_val, txn)
        .map_err(|error| format!("drawing {layer_id}: {error}"))?;
    let serde_json::Value::Object(mut layer_obj) = layer_json else {
        return Err(format!("drawing {layer_id} is not stored as a map"));
    };

    // Reconstruct legacy indexed-map structures back to flat arrays. Current
    // JS storage keeps shapes as the flat resting field, so prefer it over any
    // stale shapesById/shapeOrder remnants that may still exist in old docs.
    // `geometryTopology`, `nodePositionsById` and `shapeDataById` have been
    // written together since they were introduced. A position or shape-data
    // map without its topology lost the topology: it is never read as a
    // drawing without geometry, and never laid over cached outlines.
    if !layer_obj.contains_key("geometryTopology") {
        for key in ["nodePositionsById", "shapeDataById"] {
            if layer_obj.contains_key(key) {
                return Err(format!(
                    "drawing {layer_id} geometry: {key} is stored without geometryTopology"
                ));
            }
        }
    }
    if layer_obj.contains_key("geometryTopology") {
        reconstruct_normalized_layer_geometry(&mut layer_obj)
            .map_err(|error| format!("drawing {layer_id} geometry: {error}"))?;
    } else if !layer_obj.contains_key("shapes") {
        reconstruct_indexed_map_array(&mut layer_obj, "shapes", "shapesById", "shapeOrder")
            .map_err(|error| format!("drawing {layer_id}: {error}"))?;
    } else {
        layer_obj.remove("shapesById");
        layer_obj.remove("shapeOrder");
    }
    require_indexed_item_ids(&layer_obj, "anchorsById")
        .map_err(|error| format!("drawing {layer_id}: {error}"))?;
    reconstruct_indexed_map_array(&mut layer_obj, "anchors", "anchorsById", "anchorOrder")
        .map_err(|error| format!("drawing {layer_id}: {error}"))?;
    reconstruct_indexed_map_array(&mut layer_obj, "guides", "guidesById", "guideOrder")
        .map_err(|error| format!("drawing {layer_id}: {error}"))?;

    // For each shape, reconstruct nodes from nodesById+nodeOrder
    if let Some(serde_json::Value::Array(shapes)) = layer_obj.get_mut("shapes") {
        for shape in shapes.iter_mut() {
            let serde_json::Value::Object(ref mut obj) = shape else {
                continue;
            };
            // Reconstruct nodes from indexed-map
            reconstruct_indexed_map_array(obj, "nodes", "nodesById", "nodeOrder")
                .map_err(|error| format!("drawing {layer_id}: {error}"))?;
            // Babelfont always writes a path's `closed` flag, and every
            // writer kept it beside the nodes. A path without it lost it: it
            // is never read as open.
            if obj.contains_key("nodes")
                && !obj.get("closed").is_some_and(serde_json::Value::is_boolean)
            {
                let shape_id = obj
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("without an id");
                return Err(format!(
                    "drawing {layer_id}: path {shape_id} is stored without its closed flag"
                ));
            }
        }
    }
    let layer_json = serde_json::Value::Object(layer_obj);
    validate_drawing_identity(layer_id, &layer_json)?;
    Ok(layer_json)
}

pub(crate) fn reconstruct_normalized_layer_geometry(
    layer_obj: &mut serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let topology_raw = layer_obj
        .get("geometryTopology")
        .and_then(|value| value.as_str())
        .ok_or_else(|| "geometryTopology must be a JSON string".to_string())?;
    let topology = counterpunch_core::drawing_geometry::decode_geometry_topology(topology_raw)?;
    let positions = match layer_obj.get("nodePositionsById") {
        Some(serde_json::Value::Object(map)) => map,
        Some(_) => return Err("nodePositionsById must be an object".to_string()),
        None => return Err("geometryTopology is stored without nodePositionsById".to_string()),
    };
    let shape_data = match layer_obj.get("shapeDataById") {
        Some(serde_json::Value::Object(map)) => map,
        Some(_) => return Err("shapeDataById must be an object".to_string()),
        None => return Err("geometryTopology is stored without shapeDataById".to_string()),
    };
    let shapes = counterpunch_core::drawing_geometry::reconstruct_shapes_from_geometry(
        &topology, positions, shape_data, false,
    )
    .map_err(|err| err.message().to_string())?;
    layer_obj.insert("shapes".to_string(), serde_json::Value::Array(shapes));
    layer_obj.remove("geometryTopology");
    layer_obj.remove("nodePositionsById");
    layer_obj.remove("shapeDataById");
    Ok(())
}

/// Reconstruct a flat JSON array from an indexed-map structure
/// (*ById + *Order → array). Removes the *ById and *Order keys.
/// Turn `by_id_key` + `order_key` into the `array_key` list, by the rule of
/// `items_in_order`. An id that is not a string, an item the order does not
/// list, or one half of the pair without the other is damage and an error.
pub(crate) fn reconstruct_indexed_map_array(
    obj: &mut serde_json::Map<String, serde_json::Value>,
    array_key: &str,
    by_id_key: &str,
    order_key: &str,
) -> Result<(), String> {
    let (by_id, order) = match (obj.remove(by_id_key), obj.remove(order_key)) {
        (None, None) => return Ok(()),
        (Some(serde_json::Value::Object(by_id)), Some(serde_json::Value::Array(order))) => {
            (by_id, order)
        }
        (Some(_), None) => return Err(format!("{by_id_key} is stored without {order_key}")),
        (None, Some(_)) => return Err(format!("{order_key} is stored without {by_id_key}")),
        (Some(serde_json::Value::Object(_)), Some(_)) => {
            return Err(format!("{order_key} must be an array"))
        }
        (Some(_), Some(_)) => return Err(format!("{by_id_key} must be an object")),
    };
    let arr = items_in_order(&by_id, &order, by_id_key, order_key)?;
    obj.insert(array_key.to_string(), serde_json::Value::Array(arr));
    Ok(())
}

/// The ids `order` lists, in its sequence, that are read as items of
/// `by_id`, the same rule as `readIndexedPairIds` in the webapp.
///
/// A writer moves an id by deleting its order entry and inserting a new one
/// (a longest-common-subsequence diff), and deletes an item together with
/// its original order entry. So concurrent editing leaves two states that
/// are not damage: an order entry whose item a collaborator deleted while
/// another moved it (the delete wins, and the id is skipped), and an id two
/// collaborators moved at once, listed twice (it is read once, at its first
/// place). An id that is not a string, or an item the order does not list,
/// no interleaving produces: writers add an item only with a fresh id and
/// its order entry in one transaction, and edit an existing item field by
/// field, never by a new map. Those are damage and an error.
// `ids_in_order` and `items_in_order` live in `counterpunch_core::ydoc_write`.

/// Every writer stores an anchor's id inside the anchor, under the key it
/// is stored by (`applyIndexedMapArray`, `drawingToYMap`, and
/// `write_collection_as_indexed_map` here). An anchor without its id, or with
/// another one, is damaged: its id is never taken from the key.
fn require_indexed_item_ids(
    obj: &serde_json::Map<String, serde_json::Value>,
    by_id_key: &str,
) -> Result<(), String> {
    let Some(serde_json::Value::Object(by_id)) = obj.get(by_id_key) else {
        return Ok(());
    };
    for (key, item) in by_id {
        match item.get("id") {
            Some(serde_json::Value::String(id)) if id == key => {}
            Some(serde_json::Value::String(id)) => {
                return Err(format!("{by_id_key}.{key} has the id {id}"))
            }
            _ => return Err(format!("{by_id_key}.{key} has no id")),
        }
    }
    Ok(())
}

/// JS stores OpenType features as `featuresById` + `featureOrder` with
/// `{ tag, code }` records. Babelfont JSON needs `features: [[tag, code], ...]`.
/// The order is read by the rule of `ids_in_order`. A damaged pair (one half
/// without the other, a feature the order does not list, a feature without
/// its tag or code) is an error: nothing damaged is skipped or filled in.
pub(crate) fn reconstruct_features_indexed_map(
    obj: &mut serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let (by_id, order) = match (obj.remove("featuresById"), obj.remove("featureOrder")) {
        (Some(serde_json::Value::Object(by_id)), Some(serde_json::Value::Array(order))) => {
            (by_id, order)
        }
        (None, None) => return Ok(()),
        (Some(_), None) => return Err("featuresById is stored without featureOrder".into()),
        (None, Some(_)) => return Err("featureOrder is stored without featuresById".into()),
        (Some(serde_json::Value::Object(_)), Some(_)) => {
            return Err("featureOrder must be an array".into())
        }
        (Some(_), Some(_)) => return Err("featuresById must be an object".into()),
    };
    let ids = ids_in_order(&by_id, &order, "featuresById", "featureOrder")?;
    let mut arr = Vec::with_capacity(ids.len());
    for id in ids {
        let item = &by_id[id];
        let field = |key: &str| {
            item.get(key)
                .cloned()
                .ok_or_else(|| format!("featuresById.{} has no {}", id, key))
        };
        arr.push(serde_json::json!([field("tag")?, field("code")?]));
    }
    obj.insert("features".to_string(), serde_json::Value::Array(arr));
    Ok(())
}

fn is_babelfont_features_object(obj: &serde_json::Map<String, serde_json::Value>) -> bool {
    matches!(obj.get("classes"), Some(serde_json::Value::Object(_)))
        || matches!(obj.get("prefixes"), Some(serde_json::Value::Object(_)))
        || matches!(obj.get("features"), Some(serde_json::Value::Array(_)))
}

/// JS stores kern groups as nested true-maps (`{ A: { B: true } }`).
/// Babelfont wants `{ A: ["B"] }`.
fn reconstruct_true_map_to_array(value: serde_json::Value, numeric: bool) -> serde_json::Value {
    let serde_json::Value::Object(map) = value else {
        return value;
    };
    if map.values().any(|v| v != &serde_json::Value::Bool(true)) {
        return serde_json::Value::Object(map);
    }
    if numeric {
        let mut nums: Vec<u32> = map.keys().filter_map(|k| k.parse().ok()).collect();
        nums.sort_unstable();
        return serde_json::Value::Array(nums.into_iter().map(serde_json::Value::from).collect());
    }
    let mut keys: Vec<String> = map.keys().cloned().collect();
    keys.sort();
    serde_json::Value::Array(keys.into_iter().map(serde_json::Value::String).collect())
}

fn reconstruct_kern_group_value(value: serde_json::Value) -> serde_json::Value {
    let serde_json::Value::Object(mut groups) = value else {
        return value;
    };
    for (_, members) in groups.iter_mut() {
        *members = reconstruct_true_map_to_array(std::mem::take(members), false);
    }
    serde_json::Value::Object(groups)
}

fn reconstruct_kern_group_dicts(obj: &mut serde_json::Map<String, serde_json::Value>) {
    for key in ["first_kern_groups", "second_kern_groups"] {
        let Some(value) = obj.remove(key) else {
            continue;
        };
        obj.insert(key.to_string(), reconstruct_kern_group_value(value));
    }
}

/// Convert a single glyph Y.Map to a babelfont glyph JSON object.
/// Handles the special `layers` sub-map (Y.Map<layer_id, Y.Map>) → array.
fn ydoc_glyph_to_json<T: ReadTxn>(
    glyph_name: &str,
    glyph_map: &yrs::MapRef,
    txn: &T,
) -> Result<serde_json::Value, String> {
    let mut glyph_obj = serde_json::Map::new();
    for (gk, gv) in glyph_map.iter(txn) {
        if gk == "sync" {
            continue;
        }
        if gk == "layers" {
            if let yrs::types::Value::YMap(layers_map) = gv {
                let mut layers_array: Vec<serde_json::Value> = Vec::new();
                for (layer_id, layer_val) in layers_map.iter(txn) {
                    layers_array.push(
                        ydoc_layer_to_json(&layer_id, layer_val, txn)
                            .map_err(|error| format!("glyph {glyph_name}: {error}"))?,
                    );
                }
                glyph_obj.insert("layers".to_string(), serde_json::Value::Array(layers_array));
            } else {
                glyph_obj.insert(
                    gk.to_string(),
                    yrs_value_to_json(gv, txn)
                        .map_err(|error| format!("glyph {glyph_name}: {error}"))?,
                );
            }
        } else {
            glyph_obj.insert(
                gk.to_string(),
                yrs_value_to_json(gv, txn)
                    .map_err(|error| format!("glyph {glyph_name}: {error}"))?,
            );
        }
    }
    if let Some(codepoints) = glyph_obj.remove("codepoints") {
        glyph_obj.insert(
            "codepoints".to_string(),
            reconstruct_true_map_to_array(codepoints, true),
        );
    }
    // Ensure glyph has its name field
    if !glyph_obj.contains_key("name") {
        glyph_obj.insert(
            "name".to_string(),
            serde_json::Value::String(glyph_name.to_string()),
        );
    }
    Ok(serde_json::Value::Object(glyph_obj))
}

/// Convert the full Y.Doc (keyed by root map "font") to a babelfont JSON Value.
///
/// Mirrors `yDocToJson` from `change-bridge-ydoc.ts`:
/// - `glyphs` Y.Map<glyph_name, Y.Map> → JSON array of glyph objects
/// - Each glyph's `layers` Y.Map<layer_id, Y.Map> → JSON array of layer objects
/// - Everything else follows the standard Y.type → JSON mapping
/// Extract the core `font` map JSON and `layout` kerning range from `txn`
/// WITHOUT locking `FEATURES_DOC` or `KERNING_DOCS`. Callers holding `Y_DOC`
/// must call this, drop `Y_DOC`, and then run
/// `merge_layout_documents_into_font_json` sequentially (CW-05).
fn ydoc_to_babelfont_json_core_with_txn<T: ReadTxn>(
    txn: &T,
) -> Result<(serde_json::Value, Option<std::ops::Range<u32>>), String> {
    let kerning_range = layout_kerning_range(txn);
    let Some(font_map) = txn.get_map("font") else {
        return Ok((
            serde_json::Value::Object(serde_json::Map::new()),
            kerning_range,
        ));
    };
    let mut result = serde_json::Map::new();

    for (key, value) in font_map.iter(txn) {
        if key == "glyphs" {
            if let yrs::types::Value::YMap(glyphs_map) = value {
                let mut glyphs_array: Vec<serde_json::Value> = Vec::new();
                for (glyph_name, glyph_val) in glyphs_map.iter(txn) {
                    if let yrs::types::Value::YMap(glyph_map) = glyph_val {
                        glyphs_array.push(ydoc_glyph_to_json(glyph_name, &glyph_map, txn)?);
                    }
                }
                result.insert("glyphs".to_string(), serde_json::Value::Array(glyphs_array));
            } else {
                result.insert(key.to_string(), yrs_value_to_json(value, txn)?);
            }
        } else {
            result.insert(key.to_string(), yrs_value_to_json(value, txn)?);
        }
    }

    reconstruct_kern_group_dicts(&mut result);
    Ok((serde_json::Value::Object(result), kerning_range))
}

pub(crate) fn ydoc_to_babelfont_json_with_txn<T: ReadTxn>(txn: &T) -> Result<serde_json::Value, String> {
    let (mut json, kerning_range) = ydoc_to_babelfont_json_core_with_txn(txn)?;
    merge_layout_documents_into_font_json(&mut json, kerning_range)?;
    Ok(json)
}

/// Core-only glyph lookup helper (never locks shard caches).
fn ydoc_glyph_map_from_core_txn<T: ReadTxn>(
    glyph_name: &str,
    txn: &T,
) -> Option<yrs::MapRef> {
    let font_map = txn.get_map("font")?;
    let Some(yrs::types::Value::YMap(glyphs_map)) = font_map.get(txn, "glyphs") else {
        return None;
    };
    let Some(yrs::types::Value::YMap(glyph_map)) = glyphs_map.get(txn, glyph_name) else {
        return None;
    };
    Some(glyph_map)
}

/// Core-only glyph extraction (never locks `GLYPH_ID_BY_NAME` / `GLYPH_DOCS` /
/// `DORMANT_GLYPH_STATES` / `BROKEN_DOCUMENTS`).
fn ydoc_get_glyph_json_from_core_txn<T: ReadTxn>(
    glyph_name: &str,
    txn: &T,
) -> Result<Option<serde_json::Value>, String> {
    let Some(glyph_map) = ydoc_glyph_map_from_core_txn(glyph_name, txn) else {
        return Ok(None);
    };
    ydoc_glyph_to_json(glyph_name, &glyph_map, txn).map(Some)
}

pub(crate) fn ydoc_get_layer_json_from_core_txn<T: ReadTxn>(
    glyph_name: &str,
    layer_id: &str,
    txn: &T,
) -> Result<Option<serde_json::Value>, String> {
    let Some(glyph_map) = ydoc_glyph_map_from_core_txn(glyph_name, txn) else {
        return Ok(None);
    };
    let Some(yrs::types::Value::YMap(layers_map)) = glyph_map.get(txn, "layers") else {
        return Ok(None);
    };
    let Some(layer_val) = layers_map.get(txn, layer_id) else {
        return Ok(None);
    };
    ydoc_layer_to_json(layer_id, layer_val, txn)
        .map(Some)
        .map_err(|error| format!("glyph {glyph_name}: {error}"))
}

#[cfg(test)]
pub(crate) fn ydoc_get_layer_json_with_txn<T: ReadTxn>(
    glyph_name: &str,
    layer_id: &str,
    txn: &T,
) -> Result<Option<serde_json::Value>, String> {
    if let Some(json) = ydoc_layer_json_from_shards(glyph_name, layer_id)? {
        return Ok(Some(json));
    }
    ydoc_get_layer_json_from_core_txn(glyph_name, layer_id, txn)
}

/// Core-only top-level key read (never locks `FEATURES_DOC` or `KERNING_DOCS`).
fn ydoc_get_top_level_json_from_core_txn<T: ReadTxn>(
    key: &str,
    txn: &T,
) -> Result<Option<serde_json::Value>, String> {
    let Some(font_map) = txn.get_map("font") else {
        return Ok(None);
    };
    let Some(value) = font_map.get(txn, key) else {
        return Ok(None);
    };
    let json = yrs_value_to_json(value, txn).map_err(|error| format!("font {key}: {error}"))?;
    // Incremental kern-group refreshes read this helper directly. Membership is
    // stored as `{ glyph: true }` maps; babelfont deserializes `Vec<SmolStr>`.
    if key == "first_kern_groups" || key == "second_kern_groups" {
        return Ok(Some(reconstruct_kern_group_value(json)));
    }
    Ok(Some(json))
}

fn top_level_core_json_or_js<T: ReadTxn>(
    key: &str,
    txn: &T,
) -> Result<Option<serde_json::Value>, JsValue> {
    ydoc_get_top_level_json_from_core_txn(key, txn).map_err(|error| JsValue::from_str(&error))
}

/// `Ok(None)` when the font has no `key`; an error when it is stored damaged.
pub(crate) fn ydoc_get_top_level_json_with_txn<T: ReadTxn>(
    key: &str,
    txn: &T,
) -> Result<Option<serde_json::Value>, String> {
    if key == "features" {
        if let Some(features) = layout_features_json()? {
            return Ok(Some(features));
        }
    }
    let Some(mut json) = ydoc_get_top_level_json_from_core_txn(key, txn)? else {
        return Ok(None);
    };
    if key == "masters" {
        if let Some(kerning) = layout_kerning_by_master(layout_kerning_range(txn))? {
            merge_layout_kerning_into_masters(&mut json, &kerning);
        }
    }
    Ok(Some(json))
}

#[cfg(test)]
/// `ydoc_get_top_level_json_with_txn` with its error for the wasm border.
fn top_level_json_or_js<T: ReadTxn>(
    key: &str,
    txn: &T,
) -> Result<Option<serde_json::Value>, JsValue> {
    ydoc_get_top_level_json_with_txn(key, txn).map_err(|error| JsValue::from_str(&error))
}

fn extract_string_array(value: &serde_json::Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|text| text.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn parse_apply_yjs_update_metadata(
    update_metadata_json: &str,
) -> (
    Vec<String>,
    Vec<String>,
    Vec<LayerTarget>,
    Vec<GlyphRename>,
    bool,
) {
    if update_metadata_json.is_empty() || update_metadata_json == "[]" {
        return (Vec::new(), Vec::new(), Vec::new(), Vec::new(), false);
    }

    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(update_metadata_json) else {
        return (Vec::new(), Vec::new(), Vec::new(), Vec::new(), false);
    };

    if parsed.is_array() {
        return (
            extract_string_array(&parsed),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            false,
        );
    }

    let Some(object) = parsed.as_object() else {
        return (Vec::new(), Vec::new(), Vec::new(), Vec::new(), false);
    };

    let changed_glyphs = object
        .get("changedGlyphs")
        .map(extract_string_array)
        .unwrap_or_default();
    let non_glyph_change_hints = object
        .get("nonGlyphChangeHints")
        .map(extract_string_array)
        .unwrap_or_default();
    let mut seen_layer_targets = HashSet::new();
    let layer_targets = object
        .get("layerTargets")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let object = item.as_object()?;
                    let glyph_name = object.get("glyphName")?.as_str()?;
                    let layer_id = object.get("layerId")?.as_str()?;
                    if glyph_name.is_empty() || layer_id.is_empty() {
                        return None;
                    }
                    let key = format!("{}@@{}", glyph_name, layer_id);
                    if !seen_layer_targets.insert(key) {
                        return None;
                    }
                    Some(LayerTarget {
                        glyph_name: glyph_name.to_string(),
                        layer_id: layer_id.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut seen_glyph_renames = HashSet::new();
    let glyph_renames = object
        .get("glyphRenames")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let object = item.as_object()?;
                    let old_name = object.get("oldName")?.as_str()?;
                    let new_name = object.get("newName")?.as_str()?;
                    if old_name.is_empty() || new_name.is_empty() || old_name == new_name {
                        return None;
                    }
                    if !seen_glyph_renames.insert(old_name.to_string()) {
                        return None;
                    }
                    Some(GlyphRename {
                        old_name: old_name.to_string(),
                        new_name: new_name.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let invalidate_layout_closure = object
        .get("invalidateLayoutClosure")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);

    (
        changed_glyphs,
        non_glyph_change_hints,
        layer_targets,
        glyph_renames,
        invalidate_layout_closure,
    )
}

fn parse_document_id_from_metadata(update_metadata_json: &str) -> String {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(update_metadata_json) else {
        return FONT_CORE_DOCUMENT_ID.to_string();
    };
    parsed
        .get("documentId")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .unwrap_or(FONT_CORE_DOCUMENT_ID)
        .to_string()
}

fn glyph_id_from_document_id(document_id: &str) -> Option<&str> {
    document_id.strip_prefix("glyph:")
}

fn extract_glyph_name(doc: &yrs::Doc) -> Option<String> {
    let txn = doc.transact();
    txn.get_map("glyph")
        .and_then(|glyph_map| match glyph_map.get(&txn, "name") {
            Some(yrs::types::Value::Any(yrs::Any::String(name))) if !name.is_empty() => {
                Some(name.to_string())
            }
            _ => None,
        })
}

/// Index a glyph document under its current name, and only that name: one
/// it was renamed from no longer points at it, and a deleted glyph (its map
/// emptied) has none. A stale name would put the document back in the font
/// under a name it no longer has, or as a glyph with no data.
///
/// CW-05: acquires `GLYPH_ID_BY_NAME` and `PENDING_SHARD_PREV_NAMES`
/// sequentially; callers must NOT hold `GLYPH_DOCS` or any other cache mutex.
fn record_glyph_name(glyph_id: &str, current: Option<String>) {
    let prev_name = {
        let mut ids = lock_unpoisoned(&GLYPH_ID_BY_NAME);
        // O(1) steady-state fast path: this module maintains a strict 1-to-1
        // `name -> glyph_id` mapping on every insert/rename/delete, so if
        // `current` already maps to `glyph_id`, no stale alias exists.
        if let Some(name) = current.as_deref() {
            if ids.get(name).map(String::as_str) == Some(glyph_id) {
                return;
            }
        }
        let prev = ids
            .iter()
            .find_map(|(name, id)| (id == glyph_id).then(|| name.clone()));
        ids.retain(|name, id| id != glyph_id || current.as_deref() == Some(name.as_str()));
        if let Some(name) = current.as_ref() {
            ids.insert(name.clone(), glyph_id.to_string());
        }
        prev
    };
    if prev_name != current {
        if let Some(old_name) = prev_name {
            lock_unpoisoned(&PENDING_SHARD_PREV_NAMES)
                .entry(glyph_id.to_string())
                .or_insert(old_name);
        }
    }
}

fn remember_glyph_name(glyph_id: &str, doc: &yrs::Doc) {
    let current = extract_glyph_name(doc);
    record_glyph_name(glyph_id, current);
}

/// The glyph map of a document that still holds a glyph: one with a name.
fn named_glyph_map<T: yrs::ReadTxn>(txn: &T) -> Option<yrs::MapRef> {
    let glyph_map = txn.get_map("glyph")?;
    match glyph_map.get(txn, "name") {
        Some(yrs::types::Value::Any(yrs::Any::String(name))) if !name.is_empty() => Some(glyph_map),
        _ => None,
    }
}

#[wasm_bindgen]
pub fn reset_ydoc_set() {
    clear_font_cache();
    reset_ydoc_set_preserving_font_cache();
}

/// Reset Y.Doc state without clearing `FONT_CACHE`, so a local sparse open can
/// bind `font-core` + initial working-set shards while keeping all untouched
/// local glyphs resident in `FONT_CACHE`.
#[wasm_bindgen]
pub fn reset_ydoc_set_preserving_font_cache() {
    lock_unpoisoned(&GLYPH_DOCS).clear();
    lock_unpoisoned(&DORMANT_GLYPH_STATES).clear();
    lock_unpoisoned(&GLYPH_DOC_LRU).clear();
    lock_unpoisoned(&GLYPH_ID_BY_NAME).clear();
    lock_unpoisoned(&PENDING_SHARD_PREV_NAMES).clear();
    *lock_unpoisoned(&FEATURES_DOC) = None;
    lock_unpoisoned(&KERNING_DOCS).clear();
    *lock_unpoisoned(&Y_DOC) = None;
    update_integrity::clear_all_broken_documents();
}

/// CW-236: Clear the worker's transient Y.Doc set AND drop `FONT_CACHE` +
/// `CANONICAL_GLYPH_INDEX_CACHE` when in unified mode so `SHARED_ACTIVE_FONT`
/// remains the single copy of font glyphs on the worker.
#[wasm_bindgen]
pub fn reset_ydoc_set_clearing_font_cache() {
    reset_ydoc_set_preserving_font_cache();
    if crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        *lock_unpoisoned(&FONT_CACHE) = None;
        *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
    }
}

pub(crate) fn has_any_glyph_shards() -> bool {
    !lock_unpoisoned(&GLYPH_DOCS).is_empty() || !lock_unpoisoned(&DORMANT_GLYPH_STATES).is_empty()
}

/// Drop unloaded `glyph:<id>` shards from the worker's Y.Doc store and caches
/// when JS sparse residency unloads clean or deleted glyph documents.
/// Returns the number of glyph shards that were present and removed.
#[wasm_bindgen]
pub fn unload_ydoc_documents(document_ids_json: &str) -> Result<u32, JsValue> {
    let document_ids: Vec<String> = serde_json::from_str(document_ids_json)
        .map_err(|e| JsValue::from_str(&format!("unload_ydoc_documents: parse failed: {e}")))?;
    if document_ids.is_empty() {
        return Ok(0);
    }

    let mut glyph_ids: HashSet<String> = HashSet::new();
    for doc_id in &document_ids {
        if let Some(glyph_id) = glyph_id_from_document_id(doc_id) {
            glyph_ids.insert(glyph_id.to_string());
        }
    }
    if glyph_ids.is_empty() {
        return Ok(0);
    }

    let mut removed_glyph_ids: HashSet<String> = HashSet::new();
    {
        let mut docs = lock_unpoisoned(&GLYPH_DOCS);
        for glyph_id in &glyph_ids {
            if docs.remove(glyph_id).is_some() {
                removed_glyph_ids.insert(glyph_id.clone());
            }
        }
    }
    {
        let mut dormant = lock_unpoisoned(&DORMANT_GLYPH_STATES);
        for glyph_id in &glyph_ids {
            if dormant.remove(glyph_id).is_some() {
                removed_glyph_ids.insert(glyph_id.clone());
            }
        }
    }
    {
        let mut lru = lock_unpoisoned(&GLYPH_DOC_LRU);
        lru.retain(|id| !glyph_ids.contains(id));
    }
    let mut removed_names: HashSet<String> = HashSet::new();
    {
        let mut id_by_name = lock_unpoisoned(&GLYPH_ID_BY_NAME);
        id_by_name.retain(|name, id| {
            if glyph_ids.contains(id) {
                removed_names.insert(name.clone());
                removed_glyph_ids.insert(id.clone());
                false
            } else {
                true
            }
        });
    }
    {
        let mut prev_names = lock_unpoisoned(&PENDING_SHARD_PREV_NAMES);
        for glyph_id in &glyph_ids {
            if let Some(prev) = prev_names.remove(glyph_id) {
                removed_names.insert(prev);
            }
        }
    }
    if !removed_names.is_empty() {
        // A stale previous name from an unloaded/renamed glyph shard must never
        // delete a live replacement glyph that now owns that name in GLYPH_ID_BY_NAME.
        let id_by_name = lock_unpoisoned(&GLYPH_ID_BY_NAME);
        removed_names.retain(|name| !id_by_name.contains_key(name));
    }
    for glyph_id in &glyph_ids {
        update_integrity::clear_broken_document(&format!("glyph:{}", glyph_id));
    }

    if removed_glyph_ids.is_empty() && removed_names.is_empty() {
        return Ok(0);
    }

    if !LOCAL_SPARSE_BACKED_FONT.load(Ordering::Relaxed) && !removed_names.is_empty() {
        let font_cache_was_current = FONT_CACHE_EPOCH.load(Ordering::Relaxed)
            == FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed);
        {
            let mut font_guard = lock_unpoisoned(&FONT_CACHE);
            if !font_cache_was_current {
                *font_guard = None;
                FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
                FONT_CACHE_BUILT_AT_EPOCH.store(0, Ordering::Relaxed);
            } else if let Some(ref mut font_arc) = *font_guard {
                let font = Arc::make_mut(font_arc);
                let before = font.glyphs.len();
                font.glyphs
                    .0
                    .retain(|g| !removed_names.contains(g.name.as_str()));
                if font.glyphs.len() != before {
                    let next_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;
                    FONT_CACHE_BUILT_AT_EPOCH.store(next_epoch, Ordering::Relaxed);
                }
            }
        }
        // CW-05 / CW-122: clear CANONICAL_GLYPH_INDEX_CACHE sequentially after
        // dropping FONT_CACHE so indices never stay out of sync.
        *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
        WorkerCompileCache::lock().subset_font = None;
        /* subset_font_built_at_epoch cleared with subset_font */
        WorkerCompileCache::lock().filtered_font = None;
        FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
        invalidate_last_compiled_ttf();
        invalidate_feature_and_closure_caches();
        reset_debug_font_caches_with_fingerprint(Some(next_canonical_fingerprint()));
        glyph_outlines::clear_outline_cache_for_glyphs(removed_names.iter().map(String::as_str));
        clear_preview_overlay_internal();
    }

    Ok(removed_glyph_ids.len() as u32)
}

pub(crate) fn decode_glyph_doc_from_bytes_str(glyph_id: &str, bytes: &[u8]) -> Result<yrs::Doc, String> {
    let document_id = format!("glyph:{}", glyph_id);
    let doc = yrs::Doc::new();
    {
        let mut txn = doc.transact_mut();
        update_integrity::apply_update_with_integrity(&mut txn, bytes, &document_id)
            .map_err(|error| format!("decode_glyph_doc: {}", error))?;
    }
    Ok(doc)
}

pub(crate) fn decode_glyph_doc_from_bytes(
    glyph_id: &str,
    bytes: &[u8],
) -> Result<yrs::Doc, JsValue> {
    decode_glyph_doc_from_bytes_str(glyph_id, bytes).map_err(|error| JsValue::from_str(&error))
}

fn touch_glyph_doc_lru(glyph_id: &str) {
    let mut lru = lock_unpoisoned(&GLYPH_DOC_LRU);
    if let Some(pos) = lru.iter().position(|id| id == glyph_id) {
        lru.remove(pos);
    }
    lru.push_back(glyph_id.to_string());
}

pub(crate) fn evict_idle_live_glyph_docs(keep_glyph_id: &str) {
    // CW-05: acquire GLYPH_DOCS, GLYPH_DOC_LRU, and DORMANT_GLYPH_STATES strictly
    // sequentially, and encode evicted Y.Docs outside all mutex locks.
    let excess = {
        let docs = lock_unpoisoned(&GLYPH_DOCS);
        docs.len().saturating_sub(MAX_LIVE_GLYPH_DOCS)
    };
    if excess == 0 {
        return;
    }

    let mut candidates: Vec<String> = Vec::with_capacity(excess);
    {
        let mut lru = lock_unpoisoned(&GLYPH_DOC_LRU);
        let max_scans = lru.len();
        let mut scanned = 0usize;
        while candidates.len() < excess && scanned < max_scans {
            let Some(candidate) = lru.pop_front() else {
                break;
            };
            scanned += 1;
            if candidate == keep_glyph_id {
                lru.push_back(candidate);
                continue;
            }
            candidates.push(candidate);
        }
    }
    if candidates.is_empty() {
        return;
    }

    let evicted_docs: Vec<(String, yrs::Doc)> = {
        let mut docs = lock_unpoisoned(&GLYPH_DOCS);
        let mut removed = Vec::with_capacity(candidates.len());
        for candidate in candidates {
            if docs.len() <= MAX_LIVE_GLYPH_DOCS {
                break;
            }
            if let Some(doc) = docs.remove(&candidate) {
                removed.push((candidate, doc));
            }
        }
        removed
    };
    if evicted_docs.is_empty() {
        return;
    }

    let encoded_entries: Vec<(String, Vec<u8>)> = evicted_docs
        .into_iter()
        .map(|(glyph_id, doc)| {
            let encoded = doc
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default());
            (glyph_id, encoded)
        })
        .collect();

    let mut dormant = lock_unpoisoned(&DORMANT_GLYPH_STATES);
    for (glyph_id, encoded) in encoded_entries {
        dormant.insert(glyph_id, encoded);
    }
}

pub(crate) fn wake_glyph_doc_into_live_str(glyph_id: &str) -> Result<bool, String> {
    if lock_unpoisoned(&GLYPH_DOCS).contains_key(glyph_id) {
        touch_glyph_doc_lru(glyph_id);
        return Ok(true);
    }
    let maybe_bytes = lock_unpoisoned(&DORMANT_GLYPH_STATES)
        .get(glyph_id)
        .cloned();
    let Some(bytes) = maybe_bytes else {
        return Ok(false);
    };
    let doc = decode_glyph_doc_from_bytes_str(glyph_id, &bytes)?;
    lock_unpoisoned(&DORMANT_GLYPH_STATES).remove(glyph_id);
    lock_unpoisoned(&GLYPH_DOCS).insert(glyph_id.to_string(), doc);
    touch_glyph_doc_lru(glyph_id);
    evict_idle_live_glyph_docs(glyph_id);
    Ok(true)
}

fn with_glyph_doc_readonly<F, R>(glyph_id: &str, f: F) -> Result<Option<R>, String>
where
    F: FnOnce(&yrs::Doc) -> Result<R, String>,
{
    {
        let docs = lock_unpoisoned(&GLYPH_DOCS);
        if let Some(doc) = docs.get(glyph_id) {
            return f(doc).map(Some);
        }
    }
    let maybe_bytes = lock_unpoisoned(&DORMANT_GLYPH_STATES)
        .get(glyph_id)
        .cloned();
    let Some(bytes) = maybe_bytes else {
        return Ok(None);
    };
    let temp_doc = decode_glyph_doc_from_bytes(glyph_id, &bytes)
        .map_err(|err| err.as_string().unwrap_or_else(|| format!("{:?}", err)))?;
    f(&temp_doc).map(Some)
}

pub(crate) fn layout_bucket(document_id: &str, prefix: &str) -> Option<u32> {
    let rest = document_id.strip_prefix(prefix)?;
    if rest.is_empty() || rest.len() > 4 || (rest.len() > 1 && rest.starts_with('0')) {
        return None;
    }
    if !rest.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    rest.parse::<u32>().ok().filter(|index| *index < 1024)
}

pub(crate) fn is_catalog_document_id(document_id: &str) -> bool {
    layout_bucket(document_id, CATALOG_DOCUMENT_PREFIX).is_some()
}

/// `font.features` from the features document, when the asset has one.
pub(crate) fn layout_features_json() -> Result<Option<serde_json::Value>, String> {
    let guard = lock_unpoisoned(&FEATURES_DOC);
    let Some(doc) = guard.as_ref() else {
        return Ok(None);
    };
    let txn = doc.transact();
    // Stored as in font-core: root map `font`, key `features`.
    let Some(font) = txn.get_map("font") else {
        return Ok(None);
    };
    let Some(value) = font.get(&txn, "features") else {
        return Ok(None);
    };
    yrs_value_to_json(value, &txn)
        .map(Some)
        .map_err(|error| format!("features document: {error}"))
}

type MasterKerning = (
    serde_json::Map<String, serde_json::Value>,
    serde_json::Map<String, serde_json::Value>,
);

/// The kerning bucket ids font-core's layout names, `base..base + count`.
/// After a rebase the worker can still hold the old buckets; only these count.
pub(crate) fn layout_kerning_range<T: ReadTxn>(txn: &T) -> Option<std::ops::Range<u32>> {
    let layout = txn.get_map("layout")?;
    let number = |key: &str| -> Option<u32> {
        match layout.get(txn, key)? {
            yrs::types::Value::Any(yrs::Any::Number(n))
                if n.is_finite() && n >= 0.0 && n <= u32::MAX as f64 && n.fract() == 0.0 =>
            {
                Some(n as u32)
            }
            yrs::types::Value::Any(yrs::Any::BigInt(n)) => u32::try_from(n).ok(),
            _ => None,
        }
    };
    let count = number("kerningBuckets")?;
    let base = number("kerningBase").unwrap_or(0);
    let end = base.checked_add(count)?;
    Some(base..end)
}

/// Kerning per master id from the kerning documents, `(ltr, rtl)` flat pair
/// maps. None when the asset keeps kerning inside its masters (layout 1).
pub(crate) fn layout_kerning_by_master(
    range: Option<std::ops::Range<u32>>,
) -> Result<Option<HashMap<String, MasterKerning>>, String> {
    let docs = lock_unpoisoned(&KERNING_DOCS);
    if docs.is_empty() {
        return Ok(range.map(|_| HashMap::new()));
    }
    let mut by_master: HashMap<String, MasterKerning> = HashMap::new();
    for (bucket, doc) in docs.iter() {
        if let Some(range) = &range {
            if !range.contains(bucket) {
                continue;
            }
        }
        let txn = doc.transact();
        let Some(map) = txn.get_map("kerning") else {
            continue;
        };
        for (key, value) in map.iter(&txn) {
            let mut parts = key.splitn(3, '|');
            let (Some(master_id), Some(direction), Some(pair)) =
                (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if master_id.is_empty() || pair.is_empty() {
                continue;
            }
            let entry = by_master.entry(master_id.to_string()).or_default();
            let value = yrs_value_to_json(value, &txn)
                .map_err(|error| format!("kerning document {bucket}: {error}"))?;
            match direction {
                "l" => {
                    entry.0.insert(pair.to_string(), value);
                }
                "r" => {
                    entry.1.insert(pair.to_string(), value);
                }
                _ => {}
            }
        }
    }
    Ok(Some(by_master))
}

fn merge_layout_kerning_into_masters(
    masters: &mut serde_json::Value,
    kerning: &HashMap<String, MasterKerning>,
) {
    let Some(items) = masters.as_array_mut() else {
        return;
    };
    for master in items {
        let Some(object) = master.as_object_mut() else {
            continue;
        };
        let id = object
            .get("id")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        let (ltr, rtl) = kerning.get(&id).cloned().unwrap_or_default();
        object.insert("kerning".to_string(), serde_json::Value::Object(ltr));
        object.insert("kerning_rtl".to_string(), serde_json::Value::Object(rtl));
    }
}

/// Put the layout 2 documents back where babelfont expects them. A layout 2
/// core whose rooms have not loaded yet has neither features nor master
/// kerning; babelfont needs both fields, so they start empty until the rooms
/// arrive (their updates refresh the caches).
pub(crate) fn merge_layout_documents_into_font_json(
    json: &mut serde_json::Value,
    kerning_range: Option<std::ops::Range<u32>>,
) -> Result<(), String> {
    let Some(object) = json.as_object_mut() else {
        return Ok(());
    };
    if let Some(features) = layout_features_json()? {
        object.insert("features".to_string(), features);
    }
    if let Some(kerning) = layout_kerning_by_master(kerning_range)? {
        if let Some(masters) = object.get_mut("masters") {
            merge_layout_kerning_into_masters(masters, &kerning);
        }
    }
    object
        .entry("features".to_string())
        .or_insert_with(|| serde_json::json!({ "classes": {}, "prefixes": {}, "features": [] }));
    if let Some(masters) = object.get_mut("masters").and_then(|m| m.as_array_mut()) {
        for master in masters {
            if let Some(master) = master.as_object_mut() {
                master
                    .entry("kerning".to_string())
                    .or_insert_with(|| serde_json::json!({}));
            }
        }
    }
    Ok(())
}

#[wasm_bindgen]
pub fn seed_ydoc_document(document_id: &str, state_update: &[u8]) -> Result<(), JsValue> {
    let _span = PerfSpan::start("seed_ydoc_document.total");
    let doc = yrs::Doc::new();
    {
        let mut txn = doc.transact_mut();
        update_integrity::clear_broken_document(document_id);
        update_integrity::apply_update_with_integrity(&mut txn, state_update, document_id)
            .map_err(|error| JsValue::from_str(&format!("seed_ydoc_document: {}", error)))?;
    }
    if let Some(glyph_id) = glyph_id_from_document_id(document_id) {
        remember_glyph_name(glyph_id, &doc);
        drop(doc);
        lock_unpoisoned(&GLYPH_DOCS).remove(glyph_id);
        lock_unpoisoned(&GLYPH_DOC_LRU).retain(|id| id != glyph_id);
        lock_unpoisoned(&DORMANT_GLYPH_STATES).insert(glyph_id.to_string(), state_update.to_vec());
        return Ok(());
    }
    if document_id == FONT_DEPS_DOCUMENT_ID || is_catalog_document_id(document_id) {
        return Ok(());
    }
    if document_id == FONT_FEATURES_DOCUMENT_ID {
        *lock_unpoisoned(&FEATURES_DOC) = Some(doc);
        return Ok(());
    }
    if let Some(bucket) = layout_bucket(document_id, KERNING_DOCUMENT_PREFIX) {
        lock_unpoisoned(&KERNING_DOCS).insert(bucket, doc);
        return Ok(());
    }
    if document_id != FONT_CORE_DOCUMENT_ID {
        return Err(JsValue::from_str(&format!(
            "seed_ydoc_document: unknown document {}",
            document_id
        )));
    }
    *lock_unpoisoned(&Y_DOC) = Some(doc);
    Ok(())
}

fn deserialize_glyph_from_shard_str(
    glyph_id: &str,
    name_hint: Option<&str>,
) -> Result<Option<babelfont::Glyph>, String> {
    let maybe_glyph = with_glyph_doc_readonly(glyph_id, |glyph_doc| {
        let glyph_txn = glyph_doc.transact();
        let Some(glyph_map) = named_glyph_map(&glyph_txn) else {
            return Ok(None);
        };
        let owned_name;
        let name = match name_hint {
            Some(n) => n,
            None => match glyph_map.get(&glyph_txn, "name") {
                Some(yrs::types::Value::Any(yrs::Any::String(n))) => {
                    owned_name = n.to_string();
                    owned_name.as_str()
                }
                _ => return Ok(None),
            },
        };
        let glyph_json = ydoc_glyph_to_json(name, &glyph_map, &glyph_txn)?;
        let layer_offsets: Vec<Option<f64>> = glyph_json
            .get("layers")
            .and_then(serde_json::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .map(|l| {
                        l.get("offset")
                            .and_then(serde_json::Value::as_f64)
                            .filter(|v| v.is_finite())
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mut glyph: babelfont::Glyph = serde_json::from_value(glyph_json)
            .map_err(|error| format!("glyph {}: {}", name, error))?;
        for (layer, maybe_off) in glyph.layers.iter_mut().zip(layer_offsets.into_iter()) {
            if let Some(off) = maybe_off {
                counterpunch_core::metrics::set_drawing_offset(layer, off);
            }
        }
        Ok(Some(glyph))
    })?;
    Ok(maybe_glyph.flatten())
}

fn deserialize_glyph_from_shard(
    glyph_id: &str,
    name_hint: Option<&str>,
) -> Result<Option<babelfont::Glyph>, JsValue> {
    deserialize_glyph_from_shard_str(glyph_id, name_hint).map_err(|error| JsValue::from_str(&error))
}

pub(crate) fn install_font_and_feature_caches(font: babelfont::Font) {
    if crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        let mut unified = counterpunch_core::doc_store::SharedUnifiedFont::from_font(font);
        unified.publish_seq = crate::model_bridge::next_shared_active_font_publish_seq();
        crate::model_bridge::SHARED_ACTIVE_FONT.store(Some(Arc::new(unified)));
        crate::model_bridge::SHARED_WORKER_FONT.store(None);
        *lock_unpoisoned(&FONT_CACHE) = None;
    } else {
        let arc_font = Arc::new(font);
        crate::model_bridge::SHARED_WORKER_FONT.store(None);
        *lock_unpoisoned(&FONT_CACHE) = Some(arc_font);
    }
    WorkerCompileCache::lock().gsub_closure_graph = None;
    invalidate_last_compiled_ttf();

    let next_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;
    FONT_CACHE_BUILT_AT_EPOCH.store(next_epoch, Ordering::Relaxed);
    /* subset_font_built_at_epoch cleared with subset_font */
    FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn clear_layout_closure_caches() {
    WorkerCompileCache::lock().clear_layout_closure();
}

pub(crate) fn invalidate_feature_and_closure_caches() {
    WorkerCompileCache::lock().invalidate_feature_and_closure();
}

/// Stream a `babelfont::Font` directly from `Y_DOC` + dormant/live glyph shards
/// one glyph at a time, without materializing a full-font `serde_json::Value` tree.
/// CW-05: drops `Y_DOC` lock immediately after reading `core_json` so shard
/// locks (`GLYPH_DOCS`, `DORMANT_GLYPH_STATES`, `GLYPH_ID_BY_NAME`) are never
/// nested under `Y_DOC`.
pub(crate) fn stream_native_font_from_ydoc_set() -> Result<babelfont::Font, JsValue> {
    let (mut core_json, kerning_range) = {
        let core_guard = lock_unpoisoned(&Y_DOC);
        let Some(core) = core_guard.as_ref() else {
            return Err(JsValue::from_str("No font loaded. Open a font first."));
        };
        let txn = core.transact();
        ydoc_to_babelfont_json_core_with_txn(&txn).map_err(|error| JsValue::from_str(&error))?
    };
    merge_layout_documents_into_font_json(&mut core_json, kerning_range)
        .map_err(|error| JsValue::from_str(&error))?;
    stream_native_font_from_core_json(core_json)
}

fn extract_glyph_order_from_core_json(core_json: &serde_json::Value) -> Option<Vec<String>> {
    core_json
        .get("glyphOrder")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
}

fn prepare_core_json_for_font_deserialize(core_json: &mut serde_json::Value, reset_glyphs: bool) {
    if reset_glyphs || core_json.get("glyphs").is_none() {
        core_json["glyphs"] = serde_json::Value::Array(Vec::new());
    }
    if let Some(features) = core_json.get_mut("features") {
        normalize_babelfont_feature_code(features);
    }
}

fn stream_native_font_from_core_json(
    mut core_json: serde_json::Value,
) -> Result<babelfont::Font, JsValue> {
    if !has_any_glyph_shards() {
        prepare_core_json_for_font_deserialize(&mut core_json, false);
        return deserialize_font_from_value(&mut core_json);
    }

    let order = extract_glyph_order_from_core_json(&core_json)
        .unwrap_or_else(|| lock_unpoisoned(&GLYPH_ID_BY_NAME).keys().cloned().collect());
    let id_by_name = lock_unpoisoned(&GLYPH_ID_BY_NAME).clone();
    let order = complete_glyph_order(order, &id_by_name);

    prepare_core_json_for_font_deserialize(&mut core_json, true);
    let mut font = deserialize_font_from_value(&mut core_json)?;
    drop(core_json);

    for name in order {
        let Some(glyph_id) = id_by_name.get(&name) else {
            continue;
        };
        if let Some(glyph) = deserialize_glyph_from_shard(glyph_id, Some(&name))? {
            font.glyphs.push(glyph);
        }
    }

    Ok(font)
}

pub(crate) fn install_native_font_cache(font: babelfont::Font) {
    let glyph_index: HashMap<String, usize> = font
        .glyphs
        .iter()
        .enumerate()
        .map(|(idx, g)| (g.name.to_string(), idx))
        .collect();

    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = Some(glyph_index);
    reset_debug_font_caches_with_fingerprint(Some(next_canonical_fingerprint()));
    install_font_and_feature_caches(font);
}

/// CW-204: Clear `SUBSET_FONT_CACHE` (and its built-at epoch) + `SUBSET_HEADER_CACHE`
/// sequentially (preserving CW-05 non-nested mutex discipline).
pub(crate) fn clear_subset_and_header_caches() {
    WorkerCompileCache::lock().clear_subset_and_header();
}

/// Drop all derived caches (subset, filtered, feature, GSUB closure, compiled TTF,
/// glyph outlines, and optionally preview overlays) so stale data is never reused
/// and WASM linear memory is released before installing a new font or running full export.
pub(crate) fn clear_derived_font_caches(clear_preview: bool) {
    WorkerCompileCache::lock().clear_all_derived();
    lock_unpoisoned(&RECENT_SUBSET_PARSED_FEA).clear();
    glyph_outlines::clear_outline_cache();
    if clear_preview {
        clear_preview_overlay_internal();
    }
}

pub(crate) fn invalidate_caches_before_ydoc_rebuild() {
    LOCAL_SPARSE_BACKED_FONT.store(false, Ordering::Relaxed);
    // Drop stale caches BEFORE streaming the new native Font so WASM linear
    // memory never holds two full fonts or a full-font serde_json::Value tree.
    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
    *lock_unpoisoned(&FONT_CACHE) = None;
    FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
    FONT_CACHE_BUILT_AT_EPOCH.store(0, Ordering::Relaxed);
    clear_derived_font_caches(true);
}

#[wasm_bindgen]
pub fn rebuild_caches_from_ydoc_set() -> Result<(), JsValue> {
    let _span = PerfSpan::start("rebuild_caches_from_ydoc_set.total");
    invalidate_caches_before_ydoc_rebuild();
    lock_unpoisoned(&PENDING_SHARD_PREV_NAMES).clear();

    let font = stream_native_font_from_ydoc_set()?;
    install_native_font_cache(font);
    Ok(())
}

/// Merge `font-core` metadata + seeded glyph shards into the existing complete
/// `FONT_CACHE` (used for local sparse opens so untouched local glyphs remain
/// resident for compilation, overview rendering, and local save).
#[wasm_bindgen]
pub fn merge_ydoc_set_into_font_cache() -> Result<(), JsValue> {
    merge_ydoc_set_into_font_cache_str().map_err(|error| JsValue::from_str(&error))
}

pub(crate) fn merge_ydoc_set_into_font_cache_str() -> Result<(), String> {
    let _span = PerfSpan::start("merge_ydoc_set_into_font_cache.total");
    if lock_unpoisoned(&FONT_CACHE).is_none() {
        return rebuild_caches_from_ydoc_set()
            .map_err(|err| err.as_string().unwrap_or_else(|| format!("{:?}", err)));
    }

    let (mut core_json, kerning_range) = {
        let core_guard = lock_unpoisoned(&Y_DOC);
        let Some(core) = core_guard.as_ref() else {
            return Err("No font loaded. Open a font first.".to_string());
        };
        let txn = core.transact();
        ydoc_to_babelfont_json_core_with_txn(&txn)?
    };
    merge_layout_documents_into_font_json(&mut core_json, kerning_range)?;

    let mut has_catalog = false;
    let mut live_catalog_names: HashSet<String> = HashSet::new();
    let mut deleted_names: HashSet<String> = HashSet::new();
    if let Some(catalog) = core_json.get("glyphCatalog").and_then(|v| v.as_object()) {
        has_catalog = !catalog.is_empty();
        for entry in catalog.values() {
            let Some(name) = entry.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            if entry.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                deleted_names.insert(name.to_string());
            } else {
                live_catalog_names.insert(name.to_string());
            }
        }
    }
    // A tombstone from an older deleted glyph ID must never mask a live
    // re-added glyph that reuses the same name.
    deleted_names.retain(|name| !live_catalog_names.contains(name));

    let id_by_name = lock_unpoisoned(&GLYPH_ID_BY_NAME).clone();
    let renamed_away_names: HashSet<String> = lock_unpoisoned(&PENDING_SHARD_PREV_NAMES)
        .values()
        .filter(|name| !live_catalog_names.contains(*name) && !id_by_name.contains_key(*name))
        .cloned()
        .collect();
    let mut order = extract_glyph_order_from_core_json(&core_json).unwrap_or_default();

    prepare_core_json_for_font_deserialize(&mut core_json, true);
    let mut merged_font: babelfont::Font =
        deserialize_json(&core_json).map_err(|e| format!("Failed to deserialize font: {}", e))?;
    drop(core_json);

    // Pre-deserialize all non-deleted glyph shards BEFORE taking `FONT_CACHE`
    // so a corrupt shard returns `Err` without emptying `FONT_CACHE` and
    // permanently losing untouched local sparse glyphs.
    let mut decoded_shards: HashMap<String, Option<babelfont::Glyph>> =
        HashMap::with_capacity(id_by_name.len());
    for (name, glyph_id) in &id_by_name {
        if deleted_names.contains(name) {
            continue;
        }
        let maybe_glyph = deserialize_glyph_from_shard_str(glyph_id, Some(name))?;
        decoded_shards.insert(name.clone(), maybe_glyph);
    }

    // Take FONT_CACHE only after core and shard deserialization succeeded so
    // an error never leaves FONT_CACHE empty.
    let Some(previous_font_arc) = lock_unpoisoned(&FONT_CACHE).take() else {
        return rebuild_caches_from_ydoc_set()
            .map_err(|err| err.as_string().unwrap_or_else(|| format!("{:?}", err)));
    };
    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
    clear_derived_font_caches(true);

    // Unwrap without cloning when we hold the sole Arc reference (the normal case).
    let previous_font = match Arc::try_unwrap(previous_font_arc) {
        Ok(font) => font,
        Err(arc) => (*arc).clone(),
    };
    let mut untouched_by_name: HashMap<String, babelfont::Glyph> =
        HashMap::with_capacity(previous_font.glyphs.len());
    let mut prev_order: Vec<String> = Vec::with_capacity(previous_font.glyphs.len());
    for glyph in previous_font.glyphs.0 {
        let name = glyph.name.to_string();
        prev_order.push(name.clone());
        untouched_by_name.insert(name, glyph);
    }

    let keep_untouched = |name: &str| -> bool {
        !deleted_names.contains(name)
            && !renamed_away_names.contains(name)
            && (!has_catalog || live_catalog_names.contains(name))
    };
    if order.is_empty() {
        order = prev_order
            .into_iter()
            .filter(|name| keep_untouched(name))
            .collect();
    } else {
        let mut seen: HashSet<String> = order.iter().cloned().collect();
        for name in prev_order {
            if keep_untouched(&name) && seen.insert(name.clone()) {
                order.push(name);
            }
        }
    }
    let order = complete_glyph_order(order, &id_by_name);

    for name in order {
        if deleted_names.contains(&name) {
            continue;
        }
        if let Some(maybe_glyph) = decoded_shards.remove(&name) {
            untouched_by_name.remove(&name);
            if let Some(glyph) = maybe_glyph {
                merged_font.glyphs.push(glyph);
            }
        } else if let Some(glyph) = untouched_by_name.remove(&name) {
            merged_font.glyphs.push(glyph);
        }
    }

    install_native_font_cache(merged_font);
    lock_unpoisoned(&PENDING_SHARD_PREV_NAMES).clear();
    LOCAL_SPARSE_BACKED_FONT.store(true, Ordering::Relaxed);
    Ok(())
}

/// Patch only the named seeded glyph shards into the existing `FONT_CACHE`
/// in O(k) without rebuilding untouched local glyphs.
/// True when a non-background drawing references a station absent from `stations`
/// (covering both default master drawings and bracket/intermediate drawings).
pub(crate) fn layer_targets_missing_station(layer: &babelfont::Layer, stations: &HashSet<&str>) -> bool {
    if layer.is_background {
        return false;
    }
    match &layer.master {
        babelfont::LayerType::DefaultForMaster(id)
        | babelfont::LayerType::AssociatedWithMaster(id) => !stations.contains(id.as_str()),
        babelfont::LayerType::FreeFloating => false,
    }
}

/// True when any layer or glyph in the provided iterators targets a glyph present
/// in `subset_font` at a station absent from `subset_font.masters`.
pub(crate) fn subset_lacks_any_station<'a>(
    subset_font: &babelfont::Font,
    layers: impl IntoIterator<Item = (&'a str, &'a babelfont::Layer)>,
    glyphs: impl IntoIterator<Item = &'a babelfont::Glyph>,
) -> bool {
    let stations: HashSet<&str> = subset_font.masters.iter().map(|m| m.id.as_str()).collect();
    layers.into_iter().any(|(name, layer)| {
        subset_font.glyphs.get(name).is_some() && layer_targets_missing_station(layer, &stations)
    }) || glyphs.into_iter().any(|glyph| {
        subset_font.glyphs.get(glyph.name.as_str()).is_some()
            && glyph
                .layers
                .iter()
                .any(|layer| layer_targets_missing_station(layer, &stations))
    })
}

/// Advance epochs on `FILTERED_FONT_CACHE` and `LAST_COMPILED_TTF_CACHE` when an
/// off-subset update left the active subset untouched (CW-05 sequential locks).
pub(crate) fn reconcile_off_subset_compiled_caches(
    prev_epoch: u64,
    next_epoch: u64,
    touched_names: &[String],
    shared_publish_seq: Option<u64>,
) {
    let mut cache = WorkerCompileCache::lock();
    if let Some(seq) = shared_publish_seq {
        if let Some(ref mut sub) = cache.subset_font {
            if sub.publish_seq != 0 && seq >= sub.publish_seq {
                sub.publish_seq = seq;
            }
        }
    }
    let preserved_filtered_subset_key: Option<String> = {
        if let Some(ref mut entry) = cache.filtered_font {
            if entry.cache_epoch == prev_epoch {
                entry.cache_epoch = next_epoch;
                if let Some(seq) = shared_publish_seq {
                    if entry.publish_seq != 0 && seq >= entry.publish_seq {
                        entry.publish_seq = seq;
                    }
                }
                Some(entry.subset_key.clone())
            } else {
                cache.filtered_font = None;
                None
            }
        } else {
            None
        }
    };
    let preserved_subset_key: Option<String> = preserved_filtered_subset_key.or_else(|| {
        cache
            .subset_header
            .as_ref()
            .map(|e| e.subset_key.clone())
    });
    if let Some(ref mut entry) = cache.compiled_ttf {
        let ttf_touched = touched_names
            .iter()
            .any(|name| entry.name_to_gid.contains_key(name.as_str()));
        let subset_matches = match preserved_subset_key.as_deref() {
            Some(key) => key == entry.subset_key.as_str(),
            // Unified mode with cold `subset_header` and cold `filtered_font`:
            // preserve `compiled_ttf` if `touched_names` is disjoint from
            // `entry.name_to_gid`, `entry.subset_key`, and all component refs
            // recorded in `committed_patch_state.glyph_signatures`.
            None => {
                let touched_set: HashSet<&str> =
                    touched_names.iter().map(String::as_str).collect();
                let key_touched = entry.subset_key.is_empty()
                    || entry
                        .subset_key
                        .split('\u{1F}')
                        .any(|k| touched_set.contains(k));
                let comp_touched = entry.committed_patch_state.as_ref().is_some_and(|state| {
                    state.glyph_signatures.iter().any(|(gname, sig)| {
                        touched_set.contains(gname.as_str())
                            || sig
                                .component_refs
                                .iter()
                                .any(|r| touched_set.contains(r.as_str()))
                    })
                });
                !key_touched && !comp_touched
            }
        };
        if subset_matches && !ttf_touched {
            if let Some(seq) = shared_publish_seq {
                if entry.publish_seq != 0 && seq >= entry.publish_seq {
                    entry.publish_seq = seq;
                }
            }
            if let Some(ref mut state) = entry.committed_patch_state {
                if let Some(ref mut delta) = state.pending_delta {
                    if !delta.ineligible && delta.reconciled_epoch == prev_epoch {
                        delta.reconciled_epoch = next_epoch;
                        return;
                    }
                    cache.compiled_ttf = None;
                    return;
                }
            }
            if entry.base_font_cache_epoch == prev_epoch {
                entry.base_font_cache_epoch = next_epoch;
            } else {
                cache.compiled_ttf = None;
            }
        } else {
            cache.compiled_ttf = None;
        }
    }
}

/// Snapshot of the previous pruned kerning state from `SubsetHeaderCacheEntry`
/// before an in-place kerning update, used to determine whether any automatic
/// multi-component ligature's adjacent component pair actually had its kerning
/// or group membership changed.
pub(crate) struct PrevSubsetKerning {
    pub first_kern_groups: Vec<(SmolStr, Vec<SmolStr>)>,
    pub second_kern_groups: Vec<(SmolStr, Vec<SmolStr>)>,
    pub pruned_masters: Vec<babelfont::Master>,
}

fn lookup_glyph_kern_groups<'a>(
    groups: &'a [(SmolStr, Vec<SmolStr>)],
    glyph_name: &str,
) -> Vec<&'a str> {
    groups
        .iter()
        .filter_map(|(group, members)| {
            members
                .iter()
                .any(|m| m.as_str() == glyph_name)
                .then_some(group.as_str())
        })
        .collect()
}

fn master_pair_kerning_profile(
    master: &babelfont::Master,
    left: &str,
    right: &str,
    left_group: Option<&str>,
    right_group: Option<&str>,
) -> [Option<i16>; 4] {
    let left_s = SmolStr::new(left);
    let right_s = SmolStr::new(right);
    let left_g = left_group.map(|g| SmolStr::new(format!("@{g}")));
    let right_g = right_group.map(|g| SmolStr::new(format!("@{g}")));
    let k_gg = master
        .kerning
        .get(&(left_s.clone(), right_s.clone()))
        .copied();
    let k_gr = right_g
        .as_ref()
        .and_then(|rg| master.kerning.get(&(left_s.clone(), rg.clone())).copied());
    let k_lg = left_g
        .as_ref()
        .and_then(|lg| master.kerning.get(&(lg.clone(), right_s.clone())).copied());
    let k_lr = match (left_g, right_g) {
        (Some(lg), Some(rg)) => master.kerning.get(&(lg, rg)).copied(),
        _ => None,
    };
    [k_gg, k_gr, k_lg, k_lr]
}

fn ligature_affected_by_kerning_change(
    glyph: &babelfont::Glyph,
    old_kern: &PrevSubsetKerning,
    new_header: &crate::compile_cache::SubsetHeaderCacheEntry,
) -> bool {
    if old_kern.pruned_masters.len() != new_header.pruned_masters.len() {
        return true;
    }
    if old_kern
        .pruned_masters
        .iter()
        .zip(new_header.pruned_masters.iter())
        .any(|(a, b)| a.kerning_rtl != b.kerning_rtl || a.format_specific != b.format_specific)
    {
        return true;
    }
    for layer in &glyph.layers {
        if layer.is_background || !layer_is_automatic_aligned(layer) {
            continue;
        }
        let comps: Vec<&str> = layer
            .shapes
            .iter()
            .filter_map(|s| match s {
                babelfont::Shape::Component(c) => Some(c.reference.as_str()),
                _ => None,
            })
            .collect();
        if comps.len() < 2 {
            continue;
        }
        for pair in comps.windows(2) {
            let (left, right) = (pair[0], pair[1]);
            if !new_header.glyph_topology.contains_key(left)
                || !new_header.glyph_topology.contains_key(right)
            {
                return true;
            }
            let old_l_groups = lookup_glyph_kern_groups(&old_kern.first_kern_groups, left);
            let old_r_groups = lookup_glyph_kern_groups(&old_kern.second_kern_groups, right);
            let new_l_groups = lookup_glyph_kern_groups(&new_header.first_kern_groups, left);
            let new_r_groups = lookup_glyph_kern_groups(&new_header.second_kern_groups, right);
            if old_l_groups.len() > 1
                || old_r_groups.len() > 1
                || new_l_groups.len() > 1
                || new_r_groups.len() > 1
            {
                return true;
            }
            let old_lg = old_l_groups.first().copied();
            let old_rg = old_r_groups.first().copied();
            let new_lg = new_l_groups.first().copied();
            let new_rg = new_r_groups.first().copied();
            for (old_m, new_m) in old_kern
                .pruned_masters
                .iter()
                .zip(new_header.pruned_masters.iter())
            {
                if master_pair_kerning_profile(old_m, left, right, old_lg, old_rg)
                    != master_pair_kerning_profile(new_m, left, right, new_lg, new_rg)
                {
                    return true;
                }
            }
        }
    }
    false
}

/// CW-9: Record a pure kerning-only committed edit against `LAST_COMPILED_TTF_CACHE`
/// when all non-kerning header fields are unchanged and no automatic multi-component
/// ligature in the cached subset has an affected adjacent component pair; otherwise
/// invalidate `LAST_COMPILED_TTF_CACHE`.
pub(crate) fn reconcile_kerning_only_compiled_ttf_delta(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    prev_epoch: u64,
    next_epoch: u64,
    unchanged_retained_glyphs: Option<&HashSet<SmolStr>>,
    prev_subset_kerning: Option<&PrevSubsetKerning>,
) {
    if counterpunch_core::inktrap::inktrap_config_from_format_specific(
        &shared.header.format_specific,
    )
    .is_some()
    {
        invalidate_last_compiled_ttf();
        return;
    }
    let new_header_fp = compute_non_kerning_header_fp(shared);
    let mut cache_guard = WorkerCompileCache::lock();
    let cache = &mut *cache_guard;
    let subset_header_ref = cache.subset_header.as_ref();
    let ttf_guard = &mut cache.compiled_ttf;
    let eligible = if let Some(ref mut entry) = *ttf_guard {
        if !matches!(entry.overlay, CompiledTtfOverlayKind::Clean) {
            false
        } else if let Some(ref mut state) = entry.committed_patch_state {
            let epoch_ok = match state.pending_delta.as_ref() {
                None => entry.base_font_cache_epoch == prev_epoch,
                Some(d) => !d.ineligible && d.reconciled_epoch == prev_epoch,
            };
            let subset_kerning_unchanged = unchanged_retained_glyphs.is_some_and(|retained| {
                state
                    .glyph_signatures
                    .keys()
                    .all(|name| retained.contains(name.as_str()))
            });
            if epoch_ok && state.non_kerning_header_fp == new_header_fp && subset_kerning_unchanged
            {
                if let Some(delta) = state.pending_delta.as_mut() {
                    delta.reconciled_epoch = next_epoch;
                } else {
                    entry.base_font_cache_epoch = next_epoch;
                }
                true
            } else {
                let has_affected_multi_comp_ligature = state.glyph_signatures.keys().any(|name| {
                    shared.get_glyph(name.as_str()).is_some_and(|g| {
                        let is_auto_multi_comp_lig = g.category
                            == babelfont::GlyphCategory::Ligature
                            && g.layers.iter().any(|l| {
                                !l.is_background
                                    && layer_is_automatic_aligned(l)
                                    && l.shapes
                                        .iter()
                                        .filter(|s| matches!(s, babelfont::Shape::Component(_)))
                                        .count()
                                        >= 2
                            });
                        if !is_auto_multi_comp_lig {
                            return false;
                        }
                        match (prev_subset_kerning, subset_header_ref) {
                            (Some(old_kern), Some(new_hdr)) => {
                                ligature_affected_by_kerning_change(g, old_kern, new_hdr)
                            }
                            _ => true,
                        }
                    })
                });
                if epoch_ok
                    && state.non_kerning_header_fp == new_header_fp
                    && !has_affected_multi_comp_ligature
                {
                    let delta = state
                        .pending_delta
                        .get_or_insert_with(|| CommittedTtfDirtyDelta {
                            reconciled_epoch: next_epoch,
                            ..Default::default()
                        });
                    delta.reconciled_epoch = next_epoch;
                    delta.kerning_changed = true;
                    true
                } else {
                    false
                }
            }
        } else {
            false
        }
    } else {
        false
    };
    if !eligible {
        *ttf_guard = None;
    }
}

/// CW-9: Record eligible committed in-subset glyph edits (outline/width or
/// codepoints-only) against `LAST_COMPILED_TTF_CACHE`. Any structural, topology,
/// anchor, component-ref, free-drawing, or compile-filter change invalidates
/// `LAST_COMPILED_TTF_CACHE` cleanly so the next compile runs full `fontc`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn reconcile_in_subset_compiled_ttf_delta(
    shared: &counterpunch_core::doc_store::SharedUnifiedFont,
    prev_epoch: u64,
    next_epoch: u64,
    changed_glyphs: &[String],
    _deleted_glyph: bool,
    closure_invalidated: bool,
    subset_cleared: bool,
    topology_preserved: bool,
) {
    if closure_invalidated
        || subset_cleared
        || !topology_preserved
        || counterpunch_core::inktrap::inktrap_config_from_format_specific(
            &shared.header.format_specific,
        )
        .is_some()
    {
        invalidate_last_compiled_ttf();
        return;
    }

    let has_compiled_ttf = WorkerCompileCache::lock().compiled_ttf.is_some();
    if !has_compiled_ttf {
        return;
    }
    let gsub_graph_for_append = get_or_build_gsub_closure_graph_from_shared(shared);
    let mut ttf_guard_guard = WorkerCompileCache::lock();
    let header_stations: Option<HashSet<SmolStr>> = ttf_guard_guard
        .warm_subset_header(shared.header_revision)
        .map(|h| h.pruned_masters.iter().map(|m| SmolStr::new(&m.id)).collect());
    let header_station_refs: Option<HashSet<&str>> = header_stations
        .as_ref()
        .map(|s| s.iter().map(SmolStr::as_str).collect());
    let ttf_guard = &mut ttf_guard_guard.compiled_ttf;
    let eligible = if let Some(ref mut entry) = *ttf_guard {
        if !matches!(entry.overlay, CompiledTtfOverlayKind::Clean) {
            false
        } else if let Some(ref mut state) = entry.committed_patch_state {
            let epoch_ok = match state.pending_delta.as_ref() {
                None => entry.base_font_cache_epoch == prev_epoch,
                Some(d) => !d.ineligible && d.reconciled_epoch == prev_epoch,
            };
            if !epoch_ok {
                false
            } else {
                let mut new_dirty_outlines: Vec<SmolStr> = Vec::new();
                let mut new_dirty_meta: Vec<SmolStr> = Vec::new();
                let mut new_added_components: Vec<SmolStr> = Vec::new();
                let mut any_codepoints_changed = false;
                let mut any_anchors_changed = false;
                let mut any_gdef_changed = false;
                let mut all_ok = true;

                for name in changed_glyphs {
                    let Some(old_sig) = state.glyph_signatures.get(name.as_str()) else {
                        if entry.name_to_gid.contains_key(name.as_str()) {
                            all_ok = false;
                            break;
                        }
                        continue;
                    };
                    let Some(new_glyph) = shared.get_glyph(name.as_str()) else {
                        all_ok = false;
                        break;
                    };
                    let new_sig = compute_glyph_patch_signature(new_glyph);
                    // Compile-invisible edits (e.g. background drawing or drawing guide)
                    // leave the entire compile signature identical: skip bailouts and dirty lists.
                    if new_sig == *old_sig {
                        continue;
                    }
                    let metric_left_introduces_external_dep = old_sig.metric_left
                        != new_sig.metric_left
                        && new_sig.metric_left.as_deref().is_some_and(|raw| {
                            let subset_names: HashSet<&str> =
                                entry.name_to_gid.keys().map(SmolStr::as_str).collect();
                            extract_metric_dep_glyph_name(raw, &subset_names).is_some_and(|dep| {
                                !entry.name_to_gid.contains_key(dep.as_str())
                                    && shared
                                        .get_glyph(dep.as_str())
                                        .and_then(|g| g.production_name.as_deref())
                                        .is_none_or(|pn| !entry.name_to_gid.contains_key(pn))
                            })
                        });
                    let category_changed = old_sig.category != new_sig.category;
                    let category_requires_full_rebuild = category_changed
                        && (matches!(
                            old_sig.category,
                            babelfont::GlyphCategory::Mark | babelfont::GlyphCategory::Unknown
                        ) || matches!(
                            new_sig.category,
                            babelfont::GlyphCategory::Mark | babelfont::GlyphCategory::Unknown
                        ));
                    if old_sig.exported != new_sig.exported
                        || category_requires_full_rebuild
                        || old_sig.production_name != new_sig.production_name
                        || metric_left_introduces_external_dep
                        || old_sig.has_component_axes
                        || new_sig.has_component_axes
                        || old_sig.has_smart_component_axes
                        || new_sig.has_smart_component_axes
                        || old_sig.has_fip001_or_smart
                        || new_sig.has_fip001_or_smart
                        || old_sig.has_multi_var_rulesets
                        || new_sig.has_multi_var_rulesets
                        || old_sig.has_feature_variation != new_sig.has_feature_variation
                        || old_sig.has_compile_filter_attrs
                        || new_sig.has_compile_filter_attrs
                        || old_sig.layer_structure_fp != new_sig.layer_structure_fp
                    {
                        all_ok = false;
                        break;
                    }
                    // CW-13(B): Allow closed exported component swaps/adds/removes
                    // whenever the glyph is exported and every ref in
                    // `new_sig.component_refs` is already exported and present in
                    // `entry.name_to_gid` (matching CW-304).
                    let comp_refs_changed = old_sig.component_refs != new_sig.component_refs;
                    if comp_refs_changed {
                        let in_compiled_subset = |r: &str, pn: Option<&str>| {
                            state
                                .glyph_signatures
                                .get(r)
                                .is_some_and(|sig| sig.exported)
                                || entry.name_to_gid.contains_key(r)
                                || pn.is_some_and(|p| entry.name_to_gid.contains_key(p))
                        };
                        let closed_exported_swap = old_sig.exported
                            && new_sig.exported
                            && new_sig.component_refs.iter().all(|ref_name| {
                                let Some(ref_glyph) = shared.get_glyph(ref_name.as_str()) else {
                                    return false;
                                };
                                if !ref_glyph.exported {
                                    return false;
                                }
                                in_compiled_subset(
                                    ref_name.as_str(),
                                    ref_glyph.production_name.as_deref(),
                                )
                            });
                        if !closed_exported_swap {
                            let appendable = if old_sig.exported && new_sig.exported {
                                collect_appendable_component_deps(
                                    shared,
                                    in_compiled_subset,
                                    header_station_refs.as_ref(),
                                    &new_sig.component_refs,
                                    gsub_graph_for_append.as_deref(),
                                )
                            } else {
                                None
                            };
                            if let Some(added) = appendable {
                                for dep_name in added {
                                    if let Some(dep_g) = shared.get_glyph(dep_name.as_str()) {
                                        if !dep_g.codepoints.is_empty() {
                                            any_codepoints_changed = true;
                                        }
                                        if dep_g
                                            .layers
                                            .iter()
                                            .any(|l| !l.is_background && !l.anchors.is_empty())
                                        {
                                            any_anchors_changed = true;
                                        }
                                    }
                                    if !new_added_components.contains(&dep_name) {
                                        new_added_components.push(dep_name);
                                    }
                                }
                            } else {
                                all_ok = false;
                                break;
                            }
                        }
                    }
                    let cp_changed = old_sig.codepoints != new_sig.codepoints;
                    if cp_changed {
                        if new_sig.category == babelfont::GlyphCategory::Unknown {
                            all_ok = false;
                            break;
                        }
                        any_codepoints_changed = true;
                    }
                    // CW-13(C): Record anchor edits for GPOS splice instead of
                    // invalidating `LAST_COMPILED_TTF_CACHE`.
                    let anchors_changed = old_sig.anchors_fp != new_sig.anchors_fp;
                    if anchors_changed {
                        any_anchors_changed = true;
                    }
                    if category_changed {
                        any_gdef_changed = true;
                    }
                    if cp_changed || anchors_changed || category_changed {
                        new_dirty_meta.push(SmolStr::new(name.as_str()));
                    }
                    if comp_refs_changed || old_sig.outline_width_fp != new_sig.outline_width_fp {
                        new_dirty_outlines.push(SmolStr::new(name.as_str()));
                    }
                }

                if all_ok {
                    let nothing_compiled_changed = new_dirty_outlines.is_empty()
                        && new_added_components.is_empty()
                        && new_dirty_meta.is_empty()
                        && !any_codepoints_changed
                        && !any_anchors_changed
                        && !any_gdef_changed;
                    if nothing_compiled_changed {
                        if let Some(ref mut delta) = state.pending_delta {
                            delta.reconciled_epoch = next_epoch;
                        } else {
                            entry.base_font_cache_epoch = next_epoch;
                        }
                        true
                    } else {
                        let delta = state.pending_delta.get_or_insert_with(|| {
                            CommittedTtfDirtyDelta {
                                reconciled_epoch: next_epoch,
                                ..Default::default()
                            }
                        });
                        delta.reconciled_epoch = next_epoch;
                        for g in new_dirty_outlines {
                            delta.dirty_outline_glyphs.insert(g);
                        }
                        for g in new_added_components {
                            if !delta.added_component_glyphs.contains(&g) {
                                delta.added_component_glyphs.push(g);
                            }
                        }
                        for g in new_dirty_meta {
                            delta.dirty_meta_glyphs.insert(g);
                        }
                        delta.codepoints_changed |= any_codepoints_changed;
                        delta.anchors_changed |= any_anchors_changed;
                        delta.gdef_changed |= any_gdef_changed;
                        delta.dirty_outline_glyphs.len() <= 32
                            && delta.added_component_glyphs.len() <= 16
                    }
                } else {
                    false
                }
            }
        } else {
            false
        }
    } else {
        false
    };

    if !eligible {
        *ttf_guard = None;
    }
}

/// Decode all requested glyph shards BEFORE locking FONT_CACHE / SUBSET_FONT_CACHE
/// or draining PENDING_SHARD_PREV_NAMES so fallible shard decoding never happens
/// under a held mutex or loses previous names on error (CW-05 / CW-40).
pub(crate) fn decode_glyph_shards_with_prev_names_str(
    glyph_ids: &[String],
) -> Result<Vec<(Option<String>, Option<babelfont::Glyph>)>, String> {
    let pending_prev_names: HashMap<String, String> = {
        let pending = lock_unpoisoned(&PENDING_SHARD_PREV_NAMES);
        glyph_ids
            .iter()
            .filter_map(|glyph_id| {
                pending
                    .get(glyph_id)
                    .map(|prev| (glyph_id.clone(), prev.clone()))
            })
            .collect()
    };
    // Only scan GLYPH_ID_BY_NAME for glyph IDs not already resolved by
    // `pending_prev_names`, cloning only the O(k) matching entries instead of
    // inverting the entire O(N) map on every sparse shard replace.
    let unresolved_ids: HashSet<&str> = glyph_ids
        .iter()
        .map(String::as_str)
        .filter(|glyph_id| !pending_prev_names.contains_key(*glyph_id))
        .collect();
    let id_to_prev_name: HashMap<String, String> = if unresolved_ids.is_empty() {
        HashMap::new()
    } else {
        lock_unpoisoned(&GLYPH_ID_BY_NAME)
            .iter()
            .filter(|(_, id)| unresolved_ids.contains(id.as_str()))
            .map(|(name, id)| (id.clone(), name.clone()))
            .collect()
    };
    let mut decoded_shards: Vec<(Option<String>, Option<babelfont::Glyph>)> =
        Vec::with_capacity(glyph_ids.len());
    for glyph_id in glyph_ids {
        let maybe_glyph = deserialize_glyph_from_shard_str(glyph_id, None)?;
        let prev_name = pending_prev_names
            .get(glyph_id)
            .or_else(|| id_to_prev_name.get(glyph_id))
            .cloned();
        decoded_shards.push((prev_name, maybe_glyph));
    }
    // CW-40: drain consumed previous names only after all shards decoded cleanly.
    if !pending_prev_names.is_empty() {
        let mut pending = lock_unpoisoned(&PENDING_SHARD_PREV_NAMES);
        for glyph_id in pending_prev_names.keys() {
            pending.remove(glyph_id);
        }
    }
    Ok(decoded_shards)
}

pub(crate) fn rebuild_glyph_index_map(glyphs: &babelfont::GlyphList) -> HashMap<String, usize> {
    glyphs
        .iter()
        .enumerate()
        .map(|(idx, g)| (g.name.to_string(), idx))
        .collect()
}

pub(crate) fn resolve_shard_or_core<F>(
    shard_result: Result<Option<serde_json::Value>, String>,
    core_fallback: F,
) -> Result<Option<serde_json::Value>, String>
where
    F: FnOnce() -> Result<Option<serde_json::Value>, String>,
{
    match shard_result {
        Ok(Some(value)) => Ok(Some(value)),
        Ok(None) => core_fallback(),
        Err(error) => Err(error),
    }
}

#[wasm_bindgen]
pub fn patch_seeded_glyph_shards_into_font_cache(glyph_ids_json: &str) -> Result<(), JsValue> {
    let glyph_ids: Vec<String> = serde_json::from_str(glyph_ids_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid glyph_ids_json: {}", e)))?;
    if glyph_ids.is_empty() {
        return Ok(());
    }

    let current_font_epoch = FONT_CACHE_EPOCH.load(Ordering::Relaxed);
    let built_font_epoch = FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed);
    if lock_unpoisoned(&FONT_CACHE).is_none() {
        return rebuild_caches_from_ydoc_set();
    }
    if built_font_epoch != current_font_epoch {
        return if LOCAL_SPARSE_BACKED_FONT.load(Ordering::Relaxed) {
            merge_ydoc_set_into_font_cache()
        } else {
            rebuild_caches_from_ydoc_set()
        };
    }

    let decoded_shards =
        decode_glyph_shards_with_prev_names_str(&glyph_ids).map_err(|e| JsValue::from_str(&e))?;

    let mut touched_names: Vec<String> = Vec::with_capacity(decoded_shards.len());
    let mut candidate_removals: Vec<(&str, String)> = Vec::new();
    for (glyph_id, (prev_name, maybe_glyph)) in glyph_ids.iter().zip(&decoded_shards) {
        match (prev_name, maybe_glyph) {
            (Some(old_name), None) => {
                candidate_removals.push((glyph_id.as_str(), old_name.clone()));
            }
            (Some(old_name), Some(glyph)) if old_name.as_str() != glyph.name.as_str() => {
                candidate_removals.push((glyph_id.as_str(), old_name.clone()));
                touched_names.push(glyph.name.to_string());
            }
            (_, Some(glyph)) => {
                touched_names.push(glyph.name.to_string());
            }
            (None, None) => {}
        }
    }
    let mut names_to_remove: HashSet<String> = HashSet::new();
    if !candidate_removals.is_empty() {
        // A stale previous name from a deleted/renamed glyph shard must never
        // remove a live replacement glyph that currently owns that name in
        // GLYPH_ID_BY_NAME under a different glyph ID.
        let id_by_name = lock_unpoisoned(&GLYPH_ID_BY_NAME);
        for (glyph_id, old_name) in candidate_removals {
            if id_by_name
                .get(&old_name)
                .is_some_and(|owner_id| owner_id != glyph_id)
            {
                continue;
            }
            if names_to_remove.insert(old_name.clone()) {
                touched_names.push(old_name);
            }
        }
    }
    // Probe SUBSET_FONT_CACHE sequentially (CW-05) so we know which decoded
    // glyphs are actually in the active subset and whether any patched drawing
    // targets a station pruned from `subset_font.masters`. Off-subset glyphs
    // then move into FONT_CACHE by value with zero deep `Glyph::clone()`s.
    let (subset_cache_was_warm, subset_present_names, subset_lacks_patched_station): (
        bool,
        HashSet<String>,
        bool,
    ) = {
        let cache = WorkerCompileCache::lock();
        match cache.subset_font.as_ref() {
            Some(entry) => {
                let subset_font = &entry.font;
                let present: HashSet<String> = decoded_shards
                    .iter()
                    .filter_map(|(_, maybe_glyph)| maybe_glyph.as_ref())
                    .filter(|glyph| subset_font.glyphs.get(glyph.name.as_str()).is_some())
                    .map(|glyph| glyph.name.to_string())
                    .collect();
                let lacks_station = subset_lacks_any_station(
                    subset_font,
                    std::iter::empty(),
                    decoded_shards
                        .iter()
                        .filter_map(|(_, maybe_glyph)| maybe_glyph.as_ref()),
                );
                (true, present, lacks_station)
            }
            None => (false, HashSet::new(), false),
        }
    };

    // CW-05: take CANONICAL_GLYPH_INDEX_CACHE before locking FONT_CACHE so the
    // two mutexes are never nested.
    let mut taken_index = lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE).take();
    let mut subset_patches: Vec<babelfont::Glyph> = Vec::with_capacity(subset_present_names.len());
    let (added_new_glyph, components_changed, exported_changed) = {
        // Release SHARED_WORKER_FONT's Arc ref before Arc::make_mut so
        // FONT_CACHE mutates in-place (strong_count == 1, zero deep Font clone).
        crate::model_bridge::SHARED_WORKER_FONT.store(None);
        let mut font_guard = lock_unpoisoned(&FONT_CACHE);
        let Some(font_arc) = font_guard.as_mut() else {
            drop(font_guard);
            *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = taken_index;
            return rebuild_caches_from_ydoc_set();
        };
        let font = Arc::make_mut(font_arc);

        // Remove deleted glyphs and old names of renamed glyphs BEFORE updating
        // by index so `font.glyphs` removals never shift indices under `index_map`.
        if !names_to_remove.is_empty() {
            font.glyphs
                .0
                .retain(|g| !names_to_remove.contains(g.name.as_str()));
            taken_index = Some(rebuild_glyph_index_map(&font.glyphs));
        }

        let index_map = taken_index.get_or_insert_with(|| rebuild_glyph_index_map(&font.glyphs));

        let mut added_new_glyph = false;
        let mut components_changed = false;
        let mut exported_changed = false;
        let will_clear_subset_upfront = !names_to_remove.is_empty() || subset_lacks_patched_station;
        for (_, maybe_glyph) in decoded_shards {
            if let Some(glyph) = maybe_glyph {
                let name = glyph.name.to_string();
                let mut should_clone_for_subset = !will_clear_subset_upfront
                    && !added_new_glyph
                    && !components_changed
                    && !exported_changed
                    && subset_present_names.contains(name.as_str());
                let mut matched_idx = index_map.get(&name).copied().filter(|&idx| {
                    font.glyphs
                        .get_by_index(idx)
                        .is_some_and(|slot| slot.name.as_str() == name.as_str())
                });
                if matched_idx.is_none()
                    && (index_map.contains_key(&name) || index_map.len() != font.glyphs.len())
                {
                    // Defense in depth: rebuild stale index cache from `font.glyphs`
                    // so we never overwrite an unrelated glyph or append a duplicate.
                    *index_map = rebuild_glyph_index_map(&font.glyphs);
                    matched_idx = index_map.get(&name).copied();
                }
                if let Some(idx) = matched_idx {
                    if let Some(slot) = font.glyphs.get_by_index_mut(idx) {
                        if slot.exported != glyph.exported {
                            exported_changed = true;
                            should_clone_for_subset = false;
                        }
                        if !components_changed
                            && collect_component_refs(slot) != collect_component_refs(&glyph)
                        {
                            components_changed = true;
                            should_clone_for_subset = false;
                        }
                        if should_clone_for_subset {
                            subset_patches.push(clone_glyph_for_compile(&glyph, true));
                        }
                        *slot = glyph;
                    }
                } else {
                    let idx = font.glyphs.len();
                    font.glyphs.push(glyph);
                    index_map.insert(name, idx);
                    added_new_glyph = true;
                }
            }
        }
        // CW-259: Do not store `Arc::clone(font_arc)` into `SHARED_WORKER_FONT` (which
        // would raise `FONT_CACHE`'s strong_count to 2 and force full-font clones on every
        // subsequent `Arc::make_mut` across other `FONT_CACHE` mutators).
        (added_new_glyph, components_changed, exported_changed)
    };
    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = taken_index;

    // Keep SUBSET_FONT_CACHE coherent in-place after dropping FONT_CACHE.
    // Deletions, renames, newly inserted glyphs, component-graph changes,
    // `exported` toggles (which change `RetainGlyphs` feature pruning), or a
    // drawing at a station previously pruned from `subset_font.masters` all
    // require rebuilding the subset rather than patching in place.
    let (subset_cleared, patched_subset) = {
        let mut cache = WorkerCompileCache::lock();
        if !names_to_remove.is_empty()
            || added_new_glyph
            || components_changed
            || exported_changed
            || subset_lacks_patched_station
        {
            cache.clear_subset_font();
            (true, false)
        } else if let Some(ref mut entry) = cache.subset_font {
            let mut patched_subset = false;
            if !subset_patches.is_empty() {
                let subset_font_mut = Arc::make_mut(&mut entry.font);
                for glyph in subset_patches {
                    if let Some(subset_glyph) = subset_font_mut.glyphs.get_mut(glyph.name.as_str()) {
                        *subset_glyph = glyph;
                        patched_subset = true;
                    }
                }
            }
            if patched_subset {
                let next_subset_epoch = cache.subset_epoch.wrapping_add(1);
                cache.subset_epoch = next_subset_epoch;
                if let Some(ref mut entry_mut) = cache.subset_font {
                    entry_mut.subset_epoch = next_subset_epoch;
                }
            }
            (false, patched_subset)
        } else {
            (false, false)
        }
    };

    glyph_outlines::clear_outline_cache_for_glyphs(touched_names.iter().map(String::as_str));
    clear_preview_overlay_internal();

    // CW-05: check FILTERED_FONT_CACHE sequentially (after SUBSET_FONT_CACHE
    // was dropped) so even when SUBSET_FONT_CACHE is None, any touched glyph
    // present in FILTERED_FONT_CACHE still invalidates it.
    let filtered_cache_touched = {
        let guard_guard = WorkerCompileCache::lock(); let guard = &guard_guard.filtered_font;
        guard.as_ref().is_some_and(|entry| {
            touched_names
                .iter()
                .any(|name| entry.font.glyphs.get(name.as_str()).is_some())
        })
    };
    // Require `subset_cache_was_warm` before treating the subset as untouched:
    // if `SUBSET_FONT_CACHE` was cold (`None`), an unexported component glyph
    // dropped from `FILTERED_FONT_CACHE` by `RetainGlyphs` would miss both
    // `filtered_cache_touched` and `ttf_touched` and leave decomposed outlines stale.
    let subset_untouched = subset_cache_was_warm
        && !subset_cleared
        && !patched_subset
        && !filtered_cache_touched
        && names_to_remove.is_empty()
        && !added_new_glyph
        && !components_changed
        && !exported_changed;

    reset_debug_font_caches_with_fingerprint(Some(next_canonical_fingerprint()));
    let prev_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
    let next_epoch = prev_epoch + 1;
    FONT_CACHE_BUILT_AT_EPOCH.store(next_epoch, Ordering::Relaxed);

    if subset_untouched {
        reconcile_off_subset_compiled_caches(prev_epoch, next_epoch, &touched_names, None);
    } else {
        WorkerCompileCache::lock().filtered_font = None;
        if added_new_glyph || !names_to_remove.is_empty() {
            invalidate_feature_and_closure_caches();
        } else {
            // CW-252: Always drop the cached compiled TTF; when `subset_cleared`
            // (`exported_changed || components_changed || subset_lacks_patched_station`),
            // also clear subset header + pruned FEA + layout closure caches so
            // `exported` toggles and station additions never serve stale pruned FEA.
            invalidate_last_compiled_ttf();
            if subset_cleared {
                WorkerCompileCache::lock().subset_header = None;
                WorkerCompileCache::lock().subset_pruned_features = None;
                WorkerCompileCache::lock().bump_features_epoch();
                clear_layout_closure_caches();
            }
        }
        FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
    }
    Ok(())
}

/// Apply a delta to a loaded glyph document. A glyph document is only ever
/// created from its whole state by `seed_ydoc_document`, never from a delta.
pub(crate) fn apply_update_to_glyph_doc(glyph_id: &str, update: &[u8]) -> Result<(), String> {
    let document_id = format!("glyph:{}", glyph_id);
    if !wake_glyph_doc_into_live_str(glyph_id)? {
        return Err(format!(
            "apply_yjs_update: {}: document {} is not loaded; seed it with its whole state first",
            update_integrity::CLOCK_GAP_ERROR,
            document_id
        ));
    }
    // CW-05: check BROKEN_DOCUMENTS and decode binary update BEFORE locking GLYPH_DOCS.
    let prepared = update_integrity::prepare_update_for_apply(update, &document_id)
        .map_err(|error| format!("apply_yjs_update: {}", error))?;
    let (apply_result, current_name) = {
        let mut docs = lock_unpoisoned(&GLYPH_DOCS);
        let doc = docs.get_mut(glyph_id).ok_or_else(|| {
            format!(
                "apply_yjs_update: {}: document {} is not loaded; seed it with its whole state first",
                update_integrity::CLOCK_GAP_ERROR,
                document_id
            )
        })?;
        let apply_result = {
            let mut txn = doc.transact_mut();
            update_integrity::apply_prepared_update_in_txn(&mut txn, prepared, &document_id)
        };
        let current_name = if apply_result.is_ok() {
            extract_glyph_name(doc)
        } else {
            None
        };
        (apply_result, current_name)
    };
    // CW-05: GLYPH_DOCS lock is dropped before touching BROKEN_DOCUMENTS or
    // GLYPH_ID_BY_NAME / PENDING_SHARD_PREV_NAMES.
    update_integrity::finish_prepared_apply(&document_id, apply_result)
        .map_err(|error| format!("apply_yjs_update: {}", error))?;
    record_glyph_name(glyph_id, current_name);
    Ok(())
}

pub(crate) fn apply_yjs_update_shard(document_id: &str, update: &[u8]) -> Result<bool, String> {
    if let Some(glyph_id) = glyph_id_from_document_id(document_id) {
        apply_update_to_glyph_doc(glyph_id, update)?;
        return Ok(true);
    } else if document_id == FONT_FEATURES_DOCUMENT_ID {
        let prepared = update_integrity::prepare_update_for_apply(update, document_id)
            .map_err(|error| format!("apply_yjs_update: {}", error))?;
        let apply_result = {
            let mut guard = lock_unpoisoned(&FEATURES_DOC);
            let doc = guard.get_or_insert_with(yrs::Doc::new);
            let mut txn = doc.transact_mut();
            update_integrity::apply_prepared_update_in_txn(&mut txn, prepared, document_id)
        };
        update_integrity::finish_prepared_apply(document_id, apply_result)
            .map_err(|error| format!("apply_yjs_update: {}", error))?;
        return Ok(true);
    } else if let Some(bucket) = layout_bucket(document_id, KERNING_DOCUMENT_PREFIX) {
        let prepared = update_integrity::prepare_update_for_apply(update, document_id)
            .map_err(|error| format!("apply_yjs_update: {}", error))?;
        let apply_result = {
            let mut docs = lock_unpoisoned(&KERNING_DOCS);
            let doc = docs.entry(bucket).or_insert_with(yrs::Doc::new);
            let mut txn = doc.transact_mut();
            update_integrity::apply_prepared_update_in_txn(&mut txn, prepared, document_id)
        };
        update_integrity::finish_prepared_apply(document_id, apply_result)
            .map_err(|error| format!("apply_yjs_update: {}", error))?;
        return Ok(true);
    }
    Ok(false)
}

pub(crate) fn finalize_apply_yjs_update<T, E>(
    result: Result<T, E>,
    format_error: impl FnOnce(&E) -> String,
) -> Result<T, E> {
    if let Err(error) = &result {
        // Log the full diagnostic before discarding the worker mirror. Yrs
        // cannot roll back an applied update, so a rejected packet drops the
        // entire Y.Doc set (core + shards) and all derived caches.
        let _message = format_error(error);
        #[cfg(target_arch = "wasm32")]
        web_sys::console::error_1(
            &format!("[Rust] apply_yjs_update rejected; discarding worker Y.Doc: {_message}")
                .into(),
        );
        reset_ydoc_set();
    }
    result
}

fn with_named_glyph_shard_readonly<T>(
    glyph_name: &str,
    f: impl FnOnce(&yrs::Doc) -> Result<Option<T>, String>,
) -> Result<Option<T>, String> {
    if !has_any_glyph_shards() {
        return Ok(None);
    }
    let glyph_id = {
        let ids = lock_unpoisoned(&GLYPH_ID_BY_NAME);
        ids.get(glyph_name).cloned()
    };
    let Some(glyph_id) = glyph_id else {
        return Ok(None);
    };
    Ok(with_glyph_doc_readonly(&glyph_id, f)?.flatten())
}

pub(crate) fn ydoc_glyph_json_from_shards(glyph_name: &str) -> Result<Option<serde_json::Value>, String> {
    with_named_glyph_shard_readonly(glyph_name, |doc| {
        let txn = doc.transact();
        let Some(glyph_map) = named_glyph_map(&txn) else {
            return Ok(None);
        };
        ydoc_glyph_to_json(glyph_name, &glyph_map, &txn).map(Some)
    })
}

pub(crate) fn ydoc_layer_json_from_shards(
    glyph_name: &str,
    layer_id: &str,
) -> Result<Option<serde_json::Value>, String> {
    with_named_glyph_shard_readonly(glyph_name, |doc| {
        let txn = doc.transact();
        let Some(glyph_map) = txn.get_map("glyph") else {
            return Ok(None);
        };
        let Some(yrs::types::Value::YMap(layers_map)) = glyph_map.get(&txn, "layers") else {
            return Ok(None);
        };
        let Some(layer_val) = layers_map.get(&txn, layer_id) else {
            return Ok(None);
        };
        ydoc_layer_to_json(layer_id, layer_val, &txn)
            .map(Some)
            .map_err(|error| format!("glyph {glyph_name}: {error}"))
    })
}

pub(crate) fn complete_glyph_order(
    mut order: Vec<String>,
    id_by_name: &HashMap<String, String>,
) -> Vec<String> {
    let mut seen = HashSet::new();
    order.retain(|name| seen.insert(name.clone()));
    let mut remaining_names = id_by_name
        .keys()
        .filter(|name| !seen.contains(*name))
        .cloned()
        .collect::<Vec<_>>();
    remaining_names.sort();
    order.extend(remaining_names);
    order
}

pub(crate) fn clear_active_subset_caches_for_closure_invalidation() {
    WorkerCompileCache::lock().subset_font = None;
    WorkerCompileCache::lock().filtered_font = None;
    invalidate_feature_and_closure_caches();
    /* subset_font_built_at_epoch cleared with subset_font */
    FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
}

/// CW-204: Generic optional cache-update JSON deserializer for `masters` / `axes`.
fn parse_optional_cache_json<T: serde::de::DeserializeOwned>(
    value: Option<&serde_json::Value>,
    label: &str,
) -> Result<Option<T>, JsValue> {
    let Some(value) = value else {
        return Ok(None);
    };
    deserialize_json(value).map(Some).map_err(|error| {
        JsValue::from_str(&format!(
            "apply_yjs_update: failed to deserialize {label} cache update: {error}"
        ))
    })
}

pub(crate) fn prune_kern_groups<'a, C>(
    groups: impl IntoIterator<Item = (&'a SmolStr, &'a Vec<SmolStr>)>,
    retained: &HashSet<SmolStr>,
) -> C
where
    C: FromIterator<(SmolStr, Vec<SmolStr>)>,
{
    groups
        .into_iter()
        .filter_map(|(group, members)| {
            let filtered: Vec<SmolStr> = members
                .iter()
                .filter(|g| retained.contains(*g))
                .cloned()
                .collect();
            (!filtered.is_empty()).then(|| (group.clone(), filtered))
        })
        .collect()
}

/// CW-24: Sentinel kerning key inserted into `master.kerning_rtl` on non-default
/// masters when subsetting prunes at least one kerning pair from that master.
///
/// `babelfont-rs`'s `KerningLocationsWork` includes a non-default master in
/// `kerning_locations` iff `!font.merged_kerning_for_master(master).is_empty()`.
/// Without this sentinel, pruning all out-of-subset pairs from a non-default
/// master (or later deleting its last in-subset pair via a live kerning overlay)
/// makes `fontbe` treat it as a sparse kerning master, leaking the default
/// master's kerning values into it instead of interpolating to `0`.
///
/// Placing an `@`-prefixed sentinel in `kerning_rtl` has two key properties:
/// 1. `babelfont::filters::RetainGlyphs` retains `@`-prefixed `kerning_rtl` keys,
///    so the sentinel also survives the internal `RetainGlyphs` pass inside
///    `BabelfontIrSource::compile` (`compile_babelfont` and rare avar2/VARC
///    fallbacks).
/// 2. `KerningInstanceWork::exec` resolves `@__cw24_non_sparse__` via
///    `kern_participant` -> `None` (no such group exists), so zero spurious
///    pairs are emitted into `GPOS`.
const NON_SPARSE_KERNING_SENTINEL: (&str, &str) = ("@__cw24_non_sparse__", "@__cw24_non_sparse__");

pub(crate) fn non_sparse_kerning_sentinel_key() -> (SmolStr, SmolStr) {
    (
        SmolStr::new_static(NON_SPARSE_KERNING_SENTINEL.0),
        SmolStr::new_static(NON_SPARSE_KERNING_SENTINEL.1),
    )
}

pub(crate) fn default_master_id_for_font(font: &babelfont::Font) -> Option<&str> {
    font.default_master()
        .map(|m| m.id.as_str())
        .or_else(|| font.masters.first().map(|m| m.id.as_str()))
}

fn default_master_id_for_masters<'a>(
    font: &babelfont::Font,
    masters: &'a [babelfont::Master],
) -> Option<&'a str> {
    if masters.len() == 1 {
        return Some(masters[0].id.as_str());
    }
    font.default_location()
        .ok()
        .and_then(|default_location| {
            masters
                .iter()
                .find(|m| m.location == default_location)
                .map(|m| m.id.as_str())
        })
        .or_else(|| masters.first().map(|m| m.id.as_str()))
}

fn collect_non_sparse_non_default_kerning_masters(
    font: &babelfont::Font,
) -> HashMap<String, (usize, bool)> {
    let default_master_id = default_master_id_for_font(font);
    let sentinel_key = non_sparse_kerning_sentinel_key();
    let mut non_sparse = HashMap::new();
    for master in &font.masters {
        if default_master_id == Some(master.id.as_str()) {
            continue;
        }
        let total_pairs = master.kerning.len() + master.kerning_rtl.len();
        if total_pairs > 0 {
            let had_sentinel = master.kerning_rtl.contains_key(&sentinel_key);
            non_sparse.insert(master.id.clone(), (total_pairs, had_sentinel));
        }
    }
    non_sparse
}

fn restore_non_sparse_kerning_sentinels(
    font: &mut babelfont::Font,
    non_sparse_state: &HashMap<String, (usize, bool)>,
) {
    if non_sparse_state.is_empty() {
        return;
    }
    let sentinel_key = non_sparse_kerning_sentinel_key();
    for master in &mut font.masters {
        let Some(&(before_total, had_sentinel)) = non_sparse_state.get(&master.id) else {
            continue;
        };
        let after_total = master.kerning.len() + master.kerning_rtl.len();
        if had_sentinel || after_total < before_total {
            master.kerning_rtl.entry(sentinel_key.clone()).or_insert(0);
        }
    }
}

pub(crate) fn apply_retain_glyphs_preserving_kerning_masters(
    retain: &RetainGlyphs,
    font: &mut babelfont::Font,
) -> Result<(), babelfont::BabelfontError> {
    let non_sparse_state = collect_non_sparse_non_default_kerning_masters(font);
    retain.apply(font)?;
    restore_non_sparse_kerning_sentinels(font, &non_sparse_state);
    Ok(())
}

fn prune_master_kerning_for_subset(
    src_master: &babelfont::Master,
    target_master: &mut babelfont::Master,
    is_default_master: bool,
    retained: &HashSet<SmolStr>,
    has_first_group: impl Fn(&str) -> bool,
    has_second_group: impl Fn(&str) -> bool,
) {
    let filter_entry = |is_rtl: bool| {
        let has_first = &has_first_group;
        let has_second = &has_second_group;
        move |((left, right), &val): (&(SmolStr, SmolStr), &i16)| {
            kerning_pair_retained(is_rtl, left, right, retained, has_first, has_second)
                .then(|| ((left.clone(), right.clone()), val))
        }
    };
    target_master.kerning = src_master
        .kerning
        .iter()
        .filter_map(filter_entry(false))
        .collect();
    target_master.kerning_rtl = src_master
        .kerning_rtl
        .iter()
        .filter_map(filter_entry(true))
        .collect();
    if !is_default_master {
        let sentinel_key = non_sparse_kerning_sentinel_key();
        let src_total = src_master.kerning.len() + src_master.kerning_rtl.len();
        let dst_total = target_master.kerning.len() + target_master.kerning_rtl.len();
        if src_master.kerning_rtl.contains_key(&sentinel_key) || dst_total < src_total {
            target_master.kerning_rtl.entry(sentinel_key).or_insert(0);
        }
    }
}

pub(crate) fn clone_pruned_masters_with_retained(
    masters: &[babelfont::Master],
    default_master_id: Option<&str>,
    retained: &HashSet<SmolStr>,
    has_first_group: impl Fn(&str) -> bool,
    has_second_group: impl Fn(&str) -> bool,
) -> Vec<babelfont::Master> {
    masters
        .iter()
        .map(|master| {
            let mut copy = clone_master_without_kerning(master);
            copy.guides = master.guides.clone();
            prune_master_kerning_for_subset(
                master,
                &mut copy,
                default_master_id == Some(master.id.as_str()),
                retained,
                &has_first_group,
                &has_second_group,
            );
            copy
        })
        .collect()
}

/// Clone `masters` for `subset_font`, pruning `kerning` and `kerning_rtl` to
/// glyphs/groups retained in `subset_font` (matching `RetainGlyphs`).
fn clone_pruned_masters_for_subset(
    masters: &[babelfont::Master],
    subset_font: &babelfont::Font,
) -> Vec<babelfont::Master> {
    let retained: HashSet<SmolStr> = subset_font.glyphs.iter().map(|g| g.name.clone()).collect();
    let default_master_id = default_master_id_for_masters(subset_font, masters);
    clone_pruned_masters_with_retained(
        masters,
        default_master_id,
        &retained,
        |name| subset_font.first_kern_groups.contains_key(name),
        |name| subset_font.second_kern_groups.contains_key(name),
    )
}

#[cfg(test)]
pub(crate) fn refresh_masters_related_caches_from_ydoc<T: ReadTxn>(txn: &T) -> Result<(), JsValue> {
    let masters_json = top_level_json_or_js("masters", txn)?;
    refresh_masters_related_caches_from_json(masters_json)
}

pub(crate) fn refresh_masters_related_caches_from_json(
    masters_json: Option<serde_json::Value>,
) -> Result<(), JsValue> {
    let has_native = lock_unpoisoned(&FONT_CACHE).is_some();
    let has_subset = WorkerCompileCache::lock().subset_font.is_some();
    if !has_native {
        return invalidate_top_level_caches();
    }
    // CW-05: deserialize masters once BEFORE locking FONT_CACHE / SUBSET_FONT_CACHE
    // so malformed JSON never leaves caches half-mutated.
    let parsed_masters = if has_native || has_subset {
        parse_optional_cache_json::<Vec<babelfont::Master>>(masters_json.as_ref(), "masters")?
    } else {
        None
    };

    let font_cache_was_current = FONT_CACHE_EPOCH.load(Ordering::Relaxed)
        == FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed);
    let mut patched_font_cache = false;
    if let Some(masters) = parsed_masters {
        {
            let mut cache = WorkerCompileCache::lock();
            if let Some(ref mut entry) = cache.subset_font {
                let same_station_topology = entry.font.masters.len() == masters.len()
                    && entry
                        .font
                        .masters
                        .iter()
                        .zip(masters.iter())
                        .all(|(existing, incoming)| existing.id == incoming.id);
                if same_station_topology {
                    let pruned_masters = clone_pruned_masters_for_subset(&masters, &entry.font);
                    Arc::make_mut(&mut entry.font).masters = pruned_masters;
                    let next_epoch = cache.subset_epoch.wrapping_add(1);
                    cache.subset_epoch = next_epoch;
                    if let Some(ref mut entry_mut) = cache.subset_font {
                        entry_mut.subset_epoch = next_epoch;
                    }
                } else {
                    cache.clear_subset_font();
                }
            }
        }
        if let Some(ref mut font_cache) = *lock_unpoisoned(&FONT_CACHE) {
            Arc::make_mut(font_cache).masters = masters;
            patched_font_cache = true;
        }
    }
    if !patched_font_cache && !LOCAL_SPARSE_BACKED_FONT.load(Ordering::Relaxed) {
        *lock_unpoisoned(&FONT_CACHE) = None;
        *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
    }

    WorkerCompileCache::lock().filtered_font = None;
    invalidate_last_compiled_ttf();
    let next_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;
    FONT_CACHE_BUILT_AT_EPOCH.store(
        if font_cache_was_current && patched_font_cache {
            next_epoch
        } else {
            0
        },
        Ordering::Relaxed,
    );
    FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
    glyph_outlines::clear_outline_cache();

    Ok(())
}

/// Shared `RetainGlyphs`-matching kerning pair filter for both committed
/// kerning cache patches and live-preview kerning overlays (LTR + RTL).
pub(crate) fn kerning_pair_retained(
    is_rtl: bool,
    left: &SmolStr,
    right: &SmolStr,
    retained: &HashSet<SmolStr>,
    has_first_group: impl Fn(&str) -> bool,
    has_second_group: impl Fn(&str) -> bool,
) -> bool {
    if is_rtl {
        // Match `RetainGlyphs`: RTL pairs can swap first/second groups
        // (`Font::kern_groups_with_rtl_swaps`), so keep `@group` keys
        // and drop only pairs naming a pruned glyph.
        (left.starts_with('@') || retained.contains(left))
            && (right.starts_with('@') || retained.contains(right))
    } else {
        (retained.contains(left) || (left.starts_with('@') && has_first_group(&left[1..])))
            && (retained.contains(right)
                || (right.starts_with('@') && has_second_group(&right[1..])))
    }
}

#[cfg(test)]
pub(crate) fn refresh_kerning_related_caches_from_ydoc<T: ReadTxn>(
    txn: &T,
    refresh_master_kerning: bool,
    refresh_kern_groups: bool,
) -> Result<(), JsValue> {
    if !refresh_master_kerning && !refresh_kern_groups {
        return Ok(());
    }

    let masters_json = if refresh_master_kerning {
        top_level_json_or_js("masters", txn)?
    } else {
        None
    };
    let format_specific_json = if refresh_master_kerning {
        top_level_json_or_js("format_specific", txn)?
    } else {
        None
    };
    let first_kern_groups_json = if refresh_kern_groups {
        top_level_json_or_js("first_kern_groups", txn)?
    } else {
        None
    };
    let second_kern_groups_json = if refresh_kern_groups {
        top_level_json_or_js("second_kern_groups", txn)?
    } else {
        None
    };

    refresh_kerning_related_caches_from_json(
        refresh_master_kerning,
        refresh_kern_groups,
        masters_json,
        format_specific_json,
        first_kern_groups_json,
        second_kern_groups_json,
    )
}

fn refresh_kerning_related_caches_from_json(
    refresh_master_kerning: bool,
    refresh_kern_groups: bool,
    masters_json: Option<serde_json::Value>,
    format_specific_json: Option<serde_json::Value>,
    first_kern_groups_json: Option<serde_json::Value>,
    second_kern_groups_json: Option<serde_json::Value>,
) -> Result<(), JsValue> {
    if !refresh_master_kerning && !refresh_kern_groups {
        return Ok(());
    }

    let has_native = lock_unpoisoned(&FONT_CACHE).is_some();
    if !has_native {
        return invalidate_top_level_caches();
    }

    // A current native font only needs the refreshed fields; rebuilding it
    // from canonical JSON deserialized the whole font again.
    let font_cache_was_current = FONT_CACHE_EPOCH.load(Ordering::Relaxed)
        == FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed);
    let patched_font_cache = font_cache_was_current
        && patch_native_font_kerning_from_json(
            refresh_master_kerning,
            refresh_kern_groups,
            masters_json.as_ref(),
            format_specific_json.as_ref(),
            first_kern_groups_json.as_ref(),
            second_kern_groups_json.as_ref(),
        )
        .is_some();
    if !patched_font_cache && !LOCAL_SPARSE_BACKED_FONT.load(Ordering::Relaxed) {
        *lock_unpoisoned(&FONT_CACHE) = None;
        *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
    }
    invalidate_last_compiled_ttf();

    let prev_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
    let next_epoch = prev_epoch + 1;
    FONT_CACHE_BUILT_AT_EPOCH.store(
        if patched_font_cache { next_epoch } else { 0 },
        Ordering::Relaxed,
    );
    let next_filter_epoch = FILTER_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;

    // Kerning changes never alter outlines, glyph order, or filter output:
    // patch SUBSET_FONT_CACHE and FILTERED_FONT_CACHE in-place from FONT_CACHE
    // so committed kerning catch-up compiles skip rebuilding both caches and
    // skip all 7 filters + FEA re-parses while still running full fontc.
    // CW-05: clone only the `Arc<Font>` handle (zero map clones) and drop
    // `FONT_CACHE` before locking `SUBSET_FONT_CACHE` / `FILTERED_FONT_CACHE`.
    let mut patched_subset_font_cache = false;
    let mut patched_filtered_font_cache = false;
    if patched_font_cache {
        let font_arc = lock_unpoisoned(&FONT_CACHE).as_ref().map(Arc::clone);
        if let Some(src_font) = font_arc {
            const GLYPHS_KERNING_RTL_KEY: &str = "com.schriftgestalt.Glyphs.kerningRTL";
            let apply_to_font = |target: &mut babelfont::Font| -> bool {
                if target.masters.len() != src_font.masters.len() {
                    return false;
                }
                for (m, src_m) in target.masters.iter().zip(src_font.masters.iter()) {
                    if m.id != src_m.id {
                        return false;
                    }
                }
                let retained: HashSet<SmolStr> =
                    target.glyphs.iter().map(|g| g.name.clone()).collect();
                if refresh_master_kerning {
                    match src_font.format_specific.get(GLYPHS_KERNING_RTL_KEY) {
                        Some(val) => {
                            target
                                .format_specific
                                .insert(GLYPHS_KERNING_RTL_KEY.to_string(), val.clone());
                        }
                        None => {
                            target.format_specific.remove(GLYPHS_KERNING_RTL_KEY);
                        }
                    }
                }
                // Match `RetainGlyphs` (CW-08): filter directly from `src_font`
                // into `target` so out-of-subset kern groups and kerning pairs
                // are never cloned. Skip group re-pruning when `!refresh_kern_groups`.
                if refresh_kern_groups {
                    target.first_kern_groups =
                        prune_kern_groups(&src_font.first_kern_groups, &retained);
                    target.second_kern_groups =
                        prune_kern_groups(&src_font.second_kern_groups, &retained);
                }
                if refresh_master_kerning || refresh_kern_groups {
                    let default_master_id = default_master_id_for_font(&src_font);
                    for (master, src_master) in
                        target.masters.iter_mut().zip(src_font.masters.iter())
                    {
                        prune_master_kerning_for_subset(
                            src_master,
                            master,
                            default_master_id == Some(src_master.id.as_str()),
                            &retained,
                            |name| target.first_kern_groups.contains_key(name),
                            |name| target.second_kern_groups.contains_key(name),
                        );
                    }
                }
                true
            };
            {
                let mut cache = WorkerCompileCache::lock();
                if let Some(ref mut entry) = cache.subset_font {
                    if apply_to_font(Arc::make_mut(&mut entry.font)) {
                        let next_subset_epoch = cache.subset_epoch.wrapping_add(1);
                        cache.subset_epoch = next_subset_epoch;
                        if let Some(ref mut entry_mut) = cache.subset_font {
                            entry_mut.subset_epoch = next_subset_epoch;
                        }
                        patched_subset_font_cache = true;
                    } else {
                        cache.clear_subset_font();
                    }
                }
                if let Some(ref mut entry) = cache.filtered_font {
                    if entry.cache_epoch == prev_epoch
                        && apply_to_font(Arc::make_mut(&mut entry.font))
                    {
                        entry.cache_epoch = next_epoch;
                        entry.filter_epoch = next_filter_epoch;
                        patched_filtered_font_cache = true;
                    } else {
                        cache.filtered_font = None;
                    }
                }
            }
            // Drop `src_font` so `FONT_CACHE` returns to strong_count == 1.
            drop(src_font);
        }
    }
    if !patched_subset_font_cache {
        WorkerCompileCache::lock().subset_font = None;
        /* subset_font_built_at_epoch cleared with subset_font */
    }
    if !patched_filtered_font_cache {
        WorkerCompileCache::lock().filtered_font = None;
    }

    Ok(())
}

fn deserialize_optional_or_default<T: DeserializeOwned + Default>(
    value: Option<&serde_json::Value>,
) -> Option<T> {
    match value {
        Some(val) => deserialize_json(val).ok(),
        None => Some(T::default()),
    }
}

fn deserialize_master_kerning_patches(
    masters_val: &serde_json::Value,
) -> Option<Vec<(Option<String>, babelfont::Master)>> {
    let masters_arr = masters_val.as_array()?;
    let mut out = Vec::with_capacity(masters_arr.len());
    for master in masters_arr {
        let obj = master.as_object()?;
        let explicit_id = match obj.get("id") {
            Some(val) => Some(val.as_str()?.to_string()),
            None => None,
        };
        let mut minimal = serde_json::Map::with_capacity(5);
        minimal.insert(
            "id".to_string(),
            serde_json::Value::String(explicit_id.clone().unwrap_or_default()),
        );
        minimal.insert(
            "name".to_string(),
            serde_json::Value::Object(serde_json::Map::new()),
        );
        minimal.insert(
            "metrics".to_string(),
            serde_json::Value::Object(serde_json::Map::new()),
        );
        if let Some(kerning) = obj.get("kerning") {
            minimal.insert("kerning".to_string(), kerning.clone());
        }
        if let Some(kerning_rtl) = obj.get("kerning_rtl") {
            minimal.insert("kerning_rtl".to_string(), kerning_rtl.clone());
        }
        let parsed: babelfont::Master =
            deserialize_json(&serde_json::Value::Object(minimal)).ok()?;
        out.push((explicit_id, parsed));
    }
    Some(out)
}

pub(crate) struct ParsedKerningFields<G> {
    pub(crate) masters: Option<Vec<(Option<String>, babelfont::Master)>>,
    pub(crate) format_specific: Option<babelfont::FormatSpecific>,
    pub(crate) first_kern_groups: Option<G>,
    pub(crate) second_kern_groups: Option<G>,
}

pub(crate) fn parse_kerning_fields_from_json<G: Default + serde::de::DeserializeOwned>(
    refresh_master_kerning: bool,
    refresh_format_specific: bool,
    refresh_kern_groups: bool,
    masters_json: Option<&serde_json::Value>,
    format_specific_json: Option<&serde_json::Value>,
    first_kern_groups_json: Option<&serde_json::Value>,
    second_kern_groups_json: Option<&serde_json::Value>,
) -> Option<ParsedKerningFields<G>> {
    let masters = if refresh_master_kerning {
        match masters_json {
            Some(masters_val) => Some(deserialize_master_kerning_patches(masters_val)?),
            None => None,
        }
    } else {
        None
    };
    let format_specific = if refresh_format_specific {
        Some(deserialize_optional_or_default(format_specific_json)?)
    } else {
        None
    };
    let first_kern_groups = if refresh_kern_groups {
        Some(deserialize_optional_or_default(first_kern_groups_json)?)
    } else {
        None
    };
    let second_kern_groups = if refresh_kern_groups {
        Some(deserialize_optional_or_default(second_kern_groups_json)?)
    } else {
        None
    };
    Some(ParsedKerningFields {
        masters,
        format_specific,
        first_kern_groups,
        second_kern_groups,
    })
}

fn masters_kerning_patch_compatible(
    existing_masters: &[babelfont::Master],
    incoming: &[(Option<String>, babelfont::Master)],
) -> bool {
    existing_masters.len() == incoming.len()
        && !existing_masters
            .iter()
            .zip(incoming.iter())
            .any(|(existing, (explicit_id, _))| {
                explicit_id
                    .as_deref()
                    .is_some_and(|id| id != existing.id.as_str())
            })
}

pub(crate) fn apply_kerning_fields_to_font<G>(
    masters: &mut [babelfont::Master],
    format_specific: &mut babelfont::FormatSpecific,
    first_kern_groups: &mut G,
    second_kern_groups: &mut G,
    parsed: ParsedKerningFields<G>,
) -> bool {
    if let Some(ref incoming) = parsed.masters {
        if !masters_kerning_patch_compatible(masters, incoming) {
            return false;
        }
    }
    if let Some(incoming) = parsed.masters {
        for (existing, (_, inc)) in masters.iter_mut().zip(incoming.into_iter()) {
            existing.kerning = inc.kerning;
            existing.kerning_rtl = inc.kerning_rtl;
        }
    }
    if let Some(incoming_fs) = parsed.format_specific {
        *format_specific = incoming_fs;
    }
    if let Some(first) = parsed.first_kern_groups {
        *first_kern_groups = first;
    }
    if let Some(second) = parsed.second_kern_groups {
        *second_kern_groups = second;
    }
    true
}

pub(crate) fn patch_native_font_kerning_from_json(
    refresh_master_kerning: bool,
    refresh_kern_groups: bool,
    masters_json: Option<&serde_json::Value>,
    format_specific_json: Option<&serde_json::Value>,
    first_kern_groups_json: Option<&serde_json::Value>,
    second_kern_groups_json: Option<&serde_json::Value>,
) -> Option<()> {
    // CW-05: perform all fallible JSON deserialization BEFORE acquiring
    // `FONT_CACHE.lock()` so a malformed payload never holds the lock or
    // leaves `FONT_CACHE` half-mutated.
    let parsed = parse_kerning_fields_from_json(
        refresh_master_kerning,
        refresh_master_kerning,
        refresh_kern_groups,
        masters_json,
        format_specific_json,
        first_kern_groups_json,
        second_kern_groups_json,
    )?;

    let mut font_lock = lock_unpoisoned(&FONT_CACHE);
    let font_arc = font_lock.as_mut()?;
    if let Some(ref incoming) = parsed.masters {
        if !masters_kerning_patch_compatible(&font_arc.masters, incoming) {
            return None;
        }
    }
    let font = Arc::make_mut(font_arc);
    apply_kerning_fields_to_font(
        &mut font.masters,
        &mut font.format_specific,
        &mut font.first_kern_groups,
        &mut font.second_kern_groups,
        parsed,
    )
    .then_some(())
}

#[cfg(test)]
pub(crate) fn refresh_top_level_caches_from_ydoc<T: ReadTxn>(_txn: &T, keys: &[&str]) -> Result<(), JsValue> {
    if keys.is_empty() {
        return Err(JsValue::from_str(
            "apply_yjs_update: missing top-level cache metadata",
        ));
    }
    invalidate_top_level_caches()
}

/// Return true if `top_level_keys` contains any key not already handled by a
/// dedicated in-place cache refresher in this `apply_yjs_update` transaction.
fn has_unhandled_top_level_keys(
    top_level_keys: &[&str],
    refresh_masters: bool,
    refresh_feature_caches: bool,
    refresh_master_kerning: bool,
    refresh_kern_groups: bool,
    exclude_axes: bool,
    exclude_glyph_order: bool,
) -> bool {
    top_level_keys.iter().any(|&key| {
        !(exclude_axes && key == "axes")
            && !(exclude_glyph_order && key == "glyphOrder")
            && !(key == "masters" && refresh_masters)
            && !(key == "features" && refresh_feature_caches)
            && !(key == "format_specific" && refresh_master_kerning)
            && !((key == "first_kern_groups" || key == "second_kern_groups") && refresh_kern_groups)
    })
}

pub(crate) fn invalidate_top_level_caches() -> Result<(), JsValue> {
    let has_native = lock_unpoisoned(&FONT_CACHE).is_some();
    let has_shards = has_any_glyph_shards();
    if !has_native && !has_shards && lock_unpoisoned(&Y_DOC).is_none() {
        return Err(JsValue::from_str(
            "apply_yjs_update: canonical cache is not initialized",
        ));
    }

    if !LOCAL_SPARSE_BACKED_FONT.load(Ordering::Relaxed) {
        *lock_unpoisoned(&FONT_CACHE) = None;
        *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
    }
    WorkerCompileCache::lock().subset_font = None;
    WorkerCompileCache::lock().filtered_font = None;
    invalidate_feature_and_closure_caches();
    glyph_outlines::clear_outline_cache();

    FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
    FONT_CACHE_BUILT_AT_EPOCH.store(0, Ordering::Relaxed);
    /* subset_font_built_at_epoch cleared with subset_font */
    FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);

    Ok(())
}

fn refresh_feature_related_caches_from_json(
    features_json: Option<serde_json::Value>,
) -> Result<(), JsValue> {
    if lock_unpoisoned(&FONT_CACHE).is_none() {
        return invalidate_top_level_caches();
    }

    // A current native font only needs its features replaced; rebuilding it
    // from canonical JSON deserialized the whole font again.
    let font_cache_was_current = FONT_CACHE_EPOCH.load(Ordering::Relaxed)
        == FONT_CACHE_BUILT_AT_EPOCH.load(Ordering::Relaxed);
    let patched_font_cache = font_cache_was_current
        && features_json
            .as_ref()
            .and_then(native_features_from_json)
            .and_then(|features| {
                let mut font_lock = lock_unpoisoned(&FONT_CACHE);
                let font = Arc::make_mut(font_lock.as_mut()?);
                font.features = features;
                Some(())
            })
            .is_some();
    if !patched_font_cache && !LOCAL_SPARSE_BACKED_FONT.load(Ordering::Relaxed) {
        *lock_unpoisoned(&FONT_CACHE) = None;
        *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
    }
    // A subset holds feature source already pruned by RetainGlyphs. Replacing
    // its feature payload with the full source reintroduces references to
    // glyphs outside that subset, so rebuild it from canonical state instead.
    clear_active_subset_caches_for_closure_invalidation();

    let next_epoch = FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;
    FONT_CACHE_BUILT_AT_EPOCH.store(
        if patched_font_cache { next_epoch } else { 0 },
        Ordering::Relaxed,
    );

    Ok(())
}

/// `features` as `get_or_rebuild_font_cache` would deserialize it from the
/// canonical JSON (same feature-code normalization).
pub(crate) fn native_features_from_json(features_json: &serde_json::Value) -> Option<babelfont::Features> {
    let mut features = features_json.clone();
    normalize_babelfont_feature_code(&mut features);
    deserialize_json(&features).ok()
}

// ── store_font internal helpers ──────────────────────────────────────────────

/// Deserialize a babelfont JSON value into `babelfont::Font`, reporting the
/// failing path and glyph name as a `String` (callable on both wasm and native).
pub(crate) fn preserve_layer_offsets_into_glyph(
    glyph: &mut babelfont::Glyph,
    glyph_json: &serde_json::Value,
) {
    let Some(layers_arr) = glyph_json.get("layers").and_then(|v| v.as_array()) else {
        return;
    };
    for (layer, layer_val) in glyph.layers.iter_mut().zip(layers_arr.iter()) {
        if let Some(off) = layer_val
            .get("offset")
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite())
        {
            if off != 0.0 {
                counterpunch_core::metrics::set_drawing_offset(layer, off);
            }
        }
    }
}

fn preserve_layer_offsets_into_font(font: &mut babelfont::Font, font_json: &serde_json::Value) {
    let Some(glyphs_arr) = font_json.get("glyphs").and_then(|v| v.as_array()) else {
        return;
    };
    for (glyph, glyph_val) in font.glyphs.iter_mut().zip(glyphs_arr.iter()) {
        preserve_layer_offsets_into_glyph(glyph, glyph_val);
    }
}

pub(crate) fn deserialize_font_from_value_str(
    json_value: &mut serde_json::Value,
) -> Result<babelfont::Font, String> {
    let has_non_empty_vs = json_value
        .get("variation_sequences")
        .and_then(|v| v.as_object())
        .is_some_and(|m| !m.is_empty());
    if has_non_empty_vs {
        // CW-241 / CW-269: `serde_json::Value` map keys are strings and cannot
        // deserialize directly into `BTreeMap<u32, BTreeMap<u32, SmolStr>>`.
        // Swap `"variation_sequences"` in-place (zero full-font `json_value.clone()`).
        let vs = counterpunch_core::doc_store::parse_variation_sequences_from_json_value(
            &json_value["variation_sequences"],
        )?;
        let saved_vs = json_value.as_object_mut().and_then(|obj| {
            obj.insert(
                "variation_sequences".to_string(),
                serde_json::Value::Object(serde_json::Map::new()),
            )
        });
        let res: Result<babelfont::Font, _> = serde_path_to_error::deserialize(&*json_value);
        if let (Some(obj), Some(orig_vs)) = (json_value.as_object_mut(), saved_vs) {
            obj.insert("variation_sequences".to_string(), orig_vs);
        }
        let mut font = res.map_err(|e| {
            let path = e.path().to_string();
            format!(
                "Font deserialization error: {} (path: {}{})",
                e.inner(),
                path,
                glyph_name_for_error_path(json_value, &path)
                    .map(|name| format!(", glyph {}", name))
                    .unwrap_or_default()
            )
        })?;
        font.variation_sequences = vs;
        preserve_layer_offsets_into_font(&mut font, json_value);
        return Ok(font);
    }
    let mut font: babelfont::Font = serde_path_to_error::deserialize(&*json_value).map_err(|e| {
        let path = e.path().to_string();
        format!(
            "Font deserialization error: {} (path: {}{})",
            e.inner(),
            path,
            glyph_name_for_error_path(json_value, &path)
                .map(|name| format!(", glyph {}", name))
                .unwrap_or_default()
        )
    })?;
    preserve_layer_offsets_into_font(&mut font, json_value);
    Ok(font)
}

/// Deserialize a babelfont JSON value into `babelfont::Font`, reporting the
/// failing path.
pub(crate) fn deserialize_font_from_value(
    json_value: &mut serde_json::Value,
) -> Result<babelfont::Font, JsValue> {
    deserialize_font_from_value_str(json_value).map_err(|msg| JsValue::from_str(&msg))
}

/// The glyph a `glyphs[N]…` error path points into, so the error names it.
fn glyph_name_for_error_path(json_value: &serde_json::Value, path: &str) -> Option<String> {
    let index: usize = path
        .strip_prefix("glyphs[")?
        .split(']')
        .next()?
        .parse()
        .ok()?;
    json_value
        .get("glyphs")?
        .get(index)?
        .get("name")?
        .as_str()
        .map(str::to_string)
}

fn clear_caches_before_store_font() {
    LOCAL_SPARSE_BACKED_FONT.store(false, Ordering::Relaxed);
    *lock_unpoisoned(&FONT_CACHE) = None;
    clear_layout_closure_caches();
    clear_derived_font_caches(true);
}

fn finish_store_font(font: babelfont::Font) {
    let glyph_index: HashMap<String, usize> = font
        .glyphs
        .iter()
        .enumerate()
        .map(|(index, glyph)| (glyph.name.to_string(), index))
        .collect();
    *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = Some(glyph_index);
    reset_debug_font_caches_with_fingerprint(Some(next_canonical_fingerprint()));

    // Build FeatureFile before acquiring FONT_CACHE lock to avoid re-entrant lock
    let _feature_span = PerfSpan::start("store_font_from_value.feature_file");
    install_font_and_feature_caches(font);
}

/// Internal: store a babelfont `serde_json::Value` in all Rust caches.
/// Equivalent to `store_font()` but accepts a pre-parsed JSON value.
pub(crate) fn store_font_from_value(mut json_value: serde_json::Value) -> Result<(), JsValue> {
    let _span = PerfSpan::start("store_font_from_value.total");
    if json_value.get("glyphs").is_none() {
        json_value["glyphs"] = serde_json::Value::Array(Vec::new());
    }
    // Release stale derived caches BEFORE allocating the new babelfont::Font
    // and FeatureFile so WASM linear memory does not double at peak.
    clear_caches_before_store_font();

    // Deserialize into babelfont::Font straight from the value (no string
    // round trip or retained serde_json::Value duplicate).
    let font = {
        let _deserialize_span = PerfSpan::start("store_font_from_value.deserialize_font");
        deserialize_font_from_value(&mut json_value)?
    };
    // CW-269: Drop the JSON DOM immediately after deserialization.
    drop(json_value);
    finish_store_font(font);
    Ok(())
}

/// Store a font in memory from babelfont JSON.
///
/// Populates both the canonical serde_json::Value cache and the
/// babelfont::Font cache. Called during font open/bootstrap.
///
/// # Arguments
/// * `babelfont_json` - JSON string in .babelfont format
///
/// # Returns
/// * `Result<(), JsValue>` - Success or error
#[wasm_bindgen]
pub fn store_font(babelfont_json: &str) -> Result<(), JsValue> {
    // Explicit bootstrap/rebaseline compatibility boundary. Interactive edits
    // update the cached document through apply_yjs_update instead.
    let _store_span = PerfSpan::start("store_font.total");
    // CW-269: Release stale caches BEFORE deserializing, and stream directly from
    // `&str` without building an intermediate full-font `serde_json::Value` DOM.
    // Fall back to `serde_json::Value` ONLY on error (e.g. missing `"glyphs"` or
    // error-path glyph name diagnostics).
    clear_caches_before_store_font();
    let _parse_span = PerfSpan::start("store_font.parse_json");
    if !babelfont_json.contains("\"offset\"") {
        let mut de = serde_json::Deserializer::from_str(babelfont_json);
        if let Ok(font) = serde_path_to_error::deserialize::<_, babelfont::Font>(&mut de) {
            drop(_parse_span);
            finish_store_font(font);
            return Ok(());
        }
    }
    let json_value: serde_json::Value = serde_json::from_str(babelfont_json)
        .map_err(|e| JsValue::from_str(&format!("JSON parse error: {}", e)))?;
    drop(_parse_span);
    store_font_from_value(json_value)
}

/// Seed the Rust Y.Doc from a full Yjs binary state (v1 encoding) without
/// rebuilding all caches. Called immediately after `openFont` so that
/// subsequent `apply_yjs_update` calls have a baseline Y.Doc, while the
/// heavy `store_font` cache population (FeatureFile, FONT_CACHE, …) already
/// happened in the `openFont` worker handler.
#[cfg(test)]
pub fn seed_ydoc(state_update: &[u8]) -> Result<(), JsValue> {
    let _span = PerfSpan::start("seed_ydoc.total");
    let doc = yrs::Doc::new();
    {
        let mut txn = doc.transact_mut();
        update_integrity::clear_broken_document(FONT_CORE_DOCUMENT_ID);
        update_integrity::apply_update_with_integrity(
            &mut txn,
            state_update,
            FONT_CORE_DOCUMENT_ID,
        )
        .map_err(|error| JsValue::from_str(&format!("seed_ydoc: {}", error)))?;
    }
    *lock_unpoisoned(&Y_DOC) = Some(doc);
    clear_preview_overlay_internal();
    Ok(())
}

/// Initialize (or re-initialize) the Rust Y.Doc from a full Yjs binary state
/// and rebuild all font caches from the resulting JSON.
///
/// Use this:
/// - After undo/redo (instead of the expensive `store_font` full-JSON path)
/// - After receiving a remote full-state sync from another window
///
/// The Yjs binary state is typically 20-40 % smaller than the equivalent
/// babelfont JSON string, so data transfer from the JS thread to the WASM
/// worker is significantly cheaper.
#[wasm_bindgen]
pub fn init_ydoc_from_state(state_update: &[u8]) -> Result<(), JsValue> {
    // FULLJSON_INTERNAL_RUST: Receives binary Yjs state (not JSON), applies it to
    // a fresh Y.Doc, then rebuilds all Caches from a full Y.Doc→JSON walk.
    // Could be made incremental with targeted top-level key patching — lower
    // priority since no boundary crossing.
    let _span = PerfSpan::start("init_ydoc_from_state.total");
    // Drop previous Y.Doc, layout-2 shards (FEATURES_DOC / KERNING_DOCS),
    // closure caches, and derived caches before decoding the new state so
    // WASM linear memory does not hold two full documents at peak and a
    // previous sharded font cannot bleed into a layout-1 seed.
    reset_ydoc_set();

    let doc = yrs::Doc::new();
    let json_value = {
        let _decode_span = PerfSpan::start("init_ydoc_from_state.decode_apply");
        let mut txn = doc.transact_mut();
        update_integrity::apply_update_with_integrity(
            &mut txn,
            state_update,
            FONT_CORE_DOCUMENT_ID,
        )
        .map_err(|error| JsValue::from_str(&format!("init_ydoc_from_state: {}", error)))?;
        let _serialize_span = PerfSpan::start("init_ydoc_from_state.serialize_json");
        ydoc_to_babelfont_json_with_txn(&txn).map_err(|error| JsValue::from_str(&error))?
    };

    *lock_unpoisoned(&Y_DOC) = Some(doc);

    store_font_from_value(json_value)
}


/// Apply an incremental Yjs binary update (v1 encoding) to the Rust Y.Doc and
/// update the CANONICAL_JSON_CACHE.
///
/// `update_metadata_json` is a JSON payload produced by the JS side that can
/// contain `changedGlyphs` plus `nonGlyphChangeHints` for top-level edits.
/// When non-empty the function performs a targeted update — only those glyphs
/// are re-serialised from the Y.Doc and replaced in CANONICAL_JSON_CACHE,
/// making drag-step updates cheap even for large fonts.
/// When empty or "[]" the function falls back to a full JSON rebuild from the
/// Y.Doc.
///
/// Returns a JSON string `{ "changedGlyphs": ["a", …], "changedLayerIds": [] }`
/// that the JS side can use to drive subset-cache replay.
fn ydoc_not_initialized_response() -> Result<String, JsValue> {
    let result = serde_json::json!({
        "changedGlyphs": [],
        "changedLayerIds": [],
        "skipped": "ydoc_not_initialized"
    });
    serde_json::to_string(&result)
        .map_err(|e| JsValue::from_str(&format!("apply_yjs_update: result serialize: {}", e)))
}

#[wasm_bindgen]
pub fn apply_yjs_update(update: &[u8], update_metadata_json: &str) -> Result<String, JsValue> {
    // YJS_ONLY when changedGlyphs is populated: targeted per-glyph
    // patching of CANONICAL_JSON_CACHE — no full rebuild.
    // FULLJSON_INTERNAL_RUST (C1b/U5) when changedGlyphs is empty and update
    // metadata does not identify a top-level cache patch.
    let _span = PerfSpan::start("apply_yjs_update.total");

    // -- 1. Apply binary update to the addressed document -----------------
    let document_id = parse_document_id_from_metadata(update_metadata_json);
    if document_id == FONT_DEPS_DOCUMENT_ID || is_catalog_document_id(&document_id) {
        // The worker keeps no copy of these documents (seed_ydoc_document
        // ignores them too): nothing here reads the catalog or the deps
        // index, and glyph names come from glyph documents.
        let result = serde_json::json!({
            "changedGlyphs": [],
            "changedLayerIds": [],
            "skipped": if document_id == FONT_DEPS_DOCUMENT_ID {
                "font_deps_document"
            } else {
                "catalog_document"
            }
        });
        return serde_json::to_string(&result)
            .map_err(|e| JsValue::from_str(&format!("apply_yjs_update: result serialize: {}", e)));
    }
    // Check that the core Y.Doc is seeded BEFORE mutating any shard document.
    // Otherwise a glyph/feature/kerning update arriving pre-seed or after an
    // error teardown would either mutate an orphaned shard or fail with a
    // terminal ClockGapError instead of returning `ydoc_not_initialized`.
    if lock_unpoisoned(&Y_DOC).is_none() {
        return ydoc_not_initialized_response();
    }
    // -- 2. Parse JS-supplied update metadata BEFORE locking Y_DOC (CW-05) -
    let (
        mut changed_glyphs,
        non_glyph_change_hints,
        layer_targets,
        mut glyph_renames,
        invalidate_layout_closure,
    ) = parse_apply_yjs_update_metadata(update_metadata_json);
    let refresh_feature_caches = non_glyph_change_hints
        .iter()
        .any(|hint| hint == "feature-code");
    let refresh_masters = non_glyph_change_hints.iter().any(|hint| hint == "masters");
    let refresh_master_kerning = non_glyph_change_hints
        .iter()
        .any(|hint| hint == "kerning-value");
    let refresh_kern_groups = non_glyph_change_hints
        .iter()
        .any(|hint| hint == "kerning-groups");
    let top_level_keys: Vec<&str> = non_glyph_change_hints
        .iter()
        .filter_map(|hint| hint.strip_prefix("top-level:"))
        .filter(|key| !key.is_empty())
        .collect();
    let refresh_axes = top_level_keys.iter().any(|key| *key == "axes");
    let cache_neutral = non_glyph_change_hints
        .iter()
        .any(|hint| hint == "cache-neutral");
    let is_purely_cache_neutral = cache_neutral
        && changed_glyphs.is_empty()
        && layer_targets.is_empty()
        && glyph_renames.is_empty()
        && !refresh_feature_caches
        && !refresh_masters
        && !refresh_master_kerning
        && !refresh_kern_groups
        && top_level_keys.is_empty();

    // Only drop active live-preview overlays once the packet is actually going
    // to mutate cached font state (never on skipped font-deps / catalog /
    // uninitialized packets or purely cache-neutral updates). Placed before
    // locking Y_DOC / shards (CW-05).
    if !is_purely_cache_neutral {
        clear_preview_overlay_internal();
    }
    // Keep the worker doc installed in Y_DOC while mutating it. In wasm, a trap
    // inside apply_update can bypass our normal Result flow; if the doc has been
    // taken out of the global slot, the worker is stranded in
    // ydoc_not_initialized afterward.
    // Shard mutations run inside this closure BEFORE locking Y_DOC so any shard
    // error drops all mutex guards first and still runs reset_ydoc_set() below.
    let result = (|| -> Result<String, JsValue> {
        // A brand-new glyph can arrive with both a glyph-root add and layer
        // targets (anchors on a supporting glyph). Layer-only patching then
        // skips the snapshot, so the glyph never enters the font the feature
        // parser sees. Names such as a-lat fail with "neither a known glyph".
        // Check membership only for candidate names BEFORE locking Y_DOC (CW-05)
        // instead of nesting CANONICAL_GLYPH_INDEX_CACHE under Y_DOC.
        let known_glyph_names: HashSet<String> =
            if changed_glyphs.is_empty() && glyph_renames.is_empty() {
                HashSet::new()
            } else {
                lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE)
                    .as_ref()
                    .map(|index| {
                        changed_glyphs
                            .iter()
                            .map(String::as_str)
                            .chain(
                                glyph_renames
                                    .iter()
                                    .flat_map(|r| [r.old_name.as_str(), r.new_name.as_str()]),
                            )
                            .filter(|name| index.contains_key(*name))
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default()
            };

        let mut pending_core_update = Some(update);
        if apply_yjs_update_shard(&document_id, update).map_err(|e| JsValue::from_str(&e))? {
            pending_core_update = None;
        }
        // CW-05: check BROKEN_DOCUMENTS and decode core update BEFORE locking
        // Y_DOC so binary parsing never runs under a global mutex and
        // BROKEN_DOCUMENTS is never nested under Y_DOC.
        let mut prepared_core_update = if pending_core_update.is_some() {
            if lock_unpoisoned(&Y_DOC).is_none() {
                return ydoc_not_initialized_response();
            }
            Some(
                update_integrity::prepare_update_for_apply(update, FONT_CORE_DOCUMENT_ID)
                    .map_err(|error| JsValue::from_str(&format!("apply_yjs_update: {}", error)))?,
            )
        } else {
            None
        };

        // CW-05: hold Y_DOC strictly for applying the update and snapshotting
        // raw Y.Doc JSON values; drop txn + ydoc_lock BEFORE fallible native
        // JSON validation or acquiring any derived cache mutexes.
        // CW-05: query glyph shards BEFORE locking Y_DOC so GLYPH_ID_BY_NAME /
        // GLYPH_DOCS / DORMANT_GLYPH_STATES / BROKEN_DOCUMENTS are never nested
        // under Y_DOC (`apply_yjs_update_shard` already updated shards above).
        let shard_rename_snapshots: Vec<Result<Option<serde_json::Value>, String>> = glyph_renames
            .iter()
            .map(|rename| ydoc_glyph_json_from_shards(&rename.new_name))
            .collect();
        let renamed_glyph_names_pre: HashSet<&str> = glyph_renames
            .iter()
            .flat_map(|rename| [rename.old_name.as_str(), rename.new_name.as_str()])
            .collect();
        let shard_layer_snapshots: Vec<(LayerTarget, Result<Option<serde_json::Value>, String>)> =
            layer_targets
                .iter()
                .filter(|target| !renamed_glyph_names_pre.contains(target.glyph_name.as_str()))
                .map(|target| {
                    (
                        target.clone(),
                        ydoc_layer_json_from_shards(&target.glyph_name, &target.layer_id),
                    )
                })
                .collect();
        let pre_layer_target_glyphs: HashSet<&str> = shard_layer_snapshots
            .iter()
            .map(|(target, _)| target.glyph_name.as_str())
            .collect();
        let mut shard_glyph_snapshots: HashMap<String, Result<Option<serde_json::Value>, String>> =
            HashMap::new();
        for name in &changed_glyphs {
            if renamed_glyph_names_pre.contains(name.as_str())
                || (pre_layer_target_glyphs.contains(name.as_str())
                    && known_glyph_names.contains(name))
            {
                continue;
            }
            if !shard_glyph_snapshots.contains_key(name) {
                shard_glyph_snapshots.insert(name.clone(), ydoc_glyph_json_from_shards(name));
            }
        }
        drop(renamed_glyph_names_pre);
        // Only read `rename.old_name` when `rename.new_name` was absent from shards
        // (and never re-read `rename.new_name`, which `shard_rename_snapshots` already read).
        for (rename, rename_snapshot) in glyph_renames.iter().zip(shard_rename_snapshots.iter()) {
            if matches!(rename_snapshot, Ok(None))
                && !shard_glyph_snapshots.contains_key(&rename.old_name)
            {
                shard_glyph_snapshots.insert(
                    rename.old_name.clone(),
                    ydoc_glyph_json_from_shards(&rename.old_name),
                );
            }
        }

        let (
            document_epoch,
            kerning_range,
            renamed_glyph_snapshots,
            mut masters_json,
            format_specific_json,
            cache_neutral_tabs_fs,
            first_kern_groups_json,
            second_kern_groups_json,
            mut features_json,
            axes_json,
            changed_layer_snapshots,
            changed_glyph_snapshots,
        ) = {
            let ydoc_lock = lock_unpoisoned(&Y_DOC);
            let doc = match ydoc_lock.as_ref() {
                Some(doc) => doc,
                None => {
                    // CW-05: drop Y_DOC lock before fallible result serialization.
                    drop(ydoc_lock);
                    return ydoc_not_initialized_response();
                }
            };

            let _apply_span = PerfSpan::start("apply_yjs_update.decode_apply");
            let mut txn = doc.transact_mut();
            if let Some(prepared) = prepared_core_update.take() {
                if let Err(apply_err) = update_integrity::apply_prepared_update_in_txn(
                    &mut txn,
                    prepared,
                    FONT_CORE_DOCUMENT_ID,
                ) {
                    // CW-05: drop txn + Y_DOC lock before touching BROKEN_DOCUMENTS.
                    drop(txn);
                    drop(ydoc_lock);
                    let error = update_integrity::finish_prepared_apply(
                        FONT_CORE_DOCUMENT_ID,
                        Err(apply_err),
                    )
                    .unwrap_err();
                    return Err(JsValue::from_str(&format!("apply_yjs_update: {}", error)));
                }
            }
            let document_epoch = Y_DOC_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;
            let kerning_range = layout_kerning_range(&txn);

            // A rename can reach the worker after the glyph was deleted (a
            // catch-up snapshot or a later delta already removed it). The Y.Doc
            // is the truth: treat both names as changed glyphs, and the missing
            // snapshots then remove them from the native caches.
            let mut rename_target_error: Option<String> = None;
            let mut renamed_glyph_snapshots: HashMap<String, serde_json::Value> =
                HashMap::with_capacity(glyph_renames.len());
            let mut rename_shard_iter = shard_rename_snapshots.into_iter();
            glyph_renames.retain(|rename| {
                let shard_result = rename_shard_iter.next().unwrap_or(Ok(None));
                if rename_target_error.is_some() {
                    return true;
                }
                let resolved = resolve_shard_or_core(shard_result, || {
                    ydoc_get_glyph_json_from_core_txn(&rename.new_name, &txn)
                });
                match resolved {
                    Ok(Some(glyph_json)) => {
                        renamed_glyph_snapshots.insert(rename.new_name.clone(), glyph_json);
                        return true;
                    }
                    Ok(None) => {}
                    Err(error) => {
                        rename_target_error = Some(error);
                        return true;
                    }
                }
                for name in [&rename.old_name, &rename.new_name] {
                    if !changed_glyphs.contains(name) {
                        changed_glyphs.push(name.clone());
                    }
                }
                false
            });
            if let Some(error) = rename_target_error {
                return Err(JsValue::from_str(&format!("apply_yjs_update: {}", error)));
            }

            let optional_top_level_core_json = |cond: bool, key: &str| {
                if cond {
                    top_level_core_json_or_js(key, &txn)
                } else {
                    Ok(None)
                }
            };
            let masters_json =
                optional_top_level_core_json(refresh_masters || refresh_master_kerning, "masters")?;
            let format_specific_json =
                optional_top_level_core_json(refresh_master_kerning, "format_specific")?;
            let cache_neutral_tabs_fs = if is_purely_cache_neutral {
                read_editor_tabs_format_specific_from_core_txn(&txn)
            } else {
                None
            };
            let first_kern_groups_json =
                optional_top_level_core_json(refresh_kern_groups, "first_kern_groups")?;
            let second_kern_groups_json =
                optional_top_level_core_json(refresh_kern_groups, "second_kern_groups")?;
            let features_json =
                optional_top_level_core_json(refresh_feature_caches, "features")?;
            let axes_json = optional_top_level_core_json(refresh_axes, "axes")?;

            let renamed_glyph_names: HashSet<&str> = glyph_renames
                .iter()
                .flat_map(|rename| [rename.old_name.as_str(), rename.new_name.as_str()])
                .collect();
            let mut changed_layer_snapshots: Vec<(LayerTarget, Option<serde_json::Value>)> =
                Vec::new();
            for (target, shard_result) in shard_layer_snapshots {
                let raw = resolve_shard_or_core(shard_result, || {
                    ydoc_get_layer_json_from_core_txn(&target.glyph_name, &target.layer_id, &txn)
                })
                .map_err(|error| JsValue::from_str(&format!("apply_yjs_update: {}", error)))?;
                let layer_json = match raw {
                    Some(json) => Some(
                        materialize_ydoc_layer_json(&target.layer_id, json).map_err(|error| {
                            JsValue::from_str(&format!(
                                "{}::{}: {}",
                                target.glyph_name, target.layer_id, error
                            ))
                        })?,
                    ),
                    None => None,
                };
                changed_layer_snapshots.push((target, layer_json));
            }
            let changed_glyph_snapshots: Vec<(String, Option<serde_json::Value>)> = {
                let block_layer_target_glyphs: HashSet<&str> = changed_layer_snapshots
                    .iter()
                    .map(|(target, _)| target.glyph_name.as_str())
                    .collect();
                let mut shard_glyph_snapshots = shard_glyph_snapshots;
                changed_glyphs
                    .iter()
                    .filter(|glyph_name| {
                        !renamed_glyph_names.contains(glyph_name.as_str())
                            && (!block_layer_target_glyphs.contains(glyph_name.as_str())
                                || !known_glyph_names.contains(*glyph_name))
                    })
                    .map(|glyph_name| {
                        let shard_result =
                            shard_glyph_snapshots.remove(glyph_name).unwrap_or(Ok(None));
                        resolve_shard_or_core(shard_result, || {
                            ydoc_get_glyph_json_from_core_txn(glyph_name, &txn)
                        })
                        .map(|glyph_json| (glyph_name.clone(), glyph_json))
                    })
                    .collect::<Result<_, String>>()
                    .map_err(|error| JsValue::from_str(&format!("apply_yjs_update: {}", error)))?
            };

            (
                document_epoch,
                kerning_range,
                renamed_glyph_snapshots,
                masters_json,
                format_specific_json,
                cache_neutral_tabs_fs,
                first_kern_groups_json,
                second_kern_groups_json,
                features_json,
                axes_json,
                changed_layer_snapshots,
                changed_glyph_snapshots,
            )
        };
        let layer_target_glyphs: HashSet<&str> = changed_layer_snapshots
            .iter()
            .map(|(target, _)| target.glyph_name.as_str())
            .collect();

        // CW-05: merge layout 2 features / kerning documents strictly AFTER
        // dropping `Y_DOC` so `FEATURES_DOC` and `KERNING_DOCS` are never nested
        // under `Y_DOC`.
        if refresh_feature_caches {
            if let Some(layout_features) =
                layout_features_json().map_err(|error| JsValue::from_str(&error))?
            {
                features_json = Some(layout_features);
            }
        }
        if let Some(ref mut masters) = masters_json {
            if let Some(kerning) = layout_kerning_by_master(kerning_range)
                .map_err(|error| JsValue::from_str(&error))?
            {
                merge_layout_kerning_into_masters(masters, &kerning);
            }
        }

        let mut validated_layer_snapshots: Vec<(LayerTarget, Option<babelfont::Layer>)> =
            changed_layer_snapshots
                .iter()
                .map(|(target, layer_json)| {
                    let parsed = layer_json
                        .as_ref()
                        .map(|json| {
                            validate_layer_json_for_native_cache(
                                &target.glyph_name,
                                &target.layer_id,
                                json,
                            )
                        })
                        .transpose()
                        .map_err(|error| JsValue::from_str(&error))?;
                    Ok((target.clone(), parsed))
                })
                .collect::<Result<_, JsValue>>()?;
        let mut validated_glyph_snapshots: Vec<(String, Option<babelfont::Glyph>)> =
            changed_glyph_snapshots
                .iter()
                .map(|(glyph_name, glyph_json)| {
                    let parsed = glyph_json
                        .as_ref()
                        .map(|json| validate_glyph_json_for_native_cache(glyph_name, json))
                        .transpose()
                        .map_err(|error| JsValue::from_str(&error))?;
                    Ok((glyph_name.clone(), parsed))
                })
                .collect::<Result<_, JsValue>>()?;
        let validated_renamed_snapshots: HashMap<String, babelfont::Glyph> =
            renamed_glyph_snapshots
                .iter()
                .map(|(glyph_name, glyph_json)| {
                    validate_glyph_json_for_native_cache(glyph_name, glyph_json)
                        .map(|parsed| (glyph_name.clone(), parsed))
                        .map_err(|error| JsValue::from_str(&error))
                })
                .collect::<Result<_, JsValue>>()?;
        // Packet-affected snapshots above are the native-cache gate (policy 13).
        // Do not walk/deserialize every active-subset Y.Doc layer here — that
        // cloned the whole editing subset on every outline commit.

        let refresh_kerning_and_extra_top_level =
            |masters_json: Option<serde_json::Value>,
             format_specific_json: Option<serde_json::Value>,
             first_kern_groups_json: Option<serde_json::Value>,
             second_kern_groups_json: Option<serde_json::Value>,
             axes_already_handled: bool,
             top_level_span_name: &'static str|
             -> Result<(), JsValue> {
                if refresh_master_kerning || refresh_kern_groups {
                    let _rebuild_span = PerfSpan::start("apply_yjs_update.kerning_refresh");
                    refresh_kerning_related_caches_from_json(
                        refresh_master_kerning,
                        refresh_kern_groups,
                        masters_json,
                        format_specific_json,
                        first_kern_groups_json,
                        second_kern_groups_json,
                    )?;
                }
                if has_unhandled_top_level_keys(
                    &top_level_keys,
                    refresh_masters,
                    refresh_feature_caches,
                    refresh_master_kerning,
                    refresh_kern_groups,
                    axes_already_handled,
                    false,
                ) {
                    let _patch_span = PerfSpan::start(top_level_span_name);
                    invalidate_top_level_caches()?;
                }
                Ok(())
            };

        // -- 3. Update native font caches -------------------------------------
        if changed_glyphs.is_empty()
            && changed_layer_snapshots.is_empty()
            && glyph_renames.is_empty()
        {
            if refresh_feature_caches {
                let _rebuild_span = PerfSpan::start("apply_yjs_update.feature_refresh");
                refresh_feature_related_caches_from_json(features_json)?;
            }
            if refresh_masters {
                let _rebuild_span = PerfSpan::start("apply_yjs_update.masters_refresh");
                refresh_masters_related_caches_from_json(masters_json.clone())?;
            }
            refresh_kerning_and_extra_top_level(
                masters_json,
                format_specific_json,
                first_kern_groups_json,
                second_kern_groups_json,
                false,
                "apply_yjs_update.top_level_refresh",
            )?;
            if let Some((tabs_val, display_strings_val)) = cache_neutral_tabs_fs {
                patch_editor_tabs_format_specific_in_font_cache(tabs_val, display_strings_val);
            }
            // A packet of keys no compile cache reads (revision stamps,
            // font dependencies) says so explicitly; it is applied above so
            // the worker's copy has no gap. Anything else without metadata
            // is a sender that failed to describe its change.
            if !refresh_feature_caches
                && !refresh_masters
                && !refresh_master_kerning
                && !refresh_kern_groups
                && top_level_keys.is_empty()
                && !cache_neutral
            {
                return Err(JsValue::from_str(
                    "apply_yjs_update: missing cache metadata for non-glyph update",
                ));
            }
        } else {
            // Partial update. Prefer sparse layer patches when JS supplied
            // layerTargets; fall back to whole-glyph snapshots only for changed
            // glyphs that are not represented by a layer target.
            if !glyph_renames.is_empty() {
                let has_non_glyph_order_top_level_edits = has_unhandled_top_level_keys(
                    &top_level_keys,
                    refresh_masters,
                    refresh_feature_caches,
                    refresh_master_kerning,
                    refresh_kern_groups,
                    true,
                    true,
                );
                let kern_masters_json = if refresh_master_kerning && !refresh_masters {
                    masters_json.clone()
                } else {
                    None
                };
                apply_glyph_rename_transaction(RenameTransactionInput {
                    glyph_renames: &glyph_renames,
                    renamed_glyph_snapshots: Some(&validated_renamed_snapshots),
                    changed_glyph_snapshots: &validated_glyph_snapshots,
                    changed_layer_snapshots: &validated_layer_snapshots,
                    masters_json,
                    kern_masters_json,
                    format_specific_json,
                    first_kern_groups_json,
                    second_kern_groups_json,
                    features_json,
                    axes_json,
                    has_non_glyph_order_top_level_edits,
                    refresh_masters,
                    refresh_features: refresh_feature_caches,
                    refresh_master_kerning,
                    refresh_kern_groups,
                    refresh_axes,
                })?;
            } else {
                let _partial_span = PerfSpan::start("apply_yjs_update.partial_update");
                {
                    let has_native_font = lock_unpoisoned(&FONT_CACHE).is_some();
                    if has_native_font {
                        let mut subset_cache_refresh: Option<(String, u64, Vec<String>)> = None;
                        // Component-graph (and other closure-affecting) changes must not
                        // leave an in-place-patched subset that references glyphs outside
                        // the previously closed set. Drop the active subset so the next
                        // primed compile rebuilds from the full font + new closure.
                        // Building the subset drops a station no retained glyph has
                        // a drawing at yet. A station's drawings can arrive after
                        // its station (cloud packets are per document), so a
                        // retained glyph's drawing at a station the subset lacks
                        // needs the subset built again; the rebuilt subset keeps
                        // that station, so this does not repeat.
                        // Probe SUBSET_FONT_CACHE once for station coverage, touched
                        // subset glyphs, and cache presence instead of locking 3 times.
                        let (subset_lacks_layer_station, mut subset_cache_absent) =
                            if refresh_masters || refresh_axes {
                                // Masters/axes updates unconditionally drop SUBSET_FONT_CACHE
                                // below, so skip scanning it or bumping SUBSET_CACHE_EPOCH
                                // before fallible JSON parsing.
                                (false, true)
                            } else {
                                let mut cache = WorkerCompileCache::lock();
                                match cache.subset_font.as_ref() {
                                    None => (false, true),
                                    Some(entry) => {
                                        let subset_key = &entry.subset_key;
                                        let subset_font = &entry.font;
                                        let lacks_station = subset_lacks_any_station(
                                            subset_font,
                                            validated_layer_snapshots.iter().filter_map(
                                                |(target, layer)| {
                                                    layer
                                                        .as_ref()
                                                        .map(|l| (target.glyph_name.as_str(), l))
                                                },
                                            ),
                                            validated_glyph_snapshots
                                                .iter()
                                                .filter_map(|(_, glyph)| glyph.as_ref()),
                                        );
                                        if !invalidate_layout_closure && !lacks_station {
                                            let mut seen_touched: HashSet<&str> = HashSet::new();
                                            let mut touched_subset_glyphs: Vec<String> = Vec::new();
                                            for (target, _) in &changed_layer_snapshots {
                                                if subset_font
                                                    .glyphs
                                                    .get(target.glyph_name.as_str())
                                                    .is_some()
                                                    && seen_touched
                                                        .insert(target.glyph_name.as_str())
                                                {
                                                    touched_subset_glyphs
                                                        .push(target.glyph_name.clone());
                                                }
                                            }
                                            for (glyph_name, _) in &changed_glyph_snapshots {
                                                if subset_font
                                                    .glyphs
                                                    .get(glyph_name.as_str())
                                                    .is_some()
                                                    && seen_touched.insert(glyph_name.as_str())
                                                {
                                                    touched_subset_glyphs.push(glyph_name.clone());
                                                }
                                            }
                                            if !touched_subset_glyphs.is_empty() {
                                                let subset_key_owned = subset_key.clone();
                                                let next_epoch = cache.bump_subset_epoch();
                                                subset_cache_refresh = Some((
                                                    subset_key_owned,
                                                    next_epoch,
                                                    touched_subset_glyphs,
                                                ));
                                            }
                                        }
                                        (lacks_station, false)
                                    }
                                }
                            };
                        if invalidate_layout_closure || subset_lacks_layer_station {
                            clear_active_subset_caches_for_closure_invalidation();
                            subset_cache_absent = true;
                        }

                        // CW-05: deserialize masters/axes once BEFORE locking
                        // FONT_CACHE so fallible JSON parsing never runs under
                        // a held mutex.
                        let parsed_masters = if has_native_font && refresh_masters {
                            parse_optional_cache_json::<Vec<babelfont::Master>>(
                                masters_json.as_ref(),
                                "masters",
                            )?
                        } else {
                            None
                        };
                        let parsed_axes = if has_native_font && refresh_axes {
                            parse_optional_cache_json::<Vec<babelfont::Axis>>(
                                axes_json.as_ref(),
                                "axes",
                            )?
                        } else {
                            None
                        };

                        // CW-05: take CANONICAL_GLYPH_INDEX_CACHE before locking
                        // FONT_CACHE so O(1) indexed patching never nests mutexes.
                        // CM-5: move parsed glyphs/layers by value when no subset
                        // cache refresh will read them afterwards.
                        let move_into_font_cache = subset_cache_refresh.is_none();
                        let mut taken_native_glyph_index =
                            lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE).take();
                        let mut native_glyph_membership_changed = false;
                        let mut native_glyph_added = false;
                        let mut exported_changed = false;
                        let mut components_changed = false;
                        {
                            let mut font_cache_guard = lock_unpoisoned(&FONT_CACHE);
                            if let Some(ref mut font_cache_arc) = *font_cache_guard {
                                let font_cache = Arc::make_mut(font_cache_arc);
                                if let Some(masters) = parsed_masters {
                                    font_cache.masters = masters;
                                }
                                if let Some(axes) = parsed_axes {
                                    font_cache.axes = axes;
                                }
                                for (glyph_name, parsed_glyph) in &mut validated_glyph_snapshots {
                                    // Existing glyphs keep the sparse layer patch below.
                                    // Glyphs absent from the cache must be inserted whole,
                                    // even when this packet also carries layer targets.
                                    if layer_target_glyphs.contains(glyph_name.as_str())
                                        && known_glyph_names.contains(glyph_name)
                                    {
                                        continue;
                                    }
                                    let is_added = parsed_glyph.is_some()
                                        && !known_glyph_names.contains(glyph_name);
                                    let removed_or_added = parsed_glyph.is_none() || is_added;
                                    if let Some(ref incoming) = parsed_glyph {
                                        let existing_opt = taken_native_glyph_index
                                            .as_ref()
                                            .and_then(|idx| idx.get(glyph_name.as_str()).copied())
                                            .and_then(|i| font_cache.glyphs.0.get(i))
                                            .filter(|g| g.name.as_str() == glyph_name.as_str())
                                            .or_else(|| font_cache.glyphs.get(glyph_name.as_str()));
                                        if let Some(existing) = existing_opt {
                                            if existing.exported != incoming.exported {
                                                exported_changed = true;
                                            }
                                            if !components_changed
                                                && collect_component_refs(existing)
                                                    != collect_component_refs(incoming)
                                            {
                                                components_changed = true;
                                            }
                                        }
                                    }
                                    let next_glyph = if move_into_font_cache {
                                        parsed_glyph.take()
                                    } else {
                                        parsed_glyph.clone()
                                    };
                                    if replace_parsed_glyph_in_font_cache_indexed(
                                        font_cache,
                                        glyph_name,
                                        next_glyph,
                                        taken_native_glyph_index.as_ref(),
                                    ) && removed_or_added
                                    {
                                        native_glyph_membership_changed = true;
                                        if is_added {
                                            native_glyph_added = true;
                                        }
                                    }
                                }
                                for (target, parsed_layer) in &mut validated_layer_snapshots {
                                    if !components_changed {
                                        let existing_glyph = taken_native_glyph_index
                                            .as_ref()
                                            .and_then(|idx| {
                                                idx.get(target.glyph_name.as_str()).copied()
                                            })
                                            .and_then(|i| font_cache.glyphs.0.get(i))
                                            .filter(|g| {
                                                g.name.as_str() == target.glyph_name.as_str()
                                            })
                                            .or_else(|| {
                                                font_cache.glyphs.get(target.glyph_name.as_str())
                                            });
                                        let old_refs: Vec<&str> = existing_glyph
                                            .and_then(|g| {
                                                g.layers.iter().find(|l| {
                                                    l.id.as_deref()
                                                        == Some(target.layer_id.as_str())
                                                })
                                            })
                                            .map(|l| layer_component_refs(l).collect())
                                            .unwrap_or_default();
                                        let new_refs: Vec<&str> = parsed_layer
                                            .as_ref()
                                            .map(|l| layer_component_refs(l).collect())
                                            .unwrap_or_default();
                                        if old_refs != new_refs {
                                            components_changed = true;
                                        }
                                    }
                                    let next_layer = if move_into_font_cache {
                                        parsed_layer.take()
                                    } else {
                                        parsed_layer.clone()
                                    };
                                    replace_parsed_layer_in_font_cache_indexed(
                                        font_cache,
                                        &target.glyph_name,
                                        &target.layer_id,
                                        next_layer,
                                        taken_native_glyph_index.as_ref(),
                                    );
                                }
                                if native_glyph_membership_changed {
                                    taken_native_glyph_index =
                                        Some(rebuild_glyph_index_map(&font_cache.glyphs));
                                }
                            }
                        }
                        *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = taken_native_glyph_index;

                        // CW-260 / CW-265: If any patched glyph toggled `exported`, changed
                        // component references, added/hydrated a new glyph, or changed membership
                        // of a glyph in the active subset, invalidate active subset/closure
                        // caches instead of patching `SUBSET_FONT_CACHE` / `FILTERED_FONT_CACHE`.
                        if exported_changed
                            || components_changed
                            || native_glyph_added
                            || (native_glyph_membership_changed && subset_cache_refresh.is_some())
                        {
                            subset_cache_refresh = None;
                            clear_active_subset_caches_for_closure_invalidation();
                            subset_cache_absent = true;
                        }

                        // Feature parsing resolves glyph names through the native font
                        // cache. Apply and validate rename records before rebuilding it.
                        if refresh_feature_caches {
                            let _rebuild_span = PerfSpan::start("apply_yjs_update.feature_refresh");
                            refresh_feature_related_caches_from_json(features_json)?;
                        }

                        let has_glyph_or_layer_updates = !changed_layer_snapshots.is_empty()
                            || !changed_glyph_snapshots.is_empty();
                        let filtered_cache_directly_touched = subset_cache_refresh.is_none()
                            && has_glyph_or_layer_updates
                            && (subset_cache_absent
                                || WorkerCompileCache::lock().filtered_font.as_ref().is_some_and(
                                    |entry| {
                                        changed_layer_snapshots.iter().any(|(target, _)| {
                                            entry
                                                .font
                                                .glyphs
                                                .get(target.glyph_name.as_str())
                                                .is_some()
                                        }) || changed_glyph_snapshots.iter().any(|(name, _)| {
                                            entry.font.glyphs.get(name.as_str()).is_some()
                                        })
                                    },
                                ));
                        let filtered_cache_source_changed = refresh_masters
                            || refresh_axes
                            || subset_cache_refresh.is_some()
                            || filtered_cache_directly_touched
                            || invalidate_layout_closure;

                        if refresh_masters || refresh_axes {
                            // CW-265: Drop both `SUBSET_FONT_CACHE` and `SUBSET_HEADER_CACHE`
                            // rather than injecting unpruned full-font masters/kerning or stale axes.
                            clear_subset_and_header_caches();
                        } else if let Some((subset_key, subset_epoch, subset_glyphs)) =
                            subset_cache_refresh.as_ref()
                        {
                            let subset_glyph_set: HashSet<&str> =
                                subset_glyphs.iter().map(String::as_str).collect();
                            let validated_glyph_by_name: HashMap<&str, &Option<babelfont::Glyph>> =
                                validated_glyph_snapshots
                                    .iter()
                                    .map(|(name, glyph)| (name.as_str(), glyph))
                                    .collect();
                            if let Some(ref mut entry) = WorkerCompileCache::lock().subset_font {
                                if &entry.subset_key == subset_key {
                                    let subset_font_mut = Arc::make_mut(&mut entry.font);
                                    let subset_index =
                                        (validated_layer_snapshots.len() + subset_glyphs.len() > 1)
                                            .then(|| rebuild_glyph_index_map(&subset_font_mut.glyphs));
                                    for (target, parsed_layer) in &validated_layer_snapshots {
                                        if !subset_glyph_set.contains(target.glyph_name.as_str()) {
                                            continue;
                                        }
                                        replace_parsed_layer_in_font_cache_indexed(
                                            subset_font_mut,
                                            &target.glyph_name,
                                            &target.layer_id,
                                            parsed_layer.clone(),
                                            subset_index.as_ref(),
                                        );
                                    }
                                    for glyph_name in subset_glyphs {
                                        if layer_target_glyphs.contains(glyph_name.as_str())
                                            && known_glyph_names.contains(glyph_name)
                                        {
                                            continue;
                                        }
                                        let Some(parsed_glyph) =
                                            validated_glyph_by_name.get(glyph_name.as_str())
                                        else {
                                            continue;
                                        };
                                        replace_parsed_glyph_in_font_cache_indexed(
                                            subset_font_mut,
                                            glyph_name,
                                            (*parsed_glyph).clone(),
                                            subset_index.as_ref(),
                                        );
                                    }

                                    entry.subset_epoch = *subset_epoch;
                                }
                            }
                        }

                        if filtered_cache_source_changed {
                            // Committed Yjs edits invalidate the cached compiled TTF so a
                            // subsequent live preview on another glyph or kerning pair cannot
                            // splice into pre-commit outlines. Authoritative post-commit
                            // compiles always run full fontc and repopulate this cache.
                            invalidate_last_compiled_ttf();
                        }

                        if filtered_cache_source_changed && !invalidate_layout_closure {
                            let patched =
                                if !refresh_feature_caches && !refresh_masters && !refresh_axes {
                                    if let Some((subset_key, _, subset_glyphs)) =
                                        subset_cache_refresh.as_ref()
                                    {
                                        patch_filtered_font_cache_for_visual_commit_for_subset(
                                            subset_key,
                                            Some(subset_glyphs),
                                            &changed_layer_snapshots,
                                            Some(&validated_layer_snapshots),
                                            &changed_glyph_snapshots,
                                            &layer_target_glyphs,
                                        )
                                        .unwrap_or(false)
                                    } else {
                                        false
                                    }
                                } else {
                                    false
                                };
                            if !patched {
                                WorkerCompileCache::lock().filtered_font = None;
                                FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
                            }
                        }

                        // Also clear outline cache for affected glyphs.
                        // Axis map/min/max or master-location changes relocate every
                        // interpolation, so drop the whole outline cache rather than
                        // per-glyph entries.
                        if refresh_axes || refresh_masters {
                            glyph_outlines::clear_outline_cache();
                        } else {
                            glyph_outlines::clear_outline_cache_for_glyphs(
                                changed_glyphs
                                    .iter()
                                    .map(String::as_str)
                                    .chain(layer_target_glyphs.iter().copied()),
                            );
                        }
                    } else {
                        // No native cache yet — invalidate caches so the next
                        // `get_or_rebuild_font_cache()` streams the full font
                        // directly via `stream_native_font_from_ydoc_set()`.
                        *lock_unpoisoned(&CANONICAL_GLYPH_INDEX_CACHE) = None;
                        *lock_unpoisoned(&FONT_CACHE) = None;
                        clear_derived_font_caches(true);
                        FONT_CACHE_EPOCH.fetch_add(1, Ordering::Relaxed);
                        FONT_CACHE_BUILT_AT_EPOCH.store(0, Ordering::Relaxed);
                        FILTER_EPOCH.fetch_add(1, Ordering::Relaxed);
                        /* subset_font_built_at_epoch cleared with subset_font */
                    }
                }

                // Layer/glyph packets can also carry kerning-group, kerning-value,
                // or top-level font edits (upm, names, instances, glyphOrder, etc.).
                refresh_kerning_and_extra_top_level(
                    masters_json,
                    format_specific_json,
                    first_kern_groups_json,
                    second_kern_groups_json,
                    true,
                    "apply_yjs_update.partial_top_level_refresh",
                )?;
            }
        }

        rotate_debug_font_caches_for_document_epoch(document_epoch);

        // -- 5. Return changed-glyph list for JS subset-cache replay ------------
        let (subset_cache_epoch, layout_closure_cleared) = {
            let cache = WorkerCompileCache::lock();
            (
                cache.subset_font.as_ref().map(|e| e.subset_epoch),
                cache.layout_closure.last_key.is_none(),
            )
        };
        let result = serde_json::json!({
            "changedGlyphs": changed_glyphs,
            "changedLayerIds": layer_targets
                .iter()
                .map(|target| target.layer_id.clone())
                .collect::<Vec<String>>(),
            "workerCacheStatus": {
                "coherent": true,
                "documentEpoch": document_epoch,
                "fontCacheEpoch": FONT_CACHE_EPOCH.load(Ordering::Relaxed),
                "filterEpoch": FILTER_EPOCH.load(Ordering::Relaxed),
                "subsetCacheEpoch": subset_cache_epoch,
                "layoutClosureCleared": layout_closure_cleared,
                "cacheNeutral": is_purely_cache_neutral
            }
        });
        serde_json::to_string(&result).map_err(|e| {
            JsValue::from_str(&format!(
                "apply_yjs_update: result serialisation failed: {}",
                e
            ))
        })
    })();

    finalize_apply_yjs_update(result, |error| {
        error.as_string().unwrap_or_else(|| format!("{error:?}"))
    })
}
