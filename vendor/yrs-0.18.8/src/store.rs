use crate::block::{BlockCell, BlockRange, ClientID, ItemContent, ItemPtr};
use crate::block_store::BlockStore;
use crate::branch::{Branch, BranchPtr};
use crate::doc::{DocAddr, Options};
use crate::error::Error;
use crate::event::SubdocsEvent;
use crate::id_set::DeleteSet;
use crate::slice::ItemSlice;
use crate::types::{Path, PathSegment, TypeRef};
use crate::update::PendingUpdate;
use crate::updates::encoder::{Encode, Encoder};
use crate::{
    Doc, Observer, ObserverMut, OffsetKind, Snapshot, TransactionCleanupEvent, TransactionMut,
    UpdateEvent, Uuid, ID,
};
use crate::{StateVector, Subscription};
use atomic_refcell::{AtomicRef, AtomicRefCell, AtomicRefMut, BorrowError, BorrowMutError};
use std::borrow::Borrow;
use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::ops::Deref;
use std::sync::Arc;

/// See [Store::map_entry_relation].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapEntryRelation {
    /// The key's current entry.
    pub current: Option<ID>,
    /// The newest entry both the asked one and the current one build on.
    pub common: Option<ID>,
    /// The entry the current one builds on that was written over `common`.
    pub rival: Option<ID>,
    /// The asked entry and those it builds on that the current entry does
    /// not, newest first; empty when the current entry builds on all.
    pub lost: Vec<BlockRange>,
}

/// One key of one map. See [Store::map_entry_states].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapEntrySlot {
    /// The map's own entry in its parent, if it is nested.
    pub map_id: Option<ID>,
    pub map_key: Option<Arc<str>>,
    pub map_deleted: bool,
}

/// Where a map entry stands. See [Store::map_entry_states].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MapEntryState {
    /// The document has no such entry (yet).
    Absent,
    /// Collected with its deleted parent, or no map entry.
    Collected,
    Held {
        /// Index into [MapEntryStates::slots].
        slot: usize,
        /// The key's current entry builds on it, or is it.
        kept: bool,
        /// An entry in the given ranges builds on it, or is it.
        seen: bool,
    },
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct MapEntryStates {
    pub slots: Vec<MapEntrySlot>,
    pub states: Vec<MapEntryState>,
    /// Blocks visited, so tests can hold the cost to one walk per key.
    pub steps: usize,
}

/// The entries some entries build on: the newest clock per block.
#[derive(Default)]
struct MapEntryAncestry {
    upto: HashMap<ID, u32>,
    steps: usize,
}

impl MapEntryAncestry {
    fn add(&mut self, blocks: &BlockStore, head: ID) {
        let mut next = Some(head);
        while let Some((at, item)) = next.and_then(|at| Some((at, blocks.held_item(&at)?))) {
            self.steps += 1;
            let known = self.upto.insert(item.id, at.clock);
            if let Some(known) = known {
                // Walked on from here before.
                self.upto.insert(item.id, known.max(at.clock));
                break;
            }
            next = item.origin;
        }
    }

    fn has(&self, block: &ID, clock: u32) -> bool {
        self.upto.get(block).is_some_and(|upto| clock <= *upto)
    }
}

/// Store is a core element of a document. It contains all of the information, like block store
/// map of root types, pending updates waiting to be applied once a missing update information
/// arrives and all subscribed callbacks.
pub struct Store {
    pub(crate) options: Options,

    /// Root types (a.k.a. top-level types). These types are defined by users at the document level,
    /// they have their own unique names and represent core shared types that expose operations
    /// which can be called concurrently by remote peers in a conflict-free manner.
    pub(crate) types: HashMap<Arc<str>, Arc<Branch>>,

    /// Registry of all alive nodes in the document store.
    pub(crate) node_registry: HashSet<BranchPtr>,

    /// A block store of a current document. It represent all blocks (inserted or tombstoned
    /// operations) integrated - and therefore visible - into a current document.
    pub(crate) blocks: BlockStore,

    /// A pending update. It contains blocks, which are not yet integrated into `blocks`, usually
    /// because due to issues in update exchange, there were some missing blocks that need to be
    /// integrated first before the data from `pending` can be applied safely.
    pub(crate) pending: Option<PendingUpdate>,

    /// A pending delete set. Just like `pending`, it contains deleted ranges of blocks that have
    /// not been yet applied due to missing blocks that prevent `pending` update to be integrated
    /// into `blocks`.
    pub(crate) pending_ds: Option<DeleteSet>,

    pub(crate) subdocs: HashMap<DocAddr, Doc>,

    pub(crate) events: Option<Box<StoreEvents>>,

