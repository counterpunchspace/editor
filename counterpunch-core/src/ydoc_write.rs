//! Canonical Babelfont ↔ `yrs::Doc` writing, diffing, and validation helpers.
//!
//! Shared between the browser (`babelfont-fontc-build` WASM worker & main-thread
//! `YRS_DOC_ARENA`) and standalone `counterpunch-py`, so all writers emit
//! identical CRDT structures (`geometryTopology` / `nodePositionsById` /
//! `shapeDataById`, `*ById` / `*Order` indexed collections, LCS array diffs,
//! in-place map merges, and atomic tuple-array replacements).

use crate::drawing_geometry::{
    decode_geometry_topology, encode_geometry_topology, next_generation,
    reconstruct_shapes_from_geometry, split_shapes_for_ydoc, GeometryReadError,
    DRAWING_GEOMETRY_TOPOLOGY_KEY, DRAWING_NODE_POSITIONS_KEY, DRAWING_SHAPE_DATA_KEY,
};
use crate::ydoc::yval_to_json;
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use yrs::{Any, Array, ArrayPrelim, Map, MapPrelim, ReadTxn};

/// The drawing keys that hold its normalized outline (`drawing-geometry-ydoc.ts`).
pub const DRAWING_GEOMETRY_KEYS: [&str; 3] = [
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    DRAWING_NODE_POSITIONS_KEY,
    DRAWING_SHAPE_DATA_KEY,
];

/// The drawing key holding format-specific data, a keyed child map.
pub const DRAWING_FORMAT_SPECIFIC_KEY: &str = "format_specific";

/// Fixed-arity / positional Babelfont arrays (`(f64, f64)` / `(u16, u16)` /
/// `[u8; 10]` / `Axis.map` / positional `axisRules`).
/// Mutating these in place via `diff_json_array` merges concurrent inserts into
/// over-length `Y.Array`s. Replacing the `Y.Map` key atomically uses LWW so
/// concurrent updates always converge to a single valid `Y.Array`.
pub const ATOMIC_TUPLE_ARRAY_KEYS: &[&str] = &[
    "translation",
    "scale",
    "skew",
    "version",
    "os2_panose",
    "map",
    "axisRules",
];

/// The flat drawing list and the indexed-map pair the Y.Doc stores it as.
pub struct IndexedCollection {
    pub array_key: &'static str,
    pub by_id_key: &'static str,
    pub order_key: &'static str,
}

pub const DRAWING_INDEXED_COLLECTIONS: [IndexedCollection; 2] = [
    IndexedCollection {
        array_key: "anchors",
        by_id_key: "anchorsById",
        order_key: "anchorOrder",
    },
    IndexedCollection {
        array_key: "guides",
        by_id_key: "guidesById",
        order_key: "guideOrder",
    },
];

static GENERATED_ITEM_ID_COUNTER: AtomicU64 = AtomicU64::new(0);
static GENERATED_GEOMETRY_ID_COUNTER: AtomicU64 = AtomicU64::new(0);

// ── Drawing Identity & Indexed Collection Validation ─────────────────────────

pub fn validate_drawing_identity(layer_id: &str, layer_json: &JsonValue) -> Result<(), String> {
    let is_background = layer_json
        .get("is_background")
        .and_then(JsonValue::as_bool)
        == Some(true);
    validate_drawing_identity_as(layer_id, layer_json, is_background)
}

pub fn validate_drawing_identity_as(
    layer_id: &str,
    layer_json: &JsonValue,
    is_background: bool,
) -> Result<(), String> {
    let Some(fields) = layer_json.as_object() else {
        return Err(format!("drawing {layer_id} is not an object"));
    };
    match fields.get("id") {
        Some(JsonValue::String(id)) if id == layer_id => {}
        Some(JsonValue::String(id)) if !id.is_empty() => {
            return Err(format!(
                "drawing {layer_id} carries the id {id:?} of another drawing"
            ));
        }
        Some(_) => return Err(format!("drawing {layer_id} has an invalid id")),
        None => return Err(format!("drawing {layer_id} is missing its id")),
    }
    match fields.get("width") {
        Some(width) if width.as_f64().is_some_and(f64::is_finite) => {}
        Some(width) => {
            return Err(format!(
                "drawing {layer_id} has a width that is not a finite number: {width}"
            ));
        }
        None => return Err(format!("drawing {layer_id} is missing its width")),
    }
    match fields.get("master") {
        None => Ok(()),
        Some(master) => validate_station_link(layer_id, master, is_background),
    }
}

pub fn drawing_station_link(layer_id: &str, layer_json: &JsonValue) -> Result<JsonValue, String> {
    match layer_json.get("master") {
        None => Ok(serde_json::json!({ "type": "FreeFloating" })),
        Some(master) if master.is_object() => Ok(master.clone()),
        Some(_) => Err(format!("drawing {layer_id} master is not a station link")),
    }
}

pub fn validate_station_link(
    layer_id: &str,
    master: &JsonValue,
    is_background: bool,
) -> Result<(), String> {
    let Some(master) = master.as_object() else {
        return Err(format!("drawing {layer_id} master is not a station link"));
    };
    match master.get("type").and_then(JsonValue::as_str) {
        Some("FreeFloating") => Ok(()),
        Some("DefaultForMaster") | Some("AssociatedWithMaster") => {
            match master.get("master").and_then(JsonValue::as_str) {
                Some(station) if !station.is_empty() || is_background => Ok(()),
                _ => Err(format!("drawing {layer_id} master names no station")),
            }
        }
        _ => Err(format!("drawing {layer_id} master has no known type")),
    }
}

pub fn ids_in_order<'a>(
    by_id: &JsonMap<String, JsonValue>,
    order: &'a [JsonValue],
    by_id_key: &str,
    order_key: &str,
) -> Result<Vec<&'a str>, String> {
    let mut listed: HashSet<&str> = HashSet::with_capacity(order.len());
    let mut ids: Vec<&str> = Vec::with_capacity(order.len());
    for id_val in order {
        let id = id_val
            .as_str()
            .ok_or_else(|| format!("{order_key} holds an id that is not a string: {id_val}"))?;
        if !listed.insert(id) || !by_id.contains_key(id) {
            continue;
        }
        ids.push(id);
    }
    if let Some(unlisted) = by_id.keys().find(|id| !listed.contains(id.as_str())) {
        return Err(format!(
            "{by_id_key} holds {unlisted}, which {order_key} does not list"
        ));
    }
    Ok(ids)
}

pub fn items_in_order(
    by_id: &JsonMap<String, JsonValue>,
    order: &[JsonValue],
    by_id_key: &str,
    order_key: &str,
) -> Result<Vec<JsonValue>, String> {
    Ok(ids_in_order(by_id, order, by_id_key, order_key)?
        .into_iter()
        .filter_map(|id| by_id.get(id).cloned())
        .collect())
}

// ── JSON ↔ Yjs Value Diffing & Writing ───────────────────────────────────────

