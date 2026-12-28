//! Cohesive single-lock worker compile cache (`WorkerCompileCache`) and immutable
//! snapshot handle (`CompileSnapshot`).
//!
//! Consolidates the former scattered compile/subset/closure/TTF mutexes and split
//! epoch atomics behind a single `WORKER_COMPILE_CACHE` mutex so cross-cache
//! reconciliation is atomic by construction (eliminating CW-05 multi-lock ordering
//! hazards and TOCTOU drift) while heavy `fontc::generate_font` runs outside the
//! lock and commits via `commit_compiled_ttf` with `publish_seq` staleness checks.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use smol_str::SmolStr;

use crate::cache_memory;
use crate::gsub_closure::GsubClosureGraph;
use crate::lock_unpoisoned;

/// Immutable snapshot of `SHARED_ACTIVE_FONT` loaded once at the entry of a worker
/// sync or compile operation so no helper can accidentally load a newer font
/// mid-operation (eliminating TOCTOU races by construction).
#[derive(Clone)]
pub(crate) struct CompileSnapshot {
    pub font: Arc<counterpunch_core::doc_store::SharedUnifiedFont>,
    pub publish_seq: u64,
    pub header_revision: u64,
}

impl CompileSnapshot {
    pub fn load_active() -> Option<Self> {
        crate::model_bridge::SHARED_ACTIVE_FONT
            .load_full()
            .map(Self::from_arc)
    }

    pub fn from_arc(font: Arc<counterpunch_core::doc_store::SharedUnifiedFont>) -> Self {
        let publish_seq = font.publish_seq;
        let header_revision = font.header_revision;
        Self {
            font,
            publish_seq,
            header_revision,
        }
    }

    #[inline]
    pub fn shared(&self) -> &counterpunch_core::doc_store::SharedUnifiedFont {
        self.font.as_ref()
    }
}

/// Lightweight subset header/topology cache (~20–50 KB, zero glyph outlines)
/// enabling O(|subset|) assembly + off-subset/outline-only `sync_shared_font_on_worker`
/// preservation even when `subset_font` is dropped in unified mode.
pub(crate) struct SubsetHeaderCacheEntry {
    pub subset_key: String,
    pub features_epoch: u64,
    pub header_revision: u64,
    pub non_kerning_header_fp: Option<u64>,
    pub features: Arc<babelfont::Features>,
    pub first_kern_groups: Vec<(SmolStr, Vec<SmolStr>)>,
    pub second_kern_groups: Vec<(SmolStr, Vec<SmolStr>)>,
    pub pruned_masters: Vec<babelfont::Master>,
    pub retained_glyph_names: Vec<SmolStr>,
    pub glyph_topology: HashMap<SmolStr, (bool, Vec<SmolStr>)>,
    /// Component dependency glyph names that were present before
    /// `RetainGlyphs::apply` and decomposed/dropped during subsetting.
    pub decomposed_component_deps: HashSet<SmolStr>,
}

/// Lightweight pruned-FEA cache keyed by `(subset_key, features_epoch, closure_subset)`
/// sharing `Arc<babelfont::Features>` with `SubsetHeaderCacheEntry`.
pub(crate) struct PrunedFeaturesCacheEntry {
    pub subset_key: String,
    pub features_epoch: u64,
    pub closure_subset: Vec<String>,
    pub features: Arc<babelfont::Features>,
}

/// Cached native subset `babelfont::Font` keyed by `(subset_key, subset_epoch, publish_seq)`.
pub(crate) struct SubsetFontCacheEntry {
    pub subset_key: String,
    pub subset_epoch: u64,
    pub publish_seq: u64,
    pub font: Arc<babelfont::Font>,
}

/// Cache entry for a pre-filtered font ready for compilation.
pub(crate) struct FilteredFontCacheEntry {
    pub subset_key: String,
    pub filter_epoch: u64,
    pub cache_epoch: u64,
    pub options_fingerprint: u64,
    pub skip_features: bool,
    pub produce_varc_table: bool,
    pub varc_rewritten: bool,
    pub publish_seq: u64,
    pub font: Arc<babelfont::Font>,
}