    /// Pointer to a parent block - present only if a current document is a sub-document of another
    /// document.
    pub(crate) parent: Option<ItemPtr>,

    /// Dependencies between items and weak links pointing to these items.
    pub(crate) linked_by: HashMap<ItemPtr, HashSet<BranchPtr>>,
}

impl Store {
    /// Create a new empty store in context of a given `client_id`.
    pub(crate) fn new(options: Options) -> Self {
        Store {
            options,
            types: HashMap::default(),
            node_registry: HashSet::default(),
            blocks: BlockStore::default(),
            subdocs: HashMap::default(),
            linked_by: HashMap::default(),
            events: None,
            pending: None,
            pending_ds: None,
            parent: None,
        }
    }

    /// If there are any missing updates, this method will return a pending update which contains
    /// updates waiting for their predecessors to arrive in order to be integrated.
    pub fn pending_update(&self) -> Option<&PendingUpdate> {
        self.pending.as_ref()
    }

    /// If there are some delete updates waiting for missing updates to arrive in order to be
    /// applied, this method will return them.
    pub fn pending_ds(&self) -> Option<&DeleteSet> {
        self.pending_ds.as_ref()
    }

    pub fn is_subdoc(&self) -> bool {
        self.parent.is_some()
    }

    /// Get the latest clock sequence number observed and integrated into a current store client.
    /// This is exclusive value meaning it describes a clock value of the beginning of the next
    /// block that's about to be inserted. You cannot use that clock value to find any existing
    /// block content.
    pub fn get_local_state(&self) -> u32 {
        self.blocks.get_clock(&self.options.client_id)
    }

    /// Returns a branch reference to a complex type identified by its pointer. Returns `None` if
    /// no such type could be found or was ever defined.
    pub(crate) fn get_type<K: Borrow<str>>(&self, key: K) -> Option<BranchPtr> {
        let ptr = BranchPtr::from(self.types.get(key.borrow())?);
        Some(ptr)
    }

    /// Returns a branch reference to a complex type identified by its pointer. Returns `None` if
    /// no such type could be found or was ever defined.
    pub(crate) fn get_or_create_type<K: Into<Arc<str>>>(
        &mut self,
        key: K,
        type_ref: TypeRef,
    ) -> BranchPtr {
        let key = key.into();
        match self.types.entry(key.clone()) {
            Entry::Occupied(mut e) => {
                let branch = Arc::get_mut(e.get_mut()).unwrap();
                branch.repair_type_ref(type_ref);
                BranchPtr::from(e.get_mut())
            }
            Entry::Vacant(e) => {
                let mut branch = Branch::new(type_ref);
                let mut branch_ref = BranchPtr::from(&mut branch);
                branch_ref.name = Some(key);
                self.node_registry.insert(branch_ref);
                e.insert(branch);
                branch_ref
            }
        }
    }

    /// Encodes all changes from current transaction block store up to a given `snapshot`.
    /// This enables to encode state of a document at some specific point in the past.
    pub fn encode_state_from_snapshot<E: Encoder>(
        &self,
        snapshot: &Snapshot,
        encoder: &mut E,
    ) -> Result<(), Error> {
        if !self.options.skip_gc {
            return Err(Error::Gc);
        }
        self.write_blocks_to(&snapshot.state_map, encoder);
        snapshot.delete_set.encode(encoder);

        Ok(())
    }

    pub(crate) fn write_blocks_to<E: Encoder>(&self, sv: &StateVector, encoder: &mut E) {
        let local_sv = self.blocks.get_state_vector();
        let mut diff = Vec::with_capacity(sv.len());
        for (&client_id, &clock) in sv.iter() {
            if local_sv.contains_client(&client_id) {
                diff.push((client_id, clock.min(local_sv.get(&client_id))));
            }
        }
        // Write items with higher client ids first
        // This heavily improves the conflict algorithm.
        diff.sort_by(|a, b| b.0.cmp(&a.0));

        encoder.write_var(diff.len());
        for (client, clock) in diff {
            let blocks = self.blocks.get_client(&client).unwrap();
            let clock = clock.min(blocks.clock() + 1);
            let last_idx = blocks.find_pivot(clock - 1).unwrap();
            // write # encoded structs
            encoder.write_var(last_idx + 1);
            encoder.write_client(client);
            encoder.write_var(0);
            for i in 0..last_idx {
                let block = blocks[i].as_slice();
                block.encode(encoder);
            }
            let last_block = &blocks[last_idx];
            // write first struct with an offset
            let mut slice = last_block.as_slice();
            slice.trim_end(slice.clock_end() - (clock - 1));
            slice.encode(encoder);
        }
    }

