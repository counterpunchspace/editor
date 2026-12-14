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
use crate::ydoc::yval_to_json;
use crate::ydoc_read::{from_yval, read_keyed_pair_ids, SkippedPairTrace, YDocReadError};
use crate::ydoc_write::{
    array_edits, diff_json_array, fill_json_array, json_values_equal, read_drawing_geometry,
    replace_json_map_entry, set_json_map_entry, with_canonical_component_transforms,
    write_drawing_geometry, write_kern_groups_map, write_membership_map, ArrayEdit,
    ATOMIC_TUPLE_ARRAY_KEYS, DRAWING_FORMAT_SPECIFIC_KEY,
};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::{HashMap, HashSet};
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
            if array_key != "features" {
                late_maps.push(by_id_key.to_string());
            }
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
    // Validate pair integrity before tidying so unlisted entries still throw.
    let _ = read_keyed_pair_ids(txn, &by_id, &order, array_key).map_err(|e| e.prefixed())?;
    tidy_indexed_order(txn, &by_id, &order);

    let current_order: Vec<JsonValue> = order
        .iter(txn)
        .map(|v| yval_to_json(txn, v))
        .collect();
    let mut existing_feature_ids_by_tag: HashMap<String, Vec<String>> = HashMap::new();
    if array_key == "features" {
        let mut visited: HashSet<String> = HashSet::new();
        let mut add_feat = |id: &str| {
            if !visited.insert(id.to_string()) {
                return;
            }
            if let Some(YValue::YMap(entry)) = by_id.get(txn, id) {
                if let Some(YValue::Any(Any::String(tag))) = entry.get(txn, "tag") {
                    existing_feature_ids_by_tag
                        .entry(tag.to_string())
                        .or_default()
                        .push(id.to_string());
                }
            }
        };
        for v in &current_order {
            if let Some(id) = v.as_str() {
                add_feat(id);
            }
        }
        let all_keys: Vec<String> = by_id.keys(txn).map(str::to_string).collect();
        for k in &all_keys {
            add_feat(k);
        }
    }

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
        let normalized_feature_owned: Option<JsonValue> = if array_key == "features" {
            let (tag, code, explicit_id) = if let Some(arr) = item.as_array() {
                (arr.first().cloned(), arr.get(1).cloned(), None)
            } else if let Some(obj) = item.as_object() {
                (
                    obj.get("tag").cloned(),
                    obj.get("code").cloned(),
                    obj.get("id")
                        .and_then(JsonValue::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                )
            } else {
                (None, None, None)
            };
            if tag.is_none() || matches!(tag, Some(JsonValue::Null)) {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no tag".to_string(),
                );
            }
            if code.is_none() || matches!(code, Some(JsonValue::Null)) {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no code".to_string(),
                );
            }
            let id = explicit_id
                .or_else(|| {
                    tag.as_ref()
                        .and_then(JsonValue::as_str)
                        .and_then(|t| existing_feature_ids_by_tag.get(t))
                        .and_then(|list| list.iter().find(|cand| !seen_ids.contains(*cand)))
                        .cloned()
                })
                .unwrap_or_else(generate_stable_id);
            let mut m = JsonMap::new();
            m.insert("id".into(), JsonValue::String(id));
            m.insert("tag".into(), tag.unwrap());
            m.insert("code".into(), code.unwrap());
            Some(JsonValue::Object(m))
        } else {
            None
        };
        let item = normalized_feature_owned.as_ref().unwrap_or(item);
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

// ── Track 1 Wave B: Canonical setYPath & deleteYPath ─────────────────────────

fn is_normalized_geometry(txn: &impl ReadTxn, map: &yrs::MapRef) -> bool {
    map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
        || map.contains_key(txn, DRAWING_NODE_POSITIONS_KEY)
        || map.contains_key(txn, DRAWING_SHAPE_DATA_KEY)
}

fn is_normalized_shape_data_path(rest: &[PathSeg]) -> bool {
    if rest.len() < 3 || rest[0].as_str() != "shapes" {
        return false;
    }
    if !matches!(rest[1], PathSeg::Index(_)) {
        return false;
    }
    !matches!(rest[2].as_str().as_str(), "nodes" | "closed" | "id")
}

fn locate_drawing_map<T: ReadTxn>(
    txn: &T,
    root: &yrs::MapRef,
    path: &[PathSeg],
    strict_missing: bool,
) -> Result<Option<(yrs::MapRef, String, usize)>, String> {
    let layers_index = if path.len() >= 4
        && path[0].as_str() == "glyphs"
        && path[2].as_str() == "layers"
    {
        2usize
    } else if path.len() >= 2 && path[0].as_str() == "layers" {
        0usize
    } else {
        return Ok(None);
    };

    let glyph_map = if layers_index == 2 {
        let Some(YValue::YMap(glyphs_map)) = root.get(txn, "glyphs") else {
            return if strict_missing {
                Err(format!(
                    "MISSING_DRAWING:Cannot write {}: glyph “{}” is missing.",
                    path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                    path[1].as_str()
                ))
            } else {
                Ok(None)
            };
        };
        match glyphs_map.get(txn, &path[1].as_str()) {
            Some(YValue::YMap(g)) => g,
            _ => {
                return if strict_missing {
                    Err(format!(
                        "MISSING_DRAWING:Cannot write {}: glyph “{}” is missing.",
                        path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                        path[1].as_str()
                    ))
                } else {
                    Ok(None)
                };
            }
        }
    } else {
        root.clone()
    };

    let Some(YValue::YMap(layers_map)) = glyph_map.get(txn, "layers") else {
        return if strict_missing {
            Err(format!(
                "MISSING_DRAWING:Cannot write {}: drawing “{}” is missing.",
                path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                path[layers_index + 1].as_str()
            ))
        } else {
            Ok(None)
        };
    };

    let drawing_id = path[layers_index + 1].as_str();
    let rest_start = layers_index + 2;
    match layers_map.get(txn, &drawing_id) {
        Some(YValue::YMap(drawing_map)) => Ok(Some((drawing_map, drawing_id, rest_start))),
        other => {
            if strict_missing && (other.is_some() || rest_start < path.len()) {
                Err(format!(
                    "MISSING_DRAWING:Cannot write {}: drawing “{}” is missing.",
                    path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                    drawing_id
                ))
            } else {
                Ok(None)
            }
        }
    }
}

fn set_deep_json(root: &mut JsonValue, path: &[PathSeg], value: JsonValue) {
    if path.is_empty() {
        return;
    }
    let mut cur = root;
    for i in 0..path.len() - 1 {
        let next_is_index = matches!(path[i + 1], PathSeg::Index(_));
        match &path[i] {
            PathSeg::Index(idx) => {
                if !cur.is_array() {
                    *cur = JsonValue::Array(Vec::new());
                }
                let arr = cur.as_array_mut().unwrap();
                while arr.len() <= *idx {
                    arr.push(JsonValue::Null);
                }
                if !arr[*idx].is_object() && !arr[*idx].is_array() {
                    arr[*idx] = if next_is_index {
                        JsonValue::Array(Vec::new())
                    } else {
                        JsonValue::Object(JsonMap::new())
                    };
                }
                cur = &mut arr[*idx];
            }
            PathSeg::Key(k) => {
                if !cur.is_object() {
                    *cur = JsonValue::Object(JsonMap::new());
                }
                let obj = cur.as_object_mut().unwrap();
                let needs_init = match obj.get(k) {
                    None => true,
                    Some(v) if next_is_index => !v.is_array(),
                    Some(v) => !v.is_object() && !v.is_array(),
                };
                if needs_init {
                    obj.insert(
                        k.clone(),
                        if next_is_index {
                            JsonValue::Array(Vec::new())
                        } else {
                            JsonValue::Object(JsonMap::new())
                        },
                    );
                }
                cur = obj.get_mut(k).unwrap();
            }
        }
    }
    match &path[path.len() - 1] {
        PathSeg::Index(idx) => {
            if let Some(arr) = cur.as_array_mut() {
                while arr.len() <= *idx {
                    arr.push(JsonValue::Null);
                }
                arr[*idx] = value;
            }
        }
        PathSeg::Key(k) => {
            if let Some(obj) = cur.as_object_mut() {
                obj.insert(k.clone(), value);
            }
        }
    }
}