/// JSON equality that treats `434` and `434.0` as the same number, the way
/// a Yjs round trip does.
pub fn json_values_equal(left: &JsonValue, right: &JsonValue) -> bool {
    match (left, right) {
        (JsonValue::Number(left), JsonValue::Number(right)) => left.as_f64() == right.as_f64(),
        (JsonValue::Array(left), JsonValue::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| json_values_equal(left, right))
        }
        (JsonValue::Object(left), JsonValue::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, value)| {
                    right
                        .get(key)
                        .is_some_and(|other| json_values_equal(value, other))
                })
        }
        _ => left == right,
    }
}

pub fn map_entry_equals<T: ReadTxn>(
    txn: &T,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> bool {
    match map.get(txn, key) {
        None => false,
        Some(existing) => json_values_equal(&yval_to_json(txn, existing), value),
    }
}

pub fn invalid_width_write(key: &str, value: &JsonValue) -> Option<String> {
    (key == "width" && !value.as_f64().is_some_and(f64::is_finite)).then(|| {
        format!(
            "Refusing to write a width that is not a finite number: {}",
            value
        )
    })
}

pub fn json_number_to_any(number: &serde_json::Number) -> Result<Any, String> {
    number
        .as_f64()
        .filter(|value| value.is_finite())
        .map(Any::Number)
        .ok_or_else(|| {
            format!(
                "Refusing to write a number that is not a finite f64: {}",
                number
            )
        })
}

fn write_non_object_json_map_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    match value {
        JsonValue::Array(items) => {
            write_json_array_entry(txn, map, key, items)?;
        }
        JsonValue::String(text) => {
            map.insert(txn, key, text.clone());
        }
        JsonValue::Number(number) => {
            map.insert(txn, key, json_number_to_any(number)?);
        }
        JsonValue::Bool(flag) => {
            map.insert(txn, key, *flag);
        }
        JsonValue::Null => {
            map.insert(txn, key, Any::Null);
        }
        JsonValue::Object(_) => unreachable!("objects handled by caller"),
    }
    Ok(())
}

pub fn merge_json_map(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    object: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    for (key, value) in object {
        merge_json_map_entry(txn, map, key, value)?;
    }
    Ok(())
}

pub fn merge_json_map_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    if let Some(error) = invalid_width_write(key, value) {
        return Err(error);
    }
    if !value.is_object() && map_entry_equals(txn, map, key, value) {
        return Ok(());
    }
    if let JsonValue::Object(object) = value {
        if let Some(yrs::types::Value::YMap(existing)) = map.get(txn, key) {
            merge_json_map(txn, &existing, object)?;
        } else {
            set_json_map_entry(txn, map, key, value)?;
        }
        return Ok(());
    }
    write_non_object_json_map_entry(txn, map, key, value)
}

pub fn set_json_map_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    if map_entry_equals(txn, map, key, value) {
        return Ok(());
    }
    if let JsonValue::Object(object) = value {
        map.remove(txn, key);
        let child: yrs::MapRef = map.insert(txn, key, MapPrelim::<Any>::new());
        fill_json_map(txn, &child, object)?;
        return Ok(());
    }
    write_non_object_json_map_entry(txn, map, key, value)
}

pub fn fill_json_map(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    object: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    for (key, value) in object {
        set_json_map_entry(txn, map, key, value)?;
    }
    Ok(())
}

pub fn replace_json_map_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    let JsonValue::Object(object) = value else {
        return merge_json_map_entry(txn, map, key, value);
    };
    let Some(yrs::types::Value::YMap(existing)) = map.get(txn, key) else {
        return set_json_map_entry(txn, map, key, value);
    };
    for (child_key, child_value) in object {
        replace_json_map_entry(txn, &existing, child_key, child_value)?;
    }
    let stale: Vec<String> = existing
        .keys(txn)
        .filter(|child_key| !object.contains_key(*child_key))
        .map(str::to_string)
        .collect();
    for child_key in stale {
        existing.remove(txn, &child_key);
    }
    Ok(())
}

pub fn write_json_array_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    items: &[JsonValue],
) -> Result<(), String> {
    if ATOMIC_TUPLE_ARRAY_KEYS.contains(&key) {
        if map.get(txn, key).is_some()
            && map_entry_equals(txn, map, key, &JsonValue::Array(items.to_vec()))
        {
            return Ok(());
        }
        let child: yrs::ArrayRef = map.insert(txn, key, ArrayPrelim::from(Vec::<Any>::new()));
        return fill_json_array(txn, &child, items);
    }
    if let Some(yrs::types::Value::YArray(existing)) = map.get(txn, key) {
        return diff_json_array(txn, &existing, items);
    }
    let child: yrs::ArrayRef = map.insert(txn, key, ArrayPrelim::from(Vec::<Any>::new()));
    fill_json_array(txn, &child, items)
}

#[derive(Clone, Debug, PartialEq)]
pub enum ArrayEdit {
    Keep,
    Delete,
    Insert(usize),
}

const MAX_LCS_DP_CELLS: usize = 4_000_000;

pub fn array_edits(current: &[JsonValue], next: &[JsonValue]) -> Vec<ArrayEdit> {
    let min_len = current.len().min(next.len());
    let mut prefix = 0;
    while prefix < min_len && json_values_equal(&current[prefix], &next[prefix]) {
        prefix += 1;
    }
    if prefix == current.len() && prefix == next.len() {
        return vec![ArrayEdit::Keep; prefix];
    }
    let mut suffix = 0;
    while suffix < min_len - prefix
        && json_values_equal(
            &current[current.len() - 1 - suffix],
            &next[next.len() - 1 - suffix],
        )
    {
        suffix += 1;
    }

    let m = current.len() - prefix - suffix;
    let n = next.len() - prefix - suffix;
    let mut edits = Vec::with_capacity(prefix + m + n + suffix);
    edits.resize_with(prefix, || ArrayEdit::Keep);

    if m == 0 {
        for j in 0..n {
            edits.push(ArrayEdit::Insert(prefix + j));
        }
    } else if n == 0 {
        for _ in 0..m {
            edits.push(ArrayEdit::Delete);
        }
    } else if m.saturating_mul(n) > MAX_LCS_DP_CELLS {
        for _ in 0..m {
            edits.push(ArrayEdit::Delete);
        }
        for j in 0..n {
            edits.push(ArrayEdit::Insert(prefix + j));
        }
    } else {
        let mut dp = vec![0u32; (m + 1) * (n + 1)];
        let stride = n + 1;
        for i in 1..=m {
            for j in 1..=n {
                dp[i * stride + j] =
                    if json_values_equal(&current[prefix + i - 1], &next[prefix + j - 1]) {
                        dp[(i - 1) * stride + (j - 1)] + 1
                    } else {
                        dp[(i - 1) * stride + j].max(dp[i * stride + (j - 1)])
                    };
            }
        }
        let mut mid = Vec::with_capacity(m.max(n));
        let (mut i, mut j) = (m, n);
        while i > 0 || j > 0 {
            if i > 0 && j > 0 && json_values_equal(&current[prefix + i - 1], &next[prefix + j - 1])
            {
                mid.push(ArrayEdit::Keep);
                i -= 1;
                j -= 1;
            } else if j > 0 && (i == 0 || dp[i * stride + (j - 1)] >= dp[(i - 1) * stride + j]) {
                mid.push(ArrayEdit::Insert(prefix + j - 1));
                j -= 1;
            } else {
                mid.push(ArrayEdit::Delete);
                i -= 1;
            }
        }
        mid.reverse();
        edits.extend(mid);
    }

    edits.resize_with(edits.len() + suffix, || ArrayEdit::Keep);
    edits
}

