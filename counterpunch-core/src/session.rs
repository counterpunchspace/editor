//! `SessionArena`: handle-based font session manager with O(1) CoW cloning,
//! read-only guards, and eager `automatics=True` cascading recomposition.

use crate::error::{CoreError, CoreResult};
use crate::handles::{generate_stable_id, FontHandle, FontOpenOptions};
use crate::kerning::parse_pair_key;
use crate::kerning_groups::{
    apply_automatic_kerning_groups, apply_kerning_pair_cleanup,
    assign_automatic_composite_kerning_groups, font_manages_kerning_groups,
    merge_kerning_groups, plan_automatic_kerning_groups, plan_kerning_pair_cleanup,
    propagate_base_group_changes_to_composites, rename_kerning_group,
    set_font_manages_kerning_groups, GlyphKerningSide, KerningGroupAutoMode,
    KerningGroupMergeResult, KerningGroupPlan, KerningGroupRenameResult, KerningPairCleanupPlan,
    SkillKerningGroupHint,
};
use crate::layer::{DirtyReport, FontLayer};
use crate::metrics::{
    apply_direct_rsb, drawing_lsb, drawing_rsb, drawing_station_id,
    find_station_drawing, round_metric,
};
use crate::preflight::{
    preflight_delete_glyphs, rename_glyphs_in_layer, GlyphDeletePreflight, OutlineCompatibility,
};
use crate::recomposition::{
    build_dependency_maps, collect_component_dependent_glyphs,
    convert_matching_manual_components_to_automatic, find_direct_component_dependents,
    is_automatic_aligned_drawing, preflight_manual_component_conversion, recompose_cascade,
    recompose_cascade_with_options, recompose_for_kerning_group_membership,
    recompose_for_kerning_pair, set_component_automatic, ManualConversionPreflight,
    RecomposeOptions,
};
use crate::sparse_save::{save_package_sparse_in_place, PackageFormat, SparseSavePlan};
use babelfont::{
    Anchor, Component, Font, Glyph, GlyphCategory, Guide, Layer, LayerType, MetricType, Node,
    NodeType, Path, Position, Shape,
};
use fontdrasil::coords::{DesignCoord, DesignLocation};
use smol_str::SmolStr;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path as FsPath;
use std::sync::Arc;

struct FontSlot {
    layer: FontLayer,
    options: FontOpenOptions,
    revision: u64,
    #[cfg(feature = "ydoc")]
    cloud_state: Option<crate::ydoc::CloudRoomState>,
    /// Renames made in this font and in those it was forked from, each with an
    /// id of its own, so `apply_delta` can bring over the ones a font lacks.
    #[cfg(feature = "ydoc")]
    renames: Vec<(u64, Vec<(SmolStr, SmolStr)>)>,
}

#[cfg(feature = "ydoc")]
impl FontSlot {
    fn note_renames(&mut self, renamed: &[(SmolStr, SmolStr)]) {
        static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        if renamed.is_empty() {
            return;
        }
        if let Some(state) = self.cloud_state.as_mut() {
            state.rename_glyph_shards(renamed);
        }
        let id = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.renames.push((id, renamed.to_vec()));
    }
}

/// CW-21: Canonical in-place import normalization on a typed `babelfont::Font`
/// (ensures every drawing has a non-empty `id` and links `FreeFloating`
/// non-background drawings whose `id` matches a known station ID).
fn normalize_imported_drawings_font(font: &mut Font) {
    let known_station_ids: HashSet<String> =
        font.masters.iter().map(|m| m.id.clone()).collect();
    for glyph in font.glyphs.iter_mut() {
        for layer in &mut glyph.layers {
            if layer.id.as_deref().map(str::is_empty).unwrap_or(true) {
                layer.id = Some(generate_stable_id());
            }
            if matches!(layer.master, LayerType::FreeFloating) && !layer.is_background {
                if let Some(id) = layer.id.as_deref() {
                    if known_station_ids.contains(id) {
                        layer.master = LayerType::DefaultForMaster(id.to_string());
                    }
                }
            }
        }
    }
}

/// Whether writing the font back to the file it was opened from keeps what is
/// in there. Compiled fonts, FontForge and FontLab files hold more than the
/// model does.
fn can_save_in_place(source: &FsPath) -> bool {
    let extension = source.extension().unwrap_or_default().to_ascii_lowercase();
    PackageFormat::from_path(source).is_some() || extension == "babelfont" || extension == "glyphs"
}

