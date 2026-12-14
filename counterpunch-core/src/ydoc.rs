//! Bidirectional Counterpunch Cloud Room `yrs` sync engine (`ydoc` feature).
//!
//! Supports both Room Layout 1 (`font-core` + `glyph:<uuid>`) and Room Layout 2
//! (`font-core` + `features` + `catalog:<n>` + `kerning:<n>` + `glyph:<uuid>`):
//! - 100% compliant hydration of sharded Y.Docs into `babelfont::Font`
//!   (including packed `geometryTopology` / `nodePositionsById` / `shapeDataById`,
//!   `anchorsById`/`anchorOrder`, `guidesById`/`guideOrder`, `featuresById`/`featureOrder`,
//!   membership maps for `codepoints` and kern groups).
//! - Incremental `yrs` CRDT diff encoding (`encode_diff_v1`) back into Counterpunch's
//!   exact sharded Y.Doc schema so edits pushed from Python merge cleanly with live
//!   browser editor `PatchSyncEngine` clients.

use crate::error::{CoreError, CoreResult};
use babelfont::Font;
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;
use yrs::{
    updates::decoder::Decode, Any, Array, ArrayPrelim, Doc, Map, MapPrelim, MapRef, ReadTxn,
    Transact, TransactionMut, Update, Value, WriteTxn,
};

// ── Room Layout 2 helpers (matching `cloud-room-layout.ts`) ─────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomLayout {
    pub version: u32,
    pub catalog_buckets: u32,
    pub kerning_buckets: u32,
    pub catalog_base: u32,
    pub kerning_base: u32,
}

impl RoomLayout {
    pub fn catalog_doc_id(&self, glyph_id: &str) -> String {
        let bucket = self.catalog_base + bucket_for(glyph_id, self.catalog_buckets);
        format!("catalog:{bucket}")
    }

    pub fn kerning_doc_id(&self, pair_key: &str) -> String {
        // Must match `kerningRoomFor` / `kerningPairFirstSide` in `cloud-room-layout.ts`:
        // hash only the first side of `left:right` so browser and Python always
        // agree on the canonical kerning bucket.
        let first_side = match pair_key.find(':') {
            Some(idx) => &pair_key[..idx],
            None => pair_key,
        };
        let bucket = self.kerning_base + bucket_for(first_side, self.kerning_buckets);
        format!("kerning:{bucket}")
    }

    pub fn all_asset_shard_ids(&self) -> Vec<String> {
        let mut out = vec!["features".to_string()];
        for i in 0..self.catalog_buckets {
            out.push(format!("catalog:{}", self.catalog_base + i));
        }
        for i in 0..self.kerning_buckets {
            out.push(format!("kerning:{}", self.kerning_base + i));
        }
        out
    }
}

/// FNV-1a 32-bit over UTF-8 bytes — exact match with `layoutHash` in `cloud-room-layout.ts`.
pub fn layout_hash(key: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in key.as_bytes() {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

pub fn bucket_for(key: &str, buckets: u32) -> u32 {
    let count = buckets.max(1);
    if count == 1 {
        0
    } else {
        layout_hash(key) % count
    }
}

/// Discovery output from inspecting `font-core` bytes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredCoreShards {
    pub room_layout: Option<RoomLayout>,
    pub layout_shard_ids: Vec<String>,
    pub glyph_shard_ids: Vec<String>,
}

fn is_catalog_entry_live<T: ReadTxn>(txn: &T, val: Value) -> bool {
    match val {
        Value::Any(Any::Null | Any::Undefined) => false,
        Value::YMap(map) => !matches!(map.get(txn, "deleted"), Some(Value::Any(Any::Bool(true)))),
        Value::Any(Any::Map(map)) => !matches!(map.get("deleted"), Some(Any::Bool(true))),
        _ => true,
    }
}

/// Inspect one or more `font-core` Yjs updates (e.g. checkpoint + live DO tail
/// frames) to discover Room Layout 2 shards (`features`, `catalog:<n>`,
/// `kerning:<n>`) and any Layout 1 `glyphCatalog` glyph shard IDs.
pub fn discover_shards_from_core(updates: &[&[u8]]) -> CoreResult<DiscoveredCoreShards> {
    let doc = hydrate_ydoc_from_updates(updates)?;
    let txn = doc.transact();
    let room_layout = parse_room_layout_from_doc(&txn);
    let layout_shard_ids = room_layout
        .as_ref()
        .map(RoomLayout::all_asset_shard_ids)
        .unwrap_or_default();

    let mut glyph_shard_ids = Vec::new();
    if let Some(font_map) = txn.get_map("font") {
        if let Some(Value::YMap(cat_map)) = font_map.get(&txn, "glyphCatalog") {
            for (gid, val) in cat_map.iter(&txn) {
                if is_catalog_entry_live(&txn, val) && !gid.is_empty() {
                    glyph_shard_ids.push(format!("glyph:{gid}"));
                }
            }
        }
    }
    glyph_shard_ids.sort();
    glyph_shard_ids.dedup();

    Ok(DiscoveredCoreShards {
        room_layout,
        layout_shard_ids,
        glyph_shard_ids,
    })
}

/// Inspect Room Layout 2 `catalog:<n>` Yjs updates to discover all live `glyph:<uuid>` shard IDs.
/// Multiple updates for the same `catalog:<n>` (e.g. checkpoint + live DO tail frames)
/// are merged into a single `yrs::Doc` so parent links and tombstones resolve accurately.
pub fn discover_glyph_shards_from_catalogs(
    catalog_docs: &[(&str, &[u8])],
) -> CoreResult<Vec<String>> {
    let mut grouped: HashMap<&str, Vec<&[u8]>> = HashMap::new();
    for &(doc_id, bytes) in catalog_docs {
        if !doc_id.starts_with("catalog:") || bytes.is_empty() {
            continue;
        }
        grouped.entry(doc_id).or_default().push(bytes);
    }
    let mut ids = Vec::new();
    for (_doc_id, updates) in grouped {
        let doc = hydrate_ydoc_from_updates(&updates)?;
        let txn = doc.transact();
        if let Some(cat_map) = txn.get_map("catalog") {
            for (gid, val) in cat_map.iter(&txn) {
                if is_catalog_entry_live(&txn, val) && !gid.is_empty() {
                    ids.push(format!("glyph:{gid}"));
                }
            }
        }
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}

fn parse_room_layout_from_doc<T: ReadTxn>(txn: &T) -> Option<RoomLayout> {
    let layout_map = txn.get_map("layout")?;
    let JsonValue::Object(obj) = ymap_to_json(txn, &layout_map) else {
        return None;
    };
    let version = obj.get("version").and_then(|v| v.as_u64())? as u32;
    if version != 2 {
        return None;
    }
    let catalog_buckets = obj.get("catalogBuckets").and_then(|v| v.as_u64())? as u32;
    let kerning_buckets = obj.get("kerningBuckets").and_then(|v| v.as_u64())? as u32;
    let catalog_base = obj.get("catalogBase").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let kerning_base = obj.get("kerningBase").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    if catalog_buckets == 0 || kerning_buckets == 0 {
        return None;
    }
    Some(RoomLayout {
        version,
        catalog_buckets,
        kerning_buckets,
        catalog_base,
        kerning_base,
    })
}

// ── Live Cloud Room State (Bidirectional yrs Engine) ────────────────────────

/// Persistent per-font cloud room state holding live `yrs::Doc` shards so
/// Counterpunch Python can hydrate, receive concurrent remote updates, and
/// encode minimal incremental Yjs v1 diffs on `font.push()`.
pub struct CloudRoomState {
    pub docs: HashMap<String, Doc>,
    pub glyph_name_to_shard: HashMap<String, String>,
    pub room_layout: Option<RoomLayout>,
    /// Pre-push `StateVector`s for shards mutated by `encode_push_updates` but
    /// not yet confirmed via `commit_push()`. Keeps `font.push()` retry-safe.
    pending_base_sv: HashMap<String, yrs::StateVector>,
}

impl CloudRoomState {
    /// Hydrate a `CloudRoomState` and `babelfont::Font` from a set of
    /// `(shard_id, yjs_v1_update_bytes)` pairs.
    pub fn from_document_set(documents: &[(&str, &[u8])]) -> CoreResult<(Self, Font)> {
        let mut docs: HashMap<String, Doc> = HashMap::new();
        for &(doc_id, bytes) in documents {
            if doc_id == "font-deps" {
                continue;
            }
            let doc = docs.entry(doc_id.to_string()).or_insert_with(Doc::new);
            if !bytes.is_empty() {
                let mut txn = doc.transact_mut();
                let update = Update::decode_v1(bytes).map_err(|e| {
                    CoreError::Hydration(format!("Failed to decode Yjs update for {doc_id}: {e}"))
                })?;
                txn.apply_update(update);
            }
        }

        let room_layout = docs
            .get("font-core")
            .and_then(|d| parse_room_layout_from_doc(&d.transact()));

        let mut state = Self {
            docs,
            glyph_name_to_shard: HashMap::new(),
            room_layout,
            pending_base_sv: HashMap::new(),
        };
        let font = state.hydrate_font()?;
        Ok((state, font))
    }

    /// Apply remote Yjs v1 binary updates into the live `yrs::Doc` shards
    /// (CRDT merge) and re-hydrate the merged `babelfont::Font`.
    pub fn apply_remote_updates(&mut self, updates: &[(&str, &[u8])]) -> CoreResult<Font> {
        for &(doc_id, bytes) in updates {
            if doc_id == "font-deps" || bytes.is_empty() {
                continue;
            }
            let doc = self.docs.entry(doc_id.to_string()).or_insert_with(Doc::new);
            let local_client_id = doc.client_id();
            {
                let mut txn = doc.transact_mut();
                let update = Update::decode_v1(bytes).map_err(|e| {
                    CoreError::Hydration(format!(
                        "Failed to decode remote Yjs update for {doc_id}: {e}"
                    ))
                })?;
                txn.apply_update(update);
            }
            // Advance any uncommitted push base state vector for remote client
            // clocks so retrying `encode_push_updates` only re-emits local ops.
            if let Some(base_sv) = self.pending_base_sv.get_mut(doc_id) {
                let after_sv = doc.transact().state_vector();
                for (&cid, &clock) in after_sv.iter() {
                    if cid != local_client_id {
                        base_sv.set_min(cid, clock);
                    }
                }
            }
        }
        if let Some(core_doc) = self.docs.get("font-core") {
            self.room_layout = parse_room_layout_from_doc(&core_doc.transact());
        }
        self.hydrate_font()
    }

    /// Whether there are uncommitted staged push updates awaiting confirmation.
    pub fn has_pending_push(&self) -> bool {
        !self.pending_base_sv.is_empty()
    }

    /// Return shard IDs with uncommitted staged push updates.
    pub fn pending_push_shard_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.pending_base_sv.keys().cloned().collect();
        ids.sort();
        ids
    }

    /// Clear uncommitted push state after the server has accepted every shard.
    pub fn commit_push(&mut self) {
        self.pending_base_sv.clear();
    }

    /// Re-hydrate a `babelfont::Font` from the current live `yrs::Doc` shards.
    pub fn hydrate_font(&mut self) -> CoreResult<Font> {
        self.glyph_name_to_shard.clear();

        let core_doc = self
            .docs
            .get("font-core")
            .ok_or_else(|| CoreError::Hydration("Document set missing 'font-core'".into()))?;

        let mut font_obj = {
            let txn = core_doc.transact();
            let root = txn
                .get_map("font")
                .ok_or_else(|| CoreError::Hydration("font-core missing root 'font' map".into()))?;
            let JsonValue::Object(mut obj) = ymap_to_json(&txn, &root) else {
                return Err(CoreError::Hydration(
                    "font-core 'font' is not an object".into(),
                ));
            };
            normalize_core_font_json(&mut obj);
            obj
        };

        // Room Layout 2: overlay `features` shard if present
        if let Some(feat_doc) = self.docs.get("features") {
            let txn = feat_doc.transact();
            if let Some(root) = txn.get_map("font") {
                if let Some(feat_val) = root.get(&txn, "features") {
                    let mut feat_json = yval_to_json(&txn, feat_val);
                    normalize_features_json(&mut feat_json);
                    font_obj.insert("features".to_string(), feat_json);
                }
            }
        }

        // Room Layout 2: overlay `kerning:<n>` shards into `masters[i].kerning` / `kerning_rtl`
        let mut layout2_kern: HashMap<String, JsonMap<String, JsonValue>> = HashMap::new();
        let mut layout2_kern_rtl: HashMap<String, JsonMap<String, JsonValue>> = HashMap::new();
        for (doc_id, doc) in &self.docs {
            if !doc_id.starts_with("kerning:") {
                continue;
            }
            let txn = doc.transact();
            if let Some(kmap) = txn.get_map("kerning") {
                for (raw_key, val) in kmap.iter(&txn) {
                    let jv = yval_to_json(&txn, val);
                    if jv.is_null() {
                        continue;
                    }
                    let mut parts = raw_key.splitn(3, '|');
                    if let (Some(master_id), Some(dir), Some(pair)) =
                        (parts.next(), parts.next(), parts.next())
                    {
                        if dir == "r" {
                            layout2_kern_rtl
                                .entry(master_id.to_string())
                                .or_default()
                                .insert(pair.to_string(), jv);
                        } else {
                            layout2_kern
                                .entry(master_id.to_string())
                                .or_default()
                                .insert(pair.to_string(), jv);
                        }
                    }
                }
            }
        }
        if !layout2_kern.is_empty() || !layout2_kern_rtl.is_empty() {
            if let Some(JsonValue::Array(masters)) = font_obj.get_mut("masters") {
                for m in masters.iter_mut() {
                    if let Some(mobj) = m.as_object_mut() {
                        let mid = mobj
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if let Some(km) = layout2_kern.remove(&mid) {
                            let entry = mobj
                                .entry("kerning".to_string())
                                .or_insert_with(|| JsonValue::Object(JsonMap::new()));
                            if let Some(dest) = entry.as_object_mut() {
                                for (k, v) in km {
                                    dest.insert(k, v);
                                }
                            }
                        }
                        if let Some(km) = layout2_kern_rtl.remove(&mid) {
                            let entry = mobj
                                .entry("kerning_rtl".to_string())
                                .or_insert_with(|| JsonValue::Object(JsonMap::new()));
                            if let Some(dest) = entry.as_object_mut() {
                                for (k, v) in km {
                                    dest.insert(k, v);
                                }
                            }
                        }
                    }
                }
            }
        }

        // Collect tombstoned glyph shard IDs (`{ deleted: true }` or null) from
        // Layout 1 `font-core.glyphCatalog` and Layout 2 `catalog:*` shards so
        // deleted glyphs are never resurrected during hydration.
        let mut tombstoned_shards: HashSet<String> = HashSet::new();
        {
            let txn = core_doc.transact();
            if let Some(root) = txn.get_map("font") {
                if let Some(Value::YMap(cat_map)) = root.get(&txn, "glyphCatalog") {
                    for (gid, val) in cat_map.iter(&txn) {
                        if !is_catalog_entry_live(&txn, val) && !gid.is_empty() {
                            tombstoned_shards.insert(format!("glyph:{gid}"));
                        }
                    }
                }
            }
        }
        for (doc_id, doc) in &self.docs {
            if !doc_id.starts_with("catalog:") {
                continue;
            }
            let txn = doc.transact();
            if let Some(cat_map) = txn.get_map("catalog") {
                for (gid, val) in cat_map.iter(&txn) {
                    if !is_catalog_entry_live(&txn, val) && !gid.is_empty() {
                        tombstoned_shards.insert(format!("glyph:{gid}"));
                    }
                }
            }
        }

        // CT-23: Prune remotely tombstoned `glyph:*` shards from `self.docs`
        // unless they still have uncommitted local push state.
        for doc_id in &tombstoned_shards {
            if !self.pending_base_sv.contains_key(doc_id) {
                self.docs.remove(doc_id);
            }
        }

        // Hydrate all live `glyph:<uuid>` shards
        let mut glyphs_by_name: HashMap<String, JsonValue> = HashMap::new();
        let mut extra_glyph_order: Vec<String> = Vec::new();
        let mut shard_ids: Vec<String> = self
            .docs
            .keys()
            .filter(|k| k.starts_with("glyph:") && !tombstoned_shards.contains(*k))
            .cloned()
            .collect();
        shard_ids.sort();

        for doc_id in shard_ids {
            let doc = &self.docs[&doc_id];
            let txn = doc.transact();
            let Some(root) = txn.get_map("glyph") else {
                continue;
            };
            let glyph_json = reconstruct_glyph_json(&txn, &root)?;
            if let Some(name) = glyph_json.get("name").and_then(|v| v.as_str()) {
                let name_str = name.to_string();
                self.glyph_name_to_shard
                    .insert(name_str.clone(), doc_id.clone());
                if !glyphs_by_name.contains_key(&name_str) {
                    extra_glyph_order.push(name_str.clone());
                }
                glyphs_by_name.insert(name_str, glyph_json);
            }
        }

        // Assemble ordered glyph list from `glyphOrder` + any extra resident shards
        let mut ordered_glyphs: Vec<JsonValue> = Vec::new();
        let mut seen = HashSet::new();
        if let Some(JsonValue::Array(order)) = font_obj.remove("glyphOrder") {
            for item in order {
                if let Some(name) = item.as_str() {
                    if seen.insert(name.to_string()) {
                        if let Some(g) = glyphs_by_name.remove(name) {
                            ordered_glyphs.push(g);
                        }
                    }
                }
            }
        }
        for name in extra_glyph_order {
            if seen.insert(name.clone()) {
                if let Some(g) = glyphs_by_name.remove(&name) {
                    ordered_glyphs.push(g);
                }
            }
        }

        font_obj.insert("glyphs".to_string(), JsonValue::Array(ordered_glyphs));
        font_obj
            .entry("date".to_string())
            .or_insert_with(|| JsonValue::String("2026-01-01T00:00:00Z".to_string()));
        font_obj
            .entry("features".to_string())
            .or_insert_with(|| serde_json::json!({"classes": {}, "prefixes": {}, "features": []}));
        font_obj
            .entry("names".to_string())
            .or_insert_with(|| serde_json::json!({}));

        serde_json::from_value(JsonValue::Object(font_obj))
            .map_err(|e| CoreError::Hydration(format!("Failed to deserialize hydrated font: {e}")))
    }

    /// Stage pending local edits into `self.docs` and record pre-mutation base
    /// state vectors in `self.pending_base_sv` (without clearing or encoding
    /// diffs yet). Called by both `apply_cloud_remote_updates` (so `yrs` merges
    /// local + remote edits at the field/key/anchor/kerning-pair level) and
    /// `encode_push_updates`.
    pub fn stage_local_edits(
        &mut self,
        font: &Font,
        dirty_glyphs: &[String],
        removed_glyphs: &[String],
        core_dirty: bool,
    ) -> CoreResult<()> {
        let mut touched_core = core_dirty || !removed_glyphs.is_empty();
        let mut catalog_glyphs: Vec<(String, String)> = Vec::new(); // (glyph_id, glyph_name) for added + dirty glyphs
        let mut removed_shard_ids: Vec<String> = Vec::new();

        // 1. Handle removed glyphs: tombstone in catalog & prune `glyph:<gid>` from `self.docs`
        for name in removed_glyphs {
            if let Some(shard_id) = self.glyph_name_to_shard.remove(name) {
                self.docs.remove(&shard_id);
                self.pending_base_sv.remove(&shard_id);
                if let Some(gid) = shard_id.strip_prefix("glyph:") {
                    removed_shard_ids.push(gid.to_string());
                }
            }
        }

        // 2. Write each dirty glyph into its `glyph:<uuid>` yrs::Doc
        let mut dirty_set: Vec<String> = dirty_glyphs.to_vec();
        dirty_set.sort();
        dirty_set.dedup();

        for glyph_name in dirty_set {
            let Some(glyph) = font.glyphs.get(glyph_name.as_str()) else {
                continue;
            };
            let glyph_json = serde_json::to_value(glyph).map_err(|e| {
                CoreError::Hydration(format!("Failed to serialize glyph '{glyph_name}': {e}"))
            })?;

            let (shard_id, is_new) =
                if let Some(existing) = self.glyph_name_to_shard.get(&glyph_name) {
                    (existing.clone(), false)
                } else {
                    let new_uuid = Uuid::new_v4().to_string();
                    let sid = format!("glyph:{new_uuid}");
                    self.glyph_name_to_shard
                        .insert(glyph_name.clone(), sid.clone());
                    touched_core = true;
                    (sid, true)
                };

            if let Some(gid) = shard_id.strip_prefix("glyph:") {
                catalog_glyphs.push((gid.to_string(), glyph_name.clone()));
            }

            let doc = self.docs.entry(shard_id.clone()).or_insert_with(Doc::new);
            let before_sv = doc.transact().state_vector();
            let had_deletes = {
                let mut txn = doc.transact_mut();
                let glyph_map = txn.get_or_insert_map("glyph");
                if is_new {
                    if let Some(gid) = shard_id.strip_prefix("glyph:") {
                        glyph_map.insert(&mut txn, "id", Any::String(gid.into()));
                    }
                }
                sync_glyph_json_into_ymap(&mut txn, &glyph_map, &glyph_json)?;
                !txn.delete_set().is_empty()
            };
            if had_deletes || doc.transact().state_vector() != before_sv {
                self.pending_base_sv.entry(shard_id).or_insert(before_sv);
            }
        }

        // CT-26: Reconcile catalog metadata for added & modified glyphs (even when `touched_core` is false).
        if let Some(layout) = self.room_layout.clone() {
            for (gid, gname) in &catalog_glyphs {
                let Some(glyph) = font.glyphs.get(gname.as_str()) else {
                    continue;
                };
                let cdoc_id = layout.catalog_doc_id(gid);
                let cdoc = self.docs.entry(cdoc_id.clone()).or_insert_with(Doc::new);
                let before_sv = cdoc.transact().state_vector();
                let had_deletes = {
                    let mut txn = cdoc.transact_mut();
                    let cmap = txn.get_or_insert_map("catalog");
                    sync_catalog_entry_into_ymap(&mut txn, &cmap, gid, glyph);
                    !txn.delete_set().is_empty()
                };
                if had_deletes || cdoc.transact().state_vector() != before_sv {
                    self.pending_base_sv.entry(cdoc_id).or_insert(before_sv);
                }
            }
            for gid in &removed_shard_ids {
                let cdoc_id = layout.catalog_doc_id(gid);
                let cdoc = self.docs.entry(cdoc_id.clone()).or_insert_with(Doc::new);
                let before_sv = cdoc.transact().state_vector();
                let had_deletes = {
                    let mut txn = cdoc.transact_mut();
                    let cmap = txn.get_or_insert_map("catalog");
                    let entry = get_or_insert_child_map(&mut txn, &cmap, gid);
                    set_if_changed_any(&mut txn, &entry, "deleted", Any::Bool(true));
                    !txn.delete_set().is_empty()
                };
                if had_deletes || cdoc.transact().state_vector() != before_sv {
                    self.pending_base_sv.entry(cdoc_id).or_insert(before_sv);
                }
            }
        } else if !touched_core && !catalog_glyphs.is_empty() {
            if let Some(core_doc) = self.docs.get_mut("font-core") {
                let before_sv = core_doc.transact().state_vector();
                let had_deletes = {
                    let mut txn = core_doc.transact_mut();
                    if let Some(font_map) = txn.get_map("font") {
                        if let Some(Value::YMap(cat_map)) = font_map.get(&txn, "glyphCatalog") {
                            for (gid, gname) in &catalog_glyphs {
                                if let Some(glyph) = font.glyphs.get(gname.as_str()) {
                                    sync_catalog_entry_into_ymap(&mut txn, &cat_map, gid, glyph);
                                }
                            }
                        }
                    }
                    !txn.delete_set().is_empty()
                };
                if had_deletes || core_doc.transact().state_vector() != before_sv {
                    self.pending_base_sv
                        .entry("font-core".to_string())
                        .or_insert(before_sv);
                }
            }
        }

        // 3. Write font-core (and Room Layout 2 `features`, `kerning:*` shards)
        if touched_core {
            // CT-7: serialize only header fields — never `serde_json::to_value(font)` over all glyphs!
            let header_obj = serialize_font_header_fields(font)?;
            let glyph_order: Vec<&str> = font.glyphs.iter().map(|g| g.name.as_str()).collect();

            // Room Layout 2: sync `features` and `kerning:<n>` shards
            if let Some(layout) = self.room_layout.clone() {

                // CT-4: Room Layout 2 `features` shard
                if let Some(feat_val) = header_obj.get("features") {
                    let fdoc_id = "features".to_string();
                    let fdoc = self.docs.entry(fdoc_id.clone()).or_insert_with(Doc::new);
                    let before_sv = fdoc.transact().state_vector();
                    let had_deletes = {
                        let mut txn = fdoc.transact_mut();
                        let root = txn.get_or_insert_map("font");
                        let fmap = get_or_insert_child_map(&mut txn, &root, "features");
                        sync_features_into_ymap(&mut txn, &fmap, feat_val);
                        !txn.delete_set().is_empty()
                    };
                    if had_deletes || fdoc.transact().state_vector() != before_sv {
                        self.pending_base_sv.entry(fdoc_id).or_insert(before_sv);
                    }
                }

                // Room Layout 2: sync `kerning:<n>` shards
                if let Some(JsonValue::Array(masters)) = header_obj.get("masters") {
                    let mut kern_by_bucket: HashMap<String, HashMap<String, i64>> = HashMap::new();
                    for m in masters {
                        let Some(mobj) = m.as_object() else { continue };
                        let mid = mobj.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        if mid.is_empty() {
                            continue;
                        }
                        for (field, is_rtl) in [("kerning", false), ("kerning_rtl", true)] {
                            if let Some(JsonValue::Object(kmap)) = mobj.get(field) {
                                let dir = if is_rtl { "r" } else { "l" };
                                for (pair, val) in kmap {
                                    if let Some(v) = val.as_i64() {
                                        let kdoc_id = layout.kerning_doc_id(pair);
                                        let full_key = format!("{mid}|{dir}|{pair}");
                                        kern_by_bucket
                                            .entry(kdoc_id)
                                            .or_default()
                                            .insert(full_key, v);
                                    }
                                }
                            }
                        }
                    }
                    for i in 0..layout.kerning_buckets {
                        let kdoc_id = format!("kerning:{}", layout.kerning_base + i);
                        let desired = kern_by_bucket.remove(&kdoc_id).unwrap_or_default();
                        let kdoc = self.docs.entry(kdoc_id.clone()).or_insert_with(Doc::new);
                        let before_sv = kdoc.transact().state_vector();
                        let had_deletes = {
                            let mut txn = kdoc.transact_mut();
                            let kmap = txn.get_or_insert_map("kerning");
                            retain_ymap_keys(&mut txn, &kmap, |k| desired.contains_key(k));
                            for (k, v) in desired {
                                let same = kmap
                                    .get(&txn, k.as_str())
                                    .and_then(|val| yval_to_json(&txn, val).as_i64())
                                    == Some(v);
                                if !same {
                                    kmap.insert(&mut txn, k.as_str(), Any::Number(v as f64));
                                }
                            }
                            !txn.delete_set().is_empty()
                        };
                        if had_deletes || kdoc.transact().state_vector() != before_sv {
                            self.pending_base_sv.entry(kdoc_id).or_insert(before_sv);
                        }
                    }
                }
            }

            // Sync `font-core` (in Layout 2, `sync_core_font_into_ymap` strips
            // `kerning` and `kerning_rtl` from `masters`).
            let is_layout2 = self.room_layout.is_some();
            let core_doc = self
                .docs
                .entry("font-core".to_string())
                .or_insert_with(Doc::new);
            let before_sv = core_doc.transact().state_vector();
            let had_deletes = {
                let mut txn = core_doc.transact_mut();
                let font_map = txn.get_or_insert_map("font");
                sync_core_font_into_ymap(
                    &mut txn,
                    &font_map,
                    &header_obj,
                    &glyph_order,
                    is_layout2,
                    font,
                    &catalog_glyphs,
                    &removed_shard_ids,
                )?;
                !txn.delete_set().is_empty()
            };
            if had_deletes || core_doc.transact().state_vector() != before_sv {
                self.pending_base_sv
                    .entry("font-core".to_string())
                    .or_insert(before_sv);
            }
        }

        Ok(())
    }

    /// Encode minimal incremental Yjs v1 updates (`encode_diff_v1`) for every
    /// modified glyph and font-core/layout shard relative to the last committed
    /// `yrs::Doc` state. Retry-safe: uncommitted base state vectors are retained
    /// in `pending_base_sv` until `commit_push()` is called.
    pub fn encode_push_updates(
        &mut self,
        font: &Font,
        dirty_glyphs: &[String],
        removed_glyphs: &[String],
        core_dirty: bool,
    ) -> CoreResult<Vec<(String, Vec<u8>)>> {
        self.stage_local_edits(font, dirty_glyphs, removed_glyphs, core_dirty)?;

        // Emit diffs for every shard with uncommitted mutations relative to its
        // pre-push base state vector (retry-safe across partial push failures),
        // ordered by dependency phase (CT-22): `glyph:*` first, then
        // `kerning:*`/`features`, then `catalog:*`, then `font-core` last.
        fn push_shard_phase(shard_id: &str) -> u8 {
            if shard_id.starts_with("glyph:") {
                0
            } else if shard_id.starts_with("kerning:") || shard_id == "features" {
                1
            } else if shard_id.starts_with("catalog:") {
                2
            } else if shard_id == "font-core" {
                3
            } else {
                2
            }
        }
        let mut pending_keys: Vec<String> = self.pending_base_sv.keys().cloned().collect();
        pending_keys.sort_by(|a, b| {
            push_shard_phase(a)
                .cmp(&push_shard_phase(b))
                .then_with(|| a.cmp(b))
        });
        let mut out: Vec<(String, Vec<u8>)> = Vec::with_capacity(pending_keys.len());
        for shard_id in pending_keys {
            let Some(base_sv) = self.pending_base_sv.get(&shard_id) else {
                continue;
            };
            let Some(doc) = self.docs.get(&shard_id) else {
                continue;
            };
            // CT-27: Delete-only transactions (e.g. removing an entry from
            // `glyphOrder` or deleting a kerning pair/anchor) only populate the
            // Yjs DeleteSet without advancing `state_vector`, so emit the diff
            // unconditionally for every shard recorded in `pending_base_sv`.
            let txn = doc.transact();
            let diff = txn.encode_diff_v1(base_sv);
            if !diff.is_empty() {
                out.push((shard_id, diff));
            }
        }

        Ok(out)
    }

    /// List all shard IDs currently loaded in this cloud room.
    pub fn shard_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.docs.keys().cloned().collect();
        ids.sort();
        ids
    }

    /// Resolve the shard ID (`glyph:<uuid>`) for a glyph name, if present.
    pub fn shard_id_for_glyph(&self, glyph_name: &str) -> Option<String> {
        self.glyph_name_to_shard.get(glyph_name).cloned()
    }
}