pub fn diff_json_array(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    next: &[JsonValue],
) -> Result<(), String> {
    let current: Vec<JsonValue> = array
        .iter(txn)
        .map(|value| yval_to_json(txn, value))
        .collect();
    let mut cursor: u32 = 0;
    for edit in array_edits(&current, next) {
        match edit {
            ArrayEdit::Keep => cursor += 1,
            ArrayEdit::Delete => array.remove(txn, cursor),
            ArrayEdit::Insert(index) => {
                insert_json_array_value(txn, array, cursor, &next[index])?;
                cursor += 1;
            }
        }
    }
    Ok(())
}

pub fn push_json_array_value(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    value: &JsonValue,
) -> Result<(), String> {
    insert_json_array_value(txn, array, array.len(txn), value)
}

pub fn insert_json_array_value(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    index: u32,
    value: &JsonValue,
) -> Result<(), String> {
    match value {
        JsonValue::Object(object) => {
            let child: yrs::MapRef = array.insert(txn, index, MapPrelim::<Any>::new());
            fill_json_map(txn, &child, object)?;
        }
        JsonValue::Array(items) => {
            let child: yrs::ArrayRef =
                array.insert(txn, index, ArrayPrelim::from(Vec::<Any>::new()));
            fill_json_array(txn, &child, items)?;
        }
        JsonValue::String(text) => {
            array.insert(txn, index, text.clone());
        }
        JsonValue::Number(number) => {
            array.insert(txn, index, json_number_to_any(number)?);
        }
        JsonValue::Bool(flag) => {
            array.insert(txn, index, *flag);
        }
        JsonValue::Null => {
            array.insert(txn, index, Any::Null);
        }
    }
    Ok(())
}

pub fn fill_json_array(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    items: &[JsonValue],
) -> Result<(), String> {
    for item in items {
        push_json_array_value(txn, array, item)?;
    }
    Ok(())
}

// ── Keyed Array Sync (masters, instances, axes) ──────────────────────────────

pub fn keyed_entry_id<'a>(value: &'a JsonValue, key_field: &str) -> Option<&'a str> {
    value.get(key_field).and_then(JsonValue::as_str)
}

#[derive(Clone, Copy)]
pub enum KeptEntries<'a> {
    Untouched,
    Fields(&'a [&'a str]),
    Merged,
}

pub fn sync_keyed_array(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    next: &[JsonValue],
    key_field: &str,
    kept: KeptEntries<'_>,
) -> Result<(), String> {
    let array = match map.get(txn, key) {
        Some(yrs::types::Value::YArray(array)) => array,
        None => {
            let child: yrs::ArrayRef = map.insert(txn, key, ArrayPrelim::from(Vec::<Any>::new()));
            return fill_json_array(txn, &child, next);
        }
        Some(_) => {
            return Err(format!(
                "Refusing to write {}: the stored entry is not a Y.Array",
                key
            ));
        }
    };
    let id_of = |value: &JsonValue, which: &str| {
        keyed_entry_id(value, key_field)
            .map(|id| JsonValue::String(id.to_string()))
            .ok_or_else(|| {
                format!(
                    "Refusing to write {}: a {} entry has no {}",
                    key, which, key_field
                )
            })
    };
    let current_ids = array
        .iter(txn)
        .map(|value| id_of(&yval_to_json(txn, value), "stored"))
        .collect::<Result<Vec<_>, _>>()?;
    let next_ids = next
        .iter()
        .map(|value| id_of(value, "written"))
        .collect::<Result<Vec<_>, _>>()?;
    let mut cursor: u32 = 0;
    let mut kept_entries: Vec<(u32, usize)> = Vec::new();
    let mut next_index = 0usize;
    for edit in array_edits(&current_ids, &next_ids) {
        match edit {
            ArrayEdit::Keep => {
                kept_entries.push((cursor, next_index));
                next_index += 1;
                cursor += 1;
            }
            ArrayEdit::Delete => array.remove(txn, cursor),
            ArrayEdit::Insert(index) => {
                insert_json_array_value(txn, &array, cursor, &next[index])?;
                next_index = index + 1;
                cursor += 1;
            }
        }
    }
    if matches!(kept, KeptEntries::Untouched) {
        return Ok(());
    }
    for (position, index) in kept_entries {
        let Some(yrs::types::Value::YMap(entry)) = array.get(txn, position) else {
            return Err(format!(
                "Refusing to write {}: the stored entry {} is not a Y.Map",
                key, next_ids[index]
            ));
        };
        let JsonValue::Object(written) = &next[index] else {
            return Err(format!(
                "Refusing to write {}: the written entry {} is not an object",
                key, next_ids[index]
            ));
        };
        match kept {
            KeptEntries::Untouched => {}
            KeptEntries::Merged => merge_json_map(txn, &entry, written)?,
            KeptEntries::Fields(fields) => {
                for field in fields {
                    if let Some(value) = written.get(*field) {
                        merge_json_map_entry(txn, &entry, field, value)?;
                    }
                }
            }
        }
    }
    Ok(())
}

pub fn sync_keyed_array_membership(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    next: &[JsonValue],
) -> Result<(), String> {
    sync_keyed_array(txn, map, key, next, "id", KeptEntries::Untouched)
}

pub fn write_keyed_list_value(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
    key_field: &str,
    kept: KeptEntries<'_>,
) -> Result<(), String> {
    let JsonValue::Array(items) = value else {
        return Err(format!("Refusing to write {}: it is not a list", key));
    };
    sync_keyed_array(txn, map, key, items, key_field, kept)
}

// ── Component Transforms & Drawing Indexed Collections ───────────────────────

fn nonzero_number_or(value: Option<&JsonValue>, fallback: i64) -> JsonValue {
    match value {
        Some(JsonValue::Number(number)) if number.as_f64().is_some_and(|n| n != 0.0) => {
            JsonValue::Number(number.clone())
        }
        _ => JsonValue::from(fallback),
    }
}

fn number_pair_or(value: Option<&JsonValue>, fallback: i64) -> JsonValue {
    let items = value.and_then(JsonValue::as_array);
    JsonValue::Array(vec![
        nonzero_number_or(items.and_then(|items| items.first()), fallback),
        nonzero_number_or(items.and_then(|items| items.get(1)), fallback),
    ])
}

