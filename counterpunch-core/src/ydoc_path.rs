//! Canonical `yrs::Doc` path navigation, indexed-collection sync, and in-place
//! drawing delta / map replacement helpers.
//!
//! Replaces the JS-side traversal & diffing logic in `change-bridge-ydoc.ts` so
//! `getYPath`, `stabilizeIndexedMapPath`, `applyIndexedMapArray`,
//! `replaceYMapContents`, `writeDrawingFormatSpecific`,
//! `mergeDrawingDeltaIntoYMap`, `applyDrawingDelta`, `setYPath`, and
//! `deleteYPath` execute in a single Rust WASM call directly on `yrs::Doc`.

use crate::drawing_geometry::{
    DRAWING_GEOMETRY_TOPOLOGY_KEY, DRAWING_NODE_POSITIONS_KEY, DRAWING_SHAPE_DATA_KEY,
};
use crate::handles::generate_stable_id;
use crate::ydoc::{sync_features_into_ymap, yval_to_json};
use crate::ydoc_read::{from_yval, read_keyed_pair_ids, SkippedPairTrace, YDocReadError};
use crate::ydoc_write::{
    array_edits, diff_json_array, fill_json_array, json_values_equal, read_drawing_geometry,
    replace_json_map_entry, set_json_map_entry, with_canonical_component_transforms,
    write_drawing_geometry, write_kern_groups_map, write_membership_map, ArrayEdit,
    ATOMIC_TUPLE_ARRAY_KEYS, DRAWING_FORMAT_SPECIFIC_KEY,
};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::HashSet;
use yrs::{Any, Array, ArrayPrelim, Map, MapPrelim, ReadTxn, Value as YValue};

pub const YMAP_INFRASTRUCTURE_KEYS: &[&str] = &[
    "kind",
    "anchorsById",
    "anchorOrder",
    "guidesById",
    "guideOrder",
    "featuresById",
    "featureOrder",
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    DRAWING_NODE_POSITIONS_KEY,
    DRAWING_SHAPE_DATA_KEY,
];

pub const RESTING_DRAWING_IDENTITY_KEYS: &[&str] = &["id", "width", "master"];

pub const RESTING_DRAWING_RUNTIME_KEYS: &[&str] = &[
    "_cachedBounds",
    "_cachedSvgPath",
    "_dirty",
    "geometryError",
];

pub const MEMBERSHIP_ARRAY_KEYS: &[&str] = &["codepoints"];

pub const MEMBERSHIP_DICT_KEYS: &[&str] = &[
    "first_kern_groups",
    "second_kern_groups",
    "first_kern_groups_rtl",
    "second_kern_groups_rtl",
    "codepointIndex",
];

pub fn indexed_pair_keys(array_key: &str) -> Option<(&'static str, &'static str)> {
    match array_key {
        "anchors" => Some(("anchorsById", "anchorOrder")),
        "guides" => Some(("guidesById", "guideOrder")),
        "features" => Some(("featuresById", "featureOrder")),
        _ => None,
    }
}

pub fn is_drawing_ymap<T: ReadTxn>(txn: &T, map: &yrs::MapRef) -> bool {
    map.contains_key(txn, "width")
        || map.contains_key(txn, "master")
        || map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
        || map.contains_key(txn, "anchorsById")
        || map.contains_key(txn, "guidesById")
        || map.contains_key(txn, "shapes")
}

/// Coerce purely-numeric string segments (when not after `glyphs`, `layers`, etc.,
/// matching `coerceNumericPath` in `change-bridge-ydoc.ts`).
pub fn coerce_numeric_segment(seg: &JsonValue) -> PathSeg {
    match seg {
        JsonValue::Number(n) => {
            if let Some(u) = n.as_u64() {
                PathSeg::Index(u as usize)
            } else {
                PathSeg::Key(n.to_string())
            }
        }
        JsonValue::String(s) => {
            if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(u) = s.parse::<usize>() {
                    if u.to_string() == *s {
                        return PathSeg::Index(u);
                    }
                }
            }
            PathSeg::Key(s.clone())
        }
        other => PathSeg::Key(other.to_string()),
    }
}

