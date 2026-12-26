//! Automatic kerning-group assignment, managed reconciliation, group rename/merge,
//! and kerning-pair promotion/cleanup.
//!
//! Single Rust source of truth shared between the browser WASM model bridge
//! (`babelfont-fontc-build`) and standalone `counterpunch-py`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use babelfont::{Glyph, GlyphCategory, Layer, Shape};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;

use crate::error::{CoreError, CoreResult};
use crate::layer::FontLayer;
use crate::kerning::collect_kern_group_keys;
use crate::recomposition::{
    compute_automatic_layout, is_automatic_aligned_drawing,
    recompose_for_kerning_group_membership,
};

/// Font-level `format_specific` boolean enabling Counterpunch-managed kerning groups.
pub const AUTOMATIC_KERNING_GROUPS_KEY: &str = "com.counterpunch.automatic-kerning-groups";

/// Mapping from kerning group name to ordered member glyph names.
pub type KerningGroupsMap = IndexMap<SmolStr, Vec<SmolStr>>;

/// Visual side of a glyph (not pair order).
///
/// - `Left` maps to `second_kern_groups` (LKG in LTR, First in RTL).
/// - `Right` maps to `first_kern_groups` (RKG in LTR, Second in RTL).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GlyphKerningSide {
    Left,
    Right,
}

impl GlyphKerningSide {
    pub fn is_first_group_map(self) -> bool {
        matches!(self, GlyphKerningSide::Right)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            GlyphKerningSide::Left => "left",
            GlyphKerningSide::Right => "right",
        }
    }
}

/// Strategy when running automatic kerning-group assignment across a font.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum KerningGroupAutoMode {
    /// Keep every existing group membership and only populate empty sides.
    FillMissing,
    /// Replace existing groups with Counterpunch-derived groups and migrate kerning pairs.
    ReplaceAll,
}

/// Default LKG/RKG group names suggested by installed writing-script skills for a glyph.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillKerningGroupHint {
    #[serde(default)]
    pub left: Option<SmolStr>,
    #[serde(default)]
    pub right: Option<SmolStr>,
    /// When `true` (e.g. tabular figures), the glyph must not belong to any kerning
    /// group: never added in `FillMissing` and explicitly ungrouped in `ReplaceAll`.
    #[serde(default)]
    pub exclude: bool,
}

/// One planned or applied kerning-group change for preview/reporting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningGroupChangeRow {
    pub glyph: String,
    pub side: String,
    pub previous_group: Option<String>,
    pub next_group: Option<String>,
    pub source: String,
}

/// Full preflight / result of automatic kerning-group calculation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningGroupPlan {
    pub changes: Vec<KerningGroupChangeRow>,
    pub kept_count: usize,
    pub migrated_pair_count: usize,
    pub preserved_exception_count: usize,
    pub next_first_groups: IndexMap<SmolStr, Vec<SmolStr>>,
    pub next_second_groups: IndexMap<SmolStr, Vec<SmolStr>>,
    pub first_remaps: BTreeMap<String, String>,
    pub second_remaps: BTreeMap<String, String>,
}

/// Result of renaming a kerning group across groups and station kerning tables.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningGroupRenameResult {
    pub changed: bool,
    pub updated_pair_count: usize,
}

/// Result of merging `source` kerning group into `target`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningGroupMergeResult {
    pub changed: bool,
    pub moved_member_count: usize,
    pub migrated_pair_count: usize,
    pub removed_pair_count: usize,
}

/// Preflight / result of kerning-pair promotion and redundant-exception cleanup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningPairCleanupPlan {
    pub promoted_count: usize,
    pub removed_redundant_count: usize,
}

/// Serialized station kerning table replacement returned by pure compute helpers
/// so WASM/JS can apply them through `PatchSyncEngine` without duplicating domain logic.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StationKerningPatch {
    pub station_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kerning: Option<IndexMap<String, i16>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kerning_rtl: Option<IndexMap<String, i16>>,
}

/// Full compute payload for `compute_kerning_group_rename`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningGroupRenamePatch {
    pub changed: bool,
    pub updated_pair_count: usize,
    pub next_groups: IndexMap<SmolStr, Vec<SmolStr>>,
    pub station_patches: Vec<StationKerningPatch>,
}

/// Full compute payload for `compute_kerning_group_merge`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningGroupMergePatch {
    pub changed: bool,
    pub moved_member_count: usize,
    pub migrated_pair_count: usize,
    pub removed_pair_count: usize,
    pub next_groups: IndexMap<SmolStr, Vec<SmolStr>>,
    pub station_patches: Vec<StationKerningPatch>,
}

/// Full compute payload for `compute_kerning_pair_cleanup`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningPairCleanupPatch {
    pub promoted_count: usize,
    pub removed_redundant_count: usize,
    pub station_patches: Vec<StationKerningPatch>,
}

/// Full compute payload for `compute_propagate_base_kerning_groups`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PropagateKerningGroupsPatch {
    pub changes: Vec<KerningGroupChangeRow>,
    pub next_first_groups: Option<IndexMap<SmolStr, Vec<SmolStr>>>,
    pub next_second_groups: Option<IndexMap<SmolStr, Vec<SmolStr>>>,
}

/// Full compute payload for `compute_reconcile_kerning_pairs_for_group_changes`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningPairReconcilePatch {
    pub migrated_pair_count: usize,
    pub removed_orphan_count: usize,
    pub preserved_exception_count: usize,
    pub station_patches: Vec<StationKerningPatch>,
}

fn flatten_kerning_table(table: &IndexMap<(SmolStr, SmolStr), i16>) -> IndexMap<String, i16> {
    table
        .iter()
        .map(|((l, r), &v)| (format!("{l}:{r}"), v))
        .collect()
}

/// Whether `Counterpunch manages kerning groups` is enabled on the font.
pub fn font_manages_kerning_groups(layer: &FontLayer) -> bool {
    layer
        .format_specific()
        .get(AUTOMATIC_KERNING_GROUPS_KEY)
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// Set `Counterpunch manages kerning groups` on the font. Returns `true` if changed.
pub fn set_font_manages_kerning_groups(layer: &mut FontLayer, enabled: bool) -> bool {
    if layer
        .format_specific()
        .get(AUTOMATIC_KERNING_GROUPS_KEY)
        .and_then(|v| v.as_bool())
        == Some(enabled)
    {
        return false;
    }
    layer.format_specific_mut().insert(
        AUTOMATIC_KERNING_GROUPS_KEY.to_string(),
        serde_json::Value::Bool(enabled),
    );
    true
}

fn find_group_for_glyph(
    groups: &IndexMap<SmolStr, Vec<SmolStr>>,
    glyph_name: &str,
) -> Option<SmolStr> {
    let mut matches: Vec<&SmolStr> = groups
        .iter()
        .filter(|(_, members)| members.iter().any(|m| m.as_str() == glyph_name))
        .map(|(name, _)| name)
        .collect();
    matches.sort();
    matches.into_iter().next().cloned()
}

fn normalize_group_name(raw: &str) -> Option<SmolStr> {
    let trimmed = raw.trim().trim_start_matches('@').trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(SmolStr::new(trimmed))
    }
}

fn set_glyph_group_in_map(
    groups: &mut IndexMap<SmolStr, Vec<SmolStr>>,
    glyph_name: &SmolStr,
    next_group: Option<&SmolStr>,
) -> bool {
    let prev = find_group_for_glyph(groups, glyph_name.as_str());
    if prev.as_ref() == next_group {
        return false;
    }
    let mut empty_keys = Vec::new();
    for (name, members) in groups.iter_mut() {
        let before = members.len();
        members.retain(|m| m != glyph_name);
        if before > 0 && members.is_empty() {
            empty_keys.push(name.clone());
        }
    }
    for key in empty_keys {
        groups.shift_remove(&key);
    }
    if let Some(target) = next_group {
        let members = groups.entry(target.clone()).or_default();
        if !members.iter().any(|m| m == glyph_name) {
            members.push(glyph_name.clone());
            members.sort();
        }
    }
    true
}

fn pick_foreground_drawing<'a>(glyph: &'a Glyph, drawing_id: Option<&str>) -> Option<&'a Layer> {
    if let Some(id) = drawing_id {
        if let Some(d) = glyph
            .layers
            .iter()
            .find(|l| !l.is_background && l.id.as_deref() == Some(id))
        {
            return Some(d);
        }
    }
    glyph
        .layers
        .iter()
        .find(|l| !l.is_background && is_automatic_aligned_drawing(l))
        .or_else(|| glyph.layers.iter().find(|l| !l.is_background))
}

fn matching_drawing_for_base<'a>(base_glyph: &'a Glyph, source_drawing: &Layer) -> Option<&'a Layer> {
    let station_id = match &source_drawing.master {
        babelfont::LayerType::DefaultForMaster(id)
        | babelfont::LayerType::AssociatedWithMaster(id) => Some(id.as_str()),
        babelfont::LayerType::FreeFloating => None,
    };
    if let Some(sid) = station_id {
        if let Some(d) = base_glyph.layers.iter().find(|l| {
            !l.is_background
                && matches!(
                    &l.master,
                    babelfont::LayerType::DefaultForMaster(mid) if mid.as_str() == sid
                )
        }) {
            return Some(d);
        }
    }
    base_glyph.layers.iter().find(|l| !l.is_background)
}

fn collect_automatic_base_glyph_names(
    layer: &FontLayer,
    glyph: &Glyph,
    drawing: &Layer,
) -> Vec<SmolStr> {
    if !is_automatic_aligned_drawing(drawing) {
        return Vec::new();
    }
    let Some(layout) = compute_automatic_layout(layer, glyph, drawing) else {
        return Vec::new();
    };
    let mut bases = Vec::new();
    for (shape, placement) in drawing.shapes.iter().zip(layout.placements.iter()) {
        if placement.attached {
            continue;
        }
        if let Shape::Component(comp) = shape {
            if !comp.reference.is_empty()
                && layer
                    .get_glyph(&comp.reference)
                    .and_then(|g| matching_drawing_for_base(g, drawing))
                    .is_some()
            {
                bases.push(comp.reference.clone());
            }
        }
    }
    bases
}

fn resolve_terminal_inner(
    layer: &FontLayer,
    glyph_name: &str,
    drawing_id: Option<&str>,
    side: GlyphKerningSide,
    visited: &mut HashSet<SmolStr>,
) -> Option<SmolStr> {
    let glyph = layer.get_glyph(glyph_name)?;
    let key = SmolStr::new(glyph.name.as_str());
    if !visited.insert(key.clone()) {
        return Some(key);
    }
    let drawing = pick_foreground_drawing(glyph, drawing_id)?;
    if !is_automatic_aligned_drawing(drawing) {
        return Some(key);
    }
    let bases = collect_automatic_base_glyph_names(layer, glyph, drawing);
    if bases.is_empty() {
        return Some(key);
    }
    let base_name = match side {
        GlyphKerningSide::Left => bases.first()?,
        GlyphKerningSide::Right => bases.last()?,
    };
    let Some(base_glyph) = layer.get_glyph(base_name.as_str()) else {
        return Some(key);
    };
    let Some(base_drawing) = matching_drawing_for_base(base_glyph, drawing) else {
        return Some(SmolStr::new(base_glyph.name.as_str()));
    };
    if !is_automatic_aligned_drawing(base_drawing) {
        return Some(SmolStr::new(base_glyph.name.as_str()));
    }
    resolve_terminal_inner(
        layer,
        base_glyph.name.as_str(),
        base_drawing.id.as_deref(),
        side,
        visited,
    )
    .or_else(|| Some(SmolStr::new(base_glyph.name.as_str())))
}

