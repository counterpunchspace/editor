//! Quality gate for Yjs update bytes that reach the worker from outside.
//!
//! An update whose structs or deletions depend on clocks the receiving
//! document does not hold would integrate only partly: yrs keeps the structs
//! pending but applies the deletions at once, so a value the missing update
//! replaced disappears. The gate refuses such an update before anything is
//! applied, and the document is marked broken when an apply still leaves
//! pending state. Nothing is repaired here: the caller surfaces the error.

use std::collections::HashMap;
use std::sync::Mutex;

use yrs::block::{
    ClientID, ItemContent, BLOCK_GC_REF_NUMBER, BLOCK_ITEM_ANY_REF_NUMBER,
    BLOCK_ITEM_BINARY_REF_NUMBER, BLOCK_ITEM_DELETED_REF_NUMBER, BLOCK_ITEM_DOC_REF_NUMBER,
    BLOCK_ITEM_EMBED_REF_NUMBER, BLOCK_ITEM_FORMAT_REF_NUMBER, BLOCK_ITEM_JSON_REF_NUMBER,
    BLOCK_ITEM_MOVE_REF_NUMBER, BLOCK_ITEM_STRING_REF_NUMBER, BLOCK_ITEM_TYPE_REF_NUMBER,
    BLOCK_SKIP_REF_NUMBER, HAS_ORIGIN, HAS_PARENT_SUB, HAS_RIGHT_ORIGIN,
};
use yrs::encoding::read::{Error as ReadError, Read};
use yrs::types::{
    TYPE_REFS_ARRAY, TYPE_REFS_DOC, TYPE_REFS_MAP, TYPE_REFS_TEXT, TYPE_REFS_XML_ELEMENT,
    TYPE_REFS_XML_FRAGMENT, TYPE_REFS_XML_HOOK, TYPE_REFS_XML_TEXT,
};
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::{DeleteSet, OffsetKind, ReadTxn, StateVector, Transact, TransactionMut, Update, ID};

/// Prefix of the error string for an update that depends on missing clocks.
pub const CLOCK_GAP_ERROR: &str = "ClockGapError";
/// Prefix of the error string for a document an earlier apply left damaged.
pub const BROKEN_DOCUMENT_ERROR: &str = "BrokenDocumentError";

/// Documents whose state can no longer be trusted, with the reason.
static BROKEN_DOCUMENTS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn lock_broken_documents() -> std::sync::MutexGuard<'static, Option<HashMap<String, String>>> {
    BROKEN_DOCUMENTS.lock().unwrap_or_else(|e| e.into_inner())
}

fn clock_gap(document_id: &str, detail: String) -> String {
    format!("{CLOCK_GAP_ERROR}: document {document_id}: {detail}")
}

/// Refuse to touch a document an earlier apply left damaged.
pub fn assert_document_not_broken(document_id: &str) -> Result<(), String> {
    match lock_broken_documents()
        .as_ref()
        .and_then(|broken| broken.get(document_id))
    {
        Some(reason) => Err(format!(
            "{BROKEN_DOCUMENT_ERROR}: document {document_id} is broken: {reason}"
        )),
        None => Ok(()),
    }
}

fn mark_document_broken(document_id: &str, reason: &str) {
    lock_broken_documents()
        .get_or_insert_with(HashMap::new)
        .insert(document_id.to_string(), reason.to_string());
}

/// A document seeded again from a whole state starts clean.
pub fn clear_broken_document(document_id: &str) {
    if let Some(broken) = lock_broken_documents().as_mut() {
        broken.remove(document_id);
    }
}

pub fn clear_all_broken_documents() {
    *lock_broken_documents() = None;
}

pub fn list_broken_documents() -> Vec<(String, String)> {
    let guard = lock_broken_documents();
    let Some(map) = guard.as_ref() else {
        return Vec::new();
    };
    let mut entries: Vec<(String, String)> = map
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries
}

/// Gate for bytes that stand for a whole document (seeds, linked-window
/// snapshots/catch-ups, Save As). Refuses broken documents or bytes that
/// leave pending structs/deletions when applied to a fresh Doc.
pub fn assert_encodable_state_v1(bytes: &[u8], document_id: &str) -> Result<(), String> {
    assert_document_not_broken(document_id)?;
    if bytes.is_empty() {
        return Ok(());
    }
    let probe = yrs::Doc::new();
    let update = Update::decode_v1(bytes).map_err(|e| decode_error(document_id, e))?;
    let mut txn = probe.transact_mut();
    txn.apply_update(update);
    assert_no_pending_state(&txn, document_id)
}