#[derive(Debug, Clone)]
pub enum PathSeg {
    Key(String),
    Index(usize),
}

impl PathSeg {
    pub fn as_str(&self) -> String {
        match self {
            PathSeg::Key(s) => s.clone(),
            PathSeg::Index(i) => i.to_string(),
        }
    }
}

pub enum GetPathOutcome {
    Undefined,
    YMap(yrs::MapRef),
    YArray(yrs::ArrayRef),
    Value(JsonValue),
}

/// Canonical `getYPath` executed directly on `yrs::Doc`.
pub fn get_ypath<T: ReadTxn>(
    txn: &T,
    root: &yrs::MapRef,
    raw_path: &[JsonValue],
    ctx: &mut Vec<SkippedPairTrace>,
) -> Result<GetPathOutcome, YDocReadError> {
    let path: Vec<PathSeg> = raw_path.iter().map(coerce_numeric_segment).collect();
    enum Cur {
        Map(yrs::MapRef),
        Arr(yrs::ArrayRef),
        Plain(JsonValue),
    }
    let mut cur = Cur::Map(root.clone());
    let mut i = 0usize;

    while i < path.len() {
        let seg = &path[i];
        match cur {
            Cur::Map(map) => {
                let seg_str = seg.as_str();
                if seg_str == "shapes"
                    && (map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
                        || map.contains_key(txn, DRAWING_NODE_POSITIONS_KEY)
                        || map.contains_key(txn, DRAWING_SHAPE_DATA_KEY))
                {
                    let shapes = read_drawing_geometry(txn, &map)
                        .map_err(|e| {
                            if e.is_integrity() {
                                YDocReadError::GeometryIntegrity(e.message().to_string())
                            } else {
                                YDocReadError::Type(e.message().to_string())
                            }
                        })?
                        .unwrap_or_default();
                    cur = Cur::Plain(JsonValue::Array(shapes));
                    i += 1;
                    continue;
                }

                if let (PathSeg::Key(key), Some((by_id_key, order_key))) =
                    (seg, indexed_pair_keys(&seg_str))
                {
                    if let Some(YValue::YMap(by_id)) = map.get(txn, by_id_key) {
                        if let Some(next_seg) = path.get(i + 1) {
                            let target_id = match next_seg {
                                PathSeg::Index(idx) => {
                                    let Some(YValue::YArray(order)) = map.get(txn, order_key) else {
                                        return Err(YDocReadError::MissingDrawing(format!(
                                            "{by_id_key} is stored, but {order_key} is missing."
                                        )));
                                    };
                                    let (ids, _, _) =
                                        read_keyed_pair_ids(txn, &by_id, &order, key)?;
                                    match ids.get(*idx) {
                                        Some(id) => id.clone(),
                                        None => return Ok(GetPathOutcome::Undefined),
                                    }
                                }
                                PathSeg::Key(id) => id.clone(),
                            };
                            let Some(entry_val) = by_id.get(txn, &target_id) else {
                                return Ok(GetPathOutcome::Undefined);
                            };
                            i += 2;
                            if i >= path.len() && key == "features" {
                                if let YValue::YMap(fm) = entry_val {
                                    let rec = from_yval(txn, YValue::YMap(fm), None, ctx)?;
                                    let tag = rec.get("tag").cloned().unwrap_or(JsonValue::Null);
                                    let code = rec.get("code").cloned().unwrap_or(JsonValue::Null);
                                    return Ok(GetPathOutcome::Value(JsonValue::Array(vec![
                                        tag, code,
                                    ])));
                                }
                            }
                            cur = match entry_val {
                                YValue::YMap(m) => Cur::Map(m),
                                YValue::YArray(a) => Cur::Arr(a),
                                other => Cur::Plain(from_yval(txn, other, None, ctx)?),
                            };
                            continue;
                        } else {
                            let Some(YValue::YArray(order)) = map.get(txn, order_key) else {
                                return Err(YDocReadError::MissingDrawing(format!(
                                    "{by_id_key} is stored, but {order_key} is missing."
                                )));
                            };
                            let (ids, _, _) =
                                read_keyed_pair_ids(txn, &by_id, &order, key)?;
                            let mut out = Vec::with_capacity(ids.len());
                            for id in ids {
                                let Some(v) = by_id.get(txn, &id) else {
                                    continue;
                                };
                                let rec = from_yval(txn, v, None, ctx)?;
                                if key == "features" {
                                    let tag = rec.get("tag").cloned().unwrap_or(JsonValue::Null);
                                    let code = rec.get("code").cloned().unwrap_or(JsonValue::Null);
                                    out.push(JsonValue::Array(vec![tag, code]));
                                } else {
                                    out.push(rec);
                                }
                            }
                            return Ok(GetPathOutcome::Value(JsonValue::Array(out)));
                        }
                    }
                }

                let lookup_key = if map.contains_key(txn, "tag")
                    && map.contains_key(txn, "code")
                    && matches!(seg_str.as_str(), "0" | "1" | "tag" | "code")
                {
                    if seg_str == "0" || seg_str == "tag" {
                        "tag".to_string()
                    } else {
                        "code".to_string()
                    }
                } else {
                    seg_str
                };

                let Some(next_val) = map.get(txn, &lookup_key) else {
                    return Ok(GetPathOutcome::Undefined);
                };
                if matches!(next_val, YValue::Any(Any::Undefined)) {
                    return Ok(GetPathOutcome::Undefined);
                }
                cur = match next_val {
                    YValue::YMap(m) => Cur::Map(m),
                    YValue::YArray(a) => Cur::Arr(a),
                    other => Cur::Plain(from_yval(txn, other, Some(&lookup_key), ctx)?),
                };
                i += 1;
            }
            Cur::Arr(arr) => {
                let idx = match seg {
                    PathSeg::Index(idx) => *idx,
                    PathSeg::Key(s) => match s.parse::<usize>() {
                        Ok(u) => u,
                        Err(_) => return Ok(GetPathOutcome::Undefined),
                    },
                };
                let Some(next_val) = arr.get(txn, idx as u32) else {
                    return Ok(GetPathOutcome::Undefined);
                };
                if matches!(next_val, YValue::Any(Any::Undefined)) {
                    return Ok(GetPathOutcome::Undefined);
                }
                cur = match next_val {
                    YValue::YMap(m) => Cur::Map(m),
                    YValue::YArray(a) => Cur::Arr(a),
                    other => Cur::Plain(from_yval(txn, other, None, ctx)?),
                };
                i += 1;
            }
            Cur::Plain(val) => {
                let next_val = match val {
                    JsonValue::Array(mut arr) => {
                        let idx = match seg {
                            PathSeg::Index(idx) => *idx,
                            PathSeg::Key(s) => match s.parse::<usize>() {
                                Ok(u) => u,
                                Err(_) => return Ok(GetPathOutcome::Undefined),
                            },
                        };
                        if idx < arr.len() {
                            arr.swap_remove(idx)
                        } else {
                            return Ok(GetPathOutcome::Undefined);
                        }
                    }
                    JsonValue::Object(mut obj) => match obj.remove(&seg.as_str()) {
                        Some(v) => v,
                        None => return Ok(GetPathOutcome::Undefined),
                    },
                    _ => return Ok(GetPathOutcome::Undefined),
                };
                cur = Cur::Plain(next_val);
                i += 1;
            }
        }
    }

    match cur {
        Cur::Map(map) => {
            if !path.is_empty() {
                let last = path[path.len() - 1].as_str();
                if map
                    .get(txn, "featuresById")
                    .is_some_and(|v| matches!(v, YValue::YMap(_)))
                {
                    let val = from_yval(txn, YValue::YMap(map), Some(&last), ctx)?;
                    return Ok(GetPathOutcome::Value(val));
                }
                if last == "codepoints" {
                    let val = crate::ydoc_read::membership_map_to_array(txn, &map, true);
                    return Ok(GetPathOutcome::Value(val));
                }
                if MEMBERSHIP_DICT_KEYS.contains(&last.as_str()) {
                    let val = from_yval(txn, YValue::YMap(map), Some(&last), ctx)?;
                    return Ok(GetPathOutcome::Value(val));
                }
                if path.len() >= 2 {
                    let parent_key = path[path.len() - 2].as_str();
                    if MEMBERSHIP_DICT_KEYS.contains(&parent_key.as_str())
                        && matches!(path[path.len() - 1], PathSeg::Key(_))
                    {
                        let val =
                            crate::ydoc_read::membership_map_to_array(txn, &map, false);
                        return Ok(GetPathOutcome::Value(val));
                    }
                }
            }
            Ok(GetPathOutcome::YMap(map))
        }
        Cur::Arr(arr) => Ok(GetPathOutcome::YArray(arr)),
        Cur::Plain(val) => Ok(GetPathOutcome::Value(val)),
    }
}

