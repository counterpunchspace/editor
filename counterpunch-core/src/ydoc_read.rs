//! Canonical `yrs::Doc` → Babelfont JSON read codec.
//!
//! Replaces the duplicated JS readers (`fromYType`, `fromYDrawing`, `fromYGlyphMap`,
//! `yDocToJson`, `readLiveIndexedPairIds`) in `webapp/js/change-bridge-ydoc.ts`
//! with a single Rust implementation operating directly on `yrs::MapRef` / `yrs::Doc`.

use crate::drawing_geometry::{
    DRAWING_GEOMETRY_TOPOLOGY_KEY, DRAWING_NODE_POSITIONS_KEY, DRAWING_SHAPE_DATA_KEY,
};
use crate::ydoc_write::{read_drawing_geometry, DRAWING_FORMAT_SPECIFIC_KEY};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::HashSet;
use yrs::types::Value;
use yrs::{Any, Array, Map, ReadTxn};

const MEMBERSHIP_DICT_KEYS: [&str; 5] = [
    "first_kern_groups",
    "second_kern_groups",
    "first_kern_groups_rtl",
    "second_kern_groups_rtl",
    "codepointIndex",
];

/// Error kind distinguishing `MissingDrawingError`, `DrawingGeometryIntegrityError`, and `TypeError`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum YDocReadError {
    MissingDrawing(String),
    GeometryIntegrity(String),
    Type(String),
}

impl YDocReadError {
    pub fn prefixed(&self) -> String {
        match self {
            YDocReadError::MissingDrawing(msg) => format!("MISSING_DRAWING:{msg}"),
            YDocReadError::GeometryIntegrity(msg) => format!("INTEGRITY:{msg}"),
            YDocReadError::Type(msg) => format!("TYPE:{msg}"),
        }
    }
}

fn any_to_json(any: &Any) -> JsonValue {
    match any {
        Any::Null | Any::Undefined => JsonValue::Null,
        Any::Bool(b) => JsonValue::Bool(*b),
        Any::Number(n) => {
            if n.is_finite()
                && n.fract() == 0.0
                && *n >= (i64::MIN as f64)
                && *n <= (i64::MAX as f64)
            {
                JsonValue::Number((*n as i64).into())
            } else {
                serde_json::Number::from_f64(*n)
                    .map(JsonValue::Number)
                    .unwrap_or(JsonValue::Null)
            }
        }
        Any::BigInt(i) => JsonValue::Number((*i).into()),
        Any::String(s) => JsonValue::String(s.to_string()),
        Any::Array(arr) => JsonValue::Array(arr.iter().map(any_to_json).collect()),
        Any::Map(map) => {
            let mut out = JsonMap::new();
            for (k, v) in map.iter() {
                out.insert(k.clone(), any_to_json(v));
            }
            JsonValue::Object(out)
        }
        Any::Buffer(buf) => JsonValue::Array(buf.iter().map(|&b| JsonValue::from(b)).collect()),
    }
}

pub fn membership_map_to_array<T: ReadTxn>(txn: &T, map: &yrs::MapRef, numeric: bool) -> JsonValue {
    if numeric {
        let mut nums: Vec<f64> = map
            .keys(txn)
            .filter_map(|k| k.parse::<f64>().ok().filter(|v| v.is_finite()))
            .collect();
        nums.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        JsonValue::Array(
            nums.into_iter()
                .map(|n| {
                    if n.fract() == 0.0 && n >= (i64::MIN as f64) && n <= (i64::MAX as f64) {
                        JsonValue::Number((n as i64).into())
                    } else {
                        serde_json::Number::from_f64(n)
                            .map(JsonValue::Number)
                            .unwrap_or(JsonValue::Null)
                    }
                })
                .collect(),
        )
    } else {
        let mut keys: Vec<String> = map.keys(txn).map(str::to_string).collect();
        keys.sort();
        JsonValue::Array(keys.into_iter().map(JsonValue::String).collect())
    }
}

