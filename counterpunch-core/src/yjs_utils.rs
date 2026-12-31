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
use yrs::encoding::read::{Error as ReadError, Read};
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

/// An encoded v1 update, in this memory or kept outside of it and copied in
/// piece by piece. Every pass over it takes a decoder of its own.
pub trait EncodedUpdate {
    fn decoder(&self) -> DecoderV1<'_>;
    fn byte_len(&self) -> usize;
    fn is_empty(&self) -> bool {
        self.byte_len() == 0
    }
}

impl EncodedUpdate for [u8] {
    fn decoder(&self) -> DecoderV1<'_> {
        DecoderV1::from(self)
    }
    fn byte_len(&self) -> usize {
        self.len()
    }
}

impl<const N: usize> EncodedUpdate for [u8; N] {
    fn decoder(&self) -> DecoderV1<'_> {
        DecoderV1::from(self.as_slice())
    }
    fn byte_len(&self) -> usize {
        N
    }
}

impl EncodedUpdate for Vec<u8> {
    fn decoder(&self) -> DecoderV1<'_> {
        DecoderV1::from(self.as_slice())
    }
    fn byte_len(&self) -> usize {
        self.len()
    }
}

/// CW-72: Zero-allocation byte-counting Yjs v1 encoder.
struct CountingEncoderV1(usize);

impl yrs::encoding::write::Write for CountingEncoderV1 {
    #[inline]
    fn write_all(&mut self, buf: &[u8]) {
        self.0 += buf.len();
    }

    #[inline]
    fn write_u8(&mut self, _value: u8) {
        self.0 += 1;
    }
}

/// CW-72: Exact-capacity Yjs v1 encoder (avoids `Vec` doubling reallocs).
struct PreSizedEncoderV1(Vec<u8>);

impl PreSizedEncoderV1 {
    fn with_capacity(cap: usize) -> Self {
        Self(Vec::with_capacity(cap))
    }
}

impl yrs::encoding::write::Write for PreSizedEncoderV1 {
    #[inline]
    fn write_all(&mut self, buf: &[u8]) {
        self.0.extend_from_slice(buf);
    }

    #[inline]
    fn write_u8(&mut self, value: u8) {
        self.0.push(value);
    }
}

/// Bytes of an encoded update handed over at a time.
const ENCODED_PIECE_BYTES: usize = 64 * 1024;

/// Yjs v1 encoder that hands its bytes to `sink` in pieces, so that a large
/// update is never held whole.
struct PieceEncoderV1<F: FnMut(&[u8])> {
    piece: Vec<u8>,
    sink: F,
}

impl<F: FnMut(&[u8])> PieceEncoderV1<F> {
    fn new(total: usize, sink: F) -> Self {
        Self {
            piece: Vec::with_capacity(total.min(ENCODED_PIECE_BYTES)),
            sink,
        }
    }

    fn flush(&mut self) {
        if !self.piece.is_empty() {
            (self.sink)(&self.piece);
            self.piece.clear();
        }
    }
}

impl<F: FnMut(&[u8])> yrs::encoding::write::Write for PieceEncoderV1<F> {
    #[inline]
    fn write_all(&mut self, mut buf: &[u8]) {
        while self.piece.len() + buf.len() > ENCODED_PIECE_BYTES {
            let (fits, rest) = buf.split_at(ENCODED_PIECE_BYTES - self.piece.len());
            self.piece.extend_from_slice(fits);
            self.flush();
            buf = rest;
        }
        self.piece.extend_from_slice(buf);
    }

    #[inline]
    fn write_u8(&mut self, value: u8) {
        if self.piece.len() == ENCODED_PIECE_BYTES {
            self.flush();
        }
        self.piece.push(value);
    }
}

macro_rules! impl_v1_encoder {
    ($ty:ty, $to_vec:expr $(, $sink:ident)?) => {
        impl$(<$sink: FnMut(&[u8])>)? yrs::updates::encoder::Encoder for $ty {
            #[inline]
            fn to_vec(self) -> Vec<u8> {
                ($to_vec)(self)
            }
            #[inline]
            fn reset_ds_cur_val(&mut self) {}
            #[inline]
            fn write_ds_clock(&mut self, clock: u32) {
                yrs::encoding::write::Write::write_var(self, clock);
            }
            #[inline]
            fn write_ds_len(&mut self, len: u32) {
                yrs::encoding::write::Write::write_var(self, len);
            }
            #[inline]
            fn write_left_id(&mut self, id: &yrs::block::ID) {
                yrs::encoding::write::Write::write_var(self, id.client);
                yrs::encoding::write::Write::write_var(self, id.clock);
            }
            #[inline]
            fn write_right_id(&mut self, id: &yrs::block::ID) {
                yrs::encoding::write::Write::write_var(self, id.client);
                yrs::encoding::write::Write::write_var(self, id.clock);
            }
            #[inline]
            fn write_client(&mut self, client: ClientID) {
                yrs::encoding::write::Write::write_var(self, client);
            }
            #[inline]
            fn write_info(&mut self, info: u8) {
                yrs::encoding::write::Write::write_u8(self, info);
            }
            #[inline]
            fn write_parent_info(&mut self, is_y_key: bool) {
                yrs::encoding::write::Write::write_var(self, u32::from(is_y_key));
            }
            #[inline]
            fn write_type_ref(&mut self, info: u8) {
                yrs::encoding::write::Write::write_u8(self, info);
            }
            #[inline]
            fn write_len(&mut self, len: u32) {
                yrs::encoding::write::Write::write_var(self, len);
            }
            #[inline]
            fn write_any(&mut self, any: &yrs::Any) {
                any.encode(self);
            }
            fn write_json(&mut self, any: &yrs::Any) {
                let mut buf = String::new();
                any.to_json(&mut buf);
                yrs::encoding::write::Write::write_string(self, buf.as_str());
            }
            #[inline]
            fn write_key(&mut self, key: &str) {
                yrs::encoding::write::Write::write_string(self, key);
            }
        }
    };
}

impl_v1_encoder!(CountingEncoderV1, |_: CountingEncoderV1| Vec::new());
impl_v1_encoder!(PreSizedEncoderV1, |enc: PreSizedEncoderV1| enc.0);
impl_v1_encoder!(PieceEncoderV1<F>, |_: PieceEncoderV1<F>| Vec::new(), F);

/// CW-82: Zero-allocation Yjs v1 encoder that counts encoded structs (`write_info` calls).
struct StructCountEncoderV1(u32);

impl yrs::encoding::write::Write for StructCountEncoderV1 {
    #[inline]
    fn write_all(&mut self, _buf: &[u8]) {}
    #[inline]
    fn write_u8(&mut self, _value: u8) {}
}

impl yrs::updates::encoder::Encoder for StructCountEncoderV1 {
    #[inline]
    fn to_vec(self) -> Vec<u8> {
        Vec::new()
    }
    #[inline]
    fn reset_ds_cur_val(&mut self) {}
    #[inline]
    fn write_ds_clock(&mut self, _clock: u32) {}
    #[inline]
    fn write_ds_len(&mut self, _len: u32) {}
    #[inline]
    fn write_left_id(&mut self, _id: &yrs::block::ID) {}
    #[inline]
    fn write_right_id(&mut self, _id: &yrs::block::ID) {}
    #[inline]
    fn write_client(&mut self, _client: ClientID) {}
    #[inline]
    fn write_info(&mut self, _info: u8) {
        self.0 = self.0.saturating_add(1);
    }
    #[inline]
    fn write_parent_info(&mut self, _is_y_key: bool) {}
    #[inline]
    fn write_type_ref(&mut self, _info: u8) {}
    #[inline]
    fn write_len(&mut self, _len: u32) {}
    #[inline]
    fn write_any(&mut self, _any: &yrs::Any) {}
    #[inline]
    fn write_json(&mut self, _any: &yrs::Any) {}
    #[inline]
    fn write_key(&mut self, _key: &str) {}
}

/// CW-82: Count the number of Yjs structs in `txn` without allocating an encoded update buffer.
pub fn count_doc_structs<T: ReadTxn>(txn: &T) -> u32 {
    let mut counter = StructCountEncoderV1(0);
    txn.encode_state_as_update(&StateVector::default(), &mut counter);
    counter.0
}

/// CT-160: Compute the exact Yjs v1 encoded byte length of `txn` relative to `sv`
/// without allocating an output `Vec<u8>`.
pub fn encoded_state_as_update_v1_len<T: ReadTxn>(txn: &T, sv: &StateVector) -> usize {
    let mut counter = CountingEncoderV1(0);
    txn.encode_state_as_update(sv, &mut counter);
    counter.0
}

/// CW-72: Encode `txn` state diff relative to `sv` into an exact-capacity `Vec<u8>`
/// using a zero-alloc counting pass followed by a single pre-sized encoding pass.
pub fn encode_state_as_update_v1_presized<T: ReadTxn>(txn: &T, sv: &StateVector) -> Vec<u8> {
    use yrs::updates::encoder::Encoder;
    let len = encoded_state_as_update_v1_len(txn, sv);
    let mut encoder = PreSizedEncoderV1::with_capacity(len);
    txn.encode_state_as_update(sv, &mut encoder);
    encoder.to_vec()
}