/// Canonical `stabilizeIndexedMapPath`: replace numeric indices after
/// `anchors`/`guides`/`features` with their stable ids from `*Order`/`*ById`.
pub fn stabilize_indexed_map_path<T: ReadTxn>(
    txn: &T,
    root: &yrs::MapRef,
    path: &[JsonValue],
) -> Vec<JsonValue> {
    let mut next = path.to_vec();
    let mut cur_map = Some(root.clone());
    let mut i = 0usize;
    while i < next.len() {
        let Some(map) = cur_map.clone() else {
            break;
        };
        let seg_str = match &next[i] {
            JsonValue::String(s) => s.clone(),
            JsonValue::Number(n) => n.to_string(),
            other => other.to_string(),
        };
        if let Some((by_id_key, order_key)) = indexed_pair_keys(&seg_str) {
            if let Some(idx) = next.get(i + 1).and_then(JsonValue::as_u64) {
                if let (Some(YValue::YArray(order)), Some(YValue::YMap(by_id))) =
                    (map.get(txn, order_key), map.get(txn, by_id_key))
                {
                    if let Ok((ids, _, _)) =
                        read_keyed_pair_ids(txn, &by_id, &order, &seg_str)
                    {
                        if let Some(id) = ids.get(idx as usize) {
                            next[i + 1] = JsonValue::String(id.clone());
                            cur_map = match by_id.get(txn, id) {
                                Some(YValue::YMap(m)) => Some(m),
                                _ => None,
                            };
                            i += 2;
                            continue;
                        }
                    }
                }
            }
        }
        cur_map = match map.get(txn, &seg_str) {
            Some(YValue::YMap(m)) => Some(m),
            _ => None,
        };
        i += 1;
    }
    next
}