#[cfg(feature = "ydoc")]
fn dirty_report_cloud_inputs(report: &DirtyReport) -> (Vec<String>, Vec<String>, bool) {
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
    (dirty_glyphs, removed_glyphs, core_dirty)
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
            revision: 0,
            #[cfg(feature = "ydoc")]
            cloud_state: None,
            #[cfg(feature = "ydoc")]
            renames: Vec::new(),
        };
        self.fonts.insert(handle, slot);
        handle
    }

    /// Create a fresh blank font matching the GUI File -> New template.
    pub fn create_new_font(
        &mut self,
        family_name: Option<&str>,
        upm: u16,
        options: FontOpenOptions,
    ) -> FontHandle {
        let font = crate::model_ops::create_blank_font(family_name, upm);
        self.open_font(font, options)
    }

    /// Parse Babelfont JSON and insert it into the arena.
    ///
    /// CW-21: Single-pass `serde_json::from_str::<Font>` + in-place drawing
    /// normalization (matching `open_path`), falling back to the legacy
    /// `serde_json::Value` normalizer only when raw JSON uses untagged legacy
    /// `master` representations.
    pub fn open_json(
        &mut self,
        json_str: &str,
        options: FontOpenOptions,
    ) -> CoreResult<FontHandle> {
        let mut font: Font = match serde_json::from_str(json_str) {
            Ok(f) => f,
            Err(direct_err) => {
                let mut val: serde_json::Value = serde_json::from_str(json_str).map_err(|_| {
                    CoreError::Serialization(format!("Invalid Babelfont JSON: {direct_err}"))
                })?;
                crate::preflight::normalize_imported_drawings_json(&mut val);
                serde_json::from_value(val)
                    .map_err(|e| CoreError::Serialization(format!("Invalid Babelfont JSON: {e}")))?
            }
        };
        normalize_imported_drawings_font(&mut font);
        Ok(self.open_font(font, options))
    }

    /// Open a local font file or package (`.babelfont`, `.glyphs`, `.glyphspackage`,
    /// `.ufo`, `.designspace`, `.vfj`, `.ttf`/`.otf`) into the arena.
    pub fn open_path(
        &mut self,
        path: &FsPath,
        mut options: FontOpenOptions,
    ) -> CoreResult<FontHandle> {
        let mut font = if path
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
        normalize_imported_drawings_font(&mut font);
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
            revision: 0,
            cloud_state: Some(cloud_state),
            renames: Vec::new(),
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

    /// Serialize `handle` into a canonical Room Layout 2 sharded document set
    /// ready for cloud seeding (`PUT /room/:id/pack`). When `attach` is true,
    /// the freshly built `CloudRoomState` is also attached to `handle` so
    /// subsequent `pull()` / `push()` calls operate on the seeded room.
    #[cfg(feature = "ydoc")]
    pub fn export_cloud_seed_document_set(
        &mut self,
        handle: FontHandle,
        attach: bool,
    ) -> CoreResult<Vec<(String, Vec<u8>)>> {
        let font = self.materialize_font(handle, None)?;
        let existing_ids: Option<HashMap<String, String>> = self
            .slot(handle)?
            .cloud_state
            .as_ref()
            .map(|s| s.glyph_name_to_shard.clone());
        let (cloud_state, shards) =
            crate::ydoc::CloudRoomState::seed_from_font(&font, existing_ids.as_ref())?;
        if attach {
            let slot = self.slot_mut_unchecked(handle)?;
            slot.cloud_state = Some(cloud_state);
        }
        Ok(shards)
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
        let mut added_unmapped_glyph = false;
        for gname in &report.modified_glyphs {
            if let Some(sid) = state.shard_id_for_glyph(gname) {
                // CT-66: Include active Layout 2 catalog shard for modified glyphs.
                if let (Some(layout), Some(gid)) =
                    (&state.room_layout, sid.strip_prefix("glyph:"))
                {
                    shards.insert(layout.catalog_doc_id(gid));
                }
                shards.insert(sid);
            } else {
                added_unmapped_glyph = true;
                shards.insert("font-core".to_string());
            }
        }
        for gname in &report.deleted_glyphs {
            if let Some(sid) = state.shard_id_for_glyph(gname) {
                // CT-66: Include active Layout 2 catalog shard for deleted glyphs.
                if let (Some(layout), Some(gid)) =
                    (&state.room_layout, sid.strip_prefix("glyph:"))
                {
                    shards.insert(layout.catalog_doc_id(gid));
                }
                shards.insert(sid);
            }
            shards.insert("font-core".to_string());
        }
        if let Some(layout) = &state.room_layout {
            if added_unmapped_glyph || report.glyph_order_dirty {
                for i in 0..layout.catalog_buckets {
                    shards.insert(format!("catalog:{}", layout.catalog_base + i));
                }
            }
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
        // CT-39: Their component and metrics key references live in `font-deps`.
        if (!report.modified_glyphs.is_empty() || !report.deleted_glyphs.is_empty())
            && state.docs.contains_key("font-deps")
        {
            shards.insert("font-deps".to_string());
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
                let (dirty_glyphs, removed_glyphs, core_dirty) = dirty_report_cloud_inputs(&dirty);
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
        let updates = self.export_cloud_push_updates_with_meta(handle)?;
        Ok(updates
            .into_iter()
            .map(|u| (u.shard_id, u.update_bytes))
            .collect())
    }

    /// CT-6: Like `export_cloud_push_updates`, returning per-glyph-shard
    /// layer/root mutation metadata alongside each Yjs v1 diff.
    #[cfg(feature = "ydoc")]
    pub fn export_cloud_push_updates_with_meta(
        &mut self,
        handle: FontHandle,
    ) -> CoreResult<Vec<crate::ydoc::CloudPushShardUpdate>> {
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

        let (dirty_glyphs, removed_glyphs, core_dirty) = dirty_report_cloud_inputs(&report);

        let slot = self.slot_mut_unchecked(handle)?;
        let state = slot.cloud_state.as_mut().unwrap();
        state.encode_push_updates_with_meta(&font, &dirty_glyphs, &removed_glyphs, core_dirty)
    }

    /// Mark pending local cloud edits as pushed (re-bases the CoW layer so
    /// `dirty_report()` is clean again and clears staged `yrs` push state).
    #[cfg(feature = "ydoc")]
    pub fn commit_cloud_push(&mut self, handle: FontHandle) -> CoreResult<()> {
        let slot = self.slot_mut_unchecked(handle)?;
        let font = slot.layer.materialize_font(None);
        slot.layer = FontLayer::from_base(Arc::new(font));
        if let Some(state) = slot.cloud_state.as_mut() {
            state.commit_push();
        }
        Ok(())
    }

    /// CT-159: Mark a single cloud shard as durably pushed without rebasing the
    /// CoW layer yet (call `commit_cloud_push` after all shards succeed).
    #[cfg(feature = "ydoc")]
    pub fn commit_cloud_push_shard(
        &mut self,
        handle: FontHandle,
        shard_id: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_unchecked(handle)?;
        if let Some(state) = slot.cloud_state.as_mut() {
            state.commit_push_shard(shard_id);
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
        let (dest, base, dirty, font) = {
            let slot = self.slot(handle)?;
            let source = slot.options.source_path.as_deref();
            let dest = match target_path {
                Some(path) => path.to_path_buf(),
                None if slot.options.read_only => {
                    return Err(CoreError::ReadOnly(
                        "Cannot save a read-only font in place".into(),
                    ));
                }
                None => {
                    let source = source.ok_or_else(|| {
                        CoreError::Io("No target path specified and font has no source_path".into())
                    })?;
                    if !can_save_in_place(source) {
                        return Err(CoreError::InvalidArgument(format!(
                            "Saving {} in place would lose data that Counterpunch doesn’t keep, \
                             such as hinting. Pass a path to save to.",
                            source.display()
                        )));
                    }
                    source.to_path_buf()
                }
            };
            let is_in_place = target_path.is_none()
                || source.is_some_and(|source| {
                    matches!((source.canonicalize(), dest.canonicalize()), (Ok(a), Ok(b)) if a == b)
                });
            let dirty = slot.layer.dirty_report();
            let mut font = slot.layer.materialize_font(None);
            crate::metrics::bake_drawing_offsets_in_font(&mut font);
            let base = is_in_place.then(|| {
                let mut base = slot.layer.root_shared().materialize_full();
                crate::metrics::bake_drawing_offsets_in_font(&mut base);
                base
            });
            (dest, base, dirty, font)
        };
        let is_in_place = base.is_some();

        let plan = match (PackageFormat::from_path(&dest), &base) {
            (Some(_), Some(base)) => Some(save_package_sparse_in_place(
                &font, base, &dirty, &dest,
            )?),
            _ => {
                font.save(&dest)
                    .map_err(|e| CoreError::Io(format!("Failed to save {}: {e}", dest.display())))?;
                None
            }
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
    /// leak into the other. Always editable (`read_only = false`).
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
        #[cfg(feature = "ydoc")]
        let renames = slot.renames.clone();

        self.fonts.insert(
            handle,
            FontSlot {
                layer: live_cont,
                options: slot.options,
                revision: slot.revision,
                #[cfg(feature = "ydoc")]
                cloud_state: slot.cloud_state,
                #[cfg(feature = "ydoc")]
                renames: slot.renames,
            },
        );

        let clone_handle = self.alloc_handle();
        self.fonts.insert(
            clone_handle,
            FontSlot {
                layer: clone_layer,
                options: FontOpenOptions::speculative_clone(automatics),
                revision: 0,
                #[cfg(feature = "ydoc")]
                cloud_state: None,
                #[cfg(feature = "ydoc")]
                renames,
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
        #[cfg(feature = "ydoc")]
        let source_renames = self.slot(source_handle)?.renames.clone();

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
        // CT-39: Glyphs renamed in the fork keep their ids here, too.
        #[cfg(feature = "ydoc")]
        for (id, renamed) in source_renames {
            if target.renames.iter().any(|(known, _)| *known == id) {
                continue;
            }
            if let Some(state) = target.cloud_state.as_mut() {
                state.rename_glyph_shards(&renamed);
            }
            target.renames.push((id, renamed));
        }
        target.revision = target.revision.wrapping_add(1);
        Ok(report)
    }

    /// Drop a font handle and compact any uniquely-owned ancestor layers on
    /// surviving handles so dropped forks never leave unbounded parent chains.
    pub fn drop_font(&mut self, handle: FontHandle) -> bool {
        let removed = self.fonts.remove(&handle).is_some();
        if removed {
            for slot in self.fonts.values_mut() {
                slot.layer.compact_unique_parents();
            }
        }
        removed
    }

    /// Inspect what changed in `handle` relative to its root base.
    pub fn dirty_report(&self, handle: FontHandle) -> CoreResult<DirtyReport> {
        Ok(self.slot(handle)?.layer.dirty_report())
    }

    /// Monotonic per-handle mutation revision counter (used for cheap cache invalidation).
    pub fn font_revision(&self, handle: FontHandle) -> CoreResult<u64> {
        Ok(self.slot(handle)?.revision)
    }

    /// Read-only access to the underlying `FontLayer`.
    pub fn layer(&self, handle: FontHandle) -> CoreResult<&FontLayer> {
        Ok(&self.slot(handle)?.layer)
    }

    /// Materialize a full or subsetted `babelfont::Font` snapshot.
    pub fn materialize_font(
        &self,
        handle: FontHandle,
        subset_glyphs: Option<&HashSet<SmolStr>>,
    ) -> CoreResult<Font> {
        Ok(self.slot(handle)?.layer.materialize_font(subset_glyphs))
    }

    /// Serialize `handle` to Babelfont JSON (with internal drawing offsets baked).
    pub fn to_json_string(&self, handle: FontHandle) -> CoreResult<String> {
        let mut font = self.materialize_font(handle, None)?;
        crate::metrics::bake_drawing_offsets_in_font(&mut font);
        serde_json::to_string(&font).map_err(|e| CoreError::Serialization(e.to_string()))
    }

    /// Expand Glyphs 3 stroked paths into filled outlines across the font.
    /// CW-62 / CW-86: Avoids full-font `materialize_font(None)` cloning; skips glyphs
    /// with no stroked paths on non-background layers, expands only candidate glyphs
    /// in a minimal temporary `babelfont::Font`, and writes back changed glyphs via
    /// `put_glyph` so `slot.layer.delta` and `FontParent` lineage are preserved.
    pub fn expand_strokes(&mut self, handle: FontHandle, remove_overlaps: bool) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "expand_strokes")?;
        let mut tmp_font = babelfont::Font::new();
        for name in slot.layer.glyph_order() {
            let Some(old_ref) = slot.layer.get_glyph(&name) else {
                continue;
            };
            let has_stroke_attr = old_ref.layers.iter().any(|l| {
                !l.is_background
                    && l.shapes.iter().any(|s| match s {
                        Shape::Path(p) => crate::expand_strokes::path_has_stroke(p),
                        _ => false,
                    })
            });
            if has_stroke_attr {
                tmp_font.glyphs.push(old_ref.clone());
            }
        }
        if tmp_font.glyphs.is_empty() {
            return Ok(());
        }
        crate::expand_strokes::ExpandStrokes::with_remove_overlaps(Vec::new(), remove_overlaps)
            .apply(&mut tmp_font)
            .map_err(|e| CoreError::InvalidArgument(e.to_string()))?;
        let mut changed_seeds: Vec<SmolStr> = Vec::new();
        for glyph in tmp_font.glyphs.0 {
            let changed = slot
                .layer
                .get_glyph(&glyph.name)
                .map_or(true, |old| old.layers != glyph.layers);
            if changed {
                changed_seeds.push(glyph.name.clone());
                slot.layer.put_glyph(glyph, None);
            }
        }
        if slot.options.automatics && !changed_seeds.is_empty() {
            Self::run_automatics_for_glyphs(slot, &changed_seeds, None);
        }
        Ok(())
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

    fn run_automatics_for_glyphs(
        slot: &mut FontSlot,
        seeds: &[SmolStr],
        station_filter: Option<&str>,
    ) -> BTreeSet<SmolStr> {
        if !slot.options.automatics {
            return BTreeSet::new();
        }
        recompose_cascade(&mut slot.layer, seeds, station_filter)
    }

    fn run_automatics_for_glyphs_preserving_self(
        slot: &mut FontSlot,
        seeds: &[SmolStr],
        station_filter: Option<&str>,
    ) -> BTreeSet<SmolStr> {
        if !slot.options.automatics {
            return BTreeSet::new();
        }
        let preserve: HashSet<SmolStr> = seeds.iter().cloned().collect();
        let maps = build_dependency_maps(&slot.layer);
        let opts = RecomposeOptions {
            preserve_glyphs: Some(&preserve),
            ..Default::default()
        };
        recompose_cascade_with_options(&mut slot.layer, seeds, station_filter, &maps, &opts)
    }

    pub fn rebuild_automatic_composites_for_glyphs(
        &mut self,
        handle: FontHandle,
        glyph_names: &[String],
    ) -> CoreResult<Vec<String>> {
        let slot = self.slot_mut_writable(handle, "rebuild_automatic_composites_for_glyphs")?;
        let seeds: Vec<SmolStr> = glyph_names.iter().map(|s| SmolStr::new(s)).collect();
        let recomposed = recompose_cascade(&mut slot.layer, &seeds, None);
        Ok(recomposed.into_iter().map(|s| s.to_string()).collect())
    }

    /// CW-118: Recompose automatic composites affected by kerning group membership changes.
    pub fn recompose_for_kerning_group_membership(
        &mut self,
        handle: FontHandle,
        glyph_names: &[String],
    ) -> CoreResult<Vec<String>> {
        let slot = self.slot_mut_writable(handle, "recompose_for_kerning_group_membership")?;
        let seeds: Vec<SmolStr> = glyph_names.iter().map(|s| SmolStr::new(s)).collect();
        let recomposed = recompose_for_kerning_group_membership(&mut slot.layer, &seeds);
        Ok(recomposed.into_iter().map(|s| s.to_string()).collect())
    }

    // ── Glyph & Drawing Queries ──────────────────────────────────────────────

    fn resolve_drawing(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<(&FontLayer, &Glyph, &Layer)> {
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        Ok((layer, glyph, drawing))
    }

    pub fn drawing_bounds(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        include_anchors: bool,
    ) -> CoreResult<Option<(f64, f64, f64, f64)>> {
        let (layer, _, drawing) = self.resolve_drawing(handle, glyph_name, drawing_id)?;
        Ok(crate::metrics::drawing_bounds_with_anchors(
            layer,
            drawing,
            include_anchors,
        ))
    }

    pub fn drawing_lsb(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<f64> {
        let (layer, _, drawing) = self.resolve_drawing(handle, glyph_name, drawing_id)?;
        Ok(drawing_lsb(layer, drawing))
    }

    pub fn drawing_rsb(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<f64> {
        let (layer, _, drawing) = self.resolve_drawing(handle, glyph_name, drawing_id)?;
        Ok(drawing_rsb(layer, drawing))
    }

    pub fn is_automatic_aligned_drawing(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<bool> {
        let (_, _, drawing) = self.resolve_drawing(handle, glyph_name, drawing_id)?;
        Ok(is_automatic_aligned_drawing(drawing))
    }

    pub fn to_compile_drawing(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<Layer> {
        let (layer, glyph, drawing) = self.resolve_drawing(handle, glyph_name, drawing_id)?;
        Ok(crate::metrics::to_compile_drawing_in_layer(
            layer,
            glyph,
            drawing,
            is_automatic_aligned_drawing(drawing),
        ))
    }

    /// Recursively decompose a component shape into transformed paths using
    /// the canonical Rust `decompose_component_in_layer` engine.
    pub fn decompose_component(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_idx: usize,
    ) -> CoreResult<usize> {
        let paths = {
            let (layer, _, drawing) = self.resolve_drawing(handle, glyph_name, drawing_id)?;
            crate::metrics::decompose_component_in_layer(layer, drawing, shape_idx)
                .ok_or_else(|| CoreError::ShapeNotFound(format!("shape {shape_idx}")))?
        };
        let count = paths.len();
        let slot = self.slot_mut_writable(handle, "decompose_component")?;
        let glyph = slot
            .layer
            .get_glyph_mut(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter_mut()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        if shape_idx >= drawing.shapes.len() {
            return Err(CoreError::ShapeNotFound(format!("shape {shape_idx}")));
        }
        let replacement = paths.into_iter().map(Shape::Path);
        drawing.shapes.splice(shape_idx..=shape_idx, replacement);
        Ok(count)
    }

    pub fn calculate_outline_compatibility(
        &self,
        handle: FontHandle,
        glyph_name: &str,
    ) -> CoreResult<OutlineCompatibility> {
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        Ok(crate::preflight::calculate_outline_compatibility_for_layer(
            layer, glyph,
        ))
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

    fn mutate_drawing<R>(
        &mut self,
        handle: FontHandle,
        op: &str,
        glyph_name: &str,
        drawing_id: &str,
        run_automatics: bool,
        f: impl FnOnce(&mut Layer) -> CoreResult<R>,
    ) -> CoreResult<R> {
        self.mutate_drawing_inner(handle, op, glyph_name, drawing_id, run_automatics, false, f)
    }

    #[allow(clippy::too_many_arguments)]
    fn mutate_drawing_inner<R>(
        &mut self,
        handle: FontHandle,
        op: &str,
        glyph_name: &str,
        drawing_id: &str,
        run_automatics: bool,
        preserve_self: bool,
        f: impl FnOnce(&mut Layer) -> CoreResult<R>,
    ) -> CoreResult<R> {
        let slot = self.slot_mut_writable(handle, op)?;
        let (station_id, out) = {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing = glyph
                .layers
                .iter_mut()
                .find(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            let station_id = drawing_station_id(drawing).map(str::to_string);
            let out = f(drawing)?;
            (station_id, out)
        };
        if run_automatics {
            let seeds = [SmolStr::new(glyph_name)];
            if preserve_self {
                Self::run_automatics_for_glyphs_preserving_self(slot, &seeds, station_id.as_deref());
            } else {
                Self::run_automatics_for_glyphs(slot, &seeds, station_id.as_deref());
            }
        }
        Ok(out)
    }

    fn mutate_drawing_with_snapshot(
        &mut self,
        handle: FontHandle,
        op: &str,
        glyph_name: &str,
        drawing_id: &str,
        preserve_self: bool,
        f: impl FnOnce(&FontLayer, &mut Layer),
    ) -> CoreResult<()> {
        let read_layer = self.slot_mut_writable(handle, op)?.layer.clone();
        self.mutate_drawing_inner(
            handle,
            op,
            glyph_name,
            drawing_id,
            true,
            preserve_self,
            |drawing| {
                f(&read_layer, drawing);
                Ok(())
            },
        )
    }

    fn find_path_mut(drawing: &mut Layer, shape_index: usize) -> CoreResult<&mut Path> {
        let shape = drawing
            .shapes
            .get_mut(shape_index)
            .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
        match shape {
            Shape::Path(path) => Ok(path),
            _ => Err(CoreError::InvalidArgument(
                "Shape at index is not a Path".to_string(),
            )),
        }
    }

    fn find_component_mut(drawing: &mut Layer, shape_index: usize) -> CoreResult<&mut Component> {
        let shape = drawing
            .shapes
            .get_mut(shape_index)
            .ok_or_else(|| CoreError::ShapeNotFound(shape_index.to_string()))?;
        match shape {
            Shape::Component(comp) => Ok(comp),
            _ => Err(CoreError::InvalidArgument(
                "Shape at index is not a Component".to_string(),
            )),
        }
    }

    #[inline]
    fn validate_finite_coord(v: f64, label: &str) -> CoreResult<f64> {
        if !v.is_finite() {
            return Err(CoreError::InvalidArgument(format!("{label} must be finite")));
        }
        Ok(if v == 0.0 { 0.0 } else { v })
    }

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
        let x = Self::validate_finite_coord(x, "node x")?;
        let y = Self::validate_finite_coord(y, "node y")?;
        self.mutate_drawing(
            handle,
            "set_node_position",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let off = crate::metrics::drawing_offset(drawing);
                let stored_x = if (x - off) == 0.0 { 0.0 } else { x - off };
                let path = Self::find_path_mut(drawing, shape_index)?;
                let node = path
                    .nodes
                    .get_mut(node_index)
                    .ok_or_else(|| CoreError::NodeNotFound(node_index.to_string()))?;
                node.x = stored_x;
                node.y = y;
                Ok(())
            },
        )
    }

    /// 1b. Insert a node into a path -> eager cascade when `automatics=True`.
    #[allow(clippy::too_many_arguments)]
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
        let x = Self::validate_finite_coord(x, "node x")?;
        let y = Self::validate_finite_coord(y, "node y")?;
        self.mutate_drawing(
            handle,
            "insert_node",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let off = crate::metrics::drawing_offset(drawing);
                let stored_x = if (x - off) == 0.0 { 0.0 } else { x - off };
                let path = Self::find_path_mut(drawing, shape_index)?;
                if node_index > path.nodes.len() {
                    return Err(CoreError::NodeNotFound(node_index.to_string()));
                }
                let node_id = generate_stable_id();
                path.nodes.insert(
                    node_index,
                    Node {
                        id: Some(node_id.clone()),
                        x: stored_x,
                        y,
                        nodetype,
                        smooth,
                        format_specific: Default::default(),
                    },
                );
                Ok(node_id)
            },
        )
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
        self.mutate_drawing(
            handle,
            "remove_node",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?;
                if node_index >= path.nodes.len() {
                    return Err(CoreError::NodeNotFound(node_index.to_string()));
                }
                path.nodes.remove(node_index);
                Ok(())
            },
        )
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
        let next_width = round_metric(width);
        if !next_width.is_finite() {
            return Err(CoreError::InvalidArgument("width overflows f32".into()));
        }
        let next_width = if next_width == 0.0 { 0.0 } else { next_width };
        self.mutate_drawing_inner(
            handle,
            "set_drawing_width",
            glyph_name,
            drawing_id,
            true,
            true,
            |drawing| {
                drawing.width = next_width;
                Ok(())
            },
        )
    }

    /// 2b. Set drawing `lsb` -> shifts geometry (and linked background drawing),
    /// updates width, eager cascade when `automatics=True`.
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
        let read_layer = self
            .slot_mut_writable(handle, "set_drawing_lsb")?
            .layer
            .clone();
        let slot = self.slot_mut_writable(handle, "set_drawing_lsb")?;
        let station_id = {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            let drawing_idx = glyph
                .layers
                .iter()
                .position(|d| d.id.as_deref() == Some(drawing_id))
                .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
            let station_id = drawing_station_id(&glyph.layers[drawing_idx]).map(str::to_string);
            let bg_id = glyph.layers[drawing_idx].background_layer_id.clone();
            let dx = crate::metrics::apply_direct_lsb_at_y_delta(
                &read_layer,
                &mut glyph.layers[drawing_idx],
                target_lsb,
                None,
            );
            // CW-93: Shift the linked background drawing's offset by the same dx before automatics.
            if let (Some(bg_id), Some(dx)) = (bg_id, dx) {
                if let Some(bg) = glyph
                    .layers
                    .iter_mut()
                    .find(|d| d.id.as_deref() == Some(bg_id.as_str()))
                {
                    crate::metrics::shift_drawing_offset(bg, dx);
                }
            }
            station_id
        };
        let seeds = [SmolStr::new(glyph_name)];
        Self::run_automatics_for_glyphs_preserving_self(slot, &seeds, station_id.as_deref());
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
        self.mutate_drawing_with_snapshot(
            handle,
            "set_drawing_rsb",
            glyph_name,
            drawing_id,
            true,
            |read_layer, drawing| {
                apply_direct_rsb(read_layer, drawing, target_rsb);
            },
        )
    }

    /// 3a. Move or rename an anchor -> eager cascade when `automatics=True`.
    #[allow(clippy::too_many_arguments)]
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
        let x = x
            .map(|v| Self::validate_finite_coord(v, "anchor x"))
            .transpose()?;
        let y = y
            .map(|v| Self::validate_finite_coord(v, "anchor y"))
            .transpose()?;
        self.mutate_drawing(
            handle,
            "update_anchor",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let off = crate::metrics::drawing_offset(drawing);
                let anc = drawing
                    .anchors
                    .get_mut(anchor_index)
                    .ok_or_else(|| CoreError::AnchorNotFound(anchor_index.to_string()))?;
                if let Some(nx) = x {
                    let stored_x = nx - off;
                    anc.x = if stored_x == 0.0 { 0.0 } else { stored_x };
                }
                if let Some(ny) = y {
                    anc.y = ny;
                }
                if let Some(nn) = name {
                    anc.name = nn;
                }
                Ok(())
            },
        )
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
        let x = Self::validate_finite_coord(x, "anchor x")?;
        let y = Self::validate_finite_coord(y, "anchor y")?;
        self.mutate_drawing(
            handle,
            "add_anchor",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let off = crate::metrics::drawing_offset(drawing);
                let stored_x = if (x - off) == 0.0 { 0.0 } else { x - off };
                let anc_id = generate_stable_id();
                drawing.anchors.push(Anchor {
                    id: Some(anc_id.clone()),
                    x: stored_x,
                    y,
                    name,
                    format_specific: Default::default(),
                });
                Ok(anc_id)
            },
        )
    }

    /// 3c. Remove an anchor -> eager cascade when `automatics=True`.
    pub fn remove_anchor(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        anchor_index: usize,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "remove_anchor",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                if anchor_index >= drawing.anchors.len() {
                    return Err(CoreError::AnchorNotFound(anchor_index.to_string()));
                }
                drawing.anchors.remove(anchor_index);
                Ok(())
            },
        )
    }

    /// Add a guide to a drawing.
    pub fn add_drawing_guide(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        x: f64,
        y: f64,
        angle: f64,
        name: Option<String>,
    ) -> CoreResult<String> {
        let x = Self::validate_finite_coord(x, "guide x")?;
        let y = Self::validate_finite_coord(y, "guide y")?;
        let angle = Self::validate_finite_coord(angle, "guide angle")?;
        self.mutate_drawing(
            handle,
            "add_drawing_guide",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                let guide_id = generate_stable_id();
                drawing.guides.push(Guide {
                    id: Some(guide_id.clone()),
                    pos: Position {
                        x: x as f32,
                        y: y as f32,
                        angle: angle as f32,
                    },
                    name: name.filter(|s| !s.is_empty()),
                    color: None,
                    format_specific: Default::default(),
                });
                Ok(guide_id)
            },
        )
    }

    /// Remove a guide from a drawing by index.
    pub fn remove_drawing_guide(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        guide_index: usize,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "remove_drawing_guide",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                if guide_index >= drawing.guides.len() {
                    return Err(CoreError::InvalidArgument(format!(
                        "guide index {guide_index} out of range"
                    )));
                }
                drawing.guides.remove(guide_index);
                Ok(())
            },
        )
    }

    /// Set a drawing's optional name.
    pub fn set_drawing_name(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        name: Option<String>,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "set_drawing_name",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                drawing.name = name;
                Ok(())
            },
        )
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
        self.mutate_drawing(
            handle,
            "set_path_is_subtraction",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?;
                if is_subtraction {
                    path.format_specific.insert(
                        "fip001-boolean".to_string(),
                        serde_json::Value::String("subtraction".to_string()),
                    );
                } else {
                    path.format_specific.remove("fip001-boolean");
                }
                let attr_key = crate::expand_strokes::GLYPHS_ATTR_KEY;
                let mut attr = path
                    .format_specific
                    .get(attr_key)
                    .and_then(|v| v.as_object())
                    .cloned()
                    .unwrap_or_default();
                if is_subtraction {
                    attr.insert(
                        "fip001-boolean".to_string(),
                        serde_json::Value::String("subtraction".to_string()),
                    );
                } else {
                    attr.remove("fip001-boolean");
                }
                if attr.is_empty() {
                    path.format_specific.remove(attr_key);
                } else {
                    path.format_specific
                        .insert(attr_key.to_string(), serde_json::Value::Object(attr));
                }
                Ok(())
            },
        )
    }

    /// Update or clear Glyphs 3 stroke attributes on a `Path` shape.
    /// `patch_json = None` clears all stroke attributes while preserving other `attr` keys.
    pub fn set_path_stroke_json(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        patch_json: Option<&str>,
    ) -> CoreResult<()> {
        let patch_val: Option<serde_json::Value> = match patch_json {
            None => None,
            Some(s) => Some(serde_json::from_str(s).map_err(|e| {
                CoreError::InvalidArgument(format!("invalid stroke patch JSON: {e}"))
            })?),
        };
        self.mutate_drawing(
            handle,
            "set_path_stroke",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?;
                let attr_key = crate::expand_strokes::GLYPHS_ATTR_KEY;
                let mut attr = path
                    .format_specific
                    .get(attr_key)
                    .and_then(|v| v.as_object())
                    .cloned()
                    .unwrap_or_default();

                let clear_all = match &patch_val {
                    None => true,
                    Some(v) => v
                        .get("strokeWidth")
                        .is_some_and(|w| w.is_null() || w.as_f64().is_some_and(|n| n <= 0.0)),
                };

                if clear_all {
                    for k in [
                        "strokeWidth",
                        "strokeHeight",
                        "strokePos",
                        "lineCapStart",
                        "lineCapEnd",
                        "lineJoin",
                    ] {
                        attr.remove(k);
                    }
                } else if let Some(obj) = patch_val.as_ref().and_then(|v| v.as_object()) {
                    if let Some(w) = obj.get("strokeWidth").and_then(|v| v.as_f64()) {
                        attr.insert("strokeWidth".to_string(), serde_json::json!(w));
                    }
                    if let Some(h_val) = obj.get("strokeHeight") {
                        let cur_w = attr.get("strokeWidth").and_then(|v| v.as_f64());
                        match h_val.as_f64() {
                            Some(h) if h > 0.0 && cur_w.map_or(true, |w| (h - w).abs() > 1e-6) => {
                                attr.insert("strokeHeight".to_string(), serde_json::json!(h));
                            }
                            _ => {
                                attr.remove("strokeHeight");
                            }
                        }
                    }
                    if let Some(pos_val) = obj.get("strokePos") {
                        match pos_val.as_f64() {
                            Some(p) if (p - 0.5).abs() >= 1e-6 => {
                                attr.insert(
                                    "strokePos".to_string(),
                                    serde_json::json!(p.clamp(0.0, 1.0)),
                                );
                            }
                            _ => {
                                attr.remove("strokePos");
                            }
                        }
                    }
                    for key in ["lineCapStart", "lineCapEnd", "lineJoin"] {
                        if let Some(v) = obj.get(key) {
                            match v.as_i64() {
                                Some(code) if code != 0 => {
                                    attr.insert(key.to_string(), serde_json::json!(code));
                                }
                                _ => {
                                    attr.remove(key);
                                }
                            }
                        }
                    }
                }

                if attr.is_empty() {
                    path.format_specific.remove(attr_key);
                } else {
                    path.format_specific
                        .insert(attr_key.to_string(), serde_json::Value::Object(attr));
                }
                Ok(())
            },
        )
    }

    /// Expand a single stroked `Path` in place on `drawing`, returning the number of inserted contours.
    pub fn expand_path_stroke(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        remove_overlaps: bool,
    ) -> CoreResult<usize> {
        let mut inserted_count = 0usize;
        self.mutate_drawing(
            handle,
            "expand_path_stroke",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?.clone();
                let expanded =
                    crate::expand_strokes::expand_stroked_path_with_options(&path, remove_overlaps)
                        .map_err(|e| CoreError::Compile(format!("ExpandStrokes failed: {e}")))?;
                let Some(contours) = expanded else {
                    return Ok(());
                };
                if contours.is_empty() {
                    return Ok(());
                }
                drawing.shapes.remove(shape_index);
                inserted_count = contours.len();
                for (offset, contour) in contours.into_iter().enumerate() {
                    drawing
                        .shapes
                        .insert(shape_index + offset, babelfont::Shape::Path(contour));
                }
                Ok(())
            },
        )?;
        Ok(inserted_count)
    }

    /// Expand all stroked paths in a single drawing in place.
    pub fn expand_drawing_strokes(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        remove_overlaps: bool,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "expand_drawing_strokes",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                crate::expand_strokes::expand_strokes_in_layer(drawing, remove_overlaps)
                    .map_err(|e| CoreError::Compile(format!("ExpandStrokes failed: {e}")))
            },
        )
    }

    /// Replace or clear Glyphs 4 `penPoints` on a `Node` (`userData.penPoints`).
    pub fn set_node_pen_points_json(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        node_index: usize,
        pen_points_json: Option<&str>,
    ) -> CoreResult<()> {
        let parsed: Vec<serde_json::Value> = match pen_points_json {
            None => Vec::new(),
            Some(s) => serde_json::from_str(s).map_err(|e| {
                CoreError::InvalidArgument(format!("invalid penPoints JSON: {e}"))
            })?,
        };
        self.mutate_drawing(
            handle,
            "set_node_pen_points",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?;
                let node = path.nodes.get_mut(node_index).ok_or_else(|| {
                    CoreError::NodeNotFound(format!("node index {node_index}"))
                })?;
                let ud_key = crate::expand_strokes::GLYPHS_USER_DATA_KEY;
                let pp_key = crate::expand_strokes::PEN_POINTS_KEY;
                let mut ud = node
                    .format_specific
                    .get(ud_key)
                    .and_then(|v| v.as_object())
                    .cloned()
                    .unwrap_or_default();
                if parsed.is_empty() {
                    ud.remove(pp_key);
                } else {
                    ud.insert(pp_key.to_string(), serde_json::Value::Array(parsed));
                }
                if ud.is_empty() {
                    node.format_specific.remove(ud_key);
                } else {
                    node.format_specific
                        .insert(ud_key.to_string(), serde_json::Value::Object(ud));
                }
                Ok(())
            },
        )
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
        let translation = translation
            .map(|(tx, ty)| {
                Ok::<_, CoreError>((
                    Self::validate_finite_coord(tx, "translation x")?,
                    Self::validate_finite_coord(ty, "translation y")?,
                ))
            })
            .transpose()?;
        let scale = scale
            .map(|(sx, sy)| {
                Ok::<_, CoreError>((
                    Self::validate_finite_coord(sx, "scale x")?,
                    Self::validate_finite_coord(sy, "scale y")?,
                ))
            })
            .transpose()?;
        let rotation = rotation
            .map(|r| Self::validate_finite_coord(r, "rotation"))
            .transpose()?;
        let skew = skew
            .map(|(kx, ky)| {
                Ok::<_, CoreError>((
                    Self::validate_finite_coord(kx, "skew x")?,
                    Self::validate_finite_coord(ky, "skew y")?,
                ))
            })
            .transpose()?;
        self.mutate_drawing(
            handle,
            "set_component_transform",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let off = crate::metrics::drawing_offset(drawing);
                let comp = Self::find_component_mut(drawing, shape_index)?;
                if let Some((tx, ty)) = translation {
                    let stored_tx = if (tx - off) == 0.0 { 0.0 } else { tx - off };
                    comp.transform.translation = (stored_tx, ty);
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
                Ok(())
            },
        )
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
        self.mutate_drawing(
            handle,
            "set_component_reference",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let comp = Self::find_component_mut(drawing, shape_index)?;
                comp.reference = SmolStr::new(reference);
                Ok(())
            },
        )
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
        self.mutate_drawing(
            handle,
            "set_component_automatic_alignment",
            glyph_name,
            drawing_id,
            automatic,
            |drawing| {
                let comp = Self::find_component_mut(drawing, shape_index)?;
                set_component_automatic(comp, automatic);
                Ok(())
            },
        )?;
        if automatic {
            let slot = self.slot_mut_writable(handle, "set_component_automatic_alignment")?;
            let _ = assign_automatic_composite_kerning_groups(
                &mut slot.layer,
                glyph_name,
                Some(drawing_id),
                false,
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
        self.mutate_drawing(
            handle,
            "add_component",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let off = crate::metrics::drawing_offset(drawing);
                let comp_id = generate_stable_id();
                let mut comp = Component {
                    id: Some(comp_id.clone()),
                    reference: SmolStr::new(reference),
                    ..Default::default()
                };
                if off != 0.0 {
                    let stored_tx = -off;
                    comp.transform.translation.0 = if stored_tx == 0.0 { 0.0 } else { stored_tx };
                }
                set_component_automatic(&mut comp, automatic);
                drawing.shapes.push(Shape::Component(comp));
                Ok(comp_id)
            },
        )
    }

    /// 4d. Remove a shape from a drawing -> eager cascade when `automatics=True`.
    pub fn remove_shape(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "remove_shape",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                if shape_index >= drawing.shapes.len() {
                    return Err(CoreError::ShapeNotFound(shape_index.to_string()));
                }
                drawing.shapes.remove(shape_index);
                Ok(())
            },
        )
    }

    /// 4e. Convert matching manual composites to automatic.
    pub fn convert_matching_manual_components_to_automatic(
        &mut self,
        handle: FontHandle,
    ) -> CoreResult<ManualConversionPreflight> {
        let slot =
            self.slot_mut_writable(handle, "convert_matching_manual_components_to_automatic")?;
        let result = convert_matching_manual_components_to_automatic(&mut slot.layer);
        Ok(result)
    }

    fn mutate_station(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        op_name: &str,
        f: impl FnOnce(&mut babelfont::Master),
    ) -> CoreResult<&mut FontSlot> {
        let slot = self.slot_mut_writable(handle, op_name)?;
        let station = slot
            .layer
            .stations_mut()
            .iter_mut()
            .find(|s| s.id == station_id)
            .ok_or_else(|| CoreError::StationNotFound(station_id.to_string()))?;
        f(station);
        Ok(slot)
    }

    fn apply_kerning_pair_edit(
        kerning: &mut indexmap::IndexMap<(SmolStr, SmolStr), i16>,
        pair: (SmolStr, SmolStr),
        value: Option<i16>,
    ) {
        match value {
            Some(v) => {
                kerning.insert(pair, v);
            }
            None => {
                kerning.shift_remove(&pair);
            }
        }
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
        let slot = self.mutate_station(handle, station_id, "set_kerning_pair", |station| {
            Self::apply_kerning_pair_edit(
                &mut station.kerning,
                (first.clone(), second.clone()),
                value,
            );
        })?;
        if slot.options.automatics {
            let _ = recompose_for_kerning_pair(&mut slot.layer, &first, &second, Some(station_id));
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
        let classes = crate::contextual_positioning::plan_kerning_group_classes(&slot.layer);
        crate::contextual_positioning::apply_plan(&mut slot.layer, &classes)?;

        if slot.options.automatics && !affected.is_empty() {
            let list: Vec<SmolStr> = affected.into_iter().collect();
            let _ = recompose_for_kerning_group_membership(&mut slot.layer, &list);
            let _ = propagate_base_group_changes_to_composites(
                &mut slot.layer,
                &list,
                if is_first { Some(&prev) } else { None },
                if !is_first { Some(&prev) } else { None },
            );
        }
        Ok(())
    }

    /// Whether Counterpunch manages kerning groups on this font.
    pub fn counterpunch_manages_kerning_groups(&self, handle: FontHandle) -> CoreResult<bool> {
        let slot = self.slot(handle)?;
        Ok(font_manages_kerning_groups(&slot.layer))
    }

    /// Enable or disable Counterpunch-managed kerning groups on this font.
    pub fn set_counterpunch_manages_kerning_groups(
        &mut self,
        handle: FontHandle,
        enabled: bool,
    ) -> CoreResult<bool> {
        let slot = self.slot_mut_writable(handle, "set_counterpunch_manages_kerning_groups")?;
        Ok(set_font_manages_kerning_groups(&mut slot.layer, enabled))
    }

    /// Preflight automatic kerning groups across the font (or an optional glyph subset).
    pub fn plan_automatic_kerning_groups(
        &self,
        handle: FontHandle,
        skill_hints: &HashMap<SmolStr, SkillKerningGroupHint>,
        mode: KerningGroupAutoMode,
        skip_glyphs: &HashSet<SmolStr>,
        only_glyphs: Option<&HashSet<SmolStr>>,
        only_side: Option<GlyphKerningSide>,
    ) -> CoreResult<KerningGroupPlan> {
        let slot = self.slot(handle)?;
        Ok(plan_automatic_kerning_groups(
            &slot.layer,
            skill_hints,
            mode,
            skip_glyphs,
            only_glyphs,
            only_side,
        ))
    }

    /// Apply automatic kerning groups across the font (or an optional glyph subset).
    pub fn apply_automatic_kerning_groups(
        &mut self,
        handle: FontHandle,
        skill_hints: &HashMap<SmolStr, SkillKerningGroupHint>,
        mode: KerningGroupAutoMode,
        skip_glyphs: &HashSet<SmolStr>,
        only_glyphs: Option<&HashSet<SmolStr>>,
        only_side: Option<GlyphKerningSide>,
        enable_managed: bool,
    ) -> CoreResult<KerningGroupPlan> {
        let slot = self.slot_mut_writable(handle, "apply_automatic_kerning_groups")?;
        Ok(apply_automatic_kerning_groups(
            &mut slot.layer,
            skill_hints,
            mode,
            skip_glyphs,
            only_glyphs,
            only_side,
            enable_managed,
        ))
    }

    /// Plan Counterpunch glyph renames in pure Rust.
    pub fn plan_counterpunch_glyph_renames(
        &self,
        handle: FontHandle,
        codepoint_names: &HashMap<u32, String>,
        extra_renames: &HashMap<String, String>,
    ) -> CoreResult<crate::convert::GlyphRenamePlan> {
        let slot = self.slot(handle)?;
        Ok(crate::convert::plan_counterpunch_glyph_renames(
            &slot.layer,
            codepoint_names,
            extra_renames,
        ))
    }

    /// Apply automatic OpenType feature & class takeover in pure Rust.
    pub fn apply_feature_takeover(
        &mut self,
        handle: FontHandle,
        generated: &[crate::convert::GeneratedFeatureBatch],
    ) -> CoreResult<crate::convert::FeatureTakeoverResult> {
        let slot = self.slot_mut_writable(handle, "apply_feature_takeover")?;
        Ok(crate::convert::apply_feature_takeover_in_layer(
            &mut slot.layer,
            generated,
        ))
    }

    fn with_layer_mut_atomic<R>(
        &mut self,
        handle: FontHandle,
        op_name: &str,
        f: impl FnOnce(&mut FontLayer) -> CoreResult<R>,
    ) -> CoreResult<R> {
        let slot = self.slot_mut_writable(handle, op_name)?;
        let prev_delta = slot.layer.delta.clone();
        match f(&mut slot.layer) {
            Ok(res) => {
                slot.revision = slot.revision.wrapping_add(1);
                Ok(res)
            }
            Err(err) => {
                slot.layer.delta = prev_delta;
                Err(err)
            }
        }
    }

    /// Run the unified Convert to Counterpunch pipeline in pure Rust.
    pub fn convert_to_counterpunch(
        &mut self,
        handle: FontHandle,
        options: &crate::convert::ConvertToCounterpunchOptions,
        inputs: &crate::convert::ConvertToCounterpunchInputs,
    ) -> CoreResult<crate::convert::ConvertToCounterpunchResult> {
        let result = self.with_layer_mut_atomic(handle, "convert_to_counterpunch", |layer| {
            crate::convert::convert_to_counterpunch(layer, options, inputs)
        })?;
        // CT-39: Its renames keep the glyphs’ ids, too.
        #[cfg(feature = "ydoc")]
        if let Some(slot) = self.fonts.get_mut(&handle) {
            let renamed: Vec<_> = result
                .renamed
                .iter()
                .map(|(old, new)| (old.into(), new.into()))
                .collect();
            slot.note_renames(&renamed);
        }
        Ok(result)
    }

    /// Add a station (master) with cached-model interpolation, free-drawing
    /// promotion, axis extension, and automatic composite recomposition in pure Rust.
    pub fn add_station(
        &mut self,
        handle: FontHandle,
        request: &crate::station_ops::AddStationRequest,
    ) -> CoreResult<crate::station_ops::AddStationResult> {
        self.with_layer_mut_atomic(handle, "add_station", |layer| {
            crate::station_ops::add_station_in_layer(layer, request)
        })
    }

    /// Remove one or more stations (masters) in pure Rust, restoring former
    /// free drawings and relinking/removing background drawings atomically.
    pub fn remove_stations(
        &mut self,
        handle: FontHandle,
        station_ids: &[String],
    ) -> CoreResult<crate::station_ops::RemoveStationsResult> {
        self.with_layer_mut_atomic(handle, "remove_stations", |layer| {
            crate::station_ops::remove_stations_in_layer(layer, station_ids)
        })
    }

    /// Reinterpolate every non-background drawing belonging to `station_id`
    /// from the remaining stations in pure Rust, preserving guides and
    /// recomposing automatic composites.
    pub fn reinterpolate_station(
        &mut self,
        handle: FontHandle,
        station_id: &str,
    ) -> CoreResult<crate::station_ops::ReinterpolateStationResult> {
        self.with_layer_mut_atomic(handle, "reinterpolate_station", |layer| {
            crate::station_ops::reinterpolate_station_in_layer(layer, station_id)
        })
    }

    /// Add an axis (and optionally station/drawing/instance copies) in pure Rust.
    pub fn add_axis(
        &mut self,
        handle: FontHandle,
        request: &crate::axis_ops::AddAxisRequest,
    ) -> CoreResult<crate::axis_ops::AddAxisResult> {
        self.with_layer_mut_atomic(handle, "add_axis", |layer| {
            crate::axis_ops::add_axis_in_layer(layer, request)
        })
    }

    /// Rename a kerning group and rewrite all referencing LTR/RTL kerning pairs.
    pub fn rename_kerning_group(
        &mut self,
        handle: FontHandle,
        is_first: bool,
        old_name: &str,
        new_name: &str,
    ) -> CoreResult<KerningGroupRenameResult> {
        let slot = self.slot_mut_writable(handle, "rename_kerning_group")?;
        rename_kerning_group(&mut slot.layer, is_first, old_name, new_name)
    }

    /// Merge `source_name` kerning group into `target_name` and migrate non-conflicting pairs.
    pub fn merge_kerning_groups(
        &mut self,
        handle: FontHandle,
        is_first: bool,
        source_name: &str,
        target_name: &str,
    ) -> CoreResult<KerningGroupMergeResult> {
        let slot = self.slot_mut_writable(handle, "merge_kerning_groups")?;
        merge_kerning_groups(&mut slot.layer, is_first, source_name, target_name)
    }

    /// Preflight kerning-pair promotion and redundant-exception cleanup.
    pub fn plan_kerning_pair_cleanup(
        &self,
        handle: FontHandle,
    ) -> CoreResult<KerningPairCleanupPlan> {
        let slot = self.slot(handle)?;
        Ok(plan_kerning_pair_cleanup(&slot.layer))
    }

    /// Apply kerning-pair promotion and redundant-exception cleanup across all stations.
    pub fn apply_kerning_pair_cleanup(
        &mut self,
        handle: FontHandle,
    ) -> CoreResult<KerningPairCleanupPlan> {
        let slot = self.slot_mut_writable(handle, "apply_kerning_pair_cleanup")?;
        Ok(apply_kerning_pair_cleanup(&mut slot.layer))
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
        let glyph = crate::preflight::build_new_glyph_in_layer(
            &slot.layer,
            name,
            category,
            codepoints,
        )
        .map_err(CoreError::InvalidArgument)?;
        slot.layer.put_glyph(glyph, None);
        Ok(())
    }

    pub fn duplicate_glyph(
        &mut self,
        handle: FontHandle,
        source_name: &str,
        new_name: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "duplicate_glyph")?;
        if slot.layer.get_glyph(new_name).is_some() {
            return Err(CoreError::InvalidArgument(format!(
                "Glyph '{new_name}' already exists"
            )));
        }
        if slot.layer.get_glyph(source_name).is_none() {
            return Err(CoreError::GlyphNotFound(source_name.to_string()));
        }
        let (insert_idx, cloned) = crate::preflight::build_duplicated_glyph_in_layer(
            &slot.layer,
            source_name,
            new_name,
        )
        .map_err(CoreError::InvalidArgument)?;
        slot.layer.put_glyph(cloned, Some(insert_idx));
        Ok(())
    }

    pub fn rename_glyphs(
        &mut self,
        handle: FontHandle,
        renames: &[(String, String)],
    ) -> CoreResult<Vec<(SmolStr, SmolStr)>> {
        let slot = self.slot_mut_writable(handle, "rename_glyphs")?;
        let renamed = rename_glyphs_in_layer(&mut slot.layer, renames)?;
        // CT-39: A renamed glyph keeps its id, so `font-deps` rows that point
        // at it stay valid.
        #[cfg(feature = "ydoc")]
        slot.note_renames(&renamed);
        Ok(renamed)
    }

    pub fn delete_glyphs(&mut self, handle: FontHandle, names: &[String]) -> CoreResult<usize> {
        let slot = self.slot_mut_writable(handle, "delete_glyphs")?;
        crate::preflight::delete_glyphs_in_layer(&mut slot.layer, names)
    }

    /// Helper: look up the drawing ID of a glyph at a station.
    #[cfg(test)]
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
        let path_id = generate_stable_id();
        self.mutate_drawing(handle, "add_path", glyph_name, drawing_id, false, |drawing| {
            drawing.shapes.push(Shape::Path(Path {
                id: Some(path_id.clone()),
                nodes: Vec::new(),
                closed,
                format_specific: Default::default(),
            }));
            Ok(())
        })?;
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
        let mut design_loc = DesignLocation::new();
        for (tag_str, val) in location {
            let tag: fontdrasil::types::Tag = tag_str
                .parse()
                .map_err(|_| CoreError::InvalidArgument(format!("Invalid axis tag '{tag_str}'")))?;
            design_loc.insert(tag, DesignCoord::new(val));
        }
        self.mutate_drawing(
            handle,
            "set_drawing_location",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                drawing.location = Some(design_loc);
                Ok(())
            },
        )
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
                    // CW-98: Update only `axisRules` in place so sibling layer attributes
                    // (`coordinates`, `color`, `scale`, `reverse`, `mask`, etc.) survive.
                    let entry = d
                        .format_specific
                        .entry(babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string())
                        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
                    if let Some(obj) = entry.as_object_mut() {
                        obj.insert(
                            "axisRules".to_string(),
                            serde_json::Value::Array(new_axis_rules.clone()),
                        );
                    } else {
                        *entry = serde_json::json!({ "axisRules": new_axis_rules });
                    }
                }
            }
        }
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
        Ok(())
    }

    /// Set or delete a station metric value (e.g. `"XHeight"`, `"Ascender"`).
    /// Passing `None` deletes the metric key.
    pub fn set_station_metric(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        metric_name: &str,
        value: Option<i32>,
    ) -> CoreResult<()> {
        let metric_type: MetricType = serde_json::from_value(serde_json::json!(metric_name))
            .map_err(|_| CoreError::InvalidArgument(format!("Unknown metric '{metric_name}'")))?;
        self.mutate_station(handle, station_id, "set_station_metric", |station| {
            match value {
                Some(v) => {
                    station.metrics.insert(metric_type, v);
                }
                None => {
                    station.metrics.shift_remove(&metric_type);
                }
            }
        })?;
        Ok(())
    }

    /// Set or delete a localized station name entry.
    pub fn set_station_name(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        lang: &str,
        value: Option<String>,
    ) -> CoreResult<()> {
        self.mutate_station(handle, station_id, "set_station_name", |station| {
            match value {
                Some(v) => {
                    if lang == "dflt" {
                        station.name.set_default(v);
                    } else {
                        station.name.0.insert(lang.to_string(), v);
                    }
                }
                None => {
                    station.name.0.shift_remove(lang);
                }
            }
        })?;
        Ok(())
    }

    /// Set a station's designspace location.
    pub fn set_station_location(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        location: &[(String, f64)],
    ) -> CoreResult<()> {
        let loc = crate::model_ops::parse_design_location(location)?;
        self.mutate_station(handle, station_id, "set_station_location", |station| {
            station.location = loc;
        })?;
        Ok(())
    }

    /// Reorder stations by ID permutation.
    pub fn reorder_stations(
        &mut self,
        handle: FontHandle,
        station_ids: &[String],
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "reorder_stations")?;
        crate::model_ops::reorder_stations_in_layer(&mut slot.layer, station_ids)
    }

    /// Add a guide to a station.
    pub fn add_station_guide(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        x: f64,
        y: f64,
        angle: f64,
        name: Option<String>,
    ) -> CoreResult<String> {
        let x = Self::validate_finite_coord(x, "guide x")?;
        let y = Self::validate_finite_coord(y, "guide y")?;
        let angle = Self::validate_finite_coord(angle, "guide angle")?;
        let guide_id = generate_stable_id();
        let id_clone = guide_id.clone();
        self.mutate_station(handle, station_id, "add_station_guide", |station| {
            station.guides.push(Guide {
                id: Some(id_clone),
                pos: Position {
                    x: x as f32,
                    y: y as f32,
                    angle: angle as f32,
                },
                name: name.filter(|s| !s.is_empty()),
                color: None,
                format_specific: Default::default(),
            });
        })?;
        Ok(guide_id)
    }

    /// Remove a guide from a station by index.
    pub fn remove_station_guide(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        guide_index: usize,
    ) -> CoreResult<()> {
        let mut out_of_range = false;
        self.mutate_station(handle, station_id, "remove_station_guide", |station| {
            if guide_index >= station.guides.len() {
                out_of_range = true;
                return;
            }
            station.guides.remove(guide_index);
        })?;
        if out_of_range {
            return Err(CoreError::InvalidArgument(format!(
                "guide index {guide_index} out of range"
            )));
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
        let pair = parse_pair_key(pair_key).ok_or_else(|| {
            CoreError::InvalidArgument(format!("Invalid RTL kerning pair '{pair_key}'"))
        })?;
        self.mutate_station(handle, station_id, "set_kerning_rtl_pair", |station| {
            Self::apply_kerning_pair_edit(&mut station.kerning_rtl, pair, value);
        })?;
        Ok(())
    }

    /// Set or delete a localized font name entry (e.g. field `"family_name"`, lang `"dflt"`).
    /// Passing `None` deletes that localization.
    pub fn set_font_name(
        &mut self,
        handle: FontHandle,
        field: &str,
        lang: &str,
        value: Option<String>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_font_name")?;
        let names = slot.layer.names_mut();
        let dict = match field {
            "copyright" => &mut names.copyright,
            "family_name" => &mut names.family_name,
            "preferred_subfamily_name" => &mut names.preferred_subfamily_name,
            "unique_id" => &mut names.unique_id,
            "full_name" => &mut names.full_name,
            "version" => &mut names.version,
            "postscript_name" => &mut names.postscript_name,
            "trademark" => &mut names.trademark,
            "manufacturer" => &mut names.manufacturer,
            "designer" => &mut names.designer,
            "description" => &mut names.description,
            "manufacturer_url" => &mut names.manufacturer_url,
            "designer_url" => &mut names.designer_url,
            "license" => &mut names.license,
            "license_url" => &mut names.license_url,
            "typographic_family" => &mut names.typographic_family,
            "style_name" | "typographic_subfamily" => &mut names.typographic_subfamily,
            "compatible_full_name" => &mut names.compatible_full_name,
            "sample_text" => &mut names.sample_text,
            "postscript_cid_name" => &mut names.postscript_cid_name,
            "wws_family_name" => &mut names.wws_family_name,
            "wws_subfamily_name" => &mut names.wws_subfamily_name,
            "variations_postscript_name_prefix" => &mut names.variations_postscript_name_prefix,
            _ => {
                return Err(CoreError::InvalidArgument(format!(
                    "Unknown font name field '{field}'"
                )))
            }
        };
        match value {
            Some(v) => {
                if lang == "dflt" {
                    dict.set_default(v);
                } else {
                    dict.0.insert(lang.to_string(), v);
                }
            }
            None => {
                dict.0.shift_remove(lang);
            }
        }
        Ok(())
    }

    /// Set units-per-em (`upm`).
    pub fn set_upm(&mut self, handle: FontHandle, upm: u16) -> CoreResult<()> {
        if upm == 0 {
            return Err(CoreError::InvalidArgument("UPM must be positive".into()));
        }
        let slot = self.slot_mut_writable(handle, "set_upm")?;
        slot.layer.set_upm(upm);
        Ok(())
    }

    /// Set font version `(major, minor)`.
    pub fn set_version(&mut self, handle: FontHandle, major: u16, minor: u16) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_version")?;
        slot.layer.set_version((major, minor));
        Ok(())
    }

    /// Set or clear font note.
    pub fn set_note(&mut self, handle: FontHandle, note: Option<String>) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_note")?;
        slot.layer.set_note(note.filter(|s| !s.is_empty()));
        Ok(())
    }

    /// Set font creation date from an RFC3339 / ISO-8601 string.
    pub fn set_date(&mut self, handle: FontHandle, iso_date: &str) -> CoreResult<()> {
        let parsed = chrono::DateTime::parse_from_rfc3339(iso_date)
            .map(|dt| dt.with_timezone(&chrono::Utc))
            .map_err(|e| CoreError::InvalidArgument(format!("Invalid ISO-8601 date '{iso_date}': {e}")))?;
        let slot = self.slot_mut_writable(handle, "set_date")?;
        slot.layer.set_date(parsed);
        Ok(())
    }

    /// Set or delete a single key in `custom_ot_values` using a JSON patch value.
    pub fn set_custom_ot_value(
        &mut self,
        handle: FontHandle,
        key: &str,
        value: Option<serde_json::Value>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_custom_ot_value")?;
        let mut obj = serde_json::to_value(slot.layer.custom_ot_values())
            .map_err(|e| CoreError::Serialization(e.to_string()))?;
        let map = obj
            .as_object_mut()
            .ok_or_else(|| CoreError::Serialization("custom_ot_values is not an object".into()))?;
        match value {
            Some(v) => {
                map.insert(key.to_string(), v);
            }
            None => {
                map.remove(key);
            }
        }
        let updated: babelfont::CustomOTValues = serde_json::from_value(obj)
            .map_err(|e| CoreError::InvalidArgument(format!("Invalid custom_ot_values '{key}': {e}")))?;
        *slot.layer.custom_ot_values_mut() = updated;
        Ok(())
    }

    /// Remove an axis by ID or tag, rewriting station/instance/drawing locations
    /// and feature-variation axisRules.
    pub fn remove_axis(&mut self, handle: FontHandle, tag_or_id: &str) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_axis")?;
        crate::model_ops::remove_axis_in_layer(&mut slot.layer, tag_or_id)
    }

    /// Reorder axes by tag or ID permutation, remapping feature-variation axisRules.
    pub fn reorder_axes(&mut self, handle: FontHandle, tags_or_ids: &[String]) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "reorder_axes")?;
        crate::model_ops::reorder_axes_in_layer(&mut slot.layer, tags_or_ids)
    }

    /// Update an axis's metadata (name, tag, min/default/max, hidden, map).
    pub fn update_axis(
        &mut self,
        handle: FontHandle,
        tag_or_id: &str,
        update: crate::model_ops::AxisUpdate,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "update_axis")?;
        crate::model_ops::update_axis_in_layer(&mut slot.layer, tag_or_id, update)
    }

    /// Add a named instance.
    pub fn add_instance(
        &mut self,
        handle: FontHandle,
        name: babelfont::I18NDictionary,
        location: &[(String, f64)],
        linked_style: Option<String>,
        requested_id: Option<String>,
    ) -> CoreResult<String> {
        let loc = crate::model_ops::parse_design_location(location)?;
        let slot = self.slot_mut_writable(handle, "add_instance")?;
        crate::model_ops::add_instance_in_layer(&mut slot.layer, name, loc, linked_style, requested_id)
    }

    /// Remove a named instance by ID.
    pub fn remove_instance(&mut self, handle: FontHandle, instance_id: &str) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_instance")?;
        crate::model_ops::remove_instance_in_layer(&mut slot.layer, instance_id)
    }

    /// Reorder named instances by ID permutation.
    pub fn reorder_instances(
        &mut self,
        handle: FontHandle,
        instance_ids: &[String],
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "reorder_instances")?;
        crate::model_ops::reorder_instances_in_layer(&mut slot.layer, instance_ids)
    }

    /// Update a named instance's name, location, and/or linked_style.
    pub fn update_instance(
        &mut self,
        handle: FontHandle,
        instance_id: &str,
        name: Option<babelfont::I18NDictionary>,
        location: Option<&[(String, f64)]>,
        linked_style: Option<Option<String>>,
    ) -> CoreResult<()> {
        let parsed_loc = match location {
            Some(entries) => Some(crate::model_ops::parse_design_location(entries)?),
            None => None,
        };
        let slot = self.slot_mut_writable(handle, "update_instance")?;
        crate::model_ops::update_instance_in_layer(
            &mut slot.layer,
            instance_id,
            name,
            parsed_loc,
            linked_style,
        )
    }

    /// Return whether Counterpunch manages automatic OpenType features on this font.
    pub fn counterpunch_manages_features(&self, handle: FontHandle) -> CoreResult<bool> {
        let fs = self.slot(handle)?.layer.format_specific();
        Ok(fs
            .get(crate::convert::AUTOMATIC_FEATURES_KEY)
            .and_then(|v| v.as_bool())
            .unwrap_or(false))
    }

    /// Enable or disable Counterpunch-managed automatic OpenType features.
    pub fn set_counterpunch_manages_features(
        &mut self,
        handle: FontHandle,
        enabled: bool,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_counterpunch_manages_features")?;
        slot.layer.format_specific_mut().insert(
            crate::convert::AUTOMATIC_FEATURES_KEY.to_string(),
            serde_json::Value::Bool(enabled),
        );
        Ok(())
    }

    /// Contextual positioning rules in the font’s feature code.
    pub fn positioning_rules(
        &self,
        handle: FontHandle,
    ) -> CoreResult<crate::contextual_positioning::PositioningRules> {
        Ok(crate::contextual_positioning::list_rules(&self.slot(handle)?.layer))
    }

    /// Feature classes a glyph is in, smallest first, with their sizes.
    pub fn feature_classes_with(
        &self,
        handle: FontHandle,
        glyph: &str,
    ) -> CoreResult<Vec<(String, usize)>> {
        Ok(crate::contextual_positioning::classes_with_glyph(&self.slot(handle)?.layer, glyph))
    }

    /// Places where the rules apply in runs of glyph names in logical order.
    pub fn match_positioning_rules(
        &self,
        handle: FontHandle,
        runs: &[Vec<SmolStr>],
    ) -> CoreResult<Vec<crate::contextual_positioning::RuleHit>> {
        Ok(crate::contextual_positioning::match_rules(&self.slot(handle)?.layer, runs))
    }

    /// Create, change or delete a contextual positioning rule. Returns the id of
    /// the rule, or `None` after a deletion.
    pub fn edit_positioning_rule(
        &mut self,
        handle: FontHandle,
        edit: &crate::contextual_positioning::RuleEdit,
    ) -> CoreResult<Option<String>> {
        let slot = self.slot_mut_writable(handle, "edit_positioning_rule")?;
        let plan = crate::contextual_positioning::plan_edit(&slot.layer, edit)?;
        crate::contextual_positioning::apply_plan(&mut slot.layer, &plan)?;
        Ok(plan.rule_id)
    }

    pub fn set_feature_class(
        &mut self,
        handle: FontHandle,
        name: &str,
        code: String,
        automatic: bool,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_feature_class")?;
        crate::model_ops::set_feature_class_in_layer(&mut slot.layer, name, code, automatic)
    }

    pub fn remove_feature_class(&mut self, handle: FontHandle, name: &str) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_feature_class")?;
        crate::model_ops::remove_feature_class_in_layer(&mut slot.layer, name)
    }

    pub fn rename_feature_class(
        &mut self,
        handle: FontHandle,
        old_name: &str,
        new_name: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "rename_feature_class")?;
        crate::model_ops::rename_feature_class_in_layer(&mut slot.layer, old_name, new_name)
    }

    pub fn set_feature_prefix(
        &mut self,
        handle: FontHandle,
        name: &str,
        code: String,
        automatic: bool,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_feature_prefix")?;
        crate::model_ops::set_feature_prefix_in_layer(&mut slot.layer, name, code, automatic)
    }

    pub fn remove_feature_prefix(&mut self, handle: FontHandle, name: &str) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_feature_prefix")?;
        crate::model_ops::remove_feature_prefix_in_layer(&mut slot.layer, name)
    }

    pub fn rename_feature_prefix(
        &mut self,
        handle: FontHandle,
        old_name: &str,
        new_name: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "rename_feature_prefix")?;
        crate::model_ops::rename_feature_prefix_in_layer(&mut slot.layer, old_name, new_name)
    }

    pub fn add_feature(
        &mut self,
        handle: FontHandle,
        tag: &str,
        code: String,
        automatic: bool,
        index: Option<usize>,
    ) -> CoreResult<usize> {
        let slot = self.slot_mut_writable(handle, "add_feature")?;
        crate::model_ops::add_feature_in_layer(&mut slot.layer, tag, code, automatic, index)
    }

    pub fn set_feature(
        &mut self,
        handle: FontHandle,
        index: usize,
        tag: Option<String>,
        code: Option<String>,
        automatic: Option<bool>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_feature")?;
        crate::model_ops::set_feature_in_layer(&mut slot.layer, index, tag, code, automatic)
    }

    pub fn remove_feature(&mut self, handle: FontHandle, index: usize) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "remove_feature")?;
        crate::model_ops::remove_feature_in_layer(&mut slot.layer, index)
    }

    pub fn reorder_features(&mut self, handle: FontHandle, indices: &[usize]) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "reorder_features")?;
        crate::model_ops::reorder_features_in_layer(&mut slot.layer, indices)
    }

    /// Resolve effective kerning value for `(first, second)` on `station_id`
    /// with `@group` fallback.
    pub fn resolve_kerning_pair(
        &self,
        handle: FontHandle,
        station_id: &str,
        first: &str,
        second: &str,
        rtl: bool,
    ) -> CoreResult<Option<f64>> {
        let layer = &self.slot(handle)?.layer;
        if !layer.stations().iter().any(|s| s.id == station_id) {
            return Err(CoreError::StationNotFound(station_id.to_string()));
        }
        Ok(crate::kerning::resolve_kerning(
            layer,
            station_id,
            first,
            second,
            rtl,
        ))
    }

    /// Delete a kerning group and remove all referencing LTR/RTL pairs across stations.
    pub fn delete_kerning_group(
        &mut self,
        handle: FontHandle,
        is_first: bool,
        group_name: &str,
    ) -> CoreResult<usize> {
        let slot = self.slot_mut_writable(handle, "delete_kerning_group")?;
        let removed =
            crate::model_ops::delete_kerning_group_in_layer(&mut slot.layer, is_first, group_name)?;
        Ok(removed)
    }

    /// Set glyph metadata fields (`category`, `exported`, `production_name`).
    pub fn set_glyph_metadata(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        category: Option<GlyphCategory>,
        exported: Option<bool>,
        production_name: Option<Option<String>>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_glyph_metadata")?;
        let glyph = slot
            .layer
            .get_glyph_mut(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        if let Some(cat) = category {
            glyph.category = cat;
        }
        if let Some(exp) = exported {
            glyph.exported = exp;
        }
        if let Some(pn) = production_name {
            glyph.production_name = pn.filter(|s| !s.is_empty()).map(SmolStr::new);
        }
        Ok(())
    }

    /// Set or clear a glyph-level metrics key (`side`: `"left"` or `"right"`).
    pub fn set_glyph_metrics_key(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        is_left: bool,
        key: Option<String>,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "set_glyph_metrics_key")?;
        let fs_key = if is_left {
            crate::metrics::GLYPH_METRIC_LEFT_KEY
        } else {
            crate::metrics::GLYPH_METRIC_RIGHT_KEY
        };
        {
            let glyph = slot
                .layer
                .get_glyph_mut(glyph_name)
                .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
            match key.filter(|s| !s.trim().is_empty()) {
                Some(k) => {
                    glyph
                        .format_specific
                        .insert(fs_key.to_string(), serde_json::Value::String(k));
                }
                None => {
                    glyph.format_specific.remove(fs_key);
                }
            }
        }
        let seeds = [SmolStr::new(glyph_name)];
        Self::run_automatics_for_glyphs(slot, &seeds, None);
        Ok(())
    }

    /// Set or clear a drawing-level metrics key (`is_left`: true for left, false for right).
    pub fn set_drawing_metrics_key(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        is_left: bool,
        key: Option<String>,
    ) -> CoreResult<()> {
        let fs_key = if is_left {
            crate::metrics::DRAWING_METRIC_LEFT_KEY
        } else {
            crate::metrics::DRAWING_METRIC_RIGHT_KEY
        };
        self.mutate_drawing(
            handle,
            "set_drawing_metrics_key",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                match key.filter(|s| !s.trim().is_empty()) {
                    Some(k) => {
                        drawing
                            .format_specific
                            .insert(fs_key.to_string(), serde_json::Value::String(k));
                    }
                    None => {
                        drawing.format_specific.remove(fs_key);
                    }
                }
                Ok(())
            },
        )
    }

    /// Resolve the effective metrics key (`=H`, `==+10`, etc.) for `drawing_id` on `side`.
    pub fn resolve_drawing_metrics_key(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        is_left: bool,
    ) -> CoreResult<Option<f64>> {
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        let side = if is_left {
            crate::metrics::SidebearingSide::Left
        } else {
            crate::metrics::SidebearingSide::Right
        };
        Ok(crate::recomposition::resolve_metrics_key_detailed(layer, glyph, drawing, side).value)
    }

    /// Update an existing guide on a station.
    pub fn update_station_guide(
        &mut self,
        handle: FontHandle,
        station_id: &str,
        guide_index: usize,
        x: Option<f64>,
        y: Option<f64>,
        angle: Option<f64>,
        name: Option<Option<String>>,
        color_json: Option<Option<serde_json::Value>>,
    ) -> CoreResult<()> {
        if let Some(v) = x {
            Self::validate_finite_coord(v, "guide x")?;
        }
        if let Some(v) = y {
            Self::validate_finite_coord(v, "guide y")?;
        }
        if let Some(v) = angle {
            Self::validate_finite_coord(v, "guide angle")?;
        }
        let parsed_color = match color_json {
            Some(Some(val)) => Some(Some(
                serde_json::from_value(val)
                    .map_err(|e| CoreError::InvalidArgument(format!("Invalid guide color: {e}")))?,
            )),
            Some(None) => Some(None),
            None => None,
        };
        let mut out_of_range = false;
        self.mutate_station(handle, station_id, "update_station_guide", |station| {
            let Some(guide) = station.guides.get_mut(guide_index) else {
                out_of_range = true;
                return;
            };
            if let Some(v) = x {
                guide.pos.x = v as f32;
            }
            if let Some(v) = y {
                guide.pos.y = v as f32;
            }
            if let Some(v) = angle {
                guide.pos.angle = v as f32;
            }
            if let Some(n) = name {
                guide.name = n.filter(|s| !s.is_empty());
            }
            if let Some(c) = parsed_color {
                guide.color = c;
            }
        })?;
        if out_of_range {
            return Err(CoreError::InvalidArgument(format!(
                "guide index {guide_index} out of range"
            )));
        }
        Ok(())
    }

    /// Update an existing guide on a drawing.
    pub fn update_drawing_guide(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        guide_index: usize,
        x: Option<f64>,
        y: Option<f64>,
        angle: Option<f64>,
        name: Option<Option<String>>,
        color_json: Option<Option<serde_json::Value>>,
    ) -> CoreResult<()> {
        if let Some(v) = x {
            Self::validate_finite_coord(v, "guide x")?;
        }
        if let Some(v) = y {
            Self::validate_finite_coord(v, "guide y")?;
        }
        if let Some(v) = angle {
            Self::validate_finite_coord(v, "guide angle")?;
        }
        let parsed_color = match color_json {
            Some(Some(val)) => Some(Some(
                serde_json::from_value(val)
                    .map_err(|e| CoreError::InvalidArgument(format!("Invalid guide color: {e}")))?,
            )),
            Some(None) => Some(None),
            None => None,
        };
        self.mutate_drawing(
            handle,
            "update_drawing_guide",
            glyph_name,
            drawing_id,
            false,
            |drawing| {
                let guide = drawing.guides.get_mut(guide_index).ok_or_else(|| {
                    CoreError::InvalidArgument(format!("guide index {guide_index} out of range"))
                })?;
                if let Some(v) = x {
                    guide.pos.x = v as f32;
                }
                if let Some(v) = y {
                    guide.pos.y = v as f32;
                }
                if let Some(v) = angle {
                    guide.pos.angle = v as f32;
                }
                if let Some(n) = name {
                    guide.name = n.filter(|s| !s.is_empty());
                }
                if let Some(c) = parsed_color {
                    guide.color = c;
                }
                Ok(())
            },
        )
    }

    /// Set or clear target anchor override on an automatic component.
    pub fn set_component_anchor(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        anchor: Option<String>,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "set_component_anchor",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let comp = Self::find_component_mut(drawing, shape_index)?;
                match anchor.filter(|s| !s.trim().is_empty()) {
                    Some(a) => {
                        comp.format_specific.insert(
                            crate::recomposition::COMPONENT_ANCHOR_KEY.to_string(),
                            serde_json::Value::String(a),
                        );
                    }
                    None => {
                        comp.format_specific
                            .remove(crate::recomposition::COMPONENT_ANCHOR_KEY);
                    }
                }
                Ok(())
            },
        )
    }

    /// Set `path.closed` and normalize node types.
    pub fn set_path_closed(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        closed: bool,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "set_path_closed",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?;
                path.closed = closed;
                crate::model_ops::normalize_path_nodes(path);
                Ok(())
            },
        )
    }

    /// Set `node.nodetype` and/or `node.smooth`.
    pub fn set_node_attributes(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        node_index: usize,
        nodetype: Option<NodeType>,
        smooth: Option<bool>,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "set_node_attributes",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?;
                let node = path.nodes.get_mut(node_index).ok_or_else(|| {
                    CoreError::NodeNotFound(format!("Node index {node_index} out of range"))
                })?;
                if let Some(nt) = nodetype {
                    node.nodetype = nt;
                }
                if let Some(sm) = smooth {
                    node.smooth = sm;
                }
                Ok(())
            },
        )
    }

    /// Reverse a path's contour direction.
    pub fn reverse_path(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "reverse_path",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?;
                crate::model_ops::reverse_path(path);
                Ok(())
            },
        )
    }

    /// Rotate a closed path so `node_index` becomes the start node.
    pub fn set_path_start_node(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        node_index: usize,
    ) -> CoreResult<()> {
        self.mutate_drawing(
            handle,
            "set_path_start_node",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let path = Self::find_path_mut(drawing, shape_index)?;
                crate::model_ops::set_path_start_node(path, node_index)
            },
        )
    }

    /// Apply a 2D affine transform `[xx, xy, yx, yy, dx, dy]` to one path.
    pub fn transform_path(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        shape_index: usize,
        affine: [f64; 6],
    ) -> CoreResult<()> {
        if !affine.iter().all(|v| v.is_finite()) {
            return Err(CoreError::InvalidArgument("Non-finite affine transform".into()));
        }
        self.mutate_drawing(
            handle,
            "transform_path",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                let affine = crate::model_ops::affine_for_stored(drawing, affine);
                let path = Self::find_path_mut(drawing, shape_index)?;
                crate::model_ops::transform_path(path, affine);
                Ok(())
            },
        )
    }

    /// Apply a 2D affine transform `[xx, xy, yx, yy, dx, dy]` to an entire drawing.
    pub fn transform_drawing(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        affine: [f64; 6],
    ) -> CoreResult<()> {
        if !affine.iter().all(|v| v.is_finite()) {
            return Err(CoreError::InvalidArgument("Non-finite affine transform".into()));
        }
        self.mutate_drawing(
            handle,
            "transform_drawing",
            glyph_name,
            drawing_id,
            true,
            |drawing| {
                crate::model_ops::transform_drawing(drawing, affine);
                Ok(())
            },
        )
    }

    /// Run a destructive path boolean operation on a drawing's paths.
    pub fn apply_drawing_boolean(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        op_name: &str,
        shape_indices: Option<&[usize]>,
    ) -> CoreResult<usize> {
        self.mutate_drawing(
            handle,
            "apply_drawing_boolean",
            glyph_name,
            drawing_id,
            true,
            |drawing| crate::model_ops::apply_drawing_boolean(drawing, op_name, shape_indices),
        )
    }

    /// Interpolate a glyph at a designspace location and return the resulting `Layer`.
    pub fn interpolate_glyph_drawing(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        location: &[(String, f64)],
    ) -> CoreResult<Layer> {
        let target_loc = crate::model_ops::parse_design_location(location)?;
        let font = self.slot(handle)?.layer.materialize_font(None);
        crate::layer::interpolation::interpolate_glyph_layer(&font, glyph_name, &target_loc, true)
            .map_err(CoreError::InvalidArgument)
    }

    /// Reinterpolate a single drawing from the glyph's sibling station drawings.
    pub fn reinterpolate_drawing(
        &mut self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
    ) -> CoreResult<()> {
        let slot = self.slot_mut_writable(handle, "reinterpolate_drawing")?;
        crate::model_ops::reinterpolate_drawing_in_layer(&mut slot.layer, glyph_name, drawing_id)?;
        let seeds = [SmolStr::new(glyph_name)];
        Self::run_automatics_for_glyphs(slot, &seeds, None);
        Ok(())
    }

    /// Measure `(lsb, rsb)` of a drawing at horizontal height `y`.
    pub fn drawing_sidebearings_at_height(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        y: f64,
    ) -> CoreResult<Option<(f64, f64)>> {
        if !y.is_finite() {
            return Err(CoreError::InvalidArgument("Non-finite height y".into()));
        }
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        let Some((min_x, max_x)) = crate::metrics::drawing_horizontal_slice_bounds(layer, drawing, y)
        else {
            return Ok(None);
        };
        Ok(Some((min_x, drawing.width as f64 - max_x)))
    }

    /// Compute all intersection points between a drawing's contours and a line segment.
    pub fn drawing_intersections_on_line(
        &self,
        handle: FontHandle,
        glyph_name: &str,
        drawing_id: &str,
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
    ) -> CoreResult<Vec<(f64, f64)>> {
        let layer = &self.slot(handle)?.layer;
        let glyph = layer
            .get_glyph(glyph_name)
            .ok_or_else(|| CoreError::GlyphNotFound(glyph_name.to_string()))?;
        let drawing = glyph
            .layers
            .iter()
            .find(|d| d.id.as_deref() == Some(drawing_id))
            .ok_or_else(|| CoreError::DrawingNotFound(drawing_id.to_string()))?;
        let paths: Vec<Path> = drawing
            .shapes
            .iter()
            .filter_map(|s| match s {
                Shape::Path(p) => Some(p.clone()),
                _ => None,
            })
            .collect();
        let hits = crate::path_ops::intersect_paths_with_line(
            &paths,
            kurbo::Point::new(x1, y1),
            kurbo::Point::new(x2, y2),
        );
        Ok(hits.into_iter().map(|h| (h.x, h.y)).collect())
    }

    /// Return names of all glyphs with incompatible outlines across stations.
    pub fn incompatible_glyph_names(&self, handle: FontHandle) -> CoreResult<Vec<String>> {
        let layer = &self.slot(handle)?.layer;
        Ok(crate::preflight::batch_outline_compatibility_summary(layer).incompatible_glyph_names)
    }

    /// Return names of all glyphs with wrong contour winding direction.
    pub fn wrong_contour_direction_glyph_names(&self, handle: FontHandle) -> CoreResult<Vec<String>> {
        let layer = &self.slot(handle)?.layer;
        Ok(crate::preflight::wrong_contour_direction_glyph_names(layer))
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
        Ok(())
    }

    /// Upsert a glyph from remote Y.Doc sync or sparse hydration (does not
    /// trigger undo or outbound collab ops).
    #[cfg(test)]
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
}