    /// Compute a diff to sync with another client.
    ///
    /// This is the most efficient method to sync with another client by only
    /// syncing the differences.
    ///
    /// The sync protocol in Yrs/js is:
    /// * Send StateVector to the other client.
    /// * The other client comutes a minimal diff to sync by using the StateVector.
    pub fn encode_diff<E: Encoder>(&self, sv: &StateVector, encoder: &mut E) {
        //TODO: this could be actually 2 steps:
        // 1. create Diff of block store and remote state vector (it can have lifetime of bock store)
        // 2. make Diff implement Encode trait and encode it
        // this way we can add some extra utility method on top of Diff (like introspection) without need of decoding it.
        self.write_blocks_from(sv, encoder);
        let delete_set = DeleteSet::from(&self.blocks);
        delete_set.encode(encoder);
    }

    pub fn write_blocks_from<E: Encoder>(&self, sv: &StateVector, encoder: &mut E) {
        let local_sv = self.blocks.get_state_vector();
        let mut diff = Self::diff_state_vectors(&local_sv, sv);

        // Write items with higher client ids first
        // This heavily improves the conflict algorithm.
        diff.sort_by(|a, b| b.0.cmp(&a.0));

        encoder.write_var(diff.len());
        for (client, clock) in diff {
            let blocks = self.blocks.get_client(&client).unwrap();
            let clock = clock.max(blocks.get(0).map(|i| i.clock_start()).unwrap_or_default()); // make sure the first id exists
            let start = blocks.find_pivot(clock).unwrap();
            // write # encoded structs
            encoder.write_var(blocks.len() - start);
            encoder.write_client(client);
            encoder.write_var(clock);
            let first_block = blocks.get(start).unwrap();
            // write first struct with an offset
            let offset = clock - first_block.clock_start();
            let mut slice = first_block.as_slice();
            slice.trim_start(offset);
            slice.encode(encoder);
            for i in (start + 1)..blocks.len() {
                blocks[i].as_slice().encode(encoder);
            }
        }
    }

    fn diff_state_vectors(local_sv: &StateVector, remote_sv: &StateVector) -> Vec<(ClientID, u32)> {
        let mut diff = Vec::new();
        for (client, &remote_clock) in remote_sv.iter() {
            let local_clock = local_sv.get(client);
            if local_clock > remote_clock {
                diff.push((*client, remote_clock));
            }
        }
        for (client, _) in local_sv.iter() {
            if remote_sv.get(client) == 0 {
                diff.push((*client, 0));
            }
        }
        diff
    }

    pub fn get_type_from_path(&self, path: &Path) -> Option<BranchPtr> {
        let mut i = path.iter();
        if let Some(PathSegment::Key(root_name)) = i.next() {
            let mut current = self.get_type(root_name.clone())?;
            while let Some(segment) = i.next() {
                match segment {
                    PathSegment::Key(key) => {
                        let child = current.map.get(key)?;
                        if let ItemContent::Type(child_branch) = &child.content {
                            current = BranchPtr::from(child_branch.as_ref());
                        } else {
                            return None;
                        }
                    }
                    PathSegment::Index(index) => {
                        if let Some((ItemContent::Type(child_branch), _)) = current.get_at(*index) {
                            current = child_branch.into();
                        } else {
                            return None;
                        }
                    }
                }
            }
            Some(current)
        } else {
            None
        }
    }

    /// Consumes current block slice view, materializing it into actual block representation equivalent,
    /// splitting underlying block along [ItemSlice::start]/[ItemSlice::end] offsets.
    ///
    /// Returns a block created this way, that represents the boundaries that current [ItemSlice]
    /// was representing.
    pub(crate) fn materialize(&mut self, mut slice: ItemSlice) -> ItemPtr {
        let id = slice.id().clone();
        let blocks = self.blocks.get_client_mut(&id.client).unwrap();
        let mut links = None;
        let item = slice.ptr.deref();
        if item.info.is_linked() {
            links = self.linked_by.get(&slice.ptr).cloned();
        }

        let mut index = None;
        let mut ptr = if slice.adjacent_left() {
            slice.ptr
        } else {
            let mut i = blocks.find_pivot(id.clock).unwrap();
            if let Some(new) = slice.ptr.splice(slice.start, OffsetKind::Utf16) {
                if let Some(source) = links.clone() {
                    let dest = self.linked_by.entry(ItemPtr::from(&new)).or_default();
                    dest.extend(source);
                }
                blocks.insert(i + 1, BlockCell::Block(new));
                i += 1;
                //todo: txn merge blocks insert?
                index = Some(i);
            }
            let ptr = blocks[i].as_item().unwrap();
            slice = ItemSlice::new(ptr, 0, slice.end - slice.start);
            ptr
        };

        if !slice.adjacent_right() {
            // split block on the right side
            let i = if let Some(i) = index {
                i
            } else {
                let last_id = slice.last_id();
                blocks.find_pivot(last_id.clock).unwrap()
            };
            let new = ptr.splice(slice.len(), OffsetKind::Utf16).unwrap();
            if let Some(source) = links {
                let dest = self.linked_by.entry(ItemPtr::from(&new)).or_default();
                dest.extend(source);
            }
            blocks.insert(i + 1, BlockCell::Block(new));
            //todo: txn merge blocks insert?
        }

        ptr
    }