/// Resolve the non-automatic terminal base glyph for `glyph_name` on `side`.
///
/// Returns `None` if `glyph_name` is not an automatic composite drawing or does not exist.
pub fn resolve_automatic_composite_terminal(
    layer: &FontLayer,
    glyph_name: &str,
    drawing_id: Option<&str>,
    side: GlyphKerningSide,
) -> Option<SmolStr> {
    let glyph = layer.get_glyph(glyph_name)?;
    let drawing = pick_foreground_drawing(glyph, drawing_id)?;
    if !is_automatic_aligned_drawing(drawing) {
        return None;
    }
    let mut visited = HashSet::new();
    let terminal = resolve_terminal_inner(layer, glyph_name, drawing_id, side, &mut visited)?;
    if terminal.as_str() == glyph_name {
        None
    } else {
        Some(terminal)
    }
}

/// Assign kerning groups from resolved automatic bases onto `glyph_name`.
///
/// When `overwrite_existing` is `false` (the safe default), any side on which
/// `glyph_name` already has a group — or is marked manual under managed mode — is preserved.
pub fn assign_automatic_composite_kerning_groups(
    layer: &mut FontLayer,
    glyph_name: &str,
    drawing_id: Option<&str>,
    overwrite_existing: bool,
) -> bool {
    let Some(glyph) = layer.get_glyph(glyph_name) else {
        return false;
    };
    let Some(drawing) = pick_foreground_drawing(glyph, drawing_id) else {
        return false;
    };
    if !is_automatic_aligned_drawing(drawing) {
        return false;
    }

    let terminals = [
        (
            GlyphKerningSide::Left,
            resolve_automatic_composite_terminal(layer, glyph_name, drawing_id, GlyphKerningSide::Left),
        ),
        (
            GlyphKerningSide::Right,
            resolve_automatic_composite_terminal(layer, glyph_name, drawing_id, GlyphKerningSide::Right),
        ),
    ];

    let composite_key = SmolStr::new(glyph_name);
    let mut changed = false;
    let mut touched_glyphs: BTreeSet<SmolStr> = BTreeSet::new();

    for (side, terminal_opt) in terminals {
        let Some(terminal_key) = terminal_opt else {
            continue;
        };
        if terminal_key == composite_key {
            continue;
        }
        let existing_composite = {
            let map = if side.is_first_group_map() {
                layer.first_kern_groups()
            } else {
                layer.second_kern_groups()
            };
            find_group_for_glyph(map, composite_key.as_str())
        };
        if existing_composite.is_some() && !overwrite_existing {
            continue;
        }

        let map = if side.is_first_group_map() {
            layer.first_kern_groups_mut()
        } else {
            layer.second_kern_groups_mut()
        };
        let group_name = if let Some(existing_term) = find_group_for_glyph(map, terminal_key.as_str()) {
            existing_term
        } else {
            let created = terminal_key.clone();
            if set_glyph_group_in_map(map, &terminal_key, Some(&created)) {
                changed = true;
                touched_glyphs.insert(terminal_key.clone());
            }
            created
        };
        if set_glyph_group_in_map(map, &composite_key, Some(&group_name)) {
            changed = true;
            touched_glyphs.insert(composite_key.clone());
        }
    }

    if !touched_glyphs.is_empty() {
        let list: Vec<SmolStr> = touched_glyphs.into_iter().collect();
        let _ = recompose_for_kerning_group_membership(layer, &list);
    }

    changed
}

fn is_skippable_glyph(glyph: &Glyph, skip_glyphs: &HashSet<SmolStr>) -> bool {
    let name = glyph.name.as_str();
    if name == ".notdef" || name == "space" || name == "nbspace" || name == "nonBreakingSpace" {
        return true;
    }
    if glyph.category == GlyphCategory::Mark {
        return true;
    }
    skip_glyphs.contains(name)
}

#[derive(Debug, Default)]
struct SideGroupTransition {
    /// `old_group -> Vec<new_group>` for newly created groups receiving members from `old_group`.
    sources_for_new: BTreeMap<SmolStr, Vec<SmolStr>>,
    /// `old_group -> existing_target` for emptied groups migrated into an already-existing
    /// group when `migrate_emptied_into_existing` is true.
    emptied_targets: BTreeMap<SmolStr, SmolStr>,
    /// Groups that existed in `prev_groups` and are no longer present in `next_groups`.
    removed_groups: HashSet<SmolStr>,
    /// `(old_group, target_group) -> moved_members` for weighted dominant-value voting
    /// and lossless minority conflict-exception preservation.
    moved_members_by_edge: BTreeMap<(SmolStr, SmolStr), Vec<SmolStr>>,
    /// Whether conflicting minority values on merged groups are preserved as glyph exceptions.
    preserve_merge_conflicts: bool,
}

impl SideGroupTransition {
    fn is_noop(&self) -> bool {
        self.sources_for_new.is_empty()
            && self.emptied_targets.is_empty()
            && self.removed_groups.is_empty()
    }
}

fn analyze_side_group_transition(
    prev_groups: Option<&KerningGroupsMap>,
    next_groups: &KerningGroupsMap,
    migrate_emptied_into_existing: bool,
) -> SideGroupTransition {
    let Some(prev) = prev_groups else {
        return SideGroupTransition::default();
    };
    let mut transition = SideGroupTransition {
        preserve_merge_conflicts: migrate_emptied_into_existing,
        ..Default::default()
    };

    let mut old_by_glyph: HashMap<&str, &SmolStr> = HashMap::new();
    for (old_name, members) in prev {
        for m in members {
            old_by_glyph.insert(m.as_str(), old_name);
        }
    }
    let mut new_by_glyph: HashMap<&str, &SmolStr> = HashMap::new();
    for (new_name, members) in next_groups {
        for m in members {
            new_by_glyph.insert(m.as_str(), new_name);
        }
    }

    // Track exact moved members for every (old_group -> new_group) edge.
    for (new_name, new_members) in next_groups {
        for m in new_members {
            if let Some(&old_name) = old_by_glyph.get(m.as_str()) {
                if old_name != new_name {
                    transition
                        .moved_members_by_edge
                        .entry((old_name.clone(), new_name.clone()))
                        .or_default()
                        .push(m.clone());
                }
            }
        }
    }

    // 1. Newly created groups inherit pairs from their source group(s).
    for (new_name, new_members) in next_groups {
        if new_members.is_empty() || prev.contains_key(new_name) {
            continue;
        }
        let mut counts: BTreeMap<&SmolStr, usize> = BTreeMap::new();
        let mut from_old_total = 0usize;
        for m in new_members {
            if let Some(&old_name) = old_by_glyph.get(m.as_str()) {
                *counts.entry(old_name).or_insert(0) += 1;
                from_old_total += 1;
            }
        }
        if from_old_total == 0 {
            continue;
        }
        if migrate_emptied_into_existing {
            // In ReplaceAll / Reset mode, let every contributing old group participate
            // so the dominant group wins the group pair and any conflicting minority
            // group preserves its differing values as glyph exceptions.
            for (&old_name, _) in &counts {
                if old_name != new_name {
                    let list = transition
                        .sources_for_new
                        .entry(old_name.clone())
                        .or_default();
                    if !list.contains(new_name) {
                        list.push(new_name.clone());
                    }
                }
            }
        } else if let Some((&best_old, &best_count)) = counts.iter().max_by_key(|(_, c)| *c) {
            if best_count * 2 > from_old_total && best_old != new_name {
                transition
                    .sources_for_new
                    .entry(best_old.clone())
                    .or_default()
                    .push(new_name.clone());
            }
        }
    }

    // 2. Emptied groups: optionally migrate into an existing target, and always mark removed
    //    so dead orphan pairs referencing the deleted group are pruned.
    for (old_name, old_members) in prev {
        if old_members.is_empty() || next_groups.contains_key(old_name) {
            continue;
        }
        transition.removed_groups.insert(old_name.clone());
        if migrate_emptied_into_existing && !transition.sources_for_new.contains_key(old_name) {
            let mut counts: BTreeMap<&SmolStr, usize> = BTreeMap::new();
            for m in old_members {
                if let Some(&target) = new_by_glyph.get(m.as_str()) {
                    *counts.entry(target).or_insert(0) += 1;
                }
            }
            if let Some((&best_target, &best_count)) = counts.iter().max_by_key(|(_, c)| *c) {
                if best_count * 2 >= old_members.len() && best_target != old_name {
                    transition
                        .emptied_targets
                        .insert(old_name.clone(), best_target.clone());
                }
            }
        }
    }

    transition
}

fn expand_operand_transition(
    key: &SmolStr,
    trans: &SideGroupTransition,
) -> (Option<SmolStr>, Vec<SmolStr>) {
    let Some(stripped) = key.strip_prefix('@') else {
        return (Some(key.clone()), Vec::new());
    };
    let group_key = SmolStr::new(stripped);
    let keep = if trans.removed_groups.contains(&group_key) {
        None
    } else {
        Some(key.clone())
    };
    let mut derived = Vec::new();
    if let Some(new_names) = trans.sources_for_new.get(&group_key) {
        for name in new_names {
            derived.push(SmolStr::new(format!("@{name}")));
        }
    }
    if let Some(target) = trans.emptied_targets.get(&group_key) {
        let target_key = SmolStr::new(format!("@{target}"));
        if !derived.contains(&target_key) {
            derived.push(target_key);
        }
    }
    (keep, derived)
}

fn edge_weight_and_members<'a>(
    orig_key: &SmolStr,
    target_key: &SmolStr,
    trans: &'a SideGroupTransition,
) -> (usize, bool, Option<&'a [SmolStr]>) {
    if orig_key == target_key {
        return (1, true, None);
    }
    let Some(old_name) = orig_key.strip_prefix('@') else {
        return (1, true, None);
    };
    let Some(new_name) = target_key.strip_prefix('@') else {
        return (1, false, None);
    };
    if let Some(members) = trans
        .moved_members_by_edge
        .get(&(SmolStr::new(old_name), SmolStr::new(new_name)))
    {
        let has_rep = members.iter().any(|m| m.as_str() == new_name);
        (members.len().max(1), has_rep, Some(members.as_slice()))
    } else {
        (1, false, None)
    }
}

