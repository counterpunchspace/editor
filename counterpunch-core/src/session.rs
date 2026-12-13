//! `SessionArena`: handle-based font session manager with O(1) CoW cloning,
//! read-only guards, eager `automatics=True` cascading recomposition, and
//! structured `ChangeOp` emission.

use crate::error::{CoreError, CoreResult};
use crate::handles::{generate_stable_id, ChangeOp, FontHandle, FontOpenOptions};
use crate::kerning::parse_pair_key;
use crate::layer::{DirtyReport, FontLayer};
use crate::metrics::{
    apply_direct_lsb, apply_direct_rsb, drawing_lsb, drawing_rsb, drawing_station_id,
    find_station_drawing, round_metric, to_compile_drawing,
};
use crate::preflight::{
    calculate_outline_compatibility, preflight_delete_glyphs, rename_glyphs_in_layer,
    GlyphDeletePreflight, OutlineCompatibility,
};
use crate::recomposition::{
    collect_component_dependent_glyphs, convert_matching_manual_components_to_automatic,
    find_direct_component_dependents, is_automatic_aligned_drawing,
    preflight_manual_component_conversion, recompose_cascade,
    recompose_for_kerning_group_membership, recompose_for_kerning_pair, set_component_automatic,
    ManualConversionPreflight,
};
use crate::sparse_save::{save_package_sparse_in_place, PackageFormat, SparseSavePlan};
use babelfont::{
    Anchor, Component, Font, Glyph, GlyphCategory, Layer, LayerType, MetricType, Node, NodeType,
    Path, Shape,
};
use fontdrasil::coords::{DesignCoord, DesignLocation};
use smol_str::SmolStr;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path as FsPath;
use std::sync::Arc;

struct FontSlot {
    layer: FontLayer,
    options: FontOpenOptions,
    pending_changes: Vec<ChangeOp>,
    revision: u64,
    #[cfg(feature = "ydoc")]
    cloud_state: Option<crate::ydoc::CloudRoomState>,
}

/// Central handle-based arena owning all open fonts (live and speculative clones).
#[derive(Default)]
pub struct SessionArena {
    fonts: HashMap<FontHandle, FontSlot>,
    next_id: u32,
}

impl SessionArena {
    pub fn new() -> Self {
        Self {
            fonts: HashMap::new(),
            next_id: 1,
        }
    }

    fn alloc_handle(&mut self) -> FontHandle {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        FontHandle(id)
    }

    /// Insert an already-parsed `babelfont::Font` into the arena.
    pub fn open_font(&mut self, font: Font, options: FontOpenOptions) -> FontHandle {
        let handle = self.alloc_handle();
        let slot = FontSlot {
            layer: FontLayer::from_base(Arc::new(font)),
            options,
            pending_changes: Vec::new(),
            revision: 0,
            #[cfg(feature = "ydoc")]
            cloud_state: None,
        };
        self.fonts.insert(handle, slot);
        handle
    }

    /// Parse Babelfont JSON and insert it into the arena.
    pub fn open_json(
        &mut self,
        json_str: &str,
        options: FontOpenOptions,
    ) -> CoreResult<FontHandle> {
        let font: Font = serde_json::from_str(json_str)
            .map_err(|e| CoreError::Serialization(format!("Invalid Babelfont JSON: {e}")))?;
        Ok(self.open_font(font, options))
    }