/// Pre-apply integrity check on an existing `Doc` without mutating it.
pub fn assert_update_integrates_on_doc(
    doc: &yrs::Doc,
    update: &[u8],
    document_id: &str,
) -> Result<(), String> {
    let prepared = prepare_update_for_apply(update, document_id)?;
    let txn = doc.transact();
    assert_no_pending_state(&txn, document_id)?;
    let sv = txn.state_vector();
    prepared.check_against(&sv, document_id)
}

/// Verify that `update` contains a complete glyph state (either a non-empty `name`
/// string or a complete deleted glyph tombstone where `glyph` is empty and `name`
/// was deleted), with no clock gaps. Mirrors `yjs-update-integrity.ts::assertCompleteGlyphState`.
pub fn assert_complete_glyph_state_v1(update: &[u8], document_id: &str) -> Result<(), String> {
    use yrs::types::Value;
    use yrs::{Any, Map, Options};
    let mut opts = Options::default();
    opts.skip_gc = true;
    let probe = yrs::Doc::with_options(opts);
    let prepared = prepare_update_for_apply(update, document_id)?;
    let mut txn = probe.transact_mut();
    let local = txn.state_vector();
    prepared.check_against(&local, document_id)?;
    txn.apply_update(prepared.decoded);
    assert_no_pending_state(&txn, document_id)?;

    let glyph_map = txn.get_map("glyph");
    let has_name = glyph_map
        .as_ref()
        .and_then(|m| m.get(&txn, "name"))
        .map(|v| matches!(v, Value::Any(Any::String(s)) if !s.is_empty()))
        .unwrap_or(false);
    let is_empty_map = glyph_map
        .as_ref()
        .map(|m| m.len(&txn) == 0)
        .unwrap_or(true);
    let is_complete_deleted_glyph =
        is_empty_map && txn.store().has_deleted_map_key("glyph", "name");

    if !has_name && !is_complete_deleted_glyph {
        return Err(clock_gap(
            document_id,
            "a delta for a glyph this window does not hold; only its complete state can make it"
                .to_string(),
        ));
    }
    Ok(())
}

/// True when `update` can construct `document_id` from an empty document without gaps.
/// Mirrors `yjs-update-integrity.ts::isCompleteDocumentState`.
pub fn is_complete_document_state_v1(update: &[u8], document_id: &str) -> bool {
    if document_id.starts_with("glyph:") {
        assert_complete_glyph_state_v1(update, document_id).is_ok()
    } else {
        let mut opts = yrs::Options::default();
        opts.skip_gc = true;
        let probe = yrs::Doc::with_options(opts);
        assert_update_integrates_on_doc(&probe, update, document_id).is_ok()
    }
}

/// Err when the document holds structs or deletions waiting for clocks it lacks.
pub fn assert_no_pending_state<T: ReadTxn>(txn: &T, document_id: &str) -> Result<(), String> {
    let store = txn.store();
    if let Some(pending) = store.pending_update() {
        let missing: Vec<String> = pending
            .missing
            .iter()
            .map(|(client, clock)| format!("client {client} clock {clock}"))
            .collect();
        return Err(clock_gap(
            document_id,
            format!("could not place pending structs; wait for {}", missing.join(", ")),
        ));
    }
    if store.pending_ds().is_some() {
        return Err(clock_gap(
            document_id,
            "could not place pending deletions; wait for unknown structs".to_string(),
        ));
    }
    Ok(())
}

/// Pre-decoded update + extracted structural metadata so binary parsing and
/// `BROKEN_DOCUMENTS` checks run outside any global Y.Doc mutex (CW-05).
pub struct PreparedUpdate {
    decoded: Update,
    client_segments: Vec<(ClientID, u32, u32)>,
    references: Vec<ID>,
    delete_set: DeleteSet,
}