// ── Standalone Hydration Helpers ────────────────────────────────────────────

/// Apply one or more binary Yjs updates into a fresh `yrs::Doc`.
pub fn hydrate_ydoc_from_updates(updates: &[&[u8]]) -> CoreResult<Doc> {
    let doc = Doc::new();
    let mut txn = doc.transact_mut();
    for raw in updates {
        if raw.is_empty() {
            continue;
        }
        let update = Update::decode_v1(raw)
            .map_err(|e| CoreError::Hydration(format!("Failed to decode Yjs update: {e}")))?;
        txn.apply_update(update);
    }
    drop(txn);
    Ok(doc)
}

/// Encode the full state of a `yrs::Doc` as a v1 binary update.
pub fn encode_ydoc_state(doc: &Doc) -> Vec<u8> {
    let txn = doc.transact();
    txn.encode_state_as_update_v1(&yrs::StateVector::default())
}

// ── Y.Doc → JSON Reconstruction ─────────────────────────────────────────────

#[derive(Deserialize, Serialize, Clone, PartialEq)]
#[serde(untagged)]
enum TopologyShape {
    Path {
        id: String,
        k: String,
        c: bool,
        n: Vec<String>,
        t: Vec<String>,
        s: Vec<bool>,
    },
    Component {
        id: String,
        k: String,
    },
}

#[derive(Deserialize, Serialize)]
struct GeometryTopology {
    #[serde(default = "default_topo_version")]
    v: u32,
    #[serde(default = "default_topo_gen")]
    g: u64,
    shapes: Vec<TopologyShape>,
}

fn default_topo_version() -> u32 {
    1
}
fn default_topo_gen() -> u64 {
    1
}

fn normalize_core_font_json(obj: &mut JsonMap<String, JsonValue>) {
    // Remove cloud-only catalog key before babelfont deserialization
    obj.remove("glyphCatalog");
    obj.remove("codepointIndex");

    // Convert membership-map kern groups `{ "a": true, "b": true }` to sorted string lists
    for key in ["first_kern_groups", "second_kern_groups"] {
        if let Some(JsonValue::Object(groups)) = obj.get_mut(key) {
            for (_gname, members) in groups.iter_mut() {
                if let JsonValue::Object(mmap) = members {
                    let mut list: Vec<String> = mmap
                        .iter()
                        .filter(|(_, v)| v.as_bool().unwrap_or(true))
                        .map(|(k, _)| k.clone())
                        .collect();
                    list.sort();
                    *members = JsonValue::Array(list.into_iter().map(JsonValue::String).collect());
                }
            }
        }
    }

    if let Some(JsonValue::Array(masters)) = obj.get_mut("masters") {
        for master in masters.iter_mut() {
            if let Some(mobj) = master.as_object_mut() {
                mobj.entry("kerning".to_string())
                    .or_insert_with(|| JsonValue::Object(JsonMap::new()));
                mobj.entry("metrics".to_string())
                    .or_insert_with(|| JsonValue::Object(JsonMap::new()));
            }
        }
    }

    if let Some(feat) = obj.get_mut("features") {
        normalize_features_json(feat);
    } else {
        let mut default_feat = JsonValue::Object(JsonMap::new());
        normalize_features_json(&mut default_feat);
        obj.insert("features".to_string(), default_feat);
    }
}

fn take_ordered_map_entries(
    obj: &mut JsonMap<String, JsonValue>,
    order_key: &str,
    map_key: &str,
) -> Option<Vec<JsonValue>> {
    let order: Vec<String> = obj
        .remove(order_key)
        .and_then(|v| v.as_array().cloned())
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let Some(JsonValue::Object(mut by_id)) = obj.remove(map_key) else {
        return None;
    };
    let mut entries = Vec::with_capacity(by_id.len());
    for id in order {
        if let Some(entry) = by_id.remove(&id) {
            entries.push(entry);
        }
    }
    for (_, entry) in by_id {
        entries.push(entry);
    }
    Some(entries)
}

fn normalize_features_json(val: &mut JsonValue) {
    let Some(obj) = val.as_object_mut() else {
        return;
    };
    obj.entry("classes".to_string())
        .or_insert_with(|| JsonValue::Object(JsonMap::new()));
    obj.entry("prefixes".to_string())
        .or_insert_with(|| JsonValue::Object(JsonMap::new()));
    if let Some(entries) = take_ordered_map_entries(obj, "featureOrder", "featuresById") {
        let features = entries
            .into_iter()
            .filter_map(|entry| {
                let JsonValue::Object(map) = entry else {
                    return None;
                };
                Some(JsonValue::Array(vec![
                    map.get("tag")?.clone(),
                    map.get("code")?.clone(),
                ]))
            })
            .collect();
        obj.insert("features".to_string(), JsonValue::Array(features));
    } else {
        obj.entry("features".to_string())
            .or_insert_with(|| JsonValue::Array(Vec::new()));
    }
}

pub fn reconstruct_glyph_json<T: ReadTxn>(txn: &T, glyph_map: &MapRef) -> CoreResult<JsonValue> {
    let JsonValue::Object(mut obj) = ymap_to_json(txn, glyph_map) else {
        return Err(CoreError::Hydration("glyph root is not a map".into()));
    };

    // Codepoints may be stored as a membership map `{ "65": true }` or an array `[65]`
    if let Some(cp_val) = obj.get("codepoints").cloned() {
        let cps: Vec<JsonValue> = match cp_val {
            JsonValue::Object(map) => {
                let mut nums: Vec<u32> = map
                    .iter()
                    .filter(|(_, v)| v.as_bool().unwrap_or(true))
                    .filter_map(|(k, _)| k.parse::<u32>().ok())
                    .collect();
                nums.sort_unstable();
                nums.into_iter().map(JsonValue::from).collect()
            }
            JsonValue::Array(arr) => arr,
            _ => Vec::new(),
        };
        obj.insert("codepoints".to_string(), JsonValue::Array(cps));
    }

    // Reconstruct ordered `layers` array from `layers` map + `layerOrder`
    if let Some(layer_vals) = take_ordered_map_entries(&mut obj, "layerOrder", "layers") {
        let layers_vec = layer_vals
            .into_iter()
            .map(reconstruct_layer_json)
            .collect::<CoreResult<Vec<_>>>()?;
        obj.insert("layers".to_string(), JsonValue::Array(layers_vec));
    }

    Ok(JsonValue::Object(obj))
}