fn delete_deep_json(root: &mut JsonValue, path: &[PathSeg]) -> bool {
    if path.is_empty() {
        return false;
    }
    let mut cur = root;
    for seg in &path[..path.len() - 1] {
        cur = match (cur, seg) {
            (JsonValue::Array(arr), PathSeg::Index(idx)) => match arr.get_mut(*idx) {
                Some(v) => v,
                None => return false,
            },
            (JsonValue::Object(obj), seg) => match obj.get_mut(&seg.as_str()) {
                Some(v) => v,
                None => return false,
            },
            _ => return false,
        };
    }
    match (cur, &path[path.len() - 1]) {
        (JsonValue::Array(arr), PathSeg::Index(idx)) if *idx < arr.len() => {
            arr.remove(*idx);
            true
        }
        (JsonValue::Object(obj), seg) => obj.remove(&seg.as_str()).is_some(),
        _ => false,
    }
}

fn mutate_normalized_shape_data(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    rest: &[PathSeg],
    mutate: impl FnOnce(&mut JsonValue, &[PathSeg]) -> bool,
    throw_on_oob: bool,
) -> Result<bool, String> {
    let raw_topo = match drawing_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
        Some(YValue::Any(Any::String(s))) => s.to_string(),
        _ => {
            return Err("INTEGRITY:geometryTopology must be a JSON string.".to_string());
        }
    };
    let topo = crate::drawing_geometry::decode_geometry_topology(&raw_topo)
        .map_err(|e| format!("TYPE:{e}"))?;
    let PathSeg::Index(shape_idx) = rest[1] else {
        return Ok(false);
    };
    let Some(topo_shape) = topo.shapes.get(shape_idx) else {
        if throw_on_oob {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: the drawing has no shape {shape_idx}.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
            ));
        }
        return Ok(false);
    };
    let (shape_id, is_component) = match topo_shape {
        crate::drawing_geometry::TopologyShape::Path { id, .. } => (id.as_str(), false),
        crate::drawing_geometry::TopologyShape::Component { id, .. } => (id.as_str(), true),
    };
    let Some(YValue::YMap(shape_data_map)) = drawing_map.get(txn, DRAWING_SHAPE_DATA_KEY) else {
        return Err(
            "INTEGRITY:The drawing’s geometry has no shapeDataById map.".to_string(),
        );
    };
    let Some(current_entry) = shape_data_map.get(txn, shape_id) else {
        let kind_label = if is_component { "component" } else { "path" };
        return Err(format!(
            "INTEGRITY:Missing data for {kind_label} {shape_id}."
        ));
    };
    let YValue::YMap(current_map) = current_entry else {
        return Err(format!(
            "INTEGRITY:The data of shape {shape_id} is not a map."
        ));
    };
    let mut next_data = yval_to_json(txn, YValue::YMap(current_map.clone()));
    if !next_data.is_object() {
        return Err(format!(
            "INTEGRITY:The data of shape {shape_id} is not a map."
        ));
    }
    if mutate(&mut next_data, &rest[2..]) {
        if is_component {
            let valid_ref = next_data
                .get("reference")
                .and_then(JsonValue::as_str)
                .is_some_and(|s| !s.is_empty());
            if !valid_ref {
                return Err(
                    "TYPE:Shape must be a path with nodes or a component with reference."
                        .to_string(),
                );
            }
            if let Some(obj) = next_data.as_object_mut() {
                let t = crate::ydoc_write::canonical_component_transform(obj.get("transform"));
                obj.insert("transform".into(), t);
            }
        }
        if let Some(obj) = next_data.as_object_mut() {
            obj.remove("id");
            replace_ymap_contents(txn, &current_map, obj)?;
        }
    }
    Ok(true)
}

fn delete_normalized_shape_path(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    layer_id: &str,
    rest: &[PathSeg],
) -> Result<bool, String> {
    if rest.is_empty() || rest[0].as_str() != "shapes" || !is_normalized_geometry(txn, drawing_map)
    {
        return Ok(false);
    }
    let client_id = txn.doc().client_id();
    if rest.len() == 1 {
        write_drawing_geometry(txn, drawing_map, layer_id, &[], client_id)?;
        return Ok(true);
    }
    if is_normalized_shape_data_path(rest) {
        return mutate_normalized_shape_data(
            txn,
            drawing_map,
            rest,
            |next_data, sub| delete_deep_json(next_data, sub),
            false,
        );
    }
    let Some(mut shapes) = read_drawing_geometry(txn, drawing_map)
        .map_err(|e| {
            if e.is_integrity() {
                format!("INTEGRITY:{}", e.message())
            } else {
                format!("TYPE:{}", e.message())
            }
        })?
    else {
        return Ok(false);
    };
    let PathSeg::Index(shape_idx) = rest[1] else {
        return Ok(false);
    };
    if shape_idx >= shapes.len() {
        return Ok(false);
    }
    if rest.len() == 2 {
        shapes.remove(shape_idx);
        write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
        return Ok(true);
    }
    if rest.len() == 4 && rest[2].as_str() == "nodes" {
        let PathSeg::Index(node_idx) = rest[3] else {
            return Ok(false);
        };
        if let Some(nodes) = shapes[shape_idx]
            .get_mut("nodes")
            .and_then(JsonValue::as_array_mut)
        {
            if node_idx < nodes.len() {
                nodes.remove(node_idx);
                write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
                return Ok(true);
            }
        }
        return Ok(false);
    }
    if rest.len() >= 3 {
        if delete_deep_json(&mut shapes[shape_idx], &rest[2..]) {
            write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
        }
        return Ok(true);
    }
    Ok(false)
}

enum RawYContainer {
    Map(yrs::MapRef),
    Arr(yrs::ArrayRef),
}

