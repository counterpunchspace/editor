//! Stateless Yjs v1 binary wire utilities backed by `yrs`.
//!
//! Replaces direct JS `yjs` utility calls (`Y.mergeUpdates`, `Y.decodeUpdate`,
//! `Y.diffUpdate`, `Y.encodeStateVectorFromUpdate`, `Y.getState`, `Y.Skip`)
//! across the browser editor and `counterpunch-py`.

use std::collections::{BTreeSet, HashMap};

use serde::Serialize;
use yrs::block::{
    ClientID, ItemContent, BLOCK_GC_REF_NUMBER, BLOCK_ITEM_ANY_REF_NUMBER,
    BLOCK_ITEM_BINARY_REF_NUMBER, BLOCK_ITEM_DELETED_REF_NUMBER, BLOCK_ITEM_DOC_REF_NUMBER,
    BLOCK_ITEM_EMBED_REF_NUMBER, BLOCK_ITEM_FORMAT_REF_NUMBER, BLOCK_ITEM_JSON_REF_NUMBER,
    BLOCK_ITEM_MOVE_REF_NUMBER, BLOCK_ITEM_STRING_REF_NUMBER, BLOCK_ITEM_TYPE_REF_NUMBER,
    BLOCK_SKIP_REF_NUMBER, HAS_ORIGIN, HAS_PARENT_SUB, HAS_RIGHT_ORIGIN,
};
use yrs::encoding::read::{Cursor, Error as ReadError, Read};
use yrs::types::{
    TYPE_REFS_ARRAY, TYPE_REFS_DOC, TYPE_REFS_MAP, TYPE_REFS_TEXT, TYPE_REFS_XML_ELEMENT,
    TYPE_REFS_XML_FRAGMENT, TYPE_REFS_XML_HOOK, TYPE_REFS_XML_TEXT,
};
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::{DeleteSet, Doc, OffsetKind, ReadTxn, StateVector, Transact};

use crate::update_integrity::assert_update_integrates_on_doc;

/// Encode an empty `yrs::Doc` as Yjs v1 state bytes.
pub fn empty_doc_state_v1() -> Vec<u8> {
    let doc = Doc::new();
    let txn = doc.transact();
    txn.encode_state_as_update_v1(&StateVector::default())
}

/// Merge multiple Yjs v1 updates into a single compressed v1 update.
pub fn merge_updates_v1(updates: &[&[u8]]) -> Result<Vec<u8>, String> {
    if updates.is_empty() {
        return Ok(empty_doc_state_v1());
    }
    if updates.len() == 1 {
        return Ok(updates[0].to_vec());
    }
    yrs::merge_updates_v1(updates).map_err(|e| format!("merge_updates_v1 failed: {e:?}"))
}

/// Encode the Yjs v1 state vector of an encoded v1 update.
pub fn encode_state_vector_from_update_v1(update: &[u8]) -> Result<Vec<u8>, String> {
    yrs::encode_state_vector_from_update_v1(update)
        .map_err(|e| format!("encode_state_vector_from_update_v1 failed: {e:?}"))
}

/// Compute a Yjs v1 diff update relative to an encoded v1 state vector.
pub fn diff_updates_v1(update: &[u8], state_vector: &[u8]) -> Result<Vec<u8>, String> {
    yrs::diff_updates_v1(update, state_vector)
        .map_err(|e| format!("diff_updates_v1 failed: {e:?}"))
}

/// Summary of a Yjs v1 update's structs, client clock bounds, parent_subs, and delete ranges.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInspection {
    pub struct_count: u32,
    pub min_clocks: HashMap<u64, u32>,
    pub max_clocks: HashMap<u64, u32>,
    pub clients: Vec<u64>,
    pub parent_subs: Vec<String>,
    pub delete_ranges: Vec<(u64, u32, u32)>,
}

const MAX_SKIP_ANY_DEPTH: usize = 128;