    /// Returns a collection of sub documents linked within the structures of this document store.
    pub fn subdocs(&self) -> SubdocsIter {
        SubdocsIter(self.subdocs.values())
    }

    /// Returns a collection of globally unique identifiers of sub documents linked within
    /// the structures of this document store.
    pub fn subdoc_guids(&self) -> SubdocGuids {
        SubdocGuids(self.subdocs.values())
    }

    pub(crate) fn follow_redone(&self, id: &ID) -> Option<ItemSlice> {
        let mut next_id = Some(*id);
        let mut slice = None;
        while let Some(next) = next_id.as_mut() {
            slice = self.blocks.get_item_clean_start(next);
            if let Some(slice) = &slice {
                next_id = slice.ptr.redone;
            } else {
                break;
            }
        }
        slice
    }

    pub fn is_alive(&self, branch_ptr: &BranchPtr) -> bool {
        self.node_registry.contains(branch_ptr)
    }

    pub(crate) fn register(&mut self, branch: &mut Arc<Branch>) -> BranchPtr {
        let ptr = BranchPtr::from(branch);
        self.node_registry.insert(ptr);
        ptr
    }

    pub(crate) fn deregister(&mut self, branch: &mut Arc<Branch>) {
        let ptr = BranchPtr::from(branch);
        self.node_registry.remove(&ptr);
    }

    /// True when every clock in `[clock, clock + len)` is deleted or GC'd in this store.
    pub fn is_range_deleted(&self, client: ClientID, clock: u32, len: u32) -> bool {
        if len == 0 {
            return true;
        }
        let Some(blocks) = self.blocks.get_client(&client) else {
            return false;
        };
        let end = clock.saturating_add(len);
        let mut cursor = clock;
        while cursor < end {
            let Some(idx) = blocks.find_pivot(cursor) else {
                return false;
            };
            let cell = &blocks[idx];
            if !cell.is_deleted() {
                return false;
            }
            let next = cell.clock_end().saturating_add(1);
            if next <= cursor {
                return false;
            }
            cursor = next;
        }
        true
    }

    /// Return root-map keys of `root_map_name` whose items were created or deleted
    /// after `snapshot` was taken. Mirrors `cloud-room-move.ts::keysChangedSinceSnapshot`.
    pub fn keys_changed_since_snapshot(
        &self,
        root_map_name: &str,
        snapshot: &Snapshot,
    ) -> Vec<String> {
        let Some(root_branch) = self.types.get(root_map_name) else {
            return Vec::new();
        };
        let root_ptr = BranchPtr::from(root_branch);
        let mut keys = HashSet::new();
        for (&client, blocks) in self.blocks.iter() {
            let known = snapshot.state_map.get(&client);
            for cell in blocks.iter() {
                let BlockCell::Block(item) = cell else {
                    continue;
                };
                let created_late = item.id.clock.saturating_add(item.len) > known;
                let deleted_late = item.is_deleted() && !snapshot.delete_set.is_deleted(&item.id);
                if !created_late && !deleted_late {
                    continue;
                }
                // Walk up parent chain to find the root_map_name entry key.
                let mut current_up: Option<ItemPtr> = None;
                for _ in 0..64 {
                    let current: &crate::block::Item = match &current_up {
                        Some(p) => p,
                        None => item,
                    };
                    match &current.parent {
                        crate::types::TypePtr::Branch(branch) => {
                            if *branch == root_ptr {
                                if let Some(sub) = &current.parent_sub {
                                    keys.insert(sub.to_string());
                                }
                                break;
                            }
                            let Some(up) = branch.item else {
                                break;
                            };
                            current_up = Some(up);
                        }
                        crate::types::TypePtr::Named(name) => {
                            if name.as_ref() == root_map_name {
                                if let Some(sub) = &current.parent_sub {
                                    keys.insert(sub.to_string());
                                }
                            }
                            break;
                        }
                        _ => break,
                    }
                }
            }
        }
        let mut out: Vec<String> = keys.into_iter().collect();
        out.sort();
        out
    }