fn resolve_raw_y_parent(
    txn: &mut yrs::TransactionMut,
    root: &yrs::MapRef,
    parent_path: &[PathSeg],
) -> Result<Option<RawYContainer>, String> {
    let mut cur = RawYContainer::Map(root.clone());
    let mut i = 0usize;
    while i < parent_path.len() {
        let seg = &parent_path[i];
        match cur {
            RawYContainer::Map(map) => {
                let seg_str = seg.as_str();
                if let (PathSeg::Key(key), Some((by_id_key, order_key))) =
                    (seg, indexed_pair_keys(&seg_str))
                {
                    if let Some(YValue::YMap(by_id)) = map.get(txn, by_id_key) {
                        let Some(next_seg) = parent_path.get(i + 1) else {
                            return Ok(None);
                        };
                        let id = match next_seg {
                            PathSeg::Index(idx) => {
                                let Some(YValue::YArray(order)) = map.get(txn, order_key) else {
                                    return Ok(None);
                                };
                                let (ids, _, _) = read_keyed_pair_ids(txn, &by_id, &order, key)
                                    .map_err(|e| e.prefixed())?;
                                match ids.get(*idx) {
                                    Some(id) => id.clone(),
                                    None => return Ok(None),
                                }
                            }
                            PathSeg::Key(id) => id.clone(),
                        };
                        cur = match by_id.get(txn, &id) {
                            Some(YValue::YMap(m)) => RawYContainer::Map(m),
                            Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                            _ => return Ok(None),
                        };
                        i += 2;
                        continue;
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
                cur = match map.get(txn, &lookup_key) {
                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                    _ => return Ok(None),
                };
                i += 1;
            }
            RawYContainer::Arr(arr) => {
                let PathSeg::Index(idx) = seg else {
                    return Ok(None);
                };
                if *idx >= arr.len(txn) as usize {
                    return Ok(None);
                }
                cur = match arr.get(txn, *idx as u32) {
                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                    _ => return Ok(None),
                };
                i += 1;
            }
        }
    }
    Ok(Some(cur))
}

fn delete_keyed_pair_entry(
    txn: &mut yrs::TransactionMut,
    by_id: &yrs::MapRef,
    order: &yrs::ArrayRef,
    array_key: &str,
    order_key: &str,
    target_seg: &PathSeg,
) -> Result<(), String> {
    tidy_indexed_order(txn, by_id, order);
    let id = match target_seg {
        PathSeg::Index(idx) => {
            if *idx >= order.len(txn) as usize {
                return Ok(());
            }
            match order.get(txn, *idx as u32) {
                Some(YValue::Any(Any::String(s))) => s.to_string(),
                _ => {
                    return Err(format!(
                        "MISSING_DRAWING:The {array_key} are damaged in the document: {order_key} holds a value that is not an id."
                    ));
                }
            }
        }
        PathSeg::Key(id) => id.clone(),
    };
    let len = order.len(txn);
    for idx in (0..len).rev() {
        if let Some(YValue::Any(Any::String(s))) = order.get(txn, idx) {
            if s.as_ref() == id.as_str() {
                order.remove(txn, idx);
            }
        }
    }
    by_id.remove(txn, &id);
    Ok(())
}

/// Canonical `deleteYPath` executed directly on `yrs::Doc`.
pub fn delete_ypath(
    txn: &mut yrs::TransactionMut,
    root: &yrs::MapRef,
    raw_path: &[JsonValue],
) -> Result<(), String> {
    if raw_path.is_empty() {
        return Ok(());
    }
    let path: Vec<PathSeg> = raw_path.iter().map(coerce_numeric_segment).collect();

    if let Some((drawing_map, drawing_id, rest_start)) =
        locate_drawing_map(txn, root, &path, false)?
    {
        let rest = &path[rest_start..];
        if rest.len() == 1 {
            let key = rest[0].as_str();
            if RESTING_DRAWING_IDENTITY_KEYS.contains(&key.as_str()) {
                return Err(format!(
                    "RESTING_WRITE:drawing {key} may not be deleted"
                ));
            }
            if key == DRAWING_FORMAT_SPECIFIC_KEY {
                write_drawing_format_specific(txn, &drawing_map, None)?;
                return Ok(());
            }
        }
        if delete_normalized_shape_path(txn, &drawing_map, &drawing_id, rest)? {
            return Ok(());
        }
    }

    if path.len() >= 2 {
        let second_last = path[path.len() - 2].as_str();
        let last_seg = &path[path.len() - 1];
        if let Some((by_id_key, order_key)) = indexed_pair_keys(&second_last) {
            if let Some(RawYContainer::Map(parent)) =
                resolve_raw_y_parent(txn, root, &path[..path.len() - 2])?
            {
                if let (Some(YValue::YMap(by_id)), Some(YValue::YArray(order))) =
                    (parent.get(txn, by_id_key), parent.get(txn, order_key))
                {
                    delete_keyed_pair_entry(
                        txn,
                        &by_id,
                        &order,
                        &second_last,
                        order_key,
                        last_seg,
                    )?;
                    return Ok(());
                }
            }
        }
        for (array_key, (by_id_key, order_key)) in [
            ("anchors", ("anchorsById", "anchorOrder")),
            ("guides", ("guidesById", "guideOrder")),
            ("features", ("featuresById", "featureOrder")),
        ] {
            if second_last == by_id_key || second_last == order_key {
                let Some(RawYContainer::Map(parent)) =
                    resolve_raw_y_parent(txn, root, &path[..path.len() - 2])?
                else {
                    return Ok(());
                };
                let (Some(YValue::YMap(by_id)), Some(YValue::YArray(order))) =
                    (parent.get(txn, by_id_key), parent.get(txn, order_key))
                else {
                    let missing = if matches!(parent.get(txn, by_id_key), Some(YValue::YMap(_))) {
                        format!("{order_key} is missing or not a list")
                    } else {
                        format!("{by_id_key} is missing or not a map")
                    };
                    return Err(format!(
                        "MISSING_DRAWING:The {array_key} are damaged in the document: {missing}."
                    ));
                };
                delete_keyed_pair_entry(txn, &by_id, &order, array_key, order_key, last_seg)?;
                return Ok(());
            }
        }
    }

    let Some(parent) = resolve_raw_y_parent(txn, root, &path[..path.len() - 1])? else {
        return Ok(());
    };
    let last_seg = &path[path.len() - 1];
    let last_str = last_seg.as_str();
    match parent {
        RawYContainer::Map(map) => {
            if indexed_pair_keys(&last_str).is_some()
                && (last_str == "features"
                    || is_drawing_ymap(txn, &map)
                    || indexed_pair_keys(&last_str)
                        .and_then(|(b, _)| map.get(txn, b))
                        .is_some_and(|v| matches!(v, YValue::YMap(_))))
            {
                apply_indexed_map_array(txn, &map, &last_str, &[])?;
                return Ok(());
            }
            if let PathSeg::Index(idx) = last_seg {
                let is_cp = path.len() >= 2 && path[path.len() - 2].as_str() == "codepoints";
                let is_dict_member = path.len() >= 3
                    && MEMBERSHIP_DICT_KEYS.contains(&path[path.len() - 3].as_str().as_str());
                if is_cp || is_dict_member {
                    let arr = crate::ydoc_read::membership_map_to_array(txn, &map, is_cp);
                    if let Some(items) = arr.as_array() {
                        if *idx < items.len() {
                            let key = match &items[*idx] {
                                JsonValue::String(s) => s.clone(),
                                JsonValue::Number(n) => n.to_string(),
                                other => other.to_string(),
                            };
                            map.remove(txn, &key);
                        }
                    }
                    return Ok(());
                }
            }
            map.remove(txn, &last_str);
        }
        RawYContainer::Arr(arr) => {
            if let PathSeg::Index(idx) = last_seg {
                if *idx < arr.len(txn) as usize {
                    arr.remove(txn, *idx as u32);
                }
            }
        }
    }
    Ok(())
}

fn check_drawing_identity_leaf_write(
    txn: &impl ReadTxn,
    drawing_map: &yrs::MapRef,
    drawing_id: &str,
    key: &str,
    value: &JsonValue,
) -> Result<bool, String> {
    match key {
        "width" => {
            if !value.as_f64().is_some_and(f64::is_finite) {
                return Err(format!(
                    "RESTING_WRITE:drawing “{drawing_id}” width is not a finite number"
                ));
            }
        }
        "master" => {
            let is_bg = drawing_map.get(txn, "is_background")
                == Some(YValue::Any(Any::Bool(true)));
            crate::ydoc_write::validate_station_link(drawing_id, value, is_bg)
                .map_err(|e| format!("RESTING_WRITE:{e}"))?;
        }
        "id" => {
            if value.as_str() != Some(drawing_id) {
                return Err(format!(
                    "RESTING_WRITE:drawing id “{}” does not match its key “{drawing_id}”",
                    value
                ));
            }
        }
        _ => {}
    }
    if let Some(existing) = drawing_map.get(txn, key) {
        if !matches!(existing, YValue::YMap(_) | YValue::YArray(_)) {
            let cur = yval_to_json(txn, existing);
            if json_values_equal(&cur, value) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn write_normalized_shape_path(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    layer_id: &str,
    rest: &[PathSeg],
    value: &JsonValue,
    insert: bool,
) -> Result<bool, String> {
    if rest.is_empty() {
        return Ok(false);
    }
    let client_id = txn.doc().client_id();
    if rest[0].as_str() != "shapes" {
        if rest[0].as_str() == DRAWING_NODE_POSITIONS_KEY && rest.len() == 2 {
            let packed = match value {
                JsonValue::String(s) => s.clone(),
                other => other.to_string(),
            };
            crate::drawing_geometry::decode_packed_xy(&packed)
                .map_err(|e| format!("TYPE:{e}"))?;
            let Some(YValue::YMap(pos_map)) = drawing_map.get(txn, DRAWING_NODE_POSITIONS_KEY)
            else {
                return Err(
                    "MISSING_DRAWING:Cannot write a node position: the drawing has no node positions map.".to_string(),
                );
            };
            let node_id = rest[1].as_str();
            let unchanged = matches!(
                pos_map.get(txn, &node_id),
                Some(YValue::Any(Any::String(s))) if s.as_ref() == packed.as_str()
            );
            if !unchanged {
                pos_map.insert(txn, node_id.as_str(), packed);
            }
            return Ok(true);
        }
        return Ok(false);
    }

    if rest.len() == 1 {
        let Some(arr) = value.as_array() else {
            if is_normalized_geometry(txn, drawing_map) {
                return Err("TYPE:Drawing shapes must be an array.".to_string());
            }
            return Ok(false);
        };
        let canonical =
            with_canonical_component_transforms(&serde_json::json!({ "shapes": arr }));
        let shapes = canonical
            .get("shapes")
            .and_then(JsonValue::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        write_drawing_geometry(txn, drawing_map, layer_id, shapes, client_id)?;
        return Ok(true);
    }

    if !is_normalized_geometry(txn, drawing_map) {
        return Err(format!(
            "MISSING_DRAWING:Cannot write shapes.{}: the drawing has no shapes.",
            rest[1..]
                .iter()
                .map(PathSeg::as_str)
                .collect::<Vec<_>>()
                .join(".")
        ));
    }

    // Fast path: single-axis node coordinate write `shapes.<idx>.nodes.<n>.x|y`
    if rest.len() == 5
        && rest[2].as_str() == "nodes"
        && matches!(rest[4].as_str().as_str(), "x" | "y")
    {
        let raw_topo = match drawing_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
            Some(YValue::Any(Any::String(s))) => s.to_string(),
            _ => return Err("INTEGRITY:geometryTopology must be a JSON string.".to_string()),
        };
        let topo = crate::drawing_geometry::decode_geometry_topology(&raw_topo)
            .map_err(|e| format!("TYPE:{e}"))?;
        let PathSeg::Index(shape_idx) = rest[1] else {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: the drawing has no shape {}.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                rest[1].as_str()
            ));
        };
        let Some(topo_shape) = topo.shapes.get(shape_idx) else {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: the drawing has no shape {shape_idx}.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
            ));
        };
        let crate::drawing_geometry::TopologyShape::Path { n, .. } = topo_shape else {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: shape {shape_idx} is not a path.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
            ));
        };
        let PathSeg::Index(node_idx) = rest[3] else {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: the path has no node {}.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                rest[3].as_str()
            ));
        };
        let Some(node_id) = n.get(node_idx) else {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: the path has no node {node_idx}.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
            ));
        };
        let Some(YValue::YMap(pos_map)) = drawing_map.get(txn, DRAWING_NODE_POSITIONS_KEY) else {
            return Err(
                "INTEGRITY:The drawing’s geometry has no nodePositionsById map.".to_string(),
            );
        };
        let Some(YValue::Any(Any::String(packed_cur))) = pos_map.get(txn, node_id.as_str()) else {
            return Err(format!("INTEGRITY:Missing position for node {node_id}."));
        };
        let (x, y) = crate::drawing_geometry::decode_packed_xy(&packed_cur)
            .map_err(|e| format!("TYPE:{e}"))?;
        let next_coord = value
            .as_f64()
            .ok_or_else(|| "TYPE:Node coordinates must be finite numbers.".to_string())?;
        let (nx, ny) = if rest[4].as_str() == "x" {
            (next_coord, y)
        } else {
            (x, next_coord)
        };
        let next_packed =
            crate::drawing_geometry::encode_packed_xy(nx, ny).map_err(|e| format!("TYPE:{e}"))?;
        if packed_cur.as_ref() != next_packed.as_str() {
            pos_map.insert(txn, node_id.as_str(), next_packed);
        }
        return Ok(true);
    }

    if is_normalized_shape_data_path(rest) {
        return mutate_normalized_shape_data(
            txn,
            drawing_map,
            rest,
            |next_data, sub| {
                set_deep_json(next_data, sub, value.clone());
                true
            },
            true,
        );
    }

    let Some(mut shapes) = read_drawing_geometry(txn, drawing_map).map_err(|e| {
        if e.is_integrity() {
            format!("INTEGRITY:{}", e.message())
        } else {
            format!("TYPE:{}", e.message())
        }
    })?
    else {
        return Ok(false);
    };

    let PathSeg::Index(shape_idx) = rest[1] else {
        return Err(format!(
            "MISSING_DRAWING:Cannot write shapes.{}: the drawing has no shape {}.",
            rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
            rest[1].as_str()
        ));
    };
    if shape_idx > shapes.len() || (rest.len() > 2 && shape_idx == shapes.len()) {
        return Err(format!(
            "MISSING_DRAWING:Cannot write shapes.{}: the drawing has no shape {shape_idx}.",
            rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
        ));
    }
    if rest.len() == 2 {
        if insert || shape_idx == shapes.len() {
            shapes.insert(shape_idx, value.clone());
        } else {
            shapes[shape_idx] = value.clone();
        }
        let canonical =
            with_canonical_component_transforms(&serde_json::json!({ "shapes": shapes }));
        let next_shapes = canonical["shapes"].as_array().unwrap();
        write_drawing_geometry(txn, drawing_map, layer_id, next_shapes, client_id)?;
        return Ok(true);
    }
    if rest[2].as_str() == "nodes" {
        if rest.len() == 3 {
            if let Some(obj) = shapes[shape_idx].as_object_mut() {
                obj.insert("nodes".into(), value.clone());
            }
            write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
            return Ok(true);
        }
        let Some(nodes) = shapes[shape_idx]
            .get_mut("nodes")
            .and_then(JsonValue::as_array_mut)
        else {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: shape {shape_idx} is not a path.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
            ));
        };
        let PathSeg::Index(node_idx) = rest[3] else {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: the path has no node {}.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                rest[3].as_str()
            ));
        };
        if node_idx > nodes.len() || (rest.len() > 4 && node_idx == nodes.len()) {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: the path has no node {node_idx}.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
            ));
        }
        if rest.len() == 4 {
            if insert || node_idx == nodes.len() {
                nodes.insert(node_idx, value.clone());
            } else {
                nodes[node_idx] = value.clone();
            }
        } else {
            set_deep_json(&mut nodes[node_idx], &rest[4..], value.clone());
        }
        write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
        return Ok(true);
    }
    set_deep_json(&mut shapes[shape_idx], &rest[2..], value.clone());
    let canonical = with_canonical_component_transforms(&serde_json::json!({ "shapes": shapes }));
    let next_shapes = canonical["shapes"].as_array().unwrap();
    write_drawing_geometry(txn, drawing_map, layer_id, next_shapes, client_id)?;
    Ok(true)
}