pub enum PreparedApplyError {
    /// Refused before `txn.apply_update` — document is unchanged.
    PreApply(String),
    /// `txn.apply_update` left pending state — caller must mark document broken
    /// after dropping any outer Y.Doc mutex.
    PostApplyBroken(String),
}

fn decode_error(document_id: &str, error: impl std::fmt::Debug) -> String {
    format!("update for document {document_id} does not decode: {error:?}")
}

const MAX_SKIP_ANY_DEPTH: usize = 128;

/// Advance `decoder` past a single lib0 `Any` value without allocating `String`,
/// `Vec`, `HashMap`, or `Arc` payloads.
fn skip_any<R: Read>(decoder: &mut R, depth: usize) -> Result<(), ReadError> {
    if depth >= MAX_SKIP_ANY_DEPTH {
        return Err(ReadError::UnexpectedValue);
    }
    match decoder.read_u8()? {
        // 127: undefined, 126: null, 121: false, 120: true
        127 | 126 | 121 | 120 => Ok(()),
        // 125: integer (var i64)
        125 => {
            let _: i64 = decoder.read_var()?;
            Ok(())
        }
        // 124: float32
        124 => {
            let _ = decoder.read_f32()?;
            Ok(())
        }
        // 123: float64
        123 => {
            let _ = decoder.read_f64()?;
            Ok(())
        }
        // 122: bigint (i64)
        122 => {
            let _ = decoder.read_i64()?;
            Ok(())
        }
        // 119: string
        119 => {
            let _ = decoder.read_string()?;
            Ok(())
        }
        // 118: Map<string, Any>
        118 => {
            let len: usize = decoder.read_var()?;
            for _ in 0..len {
                let _ = decoder.read_string()?;
                skip_any(decoder, depth + 1)?;
            }
            Ok(())
        }
        // 117: Array<Any>
        117 => {
            let len: usize = decoder.read_var()?;
            for _ in 0..len {
                skip_any(decoder, depth + 1)?;
            }
            Ok(())
        }
        // 116: binary buffer
        116 => {
            let _ = decoder.read_buf()?;
            Ok(())
        }
        _ => Err(ReadError::UnexpectedValue),
    }
}

/// Skip an item's wire payload in `DecoderV1` and return its UTF-16 clock
/// length without allocating `ItemContent` heap structures (CM-4).
fn skip_item_content_and_len(decoder: &mut DecoderV1<'_>, info: u8) -> Result<u32, ReadError> {
    match info & 0b1111 {
        BLOCK_ITEM_DELETED_REF_NUMBER => decoder.read_len(),
        BLOCK_ITEM_JSON_REF_NUMBER => {
            let mut remaining = decoder.read_len()? as i32;
            let mut count = 0u32;
            while remaining >= 0 {
                let _ = decoder.read_string()?;
                count = count.checked_add(1).ok_or(ReadError::UnexpectedValue)?;
                remaining -= 1;
            }
            Ok(count)
        }
        BLOCK_ITEM_BINARY_REF_NUMBER => {
            let _ = decoder.read_buf()?;
            Ok(1)
        }
        BLOCK_ITEM_STRING_REF_NUMBER => {
            let text = decoder.read_string()?;
            let utf16_len = text.encode_utf16().count();
            u32::try_from(utf16_len).map_err(|_| ReadError::UnexpectedValue)
        }
        BLOCK_ITEM_EMBED_REF_NUMBER => {
            let _ = decoder.read_string()?;
            Ok(1)
        }
        BLOCK_ITEM_FORMAT_REF_NUMBER => {
            let _ = decoder.read_string()?;
            let _ = decoder.read_string()?;
            Ok(1)
        }
        BLOCK_ITEM_TYPE_REF_NUMBER => match decoder.read_type_ref()? {
            TYPE_REFS_ARRAY
            | TYPE_REFS_MAP
            | TYPE_REFS_TEXT
            | TYPE_REFS_XML_FRAGMENT
            | TYPE_REFS_XML_HOOK
            | TYPE_REFS_XML_TEXT
            | TYPE_REFS_DOC => Ok(1),
            TYPE_REFS_XML_ELEMENT => {
                let _ = decoder.read_string()?;
                Ok(1)
            }
            _ => Err(ReadError::UnexpectedValue),
        },
        BLOCK_ITEM_ANY_REF_NUMBER => {
            let len = decoder.read_len()?;
            for _ in 0..len {
                skip_any(decoder, 0)?;
            }
            Ok(len)
        }
        BLOCK_ITEM_MOVE_REF_NUMBER | BLOCK_ITEM_DOC_REF_NUMBER => {
            let content = ItemContent::decode(decoder, info)?;
            Ok(content.len(OffsetKind::Utf16))
        }
        _ => Err(ReadError::UnexpectedValue),
    }
}