    /// True when the root map entry `key` in `root_map_name` is still untouched
    /// since the rebase seed (`seed_client`, `seed_clock`): every item in the
    /// subtree is live, created by `seed_client`, with `clock < seed_clock`.
    pub fn is_untouched_seed_entry(
        &self,
        root_map_name: &str,
        key: &str,
        seed_client: ClientID,
        seed_clock: u32,
    ) -> bool {
        let Some(root_branch) = self.types.get(root_map_name) else {
            return false;
        };
        let Some(&entry_ptr) = root_branch.map.get(key) else {
            return false;
        };
        fn walk(ptr: ItemPtr, seed_client: ClientID, seed_clock: u32) -> bool {
            let item: &crate::block::Item = &*ptr;
            if item.is_deleted() || item.id.client != seed_client || item.id.clock >= seed_clock {
                return false;
            }
            if let ItemContent::Type(branch) = &item.content {
                for &child in branch.map.values() {
                    if !walk(child, seed_client, seed_clock) {
                        return false;
                    }
                }
                let mut cur = branch.start;
                while let Some(child) = cur {
                    if !walk(child, seed_client, seed_clock) {
                        return false;
                    }
                    cur = child.right;
                }
            }
            true
        }
        walk(entry_ptr, seed_client, seed_clock)
    }

    /// How the map entry written as `id` stands to its key's current entry
    /// (Counterpunch, CT-95). A map entry's `origin` is the entry its writer
    /// overwrote, so the origin chain holds everything a writer had seen.
    /// `None` when `id` is not here (yet), is no map entry, or was collected
    /// with a deleted parent. Overwritten neighbours of one client merge into
    /// one block, so entries are compared by id range.
    pub fn map_entry_relation(&self, id: &ID) -> Option<MapEntryRelation> {
        let current = Self::current_entry(self.map_entry_slot(id)?);
        // Newest clock per block of the current chain, and the entry that
        // was written over that one.
        let mut seen: HashMap<ID, (u32, Option<ID>)> = HashMap::new();
        let mut over = None;
        let mut next = current;
        while let Some((at, item)) = next.and_then(|at| Some((at, self.blocks.held_item(&at)?))) {
            seen.insert(item.id, (at.clock, over));
            over = Some(item.id);
            next = item.origin;
        }
        let mut common = None;
        // Nothing in common: the oldest entry of the current chain.
        let mut rival = over;
        let mut lost = Vec::new();
        let mut next = Some(*id);
        while let Some((at, item)) = next.and_then(|at| Some((at, self.blocks.held_item(&at)?))) {
            let block = item.id;
            let shared = seen.get(&block);
            let first = shared.map_or(block.clock, |(upto, _)| (*upto).min(at.clock) + 1);
            if first <= at.clock {
                lost.push(BlockRange::new(
                    ID::new(block.client, first),
                    at.clock - first + 1,
                ));
            }
            if let Some((upto, over)) = shared {
                let clock = (*upto).min(at.clock);
                common = Some(ID::new(block.client, clock));
                rival = if clock < *upto {
                    Some(ID::new(block.client, clock + 1))
                } else {
                    *over
                };
                break;
            }
            next = item.origin;
        }
        Some(MapEntryRelation {
            current,
            common,
            rival,
            lost,
        })
    }

    /// Where many map entries stand, with one walk of the chain per key
    /// (Counterpunch, CT-95). `ranges` are ids whose writer is asked about,
    /// such as an update's deletions; ids this document lacks are ignored.
    pub fn map_entry_states(&self, ids: &[ID], ranges: &[BlockRange]) -> MapEntryStates {
        struct Slot {
            kept: MapEntryAncestry,
            seen: MapEntryAncestry,
        }
        let mut result = MapEntryStates::default();
        let mut slots: Vec<Slot> = Vec::new();
        let mut index: HashMap<(usize, Arc<str>), usize> = HashMap::new();
        let address = |parent: &BranchPtr| parent.deref() as *const Branch as usize;
        let mut held = Vec::new();
        for id in ids {
            let slot = self.map_entry_slot(id).map(|(parent, key)| {
                *index
                    .entry((address(&parent), key.clone()))
                    .or_insert_with(|| {
                        let map = parent.item;
                        result.slots.push(MapEntrySlot {
                            map_id: map.map(|item| item.id),
                            map_key: map.and_then(|item| item.parent_sub.clone()),
                            map_deleted: map.is_some_and(|item| item.is_deleted()),
                        });
                        let mut kept = MapEntryAncestry::default();
                        if let Some(current) = Self::current_entry((parent, key)) {
                            kept.add(&self.blocks, current);
                        }
                        slots.push(Slot {
                            kept,
                            seen: MapEntryAncestry::default(),
                        });
                        slots.len() - 1
                    })
            });
            held.push(slot);
        }
        if !slots.is_empty() {
            for range in ranges {
                let end = range.id.clock.saturating_add(range.len);
                let mut clock = range.id.clock;
                while clock < end {
                    let id = ID::new(range.id.client, clock);
                    if !self.blocks.contains(&id) {
                        break;
                    }
                    let Some(cell) = self.blocks.get_block(&id) else {
                        break;
                    };
                    let last = cell.clock_range().1.min(end - 1);
                    if let Some((parent, key)) = self.map_entry_slot(&id) {
                        if let Some(slot) = index.get(&(address(&parent), key)) {
                            slots[*slot]
                                .seen
                                .add(&self.blocks, ID::new(id.client, last));
                        }
                    }
                    clock = last + 1;
                }
            }
        }
        result.states = ids
            .iter()
            .zip(held)
            .map(|(id, slot)| match (slot, self.blocks.held_item(id)) {
                (Some(slot), Some(item)) => MapEntryState::Held {
                    slot,
                    kept: slots[slot].kept.has(&item.id, id.clock),
                    seen: slots[slot].seen.has(&item.id, id.clock),
                },
                _ if self.blocks.contains(id) => MapEntryState::Collected,
                _ => MapEntryState::Absent,
            })
            .collect();
        result.steps = slots
            .iter()
            .map(|slot| slot.kept.steps + slot.seen.steps)
            .sum();
        result
    }