/// Overlay state baked into a cached `CompiledTtfCacheEntry`.
pub(crate) enum CompiledTtfOverlayKind {
    /// Clean committed compile with no overlay.
    Clean,
    /// Transient live-preview kerning overlay (authoritative outlines, transient `GPOS`).
    PreviewKerning,
    /// Transient live-preview outline overlay (dropped by `clear_preview_overlay_internal`).
    PreviewOutlines { dirty_glyphs: Vec<SmolStr> },
    /// Transient live-preview anchor+outline overlay (transient `dirty_glyphs`
    /// and transient `GPOS`; dropped by `clear_preview_overlay_internal` and
    /// only reusable by anchor/kerning fast-patches that overwrite `GPOS`).
    PreviewAnchorOutlines { dirty_glyphs: Vec<SmolStr> },
    /// Committed compile with a compile-filter overlay (preserved by `clear_preview_overlay_internal`).
    CompileFilter {
        overlay_hash: u64,
        dirty_glyphs: Vec<SmolStr>,
        anchor_dirty_glyphs: Vec<SmolStr>,
    },
}

impl CompiledTtfOverlayKind {
    pub fn is_patchable_for(
        &self,
        dirty_glyph_names: Option<&[SmolStr]>,
        overlay_is_compile_filter: bool,
        will_overwrite_gpos: bool,
    ) -> bool {
        match (self, dirty_glyph_names) {
            (Self::Clean, _) => true,
            (Self::PreviewKerning, None) => will_overwrite_gpos,
            (Self::PreviewKerning, Some(_))
            | (Self::PreviewOutlines { .. }, None)
            | (Self::PreviewAnchorOutlines { .. }, None) => false,
            (Self::PreviewOutlines { dirty_glyphs }, Some(dirty)) => {
                dirty_glyphs.iter().all(|g| dirty.contains(g))
            }
            (Self::PreviewAnchorOutlines { dirty_glyphs }, Some(dirty)) => {
                will_overwrite_gpos && dirty_glyphs.iter().all(|g| dirty.contains(g))
            }
            (
                Self::CompileFilter {
                    dirty_glyphs,
                    anchor_dirty_glyphs,
                    ..
                },
                Some(dirty),
            ) => {
                !dirty.iter().any(|g| anchor_dirty_glyphs.contains(g))
                    && (overlay_is_compile_filter || dirty_glyphs.iter().all(|g| dirty.contains(g)))
            }
            (
                Self::CompileFilter {
                    dirty_glyphs,
                    anchor_dirty_glyphs,
                    ..
                },
                None,
            ) => anchor_dirty_glyphs.is_empty() && dirty_glyphs.is_empty(),
        }
    }

    pub fn should_invalidate_for_compile_filter_overlay(
        &self,
        changed_glyphs: &HashSet<String>,
        compute_incoming_hash: impl FnOnce() -> u64,
    ) -> bool {
        match self {
            Self::Clean => false,
            Self::PreviewKerning | Self::PreviewAnchorOutlines { .. } => true,
            Self::PreviewOutlines { dirty_glyphs } => !dirty_glyphs
                .iter()
                .all(|g| changed_glyphs.contains(g.as_str())),
            Self::CompileFilter {
                overlay_hash,
                dirty_glyphs,
                anchor_dirty_glyphs,
            } => {
                if anchor_dirty_glyphs.is_empty()
                    && dirty_glyphs
                        .iter()
                        .all(|g| changed_glyphs.contains(g.as_str()))
                {
                    return false;
                }
                *overlay_hash != compute_incoming_hash()
            }
        }
    }
}

