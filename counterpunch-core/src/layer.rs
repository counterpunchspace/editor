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

/// Single authoritative unified font view shared zero-copy between `FontLayer`,
/// `RustDoc`, and `fontc-worker`. Every glyph is an `Arc<babelfont::Glyph>`:
/// editing one glyph replaces only one `Arc` pointer — zero cloning of the rest
/// of the font.
#[derive(Debug, Clone)]
pub struct SharedUnifiedFont {
    /// Non-glyph font header (`babelfont::Font` with `glyphs` empty).
    pub header: Arc<babelfont::Font>,
    /// CoW-shared typed glyphs.
    pub glyphs: Vec<Arc<babelfont::Glyph>>,
    /// O(1) lookup by glyph name into `glyphs` (Arc-shared to avoid O(N) clones on steady-state edits).
    pub glyph_index: Arc<HashMap<SmolStr, usize>>,
    /// Full glyph-name universe from `glyphOrder` + `glyphCatalog` so sparse
    /// cloud rooms can parse FEA without keeping a duplicate worker `Y_DOC` (Arc-shared).
    pub glyph_universe: Arc<Vec<SmolStr>>,
    /// Monotonic revision counter.
    pub revision: u64,
    /// CW-144: Monotonic header revision counter (propagated from `RustDoc::header_revision`)
    /// so `SUBSET_HEADER_CACHE` never relies on raw `Arc::as_ptr` addresses (ABA-free).
    pub header_revision: u64,
    /// CW-290: Monotonic metadata revision counter (propagated from `RustDoc::meta_revision`,
    /// including `glyphOrder` / `glyphCatalog` changes) so delta publish detects meta drift.
    pub meta_revision: u64,
    /// Monotonic sequence stamped by `model_bridge` on every store/rcu into
    /// `SHARED_ACTIVE_FONT` so compile caches and fast-TTF patch never mix
    /// snapshots across concurrent publishes.
    pub publish_seq: u64,
}

/// Collect `roots` and all transitively referenced component glyphs using `get_glyph`.
pub fn collect_component_closure_with<'a, S, F>(
    roots: &[S],
    include_background: bool,
    mut get_glyph: F,
) -> HashSet<&'a str>
where
    S: AsRef<str>,
    F: FnMut(&str) -> Option<&'a babelfont::Glyph>,
{
    let mut needed: HashSet<&'a str> = HashSet::with_capacity(roots.len());
    let mut pending: Vec<&'a babelfont::Glyph> = Vec::with_capacity(roots.len());
    for root in roots {
        if let Some(glyph) = get_glyph(root.as_ref()) {
            if needed.insert(glyph.name.as_str()) {
                pending.push(glyph);
            }
        }
    }
    while let Some(glyph) = pending.pop() {
        for layer in &glyph.layers {
            if !include_background && layer.is_background {
                continue;
            }
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(comp) = shape {
                    if let Some(dep) = get_glyph(comp.reference.as_str()) {
                        if needed.insert(dep.name.as_str()) {
                            pending.push(dep);
                        }
                    }
                }
            }
        }
    }
    needed
}

impl SharedUnifiedFont {
    /// Split an owned `babelfont::Font` into a `SharedUnifiedFont` with zero
    /// glyph cloning (`std::mem::take` moves every glyph into its own `Arc`).
    pub fn from_font(mut font: babelfont::Font) -> Self {
        let raw_glyphs = std::mem::take(&mut font.glyphs.0);
        let mut glyphs = Vec::with_capacity(raw_glyphs.len());
        let mut glyph_index = HashMap::with_capacity(raw_glyphs.len());
        let mut glyph_universe = Vec::with_capacity(raw_glyphs.len());
        for (i, g) in raw_glyphs.into_iter().enumerate() {
            glyph_index.entry(g.name.clone()).or_insert(i);
            glyph_universe.push(g.name.clone());
            glyphs.push(Arc::new(g));
        }
        Self {
            header: Arc::new(font),
            glyphs,
            glyph_index: Arc::new(glyph_index),
            glyph_universe: Arc::new(glyph_universe),
            revision: 1,
            header_revision: 1,
            meta_revision: 1,
            publish_seq: 0,
        }
    }

    pub fn get_glyph(&self, name: &str) -> Option<&babelfont::Glyph> {
        let idx = *self.glyph_index.get(name)?;
        self.glyphs.get(idx).map(|g| g.as_ref())
    }

    pub fn get_glyph_arc(&self, name: &str) -> Option<&Arc<babelfont::Glyph>> {
        let idx = *self.glyph_index.get(name)?;
        self.glyphs.get(idx)
    }

    /// Collect `roots` and all transitively referenced component glyphs present
    /// in `self.glyphs`.
    pub fn collect_component_closure<'a, S: AsRef<str>>(
        &'a self,
        roots: &[S],
        include_background: bool,
    ) -> HashSet<&'a str> {
        collect_component_closure_with(roots, include_background, |name| self.get_glyph(name))
    }

    /// Materialize a full `babelfont::Font` (cloning glyphs). Only used on
    /// cold full-font export or non-subset paths.
    pub fn materialize_full(&self) -> babelfont::Font {
        let mut font = (*self.header).clone();
        font.glyphs.0 = self.glyphs.iter().map(|g| (**g).clone()).collect();
        font
    }
}