/// Encode `txn` relative to `sv` in pieces: `start` gets the whole length and
/// returns what takes the pieces, in order.
pub fn encode_state_as_update_v1_in_pieces<T: ReadTxn, F: FnMut(&[u8])>(
    txn: &T,
    sv: &StateVector,
    start: impl FnOnce(usize) -> F,
) {
    let len = encoded_state_as_update_v1_len(txn, sv);
    let mut encoder = PieceEncoderV1::new(len, start(len));
    txn.encode_state_as_update(sv, &mut encoder);
    encoder.flush();
}

/// CW-211: Subtract `before` from `after`, returning only deletion ranges present
/// in `after` that were NOT already present in `before`.
fn subtract_delete_sets(after: &DeleteSet, before: &DeleteSet) -> DeleteSet {
    use std::collections::HashMap;
    use yrs::block::ID;
    let mut delta = DeleteSet::new();
    let before_map: HashMap<_, _> = before.iter().map(|(&c, r)| (c, r)).collect();
    for (&client, after_ranges) in after.iter() {
        match before_map.get(&client) {
            None => {
                for r in after_ranges.iter() {
                    let len = r.end.saturating_sub(r.start);
                    if len > 0 {
                        delta.insert(ID::new(client, r.start), len);
                    }
                }
            }
            Some(before_ranges) => {
                for r in after_ranges.iter() {
                    let mut cur = r.start;
                    for b in before_ranges.iter() {
                        if b.end <= cur {
                            continue;
                        }
                        if b.start >= r.end {
                            break;
                        }
                        if b.start > cur {
                            delta.insert(ID::new(client, cur), b.start - cur);
                        }
                        cur = cur.max(b.end);
                    }
                    if cur < r.end {
                        delta.insert(ID::new(client, cur), r.end - cur);
                    }
                }
            }
        }
    }
    delta
}

/// CW-211: Encode the exact delta of a transaction relative to `before_snap`
/// (structs created after `before_snap.state_map` + deletions added after
/// `before_snap.delete_set`) in a single exact-capacity two-pass buffer.
/// Returns an empty `Vec<u8>` if nothing changed.
pub fn encode_txn_delta_v1_presized<T: ReadTxn>(txn: &T, before_snap: &yrs::Snapshot) -> Vec<u8> {
    let bytes = std::cell::RefCell::new(Vec::new());
    encode_txn_delta_v1_in_pieces(txn, before_snap, |len| {
        bytes.borrow_mut().reserve_exact(len);
        |piece: &[u8]| bytes.borrow_mut().extend_from_slice(piece)
    });
    bytes.into_inner()
}

/// The delta of `encode_txn_delta_v1_presized` in pieces, as
/// `encode_state_as_update_v1_in_pieces` hands them over. `start` is not
/// called if nothing changed.
pub fn encode_txn_delta_v1_in_pieces<T: ReadTxn, F: FnMut(&[u8])>(
    txn: &T,
    before_snap: &yrs::Snapshot,
    start: impl FnOnce(usize) -> F,
) {
    use yrs::updates::encoder::Encode;
    let after_snap = txn.snapshot();
    let delta_ds = subtract_delete_sets(&after_snap.delete_set, &before_snap.delete_set);
    if after_snap.state_map == before_snap.state_map && delta_ds.is_empty() {
        return;
    }
    let store = txn.store();
    let mut counter = CountingEncoderV1(0);
    store.write_blocks_from(&before_snap.state_map, &mut counter);
    delta_ds.encode(&mut counter);
    let mut encoder = PieceEncoderV1::new(counter.0, start(counter.0));
    store.write_blocks_from(&before_snap.state_map, &mut encoder);
    delta_ds.encode(&mut encoder);
    encoder.flush();
}

/// CW-193: Encode a decoded `yrs::Update` into an exact-capacity `Vec<u8>` using
/// a zero-alloc counting pass followed by a single pre-sized encoding pass.
pub fn encode_update_v1_presized(update: &yrs::Update) -> Vec<u8> {
    use yrs::updates::encoder::{Encode, Encoder};
    let mut counter = CountingEncoderV1(0);
    update.encode(&mut counter);
    let mut encoder = PreSizedEncoderV1::with_capacity(counter.0);
    update.encode(&mut encoder);
    encoder.to_vec()
}

/// Merge multiple Yjs v1 updates into a single compressed v1 update.
pub fn merge_updates_v1(updates: &[&[u8]]) -> Result<Vec<u8>, String> {
    if updates.is_empty() {
        return Ok(empty_doc_state_v1());
    }
    if updates.len() == 1 {
        return Ok(updates[0].to_vec());
    }
    let mut decoded = Vec::with_capacity(updates.len());
    for u in updates {
        decoded.push(
            yrs::Update::decode_v1(u).map_err(|e| format!("merge_updates_v1 failed: {e:?}"))?,
        );
    }
    let merged = yrs::Update::merge_updates(decoded);
    Ok(encode_update_v1_presized(&merged))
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

/// Advance `decoder` past a single lib0 `Any` value without allocating `String`,
/// `Vec`, `HashMap`, or `Arc` payloads, validating UTF-8 on strings/map keys.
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

/// Read an item's origin/right_origin and optional parent header without allocating.
/// Calls `on_sub` if `parent_sub` is present; returns `true` iff both `expected_parent`
/// and `expected_sub` (when `Some`) matched.
fn read_item_parent_header(
    decoder: &mut DecoderV1<'_>,
    info: u8,
    expected_parent: Option<&str>,
    expected_sub: Option<&str>,
    mut on_sub: impl FnMut(&str),
) -> Result<bool, ReadError> {
    let cant_copy_parent_info = (info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN)) == 0;
    if info & HAS_ORIGIN != 0 {
        let _ = decoder.read_left_id()?;
    }
    if info & HAS_RIGHT_ORIGIN != 0 {
        let _ = decoder.read_right_id()?;
    }
    if !cant_copy_parent_info {
        return Ok(false);
    }
    let parent_matches = if decoder.read_parent_info()? {
        let name = decoder.read_string()?;
        expected_parent == Some(name)
    } else {
        let _ = decoder.read_left_id()?;
        false
    };
    let sub_matches = if info & HAS_PARENT_SUB != 0 {
        let sub = decoder.read_string()?;
        on_sub(sub);
        expected_sub == Some(sub)
    } else {
        false
    };
    Ok(parent_matches && sub_matches)
}

/// CW-224: Shared lib0 Yjs v1 struct-table decoder loop used by
/// `inspect_update_v1` and `extract_root_map_string_values_v1`.
/// Returns the `DecoderV1` positioned right at the start of the `DeleteSet`.
fn walk_update_v1_structs<'a>(
    update: &'a (impl EncodedUpdate + ?Sized),
    context: &str,
    mut on_client: impl FnMut(ClientID),
    mut on_struct: impl FnMut(ClientID, &mut u32, u8, &mut DecoderV1<'a>) -> Result<(), String>,
) -> Result<DecoderV1<'a>, String> {
    let mut decoder = update.decoder();
    let client_count: u32 = decoder.read_var().map_err(|e| format!("{context}: {e:?}"))?;
    for _ in 0..client_count {
        let count: u32 = decoder.read_var().map_err(|e| format!("{context}: {e:?}"))?;
        let client: ClientID = decoder
            .read_client()
            .map_err(|e| format!("{context}: {e:?}"))?;
        let mut clock: u32 = decoder.read_var().map_err(|e| format!("{context}: {e:?}"))?;
        on_client(client);
        for _ in 0..count {
            let info = decoder
                .read_info()
                .map_err(|e| format!("{context}: {e:?}"))?;
            on_struct(client, &mut clock, info, &mut decoder)?;
        }
    }
    Ok(decoder)
}