// ── Binary Cloud Protocol Decoders (CPK1 shard pack & live tail frames) ──────

const CPK1_MAGIC: &[u8; 4] = b"CPK1";
const CPK1_FRAME_SHARD: u8 = 1;
const CPK1_FRAME_RECEIPT: u8 = 2;
const CPK1_FRAME_ERROR: u8 = 3;
const CPK1_FRAME_END: u8 = 4;
const CPK1_FRAME_DEFERRED: u8 = 5;
const CPK1_DIGEST_BYTES: usize = 32;

/// Decode binary framed response from `GET /room/:id/shards/:path/live`.
pub fn decode_collab_live_frames(data: &[u8]) -> Result<Vec<Vec<u8>>, String> {
    let mut updates: Vec<Vec<u8>> = Vec::new();
    let mut pending_chunks: HashMap<String, (Vec<Option<Vec<u8>>>, usize)> = HashMap::new();
    let mut pos = 0usize;
    let n = data.len();
    while pos + 16 <= n {
        let frame_type = u32::from_be_bytes(data[pos..pos + 4].try_into().unwrap());
        let log_id = u64::from_be_bytes(data[pos + 4..pos + 12].try_into().unwrap());
        let payload_len = u32::from_be_bytes(data[pos + 12..pos + 16].try_into().unwrap()) as usize;
        pos += 16;
        let end = pos.saturating_add(payload_len);
        if end > n {
            return Err(format!(
                "Truncated collab live frame at byte {} (claimed {} bytes)",
                pos - 16,
                payload_len
            ));
        }
        let payload = &data[pos..end];
        pos = end;
        if frame_type == 2 && !payload.is_empty() {
            if payload.len() < 12 {
                return Err(format!(
                    "Collab live tail row {} shorter than 12-byte chunk header ({} bytes)",
                    log_id,
                    payload.len()
                ));
            }
            let chunk_index = u32::from_be_bytes(payload[0..4].try_into().unwrap()) as usize;
            let total_chunks_raw = u32::from_be_bytes(payload[4..8].try_into().unwrap()) as usize;
            let txn_len = u32::from_be_bytes(payload[8..12].try_into().unwrap()) as usize;
            let total_chunks = total_chunks_raw.max(1);
            if 12 + txn_len > payload.len() {
                return Err(format!(
                    "Collab live tail row {} txnLen {} exceeds payload length {}",
                    log_id,
                    txn_len,
                    payload.len()
                ));
            }
            if chunk_index >= total_chunks {
                return Err(format!(
                    "Collab live tail row {} has chunkIndex {} >= totalChunks {}",
                    log_id, chunk_index, total_chunks
                ));
            }
            let txn_id = String::from_utf8_lossy(&payload[12..12 + txn_len]).into_owned();
            let blob = &payload[12 + txn_len..];
            if total_chunks <= 1 {
                if !blob.is_empty() {
                    updates.push(blob.to_vec());
                }
            } else {
                let key = if txn_id.is_empty() {
                    log_id.to_string()
                } else {
                    txn_id
                };
                let entry = pending_chunks
                    .entry(key.clone())
                    .or_insert_with(|| (vec![None; total_chunks], 0));
                if entry.0[chunk_index].is_none() {
                    entry.0[chunk_index] = Some(blob.to_vec());
                    entry.1 += 1;
                }
                if entry.1 == total_chunks {
                    let (chunks, _) = pending_chunks.remove(&key).unwrap();
                    let mut assembled = Vec::new();
                    for c in chunks.into_iter().flatten() {
                        assembled.extend_from_slice(&c);
                    }
                    if !assembled.is_empty() {
                        updates.push(assembled);
                    }
                }
            }
        } else if frame_type == 3 {
            break;
        }
    }
    Ok(updates)
}