/// Immutable parent of a `FontLayer`.
#[derive(Debug, Clone)]
pub enum FontParent {
    /// Root base font stored in zero-copy `SharedUnifiedFont` form (`Arc<Glyph>` per glyph).
    Base(Arc<SharedUnifiedFont>),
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
    /// Overridden font note (`Some(None)` clears the note).
    pub note: Option<Option<String>>,
    /// Overridden creation date.
    pub date: Option<chrono::DateTime<chrono::Utc>>,
    /// Overridden custom OpenType values.
    pub custom_ot_values: Option<babelfont::CustomOTValues>,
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
            && self.note.is_none()
            && self.date.is_none()
            && self.custom_ot_values.is_none()
    }

    fn merge_from(&mut self, incoming: &FontDelta) {
        for (name, val) in &incoming.glyphs {
            self.glyphs.insert(name.clone(), val.clone());
        }
        if let Some(v) = &incoming.glyph_order {
            self.glyph_order = Some(v.clone());
        }
        if let Some(v) = &incoming.stations {
            self.stations = Some(v.clone());
        }
        if let Some(v) = &incoming.axes {
            self.axes = Some(v.clone());
        }
        if let Some(v) = &incoming.instances {
            self.instances = Some(v.clone());
        }
        if let Some(v) = &incoming.features {
            self.features = Some(v.clone());
        }
        if let Some(v) = &incoming.names {
            self.names = Some(v.clone());
        }
        if let Some(v) = &incoming.first_kern_groups {
            self.first_kern_groups = Some(v.clone());
        }
        if let Some(v) = &incoming.second_kern_groups {
            self.second_kern_groups = Some(v.clone());
        }
        if let Some(v) = &incoming.format_specific {
            self.format_specific = Some(v.clone());
        }
        if let Some(v) = incoming.upm {
            self.upm = Some(v);
        }
        if let Some(v) = incoming.version {
            self.version = Some(v);
        }
        if let Some(v) = &incoming.note {
            self.note = Some(v.clone());
        }
        if let Some(v) = incoming.date {
            self.date = Some(v);
        }
        if let Some(v) = &incoming.custom_ot_values {
            self.custom_ot_values = Some(v.clone());
        }
    }

    fn merge_from_owned(&mut self, incoming: FontDelta) {
        for (name, val) in incoming.glyphs {
            self.glyphs.insert(name, val);
        }
        if incoming.glyph_order.is_some() {
            self.glyph_order = incoming.glyph_order;
        }
        if incoming.stations.is_some() {
            self.stations = incoming.stations;
        }
        if incoming.axes.is_some() {
            self.axes = incoming.axes;
        }
        if incoming.instances.is_some() {
            self.instances = incoming.instances;
        }
        if incoming.features.is_some() {
            self.features = incoming.features;
        }
        if incoming.names.is_some() {
            self.names = incoming.names;
        }
        if incoming.first_kern_groups.is_some() {
            self.first_kern_groups = incoming.first_kern_groups;
        }
        if incoming.second_kern_groups.is_some() {
            self.second_kern_groups = incoming.second_kern_groups;
        }
        if incoming.format_specific.is_some() {
            self.format_specific = incoming.format_specific;
        }
        if incoming.upm.is_some() {
            self.upm = incoming.upm;
        }
        if incoming.version.is_some() {
            self.version = incoming.version;
        }
        if incoming.note.is_some() {
            self.note = incoming.note;
        }
        if incoming.date.is_some() {
            self.date = incoming.date;
        }
        if incoming.custom_ot_values.is_some() {
            self.custom_ot_values = incoming.custom_ot_values;
        }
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
            font_info_dirty: flat.upm.is_some()
                || flat.version.is_some()
                || flat.note.is_some()
                || flat.date.is_some()
                || flat.custom_ot_values.is_some(),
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
        let font = Arc::try_unwrap(base).unwrap_or_else(|arc| (*arc).clone());
        Self::from_font(font)
    }

    /// Create a fresh layer from an owned `babelfont::Font` with zero glyph cloning.
    pub fn from_font(font: Font) -> Self {
        Self::from_shared(Arc::new(SharedUnifiedFont::from_font(font)))
    }

    /// Create a fresh layer backed directly by a zero-copy `Arc<SharedUnifiedFont>`.
    pub fn from_shared(base: Arc<SharedUnifiedFont>) -> Self {
        Self {
            parent: FontParent::Base(base),
            delta: FontDelta::default(),
        }
    }

    /// Collapse any ancestor `FontParent::Layer` nodes that are uniquely owned
    /// (`Arc::strong_count == 1`) into `self.delta`, keeping the overlay chain
    /// bounded after sibling forks are dropped.
    pub fn compact_unique_parents(&mut self) {
        loop {
            let is_unique_layer = matches!(
                &self.parent,
                FontParent::Layer(parent) if Arc::strong_count(parent) == 1
            );
            if !is_unique_layer {
                break;
            }
            let placeholder = FontParent::Base(Arc::clone(self.root_shared()));
            let prev_parent = std::mem::replace(&mut self.parent, placeholder);
            match prev_parent {
                FontParent::Layer(parent_arc) => match Arc::try_unwrap(parent_arc) {
                    Ok(mut parent_layer) => {
                        let child_delta = std::mem::take(&mut self.delta);
                        parent_layer.delta.merge_from_owned(child_delta);
                        self.delta = parent_layer.delta;
                        self.parent = parent_layer.parent;
                    }
                    Err(parent_arc) => {
                        self.parent = FontParent::Layer(parent_arc);
                        break;
                    }
                },
                base => {
                    self.parent = base;
                    break;
                }
            }
        }
    }

    /// Number of frozen `FontParent::Layer` ancestors between `self` and `Base`.
    pub fn parent_chain_depth(&self) -> usize {
        let mut depth = 0;
        let mut cursor = &self.parent;
        while let FontParent::Layer(layer) = cursor {
            depth += 1;
            cursor = &layer.parent;
        }
        depth
    }

    /// O(1) copy-on-write fork: freezes `self` into a shared parent `Arc<FontLayer>`
    /// and returns two independent child layers (one to replace `self` so future
    /// live mutations stay isolated, and one for the new clone).
    pub fn fork_isolated(mut self) -> (Self, Self) {
        self.compact_unique_parents();
        if self.delta.is_empty() {
            let parent = self.parent;
            let live_continuation = Self {
                parent: parent.clone(),
                delta: FontDelta::default(),
            };
            let clone_branch = Self {
                parent,
                delta: FontDelta::default(),
            };
            return (live_continuation, clone_branch);
        }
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

    /// Return the root `Arc<SharedUnifiedFont>` at the bottom of the overlay chain.
    pub fn root_shared(&self) -> &Arc<SharedUnifiedFont> {
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return base,
                FontParent::Layer(layer) => cursor = &layer.parent,
            }
        }
    }

    /// Return the root header `Arc<Font>` (with empty `glyphs`) at the bottom of the chain.
    pub fn root_base(&self) -> &Arc<Font> {
        &self.root_shared().header
    }

    /// Walk the overlay chain from newest (`self`) to oldest (`Base`) to resolve a glyph.
    pub fn get_glyph(&self, name: &str) -> Option<&Glyph> {
        if let Some(entry) = self.delta.glyphs.get(name) {
            return entry.as_deref();
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return base.get_glyph(name),
                FontParent::Layer(layer) => {
                    if let Some(entry) = layer.delta.glyphs.get(name) {
                        return entry.as_deref();
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    /// Walk the overlay chain and return a zero-copy `Arc<Glyph>` clone.
    pub fn get_glyph_arc(&self, name: &str) -> Option<Arc<Glyph>> {
        if let Some(entry) = self.delta.glyphs.get(name) {
            return entry.as_ref().map(Arc::clone);
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return base.get_glyph_arc(name).map(Arc::clone),
                FontParent::Layer(layer) => {
                    if let Some(entry) = layer.delta.glyphs.get(name) {
                        return entry.as_ref().map(Arc::clone);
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

    fn resolve_field<'a, T: ?Sized>(
        &'a self,
        from_delta: impl Fn(&'a FontDelta) -> Option<&'a T>,
        from_base: impl FnOnce(&'a Font) -> &'a T,
    ) -> &'a T {
        if let Some(value) = from_delta(&self.delta) {
            return value;
        }
        let mut cursor = &self.parent;
        loop {
            match cursor {
                FontParent::Base(base) => return from_base(&base.header),
                FontParent::Layer(layer) => {
                    if let Some(value) = from_delta(&layer.delta) {
                        return value;
                    }
                    cursor = &layer.parent;
                }
            }
        }
    }

    pub fn stations(&self) -> &[Master] {
        self.resolve_field(|d| d.stations.as_deref(), |b| &b.masters)
    }

    pub fn stations_mut(&mut self) -> &mut Vec<Master> {
        if self.delta.stations.is_none() {
            let current = self.stations().to_vec();
            self.delta.stations = Some(current);
        }
        self.delta.stations.as_mut().unwrap()
    }

    pub fn axes(&self) -> &[Axis] {
        self.resolve_field(|d| d.axes.as_deref(), |b| &b.axes)
    }

    pub fn axes_mut(&mut self) -> &mut Vec<Axis> {
        if self.delta.axes.is_none() {
            let current = self.axes().to_vec();
            self.delta.axes = Some(current);
        }
        self.delta.axes.as_mut().unwrap()
    }

    pub fn instances(&self) -> &[Instance] {
        self.resolve_field(|d| d.instances.as_deref(), |b| &b.instances)
    }

    pub fn instances_mut(&mut self) -> &mut Vec<Instance> {
        if self.delta.instances.is_none() {
            let current = self.instances().to_vec();
            self.delta.instances = Some(current);
        }
        self.delta.instances.as_mut().unwrap()
    }

    pub fn features(&self) -> &Features {
        self.resolve_field(|d| d.features.as_ref(), |b| &b.features)
    }

    pub fn features_mut(&mut self) -> &mut Features {
        if self.delta.features.is_none() {
            let current = self.features().clone();
            self.delta.features = Some(current);
        }
        self.delta.features.as_mut().unwrap()
    }

    pub fn names(&self) -> &Names {
        self.resolve_field(|d| d.names.as_ref(), |b| &b.names)
    }

    pub fn names_mut(&mut self) -> &mut Names {
        if self.delta.names.is_none() {
            let current = self.names().clone();
            self.delta.names = Some(current);
        }
        self.delta.names.as_mut().unwrap()
    }

    pub fn first_kern_groups(&self) -> &IndexMap<SmolStr, Vec<SmolStr>> {
        self.resolve_field(|d| d.first_kern_groups.as_ref(), |b| &b.first_kern_groups)
    }

    pub fn first_kern_groups_mut(&mut self) -> &mut IndexMap<SmolStr, Vec<SmolStr>> {
        if self.delta.first_kern_groups.is_none() {
            let current = self.first_kern_groups().clone();
            self.delta.first_kern_groups = Some(current);
        }
        self.delta.first_kern_groups.as_mut().unwrap()
    }

    pub fn second_kern_groups(&self) -> &IndexMap<SmolStr, Vec<SmolStr>> {
        self.resolve_field(|d| d.second_kern_groups.as_ref(), |b| &b.second_kern_groups)
    }

    pub fn second_kern_groups_mut(&mut self) -> &mut IndexMap<SmolStr, Vec<SmolStr>> {
        if self.delta.second_kern_groups.is_none() {
            let current = self.second_kern_groups().clone();
            self.delta.second_kern_groups = Some(current);
        }
        self.delta.second_kern_groups.as_mut().unwrap()
    }

    pub fn format_specific(&self) -> &babelfont::FormatSpecific {
        self.resolve_field(|d| d.format_specific.as_ref(), |b| &b.format_specific)
    }

    pub fn format_specific_mut(&mut self) -> &mut babelfont::FormatSpecific {
        if self.delta.format_specific.is_none() {
            let current = self.format_specific().clone();
            self.delta.format_specific = Some(current);
        }
        self.delta.format_specific.as_mut().unwrap()
    }

    pub fn upm(&self) -> u16 {
        *self.resolve_field(|d| d.upm.as_ref(), |b| &b.upm)
    }

    pub fn set_upm(&mut self, upm: u16) {
        self.delta.upm = Some(upm);
    }

    pub fn version(&self) -> (u16, u16) {
        *self.resolve_field(|d| d.version.as_ref(), |b| &b.version)
    }

    pub fn set_version(&mut self, version: (u16, u16)) {
        self.delta.version = Some(version);
    }

    pub fn note(&self) -> Option<&str> {
        self.resolve_field(|d| d.note.as_ref(), |b| &b.note)
            .as_deref()
    }

    pub fn set_note(&mut self, note: Option<String>) {
        self.delta.note = Some(note);
    }

    pub fn date(&self) -> chrono::DateTime<chrono::Utc> {
        *self.resolve_field(|d| d.date.as_ref(), |b| &b.date)
    }

    pub fn set_date(&mut self, date: chrono::DateTime<chrono::Utc>) {
        self.delta.date = Some(date);
    }

    pub fn custom_ot_values(&self) -> &babelfont::CustomOTValues {
        self.resolve_field(|d| d.custom_ot_values.as_ref(), |b| &b.custom_ot_values)
    }

    pub fn custom_ot_values_mut(&mut self) -> &mut babelfont::CustomOTValues {
        if self.delta.custom_ot_values.is_none() {
            let current = self.custom_ot_values().clone();
            self.delta.custom_ot_values = Some(current);
        }
        self.delta.custom_ot_values.as_mut().unwrap()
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
            merged.merge_from(d);
        }
        merged
    }

    fn flatten_delta_with_stop(&self, stop_at: Option<&HashSet<*const FontLayer>>) -> FontDelta {
        let mut chain: Vec<&FontDelta> = Vec::new();
        chain.push(&self.delta);
        let mut cursor = &self.parent;
        while let FontParent::Layer(layer) = cursor {
            if stop_at.is_some_and(|set| set.contains(&Arc::as_ptr(layer))) {
                break;
            }
            chain.push(&layer.delta);
            cursor = &layer.parent;
        }
        Self::merge_delta_chain(chain)
    }

    /// Compute the merged delta accumulated from `self` down to (but not
    /// including) the first frozen ancestor whose `Arc` pointer is in `stop_at`.
    pub fn flatten_delta_until(&self, stop_at: &HashSet<*const FontLayer>) -> FontDelta {
        self.flatten_delta_with_stop(Some(stop_at))
    }

    /// Compute the merged delta accumulated from the root `Base` up to `self`.
    pub fn flatten_delta(&self) -> FontDelta {
        self.flatten_delta_with_stop(None)
    }

    /// Build a `DirtyReport` summarizing what changed in this branch relative to `Base`.
    pub fn dirty_report(&self) -> DirtyReport {
        let flat = self.flatten_delta();
        DirtyReport::from_delta(&flat)
    }

    /// Apply a `FontDelta` onto `self` (used when promoting a speculative clone to live).
    pub fn apply_delta(&mut self, incoming: &FontDelta) {
        let reorders = incoming.glyph_order.is_some()
            || incoming
                .glyphs
                .iter()
                .any(|(name, glyph)| glyph.is_some() && self.get_glyph(name).is_none());
        let before = reorders.then(|| self.glyph_order());
        self.delta.merge_from(incoming);
        if let Some(before) = before {
            self.keep_glyphs_in_order(&before, incoming);
        }
        self.compact_unique_parents();
    }

    /// CT-142: The incoming order knows only the glyphs of the copy it comes from.
    /// Glyphs added or renamed here since then keep their place, and the glyphs
    /// the delta brings back are listed again, so none of them leaves the font.
    fn keep_glyphs_in_order(&mut self, before: &[SmolStr], incoming: &FontDelta) {
        let mut listed: Vec<SmolStr> = self.glyph_order();
        listed.retain(|name| self.get_glyph(name).is_some());
        let known: HashSet<&SmolStr> = listed.iter().collect();

        // Each goes behind the glyph it followed, or, if that one is gone (the
        // copy may list it under a new name), before the next one.
        let mut before_name: HashMap<&SmolStr, Vec<&SmolStr>> = HashMap::new();
        let mut after_name: HashMap<Option<&SmolStr>, Vec<&SmolStr>> = HashMap::new();
        let mut previous = None;
        let mut previous_gone = false;
        let mut waiting: Vec<&SmolStr> = Vec::new();
        for name in before {
            if known.contains(name) {
                before_name.insert(name, std::mem::take(&mut waiting));
                previous = Some(name);
                previous_gone = false;
            } else if self.get_glyph(name).is_none() {
                previous_gone = true;
            } else if previous_gone {
                waiting.push(name);
            } else {
                after_name.entry(previous).or_default().push(name);
            }
        }
        let was_listed: HashSet<&SmolStr> = before.iter().collect();
        let mut returned: Vec<&SmolStr> = incoming
            .glyphs
            .iter()
            .filter(|(name, glyph)| {
                glyph.is_some() && !known.contains(name) && !was_listed.contains(name)
            })
            .map(|(name, _)| name)
            .collect();
        returned.sort();

        let mut order: Vec<SmolStr> = Vec::with_capacity(listed.len());
        order.extend(after_name.remove(&None).into_iter().flatten().cloned());
        for name in &listed {
            order.extend(before_name.remove(name).into_iter().flatten().cloned());
            order.push(name.clone());
            order.extend(after_name.remove(&Some(name)).into_iter().flatten().cloned());
        }
        order.extend(waiting.into_iter().cloned());
        order.extend(returned.into_iter().cloned());
        *self.glyph_order_mut() = order;
    }

    /// Build a zero-copy `SharedUnifiedFont` view over this layer, sharing
    /// `Arc<Glyph>` pointers with the base and any delta layers.
    pub fn to_shared_unified(&self, revision: u64) -> SharedUnifiedFont {
        let base_shared = self.root_shared();
        let flat = self.flatten_delta();
        let header_dirty = flat.stations.is_some()
            || flat.axes.is_some()
            || flat.instances.is_some()
            || flat.features.is_some()
            || flat.names.is_some()
            || flat.first_kern_groups.is_some()
            || flat.second_kern_groups.is_some()
            || flat.format_specific.is_some()
            || flat.upm.is_some()
            || flat.version.is_some()
            || flat.note.is_some()
            || flat.date.is_some()
            || flat.custom_ot_values.is_some();
        let header = if !header_dirty {
            Arc::clone(&base_shared.header)
        } else {
            let b = &base_shared.header;
            Arc::new(Font {
                upm: self.upm(),
                version: self.version(),
                axes: self.axes().to_vec(),
                cross_axis_mappings: b.cross_axis_mappings.clone(),
                instances: self.instances().to_vec(),
                masters: self.stations().to_vec(),
                glyphs: babelfont::GlyphList(Vec::new()),
                note: self.note().map(str::to_string),
                date: self.date(),
                names: self.names().clone(),
                custom_ot_values: self.custom_ot_values().clone(),
                variation_sequences: b.variation_sequences.clone(),
                features: self.features().clone(),
                first_kern_groups: self.first_kern_groups().clone(),
                second_kern_groups: self.second_kern_groups().clone(),
                format_specific: self.format_specific().clone(),
                source: b.source.clone(),
            })
        };

        let order = self.glyph_order();
        let mut glyphs = Vec::with_capacity(order.len());
        let mut glyph_index = HashMap::with_capacity(order.len());
        let mut glyph_universe = Vec::with_capacity(order.len());
        for name in &order {
            if let Some(arc_g) = self.get_glyph_arc(name.as_str()) {
                let idx = glyphs.len();
                glyph_index.entry(arc_g.name.clone()).or_insert(idx);
                glyph_universe.push(arc_g.name.clone());
                glyphs.push(arc_g);
            }
        }
        SharedUnifiedFont {
            header,
            glyphs,
            glyph_index: Arc::new(glyph_index),
            glyph_universe: Arc::new(glyph_universe),
            revision,
            header_revision: revision,
            meta_revision: revision,
            publish_seq: 0,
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
            note: self.note().map(str::to_string),
            date: self.date(),
            names: self.names().clone(),
            custom_ot_values: self.custom_ot_values().clone(),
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
/// Unified zero-copy domain execution trait shared by `FontLayer` (`SessionArena` /
/// `counterpunch-py`) and `RustDoc` (browser WASM `RustDocStore`).
///
/// Any domain query or mutation written against `&FontLayer` / `&mut FontLayer`
/// runs identically on both storage backends through this trait without duplicating
/// domain logic.
pub trait FontDomainStore {
    fn with_font_layer<R>(&mut self, f: impl FnOnce(&FontLayer) -> R) -> Result<R, String>;
    fn with_font_layer_mut<R>(
        &mut self,
        f: impl FnOnce(&mut FontLayer) -> R,
    ) -> Result<(R, Vec<SmolStr>), String>;
}

impl FontDomainStore for FontLayer {
    fn with_font_layer<R>(&mut self, f: impl FnOnce(&FontLayer) -> R) -> Result<R, String> {
        Ok(f(self))
    }

    fn with_font_layer_mut<R>(
        &mut self,
        f: impl FnOnce(&mut FontLayer) -> R,
    ) -> Result<(R, Vec<SmolStr>), String> {
        let before: std::collections::HashSet<SmolStr> =
            self.delta.glyphs.keys().cloned().collect();
        let result = f(self);
        let modified: Vec<SmolStr> = self
            .delta
            .glyphs
            .keys()
            .filter(|k| !before.contains(*k))
            .cloned()
            .collect();
        Ok((result, modified))
    }
}


pub mod interpolation {
// Glyph interpolation module
//
// This module provides functions for interpolating glyphs at specific locations
// in the design space using babelfont's VariationModel-based multi-axis interpolation.
// Optimized with per-request caching for batch operations.

use babelfont::{Layer, Tag};
use fontdrasil::coords::{DesignCoord, DesignLocation, Location, NormalizedSpace, UserCoord};
use fontdrasil::variations::VariationModel;
use serde_json::Value as JsonValue;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Arc;

fn location_has_unknown_axis(font: &babelfont::Font, location: &DesignLocation) -> bool {
    location
        .iter()
        .any(|(tag, _)| !font.axes.iter().any(|axis| axis.tag == *tag))
}

fn strip_unknown_axes_from_location(
    font: &babelfont::Font,
    location: &DesignLocation,
) -> DesignLocation {
    let mut cleaned = location.clone();
    cleaned.retain(|tag, _| font.axes.iter().any(|axis| axis.tag == *tag));
    cleaned
}

pub fn interpolate_glyph_layer(
    font: &babelfont::Font,
    glyph_name: &str,
    target_location: &DesignLocation,
    extrapolate: bool,
) -> Result<Layer, String> {
    let target_dirty = location_has_unknown_axis(font, target_location);
    let masters_dirty = font
        .masters
        .iter()
        .any(|master| location_has_unknown_axis(font, &master.location));
    let glyph_layers_dirty = font.glyphs.get(glyph_name).is_some_and(|glyph| {
        glyph.layers.iter().any(|layer| {
            !layer.is_background
                && !layer.is_feature_variation()
                && (crate::metrics::drawing_offset(layer).abs() > 1e-9
                    || layer
                        .location
                        .as_ref()
                        .is_some_and(|loc| location_has_unknown_axis(font, loc)))
        })
    });

    if !target_dirty && !masters_dirty && !glyph_layers_dirty {
        return font
            .interpolate_glyph_with_extrapolation(glyph_name, target_location, extrapolate)
            .map_err(|e| format!("{:?}", e));
    }

    let Some(glyph) = font.glyphs.get(glyph_name) else {
        return font
            .interpolate_glyph_with_extrapolation(glyph_name, target_location, extrapolate)
            .map_err(|e| format!("{:?}", e));
    };

    // CW-202 / CW-223: Strip non-compile `format_specific` and background layers
    // when cloning into the transient stub, and bake any drawing offset into shapes/anchors.
    let stripped_layers = glyph
        .layers
        .iter()
        .filter(|l| !l.is_background)
        .map(|l| {
            let mut layer = crate::compile::clone_layer_with(
                l,
                Vec::new(),
                l.shapes.clone(),
                crate::compile::clone_compile_relevant_format_specific(&l.format_specific),
            );
            let offset = crate::metrics::drawing_offset(l);
            if offset.abs() > 1e-9 {
                crate::metrics::set_drawing_offset(&mut layer, offset);
                crate::metrics::bake_drawing_offset_on_layer(&mut layer);
            }
            layer
        })
        .collect();
    let stripped_glyph = crate::compile::clone_glyph_with(
        glyph,
        stripped_layers,
        crate::compile::clone_compile_relevant_format_specific(&glyph.format_specific),
    );

    let mut stub = babelfont::Font {
        upm: font.upm,
        axes: font.axes.clone(),
        masters: font.masters.clone(),
        glyphs: babelfont::GlyphList(vec![stripped_glyph]),
        ..babelfont::Font::default()
    };
    #[cfg(feature = "compiler")]
    crate::compile::sanitize_dangling_axis_references(&mut stub);
    let cleaned_target = strip_unknown_axes_from_location(&stub, target_location);
    stub.interpolate_glyph_with_extrapolation(glyph_name, &cleaned_target, extrapolate)
        .map_err(|e| format!("{:?}", e))
}

/// Look up an interpolated glyph layer in `layer_cache`, or interpolate and
/// cache it on a miss. Returns `(Arc<Layer>, was_cache_hit)` so callers reuse
/// cached layers in O(1) without deep-cloning outlines or metadata.
pub fn get_or_interpolate_cached_layer(
    font: &babelfont::Font,
    glyph_name: &str,
    design_location: &DesignLocation,
    extrapolate: bool,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
) -> Result<(Arc<Layer>, bool), String> {
    if let Some(cached) = layer_cache.borrow().get(glyph_name) {
        return Ok((Arc::clone(cached), true));
    }
    let interpolated = Arc::new(interpolate_glyph_layer(
        font,
        glyph_name,
        design_location,
        extrapolate,
    )?);
    layer_cache
        .borrow_mut()
        .insert(glyph_name.to_string(), Arc::clone(&interpolated));
    Ok((interpolated, false))
}

fn normalize_vertical_metric_value(metric_name: &str, metric_value: f64) -> f64 {
    if metric_name == "WinDescent" && metric_value > 0.0 {
        -metric_value
    } else {
        metric_value
    }
}

pub fn parse_userspace_location(
    font: &babelfont::Font,
    location_json: &str,
) -> Result<(HashMap<String, f64>, DesignLocation), String> {
    // Parse location from JSON (user space coordinates)
    let location_map: HashMap<String, f64> = serde_json::from_str(location_json)
        .map_err(|e| format!("Location parse error: {}", e))?;

    // Convert user space to design space using axis mappings. Axes the font
    // does not define are skipped: normalize_location rejects them, and they
    // are stale data (another font, a removed axis, an old URL).
    let mut design_location = DesignLocation::new();
    for (tag_str, user_value) in &location_map {
        let tag = Tag::from_str(tag_str)
            .map_err(|e| format!("Invalid tag '{}': {}", tag_str, e))?;
        let Some(axis) = font.axes.iter().find(|a| a.tag == tag) else {
            continue;
        };
        let design_value = match axis.userspace_to_designspace(UserCoord::new(*user_value)) {
            Ok(design_coord) => design_coord,
            Err(_) => DesignCoord::new(*user_value),
        };
        design_location.insert(tag, design_value);
    }

    Ok((location_map, design_location))
}

fn metric_type_json_key(metric: &babelfont::MetricType) -> &str {
    use babelfont::MetricType;
    match metric {
        MetricType::XHeight => "XHeight",
        MetricType::CapHeight => "CapHeight",
        MetricType::Ascender => "Ascender",
        MetricType::Descender => "Descender",
        MetricType::ItalicAngle => "ItalicAngle",
        MetricType::HheaAscender => "HheaAscender",
        MetricType::HheaDescender => "HheaDescender",
        MetricType::HheaLineGap => "HheaLineGap",
        MetricType::WinAscent => "WinAscent",
        MetricType::WinDescent => "WinDescent",
        MetricType::TypoAscender => "TypoAscender",
        MetricType::TypoDescender => "TypoDescender",
        MetricType::TypoLineGap => "TypoLineGap",
        MetricType::SubscriptXSize => "SubscriptXSize",
        MetricType::SubscriptYSize => "SubscriptYSize",
        MetricType::SubscriptXOffset => "SubscriptXOffset",
        MetricType::SubscriptYOffset => "SubscriptYOffset",
        MetricType::SuperscriptXSize => "SuperscriptXSize",
        MetricType::SuperscriptYSize => "SuperscriptYSize",
        MetricType::SuperscriptXOffset => "SuperscriptXOffset",
        MetricType::SuperscriptYOffset => "SuperscriptYOffset",
        MetricType::StrikeoutSize => "StrikeoutSize",
        MetricType::StrikeoutPosition => "StrikeoutPosition",
        MetricType::UnderlinePosition => "UnderlinePosition",
        MetricType::UnderlineThickness => "UnderlineThickness",
        MetricType::HheaCaretSlopeRise => "HheaCaretSlopeRise",
        MetricType::HheaCaretSlopeRun => "HheaCaretSlopeRun",
        MetricType::HheaCaretOffset => "HheaCaretOffset",
        MetricType::VheaAscender => "VheaAscender",
        MetricType::VheaDescender => "VheaDescender",
        MetricType::VheaLineGap => "VheaLineGap",
        MetricType::VheaCaretSlopeRise => "VheaCaretSlopeRise",
        MetricType::VheaCaretSlopeRun => "VheaCaretSlopeRun",
        MetricType::VheaCaretOffset => "VheaCaretOffset",
        MetricType::Custom(name) => name.as_str(),
    }
}

pub fn interpolate_vertical_metrics(
    font: &babelfont::Font,
    target_location: &DesignLocation,
    extrapolate: bool,
) -> Result<JsonValue, String> {
    let axis_order: Vec<babelfont::Tag> = font.axes.iter().map(|axis| axis.tag).collect();
    let target_normalized = font
        .normalize_location(strip_unknown_axes_from_location(font, target_location))
        .map_err(|e| format!("Failed to normalize target location: {:?}", e))?;

    // Deduplicate normalized master locations (preserving last-master-wins
    // semantics when two masters share the same normalized location) and collect
    // metric values directly from `master.metrics` without JSON round-tripping.
    let mut unique_locations: Vec<Location<NormalizedSpace>> =
        Vec::with_capacity(font.masters.len());
    let mut loc_to_index: HashMap<Location<NormalizedSpace>, usize> =
        HashMap::with_capacity(font.masters.len());
    let mut metric_entries: HashMap<&str, HashMap<usize, f64>> = HashMap::new();

    for master in &font.masters {
        let normalized_location = font
            .normalize_location(strip_unknown_axes_from_location(font, &master.location))
            .map_err(|e| format!("Failed to normalize master location: {:?}", e))?;
        let loc_idx = if let Some(&idx) = loc_to_index.get(&normalized_location) {
            idx
        } else {
            let idx = unique_locations.len();
            unique_locations.push(normalized_location.clone());
            loc_to_index.insert(normalized_location, idx);
            idx
        };

        for (metric_type, &raw_value) in &master.metrics {
            let metric_name = metric_type_json_key(metric_type);
            let normalized_value = normalize_vertical_metric_value(metric_name, raw_value as f64);
            metric_entries
                .entry(metric_name)
                .or_default()
                .insert(loc_idx, normalized_value);
        }
    }

    let mut interpolated_metrics = serde_json::Map::with_capacity(metric_entries.len());

    // Group metrics that share the exact same set of present master locations so
    // we construct and evaluate a single `VariationModel` per unique location set
    // (typically 1 model total instead of 8–12 identical models per slider frame).
    let mut groups: HashMap<Vec<usize>, Vec<(&str, HashMap<usize, f64>)>> = HashMap::new();
    for (metric_name, loc_values) in metric_entries {
        if loc_values.is_empty() {
            continue;
        }
        if loc_values.len() == 1 {
            if let Some(&val) = loc_values.values().next() {
                if val.is_finite() {
                    interpolated_metrics.insert(metric_name.to_string(), JsonValue::from(val));
                }
            }
            continue;
        }
        let mut loc_indices: Vec<usize> = loc_values.keys().copied().collect();
        loc_indices.sort_unstable();
        groups
            .entry(loc_indices)
            .or_default()
            .push((metric_name, loc_values));
    }

    for (loc_indices, group_metrics) in groups {
        let locations_for_group: HashSet<Location<NormalizedSpace>> = loc_indices
            .iter()
            .map(|&idx| unique_locations[idx].clone())
            .collect();
        let model = if extrapolate {
            VariationModel::new_extrapolating(locations_for_group, axis_order.clone())
        } else {
            VariationModel::new(locations_for_group, axis_order.clone())
        };

        let mut values_by_location: HashMap<Location<NormalizedSpace>, Vec<f64>> =
            HashMap::with_capacity(loc_indices.len());
        for &idx in &loc_indices {
            let mut row = Vec::with_capacity(group_metrics.len());
            for (_, loc_values) in &group_metrics {
                row.push(loc_values[&idx]);
            }
            values_by_location.insert(unique_locations[idx].clone(), row);
        }

        let deltas = model
            .deltas(&values_by_location)
            .map_err(|e| format!("Failed computing metric deltas: {:?}", e))?;
        let interpolated = model.interpolate_from_deltas(&target_normalized, &deltas);

        for ((metric_name, _), value) in group_metrics.into_iter().zip(interpolated.into_iter()) {
            if value.is_finite() {
                interpolated_metrics.insert(metric_name.to_string(), JsonValue::from(value));
            }
        }
    }

    Ok(JsonValue::Object(interpolated_metrics))
}

/// Serialize a layer with cached interpolation - for batch operations
/// Uses shared caches for interpolated layers and serialized JSON to avoid redundant work
pub fn serialize_layer_with_components_cached(
    layer: &Layer,
    font: &babelfont::Font,
    location: &DesignLocation,
    extrapolate: bool,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
    json_cache: &RefCell<HashMap<String, JsonValue>>,
) -> Result<JsonValue, String> {
    // Track visited glyphs to prevent infinite recursion in this call
    let mut visited = HashSet::new();
    serialize_layer_recursive_cached(
        layer,
        font,
        location,
        extrapolate,
        &mut visited,
        layer_cache,
        json_cache,
    )
}

/// Recursive helper with caching
fn serialize_layer_recursive_cached(
    layer: &Layer,
    font: &babelfont::Font,
    location: &DesignLocation,
    extrapolate: bool,
    visited: &mut HashSet<String>,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
    json_cache: &RefCell<HashMap<String, JsonValue>>,
) -> Result<JsonValue, String> {
    // First serialize the layer to JSON
    let mut layer_json: JsonValue =
        serde_json::to_value(layer).map_err(|e| format!("Failed to serialize layer: {}", e))?;

    // Get mutable access to shapes array
    if let Some(shapes) = layer_json.get_mut("shapes") {
        if let Some(shapes_array) = shapes.as_array_mut() {
            // Process each shape
            for shape_json in shapes_array.iter_mut() {
                // Check if this is a component (serde(untagged) so no wrapper)
                // Components have "reference" field, paths have "nodes" field
                if let Some(component) = shape_json.as_object_mut() {
                    let cached_or_missing: Option<Result<JsonValue, String>> =
                        match component.get("reference").and_then(|r| r.as_str()) {
                            Some(reference) if visited.contains(reference) => None,
                            Some(reference) => {
                                let cache = json_cache.borrow();
                                if let Some(cached_json) = cache.get(reference) {
                                    Some(Ok(cached_json.clone()))
                                } else {
                                    Some(Err(reference.to_string()))
                                }
                            }
                            None => None,
                        };

                    let reference = match cached_or_missing {
                        Some(Ok(cached_json)) => {
                            component.insert("layerData".to_string(), cached_json);
                            continue;
                        }
                        Some(Err(reference)) => reference,
                        None => continue,
                    };

                    visited.insert(reference.clone());

                    // Get interpolated layer from cache or interpolate
                    let component_layer = match get_or_interpolate_cached_layer(
                        font,
                        &reference,
                        location,
                        extrapolate,
                        layer_cache,
                    ) {
                        Ok((layer, _)) => layer,
                        Err(_) => {
                            visited.remove(&reference);
                            continue;
                        }
                    };

                    // Recursively serialize - returns full layer JSON
                    if let Ok(component_layer_json) = serialize_layer_recursive_cached(
                        &component_layer,
                        font,
                        location,
                        extrapolate,
                        visited,
                        layer_cache,
                        json_cache,
                    ) {
                        // Cache and insert the full layer JSON as layerData
                        visited.remove(&reference);
                        json_cache
                            .borrow_mut()
                            .insert(reference, component_layer_json.clone());
                        component.insert("layerData".to_string(), component_layer_json);
                    } else {
                        visited.remove(&reference);
                    }
                }
            }
        }
    }

    // Return the full layer JSON object (not just shapes)
    // Note: layerData fields added to components are for runtime rendering only
    // and must be stripped before passing font data to compile_babelfont()
    Ok(layer_json)
}

}