fn drawing_indexed_pair_array_key(key: &str) -> Option<&'static str> {
    match key {
        "anchorsById" | "anchorOrder" => Some("anchors"),
        "guidesById" | "guideOrder" => Some("guides"),
        _ => None,
    }
}

fn order_array_key(key: &str) -> Option<&'static str> {
    match key {
        "anchorOrder" => Some("anchors"),
        "guideOrder" => Some("guides"),
        "featureOrder" => Some("features"),
        "glyphOrder" => Some("glyphs"),
        "layerOrder" => Some("layers"),
        _ => None,
    }
}

fn indexed_entry_fields(
    array_key: &str,
    id: &str,
    value: &JsonValue,
    path_str: &str,
) -> Result<JsonMap<String, JsonValue>, String> {
    if array_key == "features" {
        if let Some(arr) = value.as_array() {
            let tag = arr.first().filter(|v| !v.is_null());
            let code = arr.get(1).filter(|v| !v.is_null());
            if tag.is_none() {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no tag".to_string(),
                );
            }
            if code.is_none() {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no code".to_string(),
                );
            }
            let mut m = JsonMap::new();
            m.insert("id".into(), JsonValue::String(id.to_string()));
            m.insert("tag".into(), tag.unwrap().clone());
            m.insert("code".into(), code.unwrap().clone());
            return Ok(m);
        }
        if let Some(obj) = value.as_object() {
            if obj.get("tag").map_or(true, JsonValue::is_null) {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no tag".to_string(),
                );
            }
            if obj.get("code").map_or(true, JsonValue::is_null) {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no code".to_string(),
                );
            }
            let mut m = obj.clone();
            m.insert("id".into(), JsonValue::String(id.to_string()));
            return Ok(m);
        }
        return Err(format!(
            "MISSING_DRAWING:Cannot write {path_str}: feature entry must be a [tag, code] pair or object."
        ));
    }
    let Some(obj) = value.as_object() else {
        return Err(format!(
            "MISSING_DRAWING:Cannot write {path_str}: {array_key} entry must be an object."
        ));
    };
    let mut m = obj.clone();
    m.insert("id".into(), JsonValue::String(id.to_string()));
    Ok(m)
}

