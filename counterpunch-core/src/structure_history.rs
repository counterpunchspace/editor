//! Which structure edits a drawing's current structure builds on (CT-95).
//!
//! A drawing keeps its structure in one map entry, so of two simultaneous
//! edits one is lost whole. The entry each writer overwrote stays in the
//! document as the entry's `origin`, which tells a lost edit from one that a
//! later edit was built on.

use crate::drawing_geometry::{decode_geometry_topology, DRAWING_GEOMETRY_TOPOLOGY_KEY};
use crate::yjs_utils::update_integrity::{
    parse_update_structure_with_observer, UpdateStructureObserver,
};
use serde::Serialize;
use yrs::updates::decoder::{Decoder, DecoderV1};
use yrs::{Doc, Map, ReadTxn, Transact, Value, ID};

/// `(client, clock)` of a Yjs item.
pub type EntryId = (u64, u32);

const HAS_ORIGIN: u8 = 0b1000_0000;
const CONTENT_ANY: u8 = 8;

fn entry_id(id: ID) -> EntryId {
    (id.client, id.clock)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryRelation {
    /// The entry's map: its own entry id, its key, and whether it was deleted.
    pub map: Option<EntryId>,
    pub map_key: Option<String>,
    pub map_deleted: bool,
    pub current: Option<EntryId>,
    /// The newest entry that both sides build on.
    pub common: Option<EntryId>,
    /// `(client, clock, length)` of the entries up to the asked one that the
    /// current entry does not build on; empty when the asked one is an
    /// ancestor of the current entry, or is it.
    pub lost: Vec<(u64, u32, u32)>,
}

pub fn entry_relation(doc: &Doc, client: u64, clock: u32) -> Option<EntryRelation> {
    let txn = doc.transact();
    let relation = txn.store().map_entry_relation(&ID::new(client, clock))?;
    Some(EntryRelation {
        map: relation.map_id.map(entry_id),
        map_key: relation.map_key.map(|key| key.to_string()),
        map_deleted: relation.map_deleted,
        current: relation.current.map(entry_id),
        common: relation.common.map(entry_id),
        lost: relation
            .lost
            .iter()
            .map(|range| (range.id.client, range.id.clock, range.len))
            .collect(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StructureEntry {
    pub drawing: String,
    pub map: EntryId,
    pub item: EntryId,
}

/// The current structure entry of every drawing in a glyph document.
pub fn structure_entries(doc: &Doc) -> Vec<StructureEntry> {
    let txn = doc.transact();
    let Some(Value::YMap(drawings)) = txn
        .get_map("glyph")
        .and_then(|glyph| glyph.get(&txn, "layers"))
    else {
        return Vec::new();
    };
    drawings
        .iter(&txn)
        .filter_map(|(id, value)| {
            let Value::YMap(drawing) = value else {
                return None;
            };
            let branch: &yrs::branch::Branch = drawing.as_ref();
            Some(StructureEntry {
                drawing: id.to_string(),
                map: AsRef::<yrs::branch::Branch>::as_ref(&drawings).map_entry_id(id)?,
                item: branch.map_entry_id(DRAWING_GEOMETRY_TOPOLOGY_KEY)?,
            })
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WrittenStructure {
    pub item: EntryId,
    /// The entry it was written over.
    pub base: Option<EntryId>,
    pub structure: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateStructures {
    pub written: Vec<WrittenStructure>,
    /// `(client, clock, length)`
    pub deleted: Vec<(u64, u32, u32)>,
}

/// The drawing structures and deletions an update carries. An entry that was
/// written over another names no key on the wire, so a structure is told by
/// its content.
pub fn structures_in_update(update: &[u8]) -> Result<UpdateStructures, String> {
    #[derive(Default)]
    struct Found {
        origin: Option<ID>,
        written: Vec<WrittenStructure>,
    }
    impl UpdateStructureObserver for Found {
        fn on_item_start(&mut self) {
            self.origin = None;
        }
        fn on_origin(&mut self, id: ID) {
            self.origin.get_or_insert(id);
        }
        fn read_item_content(
            &mut self,
            decoder: &mut DecoderV1<'_>,
            client: u64,
            clock: u32,
            info: u8,
            document_id: &str,
        ) -> Result<Option<u32>, String> {
            if info & 0b0001_1111 != CONTENT_ANY {
                return Ok(None);
            }
            let fail = |error| format!("{document_id}: {error:?}");
            let len = decoder.read_len().map_err(fail)?;
            for offset in 0..len {
                let value = decoder.read_any().map_err(fail)?;
                let yrs::Any::String(text) = value else {
                    continue;
                };
                if text.starts_with('{')
                    && text.contains("\"shapes\"")
                    && decode_geometry_topology(&text).is_ok()
                {
                    self.written.push(WrittenStructure {
                        item: (client, clock + offset),
                        base: self.origin.filter(|_| info & HAS_ORIGIN != 0).map(entry_id),
                        structure: text.to_string(),
                    });
                }
            }
            Ok(Some(len))
        }
    }

    if update.is_empty() {
        return Ok(UpdateStructures::default());
    }
    let mut found = Found::default();
    let (_, _, deletions) = parse_update_structure_with_observer(update, "update", &mut found)?;
    let mut deleted = Vec::new();
    for (client, ranges) in deletions.iter() {
        for range in ranges.iter() {
            deleted.push((*client, range.start, range.end - range.start));
        }
    }
    Ok(UpdateStructures {
        written: found.written,
        deleted,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::updates::decoder::Decode;
    use yrs::{MapPrelim, StateVector, Update};

    fn structure(shape: &str) -> String {
        format!(r#"{{"v":1,"g":1,"shapes":[{{"id":"{shape}","k":"C"}}]}}"#)
    }

    fn doc(client: u64) -> Doc {
        Doc::with_client_id(client)
    }

    fn write(doc: &Doc, shape: &str) -> Vec<u8> {
        let glyph = doc.get_or_insert_map("glyph");
        let before = doc.transact().state_vector();
        let mut txn = doc.transact_mut();
        let drawings = match glyph.get(&txn, "layers") {
            Some(Value::YMap(map)) => map,
            _ => glyph.insert(&mut txn, "layers", MapPrelim::<yrs::Any>::new()),
        };
        let drawing = match drawings.get(&txn, "R") {
            Some(Value::YMap(map)) => map,
            _ => drawings.insert(&mut txn, "R", MapPrelim::<yrs::Any>::new()),
        };
        drawing.insert(&mut txn, DRAWING_GEOMETRY_TOPOLOGY_KEY, structure(shape));
        drop(txn);
        doc.transact().encode_state_as_update_v1(&before)
    }

    fn remove(doc: &Doc) {
        let glyph = doc.get_or_insert_map("glyph");
        let mut txn = doc.transact_mut();
        let Some(Value::YMap(drawings)) = glyph.get(&txn, "layers") else {
            panic!("no drawings");
        };
        drawings.remove(&mut txn, "R");
    }

    fn apply(doc: &Doc, update: &[u8]) {
        doc.transact_mut()
            .apply_update(Update::decode_v1(update).unwrap());
    }

    fn state(doc: &Doc) -> Vec<u8> {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    fn current(doc: &Doc) -> EntryId {
        structure_entries(doc)[0].item
    }

    fn relation(doc: &Doc, id: EntryId) -> EntryRelation {
        entry_relation(doc, id.0, id.1).expect("entry is here")
    }

    /// Two documents with one common structure.
    fn pair(a: u64, b: u64) -> (Doc, Doc, EntryId) {
        let (a, b) = (doc(a), doc(b));
        write(&a, "base");
        apply(&b, &state(&a));
        let base = current(&a);
        (a, b, base)
    }

    #[test]
    fn one_of_two_simultaneous_entries_is_lost_in_both_client_orders() {
        for (ca, cb) in [(1, 2), (2, 1)] {
            let (a, b, base) = pair(ca, cb);
            let (ua, ub) = (write(&a, "a"), write(&b, "b"));
            let (ia, ib) = (current(&a), current(&b));
            apply(&a, &ub);
            apply(&b, &ua);
            let winner = current(&a);
            assert_eq!(winner, current(&b));
            let loser = if winner == ia { ib } else { ia };
            for doc in [&a, &b] {
                let lost = relation(doc, loser);
                assert_eq!(lost.lost, vec![(loser.0, loser.1, 1)]);
                assert_eq!(lost.common, Some(base));
                assert_eq!(lost.map_key.as_deref(), Some("R"));
                assert!(!lost.map_deleted);
                assert!(relation(doc, winner).lost.is_empty());
                assert!(relation(doc, base).lost.is_empty());
            }
        }
    }

    #[test]
    fn entries_that_later_ones_build_on_are_not_lost() {
        for (ca, cb) in [(1, 2), (2, 1)] {
            let (a, b, _) = pair(ca, cb);
            let mine = {
                write(&a, "a1");
                write(&a, "a2");
                current(&a)
            };
            apply(&b, &state(&a));
            write(&b, "b1");
            write(&b, "b2");
            apply(&a, &state(&b));
            // a1 and a2 are one merged block by now, and only it is an origin.
            for clock in [mine.1 - 1, mine.1] {
                assert!(relation(&a, (mine.0, clock)).lost.is_empty());
            }
        }
    }

    #[test]
    fn a_block_can_be_lost_in_part() {
        // b builds on a1 while a goes on to a2 and a3.
        for (ca, cb) in [(1, 2), (2, 1)] {
            let (a, b, _) = pair(ca, cb);
            write(&a, "a1");
            let first = current(&a);
            apply(&b, &state(&a));
            let ub = write(&b, "b1");
            write(&a, "a2");
            write(&a, "a3");
            let last = current(&a);
            apply(&a, &ub);
            let winner = current(&a);
            if winner == last {
                assert_eq!(relation(&a, (cb, ub_clock(&b))).common, Some(first));
                continue;
            }
            let lost = relation(&a, last);
            assert_eq!(lost.common, Some(first));
            let clocks: u32 = lost.lost.iter().map(|range| range.2).sum();
            assert_eq!(clocks, 2, "a2 and a3 are lost, a1 is not: {lost:?}");
            assert!(relation(&a, first).lost.is_empty());
        }
    }

    fn ub_clock(doc: &Doc) -> u32 {
        doc.transact().state_vector().get(&doc.client_id()) - 1
    }

    #[test]
    fn a_deleted_drawing_answers_for_itself() {
        let (a, b, _) = pair(1, 2);
        write(&a, "a");
        let mine = current(&a);
        remove(&b);
        apply(&a, &state(&b));
        // The map is gone, or its entries were collected with it.
        let deleted = entry_relation(&a, mine.0, mine.1).map_or(true, |at| at.map_deleted);
        assert!(deleted);
        write(&b, "again");
        apply(&a, &state(&b));
        assert_eq!(structure_entries(&a).len(), 1);
        assert_ne!(current(&a), mine);
    }

    #[test]
    fn an_update_names_its_structures_and_what_they_were_written_over() {
        let (a, b, base) = pair(1, 2);
        let update = write(&b, "b");
        let found = structures_in_update(&update).unwrap();
        assert_eq!(
            found.written,
            vec![WrittenStructure {
                item: current(&b),
                base: Some(base),
                structure: structure("b"),
            }]
        );
        assert_eq!(found.deleted, vec![(base.0, base.1, 1)]);
        let full = structures_in_update(&state(&a)).unwrap();
        assert_eq!(full.written[0].base, None);
        assert_eq!(structures_in_update(&[]).unwrap(), UpdateStructures::default());
    }
}