fn kern_groups_from_y<T: ReadTxn>(txn: &T, value: Value) -> JsonValue {
    let mut result = JsonMap::new();
    let Value::YMap(groups_map) = value else {
        if let Value::Any(Any::Map(plain)) = value {
            for (group, names) in plain.iter() {
                let list = match names {
                    Any::Array(arr) => arr
                        .iter()
                        .map(|v| match v {
                            Any::String(s) => JsonValue::String(s.to_string()),
                            other => JsonValue::String(any_to_json(other).to_string()),
                        })
                        .collect(),
                    _ => Vec::new(),
                };
                result.insert(group.clone(), JsonValue::Array(list));
            }
        }
        return JsonValue::Object(result);
    };
    for (group, group_val) in groups_map.iter(txn) {
        match group_val {
            Value::YMap(m) => {
                result.insert(group.to_string(), membership_map_to_array(txn, &m, false));
            }
            Value::YArray(a) => {
                let items: Vec<JsonValue> = a
                    .iter(txn)
                    .map(|v| match v {
                        Value::Any(Any::String(s)) => JsonValue::String(s.to_string()),
                        Value::Any(other) => JsonValue::String(any_to_json(&other).to_string()),
                        _ => JsonValue::String(String::new()),
                    })
                    .collect();
                result.insert(group.to_string(), JsonValue::Array(items));
            }
            _ => {}
        }
    }
    JsonValue::Object(result)
}