/// Inspect a Yjs v1 binary update without constructing a `Doc`.
pub fn inspect_update_v1(update: &(impl EncodedUpdate + ?Sized)) -> Result<UpdateInspection, String> {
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

    let mut struct_count: u32 = 0;
    let mut min_clocks: HashMap<u64, u32> = HashMap::new();
    let mut max_clocks: HashMap<u64, u32> = HashMap::new();
    let mut clients_set: BTreeSet<u64> = BTreeSet::new();
    let mut parent_subs_set: BTreeSet<String> = BTreeSet::new();

    let mut decoder = walk_update_v1_structs(
        update,
        "inspect_update_v1",
        |client| {
            clients_set.insert(client);
        },
        |client, clock, info, decoder| {
            struct_count = struct_count.saturating_add(1);
            match info {
                BLOCK_SKIP_REF_NUMBER => {
                    let len = decoder
                        .read_len()
                        .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                    *clock = clock
                        .checked_add(len)
                        .ok_or_else(|| "inspect_update_v1: clock overflow".to_string())?;
                }
                _ => {
                    let len = if info == BLOCK_GC_REF_NUMBER {
                        decoder
                            .read_len()
                            .map_err(|e| format!("inspect_update_v1: {e:?}"))?
                    } else {
                        let _ = read_item_parent_header(decoder, info, None, None, |sub| {
                            parent_subs_set.insert(sub.to_string());
                        })
                        .map_err(|e| format!("inspect_update_v1: {e:?}"))?;
                        skip_item_content_and_len(decoder, info)
                            .map_err(|e| format!("inspect_update_v1: {e:?}"))?
                    };
                    let end = clock
                        .checked_add(len)
                        .ok_or_else(|| "inspect_update_v1: clock overflow".to_string())?;
                    min_clocks
                        .entry(client)
                        .and_modify(|m| *m = (*m).min(*clock))
                        .or_insert(*clock);
                    max_clocks
                        .entry(client)
                        .and_modify(|m| *m = (*m).max(end))
                        .or_insert(end);
                    *clock = end;
                }
            }
            Ok(())
        },
    )?;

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
pub fn count_encoded_structs_v1(update: &(impl EncodedUpdate + ?Sized)) -> Result<u32, String> {
    Ok(inspect_update_v1(update)?.struct_count)
}

fn check_update_applied_on_doc(
    doc: &Doc,
    update: &(impl EncodedUpdate + ?Sized),
    require_structs: bool,
    check_delete_clock_in_sv: bool,
) -> Result<bool, String> {
    if update.is_empty() {
        return Ok(true);
    }
    let inspected = inspect_update_v1(update)?;
    if require_structs && inspected.max_clocks.is_empty() {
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
        if check_delete_clock_in_sv && sv.get(&client) < clock.saturating_add(len) {
            return Ok(false);
        }
        if !store.is_range_deleted(client, clock, len) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// True when `update` carries at least one non-skip change and `doc` already holds
/// every struct clock and every deletion range in `update`.
/// Mirrors `cloud-adapter-wal-restore.ts::unsentRowIsIntegrated`.
pub fn unsent_row_is_integrated_on_doc(doc: &Doc, update: &(impl EncodedUpdate + ?Sized)) -> Result<bool, String> {
    check_update_applied_on_doc(doc, update, true, false)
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
pub fn classify_unsent_row_on_doc(doc: &Doc, update: &(impl EncodedUpdate + ?Sized), document_id: &str) -> UnsentRowVerdict {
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
pub fn is_update_noop_on_doc(doc: &Doc, update: &(impl EncodedUpdate + ?Sized)) -> Result<bool, String> {
    check_update_applied_on_doc(doc, update, false, true)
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
    update: &(impl EncodedUpdate + ?Sized),
    map_name: &str,
    key_name: &str,
) -> Result<Vec<String>, String> {
    if update.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let _ = walk_update_v1_structs(
        update,
        "extract_root_map_string_values_v1",
        |_| {},
        |_client, _clock, info, decoder| {
            match info {
                BLOCK_GC_REF_NUMBER | BLOCK_SKIP_REF_NUMBER => {
                    let _ = decoder
                        .read_len()
                        .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                }
                _ => {
                    let matches_target = read_item_parent_header(
                        decoder,
                        info,
                        Some(map_name),
                        Some(key_name),
                        |_| {},
                    )
                    .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                    let tag = info & 0b0001_1111;
                    if matches_target && tag == BLOCK_ITEM_ANY_REF_NUMBER {
                        let len = decoder
                            .read_len()
                            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                        for _ in 0..len {
                            let val = decoder.read_any().map_err(|e| {
                                format!("extract_root_map_string_values_v1: {e:?}")
                            })?;
                            if let yrs::Any::String(s) = val {
                                if !s.is_empty() {
                                    out.push(s.to_string());
                                }
                            }
                        }
                    } else {
                        let _ = skip_item_content_and_len(decoder, info)
                            .map_err(|e| format!("extract_root_map_string_values_v1: {e:?}"))?;
                    }
                }
            }
            Ok(())
        },
    )?;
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

    #[test]
    fn a_deletion_beyond_the_known_clocks_is_not_integrated() {
        use yrs::{updates::decoder::Decode, Doc, Map, ReadTxn, StateVector, Transact, Update};
        let apply = |doc: &Doc, update: &[u8]| {
            doc.transact_mut()
                .apply_update(Update::decode_v1(update).unwrap())
        };
        let source = Doc::with_client_id(1);
        let map = source.get_or_insert_map("glyph");
        let mut updates = Vec::new();
        for n in 0..5 {
            let before = source.transact().state_vector();
            map.insert(&mut source.transact_mut(), format!("k{n}"), n);
            updates.push(source.transact().encode_state_as_update_v1(&before));
        }
        map.remove(&mut source.transact_mut(), "k4");
        let known = source.transact().state_vector();
        let deletion = source.transact().encode_state_as_update_v1(&known);
        let all = source
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        for held in 1..5 {
            let copy = Doc::with_client_id(2);
            for update in &updates[..held] {
                apply(&copy, update);
            }
            assert!(!check_update_applied_on_doc(&copy, &deletion, false, false).unwrap());
        }
        let copy = Doc::with_client_id(2);
        apply(&copy, &all);
        assert!(check_update_applied_on_doc(&copy, &deletion, false, false).unwrap());
    }

    #[test]
    fn cw72_encode_state_as_update_v1_presized_matches_yrs_byte_for_byte() {
        use yrs::{Array, ArrayPrelim, MapPrelim, TextPrelim};
        let doc = Doc::with_client_id(77);
        {
            let mut txn = doc.transact_mut();
            let root = txn.get_or_insert_map("font");
            root.insert(&mut txn, "name", "Counterpunch");
            let glyphs = root.insert(&mut txn, "glyphs", MapPrelim::<yrs::Any>::new());
            let g = glyphs.insert(&mut txn, "a", MapPrelim::<yrs::Any>::new());
            g.insert(&mut txn, "width", 500.0);
            let arr = g.insert(
                &mut txn,
                "nodes",
                ArrayPrelim::<Vec<yrs::Any>, yrs::Any>::from(vec![
                    yrs::Any::Number(10.0),
                    yrs::Any::Number(20.0),
                    yrs::Any::Bool(true),
                ]),
            );
            arr.remove(&mut txn, 1);
            let _text = root.insert(&mut txn, "features", TextPrelim::new("feature kern {}"));
        }
        let sv_after_first = doc.transact().state_vector();
        {
            let mut txn = doc.transact_mut();
            let root = txn.get_or_insert_map("font");
            root.insert(&mut txn, "extra", "second-txn");
            root.remove(&mut txn, "name");
        }
        let txn = doc.transact();
        let expected_full = txn.encode_state_as_update_v1(&StateVector::default());
        let actual_full = encode_state_as_update_v1_presized(&txn, &StateVector::default());
        assert_eq!(actual_full, expected_full);

        let expected_diff = txn.encode_state_as_update_v1(&sv_after_first);
        let actual_diff = encode_state_as_update_v1_presized(&txn, &sv_after_first);
        assert_eq!(actual_diff, expected_diff);

        // CW-82: zero-alloc struct count matches decoded struct count.
        assert_eq!(
            count_doc_structs(&txn),
            count_encoded_structs_v1(&expected_full).unwrap()
        );

        // CW-193: encode_update_v1_presized matches yrs::Update::encode_v1 byte-for-byte,
        // and split_yjs_update_v1_streaming produces bit-identical parts to split_yjs_update_v1.
        let decoded = yrs::Update::decode_v1(&expected_full).unwrap();
        assert_eq!(
            encode_update_v1_presized(&decoded),
            yrs::updates::encoder::Encode::encode_v1(&decoded)
        );
        let expected_parts = crate::update_split::split_yjs_update_v1(&expected_full, 64, 128).unwrap();
        assert!(expected_parts.len() > 1, "should split into multiple parts");
        let mut streamed_parts = Vec::new();
        assert!(crate::update_split::split_yjs_update_v1_streaming(
            &expected_full,
            64,
            128,
            |part| streamed_parts.push(part)
        ));
        assert_eq!(streamed_parts, expected_parts);
    }
}


pub mod room_move {
// Carrying edits over from rooms a layout rebase moved away from.
//
// Direct Rust port of `editor/webapp/js/filesystem-plugins/cloud-room-move.ts`
// backed by `yrs::Store`.

use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, ReadTxn, Snapshot, Transact};

/// Encode a `Doc`'s current snapshot as Yjs v1 bytes.
pub fn encode_doc_snapshot_v1(doc: &Doc) -> Vec<u8> {
    let txn = doc.transact();
    txn.snapshot().encode_v1()
}

/// Keys of `root_map_name` that changed (created or deleted) after `snapshot_bytes`
/// was taken.
pub fn keys_changed_since_snapshot(
    doc: &Doc,
    root_map_name: &str,
    snapshot_bytes: &[u8],
) -> Result<Vec<String>, String> {
    let snapshot = Snapshot::decode_v1(snapshot_bytes)
        .map_err(|e| format!("keys_changed_since_snapshot: invalid snapshot: {e:?}"))?;
    let txn = doc.transact();
    Ok(txn
        .store()
        .keys_changed_since_snapshot(root_map_name, &snapshot))
}

/// True when the root map entry `key` in `root_map_name` is still untouched
/// since the move seed (`seed_client`, `seed_clock`): live, created by `seed_client`,
/// and every nested item has `clock < seed_clock`.
pub fn is_untouched_seed_entry(
    doc: &Doc,
    root_map_name: &str,
    key: &str,
    seed_client: u64,
    seed_clock: u32,
) -> bool {
    let txn = doc.transact();
    txn.store()
        .is_untouched_seed_entry(root_map_name, key, seed_client, seed_clock)
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{Map, MapPrelim, StateVector, Update, WriteTxn};

    #[test]
    fn snapshot_diff_and_untouched_seed_detection() {
        let doc = Doc::with_client_id(100);
        {
            let mut txn = doc.transact_mut();
            let root = txn.get_or_insert_map("catalog");
            root.insert(&mut txn, "g1", MapPrelim::from([("name", "A")]));
            root.insert(&mut txn, "g2", MapPrelim::from([("name", "B")]));
        }
        let seed_clock = doc.transact().state_vector().get(&100);
        let snap = encode_doc_snapshot_v1(&doc);

        assert!(is_untouched_seed_entry(&doc, "catalog", "g1", 100, seed_clock));
        assert!(is_untouched_seed_entry(&doc, "catalog", "g2", 100, seed_clock));
        assert!(keys_changed_since_snapshot(&doc, "catalog", &snap)
            .unwrap()
            .is_empty());

        // Remote client edits g2 and adds g3
        let peer = Doc::with_client_id(200);
        let initial = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        {
            let mut txn = peer.transact_mut();
            txn.apply_update(Update::decode_v1(&initial).unwrap());
        }
        let delta = {
            let mut txn = peer.transact_mut();
            let root = txn.get_or_insert_map("catalog");
            root.insert(&mut txn, "g3", MapPrelim::from([("name", "C")]));
            root.remove(&mut txn, "g2");
            txn.encode_update_v1()
        };
        {
            let mut txn = doc.transact_mut();
            txn.apply_update(Update::decode_v1(&delta).unwrap());
        }

        let changed = keys_changed_since_snapshot(&doc, "catalog", &snap).unwrap();
        assert_eq!(changed, vec!["g2".to_string(), "g3".to_string()]);
        assert!(is_untouched_seed_entry(&doc, "catalog", "g1", 100, seed_clock));
        assert!(!is_untouched_seed_entry(&doc, "catalog", "g2", 100, seed_clock));
        assert!(!is_untouched_seed_entry(&doc, "catalog", "g3", 100, seed_clock));
    }
}

}


pub mod update_split {
// Split one Yjs v1 update into several smaller Yjs v1 updates.
//
// Direct Rust port of `editor/webapp/js/cloud-update-split.ts`.
// Applied in order, the parts give the exact state of the original update:
// every struct of the original is in exactly one part, in clock order, and
// the delete set travels last.

use std::collections::BTreeMap;

use yrs::block::{
    ClientID, BLOCK_GC_REF_NUMBER, BLOCK_ITEM_ANY_REF_NUMBER,
    BLOCK_ITEM_DELETED_REF_NUMBER, BLOCK_ITEM_JSON_REF_NUMBER, BLOCK_ITEM_STRING_REF_NUMBER,
    BLOCK_SKIP_REF_NUMBER, HAS_ORIGIN, HAS_PARENT_SUB, HAS_RIGHT_ORIGIN,
};
use yrs::encoding::read::{Cursor, Error as ReadError, Read};
use yrs::encoding::write::Write;
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::updates::encoder::{Encoder, EncoderV1};
use yrs::{Any, DeleteSet, ID};

const PART_HEADER_RESERVE: usize = 32;

#[derive(Clone)]
enum ParentRef {
    Named(String),
    Id(ID),
}

#[derive(Clone)]
enum SplittablePayload {
    /// UTF-16 code units of a Yjs `ContentString`.
    Utf16String(Vec<u16>),
    /// Values of a Yjs `ContentAny`.
    Any(Vec<Any>),
    /// Raw JSON strings of a Yjs `ContentJSON`.
    Json(Vec<String>),
    /// Yjs `ContentDeleted` marker.
    Deleted,
}

#[derive(Clone)]
struct ItemMeta {
    info: u8,
    origin: Option<ID>,
    right_origin: Option<ID>,
    parent: Option<ParentRef>,
    parent_sub: Option<String>,
    payload: SplittablePayload,
}

#[derive(Clone)]
struct ParsedStruct<'a> {
    client: ClientID,
    clock: u32,
    len: u32,
    raw_bytes: &'a [u8],
    splittable: Option<ItemMeta>,
}

impl<'a> ParsedStruct<'a> {
    fn is_splittable(&self) -> bool {
        self.len > 1 && self.splittable.is_some()
    }

    fn safe_cut(&self, start: u32, cut: u32) -> u32 {
        let Some(meta) = &self.splittable else {
            return cut;
        };
        let SplittablePayload::Utf16String(units) = &meta.payload else {
            return cut;
        };
        let idx = (cut as usize).saturating_sub(1);
        if idx < units.len() {
            let code = units[idx];
            if (0xd800..=0xdbff).contains(&code) {
                return if cut - 1 > start { cut - 1 } else { cut + 1 };
            }
        }
        cut
    }

    fn encode_piece(&self, start: u32, end: u32) -> Vec<u8> {
        if start == 0 && end == self.len {
            return self.raw_bytes.to_vec();
        }
        let meta = self
            .splittable
            .as_ref()
            .expect("encode_piece called with sub-range on non-splittable struct");

        let mut enc = EncoderV1::new();
        let origin = if start > 0 {
            Some(ID::new(self.client, self.clock + start - 1))
        } else {
            meta.origin
        };
        let right_origin = meta.right_origin;

        let mut info = meta.info & 0b0001_1111;
        if origin.is_some() {
            info |= HAS_ORIGIN;
        }
        if right_origin.is_some() {
            info |= HAS_RIGHT_ORIGIN;
        }
        let cant_copy_parent_info = origin.is_none() && right_origin.is_none();
        if cant_copy_parent_info && meta.parent_sub.is_some() {
            info |= HAS_PARENT_SUB;
        }

        enc.write_info(info);
        if let Some(o) = origin {
            enc.write_left_id(&o);
        }
        if let Some(ro) = right_origin {
            enc.write_right_id(&ro);
        }
        if cant_copy_parent_info {
            match meta.parent.as_ref().expect("parent required when no origins") {
                ParentRef::Named(name) => {
                    enc.write_parent_info(true);
                    enc.write_string(name);
                }
                ParentRef::Id(id) => {
                    enc.write_parent_info(false);
                    enc.write_left_id(id);
                }
            }
            if let Some(sub) = &meta.parent_sub {
                enc.write_string(sub);
            }
        }

        let s = start as usize;
        let e = end as usize;
        match &meta.payload {
            SplittablePayload::Utf16String(units) => {
                let text = String::from_utf16_lossy(&units[s..e]);
                enc.write_string(&text);
            }
            SplittablePayload::Any(items) => {
                enc.write_len((e - s) as u32);
                for v in &items[s..e] {
                    enc.write_any(v);
                }
            }
            SplittablePayload::Json(items) => {
                enc.write_len((e - s) as u32);
                for v in &items[s..e] {
                    enc.write_string(v);
                }
            }
            SplittablePayload::Deleted => {
                enc.write_len((e - s) as u32);
            }
        }

        enc.to_vec()
    }
}

struct StructPiece<'a> {
    client: ClientID,
    clock: u32,
    end_offset: u32,
    bytes: std::borrow::Cow<'a, [u8]>,
}

struct ClientGroup<'a> {
    client: ClientID,
    first_clock: u32,
    pieces: Vec<std::borrow::Cow<'a, [u8]>>,
}

struct DeleteRange {
    client: ClientID,
    clock: u32,
    len: u32,
}

struct PartBuilder<'a> {
    groups: Vec<ClientGroup<'a>>,
    bytes: usize,
    deletes: Vec<DeleteRange>,
}

impl<'a> PartBuilder<'a> {
    fn new() -> Self {
        Self {
            groups: Vec::new(),
            bytes: PART_HEADER_RESERVE,
            deletes: Vec::new(),
        }
    }

    fn has_structs(&self) -> bool {
        self.groups.iter().any(|g| !g.pieces.is_empty())
    }

    fn append_piece(&mut self, piece: StructPiece<'a>) {
        let need_new_group = self
            .groups
            .last()
            .map(|g| g.client != piece.client)
            .unwrap_or(true);
        if need_new_group {
            self.bytes += client_header_bytes(1, piece.client, piece.clock);
            self.groups.push(ClientGroup {
                client: piece.client,
                first_clock: piece.clock,
                pieces: Vec::new(),
            });
        }
        self.bytes += piece.bytes.len();
        self.groups.last_mut().unwrap().pieces.push(piece.bytes);
    }

    fn encode(self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.bytes + 64);
        let non_empty_groups: Vec<ClientGroup<'a>> = self
            .groups
            .into_iter()
            .filter(|g| !g.pieces.is_empty())
            .collect();
        out.write_var(non_empty_groups.len() as u32);
        for group in non_empty_groups {
            out.write_var(group.pieces.len() as u32);
            out.write_var(group.client);
            out.write_var(group.first_clock);
            for bytes in group.pieces {
                out.extend_from_slice(&bytes);
            }
        }

        let mut by_client: BTreeMap<ClientID, Vec<(u32, u32)>> = BTreeMap::new();
        for range in self.deletes {
            by_client
                .entry(range.client)
                .or_default()
                .push((range.clock, range.len));
        }
        out.write_var(by_client.len() as u32);
        for (client, list) in by_client {
            out.write_var(client);
            out.write_var(list.len() as u32);
            for (clock, len) in list {
                out.write_var(clock);
                out.write_var(len);
            }
        }
        out
    }
}