fn parse_update_structure(
    update: &[u8],
    document_id: &str,
) -> Result<(Vec<(ClientID, u32, u32)>, Vec<ID>, DeleteSet), String> {
    let mut decoder = DecoderV1::from(update);
    let mut client_segments: Vec<(ClientID, u32, u32)> = Vec::new();
    let mut references: Vec<ID> = Vec::new();

    let clients_len: u32 = decoder
        .read_var()
        .map_err(|error| decode_error(document_id, error))?;
    for _ in 0..clients_len {
        let blocks_len: u32 = decoder
            .read_var()
            .map_err(|error| decode_error(document_id, error))?;
        let client = decoder
            .read_client()
            .map_err(|error| decode_error(document_id, error))?;
        let start: u32 = decoder
            .read_var()
            .map_err(|error| decode_error(document_id, error))?;
        let mut clock = start;
        for _ in 0..blocks_len {
            let info = decoder
                .read_info()
                .map_err(|error| decode_error(document_id, error))?;
            match info {
                BLOCK_SKIP_REF_NUMBER => {
                    return Err(clock_gap(
                        document_id,
                        format!("update skips clocks of client {client} at {clock}"),
                    ));
                }
                BLOCK_GC_REF_NUMBER => {
                    let len = decoder
                        .read_len()
                        .map_err(|error| decode_error(document_id, error))?;
                    clock = clock
                        .checked_add(len)
                        .ok_or_else(|| decode_error(document_id, "clock overflow"))?;
                }
                info => {
                    let cant_copy_parent_info = info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN) == 0;
                    if info & HAS_ORIGIN != 0 {
                        references.push(
                            decoder
                                .read_left_id()
                                .map_err(|error| decode_error(document_id, error))?,
                        );
                    }
                    if info & HAS_RIGHT_ORIGIN != 0 {
                        references.push(
                            decoder
                                .read_right_id()
                                .map_err(|error| decode_error(document_id, error))?,
                        );
                    }
                    if cant_copy_parent_info {
                        let named_parent = decoder
                            .read_parent_info()
                            .map_err(|error| decode_error(document_id, error))?;
                        if named_parent {
                            decoder
                                .read_string()
                                .map_err(|error| decode_error(document_id, error))?;
                        } else {
                            references.push(
                                decoder
                                    .read_left_id()
                                    .map_err(|error| decode_error(document_id, error))?,
                            );
                        }
                        if info & HAS_PARENT_SUB != 0 {
                            decoder
                                .read_string()
                                .map_err(|error| decode_error(document_id, error))?;
                        }
                    }
                    let content_len = skip_item_content_and_len(&mut decoder, info)
                        .map_err(|error| decode_error(document_id, error))?;
                    clock = clock
                        .checked_add(content_len)
                        .ok_or_else(|| decode_error(document_id, "clock overflow"))?;
                }
            }
        }
        if clock == start {
            continue;
        }
        client_segments.push((client, start, clock));
    }
    let delete_set =
        DeleteSet::decode(&mut decoder).map_err(|error| decode_error(document_id, error))?;
    Ok((client_segments, references, delete_set))
}

