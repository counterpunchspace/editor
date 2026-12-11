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
use babelfont::{
    Anchor, Component, Font, Glyph, GlyphCategory, Layer, LayerType, Node, NodeType, Path, Shape,
};
use smol_str::SmolStr;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

struct FontSlot {
    layer: FontLayer,
    options: FontOpenOptions,
    pending_changes: Vec<ChangeOp>,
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
            },
        );

        let clone_handle = self.alloc_handle();
        self.fonts.insert(
            clone_handle,
            FontSlot {
                layer: clone_layer,
                options: FontOpenOptions::speculative_clone(automatics),
                pending_changes: Vec::new(),
            },
        );
        Ok(clone_handle)
    }

    /// Promote all changes accumulated in `source_handle` onto `target_handle`
    /// as one atomic delta application.
    pub fn apply_delta(
        &mut self,
        target_handle: FontHandle,
        source_handle: FontHandle,
    ) -> CoreResult<DirtyReport> {
        let source_delta = self
            .fonts
            .get(&source_handle)
            .ok_or(CoreError::FontNotFound(source_handle.0))?
            .layer
            .flatten_delta();
        let report = self.fonts.get(&source_handle).unwrap().layer.dirty_report();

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
        for d in &mut cloned.layers {
            d.id = Some(generate_stable_id());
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
}
