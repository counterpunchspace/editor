//! Split one Yjs v1 update into several smaller Yjs v1 updates.
//!
//! Direct Rust port of `editor/webapp/js/cloud-update-split.ts`.
//! Applied in order, the parts give the exact state of the original update:
//! every struct of the original is in exactly one part, in clock order, and
//! the delete set travels last.

use std::collections::BTreeMap;

use yrs::block::{
    ClientID, ItemContent, BLOCK_GC_REF_NUMBER, BLOCK_ITEM_ANY_REF_NUMBER,
    BLOCK_ITEM_DELETED_REF_NUMBER, BLOCK_ITEM_JSON_REF_NUMBER, BLOCK_ITEM_STRING_REF_NUMBER,
    BLOCK_SKIP_REF_NUMBER, HAS_ORIGIN, HAS_PARENT_SUB, HAS_RIGHT_ORIGIN,
};
use yrs::encoding::read::{Cursor, Error as ReadError, Read};
use yrs::encoding::write::Write;
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::updates::encoder::{Encoder, EncoderV1};
use yrs::{Any, DeleteSet, OffsetKind, ID};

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
struct ParsedStruct {
    client: ClientID,
    clock: u32,
    len: u32,
    raw_bytes: Vec<u8>,
    splittable: Option<ItemMeta>,
}

impl ParsedStruct {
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
            return self.raw_bytes.clone();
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

struct StructPiece {
    client: ClientID,
    clock: u32,
    end_offset: u32,
    bytes: Vec<u8>,
}

struct ClientGroup {
    client: ClientID,
    first_clock: u32,
    pieces: Vec<Vec<u8>>,
}

struct DeleteRange {
    client: ClientID,
    clock: u32,
    len: u32,
}

struct PartBuilder {
    groups: Vec<ClientGroup>,
    bytes: usize,
    deletes: Vec<DeleteRange>,
}

impl PartBuilder {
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

    fn append_piece(&mut self, piece: StructPiece) {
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
        let non_empty_groups: Vec<ClientGroup> = self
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

fn largest_piece_that_fits(
    parsed: &ParsedStruct,
    start: u32,
    room: usize,
) -> Option<StructPiece> {
    let mut low = start + 1;
    let mut high = parsed.len;
    let mut best: Option<StructPiece> = None;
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
                bytes,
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

fn parse_update_for_split(update: &[u8]) -> Result<(Vec<ParsedStruct>, Vec<DeleteRange>), ReadError> {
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
                        raw_bytes: update[start_pos..end_pos].to_vec(),
                        splittable: None,
                    });
                    clock = clock.checked_add(len).ok_or(ReadError::UnexpectedValue)?;
                }
                _ => {
                    let cant_copy_parent_info = (info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN)) == 0;
                    let origin = if info & HAS_ORIGIN != 0 {
                        Some(decoder.read_left_id()?)
                    } else {
                        None
                    };
                    let right_origin = if info & HAS_RIGHT_ORIGIN != 0 {
                        Some(decoder.read_right_id()?)
                    } else {
                        None
                    };
                    let mut parent = None;
                    let mut parent_sub = None;
                    if cant_copy_parent_info {
                        if decoder.read_parent_info()? {
                            parent = Some(ParentRef::Named(decoder.read_string()?.to_string()));
                        } else {
                            parent = Some(ParentRef::Id(decoder.read_left_id()?));
                        }
                        if info & HAS_PARENT_SUB != 0 {
                            parent_sub = Some(decoder.read_string()?.to_string());
                        }
                    }