fn reconcile_kerning_table(
    table: &IndexMap<(SmolStr, SmolStr), i16>,
    l_trans: &SideGroupTransition,
    r_trans: &SideGroupTransition,
) -> (IndexMap<(SmolStr, SmolStr), i16>, usize, usize, usize) {
    if l_trans.is_noop() && r_trans.is_noop() {
        return (table.clone(), 0, 0, 0);
    }
    let mut next: IndexMap<(SmolStr, SmolStr), i16> = IndexMap::new();
    let mut migrated = 0usize;
    let mut removed_orphans = 0usize;
    let mut preserved_exceptions = 0usize;

    // Pass 1: preserve all surviving pairs so explicit existing pairs always win.
    for ((l, r), &val) in table {
        let (l_keep, _) = expand_operand_transition(l, l_trans);
        let (r_keep, _) = expand_operand_transition(r, r_trans);
        if l_keep.is_some() && r_keep.is_some() {
            next.insert((l.clone(), r.clone()), val);
        }
    }

    struct Proposal<'a> {
        source_idx: usize,
        val: i16,
        weight: usize,
        has_rep: bool,
        orig_l: &'a SmolStr,
        orig_r: &'a SmolStr,
        moved_l: Option<&'a [SmolStr]>,
        moved_r: Option<&'a [SmolStr]>,
    }

    // Pass 2: collect all candidate migrated/copied pairs grouped by target slot
    // so dominant-weight contributors win the group pair and minority conflicts
    // can be preserved losslessly as glyph exceptions.
    let mut pair_survived = vec![false; table.len()];
    let mut pair_migrated = vec![false; table.len()];
    let mut proposals_by_slot: BTreeMap<(SmolStr, SmolStr), Vec<Proposal<'_>>> = BTreeMap::new();
    for (source_idx, ((l, r), &val)) in table.iter().enumerate() {
        let (l_keep, l_derived) = expand_operand_transition(l, l_trans);
        let (r_keep, r_derived) = expand_operand_transition(r, r_trans);
        let survived = l_keep.is_some() && r_keep.is_some();
        pair_survived[source_idx] = survived;
        if l_derived.is_empty() && r_derived.is_empty() {
            continue;
        }
        let mut l_targets = Vec::with_capacity(1 + l_derived.len());
        if let Some(k) = l_keep {
            l_targets.push(k);
        }
        l_targets.extend(l_derived);

        let mut r_targets = Vec::with_capacity(1 + r_derived.len());
        if let Some(k) = r_keep {
            r_targets.push(k);
        }
        r_targets.extend(r_derived);

        for nl in &l_targets {
            let (lw, l_rep, moved_l) = edge_weight_and_members(l, nl, l_trans);
            for nr in &r_targets {
                if nl == l && nr == r {
                    continue;
                }
                let (rw, r_rep, moved_r) = edge_weight_and_members(r, nr, r_trans);
                proposals_by_slot
                    .entry((nl.clone(), nr.clone()))
                    .or_default()
                    .push(Proposal {
                        source_idx,
                        val,
                        weight: lw.saturating_mul(rw),
                        has_rep: l_rep && r_rep,
                        orig_l: l,
                        orig_r: r,
                        moved_l,
                        moved_r,
                    });
            }
        }
    }

    let preserve_conflicts = l_trans.preserve_merge_conflicts || r_trans.preserve_merge_conflicts;
    let mut pending_exceptions: Vec<((SmolStr, SmolStr), i16)> = Vec::new();

    for (slot, proposals) in proposals_by_slot {
        let winning_val = if let Some(&existing) = next.get(&slot) {
            existing
        } else {
            // Pick dominant proposal by largest member weight, then representative glyph match,
            // then deterministic lexical order.
            let best = proposals
                .iter()
                .max_by(|a, b| {
                    a.weight
                        .cmp(&b.weight)
                        .then_with(|| a.has_rep.cmp(&b.has_rep))
                        .then_with(|| b.orig_l.cmp(a.orig_l))
                        .then_with(|| b.orig_r.cmp(a.orig_r))
                })
                .expect("non-empty proposals");
            next.insert(slot.clone(), best.val);
            pair_migrated[best.source_idx] = true;
            migrated += 1;
            best.val
        };

        if preserve_conflicts {
            for prop in &proposals {
                if prop.val == winning_val {
                    continue;
                }
                let l_glyphs: Vec<SmolStr> = match prop.moved_l {
                    Some(ms) if !ms.is_empty() => ms.to_vec(),
                    _ => vec![slot.0.clone()],
                };
                let r_glyphs: Vec<SmolStr> = match prop.moved_r {
                    Some(ms) if !ms.is_empty() => ms.to_vec(),
                    _ => vec![slot.1.clone()],
                };
                for ex_l in &l_glyphs {
                    for ex_r in &r_glyphs {
                        if ex_l == &slot.0 && ex_r == &slot.1 {
                            continue;
                        }
                        pending_exceptions.push(((ex_l.clone(), ex_r.clone()), prop.val));
                    }
                }
            }
        }
    }

    for (ex_key, ex_val) in pending_exceptions {
        if !next.contains_key(&ex_key) {
            next.insert(ex_key, ex_val);
            preserved_exceptions += 1;
        }
    }

    for idx in 0..table.len() {
        if !pair_survived[idx] && !pair_migrated[idx] {
            removed_orphans += 1;
        }
    }

    (next, migrated, removed_orphans, preserved_exceptions)
}

/// Compute station kerning patches reconciling pairs between `(prev_first, prev_second)`
/// and `(next_first, next_second)` without mutating `layer`.
pub fn compute_reconcile_kerning_pairs_for_groups(
    layer: &FontLayer,
    prev_first: Option<&KerningGroupsMap>,
    next_first: &KerningGroupsMap,
    prev_second: Option<&KerningGroupsMap>,
    next_second: &KerningGroupsMap,
    migrate_emptied_into_existing: bool,
) -> KerningPairReconcilePatch {
    let first_trans =
        analyze_side_group_transition(prev_first, next_first, migrate_emptied_into_existing);
    let second_trans =
        analyze_side_group_transition(prev_second, next_second, migrate_emptied_into_existing);
    if first_trans.is_noop() && second_trans.is_noop() {
        return KerningPairReconcilePatch::default();
    }

    let mut station_patches = Vec::new();
    let mut migrated_pair_count = 0usize;
    let mut removed_orphan_count = 0usize;
    let mut preserved_exception_count = 0usize;

    for station in layer.stations() {
        let (next_ltr, m_ltr, r_ltr, e_ltr) =
            reconcile_kerning_table(&station.kerning, &first_trans, &second_trans);
        // RTL uses second_kern_groups on first side, first_kern_groups on second side.
        let (next_rtl, m_rtl, r_rtl, e_rtl) =
            reconcile_kerning_table(&station.kerning_rtl, &second_trans, &first_trans);

        let ltr_changed = next_ltr != station.kerning;
        let rtl_changed = next_rtl != station.kerning_rtl;
        migrated_pair_count += m_ltr + m_rtl;
        removed_orphan_count += r_ltr + r_rtl;
        preserved_exception_count += e_ltr + e_rtl;

        if ltr_changed || rtl_changed {
            station_patches.push(StationKerningPatch {
                station_id: station.id.clone(),
                kerning: if ltr_changed {
                    Some(flatten_kerning_table(&next_ltr))
                } else {
                    None
                },
                kerning_rtl: if rtl_changed {
                    Some(flatten_kerning_table(&next_rtl))
                } else {
                    None
                },
            });
        }
    }

    KerningPairReconcilePatch {
        migrated_pair_count,
        removed_orphan_count,
        preserved_exception_count,
        station_patches,
    }
}

/// Pure read-only reconciliation comparing `(prev_first, prev_second)` against the
/// layer’s current `first_kern_groups` and `second_kern_groups`.
pub fn compute_reconcile_kerning_pairs_for_group_changes(
    layer: &FontLayer,
    prev_first: Option<&KerningGroupsMap>,
    prev_second: Option<&KerningGroupsMap>,
    migrate_emptied_into_existing: bool,
) -> KerningPairReconcilePatch {
    compute_reconcile_kerning_pairs_for_groups(
        layer,
        prev_first,
        layer.first_kern_groups(),
        prev_second,
        layer.second_kern_groups(),
        migrate_emptied_into_existing,
    )
}

/// Apply kerning-pair reconciliation in place on `layer`.
/// Returns `(migrated_pair_count, removed_orphan_count, preserved_exception_count)`.
pub fn reconcile_kerning_pairs_for_group_changes(
    layer: &mut FontLayer,
    prev_first: Option<&KerningGroupsMap>,
    prev_second: Option<&KerningGroupsMap>,
    migrate_emptied_into_existing: bool,
) -> (usize, usize, usize) {
    let first_trans = analyze_side_group_transition(
        prev_first,
        layer.first_kern_groups(),
        migrate_emptied_into_existing,
    );
    let second_trans = analyze_side_group_transition(
        prev_second,
        layer.second_kern_groups(),
        migrate_emptied_into_existing,
    );
    if first_trans.is_noop() && second_trans.is_noop() {
        return (0, 0, 0);
    }
    let mut migrated_total = 0usize;
    let mut removed_total = 0usize;
    let mut preserved_total = 0usize;
    for station in layer.stations_mut() {
        let (next_ltr, m_ltr, r_ltr, e_ltr) =
            reconcile_kerning_table(&station.kerning, &first_trans, &second_trans);
        if next_ltr != station.kerning {
            station.kerning = next_ltr;
        }
        migrated_total += m_ltr;
        removed_total += r_ltr;
        preserved_total += e_ltr;

        let (next_rtl, m_rtl, r_rtl, e_rtl) =
            reconcile_kerning_table(&station.kerning_rtl, &second_trans, &first_trans);
        if next_rtl != station.kerning_rtl {
            station.kerning_rtl = next_rtl;
        }
        migrated_total += m_rtl;
        removed_total += r_rtl;
        preserved_total += e_rtl;
    }
    (migrated_total, removed_total, preserved_total)
}

fn compute_group_remaps(
    old_groups: &IndexMap<SmolStr, Vec<SmolStr>>,
    new_groups: &IndexMap<SmolStr, Vec<SmolStr>>,
) -> BTreeMap<String, String> {
    let mut new_by_glyph: HashMap<&str, &str> = HashMap::new();
    for (gname, members) in new_groups {
        for m in members {
            new_by_glyph.insert(m.as_str(), gname.as_str());
        }
    }
    let mut remaps = BTreeMap::new();
    for (old_name, old_members) in old_groups {
        if old_members.is_empty() || new_groups.contains_key(old_name) {
            continue;
        }
        let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
        for member in old_members {
            if let Some(&target) = new_by_glyph.get(member.as_str()) {
                *counts.entry(target).or_insert(0) += 1;
            }
        }
        if let Some((&best_target, &best_count)) = counts.iter().max_by_key(|(_, c)| *c) {
            if best_count * 2 >= old_members.len() && best_target != old_name.as_str() {
                remaps.insert(old_name.to_string(), best_target.to_string());
            }
        }
    }
    remaps
}

fn remap_pair_key(
    key: &SmolStr,
    remaps: &BTreeMap<String, String>,
) -> Option<SmolStr> {
    let stripped = key.strip_prefix('@')?;
    let next = remaps.get(stripped)?;
    Some(SmolStr::new(format!("@{next}")))
}