fn indexed_keys(array_key: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match array_key {
        "anchors" => Some(("anchorsById", "anchorOrder", "anchor")),
        "guides" => Some(("guidesById", "guideOrder", "guide")),
        "features" => Some(("featuresById", "featureOrder", "feature")),
        "shapes" => Some(("shapesById", "shapeOrder", "shape")),
        "nodes" => Some(("nodesById", "nodeOrder", "node")),
        _ => None,
    }
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct SkippedPairTrace {
    pub glyphs: Vec<String>,
    pub order: String,
    pub deleted: Vec<String>,
    pub repeated: Vec<String>,
}

/// Read the live, deduplicated IDs of a keyed pair (`*ById` + `*Order`).
pub fn read_keyed_pair_ids<T: ReadTxn>(
    txn: &T,
    by_id: &yrs::MapRef,
    order: &yrs::ArrayRef,
    array_key: &str,
) -> Result<(Vec<String>, Vec<String>, Vec<String>), YDocReadError> {
    let (by_id_key, order_key, entry_name) = indexed_keys(array_key).ok_or_else(|| {
        YDocReadError::MissingDrawing(format!("Unknown indexed collection {array_key}"))
    })?;
    let mut ids = Vec::new();
    let mut deleted = Vec::new();
    let mut repeated = Vec::new();
    let mut listed = HashSet::new();
    for val in order.iter(txn) {
        let Value::Any(Any::String(id)) = val else {
            return Err(YDocReadError::MissingDrawing(format!(
                "The {array_key} are damaged in the document: {order_key} holds a value that is not an id."
            )));
        };
        let id_str = id.to_string();
        if !listed.insert(id_str.clone()) {
            repeated.push(id_str);
            continue;
        }
        if by_id.get(txn, &id_str).is_none() {
            deleted.push(id_str);
            continue;
        }
        ids.push(id_str);
    }
    for key in by_id.keys(txn) {
        if !listed.contains(key) {
            return Err(YDocReadError::MissingDrawing(format!(
                "Indexed-map integrity error: {by_id_key} holds {entry_name} id {key}, which {order_key} does not list."
            )));
        }
    }
    Ok((ids, deleted, repeated))
}

fn get_ordered_map_entries<T: ReadTxn>(
    txn: &T,
    map: &yrs::MapRef,
    order_val: Option<Value>,
) -> Vec<(String, Value)> {
    let mut entries = Vec::new();
    let mut included = HashSet::new();
    if let Some(Value::YArray(order)) = order_val {
        for val in order.iter(txn) {
            let id = match val {
                Value::Any(Any::String(s)) => s.to_string(),
                Value::Any(other) => any_to_json(&other).to_string(),
                _ => continue,
            };
            if !included.insert(id.clone()) {
                continue;
            }
            if let Some(entry) = map.get(txn, &id) {
                entries.push((id, entry));
            }
        }
    }
    for (id, entry) in map.iter(txn) {
        if included.insert(id.to_string()) {
            entries.push((id.to_string(), entry));
        }
    }
    entries
}

/// Convert a drawing `Y.Map` back into flat Babelfont drawing JSON.
pub fn from_ydrawing_map<T: ReadTxn>(
    txn: &T,
    drawing_map: &yrs::MapRef,
    glyph_name: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    let mut obj = JsonMap::new();
    for (k, v) in drawing_map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        if matches!(
            k,
            "anchorsById"
                | "anchorOrder"
                | "guidesById"
                | "guideOrder"
                | "shapes"
                | "anchors"
                | "guides"
                | DRAWING_GEOMETRY_TOPOLOGY_KEY
                | DRAWING_NODE_POSITIONS_KEY
                | DRAWING_SHAPE_DATA_KEY
        ) {
            continue;
        }
        if k == DRAWING_FORMAT_SPECIFIC_KEY {
            if let Value::YMap(ref fs_map) = v {
                if fs_map.len(txn) == 0 {
                    continue;
                }
            }
        }
        obj.insert(k.to_string(), from_yval(txn, v, Some(k), traces)?);
    }

    // Shapes: normalized geometry takes precedence; never fall back on integrity error.
    let shapes = if drawing_map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
        read_drawing_geometry(txn, drawing_map)
            .map_err(|err| {
                if err.is_integrity() {
                    YDocReadError::GeometryIntegrity(err.message().to_string())
                } else {
                    YDocReadError::Type(err.message().to_string())
                }
            })?
            .unwrap_or_default()
    } else if let Some(Value::YArray(shapes_arr)) = drawing_map.get(txn, "shapes") {
        let mut out = Vec::new();
        for item in shapes_arr.iter(txn) {
            out.push(from_yval(txn, item, None, traces)?);
        }
        out
    } else {
        Vec::new()
    };
    obj.insert("shapes".to_string(), JsonValue::Array(shapes));

    // Anchors: indexed pair or legacy flat list
    match (
        drawing_map.get(txn, "anchorsById"),
        drawing_map.get(txn, "anchorOrder"),
    ) {
        (Some(Value::YMap(by_id)), Some(Value::YArray(order))) => {
            let (ids, deleted, repeated) = read_keyed_pair_ids(txn, &by_id, &order, "anchors")?;
            if !deleted.is_empty() || !repeated.is_empty() {
                traces.push(SkippedPairTrace {
                    glyphs: glyph_name.map(|g| vec![g.to_string()]).unwrap_or_default(),
                    order: "anchorOrder".to_string(),
                    deleted,
                    repeated,
                });
            }
            let mut anchors = Vec::with_capacity(ids.len());
            for anchor_id in ids {
                let Some(val) = by_id.get(txn, &anchor_id) else {
                    return Err(YDocReadError::MissingDrawing(format!(
                        "Indexed-map integrity error: anchorOrder references missing anchor id {anchor_id}."
                    )));
                };
                let anchor_json = from_yval(txn, val, None, traces)?;
                let valid_id = anchor_json
                    .as_object()
                    .and_then(|m| m.get("id"))
                    .and_then(JsonValue::as_str);
                if valid_id != Some(anchor_id.as_str()) {
                    let actual = match valid_id {
                        Some(s) if !s.is_empty() => format!("the id “{s}”"),
                        _ => "no id".to_string(),
                    };
                    return Err(YDocReadError::MissingDrawing(format!(
                        "Anchor “{anchor_id}” has {actual} in the document."
                    )));
                }
                anchors.push(anchor_json);
            }
            obj.insert("anchors".to_string(), JsonValue::Array(anchors));
        }
        (None, None) => {
            if let Some(flat) = drawing_map.get(txn, "anchors") {
                match flat {
                    Value::YArray(arr) => {
                        let mut out = Vec::new();
                        for item in arr.iter(txn) {
                            out.push(from_yval(txn, item, None, traces)?);
                        }
                        obj.insert("anchors".to_string(), JsonValue::Array(out));
                    }
                    Value::Any(Any::Array(arr)) => {
                        obj.insert(
                            "anchors".to_string(),
                            JsonValue::Array(arr.iter().map(any_to_json).collect()),
                        );
                    }
                    _ => {
                        return Err(YDocReadError::MissingDrawing(
                            "The anchors are damaged in the document: the flat anchors entry is not a list.".to_string(),
                        ));
                    }
                }
            }
        }
        (Some(Value::YMap(_)), _) => {
            return Err(YDocReadError::MissingDrawing(
                "The anchors are damaged in the document: anchorOrder is missing or not a list."
                    .to_string(),
            ));
        }
        _ => {
            return Err(YDocReadError::MissingDrawing(
                "The anchors are damaged in the document: anchorsById is missing or not a map."
                    .to_string(),
            ));
        }
    }

    // Guides: indexed pair or legacy flat list
    match (
        drawing_map.get(txn, "guidesById"),
        drawing_map.get(txn, "guideOrder"),
    ) {
        (Some(Value::YMap(by_id)), Some(Value::YArray(order))) => {
            let (ids, deleted, repeated) = read_keyed_pair_ids(txn, &by_id, &order, "guides")?;
            if !deleted.is_empty() || !repeated.is_empty() {
                traces.push(SkippedPairTrace {
                    glyphs: glyph_name.map(|g| vec![g.to_string()]).unwrap_or_default(),
                    order: "guideOrder".to_string(),
                    deleted,
                    repeated,
                });
            }
            let mut guides = Vec::with_capacity(ids.len());
            for guide_id in ids {
                let Some(val) = by_id.get(txn, &guide_id) else {
                    return Err(YDocReadError::MissingDrawing(format!(
                        "Indexed-map integrity error: guideOrder references missing guide id {guide_id}."
                    )));
                };
                guides.push(from_yval(txn, val, None, traces)?);
            }
            obj.insert("guides".to_string(), JsonValue::Array(guides));
        }
        (None, None) => {
            if let Some(flat) = drawing_map.get(txn, "guides") {
                match flat {
                    Value::YArray(arr) => {
                        let mut out = Vec::new();
                        for item in arr.iter(txn) {
                            out.push(from_yval(txn, item, None, traces)?);
                        }
                        obj.insert("guides".to_string(), JsonValue::Array(out));
                    }
                    Value::Any(Any::Array(arr)) => {
                        obj.insert(
                            "guides".to_string(),
                            JsonValue::Array(arr.iter().map(any_to_json).collect()),
                        );
                    }
                    _ => {
                        return Err(YDocReadError::MissingDrawing(
                            "The guides are damaged in the document: the flat guides entry is not a list.".to_string(),
                        ));
                    }
                }
            }
        }
        (Some(Value::YMap(_)), _) => {
            return Err(YDocReadError::MissingDrawing(
                "The guides are damaged in the document: guideOrder is missing or not a list."
                    .to_string(),
            ));
        }
        _ => {
            return Err(YDocReadError::MissingDrawing(
                "The guides are damaged in the document: guidesById is missing or not a map."
                    .to_string(),
            ));
        }
    }

    if !obj.contains_key("master") {
        obj.insert(
            "master".to_string(),
            serde_json::json!({ "type": "FreeFloating" }),
        );
    }

    Ok(JsonValue::Object(obj))
}