#[derive(Debug, Default)]
pub struct ParsedCpk1Pack {
    pub shards: HashMap<String, Vec<u8>>,
    pub receipts: HashMap<String, u64>,
    pub deferred: Vec<String>,
}

/// Parse a Counterpunch `CPK1` binary shard-pack response.
pub fn parse_cpk1_pack_with_receipts(data: &[u8]) -> Result<ParsedCpk1Pack, String> {
    if data.len() < 4 || &data[0..4] != CPK1_MAGIC {
        return Err(format!(
            "Invalid CPK1 pack response (header={:?})",
            &data[..data.len().min(4)]
        ));
    }
    let mut pos = 4usize;
    let n = data.len();
    let mut out = ParsedCpk1Pack::default();
    let mut saw_end = false;

    while pos + 8 <= n {
        let frame_type = data[pos];
        let flags = data[pos + 1];
        let id_len = u16::from_be_bytes([data[pos + 2], data[pos + 3]]) as usize;
        let payload_len =
            u32::from_be_bytes(data[pos + 4..pos + 8].try_into().unwrap()) as usize;
        pos += 8;
        let needed = id_len
            .saturating_add(CPK1_DIGEST_BYTES)
            .saturating_add(payload_len);
        if pos.saturating_add(needed) > n {
            return Err("Truncated CPK1 pack frame".to_string());
        }
        let shard_id = std::str::from_utf8(&data[pos..pos + id_len])
            .map_err(|e| format!("Invalid UTF-8 shard id in CPK1 pack: {e}"))?
            .to_string();
        pos += id_len + CPK1_DIGEST_BYTES;
        let payload = &data[pos..pos + payload_len];
        pos += payload_len;

        match frame_type {
            CPK1_FRAME_SHARD => {
                if (flags & 1) == 0 {
                    out.shards.insert(shard_id, payload.to_vec());
                }
            }
            CPK1_FRAME_RECEIPT => {
                if let Ok(info) = serde_json::from_slice::<serde_json::Value>(payload) {
                    if let Some(through) = info.get("throughLogId").and_then(|v| v.as_u64()) {
                        let sid = info
                            .get("shardId")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or(shard_id);
                        if !sid.is_empty() {
                            out.receipts.insert(sid, through);
                        }
                    }
                }
            }
            CPK1_FRAME_DEFERRED => {
                let info: serde_json::Value = serde_json::from_slice(payload)
                    .map_err(|e| format!("Invalid CPK1 deferred frame JSON: {e}"))?;
                if let Some(ids) = info.get("shardIds").and_then(|v| v.as_array()) {
                    for sid in ids {
                        if let Some(s) = sid.as_str() {
                            out.deferred.push(s.to_string());
                        }
                    }
                }
            }
            CPK1_FRAME_ERROR => {
                let err: serde_json::Value = serde_json::from_slice(payload)
                    .unwrap_or_else(|_| serde_json::Value::String(String::from_utf8_lossy(payload).into_owned()));
                return Err(format!("Collab pack error on shard {:?}: {}", shard_id, err));
            }
            CPK1_FRAME_END => {
                saw_end = true;
                break;
            }
            _ => {}
        }
    }
    if !saw_end {
        if pos < n {
            return Err("Truncated CPK1 pack frame header".to_string());
        }
        return Err("Truncated CPK1 pack stream: missing END frame".to_string());
    }
    if pos < n && data[pos..].iter().any(|&b| b != 0) {
        return Err("Unexpected trailing bytes after CPK1 pack END frame".to_string());
    }
    Ok(out)
}