pub fn reconstruct_layer_json(val: JsonValue) -> CoreResult<JsonValue> {
    let JsonValue::Object(mut obj) = val else {
        return Ok(val);
    };

    // Normalize externally-tagged `master: { "DefaultForMaster": "m-thin" }` into
    // babelfont-rs's internally-tagged `LayerType` (`{ "type": "DefaultForMaster", "master": ... }`)
    if let Some(mval) = obj.get("master").cloned() {
        let normalized = match mval {
            JsonValue::String(ref s) if s == "FreeFloating" => {
                Some(serde_json::json!({ "type": "FreeFloating" }))
            }
            JsonValue::Object(ref mobj) if !mobj.contains_key("type") => {
                if let Some(mid) = mobj.get("DefaultForMaster").and_then(|v| v.as_str()) {
                    Some(serde_json::json!({ "type": "DefaultForMaster", "master": mid }))
                } else if let Some(mid) = mobj.get("AssociatedWithMaster").and_then(|v| v.as_str())
                {
                    Some(serde_json::json!({ "type": "AssociatedWithMaster", "master": mid }))
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some(norm) = normalized {
            obj.insert("master".to_string(), norm);
        }
    }

    // Reconstruct `anchors` from `anchorsById` + `anchorOrder`
    if let Some(anchors) = take_ordered_map_entries(&mut obj, "anchorOrder", "anchorsById") {
        obj.insert("anchors".to_string(), JsonValue::Array(anchors));
    }

    // Reconstruct `guides` from `guidesById` + `guideOrder`
    if let Some(guides) = take_ordered_map_entries(&mut obj, "guideOrder", "guidesById") {
        obj.insert("guides".to_string(), JsonValue::Array(guides));
    }

    // Reconstruct `shapes` from packed `geometryTopology` + `nodePositionsById` + `shapeDataById`
    let topo_str = obj
        .remove("geometryTopology")
        .and_then(|v| v.as_str().map(str::to_string));
    let positions = obj
        .remove("nodePositionsById")
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let shape_data = obj
        .remove("shapeDataById")
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    if let Some(topo_raw) = topo_str {
        let topo: GeometryTopology = serde_json::from_str(&topo_raw)
            .map_err(|e| CoreError::Hydration(format!("Failed to parse geometryTopology: {e}")))?;
        let mut shapes = Vec::with_capacity(topo.shapes.len());
        for ts in topo.shapes {
            match ts {
                TopologyShape::Path { id, k, c, n, t, s } if k == "P" => {
                    let mut path_obj = shape_data
                        .get(&id)
                        .and_then(|v| v.as_object().cloned())
                        .unwrap_or_default();
                    let mut nodes = Vec::with_capacity(n.len());
                    for idx in 0..n.len() {
                        let nid = &n[idx];
                        let (x, y) = positions
                            .get(nid)
                            .and_then(|v| v.as_str())
                            .and_then(parse_xy_pair)
                            .unwrap_or((0.0, 0.0));
                        let nodetype = t.get(idx).cloned().unwrap_or_else(|| "Line".into());
                        let smooth = s.get(idx).copied().unwrap_or(false);
                        nodes.push(serde_json::json!({
                            "id": nid,
                            "x": x,
                            "y": y,
                            "nodetype": nodetype,
                            "smooth": smooth,
                        }));
                    }
                    path_obj.insert("id".to_string(), JsonValue::String(id));
                    path_obj.insert("closed".to_string(), JsonValue::Bool(c));
                    path_obj.insert("nodes".to_string(), JsonValue::Array(nodes));
                    shapes.push(JsonValue::Object(path_obj));
                }
                TopologyShape::Component { id, .. } | TopologyShape::Path { id, .. } => {
                    let mut comp_obj = shape_data
                        .get(&id)
                        .and_then(|v| v.as_object().cloned())
                        .unwrap_or_default();
                    comp_obj.insert("id".to_string(), JsonValue::String(id));
                    shapes.push(JsonValue::Object(comp_obj));
                }
            }
        }
        obj.insert("shapes".to_string(), JsonValue::Array(shapes));
    }

    Ok(JsonValue::Object(obj))
}

fn parse_xy_pair(raw: &str) -> Option<(f64, f64)> {
    let mut parts = raw.split_whitespace();
    let x = parts.next()?.parse::<f64>().ok()?;
    let y = parts.next()?.parse::<f64>().ok()?;
    Some((x, y))
}

fn format_packed_xy(x: f64, y: f64) -> String {
    fn fmt_num(v: f64) -> String {
        if v == 0.0 {
            "0".to_string()
        } else if v.fract() == 0.0 && v >= (i64::MIN as f64) && v <= (i64::MAX as f64) {
            format!("{}", v as i64)
        } else {
            format!("{v}")
        }
    }
    format!("{} {}", fmt_num(x), fmt_num(y))
}

// ── JSON → Y.Doc Incremental Writers (100% Counterpunch Schema Compliant) ───

pub fn sync_glyph_json_into_ymap(
    txn: &mut TransactionMut<'_>,
    glyph_map: &MapRef,
    glyph_json: &JsonValue,
) -> CoreResult<()> {
    let Some(obj) = glyph_json.as_object() else {
        return Err(CoreError::Hydration("Glyph JSON is not an object".into()));
    };

    // Scalar fields
    for key in ["name", "category", "exported"] {
        if let Some(v) = obj.get(key) {
            set_if_changed_any(txn, glyph_map, key, json_to_any(v));
        }
    }
    // CT-24: `exported` uses `skip_serializing_if = "is_true"`, so omission means `true`.
    if obj.get("exported").is_none()
        && matches!(glyph_map.get(txn, "exported"), Some(Value::Any(Any::Bool(false))))
    {
        glyph_map.insert(txn, "exported", Any::Bool(true));
    }

    // CT-24: Optional / skippable glyph fields — sync when present, remove when cleared.
    for key in ["production_name", "direction", "component_axes"] {
        if let Some(v) = obj.get(key) {
            set_if_changed_ytype(txn, glyph_map, key, v);
        } else if glyph_map.get(txn, key).is_some() {
            glyph_map.remove(txn, key);
        }
    }

    // CT-24: Reconcile `glyph.format_specific` in place as a child Y.Map.
    reconcile_optional_format_specific_ymap(txn, glyph_map, obj.get("format_specific"));

    // Codepoints membership map `{ "65": true }`
    let desired_cps: HashSet<String> = obj
        .get("codepoints")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_u64().map(|n| n.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let cp_map = get_or_insert_child_map(txn, glyph_map, "codepoints");
    sync_membership_ymap(txn, &cp_map, &desired_cps);

    // Layers map + layerOrder array
    let layers_map = get_or_insert_child_map(txn, glyph_map, "layers");
    let mut desired_layer_ids: Vec<String> = Vec::new();
    let mut desired_layer_set: HashSet<String> = HashSet::new();

    if let Some(JsonValue::Array(layers)) = obj.get("layers") {
        for layer_val in layers {
            let Some(lobj) = layer_val.as_object() else {
                continue;
            };
            let lid = lobj
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            desired_layer_ids.push(lid.clone());
            desired_layer_set.insert(lid.clone());

            let drawing_map = get_or_insert_child_map(txn, &layers_map, &lid);
            sync_drawing_json_into_ymap(txn, &drawing_map, &lid, lobj)?;
        }
    }

    // Remove deleted layers
    retain_ymap_keys(txn, &layers_map, |k| desired_layer_set.contains(k));

    // Update `layerOrder` in place (CT-25)
    diff_yarray_strings(txn, glyph_map, "layerOrder", &desired_layer_ids);

    Ok(())
}

pub fn sync_drawing_json_into_ymap(
    txn: &mut TransactionMut<'_>,
    drawing_map: &MapRef,
    drawing_id: &str,
    lobj: &JsonMap<String, JsonValue>,
) -> CoreResult<()> {
    set_if_changed_any(
        txn,
        drawing_map,
        "id",
        Any::String(drawing_id.to_string().into()),
    );

    // Scalar/plain drawing properties
    for (k, v) in lobj {
        if matches!(
            k.as_str(),
            "id" | "shapes" | "anchors" | "guides" | "format_specific"
        ) {
            continue;
        }
        // Keep `master` in Babelfont/Y.Doc-compatible Y.Map form
        if k == "master" {
            let master_json = normalize_master_json(v);
            set_if_changed_ytype(txn, drawing_map, "master", &master_json);
            continue;
        }
        set_if_changed_ytype(txn, drawing_map, k, v);
    }

    // CT-24: Remove absent optional `Layer` keys that serde skipped on serialization.
    for key in [
        "background_layer_id",
        "vertical_advance",
        "vertical_origin",
        "name",
        "color",
        "layer_index",
        "location",
        "smart_component_location",
    ] {
        if !lobj.contains_key(key) && drawing_map.get(txn, key).is_some() {
            drawing_map.remove(txn, key);
        }
    }

    // CT-24: `active` and `is_background` both use `#[serde(default, skip_serializing_if = "std::ops::Not::not")]`,
    // so omission means `false`. Reset only if currently stored as `true`.
    for key in ["active", "is_background"] {
        if !lobj.contains_key(key)
            && matches!(drawing_map.get(txn, key), Some(Value::Any(Any::Bool(true))))
        {
            drawing_map.insert(txn, key, Any::Bool(false));
        }
    }

    // CT-24: `master` uses `skip_serializing_if = "LayerType::is_default"` (`FreeFloating`).
    if !lobj.contains_key("master") && drawing_map.get(txn, "master").is_some() {
        let free_floating = serde_json::json!({ "type": "FreeFloating" });
        set_if_changed_ytype(txn, drawing_map, "master", &free_floating);
    }

    // `format_specific` child Y.Map
    reconcile_optional_format_specific_ymap(txn, drawing_map, lobj.get("format_specific"));

    // Normalized geometry (`geometryTopology`, `nodePositionsById`, `shapeDataById`)
    let shapes = lobj
        .get("shapes")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    sync_drawing_geometry_into_ymap(txn, drawing_map, shapes)?;

    // Anchors (`anchorsById` + `anchorOrder`)
    let anchors = lobj
        .get("anchors")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    sync_indexed_items_into_ymap(
        txn,
        drawing_map,
        "anchors",
        "anchorsById",
        "anchorOrder",
        anchors,
    );

    // Guides (`guidesById` + `guideOrder`)
    let guides = lobj
        .get("guides")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    sync_indexed_items_into_ymap(
        txn,
        drawing_map,
        "guides",
        "guidesById",
        "guideOrder",
        guides,
    );

    Ok(())
}

fn sync_drawing_geometry_into_ymap(
    txn: &mut TransactionMut<'_>,
    drawing_map: &MapRef,
    shapes: &[JsonValue],
) -> CoreResult<()> {
    // Parse existing topology (if any) so we preserve stable shape/node UUIDs
    // when coordinates change without topology changes!
    let prev_topo: Option<GeometryTopology> = match drawing_map.get(txn, "geometryTopology") {
        Some(Value::Any(Any::String(raw))) => serde_json::from_str(&raw).ok(),
        _ => None,
    };

    // CT-39: Remove legacy flat `shapes` key if present before the early return so
    // deleting all shapes from a legacy flat-array drawing does not resurrect them.
    if drawing_map.get(txn, "shapes").is_some() {
        drawing_map.remove(txn, "shapes");
    }

    // If a legacy drawing has no shapes and had no topology, keep it minimal unless shapes added
    if shapes.is_empty() && prev_topo.is_none() {
        return Ok(());
    }

    let mut next_shapes: Vec<TopologyShape> = Vec::with_capacity(shapes.len());
    let mut desired_positions: HashMap<String, String> = HashMap::new();
    let mut desired_shape_data: HashMap<String, JsonMap<String, JsonValue>> = HashMap::new();

    for (s_idx, shape_val) in shapes.iter().enumerate() {
        let Some(sobj) = shape_val.as_object() else {
            continue;
        };
        let prev_shape = prev_topo.as_ref().and_then(|t| t.shapes.get(s_idx));

        if let Some(nodes_arr) = sobj.get("nodes").and_then(|v| v.as_array()) {
            // Path shape
            let closed = sobj.get("closed").and_then(|v| v.as_bool()).unwrap_or(true);
            let shape_id = sobj
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| match prev_shape {
                    Some(TopologyShape::Path { id, .. }) => Some(id.clone()),
                    _ => None,
                })
                .unwrap_or_else(|| Uuid::new_v4().to_string());

            let prev_node_ids: Option<&[String]> = match prev_shape {
                Some(TopologyShape::Path { n, .. }) if n.len() == nodes_arr.len() => {
                    Some(n.as_slice())
                }
                _ => None,
            };

            let mut n_ids = Vec::with_capacity(nodes_arr.len());
            let mut n_types = Vec::with_capacity(nodes_arr.len());
            let mut n_smooth = Vec::with_capacity(nodes_arr.len());

            for (n_idx, nval) in nodes_arr.iter().enumerate() {
                let Some(nobj) = nval.as_object() else {
                    continue;
                };
                let nid = nobj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| prev_node_ids.and_then(|ids| ids.get(n_idx).cloned()))
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let x = nobj.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let y = nobj.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let ntype = nobj
                    .get("nodetype")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Line")
                    .to_string();
                let smooth = nobj
                    .get("smooth")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                desired_positions.insert(nid.clone(), format_packed_xy(x, y));
                n_ids.push(nid);
                n_types.push(ntype);
                n_smooth.push(smooth);
            }

            // Extra path metadata (e.g. format_specific) goes in shapeDataById.
            // CT-2: ALWAYS include every path's `shape_id` in `desired_shape_data`
            // (even when `extra` is empty) so `shapeDataById` has a Y.Map entry
            // matching `encode_glyph_json_to_ydoc_v1` and `assertDrawingGeometryIntegrity`.
            let mut extra = JsonMap::new();
            for (k, v) in sobj {
                if !matches!(k.as_str(), "id" | "nodes" | "closed") {
                    extra.insert(k.clone(), v.clone());
                }
            }
            desired_shape_data.insert(shape_id.clone(), extra);

            next_shapes.push(TopologyShape::Path {
                id: shape_id,
                k: "P".to_string(),
                c: closed,
                n: n_ids,
                t: n_types,
                s: n_smooth,
            });
        } else if sobj.get("reference").and_then(|v| v.as_str()).is_some() {
            // Component shape
            let shape_id = sobj
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| match prev_shape {
                    Some(TopologyShape::Component { id, .. }) => Some(id.clone()),
                    _ => None,
                })
                .unwrap_or_else(|| Uuid::new_v4().to_string());

            let mut comp_data = JsonMap::new();
            for (k, v) in sobj {
                if k != "id" && k != "transform" {
                    comp_data.insert(k.clone(), v.clone());
                }
            }
            comp_data.insert(
                "transform".to_string(),
                canonicalize_component_transform(sobj.get("transform")),
            );
            desired_shape_data.insert(shape_id.clone(), comp_data);
            next_shapes.push(TopologyShape::Component {
                id: shape_id,
                k: "C".to_string(),
            });
        }
    }

    let topology_changed = match &prev_topo {
        None => true,
        Some(prev) => prev.shapes != next_shapes,
    };

    if topology_changed {
        let next_gen = prev_topo.as_ref().map(|t| t.g + 1).unwrap_or(1);
        let topo = GeometryTopology {
            v: 1,
            g: next_gen,
            shapes: next_shapes,
        };
        let encoded = serde_json::to_string(&topo)
            .map_err(|e| CoreError::Hydration(format!("Failed to encode geometryTopology: {e}")))?;
        drawing_map.insert(txn, "geometryTopology", Any::String(encoded.into()));
    }

    // Update `nodePositionsById` — only write changed positions!
    let pos_map = get_or_insert_child_map(txn, drawing_map, "nodePositionsById");
    retain_ymap_keys(txn, &pos_map, |k| desired_positions.contains_key(k));
    for (nid, packed) in desired_positions {
        let same = match pos_map.get(txn, nid.as_str()) {
            Some(Value::Any(Any::String(cur))) => cur.as_ref() == packed.as_str(),
            _ => false,
        };
        if !same {
            pos_map.insert(txn, nid.as_str(), Any::String(packed.into()));
        }
    }

    // Update `shapeDataById`
    let sd_map = get_or_insert_child_map(txn, drawing_map, "shapeDataById");
    retain_ymap_keys(txn, &sd_map, |k| desired_shape_data.contains_key(k));
    for (sid, data_obj) in &desired_shape_data {
        let entry_map = get_or_insert_child_map(txn, &sd_map, sid);
        reconcile_ymap_from_json_object(txn, &entry_map, data_obj, None, true);
    }

    Ok(())
}

fn sync_indexed_items_into_ymap(
    txn: &mut TransactionMut<'_>,
    drawing_map: &MapRef,
    flat_key: &str,
    by_id_key: &str,
    order_key: &str,
    items: &[JsonValue],
) {
    // CT-39: Remove legacy flat `anchors`/`guides` key if present before early
    // return so deleting all items from a legacy flat-array drawing does not
    // resurrect them on next hydrate.
    if drawing_map.get(txn, flat_key).is_some() {
        drawing_map.remove(txn, flat_key);
    }

    let has_existing = drawing_map.get(txn, by_id_key).is_some();
    if items.is_empty() && !has_existing {
        return;
    }

    // Collect existing order so we can reuse IDs when items match by name/index
    let existing_order: Vec<String> = match drawing_map.get(txn, order_key) {
        Some(Value::YArray(arr)) => arr
            .iter(txn)
            .filter_map(|v| match v {
                Value::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };

    let by_id = get_or_insert_child_map(txn, drawing_map, by_id_key);
    let mut existing_by_name: HashMap<String, String> = HashMap::new();
    for aid in &existing_order {
        if let Some(val) = by_id.get(txn, aid.as_str()) {
            let jv = yval_to_json(txn, val);
            if let Some(name) = jv.get("name").and_then(|v| v.as_str()) {
                existing_by_name
                    .entry(name.to_string())
                    .or_insert_with(|| aid.clone());
            }
        }
    }

    let mut next_order: Vec<String> = Vec::with_capacity(items.len());
    let mut used_ids: HashSet<String> = HashSet::new();

    for (idx, item) in items.iter().enumerate() {
        let Some(iobj) = item.as_object() else {
            continue;
        };
        let mut item_id = iobj
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                iobj.get("name")
                    .and_then(|v| v.as_str())
                    .and_then(|n| existing_by_name.get(n).cloned())
            })
            .or_else(|| existing_order.get(idx).cloned())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if !used_ids.insert(item_id.clone()) {
            item_id = Uuid::new_v4().to_string();
            used_ids.insert(item_id.clone());
        }
        next_order.push(item_id.clone());

        let item_map = get_or_insert_child_map(txn, &by_id, &item_id);
        set_if_changed_any(txn, &item_map, "id", Any::String(item_id.clone().into()));
        // CT-24: Remove keys omitted by serde (e.g. cleared anchor/guide name, color, format_specific).
        reconcile_ymap_from_json_object(txn, &item_map, iobj, Some("id"), true);
    }

    // Remove deleted entries
    retain_ymap_keys(txn, &by_id, |k| used_ids.contains(k));

    diff_yarray_strings(txn, drawing_map, order_key, &next_order);
}

fn serialize_font_header_fields(font: &Font) -> CoreResult<JsonMap<String, JsonValue>> {
    let mut header = JsonMap::with_capacity(10);
    header.insert("upm".to_string(), JsonValue::from(font.upm));
    header.insert(
        "version".to_string(),
        serde_json::to_value(font.version)
            .map_err(|e| CoreError::Hydration(format!("Failed to serialize font.version: {e}")))?,
    );
    header.insert(
        "date".to_string(),
        serde_json::to_value(font.date)
            .map_err(|e| CoreError::Hydration(format!("Failed to serialize font.date: {e}")))?,
    );
    header.insert(
        "names".to_string(),
        serde_json::to_value(&font.names)
            .map_err(|e| CoreError::Hydration(format!("Failed to serialize font.names: {e}")))?,
    );
    header.insert(
        "axes".to_string(),
        serde_json::to_value(&font.axes)
            .map_err(|e| CoreError::Hydration(format!("Failed to serialize font.axes: {e}")))?,
    );
    header.insert(
        "instances".to_string(),
        serde_json::to_value(&font.instances).map_err(|e| {
            CoreError::Hydration(format!("Failed to serialize font.instances: {e}"))
        })?,
    );
    header.insert(
        "masters".to_string(),
        serde_json::to_value(&font.masters)
            .map_err(|e| CoreError::Hydration(format!("Failed to serialize font.masters: {e}")))?,
    );
    header.insert(
        "first_kern_groups".to_string(),
        serde_json::to_value(&font.first_kern_groups).map_err(|e| {
            CoreError::Hydration(format!("Failed to serialize font.first_kern_groups: {e}"))
        })?,
    );
    header.insert(
        "second_kern_groups".to_string(),
        serde_json::to_value(&font.second_kern_groups).map_err(|e| {
            CoreError::Hydration(format!("Failed to serialize font.second_kern_groups: {e}"))
        })?,
    );
    header.insert(
        "features".to_string(),
        serde_json::to_value(&font.features)
            .map_err(|e| CoreError::Hydration(format!("Failed to serialize font.features: {e}")))?,
    );
    // CT-19: Serialize `font.format_specific`, excluding `"com.counterpunch.cloud"`
    // (matching `change-bridge-ydoc.ts`).
    let mut fs_val = serde_json::to_value(&font.format_specific).map_err(|e| {
        CoreError::Hydration(format!("Failed to serialize font.format_specific: {e}"))
    })?;
    if let Some(fs_obj) = fs_val.as_object_mut() {
        fs_obj.remove("com.counterpunch.cloud");
    }
    header.insert("format_specific".to_string(), fs_val);
    Ok(header)
}

pub fn sync_features_into_ymap(
    txn: &mut TransactionMut<'_>,
    features_map: &MapRef,
    features_val: &JsonValue,
) {
    let Some(fobj) = features_val.as_object() else {
        return;
    };

    // Sync `classes` and `prefixes` child Y.Maps
    for map_key in ["classes", "prefixes"] {
        if let Some(JsonValue::Object(desired)) = fobj.get(map_key) {
            let child = get_or_insert_child_map(txn, features_map, map_key);
            reconcile_ymap_from_json_object(txn, &child, desired, None, false);
        }
    }

    // Sync other scalar/object keys (e.g. `include_paths`, `notes`)
    for (k, v) in fobj {
        if matches!(
            k.as_str(),
            "classes" | "prefixes" | "features" | "featuresById" | "featureOrder"
        ) {
            continue;
        }
        set_if_changed_ytype(txn, features_map, k, v);
    }

    // Sync `features` list into `featuresById` + `featureOrder`
    if let Some(JsonValue::Array(feat_list)) = fobj.get("features") {
        // Remove legacy flat `features` array if present
        if features_map.get(txn, "features").is_some() {
            features_map.remove(txn, "features");
        }
        let existing_order: Vec<String> = match features_map.get(txn, "featureOrder") {
            Some(Value::YArray(arr)) => arr
                .iter(txn)
                .filter_map(|v| match v {
                    Value::Any(Any::String(s)) => Some(s.to_string()),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        let by_id = get_or_insert_child_map(txn, features_map, "featuresById");
        let mut existing_by_tag: HashMap<String, Vec<String>> = HashMap::new();
        for fid in &existing_order {
            if let Some(val) = by_id.get(txn, fid.as_str()) {
                let jv = yval_to_json(txn, val);
                if let Some(tag) = jv.get("tag").and_then(|v| v.as_str()) {
                    existing_by_tag
                        .entry(tag.to_string())
                        .or_default()
                        .push(fid.clone());
                }
            }
        }

        let mut next_order: Vec<String> = Vec::with_capacity(feat_list.len());
        let mut used_ids: HashSet<String> = HashSet::new();

        for (idx, item) in feat_list.iter().enumerate() {
            let Some(pair) = item.as_array() else {
                continue;
            };
            if pair.len() < 2 {
                continue;
            }
            let tag_val = &pair[0];
            let code_val = &pair[1];
            let tag_str = tag_val.as_str().unwrap_or("");

            let mut fid = existing_by_tag
                .get_mut(tag_str)
                .and_then(|list| {
                    if list.is_empty() {
                        None
                    } else {
                        Some(list.remove(0))
                    }
                })
                .or_else(|| existing_order.get(idx).cloned())
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            if !used_ids.insert(fid.clone()) {
                fid = Uuid::new_v4().to_string();
                used_ids.insert(fid.clone());
            }
            next_order.push(fid.clone());

            let entry_map = get_or_insert_child_map(txn, &by_id, &fid);
            set_if_changed_ytype(txn, &entry_map, "tag", tag_val);
            set_if_changed_ytype(txn, &entry_map, "code", code_val);
        }

        retain_ymap_keys(txn, &by_id, |k| used_ids.contains(k));

        diff_yarray_strings(txn, features_map, "featureOrder", &next_order);
    }
}

fn sync_core_font_into_ymap(
    txn: &mut TransactionMut<'_>,
    font_map: &MapRef,
    font_obj: &JsonMap<String, JsonValue>,
    glyph_order: &[&str],
    is_layout2: bool,
    font: &Font,
    catalog_glyphs: &[(String, String)],
    removed_shard_ids: &[String],
) -> CoreResult<()> {
    // Scalar/object font metadata (nested objects/arrays written as Y.Map/Y.Array)
    for key in ["upm", "version", "date", "names", "axes", "instances"] {
        if let Some(v) = font_obj.get(key) {
            set_if_changed_ytype(txn, font_map, key, v);
        }
    }

    // CT-4: Layout 1 stores OpenType features directly on `font-core.features`
    if !is_layout2 {
        if let Some(feat_val) = font_obj.get("features") {
            let fmap = get_or_insert_child_map(txn, font_map, "features");
            sync_features_into_ymap(txn, &fmap, feat_val);
        }
    }

    // Masters (in Layout 2, kerning lives in `kerning:<n>` shards, not on masters)
    if let Some(JsonValue::Array(masters)) = font_obj.get("masters") {
        let normalized_masters: Vec<JsonValue> = masters
            .iter()
            .map(|m| {
                if !is_layout2 {
                    return m.clone();
                }
                let mut cloned = m.clone();
                if let Some(mobj) = cloned.as_object_mut() {
                    // CT-16b: Room Layout 2 keeps kerning exclusively in
                    // `kerning:<n>` shards; omit `kerning` / `kerning_rtl` keys
                    // from `font-core.masters` (never write empty `{}` maps).
                    mobj.remove("kerning");
                    mobj.remove("kerning_rtl");
                }
                cloned
            })
            .collect();
        set_if_changed_ytype(
            txn,
            font_map,
            "masters",
            &JsonValue::Array(normalized_masters),
        );
    }

    // Kern groups as membership maps
    for key in ["first_kern_groups", "second_kern_groups"] {
        if let Some(JsonValue::Object(groups)) = font_obj.get(key) {
            if !groups.is_empty() || font_map.get(txn, key).is_some() {
                let gmap = get_or_insert_child_map(txn, font_map, key);
                retain_ymap_keys(txn, &gmap, |k| groups.contains_key(k));
                for (gname, members) in groups {
                    let mmap = get_or_insert_child_map(txn, &gmap, gname);
                    let desired: HashSet<String> = members
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    sync_membership_ymap(txn, &mmap, &desired);
                }
            }
        }
    }

    // CT-19: Reconcile `format_specific` in place as a child Y.Map
    // (excluding `"com.counterpunch.cloud"`, matching `change-bridge-ydoc.ts`).
    if let Some(JsonValue::Object(fs_obj)) = font_obj.get("format_specific") {
        if !fs_obj.is_empty() || font_map.get(txn, "format_specific").is_some() {
            let fs_map = get_or_insert_child_map(txn, font_map, "format_specific");
            reconcile_ymap_from_json_object(
                txn,
                &fs_map,
                fs_obj,
                Some("com.counterpunch.cloud"),
                false,
            );
        }
    }

    // Update `glyphOrder` in place (CT-25)
    let desired_glyph_order: Vec<String> = glyph_order.iter().map(|&s| s.to_string()).collect();
    diff_yarray_strings(txn, font_map, "glyphOrder", &desired_glyph_order);

    // Update Layout 1 `glyphCatalog` if it exists in font-core (CT-26)
    if !is_layout2 && (!catalog_glyphs.is_empty() || !removed_shard_ids.is_empty()) {
        if let Some(Value::YMap(cat_map)) = font_map.get(txn, "glyphCatalog") {
            for (gid, gname) in catalog_glyphs {
                if let Some(glyph) = font.glyphs.get(gname.as_str()) {
                    sync_catalog_entry_into_ymap(txn, &cat_map, gid, glyph);
                }
            }
            for gid in removed_shard_ids {
                let entry = get_or_insert_child_map(txn, &cat_map, gid);
                set_if_changed_any(txn, &entry, "deleted", Any::Bool(true));
            }
        }
    }

    Ok(())
}

// ── Low-Level yrs Type Conversion Helpers ───────────────────────────────────

const MAX_LCS_DP_CELLS: usize = 2_000_000;

/// Reconcile a `Y.Array<string>` order container in place using LCS diffing
/// (matching JS `diffYArrayOrder`) so untouched items preserve their Yjs Item IDs
/// and concurrent browser + Python inserts both survive Yjs merge (CT-25).
fn diff_yarray_strings(
    txn: &mut TransactionMut<'_>,
    parent: &MapRef,
    key: &str,
    desired: &[String],
) {
    let Some(Value::YArray(arr)) = parent.get(txn, key) else {
        let anys: Vec<Any> = desired
            .iter()
            .map(|s| Any::String(s.as_str().into()))
            .collect();
        parent.insert(txn, key, ArrayPrelim::from(anys));
        return;
    };

    let current: Vec<Option<String>> = arr
        .iter(txn)
        .map(|v| match v {
            Value::Any(Any::String(s)) => Some(s.to_string()),
            _ => None,
        })
        .collect();

    if current.len() == desired.len()
        && current
            .iter()
            .zip(desired.iter())
            .all(|(c, d)| c.as_deref() == Some(d.as_str()))
    {
        return;
    }

    // Trim common prefix
    let mut prefix = 0usize;
    let min_len = current.len().min(desired.len());
    while prefix < min_len && current[prefix].as_deref() == Some(desired[prefix].as_str()) {
        prefix += 1;
    }

    // Trim common suffix (not overlapping prefix)
    let mut cur_end = current.len();
    let mut des_end = desired.len();
    while cur_end > prefix
        && des_end > prefix
        && current[cur_end - 1].as_deref() == Some(desired[des_end - 1].as_str())
    {
        cur_end -= 1;
        des_end -= 1;
    }

    let m = cur_end - prefix;
    let n = des_end - prefix;

    if m == 0 {
        if n > 0 {
            let batch: Vec<Any> = desired[prefix..des_end]
                .iter()
                .map(|s| Any::String(s.as_str().into()))
                .collect();
            arr.insert_range(txn, prefix as u32, batch);
        }
        return;
    }
    if n == 0 {
        arr.remove_range(txn, prefix as u32, m as u32);
        return;
    }

    if m.saturating_mul(n) > MAX_LCS_DP_CELLS {
        arr.remove_range(txn, prefix as u32, m as u32);
        let batch: Vec<Any> = desired[prefix..des_end]
            .iter()
            .map(|s| Any::String(s.as_str().into()))
            .collect();
        arr.insert_range(txn, prefix as u32, batch);
        return;
    }

    let cols = n + 1;
    let mut dp = vec![0u32; (m + 1) * cols];
    for i in 1..=m {
        let cur_item = current[prefix + i - 1].as_deref();
        for j in 1..=n {
            let idx = i * cols + j;
            if cur_item == Some(desired[prefix + j - 1].as_str()) {
                dp[idx] = dp[(i - 1) * cols + (j - 1)] + 1;
            } else {
                let up = dp[(i - 1) * cols + j];
                let left = dp[i * cols + (j - 1)];
                dp[idx] = up.max(left);
            }
        }
    }

    #[derive(Clone, Copy)]
    enum EditOp<'a> {
        Keep,
        Delete,
        Insert(&'a str),
    }

    let mut ops: Vec<EditOp<'_>> = Vec::with_capacity(m + n);
    let mut i = m;
    let mut j = n;
    while i > 0 || j > 0 {
        if i > 0
            && j > 0
            && current[prefix + i - 1].as_deref() == Some(desired[prefix + j - 1].as_str())
        {
            ops.push(EditOp::Keep);
            i -= 1;
            j -= 1;
        } else if j > 0 && (i == 0 || dp[i * cols + (j - 1)] >= dp[(i - 1) * cols + j]) {
            ops.push(EditOp::Insert(desired[prefix + j - 1].as_str()));
            j -= 1;
        } else {
            ops.push(EditOp::Delete);
            i -= 1;
        }
    }
    ops.reverse();

    let mut cursor = prefix as u32;
    let mut idx = 0usize;
    while idx < ops.len() {
        match ops[idx] {
            EditOp::Keep => {
                cursor += 1;
                idx += 1;
            }
            EditOp::Delete => {
                let mut count = 0u32;
                while idx < ops.len() && matches!(ops[idx], EditOp::Delete) {
                    count += 1;
                    idx += 1;
                }
                arr.remove_range(txn, cursor, count);
            }
            EditOp::Insert(_) => {
                let mut batch: Vec<Any> = Vec::new();
                while idx < ops.len() {
                    if let EditOp::Insert(s) = ops[idx] {
                        batch.push(Any::String(s.into()));
                        idx += 1;
                    } else {
                        break;
                    }
                }
                let batch_len = batch.len() as u32;
                arr.insert_range(txn, cursor, batch);
                cursor += batch_len;
            }
        }
    }
}

/// Reconcile a glyph's catalog `Y.Map` entry in place with all catalog-projected
/// fields (`glyphId`, `name`, `codepoints`, `exported`, `deleted: false`, and
/// optional `productionName`), emitting no Yjs writes when nothing changed (CT-26).
fn sync_catalog_entry_into_ymap(
    txn: &mut TransactionMut<'_>,
    catalog_map: &MapRef,
    gid: &str,
    glyph: &babelfont::Glyph,
) {
    let existed = matches!(catalog_map.get(txn, gid), Some(Value::YMap(_)));
    let entry = get_or_insert_child_map(txn, catalog_map, gid);
    set_if_changed_any(txn, &entry, "glyphId", Any::String(gid.into()));
    set_if_changed_any(txn, &entry, "name", Any::String(glyph.name.as_str().into()));
    let codepoints_json = JsonValue::Array(
        glyph
            .codepoints
            .iter()
            .map(|&cp| JsonValue::from(cp))
            .collect(),
    );
    set_if_changed_ytype(txn, &entry, "codepoints", &codepoints_json);
    set_if_changed_any(txn, &entry, "exported", Any::Bool(glyph.exported));
    // Write `deleted: false` for newly created entries (or if un-tombstoning),
    // avoiding gratuitous writes over absent `deleted` on existing entries so
    // concurrent remote tombstones (`deleted: true`) never lose an LWW tiebreak.
    if !existed
        || matches!(
            entry.get(txn, "deleted"),
            Some(Value::Any(Any::Bool(true)))
        )
    {
        set_if_changed_any(txn, &entry, "deleted", Any::Bool(false));
    }
    match glyph.production_name.as_deref() {
        Some(prod) => {
            set_if_changed_any(txn, &entry, "productionName", Any::String(prod.into()));
        }
        None => {
            if entry.get(txn, "productionName").is_some() {
                entry.remove(txn, "productionName");
            }
        }
    }
}

fn get_or_insert_child_map(txn: &mut TransactionMut<'_>, parent: &MapRef, key: &str) -> MapRef {
    if let Some(Value::YMap(existing)) = parent.get(txn, key) {
        return existing;
    }
    parent.insert(txn, key, MapPrelim::<Any>::new())
}

fn retain_ymap_keys(txn: &mut TransactionMut<'_>, map: &MapRef, mut keep: impl FnMut(&str) -> bool) {
    let stale: Vec<String> = map
        .iter(txn)
        .filter(|(k, _)| !keep(k))
        .map(|(k, _)| k.to_string())
        .collect();
    for k in stale {
        map.remove(txn, k.as_str());
    }
}

fn is_empty_ycontainer<T: ReadTxn>(txn: &T, val: &Value) -> bool {
    match val {
        Value::YMap(m) => m.len(txn) == 0,
        Value::YArray(a) => a.len(txn) == 0,
        _ => false,
    }
}

fn reconcile_ymap_from_json_object(
    txn: &mut TransactionMut<'_>,
    map: &MapRef,
    obj: &JsonMap<String, JsonValue>,
    skip_key: Option<&str>,
    preserve_empty_containers: bool,
) {
    let stale: Vec<String> = map
        .iter(&*txn)
        .filter(|(k, v)| {
            if skip_key == Some(*k) || obj.contains_key(*k) {
                return false;
            }
            // CT-38: Preserve already-empty serde-skipped Y.Map/Y.Array containers
            // on struct-object elements so we do not emit Yjs remove ops that clobber
            // concurrent browser insertions into those containers (still remove
            // `kerning`/`kerning_rtl` to preserve CT-16b).
            if preserve_empty_containers
                && *k != "kerning"
                && *k != "kerning_rtl"
                && is_empty_ycontainer(&*txn, v)
            {
                return false;
            }
            true
        })
        .map(|(k, _)| k.to_string())
        .collect();
    for k in stale {
        map.remove(txn, k.as_str());
    }
    for (k, v) in obj {
        if skip_key == Some(k.as_str()) {
            continue;
        }
        set_if_changed_ytype(txn, map, k, v);
    }
}

fn reconcile_optional_format_specific_ymap(
    txn: &mut TransactionMut<'_>,
    parent: &MapRef,
    fs_val: Option<&JsonValue>,
) {
    if let Some(JsonValue::Object(fs_obj)) = fs_val {
        let fs_map = get_or_insert_child_map(txn, parent, "format_specific");
        reconcile_ymap_from_json_object(txn, &fs_map, fs_obj, None, false);
    } else if let Some(Value::YMap(fs_map)) = parent.get(txn, "format_specific") {
        // CT-24: Empty `format_specific` in place, preserving the Y.Map container.
        retain_ymap_keys(txn, &fs_map, |_| false);
    }
}

fn sync_membership_ymap(
    txn: &mut TransactionMut<'_>,
    map: &MapRef,
    desired: &HashSet<String>,
) {
    retain_ymap_keys(txn, map, |k| desired.contains(k));
    for key in desired {
        if map.get(txn, key.as_str()).is_none() {
            map.insert(txn, key.as_str(), Any::Bool(true));
        }
    }
}

fn canonicalize_component_transform(raw: Option<&JsonValue>) -> JsonValue {
    let obj = raw.and_then(|v| v.as_object());
    let pair = |key: &str, default: [f64; 2], forbid_zero: bool| -> JsonValue {
        if let Some(arr) = obj.and_then(|o| o.get(key)).and_then(|v| v.as_array()) {
            if arr.len() == 2 {
                if let (Some(a), Some(b)) = (arr[0].as_f64(), arr[1].as_f64()) {
                    if a.is_finite()
                        && b.is_finite()
                        && (!forbid_zero || (a != 0.0 && b != 0.0))
                    {
                        return serde_json::json!([a, b]);
                    }
                }
            }
        }
        serde_json::json!(default)
    };
    let rotation = obj
        .and_then(|o| o.get("rotation"))
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite())
        .unwrap_or(0.0);
    let order = match obj.and_then(|o| o.get("order")).and_then(|v| v.as_str()) {
        Some("Glyphs") => "Glyphs",
        _ => "RestOfTheWorld",
    };
    let mut out = JsonMap::new();
    out.insert("translation".to_string(), pair("translation", [0.0, 0.0], false));
    out.insert("scale".to_string(), pair("scale", [1.0, 1.0], true));
    out.insert("rotation".to_string(), serde_json::json!(rotation));
    out.insert("skew".to_string(), pair("skew", [0.0, 0.0], false));
    out.insert("order".to_string(), JsonValue::String(order.to_string()));
    JsonValue::Object(out)
}

fn json_values_numerically_equal(a: &JsonValue, b: &JsonValue) -> bool {
    match (a, b) {
        (JsonValue::Number(na), JsonValue::Number(nb)) => {
            na == nb
                || match (na.as_f64(), nb.as_f64()) {
                    (Some(fa), Some(fb)) => fa == fb,
                    _ => false,
                }
        }
        (JsonValue::Array(aa), JsonValue::Array(ab)) => {
            aa.len() == ab.len()
                && aa
                    .iter()
                    .zip(ab.iter())
                    .all(|(x, y)| json_values_numerically_equal(x, y))
        }
        (JsonValue::Object(oa), JsonValue::Object(ob)) => {
            oa.len() == ob.len()
                && oa
                    .iter()
                    .all(|(k, va)| ob.get(k).is_some_and(|vb| json_values_numerically_equal(va, vb)))
        }
        _ => a == b,
    }
}

fn set_if_changed_any(txn: &mut TransactionMut<'_>, map: &MapRef, key: &str, value: Any) {
    let desired_json = any_to_json(value.clone());
    if let Some(existing) = map.get(txn, key) {
        if json_values_numerically_equal(&yval_to_json(txn, existing), &desired_json) {
            return;
        }
    }
    map.insert(txn, key, value);
}

fn ymap_string_field<T: ReadTxn>(txn: &T, map: &MapRef, key: &str) -> Option<String> {
    match map.get(txn, key) {
        Some(Value::Any(Any::String(s))) => Some(s.to_string()),
        _ => None,
    }
}

/// Write `val` into `map[key]` using proper `Y.Map` / `Y.Array` containers for
/// JSON objects/arrays and `yrs::Any` for primitives, skipping the write when
/// the existing entry already has both the matching container type and value.
fn set_if_changed_ytype(
    txn: &mut TransactionMut<'_>,
    map: &MapRef,
    key: &str,
    val: &JsonValue,
) {
    if let Some(existing) = map.get(txn, key) {
        // CT-21: Reconcile nested Y.Maps in place instead of replacing the whole
        // container so concurrent edits to sibling keys merge cleanly in CRDT.
        if let (JsonValue::Object(obj), Value::YMap(child_map)) = (val, &existing) {
            reconcile_ymap_from_json_object(txn, child_map, obj, None, false);
            return;
        }
        // CT-37: Reconcile same-length Y.Array<Y.Map> containers (`masters`,
        // `axes`, `instances`, `masters[i].guides`) in place when element
        // identities (`id` / `tag`) align, so concurrent browser edits to
        // sibling fields or stations merge cleanly instead of being clobbered.
        if let (JsonValue::Array(arr), Value::YArray(child_arr)) = (val, &existing) {
            if !arr.is_empty() && arr.len() == child_arr.len(txn) as usize {
                let mut pairs: Vec<(&JsonMap<String, JsonValue>, MapRef)> =
                    Vec::with_capacity(arr.len());
                let mut can_reconcile = true;
                for (i, item) in arr.iter().enumerate() {
                    let (JsonValue::Object(obj), Some(Value::YMap(elem_map))) =
                        (item, child_arr.get(txn, i as u32))
                    else {
                        can_reconcile = false;
                        break;
                    };
                    let id_ok = match (
                        obj.get("id").and_then(|v| v.as_str()),
                        ymap_string_field(txn, &elem_map, "id"),
                    ) {
                        (Some(a), Some(b)) => a == b,
                        _ => true,
                    };
                    let tag_ok = match (
                        obj.get("tag").and_then(|v| v.as_str()),
                        ymap_string_field(txn, &elem_map, "tag"),
                    ) {
                        (Some(a), Some(b)) => a == b,
                        _ => true,
                    };
                    if !id_ok || !tag_ok {
                        can_reconcile = false;
                        break;
                    }
                    pairs.push((obj, elem_map));
                }
                if can_reconcile {
                    for (obj, elem_map) in pairs {
                        reconcile_ymap_from_json_object(txn, &elem_map, obj, None, true);
                    }
                    return;
                }
            }
        }
        let same_container = match (val, &existing) {
            (JsonValue::Array(_), Value::YArray(_)) => true,
            (
                JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) | JsonValue::String(_),
                Value::Any(_),
            ) => true,
            _ => false,
        };
        if same_container && json_values_numerically_equal(&yval_to_json(txn, existing), val) {
            return;
        }
    }
    insert_json_as_ytype(txn, map, key, val);
}

fn json_to_any(val: &JsonValue) -> Any {
    match val {
        JsonValue::Null => Any::Null,
        JsonValue::Bool(b) => Any::Bool(*b),
        JsonValue::Number(n) => Any::Number(n.as_f64().unwrap_or(0.0)),
        JsonValue::String(s) => Any::String(s.clone().into()),
        JsonValue::Array(arr) => {
            let items: Vec<Any> = arr.iter().map(json_to_any).collect();
            Any::Array(items.into())
        }
        JsonValue::Object(obj) => {
            let mut map = HashMap::with_capacity(obj.len());
            for (k, v) in obj {
                map.insert(k.clone(), json_to_any(v));
            }
            Any::Map(std::sync::Arc::new(map))
        }
    }
}

pub fn ymap_to_json<T: ReadTxn>(txn: &T, map: &MapRef) -> JsonValue {
    let mut out = JsonMap::new();
    for (k, v) in map.iter(txn) {
        out.insert(k.to_string(), yval_to_json(txn, v));
    }
    JsonValue::Object(out)
}

pub fn yarray_to_json<T: ReadTxn>(txn: &T, arr: &yrs::ArrayRef) -> JsonValue {
    let mut out = Vec::new();
    for v in arr.iter(txn) {
        out.push(yval_to_json(txn, v));
    }
    JsonValue::Array(out)
}

pub fn yval_to_json<T: ReadTxn>(txn: &T, val: Value) -> JsonValue {
    match val {
        Value::Any(any) => any_to_json(any),
        Value::YMap(m) => ymap_to_json(txn, &m),
        Value::YArray(a) => yarray_to_json(txn, &a),
        Value::YText(t) => {
            use yrs::GetString;
            JsonValue::String(t.get_string(txn))
        }
        _ => JsonValue::Null,
    }
}

fn any_to_json(any: Any) -> JsonValue {
    match any {
        Any::Null | Any::Undefined => JsonValue::Null,
        Any::Bool(b) => JsonValue::Bool(b),
        Any::Number(n) => {
            if n.is_finite() && n.fract() == 0.0 && n >= (i64::MIN as f64) && n <= (i64::MAX as f64)
            {
                JsonValue::Number((n as i64).into())
            } else {
                serde_json::Number::from_f64(n)
                    .map(JsonValue::Number)
                    .unwrap_or(JsonValue::Null)
            }
        }
        Any::BigInt(i) => JsonValue::Number(i.into()),
        Any::String(s) => JsonValue::String(s.to_string()),
        Any::Array(arr) => JsonValue::Array(arr.iter().cloned().map(any_to_json).collect()),
        Any::Map(map) => {
            let mut out = JsonMap::new();
            for (k, v) in map.iter() {
                out.insert(k.clone(), any_to_json(v.clone()));
            }
            JsonValue::Object(out)
        }
        Any::Buffer(buf) => JsonValue::Array(buf.iter().map(|&b| JsonValue::from(b)).collect()),
    }
}

// ── Exact `change-bridge-ydoc.ts`-compatible Glyph Shard Encoder (Stage 4b) ─

pub fn insert_json_as_ytype(
    txn: &mut TransactionMut<'_>,
    map: &MapRef,
    key: &str,
    val: &JsonValue,
) {
    match val {
        JsonValue::Object(obj) => {
            let child = map.insert(txn, key, MapPrelim::<Any>::new());
            for (k, v) in obj {
                insert_json_as_ytype(txn, &child, k, v);
            }
        }
        JsonValue::Array(arr) => {
            let child = map.insert(txn, key, ArrayPrelim::from(Vec::<Any>::new()));
            for item in arr {
                push_json_as_ytype(txn, &child, item);
            }
        }
        _ => {
            map.insert(txn, key, json_to_any(val));
        }
    }
}

pub fn push_json_as_ytype(
    txn: &mut TransactionMut<'_>,
    arr: &yrs::ArrayRef,
    val: &JsonValue,
) {
    match val {
        JsonValue::Object(obj) => {
            let child = arr.push_back(txn, MapPrelim::<Any>::new());
            for (k, v) in obj {
                insert_json_as_ytype(txn, &child, k, v);
            }
        }
        JsonValue::Array(items) => {
            let child = arr.push_back(txn, ArrayPrelim::from(Vec::<Any>::new()));
            for item in items {
                push_json_as_ytype(txn, &child, item);
            }
        }
        _ => {
            arr.push_back(txn, json_to_any(val));
        }
    }
}

fn normalize_master_json(v: &JsonValue) -> JsonValue {
    match v {
        JsonValue::String(s) if s == "FreeFloating" => {
            serde_json::json!({ "type": "FreeFloating" })
        }
        JsonValue::Object(obj) => {
            if let Some(mid) = obj.get("DefaultForMaster").and_then(|x| x.as_str()) {
                return serde_json::json!({ "type": "DefaultForMaster", "master": mid });
            }
            if let Some(mid) = obj.get("AssociatedWithMaster").and_then(|x| x.as_str()) {
                return serde_json::json!({ "type": "AssociatedWithMaster", "master": mid });
            }
            v.clone()
        }
        _ => v.clone(),
    }
}

fn normalize_component_transform_json(v: Option<&JsonValue>) -> JsonValue {
    if let Some(JsonValue::Array(arr)) = v {
        if arr.len() == 6 {
            let mut c = [0.0f64; 6];
            for (i, item) in arr.iter().enumerate() {
                c[i] = item
                    .as_f64()
                    .unwrap_or(if i == 0 || i == 3 { 1.0 } else { 0.0 });
            }
            let d = babelfont::DecomposedAffine::from(kurbo::Affine::new(c));
            return serde_json::json!({
                "translation": [d.translation.0, d.translation.1],
                "scale": [d.scale.0, d.scale.1],
                "rotation": d.rotation,
                "skew": [d.skew.0, d.skew.1],
                "order": "RestOfTheWorld",
            });
        }
    }
    if let Some(JsonValue::Object(obj)) = v {
        let mut out = JsonMap::new();
        for (k, val) in obj {
            if k != "tcenter" {
                out.insert(k.clone(), val.clone());
            }
        }
        out.entry("translation".to_string())
            .or_insert_with(|| serde_json::json!([0.0, 0.0]));
        out.entry("scale".to_string())
            .or_insert_with(|| serde_json::json!([1.0, 1.0]));
        out.entry("rotation".to_string())
            .or_insert_with(|| serde_json::json!(0.0));
        out.entry("skew".to_string())
            .or_insert_with(|| serde_json::json!([0.0, 0.0]));
        out.entry("order".to_string())
            .or_insert_with(|| JsonValue::String("RestOfTheWorld".to_string()));
        return JsonValue::Object(out);
    }
    serde_json::json!({
        "translation": [0.0, 0.0],
        "scale": [1.0, 1.0],
        "rotation": 0.0,
        "skew": [0.0, 0.0],
        "order": "RestOfTheWorld",
    })
}

fn ensure_unique_json_id(
    obj: &mut JsonMap<String, JsonValue>,
    used: &mut HashSet<String>,
) -> String {
    let mut id = obj
        .get("id")
        .and_then(JsonValue::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    if !used.insert(id.clone()) {
        id = Uuid::new_v4().to_string();
        used.insert(id.clone());
    }
    obj.insert("id".to_string(), JsonValue::String(id.clone()));
    id
}

/// Encode a single glyph JSON object into a Counterpunch-compliant Yjs v1
/// binary shard update (`doc.getMap("glyph")`), matching `fillGlyphYMap` +
/// `drawingToYMap` + `writeDrawingGeometry` in `change-bridge-ydoc.ts`.
///
/// Mutates `glyph_json` in place to stamp any newly generated stable IDs on
/// shapes, nodes, anchors, and guides so `RustDocStore` and the Yjs shard
/// carry identical IDs.
pub fn encode_glyph_json_to_ydoc_v1(
    glyph_json: &mut JsonValue,
    client_id: u64,
) -> CoreResult<Vec<u8>> {
    let Some(gobj) = glyph_json.as_object_mut() else {
        return Err(CoreError::Hydration("Glyph JSON must be an object".into()));
    };

    let doc = Doc::with_options(yrs::Options {
        client_id,
        skip_gc: false,
        ..Default::default()
    });
    let glyph_map = doc.get_or_insert_map("glyph");
    let mut txn = doc.transact_mut();

    // Non-layer, non-codepoints fields
    for (k, v) in gobj.iter() {
        if k == "layers" || k == "codepoints" {
            continue;
        }
        insert_json_as_ytype(&mut txn, &glyph_map, k, v);
    }

    // Codepoints membership map (only when present as array)
    if let Some(JsonValue::Array(cps)) = gobj.get("codepoints") {
        let cp_map = glyph_map.insert(&mut txn, "codepoints", MapPrelim::<Any>::new());
        for cp in cps {
            let key = if let Some(n) = cp.as_u64() {
                n.to_string()
            } else if let Some(s) = cp.as_str() {
                s.to_string()
            } else {
                continue;
            };
            cp_map.insert(&mut txn, key, Any::Bool(true));
        }
    }

    // Layers map + layerOrder array (always created)
    let layers_map = glyph_map.insert(&mut txn, "layers", MapPrelim::<Any>::new());
    let layer_order = glyph_map.insert(&mut txn, "layerOrder", ArrayPrelim::from(Vec::<Any>::new()));

    if let Some(JsonValue::Array(layers)) = gobj.get_mut("layers") {
        let mut seen_layer_ids: HashSet<String> = HashSet::with_capacity(layers.len());
        for layer_val in layers.iter_mut() {
            let Some(lobj) = layer_val.as_object_mut() else {
                continue;
            };
            let lid = lobj
                .get("id")
                .and_then(JsonValue::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    let id = Uuid::new_v4().to_string();
                    lobj.insert("id".to_string(), JsonValue::String(id.clone()));
                    id
                });
            if !seen_layer_ids.insert(lid.clone()) {
                continue;
            }
            let dmap = layers_map.insert(&mut txn, lid.as_str(), MapPrelim::<Any>::new());
            layer_order.push_back(&mut txn, Any::String(lid.clone().into()));

            // Scalar/other fields
            for (k, v) in lobj.iter() {
                if matches!(
                    k.as_str(),
                    "shapes" | "anchors" | "guides" | "format_specific"
                ) {
                    continue;
                }
                if k == "master" {
                    let norm = normalize_master_json(v);
                    insert_json_as_ytype(&mut txn, &dmap, "master", &norm);
                } else {
                    insert_json_as_ytype(&mut txn, &dmap, k, v);
                }
            }

            // `format_specific` child Y.Map (always created)
            let fs_map = dmap.insert(&mut txn, "format_specific", MapPrelim::<Any>::new());
            if let Some(JsonValue::Object(fs_obj)) = lobj.get("format_specific") {
                for (fk, fv) in fs_obj {
                    insert_json_as_ytype(&mut txn, &fs_map, fk, fv);
                }
            }

            // Normalized geometry (`geometryTopology`, `nodePositionsById`, `shapeDataById`)
            let pos_map = dmap.insert(&mut txn, "nodePositionsById", MapPrelim::<Any>::new());
            let sd_map = dmap.insert(&mut txn, "shapeDataById", MapPrelim::<Any>::new());
            let mut topo_shapes: Vec<TopologyShape> = Vec::new();
            let mut used_shape_ids: HashSet<String> = HashSet::new();
            let mut used_node_ids: HashSet<String> = HashSet::new();

            if let Some(JsonValue::Array(shapes)) = lobj.get_mut("shapes") {
                for shape_val in shapes.iter_mut() {
                    let Some(sobj) = shape_val.as_object_mut() else {
                        continue;
                    };
                    let is_path = sobj.contains_key("nodes");
                    let is_comp = sobj.contains_key("reference");
                    if !is_path && !is_comp {
                        continue;
                    }
                    let shape_id = ensure_unique_json_id(sobj, &mut used_shape_ids);

                    if is_path {
                        let closed = sobj
                            .get("closed")
                            .and_then(JsonValue::as_bool)
                            .unwrap_or(true);
                        let mut n_ids = Vec::new();
                        let mut n_types = Vec::new();
                        let mut n_smooth = Vec::new();
                        if let Some(JsonValue::Array(nodes)) = sobj.get_mut("nodes") {
                            n_ids.reserve(nodes.len());
                            n_types.reserve(nodes.len());
                            n_smooth.reserve(nodes.len());
                            for nval in nodes.iter_mut() {
                                let Some(nobj) = nval.as_object_mut() else {
                                    continue;
                                };
                                let nid = ensure_unique_json_id(nobj, &mut used_node_ids);
                                let x = nobj.get("x").and_then(JsonValue::as_f64).unwrap_or(0.0);
                                let y = nobj.get("y").and_then(JsonValue::as_f64).unwrap_or(0.0);
                                let nt = nobj
                                    .get("nodetype")
                                    .and_then(JsonValue::as_str)
                                    .unwrap_or("Line");
                                let tc = match nt {
                                    "Move" | "move" => "Move",
                                    "Line" | "line" => "Line",
                                    "OffCurve" | "offcurve" => "OffCurve",
                                    "QCurve" | "qcurve" => "QCurve",
                                    _ => "Curve",
                                };
                                let sm = nobj
                                    .get("smooth")
                                    .and_then(JsonValue::as_bool)
                                    .unwrap_or(false);
                                pos_map.insert(
                                    &mut txn,
                                    nid.as_str(),
                                    Any::String(format_packed_xy(x, y).into()),
                                );
                                n_ids.push(nid);
                                n_types.push(tc.to_string());
                                n_smooth.push(sm);
                            }
                        }
                        // Always create a shapeDataById entry for every shape
                        // (required by worker geometry validation even when empty)
                        let entry =
                            sd_map.insert(&mut txn, shape_id.as_str(), MapPrelim::<Any>::new());
                        for (k, v) in sobj.iter() {
                            if !matches!(k.as_str(), "id" | "nodes" | "closed") {
                                insert_json_as_ytype(&mut txn, &entry, k, v);
                            }
                        }
                        topo_shapes.push(TopologyShape::Path {
                            id: shape_id,
                            k: "P".to_string(),
                            c: closed,
                            n: n_ids,
                            t: n_types,
                            s: n_smooth,
                        });
                    } else {
                        // Component
                        let entry =
                            sd_map.insert(&mut txn, shape_id.as_str(), MapPrelim::<Any>::new());
                        let norm_tf = normalize_component_transform_json(sobj.get("transform"));
                        sobj.remove("tcenter");
                        sobj.insert("transform".to_string(), norm_tf.clone());
                        for (k, v) in sobj.iter() {
                            if k == "id" {
                                continue;
                            }
                            insert_json_as_ytype(&mut txn, &entry, k, v);
                        }
                        topo_shapes.push(TopologyShape::Component {
                            id: shape_id,
                            k: "C".to_string(),
                        });
                    }
                }
            }

            let topo = GeometryTopology {
                v: 1,
                g: 1,
                shapes: topo_shapes,
            };
            let encoded_topo = serde_json::to_string(&topo).map_err(|e| {
                CoreError::Hydration(format!("Failed to encode geometryTopology: {e}"))
            })?;
            dmap.insert(
                &mut txn,
                "geometryTopology",
                Any::String(encoded_topo.into()),
            );

            // Anchors & Guides (`anchorsById`/`anchorOrder`, `guidesById`/`guideOrder` always created)
            for (field_key, by_id_key, order_key) in [
                ("anchors", "anchorsById", "anchorOrder"),
                ("guides", "guidesById", "guideOrder"),
            ] {
                let by_id = dmap.insert(&mut txn, by_id_key, MapPrelim::<Any>::new());
                let order = dmap.insert(&mut txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
                if let Some(JsonValue::Array(items)) = lobj.get_mut(field_key) {
                    let mut seen_ids: HashSet<String> = HashSet::with_capacity(items.len());
                    for item in items.iter_mut() {
                        let Some(iobj) = item.as_object_mut() else {
                            continue;
                        };
                        let item_id = ensure_unique_json_id(iobj, &mut seen_ids);
                        let imap = by_id.insert(&mut txn, item_id.as_str(), MapPrelim::<Any>::new());
                        for (k, v) in iobj.iter() {
                            insert_json_as_ytype(&mut txn, &imap, k, v);
                        }
                        order.push_back(&mut txn, Any::String(item_id.into()));
                    }
                }
            }
        }
    }

    Ok(txn.encode_state_as_update_v1(&yrs::StateVector::default()))
}

#[cfg(test)]
mod stage4b_tests {
    use super::*;

    #[test]
    fn encode_glyph_json_to_ydoc_v1_preserves_full_schema_and_stamps_ids() {
        let mut glyph = serde_json::json!({
            "id": "g-A",
            "name": "A",
            "category": "Base",
            "codepoints": [65],
            "layers": [{
                "id": "m1",
                "width": 600,
                "master": { "type": "DefaultForMaster", "master": "m1" },
                "shapes": [{
                    "closed": true,
                    "nodes": [
                        { "x": 10, "y": 20, "nodetype": "Line", "smooth": false },
                        { "x": 110, "y": 20, "nodetype": "Line", "smooth": false }
                    ]
                }],
                "anchors": [{ "name": "top", "x": 60, "y": 700 }]
            }]
        });

        let bytes = encode_glyph_json_to_ydoc_v1(&mut glyph, 12345).unwrap();
        assert!(!bytes.is_empty());
        // IDs stamped in-place onto glyph JSON
        let shape_id = glyph["layers"][0]["shapes"][0]["id"].as_str().unwrap();
        let node0_id = glyph["layers"][0]["shapes"][0]["nodes"][0]["id"].as_str().unwrap();
        let anchor0_id = glyph["layers"][0]["anchors"][0]["id"].as_str().unwrap();
        assert!(!shape_id.is_empty());
        assert!(!node0_id.is_empty());
        assert!(!anchor0_id.is_empty());

        // Decode back with yrs and verify exact structure
        let decoded = hydrate_ydoc_from_updates(&[&bytes]).unwrap();
        let txn = decoded.transact();
        let gmap = txn.get_map("glyph").unwrap();
        let lmap = match gmap.get(&txn, "layers") {
            Some(Value::YMap(m)) => m,
            _ => panic!("layers must be YMap"),
        };
        let dmap = match lmap.get(&txn, "m1") {
            Some(Value::YMap(m)) => m,
            _ => panic!("drawing must be YMap"),
        };
        assert!(matches!(dmap.get(&txn, "format_specific"), Some(Value::YMap(_))));
        assert!(matches!(dmap.get(&txn, "anchorsById"), Some(Value::YMap(_))));
        assert!(matches!(dmap.get(&txn, "guidesById"), Some(Value::YMap(_))));
        let pos_map = match dmap.get(&txn, "nodePositionsById") {
            Some(Value::YMap(m)) => m,
            _ => panic!("nodePositionsById must be YMap"),
        };
        assert_eq!(
            pos_map.get(&txn, node0_id),
            Some(Value::Any(Any::String("10 20".into())))
        );
    }

    #[test]
    fn ct1_ct2_ct3_ct4_ct5_cloud_push_containers_integrity_retry_features_tombstones() {
        // Build a Layout 2 cloud room with font-core, catalog:0, and glyph:g-A
        let core_doc = Doc::new();
        {
            let mut txn = core_doc.transact_mut();
            let layout = txn.get_or_insert_map("layout");
            layout.insert(&mut txn, "version", Any::Number(2.0));
            layout.insert(&mut txn, "catalogBuckets", Any::Number(1.0));
            layout.insert(&mut txn, "kerningBuckets", Any::Number(1.0));
            let font_map = txn.get_or_insert_map("font");
            font_map.insert(&mut txn, "upm", Any::Number(1000.0));
            insert_json_as_ytype(&mut txn, &font_map, "version", &serde_json::json!([1, 0]));
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "names",
                &serde_json::json!({ "family_name": { "dflt": "Initial" } }),
            );
            insert_json_as_ytype(&mut txn, &font_map, "axes", &serde_json::json!([]));
            insert_json_as_ytype(&mut txn, &font_map, "instances", &serde_json::json!([]));
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "masters",
                &serde_json::json!([{
                    "id": "m1",
                    "name": { "dflt": "Regular" },
                    "location": {},
                    "metrics": { "Ascender": 800, "Descender": -200 },
                    "kerning": {},
                    "guides": []
                }]),
            );
            font_map.insert(
                &mut txn,
                "glyphOrder",
                ArrayPrelim::from(vec![Any::String("A".into())]),
            );
        }
        let cat_doc = Doc::new();
        {
            let mut txn = cat_doc.transact_mut();
            let cmap = txn.get_or_insert_map("catalog");
            cmap.insert(
                &mut txn,
                "g-A",
                MapPrelim::from([("name".to_string(), Any::String("A".into()))]),
            );
            // Pre-existing tombstoned glyph must be ignored by discovery & hydration
            cmap.insert(
                &mut txn,
                "g-dead",
                MapPrelim::from([
                    ("name".to_string(), Any::String("Dead".into())),
                    ("deleted".to_string(), Any::Bool(true)),
                ]),
            );
        }
        let mut glyph_a = serde_json::json!({
            "id": "g-A",
            "name": "A",
            "category": "Base",
            "exported": true,
            "codepoints": [65],
            "layers": [{
                "id": "m1",
                "width": 600,
                "master": { "type": "DefaultForMaster", "master": "m1" },
                "shapes": [{
                    "closed": true,
                    "nodes": [
                        { "x": 10, "y": 20, "nodetype": "Line", "smooth": false },
                        { "x": 110, "y": 20, "nodetype": "Line", "smooth": false }
                    ]
                }],
                "anchors": [{ "name": "top", "x": 60, "y": 700 }]
            }]
        });
        let glyph_a_bytes = encode_glyph_json_to_ydoc_v1(&mut glyph_a, 100).unwrap();

        let mut glyph_dead = serde_json::json!({
            "id": "g-dead",
            "name": "Dead",
            "category": "Base",
            "exported": true,
            "codepoints": [],
            "layers": [{
                "id": "m1",
                "width": 500,
                "master": { "type": "DefaultForMaster", "master": "m1" },
                "shapes": []
            }]
        });
        let glyph_dead_bytes = encode_glyph_json_to_ydoc_v1(&mut glyph_dead, 101).unwrap();

        let core_bytes = encode_ydoc_state(&core_doc);
        let cat_bytes = encode_ydoc_state(&cat_doc);

        // CT-5: discover_glyph_shards_from_catalogs skips `{ deleted: true }` tombstones
        let discovered_glyphs =
            discover_glyph_shards_from_catalogs(&[("catalog:0", &cat_bytes)]).unwrap();
        assert_eq!(discovered_glyphs, vec!["glyph:g-A".to_string()]);

        // CT-5: hydrate_font never resurrects tombstoned glyph shard even if present
        let (mut state, mut font) = CloudRoomState::from_document_set(&[
            ("font-core", &core_bytes),
            ("catalog:0", &cat_bytes),
            ("glyph:g-A", &glyph_a_bytes),
            ("glyph:g-dead", &glyph_dead_bytes),
        ])
        .unwrap();
        assert!(font.glyphs.get("A").is_some());
        assert!(font.glyphs.get("Dead").is_none());

        // Modify glyph A, font names, and OpenType features
        font.glyphs.get_mut("A").unwrap().layers[0].width = 750.0;
        font.names
            .family_name
            .insert("dflt".to_string(), "Updated".to_string());
        let mut feat_json = serde_json::to_value(&font.features).unwrap();
        feat_json["features"] = serde_json::json!([["liga", { "code": "sub A A by A;", "automatic": false }]]);
        font.features = serde_json::from_value(feat_json).unwrap();

        // First push attempt (not committed yet -> simulates mid-push network failure)
        let updates1 = state
            .encode_push_updates(&font, &["A".to_string()], &[], true)
            .unwrap();
        assert!(updates1.iter().any(|(id, _)| id == "glyph:g-A"));
        assert!(updates1.iter().any(|(id, _)| id == "font-core"));
        assert!(updates1.iter().any(|(id, _)| id == "features"));

        // CT-3: Retrying encode_push_updates before commit_push() MUST still emit all diffs
        let updates_retry = state
            .encode_push_updates(&font, &["A".to_string()], &[], true)
            .unwrap();
        assert!(updates_retry.iter().any(|(id, _)| id == "glyph:g-A"));
        assert!(updates_retry.iter().any(|(id, _)| id == "font-core"));
        assert!(updates_retry.iter().any(|(id, _)| id == "features"));

        // Commit push -> subsequent push with no edits returns empty
        state.commit_push();
        let updates_after_commit = state.encode_push_updates(&font, &[], &[], false).unwrap();
        assert!(updates_after_commit.is_empty());

        // CT-1 & CT-16b: Verify font-core nested fields are Y.Map / Y.Array, NEVER Any::Map / Any::Array,
        // and Layout 2 masters strip `kerning` / `kerning_rtl` keys completely.
        {
            let cdoc = &state.docs["font-core"];
            let txn = cdoc.transact();
            let fmap = txn.get_map("font").unwrap();
            assert!(matches!(fmap.get(&txn, "masters"), Some(Value::YArray(_))));
            if let Some(Value::YArray(masters_arr)) = fmap.get(&txn, "masters") {
                for mval in masters_arr.iter(&txn) {
                    if let Value::YMap(mmap) = mval {
                        assert!(
                            mmap.get(&txn, "kerning").is_none(),
                            "Layout 2 font-core master must not carry a kerning key"
                        );
                        assert!(
                            mmap.get(&txn, "kerning_rtl").is_none(),
                            "Layout 2 font-core master must not carry a kerning_rtl key"
                        );
                    }
                }
            }
            assert!(matches!(fmap.get(&txn, "axes"), Some(Value::YArray(_))));
            assert!(matches!(fmap.get(&txn, "instances"), Some(Value::YArray(_))));
            assert!(matches!(fmap.get(&txn, "names"), Some(Value::YMap(_))));
            assert!(matches!(fmap.get(&txn, "version"), Some(Value::YArray(_))));
        }

        // CT-1 & CT-2: Verify drawing.master is Y.Map and shapeDataById contains every path's shape_id
        {
            let gdoc = &state.docs["glyph:g-A"];
            let txn = gdoc.transact();
            let gmap = txn.get_map("glyph").unwrap();
            let Value::YMap(lmap) = gmap.get(&txn, "layers").unwrap() else {
                panic!("layers must be YMap");
            };
            let Value::YMap(dmap) = lmap.get(&txn, "m1").unwrap() else {
                panic!("drawing m1 must be YMap");
            };
            assert!(matches!(dmap.get(&txn, "master"), Some(Value::YMap(_))));
            let Value::YMap(sd_map) = dmap.get(&txn, "shapeDataById").unwrap() else {
                panic!("shapeDataById must be YMap");
            };
            assert_eq!(sd_map.len(&txn), 1, "every path must have a shapeDataById entry");
        }

        // CT-4: Verify Layout 2 `features` shard round-trips via hydrate_font
        let rehydrated = state.hydrate_font().unwrap();
        assert_eq!(rehydrated.features.features.len(), 1);
        assert_eq!(rehydrated.features.features[0].0.as_str(), "liga");

        // CT-5: Deleting glyph A writes `{ deleted: true }` tombstone and prunes `glyph:g-A`
        font.glyphs.0.retain(|g| g.name.as_str() != "A");
        let del_updates = state
            .encode_push_updates(&font, &[], &["A".to_string()], true)
            .unwrap();
        assert!(del_updates.iter().any(|(id, _)| id == "catalog:0"));
        assert!(!state.docs.contains_key("glyph:g-A"));
        let cat_txn = state.docs["catalog:0"].transact();
        let cmap = cat_txn.get_map("catalog").unwrap();
        assert!(!is_catalog_entry_live(
            &cat_txn,
            cmap.get(&cat_txn, "g-A").unwrap()
        ));
    }

    #[test]
    fn ct17b_apply_delete_handles_merged_delete_range_starting_on_gc_block() {
        // Reproduces seed 1001 step 348:
        // 1. Client A writes key "k0" (clock 0) and key "free2" (clock 1).
        // 2. Client B deletes "k0" and compacts with GC so clock 0 becomes Block::GC
        //    while "free2" at clock 1 is still live.
        // 3. Peer C applies that compacted state -> its Doc has [GC(0..1), Item(1, "free2")].
        // 4. Client B then deletes "free2" and compacts again -> DeleteSet merges into [0..2).
        // 5. Peer C applies the second compacted update -> yrs TransactionMut::apply_delete
        //    pivots onto GC(0..1) and MUST still delete live Item(1, "free2").
        let doc_a = Doc::with_client_id(10);
        {
            let mut txn = doc_a.transact_mut();
            let map = txn.get_or_insert_map("layers");
            map.insert(&mut txn, "k0", "v0");
            map.insert(&mut txn, "free2", "v2");
        }
        let u_initial = doc_a
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());

        let doc_b = Doc::with_client_id(20);
        {
            let mut txn = doc_b.transact_mut();
            txn.apply_update(Update::decode_v1(&u_initial).unwrap());
            let map = txn.get_or_insert_map("layers");
            map.remove(&mut txn, "k0");
        }
        // Snapshot 1: clock 0 is GC'd, clock 1 ("free2") is live
        let u_after_k0_gc = doc_b
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());

        // Peer C hydrates from Snapshot 1 (so its store has [GC(0..1), Item(1, "free2")])
        let doc_c = Doc::with_client_id(30);
        {
            let mut txn = doc_c.transact_mut();
            txn.apply_update(Update::decode_v1(&u_after_k0_gc).unwrap());
            let map = txn.get_map("layers").unwrap();
            assert!(map.get(&txn, "k0").is_none());
            assert!(map.get(&txn, "free2").is_some());
        }

        // Client B deletes "free2" -> merged DeleteSet for client 10 is [0..2)
        {
            let mut txn = doc_b.transact_mut();
            let map = txn.get_or_insert_map("layers");
            map.remove(&mut txn, "free2");
        }
        let u_after_free2_del = doc_b
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());

        // Peer C applies Snapshot 2: MUST delete "free2" even though clock 0 is Block::GC!
        {
            let mut txn = doc_c.transact_mut();
            txn.apply_update(Update::decode_v1(&u_after_free2_del).unwrap());
            let map = txn.get_map("layers").unwrap();
            assert!(
                map.get(&txn, "free2").is_none(),
                "CT-17b: live item following a GC block in a merged DeleteSet range must be deleted"
            );
        }
    }

    #[test]
    fn ct19_ct21_ct22_ct23_format_specific_inplace_map_order_and_tombstone_prune() {
        // Seed a Layout 2 room with font-core + glyph:g-A + glyph:g-B + catalog:0
        let core_doc = Doc::with_client_id(1);
        {
            let mut txn = core_doc.transact_mut();
            let layout = txn.get_or_insert_map("layout");
            layout.insert(&mut txn, "version", Any::Number(2.0));
            layout.insert(&mut txn, "catalogBuckets", Any::Number(1.0));
            layout.insert(&mut txn, "kerningBuckets", Any::Number(1.0));
            layout.insert(&mut txn, "catalogBase", Any::Number(0.0));
            layout.insert(&mut txn, "kerningBase", Any::Number(0.0));

            let font_map = txn.get_or_insert_map("font");
            font_map.insert(&mut txn, "upm", Any::Number(1000.0));
            font_map.insert(
                &mut txn,
                "version",
                ArrayPrelim::from([Any::Number(1.0), Any::Number(0.0)]),
            );
            font_map.insert(&mut txn, "date", Any::String("2026-01-01T00:00:00Z".into()));
            let names = font_map.insert(&mut txn, "names", MapPrelim::<Any>::new());
            let fam = names.insert(&mut txn, "family_name", MapPrelim::<Any>::new());
            fam.insert(&mut txn, "dflt", Any::String("Orig".into()));
            fam.insert(&mut txn, "de", Any::String("Ursprung".into()));
            font_map.insert(&mut txn, "axes", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "instances", ArrayPrelim::from(Vec::<Any>::new()));
            let masters = font_map.insert(&mut txn, "masters", ArrayPrelim::from(Vec::<Any>::new()));
            let m0 = masters.push_back(&mut txn, MapPrelim::<Any>::new());
            m0.insert(&mut txn, "id", Any::String("m1".into()));
            let mname = m0.insert(&mut txn, "name", MapPrelim::<Any>::new());
            mname.insert(&mut txn, "dflt", Any::String("Regular".into()));
            m0.insert(&mut txn, "location", MapPrelim::<Any>::new());
            m0.insert(&mut txn, "metrics", MapPrelim::<Any>::new());
            font_map.insert(
                &mut txn,
                "glyphOrder",
                ArrayPrelim::from([Any::String("A".into()), Any::String("B".into())]),
            );
            let fs = font_map.insert(&mut txn, "format_specific", MapPrelim::<Any>::new());
            fs.insert(&mut txn, "com.counterpunch.cloud", Any::String("keep-cloud".into()));
            fs.insert(&mut txn, "com.example.old", Any::String("stale".into()));
        }
        let core_bytes = encode_ydoc_state(&core_doc);

        let mut g_a_json = serde_json::json!({
            "name": "A", "exported": true, "category": "Base", "codepoints": [65],
            "layers": [{"id": "m1", "width": 600, "master": {"type": "DefaultForMaster", "master": "m1"}, "shapes": [], "anchors": [], "guides": []}]
        });
        let g_a_bytes = encode_glyph_json_to_ydoc_v1(&mut g_a_json, 2).unwrap();

        let mut g_b_json = serde_json::json!({
            "name": "B", "exported": true, "category": "Base", "codepoints": [66],
            "layers": [{"id": "m1", "width": 500, "master": {"type": "DefaultForMaster", "master": "m1"}, "shapes": [], "anchors": [], "guides": []}]
        });
        let g_b_bytes = encode_glyph_json_to_ydoc_v1(&mut g_b_json, 3).unwrap();

        let cat_doc = Doc::with_client_id(4);
        {
            let mut txn = cat_doc.transact_mut();
            let cmap = txn.get_or_insert_map("catalog");
            cmap.insert(&mut txn, "g-A", MapPrelim::from([("name".to_string(), Any::String("A".into()))]));
            cmap.insert(&mut txn, "g-B", MapPrelim::from([("name".to_string(), Any::String("B".into()))]));
        }
        let cat_bytes = encode_ydoc_state(&cat_doc);

        let (mut state, mut font) = CloudRoomState::from_document_set(&[
            ("font-core", &core_bytes),
            ("catalog:0", &cat_bytes),
            ("glyph:g-A", &g_a_bytes),
            ("glyph:g-B", &g_b_bytes),
        ])
        .unwrap();

        // CT-19: Mutate font.format_specific (set plugin setting, remove stale key, add cloud key that must be excluded)
        font.format_specific.remove("com.example.old");
        font.format_specific.insert(
            "com.counterpunch.plugin-settings".to_string(),
            serde_json::json!({"my-plugin": {"enabled": true}}),
        );
        font.format_specific.insert(
            "com.counterpunch.cloud".to_string(),
            serde_json::json!({"localOnly": true}),
        );

        // CT-21: Also edit ONLY `names.family_name["dflt"]` while a remote peer concurrently edits `names.family_name["fr"]`
        let peer_core = hydrate_ydoc_from_updates(&[&core_bytes]).unwrap();
        {
            let mut txn = peer_core.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            let Value::YMap(names) = font_map.get(&txn, "names").unwrap() else { panic!() };
            let Value::YMap(fam) = names.get(&txn, "family_name").unwrap() else { panic!() };
            fam.insert(&mut txn, "fr", Any::String("Origine".into()));
        }
        let peer_update = encode_ydoc_state(&peer_core);

        font.names.family_name.set_default("Updated".to_string());
        // CT-22: Touch glyph A, kerning, features, catalog (delete B), and font-core simultaneously
        font.glyphs.get_mut("A").unwrap().layers[0].width = 650.0;
        font.masters[0]
            .kerning
            .insert(("A".into(), "A".into()), -20);
        font.features
            .features
            .push(("liga".into(), serde_json::from_value(serde_json::json!({"code": "sub a a by a;", "automatic": false})).unwrap()));
        font.glyphs.0.retain(|g| g.name.as_str() != "B");

        let pushed = state
            .encode_push_updates(&font, &["A".to_string()], &["B".to_string()], true)
            .unwrap();

        // CT-22: Verify dependency phase ordering: glyph:* < kerning:*/features < catalog:* < font-core
        let ids: Vec<&str> = pushed.iter().map(|(id, _)| id.as_str()).collect();
        let pos = |pred: fn(&str) -> bool| ids.iter().position(|id| pred(id)).unwrap();
        assert!(pos(|s| s.starts_with("glyph:")) < pos(|s| s == "features"));
        assert!(pos(|s| s == "features") < pos(|s| s.starts_with("kerning:")));
        assert!(pos(|s| s.starts_with("kerning:")) < pos(|s| s.starts_with("catalog:")));
        assert_eq!(*ids.last().unwrap(), "font-core");

        // CT-19: Verify format_specific synced to font-core without overwriting com.counterpunch.cloud
        {
            let cdoc = &state.docs["font-core"];
            let txn = cdoc.transact();
            let fmap = txn.get_map("font").unwrap();
            let Value::YMap(fs_map) = fmap.get(&txn, "format_specific").unwrap() else {
                panic!("format_specific must be YMap");
            };
            assert!(fs_map.get(&txn, "com.example.old").is_none());
            assert_eq!(
                yval_to_json(&txn, fs_map.get(&txn, "com.counterpunch.cloud").unwrap()),
                serde_json::json!("keep-cloud")
            );
            assert_eq!(
                yval_to_json(&txn, fs_map.get(&txn, "com.counterpunch.plugin-settings").unwrap()),
                serde_json::json!({"my-plugin": {"enabled": true}})
            );
        }

        // CT-21: Merge concurrent peer update on `names.family_name["fr"]` — BOTH "Updated" and "Origine" survive!
        state.commit_push();
        let merged = state
            .apply_remote_updates(&[("font-core", &peer_update)])
            .unwrap();
        assert_eq!(merged.names.family_name.get_default().map(String::as_str), Some("Updated"));
        assert_eq!(merged.names.family_name.0.get("fr").map(String::as_str), Some("Origine"));

        // CT-23: Remote tombstone of `glyph:g-A` prunes `glyph:g-A` from `state.docs` during hydrate_font
        assert!(state.docs.contains_key("glyph:g-A"));
        let remote_cat = hydrate_ydoc_from_updates(&[&cat_bytes]).unwrap();
        {
            let mut txn = remote_cat.transact_mut();
            let cmap = txn.get_or_insert_map("catalog");
            let entry = get_or_insert_child_map(&mut txn, &cmap, "g-A");
            entry.insert(&mut txn, "deleted", Any::Bool(true));
        }
        let remote_cat_bytes = encode_ydoc_state(&remote_cat);
        let hydrated_after_tombstone = state
            .apply_remote_updates(&[("catalog:0", &remote_cat_bytes)])
            .unwrap();
        assert!(hydrated_after_tombstone.glyphs.get("A").is_none());
        assert!(
            !state.docs.contains_key("glyph:g-A"),
            "CT-23: remotely tombstoned glyph shard must be pruned from CloudRoomState.docs"
        );
    }

    #[test]
    fn ct20_discover_shards_from_core_merges_multiple_updates() {
        // Checkpoint creates glyphCatalog["g1"] and ["g2"]; live tail tombstones "g2" and adds "g3".
        let doc = Doc::with_client_id(50);
        {
            let mut txn = doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            let cat = font_map.insert(&mut txn, "glyphCatalog", MapPrelim::<Any>::new());
            cat.insert(&mut txn, "g1", MapPrelim::from([("name".to_string(), Any::String("A".into()))]));
            cat.insert(&mut txn, "g2", MapPrelim::from([("name".to_string(), Any::String("B".into()))]));
        }
        let ckpt = encode_ydoc_state(&doc);
        let sv_after_ckpt = doc.transact().state_vector();

        {
            let mut txn = doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            let Value::YMap(cat) = font_map.get(&txn, "glyphCatalog").unwrap() else { panic!() };
            let entry = get_or_insert_child_map(&mut txn, &cat, "g2");
            entry.insert(&mut txn, "deleted", Any::Bool(true));
            cat.insert(&mut txn, "g3", MapPrelim::from([("name".to_string(), Any::String("C".into()))]));
        }
        let tail = doc.transact().encode_diff_v1(&sv_after_ckpt);

        let discovered = discover_shards_from_core(&[&ckpt, &tail]).unwrap();
        assert_eq!(
            discovered.glyph_shard_ids,
            vec!["glyph:g1".to_string(), "glyph:g3".to_string()]
        );
    }

    #[test]
    fn ct24_clears_omitted_serde_fields_and_syncs_glyph_metadata() {
        let mut font = babelfont::Font::new();
        let mut glyph = babelfont::Glyph::new("A");
        glyph.exported = false;
        glyph.production_name = Some("uni0041".into());
        glyph.direction = Some(babelfont::Direction::RightToLeft);
        glyph.component_axes.push(babelfont::Axis::new(
            "Width".to_string(),
            fontdrasil::types::Tag::new(b"wdth"),
        ));
        glyph
            .format_specific
            .insert("com.test.glyph".to_string(), serde_json::json!(42));

        let mut layer = babelfont::Layer::new(600.0);
        layer.id = Some("l1".to_string());
        layer.active = true;
        layer.is_background = true;
        layer.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        layer.background_layer_id = Some("bg1".to_string());
        layer.vertical_advance = Some(1000.0);
        layer.vertical_origin = Some(880.0);
        layer.name = Some("Regular".to_string());
        layer.layer_index = Some(1);
        layer
            .format_specific
            .insert("com.test.layer".to_string(), serde_json::json!("v1"));
        let mut anchor = babelfont::Anchor {
            id: Some("a1".to_string()),
            x: 100.0,
            y: 700.0,
            name: "top".to_string(),
            format_specific: babelfont::FormatSpecific::default(),
        };
        anchor
            .format_specific
            .insert("com.test.anchor".to_string(), serde_json::json!(true));
        layer.anchors.push(anchor);
        glyph.layers.push(layer);
        font.glyphs.push(glyph);

        let core_doc = Doc::with_client_id(1);
        {
            let mut txn = core_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            font_map.insert(&mut txn, "upm", Any::Number(1000.0));
            font_map.insert(
                &mut txn,
                "version",
                ArrayPrelim::from([Any::Number(1.0), Any::Number(0.0)]),
            );
            font_map.insert(&mut txn, "glyphCatalog", MapPrelim::<Any>::new());
        }
        let core_bytes = encode_ydoc_state(&core_doc);
        let (mut state, _) =
            CloudRoomState::from_document_set(&[("font-core", &core_bytes)]).unwrap();
        state
            .encode_push_updates(&font, &["A".to_string()], &[], true)
            .unwrap();
        state.commit_push();

        // Hydrate and confirm populated values round-trip first
        let hydrated1 = state.hydrate_font().unwrap();
        let g1 = hydrated1.glyphs.get("A").unwrap();
        assert!(!g1.exported);
        assert_eq!(g1.production_name.as_deref(), Some("uni0041"));
        assert_eq!(g1.direction, Some(babelfont::Direction::RightToLeft));
        assert_eq!(g1.component_axes.len(), 1);
        assert_eq!(
            g1.format_specific.get("com.test.glyph"),
            Some(&serde_json::json!(42))
        );

        // Now clear every serde-skippable field back to its omitted default
        let g = font.glyphs.get_mut("A").unwrap();
        g.exported = true;
        g.production_name = None;
        g.direction = None;
        g.component_axes.clear();
        g.format_specific = babelfont::FormatSpecific::default();
        let l = &mut g.layers[0];
        l.active = false;
        l.is_background = false;
        l.master = babelfont::LayerType::FreeFloating;
        l.background_layer_id = None;
        l.vertical_advance = None;
        l.vertical_origin = None;
        l.name = None;
        l.layer_index = None;
        l.format_specific = babelfont::FormatSpecific::default();
        l.anchors[0].name = String::new();
        l.anchors[0].format_specific = babelfont::FormatSpecific::default();

        state
            .encode_push_updates(&font, &["A".to_string()], &[], false)
            .unwrap();
        state.commit_push();

        // Confirm drawing_map.format_specific remains an empty Y.Map container
        let shard_id = state.glyph_name_to_shard.get("A").unwrap();
        let doc = state.docs.get(shard_id).unwrap();
        {
            let txn = doc.transact();
            let gmap = txn.get_map("glyph").unwrap();
            let Value::YMap(lmap) = gmap.get(&txn, "layers").unwrap() else {
                panic!("missing layers map")
            };
            let Value::YMap(dmap) = lmap.get(&txn, "l1").unwrap() else {
                panic!("missing l1 drawing map")
            };
            let Value::YMap(fs_map) = dmap.get(&txn, "format_specific").unwrap() else {
                panic!("drawing format_specific must stay a Y.Map container")
            };
            assert_eq!(fs_map.len(&txn), 0);
        }

        // Hydrate again and verify every cleared field is restored to default
        let hydrated2 = state.hydrate_font().unwrap();
        let g2 = hydrated2.glyphs.get("A").unwrap();
        assert!(g2.exported);
        assert_eq!(g2.production_name, None);
        assert_eq!(g2.direction, None);
        assert!(g2.component_axes.is_empty());
        assert!(babelfont::FormatSpecific::is_empty(&g2.format_specific));
        let l2 = &g2.layers[0];
        assert!(!l2.active);
        assert!(!l2.is_background);
        assert_eq!(l2.master, babelfont::LayerType::FreeFloating);
        assert_eq!(l2.background_layer_id, None);
        assert_eq!(l2.vertical_advance, None);
        assert_eq!(l2.vertical_origin, None);
        assert_eq!(l2.name, None);
        assert_eq!(l2.layer_index, None);
        assert!(babelfont::FormatSpecific::is_empty(&l2.format_specific));
        assert_eq!(l2.anchors[0].name, "");
        assert!(babelfont::FormatSpecific::is_empty(
            &l2.anchors[0].format_specific
        ));
    }

    #[test]
    fn ct25_concurrent_browser_and_python_anchor_adds_both_survive_merge() {
        // Shared initial state: glyph "A" with drawing "l1" and one anchor "a0".
        let browser_doc = Doc::with_client_id(100);
        {
            let mut txn = browser_doc.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            gmap.insert(&mut txn, "id", Any::String("gid-a".into()));
            gmap.insert(&mut txn, "name", Any::String("A".into()));
            let layers = gmap.insert(&mut txn, "layers", MapPrelim::<Any>::new());
            gmap.insert(
                &mut txn,
                "layerOrder",
                ArrayPrelim::from(vec![Any::String("l1".into())]),
            );
            let dmap = layers.insert(&mut txn, "l1", MapPrelim::<Any>::new());
            dmap.insert(&mut txn, "id", Any::String("l1".into()));
            dmap.insert(&mut txn, "width", Any::Number(500.0));
            let by_id = dmap.insert(&mut txn, "anchorsById", MapPrelim::<Any>::new());
            let a0 = by_id.insert(&mut txn, "a0", MapPrelim::<Any>::new());
            a0.insert(&mut txn, "id", Any::String("a0".into()));
            a0.insert(&mut txn, "name", Any::String("top".into()));
            a0.insert(&mut txn, "x", Any::Number(250.0));
            a0.insert(&mut txn, "y", Any::Number(700.0));
            dmap.insert(
                &mut txn,
                "anchorOrder",
                ArrayPrelim::from(vec![Any::String("a0".into())]),
            );
        }
        let base_update = browser_doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());

        // Python replica starts from the exact same base state.
        let python_doc = Doc::with_client_id(200);
        {
            let mut txn = python_doc.transact_mut();
            txn.apply_update(Update::decode_v1(&base_update).unwrap());
        }

        // Browser concurrently adds anchor "browser-a" in place.
        {
            let mut txn = browser_doc.transact_mut();
            let gmap = txn.get_map("glyph").unwrap();
            let Value::YMap(layers) = gmap.get(&txn, "layers").unwrap() else {
                panic!()
            };
            let Value::YMap(dmap) = layers.get(&txn, "l1").unwrap() else {
                panic!()
            };
            let Value::YMap(by_id) = dmap.get(&txn, "anchorsById").unwrap() else {
                panic!()
            };
            let ab = by_id.insert(&mut txn, "browser-a", MapPrelim::<Any>::new());
            ab.insert(&mut txn, "id", Any::String("browser-a".into()));
            ab.insert(&mut txn, "name", Any::String("bottom".into()));
            ab.insert(&mut txn, "x", Any::Number(250.0));
            ab.insert(&mut txn, "y", Any::Number(0.0));
            let Value::YArray(order) = dmap.get(&txn, "anchorOrder").unwrap() else {
                panic!()
            };
            order.push_back(&mut txn, Any::String("browser-a".into()));
        }

        // Python concurrently adds anchor "py-a" via `sync_glyph_json_into_ymap` -> `diff_yarray_strings`.
        let py_glyph_json = serde_json::json!({
            "name": "A",
            "layers": [{
                "id": "l1",
                "width": 500.0,
                "anchors": [
                    { "name": "top", "x": 250.0, "y": 700.0 },
                    { "name": "ogonek", "x": 400.0, "y": 0.0 }
                ]
            }]
        });
        {
            let mut txn = python_doc.transact_mut();
            let gmap = txn.get_map("glyph").unwrap();
            sync_glyph_json_into_ymap(&mut txn, &gmap, &py_glyph_json).unwrap();
        }

        // Exchange updates in both directions and verify both concurrent anchor adds survive.
        let browser_diff = browser_doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        let python_diff = python_doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());

        {
            let mut txn = browser_doc.transact_mut();
            txn.apply_update(Update::decode_v1(&python_diff).unwrap());
        }
        {
            let mut txn = python_doc.transact_mut();
            txn.apply_update(Update::decode_v1(&browser_diff).unwrap());
        }

        for doc in [&browser_doc, &python_doc] {
            let txn = doc.transact();
            let gmap = txn.get_map("glyph").unwrap();
            let Value::YMap(layers) = gmap.get(&txn, "layers").unwrap() else {
                panic!()
            };
            let Value::YMap(dmap) = layers.get(&txn, "l1").unwrap() else {
                panic!()
            };
            let Value::YMap(by_id) = dmap.get(&txn, "anchorsById").unwrap() else {
                panic!()
            };
            let Value::YArray(order) = dmap.get(&txn, "anchorOrder").unwrap() else {
                panic!()
            };
            let order_ids: Vec<String> = order
                .iter(&txn)
                .filter_map(|v| match v {
                    Value::Any(Any::String(s)) => Some(s.to_string()),
                    _ => None,
                })
                .collect();
            assert_eq!(by_id.len(&txn), 3, "all 3 anchors must survive in anchorsById");
            assert_eq!(order_ids.len(), 3, "all 3 anchor IDs must survive in anchorOrder");
            assert!(order_ids.contains(&"a0".to_string()));
            assert!(order_ids.contains(&"browser-a".to_string()));
            let py_id = order_ids
                .iter()
                .find(|id| id.as_str() != "a0" && id.as_str() != "browser-a")
                .expect("python anchor ID must be present in anchorOrder");
            assert!(by_id.get(&txn, py_id.as_str()).is_some());
        }
    }

    #[test]
    fn ct26_catalog_reconciles_full_metadata_for_added_and_modified_glyphs() {
        let layout = RoomLayout {
            version: 2,
            catalog_buckets: 4,
            kerning_buckets: 4,
            catalog_base: 0,
            kerning_base: 0,
        };
        let core_doc = Doc::new();
        {
            let mut txn = core_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            font_map.insert(&mut txn, "upm", Any::Number(1000.0));
            font_map.insert(&mut txn, "version", ArrayPrelim::from([Any::Number(1.0), Any::Number(0.0)]));
            font_map.insert(&mut txn, "axes", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "instances", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "masters", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
            let room_layout = txn.get_or_insert_map("layout");
            room_layout.insert(&mut txn, "version", Any::Number(2.0));
            room_layout.insert(&mut txn, "catalogBuckets", Any::Number(4.0));
            room_layout.insert(&mut txn, "kerningBuckets", Any::Number(4.0));
            room_layout.insert(&mut txn, "catalogBase", Any::Number(0.0));
            room_layout.insert(&mut txn, "kerningBase", Any::Number(0.0));
        }
        let core_bytes = core_doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        let (mut state, mut font) =
            CloudRoomState::from_document_set(&[("font-core", &core_bytes)]).unwrap();
        assert_eq!(state.room_layout, Some(layout.clone()));

        let mut g = babelfont::Glyph::new("A");
        g.codepoints = vec![0x0041];
        g.exported = true;
        g.production_name = Some("uni0041".into());
        font.glyphs.push(g);

        // 1. Add glyph "A"
        let updates1 = state
            .encode_push_updates(&font, &["A".to_string()], &[], false)
            .unwrap();
        state.commit_push();

        let gid = state
            .glyph_name_to_shard
            .get("A")
            .unwrap()
            .strip_prefix("glyph:")
            .unwrap()
            .to_string();
        let cdoc_id = layout.catalog_doc_id(&gid);
        assert!(updates1.iter().any(|(id, _)| id == &cdoc_id));

        let read_entry = |state: &CloudRoomState| -> JsonValue {
            let doc = state.docs.get(&cdoc_id).unwrap();
            let txn = doc.transact();
            let cmap = txn.get_map("catalog").unwrap();
            let Value::YMap(entry) = cmap.get(&txn, gid.as_str()).unwrap() else {
                panic!("missing catalog entry")
            };
            ymap_to_json(&txn, &entry)
        };

        let e1 = read_entry(&state);
        assert_eq!(e1["glyphId"], gid);
        assert_eq!(e1["name"], "A");
        assert_eq!(e1["codepoints"], serde_json::json!([65]));
        assert_eq!(e1["exported"], true);
        assert_eq!(e1["deleted"], false);
        assert_eq!(e1["productionName"], "uni0041");

        // 2. Non-catalog edit (width change only) must NOT emit a catalog update
        font.glyphs
            .get_mut("A")
            .unwrap()
            .layers
            .push(babelfont::Layer::new(600.0));
        let updates2 = state
            .encode_push_updates(&font, &["A".to_string()], &[], false)
            .unwrap();
        state.commit_push();
        assert!(
            !updates2.iter().any(|(id, _)| id == &cdoc_id),
            "unchanged catalog fields must not emit a catalog shard update"
        );

        // 3. Modify codepoints, exported, and clear production_name (core_dirty = false)
        {
            let ga = font.glyphs.get_mut("A").unwrap();
            ga.codepoints = vec![0x0041, 0x0391];
            ga.exported = false;
            ga.production_name = None;
        }
        let updates3 = state
            .encode_push_updates(&font, &["A".to_string()], &[], false)
            .unwrap();
        state.commit_push();
        assert!(updates3.iter().any(|(id, _)| id == &cdoc_id));

        let e3 = read_entry(&state);
        assert_eq!(e3["codepoints"], serde_json::json!([65, 913]));
        assert_eq!(e3["exported"], false);
        assert_eq!(e3["deleted"], false);
        assert!(e3.get("productionName").is_none());
    }

    #[test]
    fn ct37_masters_array_reconciles_sibling_edits_in_place() {
        let initial_masters = serde_json::json!([
            {
                "id": "m-reg",
                "name": {"dflt": "Regular"},
                "location": {"wght": 400},
                "metrics": {"Ascender": 800, "CapHeight": 700, "XHeight": 500, "Descender": -200},
                "guides": [],
                "format_specific": {}
            },
            {
                "id": "m-bold",
                "name": {"dflt": "Bold"},
                "location": {"wght": 700},
                "metrics": {"Ascender": 820, "CapHeight": 700, "XHeight": 520, "Descender": -200},
                "guides": [],
                "format_specific": {}
            }
        ]);

        let seed_doc = Doc::with_options(yrs::Options::with_client_id(1));
        {
            let mut txn = seed_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            font_map.insert(&mut txn, "upm", Any::Number(1000.0));
            font_map.insert(
                &mut txn,
                "version",
                ArrayPrelim::from([Any::Number(1.0), Any::Number(0.0)]),
            );
            font_map.insert(&mut txn, "axes", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "instances", ArrayPrelim::from(Vec::<Any>::new()));
            insert_json_as_ytype(&mut txn, &font_map, "masters", &initial_masters);
            font_map.insert(&mut txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
        }
        let seed_bytes = encode_ydoc_state(&seed_doc);

        // Client A: counterpunch-py CloudRoomState
        let (mut py_state, mut py_font) =
            CloudRoomState::from_document_set(&[("font-core", &seed_bytes)]).unwrap();

        // Client B: concurrent browser Doc hydrated from the same seed
        let browser_doc = Doc::with_options(yrs::Options::with_client_id(2));
        {
            let mut txn = browser_doc.transact_mut();
            let u = Update::decode_v1(&seed_bytes).unwrap();
            txn.apply_update(u);
        }
        let browser_sv_before = browser_doc.transact().state_vector();

        // Client A edits m-reg XHeight (500 -> 535) and pushes core update
        py_font.masters[0]
            .metrics
            .insert(babelfont::MetricType::XHeight, 535);
        let py_updates = py_state
            .encode_push_updates(&py_font, &[], &[], true)
            .unwrap();
        let (_, py_core_update) = py_updates
            .iter()
            .find(|(id, _)| id == "font-core")
            .expect("font-core update must be emitted");

        // Client B concurrently edits sibling metric Ascender on m-reg (800 -> 815)
        // and CapHeight on sibling station m-bold (700 -> 725) in place.
        {
            let mut txn = browser_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            let Value::YArray(masters_arr) = font_map.get(&txn, "masters").unwrap() else {
                panic!("masters must be Y.Array");
            };
            let Value::YMap(m0) = masters_arr.get(&txn, 0).unwrap() else {
                panic!("masters[0] must be Y.Map");
            };
            let Value::YMap(m0_metrics) = m0.get(&txn, "metrics").unwrap() else {
                panic!("masters[0].metrics must be Y.Map");
            };
            m0_metrics.insert(&mut txn, "Ascender", Any::Number(815.0));

            let Value::YMap(m1) = masters_arr.get(&txn, 1).unwrap() else {
                panic!("masters[1] must be Y.Map");
            };
            let Value::YMap(m1_metrics) = m1.get(&txn, "metrics").unwrap() else {
                panic!("masters[1].metrics must be Y.Map");
            };
            m1_metrics.insert(&mut txn, "CapHeight", Any::Number(725.0));
        }
        let browser_diff = browser_doc
            .transact()
            .encode_state_as_update_v1(&browser_sv_before);

        // Merge in both directions
        {
            let mut txn = browser_doc.transact_mut();
            let u = Update::decode_v1(py_core_update).unwrap();
            txn.apply_update(u);
        }
        let merged_py_font = py_state
            .apply_remote_updates(&[("font-core", &browser_diff)])
            .unwrap();

        // Both merged views must preserve all three concurrent edits
        assert_eq!(
            merged_py_font.masters[0]
                .metrics
                .get(&babelfont::MetricType::XHeight),
            Some(&535)
        );
        assert_eq!(
            merged_py_font.masters[0]
                .metrics
                .get(&babelfont::MetricType::Ascender),
            Some(&815)
        );
        assert_eq!(
            merged_py_font.masters[1]
                .metrics
                .get(&babelfont::MetricType::CapHeight),
            Some(&725)
        );

        let browser_merged_bytes = encode_ydoc_state(&browser_doc);
        let (_, merged_browser_font) =
            CloudRoomState::from_document_set(&[("font-core", &browser_merged_bytes)]).unwrap();
        assert_eq!(
            merged_browser_font.masters[0]
                .metrics
                .get(&babelfont::MetricType::XHeight),
            Some(&535)
        );
        assert_eq!(
            merged_browser_font.masters[0]
                .metrics
                .get(&babelfont::MetricType::Ascender),
            Some(&815)
        );
        assert_eq!(
            merged_browser_font.masters[1]
                .metrics
                .get(&babelfont::MetricType::CapHeight),
            Some(&725)
        );
    }

    #[test]
    fn ct38_preserve_empty_serde_skipped_containers_on_concurrent_master_edit() {
        let initial_masters = serde_json::json!([
            {
                "id": "m-reg",
                "name": {"dflt": "Regular"},
                "location": {"wght": 400},
                "metrics": {"Ascender": 800, "XHeight": 500, "Descender": -200},
                "guides": [],
                "format_specific": {}
            }
        ]);

        let seed_doc = Doc::with_options(yrs::Options::with_client_id(1));
        {
            let mut txn = seed_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            font_map.insert(&mut txn, "upm", Any::Number(1000.0));
            font_map.insert(
                &mut txn,
                "version",
                ArrayPrelim::from([Any::Number(1.0), Any::Number(0.0)]),
            );
            font_map.insert(&mut txn, "axes", ArrayPrelim::from(Vec::<Any>::new()));
            font_map.insert(&mut txn, "instances", ArrayPrelim::from(Vec::<Any>::new()));
            insert_json_as_ytype(&mut txn, &font_map, "masters", &initial_masters);
            font_map.insert(&mut txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
        }
        let seed_bytes = encode_ydoc_state(&seed_doc);

        let (mut py_state, mut py_font) =
            CloudRoomState::from_document_set(&[("font-core", &seed_bytes)]).unwrap();

        let browser_doc = Doc::with_options(yrs::Options::with_client_id(2));
        {
            let mut txn = browser_doc.transact_mut();
            txn.apply_update(Update::decode_v1(&seed_bytes).unwrap());
        }
        let browser_sv_before = browser_doc.transact().state_vector();

        // Python pushes a metrics edit on masters[0] while guides & format_specific are empty
        // (and thus omitted by serde `skip_serializing_if`).
        py_font.masters[0]
            .metrics
            .insert(babelfont::MetricType::XHeight, 540);
        let py_updates = py_state
            .encode_push_updates(&py_font, &[], &[], true)
            .unwrap();
        let (_, py_core_update) = py_updates
            .iter()
            .find(|(id, _)| id == "font-core")
            .expect("font-core update must be emitted");

        // Browser concurrently inserts into masters[0].guides (Y.Array) and
        // masters[0].format_specific (Y.Map).
        {
            let mut txn = browser_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            let Value::YArray(masters_arr) = font_map.get(&txn, "masters").unwrap() else {
                panic!("masters must be Y.Array");
            };
            let Value::YMap(m0) = masters_arr.get(&txn, 0).unwrap() else {
                panic!("masters[0] must be Y.Map");
            };
            let Value::YArray(guides_arr) = m0.get(&txn, "guides").unwrap() else {
                panic!("masters[0].guides must be Y.Array");
            };
            push_json_as_ytype(
                &mut txn,
                &guides_arr,
                &serde_json::json!({
                    "id": "g-1",
                    "name": "Cap Guide",
                    "pos": { "x": 0.0, "y": 700.0, "angle": 0.0 }
                }),
            );
            let Value::YMap(fs_map) = m0.get(&txn, "format_specific").unwrap() else {
                panic!("masters[0].format_specific must be Y.Map");
            };
            fs_map.insert(&mut txn, "com.example.note", Any::String("kept".into()));
        }
        let browser_diff = browser_doc
            .transact()
            .encode_state_as_update_v1(&browser_sv_before);

        // Merge in both directions.
        {
            let mut txn = browser_doc.transact_mut();
            txn.apply_update(Update::decode_v1(py_core_update).unwrap());
        }
        let merged_py_font = py_state
            .apply_remote_updates(&[("font-core", &browser_diff)])
            .unwrap();
        let browser_merged_bytes = encode_ydoc_state(&browser_doc);
        let (_, merged_browser_font) =
            CloudRoomState::from_document_set(&[("font-core", &browser_merged_bytes)]).unwrap();

        for merged in [&merged_py_font, &merged_browser_font] {
            assert_eq!(
                merged.masters[0]
                    .metrics
                    .get(&babelfont::MetricType::XHeight),
                Some(&540)
            );
            assert_eq!(merged.masters[0].guides.len(), 1);
            assert_eq!(
                merged.masters[0].guides[0].name.as_deref(),
                Some("Cap Guide")
            );
            assert_eq!(
                merged.masters[0].format_specific.get("com.example.note"),
                Some(&serde_json::json!("kept"))
            );
        }
    }

    #[test]
    fn ct39_legacy_flat_arrays_full_deletion_does_not_resurrect() {
        let core_doc = Doc::with_options(yrs::Options::with_client_id(1));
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
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "masters",
                &serde_json::json!([{
                    "id": "m1",
                    "name": { "dflt": "Regular" },
                    "location": {},
                    "metrics": {}
                }]),
            );
            font_map.insert(
                &mut txn,
                "glyphOrder",
                ArrayPrelim::from(vec![Any::String("A".into())]),
            );
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "glyphCatalog",
                &serde_json::json!({
                    "g-A": { "glyphId": "g-A", "name": "A", "codepoints": [65], "exported": true }
                }),
            );
        }
        let core_bytes = encode_ydoc_state(&core_doc);

        // Legacy glyph shard using flat `shapes`, `anchors`, `guides` arrays
        // (no `geometryTopology`, `anchorsById`, or `guidesById`).
        let glyph_doc = Doc::with_options(yrs::Options::with_client_id(2));
        {
            let mut txn = glyph_doc.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            gmap.insert(&mut txn, "id", Any::String("g-A".into()));
            gmap.insert(&mut txn, "name", Any::String("A".into()));
            gmap.insert(&mut txn, "category", Any::String("Base".into()));
            gmap.insert(&mut txn, "exported", Any::Bool(true));
            let layers = gmap.insert(&mut txn, "layers", MapPrelim::<Any>::new());
            let dmap = layers.insert(&mut txn, "m1", MapPrelim::<Any>::new());
            dmap.insert(&mut txn, "id", Any::String("m1".into()));
            dmap.insert(&mut txn, "width", Any::Number(600.0));
            insert_json_as_ytype(
                &mut txn,
                &dmap,
                "master",
                &serde_json::json!({ "type": "DefaultForMaster", "master": "m1" }),
            );
            insert_json_as_ytype(
                &mut txn,
                &dmap,
                "shapes",
                &serde_json::json!([{
                    "closed": true,
                    "nodes": [
                        { "x": 10.0, "y": 20.0, "nodetype": "Line", "smooth": false },
                        { "x": 110.0, "y": 20.0, "nodetype": "Line", "smooth": false }
                    ]
                }]),
            );
            insert_json_as_ytype(
                &mut txn,
                &dmap,
                "anchors",
                &serde_json::json!([{ "name": "top", "x": 60.0, "y": 700.0 }]),
            );
            insert_json_as_ytype(
                &mut txn,
                &dmap,
                "guides",
                &serde_json::json!([{ "name": "g1", "pos": { "x": 0.0, "y": 500.0, "angle": 0.0 } }]),
            );
            gmap.insert(
                &mut txn,
                "layerOrder",
                ArrayPrelim::from(vec![Any::String("m1".into())]),
            );
        }
        let glyph_bytes = encode_ydoc_state(&glyph_doc);

        let (mut state, mut font) = CloudRoomState::from_document_set(&[
            ("font-core", &core_bytes),
            ("glyph:g-A", &glyph_bytes),
        ])
        .unwrap();

        let layer0 = &font.glyphs.get("A").unwrap().layers[0];
        assert_eq!(layer0.shapes.len(), 1);
        assert_eq!(layer0.anchors.len(), 1);
        assert_eq!(layer0.guides.len(), 1);

        // Delete all shapes, anchors, and guides.
        {
            let layer = &mut font.glyphs.get_mut("A").unwrap().layers[0];
            layer.shapes.clear();
            layer.anchors.clear();
            layer.guides.clear();
        }
        let updates = state
            .encode_push_updates(&font, &["A".to_string()], &[], false)
            .unwrap();
        assert!(
            updates.iter().any(|(id, _)| id == "glyph:g-A"),
            "full deletion on legacy flat-array drawing must emit a glyph shard update"
        );
        state.commit_push();

        // Verify legacy flat keys were removed from the stored Y.Doc.
        {
            let doc = state.docs.get("glyph:g-A").unwrap();
            let txn = doc.transact();
            let gmap = txn.get_map("glyph").unwrap();
            let Value::YMap(layers) = gmap.get(&txn, "layers").unwrap() else {
                panic!()
            };
            let Value::YMap(dmap) = layers.get(&txn, "m1").unwrap() else {
                panic!()
            };
            assert!(dmap.get(&txn, "shapes").is_none());
            assert!(dmap.get(&txn, "anchors").is_none());
            assert!(dmap.get(&txn, "guides").is_none());
        }

        // Re-hydrate from persisted bytes and confirm nothing resurrected.
        let updated_core = encode_ydoc_state(state.docs.get("font-core").unwrap());
        let updated_glyph = encode_ydoc_state(state.docs.get("glyph:g-A").unwrap());
        let (_, rehydrated) = CloudRoomState::from_document_set(&[
            ("font-core", &updated_core),
            ("glyph:g-A", &updated_glyph),
        ])
        .unwrap();
        let layer0_after = &rehydrated.glyphs.get("A").unwrap().layers[0];
        assert!(layer0_after.shapes.is_empty());
        assert!(layer0_after.anchors.is_empty());
        assert!(layer0_after.guides.is_empty());
    }
}
