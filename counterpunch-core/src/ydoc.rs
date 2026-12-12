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

    pub fn kerning_doc_id(&self, master_id: &str, rtl: bool, pair_key: &str) -> String {
        let dir = if rtl { "r" } else { "l" };
        let key = format!("{master_id}|{dir}|{pair_key}");
        let bucket = self.kerning_base + bucket_for(&key, self.kerning_buckets);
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

/// Inspect a `font-core` Yjs update to discover Room Layout 2 shards (`features`,
/// `catalog:<n>`, `kerning:<n>`) and any Layout 1 `glyphCatalog` glyph shard IDs.
pub fn discover_shards_from_core(font_core_bytes: &[u8]) -> CoreResult<DiscoveredCoreShards> {
    let doc = hydrate_ydoc_from_updates(&[font_core_bytes])?;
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
                let is_live = match val {
                    Value::Any(Any::Null | Any::Undefined) => false,
                    _ => true,
                };
                if is_live && !gid.is_empty() {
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
pub fn discover_glyph_shards_from_catalogs(
    catalog_docs: &[(&str, &[u8])],
) -> CoreResult<Vec<String>> {
    let mut ids = Vec::new();
    for &(doc_id, bytes) in catalog_docs {
        if !doc_id.starts_with("catalog:") || bytes.is_empty() {
            continue;
        }
        let doc = hydrate_ydoc_from_updates(&[bytes])?;
        let txn = doc.transact();
        if let Some(cat_map) = txn.get_map("catalog") {
            for (gid, val) in cat_map.iter(&txn) {
                let is_live = !matches!(val, Value::Any(Any::Null | Any::Undefined));
                if is_live && !gid.is_empty() {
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
            let mut txn = doc.transact_mut();
            let update = Update::decode_v1(bytes).map_err(|e| {
                CoreError::Hydration(format!(
                    "Failed to decode remote Yjs update for {doc_id}: {e}"
                ))
            })?;
            txn.apply_update(update);
        }
        if let Some(core_doc) = self.docs.get("font-core") {
            self.room_layout = parse_room_layout_from_doc(&core_doc.transact());
        }
        self.hydrate_font()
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

        // Hydrate all `glyph:<uuid>` shards
        let mut glyphs_by_name: HashMap<String, JsonValue> = HashMap::new();
        let mut extra_glyph_order: Vec<String> = Vec::new();
        let mut shard_ids: Vec<String> = self
            .docs
            .keys()
            .filter(|k| k.starts_with("glyph:"))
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

    /// Encode minimal incremental Yjs v1 updates (`encode_diff_v1`) for every
    /// modified glyph and font-core/layout shard relative to the current `yrs::Doc` state.
    pub fn encode_push_updates(
        &mut self,
        font: &Font,
        dirty_glyphs: &[String],
        removed_glyphs: &[String],
        core_dirty: bool,
    ) -> CoreResult<Vec<(String, Vec<u8>)>> {
        let mut out: Vec<(String, Vec<u8>)> = Vec::new();
        let mut touched_core = core_dirty || !removed_glyphs.is_empty();
        let mut added_shards: Vec<(String, String)> = Vec::new(); // (glyph_id, glyph_name)
        let mut removed_shard_ids: Vec<String> = Vec::new();

        // 1. Handle removed glyphs
        for name in removed_glyphs {
            if let Some(shard_id) = self.glyph_name_to_shard.remove(name) {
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
                    added_shards.push((new_uuid, glyph_name.clone()));
                    touched_core = true;
                    (sid, true)
                };

            let doc = self.docs.entry(shard_id.clone()).or_insert_with(Doc::new);
            let before_sv = doc.transact().state_vector();
            {
                let mut txn = doc.transact_mut();
                let glyph_map = txn.get_or_insert_map("glyph");
                if is_new {
                    if let Some(gid) = shard_id.strip_prefix("glyph:") {
                        glyph_map.insert(&mut txn, "id", Any::String(gid.into()));
                    }
                }
                sync_glyph_json_into_ymap(&mut txn, &glyph_map, &glyph_json)?;
            }
            let after_txn = doc.transact();
            if after_txn.state_vector() != before_sv {
                let diff = after_txn.encode_diff_v1(&before_sv);
                if !diff.is_empty() {
                    out.push((shard_id, diff));
                }
            }
        }

        // 3. Write font-core (and Room Layout 2 `features`, `catalog:*`, `kerning:*` shards)
        if touched_core {
            let font_json = serde_json::to_value(font).map_err(|e| {
                CoreError::Hydration(format!("Failed to serialize font for cloud push: {e}"))
            })?;
            let Some(font_obj) = font_json.as_object() else {
                return Err(CoreError::Hydration(
                    "Serialized font is not an object".into(),
                ));
            };

            // Room Layout 2: sync `catalog:<n>` for added/removed glyphs
            if let Some(layout) = self.room_layout.clone() {
                let mut catalog_buckets_touched: HashSet<String> = HashSet::new();
                let mut bucket_before_sv: HashMap<String, yrs::StateVector> = HashMap::new();

                for (gid, gname) in &added_shards {
                    let cdoc_id = layout.catalog_doc_id(gid);
                    let cdoc = self.docs.entry(cdoc_id.clone()).or_insert_with(Doc::new);
                    bucket_before_sv
                        .entry(cdoc_id.clone())
                        .or_insert_with(|| cdoc.transact().state_vector());
                    let mut txn = cdoc.transact_mut();
                    let cmap = txn.get_or_insert_map("catalog");
                    let entry =
                        MapPrelim::from([("name".to_string(), Any::String(gname.clone().into()))]);
                    cmap.insert(&mut txn, gid.as_str(), entry);
                    catalog_buckets_touched.insert(cdoc_id);
                }
                for gid in &removed_shard_ids {
                    let cdoc_id = layout.catalog_doc_id(gid);
                    if let Some(cdoc) = self.docs.get_mut(&cdoc_id) {
                        bucket_before_sv
                            .entry(cdoc_id.clone())
                            .or_insert_with(|| cdoc.transact().state_vector());
                        let mut txn = cdoc.transact_mut();
                        let cmap = txn.get_or_insert_map("catalog");
                        cmap.remove(&mut txn, gid.as_str());
                        catalog_buckets_touched.insert(cdoc_id);
                    }
                }
                for cdoc_id in catalog_buckets_touched {
                    if let (Some(cdoc), Some(sv)) =
                        (self.docs.get(&cdoc_id), bucket_before_sv.get(&cdoc_id))
                    {
                        let txn = cdoc.transact();
                        if txn.state_vector() != *sv {
                            let diff = txn.encode_diff_v1(sv);
                            if !diff.is_empty() {
                                out.push((cdoc_id, diff));
                            }
                        }
                    }
                }

                // Room Layout 2: sync `kerning:<n>` shards
                if let Some(JsonValue::Array(masters)) = font_obj.get("masters") {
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
                                        let kdoc_id = layout.kerning_doc_id(mid, is_rtl, pair);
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
                        {
                            let mut txn = kdoc.transact_mut();
                            let kmap = txn.get_or_insert_map("kerning");
                            let existing_keys: Vec<String> =
                                kmap.iter(&txn).map(|(k, _)| k.to_string()).collect();
                            for ek in existing_keys {
                                if !desired.contains_key(&ek) {
                                    kmap.remove(&mut txn, ek.as_str());
                                }
                            }
                            for (k, v) in desired {
                                let same = kmap
                                    .get(&txn, k.as_str())
                                    .and_then(|val| yval_to_json(&txn, val).as_i64())
                                    == Some(v);
                                if !same {
                                    kmap.insert(&mut txn, k.as_str(), Any::Number(v as f64));
                                }
                            }
                        }
                        let after_txn = kdoc.transact();
                        if after_txn.state_vector() != before_sv {
                            let diff = after_txn.encode_diff_v1(&before_sv);
                            if !diff.is_empty() {
                                out.push((kdoc_id, diff));
                            }
                        }
                    }
                }
            }

            // Sync `font-core`
            let is_layout2 = self.room_layout.is_some();
            let core_doc = self
                .docs
                .entry("font-core".to_string())
                .or_insert_with(Doc::new);
            let before_sv = core_doc.transact().state_vector();
            {
                let mut txn = core_doc.transact_mut();
                let font_map = txn.get_or_insert_map("font");
                sync_core_font_into_ymap(
                    &mut txn,
                    &font_map,
                    font_obj,
                    is_layout2,
                    &added_shards,
                    &removed_shard_ids,
                )?;
            }
            let after_txn = core_doc.transact();
            if after_txn.state_vector() != before_sv {
                let diff = after_txn.encode_diff_v1(&before_sv);
                if !diff.is_empty() {
                    out.push(("font-core".to_string(), diff));
                }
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

/// Hydrate a `babelfont::Font` from a Counterpunch cloud room document set:
/// slice of `(document_id, yjs_v1_update_bytes)` pairs.
pub fn hydrate_font_from_document_set(documents: &[(&str, &[u8])]) -> CoreResult<Font> {
    let (_state, font) = CloudRoomState::from_document_set(documents)?;
    Ok(font)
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

    if let Some(feat) = obj.get_mut("features") {
        normalize_features_json(feat);
    }
}

fn normalize_features_json(val: &mut JsonValue) {
    let Some(obj) = val.as_object_mut() else {
        return;
    };
    let order: Vec<String> = obj
        .remove("featureOrder")
        .and_then(|v| v.as_array().cloned())
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if let Some(JsonValue::Object(mut by_id)) = obj.remove("featuresById") {
        let mut features = Vec::new();
        for fid in order {
            if let Some(JsonValue::Object(entry)) = by_id.remove(&fid) {
                if let (Some(tag), Some(code)) = (entry.get("tag"), entry.get("code")) {
                    features.push(JsonValue::Array(vec![tag.clone(), code.clone()]));
                }
            }
        }
        for (_, entry) in by_id {
            if let JsonValue::Object(entry) = entry {
                if let (Some(tag), Some(code)) = (entry.get("tag"), entry.get("code")) {
                    features.push(JsonValue::Array(vec![tag.clone(), code.clone()]));
                }
            }
        }
        obj.insert("features".to_string(), JsonValue::Array(features));
    }
}

fn reconstruct_glyph_json<T: ReadTxn>(txn: &T, glyph_map: &MapRef) -> CoreResult<JsonValue> {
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
    let layer_order: Vec<String> = obj
        .remove("layerOrder")
        .and_then(|v| v.as_array().cloned())
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    if let Some(JsonValue::Object(mut layers_map)) = obj.remove("layers") {
        let mut layers_vec = Vec::new();
        let mut used = HashSet::new();
        for lid in layer_order {
            if used.insert(lid.clone()) {
                if let Some(layer_val) = layers_map.remove(&lid) {
                    layers_vec.push(reconstruct_layer_json(layer_val)?);
                }
            }
        }
        for (_, layer_val) in layers_map {
            layers_vec.push(reconstruct_layer_json(layer_val)?);
        }
        obj.insert("layers".to_string(), JsonValue::Array(layers_vec));
    }

    Ok(JsonValue::Object(obj))
}

fn reconstruct_layer_json(val: JsonValue) -> CoreResult<JsonValue> {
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
    let anchor_order: Vec<String> = obj
        .remove("anchorOrder")
        .and_then(|v| v.as_array().cloned())
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if let Some(JsonValue::Object(mut anc_map)) = obj.remove("anchorsById") {
        let mut anchors = Vec::new();
        for aid in anchor_order {
            if let Some(a) = anc_map.remove(&aid) {
                anchors.push(a);
            }
        }
        for (_, a) in anc_map {
            anchors.push(a);
        }
        obj.insert("anchors".to_string(), JsonValue::Array(anchors));
    }

    // Reconstruct `guides` from `guidesById` + `guideOrder`
    let guide_order: Vec<String> = obj
        .remove("guideOrder")
        .and_then(|v| v.as_array().cloned())
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if let Some(JsonValue::Object(mut guide_map)) = obj.remove("guidesById") {
        let mut guides = Vec::new();
        for gid in guide_order {
            if let Some(g) = guide_map.remove(&gid) {
                guides.push(g);
            }
        }
        for (_, g) in guide_map {
            guides.push(g);
        }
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

fn sync_glyph_json_into_ymap(
    txn: &mut TransactionMut<'_>,
    glyph_map: &MapRef,
    glyph_json: &JsonValue,
) -> CoreResult<()> {
    let Some(obj) = glyph_json.as_object() else {
        return Err(CoreError::Hydration("Glyph JSON is not an object".into()));
    };

    // Scalar fields
    for key in ["name", "category", "production_name", "exported"] {
        if let Some(v) = obj.get(key) {
            set_if_changed_any(txn, glyph_map, key, json_to_any(v));
        }
    }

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
    let existing_cps: Vec<String> = cp_map.iter(txn).map(|(k, _)| k.to_string()).collect();
    for k in existing_cps {
        if !desired_cps.contains(&k) {
            cp_map.remove(txn, k.as_str());
        }
    }
    for cp in desired_cps {
        if cp_map.get(txn, cp.as_str()).is_none() {
            cp_map.insert(txn, cp.as_str(), Any::Bool(true));
        }
    }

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
    let existing_layer_ids: Vec<String> =
        layers_map.iter(txn).map(|(k, _)| k.to_string()).collect();
    for old_id in existing_layer_ids {
        if !desired_layer_set.contains(&old_id) {
            layers_map.remove(txn, old_id.as_str());
        }
    }

    // Update `layerOrder` only if changed
    let existing_order: Vec<String> = match glyph_map.get(txn, "layerOrder") {
        Some(Value::YArray(arr)) => arr
            .iter(txn)
            .filter_map(|v| match v {
                Value::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    if existing_order != desired_layer_ids {
        let anys: Vec<Any> = desired_layer_ids
            .into_iter()
            .map(|s| Any::String(s.into()))
            .collect();
        glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(anys));
    }

    Ok(())
}

fn sync_drawing_json_into_ymap(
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
        // Keep `master` in Babelfont/Y.Doc-compatible object form
        if k == "master" {
            let master_any = normalize_master_for_ydoc(v);
            set_if_changed_any(txn, drawing_map, "master", master_any);
            continue;
        }
        set_if_changed_any(txn, drawing_map, k, json_to_any(v));
    }

    // `format_specific` child Y.Map
    if let Some(JsonValue::Object(fs_obj)) = lobj.get("format_specific") {
        let fs_map = get_or_insert_child_map(txn, drawing_map, "format_specific");
        let existing_keys: Vec<String> = fs_map.iter(txn).map(|(k, _)| k.to_string()).collect();
        for ek in existing_keys {
            if !fs_obj.contains_key(&ek) {
                fs_map.remove(txn, ek.as_str());
            }
        }
        for (fk, fv) in fs_obj {
            set_if_changed_any(txn, &fs_map, fk, json_to_any(fv));
        }
    }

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
    sync_indexed_items_into_ymap(txn, drawing_map, "anchorsById", "anchorOrder", anchors);

    // Guides (`guidesById` + `guideOrder`)
    let guides = lobj
        .get("guides")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    sync_indexed_items_into_ymap(txn, drawing_map, "guidesById", "guideOrder", guides);

    Ok(())
}

fn normalize_master_for_ydoc(v: &JsonValue) -> Any {
    match v {
        JsonValue::String(s) if s == "FreeFloating" => {
            let mut m = HashMap::new();
            m.insert("type".to_string(), Any::String("FreeFloating".into()));
            Any::Map(std::sync::Arc::new(m))
        }
        JsonValue::Object(obj) => {
            if let Some(mid) = obj.get("DefaultForMaster").and_then(|x| x.as_str()) {
                let mut m = HashMap::new();
                m.insert("type".to_string(), Any::String("DefaultForMaster".into()));
                m.insert("master".to_string(), Any::String(mid.into()));
                return Any::Map(std::sync::Arc::new(m));
            }
            if let Some(mid) = obj.get("AssociatedWithMaster").and_then(|x| x.as_str()) {
                let mut m = HashMap::new();
                m.insert(
                    "type".to_string(),
                    Any::String("AssociatedWithMaster".into()),
                );
                m.insert("master".to_string(), Any::String(mid.into()));
                return Any::Map(std::sync::Arc::new(m));
            }
            json_to_any(v)
        }
        _ => json_to_any(v),
    }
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

            // Extra path metadata (e.g. format_specific) goes in shapeDataById
            let mut extra = JsonMap::new();
            for (k, v) in sobj {
                if !matches!(k.as_str(), "id" | "nodes" | "closed") {
                    extra.insert(k.clone(), v.clone());
                }
            }
            if !extra.is_empty() {
                desired_shape_data.insert(shape_id.clone(), extra);
            }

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
                if k != "id" {
                    comp_data.insert(k.clone(), v.clone());
                }
            }
            desired_shape_data.insert(shape_id.clone(), comp_data);
            next_shapes.push(TopologyShape::Component {
                id: shape_id,
                k: "C".to_string(),
            });
        }
    }

    // Remove legacy flat `shapes` key if present
    if drawing_map.get(txn, "shapes").is_some() {
        drawing_map.remove(txn, "shapes");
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
    let existing_pos_keys: Vec<String> = pos_map.iter(txn).map(|(k, _)| k.to_string()).collect();
    for ek in existing_pos_keys {
        if !desired_positions.contains_key(&ek) {
            pos_map.remove(txn, ek.as_str());
        }
    }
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
    let existing_sd_keys: Vec<String> = sd_map.iter(txn).map(|(k, _)| k.to_string()).collect();
    for ek in existing_sd_keys {
        if !desired_shape_data.contains_key(&ek) {
            sd_map.remove(txn, ek.as_str());
        }
    }
    for (sid, data_obj) in desired_shape_data {
        let entry_map = get_or_insert_child_map(txn, &sd_map, &sid);
        let cur_keys: Vec<String> = entry_map.iter(txn).map(|(k, _)| k.to_string()).collect();
        for ck in cur_keys {
            if !data_obj.contains_key(&ck) {
                entry_map.remove(txn, ck.as_str());
            }
        }
        for (dk, dv) in data_obj {
            set_if_changed_any(txn, &entry_map, &dk, json_to_any(&dv));
        }
    }

    Ok(())
}

fn sync_indexed_items_into_ymap(
    txn: &mut TransactionMut<'_>,
    drawing_map: &MapRef,
    by_id_key: &str,
    order_key: &str,
    items: &[JsonValue],
) {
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
        for (k, v) in iobj {
            if k == "id" {
                continue;
            }
            set_if_changed_any(txn, &item_map, k, json_to_any(v));
        }
    }

    // Remove deleted entries
    let cur_keys: Vec<String> = by_id.iter(txn).map(|(k, _)| k.to_string()).collect();
    for ck in cur_keys {
        if !used_ids.contains(&ck) {
            by_id.remove(txn, ck.as_str());
        }
    }

    if existing_order != next_order {
        let anys: Vec<Any> = next_order
            .into_iter()
            .map(|s| Any::String(s.into()))
            .collect();
        drawing_map.insert(txn, order_key, ArrayPrelim::from(anys));
    }
}

fn sync_core_font_into_ymap(
    txn: &mut TransactionMut<'_>,
    font_map: &MapRef,
    font_obj: &JsonMap<String, JsonValue>,
    is_layout2: bool,
    added_shards: &[(String, String)],
    removed_shard_ids: &[String],
) -> CoreResult<()> {
    // Scalar/object font metadata
    for key in ["upm", "version", "date", "names", "axes", "instances"] {
        if let Some(v) = font_obj.get(key) {
            set_if_changed_any(txn, font_map, key, json_to_any(v));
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
                    mobj.insert("kerning".to_string(), JsonValue::Object(JsonMap::new()));
                    mobj.insert("kerning_rtl".to_string(), JsonValue::Object(JsonMap::new()));
                }
                cloned
            })
            .collect();
        set_if_changed_any(
            txn,
            font_map,
            "masters",
            json_to_any(&JsonValue::Array(normalized_masters)),
        );
    }

    // Kern groups as membership maps
    for key in ["first_kern_groups", "second_kern_groups"] {
        if let Some(JsonValue::Object(groups)) = font_obj.get(key) {
            if !groups.is_empty() || font_map.get(txn, key).is_some() {
                let gmap = get_or_insert_child_map(txn, font_map, key);
                let cur_groups: Vec<String> = gmap.iter(txn).map(|(k, _)| k.to_string()).collect();
                for cg in cur_groups {
                    if !groups.contains_key(&cg) {
                        gmap.remove(txn, cg.as_str());
                    }
                }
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
                    let cur_m: Vec<String> = mmap.iter(txn).map(|(k, _)| k.to_string()).collect();
                    for cm in cur_m {
                        if !desired.contains(&cm) {
                            mmap.remove(txn, cm.as_str());
                        }
                    }
                    for dm in desired {
                        if mmap.get(txn, dm.as_str()).is_none() {
                            mmap.insert(txn, dm.as_str(), Any::Bool(true));
                        }
                    }
                }
            }
        }
    }

    // Update `glyphOrder`
    let desired_order: Vec<String> = font_obj
        .get("glyphs")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|g| g.get("name").and_then(|n| n.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let existing_order: Vec<String> = match font_map.get(txn, "glyphOrder") {
        Some(Value::YArray(arr)) => arr
            .iter(txn)
            .filter_map(|v| match v {
                Value::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    if existing_order != desired_order {
        let anys: Vec<Any> = desired_order
            .into_iter()
            .map(|s| Any::String(s.into()))
            .collect();
        font_map.insert(txn, "glyphOrder", ArrayPrelim::from(anys));
    }

    // Update Layout 1 `glyphCatalog` if it exists in font-core
    if !is_layout2 && (!added_shards.is_empty() || !removed_shard_ids.is_empty()) {
        if let Some(Value::YMap(cat_map)) = font_map.get(txn, "glyphCatalog") {
            for (gid, gname) in added_shards {
                let entry =
                    MapPrelim::from([("name".to_string(), Any::String(gname.clone().into()))]);
                cat_map.insert(txn, gid.as_str(), entry);
            }
            for gid in removed_shard_ids {
                cat_map.remove(txn, gid.as_str());
            }
        }
    }

    Ok(())
}

// ── Low-Level yrs Type Conversion Helpers ───────────────────────────────────

fn get_or_insert_child_map(txn: &mut TransactionMut<'_>, parent: &MapRef, key: &str) -> MapRef {
    if let Some(Value::YMap(existing)) = parent.get(txn, key) {
        return existing;
    }
    parent.insert(txn, key, MapPrelim::<Any>::new())
}

fn set_if_changed_any(txn: &mut TransactionMut<'_>, map: &MapRef, key: &str, value: Any) {
    let desired_json = any_to_json(value.clone());
    if let Some(existing) = map.get(txn, key) {
        if yval_to_json(txn, existing) == desired_json {
            return;
        }
    }
    map.insert(txn, key, value);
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

fn ymap_to_json<T: ReadTxn>(txn: &T, map: &MapRef) -> JsonValue {
    let mut out = JsonMap::new();
    for (k, v) in map.iter(txn) {
        out.insert(k.to_string(), yval_to_json(txn, v));
    }
    JsonValue::Object(out)
}

fn yarray_to_json<T: ReadTxn>(txn: &T, arr: &yrs::ArrayRef) -> JsonValue {
    let mut out = Vec::new();
    for v in arr.iter(txn) {
        out.push(yval_to_json(txn, v));
    }
    JsonValue::Array(out)
}

fn yval_to_json<T: ReadTxn>(txn: &T, val: Value) -> JsonValue {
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

fn insert_json_as_ytype(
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

fn push_json_as_ytype(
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
                    let mut shape_id = sobj
                        .get("id")
                        .and_then(JsonValue::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                    if !used_shape_ids.insert(shape_id.clone()) {
                        shape_id = Uuid::new_v4().to_string();
                        used_shape_ids.insert(shape_id.clone());
                    }
                    sobj.insert("id".to_string(), JsonValue::String(shape_id.clone()));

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
                                let mut nid = nobj
                                    .get("id")
                                    .and_then(JsonValue::as_str)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                                if !used_node_ids.insert(nid.clone()) {
                                    nid = Uuid::new_v4().to_string();
                                    used_node_ids.insert(nid.clone());
                                }
                                nobj.insert("id".to_string(), JsonValue::String(nid.clone()));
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
                        let mut item_id = iobj
                            .get("id")
                            .and_then(JsonValue::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        if !seen_ids.insert(item_id.clone()) {
                            item_id = Uuid::new_v4().to_string();
                            seen_ids.insert(item_id.clone());
                        }
                        iobj.insert("id".to_string(), JsonValue::String(item_id.clone()));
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
}