pub fn canonical_component_transform(transform: Option<&JsonValue>) -> JsonValue {
    if let Some(JsonValue::Array(arr)) = transform {
        if arr.len() == 6 {
            let nums: Option<[f64; 6]> = (|| {
                Some([
                    arr[0].as_f64()?,
                    arr[1].as_f64()?,
                    arr[2].as_f64()?,
                    arr[3].as_f64()?,
                    arr[4].as_f64()?,
                    arr[5].as_f64()?,
                ])
            })();
            if let Some(coeffs) = nums {
                if coeffs.iter().all(|v| v.is_finite()) {
                    let Ok(decomposed) =
                        babelfont::DecomposedAffine::try_from(kurbo::Affine::new(coeffs));
                    if let Ok(val) = serde_json::to_value(&decomposed) {
                        return canonical_component_transform(Some(&val));
                    }
                }
            }
        }
    }
    let record = transform.and_then(JsonValue::as_object);
    let skew = match record.and_then(|record| record.get("skew")) {
        Some(skew @ JsonValue::Array(_)) => number_pair_or(Some(skew), 0),
        other => JsonValue::Array(vec![nonzero_number_or(other, 0), JsonValue::from(0)]),
    };
    let order = match record.and_then(|record| record.get("order")) {
        Some(JsonValue::String(order)) if order == "Glyphs" || order == "RestOfTheWorld" => {
            order.clone()
        }
        _ => "RestOfTheWorld".to_string(),
    };
    let mut canonical = JsonMap::new();
    canonical.insert(
        "translation".into(),
        number_pair_or(record.and_then(|record| record.get("translation")), 0),
    );
    canonical.insert(
        "rotation".into(),
        nonzero_number_or(record.and_then(|record| record.get("rotation")), 0),
    );
    canonical.insert(
        "scale".into(),
        number_pair_or(record.and_then(|record| record.get("scale")), 1),
    );
    canonical.insert("skew".into(), skew);
    canonical.insert("order".into(), JsonValue::String(order));
    JsonValue::Object(canonical)
}

pub fn with_canonical_component_transforms(layer_json: &JsonValue) -> JsonValue {
    let mut layer = layer_json.clone();
    if let Some(shapes) = layer.get_mut("shapes").and_then(JsonValue::as_array_mut) {
        for shape in shapes.iter_mut() {
            let Some(shape) = shape.as_object_mut() else {
                continue;
            };
            if !shape.get("reference").is_some_and(JsonValue::is_string) {
                continue;
            }
            let transform = canonical_component_transform(shape.get("transform"));
            shape.insert("transform".into(), transform);
        }
    }
    layer
}

pub fn validate_drawing_for_write(layer_id: &str, layer_json: &JsonValue) -> Result<(), String> {
    if layer_json.get("geometryError").is_some() {
        return Err(format!(
            "Refusing to write drawing {} with a geometry error",
            layer_id
        ));
    }
    validate_drawing_identity(layer_id, layer_json)
        .map_err(|error| format!("Refusing to write {}", error))
}

fn generated_item_id(client_id: u64, layer_id: &str) -> String {
    let counter = GENERATED_ITEM_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{layer_id}-{client_id}-{counter}")
}

pub fn stored_collection_items<T: ReadTxn>(
    txn: &T,
    layer_map: &yrs::MapRef,
    collection: &IndexedCollection,
    layer_id: &str,
) -> Result<Vec<(String, Option<String>)>, String> {
    let item_name = |item: &JsonValue| {
        item.get("name")
            .and_then(JsonValue::as_str)
            .map(str::to_string)
    };
    let damaged = |detail: String| {
        format!(
            "Refusing to write drawing {}: its stored {} are damaged: {}",
            layer_id, collection.array_key, detail
        )
    };
    let mut items = Vec::new();
    match (
        layer_map.get(txn, collection.by_id_key),
        layer_map.get(txn, collection.order_key),
    ) {
        (None, None) => {}
        (Some(by_id), Some(order)) => {
            let JsonValue::Object(by_id) = yval_to_json(txn, by_id) else {
                return Err(damaged(format!("{} is not a map", collection.by_id_key)));
            };
            let JsonValue::Array(order) = yval_to_json(txn, order) else {
                return Err(damaged(format!("{} is not a list", collection.order_key)));
            };
            let ids = ids_in_order(&by_id, &order, collection.by_id_key, collection.order_key)
                .map_err(&damaged)?;
            for id in ids {
                let item = &by_id[id];
                if item.get("id").and_then(JsonValue::as_str) != Some(id) {
                    return Err(damaged(format!(
                        "{}.{} does not store its id",
                        collection.by_id_key, id
                    )));
                }
                items.push((id.to_string(), item_name(item)));
            }
        }
        (Some(_), None) => {
            return Err(damaged(format!(
                "{} is stored without {}",
                collection.by_id_key, collection.order_key
            )));
        }
        (None, Some(_)) => {
            return Err(damaged(format!(
                "{} is stored without {}",
                collection.order_key, collection.by_id_key
            )));
        }
    }
    if let Some(flat) = layer_map.get(txn, collection.array_key) {
        let JsonValue::Array(flat) = yval_to_json(txn, flat) else {
            return Err(damaged(format!(
                "the flat {} entry is not a list",
                collection.array_key
            )));
        };
        items.extend(flat.iter().filter_map(|item| {
            let id = item.get("id").and_then(JsonValue::as_str)?;
            Some((id.to_string(), item_name(item)))
        }));
    }
    Ok(items)
}