fn skip_any<R: Read>(decoder: &mut R, depth: usize) -> Result<(), ReadError> {
    if depth >= MAX_SKIP_ANY_DEPTH {
        return Err(ReadError::UnexpectedValue);
    }
    let tag = decoder.read_u8()?;
    match tag {
        127 | 126 | 121 | 120 => Ok(()),
        125 => {
            let _: i64 = decoder.read_var()?;
            Ok(())
        }
        124 => {
            let _ = decoder.read_f32()?;
            Ok(())
        }
        123 => {
            let _ = decoder.read_f64()?;
            Ok(())
        }
        122 => {
            let _ = decoder.read_i64()?;
            Ok(())
        }
        119 | 116 => {
            let _ = decoder.read_buf()?;
            Ok(())
        }
        118 => {
            let len: u32 = decoder.read_var()?;
            for _ in 0..len {
                let _ = decoder.read_buf()?;
                skip_any(decoder, depth + 1)?;
            }
            Ok(())
        }
        117 => {
            let len: u32 = decoder.read_var()?;
            for _ in 0..len {
                skip_any(decoder, depth + 1)?;
            }
            Ok(())
        }
        _ => Err(ReadError::UnexpectedValue),
    }
}

fn skip_item_content_and_len<D: Decoder>(decoder: &mut D, info: u8) -> Result<u32, ReadError> {
    match info & 0b0001_1111 {
        BLOCK_ITEM_DELETED_REF_NUMBER => decoder.read_len(),
        BLOCK_ITEM_JSON_REF_NUMBER => {
            let len: u32 = decoder.read_len()?;
            for _ in 0..len {
                let _ = decoder.read_string()?;
            }
            Ok(len)
        }
        BLOCK_ITEM_BINARY_REF_NUMBER => {
            let _ = decoder.read_buf()?;
            Ok(1)
        }
        BLOCK_ITEM_STRING_REF_NUMBER => {
            let s = decoder.read_string()?;
            Ok(s.encode_utf16().count() as u32)
        }
        BLOCK_ITEM_EMBED_REF_NUMBER => {
            let _ = decoder.read_json()?;
            Ok(1)
        }
        BLOCK_ITEM_FORMAT_REF_NUMBER => {
            let _ = decoder.read_key()?;
            let _ = decoder.read_json()?;
            Ok(1)
        }
        BLOCK_ITEM_TYPE_REF_NUMBER => {
            let type_ref = decoder.read_type_ref()?;
            match type_ref {
                TYPE_REFS_ARRAY | TYPE_REFS_MAP | TYPE_REFS_TEXT | TYPE_REFS_XML_FRAGMENT
                | TYPE_REFS_DOC => Ok(1),
                TYPE_REFS_XML_ELEMENT | TYPE_REFS_XML_HOOK => {
                    let _ = decoder.read_key()?;
                    Ok(1)
                }
                TYPE_REFS_XML_TEXT => Ok(1),
                _ => Err(ReadError::UnexpectedValue),
            }
        }
        BLOCK_ITEM_ANY_REF_NUMBER => {
            let len: u32 = decoder.read_len()?;
            for _ in 0..len {
                skip_any(decoder, 0)?;
            }
            Ok(len)
        }
        BLOCK_ITEM_DOC_REF_NUMBER => {
            let _ = decoder.read_string()?;
            let _ = decoder.read_any()?;
            Ok(1)
        }
        BLOCK_ITEM_MOVE_REF_NUMBER => {
            let content = ItemContent::decode(decoder, info)?;
            Ok(content.len(OffsetKind::Utf16))
        }
        _ => Err(ReadError::UnexpectedValue),
    }
}