/// Compact per-glyph signature captured when a `Clean` TTF is stored in
/// `WorkerCompileCache::compiled_ttf`.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct CachedGlyphPatchSignature {
    pub exported: bool,
    pub category: babelfont::GlyphCategory,
    pub production_name: Option<SmolStr>,
    pub codepoints: Vec<u32>,
    pub metric_left: Option<String>,
    pub component_refs: Vec<SmolStr>,
    pub has_component_axes: bool,
    pub has_smart_component_axes: bool,
    pub has_fip001_or_smart: bool,
    pub has_feature_variation: bool,
    pub has_multi_var_rulesets: bool,
    pub has_compile_filter_attrs: bool,
    pub layer_structure_fp: u64,
    pub anchors_fp: u64,
    pub outline_width_fp: u64,
}

/// Accumulated committed changes applied to `SHARED_ACTIVE_FONT` since
/// `compiled_ttf` was last built or spliced.
#[derive(Default, Clone, Debug)]
pub(crate) struct CommittedTtfDirtyDelta {
    /// `FONT_CACHE_EPOCH` that this delta has reconciled up to.
    pub reconciled_epoch: u64,
    /// In-subset source glyph names whose outlines, widths, or component refs changed.
    pub dirty_outline_glyphs: HashSet<SmolStr>,
    /// Exported off-subset component target glyphs (plus transitive component deps)
    /// newly referenced by an in-subset glyph that can be appended at GIDs `N..N+k-1`.
    pub added_component_glyphs: Vec<SmolStr>,
    /// True if kerning-only metadata changed (`GPOS` splice needed).
    pub kerning_changed: bool,
    /// True if any in-subset glyph's `codepoints` changed (`cmap` splice needed).
    pub codepoints_changed: bool,
    /// True if any in-subset glyph's `anchors` changed (`GPOS` splice needed).
    pub anchors_changed: bool,
    /// True if any in-subset glyph's non-`Mark`/`Unknown` `category` changed (`GDEF` splice needed).
    pub gdef_changed: bool,
    /// In-subset source glyph names whose `codepoints`, `anchors`, or `category` changed.
    pub dirty_meta_glyphs: HashSet<SmolStr>,
    /// True if an ineligible change occurred (forces full `fontc` fallback).
    pub ineligible: bool,
}

/// Baseline signatures + pending dirty delta for a `Clean` cached TTF.
pub(crate) struct CommittedTtfPatchState {
    pub non_kerning_header_fp: u64,
    pub glyph_signatures: HashMap<SmolStr, CachedGlyphPatchSignature>,
    pub pending_delta: Option<CommittedTtfDirtyDelta>,
}

/// Cached last compiled TTF for surgical binary table patching.
pub(crate) struct CompiledTtfCacheEntry {
    pub subset_key: String,
    pub base_font_cache_epoch: u64,
    pub publish_seq: u64,
    pub header_revision: u64,
    pub options_compile_fp: u64,
    pub varc_rewritten: bool,
    pub glyph_order: Arc<Vec<SmolStr>>,
    pub name_to_gid: Arc<HashMap<SmolStr, u16>>,
    pub ttf_bytes: Arc<Vec<u8>>,
    pub ttf_hash: u32,
    pub overlay: CompiledTtfOverlayKind,
    pub committed_patch_state: Option<CommittedTtfPatchState>,
}

/// Unified layout-closure cache folding the closure map, 1-entry primed subset
/// cache, and active/debug/preview lane keys together.
#[derive(Default)]
pub(crate) struct LayoutClosureCache {
    pub entries: HashMap<String, Vec<String>>,
    pub last_primed_subset: Option<(String, Arc<Vec<String>>, Arc<str>)>,
    pub last_key: Option<String>,
    pub last_debug_key: Option<String>,
    pub last_preview_key: Option<String>,
}

impl LayoutClosureCache {
    pub fn clear(&mut self) {
        self.entries.clear();
        self.last_primed_subset = None;
        self.last_key = None;
        self.last_debug_key = None;
        self.last_preview_key = None;
    }
}