impl PreparedUpdate {
    fn check_against(&self, local: &StateVector, document_id: &str) -> Result<(), String> {
        let mut ranges: HashMap<ClientID, (u32, u32)> =
            HashMap::with_capacity(self.client_segments.len());
        for &(client, start, clock) in &self.client_segments {
            let have = local.get(&client);
            if start > have {
                return Err(clock_gap(
                    document_id,
                    format!("client {client} needs clock {start}, have {have}"),
                ));
            }
            let entry = ranges.entry(client).or_insert((start, clock));
            entry.0 = entry.0.min(start);
            entry.1 = entry.1.max(clock);
        }

        // Every update range starts at or below the local clock, so the clocks
        // the document will hold for a client are exactly 0..known_end.
        let known_end = |client: &ClientID| -> u32 {
            let have = local.get(client);
            ranges.get(client).map_or(have, |(_, end)| have.max(*end))
        };
        for id in &self.references {
            if id.clock >= known_end(&id.client) {
                return Err(clock_gap(
                    document_id,
                    format!(
                        "update references client {} clock {}, have {}",
                        id.client,
                        id.clock,
                        known_end(&id.client)
                    ),
                ));
            }
        }
        for (client, range) in self.delete_set.iter() {
            let end = known_end(client);
            for deleted in range.iter() {
                if deleted.end > end {
                    return Err(clock_gap(
                        document_id,
                        format!(
                            "update deletes client {} clocks {}..{}, have {}",
                            client, deleted.start, deleted.end, end
                        ),
                    ));
                }
            }
        }
        Ok(())
    }
}

/// CW-05 pre-lock step: check `BROKEN_DOCUMENTS` and decode the binary update
/// before acquiring any global Y.Doc mutex.
pub fn prepare_update_for_apply(
    update: &[u8],
    document_id: &str,
) -> Result<PreparedUpdate, String> {
    assert_document_not_broken(document_id)?;
    let (client_segments, references, delete_set) = parse_update_structure(update, document_id)?;
    let decoded = Update::decode_v1(update).map_err(|error| decode_error(document_id, error))?;
    Ok(PreparedUpdate {
        decoded,
        client_segments,
        references,
        delete_set,
    })
}

/// CW-05 in-lock step: verify clock bounds and apply an already-decoded update
/// without touching `BROKEN_DOCUMENTS` or performing binary decoding.
pub fn apply_prepared_update_in_txn(
    txn: &mut TransactionMut,
    prepared: PreparedUpdate,
    document_id: &str,
) -> Result<(), PreparedApplyError> {
    assert_no_pending_state(txn, document_id).map_err(PreparedApplyError::PreApply)?;
    let local = txn.state_vector();
    prepared
        .check_against(&local, document_id)
        .map_err(PreparedApplyError::PreApply)?;
    txn.apply_update(prepared.decoded);
    if let Err(error) = assert_no_pending_state(txn, document_id) {
        return Err(PreparedApplyError::PostApplyBroken(error));
    }
    Ok(())
}

/// CW-05 post-lock step: mark `document_id` broken in `BROKEN_DOCUMENTS` after
/// the caller has dropped its outer Y.Doc mutex.
pub fn finish_prepared_apply(
    document_id: &str,
    result: Result<(), PreparedApplyError>,
) -> Result<(), String> {
    match result {
        Ok(()) => Ok(()),
        Err(PreparedApplyError::PreApply(error)) => Err(error),
        Err(PreparedApplyError::PostApplyBroken(error)) => {
            mark_document_broken(document_id, &error);
            Err(error)
        }
    }
}