/// Inspect a Yjs v1 binary update without constructing a `Doc`.
pub fn inspect_update_v1(update: &[u8]) -> Result<UpdateInspection, String> {
    if update.is_empty() {
        return Ok(UpdateInspection {
            struct_count: 0,
            min_clocks: HashMap::new(),
            max_clocks: HashMap::new(),
            clients: Vec::new(),
            parent_subs: Vec::new(),
            delete_ranges: Vec::new(),
        });
    }
    let mut decoder = DecoderV1::new(Cursor::new(update));
    let client_count: u32 = decoder
        .read_var()
        .map_err(|e| format!("inspect_update_v1: {e:?}"))?;

    let mut struct_count: u32 = 0;
    let mut min_clocks: HashMap<u64, u32> = HashMap::new();
    let mut max_clocks: HashMap<u64, u32> = HashMap::new();
    let mut clients_set: BTreeSet<u64> = BTreeSet::new();
    let mut parent_subs_set: BTreeSet<String> = BTreeSet::new();

    for _ in 0..client_count {
        let count: u32 = decoder
            .read_var()
            .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
        let client: ClientID = decoder
            .read_client()
            .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
        let mut clock: u32 = decoder
            .read_var()
            .map_err(|e| format!("inspect_update_v1: {e:?}"))?;

        clients_set.insert(client);

        for _ in 0..count {
            let info = decoder
                .read_info()
                .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
            struct_count = struct_count.saturating_add(1);
            match info {
                BLOCK_GC_REF_NUMBER => {
                    let len = decoder
                        .read_len()
                        .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                    let end = clock
                        .checked_add(len)
                        .ok_or_else(|| "inspect_update_v1: clock overflow".to_string())?;
                    min_clocks
                        .entry(client)
                        .and_modify(|m| *m = (*m).min(clock))
                        .or_insert(clock);
                    max_clocks
                        .entry(client)
                        .and_modify(|m| *m = (*m).max(end))
                        .or_insert(end);
                    clock = end;
                }
                BLOCK_SKIP_REF_NUMBER => {
                    let len = decoder
                        .read_len()
                        .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                    clock = clock
                        .checked_add(len)
                        .ok_or_else(|| "inspect_update_v1: clock overflow".to_string())?;
                }
                _ => {
                    let cant_copy_parent_info = (info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN)) == 0;
                    if info & HAS_ORIGIN != 0 {
                        let _ = decoder
                            .read_left_id()
                            .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                    }
                    if info & HAS_RIGHT_ORIGIN != 0 {
                        let _ = decoder
                            .read_right_id()
                            .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                    }
                    if cant_copy_parent_info {
                        if decoder
                            .read_parent_info()
                            .map_err(|e| format!("inspect_update_v1: {e:?}"))?
                        {
                            let _ = decoder
                                .read_string()
                                .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                        } else {
                            let _ = decoder
                                .read_left_id()
                                .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                        }
                        if info & HAS_PARENT_SUB != 0 {
                            let sub = decoder
                                .read_string()
                                .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                            parent_subs_set.insert(sub.to_string());
                        }
                    }
                    let len = skip_item_content_and_len(&mut decoder, info)
                        .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                    let end = clock
                        .checked_add(len)
                        .ok_or_else(|| "inspect_update_v1: clock overflow".to_string())?;
                    min_clocks
                        .entry(client)
                        .and_modify(|m| *m = (*m).min(clock))
                        .or_insert(clock);
                    max_clocks
                        .entry(client)
                        .and_modify(|m| *m = (*m).max(end))
                        .or_insert(end);
                    clock = end;
                }
            }
        }
    }

    let delete_set =
        DeleteSet::decode(&mut decoder).map_err(|e| format!("inspect_update_v1 ds: {e:?}"))?;
    let mut delete_ranges = Vec::new();
    for (&client, ranges) in delete_set.iter() {
        for r in ranges.iter() {
            let len = r.end.saturating_sub(r.start);
            if len > 0 {
                delete_ranges.push((client, r.start, len));
            }
        }
    }

    Ok(UpdateInspection {
        struct_count,
        min_clocks,
        max_clocks,
        clients: clients_set.into_iter().collect(),
        parent_subs: parent_subs_set.into_iter().collect(),
        delete_ranges,
    })
}

/// Count Yjs structs in an encoded v1 update (matching `cloud-room-fit.ts::countEncodedStructs`).
pub fn count_encoded_structs_v1(update: &[u8]) -> Result<u32, String> {
    Ok(inspect_update_v1(update)?.struct_count)
}

/// True when `update` carries at least one non-skip change and `doc` already holds
/// every struct clock and every deletion range in `update`.
/// Mirrors `cloud-adapter-wal-restore.ts::unsentRowIsIntegrated`.
pub fn unsent_row_is_integrated_on_doc(doc: &Doc, update: &[u8]) -> Result<bool, String> {
    if update.is_empty() {
        return Ok(true);
    }
    let inspected = inspect_update_v1(update)?;
    if inspected.max_clocks.is_empty() {
        // Delete-only rows are never counted as integrated (deleting twice is harmless).
        return Ok(false);
    }
    let txn = doc.transact();
    let sv = txn.state_vector();
    for (&client, &needed_clock) in &inspected.max_clocks {
        if sv.get(&client) < needed_clock {
            return Ok(false);
        }
    }
    let store = txn.store();
    for &(client, clock, len) in &inspected.delete_ranges {
        if !store.is_range_deleted(client, clock, len) {
            return Ok(false);
        }
    }
    Ok(true)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "verdict", rename_all = "camelCase")]