/// Convert a glyph `Y.Map` back into flat Babelfont glyph JSON.
pub fn from_yglyph_map<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    let mut obj = JsonMap::new();
    let glyph_name = match glyph_map.get(txn, "name") {
        Some(Value::Any(Any::String(s))) => Some(s.to_string()),
        _ => None,
    };
    for (k, v) in glyph_map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        if k == "layers" || k == "layerOrder" {
            continue;
        }
        if k == "codepoints" {
            if let Value::YMap(cp_map) = v {
                obj.insert(k.to_string(), membership_map_to_array(txn, &cp_map, true));
                continue;
            }
        }
        obj.insert(k.to_string(), from_yval(txn, v, Some(k), traces)?);
    }
    if let Some(Value::YMap(drawings_map)) = glyph_map.get(txn, "layers") {
        let mut drawings = Vec::new();
        for (drawing_id, drawing_val) in
            get_ordered_map_entries(txn, &drawings_map, glyph_map.get(txn, "layerOrder"))
        {
            let Value::YMap(drawing_map) = drawing_val else {
                return Err(YDocReadError::MissingDrawing(format!(
                    "Drawing “{drawing_id}” is not a map in the document."
                )));
            };
            let drawing_json =
                from_ydrawing_map(txn, &drawing_map, glyph_name.as_deref(), traces)?;
            let stored_id = drawing_json
                .as_object()
                .and_then(|m| m.get("id"))
                .and_then(JsonValue::as_str);
            if stored_id != Some(drawing_id.as_str()) {
                let actual = match stored_id {
                    Some(s) if !s.is_empty() => format!("the id “{s}”"),
                    _ => "no id".to_string(),
                };
                return Err(YDocReadError::MissingDrawing(format!(
                    "Drawing “{drawing_id}” has {actual} in the document."
                )));
            }
            drawings.push(drawing_json);
        }
        obj.insert("layers".to_string(), JsonValue::Array(drawings));
    }
    Ok(JsonValue::Object(obj))
}