fn assert_order_write_only_reorders(
    txn: &impl ReadTxn,
    owner: &yrs::MapRef,
    order_key: &str,
    next_ids: &[String],
) -> Result<(), String> {
    let Some(array_key) = order_array_key(order_key) else {
        return Ok(());
    };
    let Some((by_id_key, _)) = indexed_pair_keys(array_key) else {
        return Ok(());
    };
    let Some(YValue::YMap(by_id)) = owner.get(txn, by_id_key) else {
        return Ok(());
    };
    let mut seen = HashSet::with_capacity(next_ids.len());
    for id in next_ids {
        if !seen.insert(id.as_str()) {
            return Err(format!(
                "MISSING_DRAWING:Cannot write {order_key}: may only reorder the {array_key} (repeats {id})."
            ));
        }
        if !by_id.contains_key(txn, id.as_str()) {
            return Err(format!(
                "MISSING_DRAWING:Cannot write {order_key}: may only reorder the {array_key} (adds {id})."
            ));
        }
    }
    for k in by_id.keys(txn) {
        if !seen.contains(k) {
            return Err(format!(
                "MISSING_DRAWING:Cannot write {order_key}: may only reorder the {array_key} (drops {k})."
            ));
        }
    }
    Ok(())
}

/// Canonical `setYPath` executed directly on `yrs::Doc`.
/// Returns any late child map paths created inside an existing drawing.
pub fn set_ypath(
    txn: &mut yrs::TransactionMut,
    root: &yrs::MapRef,
    raw_path: &[JsonValue],
    value: Option<&JsonValue>,
    insert: bool,
) -> Result<Vec<String>, String> {
    if raw_path.is_empty() {
        return Ok(Vec::new());
    }
    let path: Vec<PathSeg> = raw_path.iter().map(coerce_numeric_segment).collect();
    let path_str = path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".");
    let mut late_maps = Vec::new();

    let located = locate_drawing_map(txn, root, &path, true)?;
    if let Some((ref drawing_map, ref drawing_id, rest_start)) = located {
        let rest = &path[rest_start..];
        if rest.len() == 1 {
            let key = rest[0].as_str();
            if RESTING_DRAWING_IDENTITY_KEYS.contains(&key.as_str()) {
                let val = value.unwrap_or(&JsonValue::Null);
                if check_drawing_identity_leaf_write(txn, drawing_map, drawing_id, &key, val)? {
                    return Ok(late_maps);
                }
            }
        }
        if let Some(val) = value {
            if write_normalized_shape_path(txn, drawing_map, drawing_id, rest, val, insert)? {
                return Ok(late_maps);
            }
        }
    }

    // Navigate to parent of target
    let mut cur = RawYContainer::Map(root.clone());
    let mut i = 0usize;
    while i < path.len() - 1 {
        let seg = &path[i];
        let seg_str = seg.as_str();
        match cur {
            RawYContainer::Map(map) => {
                if let (PathSeg::Key(key), Some((by_id_key, order_key))) =
                    (seg, indexed_pair_keys(&seg_str))
                {
                    let existing_by_id = match map.get(txn, by_id_key) {
                        Some(YValue::YMap(m)) => Some(m),
                        _ => None,
                    };
                    if existing_by_id.is_none() {
                        if let Some(YValue::YArray(flat_arr)) = map.get(txn, key.as_str()) {
                            cur = RawYContainer::Arr(flat_arr);
                            i += 1;
                            continue;
                        }
                        if matches!(key.as_str(), "anchors" | "guides") && !is_drawing_ymap(txn, &map)
                        {
                            let created =
                                map.insert(txn, key.as_str(), ArrayPrelim::from(Vec::<Any>::new()));
                            cur = RawYContainer::Arr(created);
                            i += 1;
                            continue;
                        }
                    }
                    let is_font_features_root = key == "features" && i == 0;
                    if !is_font_features_root {
                        let by_id = match existing_by_id {
                            Some(m) => m,
                            None => {
                                if matches!(map.get(txn, order_key), Some(_)) {
                                    return Err(format!(
                                        "MISSING_DRAWING:{order_key} is stored, but {by_id_key} is missing."
                                    ));
                                }
                                late_maps.push(by_id_key.to_string());
                                let m = map.insert(txn, by_id_key, MapPrelim::<Any>::new());
                                map.insert(txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
                                m
                            }
                        };
                        let Some(YValue::YArray(order)) = map.get(txn, order_key) else {
                            return Err(format!(
                                "MISSING_DRAWING:Cannot write {path_str}: {key} has no order."
                            ));
                        };
                        let next_seg = &path[i + 1];
                        let entry_is_target = i + 2 >= path.len();
                        match next_seg {
                            PathSeg::Index(idx) => {
                                let _ = read_keyed_pair_ids(txn, &by_id, &order, key)
                                    .map_err(|e| e.prefixed())?;
                                tidy_indexed_order(txn, &by_id, &order);
                                let cur_len = order.len(txn) as usize;
                                if entry_is_target {
                                    let val = value.unwrap_or(&JsonValue::Null);
                                    if insert || *idx >= cur_len {
                                        let new_id = if key == "features" {
                                            val.get("id")
                                                .and_then(JsonValue::as_str)
                                                .filter(|s| !s.is_empty())
                                                .map(str::to_string)
                                                .unwrap_or_else(generate_stable_id)
                                        } else {
                                            let Some(id_str) = val
                                                .get("id")
                                                .and_then(JsonValue::as_str)
                                                .filter(|s| !s.is_empty())
                                            else {
                                                return Err(format!(
                                                    "RESTING_WRITE:Cannot write {path_str}: {key} entry has no id."
                                                ));
                                            };
                                            id_str.to_string()
                                        };
                                        if by_id.contains_key(txn, &new_id) {
                                            return Err(format!(
                                                "RESTING_WRITE:Cannot write {path_str}: {key} entry “{new_id}” is already in the list."
                                            ));
                                        }
                                        let fields =
                                            indexed_entry_fields(key, &new_id, val, &path_str)?;
                                        crate::ydoc::insert_json_as_ytype(
                                            txn,
                                            &by_id,
                                            &new_id,
                                            &JsonValue::Object(fields),
                                        );
                                        let insert_idx = (*idx).min(cur_len) as u32;
                                        order.insert(txn, insert_idx, Any::String(new_id.into()));
                                        return Ok(late_maps);
                                    }
                                    let Some(YValue::Any(Any::String(entry_id))) =
                                        order.get(txn, *idx as u32)
                                    else {
                                        return Err(format!(
                                            "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry {idx}."
                                        ));
                                    };
                                    let entry_id_str = entry_id.to_string();
                                    if key != "features" {
                                        let Some(written_id) = val
                                            .get("id")
                                            .and_then(JsonValue::as_str)
                                            .filter(|s| !s.is_empty())
                                        else {
                                            return Err(format!(
                                                "RESTING_WRITE:Cannot write {path_str}: {key} entry has no id."
                                            ));
                                        };
                                        if written_id != entry_id_str {
                                            if by_id.contains_key(txn, written_id) {
                                                return Err(format!(
                                                    "RESTING_WRITE:Cannot write {path_str}: {key} entry “{written_id}” is stored at another place."
                                                ));
                                            }
                                            let fields = indexed_entry_fields(
                                                key,
                                                written_id,
                                                val,
                                                &path_str,
                                            )?;
                                            crate::ydoc::insert_json_as_ytype(
                                                txn,
                                                &by_id,
                                                written_id,
                                                &JsonValue::Object(fields),
                                            );
                                            order.insert(
                                                txn,
                                                *idx as u32,
                                                Any::String(written_id.into()),
                                            );
                                            return Ok(late_maps);
                                        }
                                    }
                                    let Some(YValue::YMap(entry_map)) =
                                        by_id.get(txn, &entry_id_str)
                                    else {
                                        return Err(format!(
                                            "MISSING_DRAWING:The {key} are damaged in the document: entry “{entry_id_str}” is not a map."
                                        ));
                                    };
                                    let fields =
                                        indexed_entry_fields(key, &entry_id_str, val, &path_str)?;
                                    replace_ymap_contents(txn, &entry_map, &fields)?;
                                    return Ok(late_maps);
                                }
                                if *idx >= cur_len {
                                    return Err(format!(
                                        "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry {idx}."
                                    ));
                                }
                                let Some(YValue::Any(Any::String(entry_id))) =
                                    order.get(txn, *idx as u32)
                                else {
                                    return Err(format!(
                                        "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry {idx}."
                                    ));
                                };
                                cur = match by_id.get(txn, entry_id.as_ref()) {
                                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                                    _ => {
                                        return Err(format!(
                                            "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry {idx}."
                                        ));
                                    }
                                };
                                i += 2;
                                continue;
                            }
                            PathSeg::Key(id) => {
                                let Some(entry_val) = by_id.get(txn, id.as_str()) else {
                                    return Err(format!(
                                        "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry “{id}”."
                                    ));
                                };
                                if entry_is_target {
                                    let YValue::YMap(entry_map) = entry_val else {
                                        return Err(format!(
                                            "MISSING_DRAWING:The {key} are damaged in the document: entry “{id}” is not a map."
                                        ));
                                    };
                                    let val = value.unwrap_or(&JsonValue::Null);
                                    if key != "features" {
                                        let written_id = val
                                            .get("id")
                                            .and_then(JsonValue::as_str);
                                        if written_id != Some(id.as_str()) {
                                            return Err(format!(
                                                "RESTING_WRITE:Cannot write {path_str}: {key} entry must be a map whose id is “{id}”."
                                            ));
                                        }
                                    }
                                    let fields = indexed_entry_fields(key, id, val, &path_str)?;
                                    replace_ymap_contents(txn, &entry_map, &fields)?;
                                    return Ok(late_maps);
                                }
                                cur = match entry_val {
                                    YValue::YMap(m) => RawYContainer::Map(m),
                                    YValue::YArray(a) => RawYContainer::Arr(a),
                                    _ => {
                                        return Err(format!(
                                            "TYPE:Cannot write {path_str}: entry “{id}” is not a container."
                                        ));
                                    }
                                };
                                i += 2;
                                continue;
                            }
                        }
                    }
                }

                if map.contains_key(txn, "tag")
                    && map.contains_key(txn, "code")
                    && matches!(seg_str.as_str(), "0" | "1" | "tag" | "code")
                {
                    let field = if seg_str == "0" || seg_str == "tag" {
                        "tag"
                    } else {
                        "code"
                    };
                    cur = match map.get(txn, field) {
                        Some(YValue::YMap(m)) => RawYContainer::Map(m),
                        Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                        Some(_) => {
                            return Err(format!(
                                "TYPE:Cannot write {path_str}: feature {field} is a value, not a container."
                            ));
                        }
                        None => {
                            return Err(format!(
                                "MISSING_DRAWING:Cannot write {path_str}: the feature has no {field}."
                            ));
                        }
                    };
                    i += 1;
                    continue;
                }

                if map.get(txn, &seg_str).is_none() {
                    if let Some((ref d_map, _, _)) = located {
                        if d_map == &map {
                            if let Some(arr_key) = drawing_indexed_pair_array_key(&seg_str) {
                                let (by_id_key, order_key) = indexed_pair_keys(arr_key).unwrap();
                                if by_id_key == seg_str {
                                    return Err(format!(
                                        "MISSING_DRAWING:Cannot write {path_str}: {seg_str} has no entry “{}”.",
                                        path[i + 1].as_str()
                                    ));
                                }
                                late_maps.push(by_id_key.to_string());
                                map.insert(txn, by_id_key, MapPrelim::<Any>::new());
                                map.insert(txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
                            }
                        }
                    }
                }

                let is_by_id_parent = i > 0
                    && matches!(
                        path[i - 1].as_str().as_str(),
                        "anchorsById" | "guidesById" | "featuresById"
                    );
                if map.get(txn, &seg_str).is_none() && is_by_id_parent {
                    return Err(format!(
                        "MISSING_DRAWING:Cannot write {path_str}: {} has no entry “{seg_str}”.",
                        path[i - 1].as_str()
                    ));
                }

                cur = match map.get(txn, &seg_str) {
                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                    None => {
                        if let Some((_, _, rest_start)) = located {
                            if i >= rest_start {
                                late_maps.push(
                                    path[rest_start..=i]
                                        .iter()
                                        .map(PathSeg::as_str)
                                        .collect::<Vec<_>>()
                                        .join("."),
                                );
                            }
                        }
                        RawYContainer::Map(map.insert(txn, seg_str.as_str(), MapPrelim::<Any>::new()))
                    }
                    Some(_) => {
                        return Err(format!(
                            "TYPE:Cannot write {path_str}: {} is a value, not a container.",
                            path[..=i].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
                        ));
                    }
                };
                i += 1;
            }
            RawYContainer::Arr(arr) => {
                let PathSeg::Index(idx) = seg else {
                    return Err(format!(
                        "MISSING_DRAWING:Cannot write {path_str}: {} has no entry {}.",
                        path[..i].iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                        seg_str
                    ));
                };
                if *idx >= arr.len(txn) as usize {
                    return Err(format!(
                        "MISSING_DRAWING:Cannot write {path_str}: {} has no entry {idx}.",
                        path[..i].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
                    ));
                }
                cur = match arr.get(txn, *idx as u32) {
                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                    _ => {
                        return Err(format!(
                            "TYPE:Cannot write {path_str}: {} is a value, not a container.",
                            path[..=i].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
                        ));
                    }
                };
                i += 1;
            }
        }
    }

    let last_seg = &path[path.len() - 1];
    let last_str = last_seg.as_str();

    match cur {
        RawYContainer::Map(map) => {
            if last_str == "nodes" {
                return Err(
                    "TYPE:Nested nodes arrays are not a Y.Doc authority. Write geometryTopology and nodePositionsById.".to_string(),
                );
            }
            if let Some((ref d_map, _, _)) = located {
                if d_map == &map && map.get(txn, &last_str).is_none() {
                    if let Some(arr_key) = drawing_indexed_pair_array_key(&last_str) {
                        if matches!(map.get(txn, arr_key), Some(YValue::YArray(_))) {
                            return Err(format!(
                                "MISSING_DRAWING:Cannot write {last_str}: {arr_key} are stored as a flat list."
                            ));
                        }
                        let (by_id_key, order_key) = indexed_pair_keys(arr_key).unwrap();
                        late_maps.push(by_id_key.to_string());
                        map.insert(txn, by_id_key, MapPrelim::<Any>::new());
                        map.insert(txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
                    }
                }
            }
            if let Some(arr_key) = order_array_key(&last_str) {
                if let Some(YValue::YArray(existing_order)) = map.get(txn, &last_str) {
                    let next_ids: Vec<String> = value
                        .and_then(JsonValue::as_array)
                        .map(|arr| {
                            arr.iter()
                                .map(|v| match v {
                                    JsonValue::String(s) => s.clone(),
                                    other => other.to_string(),
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if !matches!(last_str.as_str(), "glyphOrder" | "layerOrder") {
                        if let Some((by_id_key, _)) = indexed_pair_keys(arr_key) {
                            if let Some(YValue::YMap(by_id)) = map.get(txn, by_id_key) {
                                tidy_indexed_order(txn, &by_id, &existing_order);
                            }
                        }
                        assert_order_write_only_reorders(txn, &map, &last_str, &next_ids)?;
                    }
                    let next_vals: Vec<JsonValue> =
                        next_ids.into_iter().map(JsonValue::String).collect();
                    diff_json_array(txn, &existing_order, &next_vals)?;
                    return Ok(late_maps);
                }
            }
            if let Some(val) = value {
                if indexed_pair_keys(&last_str).is_some()
                    && val.is_array()
                    && (last_str == "features"
                        || is_drawing_ymap(txn, &map)
                        || indexed_pair_keys(&last_str)
                            .and_then(|(b, _)| map.get(txn, b))
                            .is_some_and(|v| matches!(v, YValue::YMap(_))))
                {
                    late_maps.extend(apply_indexed_map_array(
                        txn,
                        &map,
                        &last_str,
                        val.as_array().unwrap(),
                    )?);
                    return Ok(late_maps);
                }
                if last_str == "codepoints" && val.is_array() {
                    let items: Vec<String> = val
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| match v {
                            JsonValue::String(s) => s.clone(),
                            JsonValue::Number(n) => n.to_string(),
                            other => other.to_string(),
                        })
                        .collect();
                    write_membership_map(txn, &map, "codepoints", &items);
                    return Ok(late_maps);
                }
                if MEMBERSHIP_DICT_KEYS.contains(&last_str.as_str()) && val.is_object() {
                    write_kern_groups_map(txn, &map, &last_str, val.as_object().unwrap());
                    return Ok(late_maps);
                }
                if val.is_array()
                    && path.len() >= 2
                    && MEMBERSHIP_DICT_KEYS.contains(&path[path.len() - 2].as_str().as_str())
                {
                    let items: Vec<String> = val
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| match v {
                            JsonValue::String(s) => s.clone(),
                            JsonValue::Number(n) => n.to_string(),
                            other => other.to_string(),
                        })
                        .collect();
                    write_membership_map(txn, &map, &last_str, &items);
                    return Ok(late_maps);
                }
                if let PathSeg::Index(idx) = last_seg {
                    let is_cp = path.len() >= 2 && path[path.len() - 2].as_str() == "codepoints";
                    let is_dict = path.len() >= 3
                        && MEMBERSHIP_DICT_KEYS.contains(&path[path.len() - 3].as_str().as_str());
                    if is_cp || is_dict {
                        let mut items: Vec<String> =
                            crate::ydoc_read::membership_map_to_array(txn, &map, is_cp)
                                .as_array()
                                .map(|a| {
                                    a.iter()
                                        .map(|v| match v {
                                            JsonValue::String(s) => s.clone(),
                                            JsonValue::Number(n) => n.to_string(),
                                            other => other.to_string(),
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                        let val_str = match val {
                            JsonValue::String(s) => s.clone(),
                            JsonValue::Number(n) => n.to_string(),
                            other => other.to_string(),
                        };
                        if *idx < items.len() {
                            items[*idx] = val_str;
                        } else if *idx == items.len() {
                            items.push(val_str);
                        }
                        let want: HashSet<&str> = items.iter().map(String::as_str).collect();
                        let stale: Vec<String> = map
                            .keys(txn)
                            .filter(|k| !want.contains(*k))
                            .map(str::to_string)
                            .collect();
                        for k in stale {
                            map.remove(txn, &k);
                        }
                        for item in &items {
                            if map.get(txn, item.as_str()) != Some(YValue::Any(Any::Bool(true))) {
                                map.insert(txn, item.as_str(), true);
                            }
                        }
                        return Ok(late_maps);
                    }
                }
                if map.contains_key(txn, "tag")
                    && map.contains_key(txn, "code")
                    && matches!(last_str.as_str(), "0" | "1" | "tag" | "code")
                {
                    let field = if last_str == "0" || last_str == "tag" {
                        "tag"
                    } else {
                        "code"
                    };
                    match map.get(txn, field) {
                        Some(YValue::YMap(em)) if val.is_object() => {
                            replace_ymap_contents(txn, &em, val.as_object().unwrap())?;
                        }
                        Some(ev) if json_values_equal(&yval_to_json(txn, ev.clone()), val) => {}
                        _ => {
                            replace_json_map_entry(txn, &map, field, val)?;
                        }
                    }
                    return Ok(late_maps);
                }
                if path.len() >= 2 && path[path.len() - 2].as_str() == "layers" {
                    let Some(obj) = val.as_object() else {
                        return Err(
                            "RESTING_WRITE:drawing is not a plain object".to_string(),
                        );
                    };
                    if let Some(YValue::YMap(existing_drawing)) = map.get(txn, &last_str) {
                        if obj.contains_key("master")
                            && obj.contains_key("shapes")
                            && !obj.contains_key("width")
                        {
                            return Err("RESTING_WRITE:drawing has no width".to_string());
                        }
                        let is_bg = obj
                            .get("is_background")
                            .and_then(JsonValue::as_bool)
                            .unwrap_or_else(|| {
                                existing_drawing.get(txn, "is_background")
                                    == Some(YValue::Any(Any::Bool(true)))
                            });
                        if let Some(w) = obj.get("width") {
                            if !w.as_f64().is_some_and(f64::is_finite) {
                                return Err(format!(
                                    "RESTING_WRITE:drawing “{last_str}” width is not a finite number"
                                ));
                            }
                        }
                        if let Some(m) = obj.get("master") {
                            crate::ydoc_write::validate_station_link(&last_str, m, is_bg)
                                .map_err(|e| format!("RESTING_WRITE:{e}"))?;
                        }
                        if let Some(id_val) = obj.get("id") {
                            if id_val.as_str() != Some(last_str.as_str()) {
                                return Err(format!(
                                    "RESTING_WRITE:drawing id “{id_val}” does not match its key “{last_str}”"
                                ));
                            }
                        }
                        late_maps.extend(merge_drawing_delta_into_ymap(
                            txn,
                            &existing_drawing,
                            obj,
                        )?);
                        return Ok(late_maps);
                    } else {
                        if obj.get("id").and_then(JsonValue::as_str) != Some(last_str.as_str()) {
                            return Err(format!(
                                "RESTING_WRITE:drawing id “{}” does not match its key “{last_str}”",
                                obj.get("id").unwrap_or(&JsonValue::Null)
                            ));
                        }
                        if !obj.contains_key("master") {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{last_str}” has no station link"
                            ));
                        }
                        crate::ydoc_write::validate_drawing_identity(&last_str, val)
                            .map_err(|e| format!("RESTING_WRITE:{e}"))?;
                        let dm: yrs::MapRef = map.insert(txn, last_str.as_str(), MapPrelim::<Any>::new());
                        let mut clean = obj.clone();
                        for rk in RESTING_DRAWING_RUNTIME_KEYS {
                            clean.remove(*rk);
                        }
                        let shapes = clean
                            .remove("shapes")
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default();
                        let anchors = clean
                            .remove("anchors")
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default();
                        let guides = clean
                            .remove("guides")
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default();
                        let fs = clean.remove(DRAWING_FORMAT_SPECIFIC_KEY);
                        for (k, v) in &clean {
                            set_json_map_entry(txn, &dm, k, v)?;
                        }
                        let canonical = with_canonical_component_transforms(
                            &serde_json::json!({ "shapes": shapes }),
                        );
                        write_drawing_geometry(
                            txn,
                            &dm,
                            &last_str,
                            canonical["shapes"].as_array().unwrap(),
                            txn.doc().client_id(),
                        )?;
                        apply_indexed_map_array(txn, &dm, "anchors", &anchors)?;
                        apply_indexed_map_array(txn, &dm, "guides", &guides)?;
                        write_drawing_format_specific(txn, &dm, fs.as_ref())?;
                        return Ok(late_maps);
                    }
                }
                if path.len() >= 2
                    && matches!(
                        path[path.len() - 2].as_str().as_str(),
                        "anchorsById" | "guidesById"
                    )
                {
                    let valid = val
                        .as_object()
                        .and_then(|o| o.get("id"))
                        .and_then(JsonValue::as_str)
                        == Some(last_str.as_str());
                    if !valid {
                        return Err(format!(
                            "RESTING_WRITE:{} entry “{last_str}” must be a map whose id is “{last_str}”",
                            path[path.len() - 2].as_str()
                        ));
                    }
                }
                if path.len() >= 2
                    && matches!(
                        path[path.len() - 2].as_str().as_str(),
                        "anchorsById" | "guidesById" | "featuresById"
                    )
                    && map.get(txn, &last_str).is_none()
                {
                    return Err(format!(
                        "MISSING_DRAWING:Cannot write {path_str}: a new entry is added with its place in the order, not into {} alone.",
                        path[path.len() - 2].as_str()
                    ));
                }
                if let Some((ref d_map, _, _)) = located {
                    if d_map == &map && last_str == DRAWING_FORMAT_SPECIFIC_KEY {
                        if write_drawing_format_specific(txn, &map, Some(val))? {
                            late_maps.push(DRAWING_FORMAT_SPECIFIC_KEY.to_string());
                        }
                        return Ok(late_maps);
                    }
                }
                match map.get(txn, &last_str) {
                    Some(YValue::YArray(existing_arr)) if val.is_array() => {
                        let next_arr = val.as_array().unwrap();
                        if ATOMIC_TUPLE_ARRAY_KEYS.contains(&last_str.as_str()) {
                            let cur_j = yval_to_json(txn, YValue::YArray(existing_arr));
                            if !json_values_equal(&cur_j, val) {
                                let new_arr: yrs::ArrayRef = map.insert(
                                    txn,
                                    last_str.as_str(),
                                    ArrayPrelim::from(Vec::<Any>::new()),
                                );
                                fill_json_array(txn, &new_arr, next_arr)?;
                            }
                        } else {
                            diff_json_array(txn, &existing_arr, next_arr)?;
                        }
                    }
                    Some(YValue::YMap(existing_map)) if val.is_object() => {
                        replace_ymap_contents(txn, &existing_map, val.as_object().unwrap())?;
                    }
                    Some(existing_val)
                        if !matches!(existing_val, YValue::YMap(_) | YValue::YArray(_))
                            && json_values_equal(&yval_to_json(txn, existing_val.clone()), val) => {}
                    _ => {
                        replace_json_map_entry(txn, &map, &last_str, val)?;
                    }
                }
            } else {
                if let Some((ref d_map, _, _)) = located {
                    if d_map == &map && last_str == DRAWING_FORMAT_SPECIFIC_KEY {
                        write_drawing_format_specific(txn, &map, None)?;
                        return Ok(late_maps);
                    }
                }
                map.remove(txn, &last_str);
            }
        }
        RawYContainer::Arr(arr) => {
            let PathSeg::Index(idx) = last_seg else {
                return Err(format!(
                    "MISSING_DRAWING:Cannot write {path_str}: index {last_str} is outside the list."
                ));
            };
            let len = arr.len(txn) as usize;
            if *idx > len {
                return Err(format!(
                    "MISSING_DRAWING:Cannot write {path_str}: index {idx} is outside the list."
                ));
            }
            let val = value.unwrap_or(&JsonValue::Null);
            if insert || *idx == len {
                crate::ydoc_write::insert_json_array_value(txn, &arr, *idx as u32, val)?;
            } else {
                match arr.get(txn, *idx as u32) {
                    Some(YValue::YMap(em)) if val.is_object() => {
                        replace_ymap_contents(txn, &em, val.as_object().unwrap())?;
                    }
                    Some(ev) if json_values_equal(&yval_to_json(txn, ev.clone()), val) => {}
                    _ => {
                        arr.remove(txn, *idx as u32);
                        crate::ydoc_write::insert_json_array_value(txn, &arr, *idx as u32, val)?;
                    }
                }
            }
        }
    }
    Ok(late_maps)
}