pub enum UnsentRowVerdict {
    Integrated,
    Ready,
    Waiting { gap: Option<String> },
}

/// Classify an unsent WAL row against a live `Doc`.
/// Mirrors `cloud-adapter-wal-restore.ts::classifyUnsentRow`.
pub fn classify_unsent_row_on_doc(doc: &Doc, update: &[u8], document_id: &str) -> UnsentRowVerdict {
    if update.is_empty() {
        return UnsentRowVerdict::Integrated;
    }
    match unsent_row_is_integrated_on_doc(doc, update) {
        Ok(true) => return UnsentRowVerdict::Integrated,
        Ok(false) => {}
        Err(e) => return UnsentRowVerdict::Waiting { gap: Some(e) },
    }
    match assert_update_integrates_on_doc(doc, update, document_id) {
        Ok(()) => UnsentRowVerdict::Ready,
        Err(gap) => UnsentRowVerdict::Waiting { gap: Some(gap) },
    }
}

/// Ensure a font-core Yjs v1 update has a root `font.glyphs` Y.Map so
/// `babelfont::Font` deserialization succeeds on cloud core shards whose
/// glyph bodies live in separate glyph documents.
pub fn ensure_core_update_has_glyphs_map_v1(update: &[u8]) -> Result<Vec<u8>, String> {
    use yrs::types::Value;
    use yrs::{Map, MapPrelim, Options, Update, WriteTxn};
    if update.is_empty() {
        return Ok(Vec::new());
    }
    let mut opts = Options::default();
    opts.skip_gc = true;
    let doc = Doc::with_options(opts);
    let decoded = Update::decode_v1(update)
        .map_err(|e| format!("ensure_core_update_has_glyphs_map_v1: {e:?}"))?;
    {
        let mut txn = doc.transact_mut();
        txn.apply_update(decoded);
        let font = txn.get_or_insert_map("font");
        if matches!(font.get(&txn, "glyphs"), Some(Value::YMap(_))) {
            return Ok(update.to_vec());
        }
        font.insert(&mut txn, "glyphs", MapPrelim::<yrs::Any>::new());
        Ok(txn.encode_state_as_update_v1(&StateVector::default()))
    }
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(untagged)]
pub enum PathSeg {
    Key(String),
    Index(u32),
}

enum ContainerRef {
    Map(yrs::MapRef),
    Array(yrs::ArrayRef),
}

fn resolve_container<T: ReadTxn>(
    txn: &T,
    root_map_name: &str,
    path: &[PathSeg],
) -> Option<ContainerRef> {
    let root = txn.get_map(root_map_name)?;
    let mut cur = ContainerRef::Map(root);
    for seg in path {
        let next_val = match (&cur, seg) {
            (ContainerRef::Map(m), PathSeg::Key(k)) => yrs::Map::get(m, txn, k.as_str())?,
            (ContainerRef::Map(m), PathSeg::Index(i)) => {
                yrs::Map::get(m, txn, &i.to_string())?
            }
            (ContainerRef::Array(a), PathSeg::Index(i)) => yrs::Array::get(a, txn, *i)?,
            (ContainerRef::Array(_), PathSeg::Key(_)) => return None,
        };
        cur = match next_val {
            yrs::types::Value::YMap(m) => ContainerRef::Map(m),
            yrs::types::Value::YArray(a) => ContainerRef::Array(a),
            _ => return None,
        };
    }
    Some(cur)
}

/// Read the value at `path` inside `root_map_name` as JSON (`None` if absent).
pub fn doc_get_path_json(
    doc: &Doc,
    root_map_name: &str,
    path: &[PathSeg],
) -> Option<serde_json::Value> {
    let txn = doc.transact();
    if path.is_empty() {
        let root = txn.get_map(root_map_name)?;
        return Some(crate::ydoc::ymap_to_json(&txn, &root));
    }
    let (last, parent_path) = path.split_last()?;
    let parent = resolve_container(&txn, root_map_name, parent_path)?;
    let val = match (&parent, last) {
        (ContainerRef::Map(m), PathSeg::Key(k)) => yrs::Map::get(m, &txn, k.as_str())?,
        (ContainerRef::Map(m), PathSeg::Index(i)) => yrs::Map::get(m, &txn, &i.to_string())?,
        (ContainerRef::Array(a), PathSeg::Index(i)) => yrs::Array::get(a, &txn, *i)?,
        (ContainerRef::Array(_), PathSeg::Key(_)) => return None,
    };
    Some(crate::ydoc::yval_to_json(&txn, val))
}