/// Convert any `yrs::MapRef` to Babelfont JSON (`fromYType` semantics).
pub fn from_ymap<T: ReadTxn>(
    txn: &T,
    map: &yrs::MapRef,
    parent_sub: Option<&str>,
    is_drawing: bool,
    glyph_name: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    if matches!(map.get(txn, "layers"), Some(Value::YMap(_))) {
        return from_yglyph_map(txn, map, traces);
    }
    if let Some(sub) = parent_sub {
        if MEMBERSHIP_DICT_KEYS.contains(&sub) {
            return Ok(kern_groups_from_y(txn, Value::YMap(map.clone())));
        }
    }
    if is_drawing
        || map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
        || matches!(map.get(txn, "anchorsById"), Some(Value::YMap(_)))
        || matches!(map.get(txn, "guidesById"), Some(Value::YMap(_)))
    {
        return from_ydrawing_map(txn, map, glyph_name, traces);
    }
    let mut obj = JsonMap::new();
    for (k, v) in map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        if k == "featuresById" || k == "featureOrder" {
            continue;
        }
        if MEMBERSHIP_DICT_KEYS.contains(&k) {
            obj.insert(k.to_string(), kern_groups_from_y(txn, v));
            continue;
        }
        obj.insert(k.to_string(), from_yval(txn, v, Some(k), traces)?);
    }
    if let Some(Value::YMap(by_id)) = map.get(txn, "featuresById") {
        let Some(Value::YArray(order)) = map.get(txn, "featureOrder") else {
            return Err(YDocReadError::MissingDrawing(
                "The features are damaged in the document: featureOrder is missing or not a list."
                    .to_string(),
            ));
        };
        let (ids, deleted, repeated) = read_keyed_pair_ids(txn, &by_id, &order, "features")?;
        if !deleted.is_empty() || !repeated.is_empty() {
            traces.push(SkippedPairTrace {
                glyphs: Vec::new(),
                order: "featureOrder".to_string(),
                deleted,
                repeated,
            });
        }
        let mut features = Vec::with_capacity(ids.len());
        for id in ids {
            let Some(Value::YMap(entry)) = by_id.get(txn, &id) else {
                return Err(YDocReadError::MissingDrawing(format!(
                    "The features are damaged in the document: feature {id} is not a map."
                )));
            };
            let Some(tag_val) = entry.get(txn, "tag") else {
                return Err(YDocReadError::MissingDrawing(format!(
                    "The features are damaged in the document: feature {id} has no tag."
                )));
            };
            let Some(code_val) = entry.get(txn, "code") else {
                return Err(YDocReadError::MissingDrawing(format!(
                    "The features are damaged in the document: feature {id} has no code."
                )));
            };
            features.push(JsonValue::Array(vec![
                from_yval(txn, tag_val, Some("tag"), traces)?,
                from_yval(txn, code_val, Some("code"), traces)?,
            ]));
        }
        obj.insert("features".to_string(), JsonValue::Array(features));
    }
    Ok(JsonValue::Object(obj))
}

/// Convert any `yrs::types::Value` to Babelfont JSON (`fromYType` semantics).
pub fn from_yval<T: ReadTxn>(
    txn: &T,
    value: Value,
    parent_sub: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    match value {
        Value::YText(_) => Err(YDocReadError::Type(
            "Y.Text values are not supported in the font Y.Doc.".to_string(),
        )),
        Value::YMap(m) => from_ymap(txn, &m, parent_sub, false, None, traces),
        Value::YArray(a) => {
            let mut out = Vec::new();
            for item in a.iter(txn) {
                out.push(from_yval(txn, item, None, traces)?);
            }
            Ok(JsonValue::Array(out))
        }
        Value::Any(any) => Ok(any_to_json(&any)),
        _ => Ok(JsonValue::Null),
    }
}

/// Extract the full Babelfont Font JSON from a `font` root `Y.Map` (`yDocToJson`).
pub fn ydoc_font_map_to_json<T: ReadTxn>(
    txn: &T,
    font_map: &yrs::MapRef,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    let mut result = JsonMap::new();
    for (k, v) in font_map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        if k == "glyphOrder" {
            continue;
        }
        if k == "glyphs" {
            if let Value::YMap(glyphs_map) = v {
                let mut glyphs = Vec::new();
                for (glyph_name, glyph_val) in
                    get_ordered_map_entries(txn, &glyphs_map, font_map.get(txn, "glyphOrder"))
                {
                    let Value::YMap(glyph_map) = glyph_val else {
                        continue;
                    };
                    let mut glyph_json = from_yglyph_map(txn, &glyph_map, traces)?;
                    if let Some(obj) = glyph_json.as_object_mut() {
                        let has_name = obj
                            .get("name")
                            .and_then(JsonValue::as_str)
                            .is_some_and(|s| !s.is_empty());
                        if !has_name {
                            obj.insert("name".to_string(), JsonValue::String(glyph_name));
                        }
                    }
                    glyphs.push(glyph_json);
                }
                result.insert("glyphs".to_string(), JsonValue::Array(glyphs));
                continue;
            }
        }
        if MEMBERSHIP_DICT_KEYS.contains(&k) {
            result.insert(k.to_string(), kern_groups_from_y(txn, v));
            continue;
        }
        result.insert(k.to_string(), from_yval(txn, v, Some(k), traces)?);
    }
    Ok(JsonValue::Object(result))
}