pub fn tidy_stored_collection_order(
    txn: &mut yrs::TransactionMut,
    layer_map: &yrs::MapRef,
    collection: &IndexedCollection,
) {
    let (Some(yrs::types::Value::YMap(by_id)), Some(yrs::types::Value::YArray(order))) = (
        layer_map.get(txn, collection.by_id_key),
        layer_map.get(txn, collection.order_key),
    ) else {
        return;
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut drop: Vec<u32> = Vec::new();
    for (index, value) in order.iter(txn).enumerate() {
        let yrs::types::Value::Any(Any::String(id)) = value else {
            continue;
        };
        let id = id.to_string();
        if !by_id.contains_key(txn, &id) || !seen.insert(id) {
            drop.push(index as u32);
        }
    }
    for index in drop.into_iter().rev() {
        order.remove(txn, index);
    }
}

pub fn write_collection_as_indexed_map(
    object: &mut JsonMap<String, JsonValue>,
    collection: &IndexedCollection,
    stored: &[(String, Option<String>)],
    client_id: u64,
    layer_id: &str,
    always: bool,
) -> Result<(), String> {
    let items = match object.remove(collection.array_key) {
        Some(JsonValue::Array(items)) => items,
        Some(_) => {
            return Err(format!(
                "Refusing to write drawing {}: {} is not a list",
                layer_id, collection.array_key
            ));
        }
        None if always => Vec::new(),
        None => return Ok(()),
    };
    let mut claimed: HashSet<String> = items
        .iter()
        .filter_map(|item| item.get("id").and_then(JsonValue::as_str))
        .map(str::to_string)
        .collect();
    let mut by_id = JsonMap::new();
    let mut order = Vec::with_capacity(items.len());
    for item in items {
        let JsonValue::Object(mut item) = item else {
            return Err(format!(
                "Refusing to write drawing {}: an item of {} is not an object",
                layer_id, collection.array_key
            ));
        };
        let id = match item.get("id") {
            Some(JsonValue::String(id)) if !id.is_empty() => id.clone(),
            None => {
                let name = item.get("name").and_then(JsonValue::as_str);
                let reused = stored.iter().find(|(id, stored_name)| {
                    name.is_some() && stored_name.as_deref() == name && !claimed.contains(id)
                });
                let id = match reused {
                    Some((id, _)) => id.clone(),
                    None => generated_item_id(client_id, layer_id),
                };
                claimed.insert(id.clone());
                id
            }
            Some(other) => {
                return Err(format!(
                    "Refusing to write drawing {}: an item of {} has an invalid id {}",
                    layer_id, collection.array_key, other
                ));
            }
        };
        item.insert("id".into(), JsonValue::String(id.clone()));
        if by_id.contains_key(&id) {
            return Err(format!(
                "Refusing to write drawing {}: {} entry {} appears twice in the written list",
                layer_id, collection.array_key, id
            ));
        }
        by_id.insert(id.clone(), JsonValue::Object(item));
        order.push(JsonValue::String(id));
    }
    object.insert(collection.by_id_key.into(), JsonValue::Object(by_id));
    object.insert(collection.order_key.into(), JsonValue::Array(order));
    Ok(())
}

// ── Normalized Drawing Geometry Read/Write on Y.Map ──────────────────────────

fn geometry_child_map(
    txn: &mut yrs::TransactionMut,
    layer_map: &yrs::MapRef,
    layer_id: &str,
    key: &str,
    may_create: bool,
) -> Result<yrs::MapRef, String> {
    match layer_map.get(txn, key) {
        Some(yrs::types::Value::YMap(existing)) => Ok(existing),
        Some(_) => Err(format!(
            "Refusing to write drawing {}: its {} is not a map",
            layer_id, key
        )),
        None if may_create => Ok(layer_map.insert(txn, key, MapPrelim::<Any>::new())),
        None => Err(format!(
            "Refusing to write drawing {}: the drawing’s geometry has no {} map",
            layer_id, key
        )),
    }
}

/// Write a drawing's normalized outline (`geometryTopology`, `nodePositionsById`,
/// `shapeDataById`) into `layer_map`.
pub fn write_drawing_geometry(
    txn: &mut yrs::TransactionMut,
    layer_map: &yrs::MapRef,
    layer_id: &str,
    shapes: &[JsonValue],
    client_id: u64,
) -> Result<(), String> {
    let refuse = |error: String| {
        if layer_id.is_empty() {
            error
        } else {
            format!("Refusing to write drawing {}: {}", layer_id, error)
        }
    };
    let stored = match layer_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
        None => None,
        Some(yrs::types::Value::Any(Any::String(raw))) => {
            Some(decode_geometry_topology(&raw).map_err(&refuse)?)
        }
        Some(_) => return Err(refuse("geometryTopology must be a JSON string.".to_string())),
    };
    let mut new_id = || {
        let counter = GENERATED_GEOMETRY_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
        format!("{layer_id}-g{client_id}-{counter}")
    };
    let mut split = split_shapes_for_ydoc(shapes, stored.as_ref(), &mut new_id).map_err(&refuse)?;
    split.topology.g = next_generation(stored.as_ref(), &split.topology.shapes);
    let encoded = encode_geometry_topology(&split.topology).map_err(&refuse)?;
    if layer_map.get(txn, "shapes").is_some() {
        layer_map.remove(txn, "shapes");
    }
    let stored_encoded = match layer_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
        Some(yrs::types::Value::Any(Any::String(raw))) => Some(raw.to_string()),
        _ => None,
    };
    if stored_encoded.as_deref() != Some(encoded.as_str()) {
        layer_map.insert(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY, encoded);
    }
    let may_create = stored.is_none();
    let positions = geometry_child_map(
        txn,
        layer_map,
        layer_id,
        DRAWING_NODE_POSITIONS_KEY,
        may_create,
    )?;
    for (node_id, packed) in split.positions {
        let unchanged = matches!(
            positions.get(txn, &node_id),
            Some(yrs::types::Value::Any(Any::String(current))) if current.as_ref() == packed
        );
        if !unchanged {
            positions.insert(txn, node_id, packed);
        }
    }
    let shape_data =
        geometry_child_map(txn, layer_map, layer_id, DRAWING_SHAPE_DATA_KEY, may_create)?;
    for (shape_id, data) in split.shape_data {
        replace_json_map_entry(txn, &shape_data, &shape_id, &JsonValue::Object(data))?;
    }
    Ok(())
}

fn require_geometry_child_map<T: ReadTxn>(
    txn: &T,
    layer_map: &yrs::MapRef,
    key: &str,
) -> Result<yrs::MapRef, GeometryReadError> {
    match layer_map.get(txn, key) {
        Some(yrs::types::Value::YMap(map)) => Ok(map),
        None => Err(GeometryReadError::Integrity(format!(
            "The drawing’s geometry has no {key} map."
        ))),
        Some(_) => Err(GeometryReadError::Integrity(format!(
            "The drawing’s {key} is not a map."
        ))),
    }
}

/// Read and reconstruct `shapes` from a drawing Y.Map's normalized geometry.
/// Returns `Ok(None)` when the drawing has no `geometryTopology`.
pub fn read_drawing_geometry<T: ReadTxn>(
    txn: &T,
    layer_map: &yrs::MapRef,
) -> Result<Option<Vec<JsonValue>>, GeometryReadError> {
    let Some(raw_topology) = layer_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) else {
        return Ok(None);
    };
    let yrs::types::Value::Any(Any::String(raw_str)) = raw_topology else {
        return Err(GeometryReadError::Type(
            "geometryTopology must be a JSON string.".to_string(),
        ));
    };
    let topology = decode_geometry_topology(&raw_str).map_err(GeometryReadError::Type)?;
    let positions_map = require_geometry_child_map(txn, layer_map, DRAWING_NODE_POSITIONS_KEY)?;
    let shape_data_map = require_geometry_child_map(txn, layer_map, DRAWING_SHAPE_DATA_KEY)?;
    let JsonValue::Object(positions) = crate::ydoc::ymap_to_json(txn, &positions_map) else {
        return Err(GeometryReadError::Integrity(
            "The drawing’s nodePositionsById is not a map.".to_string(),
        ));
    };
    let JsonValue::Object(shape_data) = crate::ydoc::ymap_to_json(txn, &shape_data_map) else {
        return Err(GeometryReadError::Integrity(
            "The drawing’s shapeDataById is not a map.".to_string(),
        ));
    };
    let shapes = reconstruct_shapes_from_geometry(&topology, &positions, &shape_data, false)?;
    Ok(Some(shapes))
}

