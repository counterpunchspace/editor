//! The glyph list of a `RustDoc`, with a revision per glyph.

use crate::doc_store::GlyphSlot;
use std::ops::{Deref, Index, IndexMut, Range};
use std::slice::SliceIndex;
use std::sync::atomic::{AtomicU64, Ordering};

/// One counter for every document, so a revision never comes back after a
/// glyph was removed and added again or a document was replaced.
static NEXT_REVISION: AtomicU64 = AtomicU64::new(1);

fn next_revision() -> u64 {
    NEXT_REVISION.fetch_add(1, Ordering::Relaxed)
}

/// The glyph slots of a `RustDoc`. It reads like a slice, but every way to get
/// a slot mutably goes through this type and gives the slot a new revision.
/// There is no `DerefMut`, so no write, whoever makes it (a remote update,
/// undo, Python, a plugin), can leave the revision as it was.
#[derive(Debug, Clone, Default)]
pub struct GlyphSlots {
    slots: Vec<GlyphSlot>,
    revisions: Vec<u64>,
}

impl GlyphSlots {
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            slots: Vec::with_capacity(capacity),
            revisions: Vec::with_capacity(capacity),
        }
    }

    /// The revision of the glyph at `index`: another number after every write.
    pub fn revision(&self, index: usize) -> Option<u64> {
        self.revisions.get(index).copied()
    }

    pub fn push(&mut self, slot: GlyphSlot) {
        self.slots.push(slot);
        self.revisions.push(next_revision());
    }

    pub fn clear(&mut self) {
        self.slots.clear();
        self.revisions.clear();
    }

    pub fn remove(&mut self, index: usize) -> GlyphSlot {
        self.revisions.remove(index);
        self.slots.remove(index)
    }

    pub fn drain(&mut self, range: Range<usize>) -> std::vec::Drain<'_, GlyphSlot> {
        self.revisions.drain(range.clone());
        self.slots.drain(range)
    }

    /// Replace `range` and return what was there.
    pub fn splice(&mut self, range: Range<usize>, replacement: Vec<GlyphSlot>) -> Vec<GlyphSlot> {
        self.revisions
            .splice(range.clone(), replacement.iter().map(|_| next_revision()));
        self.slots.splice(range, replacement).collect()
    }

    pub fn retain(&mut self, keep: impl FnMut(&GlyphSlot) -> bool) {
        self.slots.retain(keep);
        self.renew_all();
    }

    pub fn sort_by_key<K: Ord>(&mut self, key: impl FnMut(&GlyphSlot) -> K) {
        self.slots.sort_by_key(key);
        self.renew_all();
    }

    pub fn get_mut(&mut self, index: usize) -> Option<&mut GlyphSlot> {
        let slot = self.slots.get_mut(index)?;
        self.revisions[index] = next_revision();
        Some(slot)
    }

    pub fn iter_mut(&mut self) -> std::slice::IterMut<'_, GlyphSlot> {
        self.renew_all();
        self.slots.iter_mut()
    }

    fn renew_all(&mut self) {
        self.revisions.clear();
        self.revisions.resize_with(self.slots.len(), next_revision);
    }
}

impl Deref for GlyphSlots {
    type Target = [GlyphSlot];

    fn deref(&self) -> &[GlyphSlot] {
        &self.slots
    }
}

impl serde::Serialize for GlyphSlots {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.slots.serialize(serializer)
    }
}

impl<I: SliceIndex<[GlyphSlot]>> Index<I> for GlyphSlots {
    type Output = I::Output;

    fn index(&self, index: I) -> &I::Output {
        &self.slots[index]
    }
}

impl IndexMut<usize> for GlyphSlots {
    fn index_mut(&mut self, index: usize) -> &mut GlyphSlot {
        self.revisions[index] = next_revision();
        &mut self.slots[index]
    }
}

impl FromIterator<GlyphSlot> for GlyphSlots {
    fn from_iter<T: IntoIterator<Item = GlyphSlot>>(slots: T) -> Self {
        let mut list = Self {
            slots: slots.into_iter().collect(),
            revisions: Vec::new(),
        };
        list.renew_all();
        list
    }
}

impl IntoIterator for GlyphSlots {
    type Item = GlyphSlot;
    type IntoIter = std::vec::IntoIter<GlyphSlot>;

    fn into_iter(self) -> Self::IntoIter {
        self.slots.into_iter()
    }
}

impl<'a> IntoIterator for &'a GlyphSlots {
    type Item = &'a GlyphSlot;
    type IntoIter = std::slice::Iter<'a, GlyphSlot>;

    fn into_iter(self) -> Self::IntoIter {
        self.slots.iter()
    }
}

impl<'a> IntoIterator for &'a mut GlyphSlots {
    type Item = &'a mut GlyphSlot;
    type IntoIter = std::slice::IterMut<'a, GlyphSlot>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter_mut()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn slots(names: &[&str]) -> GlyphSlots {
        names
            .iter()
            .map(|name| GlyphSlot::from_value(json!({ "name": name })))
            .collect()
    }

    fn revisions(list: &GlyphSlots) -> Vec<u64> {
        (0..list.len()).map(|i| list.revision(i).unwrap()).collect()
    }

    #[test]
    fn a_write_changes_only_the_revision_of_its_glyph() {
        let mut list = slots(&["a", "b", "c"]);
        let before = revisions(&list);
        let _ = &list[1];
        let _ = list.iter().count();
        assert_eq!(revisions(&list), before, "reading changes nothing");
        list[1] = GlyphSlot::from_value(json!({ "name": "b" }));
        let written = revisions(&list);
        assert_eq!([written[0], written[2]], [before[0], before[2]]);
        assert_ne!(written[1], before[1]);
        list.get_mut(0);
        assert_ne!(list.revision(0), Some(written[0]));
    }

    #[test]
    fn revisions_follow_their_glyphs_and_never_come_back() {
        let mut list = slots(&["a", "b", "c", "d"]);
        let before = revisions(&list);
        list.remove(0);
        assert_eq!(revisions(&list), before[1..]);
        list.drain(0..1);
        assert_eq!(revisions(&list), before[2..]);
        list.push(GlyphSlot::from_value(json!({ "name": "a" })));
        assert!(!before.contains(&list.revision(2).unwrap()));
        let old = list.splice(0..1, vec![GlyphSlot::from_value(json!({ "name": "e" }))]);
        assert_eq!(old[0].name(), Some("c"));
        assert_eq!(list.revision(1), Some(before[3]));
        assert!(!before.contains(&list.revision(0).unwrap()));
        list.sort_by_key(|slot| slot.name().map(str::to_string));
        list.retain(|slot| slot.name() != Some("e"));
        assert_eq!(list.len(), revisions(&list).len());
    }
}