fn var_uint_byte_len(mut value: u64) -> usize {
    let mut len = 1;
    while value > 0x7f {
        len += 1;
        value >>= 7;
    }
    len
}

fn client_header_bytes(struct_count: usize, client: ClientID, clock: u32) -> usize {
    var_uint_byte_len(struct_count as u64)
        + var_uint_byte_len(client)
        + var_uint_byte_len(clock as u64)
}

fn largest_piece_that_fits<'a>(
    parsed: &ParsedStruct<'a>,
    start: u32,
    room: usize,
) -> Option<StructPiece<'a>> {
    let mut low = start + 1;
    let mut high = parsed.len;
    let mut best: Option<StructPiece<'a>> = None;
    while low <= high {
        let mid = low + (high - low) / 2;
        let end = parsed.safe_cut(start, mid);
        if end <= start || end > parsed.len {
            if mid == 0 {
                break;
            }
            high = mid - 1;
            continue;
        }
        let bytes = parsed.encode_piece(start, end);
        if bytes.len() <= room {
            best = Some(StructPiece {
                client: parsed.client,
                clock: parsed.clock + start,
                end_offset: end,
                bytes: std::borrow::Cow::Owned(bytes),
            });
            low = mid + 1;
        } else {
            if mid == 0 {
                break;
            }
            high = mid - 1;
        }
    }
    best
}