/// Gate, apply and verify one outside update. On a refusal before the apply
/// nothing changes; when the apply still leaves pending state the document
/// is marked broken and every later apply to it is refused.
/// Callers that hold a global Y.Doc mutex must instead use
/// `prepare_update_for_apply` -> `apply_prepared_update_in_txn` ->
/// `finish_prepared_apply` so `BROKEN_DOCUMENTS` is never nested under a doc lock.
pub fn apply_update_with_integrity(
    txn: &mut TransactionMut,
    update: &[u8],
    document_id: &str,
) -> Result<(), String> {
    let prepared = prepare_update_for_apply(update, document_id)?;
    let result = apply_prepared_update_in_txn(txn, prepared, document_id);
    finish_prepared_apply(document_id, result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{Doc, Map, Transact};

    fn doc_with_client(client: u64) -> Doc {
        Doc::with_client_id(client)
    }

    fn set_width(doc: &Doc, width: f64) -> Vec<u8> {
        let map = doc.get_or_insert_map("layer");
        let mut txn = doc.transact_mut();
        map.insert(&mut txn, "width", width);
        txn.encode_update_v1()
    }

    #[test]
    fn a_contiguous_update_applies() {
        let author = doc_with_client(1);
        let first = set_width(&author, 500.0);
        let receiver = doc_with_client(2);
        let mut txn = receiver.transact_mut();
        apply_update_with_integrity(&mut txn, &first, "glyph:a").unwrap();
    }

    #[test]
    fn a_missed_packet_is_refused_and_the_width_survives() {
        let author = doc_with_client(11);
        let first = set_width(&author, 500.0);
        let _missed = set_width(&author, 510.0);
        let third = set_width(&author, 520.0);

        let receiver = doc_with_client(12);
        {
            let mut txn = receiver.transact_mut();
            apply_update_with_integrity(&mut txn, &first, "glyph:gap").unwrap();
        }
        let error = {
            let mut txn = receiver.transact_mut();
            apply_update_with_integrity(&mut txn, &third, "glyph:gap").unwrap_err()
        };
        assert!(error.starts_with(CLOCK_GAP_ERROR), "{error}");
        let map = receiver.get_or_insert_map("layer");
        let txn = receiver.transact();
        assert_eq!(
            map.get(&txn, "width").map(|value| value.to_string(&txn)),
            Some("500".to_string())
        );
        assert!(assert_no_pending_state(&txn, "glyph:gap").is_ok());
    }

    #[test]
    fn a_delete_only_packet_for_unknown_structs_is_refused() {
        let author = doc_with_client(21);
        let first = set_width(&author, 500.0);
        let second = set_width(&author, 510.0);
        // The third packet only deletes the width written by `second`.
        let delete_only = {
            let map = author.get_or_insert_map("layer");
            let mut txn = author.transact_mut();
            map.remove(&mut txn, "width");
            txn.encode_update_v1()
        };
        let receiver = doc_with_client(22);
        {
            let mut txn = receiver.transact_mut();
            apply_update_with_integrity(&mut txn, &first, "glyph:del").unwrap();
        }
        let error = {
            let mut txn = receiver.transact_mut();
            apply_update_with_integrity(&mut txn, &delete_only, "glyph:del").unwrap_err()
        };
        assert!(error.contains("deletes"), "{error}");
        let mut txn = receiver.transact_mut();
        apply_update_with_integrity(&mut txn, &second, "glyph:del").unwrap();
        apply_update_with_integrity(&mut txn, &delete_only, "glyph:del").unwrap();
    }

    #[test]
    fn a_packet_from_another_client_that_references_a_missed_struct_is_refused() {
        let author = doc_with_client(31);
        let first = set_width(&author, 500.0);
        let missed = set_width(&author, 510.0);
        let peer = doc_with_client(32);
        {
            let mut txn = peer.transact_mut();
            apply_update_with_integrity(&mut txn, &first, "glyph:x").unwrap();
            apply_update_with_integrity(&mut txn, &missed, "glyph:x").unwrap();
        }
        let peer_overwrite = set_width(&peer, 530.0);

        let receiver = doc_with_client(33);
        {
            let mut txn = receiver.transact_mut();
            apply_update_with_integrity(&mut txn, &first, "glyph:x").unwrap();
        }
        let error = {
            let mut txn = receiver.transact_mut();
            apply_update_with_integrity(&mut txn, &peer_overwrite, "glyph:x").unwrap_err()
        };
        assert!(error.starts_with(CLOCK_GAP_ERROR), "{error}");
        let map = receiver.get_or_insert_map("layer");
        let txn = receiver.transact();
        assert_eq!(
            map.get(&txn, "width").map(|value| value.to_string(&txn)),
            Some("500".to_string())
        );
    }

    #[test]
    fn a_broken_document_refuses_later_applies_until_cleared() {
        mark_document_broken("glyph:broken", "test");
        let author = doc_with_client(41);
        let first = set_width(&author, 500.0);
        let receiver = doc_with_client(42);
        let error = {
            let mut txn = receiver.transact_mut();
            apply_update_with_integrity(&mut txn, &first, "glyph:broken").unwrap_err()
        };
        assert!(error.starts_with(BROKEN_DOCUMENT_ERROR), "{error}");
        clear_broken_document("glyph:broken");
        let mut txn = receiver.transact_mut();
        apply_update_with_integrity(&mut txn, &first, "glyph:broken").unwrap();
    }

    #[test]
    fn m25_clock_overflow_returns_decode_error() {
        use yrs::encoding::write::Write;
        use yrs::updates::encoder::{Encoder, EncoderV1};

        // Craft a V1 update with 1 client, 1 GC block starting at u32::MAX with length 2
        // so `clock + len` overflows u32.
        let mut encoder = EncoderV1::new();
        encoder.write_var(1u32); // clients_len
        encoder.write_var(1u32); // blocks_len
        encoder.write_client(99); // client id
        encoder.write_var(u32::MAX); // start clock
        encoder.write_info(BLOCK_GC_REF_NUMBER);
        encoder.write_len(2u32);
        encoder.write_var(0u32); // empty delete set
        let malformed = encoder.to_vec();

        let error = prepare_update_for_apply(&malformed, "glyph:overflow")
            .err()
            .expect("clock overflow must return decode error");
        assert!(
            error.contains("clock overflow"),
            "expected clock overflow error, got: {error}"
        );
    }

    #[test]
    fn m40_prepared_update_decouples_broken_documents_and_decode_from_txn() {
        let doc_id = "glyph:m40-prepared";
        clear_broken_document(doc_id);
        let author = doc_with_client(51);
        let first = set_width(&author, 420.0);
        let _missed = set_width(&author, 520.0);
        let third = set_width(&author, 620.0);

        let receiver = doc_with_client(52);
        let prepared_first = prepare_update_for_apply(&first, doc_id).expect("prepare first");
        let first_res = {
            let mut txn = receiver.transact_mut();
            apply_prepared_update_in_txn(&mut txn, prepared_first, doc_id)
        };
        finish_prepared_apply(doc_id, first_res).expect("finish first");

        // Clock gap is rejected in-txn as PreApply without marking the doc broken.
        let prepared_third = prepare_update_for_apply(&third, doc_id).expect("prepare third");
        let third_res = {
            let mut txn = receiver.transact_mut();
            apply_prepared_update_in_txn(&mut txn, prepared_third, doc_id)
        };
        let err = finish_prepared_apply(doc_id, third_res).unwrap_err();
        assert!(err.starts_with(CLOCK_GAP_ERROR), "{err}");

        // PostApplyBroken marks the document broken only in finish_prepared_apply.
        let broken_err = finish_prepared_apply(
            doc_id,
            Err(PreparedApplyError::PostApplyBroken(
                "simulated pending state".to_string(),
            )),
        )
        .unwrap_err();
        assert_eq!(broken_err, "simulated pending state");
        let refused = prepare_update_for_apply(&first, doc_id)
            .err()
            .expect("broken doc must be refused before locking doc");
        assert!(refused.starts_with(BROKEN_DOCUMENT_ERROR), "{refused}");
        clear_broken_document(doc_id);
    }

    #[test]
    fn m48_skip_item_content_and_len_matches_item_content_decode_across_variants() {
        use std::sync::Arc;
        use yrs::encoding::write::Write;
        use yrs::updates::encoder::{Encoder, EncoderV1};
        use yrs::Any;

        let check_case = |label: &str, info: u8, payload: &[u8]| {
            let mut dec_expected = DecoderV1::from(payload);
            let expected_len = ItemContent::decode(&mut dec_expected, info)
                .unwrap_or_else(|e| panic!("{label}: ItemContent::decode failed: {e:?}"))
                .len(OffsetKind::Utf16);
            let expected_tail = dec_expected.read_to_end().expect("expected tail").to_vec();

            let mut dec_actual = DecoderV1::from(payload);
            let actual_len = skip_item_content_and_len(&mut dec_actual, info)
                .unwrap_or_else(|e| panic!("{label}: skip_item_content_and_len failed: {e:?}"));
            let actual_tail = dec_actual.read_to_end().expect("actual tail").to_vec();

            assert_eq!(actual_len, expected_len, "{label}: length mismatch");
            assert_eq!(
                actual_tail, expected_tail,
                "{label}: cursor offset mismatch"
            );
        };

        // 1. Deleted
        {
            let mut enc = EncoderV1::new();
            enc.write_len(7);
            enc.write_u8(0xAA);
            check_case("Deleted", BLOCK_ITEM_DELETED_REF_NUMBER, &enc.to_vec());
        }

        // 2. JSON (note yrs encodes len - 1, loops while remaining >= 0)
        {
            let mut enc = EncoderV1::new();
            enc.write_len(2);
            enc.write_string("{\"a\":1}");
            enc.write_string("{\"b\":2}");
            enc.write_string("{\"c\":3}");
            enc.write_u8(0xBB);
            check_case("JSON", BLOCK_ITEM_JSON_REF_NUMBER, &enc.to_vec());
        }

        // 3. Binary
        {
            let mut enc = EncoderV1::new();
            enc.write_buf([1u8, 2, 3, 4, 5]);
            enc.write_u8(0xCC);
            check_case("Binary", BLOCK_ITEM_BINARY_REF_NUMBER, &enc.to_vec());
        }

        // 4. String with ASCII, Arabic, and supplementary-plane emoji (UTF-16 surrogate pair)
        {
            let mut enc = EncoderV1::new();
            enc.write_string("A\u{0627}\u{1F600}z");
            enc.write_u8(0xDD);
            check_case("String-UTF16", BLOCK_ITEM_STRING_REF_NUMBER, &enc.to_vec());
        }

        // 5. Embed
        {
            let mut enc = EncoderV1::new();
            enc.write_string("{\"embed\":true}");
            enc.write_u8(0xEE);
            check_case("Embed", BLOCK_ITEM_EMBED_REF_NUMBER, &enc.to_vec());
        }

        // 6. Format
        {
            let mut enc = EncoderV1::new();
            enc.write_string("bold");
            enc.write_string("true");
            enc.write_u8(0xEF);
            check_case("Format", BLOCK_ITEM_FORMAT_REF_NUMBER, &enc.to_vec());
        }

        // 7. TypeRef variants
        for (name, type_ref, has_key) in [
            ("Type-Array", TYPE_REFS_ARRAY, false),
            ("Type-Map", TYPE_REFS_MAP, false),
            ("Type-Text", TYPE_REFS_TEXT, false),
            ("Type-XmlElement", TYPE_REFS_XML_ELEMENT, true),
            ("Type-XmlFragment", TYPE_REFS_XML_FRAGMENT, false),
            ("Type-XmlHook", TYPE_REFS_XML_HOOK, false),
            ("Type-XmlText", TYPE_REFS_XML_TEXT, false),
            ("Type-Doc", TYPE_REFS_DOC, false),
        ] {
            let mut enc = EncoderV1::new();
            enc.write_type_ref(type_ref);
            if has_key {
                enc.write_string("div");
            }
            enc.write_u8(0x55);
            check_case(name, BLOCK_ITEM_TYPE_REF_NUMBER, &enc.to_vec());
        }

        // 8. Any covering all lib0 Any tags (Undefined, Null, Bool, Int, Float64, BigInt, String, Buffer, Array, Map)
        {
            let mut nested_map = HashMap::new();
            nested_map.insert("x".to_string(), Any::Number(123.5));
            nested_map.insert("i".to_string(), Any::Number(42.0));
            nested_map.insert("b".to_string(), Any::Bool(true));
            nested_map.insert("f".to_string(), Any::Bool(false));
            nested_map.insert("n".to_string(), Any::Null);
            nested_map.insert("u".to_string(), Any::Undefined);
            nested_map.insert("big".to_string(), Any::BigInt(9_007_199_254_740_993));
            nested_map.insert("s".to_string(), Any::String(Arc::from("curve")));
            nested_map.insert("buf".to_string(), Any::Buffer(Arc::from([9u8, 8, 7])));
            nested_map.insert(
                "arr".to_string(),
                Any::Array(Arc::from([Any::Number(1.0), Any::String(Arc::from("ok"))])),
            );

            let items = vec![
                Any::Undefined,
                Any::Null,
                Any::Bool(false),
                Any::Bool(true),
                Any::Number(0.0),
                Any::Number(-3.25),
                Any::BigInt(-42),
                Any::String(Arc::from("glyph-node")),
                Any::Buffer(Arc::from([0xDE, 0xAD])),
                Any::Map(Arc::new(nested_map)),
            ];
            let mut enc = EncoderV1::new();
            enc.write_len(items.len() as u32);
            for item in &items {
                enc.write_any(item);
            }
            enc.write_u8(0x77);
            check_case("Any-all-tags", BLOCK_ITEM_ANY_REF_NUMBER, &enc.to_vec());
        }
    }
}