/// Write `format_specific` in place on a drawing map (emptied, never deleted).
pub fn write_drawing_format_specific(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    value: Option<&JsonValue>,
) -> Result<bool, String> {
    let existing = drawing_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY);
    let (fs_map, created) = match existing {
        Some(YValue::YMap(m)) => (m, false),
        None => (
            drawing_map.insert(txn, DRAWING_FORMAT_SPECIFIC_KEY, MapPrelim::<Any>::new()),
            true,
        ),
        Some(_) => {
            return Err(
                "MISSING_DRAWING:Drawing format_specific is not stored as a map.".to_string(),
            );
        }
    };
    match value {
        None | Some(JsonValue::Null) => {
            let keys: Vec<String> = fs_map.keys(txn).map(str::to_string).collect();
            for k in keys {
                fs_map.remove(txn, &k);
            }
        }
        Some(JsonValue::Object(obj)) => {
            replace_ymap_contents(txn, &fs_map, obj)?;
        }
        Some(_) => {
            return Err(
                "TYPE:Drawing format_specific must be an object or null.".to_string(),
            );
        }
    }
    Ok(created)
}

/// Tidy stale/duplicate ids out of an indexed pair's `*Order` Y.Array.
fn tidy_indexed_order(
    txn: &mut yrs::TransactionMut,
    by_id: &yrs::MapRef,
    order: &yrs::ArrayRef,
) {
    let mut seen: HashSet<String> = HashSet::new();
    let mut drop: Vec<u32> = Vec::new();
    for (idx, val) in order.iter(txn).enumerate() {
        if let YValue::Any(Any::String(id)) = val {
            let id_str = id.to_string();
            if !by_id.contains_key(txn, &id_str) || !seen.insert(id_str) {
                drop.push(idx as u32);
            }
        }
    }
    for idx in drop.into_iter().rev() {
        order.remove(txn, idx);
    }
}

