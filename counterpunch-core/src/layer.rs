//! Layered copy-on-write (`FontLayer` / `FontDelta`) font store.
//!
//! Every `FontHandle` points to a `FontLayer` whose `parent` is either an
//! immutable `Arc<babelfont::Font>` (`Base`) or another frozen `Arc<FontLayer>`.
//!
//! - `fork()` (`font.copy()`) is O(1): freezes the current layer into an `Arc`
//!   and starts an empty `FontDelta` on top.
//! - Snapshot isolation: mutating a live font while clones reference its base
//!   never mutates the shared `Arc<babelfont::Font>`; writes stay in the live
//!   layer's `FontDelta`.
//! - `diff()` extracts the exact set of modified/added/deleted glyphs and
//!   changed top-level tables—used for atomic promotion (`apply_delta`),
//!   sparse package saves, and speculative worker compilation.

use babelfont::{Axis, Features, Font, Glyph, Instance, Master, Names};
use indexmap::IndexMap;
use smol_str::SmolStr;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

/// Immutable parent of a `FontLayer`.
#[derive(Debug, Clone)]
pub enum FontParent {
    /// Root base font loaded from disk, JSON, or a cloud snapshot.
    Base(Arc<Font>),
    /// Frozen ancestor delta layer.
    Layer(Arc<FontLayer>),
}

/// Sparse set of changes deviating from a `FontLayer`'s parent.
#[derive(Debug, Clone, Default)]
pub struct FontDelta {
    /// `Some(glyph)` = added or modified glyph; `None` = deleted in this branch.
    pub glyphs: HashMap<SmolStr, Option<Arc<Glyph>>>,
    /// Overridden glyph order (when glyphs are added, deleted, reordered, or renamed).
    pub glyph_order: Option<Vec<SmolStr>>,
    /// Overridden stations (`masters` in Babelfont).
    pub stations: Option<Vec<Master>>,
    /// Overridden variation axes.
    pub axes: Option<Vec<Axis>>,
    /// Overridden named instances.
    pub instances: Option<Vec<Instance>>,
    /// Overridden OpenType features.
    pub features: Option<Features>,
    /// Overridden font naming table.
    pub names: Option<Names>,
    /// Overridden first kerning groups.
    pub first_kern_groups: Option<IndexMap<SmolStr, Vec<SmolStr>>>,
    /// Overridden second kerning groups.
    pub second_kern_groups: Option<IndexMap<SmolStr, Vec<SmolStr>>>,
    /// Overridden font-level `format_specific`.
    pub format_specific: Option<babelfont::FormatSpecific>,
    /// Overridden UPM.
    pub upm: Option<u16>,
    /// Overridden font version `(major, minor)`.
    pub version: Option<(u16, u16)>,
}

impl FontDelta {
    /// Returns `true` if no fields have been modified in this delta.
    pub fn is_empty(&self) -> bool {
        self.glyphs.is_empty()
            && self.glyph_order.is_none()
            && self.stations.is_none()
            && self.axes.is_none()
            && self.instances.is_none()
            && self.features.is_none()
            && self.names.is_none()
            && self.first_kern_groups.is_none()
            && self.second_kern_groups.is_none()
            && self.format_specific.is_none()
            && self.upm.is_none()
            && self.version.is_none()
    }
}

/// Summary of files/sections dirty in a delta chain—used for sparse package saves
/// and universal before/after diff previews.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DirtyReport {
    /// Glyphs added or modified since base.
    pub modified_glyphs: BTreeSet<SmolStr>,
    /// Glyphs deleted since base.
    pub deleted_glyphs: BTreeSet<SmolStr>,
    pub glyph_order_dirty: bool,
    pub stations_dirty: bool,
    pub axes_dirty: bool,
    pub instances_dirty: bool,
    pub features_dirty: bool,
    pub names_dirty: bool,
    pub kerning_groups_dirty: bool,
    pub format_specific_dirty: bool,
    pub font_info_dirty: bool,
}