    /// The entries `id` builds on that `before` does not, newest first and
    /// with `id` itself (Counterpunch, CT-98).
    pub fn map_entries_since(&self, id: &ID, before: Option<&ID>) -> Vec<ID> {
        let mut known = MapEntryAncestry::default();
        if let Some(before) = before {
            known.add(&self.blocks, *before);
        }
        let mut found = Vec::new();
        let mut next = Some(*id);
        while let Some((at, item)) = next.and_then(|at| Some((at, self.blocks.held_item(&at)?))) {
            for clock in (item.id.clock..=at.clock).rev() {
                if known.has(&item.id, clock) {
                    return found;
                }
                found.push(ID::new(item.id.client, clock));
            }
            next = item.origin;
        }
        found
    }

    /// What the writer of the block `id` had seen of the root map entry
    /// `root[key]` when they next wrote it: the newest clock per client, and
    /// the blocks visited (Counterpunch, CT-98). `None` when they haven't
    /// written it since. An entry's writer had seen its `origin`, whatever
    /// they had seen before, and all of that for the writers of those.
    pub fn map_entry_clocks_seen(
        &self,
        root: &str,
        key: &str,
        id: &ID,
    ) -> Option<(HashMap<ClientID, u32>, usize)> {
        let mut by_client: HashMap<ClientID, Vec<ItemPtr>> = HashMap::new();
        let mut steps = 0;
        // Entries that lost to a simultaneous one are neighbours as well.
        let mut next = self.types.get(root)?.map.get(key).copied();
        while let Some(item) = next {
            steps += 1;
            by_client.entry(item.id.client).or_default().push(item);
            next = item.left;
        }
        for items in by_client.values_mut() {
            items.sort_unstable_by_key(|item| item.id.clock);
        }
        let first = by_client
            .get(&id.client)?
            .iter()
            .find(|item| item.id.clock + item.len - 1 > id.clock)?;
        let mut todo = vec![ID::new(
            id.client,
            first.id.clock.max(id.clock.saturating_add(1)),
        )];
        let mut seen: HashMap<ClientID, u32> = HashMap::new();
        // Per client, how many of its entries were followed.
        let mut followed: HashMap<ClientID, usize> = HashMap::new();
        while let Some(at) = todo.pop() {
            let newest = seen.entry(at.client).or_insert(at.clock);
            *newest = (*newest).max(at.clock);
            let count = followed.entry(at.client).or_default();
            let items = by_client.get(&at.client).map_or(&[][..], Vec::as_slice);
            while let Some(item) = items.get(*count).filter(|item| item.id.clock <= at.clock) {
                steps += 1;
                *count += 1;
                todo.extend(item.origin);
            }
        }
        Some((seen, steps))
    }

    /// The map and key the entry `id` was written to.
    fn map_entry_slot(&self, id: &ID) -> Option<(BranchPtr, Arc<str>)> {
        let item = self.blocks.held_item(id)?;
        let key = item.parent_sub.clone()?;
        match item.parent {
            crate::types::TypePtr::Branch(parent) => Some((parent, key)),
            _ => None,
        }
    }

    fn current_entry((parent, key): (BranchPtr, Arc<str>)) -> Option<ID> {
        parent
            .map
            .get(&key)
            .map(|item| ID::new(item.id.client, item.id.clock + item.len - 1))
    }