/// Pure-Rust SHA-256 (FIPS 180-4) used by `encode_cpk1_seed_pack` with zero
/// extra crate dependencies.
fn sha256_digest(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(chunk[i * 4..i * 4 + 4].try_into().unwrap());
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// Encode `(shard_id, payload)` slices into a `CPK1` seed pack with SHA-256 frame digests.
pub fn encode_cpk1_seed_pack(shards: &[(&str, &[u8])]) -> Vec<u8> {
    let cap: usize = 4
        + 8
        + CPK1_DIGEST_BYTES
        + shards
            .iter()
            .map(|(id, p)| 8 + id.len() + CPK1_DIGEST_BYTES + p.len())
            .sum::<usize>();
    let mut buf = Vec::with_capacity(cap);
    buf.extend_from_slice(CPK1_MAGIC);
    for &(shard_id, payload) in shards {
        let id_bytes = shard_id.as_bytes();
        let digest = sha256_digest(payload);
        buf.push(CPK1_FRAME_SHARD);
        buf.push(0);
        buf.extend_from_slice(&(id_bytes.len() as u16).to_be_bytes());
        buf.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        buf.extend_from_slice(id_bytes);
        buf.extend_from_slice(&digest);
        buf.extend_from_slice(payload);
    }
    buf.push(CPK1_FRAME_END);
    buf.push(0);
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&0u32.to_be_bytes());
    buf.extend_from_slice(&[0u8; CPK1_DIGEST_BYTES]);
    buf
}

