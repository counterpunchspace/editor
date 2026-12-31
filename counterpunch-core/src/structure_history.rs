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
use crate::yjs_utils::EncodedUpdate;
use serde::Serialize;
use yrs::block::BlockRange;
use yrs::updates::decoder::{Decoder, DecoderV1};

use yrs::{Doc, Map, MapEntryState, ReadTxn, Transact, Transaction, Value, ID};

/// `(client, clock)` of a Yjs item.
pub type EntryId = (u64, u32);

const HAS_ORIGIN: u8 = 0b1000_0000;
const CONTENT_DELETED: u8 = 1;
const CONTENT_ANY: u8 = 8;

fn entry_id(id: ID) -> EntryId {
    (id.client, id.clock)
}

/// A document in the middle of a write can't be read.
fn read(doc: &Doc) -> Result<Transaction<'_>, String> {
    doc.try_transact().map_err(|error| error.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EntryRelation {
    pub current: Option<EntryId>,
    /// The newest entry that both sides build on.
    pub common: Option<EntryId>,
    /// The entry written over `common` that the current one builds on.
    pub rival: Option<EntryId>,
    /// `(client, clock, length)` of the entries up to the asked one that the
    /// current entry does not build on; empty when the asked one is an
    /// ancestor of the current entry, or is it.
    pub lost: Vec<(u64, u32, u32)>,
}

/// `None` when the document does not hold the entry, or it is no map entry.
pub fn entry_relation(doc: &Doc, client: u64, clock: u32) -> Result<Option<EntryRelation>, String> {
    let txn = read(doc)?;
    let relation = txn.store().map_entry_relation(&ID::new(client, clock));
    Ok(relation.map(|relation| EntryRelation {
        current: relation.current.map(entry_id),
        common: relation.common.map(entry_id),
        rival: relation.rival.map(entry_id),
        lost: relation
            .lost
            .iter()
            .map(|range| (range.id.client, range.id.clock, range.len))
            .collect(),
    }))
}

/// A drawing some of the asked entries belong to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DrawingSlot {
    pub map: Option<EntryId>,
    pub drawing: Option<String>,
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EntryStates {
    pub drawings: Vec<DrawingSlot>,
    /// Per asked entry `[drawing, kept, seen]`, or a number: 0 when the
    /// document does not hold it, 1 when it was collected with its drawing.
    pub states: Vec<EntryState>,
    #[serde(skip)]
    pub steps: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum EntryState {
    Missing(u8),
    Held(usize, bool, bool),
}

/// Where the asked entries stand, all in one walk per drawing: whether the
/// current structure builds on them, and whether one in `ranges` does.
pub fn entry_states(
    doc: &Doc,
    ids: &[EntryId],
    ranges: &[(u64, u32, u32)],
) -> Result<EntryStates, String> {
    let txn = read(doc)?;
    let ids: Vec<ID> = ids.iter().map(|id| ID::new(id.0, id.1)).collect();
    let ranges: Vec<BlockRange> = ranges
        .iter()
        .map(|range| BlockRange::new(ID::new(range.0, range.1), range.2))
        .collect();
    let found = txn.store().map_entry_states(&ids, &ranges);
    Ok(EntryStates {
        drawings: found
            .slots
            .into_iter()
            .map(|slot| DrawingSlot {
                map: slot.map_id.map(entry_id),
                drawing: slot.map_key.map(|key| key.to_string()),
                deleted: slot.map_deleted,
            })
            .collect(),
        states: found
            .states
            .into_iter()
            .map(|state| match state {
                MapEntryState::Absent => EntryState::Missing(0),
                MapEntryState::Collected => EntryState::Missing(1),
                MapEntryState::Held { slot, kept, seen } => EntryState::Held(slot, kept, seen),
            })
            .collect(),
        steps: found.steps,
    })
}

/// The entries `id` builds on that `before` does not, newest first and with
/// `id` itself: who wrote a drawing's structure since then, and in what order.
pub fn entries_since(
    doc: &Doc,
    id: EntryId,
    before: Option<EntryId>,
) -> Result<Vec<EntryId>, String> {
    let txn = read(doc)?;
    let before = before.map(|id| ID::new(id.0, id.1));
    Ok(txn
        .store()
        .map_entries_since(&ID::new(id.0, id.1), before.as_ref())
        .into_iter()
        .map(entry_id)
        .collect())
}

/// What the writer of `id` had seen of a glyph when they committed it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeenCommits {
    /// Per client, the clock of the newest revision they had seen. A commit
    /// ends with its revision, so whatever is below that clock was seen.
    pub clocks: Vec<EntryId>,
    /// Blocks visited, so tests can hold the cost to two visits per block.
    pub steps: usize,
}

/// Every commit writes the glyph's revision, after its other changes and over
/// the revision its author had. `None` when no revision follows `id`.
///
/// Of two commits that crossed only one revision is written over, so the
/// other is missing here until its author commits again.
pub fn commits_seen_by_writer(doc: &Doc, id: EntryId) -> Result<Option<SeenCommits>, String> {
    let txn = read(doc)?;
    let found = txn
        .store()
        .map_entry_clocks_seen("sync", "revision", &ID::new(id.0, id.1));
    Ok(found.map(|(clocks, steps)| SeenCommits {
        clocks: clocks.into_iter().collect(),
        steps,
    }))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StructureEntry {
    pub drawing: String,
    pub map: EntryId,
    pub item: EntryId,
}

/// The current structure entry of every drawing in a glyph document.
pub fn structure_entries(doc: &Doc) -> Result<Vec<StructureEntry>, String> {
    let txn = read(doc)?;
    let Some(Value::YMap(drawings)) = txn
        .get_map("glyph")
        .and_then(|glyph| glyph.get(&txn, "layers"))
    else {
        return Ok(Vec::new());
    };
    Ok(drawings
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
        .collect())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WrittenStructure {
    pub item: EntryId,
    /// The entry it was written over; not one that the same update wrote and
    /// overwrote, which no document ever showed.
    pub base: Option<EntryId>,
    pub structure: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateStructures {
    pub written: Vec<WrittenStructure>,
    /// `(client, clock, length)`
    pub deleted: Vec<(u64, u32, u32)>,
}

/// The blocks without content of an update, which may come from anyone.
struct OverwrittenEntries {
    /// Id, length and origin, by client and clock.
    blocks: Vec<(ID, u32, Option<ID>)>,
    /// Per block, once asked: the newest entry before it that has content or
    /// is not in the update.
    before: Vec<Option<Option<EntryId>>>,
    /// Blocks visited, so tests can hold the cost to one visit per block.
    steps: usize,
}

impl OverwrittenEntries {
    fn new(mut blocks: Vec<(ID, u32, Option<ID>)>) -> Self {
        blocks.sort_unstable_by_key(|(id, ..)| (id.client, id.clock));
        OverwrittenEntries {
            before: vec![None; blocks.len()],
            blocks,
            steps: 0,
        }
    }

    fn block_of(&self, at: EntryId) -> Option<usize> {
        let after = self
            .blocks
            .partition_point(|(id, ..)| (id.client, id.clock) <= at);
        let index = after.checked_sub(1)?;
        let (id, len, _) = self.blocks[index];
        (id.client == at.0 && at.1 - id.clock < len).then_some(index)
    }

    /// Err when the origins form a circle: no writer makes such an update,
    /// and nothing can be told from it.
    fn base_before(&mut self, base: EntryId) -> Result<Option<EntryId>, String> {
        let mut visited = Vec::new();
        let mut at = Some(base);
        while let Some(index) = at.and_then(|at| self.block_of(at)) {
            if let Some(known) = self.before[index] {
                at = known;
                break;
            }
            // Every block is visited once, so more is a circle.
            if visited.len() == self.blocks.len() {
                return Err("the update's origins form a circle".to_string());
            }
            self.steps += 1;
            visited.push(index);
            at = self.blocks[index].2.map(entry_id);
        }
        for index in visited {
            self.before[index] = Some(at);
        }
        Ok(at)
    }
}

/// The drawing structures and deletions an update carries. An entry that was
/// written over another names no key on the wire, so a structure is told by
/// its content.
pub fn structures_in_update(
    update: &(impl EncodedUpdate + ?Sized),
) -> Result<UpdateStructures, String> {
    #[derive(Default)]
    struct Found {
        origin: Option<ID>,
        written: Vec<WrittenStructure>,
        /// Blocks without content: id, length and origin.
        overwritten: Vec<(ID, u32, Option<ID>)>,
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
            let content = info & 0b0001_1111;
            if content != CONTENT_ANY && content != CONTENT_DELETED {
                return Ok(None);
            }
            let fail = |error| format!("{document_id}: {error:?}");
            let len = decoder.read_len().map_err(fail)?;
            let origin = self.origin.filter(|_| info & HAS_ORIGIN != 0);
            if content == CONTENT_DELETED {
                self.overwritten.push((ID::new(client, clock), len, origin));
                return Ok(Some(len));
            }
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
                        item: (client, clock.saturating_add(offset)),
                        base: origin.map(entry_id),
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
    let mut overwritten = OverwrittenEntries::new(found.overwritten);
    let written = found
        .written
        .into_iter()
        .map(|mut structure| {
            if let Some(base) = structure.base {
                structure.base = overwritten.base_before(base)?;
            }
            Ok(structure)
        })
        .collect::<Result<_, String>>()?;
    let mut deleted = Vec::new();
    for (client, ranges) in deletions.iter() {
        for range in ranges.iter() {
            deleted.push((*client, range.start, range.end - range.start));
        }
    }
    Ok(UpdateStructures { written, deleted })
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
        structure_entries(doc).unwrap()[0].item
    }

    fn relation(doc: &Doc, id: EntryId) -> EntryRelation {
        entry_relation(doc, id.0, id.1)
            .unwrap()
            .expect("entry is here")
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
                assert_eq!(lost.rival, Some(winner));
                let states = entry_states(doc, &[loser, winner, base], &[]).unwrap();
                assert_eq!(states.drawings[0].drawing.as_deref(), Some("R"));
                assert!(!states.drawings[0].deleted);
                assert_eq!(
                    states.states,
                    [(false, false), (true, false), (true, false)]
                        .map(|(kept, seen)| EntryState::Held(0, kept, seen))
                );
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
        let states = entry_states(&a, &[mine], &[]).unwrap();
        assert!(match states.states[0] {
            EntryState::Missing(reason) => reason == 1,
            EntryState::Held(slot, ..) => states.drawings[slot].deleted,
        });
        write(&b, "again");
        apply(&a, &state(&b));
        assert_eq!(structure_entries(&a).unwrap().len(), 1);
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
        assert_eq!(
            structures_in_update(&[]).unwrap(),
            UpdateStructures::default()
        );
    }

    #[test]
    fn a_base_is_not_an_entry_the_same_update_overwrote() {
        let (_, b, base) = pair(1, 2);
        let before = b.transact().state_vector();
        write(&b, "first");
        write(&b, "second");
        let update = b.transact().encode_state_as_update_v1(&before);
        let found = structures_in_update(&update).unwrap();
        assert_eq!(found.written.len(), 1);
        assert_eq!(found.written[0].base, Some(base));
    }

    /// An update of overwritten blocks and one structure, as anyone could
    /// send it: `(client, clock, origin)`, the structure last.
    fn raw_update(blocks: &[(u8, u8, (u8, u8))]) -> Vec<u8> {
        let text = structure("raw");
        let mut bytes = Vec::new();
        let mut clients: Vec<u8> = blocks.iter().map(|block| block.0).collect();
        clients.dedup();
        bytes.push(clients.len() as u8);
        for client in clients {
            let own: Vec<_> = blocks.iter().filter(|block| block.0 == client).collect();
            bytes.extend([own.len() as u8, client, own[0].1]);
            for block in own {
                let is_structure = std::ptr::eq(block, blocks.last().unwrap());
                let content = if is_structure {
                    CONTENT_ANY
                } else {
                    CONTENT_DELETED
                };
                bytes.extend([HAS_ORIGIN | content, block.2 .0, block.2 .1, 1]);
                if is_structure {
                    bytes.extend([119, text.len() as u8]);
                    bytes.extend(text.as_bytes());
                }
            }
        }
        bytes.push(0);
        bytes
    }

    #[test]
    fn origins_in_a_circle_end_and_tell_nothing() {
        for blocks in [
            // A block over itself, two over each other, and three.
            &[(7, 0, (7, 0)), (7, 1, (7, 0))][..],
            &[(7, 0, (7, 1)), (7, 1, (7, 0)), (7, 2, (7, 1))],
            &[(8, 0, (7, 0)), (7, 0, (8, 0)), (7, 1, (7, 0))],
            &[
                (7, 0, (9, 0)),
                (7, 1, (7, 0)),
                (7, 2, (7, 1)),
                (7, 3, (7, 2)),
            ],
        ] {
            let found = structures_in_update(&raw_update(blocks));
            if blocks[0].2 .0 == 9 {
                assert_eq!(found.unwrap().written[0].base, Some((9, 0)));
            } else {
                assert!(found.is_err(), "{blocks:?}");
            }
        }
    }

    #[test]
    fn each_overwritten_block_is_visited_once() {
        let blocks: Vec<_> = (0..5000u32)
            .map(|clock| {
                let origin = clock.checked_sub(1).map(|before| ID::new(1, before));
                (ID::new(1, clock), 1, origin.or(Some(ID::new(2, 9))))
            })
            .rev()
            .collect();
        let mut overwritten = OverwrittenEntries::new(blocks);
        for clock in (0..5000).rev() {
            assert_eq!(overwritten.base_before((1, clock)), Ok(Some((2, 9))));
        }
        assert_eq!(overwritten.steps, 5000);
    }

    /// The gate lets a client's entry refer to a later one of its own. The
    /// document collects such entries, so no chain in it is a circle and the
    /// walks over it end.
    #[test]
    fn a_document_holds_no_origins_in_a_circle() {
        let (a, _, _) = pair(1, 2);
        for blocks in [
            &[(7, 0, (7, 0)), (7, 1, (7, 0))][..],
            &[(6, 0, (6, 1)), (6, 1, (6, 0)), (6, 2, (6, 1))],
        ] {
            apply(&a, &raw_update(blocks));
            for (client, clock, _) in blocks {
                let id = (u64::from(*client), u32::from(*clock));
                let states = entry_states(&a, &[id], &[(id.0, 0, 9)]).unwrap();
                assert_eq!(states.states, [EntryState::Missing(1)]);
                assert_eq!(entry_relation(&a, id.0, id.1).unwrap(), None);
            }
        }
    }

    #[test]
    fn entries_the_document_does_not_hold_yet_are_absent() {
        let (a, b, base) = pair(1, 2);
        let first = write(&b, "b1");
        let held = current(&b);
        write(&b, "b2");
        let coming = current(&b);
        apply(&a, &first);
        let ids = [
            coming,
            (coming.0, u32::MAX),
            (99, 0),
            held,
            base,
            // The map that holds the drawings: a root map's entry.
            (1, 0),
        ];
        let ranges = [
            (coming.0, held.1, 50),
            (99, 0, 3),
            (coming.0, u32::MAX, u32::MAX),
        ];
        let states = entry_states(&a, &ids, &ranges).unwrap().states;
        assert_eq!(states[..3], [EntryState::Missing(0); 3]);
        assert!(matches!(states[3], EntryState::Held(_, true, true)));
        assert!(matches!(states[4], EntryState::Held(_, true, true)));
        for id in &ids[..3] {
            assert_eq!(entry_relation(&a, id.0, id.1).unwrap(), None);
        }
        // The document still takes the rest.
        apply(&a, &state(&b));
        assert!(relation(&a, coming).lost.is_empty());
    }

    #[test]
    fn a_document_being_written_is_an_error_and_no_panic() {
        let (a, _, base) = pair(1, 2);
        let txn = a.transact_mut();
        assert!(entry_relation(&a, base.0, base.1).is_err());
        assert!(entry_states(&a, &[base], &[]).is_err());
        assert!(structure_entries(&a).is_err());
        drop(txn);
        assert!(entry_relation(&a, base.0, base.1).is_ok());
    }

    #[test]
    fn who_deleted_an_entry_had_seen_what_it_builds_on() {
        for (ca, cb) in [(1, 2), (2, 1)] {
            let (a, b, base) = pair(ca, cb);
            write(&a, "a1");
            let first = current(&a);
            apply(&b, &state(&a));
            let before = b.transact().state_vector();
            write(&b, "b");
            let theirs = current(&b);
            write(&a, "a2");
            let unseen = current(&a);
            apply(&a, &b.transact().encode_state_as_update_v1(&before));
            let ranges = [(theirs.0, theirs.1, 1)];
            let ids = [base, first, theirs, unseen];
            let states = entry_states(&a, &ids, &ranges).unwrap().states;
            let seen = states.map_seen();
            assert_eq!(seen, [true, true, true, false]);
        }
    }

    trait Seen {
        fn map_seen(&self) -> Vec<bool>;
    }
    impl Seen for Vec<EntryState> {
        fn map_seen(&self) -> Vec<bool> {
            self.iter()
                .map(|state| matches!(state, EntryState::Held(_, _, true)))
                .collect()
        }
    }

    #[test]
    fn many_entries_of_one_drawing_take_one_walk() {
        let (a, b, _) = pair(1, 2);
        let mut ids = Vec::new();
        for turn in 0..200 {
            // In turns, so that no two entries merge into one block.
            let (from, to) = if turn % 2 == 0 { (&a, &b) } else { (&b, &a) };
            let update = write(from, &format!("s{turn}"));
            ids.push(current(from));
            apply(to, &update);
        }
        let found = entry_states(&a, &ids, &[]).unwrap();
        assert!(found
            .states
            .iter()
            .all(|state| matches!(state, EntryState::Held(0, true, false))));
        assert!(found.steps <= 201, "{} steps", found.steps);
    }

    /// A commit: a structure if `shape` is given, something else otherwise,
    /// and the revision. Returns its first clock and the update.
    fn commit(doc: &Doc, shape: Option<&str>) -> (EntryId, Vec<u8>) {
        let before = doc.transact().state_vector();
        let start = (doc.client_id(), before.get(&doc.client_id()));
        match shape {
            Some(shape) => drop(write(doc, shape)),
            None => {
                let other = doc.get_or_insert_map("other");
                other.insert(&mut doc.transact_mut(), "x", f64::from(start.1));
            }
        }
        let sync = doc.get_or_insert_map("sync");
        sync.insert(
            &mut doc.transact_mut(),
            "revision",
            format!("{}:{}", start.0, start.1),
        );
        (start, doc.transact().encode_state_as_update_v1(&before))
    }

    fn had_seen(doc: &Doc, writer: EntryId, commit: EntryId) -> bool {
        commits_seen_by_writer(doc, writer)
            .unwrap()
            .expect("a revision follows")
            .clocks
            .iter()
            .any(|(client, clock)| *client == commit.0 && *clock >= commit.1)
    }

    #[test]
    fn a_later_commit_says_nothing_of_what_an_earlier_one_had_seen() {
        for (ca, cb) in [(1, 2), (2, 1)] {
            let (a, b, base) = pair(ca, cb);
            let (_, first) = commit(&b, None);
            apply(&a, &first);
            let (split, _) = commit(&a, Some("split"));
            let split_entry = current(&a);
            let (moved, update) = commit(&b, None);
            apply(&a, &update);
            // The two crossed: b's next revision is the one to build upon.
            apply(&b, &state(&a));
            let (_, update) = commit(&b, None);
            apply(&a, &update);
            commit(&a, Some("later"));
            apply(&b, &state(&a));
            let later = current(&b);
            assert_eq!(
                entries_since(&b, later, Some(base)).unwrap(),
                [later, split_entry]
            );
            assert!(entries_since(&b, later, Some(later)).unwrap().is_empty());
            assert!(!had_seen(&b, split, moved));
            assert!(had_seen(&b, later, moved));
        }
    }

    #[test]
    fn what_a_third_person_had_seen_is_seen_with_their_commit() {
        for ids in [[1, 2, 3], [3, 2, 1], [2, 3, 1]] {
            let (a, b, _) = pair(ids[0], ids[1]);
            let c = doc(ids[2]);
            apply(&c, &state(&a));
            let (moved, update) = commit(&b, None);
            apply(&c, &update);
            let (_, update) = commit(&c, None);
            // Not seen by c, and not by a.
            let (unseen, _) = commit(&b, None);
            apply(&a, &state(&c));
            apply(&a, &update);
            let (split, _) = commit(&a, Some("split"));
            apply(&b, &state(&a));
            assert!(had_seen(&b, split, moved));
            assert!(!had_seen(&b, split, unseen));
        }
    }

    #[test]
    fn what_was_seen_once_stays_seen_when_a_revision_loses() {
        // a builds on b's commit, but c's simultaneous revision replaces a's.
        let (a, b, _) = pair(1, 2);
        let c = doc(3);
        apply(&c, &state(&a));
        let (moved, update) = commit(&b, None);
        apply(&a, &update);
        commit(&a, None);
        commit(&c, None);
        apply(&a, &state(&c));
        let (split, _) = commit(&a, Some("split"));
        apply(&b, &state(&a));
        assert!(had_seen(&b, split, moved));
    }

    #[test]
    fn a_writer_without_a_later_revision_says_nothing() {
        let (a, _, _) = pair(1, 2);
        commit(&a, None);
        write(&a, "a");
        let mine = current(&a);
        assert_eq!(commits_seen_by_writer(&a, mine).unwrap(), None);
    }

    #[test]
    fn many_commits_take_two_visits_each() {
        let (a, b, _) = pair(1, 2);
        for turn in 0..5000 {
            let (from, to) = if turn % 2 == 0 { (&a, &b) } else { (&b, &a) };
            let (_, update) = commit(from, None);
            apply(to, &update);
        }
        let (split, _) = commit(&a, Some("split"));
        let found = commits_seen_by_writer(&a, split).unwrap().unwrap();
        assert!(found.steps <= 2 * 5001, "{} steps", found.steps);
    }
}