    /// True when `root_map_name` has a history entry for `key` that is marked deleted.
    pub fn has_deleted_map_key(&self, root_map_name: &str, key: &str) -> bool {
        self.types
            .get(root_map_name)
            .and_then(|branch| branch.map.get(key))
            .map(|ptr| ptr.is_deleted())
            .unwrap_or(false)
    }

    /// Collect all string values written to `root_map_name[key_name]` by items
    /// with clocks `>= before_sv.get(client)`. Called inside an active
    /// `TransactionMut` before drop/GC so both winning and losing LWW writes
    /// are captured even when `gc: true` and `HAS_ORIGIN` omitted parent info
    /// on the wire.
    pub fn extract_root_map_string_values_since(
        &self,
        root_map_name: &str,
        key_name: &str,
        before_sv: &StateVector,
    ) -> Vec<String> {
        let Some(root_branch) = self.types.get(root_map_name) else {
            return Vec::new();
        };
        let root_ptr = BranchPtr::from(root_branch);
        let mut out: Vec<String> = Vec::new();
        for (client, list) in self.blocks.iter() {
            let before_clock = before_sv.get(client);
            for cell in list.iter() {
                let BlockCell::Block(item) = cell else {
                    continue;
                };
                if item.id.clock.saturating_add(item.len) <= before_clock {
                    continue;
                }
                if item.parent_sub.as_deref() != Some(key_name) {
                    continue;
                }
                let matches_root = match &item.parent {
                    crate::types::TypePtr::Branch(branch) => *branch == root_ptr,
                    crate::types::TypePtr::Named(name) => name.as_ref() == root_map_name,
                    _ => false,
                };
                if !matches_root {
                    continue;
                }
                if let ItemContent::Any(values) = &item.content {
                    for val in values {
                        if let crate::Any::String(s) = val {
                            let s_str = s.to_string();
                            if !out.contains(&s_str) {
                                out.push(s_str);
                            }
                        }
                    }
                }
            }
        }
        out
    }
}

impl Encode for Store {
    /// Encodes the document state to a binary format.
    ///
    /// Document updates are idempotent and commutative. Caveats:
    /// * It doesn't matter in which order document updates are applied.
    /// * As long as all clients receive the same document updates, all clients
    ///   end up with the same content.
    /// * Even if an update contains known information, the unknown information
    ///   is extracted and integrated into the document structure.
    fn encode<E: Encoder>(&self, encoder: &mut E) {
        self.encode_diff(&StateVector::default(), encoder)
    }
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self, f)
    }
}

impl std::fmt::Display for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut s = f.debug_struct(&self.options.client_id.to_string());
        if !self.types.is_empty() {
            s.field("root types", &self.types);
        }
        if !self.blocks.is_empty() {
            s.field("blocks", &self.blocks);
        }
        if let Some(pending) = self.pending.as_ref() {
            s.field("pending", pending);
        }
        if let Some(pending_ds) = self.pending_ds.as_ref() {
            s.field("pending delete set", pending_ds);
        }

        if let Some(parent) = self.parent.as_ref() {
            s.field("parent block", parent.id());
        }
        if !self.linked_by.is_empty() {
            s.field("links", &self.linked_by);
        }
        s.finish()
    }
}

#[repr(transparent)]
#[derive(Debug, Clone)]
pub(crate) struct StoreRef(pub(crate) Arc<AtomicRefCell<Store>>);

impl StoreRef {
    pub fn try_borrow(&self) -> Result<AtomicRef<Store>, BorrowError> {
        self.0.try_borrow()
    }

    pub fn try_borrow_mut(&self) -> Result<AtomicRefMut<Store>, BorrowMutError> {
        self.0.try_borrow_mut()
    }

    pub fn options(&self) -> &Options {
        let store = unsafe { self.0.as_ptr().as_ref().unwrap() };
        &store.options
    }
}

impl From<Store> for StoreRef {
    fn from(store: Store) -> Self {
        StoreRef(Arc::new(AtomicRefCell::new(store)))
    }
}

#[repr(transparent)]
pub struct SubdocsIter<'doc>(std::collections::hash_map::Values<'doc, DocAddr, Doc>);

impl<'doc> Iterator for SubdocsIter<'doc> {
    type Item = &'doc Doc;

    fn next(&mut self) -> Option<Self::Item> {
        self.0.next()
    }
}

#[repr(transparent)]
pub struct SubdocGuids<'doc>(std::collections::hash_map::Values<'doc, DocAddr, Doc>);

impl<'doc> Iterator for SubdocGuids<'doc> {
    type Item = &'doc Uuid;

    fn next(&mut self) -> Option<Self::Item> {
        let d = self.0.next()?;
        Some(&d.options().guid)
    }
}