/// Assert that a drawing's normalized geometry is complete without reconstructing JSON.
pub fn assert_drawing_geometry_complete<T: ReadTxn>(
    txn: &T,
    layer_map: &yrs::MapRef,
) -> Result<(), GeometryReadError> {
    let Some(raw_topology) = layer_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) else {
        return Ok(());
    };
    let yrs::types::Value::Any(Any::String(raw_str)) = raw_topology else {
        return Err(GeometryReadError::Type(
            "geometryTopology must be a JSON string.".to_string(),
        ));
    };
    let topology = decode_geometry_topology(&raw_str).map_err(GeometryReadError::Type)?;
    let positions_map = require_geometry_child_map(txn, layer_map, DRAWING_NODE_POSITIONS_KEY)?;
    let shape_data_map = require_geometry_child_map(txn, layer_map, DRAWING_SHAPE_DATA_KEY)?;
    for shape in &topology.shapes {
        match shape {
            crate::drawing_geometry::TopologyShape::Path { id, n, .. } => {
                if shape_data_map.get(txn, id).is_none() {
                    return Err(GeometryReadError::Integrity(format!(
                        "Missing data for path {id}."
                    )));
                }
                for node_id in n {
                    if positions_map.get(txn, node_id).is_none() {
                        return Err(GeometryReadError::Integrity(format!(
                            "Missing position for node {node_id}."
                        )));
                    }
                }
            }
            crate::drawing_geometry::TopologyShape::Component { id, .. } => {
                if shape_data_map.get(txn, id).is_none() {
                    return Err(GeometryReadError::Integrity(format!(
                        "Missing data for component {id}."
                    )));
                }
            }
        }
    }
    Ok(())
}

// ── Whole Drawing & Glyph Layer Writes ───────────────────────────────────────

pub fn replace_drawing_map_contents(
    txn: &mut yrs::TransactionMut,
    layer_map: &yrs::MapRef,
    object: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    for (key, value) in object {
        replace_json_map_entry(txn, layer_map, key, value)?;
    }
    let stale: Vec<String> = layer_map
        .keys(txn)
        .filter(|key| {
            !object.contains_key(*key)
                && !DRAWING_GEOMETRY_KEYS.contains(key)
                && !key.ends_with("ById")
                && !key.ends_with("Order")
        })
        .map(str::to_string)
        .collect();
    for key in stale {
        layer_map.remove(txn, &key);
    }
    Ok(())
}

pub fn write_drawing(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    layers_map: &yrs::MapRef,
    layer_id: &str,
    layer_json: &JsonValue,
) -> Result<(), String> {
    validate_drawing_for_write(layer_id, layer_json)?;
    let JsonValue::Object(mut object) = with_canonical_component_transforms(layer_json) else {
        return Err(format!(
            "Refusing to write drawing {}: it is not an object",
            layer_id
        ));
    };
    let shapes = match object.remove("shapes") {
        Some(JsonValue::Array(shapes)) => shapes,
        None | Some(JsonValue::Null) => Vec::new(),
        Some(_) => {
            return Err(format!(
                "Refusing to write drawing {}: shapes is not a list",
                layer_id
            ));
        }
    };
    for key in DRAWING_GEOMETRY_KEYS {
        if object.contains_key(key) {
            return Err(format!(
                "Refusing to write drawing {}: it carries the stored geometry key {}",
                layer_id, key
            ));
        }
    }
    match object.get(DRAWING_FORMAT_SPECIFIC_KEY) {
        Some(JsonValue::Object(_)) => {}
        None | Some(JsonValue::Null) => {
            object.insert(
                DRAWING_FORMAT_SPECIFIC_KEY.into(),
                JsonValue::Object(JsonMap::new()),
            );
        }
        Some(_) => {
            return Err(format!(
                "Refusing to write drawing {}: format_specific is not an object",
                layer_id
            ));
        }
    }
    object
        .entry("master")
        .or_insert_with(|| serde_json::json!({ "type": "FreeFloating" }));
    let client_id = txn.doc().client_id();
    let layer_map = match layers_map.get(txn, layer_id) {
        Some(yrs::types::Value::YMap(layer_map)) => {
            for collection in &DRAWING_INDEXED_COLLECTIONS {
                let stored = stored_collection_items(txn, &layer_map, collection, layer_id)?;
                tidy_stored_collection_order(txn, &layer_map, collection);
                write_collection_as_indexed_map(
                    &mut object,
                    collection,
                    &stored,
                    client_id,
                    layer_id,
                    true,
                )?;
                if layer_map.get(txn, collection.array_key).is_some() {
                    layer_map.remove(txn, collection.array_key);
                }
            }
            replace_drawing_map_contents(txn, &layer_map, &object)?;
            layer_map
        }
        Some(_) => {
            return Err(format!(
                "Refusing to write drawing {}: the stored drawing is not a map",
                layer_id
            ));
        }
        None => {
            for collection in &DRAWING_INDEXED_COLLECTIONS {
                write_collection_as_indexed_map(
                    &mut object,
                    collection,
                    &[],
                    client_id,
                    layer_id,
                    true,
                )?;
            }
            let layer_map: yrs::MapRef = layers_map.insert(txn, layer_id, MapPrelim::<Any>::new());
            fill_json_map(txn, &layer_map, &object)?;
            layer_map
        }
    };
    write_drawing_geometry(txn, &layer_map, layer_id, &shapes, client_id)?;
    ensure_layer_order_contains(txn, glyph_map, layer_id)
}

pub fn ensure_layer_order_contains(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    layer_id: &str,
) -> Result<(), String> {
    match glyph_map.get(txn, "layerOrder") {
        Some(yrs::types::Value::YArray(order)) => {
            let already_present = (0..order.len(txn)).any(|index| {
                matches!(
                    order.get(txn, index),
                    Some(yrs::types::Value::Any(Any::String(value))) if value.as_ref() == layer_id
                )
            });
            if !already_present {
                order.push_back(txn, layer_id.to_string());
            }
        }
        Some(_) => {
            return Err("layerOrder entry is not a Y.Array".to_string());
        }
        None => {
            let order: yrs::ArrayRef =
                glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(Vec::<Any>::new()));
            order.push_back(txn, layer_id.to_string());
        }
    }
    Ok(())
}