fn parse_update_for_split<'a>(
    update: &'a [u8],
    target_bytes: usize,
) -> Result<(Vec<ParsedStruct<'a>>, Vec<DeleteRange>), ReadError> {
    let mut decoder = DecoderV1::new(Cursor::new(update));
    let client_count: u32 = decoder.read_var()?;
    let mut structs = Vec::new();

    for _ in 0..client_count {
        let count: u32 = decoder.read_var()?;
        let client: ClientID = decoder.read_client()?;
        let mut clock: u32 = decoder.read_var()?;

        for _ in 0..count {
            let start_pos = decoder.pos();
            let info = decoder.read_info()?;
            match info {
                BLOCK_GC_REF_NUMBER | BLOCK_SKIP_REF_NUMBER => {
                    let len = decoder.read_len()?;
                    let end_pos = decoder.pos();
                    structs.push(ParsedStruct {
                        client,
                        clock,
                        len,
                        raw_bytes: &update[start_pos..end_pos],
                        splittable: None,
                    });
                    clock = clock.checked_add(len).ok_or(ReadError::UnexpectedValue)?;
                }
                _ => {
                    let _ = super::read_item_parent_header(&mut decoder, info, None, None, |_| {})?;
                    let len = super::skip_item_content_and_len(&mut decoder, info)?;
                    let end_pos = decoder.pos();

                    let tag = info & 0b0001_1111;
                    // CW-75: Only decode ItemMeta + SplittablePayload when the struct is large
                    // enough that it could need splitting across parts.
                    let needs_split_decode = len > 1
                        && end_pos - start_pos + PART_HEADER_RESERVE + 32 > target_bytes
                        && matches!(
                            tag,
                            BLOCK_ITEM_STRING_REF_NUMBER
                                | BLOCK_ITEM_ANY_REF_NUMBER
                                | BLOCK_ITEM_JSON_REF_NUMBER
                                | BLOCK_ITEM_DELETED_REF_NUMBER
                        );
                    let splittable = if needs_split_decode {
                        let mut sub_dec =
                            DecoderV1::new(Cursor::new(&update[start_pos..end_pos]));
                        let _info = sub_dec.read_info()?;
                        let cant_copy_parent_info = (info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN)) == 0;
                        let origin = if info & HAS_ORIGIN != 0 {
                            Some(sub_dec.read_left_id()?)
                        } else {
                            None
                        };
                        let right_origin = if info & HAS_RIGHT_ORIGIN != 0 {
                            Some(sub_dec.read_right_id()?)
                        } else {
                            None
                        };
                        let mut parent = None;
                        let mut parent_sub = None;
                        if cant_copy_parent_info {
                            if sub_dec.read_parent_info()? {
                                parent = Some(ParentRef::Named(sub_dec.read_string()?.to_string()));
                            } else {
                                parent = Some(ParentRef::Id(sub_dec.read_left_id()?));
                            }
                            if info & HAS_PARENT_SUB != 0 {
                                parent_sub = Some(sub_dec.read_string()?.to_string());
                            }
                        }
                        let payload = match tag {
                            BLOCK_ITEM_STRING_REF_NUMBER => {
                                let s = sub_dec.read_string()?;
                                let units: Vec<u16> = s.encode_utf16().collect();
                                SplittablePayload::Utf16String(units)
                            }
                            BLOCK_ITEM_ANY_REF_NUMBER => {
                                let count = sub_dec.read_len()?;
                                let mut vals = Vec::with_capacity(count as usize);
                                for _ in 0..count {
                                    vals.push(sub_dec.read_any()?);
                                }
                                SplittablePayload::Any(vals)
                            }
                            BLOCK_ITEM_JSON_REF_NUMBER => {
                                let count = sub_dec.read_len()?;
                                let mut vals = Vec::with_capacity(count as usize);
                                for _ in 0..count {
                                    vals.push(sub_dec.read_string()?.to_string());
                                }
                                SplittablePayload::Json(vals)
                            }
                            BLOCK_ITEM_DELETED_REF_NUMBER => {
                                let _ = sub_dec.read_len()?;
                                SplittablePayload::Deleted
                            }
                            _ => unreachable!(),
                        };
                        Some(ItemMeta {
                            info,
                            origin,
                            right_origin,
                            parent,
                            parent_sub,
                            payload,
                        })
                    } else {
                        None
                    };
                    structs.push(ParsedStruct {
                        client,
                        clock,
                        len,
                        raw_bytes: &update[start_pos..end_pos],
                        splittable,
                    });
                    clock = clock.checked_add(len).ok_or(ReadError::UnexpectedValue)?;
                }
            }
        }
    }

    let delete_set = DeleteSet::decode(&mut decoder)?;
    let mut ranges = Vec::new();
    for (&client, client_ranges) in delete_set.iter() {
        for r in client_ranges.iter() {
            let len = r.end.saturating_sub(r.start);
            if len > 0 {
                ranges.push(DeleteRange {
                    client,
                    clock: r.start,
                    len,
                });
            }
        }
    }

    Ok((structs, ranges))
}