impl DirtyReport {
    pub fn from_delta(flat: &FontDelta) -> Self {
        let mut report = Self {
            glyph_order_dirty: flat.glyph_order.is_some(),
            stations_dirty: flat.stations.is_some(),
            axes_dirty: flat.axes.is_some(),
            instances_dirty: flat.instances.is_some(),
            features_dirty: flat.features.is_some(),
            names_dirty: flat.names.is_some(),
            kerning_groups_dirty: flat.first_kern_groups.is_some()
                || flat.second_kern_groups.is_some(),
            format_specific_dirty: flat.format_specific.is_some(),
            font_info_dirty: flat.upm.is_some() || flat.version.is_some(),
            ..Self::default()
        };
        for (name, entry) in &flat.glyphs {
            match entry {
                Some(_) => {
                    report.modified_glyphs.insert(name.clone());
                }
                None => {
                    report.deleted_glyphs.insert(name.clone());
                }
            }
        }
        report
    }

    pub fn is_empty(&self) -> bool {
        self.modified_glyphs.is_empty()
            && self.deleted_glyphs.is_empty()
            && !self.glyph_order_dirty
            && !self.stations_dirty
            && !self.axes_dirty
            && !self.instances_dirty
            && !self.features_dirty
            && !self.names_dirty
            && !self.kerning_groups_dirty
            && !self.format_specific_dirty
            && !self.font_info_dirty
    }
}

/// One node in the copy-on-write overlay chain.
#[derive(Debug, Clone)]
pub struct FontLayer {
    pub parent: FontParent,
    pub delta: FontDelta,
}

impl FontLayer {
    /// Create a fresh layer backed by an immutable base `babelfont::Font`.
    pub fn from_base(base: Arc<Font>) -> Self {
        Self {
            parent: FontParent::Base(base),
            delta: FontDelta::default(),
        }
    }

    /// O(1) copy-on-write fork: freezes `self` into a shared parent `Arc<FontLayer>`
    /// and returns two independent child layers (one to replace `self` so future
    /// live mutations stay isolated, and one for the new clone).
    pub fn fork_isolated(self) -> (Self, Self) {
        let shared = Arc::new(self);
        let live_continuation = Self {
            parent: FontParent::Layer(Arc::clone(&shared)),
            delta: FontDelta::default(),
        };
        let clone_branch = Self {
            parent: FontParent::Layer(shared),
            delta: FontDelta::default(),
        };
        (live_continuation, clone_branch)
    }