/// Return keys of the `Y.Map` at `path` inside `root_map_name`.
pub fn doc_path_keys(doc: &Doc, root_map_name: &str, path: &[PathSeg]) -> Vec<String> {
    let txn = doc.transact();
    let Some(ContainerRef::Map(m)) = resolve_container(&txn, root_map_name, path) else {
        return Vec::new();
    };
    yrs::Map::keys(&m, &txn).map(|k| k.to_string()).collect()
}

/// Return kind of value at `path`: 0=missing, 1=map, 2=array, 3=text, 4=primitive.
pub fn doc_path_kind(doc: &Doc, root_map_name: &str, path: &[PathSeg]) -> u8 {
    let txn = doc.transact();
    if path.is_empty() {
        return if txn.get_map(root_map_name).is_some() { 1 } else { 0 };
    }
    let Some((last, parent_path)) = path.split_last() else {
        return 0;
    };
    let Some(parent) = resolve_container(&txn, root_map_name, parent_path) else {
        return 0;
    };
    let val = match (&parent, last) {
        (ContainerRef::Map(m), PathSeg::Key(k)) => yrs::Map::get(m, &txn, k.as_str()),
        (ContainerRef::Map(m), PathSeg::Index(i)) => yrs::Map::get(m, &txn, &i.to_string()),
        (ContainerRef::Array(a), PathSeg::Index(i)) => yrs::Array::get(a, &txn, *i),
        (ContainerRef::Array(_), PathSeg::Key(_)) => None,
    };
    match val {
        None => 0,
        Some(yrs::types::Value::YMap(_)) => 1,
        Some(yrs::types::Value::YArray(_)) => 2,
        Some(yrs::types::Value::YText(_)) => 3,
        Some(_) => 4,
    }
}

/// Write `value` at `path` inside `root_map_name`, creating intermediate `Y.Map`s as needed.
pub fn doc_set_path_json(
    doc: &Doc,
    root_map_name: &str,
    path: &[PathSeg],
    value: &serde_json::Value,
) -> Result<(), String> {
    use yrs::types::Value;
    use yrs::{Map, MapPrelim, WriteTxn};
    let Some((last, parent_path)) = path.split_last() else {
        return Err("doc_set_path_json: empty path".to_string());
    };
    let mut txn = doc.transact_mut();
    let root = txn.get_or_insert_map(root_map_name);
    let mut cur = ContainerRef::Map(root);
    for seg in parent_path {
        cur = match (cur, seg) {
            (ContainerRef::Map(m), PathSeg::Key(k)) => match m.get(&txn, k.as_str()) {
                Some(Value::YMap(child)) => ContainerRef::Map(child),
                Some(Value::YArray(child)) => ContainerRef::Array(child),
                _ => ContainerRef::Map(m.insert(&mut txn, k.clone(), MapPrelim::<yrs::Any>::new())),
            },
            (ContainerRef::Map(m), PathSeg::Index(i)) => {
                let k = i.to_string();
                match m.get(&txn, k.as_str()) {
                    Some(Value::YMap(child)) => ContainerRef::Map(child),
                    Some(Value::YArray(child)) => ContainerRef::Array(child),
                    _ => ContainerRef::Map(m.insert(&mut txn, k, MapPrelim::<yrs::Any>::new())),
                }
            }
            (ContainerRef::Array(a), PathSeg::Index(i)) => match yrs::Array::get(&a, &txn, *i) {
                Some(Value::YMap(child)) => ContainerRef::Map(child),
                Some(Value::YArray(child)) => ContainerRef::Array(child),
                _ => return Err(format!("doc_set_path_json: array index {i} is not a container")),
            },
            (ContainerRef::Array(_), PathSeg::Key(k)) => {
                return Err(format!("doc_set_path_json: cannot index array with key {k}"))
            }
        };
    }
    match (cur, last) {
        (ContainerRef::Map(m), PathSeg::Key(k)) => {
            crate::ydoc::insert_json_as_ytype(&mut txn, &m, k, value);
            Ok(())
        }
        (ContainerRef::Map(m), PathSeg::Index(i)) => {
            crate::ydoc::insert_json_as_ytype(&mut txn, &m, &i.to_string(), value);
            Ok(())
        }
        (ContainerRef::Array(a), PathSeg::Index(i)) => {
            let len = yrs::Array::len(&a, &txn);
            if *i < len {
                yrs::Array::remove(&a, &mut txn, *i);
            }
            let pos = (*i).min(yrs::Array::len(&a, &txn));
            let any = json_to_any_basic(value);
            yrs::Array::insert(&a, &mut txn, pos, any);
            Ok(())
        }
        (ContainerRef::Array(_), PathSeg::Key(k)) => {
            Err(format!("doc_set_path_json: cannot set key {k} on array"))
        }
    }
}