pub fn remove_layer_id_from_order(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    layer_id: &str,
) {
    let Some(yrs::types::Value::YArray(order)) = glyph_map.get(txn, "layerOrder") else {
        return;
    };
    let mut index = 0;
    while index < order.len(txn) {
        let matches_layer = matches!(
            order.get(txn, index),
            Some(yrs::types::Value::Any(Any::String(value))) if value.as_ref() == layer_id
        );
        if matches_layer {
            order.remove(txn, index);
            continue;
        }
        index += 1;
    }
}

pub fn glyph_maps_for_layer_edit<T: ReadTxn>(
    txn: &T,
    font_map: &yrs::MapRef,
    glyph_name: &str,
) -> Result<(yrs::MapRef, yrs::MapRef), String> {
    let glyphs_value = font_map
        .get(txn, "glyphs")
        .ok_or_else(|| "Missing glyphs map in Y.Doc".to_string())?;
    let yrs::types::Value::YMap(glyphs_map) = glyphs_value else {
        return Err("glyphs entry is not a Y.Map".to_string());
    };

    let glyph_value = glyphs_map
        .get(txn, glyph_name)
        .ok_or_else(|| format!("Glyph {} not found in Y.Doc", glyph_name))?;
    let yrs::types::Value::YMap(glyph_map) = glyph_value else {
        return Err(format!("Glyph {} is not stored as a Y.Map", glyph_name));
    };

    let layers_value = glyph_map
        .get(txn, "layers")
        .ok_or_else(|| format!("Glyph {} has no layers map", glyph_name))?;
    let yrs::types::Value::YMap(layers_map) = layers_value else {
        return Err(format!("Glyph {} layers entry is not a Y.Map", glyph_name));
    };

    Ok((glyph_map, layers_map))
}

pub fn glyph_root_maps(txn: &yrs::TransactionMut) -> Result<(yrs::MapRef, yrs::MapRef), String> {
    let glyph_map = txn
        .get_map("glyph")
        .ok_or_else(|| "Missing glyph root map in glyph shard Y.Doc".to_string())?;
    let layers_value = glyph_map
        .get(txn, "layers")
        .ok_or_else(|| "Glyph shard has no layers map".to_string())?;
    let yrs::types::Value::YMap(layers_map) = layers_value else {
        return Err("Glyph shard layers entry is not a Y.Map".to_string());
    };
    Ok((glyph_map, layers_map))
}

pub fn upsert_layer_on_glyph_root(
    txn: &mut yrs::TransactionMut,
    layer_id: &str,
    layer_json: &JsonValue,
) -> Result<(), String> {
    let (glyph_map, layers_map) = glyph_root_maps(txn)?;
    write_drawing(txn, &glyph_map, &layers_map, layer_id, layer_json)
}

pub fn remove_layer_on_glyph_root(
    txn: &mut yrs::TransactionMut,
    layer_id: &str,
) -> Result<(), String> {
    let (glyph_map, layers_map) = glyph_root_maps(txn)?;
    layers_map.remove(txn, layer_id);
    remove_layer_id_from_order(txn, &glyph_map, layer_id);
    Ok(())
}

pub fn upsert_layer_json(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    glyph_name: &str,
    layer_id: &str,
    layer_json: &JsonValue,
) -> Result<(), String> {
    let (glyph_map, layers_map) = glyph_maps_for_layer_edit(txn, font_map, glyph_name)?;
    write_drawing(txn, &glyph_map, &layers_map, layer_id, layer_json)
}

pub fn remove_layer_json(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    glyph_name: &str,
    layer_id: &str,
) -> Result<(), String> {
    let (glyph_map, layers_map) = glyph_maps_for_layer_edit(txn, font_map, glyph_name)?;
    layers_map.remove(txn, layer_id);
    remove_layer_id_from_order(txn, &glyph_map, layer_id);
    Ok(())
}

// ── Whole Font / Glyph Hydration Writers (jsonToYDoc / jsonToCoreFontMap / fillGlyphYMap) ──

const MEMBERSHIP_DICT_KEYS: [&str; 5] = [
    "first_kern_groups",
    "second_kern_groups",
    "first_kern_groups_rtl",
    "second_kern_groups_rtl",
    "codepointIndex",
];

pub fn write_membership_map(
    txn: &mut yrs::TransactionMut,
    parent: &yrs::MapRef,
    key: &str,
    items: &[String],
) {
    let map: yrs::MapRef = match parent.get(txn, key) {
        Some(yrs::types::Value::YMap(existing)) => existing,
        _ => parent.insert(txn, key, MapPrelim::<Any>::new()),
    };
    let want: HashSet<&str> = items.iter().map(String::as_str).collect();
    let stale: Vec<String> = map
        .keys(txn)
        .filter(|k| !want.contains(*k))
        .map(str::to_string)
        .collect();
    for k in stale {
        map.remove(txn, &k);
    }
    for item in items {
        if map.get(txn, item.as_str()) != Some(yrs::types::Value::Any(Any::Bool(true))) {
            map.insert(txn, item.as_str(), true);
        }
    }
}