fn count_or_apply_station_remaps(
    layer: &mut FontLayer,
    first_remaps: &BTreeMap<String, String>,
    second_remaps: &BTreeMap<String, String>,
    apply: bool,
) -> usize {
    if first_remaps.is_empty() && second_remaps.is_empty() {
        return 0;
    }
    let mut migrated = 0usize;
    let remap_table = |table: &IndexMap<(SmolStr, SmolStr), i16>,
                       l_map: &BTreeMap<String, String>,
                       r_map: &BTreeMap<String, String>|
     -> (IndexMap<(SmolStr, SmolStr), i16>, usize) {
        let mut next: IndexMap<(SmolStr, SmolStr), i16> = IndexMap::new();
        let mut count = 0usize;
        // Pass 1: preserve non-remapped pairs so explicit existing pairs win.
        for ((l, r), &val) in table {
            let nl = remap_pair_key(l, l_map);
            let nr = remap_pair_key(r, r_map);
            if nl.is_none() && nr.is_none() {
                next.insert((l.clone(), r.clone()), val);
            }
        }
        // Pass 2: migrate remapped pairs into non-conflicting slots.
        for ((l, r), &val) in table {
            let nl = remap_pair_key(l, l_map);
            let nr = remap_pair_key(r, r_map);
            if nl.is_some() || nr.is_some() {
                let target_key = (nl.unwrap_or_else(|| l.clone()), nr.unwrap_or_else(|| r.clone()));
                if !next.contains_key(&target_key) {
                    next.insert(target_key, val);
                    count += 1;
                }
            }
        }
        (next, count)
    };

    if apply {
        for station in layer.stations_mut() {
            let (next_ltr, c_ltr) = remap_table(&station.kerning, first_remaps, second_remaps);
            if c_ltr > 0 || next_ltr.len() != station.kerning.len() {
                station.kerning = next_ltr;
            }
            migrated += c_ltr;
            // RTL uses second_kern_groups on first side, first_kern_groups on second side.
            let (next_rtl, c_rtl) = remap_table(&station.kerning_rtl, second_remaps, first_remaps);
            if c_rtl > 0 || next_rtl.len() != station.kerning_rtl.len() {
                station.kerning_rtl = next_rtl;
            }
            migrated += c_rtl;
        }
    } else {
        for station in layer.stations() {
            let (_, c_ltr) = remap_table(&station.kerning, first_remaps, second_remaps);
            migrated += c_ltr;
            let (_, c_rtl) = remap_table(&station.kerning_rtl, second_remaps, first_remaps);
            migrated += c_rtl;
        }
    }
    migrated
}

/// Plan automatic kerning groups across the entire font (or a subset of glyphs).
///
/// Precedence per glyph side:
/// 1. Automatic composite inheritance (first resolved base for left, last for right).
/// 2. Skill kerning-group hint for non-composite glyphs.
pub fn plan_automatic_kerning_groups(
    layer: &FontLayer,
    skill_hints: &HashMap<SmolStr, SkillKerningGroupHint>,
    mode: KerningGroupAutoMode,
    skip_glyphs: &HashSet<SmolStr>,
    only_glyphs: Option<&HashSet<SmolStr>>,
    only_side: Option<GlyphKerningSide>,
) -> KerningGroupPlan {
    let old_first = layer.first_kern_groups().clone();
    let old_second = layer.second_kern_groups().clone();
    let mut next_first = old_first.clone();
    let mut next_second = old_second.clone();

    let mut changes = Vec::new();
    let mut kept_count = 0usize;

    let order = layer.glyph_order();
    let mut composite_glyphs: Vec<SmolStr> = Vec::new();
    let mut base_glyphs: Vec<SmolStr> = Vec::new();

    for gname in &order {
        if let Some(filter) = only_glyphs {
            if !filter.contains(gname) {
                continue;
            }
        }
        let Some(glyph) = layer.get_glyph(gname) else {
            continue;
        };
        if is_skippable_glyph(glyph, skip_glyphs) {
            continue;
        }
        let has_auto_composite = glyph
            .layers
            .iter()
            .any(|d| !d.is_background && is_automatic_aligned_drawing(d));
        if has_auto_composite {
            composite_glyphs.push(gname.clone());
        } else {
            base_glyphs.push(gname.clone());
        }
    }

    let sides: &[GlyphKerningSide] = match only_side {
        Some(GlyphKerningSide::Left) => &[GlyphKerningSide::Left],
        Some(GlyphKerningSide::Right) => &[GlyphKerningSide::Right],
        None => &[GlyphKerningSide::Left, GlyphKerningSide::Right],
    };

    // Pass 1: Non-composite glyphs receive skill-defined groups.
    for gname in &base_glyphs {
        let hint = skill_hints.get(gname);
        let is_excluded = hint.is_some_and(|h| h.exclude);
        for &side in sides {
            let map = if side.is_first_group_map() {
                &mut next_first
            } else {
                &mut next_second
            };
            let current = find_group_for_glyph(map, gname.as_str());
            if mode == KerningGroupAutoMode::FillMissing && current.is_some() {
                kept_count += 1;
                continue;
            }
            if is_excluded {
                if mode == KerningGroupAutoMode::ReplaceAll && current.is_some() {
                    set_glyph_group_in_map(map, gname, None);
                    changes.push(KerningGroupChangeRow {
                        glyph: gname.to_string(),
                        side: side.as_str().to_string(),
                        previous_group: current.map(|s| s.to_string()),
                        next_group: None,
                        source: "exclude:tabular".to_string(),
                    });
                }
                continue;
            }
            let suggested = hint
                .and_then(|h| match side {
                    GlyphKerningSide::Left => h.left.as_ref(),
                    GlyphKerningSide::Right => h.right.as_ref(),
                })
                .and_then(|raw| normalize_group_name(raw.as_str()));
            let Some(target_group) = suggested else {
                if current.is_some() {
                    kept_count += 1;
                }
                continue;
            };
            if current.as_ref() == Some(&target_group) {
                kept_count += 1;
                continue;
            }
            set_glyph_group_in_map(map, gname, Some(&target_group));
            changes.push(KerningGroupChangeRow {
                glyph: gname.to_string(),
                side: side.as_str().to_string(),
                previous_group: current.map(|s| s.to_string()),
                next_group: Some(target_group.to_string()),
                source: "skill".to_string(),
            });
        }
    }

    // Pass 2: Automatic composites inherit from their resolved terminal bases.
    for gname in &composite_glyphs {
        let is_excluded = skill_hints.get(gname).is_some_and(|h| h.exclude);
        for &side in sides {
            let current = {
                let map = if side.is_first_group_map() {
                    &next_first
                } else {
                    &next_second
                };
                find_group_for_glyph(map, gname.as_str())
            };
            if mode == KerningGroupAutoMode::FillMissing && current.is_some() {
                kept_count += 1;
                continue;
            }
            if is_excluded {
                if mode == KerningGroupAutoMode::ReplaceAll && current.is_some() {
                    let map = if side.is_first_group_map() {
                        &mut next_first
                    } else {
                        &mut next_second
                    };
                    set_glyph_group_in_map(map, gname, None);
                    changes.push(KerningGroupChangeRow {
                        glyph: gname.to_string(),
                        side: side.as_str().to_string(),
                        previous_group: current.map(|s| s.to_string()),
                        next_group: None,
                        source: "exclude:tabular".to_string(),
                    });
                }
                continue;
            }
            let terminal = resolve_automatic_composite_terminal(layer, gname.as_str(), None, side);
            let Some(terminal_key) = terminal else {
                // Fall back to skill hint if automatic composite has no resolved base.
                let suggested = skill_hints
                    .get(gname)
                    .and_then(|h| match side {
                        GlyphKerningSide::Left => h.left.as_ref(),
                        GlyphKerningSide::Right => h.right.as_ref(),
                    })
                    .and_then(|raw| normalize_group_name(raw.as_str()));
                if let Some(target_group) = suggested {
                    if current.as_ref() != Some(&target_group) {
                        let map = if side.is_first_group_map() {
                            &mut next_first
                        } else {
                            &mut next_second
                        };
                        set_glyph_group_in_map(map, gname, Some(&target_group));
                        changes.push(KerningGroupChangeRow {
                            glyph: gname.to_string(),
                            side: side.as_str().to_string(),
                            previous_group: current.map(|s| s.to_string()),
                            next_group: Some(target_group.to_string()),
                            source: "skill".to_string(),
                        });
                    } else if current.is_some() {
                        kept_count += 1;
                    }
                } else if current.is_some() {
                    kept_count += 1;
                }
                continue;
            };

            let map = if side.is_first_group_map() {
                &mut next_first
            } else {
                &mut next_second
            };
            let terminal_group =
                if let Some(existing_term) = find_group_for_glyph(map, terminal_key.as_str()) {
                    existing_term
                } else {
                    // Check if skill suggested a group for the terminal glyph (even if filtered out).
                    let from_skill = skill_hints
                        .get(&terminal_key)
                        .and_then(|h| match side {
                            GlyphKerningSide::Left => h.left.as_ref(),
                            GlyphKerningSide::Right => h.right.as_ref(),
                        })
                        .and_then(|raw| normalize_group_name(raw.as_str()));
                    let created = from_skill.unwrap_or_else(|| terminal_key.clone());
                    if set_glyph_group_in_map(map, &terminal_key, Some(&created)) {
                        changes.push(KerningGroupChangeRow {
                            glyph: terminal_key.to_string(),
                            side: side.as_str().to_string(),
                            previous_group: None,
                            next_group: Some(created.to_string()),
                            source: format!("base:{terminal_key}"),
                        });
                    }
                    created
                };

            if current.as_ref() == Some(&terminal_group) {
                kept_count += 1;
                continue;
            }
            set_glyph_group_in_map(map, gname, Some(&terminal_group));
            changes.push(KerningGroupChangeRow {
                glyph: gname.to_string(),
                side: side.as_str().to_string(),
                previous_group: current.map(|s| s.to_string()),
                next_group: Some(terminal_group.to_string()),
                source: format!("composite:{terminal_key}"),
            });
        }
    }

    let (first_remaps, second_remaps) = if mode == KerningGroupAutoMode::ReplaceAll {
        (
            compute_group_remaps(&old_first, &next_first),
            compute_group_remaps(&old_second, &next_second),
        )
    } else {
        (BTreeMap::new(), BTreeMap::new())
    };

    let reconcile = compute_reconcile_kerning_pairs_for_groups(
        layer,
        Some(&old_first),
        &next_first,
        Some(&old_second),
        &next_second,
        mode == KerningGroupAutoMode::ReplaceAll,
    );

    KerningGroupPlan {
        changes,
        kept_count,
        migrated_pair_count: reconcile.migrated_pair_count,
        preserved_exception_count: reconcile.preserved_exception_count,
        next_first_groups: next_first,
        next_second_groups: next_second,
        first_remaps,
        second_remaps,
    }
}

/// Apply automatic kerning groups to `layer` and return the plan describing all changes.
pub fn apply_automatic_kerning_groups(
    layer: &mut FontLayer,
    skill_hints: &HashMap<SmolStr, SkillKerningGroupHint>,
    mode: KerningGroupAutoMode,
    skip_glyphs: &HashSet<SmolStr>,
    only_glyphs: Option<&HashSet<SmolStr>>,
    only_side: Option<GlyphKerningSide>,
    enable_managed: bool,
) -> KerningGroupPlan {
    let old_first = layer.first_kern_groups().clone();
    let old_second = layer.second_kern_groups().clone();
    let mut plan = plan_automatic_kerning_groups(
        layer,
        skill_hints,
        mode,
        skip_glyphs,
        only_glyphs,
        only_side,
    );

    if enable_managed {
        set_font_manages_kerning_groups(layer, true);
    }

    let first_changed = layer.first_kern_groups() != &plan.next_first_groups;
    let second_changed = layer.second_kern_groups() != &plan.next_second_groups;
    if first_changed {
        *layer.first_kern_groups_mut() = plan.next_first_groups.clone();
    }
    if second_changed {
        *layer.second_kern_groups_mut() = plan.next_second_groups.clone();
    }

    if first_changed || second_changed {
        let (migrated, _, preserved) = reconcile_kerning_pairs_for_group_changes(
            layer,
            if first_changed { Some(&old_first) } else { None },
            if second_changed { Some(&old_second) } else { None },
            mode == KerningGroupAutoMode::ReplaceAll,
        );
        plan.migrated_pair_count = migrated;
        plan.preserved_exception_count = preserved;
    }

    if !plan.changes.is_empty() {
        let affected: Vec<SmolStr> = plan
            .changes
            .iter()
            .map(|c| SmolStr::new(c.glyph.as_str()))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let _ = recompose_for_kerning_group_membership(layer, &affected);
    }

    plan
}