/// CW-193: Streaming variant of `split_yjs_update_v1` that invokes `on_part` as
/// each part is encoded so callers can copy & drop each buffer immediately without
/// retaining all parts simultaneously in WASM linear memory.
/// Returns `true` on success, `false` when decoding fails or a single unsplittable
/// value exceeds `max_bytes`.
pub fn split_yjs_update_v1_streaming(
    update: &[u8],
    target_bytes: usize,
    max_bytes: usize,
    mut on_part: impl FnMut(Vec<u8>),
) -> bool {
    let target_bytes = target_bytes.min(max_bytes);
    if update.len() <= max_bytes {
        on_part(update.to_vec());
        return true;
    }
    let Ok((structs, delete_ranges)) = parse_update_for_split(update, target_bytes) else {
        return false;
    };

    // CW-85 / CW-193: Encode and stream each completed PartBuilder immediately.
    let mut part: PartBuilder<'_> = PartBuilder::new();
    let mut flush_part = |part: &mut PartBuilder<'_>| -> bool {
        if part.has_structs() {
            let finished = std::mem::replace(part, PartBuilder::new()).encode();
            if finished.len() > max_bytes {
                return false;
            }
            on_part(finished);
        } else {
            *part = PartBuilder::new();
        }
        true
    };

    for parsed in structs {
        let mut start: u32 = 0;
        let mut cached_whole: Option<(u32, Vec<u8>)> = None;
        while start < parsed.len {
            let same_client = part
                .groups
                .last()
                .map(|g| g.client == parsed.client)
                .unwrap_or(false);
            let header = if same_client {
                0
            } else {
                client_header_bytes(1, parsed.client, parsed.clock + start) + 8
            };
            let room = target_bytes.saturating_sub(part.bytes + header);
            if room == 0 && !part.groups.is_empty() {
                if !flush_part(&mut part) {
                    return false;
                }
                continue;
            }
            let whole_len = if start == 0 {
                parsed.raw_bytes.len()
            } else {
                if !matches!(cached_whole, Some((cs, _)) if cs == start) {
                    cached_whole = Some((start, parsed.encode_piece(start, parsed.len)));
                }
                cached_whole.as_ref().unwrap().1.len()
            };

            fn append_whole<'a>(
                part: &mut PartBuilder<'a>,
                parsed: &ParsedStruct<'a>,
                start: u32,
                cached_whole: &mut Option<(u32, Vec<u8>)>,
            ) {
                let whole = if start == 0 {
                    std::borrow::Cow::Borrowed(parsed.raw_bytes)
                } else {
                    std::borrow::Cow::Owned(cached_whole.take().unwrap().1)
                };
                part.append_piece(StructPiece {
                    client: parsed.client,
                    clock: parsed.clock + start,
                    end_offset: parsed.len,
                    bytes: whole,
                });
            }

            if whole_len <= room {
                append_whole(&mut part, &parsed, start, &mut cached_whole);
                start = parsed.len;
                continue;
            }

            if parsed.is_splittable() {
                if room > 0 {
                    if let Some(piece) = largest_piece_that_fits(&parsed, start, room) {
                        let next_start = piece.end_offset;
                        part.append_piece(piece);
                        start = next_start;
                        if !flush_part(&mut part) {
                            return false;
                        }
                        continue;
                    }
                }
                if !part.groups.is_empty() {
                    if !flush_part(&mut part) {
                        return false;
                    }
                    continue;
                }
                let hard_room = max_bytes.saturating_sub(PART_HEADER_RESERVE + header);
                let Some(unit) = largest_piece_that_fits(&parsed, start, hard_room) else {
                    return false;
                };
                let next_start = unit.end_offset;
                part.append_piece(unit);
                start = next_start;
                if !flush_part(&mut part) {
                    return false;
                }
                continue;
            }

            if !part.groups.is_empty() {
                if !flush_part(&mut part) {
                    return false;
                }
                continue;
            }
            if whole_len + PART_HEADER_RESERVE + header > max_bytes {
                return false;
            }
            append_whole(&mut part, &parsed, start, &mut cached_whole);
            start = parsed.len;
            if !flush_part(&mut part) {
                return false;
            }
        }
    }

    // Deletions travel last so every item they refer to has arrived.
    let mut struct_bytes = part.bytes;
    let mut part_has_structs = part.has_structs();
    let mut delete_counts: BTreeMap<ClientID, usize> = BTreeMap::new();
    let mut delete_body_bytes: usize = 0;

    for range in delete_ranges {
        let non_empty = !part.deletes.is_empty() || part_has_structs;
        let prev_count = delete_counts.get(&range.client).copied().unwrap_or(0);
        let next_client_count = if prev_count == 0 {
            delete_counts.len() + 1
        } else {
            delete_counts.len()
        };
        let range_varint_bytes =
            var_uint_byte_len(range.clock as u64) + var_uint_byte_len(range.len as u64);
        let header_delta = if prev_count == 0 {
            var_uint_byte_len(range.client) + var_uint_byte_len(1)
        } else {
            var_uint_byte_len((prev_count + 1) as u64) - var_uint_byte_len(prev_count as u64)
        };
        let next_delete_body_bytes = delete_body_bytes + header_delta + range_varint_bytes;
        let next_delete_set_bytes =
            var_uint_byte_len(next_client_count as u64) + next_delete_body_bytes;

        if non_empty && struct_bytes + next_delete_set_bytes > target_bytes {
            let finished = std::mem::replace(&mut part, PartBuilder::new()).encode();
            if finished.len() > max_bytes {
                return false;
            }
            on_part(finished);
            struct_bytes = part.bytes;
            part_has_structs = false;
            delete_counts.clear();
            delete_body_bytes =
                var_uint_byte_len(range.client) + var_uint_byte_len(1) + range_varint_bytes;
            delete_counts.insert(range.client, 1);
        } else {
            delete_counts.insert(range.client, prev_count + 1);
            delete_body_bytes = next_delete_body_bytes;
        }
        part.deletes.push(range);
    }

    if part.has_structs() || !part.deletes.is_empty() {
        let finished = part.encode();
        if finished.len() > max_bytes {
            return false;
        }
        on_part(finished);
    }

    true
}

/// Split `update` into parts of at most `max_bytes`, each aiming for `target_bytes`.
/// Returns `Some(vec![update.to_vec()])` when it already fits, and `None` when
/// decoding fails or a single unsplittable value exceeds `max_bytes`.
pub fn split_yjs_update_v1(
    update: &[u8],
    target_bytes: usize,
    max_bytes: usize,
) -> Option<Vec<Vec<u8>>> {
    let mut encoded = Vec::new();
    if split_yjs_update_v1_streaming(update, target_bytes, max_bytes, |part| {
        encoded.push(part);
    }) {
        Some(encoded)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{Array, Doc, GetString, Map, ReadTxn, StateVector, Text, Transact, Update, WriteTxn};

    #[test]
    fn splits_large_text_with_surrogate_pairs_and_deletions() {
        let src = Doc::with_client_id(42);
        {
            let mut txn = src.transact_mut();
            let text = txn.get_or_insert_text("features");
            // Mix ASCII and 4-byte emoji (UTF-16 surrogate pairs)
            let chunk = "feature liga { sub f i by fi; } liga; # 🔤✨\n";
            text.insert(&mut txn, 0, &chunk.repeat(80));
            text.remove_range(&mut txn, 10, 40);
            let arr = txn.get_or_insert_array("items");
            for i in 0..200i64 {
                arr.push_back(&mut txn, i);
            }
            let map = txn.get_or_insert_map("meta");
            for i in 0..40 {
                map.insert(&mut txn, format!("k{i}"), format!("value-{i}-{}", "x".repeat(20)));
            }
            map.remove(&mut txn, "k5");
        }
        let full = src
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        assert!(full.len() > 2000);

        let parts = split_yjs_update_v1(&full, 256, 512).expect("must split cleanly");
        assert!(parts.len() > 4, "expected multiple parts, got {}", parts.len());
        for (i, p) in parts.iter().enumerate() {
            assert!(p.len() <= 512, "part {i} exceeded max_bytes: {}", p.len());
        }

        let dst = Doc::with_client_id(99);
        for p in &parts {
            let mut txn = dst.transact_mut();
            let u = Update::decode_v1(p).expect("part must decode");
            txn.apply_update(u);
            assert!(txn.store().pending_update().is_none(), "part left pending structs");
            assert!(txn.store().pending_ds().is_none(), "part left pending ds");
        }

        let src_txn = src.transact();
        let dst_txn = dst.transact();
        assert_eq!(
            src_txn.get_text("features").unwrap().get_string(&src_txn),
            dst_txn.get_text("features").unwrap().get_string(&dst_txn),
        );
        assert_eq!(
            src_txn.get_array("items").unwrap().len(&src_txn),
            dst_txn.get_array("items").unwrap().len(&dst_txn),
        );
        assert_eq!(
            src_txn.get_map("meta").unwrap().len(&src_txn),
            dst_txn.get_map("meta").unwrap().len(&dst_txn),
        );
        assert!(dst_txn.get_map("meta").unwrap().get(&dst_txn, "k5").is_none());
    }
}

}