pub fn write_kern_groups_map(
    txn: &mut yrs::TransactionMut,
    parent: &yrs::MapRef,
    key: &str,
    groups: &JsonMap<String, JsonValue>,
) {
    let groups_map: yrs::MapRef = match parent.get(txn, key) {
        Some(yrs::types::Value::YMap(existing)) => existing,
        _ => parent.insert(txn, key, MapPrelim::<Any>::new()),
    };
    let stale: Vec<String> = groups_map
        .keys(txn)
        .filter(|k| !groups.contains_key(*k))
        .map(str::to_string)
        .collect();
    for k in stale {
        groups_map.remove(txn, &k);
    }
    for (group_name, members_val) in groups {
        let members: Vec<String> = match members_val {
            JsonValue::Array(arr) => arr
                .iter()
                .map(|v| match v {
                    JsonValue::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .collect(),
            JsonValue::Object(obj) => obj.keys().cloned().collect(),
            _ => Vec::new(),
        };
        write_membership_map(txn, &groups_map, group_name, &members);
    }
}

/// Flatten Babelfont nested or tuple-keyed kerning maps into `{ "left,right": value }`.
pub fn flatten_kerning_map(value: Option<&JsonValue>) -> JsonMap<String, JsonValue> {
    let mut out = JsonMap::new();
    let Some(JsonValue::Object(map)) = value else {
        return out;
    };
    for (k, v) in map {
        match v {
            JsonValue::Number(_) => {
                out.insert(k.clone(), v.clone());
            }
            JsonValue::Object(inner) => {
                for (right, val) in inner {
                    if val.is_number() {
                        out.insert(format!("{k},{right}"), val.clone());
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Populate `glyph_map` from a Babelfont glyph JSON object (`fillGlyphYMap`).
pub fn fill_glyph_ymap(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    glyph_json: &JsonValue,
) -> Result<(), String> {
    let Some(obj) = glyph_json.as_object() else {
        return Err("Glyph JSON must be an object".to_string());
    };
    let mut wrote_layers = false;
    for (gk, gv) in obj {
        if gk == "layers" {
            let layers_map: yrs::MapRef = glyph_map.insert(txn, "layers", MapPrelim::<Any>::new());
            let _layer_order: yrs::ArrayRef =
                glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(Vec::<Any>::new()));
            match gv {
                JsonValue::Array(layers) => {
                    let mut seen_ids = HashSet::new();
                    for drawing_val in layers {
                        let drawing_id = drawing_val
                            .get("id")
                            .and_then(JsonValue::as_str)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                "RESTING_WRITE:drawing id is not a non-empty string".to_string()
                            })?;
                        if !seen_ids.insert(drawing_id.to_string()) {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{drawing_id}” appears twice"
                            ));
                        }
                        if drawing_val.get("master").is_none() {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{drawing_id}” has no station link"
                            ));
                        }
                        write_drawing(txn, glyph_map, &layers_map, drawing_id, drawing_val)?;
                    }
                }
                JsonValue::Object(layers_obj) => {
                    for (drawing_key, drawing_val) in layers_obj {
                        if !drawing_val.is_object() {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{drawing_key}” is not a plain object"
                            ));
                        }
                        let actual_id = drawing_val.get("id").and_then(JsonValue::as_str);
                        if actual_id != Some(drawing_key.as_str()) {
                            return Err(format!(
                                "RESTING_WRITE:drawing id “{}” does not match its key “{drawing_key}”",
                                actual_id.unwrap_or("undefined")
                            ));
                        }
                        if drawing_val.get("master").is_none() {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{drawing_key}” has no station link"
                            ));
                        }
                        write_drawing(txn, glyph_map, &layers_map, drawing_key, drawing_val)?;
                    }
                }
                _ => {}
            }
            wrote_layers = true;
        } else if gk == "codepoints" {
            if let JsonValue::Array(cps) = gv {
                let items: Vec<String> = cps
                    .iter()
                    .map(|v| match v {
                        JsonValue::String(s) => s.clone(),
                        other => other.to_string(),
                    })
                    .collect();
                write_membership_map(txn, glyph_map, "codepoints", &items);
            } else {
                set_json_map_entry(txn, glyph_map, gk, gv)?;
            }
        } else {
            set_json_map_entry(txn, glyph_map, gk, gv)?;
        }
    }
    if !wrote_layers {
        glyph_map.insert(txn, "layers", MapPrelim::<Any>::new());
        glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(Vec::<Any>::new()));
    }
    Ok(())
}

fn write_font_map_common_entry(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<bool, String> {
    if key == "masters" {
        if let JsonValue::Array(stations) = value {
            let normalized: Vec<JsonValue> = stations
                .iter()
                .map(|station| {
                    let Some(obj) = station.as_object() else {
                        return station.clone();
                    };
                    let mut cloned = obj.clone();
                    cloned.insert(
                        "kerning".to_string(),
                        JsonValue::Object(flatten_kerning_map(obj.get("kerning"))),
                    );
                    cloned.insert(
                        "kerning_rtl".to_string(),
                        JsonValue::Object(flatten_kerning_map(obj.get("kerning_rtl"))),
                    );
                    JsonValue::Object(cloned)
                })
                .collect();
            set_json_map_entry(txn, font_map, key, &JsonValue::Array(normalized))?;
            return Ok(true);
        }
    }
    if MEMBERSHIP_DICT_KEYS.contains(&key) {
        if let JsonValue::Object(groups) = value {
            write_kern_groups_map(txn, font_map, key, groups);
            return Ok(true);
        }
    }
    if key == "features" && value.is_object() {
        let feat_map: yrs::MapRef = font_map.insert(txn, "features", MapPrelim::<Any>::new());
        crate::ydoc::sync_features_into_ymap(txn, &feat_map, value);
        return Ok(true);
    }
    Ok(false)
}

/// Populate `font_map` with every non-glyph field plus `glyphOrder` (`jsonToCoreFontMap`).
pub fn json_to_core_font_map(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    json: &JsonValue,
) -> Result<(), String> {
    let Some(obj) = json.as_object() else {
        return Err("Font JSON must be an object".to_string());
    };
    let resident_glyph_names: Vec<String> = match obj.get("glyphs") {
        Some(JsonValue::Array(arr)) => arr
            .iter()
            .filter_map(|g| g.get("name").and_then(JsonValue::as_str))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        Some(JsonValue::Object(map)) => map
            .values()
            .filter_map(|g| g.get("name").and_then(JsonValue::as_str))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };
    let explicit_order: Vec<String> = match obj.get("glyphOrder") {
        Some(JsonValue::Array(arr)) => arr
            .iter()
            .filter_map(|v| match v {
                JsonValue::String(s) if !s.is_empty() => Some(s.clone()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    let glyph_names = if !explicit_order.is_empty()
        && explicit_order.len() >= resident_glyph_names.len()
    {
        explicit_order
    } else {
        resident_glyph_names
    };
    for (key, value) in obj {
        if key == "glyphs" || key == "fontDeps" || key == "glyphOrder" {
            continue;
        }
        if key == "format_specific" {
            if let JsonValue::Object(fs_obj) = value {
                let mut cloned = fs_obj.clone();
                cloned.remove("com.counterpunch.cloud");
                if !cloned.is_empty() {
                    set_json_map_entry(txn, font_map, key, &JsonValue::Object(cloned))?;
                }
                continue;
            }
        }
        if write_font_map_common_entry(txn, font_map, key, value)? {
            continue;
        }
        set_json_map_entry(txn, font_map, key, value)?;
    }
    let glyph_order: yrs::ArrayRef =
        font_map.insert(txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
    for name in glyph_names {
        glyph_order.push_back(txn, name);
    }
    Ok(())
}

/// Populate `font_map` from a full Babelfont Font JSON object (`jsonToYDoc`).
pub fn json_to_ydoc(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    json: &JsonValue,
) -> Result<(), String> {
    let Some(obj) = json.as_object() else {
        return Err("Font JSON must be an object".to_string());
    };
    for (key, value) in obj {
        if key == "glyphs" {
            if let JsonValue::Array(glyphs) = value {
                let glyphs_map: yrs::MapRef =
                    font_map.insert(txn, "glyphs", MapPrelim::<Any>::new());
                let glyph_order: yrs::ArrayRef =
                    font_map.insert(txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
                for glyph_val in glyphs {
                    let name = glyph_val
                        .get("name")
                        .and_then(JsonValue::as_str)
                        .ok_or_else(|| "Glyph is missing string name".to_string())?;
                    let glyph_map: yrs::MapRef =
                        glyphs_map.insert(txn, name, MapPrelim::<Any>::new());
                    fill_glyph_ymap(txn, &glyph_map, glyph_val)?;
                    glyph_order.push_back(txn, name.to_string());
                }
                continue;
            }
        }
        if write_font_map_common_entry(txn, font_map, key, value)? {
            continue;
        }
        set_json_map_entry(txn, font_map, key, value)?;
    }
    Ok(())
}