fn json_to_any_basic(v: &serde_json::Value) -> yrs::Any {
    match v {
        serde_json::Value::Null => yrs::Any::Null,
        serde_json::Value::Bool(b) => yrs::Any::Bool(*b),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                yrs::Any::BigInt(i)
            } else {
                yrs::Any::Number(n.as_f64().unwrap_or(0.0))
            }
        }
        serde_json::Value::String(s) => yrs::Any::String(s.as_str().into()),
        serde_json::Value::Array(arr) => {
            yrs::Any::Array(arr.iter().map(json_to_any_basic).collect::<Vec<_>>().into())
        }
        serde_json::Value::Object(obj) => {
            let map: HashMap<String, yrs::Any> = obj
                .iter()
                .map(|(k, v)| (k.clone(), json_to_any_basic(v)))
                .collect();
            yrs::Any::Map(map.into())
        }
    }
}

/// Delete the key or index at `path` inside `root_map_name`.
pub fn doc_delete_path(doc: &Doc, root_map_name: &str, path: &[PathSeg]) -> bool {
    let Some((last, parent_path)) = path.split_last() else {
        return false;
    };
    let mut txn = doc.transact_mut();
    let Some(parent) = resolve_container(&txn, root_map_name, parent_path) else {
        return false;
    };
    match (parent, last) {
        (ContainerRef::Map(m), PathSeg::Key(k)) => yrs::Map::remove(&m, &mut txn, k.as_str()).is_some(),
        (ContainerRef::Map(m), PathSeg::Index(i)) => {
            yrs::Map::remove(&m, &mut txn, &i.to_string()).is_some()
        }
        (ContainerRef::Array(a), PathSeg::Index(i)) => {
            if *i < yrs::Array::len(&a, &txn) {
                yrs::Array::remove(&a, &mut txn, *i);
                true
            } else {
                false
            }
        }
        (ContainerRef::Array(_), PathSeg::Key(_)) => false,
    }
}