/// Reconcile automatic composites that depend on `changed_base_glyphs` when managed mode is ON.
///
/// If a base glyph moved from `prev_terminal_group` to `terminal_group`, every automatic
/// composite resolving to that base whose current group still matched `prev_terminal_group`
/// follows it into `terminal_group`. Composites with a different group (or cleared when the
/// base was grouped) are treated as manual overrides and left untouched.
pub fn propagate_base_group_changes_to_composites(
    layer: &mut FontLayer,
    changed_base_glyphs: &[SmolStr],
    previous_first_groups: Option<&IndexMap<SmolStr, Vec<SmolStr>>>,
    previous_second_groups: Option<&IndexMap<SmolStr, Vec<SmolStr>>>,
) -> Vec<KerningGroupChangeRow> {
    if !font_manages_kerning_groups(layer) || changed_base_glyphs.is_empty() {
        return Vec::new();
    }
    let changed_set: HashSet<&str> = changed_base_glyphs.iter().map(SmolStr::as_str).collect();
    let order = layer.glyph_order();
    let mut updates: Vec<(SmolStr, GlyphKerningSide, Option<SmolStr>, Option<SmolStr>, SmolStr)> =
        Vec::new();

    for gname in &order {
        let Some(glyph) = layer.get_glyph(gname) else {
            continue;
        };
        if !glyph
            .layers
            .iter()
            .any(|d| !d.is_background && is_automatic_aligned_drawing(d))
        {
            continue;
        }
        for side in [GlyphKerningSide::Left, GlyphKerningSide::Right] {
            let Some(prev_map) = (if side.is_first_group_map() {
                previous_first_groups
            } else {
                previous_second_groups
            }) else {
                continue;
            };
            let Some(terminal) =
                resolve_automatic_composite_terminal(layer, gname.as_str(), None, side)
            else {
                continue;
            };
            if !changed_set.contains(terminal.as_str()) {
                continue;
            }
            let map = if side.is_first_group_map() {
                layer.first_kern_groups()
            } else {
                layer.second_kern_groups()
            };
            let prev_terminal_group = find_group_for_glyph(prev_map, terminal.as_str());
            let terminal_group = find_group_for_glyph(map, terminal.as_str());
            if prev_terminal_group == terminal_group {
                continue;
            }
            let current = find_group_for_glyph(map, gname.as_str());
            if current == prev_terminal_group && current != terminal_group {
                updates.push((gname.clone(), side, current, terminal_group, terminal));
            }
        }
    }

    let mut rows = Vec::new();
    let mut touched = BTreeSet::new();
    for (gname, side, prev, next, terminal) in updates {
        let map = if side.is_first_group_map() {
            layer.first_kern_groups_mut()
        } else {
            layer.second_kern_groups_mut()
        };
        if set_glyph_group_in_map(map, &gname, next.as_ref()) {
            touched.insert(gname.clone());
            rows.push(KerningGroupChangeRow {
                glyph: gname.to_string(),
                side: side.as_str().to_string(),
                previous_group: prev.map(|s| s.to_string()),
                next_group: next.map(|s| s.to_string()),
                source: format!("composite:{terminal}"),
            });
        }
    }

    if !touched.is_empty() {
        let list: Vec<SmolStr> = touched.into_iter().collect();
        let _ = recompose_for_kerning_group_membership(layer, &list);
    }

    rows
}

/// Rename a kerning group and rewrite all LTR and RTL kerning pairs that reference it.
pub fn rename_kerning_group(
    layer: &mut FontLayer,
    is_first: bool,
    old_name: &str,
    new_name: &str,
) -> CoreResult<KerningGroupRenameResult> {
    let old_norm = normalize_group_name(old_name)
        .ok_or_else(|| CoreError::InvalidArgument("Old group name cannot be empty".into()))?;
    let new_norm = normalize_group_name(new_name)
        .ok_or_else(|| CoreError::InvalidArgument("New group name cannot be empty".into()))?;
    if old_norm == new_norm {
        return Ok(KerningGroupRenameResult {
            changed: false,
            updated_pair_count: 0,
        });
    }

    {
        let map = if is_first {
            layer.first_kern_groups()
        } else {
            layer.second_kern_groups()
        };
        if !map.contains_key(&old_norm) {
            return Err(CoreError::InvalidArgument(format!(
                "Kerning group “{old_norm}” does not exist"
            )));
        }
        if map.contains_key(&new_norm) {
            return Err(CoreError::InvalidArgument(format!(
                "Kerning group “{new_norm}” already exists"
            )));
        }
    }

    let members = {
        let map = if is_first {
            layer.first_kern_groups_mut()
        } else {
            layer.second_kern_groups_mut()
        };
        let Some(members) = map.shift_remove(&old_norm) else {
            return Ok(KerningGroupRenameResult {
                changed: false,
                updated_pair_count: 0,
            });
        };
        map.insert(new_norm.clone(), members.clone());
        members
    };

    let mut first_remaps = BTreeMap::new();
    let mut second_remaps = BTreeMap::new();
    if is_first {
        first_remaps.insert(old_norm.to_string(), new_norm.to_string());
    } else {
        second_remaps.insert(old_norm.to_string(), new_norm.to_string());
    }
    let updated_pair_count =
        count_or_apply_station_remaps(layer, &first_remaps, &second_remaps, true);

    if !members.is_empty() {
        let _ = recompose_for_kerning_group_membership(layer, &members);
    }

    Ok(KerningGroupRenameResult {
        changed: true,
        updated_pair_count,
    })
}

/// Merge `source_name` kerning group into `target_name`, migrating non-conflicting pairs
/// and deleting `source_name`.
pub fn merge_kerning_groups(
    layer: &mut FontLayer,
    is_first: bool,
    source_name: &str,
    target_name: &str,
) -> CoreResult<KerningGroupMergeResult> {
    let source = normalize_group_name(source_name)
        .ok_or_else(|| CoreError::InvalidArgument("Source group name cannot be empty".into()))?;
    let target = normalize_group_name(target_name)
        .ok_or_else(|| CoreError::InvalidArgument("Target group name cannot be empty".into()))?;
    if source == target {
        return Ok(KerningGroupMergeResult {
            changed: false,
            moved_member_count: 0,
            migrated_pair_count: 0,
            removed_pair_count: 0,
        });
    }

    {
        let map = if is_first {
            layer.first_kern_groups()
        } else {
            layer.second_kern_groups()
        };
        if !map.contains_key(&source) {
            return Err(CoreError::InvalidArgument(format!(
                "Kerning group “{source}” does not exist"
            )));
        }
        if !map.contains_key(&target) {
            return Err(CoreError::InvalidArgument(format!(
                "Kerning group “{target}” does not exist"
            )));
        }
    }

    let moved_members = {
        let map = if is_first {
            layer.first_kern_groups_mut()
        } else {
            layer.second_kern_groups_mut()
        };
        let source_members = map.shift_remove(&source).unwrap_or_default();
        let target_members = map.entry(target.clone()).or_default();
        let mut moved = Vec::new();
        for m in source_members {
            if !target_members.iter().any(|existing| existing == &m) {
                target_members.push(m.clone());
                moved.push(m);
            }
        }
        target_members.sort();
        moved
    };

    let old_key = SmolStr::new(format!("@{source}"));
    let new_key = SmolStr::new(format!("@{target}"));
    let mut migrated_pair_count = 0usize;
    let mut removed_pair_count = 0usize;

    let merge_table = |table: &IndexMap<(SmolStr, SmolStr), i16>,
                       match_left: bool|
     -> (IndexMap<(SmolStr, SmolStr), i16>, usize, usize) {
        let mut next: IndexMap<(SmolStr, SmolStr), i16> = IndexMap::new();
        let mut migrated = 0usize;
        let mut removed = 0usize;
        for ((l, r), &val) in table {
            let hits = if match_left { l == &old_key } else { r == &old_key };
            if !hits {
                next.insert((l.clone(), r.clone()), val);
            }
        }
        for ((l, r), &val) in table {
            let hits = if match_left { l == &old_key } else { r == &old_key };
            if hits {
                let candidate = if match_left {
                    (new_key.clone(), r.clone())
                } else {
                    (l.clone(), new_key.clone())
                };
                if !next.contains_key(&candidate) {
                    next.insert(candidate, val);
                    migrated += 1;
                } else {
                    removed += 1;
                }
            }
        }
        (next, migrated, removed)
    };

    for station in layer.stations_mut() {
        let (next_ltr, m_ltr, r_ltr) = merge_table(&station.kerning, is_first);
        if m_ltr > 0 || r_ltr > 0 {
            station.kerning = next_ltr;
        }
        migrated_pair_count += m_ltr;
        removed_pair_count += r_ltr;

        let (next_rtl, m_rtl, r_rtl) = merge_table(&station.kerning_rtl, !is_first);
        if m_rtl > 0 || r_rtl > 0 {
            station.kerning_rtl = next_rtl;
        }
        migrated_pair_count += m_rtl;
        removed_pair_count += r_rtl;
    }

    if !moved_members.is_empty() {
        let _ = recompose_for_kerning_group_membership(layer, &moved_members);
    }

    Ok(KerningGroupMergeResult {
        changed: true,
        moved_member_count: moved_members.len(),
        migrated_pair_count,
        removed_pair_count,
    })
}