/// Canonical `applyIndexedMapArray` for `anchors`, `guides`, and `features`.
pub fn apply_indexed_map_array(
    txn: &mut yrs::TransactionMut,
    owner: &yrs::MapRef,
    array_key: &str,
    items: &[JsonValue],
) -> Result<Vec<String>, String> {
    let Some((by_id_key, order_key)) = indexed_pair_keys(array_key) else {
        return Ok(Vec::new());
    };
    if array_key == "features" {
        let wrapper = serde_json::json!({ "features": items });
        sync_features_into_ymap(txn, owner, &wrapper);
        return Ok(Vec::new());
    }
    let mut late_maps = Vec::new();
    let (by_id, order) = match (owner.get(txn, by_id_key), owner.get(txn, order_key)) {
        (Some(YValue::YMap(m)), Some(YValue::YArray(a))) => (m, a),
        (Some(YValue::YMap(_)), None) => {
            return Err(format!(
                "MISSING_DRAWING:{by_id_key} is stored, but {order_key} is missing."
            ));
        }
        (None, Some(YValue::YArray(_))) => {
            return Err(format!(
                "MISSING_DRAWING:{order_key} is stored, but {by_id_key} is missing."
            ));
        }
        (None, None) => {
            late_maps.push(by_id_key.to_string());
            let m = owner.insert(txn, by_id_key, MapPrelim::<Any>::new());
            let a = owner.insert(txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
            (m, a)
        }
        (Some(YValue::YMap(_)), Some(_)) => {
            return Err(format!(
                "MISSING_DRAWING:{order_key} is not stored as a Y.Array."
            ));
        }
        (Some(_), _) => {
            return Err(format!(
                "MISSING_DRAWING:{by_id_key} is not stored as a Y.Map."
            ));
        }
        (None, Some(_)) => {
            return Err(format!(
                "MISSING_DRAWING:{order_key} is not stored as a Y.Array."
            ));
        }
    };
    if owner.contains_key(txn, array_key) {
        owner.remove(txn, array_key);
    }
    tidy_indexed_order(txn, &by_id, &order);

    let current_order: Vec<JsonValue> = order
        .iter(txn)
        .map(|v| yval_to_json(txn, v))
        .collect();
    let mut next_ids: Vec<JsonValue> = Vec::with_capacity(items.len());
    let mut seen_ids: HashSet<String> = HashSet::with_capacity(items.len());

    for item in items {
        if let Some(obj) = item.as_object() {
            if obj.contains_key("Path") || obj.contains_key("Component") {
                return Err(
                    "TYPE:Wrapped shapes are not allowed before writing to Y.Doc.".to_string(),
                );
            }
        }
        let mut owned = item.clone();
        let id = owned
            .get("id")
            .and_then(JsonValue::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(generate_stable_id);
        if !seen_ids.insert(id.clone()) {
            return Err(format!(
                "RESTING_WRITE:{array_key} entry “{id}” appears twice in the written list"
            ));
        }
        if let Some(obj) = owned.as_object_mut() {
            obj.insert("id".into(), JsonValue::String(id.clone()));
        }
        next_ids.push(JsonValue::String(id.clone()));

        match by_id.get(txn, &id) {
            None => {
                crate::ydoc::insert_json_as_ytype(txn, &by_id, &id, &owned);
            }
            Some(YValue::YMap(existing_map)) => {
                if let Some(obj) = owned.as_object() {
                    replace_ymap_contents(txn, &existing_map, obj)?;
                } else {
                    return Err(format!(
                        "RESTING_WRITE:{array_key} entry “{id}” is not a map in the document or in the written list"
                    ));
                }
            }
            Some(_) => {
                return Err(format!(
                    "RESTING_WRITE:{array_key} entry “{id}” is not a map in the document or in the written list"
                ));
            }
        }
    }

    let stale: Vec<String> = by_id
        .keys(txn)
        .filter(|k| !seen_ids.contains(*k))
        .map(str::to_string)
        .collect();
    for k in stale {
        by_id.remove(txn, &k);
    }

    if current_order != next_ids {
        let mut cursor = 0u32;
        for edit in array_edits(&current_order, &next_ids) {
            match edit {
                ArrayEdit::Keep => cursor += 1,
                ArrayEdit::Delete => order.remove(txn, cursor),
                ArrayEdit::Insert(idx) => {
                    if let Some(id) = next_ids[idx].as_str() {
                        order.insert(txn, cursor, Any::String(id.into()));
                    }
                    cursor += 1;
                }
            }
        }
    }

    Ok(late_maps)
}

/// Canonical `replaceYMapContents`: merge `next_record` into `target` in place,
/// preserving `YMAP_INFRASTRUCTURE_KEYS` and drawing identity/format_specific invariants.
pub fn replace_ymap_contents(
    txn: &mut yrs::TransactionMut,
    target: &yrs::MapRef,
    next_record: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    let target_is_drawing = is_drawing_ymap(txn, target);
    let existing_keys: Vec<String> = target.keys(txn).map(str::to_string).collect();
    for key in existing_keys {
        if !next_record.contains_key(&key)
            && !YMAP_INFRASTRUCTURE_KEYS.contains(&key.as_str())
            && !(target_is_drawing && RESTING_DRAWING_IDENTITY_KEYS.contains(&key.as_str()))
        {
            if target_is_drawing && key == DRAWING_FORMAT_SPECIFIC_KEY {
                write_drawing_format_specific(txn, target, None)?;
                continue;
            }
            target.remove(txn, &key);
        }
    }

    for (key, value) in next_record {
        if target_is_drawing && key == DRAWING_FORMAT_SPECIFIC_KEY {
            write_drawing_format_specific(txn, target, Some(value))?;
            continue;
        }
        if (key == "features"
            || ((key == "anchors" || key == "guides")
                && (target_is_drawing
                    || indexed_pair_keys(key)
                        .and_then(|(b, _)| target.get(txn, b))
                        .is_some_and(|v| matches!(v, YValue::YMap(_))))))
            && value.is_array()
        {
            apply_indexed_map_array(txn, target, key, value.as_array().unwrap())?;
            continue;
        }
        if MEMBERSHIP_ARRAY_KEYS.contains(&key.as_str()) && value.is_array() {
            let items: Vec<String> = value
                .as_array()
                .unwrap()
                .iter()
                .map(|v| match v {
                    JsonValue::String(s) => s.clone(),
                    JsonValue::Number(n) => n.to_string(),
                    other => other.to_string(),
                })
                .collect();
            write_membership_map(txn, target, key, &items);
            continue;
        }
        if MEMBERSHIP_DICT_KEYS.contains(&key.as_str()) && value.is_object() {
            write_kern_groups_map(txn, target, key, value.as_object().unwrap());
            continue;
        }
        if key == "shapes" && value.is_array() {
            let layer_id = target
                .get(txn, "id")
                .and_then(|v| match v {
                    YValue::Any(Any::String(s)) => Some(s.to_string()),
                    _ => None,
                })
                .unwrap_or_default();
            let client_id = txn.doc().client_id();
            write_drawing_geometry(txn, target, &layer_id, value.as_array().unwrap(), client_id)?;
            continue;
        }
        if key == "nodes" && !value.is_array() {
            return Err("TYPE:Y.Doc path nodes must be arrays.".to_string());
        }

        match target.get(txn, key) {
            Some(YValue::YMap(existing_map)) if value.is_object() => {
                replace_ymap_contents(txn, &existing_map, value.as_object().unwrap())?;
            }
            Some(YValue::YArray(existing_arr)) if value.is_array() => {
                let next_arr = value.as_array().unwrap();
                if ATOMIC_TUPLE_ARRAY_KEYS.contains(&key.as_str()) {
                    let current = yval_to_json(txn, YValue::YArray(existing_arr));
                    if !json_values_equal(&current, value) {
                        let new_arr: yrs::ArrayRef =
                            target.insert(txn, key.as_str(), ArrayPrelim::from(Vec::<Any>::new()));
                        fill_json_array(txn, &new_arr, next_arr)?;
                    }
                } else {
                    diff_json_array(txn, &existing_arr, next_arr)?;
                }
            }
            Some(existing_val) => {
                let current_json = yval_to_json(txn, existing_val);
                if !json_values_equal(&current_json, value) {
                    replace_json_map_entry(txn, target, key, value)?;
                }
            }
            None => {
                set_json_map_entry(txn, target, key, value)?;
            }
        }
    }
    Ok(())
}

/// Canonical `mergeDrawingDeltaIntoYMap`.
pub fn merge_drawing_delta_into_ymap(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    delta: &JsonMap<String, JsonValue>,
) -> Result<Vec<String>, String> {
    let mut late_maps = Vec::new();
    for runtime_key in RESTING_DRAWING_RUNTIME_KEYS {
        if drawing_map.contains_key(txn, runtime_key) {
            drawing_map.remove(txn, runtime_key);
        }
    }
    let layer_id = drawing_map
        .get(txn, "id")
        .and_then(|v| match v {
            YValue::Any(Any::String(s)) => Some(s.to_string()),
            _ => None,
        })
        .unwrap_or_default();
    let client_id = txn.doc().client_id();

    for (key, value) in delta {
        if value.is_null() {
            if RESTING_DRAWING_IDENTITY_KEYS.contains(&key.as_str())
                || YMAP_INFRASTRUCTURE_KEYS.contains(&key.as_str())
            {
                continue;
            }
            if key == "shapes" {
                write_drawing_geometry(txn, drawing_map, &layer_id, &[], client_id)?;
                continue;
            }
            if key == "anchors" || key == "guides" {
                late_maps.extend(apply_indexed_map_array(txn, drawing_map, key, &[])?);
                continue;
            }
            if key == DRAWING_FORMAT_SPECIFIC_KEY {
                if write_drawing_format_specific(txn, drawing_map, None)? {
                    late_maps.push(DRAWING_FORMAT_SPECIFIC_KEY.to_string());
                }
                continue;
            }
            drawing_map.remove(txn, key);
        } else if key == DRAWING_FORMAT_SPECIFIC_KEY {
            if write_drawing_format_specific(txn, drawing_map, Some(value))? {
                late_maps.push(DRAWING_FORMAT_SPECIFIC_KEY.to_string());
            }
        } else if key == "shapes" && value.is_array() {
            let canonical = with_canonical_component_transforms(&serde_json::json!({ "shapes": value }));
            let shapes = canonical
                .get("shapes")
                .and_then(JsonValue::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            write_drawing_geometry(txn, drawing_map, &layer_id, shapes, client_id)?;
        } else if (key == "anchors" || key == "guides") && value.is_array() {
            late_maps.extend(apply_indexed_map_array(
                txn,
                drawing_map,
                key,
                value.as_array().unwrap(),
            )?);
        } else {
            match drawing_map.get(txn, key) {
                Some(YValue::YMap(existing_map)) if value.is_object() => {
                    replace_ymap_contents(txn, &existing_map, value.as_object().unwrap())?;
                }
                Some(YValue::YArray(existing_arr)) if value.is_array() => {
                    let next_arr = value.as_array().unwrap();
                    if ATOMIC_TUPLE_ARRAY_KEYS.contains(&key.as_str()) {
                        let current = yval_to_json(txn, YValue::YArray(existing_arr));
                        if !json_values_equal(&current, value) {
                            let new_arr: yrs::ArrayRef = drawing_map
                                .insert(txn, key.as_str(), ArrayPrelim::from(Vec::<Any>::new()));
                            fill_json_array(txn, &new_arr, next_arr)?;
                        }
                    } else {
                        diff_json_array(txn, &existing_arr, next_arr)?;
                    }
                }
                Some(existing_val) => {
                    let current_json = yval_to_json(txn, existing_val);
                    if !json_values_equal(&current_json, value) {
                        replace_json_map_entry(txn, drawing_map, key, value)?;
                    }
                }
                None => {
                    set_json_map_entry(txn, drawing_map, key, value)?;
                }
            }
        }
    }
    Ok(late_maps)
}