/// Retained-size summary for `WorkerCompileCache` reported by `get_cache_memory_stats`.
pub(crate) struct CompileCacheMemoryStats {
    pub subset_native_bytes: u64,
    pub filtered_native_bytes: u64,
    pub compiled_ttf_bytes: u64,
    pub layout_closure_bytes: u64,
}

/// Single cohesive compile-worker cache state protected by `WORKER_COMPILE_CACHE`.
pub(crate) struct WorkerCompileCache {
    /// Latest `SharedUnifiedFont::publish_seq` observed by worker sync/compile.
    pub active_publish_seq: u64,
    /// Monotonic epoch incremented whenever `subset_font` is built or patched.
    pub subset_epoch: u64,
    /// Monotonic epoch incremented whenever FEA / pruned-features invalidates.
    pub features_epoch: u64,
    pub subset_header: Option<SubsetHeaderCacheEntry>,
    pub subset_pruned_features: Option<PrunedFeaturesCacheEntry>,
    pub subset_font: Option<SubsetFontCacheEntry>,
    pub filtered_font: Option<FilteredFontCacheEntry>,
    pub compiled_ttf: Option<CompiledTtfCacheEntry>,
    pub gsub_closure_graph: Option<Arc<GsubClosureGraph>>,
    pub layout_closure: LayoutClosureCache,
}

impl WorkerCompileCache {
    pub fn new() -> Self {
        Self {
            active_publish_seq: 0,
            subset_epoch: 0,
            features_epoch: 1,
            subset_header: None,
            subset_pruned_features: None,
            subset_font: None,
            filtered_font: None,
            compiled_ttf: None,
            gsub_closure_graph: None,
            layout_closure: LayoutClosureCache::default(),
        }
    }