    /// Open a local font file or package (`.babelfont`, `.glyphs`, `.glyphspackage`,
    /// `.ufo`, `.designspace`, `.vfj`, `.ttf`/`.otf`) into the arena.
    pub fn open_path(
        &mut self,
        path: &FsPath,
        mut options: FontOpenOptions,
    ) -> CoreResult<FontHandle> {
        let font = if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("babelfont"))
        {
            let raw = std::fs::read_to_string(path)
                .map_err(|e| CoreError::Io(format!("Failed to read {}: {e}", path.display())))?;
            serde_json::from_str(&raw)
                .map_err(|e| CoreError::Serialization(format!("Invalid .babelfont JSON: {e}")))?
        } else {
            babelfont::load(path)
                .map_err(|e| CoreError::Io(format!("Failed to load {}: {e:?}", path.display())))?
        };
        if options.source_path.is_none() {
            options.source_path = Some(path.to_path_buf());
        }
        Ok(self.open_font(font, options))
    }

    /// Hydrate a Counterpunch cloud room document set (`font-core` + `glyph:*` +
    /// optional Layout 2 `features`/`catalog:*`/`kerning:*` shards) into the arena
    /// with mandatory `automatics = true` and live `yrs::Doc` sync state.
    #[cfg(feature = "ydoc")]
    pub fn open_cloud_document_set(
        &mut self,
        documents: &[(&str, &[u8])],
        read_only: bool,
    ) -> CoreResult<FontHandle> {
        let (cloud_state, font) = crate::ydoc::CloudRoomState::from_document_set(documents)?;
        let handle = self.alloc_handle();
        let slot = FontSlot {
            layer: FontLayer::from_base(Arc::new(font)),
            options: FontOpenOptions::cloud(read_only),
            pending_changes: Vec::new(),
            revision: 0,
            cloud_state: Some(cloud_state),
        };
        self.fonts.insert(handle, slot);
        Ok(handle)
    }

    /// Return all shard IDs loaded in a cloud font's `yrs` room state.
    #[cfg(feature = "ydoc")]
    pub fn cloud_shard_ids(&self, handle: FontHandle) -> CoreResult<Vec<String>> {
        let slot = self.slot(handle)?;
        let state = slot
            .cloud_state
            .as_ref()
            .ok_or_else(|| CoreError::InvalidArgument("Font was not opened from cloud".into()))?;
        Ok(state.shard_ids())
    }

    /// Return the shard IDs touched by pending local edits (used to pull remote
    /// updates on those shards right before pushing).
    #[cfg(feature = "ydoc")]
    pub fn cloud_dirty_shard_ids(&self, handle: FontHandle) -> CoreResult<Vec<String>> {
        let slot = self.slot(handle)?;
        let state = slot
            .cloud_state
            .as_ref()
            .ok_or_else(|| CoreError::InvalidArgument("Font was not opened from cloud".into()))?;
        let report = slot.layer.dirty_report();
        let mut shards: BTreeSet<String> = BTreeSet::new();
        for gname in &report.modified_glyphs {
            if let Some(sid) = state.shard_id_for_glyph(gname) {
                shards.insert(sid);
            } else {
                shards.insert("font-core".to_string());
            }
        }
        for gname in &report.deleted_glyphs {
            if let Some(sid) = state.shard_id_for_glyph(gname) {
                shards.insert(sid);
            }
            shards.insert("font-core".to_string());
        }
        if report.stations_dirty
            || report.axes_dirty
            || report.instances_dirty
            || report.features_dirty
            || report.names_dirty
            || report.kerning_groups_dirty
            || report.glyph_order_dirty
            || report.format_specific_dirty
            || report.font_info_dirty
        {
            shards.insert("font-core".to_string());
            if let Some(layout) = &state.room_layout {
                if report.features_dirty {
                    shards.insert("features".to_string());
                }
                if report.stations_dirty {
                    for i in 0..layout.kerning_buckets {
                        shards.insert(format!("kerning:{}", layout.kerning_base + i));
                    }
                }
            }
        }
        for sid in state.pending_push_shard_ids() {
            shards.insert(sid);
        }
        Ok(shards.into_iter().collect())
    }

    /// Merge remote binary Yjs v1 updates into a cloud font's live `yrs::Doc`
    /// shards, letting `yrs` CRDT-merge any unpushed local edits with remote
    /// sibling edits at the field/key/anchor/kerning-pair level, re-hydrate
    /// the merged font, and re-settle automatic composites.
    #[cfg(feature = "ydoc")]
    pub fn apply_cloud_remote_updates(
        &mut self,
        handle: FontHandle,
        updates: &[(&str, &[u8])],
    ) -> CoreResult<()> {
        let (dirty, automatics, staged_font) = {
            let slot = self.slot(handle)?;
            if slot.cloud_state.is_none() {
                return Err(CoreError::InvalidArgument(
                    "Font was not opened from cloud".into(),
                ));
            }
            let dirty = slot.layer.dirty_report();
            let staged_font = if !dirty.is_empty() {
                Some(slot.layer.materialize_font(None))
            } else {
                None
            };
            (dirty, slot.options.automatics, staged_font)
        };

        let merged_base = {
            let slot = self.slot_mut_unchecked(handle)?;
            let state = slot.cloud_state.as_mut().unwrap();
            if let Some(font) = &staged_font {
                let dirty_glyphs: Vec<String> = dirty
                    .modified_glyphs
                    .iter()
                    .map(|s| s.to_string())
                    .collect();
                let removed_glyphs: Vec<String> = dirty
                    .deleted_glyphs
                    .iter()
                    .map(|s| s.to_string())
                    .collect();
                let core_dirty = dirty.stations_dirty
                    || dirty.axes_dirty
                    || dirty.instances_dirty
                    || dirty.features_dirty
                    || dirty.names_dirty
                    || dirty.kerning_groups_dirty
                    || dirty.glyph_order_dirty
                    || dirty.format_specific_dirty
                    || dirty.font_info_dirty;
                state.stage_local_edits(font, &dirty_glyphs, &removed_glyphs, core_dirty)?;
            }
            state.apply_remote_updates(updates)?
        };

        let slot = self.slot_mut_unchecked(handle)?;
        slot.layer = FontLayer::from_base(Arc::new(merged_base));
        slot.revision = slot.revision.wrapping_add(1);

        if automatics && !dirty.modified_glyphs.is_empty() {
            let seeds: Vec<SmolStr> = dirty.modified_glyphs.iter().cloned().collect();
            let slot = self.slot_mut_unchecked(handle)?;
            let _ = recompose_cascade(&mut slot.layer, &seeds, None);
        }
        Ok(())
    }

    /// Encode minimal incremental Yjs v1 updates (`encode_diff_v1`) for every
    /// shard modified by pending local edits. Does not clear local dirty state
    /// until `commit_cloud_push()` is called after server confirmation.
    #[cfg(feature = "ydoc")]
    pub fn export_cloud_push_updates(
        &mut self,
        handle: FontHandle,
    ) -> CoreResult<Vec<(String, Vec<u8>)>> {
        let (report, font, has_pending) = {
            let slot = self.slot(handle)?;
            if slot.options.read_only {
                return Err(CoreError::ReadOnly(
                    "Cannot push changes from a read-only cloud font".into(),
                ));
            }
            let Some(state) = slot.cloud_state.as_ref() else {
                return Err(CoreError::InvalidArgument(
                    "Font was not opened from cloud".into(),
                ));
            };
            let report = slot.layer.dirty_report();
            let has_pending = state.has_pending_push();
            if report.is_empty() && !has_pending {
                return Ok(Vec::new());
            }
            let font = slot.layer.materialize_font(None);
            (report, font, has_pending)
        };
        let _ = has_pending;

        let dirty_glyphs: Vec<String> = report
            .modified_glyphs
            .iter()
            .map(|s| s.to_string())
            .collect();
        let removed_glyphs: Vec<String> = report
            .deleted_glyphs
            .iter()
            .map(|s| s.to_string())
            .collect();
        let core_dirty = report.stations_dirty
            || report.axes_dirty
            || report.instances_dirty
            || report.features_dirty
            || report.names_dirty
            || report.kerning_groups_dirty
            || report.glyph_order_dirty
            || report.format_specific_dirty
            || report.font_info_dirty;

        let slot = self.slot_mut_unchecked(handle)?;
        let state = slot.cloud_state.as_mut().unwrap();
        state.encode_push_updates(&font, &dirty_glyphs, &removed_glyphs, core_dirty)
    }

    /// Mark pending local cloud edits as pushed (re-bases the CoW layer so
    /// `dirty_report()` is clean again and clears staged `yrs` push state).
    #[cfg(feature = "ydoc")]
    pub fn commit_cloud_push(&mut self, handle: FontHandle) -> CoreResult<()> {
        let slot = self.slot_mut_unchecked(handle)?;
        let font = slot.layer.materialize_font(None);
        slot.layer = FontLayer::from_base(Arc::new(font));
        slot.pending_changes.clear();
        if let Some(state) = slot.cloud_state.as_mut() {
            state.commit_push();
        }
        Ok(())
    }

    /// Save `handle` to `target_path` (full save) or in-place to its opened `source_path`
    /// (performing a sparse package save for `.ufo` / `.designspace` / `.glyphspackage`
    /// so untouched files preserve their bytes and mtimes).
    pub fn save_font(
        &mut self,
        handle: FontHandle,
        target_path: Option<&FsPath>,
    ) -> CoreResult<Option<SparseSavePlan>> {
        let (dest, is_in_place, dirty, font) = {
            let slot = self.slot(handle)?;
            let is_in_place = target_path.is_none();
            if is_in_place && slot.options.read_only {
                return Err(CoreError::ReadOnly(
                    "Cannot save a read-only font in place".into(),
                ));
            }
            let dest = match target_path {
                Some(p) => p.to_path_buf(),
                None => slot.options.source_path.clone().ok_or_else(|| {
                    CoreError::Io("No target path specified and font has no source_path".into())
                })?,
            };
            let dirty = slot.layer.dirty_report();
            let font = slot.layer.materialize_font(None);
            (dest, is_in_place, dirty, font)
        };

        let plan = if is_in_place && dest.is_dir() && PackageFormat::from_path(&dest).is_some() {
            Some(save_package_sparse_in_place(&font, &dirty, &dest)?)
        } else if dest
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("babelfont"))
        {
            let json = serde_json::to_string_pretty(&font)
                .map_err(|e| CoreError::Serialization(e.to_string()))?;
            std::fs::write(&dest, json)
                .map_err(|e| CoreError::Io(format!("Failed to write {}: {e}", dest.display())))?;
            None
        } else {
            font.save(&dest)
                .map_err(|e| CoreError::Io(format!("Failed to save {}: {e:?}", dest.display())))?;
            None
        };

        if is_in_place {
            if let Ok(slot) = self.slot_mut_unchecked(handle) {
                slot.layer = FontLayer::from_base(Arc::new(font));
            }
        }
        Ok(plan)
    }

    /// O(1) copy-on-write clone (`font.copy()`).
    ///
    /// Isolates both the live font and the clone so future edits to either never
    /// leak into the other. Always editable (`read_only = false`) and silent
    /// (`track_changes = false`).
    pub fn copy_font(
        &mut self,
        handle: FontHandle,
        automatics_override: Option<bool>,
    ) -> CoreResult<FontHandle> {
        let slot = self
            .fonts
            .remove(&handle)
            .ok_or(CoreError::FontNotFound(handle.0))?;
        let automatics = automatics_override.unwrap_or(slot.options.automatics);
        let (live_cont, clone_layer) = slot.layer.fork_isolated();

        self.fonts.insert(
            handle,
            FontSlot {
                layer: live_cont,
                options: slot.options,
                pending_changes: slot.pending_changes,
                revision: slot.revision,
                #[cfg(feature = "ydoc")]
                cloud_state: slot.cloud_state,
            },
        );

        let clone_handle = self.alloc_handle();
        self.fonts.insert(
            clone_handle,
            FontSlot {
                layer: clone_layer,
                options: FontOpenOptions::speculative_clone(automatics),
                pending_changes: Vec::new(),
                revision: 0,
                #[cfg(feature = "ydoc")]
                cloud_state: None,
            },
        );
        Ok(clone_handle)
    }

    /// Promote all changes accumulated in `source_handle` since its lowest common
    /// fork ancestor with `target_handle` onto `target_handle` as one atomic delta.
    pub fn apply_delta(
        &mut self,
        target_handle: FontHandle,
        source_handle: FontHandle,
    ) -> CoreResult<DirtyReport> {
        if target_handle == source_handle {
            return Ok(DirtyReport::default());
        }
        let target_ancestors = self
            .fonts
            .get(&target_handle)
            .ok_or(CoreError::FontNotFound(target_handle.0))?
            .layer
            .ancestor_layer_ptrs();
        let source_delta = self
            .fonts
            .get(&source_handle)
            .ok_or(CoreError::FontNotFound(source_handle.0))?
            .layer
            .flatten_delta_until(&target_ancestors);
        let report = DirtyReport::from_delta(&source_delta);

        let target = self
            .fonts
            .get_mut(&target_handle)
            .ok_or(CoreError::FontNotFound(target_handle.0))?;
        if target.options.read_only {
            return Err(CoreError::ReadOnly(
                "Cannot apply delta to read-only font".to_string(),
            ));
        }
        target.layer.apply_delta(&source_delta);
        target.revision = target.revision.wrapping_add(1);
        if target.options.track_changes {
            for gname in &report.modified_glyphs {
                target.pending_changes.push(ChangeOp::GlyphChanged {
                    glyph_name: gname.clone(),
                    drawing_ids: Vec::new(),
                });
            }
            for gname in &report.deleted_glyphs {
                target.pending_changes.push(ChangeOp::GlyphDeleted {
                    glyph_name: gname.clone(),
                });
            }
            if report.stations_dirty {
                target.pending_changes.push(ChangeOp::StationChanged {
                    station_id: String::new(),
                });
            }
            if report.features_dirty {
                target.pending_changes.push(ChangeOp::FeaturesChanged);
            }
            if report.kerning_groups_dirty {
                target.pending_changes.push(ChangeOp::KerningGroupsChanged);
            }
            if report.font_info_dirty
                || report.names_dirty
                || report.axes_dirty
                || report.instances_dirty
            {
                target.pending_changes.push(ChangeOp::FontInfoChanged);
            }
        }
        Ok(report)
    }

    /// Drop a font handle in O(1).
    pub fn drop_font(&mut self, handle: FontHandle) -> bool {
        self.fonts.remove(&handle).is_some()
    }

    /// Inspect what changed in `handle` relative to its root base.
    pub fn dirty_report(&self, handle: FontHandle) -> CoreResult<DirtyReport> {
        Ok(self.slot(handle)?.layer.dirty_report())
    }

    /// Drain emitted `ChangeOp` records for `handle`.
    pub fn drain_changes(&mut self, handle: FontHandle) -> CoreResult<Vec<ChangeOp>> {
        let slot = self.slot_mut_unchecked(handle)?;
        Ok(std::mem::take(&mut slot.pending_changes))
    }

    /// Monotonic per-handle mutation revision counter (used for cheap cache invalidation).
    pub fn font_revision(&self, handle: FontHandle) -> CoreResult<u64> {
        Ok(self.slot(handle)?.revision)
    }

    /// Read-only access to the underlying `FontLayer`.
    pub fn layer(&self, handle: FontHandle) -> CoreResult<&FontLayer> {
        Ok(&self.slot(handle)?.layer)
    }

    /// Whether `automatics` is enabled on `handle`.
    pub fn automatics_enabled(&self, handle: FontHandle) -> CoreResult<bool> {
        Ok(self.slot(handle)?.options.automatics)
    }

    /// Materialize a full or subsetted `babelfont::Font` snapshot.
    pub fn materialize_font(
        &self,
        handle: FontHandle,
        subset_glyphs: Option<&HashSet<SmolStr>>,
    ) -> CoreResult<Font> {
        Ok(self.slot(handle)?.layer.materialize_font(subset_glyphs))
    }

    /// Serialize `handle` to Babelfont JSON.
    pub fn to_json_string(&self, handle: FontHandle) -> CoreResult<String> {
        let font = self.materialize_font(handle, None)?;
        serde_json::to_string(&font).map_err(|e| CoreError::Serialization(e.to_string()))
    }

    fn slot(&self, handle: FontHandle) -> CoreResult<&FontSlot> {
        self.fonts
            .get(&handle)
            .ok_or(CoreError::FontNotFound(handle.0))
    }

    fn slot_mut_unchecked(&mut self, handle: FontHandle) -> CoreResult<&mut FontSlot> {
        self.fonts
            .get_mut(&handle)
            .ok_or(CoreError::FontNotFound(handle.0))
    }

    fn slot_mut_writable(&mut self, handle: FontHandle, op: &str) -> CoreResult<&mut FontSlot> {
        let slot = self
            .fonts
            .get_mut(&handle)
            .ok_or(CoreError::FontNotFound(handle.0))?;
        if slot.options.read_only {
            return Err(CoreError::ReadOnly(op.to_string()));
        }
        slot.revision = slot.revision.wrapping_add(1);
        Ok(slot)
    }

    fn record_glyph_change(slot: &mut FontSlot, glyph_name: &str, drawing_id: Option<&str>) {
        if !slot.options.track_changes {
            return;
        }
        slot.pending_changes.push(ChangeOp::GlyphChanged {
            glyph_name: SmolStr::new(glyph_name),
            drawing_ids: drawing_id
                .map(|id| vec![id.to_string()])
                .unwrap_or_default(),
        });
    }

    fn run_automatics_for_glyphs(
        slot: &mut FontSlot,
        seeds: &[SmolStr],
        station_filter: Option<&str>,
    ) -> BTreeSet<SmolStr> {
        if !slot.options.automatics {
            return BTreeSet::new();
        }
        let cascaded = recompose_cascade(&mut slot.layer, seeds, station_filter);
        if slot.options.track_changes {
            for g in &cascaded {
                slot.pending_changes.push(ChangeOp::GlyphChanged {
                    glyph_name: g.clone(),
                    drawing_ids: Vec::new(),
                });
            }
        }
        cascaded
    }

    // ── Glyph & Drawing Queries ──────────────────────────────────────────────

    pub fn drawing_lsb(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<f64> {
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        Ok(drawing_lsb(layer, drawing))
    }

    pub fn drawing_rsb(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<f64> {
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        Ok(drawing_rsb(layer, drawing))
    }

    pub fn is_automatic_aligned_drawing(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<bool> {
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        Ok(is_automatic_aligned_drawing(drawing))
    }

    pub fn to_compile_drawing(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<Layer> {
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        Ok(to_compile_drawing(
            glyph,
            drawing,
            is_automatic_aligned_drawing(drawing),
        ))
    }

    pub fn calculate_outline_compatibility(
        &self,
        handle: FontHandle,
        glyph_name: &str,
    ) -> CoreResult<OutlineCompatibility> {
        let glyph = self
            .slot(handle)?
            .layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        Ok(calculate_outline_compatibility(glyph))
    }

    pub fn find_direct_component_dependents(
        &self,
        handle: FontHandle,
        glyph_name: &str,
    ) -> CoreResult<Vec<SmolStr>> {
        Ok(find_direct_component_dependents(
            &self.slot(handle)?.layer,
            glyph_name,
        ))
    }

    pub fn collect_component_dependent_glyphs(
        &self,
        handle: FontHandle,
        seeds: &[SmolStr],
    ) -> CoreResult<BTreeSet<SmolStr>> {
        Ok(collect_component_dependent_glyphs(
            &self.slot(handle)?.layer,
            seeds,
        ))
    }

    pub fn preflight_delete_glyphs(
        &self,
        handle: FontHandle,
        names: &[String],
    ) -> CoreResult<GlyphDeletePreflight> {
        Ok(preflight_delete_glyphs(&self.slot(handle)?.layer, names))
    }

    pub fn preflight_manual_component_conversion(
        &self,
        handle: FontHandle,
    ) -> CoreResult<ManualConversionPreflight> {
        Ok(preflight_manual_component_conversion(
            &self.slot(handle)?.layer,
        ))
    }

    // ── Eager Automatics Mutations (ALL 7 Edit Types) ────────────────────────

    /// 1a. Move a node `(x, y)` on a path -> eager cascade when `automatics=True`.
    pub fn set_node_position(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        node_index: usize,
        x: f64,
        y: f64,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_node_position")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            let shape = drawing
                .shapes
                .get_mut(shape_index)
                .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
            let Shape::Path(path) = shape else {
                return Err(CoreError::InvalidArgument(
                    "Shape at index is not a Path".to_string(),
                ));
            };
            let node = path
                .nodes
                .get_mut(node_index)
                .ok_or_else(|| CoreError::NodeNotFound(node_index.to_string()))?;
            node.x = x;
            node.y = y;
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 1b. Insert a node into a path -> eager cascade when `automatics=True`.
    pub fn insert_node(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        node_index: usize,
        x: f64,
        y: f64,
        nodetype: NodeType,
        smooth: bool,
    ) -> CoreResult<String> {
        let slot = self.slot_mut_writable(handle, "insert_node")?;
        let node_id = generate_stable_id();
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            let shape = drawing
                .shapes
                .get_mut(shape_index)
                .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
            let Shape::Path(path) = shape else {
                return Err(CoreError::InvalidArgument(
                    "Shape at index is not a Path".to_string(),
                ));
            };
            if node_index > path.nodes.len() {
                return Err(CoreError::NodeNotFound(node_index.to_string()));
            }
            path.nodes.insert(
                node_index,
                Node {
                    id: Some(node_id.clone()),
                    x,
                    y,
                    nodetype,
                    smooth,
                    format_specific: Default::default(),
                },
            );
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(node_id)
    }

    /// 1c. Remove a node from a path -> eager cascade when `automatics=True`.
    pub fn remove_node(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        node_index: usize,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_node")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            let shape = drawing
                .shapes
                .get_mut(shape_index)
                .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
            let Shape::Path(path) = shape else {
                return Err(CoreError::InvalidArgument(
                    "Shape at index is not a Path".to_string(),
                ));
            };
            if node_index >= path.nodes.len() {
                return Err(CoreError::NodeNotFound(node_index.to_string()));
            }
            path.nodes.remove(node_index);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 2a. Set drawing advance `width` -> eager cascade when `automatics=True`.
    pub fn set_drawing_width(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        width: f64,
    ) -> CoreResult<()> {
        if !width.is_finite() {
            return Err(CoreError::InvalidArgument("width must be finite".into()));
        }
        let slot = self.slot_mut_writable(handle, "set_drawing_width")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            drawing.width = round_metric(width);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 2b. Set drawing `lsb` -> shifts geometry, updates width, eager cascade when `automatics=True`.
    pub fn set_drawing_lsb(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        target_lsb: f64,
    ) -> CoreResult<()> {
        if !target_lsb.is_finite() {
            return Err(CoreError::InvalidArgument("lsb must be finite".into()));
        }
        let slot = self.slot_mut_writable(handle, "set_drawing_lsb")?;
        let read_layer = slot.layer.clone();
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            apply_direct_lsb(&read_layer, drawing, target_lsb);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 2c. Set drawing `rsb` -> adjusts width, eager cascade when `automatics=True`.
    pub fn set_drawing_rsb(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        target_rsb: f64,
    ) -> CoreResult<()> {
        if !target_rsb.is_finite() {
            return Err(CoreError::InvalidArgument("rsb must be finite".into()));
        }
        let slot = self.slot_mut_writable(handle, "set_drawing_rsb")?;
        let read_layer = slot.layer.clone();
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            apply_direct_rsb(&read_layer, drawing, target_rsb);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 3a. Move or rename an anchor -> eager cascade when `automatics=True`.
    pub fn update_anchor(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        anchor_index: usize,
        x: Option<f64>,
        y: Option<f64>,
        name: Option<String>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "update_anchor")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            let anc = drawing
                .anchors
                .get_mut(anchor_index)
                .ok_or_else(|| CoreError::AnchorNotFound(anchor_index.to_string()))?;
            if let Some(nx) = x {
                anc.x = nx;
            }
            if let Some(ny) = y {
                anc.y = ny;
            }
            if let Some(nn) = name {
                anc.name = nn;
            }
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 3b. Add an anchor -> eager cascade when `automatics=True`.
    pub fn add_anchor(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        x: f64,
        y: f64,
        name: String,
    ) -> CoreResult<String> {
        let slot = self.slot_mut_writable(handle, "add_anchor")?;
        let anc_id = generate_stable_id();
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            drawing.anchors.push(Anchor {
                id: Some(anc_id.clone()),
                x,
                y,
                name,
                format_specific: Default::default(),
            });
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(anc_id)
    }

    /// 3c. Remove an anchor -> eager cascade when `automatics=True`.
    pub fn remove_anchor(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        anchor_index: usize,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_anchor")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            if anchor_index >= drawing.anchors.len() {
                return Err(CoreError::AnchorNotFound(anchor_index.to_string()));
            }
            drawing.anchors.remove(anchor_index);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// Set a glyph's Unicode codepoints list.
    pub fn set_glyph_codepoints(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        codepoints: Vec<u32>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_glyph_codepoints")?;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            glyph.codepoints = codepoints;
        }
        Self::record_glyph_change(slot, glyph_name, None);
        Ok(())
    }

    /// Set or clear FIP001 boolean subtraction (`format_specific["fip001-boolean"] = "subtraction"`)
    /// on a `Path` shape.
    pub fn set_path_is_subtraction(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        is_subtraction: bool,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_path_is_subtraction")?;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            let shape = drawing
                .shapes
                .get_mut(shape_index)
                .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
            let Shape::Path(path) = shape else {
                return Err(CoreError::InvalidArgument(
                    "Shape at index is not a Path".into(),
                ));
            };
            if is_subtraction {
                path.format_specific.insert(
                    "fip001-boolean".to_string(),
                    serde_json::Value::String("subtraction".to_string()),
                );
            } else {
                path.format_specific.remove("fip001-boolean");
            }
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Ok(())
    }

    /// Update decomposed transform fields (`translation`, `scale`, `rotation`, `skew`)
    /// on a `Component` shape.
    #[allow(clippy::too_many_arguments)]
    pub fn set_component_transform(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        translation: Option<(f64, f64)>,
        scale: Option<(f64, f64)>,
        rotation: Option<f64>,
        skew: Option<(f64, f64)>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_component_transform")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            let shape = drawing
                .shapes
                .get_mut(shape_index)
                .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
            let Shape::Component(comp) = shape else {
                return Err(CoreError::InvalidArgument(
                    "Shape at index is not a Component".into(),
                ));
            };
            if let Some((tx, ty)) = translation {
                comp.transform.translation = (tx, ty);
            }
            if let Some((sx, sy)) = scale {
                comp.transform.scale = (sx, sy);
            }
            if let Some(rot) = rotation {
                comp.transform.rotation = rot;
            }
            if let Some((kx, ky)) = skew {
                comp.transform.skew = (kx, ky);
            }
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 4a. Swap a component's referenced glyph -> eager cascade when `automatics=True`.
    pub fn set_component_reference(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        reference: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_component_reference")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            let shape = drawing
                .shapes
                .get_mut(shape_index)
                .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
            let Shape::Component(comp) = shape else {
                return Err(CoreError::InvalidArgument(
                    "Shape at index is not a Component".into(),
                ));
            };
            comp.reference = SmolStr::new(reference);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 4b. Toggle `component.automaticAlignment` -> eager cascade when `automatics=True`.
    pub fn set_component_automatic_alignment(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        automatic: bool,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_component_automatic_alignment")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            let shape = drawing
                .shapes
                .get_mut(shape_index)
                .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
            let Shape::Component(comp) = shape else {
                return Err(CoreError::InvalidArgument(
                    "Shape at index is not a Component".into(),
                ));
            };
            set_component_automatic(comp, automatic);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        if automatic {
            Self::run_automatics_for_glyphs(
                slot,
                &[SmolStr::new(glyph_name)],
                station_id.as_deref(),
            );
        }
        Ok(())
    }

    /// 4c. Add a component to a drawing -> eager cascade when `automatics=True`.
    pub fn add_component(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        reference: &str,
        automatic: bool,
    ) -> CoreResult<String> {
        let slot = self.slot_mut_writable(handle, "add_component")?;
        let comp_id = generate_stable_id();
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            let mut comp = Component {
                id: Some(comp_id.clone()),
                reference: SmolStr::new(reference),
                ..Default::default()
            };
            set_component_automatic(&mut comp, automatic);
            drawing.shapes.push(Shape::Component(comp));
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(comp_id)
    }

    /// 4d. Remove a shape from a drawing -> eager cascade when `automatics=True`.
    pub fn remove_shape(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_shape")?;
        let station_id: Option<String>;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            station_id = drawing_station_id(drawing).map(str::to_string);
            if shape_index >= drawing.shapes.len() {
                return Err(CoreError::ShapeNotFound(shape_index.to_string()));
            }
            drawing.shapes.remove(shape_index);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Self::run_automatics_for_glyphs(slot, &[SmolStr::new(glyph_name)], station_id.as_deref());
        Ok(())
    }

    /// 4e. Convert matching manual composites to automatic.
    pub fn convert_matching_manual_components_to_automatic(
        &mut self,
        handle: FontHandle,
    ) -> CoreResult<ManualConversionPreflight> {
        let slot =
            self.slot_mut_writable(handle, "convert_matching_manual_components_to_automatic")?;
        let result = convert_matching_manual_components_to_automatic(&mut slot.layer);
        if slot.options.track_changes {
            for g in &result.convertible_glyph_names {
                slot.pending_changes.push(ChangeOp::GlyphChanged {
                    glyph_name: SmolStr::new(g),
                    drawing_ids: Vec::new(),
                });
            }
        }
        Ok(result)
    }

    /// 5a. Set or delete an LTR kerning pair (`"A:V"` or `"@kern1_A:@kern2_V"`)
    /// -> eager cascade to automatic ligatures when `automatics=True`.
    pub fn set_kerning_pair(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        pair_key: &str,
        value: Option<i16>,
    ) -> CoreResult<()> {
        let (first, second) = parse_pair_key(pair_key).ok_or_else(|| {
            CoreError::InvalidArgument(format!("Invalid kerning pair key '{pair_key}'"))
        })?;
        let slot = self.slot_mut_writable(handle, "set_kerning_pair")?;
        {
            let station = slot
                .layer
                .stations_mut()
                .iter_mut()
                .find(|s| s.id == station_id)
                .ok_or_else(|| CoreError::StationNotFound(station_id.to_string()))?;
            match value {
                Some(v) => {
                    station.kerning.insert((first.clone(), second.clone()), v);
                }
                None => {
                    station
                        .kerning
                        .shift_remove(&(first.clone(), second.clone()));
                }
            }
        }
        if slot.options.track_changes {
            slot.pending_changes.push(ChangeOp::StationChanged {
                station_id: station_id.to_string(),
            });
        }
        if slot.options.automatics {
            let cascaded =
                recompose_for_kerning_pair(&mut slot.layer, &first, &second, Some(station_id));
            if slot.options.track_changes {
                for g in cascaded {
                    slot.pending_changes.push(ChangeOp::GlyphChanged {
                        glyph_name: g,
                        drawing_ids: Vec::new(),
                    });
                }
            }
        }
        Ok(())
    }

    /// 5b. Replace `first_kern_groups` or `second_kern_groups`
    /// -> eager cascade to automatic ligatures for changed members when `automatics=True`.
    pub fn set_kern_groups(
        &mut self,
        handle: FontHandle,
        is_first: bool,
        groups: indexmap::IndexMap<SmolStr, Vec<SmolStr>>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_kern_groups")?;
        let prev = if is_first {
            slot.layer.first_kern_groups().clone()
        } else {
            slot.layer.second_kern_groups().clone()
        };

        let mut affected: HashSet<SmolStr> = HashSet::new();
        for members in prev.values() {
            for m in members {
                affected.insert(m.clone());
            }
        }
        for members in groups.values() {
            for m in members {
                affected.insert(m.clone());
            }
        }

        if is_first {
            *slot.layer.first_kern_groups_mut() = groups;
        } else {
            *slot.layer.second_kern_groups_mut() = groups;
        }

        if slot.options.track_changes {
            slot.pending_changes.push(ChangeOp::KerningGroupsChanged);
        }
        if slot.options.automatics && !affected.is_empty() {
            let list: Vec<SmolStr> = affected.into_iter().collect();
            let cascaded = recompose_for_kerning_group_membership(&mut slot.layer, &list);
            if slot.options.track_changes {
                for g in cascaded {
                    slot.pending_changes.push(ChangeOp::GlyphChanged {
                        glyph_name: g,
                        drawing_ids: Vec::new(),
                    });
                }
            }
        }
        Ok(())
    }

    // ── Glyph Lifecycle Operations ───────────────────────────────────────────

    pub fn add_glyph(
        &mut self,
        handle: FontHandle,
        name: &str,
        category: GlyphCategory,
        codepoints: Vec<u32>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "add_glyph")?;
        if slot.layer.get_glyph(name).is_some() {
            return Err(CoreError::InvalidArgument(format!(
                "Glyph '{name}' already exists"
            )));
        }
        let layers: Vec<Layer> = slot
            .layer
            .stations()
            .iter()
            .map(|s| Layer {
                id: Some(generate_stable_id()),
                width: 600.0,
                master: LayerType::DefaultForMaster(s.id.clone()),
                ..Default::default()
            })
            .collect();
        let glyph = Glyph {
            name: SmolStr::new(name),
            category,
            codepoints,
            layers,
            exported: true,
            ..Default::default()
        };
        slot.layer.put_glyph(glyph, None);
        Self::record_glyph_change(slot, name, None);
        Ok(())
    }

    pub fn duplicate_glyph(
        &mut self,
        handle: FontHandle,
        source_name: &str,
        new_name: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "duplicate_glyph")?;
        let mut cloned = slot
            .layer
            .get_glyph(source_name)
            .ok_or_else(|| CoreError::GlyphNotFound(source_name.to_string()))?
            .clone();
        cloned.name = SmolStr::new(new_name);
        cloned.codepoints.clear();
        let mut id_map: HashMap<String, String> = HashMap::with_capacity(cloned.layers.len());
        for d in &mut cloned.layers {
            let new_id = generate_stable_id();
            if let Some(old_id) = d.id.take() {
                id_map.insert(old_id, new_id.clone());
            }
            d.id = Some(new_id);
        }
        for d in &mut cloned.layers {
            if let Some(old_bg_id) = d.background_layer_id.as_deref() {
                d.background_layer_id = id_map.get(old_bg_id).cloned();
            }
        }
        slot.layer.put_glyph(cloned, None);
        Self::record_glyph_change(slot, new_name, None);
        Ok(())
    }

    pub fn rename_glyphs(
        &mut self,
        handle: FontHandle,
        renames: &[(String, String)],
    ) -> CoreResult<Vec<(SmolStr, SmolStr)>> {
        let slot = self.slot_mut_writable(handle, "rename_glyphs")?;
        let moved = rename_glyphs_in_layer(&mut slot.layer, renames)?;
        if slot.options.track_changes {
            for (old_name, new_name) in &moved {
                slot.pending_changes.push(ChangeOp::GlyphRenamed {
                    old_name: old_name.clone(),
                    new_name: new_name.clone(),
                });
            }
        }
        Ok(moved)
    }

    pub fn delete_glyphs(&mut self, handle: FontHandle, names: &[String]) -> CoreResult<usize> {
        let slot = self.slot_mut_writable(handle, "delete_glyphs")?;
        let mut count = 0usize;
        for name in names {
            if slot.layer.remove_glyph(name) {
                count += 1;
                if slot.options.track_changes {
                    slot.pending_changes.push(ChangeOp::GlyphDeleted {
                        glyph_name: SmolStr::new(name),
                    });
                }
            }
        }
        Ok(count)
    }

    /// Helper: look up the drawing ID of a glyph at a station.
    pub fn find_station_drawing_id(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        station_id: &str,
    ) -> CoreResult<String> {
        let glyph = self
            .slot(handle)?
            .layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        find_station_drawing(glyph, station_id)
            .and_then(|d| d.id.clone())
            .ok_or_else(|| CoreError::DrawingNotFound(format!("{glyph_name}@{station_id}")))
    }

    /// Add an empty path to a drawing.
    pub fn add_path(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        closed: bool,
    ) -> CoreResult<String> {
        let slot = self.slot_mut_writable(handle, "add_path")?;
        let path_id = generate_stable_id();
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            drawing.shapes.push(Shape::Path(Path {
                id: Some(path_id.clone()),
                nodes: Vec::new(),
                closed,
                format_specific: Default::default(),
            }));
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Ok(path_id)
    }

    /// Find the first glyph carrying Unicode `codepoint`.
    pub fn find_glyph_by_codepoint(
        &self,
        handle: FontHandle,
        codepoint: u32,
    ) -> CoreResult<Option<SmolStr>> {
        let layer = &self.slot(handle)?.layer;
        for name in layer.glyph_order() {
            if let Some(g) = layer.get_glyph(&name) {
                if g.codepoints.contains(&codepoint) {
                    return Ok(Some(name));
                }
            }
        }
        Ok(None)
    }

    /// Add a drawing (station-linked or free-floating) to `glyph_name`.
    pub fn add_drawing(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        width: f64,
        master: LayerType,
        requested_id: Option<String>,
    ) -> CoreResult<String> {
        let slot = self.slot_mut_writable(handle, "add_drawing")?;
        let drawing_id = requested_id.unwrap_or_else(generate_stable_id);
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            glyph.layers.push(Layer {
                id: Some(drawing_id.clone()),
                width: round_metric(width),
                master,
                ..Default::default()
            });
        }
        Self::record_glyph_change(slot, glyph_name, Some(&drawing_id));
        Ok(drawing_id)
    }

    /// Add a background drawing linked to `foreground_drawing_id`.
    pub fn add_background_drawing(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        foreground_drawing_id: &str,
    ) -> CoreResult<String> {
        let slot = self.slot_mut_writable(handle, "add_background_drawing")?;
        let bg_id = generate_stable_id();
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let fg_idx = glyph
                .layers
                .iter()
                .position(|d| d.id.as_deref() == Some(foreground_drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(foreground_drawing_id.to_string()))?;
            let fg_width = glyph.layers[fg_idx].width;
            let fg_master = glyph.layers[fg_idx].master.clone();
            glyph.layers[fg_idx].background_layer_id = Some(bg_id.clone());
            glyph.layers.push(Layer {
                id: Some(bg_id.clone()),
                width: fg_width,
                master: fg_master,
                is_background: true,
                ..Default::default()
            });
        }
        Self::record_glyph_change(slot, glyph_name, Some(&bg_id));
        Ok(bg_id)
    }

    /// Remove a drawing by its ID from `glyph_name`.
    pub fn remove_drawing_by_id(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_drawing_by_id")?;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let before = glyph.layers.len();
            glyph.layers.retain(|d| d.id.as_deref() != Some(drawing_id));
            if glyph.layers.len() == before {
                return Err(CoreError::DrawingNotFound(drawing_id.to_string()));
            }
            for d in &mut glyph.layers {
                if d.background_layer_id.as_deref() == Some(drawing_id) {
                    d.background_layer_id = None;
                }
            }
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Ok(())
    }

    /// Set a free drawing's designspace location map (`{ "wght": 550.0 }`).
    pub fn set_drawing_location(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        location: Vec<(String, f64)>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_drawing_location")?;
        let mut design_loc = DesignLocation::new();
        for (tag_str, val) in location {
            let tag: fontdrasil::types::Tag = tag_str
                .parse()
                .map_err(|_| CoreError::InvalidArgument(format!("Invalid axis tag '{tag_str}'")))?;
            design_loc.insert(tag, DesignCoord::new(val));
        }
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            drawing.location = Some(design_loc);
        }
        Self::record_glyph_change(slot, glyph_name, Some(drawing_id));
        Ok(())
    }

    /// Create a feature-variation (bracket) drawing family on `glyph_name`.
    /// Returns the family ID string.
    pub fn add_feature_variation(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        axis_rules: Vec<serde_json::Value>,
    ) -> CoreResult<String> {
        let slot = self.slot_mut_writable(handle, "add_feature_variation")?;
        let family_id = serde_json::to_string(&axis_rules)
            .map_err(|e| CoreError::Serialization(e.to_string()))?;
        let station_ids: Vec<String> = slot.layer.stations().iter().map(|s| s.id.clone()).collect();
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            for sid in station_ids {
                let width = find_station_drawing(glyph, &sid)
                    .map(|d| d.width)
                    .unwrap_or(600.0);
                let mut fs = babelfont::FormatSpecific::default();
                fs.insert(
                    babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(),
                    serde_json::json!({ "axisRules": axis_rules }),
                );
                glyph.layers.push(Layer {
                    id: Some(generate_stable_id()),
                    width,
                    master: LayerType::AssociatedWithMaster(sid),
                    format_specific: fs,
                    ..Default::default()
                });
            }
        }
        Self::record_glyph_change(slot, glyph_name, None);
        Ok(family_id)
    }

    /// Update `axisRules` on every drawing belonging to feature-variation `family_id`.
    /// Returns the new family ID.
    pub fn set_feature_variation_axis_rules(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        family_id: &str,
        new_axis_rules: Vec<serde_json::Value>,
    ) -> CoreResult<String> {
        let slot = self.slot_mut_writable(handle, "set_feature_variation_axis_rules")?;
        let next_id = serde_json::to_string(&new_axis_rules)
            .map_err(|e| CoreError::Serialization(e.to_string()))?;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            for d in &mut glyph.layers {
                let matches = d
                    .feature_variation_rules()
                    .and_then(|r| serde_json::to_string(r).ok())
                    .as_deref()
                    == Some(family_id);
                if matches {
                    d.format_specific.insert(
                        babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(),
                        serde_json::json!({ "axisRules": new_axis_rules }),
                    );
                }
            }
        }
        Self::record_glyph_change(slot, glyph_name, None);
        Ok(next_id)
    }

    /// Remove all drawings belonging to feature-variation `family_id`.
    pub fn remove_feature_variation(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        family_id: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_feature_variation")?;
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            glyph.layers.retain(|d| {
                d.feature_variation_rules()
                    .and_then(|r| serde_json::to_string(r).ok())
                    .as_deref()
                    != Some(family_id)
            });
        }
        Self::record_glyph_change(slot, glyph_name, None);
        Ok(())
    }

    /// Set a station metric value (e.g. `"XHeight"`, `"Ascender"`).
    pub fn set_station_metric(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        metric_name: &str,
        value: i32,
    ) -> CoreResult<()> {
        let metric_type: MetricType = serde_json::from_value(serde_json::json!(metric_name))
            .map_err(|_| CoreError::InvalidArgument(format!("Unknown metric '{metric_name}'")))?;
        let slot = self.slot_mut_writable(handle, "set_station_metric")?;
        let station = slot
            .layer
            .stations_mut()
            .iter_mut()
            .find(|s| s.id == station_id)
            .ok_or_else(|| CoreError::StationNotFound(station_id.to_string()))?;
        station.metrics.insert(metric_type, value);
        if slot.options.track_changes {
            slot.pending_changes.push(ChangeOp::StationChanged {
                station_id: station_id.to_string(),
            });
        }
        Ok(())
    }

    /// Set or delete an RTL kerning pair on `station_id`.
    pub fn set_kerning_rtl_pair(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        pair_key: &str,
        value: Option<i16>,
    ) -> CoreResult<()> {
        let (first, second) = parse_pair_key(pair_key).ok_or_else(|| {
            CoreError::InvalidArgument(format!("Invalid RTL kerning pair '{pair_key}'"))
        })?;
        let slot = self.slot_mut_writable(handle, "set_kerning_rtl_pair")?;
        let station = slot
            .layer
            .stations_mut()
            .iter_mut()
            .find(|s| s.id == station_id)
            .ok_or_else(|| CoreError::StationNotFound(station_id.to_string()))?;
        match value {
            Some(v) => {
                station.kerning_rtl.insert((first, second), v);
            }
            None => {
                station.kerning_rtl.shift_remove(&(first, second));
            }
        }
        if slot.options.track_changes {
            slot.pending_changes.push(ChangeOp::StationChanged {
                station_id: station_id.to_string(),
            });
        }
        Ok(())
    }

    /// Set a localized font name entry (e.g. field `"family_name"`, lang `"dflt"`).
    pub fn set_font_name(
        &mut self,
        handle: FontHandle,
        field: &str,
        lang: &str,
        value: String,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_font_name")?;
        let names = slot.layer.names_mut();
        let dict = match field {
            "family_name" => &mut names.family_name,
            "designer" => &mut names.designer,
            "manufacturer" => &mut names.manufacturer,
            "copyright" => &mut names.copyright,
            "description" => &mut names.description,
            "version" => &mut names.version,
            "trademark" => &mut names.trademark,
            "license" => &mut names.license,
            "style_name" | "typographic_subfamily" => &mut names.typographic_subfamily,
            _ => {
                return Err(CoreError::InvalidArgument(format!(
                    "Unknown font name field '{field}'"
                )))
            }
        };
        if lang == "dflt" {
            dict.set_default(value);
        } else {
            dict.0.insert(lang.to_string(), value);
        }
        if slot.options.track_changes {
            slot.pending_changes.push(ChangeOp::FontInfoChanged);
        }
        Ok(())
    }

    /// Read a plugin setting stored under `format_specific["com.counterpunch.plugin-settings"][plugin_id][setting_id]`.
    pub fn get_plugin_setting(
        &self,
        handle: FontHandle,
        plugin_id: &str,
        setting_id: &str,
    ) -> CoreResult<Option<serde_json::Value>> {
        let fs = self.slot(handle)?.layer.format_specific();
        Ok(fs
            .get("com.counterpunch.plugin-settings")
            .and_then(|v| v.get(plugin_id))
            .and_then(|v| v.get(setting_id))
            .cloned())
    }

    /// Write a plugin setting under `format_specific["com.counterpunch.plugin-settings"][plugin_id][setting_id]`.
    pub fn set_plugin_setting(
        &mut self,
        handle: FontHandle,
        plugin_id: &str,
        setting_id: &str,
        value: serde_json::Value,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_plugin_setting")?;
        let fs = slot.layer.format_specific_mut();
        let root = fs
            .entry("com.counterpunch.plugin-settings".to_string())
            .or_insert_with(|| serde_json::json!({}));
        if !root.is_object() {
            *root = serde_json::json!({});
        }
        let plugin_map = root
            .as_object_mut()
            .unwrap()
            .entry(plugin_id.to_string())
            .or_insert_with(|| serde_json::json!({}));
        if !plugin_map.is_object() {
            *plugin_map = serde_json::json!({});
        }
        plugin_map
            .as_object_mut()
            .unwrap()
            .insert(setting_id.to_string(), value);
        if slot.options.track_changes {
            slot.pending_changes.push(ChangeOp::FontInfoChanged);
        }
        Ok(())
    }

    /// Upsert a glyph from remote Y.Doc sync or sparse hydration without emitting
    /// local `ChangeOp` records (does not trigger undo or outbound collab ops).
    pub fn upsert_glyph_from_remote(
        &mut self,
        handle: FontHandle,
        glyph: babelfont::Glyph,
    ) -> CoreResult<()> {
        let slot = self
            .fonts
            .get_mut(&handle)
            .ok_or(CoreError::FontNotFound(handle.0))?;
        slot.layer.put_glyph(glyph, None);
        slot.revision = slot.revision.wrapping_add(1);
        Ok(())
    }

    /// Remove a glyph due to remote Y.Doc sync without emitting local `ChangeOp`s.
    pub fn remove_glyph_from_remote(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
    ) -> CoreResult<bool> {
        let slot = self
            .fonts
            .get_mut(&handle)
            .ok_or(CoreError::FontNotFound(handle.0))?;
        let removed = slot.layer.remove_glyph(glyph_name);
        if removed {
            slot.revision = slot.revision.wrapping_add(1);
        }
        Ok(removed)
    }
}

#[cfg(all(test, feature = "ydoc"))]
mod cloud_pull_merge_tests {
    use super::*;
    use yrs::{Any, ArrayPrelim, Doc, Map as YMapTrait, ReadTxn, Transact, WriteTxn};

    #[test]
    fn cw33_pull_while_dirty_preserves_remote_sibling_edit_and_push() {
        // 1. Seed a minimal cloud room with one station ("m1") and glyph "A" (width 600, no anchors).
        let core_doc = Doc::new();
        {
            let mut txn = core_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            font_map.insert(&mut txn, "upm", Any::Number(1000.0));
            font_map.insert(
                &mut txn,
                "version",
                ArrayPrelim::from([Any::Number(1.0), Any::Number(0.0)]),
            );
            font_map.insert(&mut txn, "axes", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "instances", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "masters", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
        }
        let empty_core = core_doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());

        let mut seed_arena = SessionArena::new();
        let seed_h = seed_arena
            .open_cloud_document_set(&[("font-core", &empty_core)], false)
            .unwrap();
        {
            let slot = seed_arena.slot_mut_unchecked(seed_h).unwrap();
            let mut master = babelfont::Master::new("Regular", "m1", Default::default());
            master.id = "m1".to_string();
            slot.layer.stations_mut().push(master);

            let mut glyph = babelfont::Glyph::new("A");
            let mut layer = babelfont::Layer::new(600.0);
            layer.id = Some("l1".to_string());
            layer.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
            glyph.layers.push(layer);
            slot.layer.put_glyph(glyph, None);
        }
        let seed_updates = seed_arena.export_cloud_push_updates(seed_h).unwrap();
        let mut initial_docs: Vec<(&str, &[u8])> = vec![("font-core", &empty_core)];
        for (sid, bytes) in &seed_updates {
            initial_docs.push((sid.as_str(), bytes.as_slice()));
        }

        // 2. Open two independent cloud sessions (local and peer) from the same initial room state.
        let mut local = SessionArena::new();
        let local_h = local
            .open_cloud_document_set(&initial_docs, false)
            .unwrap();

        let mut peer = SessionArena::new();
        let peer_h = peer
            .open_cloud_document_set(&initial_docs, false)
            .unwrap();

        // 3. Local edits width on glyph "A" (600 -> 750), leaving local dirty.
        local.set_drawing_width(local_h, "A", "l1", 750.0).unwrap();

        // 4. Remote peer adds anchor "top" at (300, 700) on glyph "A" and pushes.
        peer.add_anchor(peer_h, "A", "l1", 300.0, 700.0, "top".to_string())
            .unwrap();
        let remote_updates = peer.export_cloud_push_updates(peer_h).unwrap();
        peer.commit_cloud_push(peer_h).unwrap();
        assert!(!remote_updates.is_empty());

        // 5. Local pulls remote updates while dirty.
        let remote_refs: Vec<(&str, &[u8])> = remote_updates
            .iter()
            .map(|(sid, bytes)| (sid.as_str(), bytes.as_slice()))
            .collect();
        local
            .apply_cloud_remote_updates(local_h, &remote_refs)
            .unwrap();

        // Both local width (750) and remote anchor ("top" @ 300, 700) must survive locally.
        {
            let local_a = local.slot(local_h).unwrap().layer.get_glyph("A").unwrap();
            let l = &local_a.layers[0];
            assert_eq!(l.width, 750.0, "local width edit must survive pull");
            assert_eq!(
                l.anchors.len(),
                1,
                "remote anchor must survive pull while dirty"
            );
            assert_eq!(l.anchors[0].name, "top");
            assert_eq!((l.anchors[0].x, l.anchors[0].y), (300.0, 700.0));
        }

        // 6. Local pushes its staged edits; applying them to peer must preserve peer's remote anchor.
        let local_push = local.export_cloud_push_updates(local_h).unwrap();
        assert!(
            !local_push.is_empty(),
            "staged local edits must still be emitted on subsequent push"
        );
        let local_push_refs: Vec<(&str, &[u8])> = local_push
            .iter()
            .map(|(sid, bytes)| (sid.as_str(), bytes.as_slice()))
            .collect();
        peer.apply_cloud_remote_updates(peer_h, &local_push_refs)
            .unwrap();

        let peer_a = peer.slot(peer_h).unwrap().layer.get_glyph("A").unwrap();
        let pl = &peer_a.layers[0];
        assert_eq!(pl.width, 750.0, "peer must receive local width edit");
        assert_eq!(
            pl.anchors.len(),
            1,
            "local push must NOT delete peer's remote anchor"
        );
        assert_eq!(pl.anchors[0].name, "top");
        assert_eq!((pl.anchors[0].x, pl.anchors[0].y), (300.0, 700.0));
    }
}