#[derive(Default)]
pub(crate) struct StoreEvents {
    /// Handles subscriptions for the transaction cleanup event. Events are called with the
    /// newest updates once they are committed and compacted.
    pub(crate) transaction_cleanup_events: Observer<TransactionCleanupEvent>,

    /// Handles subscriptions for the `afterTransactionCleanup` event. Events are called with the
    /// newest updates once they are committed and compacted.
    pub(crate) after_transaction_events: ObserverMut<()>,

    /// A subscription handler. It contains all callbacks with registered by user functions that
    /// are supposed to be called, once a new update arrives.
    pub(crate) update_v1_events: Observer<UpdateEvent>,

    /// A subscription handler. It contains all callbacks with registered by user functions that
    /// are supposed to be called, once a new update arrives.
    pub(crate) update_v2_events: Observer<UpdateEvent>,

    /// Handles subscriptions for subdocs events.
    pub(crate) subdocs_events: Observer<SubdocsEvent>,

    pub(crate) destroy_events: Observer<Doc>,
}

impl StoreEvents {
    /// Subscribe callback function for any changes performed within transaction scope. These
    /// changes are encoded using lib0 v1 encoding and can be decoded using [Update::decode_v1] if
    /// necessary or passed to remote peers right away. This callback is triggered on function
    /// commit.
    ///
    /// Returns a subscription, which will unsubscribe function when dropped.
    pub fn observe_update_v1<F>(&self, f: F) -> Subscription
    where
        F: Fn(&TransactionMut, &UpdateEvent) -> () + 'static,
    {
        self.update_v1_events.subscribe(f)
    }

    pub fn emit_update_v1(&self, txn: &TransactionMut) {
        if let Some(mut callbacks) = self.update_v1_events.callbacks() {
            if !txn.delete_set.is_empty() || txn.after_state != txn.before_state {
                // produce update only if anything changed
                let update = UpdateEvent::new_v1(txn);
                callbacks.trigger(txn, &update);
            }
        }
    }

    /// Subscribe callback function for any changes performed within transaction scope. These
    /// changes are encoded using lib0 v1 encoding and can be decoded using [Update::decode_v2] if
    /// necessary or passed to remote peers right away. This callback is triggered on function
    /// commit.
    ///
    /// Returns a subscription, which will unsubscribe function when dropped.
    pub fn observe_update_v2<F>(&self, f: F) -> Subscription
    where
        F: Fn(&TransactionMut, &UpdateEvent) -> () + 'static,
    {
        self.update_v2_events.subscribe(f)
    }

    pub fn emit_update_v2(&self, txn: &TransactionMut) {
        if let Some(mut callbacks) = self.update_v2_events.callbacks() {
            if !txn.delete_set.is_empty() || txn.after_state != txn.before_state {
                // produce update only if anything changed
                let update = UpdateEvent::new_v2(txn);
                callbacks.trigger(txn, &update);
            }
        }
    }

    /// Subscribe callback function to updates on the `Doc`. The callback will receive state updates and
    /// deletions when a document transaction is committed.
    pub fn observe_after_transaction<F>(&self, f: F) -> Subscription
    where
        F: Fn(&mut TransactionMut) -> () + 'static,
    {
        self.after_transaction_events
            .subscribe(move |txn, _| f(txn))
    }

    pub fn emit_after_transaction(&self, txn: &mut TransactionMut) {
        if let Some(mut callbacks) = self.after_transaction_events.callbacks() {
            callbacks.trigger(txn, &mut ());
        }
    }

    /// Subscribe callback function to updates on the `Doc`. The callback will receive state updates and
    /// deletions when a document transaction is committed.
    pub fn observe_transaction_cleanup<F>(&self, f: F) -> Subscription
    where
        F: Fn(&TransactionMut, &TransactionCleanupEvent) -> () + 'static,
    {
        self.transaction_cleanup_events.subscribe(f)
    }

    pub fn emit_transaction_cleanup(&self, txn: &TransactionMut) {
        if let Some(mut callbacks) = self.transaction_cleanup_events.callbacks() {
            let event = TransactionCleanupEvent::new(txn);
            callbacks.trigger(txn, &event);
        }
    }

    /// Subscribe callback function, that will be called whenever a subdocuments inserted in this
    /// [Doc] will request a load.
    pub fn observe_subdocs<F>(&self, f: F) -> Subscription
    where
        F: Fn(&TransactionMut, &SubdocsEvent) -> () + 'static,
    {
        self.subdocs_events.subscribe(f)
    }

    /// Subscribe callback function, that will be called whenever a [DocRef::destroy] has been called.
    pub fn observe_destroy<F>(&self, f: F) -> Subscription
    where
        F: Fn(&TransactionMut, &Doc) -> () + 'static,
    {
        self.destroy_events.subscribe(f)
    }
}