#[derive(Debug, Default)]
pub struct ParsedCpk1SeedResponse {
    pub receipts_json: HashMap<String, String>,
    pub deferred: Vec<String>,
}

/// Parse a `CPK1` response stream from `POST /room/:id/pack` (seed upload).
pub fn parse_cpk1_seed_response(data: &[u8]) -> Result<ParsedCpk1SeedResponse, String> {
    if data.len() < 4 || &data[0..4] != CPK1_MAGIC {
        return Err("Invalid CPK1 seed pack response (bad magic)".to_string());
    }
    let mut pos = 4usize;
    let n = data.len();
    let mut out = ParsedCpk1SeedResponse::default();
    let mut saw_end = false;
    while pos + 8 <= n {
        let frame_type = data[pos];
        let id_len = u16::from_be_bytes([data[pos + 2], data[pos + 3]]) as usize;
        let payload_len =
            u32::from_be_bytes(data[pos + 4..pos + 8].try_into().unwrap()) as usize;
        pos += 8;
        let needed = id_len
            .saturating_add(CPK1_DIGEST_BYTES)
            .saturating_add(payload_len);
        if pos.saturating_add(needed) > n {
            return Err("Truncated CPK1 seed pack response frame".to_string());
        }
        let shard_id = std::str::from_utf8(&data[pos..pos + id_len])
            .map_err(|e| format!("Invalid UTF-8 shard id in CPK1 seed response: {e}"))?
            .to_string();
        pos += id_len + CPK1_DIGEST_BYTES;
        let payload = &data[pos..pos + payload_len];
        pos += payload_len;
        match frame_type {
            CPK1_FRAME_END => {
                saw_end = true;
                break;
            }
            CPK1_FRAME_RECEIPT => {
                let text = std::str::from_utf8(payload).unwrap_or("{}");
                let sid = serde_json::from_str::<serde_json::Value>(text)
                    .ok()
                    .and_then(|v| {
                        v.get("shardId")
                            .and_then(|s| s.as_str())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .unwrap_or(shard_id);
                if !sid.is_empty() {
                    out.receipts_json.insert(sid, text.to_string());
                }
            }
            CPK1_FRAME_DEFERRED => {
                if let Ok(info) = serde_json::from_slice::<serde_json::Value>(payload) {
                    if let Some(arr) = info.get("shardIds").and_then(|v| v.as_array()) {
                        for item in arr {
                            if let Some(s) = item.as_str() {
                                out.deferred.push(s.to_string());
                            }
                        }
                    }
                }
            }
            CPK1_FRAME_ERROR => {
                let info = serde_json::from_slice::<serde_json::Value>(payload).ok();
                let msg = info
                    .as_ref()
                    .and_then(|v| v.get("error").and_then(|e| e.as_str()))
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        format!("Seed pack error on {}", if shard_id.is_empty() { "pack" } else { &shard_id })
                    });
                let code = info
                    .as_ref()
                    .and_then(|v| v.get("code").and_then(|c| c.as_str()));
                return Err(match code {
                    Some(c) if !c.is_empty() => format!("{msg} ({c})"),
                    _ => msg,
                });
            }
            _ => {}
        }
    }
    if !saw_end {
        if pos < n {
            return Err("Truncated CPK1 seed pack response frame header".to_string());
        }
        return Err("Truncated CPK1 seed pack response stream: missing END frame".to_string());
    }
    if pos < n && data[pos..].iter().any(|&b| b != 0) {
        return Err("Unexpected trailing bytes after CPK1 seed response END frame".to_string());
    }
    Ok(out)
}

#[cfg(test)]
mod cpk1_protocol_tests {
    use super::*;

    fn push_cpk1_frame(buf: &mut Vec<u8>, frame_type: u8, shard_id: &str, payload: &[u8]) {
        let id_bytes = shard_id.as_bytes();
        buf.push(frame_type);
        buf.push(0);
        buf.extend_from_slice(&(id_bytes.len() as u16).to_be_bytes());
        buf.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        buf.extend_from_slice(id_bytes);
        buf.extend_from_slice(&[0u8; CPK1_DIGEST_BYTES]);
        buf.extend_from_slice(payload);
    }

    #[test]
    fn ct1_cpk1_decodes_receipt_frame_2_and_deferred_frame_5() {
        let mut buf = Vec::new();
        buf.extend_from_slice(CPK1_MAGIC);
        push_cpk1_frame(&mut buf, 1, "font-core", b"core-bytes");
        push_cpk1_frame(
            &mut buf,
            2,
            "font-core",
            br#"{"shardId":"font-core","throughLogId":42}"#,
        );
        push_cpk1_frame(
            &mut buf,
            5,
            "",
            br#"{"shardIds":["glyph:A","glyph:B"]}"#,
        );
        push_cpk1_frame(&mut buf, 4, "", &[]);

        let parsed =
            parse_cpk1_pack_with_receipts(&buf).expect("CT-1: CPK1 pack should parse cleanly");
        assert_eq!(
            parsed.shards.get("font-core").map(Vec::as_slice),
            Some(&b"core-bytes"[..])
        );
        assert_eq!(parsed.receipts.get("font-core").copied(), Some(42));
        assert_eq!(
            parsed.deferred,
            vec!["glyph:A".to_string(), "glyph:B".to_string()]
        );
    }

    #[test]
    fn ct1_cpk1_pack_rejects_missing_end_and_truncated_trailing_bytes() {
        // 1. Valid shard frame but missing CPK1_FRAME_END.
        let mut missing_end = Vec::new();
        missing_end.extend_from_slice(CPK1_MAGIC);
        push_cpk1_frame(&mut missing_end, CPK1_FRAME_SHARD, "font-core", b"core");
        assert!(
            parse_cpk1_pack_with_receipts(&missing_end).is_err(),
            "CT-1: pack stream without END frame must fail"
        );

        // 2. Truncated partial frame header (< 8 bytes) before END.
        let mut partial_hdr = missing_end.clone();
        partial_hdr.extend_from_slice(&[CPK1_FRAME_END, 0, 0]);
        assert!(
            parse_cpk1_pack_with_receipts(&partial_hdr).is_err(),
            "CT-1: pack stream with truncated header bytes must fail"
        );

        // 3. Valid END frame followed by non-zero trailing garbage bytes.
        let mut trailing = missing_end.clone();
        push_cpk1_frame(&mut trailing, CPK1_FRAME_END, "", &[]);
        trailing.extend_from_slice(&[1, 2, 3]);
        assert!(
            parse_cpk1_pack_with_receipts(&trailing).is_err(),
            "CT-1: pack stream with trailing non-zero bytes after END must fail"
        );
    }

    #[test]
    fn ct1_cpk1_seed_response_rejects_missing_end_and_truncated_trailing_bytes() {
        let mut missing_end = Vec::new();
        missing_end.extend_from_slice(CPK1_MAGIC);
        push_cpk1_frame(
            &mut missing_end,
            CPK1_FRAME_RECEIPT,
            "font-core",
            br#"{"shardId":"font-core","throughLogId":7}"#,
        );
        assert!(
            parse_cpk1_seed_response(&missing_end).is_err(),
            "CT-1: seed response without END frame must fail"
        );

        let mut partial_hdr = missing_end.clone();
        partial_hdr.extend_from_slice(&[CPK1_FRAME_RECEIPT, 0, 0, 4]);
        assert!(
            parse_cpk1_seed_response(&partial_hdr).is_err(),
            "CT-1: seed response with truncated header bytes must fail"
        );

        let mut valid_with_end = missing_end.clone();
        push_cpk1_frame(&mut valid_with_end, CPK1_FRAME_END, "", &[]);
        let ok = parse_cpk1_seed_response(&valid_with_end)
            .expect("CT-1: well-formed seed response with END frame must parse");
        assert!(ok.receipts_json.contains_key("font-core"));

        let mut trailing = valid_with_end;
        trailing.extend_from_slice(&[0xFF, 0x01]);
        assert!(
            parse_cpk1_seed_response(&trailing).is_err(),
            "CT-1: seed response with trailing non-zero bytes after END must fail"
        );
    }

    #[test]
    fn cw10_direct_lsb_and_width_preserve_self_metrics_keys_and_cascade_to_dependents() {
        use crate::metrics::{GLYPH_METRIC_LEFT_KEY, GLYPH_METRIC_RIGHT_KEY};
        use babelfont::{Font, Glyph, Layer, LayerType, Master, Node, NodeType, Path, Shape};

        let make_rect_glyph = |name: &str, x0: f64, x1: f64, width: f32| -> Glyph {
            let mut g = Glyph::new(name);
            let mut d = Layer::new(width);
            d.id = Some("m1".to_string());
            d.master = LayerType::DefaultForMaster("m1".to_string());
            d.shapes.push(Shape::Path(Path {
                nodes: vec![
                    Node {
                        x: x0,
                        y: 0.0,
                        nodetype: NodeType::Line,
                        smooth: false,
                        ..Default::default()
                    },
                    Node {
                        x: x1,
                        y: 0.0,
                        nodetype: NodeType::Line,
                        smooth: false,
                        ..Default::default()
                    },
                    Node {
                        x: x1,
                        y: 500.0,
                        nodetype: NodeType::Line,
                        smooth: false,
                        ..Default::default()
                    },
                    Node {
                        x: x0,
                        y: 500.0,
                        nodetype: NodeType::Line,
                        smooth: false,
                        ..Default::default()
                    },
                ],
                closed: true,
                ..Default::default()
            }));
            g.layers.push(d);
            g
        };

        let mut font = Font::new();
        font.masters
            .push(Master::new("Regular", "m1", Default::default()));

        // Base `l`: lsb = 60, rsb = 60, width = 220 (rect 60..160)
        font.glyphs.push(make_rect_glyph("l", 60.0, 160.0, 220.0));

        // `n` has metrics keys `=l` on both sides (lsb = 60, rsb = 60, width = 500, rect 60..440)
        let mut g_n = make_rect_glyph("n", 60.0, 440.0, 500.0);
        g_n.format_specific
            .insert(GLYPH_METRIC_LEFT_KEY.to_string(), serde_json::json!("=l"));
        g_n.format_specific
            .insert(GLYPH_METRIC_RIGHT_KEY.to_string(), serde_json::json!("=l"));
        font.glyphs.push(g_n);

        // `m` depends on `n` via `=n` on both sides (lsb = 60, rsb = 60, width = 700, rect 60..640)
        let mut g_m = make_rect_glyph("m", 60.0, 640.0, 700.0);
        g_m.format_specific
            .insert(GLYPH_METRIC_LEFT_KEY.to_string(), serde_json::json!("=n"));
        g_m.format_specific
            .insert(GLYPH_METRIC_RIGHT_KEY.to_string(), serde_json::json!("=n"));
        font.glyphs.push(g_m);

        let mut arena = crate::SessionArena::new();
        let h = arena.open_font(font, FontOpenOptions::live_editable(true));

        // 1. Direct set_drawing_lsb on `n`: must stick at 85 (not revert to l's 60) AND cascade to `m`.
        arena
            .set_drawing_lsb(h, "n", "m1", 85.0)
            .expect("set_drawing_lsb should succeed");
        assert_eq!(arena.drawing_lsb(h, "n", "m1").unwrap(), 85.0);
        assert_eq!(arena.drawing_lsb(h, "m", "m1").unwrap(), 85.0);

        let report = arena.dirty_report(h).unwrap();
        assert!(
            report.modified_glyphs.contains("n"),
            "CW-10: dirty_report must include n"
        );
        assert!(
            report.modified_glyphs.contains("m"),
            "CW-10: dirty_report must include cascaded dependent m"
        );

        // 2. Direct set_drawing_width on `n`: must stick at 560 (rsb becomes 95) AND cascade rsb to `m`.
        arena
            .set_drawing_width(h, "n", "m1", 560.0)
            .expect("set_drawing_width should succeed");
        assert_eq!(
            arena.layer(h).unwrap().get_glyph("n").unwrap().layers[0].width,
            560.0
        );
        let n_rsb = arena.drawing_rsb(h, "n", "m1").unwrap();
        let m_rsb = arena.drawing_rsb(h, "m", "m1").unwrap();
        assert_eq!(n_rsb, 95.0);
        assert_eq!(m_rsb, 95.0);
    }
}

#[cfg(all(test, feature = "ydoc"))]
mod cloud_pull_merge_tests {
    use super::*;
    use yrs::{Any, ArrayPrelim, Doc, Map as YMapTrait, ReadTxn, Transact, WriteTxn};