    pub fn lock() -> MutexGuard<'static, Self> {
        lock_unpoisoned(&WORKER_COMPILE_CACHE)
    }

    /// The cache, unless another thread is using it.
    pub fn try_lock() -> Option<MutexGuard<'static, Self>> {
        crate::try_lock_unpoisoned(&WORKER_COMPILE_CACHE)
    }

    /// Read `features_epoch` and release the lock immediately (safe inside argument lists).
    #[cfg(test)]
    #[inline]
    pub fn current_features_epoch() -> u64 {
        Self::lock().features_epoch
    }

    /// Record the newest `SharedUnifiedFont::publish_seq` seen by the worker.
    /// Monotonically advances `active_publish_seq`.
    pub fn observe_publish_seq(&mut self, publish_seq: u64) {
        if publish_seq > self.active_publish_seq {
            self.active_publish_seq = publish_seq;
        }
    }

    /// Returns the `subset_epoch` at which `subset_font` was built, or `0` if cold.
    #[inline]
    pub fn subset_font_built_at_epoch(&self) -> u64 {
        self.subset_font.as_ref().map_or(0, |e| e.subset_epoch)
    }

    /// Increment and return the next `subset_epoch`.
    #[inline]
    pub fn bump_subset_epoch(&mut self) -> u64 {
        self.subset_epoch = self.subset_epoch.wrapping_add(1);
        self.subset_epoch
    }

    /// Increment and return the next `features_epoch`.
    #[inline]
    pub fn bump_features_epoch(&mut self) -> u64 {
        self.features_epoch = self.features_epoch.wrapping_add(1);
        self.features_epoch
    }

    /// Store a freshly built subset `babelfont::Font` and advance `subset_epoch`.
    pub fn store_subset_font(
        &mut self,
        subset_key: String,
        publish_seq: u64,
        font: Arc<babelfont::Font>,
    ) -> u64 {
        let ep = self.bump_subset_epoch();
        self.subset_font = Some(SubsetFontCacheEntry {
            subset_key,
            subset_epoch: ep,
            publish_seq,
            font,
        });
        ep
    }

    #[inline]
    pub fn clear_subset_font(&mut self) {
        self.subset_font = None;
    }

    pub fn clear_subset_and_header(&mut self) {
        self.subset_font = None;
        self.subset_header = None;
    }

    pub fn clear_layout_closure(&mut self) {
        self.layout_closure.clear();
    }

    pub fn invalidate_feature_and_closure(&mut self) {
        self.gsub_closure_graph = None;
        self.subset_header = None;
        self.subset_pruned_features = None;
        self.bump_features_epoch();
        self.compiled_ttf = None;
        self.layout_closure.clear();
    }

    pub fn clear_all_derived(&mut self) {
        self.active_publish_seq = 0;
        self.subset_font = None;
        self.subset_header = None;
        self.subset_pruned_features = None;
        self.bump_features_epoch();
        self.filtered_font = None;
        self.gsub_closure_graph = None;
        self.compiled_ttf = None;
    }

    pub fn warm_subset_header(&self, header_revision: u64) -> Option<&SubsetHeaderCacheEntry> {
        self.subset_header.as_ref().filter(|e| {
            e.features_epoch == self.features_epoch && e.header_revision == header_revision
        })
    }

    /// Commit a freshly built `SubsetHeaderCacheEntry` + shared pruned features
    /// iff `features_epoch` has not advanced since assembly started.
    pub fn commit_subset_header(
        &mut self,
        expected_features_epoch: u64,
        entry: SubsetHeaderCacheEntry,
        closure_subset: &[String],
    ) -> bool {
        if self.features_epoch != expected_features_epoch {
            return false;
        }
        let subset_key = entry.subset_key.clone();
        let pruned_features = Arc::clone(&entry.features);
        self.subset_header = Some(entry);
        self.subset_pruned_features = Some(PrunedFeaturesCacheEntry {
            subset_key,
            features_epoch: expected_features_epoch,
            closure_subset: closure_subset.to_vec(),
            features: pruned_features,
        });
        true
    }

    /// Commit a compiled TTF produced outside the lock.
    ///
    /// Rejects stale write-backs: if `expected_publish_seq` is `Some(seq)` with
    /// `seq != 0` and `seq < self.active_publish_seq`, the write-back is dropped
    /// and `false` is returned.
    pub fn commit_compiled_ttf(
        &mut self,
        expected_publish_seq: Option<u64>,
        entry: CompiledTtfCacheEntry,
    ) -> bool {
        if let Some(seq) = expected_publish_seq {
            if seq != 0 {
                if seq < self.active_publish_seq {
                    return false;
                }
                self.active_publish_seq = seq;
            }
        }
        self.compiled_ttf = Some(entry);
        true
    }

    pub fn memory_stats(&self) -> CompileCacheMemoryStats {
        let subset_native_bytes = self
            .subset_font
            .as_ref()
            .map(|e| cache_memory::str_bytes(&e.subset_key) + cache_memory::font_bytes(&e.font))
            .unwrap_or(0);
        let filtered_native_bytes = self
            .filtered_font
            .as_ref()
            .map(|e| cache_memory::str_bytes(&e.subset_key) + cache_memory::font_bytes(&e.font))
            .unwrap_or(0);
        let compiled_ttf_bytes = self
            .compiled_ttf
            .as_ref()
            .map(|entry| {
                cache_memory::str_bytes(&entry.subset_key)
                    + entry.ttf_bytes.len() as u64
                    + entry
                        .glyph_order
                        .iter()
                        .map(|name| cache_memory::str_bytes(name.as_str()))
                        .sum::<u64>()
            })
            .unwrap_or(0);
        let layout_closure_bytes = self
            .layout_closure
            .entries
            .iter()
            .map(|(key, names)| {
                key.len() as u64 + names.iter().map(|name| 24 + name.len() as u64).sum::<u64>()
            })
            .sum::<u64>();
        CompileCacheMemoryStats {
            subset_native_bytes,
            filtered_native_bytes,
            compiled_ttf_bytes,
            layout_closure_bytes,
        }
    }
}

pub(crate) static WORKER_COMPILE_CACHE: LazyLock<Mutex<WorkerCompileCache>> =
    LazyLock::new(|| Mutex::new(WorkerCompileCache::new()));