                    let tag = info & 0b0001_1111;
                    let (len, payload) = match tag {
                        BLOCK_ITEM_STRING_REF_NUMBER => {
                            let s = decoder.read_string()?;
                            let units: Vec<u16> = s.encode_utf16().collect();
                            let len = units.len() as u32;
                            (len, Some(SplittablePayload::Utf16String(units)))
                        }
                        BLOCK_ITEM_ANY_REF_NUMBER => {
                            let len = decoder.read_len()?;
                            let mut vals = Vec::with_capacity(len as usize);
                            for _ in 0..len {
                                vals.push(decoder.read_any()?);
                            }
                            (len, Some(SplittablePayload::Any(vals)))
                        }
                        BLOCK_ITEM_JSON_REF_NUMBER => {
                            let len = decoder.read_len()?;
                            let mut vals = Vec::with_capacity(len as usize);
                            for _ in 0..len {
                                vals.push(decoder.read_string()?.to_string());
                            }
                            (len, Some(SplittablePayload::Json(vals)))
                        }
                        BLOCK_ITEM_DELETED_REF_NUMBER => {
                            let len = decoder.read_len()?;
                            (len, Some(SplittablePayload::Deleted))
                        }
                        _ => {
                            let content = ItemContent::decode(&mut decoder, info)?;
                            (content.len(OffsetKind::Utf16), None)
                        }
                    };
                    let end_pos = decoder.pos();
                    let splittable = payload.map(|p| ItemMeta {
                        info,
                        origin,
                        right_origin,
                        parent,
                        parent_sub,
                        payload: p,
                    });
                    structs.push(ParsedStruct {
                        client,
                        clock,
                        len,
                        raw_bytes: update[start_pos..end_pos].to_vec(),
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

/// Split `update` into parts of at most `max_bytes`, each aiming for `target_bytes`.
/// Returns `Some(vec![update.to_vec()])` when it already fits, and `None` when
/// decoding fails or a single unsplittable value exceeds `max_bytes`.
pub fn split_yjs_update_v1(
    update: &[u8],
    target_bytes: usize,
    max_bytes: usize,
) -> Option<Vec<Vec<u8>>> {
    let target_bytes = target_bytes.min(max_bytes);
    if update.len() <= max_bytes {
        return Some(vec![update.to_vec()]);
    }
    let (structs, delete_ranges) = parse_update_for_split(update).ok()?;

    let mut parts: Vec<PartBuilder> = Vec::new();
    let mut part = PartBuilder::new();
    let start_new_part = |parts: &mut Vec<PartBuilder>, part: &mut PartBuilder| {
        if part.has_structs() {
            let finished = std::mem::replace(part, PartBuilder::new());
            parts.push(finished);
        } else {
            *part = PartBuilder::new();
        }
    };

    for parsed in &structs {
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
                start_new_part(&mut parts, &mut part);
                continue;
            }
            let whole = if let Some((cs, bytes)) = &cached_whole {
                if *cs == start {
                    bytes.clone()
                } else {
                    let b = parsed.encode_piece(start, parsed.len);
                    cached_whole = Some((start, b.clone()));
                    b
                }
            } else {
                let b = parsed.encode_piece(start, parsed.len);
                cached_whole = Some((start, b.clone()));
                b
            };

            if whole.len() <= room {
                part.append_piece(StructPiece {
                    client: parsed.client,
                    clock: parsed.clock + start,
                    end_offset: parsed.len,
                    bytes: whole,
                });
                start = parsed.len;
                continue;
            }

            if parsed.is_splittable() {
                if room > 0 {
                    if let Some(piece) = largest_piece_that_fits(parsed, start, room) {
                        let next_start = piece.end_offset;
                        part.append_piece(piece);
                        start = next_start;
                        start_new_part(&mut parts, &mut part);
                        continue;
                    }
                }
                if !part.groups.is_empty() {
                    start_new_part(&mut parts, &mut part);
                    continue;
                }
                let hard_room = max_bytes.saturating_sub(PART_HEADER_RESERVE + header);
                let unit = largest_piece_that_fits(parsed, start, hard_room)?;
                let next_start = unit.end_offset;
                part.append_piece(unit);
                start = next_start;
                start_new_part(&mut parts, &mut part);
                continue;
            }

            if !part.groups.is_empty() {
                start_new_part(&mut parts, &mut part);
                continue;
            }
            if whole.len() + PART_HEADER_RESERVE + header > max_bytes {
                return None;
            }
            part.append_piece(StructPiece {
                client: parsed.client,
                clock: parsed.clock + start,
                end_offset: parsed.len,
                bytes: whole,
            });
            start = parsed.len;
            start_new_part(&mut parts, &mut part);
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
            let finished = std::mem::replace(&mut part, PartBuilder::new());
            parts.push(finished);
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
        parts.push(part);
    }

    let encoded: Vec<Vec<u8>> = parts.into_iter().map(PartBuilder::encode).collect();
    if encoded.iter().any(|b| b.len() > max_bytes) {
        return None;
    }
    Some(encoded)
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