    #[test]
    fn ct39_renamed_glyphs_keep_their_shards_and_font_deps_rows() {
        let glyph = |name: &str, shapes: serde_json::Value| {
            serde_json::json!({
                "name": name, "category": "Base", "codepoints": [], "exported": true,
                "layers": [{
                    "id": "m1", "width": 500, "shapes": shapes,
                    "master": { "type": "DefaultForMaster", "master": "m1" }
                }]
            })
        };
        let font: Font = serde_json::from_value(serde_json::json!({
            "upm": 1000, "version": [1, 0], "date": "2026-01-01T00:00:00Z",
            "axes": [], "instances": [], "names": {},
            "masters": [{ "id": "m1", "name": { "dflt": "R" }, "location": {},
                "metrics": {}, "kerning": {}, "guides": [] }],
            "features": { "classes": {}, "prefixes": {}, "features": [] },
            "glyphs": [
                glyph("A", serde_json::json!([])),
                glyph("B", serde_json::json!([{ "id": "c", "reference": "A" }])),
                glyph("C", serde_json::json!([]))
            ]
        }))
        .unwrap();
        let (_, shards) = crate::ydoc::CloudRoomState::seed_from_font(&font, None).unwrap();
        let refs: Vec<(&str, &[u8])> =
            shards.iter().map(|(id, bytes)| (id.as_str(), bytes.as_slice())).collect();
        let mut arena = SessionArena::new();
        let h = arena.open_cloud_document_set(&refs, false).unwrap();
        let shard = |arena: &SessionArena, name: &str| {
            let state = arena.slot(h).unwrap().cloud_state.as_ref().unwrap();
            state.shard_id_for_glyph(name)
        };
        let (a, c) = (shard(&arena, "A"), shard(&arena, "C"));
        let (shard_a, shard_c) = (a.clone(), c.clone());

        // `A` and `C` swap names, then `C` (once `A`) gets a new one.
        let pair = |old: &str, new: &str| (old.to_string(), new.to_string());
        arena.rename_glyphs(h, &[pair("A", "C"), pair("C", "A")]).unwrap();
        arena.rename_glyphs(h, &[pair("C", "D")]).unwrap();
        assert_eq!((shard(&arena, "D"), shard(&arena, "A"), shard(&arena, "C")), (a, c, None));

        // The same made in a clone, and brought back twice.
        let clone = arena.copy_font(h, None).unwrap();
        arena.rename_glyphs(clone, &[pair("A", "D"), pair("D", "A")]).unwrap();
        arena.rename_glyphs(clone, &[pair("B", "E")]).unwrap();
        let b = shard(&arena, "B");
        for _ in 0..2 {
            arena.apply_delta(h, clone).unwrap();
            let now = (shard(&arena, "A"), shard(&arena, "D"), shard(&arena, "E"));
            assert_eq!(now, (shard_a.clone(), shard_c.clone(), b.clone()));
        }
        arena.rename_glyphs(h, &[pair("A", "D"), pair("D", "A"), pair("E", "B")]).unwrap();
        let inputs = crate::convert::ConvertToCounterpunchInputs {
            extra_renames: [pair("B", "F")].into(),
            ..Default::default()
        };
        arena.convert_to_counterpunch(h, &Default::default(), &inputs).unwrap();
        assert_eq!(shard(&arena, "F"), b);
        arena.rename_glyphs(h, &[pair("F", "B")]).unwrap();

        let updates = arena.export_cloud_push_updates(h).unwrap();
        assert!(!updates.iter().any(|(id, _)| id == "font-deps"));
        arena.commit_cloud_push(h).unwrap();
        let mut reopened: Vec<(&str, &[u8])> = refs;
        reopened.extend(updates.iter().map(|(id, bytes)| (id.as_str(), bytes.as_slice())));
        let (_, back) = crate::ydoc::CloudRoomState::from_document_set(&reopened).unwrap();
        let names: Vec<&str> = back.glyphs.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, ["D", "B", "A"]);
    }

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


pub mod sparse_save {
// Sparse in-place package save planner and writer for `.ufo`, `.designspace`,
// and `.glyphspackage`.
//
// Uses `FontLayer::dirty_report()` to identify the exact minimal set of files
// to write or unlink so untouched files keep their contents and mtimes intact
// for swift GUI editor reloads and clean git diffs.

use crate::error::{CoreError, CoreResult};
use crate::layer::DirtyReport;
use babelfont::Font;
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
use std::path::Path;

/// Package format family supported for sparse in-place saves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PackageFormat {
    Ufo,
    Designspace,
    GlyphsPackage,
}

impl PackageFormat {
    /// Detect package format from a filesystem path extension.
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "ufo" => Some(Self::Ufo),
            "designspace" => Some(Self::Designspace),
            "glyphspackage" => Some(Self::GlyphsPackage),
            _ => None,
        }
    }
}

/// Minimal file-level write/delete plan derived from a `DirtyReport`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SparseSavePlan {
    /// Glyph names whose `.glif` / `.glyph` files must be written.
    pub write_glyphs: Vec<SmolStr>,
    /// Glyph names whose `.glif` / `.glyph` files must be unlinked.
    pub delete_glyphs: Vec<SmolStr>,
    /// Metadata files (e.g. `fontinfo.plist`, `kerning.plist`, `groups.plist`,
    /// `features.fea`, `contents.plist`, `order.plist`) that must be rewritten.
    pub write_metadata_files: Vec<String>,
}

impl SparseSavePlan {
    pub fn is_empty(&self) -> bool {
        self.write_glyphs.is_empty()
            && self.delete_glyphs.is_empty()
            && self.write_metadata_files.is_empty()
    }
}

/// Compute the minimal set of package files to write/unlink for `dirty`.
pub fn plan_sparse_package_save(dirty: &DirtyReport, format: PackageFormat) -> SparseSavePlan {
    let mut plan = SparseSavePlan {
        write_glyphs: dirty.modified_glyphs.iter().cloned().collect(),
        delete_glyphs: dirty.deleted_glyphs.iter().cloned().collect(),
        write_metadata_files: Vec::new(),
    };

    match format {
        PackageFormat::GlyphsPackage => {
            if dirty.glyph_order_dirty
                || !dirty.modified_glyphs.is_empty()
                || !dirty.deleted_glyphs.is_empty()
            {
                plan.write_metadata_files.push("order.plist".to_string());
            }
            if dirty.font_info_dirty
                || dirty.names_dirty
                || dirty.stations_dirty
                || dirty.axes_dirty
                || dirty.instances_dirty
                || dirty.features_dirty
                || dirty.kerning_groups_dirty
                || dirty.format_specific_dirty
            {
                plan.write_metadata_files.push("fontinfo.plist".to_string());
            }
        }
        PackageFormat::Ufo | PackageFormat::Designspace => {
            if dirty.glyph_order_dirty
                || !dirty.modified_glyphs.is_empty()
                || !dirty.deleted_glyphs.is_empty()
            {
                plan.write_metadata_files
                    .push("glyphs/contents.plist".to_string());
                plan.write_metadata_files.push("lib.plist".to_string());
            }
            if dirty.font_info_dirty || dirty.names_dirty || dirty.stations_dirty {
                plan.write_metadata_files.push("fontinfo.plist".to_string());
            }
            if dirty.stations_dirty {
                plan.write_metadata_files.push("kerning.plist".to_string());
            }
            if dirty.kerning_groups_dirty {
                plan.write_metadata_files.push("groups.plist".to_string());
            }
            if dirty.features_dirty {
                plan.write_metadata_files.push("features.fea".to_string());
            }
            if dirty.format_specific_dirty
                && !plan.write_metadata_files.iter().any(|f| f == "lib.plist")
            {
                plan.write_metadata_files.push("lib.plist".to_string());
            }
            if matches!(format, PackageFormat::Designspace)
                && (dirty.axes_dirty || dirty.stations_dirty || dirty.instances_dirty)
            {
                plan.write_metadata_files.push("designspace".to_string());
            }
        }
    }

    plan
}