    /// Return the root `Arc<Font>` at the bottom of the overlay chain.
    pub fn root_base(&self) -> &Arc<Font> {
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return base,
                FontParent::Layer(layer) => cursor = &layer.parent,
            }
        }
    }

    /// Walk the overlay chain from newest (`self`) to oldest (`Base`) to resolve a glyph.
    pub fn get_glyph(&self, name: &str) -> Option<&Glyph> {
        if let Some(entry) = self.delta.glyphs.get(name) {
            return entry.as_deref();
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return base.glyphs.get(name),
                FontParent::Layer(layer) => {
                    if let Some(entry) = layer.delta.glyphs.get(name) {
                        return entry.as_deref();
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    /// Copy-on-write mutable access to a glyph in `self.delta`.
    /// Clones only this single `Glyph` on first write in this layer.
    pub fn get_glyph_mut(&mut self, name: &str) -> Option<&mut Glyph> {
        if !self.delta.glyphs.contains_key(name) {
            let cloned = self.get_glyph(name)?.clone();
            self.delta
                .glyphs
                .insert(SmolStr::new(name), Some(Arc::new(cloned)));
        }
        self.delta
            .glyphs
            .get_mut(name)
            .and_then(|opt| opt.as_mut())
            .map(Arc::make_mut)
    }

    /// Insert or replace a glyph in `self.delta`, updating `glyph_order` if new.
    pub fn put_glyph(&mut self, glyph: Glyph, insert_index: Option<usize>) {
        let name = glyph.name.clone();
        let existed = self.get_glyph(&name).is_some();
        self.delta
            .glyphs
            .insert(name.clone(), Some(Arc::new(glyph)));
        if !existed {
            let order = self.glyph_order_mut();
            if !order.iter().any(|g| g == &name) {
                match insert_index {
                    Some(idx) if idx <= order.len() => order.insert(idx, name),
                    _ => order.push(name),
                }
            }
        }
    }

    /// Delete a glyph in `self.delta`, removing it from `glyph_order`.
    pub fn remove_glyph(&mut self, name: &str) -> bool {
        if self.get_glyph(name).is_none() {
            return false;
        }
        self.delta.glyphs.insert(SmolStr::new(name), None);
        let order = self.glyph_order_mut();
        order.retain(|g| g != name);
        true
    }

    /// Ordered glyph names visible in this layer.
    pub fn glyph_order(&self) -> Vec<SmolStr> {
        if let Some(order) = &self.delta.glyph_order {
            return order.clone();
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => {
                    return base.glyphs.iter().map(|g| g.name.clone()).collect();
                }
                FontParent::Layer(layer) => {
                    if let Some(order) = &layer.delta.glyph_order {
                        return order.clone();
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn glyph_order_mut(&mut self) -> &mut Vec<SmolStr> {
        if self.delta.glyph_order.is_none() {
            let current = self.glyph_order();
            self.delta.glyph_order = Some(current);
        }
        self.delta.glyph_order.as_mut().unwrap()
    }

    pub fn stations(&self) -> &[Master] {
        if let Some(stations) = &self.delta.stations {
            return stations;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return &base.masters,
                FontParent::Layer(layer) => {
                    if let Some(stations) = &layer.delta.stations {
                        return stations;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn stations_mut(&mut self) -> &mut Vec<Master> {
        if self.delta.stations.is_none() {
            let current = self.stations().to_vec();
            self.delta.stations = Some(current);
        }
        self.delta.stations.as_mut().unwrap()
    }

    pub fn axes(&self) -> &[Axis] {
        if let Some(axes) = &self.delta.axes {
            return axes;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return &base.axes,
                FontParent::Layer(layer) => {
                    if let Some(axes) = &layer.delta.axes {
                        return axes;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn axes_mut(&mut self) -> &mut Vec<Axis> {
        if self.delta.axes.is_none() {
            let current = self.axes().to_vec();
            self.delta.axes = Some(current);
        }
        self.delta.axes.as_mut().unwrap()
    }

    pub fn instances(&self) -> &[Instance] {
        if let Some(instances) = &self.delta.instances {
            return instances;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return &base.instances,
                FontParent::Layer(layer) => {
                    if let Some(instances) = &layer.delta.instances {
                        return instances;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn instances_mut(&mut self) -> &mut Vec<Instance> {
        if self.delta.instances.is_none() {
            let current = self.instances().to_vec();
            self.delta.instances = Some(current);
        }
        self.delta.instances.as_mut().unwrap()
    }

    pub fn features(&self) -> &Features {
        if let Some(features) = &self.delta.features {
            return features;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return &base.features,
                FontParent::Layer(layer) => {
                    if let Some(features) = &layer.delta.features {
                        return features;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn features_mut(&mut self) -> &mut Features {
        if self.delta.features.is_none() {
            let current = self.features().clone();
            self.delta.features = Some(current);
        }
        self.delta.features.as_mut().unwrap()
    }

    pub fn names(&self) -> &Names {
        if let Some(names) = &self.delta.names {
            return names;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return &base.names,
                FontParent::Layer(layer) => {
                    if let Some(names) = &layer.delta.names {
                        return names;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn names_mut(&mut self) -> &mut Names {
        if self.delta.names.is_none() {
            let current = self.names().clone();
            self.delta.names = Some(current);
        }
        self.delta.names.as_mut().unwrap()
    }

    pub fn first_kern_groups(&self) -> &IndexMap<SmolStr, Vec<SmolStr>> {
        if let Some(groups) = &self.delta.first_kern_groups {
            return groups;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return &base.first_kern_groups,
                FontParent::Layer(layer) => {
                    if let Some(groups) = &layer.delta.first_kern_groups {
                        return groups;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn first_kern_groups_mut(&mut self) -> &mut IndexMap<SmolStr, Vec<SmolStr>> {
        if self.delta.first_kern_groups.is_none() {
            let current = self.first_kern_groups().clone();
            self.delta.first_kern_groups = Some(current);
        }
        self.delta.first_kern_groups.as_mut().unwrap()
    }

    pub fn second_kern_groups(&self) -> &IndexMap<SmolStr, Vec<SmolStr>> {
        if let Some(groups) = &self.delta.second_kern_groups {
            return groups;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return &base.second_kern_groups,
                FontParent::Layer(layer) => {
                    if let Some(groups) = &layer.delta.second_kern_groups {
                        return groups;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn second_kern_groups_mut(&mut self) -> &mut IndexMap<SmolStr, Vec<SmolStr>> {
        if self.delta.second_kern_groups.is_none() {
            let current = self.second_kern_groups().clone();
            self.delta.second_kern_groups = Some(current);
        }
        self.delta.second_kern_groups.as_mut().unwrap()
    }

    pub fn format_specific(&self) -> &babelfont::FormatSpecific {
        if let Some(fs) = &self.delta.format_specific {
            return fs;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return &base.format_specific,
                FontParent::Layer(layer) => {
                    if let Some(fs) = &layer.delta.format_specific {
                        return fs;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn format_specific_mut(&mut self) -> &mut babelfont::FormatSpecific {
        if self.delta.format_specific.is_none() {
            let current = self.format_specific().clone();
            self.delta.format_specific = Some(current);
        }
        self.delta.format_specific.as_mut().unwrap()
    }

    pub fn upm(&self) -> u16 {
        if let Some(upm) = self.delta.upm {
            return upm;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return base.upm,
                FontParent::Layer(layer) => {
                    if let Some(upm) = layer.delta.upm {
                        return upm;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn set_upm(&mut self, upm: u16) {
        self.delta.upm = Some(upm);
    }

    pub fn version(&self) -> (u16, u16) {
        if let Some(v) = self.delta.version {
            return v;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return base.version,
                FontParent::Layer(layer) => {
                    if let Some(v) = layer.delta.version {
                        return v;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn set_version(&mut self, version: (u16, u16)) {
        self.delta.version = Some(version);
    }

    /// Collect raw pointers of all frozen `Arc<FontLayer>` ancestors of `self`
    /// so `flatten_delta_until` can stop at the lowest common ancestor (CW-16).
    pub fn ancestor_layer_ptrs(&self) -> HashSet<*const FontLayer> {
        let mut ptrs = HashSet::new();
        let mut cursor = &self.parent;
        while let FontParent::Layer(layer) = cursor {
            ptrs.insert(Arc::as_ptr(layer));
            cursor = &layer.parent;
        }
        ptrs
    }

    fn merge_delta_chain(chain: Vec<&FontDelta>) -> FontDelta {
        let mut merged = FontDelta::default();
        for d in chain.into_iter().rev() {
            for (name, val) in &d.glyphs {
                merged.glyphs.insert(name.clone(), val.clone());
            }
            if let Some(v) = &d.glyph_order {
                merged.glyph_order = Some(v.clone());
            }
            if let Some(v) = &d.stations {
                merged.stations = Some(v.clone());
            }
            if let Some(v) = &d.axes {
                merged.axes = Some(v.clone());
            }
            if let Some(v) = &d.instances {
                merged.instances = Some(v.clone());
            }
            if let Some(v) = &d.features {
                merged.features = Some(v.clone());
            }
            if let Some(v) = &d.names {
                merged.names = Some(v.clone());
            }
            if let Some(v) = &d.first_kern_groups {
                merged.first_kern_groups = Some(v.clone());
            }
            if let Some(v) = &d.second_kern_groups {
                merged.second_kern_groups = Some(v.clone());
            }
            if let Some(v) = &d.format_specific {
                merged.format_specific = Some(v.clone());
            }
            if let Some(v) = d.upm {
                merged.upm = Some(v);
            }
            if let Some(v) = d.version {
                merged.version = Some(v);
            }
        }
        merged
    }

    /// Compute the merged delta accumulated from `self` down to (but not
    /// including) the first frozen ancestor whose `Arc` pointer is in `stop_at`.
    pub fn flatten_delta_until(&self, stop_at: &HashSet<*const FontLayer>) -> FontDelta {
        let mut chain: Vec<&FontDelta> = Vec::new();
        chain.push(&self.delta);
        let mut cursor = &self.parent;
        while let FontParent::Layer(layer) = cursor {
            if stop_at.contains(&Arc::as_ptr(layer)) {
                break;
            }
            chain.push(&layer.delta);
            cursor = &layer.parent;
        }
        Self::merge_delta_chain(chain)
    }

    /// Compute the merged delta accumulated from the root `Base` up to `self`.
    pub fn flatten_delta(&self) -> FontDelta {
        let mut chain: Vec<&FontDelta> = Vec::new();
        chain.push(&self.delta);
        let mut cursor = &self.parent;
        while let FontParent::Layer(layer) = cursor {
            chain.push(&layer.delta);
            cursor = &layer.parent;
        }
        Self::merge_delta_chain(chain)
    }

    /// Build a `DirtyReport` summarizing what changed in this branch relative to `Base`.
    pub fn dirty_report(&self) -> DirtyReport {
        let flat = self.flatten_delta();
        DirtyReport::from_delta(&flat)
    }

    /// Apply a `FontDelta` onto `self` (used when promoting a speculative clone to live).
    pub fn apply_delta(&mut self, incoming: &FontDelta) {
        for (name, val) in &incoming.glyphs {
            self.delta.glyphs.insert(name.clone(), val.clone());
        }
        if let Some(v) = &incoming.glyph_order {
            self.delta.glyph_order = Some(v.clone());
        }
        if let Some(v) = &incoming.stations {
            self.delta.stations = Some(v.clone());
        }
        if let Some(v) = &incoming.axes {
            self.delta.axes = Some(v.clone());
        }
        if let Some(v) = &incoming.instances {
            self.delta.instances = Some(v.clone());
        }
        if let Some(v) = &incoming.features {
            self.delta.features = Some(v.clone());
        }
        if let Some(v) = &incoming.names {
            self.delta.names = Some(v.clone());
        }
        if let Some(v) = &incoming.first_kern_groups {
            self.delta.first_kern_groups = Some(v.clone());
        }
        if let Some(v) = &incoming.second_kern_groups {
            self.delta.second_kern_groups = Some(v.clone());
        }
        if let Some(v) = &incoming.format_specific {
            self.delta.format_specific = Some(v.clone());
        }
        if let Some(v) = incoming.upm {
            self.delta.upm = Some(v);
        }
        if let Some(v) = incoming.version {
            self.delta.version = Some(v);
        }
    }

    /// Materialize a full `babelfont::Font` (or a subset when `subset_glyphs` is `Some`).
    pub fn materialize_font(&self, subset_glyphs: Option<&HashSet<SmolStr>>) -> Font {
        let base = self.root_base();
        let mut out = Font {
            upm: self.upm(),
            version: self.version(),
            axes: self.axes().to_vec(),
            cross_axis_mappings: base.cross_axis_mappings.clone(),
            instances: self.instances().to_vec(),
            masters: self.stations().to_vec(),
            glyphs: babelfont::GlyphList(Vec::new()),
            note: base.note.clone(),
            date: base.date,
            names: self.names().clone(),
            custom_ot_values: base.custom_ot_values.clone(),
            variation_sequences: base.variation_sequences.clone(),
            features: self.features().clone(),
            first_kern_groups: self.first_kern_groups().clone(),
            second_kern_groups: self.second_kern_groups().clone(),
            format_specific: self.format_specific().clone(),
            source: base.source.clone(),
        };

        let order = self.glyph_order();
        out.glyphs.0.reserve(match subset_glyphs {
            Some(s) => s.len(),
            None => order.len(),
        });
        for name in order {
            if let Some(keep) = subset_glyphs {
                if !keep.contains(&name) {
                    continue;
                }
            }
            if let Some(glyph) = self.get_glyph(&name) {
                out.glyphs.0.push(glyph.clone());
            }
        }
        out
    }
}