/// True when applying `update` to `doc` would be a complete no-op:
/// every struct clock is already `<= sv[client]` AND every delete range is already deleted.
pub fn is_update_noop_on_doc(doc: &Doc, update: &[u8]) -> Result<bool, String> {
    if update.is_empty() {
        return Ok(true);
    }
    let inspected = inspect_update_v1(update)?;
    let txn = doc.transact();
    let sv = txn.state_vector();
    for (&client, &needed_clock) in &inspected.max_clocks {
        if sv.get(&client) < needed_clock {
            return Ok(false);
        }
    }
    let store = txn.store();
    for &(client, clock, len) in &inspected.delete_ranges {
        if sv.get(&client) < clock.saturating_add(len) {
            return Ok(false);
        }
        if !store.is_range_deleted(client, clock, len) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Decode a Yjs v1 state vector into `{ clientId -> clock }`.
pub fn decode_state_vector_v1(sv_bytes: &[u8]) -> Result<HashMap<u64, u32>, String> {
    if sv_bytes.is_empty() {
        return Ok(HashMap::new());
    }
    let sv = StateVector::decode_v1(sv_bytes)
        .map_err(|e| format!("decode_state_vector_v1 failed: {e:?}"))?;
    Ok(sv.iter().map(|(&c, &clk)| (c, clk)).collect())
}

/// Extract any string values written to a root map entry `(map_name, key_name)`
/// inside a Yjs v1 update (used to record `__sync.revision` tokens before GC).
pub fn extract_root_map_string_values_v1(
    update: &[u8],
    map_name: &str,
    key_name: &str,
) -> Result<Vec<String>, String> {
    if update.is_empty() {
        return Ok(Vec::new());
    }
    let mut decoder = DecoderV1::new(Cursor::new(update));
    let client_count: u32 = decoder
        .read_var()
        .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
    let mut out = Vec::new();
    for _ in 0..client_count {
        let count: u32 = decoder
            .read_var()
            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
        let _client: ClientID = decoder
            .read_client()
            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
        let _clock: u32 = decoder
            .read_var()
            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
        for _ in 0..count {
            let info = decoder
                .read_info()
                .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
            match info {
                BLOCK_GC_REF_NUMBER | BLOCK_SKIP_REF_NUMBER => {
                    let _ = decoder
                        .read_len()
                        .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                }
                _ => {
                    let cant_copy_parent_info = (info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN)) == 0;
                    if info & HAS_ORIGIN != 0 {
                        let _ = decoder
                            .read_left_id()
                            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                    }
                    if info & HAS_RIGHT_ORIGIN != 0 {
                        let _ = decoder
                            .read_right_id()
                            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                    }
                    let mut matches_target = false;
                    if cant_copy_parent_info {
                        let is_named = decoder
                            .read_parent_info()
                            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                        let parent_matches = if is_named {
                            let name = decoder
                                .read_string()
                                .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                            name == map_name
                        } else {
                            let _ = decoder
                                .read_left_id()
                                .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                            false
                        };
                        if info & HAS_PARENT_SUB != 0 {
                            let sub = decoder
                                .read_string()
                                .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                            if parent_matches && sub == key_name {
                                matches_target = true;
                            }
                        }
                    }
                    let tag = info & 0b0001_1111;
                    if matches_target && tag == BLOCK_ITEM_ANY_REF_NUMBER {
                        let len = decoder
                            .read_len()
                            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                        for _ in 0..len {
                            let val = decoder
                                .read_any()
                                .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                            if let yrs::Any::String(s) = val {
                                if !s.is_empty() {
                                    out.push(s.to_string());
                                }
                            }
                        }
                    } else {
                        let _ = skip_item_content_and_len(&mut decoder, info)
                            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                    }
                }
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{Map, WriteTxn};

    #[test]
    fn merge_sv_diff_and_inspect_roundtrip() {
        let doc1 = Doc::with_client_id(10);
        let u1 = {
            let mut txn = doc1.transact_mut();
            let map = txn.get_or_insert_map("root");
            map.insert(&mut txn, "a", 1i64);
            txn.encode_update_v1()
        };
        let sv1 = encode_state_vector_from_update_v1(&u1).unwrap();
        let u2 = {
            let mut txn = doc1.transact_mut();
            let map = txn.get_or_insert_map("root");
            map.insert(&mut txn, "b", 2i64);
            txn.encode_state_as_update_v1(&StateVector::default())
        };
        let diff = diff_updates_v1(&u2, &sv1).unwrap();
        let merged = merge_updates_v1(&[&u1, &diff]).unwrap();

        let inspected = inspect_update_v1(&merged).unwrap();
        assert_eq!(inspected.struct_count, 2);
        assert_eq!(inspected.min_clocks.get(&10), Some(&0));
        assert_eq!(inspected.max_clocks.get(&10), Some(&2));
        assert!(inspected.parent_subs.contains(&"a".to_string()));
        assert!(inspected.parent_subs.contains(&"b".to_string()));
        assert_eq!(count_encoded_structs_v1(&merged).unwrap(), 2);
        assert!(unsent_row_is_integrated_on_doc(&doc1, &diff).unwrap());
        assert_eq!(
            classify_unsent_row_on_doc(&doc1, &diff, "test-doc"),
            UnsentRowVerdict::Integrated
        );

        let doc2 = Doc::with_client_id(20);
        assert!(!unsent_row_is_integrated_on_doc(&doc2, &u1).unwrap());
        assert_eq!(
            classify_unsent_row_on_doc(&doc2, &u1, "test-doc"),
            UnsentRowVerdict::Ready
        );
        // Applying u2-diff without u1 should report Waiting with ClockGapError
        match classify_unsent_row_on_doc(&doc2, &diff, "test-doc") {
            UnsentRowVerdict::Waiting { gap: Some(msg) } => {
                assert!(msg.contains("ClockGapError"), "unexpected gap: {msg}");
            }
            other => panic!("expected Waiting with ClockGapError, got {other:?}"),
        }
    }
}