/// Save `font` in place over the package it was opened from, where `base` is
/// the font as it was opened. Only files that the edits change are written or
/// deleted; every other one keeps its bytes and mtime.
pub fn save_package_sparse_in_place(
    font: &Font,
    base: &Font,
    dirty: &DirtyReport,
    target: &Path,
) -> CoreResult<SparseSavePlan> {
    let format = PackageFormat::from_path(target).ok_or_else(|| {
        CoreError::Io(format!(
            "Not a supported package format: {}",
            target.display()
        ))
    })?;
    let plan = plan_sparse_package_save(dirty, format);
    if !plan.is_empty() {
        babelfont::convertors::folder_source::save(font, Some(base), target)
            .map_err(|e| CoreError::Io(format!("Failed to save {}: {e}", target.display())))?;
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_sparse_package_save_includes_lib_plist_for_format_specific_dirty() {
        let mut dirty = DirtyReport::default();
        dirty.format_specific_dirty = true;

        for format in [PackageFormat::Ufo, PackageFormat::Designspace] {
            let plan = plan_sparse_package_save(&dirty, format);
            assert_eq!(plan.write_metadata_files, vec!["lib.plist".to_string()]);
        }

        // Must not duplicate `lib.plist` when `glyph_order_dirty` also requests it.
        dirty.glyph_order_dirty = true;
        for format in [PackageFormat::Ufo, PackageFormat::Designspace] {
            let plan = plan_sparse_package_save(&dirty, format);
            assert_eq!(
                plan.write_metadata_files
                    .iter()
                    .filter(|f| f.as_str() == "lib.plist")
                    .count(),
                1
            );
        }
    }

    #[test]
    fn cw62_expand_strokes_preserves_delta_dirty_shards_and_fork_lineage() {
        use crate::session::{FontOpenOptions, SessionArena};
        let mut font = babelfont::Font::new();
        font.upm = 1000;
        let mut m1 = babelfont::Master::new("Regular", "m1", babelfont::DesignLocation::new());
        m1.id = "m1".to_string();
        font.masters.push(m1);

        // Stroked open path on glyph A (`com.schriftgestalt.Glyphs.strokeWidth` triggers ExpandStrokes).
        let mut g_a = babelfont::Glyph::new("A");
        let mut l_a = babelfont::Layer::new(500.0);
        l_a.id = Some("m1".to_string());
        l_a.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        let mut stroke_path = babelfont::Path {
            nodes: vec![
                babelfont::Node { x: 100.0, y: 0.0, nodetype: babelfont::NodeType::Move, smooth: false, ..Default::default() },
                babelfont::Node { x: 100.0, y: 500.0, nodetype: babelfont::NodeType::Line, smooth: false, ..Default::default() },
            ],
            closed: false,
            ..Default::default()
        };
        stroke_path.format_specific.insert(
            "com.schriftgestalt.Glyphs.attr".to_string(),
            serde_json::json!({ "strokeWidth": 40 }),
        );
        l_a.shapes.push(babelfont::Shape::Path(stroke_path));
        g_a.layers.push(l_a);
        font.glyphs.push(g_a);

        // Untouched glyph B.
        let mut g_b = babelfont::Glyph::new("B");
        let mut l_b = babelfont::Layer::new(400.0);
        l_b.id = Some("m1".to_string());
        l_b.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        g_b.layers.push(l_b);
        font.glyphs.push(g_b);

        let mut arena = crate::SessionArena::new();
        let h_root = arena.open_font(font, FontOpenOptions::speculative_clone(false));
        // Fork handle + make an earlier edit on B so we verify fork lineage & prior delta survive.
        let h_fork = arena.copy_font(h_root, None).expect("fork handle");
        arena.set_drawing_width(h_fork, "B", "m1", 450.0).expect("edit B width");
        arena.expand_strokes(h_fork, false).expect("expand_strokes");

        let dirty = arena.dirty_report(h_fork).expect("dirty_report");
        assert!(
            dirty.modified_glyphs.iter().any(|g| g == "B"),
            "CW-62: prior delta on B must survive expand_strokes"
        );
        assert!(
            dirty.modified_glyphs.iter().any(|g| g == "A"),
            "CW-62: stroked glyph A must be marked dirty after expand_strokes"
        );

        // Applying fork back to root must succeed (FontParent lineage intact!).
        arena.apply_delta(h_root, h_fork).expect("CW-62: apply_delta must preserve fork lineage");
        let root_font = arena.materialize_font(h_root, None).unwrap();
        assert_eq!(root_font.glyphs.get("B").unwrap().layers[0].width, 450.0);
    }

    #[test]
    fn cw93_set_drawing_lsb_shifts_linked_background_drawing() {
        use crate::session::{FontOpenOptions, SessionArena};
        let mut font = babelfont::Font::new();
        let mut m = babelfont::Master::new("Regular", "m1", babelfont::DesignLocation::new());
        m.id = "m1".to_string();
        font.masters.push(m);

        let mut g = babelfont::Glyph::new("A");
        let mut fg = babelfont::Layer::new(500.0);
        fg.id = Some("m1".to_string());
        fg.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        fg.background_layer_id = Some("m1_bg".to_string());
        fg.shapes.push(babelfont::Shape::Path(babelfont::Path {
            nodes: vec![
                babelfont::Node { x: 50.0, y: 0.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                babelfont::Node { x: 250.0, y: 0.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                babelfont::Node { x: 250.0, y: 500.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: true,
            ..Default::default()
        }));
        let mut bg = babelfont::Layer::new(500.0);
        bg.id = Some("m1_bg".to_string());
        bg.master = babelfont::LayerType::AssociatedWithMaster("m1".to_string());
        bg.is_background = true;
        bg.shapes.push(babelfont::Shape::Path(babelfont::Path {
            nodes: vec![
                babelfont::Node { x: 60.0, y: 10.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
                babelfont::Node { x: 260.0, y: 10.0, nodetype: babelfont::NodeType::Line, smooth: false, id: None, format_specific: Default::default() },
            ],
            closed: false,
            ..Default::default()
        }));
        g.layers.push(fg);
        g.layers.push(bg);
        font.glyphs.push(g);

        let mut arena = crate::SessionArena::new();
        let h = arena.open_font(font, FontOpenOptions::speculative_clone(true));
        // Current LSB is 50; target 80 -> dx = +30.
        arena.set_drawing_lsb(h, "A", "m1", 80.0).unwrap();
        let out = arena.materialize_font(h, None).unwrap();
        let out_g = out.glyphs.get("A").unwrap();
        let bg_layer = out_g.layers.iter().find(|l| l.id.as_deref() == Some("m1_bg")).unwrap();
        let bg_off = crate::metrics::drawing_offset(bg_layer);
        assert_eq!(bg_off, 30.0, "CW-93: background drawing offset must shift by +30");
        if let babelfont::Shape::Path(p) = &bg_layer.shapes[0] {
            assert_eq!(
                p.nodes[0].x + bg_off,
                90.0,
                "CW-93: background drawing visual x must shift by +30"
            );
            assert_eq!(p.nodes[1].x + bg_off, 290.0);
        } else {
            panic!("expected path in background drawing");
        }
    }

    #[test]
    fn cw98_set_feature_variation_axis_rules_preserves_sibling_attribute_keys() {
        use crate::session::{FontOpenOptions, SessionArena};
        let mut font = babelfont::Font::new();
        let mut m = babelfont::Master::new("Regular", "m1", babelfont::DesignLocation::new());
        m.id = "m1".to_string();
        font.masters.push(m);

        let mut g = babelfont::Glyph::new("A");
        let mut fv = babelfont::Layer::new(500.0);
        fv.id = Some("fv1".to_string());
        fv.master = babelfont::LayerType::AssociatedWithMaster("m1".to_string());
        fv.format_specific.insert(
            babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY.to_string(),
            serde_json::json!({
                "axisRules": [{"min": 500, "max": 900}],
                "coordinates": {"wght": 700},
                "color": true,
                "scale": [1.0, 1.0],
                "reverse": true
            }),
        );
        let old_family_id = serde_json::to_string(fv.feature_variation_rules().unwrap()).unwrap();
        g.layers.push(fv);
        font.glyphs.push(g);

        let mut arena = crate::SessionArena::new();
        let h = arena.open_font(font, FontOpenOptions::speculative_clone(false));
        let new_rules = vec![serde_json::json!({"min": 600, "max": 1000})];
        arena
            .set_feature_variation_axis_rules(h, "A", &old_family_id, new_rules.clone())
            .unwrap();

        let out = arena.materialize_font(h, None).unwrap();
        let attrs = out
            .glyphs
            .get("A")
            .unwrap()
            .layers[0]
            .format_specific
            .get(babelfont::FEATURE_VARIATION_ATTRIBUTES_KEY)
            .unwrap()
            .as_object()
            .unwrap();
        assert_eq!(attrs.get("axisRules"), Some(&serde_json::Value::Array(new_rules)));
        assert_eq!(attrs.get("coordinates"), Some(&serde_json::json!({"wght": 700})));
        assert_eq!(attrs.get("color"), Some(&serde_json::json!(true)));
        assert_eq!(attrs.get("scale"), Some(&serde_json::json!([1.0, 1.0])));
        assert_eq!(attrs.get("reverse"), Some(&serde_json::json!(true)));
    }

    #[test]
    fn cw159_expand_strokes_expands_pen_only_path_without_glyphs_attr() {
        let mut font = babelfont::Font::new();
        let m1 = babelfont::Master::new("Regular", "M1", Default::default());
        font.masters.push(m1);

        let mut g = babelfont::Glyph::new("A");
        let mut layer = babelfont::Layer::new(500.0);
        layer.id = Some("M1".to_string());
        layer.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        let mut path = babelfont::Path {
            nodes: vec![
                babelfont::Node {
                    x: 100.0,
                    y: 100.0,
                    nodetype: babelfont::NodeType::Move,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                },
                babelfont::Node {
                    x: 400.0,
                    y: 100.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    format_specific: Default::default(),
                    id: None,
                },
            ],
            closed: false,
            format_specific: Default::default(),
            id: None,
        };
        // Pen-only format_specific key (no `com.schriftgestalt.Glyphs.attr`).
        path.format_specific.insert(
            "com.counterpunch.pen".to_string(),
            serde_json::json!({
                "nib": { "width": 40.0, "height": 20.0, "angle": 0.0 }
            }),
        );
        layer.shapes.push(babelfont::Shape::Path(path));
        g.layers.push(layer);
        font.glyphs.push(g);

        let mut arena = crate::SessionArena::new();
        let h = arena.open_font(font, crate::FontOpenOptions::speculative_clone(false));
        arena.expand_strokes(h, false).unwrap();

        let out = arena.materialize_font(h, None).unwrap();
        let out_layer = &out.glyphs.get("A").unwrap().layers[0];
        let expanded_closed_path = out_layer.shapes.iter().any(|s| match s {
            babelfont::Shape::Path(p) => p.closed && p.nodes.len() >= 4,
            _ => false,
        });
        assert!(
            expanded_closed_path,
            "CW-159: Pen-only path without com.schriftgestalt.Glyphs.attr must be expanded"
        );
    }

    #[test]
    fn cw261_session_validates_finite_and_canonicalizes_neg_zero() {
        let mut font = babelfont::Font::new();
        let mut g = babelfont::Glyph::new("A");
        let mut l = babelfont::Layer::new(500.0);
        l.id = Some("M1".to_string());
        l.shapes.push(babelfont::Shape::Path(babelfont::Path {
            nodes: vec![babelfont::Node {
                x: 10.0,
                y: 20.0,
                nodetype: babelfont::NodeType::Line,
                smooth: false,
                format_specific: Default::default(),
                id: None,
            }],
            closed: true,
            format_specific: Default::default(),
            id: None,
        }));
        l.shapes.push(babelfont::Shape::Component(babelfont::Component {
            reference: "B".into(),
            ..Default::default()
        }));
        l.anchors.push(babelfont::Anchor {
            x: 1.0,
            y: 2.0,
            name: "top".to_string(),
            format_specific: Default::default(),
            id: None,
        });
        g.layers.push(l);
        font.glyphs.push(g);

        let mut arena = crate::SessionArena::new();
        let h = arena.open_font(font, crate::FontOpenOptions::speculative_clone(false));

        assert!(arena.set_drawing_width(h, "A", "M1", 1e39).is_err());
        assert!(arena.set_node_position(h, "A", "M1", 0, 0, f64::NAN, 0.0).is_err());
        assert!(arena
            .insert_node(h, "A", "M1", 0, 0, f64::INFINITY, 0.0, babelfont::NodeType::Line, false)
            .is_err());
        assert!(arena
            .update_anchor(h, "A", "M1", 0, Some(f64::NAN), None, None)
            .is_err());
        assert!(arena
            .add_anchor(h, "A", "M1", 0.0, f64::NEG_INFINITY, "bot".to_string())
            .is_err());
        assert!(arena
            .set_component_transform(h, "A", "M1", 1, Some((f64::NAN, 0.0)), None, None, None)
            .is_err());

        // -0.0 must canonicalize to +0.0.
        arena.set_drawing_width(h, "A", "M1", -0.0).unwrap();
        arena.set_node_position(h, "A", "M1", 0, 0, -0.0, -0.0).unwrap();
        arena
            .update_anchor(h, "A", "M1", 0, Some(-0.0), Some(-0.0), None)
            .unwrap();
        arena
            .set_component_transform(
                h,
                "A",
                "M1",
                1,
                Some((-0.0, -0.0)),
                Some((1.0, 1.0)),
                Some(-0.0),
                Some((-0.0, -0.0)),
            )
            .unwrap();
        let out = arena.materialize_font(h, None).unwrap();
        let out_l = &out.glyphs.get("A").unwrap().layers[0];
        assert!(out_l.width.is_sign_positive());
        if let babelfont::Shape::Path(ref p) = out_l.shapes[0] {
            assert!(p.nodes[0].x.is_sign_positive());
            assert!(p.nodes[0].y.is_sign_positive());
        }
        if let babelfont::Shape::Component(ref c) = out_l.shapes[1] {
            assert!(c.transform.translation.0.is_sign_positive());
            assert!(c.transform.rotation.is_sign_positive());
        }
        assert!(out_l.anchors[0].x.is_sign_positive());
    }

    #[test]
    fn session_write_coordinate_parity_with_drawing_offset() {
        let mut font = babelfont::Font::new();
        let mut base = babelfont::Glyph::new("B");
        let mut base_l = babelfont::Layer::new(400.0);
        base_l.id = Some("M1".to_string());
        base_l.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        base.layers.push(base_l);
        font.glyphs.push(base);

        let mut g = babelfont::Glyph::new("A");
        let mut l = babelfont::Layer::new(600.0);
        l.id = Some("M1".to_string());
        l.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        l.shapes.push(babelfont::Shape::Path(babelfont::Path {
            id: Some("p1".to_string()),
            nodes: vec![babelfont::Node {
                id: Some("n1".to_string()),
                x: 20.0,
                y: 0.0,
                nodetype: babelfont::NodeType::Line,
                smooth: false,
                format_specific: Default::default(),
            }],
            closed: false,
            format_specific: Default::default(),
        }));
        crate::metrics::set_drawing_offset(&mut l, 30.0);
        g.layers.push(l);
        font.glyphs.push(g);

        let mut arena = crate::SessionArena::new();
        let h = arena.open_font(font, crate::FontOpenOptions::speculative_clone(false));

        arena
            .insert_node(h, "A", "M1", 0, 1, 100.0, 200.0, babelfont::NodeType::Line, false)
            .unwrap();
        arena
            .add_anchor(h, "A", "M1", 150.0, 500.0, "top".to_string())
            .unwrap();
        arena
            .update_anchor(h, "A", "M1", 0, Some(180.0), None, None)
            .unwrap();
        arena.add_component(h, "A", "M1", "B", false).unwrap();
        let out_after_add = arena.materialize_font(h, None).unwrap();
        let l_after_add = &out_after_add.glyphs.get("A").unwrap().layers[0];
        if let babelfont::Shape::Component(ref c) = l_after_add.shapes[1] {
            assert_eq!(c.transform.translation.0, -30.0);
        } else {
            panic!("expected component");
        }

        arena
            .set_component_transform(h, "A", "M1", 1, Some((200.0, 10.0)), None, None, None)
            .unwrap();

        let out = arena.materialize_font(h, None).unwrap();
        let out_l = &out.glyphs.get("A").unwrap().layers[0];
        if let babelfont::Shape::Path(ref p) = out_l.shapes[0] {
            assert_eq!(p.nodes[1].x, 70.0, "insert_node subtracts drawing_offset");
            assert_eq!(p.nodes[1].y, 200.0);
        }
        assert_eq!(
            out_l.anchors[0].x, 150.0,
            "add_anchor/update_anchor subtract drawing_offset"
        );
        if let babelfont::Shape::Component(ref c) = out_l.shapes[1] {
            assert_eq!(
                c.transform.translation.0, 170.0,
                "set_component_transform subtracts drawing_offset"
            );
            assert_eq!(c.transform.translation.1, 10.0);
        }
    }
}

}

/// CT-141, CT-142: Glyphs renamed, deleted and added in a cloud font and in its
/// copies, brought together with `apply_delta`. The room must hold the glyphs of
/// the font, and no glyph may leave the font unless a copy deleted it.
#[cfg(all(test, feature = "ydoc"))]
mod copies_with_renamed_glyphs {
    use super::*;
    use std::collections::BTreeMap;

    type Room = Vec<(String, Vec<u8>)>;

    fn glyph(name: &str, width: u32, component: Option<&str>) -> serde_json::Value {
        let shapes: Vec<_> = component
            .map(|base| serde_json::json!({ "id": "c", "reference": base }))
            .into_iter()
            .collect();
        serde_json::json!({
            "name": name, "category": "Base", "codepoints": [], "exported": true,
            "layers": [{
                "id": "m1", "width": width, "shapes": shapes,
                "master": { "type": "DefaultForMaster", "master": "m1" }
            }]
        })
    }

    /// A–D with the widths 1–4, which stand for the glyphs themselves, and xA.
    fn open(arena: &mut SessionArena) -> (FontHandle, Room) {
        let font: Font = serde_json::from_value(serde_json::json!({
            "upm": 1000, "version": [1, 0], "date": "2026-01-01T00:00:00Z",
            "axes": [], "instances": [], "names": {},
            "masters": [{
                "id": "m1", "name": { "dflt": "Regular" }, "location": {},
                "metrics": {}, "kerning": {}, "guides": []
            }],
            "features": { "classes": {}, "prefixes": {}, "features": [] },
            "glyphs": [
                glyph("A", 1, None), glyph("B", 2, None), glyph("C", 3, None),
                glyph("D", 4, None), glyph("xA", 5, Some("A"))
            ]
        }))
        .unwrap();
        let (_, room) = crate::ydoc::CloudRoomState::seed_from_font(&font, None).unwrap();
        let handle = arena.open_cloud_document_set(&refs(&room), false).unwrap();
        (handle, room)
    }

    fn refs(room: &Room) -> Vec<(&str, &[u8])> {
        room.iter().map(|(id, b)| (id.as_str(), b.as_slice())).collect()
    }

    fn push(arena: &mut SessionArena, font: FontHandle, room: &mut Room) {
        room.extend(arena.export_cloud_push_updates(font).unwrap());
        arena.commit_cloud_push(font).unwrap();
    }

    fn names(arena: &SessionArena, font: FontHandle) -> Vec<String> {
        let order = arena.layer(font).unwrap().glyph_order();
        order.iter().map(|name| name.to_string()).collect()
    }

    fn widths(font: &Font) -> BTreeMap<String, u32> {
        let width = |g: &babelfont::Glyph| g.layers.first().map_or(0, |d| d.width as u32);
        font.glyphs.iter().map(|g| (g.name.to_string(), width(g))).collect()
    }

    fn font_widths(arena: &SessionArena, font: FontHandle) -> BTreeMap<String, u32> {
        widths(&arena.layer(font).unwrap().materialize_font(None))
    }

    fn shard(arena: &SessionArena, font: FontHandle, name: &str) -> Option<String> {
        let state = arena.slot(font).unwrap().cloud_state.as_ref().unwrap();
        state.shard_id_for_glyph(name)
    }

    fn renames(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        let owned = |(old, new): &(&str, &str)| (old.to_string(), new.to_string());
        pairs.iter().map(owned).collect()
    }

    /// Run `edit`, push, and compare the font and the room with `expected`.
    fn check(
        title: &str,
        expected: &[(&str, u32)],
        edit: impl Fn(&mut SessionArena, FontHandle),
    ) {
        let mut arena = SessionArena::new();
        let (font, mut room) = open(&mut arena);
        edit(&mut arena, font);
        push(&mut arena, font, &mut room);
        let (_, stored) = crate::ydoc::CloudRoomState::from_document_set(&refs(&room)).unwrap();
        let mut expected: BTreeMap<String, u32> =
            expected.iter().map(|(n, w)| (n.to_string(), *w)).collect();
        expected.insert("xA".into(), 5);
        assert_eq!(font_widths(&arena, font), expected, "{title}: font");
        assert_eq!(widths(&stored), expected, "{title}: room");
    }

    #[test]
    fn ct141_no_glyph_stays_in_the_room_under_its_old_name() {
        let both = [("A", 1), ("B", 2), ("C", 3), ("E", 4), ("F", 4)];
        check("applied, renamed on, applied again", &both, |a, h| {
            let copy = a.copy_font(h, None).unwrap();
            a.rename_glyphs(copy, &renames(&[("D", "E")])).unwrap();
            a.apply_delta(h, copy).unwrap();
            a.rename_glyphs(h, &renames(&[("E", "F")])).unwrap();
            a.apply_delta(h, copy).unwrap();
        });
        check("two copies rename one glyph", &both, |a, h| {
            let copies = ["E", "F"].map(|name| {
                let copy = a.copy_font(h, None).unwrap();
                a.rename_glyphs(copy, &renames(&[("D", name)])).unwrap();
                copy
            });
            for copy in copies {
                a.apply_delta(h, copy).unwrap();
            }
        });
        let chained = [("B", 4), ("C", 3), ("D", 1)];
        for in_copy in [false, true] {
            check("a chain onto a deleted glyph’s name", &chained, |a, h| {
                let on = if in_copy { a.copy_font(h, None).unwrap() } else { h };
                let ids = ["A", "D"].map(|name| shard(a, h, name));
                a.delete_glyphs(on, &["B".to_string()]).unwrap();
                a.rename_glyphs(on, &renames(&[("A", "D"), ("D", "B")])).unwrap();
                a.apply_delta(h, on).unwrap();
                // The renamed glyphs keep their own documents.
                assert_eq!(["D", "B"].map(|name| shard(a, h, name)), ids);
            });
        }
    }

    #[test]
    fn ct142_glyphs_the_copy_does_not_know_stay_in_the_font() {
        let mut arena = SessionArena::new();
        let (font, _) = open(&mut arena);
        let copy = arena.copy_font(font, None).unwrap();
        arena.rename_glyphs(font, &renames(&[("B", "G")])).unwrap();
        arena.duplicate_glyph(font, "C", "H").unwrap();
        arena.delete_glyphs(font, &["D".to_string()]).unwrap();
        arena.rename_glyphs(copy, &renames(&[("A", "E")])).unwrap();
        arena.duplicate_glyph(copy, "C", "K").unwrap();
        arena.apply_delta(font, copy).unwrap();
        assert_eq!(names(&arena, font), ["E", "G", "C", "H", "K", "xA"]);
        let drawn = arena.materialize_font(font, None).unwrap();
        assert_eq!(drawn.glyphs.len(), 6);
    }

    #[test]
    fn ct142_a_glyph_edited_in_a_copy_is_listed_again() {
        let mut arena = SessionArena::new();
        let (font, _) = open(&mut arena);
        let copy = arena.copy_font(font, None).unwrap();
        arena.delete_glyphs(font, &["D".to_string()]).unwrap();
        arena.set_drawing_width(copy, "D", "m1", 44.0).unwrap();
        arena.apply_delta(font, copy).unwrap();
        assert_eq!(names(&arena, font), ["A", "B", "C", "xA", "D"]);
    }

    struct Rng(u64);
    impl Rng {
        fn next(&mut self, n: usize) -> usize {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((self.0 >> 33) as usize) % n
        }
    }

    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Edits {
        /// Renames alone, and only in the copy while one is open.
        Renames,
        /// Also deletions and additions, in the font and its copies.
        AddAndDelete,
        /// Also edits of drawings.
        AndWidths,
    }

    /// Fourteen random steps; returns what went wrong.
    fn run(seed: u64, edits: Edits) -> Vec<String> {
        const POOL: [&str; 7] = ["A", "B", "C", "D", "E", "F", "G"];
        let mut r = Rng(seed * 7919 + 13);
        for _ in 0..3 {
            r.next(2);
        }
        let mut a = SessionArena::new();
        let (h, mut room) = open(&mut a);
        let first: BTreeMap<u32, String> = font_widths(&a, h)
            .into_iter()
            .map(|(name, width)| (width, shard(&a, h, &name).unwrap()))
            .collect();
        let mut copies: Vec<FontHandle> = Vec::new();
        let mut log: Vec<String> = Vec::new();
        let mut problems: Vec<String> = Vec::new();
        for step in 0..14 {
            let on = if edits == Edits::Renames {
                copies.last().copied().unwrap_or(h)
            } else if copies.is_empty() || r.next(3) == 0 {
                h
            } else {
                copies[r.next(copies.len())]
            };
            let here: Vec<String> =
                names(&a, on).into_iter().filter(|n| n != "xA").collect();
            let width = 100.0 + step as f64;
            match r.next(if edits == Edits::AndWidths { 13 } else { 10 }) {
                0..=3 if !here.is_empty() => {
                    let mut pairs: Vec<(String, String)> = Vec::new();
                    for _ in 0..1 + r.next(3) {
                        let old = here[r.next(here.len())].clone();
                        let new = POOL[r.next(POOL.len())].to_string();
                        if !pairs.iter().any(|(o, n)| *o == old || *n == new) {
                            pairs.push((old, new));
                        }
                    }
                    // A name in use is refused.
                    let done = a.rename_glyphs(on, &pairs).is_ok();
                    log.push(format!("{} rename {pairs:?} {done}", on.0));
                }
                4 => {
                    let copy = a.copy_font(on, None).unwrap();
                    if edits != Edits::Renames || copies.is_empty() {
                        copies.push(copy);
                    }
                    log.push(format!("{} copied to {}", on.0, copy.0));
                }
                5 | 6 if !copies.is_empty() => {
                    let copy = copies[r.next(copies.len())];
                    let before = names(&a, h);
                    for _ in 0..1 + r.next(2) {
                        let deleted = a.apply_delta(h, copy).unwrap().deleted_glyphs;
                        let after = names(&a, h);
                        for name in &before {
                            if !after.contains(name) && !deleted.contains(name.as_str()) {
                                problems.push(format!("{} dropped {name}", copy.0));
                            }
                        }
                    }
                    log.push(format!("{} applied", copy.0));
                    if edits == Edits::Renames {
                        copies.clear();
                    }
                }
                7 if copies.is_empty() || edits != Edits::Renames => {
                    push(&mut a, h, &mut room);
                    log.push("push".into());
                }
                8 if edits != Edits::Renames && here.len() > 1 => {
                    let name = here[r.next(here.len())].clone();
                    a.delete_glyphs(on, &[name.clone()]).unwrap();
                    log.push(format!("{} delete {name}", on.0));
                }
                9 if edits != Edits::Renames => {
                    let name = POOL[r.next(POOL.len())];
                    if a.duplicate_glyph(on, "xA", name).is_ok() {
                        let layer = &mut a.fonts.get_mut(&on).unwrap().layer;
                        layer.get_glyph_mut(name).unwrap().layers[0].width = width as f32;
                        log.push(format!("{} add {name}", on.0));
                    }
                }
                10.. if !here.is_empty() => {
                    let name = &here[r.next(here.len())];
                    let layer = &mut a.fonts.get_mut(&on).unwrap().layer;
                    layer.get_glyph_mut(name).unwrap().layers[0].width = width as f32;
                    log.push(format!("{} width {name}", on.0));
                }
                _ => {}
            }
            let layer = a.layer(h).unwrap();
            let listed = names(&a, h);
            for name in POOL {
                let there = layer.get_glyph(name).is_some();
                if there != listed.iter().any(|n| n == name) {
                    problems.push(format!("{name} and the glyph order differ"));
                }
            }
            let ids: Vec<_> = POOL.iter().filter_map(|name| shard(&a, h, name)).collect();
            if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
                problems.push("two names share a document".into());
            }
        }
        push(&mut a, h, &mut room);
        let (state, stored) =
            crate::ydoc::CloudRoomState::from_document_set(&refs(&room)).unwrap();
        let (got, want) = (widths(&stored), font_widths(&a, h));
        if got != want {
            problems.push(format!("room {got:?}, font {want:?}"));
        }
        if edits == Edits::Renames {
            for (name, width) in &got {
                if state.shard_id_for_glyph(name) != first.get(width).cloned() {
                    problems.push(format!("{name} (width {width}) changed its document"));
                }
            }
        }
        if !problems.is_empty() {
            problems.push(log.join(" | "));
        }
        problems
    }

    /// Before CT-141 and CT-142, `AddAndDelete` failed in 224 of 1,500 seeds.
    /// `RENAME_SEEDS` runs more than the usual ones.
    #[test]
    fn random_renames_in_copies_leave_font_and_room_alike() {
        let seeds: u64 = std::env::var("RENAME_SEEDS")
            .ok()
            .and_then(|n| n.parse().ok())
            .unwrap_or(150);
        let mut failed = Vec::new();
        for edits in [Edits::Renames, Edits::AddAndDelete, Edits::AndWidths] {
            let mut bad = 0;
            for seed in 1..=seeds {
                let problems = run(seed, edits);
                if !problems.is_empty() {
                    bad += 1;
                    failed.push(format!("{edits:?} {seed}: {}", problems.join("\n    ")));
                }
            }
            println!("{edits:?}: {bad} of {seeds} failed");
        }
        assert!(failed.is_empty(), "{} failed:\n{}", failed.len(), failed.join("\n"));
    }
}