fn resolve_without_pair(
    table: &IndexMap<(SmolStr, SmolStr), i16>,
    first_groups_map: &IndexMap<SmolStr, Vec<SmolStr>>,
    second_groups_map: &IndexMap<SmolStr, Vec<SmolStr>>,
    exclude: &(SmolStr, SmolStr),
) -> Option<i16> {
    let (left, right) = exclude;
    let first_keys: Vec<SmolStr> = if left.starts_with('@') {
        vec![left.clone()]
    } else {
        let mut keys = vec![left.clone()];
        keys.extend(collect_kern_group_keys(first_groups_map, left.as_str()));
        keys
    };
    let second_keys: Vec<SmolStr> = if right.starts_with('@') {
        vec![right.clone()]
    } else {
        let mut keys = vec![right.clone()];
        keys.extend(collect_kern_group_keys(second_groups_map, right.as_str()));
        keys
    };

    let glyph_first: Vec<&SmolStr> = first_keys.iter().filter(|k| !k.starts_with('@')).collect();
    let group_first: Vec<&SmolStr> = first_keys.iter().filter(|k| k.starts_with('@')).collect();
    let glyph_second: Vec<&SmolStr> = second_keys.iter().filter(|k| !k.starts_with('@')).collect();
    let group_second: Vec<&SmolStr> = second_keys.iter().filter(|k| k.starts_with('@')).collect();

    let tiers = [
        (&glyph_first, &glyph_second),
        (&glyph_first, &group_second),
        (&group_first, &glyph_second),
        (&group_first, &group_second),
    ];
    for (f_list, s_list) in tiers {
        for fk in f_list {
            for sk in s_list {
                if fk.as_str() == exclude.0.as_str() && sk.as_str() == exclude.1.as_str() {
                    continue;
                }
                if let Some(&val) = table.get(&((*fk).clone(), (*sk).clone())) {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn cleanup_kerning_table(
    table: &IndexMap<(SmolStr, SmolStr), i16>,
    first_groups_map: &IndexMap<SmolStr, Vec<SmolStr>>,
    second_groups_map: &IndexMap<SmolStr, Vec<SmolStr>>,
) -> (IndexMap<(SmolStr, SmolStr), i16>, usize, usize) {
    let mut working = table.clone();
    let mut promoted_count = 0usize;
    let mut removed_redundant_count = 0usize;

    // Step 1: Promote unambiguous direct glyph pairs into missing group pairs.
    let mut candidate_promotions: BTreeMap<(SmolStr, SmolStr), Vec<((SmolStr, SmolStr), i16)>> =
        BTreeMap::new();
    for ((l, r), &val) in &working {
        let target_l = if l.starts_with('@') {
            l.clone()
        } else if let Some(g) = collect_kern_group_keys(first_groups_map, l.as_str()).into_iter().next() {
            g
        } else {
            l.clone()
        };
        let target_r = if r.starts_with('@') {
            r.clone()
        } else if let Some(g) = collect_kern_group_keys(second_groups_map, r.as_str()).into_iter().next() {
            g
        } else {
            r.clone()
        };
        if (target_l.as_str() == l.as_str() && target_r.as_str() == r.as_str())
            || working.contains_key(&(target_l.clone(), target_r.clone()))
        {
            continue;
        }
        candidate_promotions
            .entry((target_l, target_r))
            .or_default()
            .push(((l.clone(), r.clone()), val));
    }

    for (target_pair, sources) in candidate_promotions {
        let Some(&(_, first_val)) = sources.first() else {
            continue;
        };
        // Only promote when all contributing direct pairs agree on the same value.
        if sources.iter().all(|(_, v)| *v == first_val) {
            working.insert(target_pair, first_val);
            for (src_pair, _) in sources {
                working.shift_remove(&src_pair);
                promoted_count += 1;
            }
        }
    }

    // Step 2: Remove redundant exceptions whose value already matches the fallback.
    let keys: Vec<(SmolStr, SmolStr)> = working.keys().cloned().collect();
    for pair in keys {
        if pair.0.starts_with('@') && pair.1.starts_with('@') {
            continue;
        }
        let Some(&val) = working.get(&pair) else {
            continue;
        };
        let inherited =
            resolve_without_pair(&working, first_groups_map, second_groups_map, &pair);
        let redundant = match inherited {
            Some(inh) => inh == val,
            None => val == 0,
        };
        if redundant {
            working.shift_remove(&pair);
            removed_redundant_count += 1;
        }
    }

    (working, promoted_count, removed_redundant_count)
}

/// Preflight kerning-pair promotion and redundant-exception cleanup without mutating `layer`.
pub fn plan_kerning_pair_cleanup(layer: &FontLayer) -> KerningPairCleanupPlan {
    let mut promoted_count = 0usize;
    let mut removed_redundant_count = 0usize;
    let first_groups = layer.first_kern_groups();
    let second_groups = layer.second_kern_groups();

    for station in layer.stations() {
        let (_, p_ltr, r_ltr) =
            cleanup_kerning_table(&station.kerning, first_groups, second_groups);
        promoted_count += p_ltr;
        removed_redundant_count += r_ltr;

        let (_, p_rtl, r_rtl) =
            cleanup_kerning_table(&station.kerning_rtl, second_groups, first_groups);
        promoted_count += p_rtl;
        removed_redundant_count += r_rtl;
    }

    KerningPairCleanupPlan {
        promoted_count,
        removed_redundant_count,
    }
}

/// Apply kerning-pair promotion and redundant-exception cleanup across all stations.
pub fn apply_kerning_pair_cleanup(layer: &mut FontLayer) -> KerningPairCleanupPlan {
    let first_groups = layer.first_kern_groups().clone();
    let second_groups = layer.second_kern_groups().clone();
    let mut promoted_count = 0usize;
    let mut removed_redundant_count = 0usize;

    for station in layer.stations_mut() {
        let (next_ltr, p_ltr, r_ltr) =
            cleanup_kerning_table(&station.kerning, &first_groups, &second_groups);
        if p_ltr > 0 || r_ltr > 0 {
            station.kerning = next_ltr;
        }
        promoted_count += p_ltr;
        removed_redundant_count += r_ltr;

        let (next_rtl, p_rtl, r_rtl) =
            cleanup_kerning_table(&station.kerning_rtl, &second_groups, &first_groups);
        if p_rtl > 0 || r_rtl > 0 {
            station.kerning_rtl = next_rtl;
        }
        promoted_count += p_rtl;
        removed_redundant_count += r_rtl;
    }

    KerningPairCleanupPlan {
        promoted_count,
        removed_redundant_count,
    }
}

/// Pure read-only version of `rename_kerning_group` returning patches for WASM/JS bridges.
pub fn compute_kerning_group_rename(
    layer: &FontLayer,
    is_first: bool,
    old_name: &str,
    new_name: &str,
) -> CoreResult<KerningGroupRenamePatch> {
    let old_norm = normalize_group_name(old_name)
        .ok_or_else(|| CoreError::InvalidArgument("Old group name cannot be empty".into()))?;
    let new_norm = normalize_group_name(new_name)
        .ok_or_else(|| CoreError::InvalidArgument("New group name cannot be empty".into()))?;
    let current_groups = if is_first {
        layer.first_kern_groups()
    } else {
        layer.second_kern_groups()
    };
    if old_norm == new_norm {
        return Ok(KerningGroupRenamePatch {
            changed: false,
            updated_pair_count: 0,
            next_groups: current_groups.clone(),
            station_patches: Vec::new(),
        });
    }
    if !current_groups.contains_key(&old_norm) {
        return Err(CoreError::InvalidArgument(format!(
            "Kerning group “{old_norm}” does not exist"
        )));
    }
    if current_groups.contains_key(&new_norm) {
        return Err(CoreError::InvalidArgument(format!(
            "Kerning group “{new_norm}” already exists"
        )));
    }
    let mut next_groups = current_groups.clone();
    if let Some(members) = next_groups.shift_remove(&old_norm) {
        next_groups.insert(new_norm.clone(), members);
    }
    let mut first_remaps = BTreeMap::new();
    let mut second_remaps = BTreeMap::new();
    if is_first {
        first_remaps.insert(old_norm.to_string(), new_norm.to_string());
    } else {
        second_remaps.insert(old_norm.to_string(), new_norm.to_string());
    }
    let (station_patches, updated_pair_count) =
        compute_station_remap_patches(layer, &first_remaps, &second_remaps);
    Ok(KerningGroupRenamePatch {
        changed: true,
        updated_pair_count,
        next_groups,
        station_patches,
    })
}

/// Compute station kerning patches for group remaps without mutating `layer`.
pub fn compute_station_remap_patches(
    layer: &FontLayer,
    first_remaps: &BTreeMap<String, String>,
    second_remaps: &BTreeMap<String, String>,
) -> (Vec<StationKerningPatch>, usize) {
    if first_remaps.is_empty() && second_remaps.is_empty() {
        return (Vec::new(), 0);
    }
    let remap_table = |table: &IndexMap<(SmolStr, SmolStr), i16>,
                       l_map: &BTreeMap<String, String>,
                       r_map: &BTreeMap<String, String>|
     -> (IndexMap<(SmolStr, SmolStr), i16>, usize) {
        let mut next: IndexMap<(SmolStr, SmolStr), i16> = IndexMap::new();
        let mut count = 0usize;
        for ((l, r), &val) in table {
            if remap_pair_key(l, l_map).is_none() && remap_pair_key(r, r_map).is_none() {
                next.insert((l.clone(), r.clone()), val);
            }
        }
        for ((l, r), &val) in table {
            let nl = remap_pair_key(l, l_map);
            let nr = remap_pair_key(r, r_map);
            if nl.is_some() || nr.is_some() {
                let target_key = (nl.unwrap_or_else(|| l.clone()), nr.unwrap_or_else(|| r.clone()));
                if !next.contains_key(&target_key) {
                    next.insert(target_key, val);
                    count += 1;
                }
            }
        }
        (next, count)
    };
    let mut patches = Vec::new();
    let mut total = 0usize;
    for station in layer.stations() {
        let (next_ltr, c_ltr) = remap_table(&station.kerning, first_remaps, second_remaps);
        let (next_rtl, c_rtl) = remap_table(&station.kerning_rtl, second_remaps, first_remaps);
        let ltr_changed = c_ltr > 0 || next_ltr.len() != station.kerning.len();
        let rtl_changed = c_rtl > 0 || next_rtl.len() != station.kerning_rtl.len();
        if ltr_changed || rtl_changed {
            patches.push(StationKerningPatch {
                station_id: station.id.clone(),
                kerning: if ltr_changed {
                    Some(flatten_kerning_table(&next_ltr))
                } else {
                    None
                },
                kerning_rtl: if rtl_changed {
                    Some(flatten_kerning_table(&next_rtl))
                } else {
                    None
                },
            });
        }
        total += c_ltr + c_rtl;
    }
    (patches, total)
}

/// Pure read-only version of `merge_kerning_groups` returning patches for WASM/JS bridges.
pub fn compute_kerning_group_merge(
    layer: &FontLayer,
    is_first: bool,
    source_name: &str,
    target_name: &str,
) -> CoreResult<KerningGroupMergePatch> {
    let source = normalize_group_name(source_name)
        .ok_or_else(|| CoreError::InvalidArgument("Source group name cannot be empty".into()))?;
    let target = normalize_group_name(target_name)
        .ok_or_else(|| CoreError::InvalidArgument("Target group name cannot be empty".into()))?;
    let current_groups = if is_first {
        layer.first_kern_groups()
    } else {
        layer.second_kern_groups()
    };
    if source == target {
        return Ok(KerningGroupMergePatch {
            changed: false,
            moved_member_count: 0,
            migrated_pair_count: 0,
            removed_pair_count: 0,
            next_groups: current_groups.clone(),
            station_patches: Vec::new(),
        });
    }
    if !current_groups.contains_key(&source) {
        return Err(CoreError::InvalidArgument(format!(
            "Kerning group “{source}” does not exist"
        )));
    }
    if !current_groups.contains_key(&target) {
        return Err(CoreError::InvalidArgument(format!(
            "Kerning group “{target}” does not exist"
        )));
    }

    let mut next_groups = current_groups.clone();
    let source_members = next_groups.shift_remove(&source).unwrap_or_default();
    let target_members = next_groups.entry(target.clone()).or_default();
    let mut moved_member_count = 0usize;
    for m in source_members {
        if !target_members.iter().any(|existing| existing == &m) {
            target_members.push(m);
            moved_member_count += 1;
        }
    }
    target_members.sort();

    let old_key = SmolStr::new(format!("@{source}"));
    let new_key = SmolStr::new(format!("@{target}"));
    let merge_table = |table: &IndexMap<(SmolStr, SmolStr), i16>,
                       match_left: bool|
     -> (IndexMap<(SmolStr, SmolStr), i16>, usize, usize) {
        let mut next: IndexMap<(SmolStr, SmolStr), i16> = IndexMap::new();
        let mut migrated = 0usize;
        let mut removed = 0usize;
        for ((l, r), &val) in table {
            let hits = if match_left { l == &old_key } else { r == &old_key };
            if !hits {
                next.insert((l.clone(), r.clone()), val);
            }
        }
        for ((l, r), &val) in table {
            let hits = if match_left { l == &old_key } else { r == &old_key };
            if hits {
                let candidate = if match_left {
                    (new_key.clone(), r.clone())
                } else {
                    (l.clone(), new_key.clone())
                };
                if !next.contains_key(&candidate) {
                    next.insert(candidate, val);
                    migrated += 1;
                } else {
                    removed += 1;
                }
            }
        }
        (next, migrated, removed)
    };

    let mut migrated_pair_count = 0usize;
    let mut removed_pair_count = 0usize;
    let mut station_patches = Vec::new();
    for station in layer.stations() {
        let (next_ltr, m_ltr, r_ltr) = merge_table(&station.kerning, is_first);
        let (next_rtl, m_rtl, r_rtl) = merge_table(&station.kerning_rtl, !is_first);
        let ltr_changed = m_ltr > 0 || r_ltr > 0;
        let rtl_changed = m_rtl > 0 || r_rtl > 0;
        if ltr_changed || rtl_changed {
            station_patches.push(StationKerningPatch {
                station_id: station.id.clone(),
                kerning: if ltr_changed {
                    Some(flatten_kerning_table(&next_ltr))
                } else {
                    None
                },
                kerning_rtl: if rtl_changed {
                    Some(flatten_kerning_table(&next_rtl))
                } else {
                    None
                },
            });
        }
        migrated_pair_count += m_ltr + m_rtl;
        removed_pair_count += r_ltr + r_rtl;
    }

    Ok(KerningGroupMergePatch {
        changed: true,
        moved_member_count,
        migrated_pair_count,
        removed_pair_count,
        next_groups,
        station_patches,
    })
}

/// Pure read-only version of `apply_kerning_pair_cleanup` returning patches for WASM/JS bridges.
pub fn compute_kerning_pair_cleanup(layer: &FontLayer) -> KerningPairCleanupPatch {
    let first_groups = layer.first_kern_groups();
    let second_groups = layer.second_kern_groups();
    let mut promoted_count = 0usize;
    let mut removed_redundant_count = 0usize;
    let mut station_patches = Vec::new();

    for station in layer.stations() {
        let (next_ltr, p_ltr, r_ltr) =
            cleanup_kerning_table(&station.kerning, first_groups, second_groups);
        let (next_rtl, p_rtl, r_rtl) =
            cleanup_kerning_table(&station.kerning_rtl, second_groups, first_groups);
        let ltr_changed = p_ltr > 0 || r_ltr > 0;
        let rtl_changed = p_rtl > 0 || r_rtl > 0;
        if ltr_changed || rtl_changed {
            station_patches.push(StationKerningPatch {
                station_id: station.id.clone(),
                kerning: if ltr_changed {
                    Some(flatten_kerning_table(&next_ltr))
                } else {
                    None
                },
                kerning_rtl: if rtl_changed {
                    Some(flatten_kerning_table(&next_rtl))
                } else {
                    None
                },
            });
        }
        promoted_count += p_ltr + p_rtl;
        removed_redundant_count += r_ltr + r_rtl;
    }

    KerningPairCleanupPatch {
        promoted_count,
        removed_redundant_count,
        station_patches,
    }
}

/// Pure read-only version of `propagate_base_group_changes_to_composites`.
pub fn compute_propagate_base_kerning_groups(
    layer: &FontLayer,
    changed_base_glyphs: &[SmolStr],
    previous_first_groups: Option<&IndexMap<SmolStr, Vec<SmolStr>>>,
    previous_second_groups: Option<&IndexMap<SmolStr, Vec<SmolStr>>>,
) -> PropagateKerningGroupsPatch {
    if !font_manages_kerning_groups(layer) || changed_base_glyphs.is_empty() {
        return PropagateKerningGroupsPatch {
            changes: Vec::new(),
            next_first_groups: None,
            next_second_groups: None,
        };
    }
    let changed_set: HashSet<&str> = changed_base_glyphs.iter().map(SmolStr::as_str).collect();
    let mut next_first = layer.first_kern_groups().clone();
    let mut next_second = layer.second_kern_groups().clone();
    let mut first_changed = false;
    let mut second_changed = false;
    let mut changes = Vec::new();

    for gname in layer.glyph_order() {
        let Some(glyph) = layer.get_glyph(&gname) else {
            continue;
        };
        if !glyph
            .layers
            .iter()
            .any(|d| !d.is_background && is_automatic_aligned_drawing(d))
        {
            continue;
        }
        for side in [GlyphKerningSide::Left, GlyphKerningSide::Right] {
            let Some(prev_map) = (if side.is_first_group_map() {
                previous_first_groups
            } else {
                previous_second_groups
            }) else {
                continue;
            };
            let Some(terminal) =
                resolve_automatic_composite_terminal(layer, gname.as_str(), None, side)
            else {
                continue;
            };
            if !changed_set.contains(terminal.as_str()) {
                continue;
            }
            let map = if side.is_first_group_map() {
                &mut next_first
            } else {
                &mut next_second
            };
            let prev_terminal_group = find_group_for_glyph(prev_map, terminal.as_str());
            let terminal_group = find_group_for_glyph(map, terminal.as_str());
            if prev_terminal_group == terminal_group {
                continue;
            }
            let current = find_group_for_glyph(map, gname.as_str());
            if current == prev_terminal_group
                && current != terminal_group
                && set_glyph_group_in_map(map, &gname, terminal_group.as_ref())
            {
                if side.is_first_group_map() {
                    first_changed = true;
                } else {
                    second_changed = true;
                }
                changes.push(KerningGroupChangeRow {
                    glyph: gname.to_string(),
                    side: side.as_str().to_string(),
                    previous_group: current.map(|s| s.to_string()),
                    next_group: terminal_group.map(|s| s.to_string()),
                    source: format!("composite:{terminal}"),
                });
            }
        }
    }

    PropagateKerningGroupsPatch {
        changes,
        next_first_groups: if first_changed { Some(next_first) } else { None },
        next_second_groups: if second_changed { Some(next_second) } else { None },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layer::FontLayer;

    fn make_font_layer(json: serde_json::Value) -> FontLayer {
        let font: babelfont::Font = serde_json::from_value(json).expect("valid babelfont");
        FontLayer::from_font(font)
    }

    fn base_font_json() -> serde_json::Value {
        serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01T00:00:00Z",
            "axes": [],
            "instances": [],
            "masters": [{
                "id": "M0",
                "name": {"dflt": "Regular"},
                "location": {},
                "guides": [],
                "metrics": {},
                "kerning": {
                    "A:V": -60,
                    "@OldA:@OldV": -50
                }
            }],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "codepoints": [65],
                    "exported": true,
                    "layers": [{
                        "id": "A-M0",
                        "width": 600,
                        "master": {"type": "DefaultForMaster", "master": "M0"},
                        "shapes": [{
                            "closed": true,
                            "nodes": [
                                {"x": 50, "y": 0, "nodetype": "Line"},
                                {"x": 550, "y": 0, "nodetype": "Line"},
                                {"x": 300, "y": 700, "nodetype": "Line"}
                            ]
                        }],
                        "anchors": [{"name": "top", "x": 300, "y": 700}],
                        "guides": []
                    }]
                },
                {
                    "name": "V",
                    "category": "Base",
                    "codepoints": [86],
                    "exported": true,
                    "layers": [{
                        "id": "V-M0",
                        "width": 600,
                        "master": {"type": "DefaultForMaster", "master": "M0"},
                        "shapes": [{
                            "closed": true,
                            "nodes": [
                                {"x": 50, "y": 700, "nodetype": "Line"},
                                {"x": 550, "y": 700, "nodetype": "Line"},
                                {"x": 300, "y": 0, "nodetype": "Line"}
                            ]
                        }],
                        "anchors": [],
                        "guides": []
                    }]
                },
                {
                    "name": "acutecomb",
                    "category": "Mark",
                    "codepoints": [769],
                    "exported": true,
                    "layers": [{
                        "id": "acute-M0",
                        "width": 0,
                        "master": {"type": "DefaultForMaster", "master": "M0"},
                        "shapes": [],
                        "anchors": [{"name": "_top", "x": 0, "y": 500}],
                        "guides": []
                    }]
                },
                {
                    "name": "Aacute",
                    "category": "Base",
                    "codepoints": [193],
                    "exported": true,
                    "layers": [{
                        "id": "Aacute-M0",
                        "width": 600,
                        "master": {"type": "DefaultForMaster", "master": "M0"},
                        "shapes": [
                            {"reference": "A", "format_specific": {"com.schriftgestalt.Glyphs.alignment": 1}},
                            {"reference": "acutecomb", "format_specific": {"com.schriftgestalt.Glyphs.alignment": 1}}
                        ],
                        "anchors": [],
                        "guides": []
                    }]
                }
            ],
            "names": {},
            "features": {"classes": {}, "prefixes": {}, "features": []},
            "first_kern_groups": {"OldA": ["A"]},
            "second_kern_groups": {"OldV": ["V"]}
        })
    }

    #[test]
    fn assign_composite_preserves_existing_group_by_default() {
        let mut layer = make_font_layer(base_font_json());
        layer
            .first_kern_groups_mut()
            .insert(SmolStr::new("CustomAacute"), vec![SmolStr::new("Aacute")]);

        let changed = assign_automatic_composite_kerning_groups(&mut layer, "Aacute", None, false);
        assert!(changed);
        // Right side kept its custom group!
        assert_eq!(
            find_group_for_glyph(layer.first_kern_groups(), "Aacute"),
            Some(SmolStr::new("CustomAacute"))
        );
        // Left side was empty, so it inherited/created A's left group.
        assert_eq!(
            find_group_for_glyph(layer.second_kern_groups(), "Aacute"),
            Some(SmolStr::new("A"))
        );
        assert_eq!(
            find_group_for_glyph(layer.second_kern_groups(), "A"),
            Some(SmolStr::new("A"))
        );
    }

    #[test]
    fn fill_missing_vs_replace_all_and_pair_migration() {
        let mut hints = HashMap::new();
        hints.insert(
            SmolStr::new("A"),
            SkillKerningGroupHint {
                left: Some(SmolStr::new("A")),
                right: Some(SmolStr::new("A")),
                exclude: false,
            },
        );
        hints.insert(
            SmolStr::new("V"),
            SkillKerningGroupHint {
                left: Some(SmolStr::new("V")),
                right: Some(SmolStr::new("V")),
                exclude: false,
            },
        );

        let layer = make_font_layer(base_font_json());
        let fill = plan_automatic_kerning_groups(
            &layer,
            &hints,
            KerningGroupAutoMode::FillMissing,
            &HashSet::new(),
            None,
            None,
        );
        // FillMissing keeps OldA on A's right side and inherits OldA onto Aacute's right side.
        assert_eq!(
            find_group_for_glyph(&fill.next_first_groups, "A"),
            Some(SmolStr::new("OldA"))
        );
        assert_eq!(
            find_group_for_glyph(&fill.next_first_groups, "Aacute"),
            Some(SmolStr::new("OldA"))
        );
        assert_eq!(
            find_group_for_glyph(&fill.next_second_groups, "A"),
            Some(SmolStr::new("A"))
        );

        // ReplaceAll moves OldA -> A and OldV -> V and migrates @OldA:@OldV -> @A:@V!
        let mut replace_layer = make_font_layer(base_font_json());
        let applied = apply_automatic_kerning_groups(
            &mut replace_layer,
            &hints,
            KerningGroupAutoMode::ReplaceAll,
            &HashSet::new(),
            None,
            None,
            true,
        );
        assert!(font_manages_kerning_groups(&replace_layer));
        assert_eq!(applied.migrated_pair_count, 1);
        assert_eq!(
            replace_layer.stations()[0]
                .kerning
                .get(&(SmolStr::new("@A"), SmolStr::new("@V"))),
            Some(&-50)
        );
        assert!(
            !replace_layer.stations()[0]
                .kerning
                .contains_key(&(SmolStr::new("@OldA"), SmolStr::new("@OldV")))
        );
    }

    #[test]
    fn rename_merge_and_cleanup_pairs() {
        let mut layer = make_font_layer(base_font_json());
        let res = rename_kerning_group(&mut layer, true, "OldA", "A_grp").unwrap();
        assert!(res.changed);
        assert_eq!(res.updated_pair_count, 1);
        assert_eq!(
            layer.stations()[0]
                .kerning
                .get(&(SmolStr::new("@A_grp"), SmolStr::new("@OldV"))),
            Some(&-50)
        );

        // Add a second group and merge it into A_grp
        layer
            .first_kern_groups_mut()
            .insert(SmolStr::new("ExtraA"), vec![SmolStr::new("Aacute")]);
        layer.stations_mut()[0]
            .kerning
            .insert((SmolStr::new("@ExtraA"), SmolStr::new("V")), -40);
        let merged = merge_kerning_groups(&mut layer, true, "ExtraA", "A_grp").unwrap();
        assert!(merged.changed);
        assert_eq!(merged.moved_member_count, 1);
        assert_eq!(merged.migrated_pair_count, 1);
        assert_eq!(
            layer.first_kern_groups().get(&SmolStr::new("A_grp")),
            Some(&vec![SmolStr::new("A"), SmolStr::new("Aacute")])
        );

        // Redundant exception matches the winning fallback (@A_grp:V = -40) and is cleaned up
        layer.stations_mut()[0]
            .kerning
            .insert((SmolStr::new("A"), SmolStr::new("V")), -40);
        let plan = apply_kerning_pair_cleanup(&mut layer);
        assert_eq!(plan.removed_redundant_count, 1);
        assert!(
            !layer.stations()[0]
                .kerning
                .contains_key(&(SmolStr::new("A"), SmolStr::new("V")))
        );

        // Unambiguous direct glyph pair promotes to group pair when group pair is missing
        layer
            .second_kern_groups_mut()
            .insert(SmolStr::new("A_left"), vec![SmolStr::new("A")]);
        layer.stations_mut()[0]
            .kerning
            .insert((SmolStr::new("V"), SmolStr::new("A")), -35);
        let promo = apply_kerning_pair_cleanup(&mut layer);
        assert_eq!(promo.promoted_count, 1);
        assert_eq!(
            layer.stations()[0]
                .kerning
                .get(&(SmolStr::new("V"), SmolStr::new("@A_left"))),
            Some(&-35)
        );
    }

    #[test]
    fn propagate_base_group_change_follows_matching_composites_only() {
        let mut layer = make_font_layer(base_font_json());
        set_font_manages_kerning_groups(&mut layer, true);
        // Both A and Aacute start in OldA
        layer
            .first_kern_groups_mut()
            .insert(SmolStr::new("OldA"), vec![SmolStr::new("A"), SmolStr::new("Aacute")]);
        let prev_first = layer.first_kern_groups().clone();
        // Move A from OldA -> A_wide
        set_glyph_group_in_map(
            layer.first_kern_groups_mut(),
            &SmolStr::new("A"),
            Some(&SmolStr::new("A_wide")),
        );

        let rows = propagate_base_group_changes_to_composites(
            &mut layer,
            &[SmolStr::new("A")],
            Some(&prev_first),
            None,
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(
            find_group_for_glyph(layer.first_kern_groups(), "Aacute"),
            Some(SmolStr::new("A_wide"))
        );

        // User manually overrides Aacute to A_custom (just editing the group, no metadata!)
        set_glyph_group_in_map(
            layer.first_kern_groups_mut(),
            &SmolStr::new("Aacute"),
            Some(&SmolStr::new("A_custom")),
        );
        let prev_first2 = layer.first_kern_groups().clone();
        // Moving A from A_wide -> A_narrow leaves Aacute on A_custom because it diverged
        set_glyph_group_in_map(
            layer.first_kern_groups_mut(),
            &SmolStr::new("A"),
            Some(&SmolStr::new("A_narrow")),
        );
        let rows2 = propagate_base_group_changes_to_composites(
            &mut layer,
            &[SmolStr::new("A")],
            Some(&prev_first2),
            None,
        );
        assert!(rows2.is_empty());
        assert_eq!(
            find_group_for_glyph(layer.first_kern_groups(), "Aacute"),
            Some(SmolStr::new("A_custom"))
        );
    }

    #[test]
    fn reconcile_preserves_kerning_across_reset_split_drain_remove_and_rtl() {
        // 1. Multi-member group @OO = [A, V] with @OO:@OldV = -50;
        //    splitting/resetting A into brand-new @A keeps @OO:@OldV for V AND copies to @A:@OldV for A.
        let mut layer = make_font_layer(base_font_json());
        *layer.first_kern_groups_mut() = IndexMap::from([(
            SmolStr::new("OO"),
            vec![SmolStr::new("A"), SmolStr::new("V")],
        )]);
        layer.stations_mut()[0].kerning =
            IndexMap::from([((SmolStr::new("@OO"), SmolStr::new("@OldV")), -50)]);
        // Also test RTL pair where first_kern_groups is on the SECOND side of kerning_rtl!
        layer.stations_mut()[0].kerning_rtl =
            IndexMap::from([((SmolStr::new("@OldV"), SmolStr::new("@OO")), -70)]);

        let prev_first = layer.first_kern_groups().clone();
        *layer.first_kern_groups_mut() = IndexMap::from([
            (SmolStr::new("OO"), vec![SmolStr::new("V")]),
            (SmolStr::new("A"), vec![SmolStr::new("A")]),
        ]);
        let (migrated, removed, _) =
            reconcile_kerning_pairs_for_group_changes(&mut layer, Some(&prev_first), None, true);
        assert_eq!(migrated, 2);
        assert_eq!(removed, 0);
        assert_eq!(
            layer.stations()[0]
                .kerning
                .get(&(SmolStr::new("@OO"), SmolStr::new("@OldV"))),
            Some(&-50)
        );
        assert_eq!(
            layer.stations()[0]
                .kerning
                .get(&(SmolStr::new("@A"), SmolStr::new("@OldV"))),
            Some(&-50)
        );
        assert_eq!(
            layer.stations()[0]
                .kerning_rtl
                .get(&(SmolStr::new("@OldV"), SmolStr::new("@A"))),
            Some(&-70)
        );

        // 2. Draining the last member V out of @OO into existing @A prunes dead @OO orphans.
        let prev_first2 = layer.first_kern_groups().clone();
        *layer.first_kern_groups_mut() = IndexMap::from([(
            SmolStr::new("A"),
            vec![SmolStr::new("A"), SmolStr::new("V")],
        )]);
        let (_, removed2, _) =
            reconcile_kerning_pairs_for_group_changes(&mut layer, Some(&prev_first2), None, true);
        assert_eq!(removed2, 2);
        assert!(
            !layer.stations()[0]
                .kerning
                .contains_key(&(SmolStr::new("@OO"), SmolStr::new("@OldV")))
        );
        assert_eq!(
            layer.stations()[0]
                .kerning
                .get(&(SmolStr::new("@A"), SmolStr::new("@OldV"))),
            Some(&-50)
        );

        // 3. Removing the last member of @A (all ungrouped) prunes dead @A orphans.
        let prev_first3 = layer.first_kern_groups().clone();
        layer.first_kern_groups_mut().clear();
        let (_, removed3, _) =
            reconcile_kerning_pairs_for_group_changes(&mut layer, Some(&prev_first3), None, false);
        assert_eq!(removed3, 2);
        assert!(layer.stations()[0].kerning.is_empty());
        assert!(layer.stations()[0].kerning_rtl.is_empty());
    }

    #[test]
    fn merge_conflict_preserves_dominant_group_and_minority_exceptions_and_excludes_tabular() {
        // Two old groups OldA (A, Aacute -> weight 2) and OldV (V -> weight 1) merge into new group M:
        // @OldA:@OldV = -50 vs @OldV:@OldV = -10 -> @M:@M gets -50 (dominant), V gets exception V:@M = -10!
        let mut layer = make_font_layer(base_font_json());
        *layer.first_kern_groups_mut() = IndexMap::from([
            (SmolStr::new("OldA"), vec![SmolStr::new("A"), SmolStr::new("Aacute")]),
            (SmolStr::new("OldV"), vec![SmolStr::new("V")]),
        ]);
        *layer.second_kern_groups_mut() = IndexMap::from([
            (SmolStr::new("Target"), vec![SmolStr::new("V")]),
        ]);
        layer.stations_mut()[0].kerning = IndexMap::from([
            ((SmolStr::new("@OldA"), SmolStr::new("@Target")), -50),
            ((SmolStr::new("@OldV"), SmolStr::new("@Target")), -10),
        ]);

        let prev_first = layer.first_kern_groups().clone();
        *layer.first_kern_groups_mut() = IndexMap::from([(
            SmolStr::new("M"),
            vec![SmolStr::new("A"), SmolStr::new("Aacute"), SmolStr::new("V")],
        )]);
        let (migrated, _, preserved) =
            reconcile_kerning_pairs_for_group_changes(&mut layer, Some(&prev_first), None, true);
        assert_eq!(migrated, 1);
        assert_eq!(preserved, 1);
        assert_eq!(
            layer.stations()[0]
                .kerning
                .get(&(SmolStr::new("@M"), SmolStr::new("@Target"))),
            Some(&-50)
        );
        assert_eq!(
            layer.stations()[0]
                .kerning
                .get(&(SmolStr::new("V"), SmolStr::new("@Target"))),
            Some(&-10)
        );

        // Tabular exclude: FillMissing leaves existing group alone, ReplaceAll removes it!
        let mut hints = HashMap::new();
        hints.insert(
            SmolStr::new("V"),
            SkillKerningGroupHint {
                left: None,
                right: None,
                exclude: true,
            },
        );
        let fill = plan_automatic_kerning_groups(
            &layer,
            &hints,
            KerningGroupAutoMode::FillMissing,
            &HashSet::new(),
            None,
            None,
        );
        assert_eq!(find_group_for_glyph(&fill.next_first_groups, "V"), Some(SmolStr::new("M")));

        let rep = plan_automatic_kerning_groups(
            &layer,
            &hints,
            KerningGroupAutoMode::ReplaceAll,
            &HashSet::new(),
            None,
            None,
        );
        assert_eq!(find_group_for_glyph(&rep.next_first_groups, "V"), None);
        assert!(rep.changes.iter().any(|c| c.glyph == "V" && c.source == "exclude:tabular"));
    }

    #[test]
    fn plan_automatic_only_side_does_not_touch_opposite_side() {
        let mut hints = HashMap::new();
        hints.insert(
            SmolStr::new("A"),
            SkillKerningGroupHint {
                left: Some(SmolStr::new("A_left")),
                right: Some(SmolStr::new("A_right")),
                exclude: false,
            },
        );
        let mut layer = make_font_layer(base_font_json());
        layer.first_kern_groups_mut().clear();
        layer.second_kern_groups_mut().clear();

        let only = HashSet::from([SmolStr::new("A")]);
        let plan = plan_automatic_kerning_groups(
            &layer,
            &hints,
            KerningGroupAutoMode::FillMissing,
            &HashSet::new(),
            Some(&only),
            Some(GlyphKerningSide::Right),
        );
        assert_eq!(
            find_group_for_glyph(&plan.next_first_groups, "A"),
            Some(SmolStr::new("A_right"))
        );
        assert_eq!(find_group_for_glyph(&plan.next_second_groups, "A"), None);
    }
}