pub mod update_integrity {
// Quality gate for Yjs update bytes that reach the worker from outside.
//
// An update whose structs or deletions depend on clocks the receiving
// document does not hold would integrate only partly: yrs keeps the structs
// pending but applies the deletions at once, so a value the missing update
// replaced disappears. The gate refuses such an update before anything is
// applied, and the document is marked broken when an apply still leaves
// pending state. Nothing is repaired here: the caller surfaces the error.

use std::collections::HashMap;
use std::sync::Mutex;

use super::EncodedUpdate;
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

/// Gate for bytes that stand for a whole document (seeds, linked-window
/// snapshots/catch-ups, Save As). Refuses broken documents or bytes that
/// leave pending structs/deletions when applied to a fresh Doc.
pub fn assert_encodable_state_v1(bytes: &(impl EncodedUpdate + ?Sized), document_id: &str) -> Result<(), String> {
    assert_document_not_broken(document_id)?;
    if bytes.is_empty() {
        return Ok(());
    }
    // CW-147: Validate update wire structure directly against an empty StateVector
    // without allocating a probe `yrs::Doc` or `Update::decode_v1`.
    let (client_segments, references, delete_set) = parse_update_structure(bytes, document_id)?;
    check_structure_against(
        &client_segments,
        &references,
        &delete_set,
        &StateVector::default(),
        document_id,
    )
}

/// Pre-apply integrity check on an existing `Doc` without mutating it.
pub fn assert_update_integrates_on_doc(
    doc: &yrs::Doc,
    update: &(impl EncodedUpdate + ?Sized),
    document_id: &str,
) -> Result<(), String> {
    assert_document_not_broken(document_id)?;
    // CW-147: Parse wire structure directly without `Update::decode_v1`.
    let (client_segments, references, delete_set) = parse_update_structure(update, document_id)?;
    let txn = doc.transact();
    assert_no_pending_state(&txn, document_id)?;
    let sv = txn.state_vector();
    check_structure_against(&client_segments, &references, &delete_set, &sv, document_id)
}

/// CW-230: Shared Yjs V1 wire-format structure observer used by both
/// `parse_update_structure` and `assert_complete_glyph_state_v1`.
pub(crate) trait UpdateStructureObserver {
    fn on_item_start(&mut self) {}
    fn on_origin(&mut self, _id: ID) {}
    fn on_parent_name(&mut self, _name: &str) {}
    fn on_parent_sub(&mut self, _sub: &str) {}
    /// Optionally consume item content and return its length; returning `Ok(None)`
    /// delegates to `skip_item_content_and_len`.
    fn read_item_content(
        &mut self,
        _decoder: &mut DecoderV1<'_>,
        _client: ClientID,
        _clock: u32,
        _info: u8,
        _document_id: &str,
    ) -> Result<Option<u32>, String> {
        Ok(None)
    }
}

struct NoopStructureObserver;
impl UpdateStructureObserver for NoopStructureObserver {}

pub(crate) fn parse_update_structure_with_observer<O: UpdateStructureObserver>(
    update: &(impl EncodedUpdate + ?Sized),
    document_id: &str,
    observer: &mut O,
) -> Result<(Vec<(ClientID, u32, u32)>, Vec<ID>, DeleteSet), String> {
    let mut decoder = update.decoder();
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
                    observer.on_item_start();
                    let cant_copy_parent_info = info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN) == 0;
                    if info & HAS_ORIGIN != 0 {
                        let id = decoder
                            .read_left_id()
                            .map_err(|error| decode_error(document_id, error))?;
                        references.push(id);
                        observer.on_origin(id);
                    }
                    if info & HAS_RIGHT_ORIGIN != 0 {
                        let id = decoder
                            .read_right_id()
                            .map_err(|error| decode_error(document_id, error))?;
                        references.push(id);
                        observer.on_origin(id);
                    }
                    if cant_copy_parent_info {
                        let named_parent = decoder
                            .read_parent_info()
                            .map_err(|error| decode_error(document_id, error))?;
                        if named_parent {
                            let pname = decoder
                                .read_string()
                                .map_err(|error| decode_error(document_id, error))?;
                            observer.on_parent_name(pname);
                        } else {
                            references.push(
                                decoder
                                    .read_left_id()
                                    .map_err(|error| decode_error(document_id, error))?,
                            );
                        }
                        if info & HAS_PARENT_SUB != 0 {
                            let sub = decoder
                                .read_string()
                                .map_err(|error| decode_error(document_id, error))?;
                            observer.on_parent_sub(sub);
                        }
                    }
                    let content_len = match observer.read_item_content(
                        &mut decoder,
                        client,
                        clock,
                        info,
                        document_id,
                    )? {
                        Some(len) => len,
                        None => skip_item_content_and_len(&mut decoder, info)
                            .map_err(|error| decode_error(document_id, error))?,
                    };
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

/// Verify that `update` contains a complete glyph state (either a non-empty `name`
/// string or a complete deleted glyph tombstone where `glyph` is empty and `name`
/// was deleted), with no clock gaps. Mirrors `yjs-update-integrity.ts::assertCompleteGlyphState`.
pub fn assert_complete_glyph_state_v1(update: &(impl EncodedUpdate + ?Sized), document_id: &str) -> Result<(), String> {
    assert_document_not_broken(document_id)?;
    // CW-212 / CW-230: Wire-streaming single pass via `parse_update_structure_with_observer`,
    // avoiding `probe: yrs::Doc` and `Update::decode_v1` in the common non-conflicting case;
    // falls back to `probe: yrs::Doc` only when origin-chained root `"glyph"` entries or
    // conflicting live `"name"` items appear.
    struct GlyphStateObserver {
        chained_origins: Vec<ID>,
        glyph_item_ids: std::collections::HashSet<ID>,
        glyph_entries: Vec<(ID, bool, bool)>,
        cur_is_root_glyph: bool,
        cur_is_name_key: bool,
    }
    impl UpdateStructureObserver for GlyphStateObserver {
        fn on_item_start(&mut self) {
            self.cur_is_root_glyph = false;
            self.cur_is_name_key = false;
        }
        fn on_origin(&mut self, id: ID) {
            self.chained_origins.push(id);
        }
        fn on_parent_name(&mut self, name: &str) {
            self.cur_is_root_glyph = name == "glyph";
        }
        fn on_parent_sub(&mut self, sub: &str) {
            if self.cur_is_root_glyph && sub == "name" {
                self.cur_is_name_key = true;
            }
        }
        fn read_item_content(
            &mut self,
            decoder: &mut DecoderV1<'_>,
            client: ClientID,
            clock: u32,
            info: u8,
            document_id: &str,
        ) -> Result<Option<u32>, String> {
            let item_id = ID::new(client, clock);
            if self.cur_is_name_key && (info & 0b0001_1111) == BLOCK_ITEM_ANY_REF_NUMBER {
                let len = decoder
                    .read_len()
                    .map_err(|error| decode_error(document_id, error))?;
                let mut is_nonempty_str = false;
                for idx in 0..len {
                    let val = decoder
                        .read_any()
                        .map_err(|error| decode_error(document_id, error))?;
                    if idx == 0 {
                        if let yrs::Any::String(s) = val {
                            is_nonempty_str = !s.is_empty();
                        }
                    }
                }
                self.glyph_item_ids.insert(item_id);
                self.glyph_entries.push((item_id, true, is_nonempty_str));
                Ok(Some(len))
            } else {
                if self.cur_is_root_glyph {
                    self.glyph_item_ids.insert(item_id);
                    self.glyph_entries
                        .push((item_id, self.cur_is_name_key, false));
                }
                Ok(None)
            }
        }
    }

    let mut obs = GlyphStateObserver {
        chained_origins: Vec::new(),
        glyph_item_ids: std::collections::HashSet::new(),
        glyph_entries: Vec::new(),
        cur_is_root_glyph: false,
        cur_is_name_key: false,
    };
    let (client_segments, references, delete_set) =
        parse_update_structure_with_observer(update, document_id, &mut obs)?;
    let GlyphStateObserver {
        chained_origins,
        glyph_item_ids,
        glyph_entries,
        ..
    } = obs;
    let mut needs_probe_fallback = false;
    check_structure_against(
        &client_segments,
        &references,
        &delete_set,
        &StateVector::default(),
        document_id,
    )?;

    // CW-212b: Check origin-chained entries AFTER parsing all clients so
    // lower-ClientID overwrites (e.g. glyph renames) appearing before the
    // original higher-ClientID entry still trigger probe fallback.
    if !needs_probe_fallback
        && chained_origins
            .iter()
            .any(|id| glyph_item_ids.contains(id))
    {
        needs_probe_fallback = true;
    }

    if !needs_probe_fallback {
        let mut live_name_count = 0usize;
        let mut live_nonempty_name_count = 0usize;
        let mut deleted_name_count = 0usize;
        for &(id, is_name, is_nonempty_str) in &glyph_entries {
            if delete_set.is_deleted(&id) {
                if is_name {
                    deleted_name_count += 1;
                }
            } else if is_name {
                live_name_count += 1;
                if is_nonempty_str {
                    live_nonempty_name_count += 1;
                }
            }
        }
        if live_name_count <= 1 {
            let has_name = live_nonempty_name_count > 0;
            // CT-162: A deleted glyph whose `"name"` was removed concurrently with
            // another collaborator setting a non-`"name"` key (e.g. `production_name`)
            // still has a complete, gap-free Yjs state (`deleted_name_count > 0` and
            // no live `"name"` entry). Requiring `live_glyph_count == 0` falsely
            // rejected it with `ClockGapError` and permanently stopped the shard.
            let is_complete_deleted_glyph = live_name_count == 0 && deleted_name_count > 0;
            if !has_name && !is_complete_deleted_glyph {
                return Err(clock_gap(
                    document_id,
                    "a delta for a glyph this window does not hold; only its complete state can make it"
                        .to_string(),
                ));
            }
            return Ok(());
        }
    }

    // Rare fallback: conflicting/origin-chained root `"glyph"` entries resolved via probe Doc.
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
    let has_no_live_name = glyph_map
        .as_ref()
        .and_then(|m| m.get(&txn, "name"))
        .is_none();
    let is_complete_deleted_glyph =
        has_no_live_name && txn.store().has_deleted_map_key("glyph", "name");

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
pub fn is_complete_document_state_v1(update: &(impl EncodedUpdate + ?Sized), document_id: &str) -> bool {
    if document_id.starts_with("glyph:") {
        assert_complete_glyph_state_v1(update, document_id).is_ok()
    } else {
        assert_encodable_state_v1(update, document_id).is_ok()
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
                super::skip_any(decoder, 0)?;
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
    update: &(impl EncodedUpdate + ?Sized),
    document_id: &str,
) -> Result<(Vec<(ClientID, u32, u32)>, Vec<ID>, DeleteSet), String> {
    parse_update_structure_with_observer(update, document_id, &mut NoopStructureObserver)
}

fn check_structure_against(
    client_segments: &[(ClientID, u32, u32)],
    references: &[ID],
    delete_set: &DeleteSet,
    local: &StateVector,
    document_id: &str,
) -> Result<(), String> {
    let mut ranges: HashMap<ClientID, (u32, u32)> = HashMap::with_capacity(client_segments.len());
    for &(client, start, clock) in client_segments {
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
    for id in references {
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
    for (client, range) in delete_set.iter() {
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

impl PreparedUpdate {
    fn check_against(&self, local: &StateVector, document_id: &str) -> Result<(), String> {
        check_structure_against(
            &self.client_segments,
            &self.references,
            &self.delete_set,
            local,
            document_id,
        )
    }
}

/// CW-256: Validate update structure (pending state, clock bounds, references, delete_set)
/// against `txn` WITHOUT decoding `yrs::Update`, and drop all temporary validation tables
/// before returning so `Update::decode_v1` never overlaps with validation structures in memory.
pub fn validate_update_structure_against_txn(
    txn: &TransactionMut,
    update: &(impl EncodedUpdate + ?Sized),
    document_id: &str,
) -> Result<(), PreparedApplyError> {
    assert_no_pending_state(txn, document_id).map_err(PreparedApplyError::PreApply)?;
    let (client_segments, references, delete_set) =
        parse_update_structure(update, document_id).map_err(PreparedApplyError::PreApply)?;
    let local = txn.state_vector();
    let check = check_structure_against(
        &client_segments,
        &references,
        &delete_set,
        &local,
        document_id,
    );
    drop((client_segments, references, delete_set));
    check.map_err(PreparedApplyError::PreApply)
}

/// CW-256: Decode a V1 Yjs update for a document with the state vector `known`
/// using the canonical `update_integrity` error formatter. Blocks the document
/// already holds are left out.
pub fn decode_update_v1_for_apply(
    update: &(impl EncodedUpdate + ?Sized),
    known: &StateVector,
    document_id: &str,
) -> Result<Update, String> {
    Update::decode_newer(&mut update.decoder(), known)
        .map_err(|error| decode_error(document_id, error))
}

/// CW-64: Pure binary parse + decode into `PreparedUpdate` with zero mutex locks.
pub fn decode_prepared_update(
    update: &(impl EncodedUpdate + ?Sized),
    document_id: &str,
) -> Result<PreparedUpdate, String> {
    let (client_segments, references, delete_set) = parse_update_structure(update, document_id)?;
    let decoded = Update::decode(&mut update.decoder())
        .map_err(|error| decode_error(document_id, error))?;
    Ok(PreparedUpdate {
        decoded,
        client_segments,
        references,
        delete_set,
    })
}

/// CW-05 pre-lock step: check `BROKEN_DOCUMENTS` and decode the binary update
/// before acquiring any global Y.Doc mutex.
pub fn prepare_update_for_apply(
    update: &(impl EncodedUpdate + ?Sized),
    document_id: &str,
) -> Result<PreparedUpdate, String> {
    assert_document_not_broken(document_id)?;
    decode_prepared_update(update, document_id)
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
    // CW-221: Release validation metadata before `txn.apply_update` allocates
    // integrated blocks in the `yrs::Doc` store.
    let PreparedUpdate {
        decoded,
        client_segments,
        references,
        delete_set,
    } = prepared;
    drop((client_segments, references, delete_set));
    txn.apply_update(decoded);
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

    #[test]
    fn cw212_assert_complete_glyph_state_wire_streaming_cases() {
        use yrs::{Map, WriteTxn};
        let mut opts = yrs::Options::default();
        opts.skip_gc = true;
        opts.client_id = 21201;
        let doc = yrs::Doc::with_options(opts);
        {
            let mut txn = doc.transact_mut();
            let g = txn.get_or_insert_map("glyph");
            g.insert(&mut txn, "name", "A");
            g.insert(&mut txn, "category", "Base");
        }
        let valid_state = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        assert!(assert_complete_glyph_state_v1(&valid_state, "glyph:A").is_ok());
        assert!(is_complete_document_state_v1(&valid_state, "glyph:A"));
        assert!(is_complete_document_state_v1(&valid_state, "font-core"));

        // Delta-only update (clock gap) must fail.
        let sv_before = doc.transact().state_vector();
        {
            let mut txn = doc.transact_mut();
            let g = txn.get_or_insert_map("glyph");
            g.insert(&mut txn, "exported", true);
        }
        let delta_only = doc.transact().encode_state_as_update_v1(&sv_before);
        assert!(assert_complete_glyph_state_v1(&delta_only, "glyph:A").is_err());
        assert!(!is_complete_document_state_v1(&delta_only, "font-core"));

        // Missing-name glyph doc must fail.
        let doc_no_name = yrs::Doc::with_client_id(21202);
        {
            let mut txn = doc_no_name.transact_mut();
            let g = txn.get_or_insert_map("glyph");
            g.insert(&mut txn, "category", "Base");
        }
        let no_name_state = doc_no_name
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        assert!(assert_complete_glyph_state_v1(&no_name_state, "glyph:B").is_err());

        // Complete deleted tombstone (empty glyph map + deleted "name") must pass.
        {
            let mut txn = doc.transact_mut();
            let g = txn.get_or_insert_map("glyph");
            g.remove(&mut txn, "name");
            g.remove(&mut txn, "category");
            g.remove(&mut txn, "exported");
        }
        let tombstone_state = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        assert!(
            assert_complete_glyph_state_v1(&tombstone_state, "glyph:A").is_ok(),
            "CW-212: complete deleted glyph tombstone must pass"
        );
    }

    #[test]
    fn cw256_validate_update_structure_against_txn_rejects_clock_gap_before_decode() {
        use yrs::WriteTxn;
        let src = doc_with_client(7);
        let u1 = {
            let mut txn = src.transact_mut();
            let m = txn.get_or_insert_map("glyph");
            m.insert(&mut txn, "k1", "v1");
            txn.encode_update_v1()
        };
        let u2 = {
            let mut txn = src.transact_mut();
            let m = txn.get_or_insert_map("glyph");
            m.insert(&mut txn, "k2", "v2");
            txn.encode_update_v1()
        };
        let dst = doc_with_client(8);
        let mut txn = dst.transact_mut();
        // Applying u2 before u1 must fail pre-apply with clock gap without decoding.
        let err = validate_update_structure_against_txn(&txn, &u2, "glyph:cw256").unwrap_err();
        assert!(matches!(err, PreparedApplyError::PreApply(ref s) if s.contains(CLOCK_GAP_ERROR)));
        // Applying u1 first passes structure validation.
        assert!(validate_update_structure_against_txn(&txn, &u1, "glyph:cw256").is_ok());
        let decoded = decode_update_v1_for_apply(&u1, &txn.state_vector(), "glyph:cw256").unwrap();
        txn.apply_update(decoded);
        assert!(assert_no_pending_state(&txn, "glyph:cw256").is_ok());
        // Now u2 passes structure validation too.
        assert!(validate_update_structure_against_txn(&txn, &u2, "glyph:cw256").is_ok());
    }

    #[test]
    fn ct162_complete_deleted_glyph_with_concurrent_surviving_key_passes() {
        use yrs::updates::decoder::Decode;
        use yrs::{Map, ReadTxn, StateVector, Transact, Update, WriteTxn};

        // L1 creates glyph with name; M concurrently sets production_name while O2 deletes name.
        let l1 = doc_with_client(1);
        {
            let mut txn = l1.transact_mut();
            let g = txn.get_or_insert_map("glyph");
            g.insert(&mut txn, "name", "fuzz.l1add");
        }
        let init_state = l1
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let m = doc_with_client(2);
        {
            let mut txn = m.transact_mut();
            txn.apply_update(Update::decode_v1(&init_state).unwrap());
            let g = txn.get_or_insert_map("glyph");
            g.insert(&mut txn, "production_name", "uniE109");
        }
        let m_state = m
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        let o2 = doc_with_client(3);
        {
            let mut txn = o2.transact_mut();
            txn.apply_update(Update::decode_v1(&init_state).unwrap());
            let g = txn.get_or_insert_map("glyph");
            g.remove(&mut txn, "name");
        }
        let o2_state = o2
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        // Merge both into I: `"name"` is deleted, `"production_name"` survives live.
        let merged = doc_with_client(4);
        {
            let mut txn = merged.transact_mut();
            txn.apply_update(Update::decode_v1(&m_state).unwrap());
            txn.apply_update(Update::decode_v1(&o2_state).unwrap());
        }
        let merged_state = merged
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        assert!(
            assert_complete_glyph_state_v1(&merged_state, "glyph:ct162").is_ok(),
            "CT-162: complete gap-free deleted glyph state with concurrent surviving key must pass"
        );
    }
}

}
