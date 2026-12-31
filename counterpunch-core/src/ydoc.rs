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

    pub fn is_active_catalog_shard(&self, doc_id: &str) -> bool {
        let Some(rest) = doc_id.strip_prefix("catalog:") else {
            return false;
        };
        let Ok(bucket) = rest.parse::<u32>() else {
            return false;
        };
        bucket >= self.catalog_base
            && bucket < self.catalog_base.saturating_add(self.catalog_buckets)
    }

    pub fn is_active_kerning_shard(&self, doc_id: &str) -> bool {
        let Some(rest) = doc_id.strip_prefix("kerning:") else {
            return false;
        };
        let Ok(bucket) = rest.parse::<u32>() else {
            return false;
        };
        bucket >= self.kerning_base
            && bucket < self.kerning_base.saturating_add(self.kerning_buckets)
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

/// Per-glyph-shard mutation summary captured during `stage_local_edits` /
/// `encode_push_updates` so cloud push envelopes can advertise exact layer-level
/// changes instead of falling back to `allGlyphsChanged: true` (CT-6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlyphShardPushMeta {
    pub glyph_name: String,
    pub changed_layer_ids: Vec<String>,
    pub root_changed: bool,
}

/// One incremental Yjs v1 shard diff plus optional glyph-level mutation metadata
/// (populated for `glyph:*` shards).
#[derive(Debug, Clone)]
pub struct CloudPushShardUpdate {
    pub shard_id: String,
    pub update_bytes: Vec<u8>,
    pub glyph_meta: Option<GlyphShardPushMeta>,
}

/// Result of syncing a single glyph JSON into its `yrs::Map`, reporting which
/// drawing/layer IDs actually mutated and whether any glyph-root field changed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GlyphSyncReport {
    pub changed_layer_ids: Vec<String>,
    pub root_changed: bool,
}

/// CT-40: What a move to Layout 2 takes out of `font-core` (features, kerning,
/// glyph catalog), as `layout1_parts` reads it.
struct Layout1Edits {
    /// Without this session’s unsent edits.
    base: JsonValue,
    /// With them, from when the room moved until its new shards are loaded.
    ours: Option<JsonValue>,
}

/// Persistent per-font cloud room state holding live `yrs::Doc` shards so
/// Counterpunch Python can hydrate, receive concurrent remote updates, and
/// encode minimal incremental Yjs v1 diffs on `font.push()`.
pub struct CloudRoomState {
    pub docs: HashMap<String, Doc>,
    pub glyph_name_to_shard: HashMap<String, String>,
    pub room_layout: Option<RoomLayout>,
    /// Pre-push full `Snapshot`s (`StateVector` + `DeleteSet`) for shards mutated
    /// by `encode_push_updates` but not yet confirmed via `commit_push()`.
    /// Keeps `font.push()` retry-safe and ensures CT-15 rebase migration only
    /// reports keys actually modified locally (ignoring historical deletions).
    pending_base_sv: HashMap<String, yrs::Snapshot>,
    /// CT-6: Accumulated per-glyph-shard layer/root mutation metadata for
    /// uncommitted `glyph:*` shards so retries preserve exact layer scopes.
    pending_glyph_push_meta: HashMap<String, GlyphShardPushMeta>,
    /// Set from the first Layout 1 edit until a pull shows the room still on
    /// Layout 1 after the edits were sent.
    layout1_edits: Option<Layout1Edits>,
}

impl CloudRoomState {
    /// Hydrate a `CloudRoomState` and `babelfont::Font` from a set of
    /// `(shard_id, yjs_v1_update_bytes)` pairs. Pass empty bytes for a shard
    /// that was asked for and that the room doesn’t have.
    pub fn from_document_set(documents: &[(&str, &[u8])]) -> CoreResult<(Self, Font)> {
        let mut grouped: HashMap<&str, Vec<&[u8]>> = HashMap::new();
        for &(doc_id, bytes) in documents {
            grouped.entry(doc_id).or_default().push(bytes);
        }

        let entries: Vec<(&str, Vec<&[u8]>)> = grouped.into_iter().collect();
        let decode_one = |doc_id: &str, chunks: &[&[u8]]| -> CoreResult<(String, Doc)> {
            let doc = Doc::new();
            for &bytes in chunks {
                if !bytes.is_empty() {
                    let mut txn = doc.transact_mut();
                    let update = Update::decode_v1(bytes).map_err(|e| {
                        CoreError::Hydration(format!(
                            "Failed to decode Yjs update for {doc_id}: {e}"
                        ))
                    })?;
                    txn.apply_update(update);
                }
            }
            Ok((doc_id.to_string(), doc))
        };

        let mut docs: HashMap<String, Doc> = HashMap::with_capacity(entries.len());
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8);
        if threads > 1 && entries.len() >= 32 {
            let chunk_size = (entries.len() + threads - 1) / threads;
            let partial: CoreResult<Vec<Vec<(String, Doc)>>> = std::thread::scope(|scope| {
                let mut handles = Vec::new();
                for slice in entries.chunks(chunk_size) {
                    handles.push(scope.spawn(move || {
                        let mut out = Vec::with_capacity(slice.len());
                        for (doc_id, chunks) in slice {
                            out.push(decode_one(doc_id, chunks)?);
                        }
                        Ok::<_, CoreError>(out)
                    }));
                }
                let mut results = Vec::with_capacity(handles.len());
                for h in handles {
                    results.push(h.join().map_err(|_| {
                        CoreError::Hydration("Parallel Yjs decode thread panicked".into())
                    })??);
                }
                Ok(results)
            });
            for batch in partial? {
                for (doc_id, doc) in batch {
                    docs.insert(doc_id, doc);
                }
            }
        } else {
            for (doc_id, chunks) in &entries {
                let (id, doc) = decode_one(doc_id, chunks)?;
                docs.insert(id, doc);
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
            pending_glyph_push_meta: HashMap::new(),
            layout1_edits: None,
        };
        let font = state.hydrate_font()?;
        Ok((state, font))
    }

    /// Normalize a single serialized glyph JSON object for canonical Room Layout 2
    /// seeding: sets its stable `id` and restores `"master": {"type": "FreeFloating"}`
    /// where `babelfont::Layer` omitted the default `LayerType::FreeFloating`.
    fn normalize_seed_glyph_json(g: &mut JsonValue, gid: &str) {
        if let Some(obj) = g.as_object_mut() {
            obj.insert("id".to_string(), JsonValue::String(gid.to_string()));
            if let Some(layers_val) = obj.get_mut("layers") {
                let normalize_layer = |layer: &mut JsonValue| {
                    if let Some(lobj) = layer.as_object_mut() {
                        if !lobj.contains_key("master")
                            || matches!(lobj.get("master"), Some(JsonValue::Null))
                        {
                            lobj.insert(
                                "master".to_string(),
                                serde_json::json!({ "type": "FreeFloating" }),
                            );
                        }
                    }
                };
                match layers_val {
                    JsonValue::Array(arr) => {
                        for layer in arr.iter_mut() {
                            normalize_layer(layer);
                        }
                    }
                    JsonValue::Object(map) => {
                        for layer in map.values_mut() {
                            normalize_layer(layer);
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    /// Build a canonical Room Layout 2 sharded `yrs::Doc` set from a `babelfont::Font`
    /// for cloud seeding (`POST /room/:id/pack` + `POST /api/cloud/assets/:id/finalize`).
    ///
    /// CT-11: Serializes only font header fields via `serialize_font_header_fields`
    /// and serializes/writes each `&babelfont::Glyph` one at a time so no monolithic
    /// full-font `serde_json::Value` DOM is held in memory.
    pub fn seed_from_font(
        font: &Font,
        existing_glyph_ids: Option<&HashMap<String, String>>,
    ) -> CoreResult<(Self, Vec<(String, Vec<u8>)>)> {
        let glyph_count = font.glyphs.len();

        // 1. Assign stable glyph IDs and collect glyph order + name -> id map
        // directly from typed `babelfont::Glyph`s without JSON serialization.
        let mut glyph_ids: Vec<String> = Vec::with_capacity(glyph_count);
        let mut glyph_order: Vec<JsonValue> = Vec::with_capacity(glyph_count);
        let mut id_by_name: HashMap<String, String> = HashMap::with_capacity(glyph_count);
        for g in font.glyphs.iter() {
            let name = g.name.as_str();
            let existing_id = existing_glyph_ids
                .and_then(|m| m.get(name))
                .map(|s| s.strip_prefix("glyph:").unwrap_or(s).to_string())
                .filter(|s| !s.is_empty());
            let gid = existing_id.unwrap_or_else(crate::handles::generate_stable_id);
            if !name.is_empty() {
                id_by_name.insert(name.to_string(), gid.clone());
                glyph_order.push(JsonValue::String(name.to_string()));
            }
            glyph_ids.push(gid);
        }

        // 2. Serialize header fields only (no `glyphs`), extract features + kerning.
        let mut root_obj = serialize_font_header_fields(font)?;
        let features_val = root_obj.remove("features");
        root_obj.remove("glyphCatalog");
        root_obj.remove("codepointIndex");
        root_obj.insert("glyphOrder".to_string(), JsonValue::Array(glyph_order));
        root_obj
            .entry("variation_sequences".to_string())
            .or_insert_with(|| JsonValue::Object(JsonMap::new()));
        root_obj
            .entry("cross_axis_mappings".to_string())
            .or_insert_with(|| JsonValue::Array(Vec::new()));

        let mut kerning_entries: Vec<(String, String, String, JsonValue)> = Vec::new();
        if let Some(JsonValue::Array(masters)) = root_obj.get_mut("masters") {
            for m in masters.iter_mut() {
                let Some(mobj) = m.as_object_mut() else {
                    continue;
                };
                let master_id = mobj
                    .get("id")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_string();
                let kern_l = mobj.remove("kerning");
                for (pair, val) in ydoc_write::flatten_kerning_map(kern_l.as_ref()) {
                    kerning_entries.push((master_id.clone(), "l".to_string(), pair, val));
                }
                let kern_r = mobj.remove("kerning_rtl");
                for (pair, val) in ydoc_write::flatten_kerning_map(kern_r.as_ref()) {
                    kerning_entries.push((master_id.clone(), "r".to_string(), pair, val));
                }
            }
        }

        let layout = choose_room_layout(glyph_count, kerning_entries.len());
        let catalog_buckets = layout.catalog_buckets;
        let kerning_buckets = layout.kerning_buckets;
        let total_shards = 3 + catalog_buckets as usize + kerning_buckets as usize + glyph_count;

        let mut docs: HashMap<String, Doc> = HashMap::with_capacity(total_shards);
        let mut shards: Vec<(String, Vec<u8>)> = Vec::with_capacity(total_shards);

        // 3. Build & encode font-core doc.
        {
            let core_val = JsonValue::Object(root_obj);
            let core_doc = Doc::new();
            {
                let layout_map = core_doc.get_or_insert_map("layout");
                let font_map = core_doc.get_or_insert_map("font");
                let mut txn = core_doc.transact_mut();
                layout_map.insert(&mut txn, "version", Any::BigInt(layout.version as i64));
                layout_map.insert(
                    &mut txn,
                    "catalogBuckets",
                    Any::BigInt(layout.catalog_buckets as i64),
                );
                layout_map.insert(
                    &mut txn,
                    "kerningBuckets",
                    Any::BigInt(layout.kerning_buckets as i64),
                );
                ydoc_write::json_to_core_font_map(&mut txn, &font_map, &core_val)
                    .map_err(CoreError::Hydration)?;
            }
            shards.push(("font-core".to_string(), encode_ydoc_state(&core_doc)));
            docs.insert("font-core".to_string(), core_doc);
        }

        // 4. Stream each `&babelfont::Glyph` one at a time to populate `font-deps`,
        // `catalog:<n>`, and `glyph:<id>` without holding a full-font JSON DOM.
        let mut glyph_shards: Vec<(String, Vec<u8>)> = Vec::with_capacity(glyph_count);
        let mut glyph_name_to_shard: HashMap<String, String> = HashMap::with_capacity(glyph_count);
        {
            let catalog_docs: Vec<Doc> = (0..catalog_buckets).map(|_| Doc::new()).collect();
            let deps_doc = Doc::new();
            {
                let deps_root = deps_doc.get_or_insert_map("deps");
                let mut deps_txn = deps_doc.transact_mut();
                let edges_map: MapRef =
                    deps_root.insert(&mut deps_txn, "edges", yrs::MapPrelim::<Any>::new());
                let rev_map: MapRef = deps_root.insert(
                    &mut deps_txn,
                    "sourceRevision",
                    yrs::MapPrelim::<Any>::new(),
                );
                let catalog_maps: Vec<MapRef> = catalog_docs
                    .iter()
                    .map(|d| d.get_or_insert_map("catalog"))
                    .collect();
                let mut catalog_txns: Vec<_> =
                    catalog_docs.iter().map(|d| d.transact_mut()).collect();

                for (glyph, gid) in font.glyphs.iter().zip(glyph_ids.iter()) {
                    let mut gval = serde_json::to_value(glyph).map_err(|e| {
                        CoreError::Hydration(format!(
                            "Failed to serialize glyph {} for seed: {e}",
                            glyph.name
                        ))
                    })?;
                    Self::normalize_seed_glyph_json(&mut gval, gid);

                    let (comp_ids, dep_edges) = collect_glyph_dep_edges(&gval, gid, &id_by_name);
                    if !dep_edges.is_empty() {
                        let src_map: MapRef = edges_map.insert(
                            &mut deps_txn,
                            gid.as_str(),
                            yrs::MapPrelim::<Any>::new(),
                        );
                        for (tid, kind) in &dep_edges {
                            src_map.insert(&mut deps_txn, tid.as_str(), *kind);
                        }
                    }
                    rev_map.insert(&mut deps_txn, gid.as_str(), "0");

                    let entry = build_glyph_catalog_entry_json(&gval, gid, comp_ids);
                    let bucket = bucket_for(gid, catalog_buckets) as usize;
                    ydoc_write::set_json_map_entry(
                        &mut catalog_txns[bucket],
                        &catalog_maps[bucket],
                        gid,
                        &entry,
                    )
                    .map_err(CoreError::Hydration)?;

                    let gdoc = Doc::new();
                    {
                        let gmap = gdoc.get_or_insert_map("glyph");
                        let mut gtxn = gdoc.transact_mut();
                        ydoc_write::fill_glyph_ymap(&mut gtxn, &gmap, &gval)
                            .map_err(CoreError::Hydration)?;
                    }
                    let sid = format!("glyph:{gid}");
                    let bytes = encode_ydoc_state(&gdoc);
                    if !glyph.name.is_empty() {
                        glyph_name_to_shard.insert(glyph.name.to_string(), sid.clone());
                    }
                    glyph_shards.push((sid.clone(), bytes));
                    docs.insert(sid, gdoc);
                }
            }

            shards.push(("font-deps".to_string(), encode_ydoc_state(&deps_doc)));
            docs.insert("font-deps".to_string(), deps_doc);

            // 5. Build & encode features doc (kept in same shard order as `seed_from_font_json`).
            {
                let features_doc = Doc::new();
                if let Some(ref fval) = features_val {
                    let font_map = features_doc.get_or_insert_map("font");
                    let mut txn = features_doc.transact_mut();
                    ydoc_write::set_json_map_entry(&mut txn, &font_map, "features", fval)
                        .map_err(CoreError::Hydration)?;
                }
                drop(features_val);
                shards.push(("features".to_string(), encode_ydoc_state(&features_doc)));
                docs.insert("features".to_string(), features_doc);
            }

            for (i, cdoc) in catalog_docs.into_iter().enumerate() {
                let sid = format!("catalog:{i}");
                shards.push((sid.clone(), encode_ydoc_state(&cdoc)));
                docs.insert(sid, cdoc);
            }
        }
        drop(id_by_name);

        // 6. Build & encode kerning:<n> docs.
        {
            let kerning_docs: Vec<Doc> = (0..kerning_buckets).map(|_| Doc::new()).collect();
            {
                let kerning_maps: Vec<MapRef> = kerning_docs
                    .iter()
                    .map(|d| d.get_or_insert_map("kerning"))
                    .collect();
                let mut kerning_txns: Vec<_> =
                    kerning_docs.iter().map(|d| d.transact_mut()).collect();
                for (master_id, dir, pair, val) in kerning_entries {
                    let first_side = pair.split(':').next().unwrap_or(&pair);
                    let bucket = bucket_for(first_side, kerning_buckets) as usize;
                    let key = format!("{master_id}|{dir}|{pair}");
                    ydoc_write::set_json_map_entry(
                        &mut kerning_txns[bucket],
                        &kerning_maps[bucket],
                        &key,
                        &val,
                    )
                    .map_err(CoreError::Hydration)?;
                }
            }
            for (i, kdoc) in kerning_docs.into_iter().enumerate() {
                let sid = format!("kerning:{i}");
                shards.push((sid.clone(), encode_ydoc_state(&kdoc)));
                docs.insert(sid, kdoc);
            }
        }

        // 7. Append already-encoded `glyph:<id>` shards in canonical order.
        shards.extend(glyph_shards);

        let state = Self {
            docs,
            glyph_name_to_shard,
            room_layout: Some(layout),
            pending_base_sv: HashMap::new(),
            pending_glyph_push_meta: HashMap::new(),
            layout1_edits: None,
        };
        Ok((state, shards))
    }

    /// Build a canonical Room Layout 2 sharded `yrs::Doc` set from a Babelfont
    /// Font JSON object. Shared by both `counterpunch-py` and the browser WASM
    /// bridge so both produce identical `font-core`, `font-deps` (component +
    /// metrics-key edges), `features`, `catalog:<n>`, `kerning:<n>`, and
    /// `glyph:<id>` shards.
    pub fn seed_from_font_json(
        font_val: &mut JsonValue,
        existing_glyph_ids: Option<&HashMap<String, String>>,
    ) -> CoreResult<(Self, Vec<(String, Vec<u8>)>)> {
        let (state_opt, shards) =
            Self::seed_from_font_json_inner(font_val, existing_glyph_ids, true)?;
        Ok((state_opt.expect("retain_state=true always returns CloudRoomState"), shards))
    }

    fn seed_from_font_json_inner(
        font_val: &mut JsonValue,
        existing_glyph_ids: Option<&HashMap<String, String>>,
        retain_state: bool,
    ) -> CoreResult<(Option<Self>, Vec<(String, Vec<u8>)>)> {
        let Some(root_obj) = font_val.as_object_mut() else {
            return Err(CoreError::Hydration("Serialized font is not a JSON object".into()));
        };

        let mut raw_glyphs: Vec<JsonValue> = match root_obj.remove("glyphs") {
            Some(JsonValue::Array(arr)) => arr,
            _ => Vec::new(),
        };

        // 1. Assign stable glyph IDs and collect glyph order + name -> id map.
        let mut glyph_ids: Vec<String> = Vec::with_capacity(raw_glyphs.len());
        let mut glyph_order: Vec<JsonValue> = Vec::with_capacity(raw_glyphs.len());
        let mut id_by_name: HashMap<String, String> = HashMap::with_capacity(raw_glyphs.len());
        for g in &mut raw_glyphs {
            let name = g
                .get("name")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_string();
            let existing_id = existing_glyph_ids
                .and_then(|m| m.get(&name))
                .map(|s| s.strip_prefix("glyph:").unwrap_or(s).to_string())
                .filter(|s| !s.is_empty());
            let gid = if let Some(id) = existing_id {
                id
            } else if let Some(id) = g.get("id").and_then(JsonValue::as_str).filter(|s| !s.is_empty()) {
                id.to_string()
            } else {
                crate::handles::generate_stable_id()
            };
            if let Some(obj) = g.as_object_mut() {
                obj.insert("id".to_string(), JsonValue::String(gid.clone()));
                // babelfont::Layer omits `master` during serialization when it is
                // LayerType::FreeFloating (default); restore it before RESTING_WRITE.
                if let Some(layers_val) = obj.get_mut("layers") {
                    let normalize_layer = |layer: &mut JsonValue| {
                        if let Some(lobj) = layer.as_object_mut() {
                            if !lobj.contains_key("master")
                                || matches!(lobj.get("master"), Some(JsonValue::Null))
                            {
                                lobj.insert(
                                    "master".to_string(),
                                    serde_json::json!({ "type": "FreeFloating" }),
                                );
                            }
                        }
                    };
                    match layers_val {
                        JsonValue::Array(arr) => {
                            for layer in arr.iter_mut() {
                                normalize_layer(layer);
                            }
                        }
                        JsonValue::Object(map) => {
                            for layer in map.values_mut() {
                                normalize_layer(layer);
                            }
                        }
                        _ => {}
                    }
                }
            }
            if !name.is_empty() {
                id_by_name.insert(name.clone(), gid.clone());
                glyph_order.push(JsonValue::String(name));
            }
            glyph_ids.push(gid);
        }

        // 2. Extract features and kerning pairs, and strip bulk fields from font-core.
        let features_val = root_obj.remove("features");
        root_obj.remove("glyphCatalog");
        root_obj.remove("codepointIndex");
        root_obj.insert("glyphOrder".to_string(), JsonValue::Array(glyph_order));
        root_obj
            .entry("variation_sequences".to_string())
            .or_insert_with(|| JsonValue::Object(JsonMap::new()));
        root_obj
            .entry("cross_axis_mappings".to_string())
            .or_insert_with(|| JsonValue::Array(Vec::new()));

        let mut kerning_entries: Vec<(String, String, String, JsonValue)> = Vec::new();
        if let Some(JsonValue::Array(masters)) = root_obj.get_mut("masters") {
            for m in masters.iter_mut() {
                let Some(mobj) = m.as_object_mut() else {
                    continue;
                };
                let master_id = mobj
                    .get("id")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_string();
                let kern_l = mobj.remove("kerning");
                for (pair, val) in ydoc_write::flatten_kerning_map(kern_l.as_ref()) {
                    kerning_entries.push((master_id.clone(), "l".to_string(), pair, val));
                }
                let kern_r = mobj.remove("kerning_rtl");
                for (pair, val) in ydoc_write::flatten_kerning_map(kern_r.as_ref()) {
                    kerning_entries.push((master_id.clone(), "r".to_string(), pair, val));
                }
            }
        }

        let layout = choose_room_layout(raw_glyphs.len(), kerning_entries.len());
        let catalog_buckets = layout.catalog_buckets;
        let kerning_buckets = layout.kerning_buckets;
        let total_shards = 3 + catalog_buckets as usize + kerning_buckets as usize + raw_glyphs.len();

        let mut docs: HashMap<String, Doc> = if retain_state {
            HashMap::with_capacity(total_shards)
        } else {
            HashMap::new()
        };
        let mut shards: Vec<(String, Vec<u8>)> = Vec::with_capacity(total_shards);

        // 3. Build & encode font-core doc.
        {
            let core_doc = Doc::new();
            {
                let layout_map = core_doc.get_or_insert_map("layout");
                let font_map = core_doc.get_or_insert_map("font");
                let mut txn = core_doc.transact_mut();
                layout_map.insert(&mut txn, "version", Any::BigInt(layout.version as i64));
                layout_map.insert(
                    &mut txn,
                    "catalogBuckets",
                    Any::BigInt(layout.catalog_buckets as i64),
                );
                layout_map.insert(
                    &mut txn,
                    "kerningBuckets",
                    Any::BigInt(layout.kerning_buckets as i64),
                );
                ydoc_write::json_to_core_font_map(&mut txn, &font_map, font_val)
                    .map_err(CoreError::Hydration)?;
            }
            shards.push(("font-core".to_string(), encode_ydoc_state(&core_doc)));
            if retain_state {
                docs.insert("font-core".to_string(), core_doc);
            }
        }

        // 4. Build & encode catalog:<n> docs and font-deps doc (batched transact_mut per bucket).
        {
            let catalog_docs: Vec<Doc> = (0..catalog_buckets).map(|_| Doc::new()).collect();
            let deps_doc = Doc::new();
            {
                let deps_root = deps_doc.get_or_insert_map("deps");
                let mut deps_txn = deps_doc.transact_mut();
                let edges_map: MapRef =
                    deps_root.insert(&mut deps_txn, "edges", yrs::MapPrelim::<Any>::new());
                let rev_map: MapRef = deps_root.insert(
                    &mut deps_txn,
                    "sourceRevision",
                    yrs::MapPrelim::<Any>::new(),
                );
                let catalog_maps: Vec<MapRef> = catalog_docs
                    .iter()
                    .map(|d| d.get_or_insert_map("catalog"))
                    .collect();
                let mut catalog_txns: Vec<_> =
                    catalog_docs.iter().map(|d| d.transact_mut()).collect();

                for (g, gid) in raw_glyphs.iter().zip(glyph_ids.iter()) {
                    let (comp_ids, dep_edges) = collect_glyph_dep_edges(g, gid, &id_by_name);

                    if !dep_edges.is_empty() {
                        let src_map: MapRef = edges_map.insert(
                            &mut deps_txn,
                            gid.as_str(),
                            yrs::MapPrelim::<Any>::new(),
                        );
                        for (tid, kind) in &dep_edges {
                            src_map.insert(&mut deps_txn, tid.as_str(), *kind);
                        }
                    }
                    rev_map.insert(&mut deps_txn, gid.as_str(), "0");

                    let entry = build_glyph_catalog_entry_json(g, gid, comp_ids);
                    let bucket = bucket_for(gid, catalog_buckets) as usize;
                    ydoc_write::set_json_map_entry(
                        &mut catalog_txns[bucket],
                        &catalog_maps[bucket],
                        gid,
                        &entry,
                    )
                    .map_err(CoreError::Hydration)?;
                }
            }

            shards.push(("font-deps".to_string(), encode_ydoc_state(&deps_doc)));
            drop(deps_doc);

            // 5. Build & encode features doc (kept in same shard order as before).
            {
                let features_doc = Doc::new();
                if let Some(ref fval) = features_val {
                    let font_map = features_doc.get_or_insert_map("font");
                    let mut txn = features_doc.transact_mut();
                    ydoc_write::set_json_map_entry(&mut txn, &font_map, "features", fval)
                        .map_err(CoreError::Hydration)?;
                }
                drop(features_val);
                shards.push(("features".to_string(), encode_ydoc_state(&features_doc)));
                if retain_state {
                    docs.insert("features".to_string(), features_doc);
                }
            }

            for (i, cdoc) in catalog_docs.into_iter().enumerate() {
                let sid = format!("catalog:{i}");
                shards.push((sid.clone(), encode_ydoc_state(&cdoc)));
                if retain_state {
                    docs.insert(sid, cdoc);
                }
            }
        }
        drop(id_by_name);

        // 6. Build & encode kerning:<n> docs (batched transact_mut per bucket).
        {
            let kerning_docs: Vec<Doc> = (0..kerning_buckets).map(|_| Doc::new()).collect();
            {
                let kerning_maps: Vec<MapRef> = kerning_docs
                    .iter()
                    .map(|d| d.get_or_insert_map("kerning"))
                    .collect();
                let mut kerning_txns: Vec<_> =
                    kerning_docs.iter().map(|d| d.transact_mut()).collect();
                for (master_id, dir, pair, val) in kerning_entries {
                    let first_side = pair.split(':').next().unwrap_or(&pair);
                    let bucket = bucket_for(first_side, kerning_buckets) as usize;
                    let key = format!("{master_id}|{dir}|{pair}");
                    ydoc_write::set_json_map_entry(
                        &mut kerning_txns[bucket],
                        &kerning_maps[bucket],
                        &key,
                        &val,
                    )
                    .map_err(CoreError::Hydration)?;
                }
            }
            for (i, kdoc) in kerning_docs.into_iter().enumerate() {
                let sid = format!("kerning:{i}");
                shards.push((sid.clone(), encode_ydoc_state(&kdoc)));
                if retain_state {
                    docs.insert(sid, kdoc);
                }
            }
        }

        // 7. Build & encode glyph:<id> docs.
        // When `retain_state` is false (streaming WASM seed), encode and drop
        // each glyph's `yrs::Doc` immediately so peak memory stays O(1) docs.
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8);

        if !retain_state {
            let encode_glyph_streaming = |gid: &str, gval: &JsonValue| -> CoreResult<(String, Vec<u8>)> {
                let gdoc = Doc::new();
                {
                    let gmap = gdoc.get_or_insert_map("glyph");
                    let mut txn = gdoc.transact_mut();
                    ydoc_write::fill_glyph_ymap(&mut txn, &gmap, gval)
                        .map_err(CoreError::Hydration)?;
                }
                let bytes = encode_ydoc_state(&gdoc);
                Ok((format!("glyph:{gid}"), bytes))
            };

            if threads > 1 && raw_glyphs.len() >= 32 {
                let glyph_pairs: Vec<(String, JsonValue)> =
                    glyph_ids.into_iter().zip(raw_glyphs.into_iter()).collect();
                let chunk_size = (glyph_pairs.len() + threads - 1) / threads;
                let partial: CoreResult<Vec<Vec<(String, Vec<u8>)>>> =
                    std::thread::scope(|scope| {
                        let mut handles = Vec::new();
                        for slice in glyph_pairs.chunks(chunk_size) {
                            handles.push(scope.spawn(move || {
                                let mut out = Vec::with_capacity(slice.len());
                                for (gid, gval) in slice {
                                    out.push(encode_glyph_streaming(gid, gval)?);
                                }
                                Ok::<_, CoreError>(out)
                            }));
                        }
                        let mut results = Vec::with_capacity(handles.len());
                        for h in handles {
                            results.push(h.join().map_err(|_| {
                                CoreError::Hydration("Parallel glyph seed thread panicked".into())
                            })??);
                        }
                        Ok(results)
                    });
                for chunk in partial? {
                    shards.extend(chunk);
                }
            } else {
                for (gid, gval) in glyph_ids.into_iter().zip(raw_glyphs.into_iter()) {
                    shards.push(encode_glyph_streaming(&gid, &gval)?);
                }
            }
            return Ok((None, shards));
        }

        let glyph_pairs: Vec<(String, String, JsonValue)> = raw_glyphs
            .into_iter()
            .zip(glyph_ids.into_iter())
            .map(|(g, gid)| {
                let name = g
                    .get("name")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_string();
                (gid, name, g)
            })
            .collect();

        let encode_glyph = |gid: &str, gval: &JsonValue| -> CoreResult<(String, Doc, Vec<u8>)> {
            let gdoc = Doc::new();
            {
                let gmap = gdoc.get_or_insert_map("glyph");
                let mut txn = gdoc.transact_mut();
                ydoc_write::fill_glyph_ymap(&mut txn, &gmap, gval)
                    .map_err(CoreError::Hydration)?;
            }
            let bytes = encode_ydoc_state(&gdoc);
            Ok((format!("glyph:{gid}"), gdoc, bytes))
        };

        let built_glyphs: Vec<(String, String, Doc, Vec<u8>)> =
            if threads > 1 && glyph_pairs.len() >= 32 {
                let chunk_size = (glyph_pairs.len() + threads - 1) / threads;
                let partial: CoreResult<Vec<Vec<(String, String, Doc, Vec<u8>)>>> =
                    std::thread::scope(|scope| {
                        let mut handles = Vec::new();
                        for slice in glyph_pairs.chunks(chunk_size) {
                            handles.push(scope.spawn(move || {
                                let mut out = Vec::with_capacity(slice.len());
                                for (gid, name, gval) in slice {
                                    let (sid, gdoc, bytes) = encode_glyph(gid, gval)?;
                                    out.push((sid, name.clone(), gdoc, bytes));
                                }
                                Ok::<_, CoreError>(out)
                            }));
                        }
                        let mut results = Vec::with_capacity(handles.len());
                        for h in handles {
                            results.push(h.join().map_err(|_| {
                                CoreError::Hydration("Parallel glyph seed thread panicked".into())
                            })??);
                        }
                        Ok(results)
                    });
                partial?.into_iter().flatten().collect()
            } else {
                let mut out = Vec::with_capacity(glyph_pairs.len());
                for (gid, name, gval) in &glyph_pairs {
                    let (sid, gdoc, bytes) = encode_glyph(gid, gval)?;
                    out.push((sid, name.clone(), gdoc, bytes));
                }
                out
            };

        let mut glyph_name_to_shard: HashMap<String, String> =
            HashMap::with_capacity(built_glyphs.len());
        for (sid, name, gdoc, bytes) in built_glyphs {
            if !name.is_empty() {
                glyph_name_to_shard.insert(name, sid.clone());
            }
            shards.push((sid.clone(), bytes));
            docs.insert(sid, gdoc);
        }

        let state = Self {
            docs,
            glyph_name_to_shard,
            room_layout: Some(layout),
            pending_base_sv: HashMap::new(),
            pending_glyph_push_meta: HashMap::new(),
            layout1_edits: None,
        };
        Ok((Some(state), shards))
    }

    /// Apply remote Yjs v1 binary updates into the live `yrs::Doc` shards
    /// (CRDT merge) and re-hydrate the merged `babelfont::Font`.
    pub fn apply_remote_updates(&mut self, updates: &[(&str, &[u8])]) -> CoreResult<Font> {
        let old_layout = self.room_layout.clone();
        let pulls_core = updates
            .iter()
            .any(|(id, bytes)| *id == "font-core" && !bytes.is_empty());
        let core_is_sent = !self.pending_base_sv.contains_key("font-core");
        let layout1_ours = match &self.layout1_edits {
            Some(Layout1Edits { ours: None, .. }) => Some(self.layout1_parts()?),
            _ => None,
        };
        for &(doc_id, bytes) in updates {
            if bytes.is_empty() && doc_id.starts_with("glyph:") {
                continue;
            }
            let doc = self.docs.entry(doc_id.to_string()).or_insert_with(Doc::new);
            // Asked for, and the room has no such document.
            if bytes.is_empty() {
                continue;
            }
            let local_client_id = doc.client_id();
            let remote_ds = {
                let mut txn = doc.transact_mut();
                let update = Update::decode_v1(bytes).map_err(|e| {
                    CoreError::Hydration(format!(
                        "Failed to decode remote Yjs update for {doc_id}: {e}"
                    ))
                })?;
                txn.apply_update(update);
                txn.delete_set().clone()
            };
            // Advance any uncommitted push base snapshot for remote client
            // clocks and remote deletions so retrying `encode_push_updates`
            // and CT-15 rebase migration only report local ops.
            if let Some(base_snap) = self.pending_base_sv.get_mut(doc_id) {
                let after_sv = doc.transact().state_vector();
                for (&cid, &clock) in after_sv.iter() {
                    if cid != local_client_id {
                        base_snap.state_map.set_min(cid, clock);
                    }
                }
                base_snap.delete_set.merge(remote_ds);
            }
        }
        if let Some(core_doc) = self.docs.get("font-core") {
            self.room_layout = parse_room_layout_from_doc(&core_doc.transact());
        }
        if pulls_core && core_is_sent && self.room_layout.is_none() {
            self.layout1_edits = None;
        } else if let Some(ours) = layout1_ours {
            let now = match self.room_layout {
                None => Some(self.layout1_parts()?),
                Some(_) => None,
            };
            if let Some(edits) = self.layout1_edits.as_mut() {
                match now {
                    // Take in what other windows changed.
                    Some(now) => edits.base = merge_edits(&now, &ours, &edits.base),
                    None => edits.ours = Some(ours),
                }
            }
        }
        // CT-9 / CT-15: When room_layout rebased (e.g. kerningBase or catalogBase changed),
        // migrate any uncommitted local kerning/catalog edits from retired shards in
        // `pending_base_sv` into the new active shards using full `yrs::Snapshot`
        // (including historical `DeleteSet`), then prune retired shards.
        if let Some(new_layout) = self.room_layout.clone() {
            if old_layout.as_ref() != Some(&new_layout) {
                let retired_pending: Vec<(String, yrs::Snapshot)> = self
                    .pending_base_sv
                    .iter()
                    .filter(|(doc_id, _)| {
                        (doc_id.starts_with("kerning:")
                            && !new_layout.is_active_kerning_shard(doc_id))
                            || (doc_id.starts_with("catalog:")
                                && !new_layout.is_active_catalog_shard(doc_id))
                    })
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();

                for (old_doc_id, base_snap) in &retired_pending {
                    let is_kerning = old_doc_id.starts_with("kerning:");
                    let root_name = if is_kerning { "kerning" } else { "catalog" };
                    let migrated_entries: Vec<(String, Option<JsonValue>)> =
                        if let Some(old_doc) = self.docs.get(old_doc_id) {
                            let txn = old_doc.transact();
                            let changed_keys =
                                txn.store().keys_changed_since_snapshot(root_name, base_snap);
                            let root_map = txn.get_map(root_name);
                            changed_keys
                                .into_iter()
                                .map(|k| {
                                    let val = root_map
                                        .as_ref()
                                        .and_then(|m| m.get(&txn, k.as_str()))
                                        .map(|v| yval_to_json(&txn, v))
                                        .filter(|jv| !jv.is_null());
                                    (k, val)
                                })
                                .collect()
                        } else {
                            Vec::new()
                        };

                    for (entry_key, entry_val) in migrated_entries {
                        let new_doc_id = if is_kerning {
                            let mut parts = entry_key.splitn(3, '|');
                            let Some((_, _, pair_key)) =
                                parts.next().zip(parts.next()).zip(parts.next()).map(|((m, d), p)| (m, d, p))
                            else {
                                continue;
                            };
                            new_layout.kerning_doc_id(pair_key)
                        } else {
                            new_layout.catalog_doc_id(&entry_key)
                        };
                        let new_doc = self.docs.entry(new_doc_id.clone()).or_insert_with(Doc::new);
                        let before_snap = new_doc.transact().snapshot();
                        let had_deletes = {
                            let mut txn = new_doc.transact_mut();
                            let root_map = txn.get_or_insert_map(root_name);
                            match entry_val {
                                Some(jv) => {
                                    if is_kerning {
                                        if let Some(num) = jv.as_f64() {
                                            set_if_changed_any(
                                                &mut txn,
                                                &root_map,
                                                &entry_key,
                                                Any::Number(num),
                                            );
                                        }
                                    } else {
                                        set_if_changed_ytype(&mut txn, &root_map, &entry_key, &jv);
                                    }
                                }
                                None => {
                                    if root_map.get(&txn, entry_key.as_str()).is_some() {
                                        root_map.remove(&mut txn, entry_key.as_str());
                                    }
                                }
                            }
                            !txn.delete_set().is_empty()
                        };
                        if had_deletes || new_doc.transact().state_vector() != before_snap.state_map {
                            self.pending_base_sv.entry(new_doc_id).or_insert(before_snap);
                        }
                    }

                    self.pending_base_sv.remove(old_doc_id);
                }
            }

            // CT-8 / CT-9: Prune retired Layout 2 `kerning:*` and `catalog:*` shards
            // from both `pending_base_sv` and `docs` before `hydrate_font()`.
            self.pending_base_sv.retain(|doc_id, _| {
                if doc_id.starts_with("kerning:") {
                    return new_layout.is_active_kerning_shard(doc_id);
                }
                if doc_id.starts_with("catalog:") {
                    return new_layout.is_active_catalog_shard(doc_id);
                }
                true
            });
            self.docs.retain(|doc_id, _| {
                if doc_id.starts_with("kerning:") {
                    return new_layout.is_active_kerning_shard(doc_id);
                }
                if doc_id.starts_with("catalog:") {
                    return new_layout.is_active_catalog_shard(doc_id);
                }
                true
            });
        }
        self.move_layout1_edits()?;
        self.hydrate_font()
    }

    fn layout1_parts(&self) -> CoreResult<JsonValue> {
        let mut header = self.stored_header()?;
        let txn = self.docs["font-core"].transact();
        let catalog = txn
            .get_map("font")
            .and_then(|font| font.get(&txn, "glyphCatalog"))
            .map(|catalog| yval_to_json(&txn, catalog));
        Ok(serde_json::json!({
            "features": header.remove("features"),
            "masters": header.remove("masters"),
            "glyphCatalog": catalog,
        }))
    }

    /// CT-40: Write unsent Layout 1 edits into the shards the room moved to,
    /// once all of them are here. Where another window changed the same value
    /// there since, that one stays, as in the browser’s `carryOverLayout1Edits`.
    fn move_layout1_edits(&mut self) -> CoreResult<()> {
        let Some(layout) = self.room_layout.clone() else {
            return Ok(());
        };
        let loaded = |id: &String| self.docs.contains_key(id);
        if !layout.all_asset_shard_ids().iter().all(loaded) {
            return Ok(());
        }
        let Some(Layout1Edits {
            base,
            ours: Some(ours),
        }) = self.layout1_edits.take()
        else {
            return Ok(());
        };
        let theirs = self.stored_header()?.remove("features").unwrap_or_default();
        let features = match theirs {
            JsonValue::Null => ours["features"].clone(),
            _ => merge_edits(&theirs, &base["features"], &ours["features"]),
        };
        if features != theirs {
            self.write_layout2_features(&features)?;
        }
        self.write_layout2_kerning(&layout, &base, &ours, true)?;
        let base = &base["glyphCatalog"];
        for (gid, entry) in ours["glyphCatalog"].as_object().into_iter().flatten() {
            if base.get(gid) == Some(entry) {
                continue;
            }
            self.mutate_shard_tracked(layout.catalog_doc_id(gid), true, |txn| {
                let catalog = txn.get_or_insert_map("catalog");
                let stored = catalog.get(txn, gid).map(|entry| yval_to_json(txn, entry));
                let stored = stored.unwrap_or_default();
                match merge_edits(&stored, &base[gid.as_str()], entry) {
                    JsonValue::Object(next) => {
                        write_catalog_entry(txn, &catalog, gid, &stored, next)
                    }
                    _ => Ok(()),
                }
            })?;
        }
        Ok(())
    }

    fn write_layout2_features(&mut self, features: &JsonValue) -> CoreResult<bool> {
        self.mutate_shard_tracked("features".to_string(), true, |txn| {
            let root = txn.get_or_insert_map("font");
            let map = get_or_insert_child_map(txn, &root, "features");
            sync_features_into_ymap(txn, &map, features);
            Ok(())
        })
    }

    /// Write the pairs that differ between two font headers; with
    /// `only_unchanged`, only where the room still holds the value in `base`.
    fn write_layout2_kerning(
        &mut self,
        layout: &RoomLayout,
        base: &JsonValue,
        ours: &JsonValue,
        only_unchanged: bool,
    ) -> CoreResult<()> {
        let held = kerning_by_key(base);
        let desired = kerning_by_key(ours);
        let mut edits: HashMap<String, Vec<(&String, Option<i64>)>> = HashMap::new();
        for key in held.keys().filter(|key| !desired.contains_key(*key)) {
            edits
                .entry(kerning_doc_id(layout, key))
                .or_default()
                .push((key, None));
        }
        for (key, value) in desired.iter().filter(|(key, v)| held.get(*key) != Some(v)) {
            edits
                .entry(kerning_doc_id(layout, key))
                .or_default()
                .push((key, Some(*value)));
        }
        for (kdoc_id, edits) in edits {
            self.mutate_shard_tracked(kdoc_id, true, |txn| {
                let kmap = txn.get_or_insert_map("kerning");
                for (key, value) in edits {
                    let stored = kmap.get(txn, key).map(|v| yval_to_json(txn, v));
                    let stored = stored.as_ref().and_then(kerning_value);
                    if only_unchanged && stored.as_ref() != held.get(key) {
                        continue;
                    }
                    match value {
                        Some(v) => set_if_changed_any(txn, &kmap, key, Any::Number(v as f64)),
                        None => {
                            kmap.remove(txn, key);
                        }
                    }
                }
                Ok(())
            })?;
        }
        Ok(())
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
        self.pending_glyph_push_meta.clear();
    }

    /// CT-159: Clear uncommitted push state for a single shard right after the
    /// server confirms it so retries after a mid-push failure never re-export
    /// already-accepted shards.
    pub fn commit_push_shard(&mut self, shard_id: &str) {
        self.pending_base_sv.remove(shard_id);
        self.pending_glyph_push_meta.remove(shard_id);
    }

    /// Re-hydrate a `babelfont::Font` from the current live `yrs::Doc` shards.
    pub fn hydrate_font(&mut self) -> CoreResult<Font> {
        self.glyph_name_to_shard.clear();
        let mut font_obj = self.stored_header()?;
        let core_doc = &self.docs["font-core"];

        // Collect tombstoned glyph shard IDs (`{ deleted: true }` or null) from
        // Layout 1 `font-core.glyphCatalog` (only when `room_layout` is absent, CT-31)
        // and Layout 2 active `catalog:*` shards so deleted glyphs are never resurrected.
        let mut tombstoned_shards: HashSet<String> = HashSet::new();
        if self.room_layout.is_none() {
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
            if let Some(layout) = self.room_layout.as_ref() {
                if !layout.is_active_catalog_shard(doc_id) {
                    continue;
                }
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

        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8);
        let docs_ref = &self.docs;
        let reconstructed: Vec<(String, String, JsonValue)> =
            if threads > 1 && shard_ids.len() >= 32 {
                let chunk_size = (shard_ids.len() + threads - 1) / threads;
                let partial: CoreResult<Vec<Vec<(String, String, JsonValue)>>> =
                    std::thread::scope(|scope| {
                        let mut handles = Vec::new();
                        for slice in shard_ids.chunks(chunk_size) {
                            handles.push(scope.spawn(move || {
                                let mut out = Vec::with_capacity(slice.len());
                                for doc_id in slice {
                                    let doc = &docs_ref[doc_id];
                                    let txn = doc.transact();
                                    let Some(root) = txn.get_map("glyph") else {
                                        continue;
                                    };
                                    let glyph_json = reconstruct_glyph_json(&txn, &root)?;
                                    if let Some(name) =
                                        glyph_json.get("name").and_then(|v| v.as_str())
                                    {
                                        out.push((doc_id.clone(), name.to_string(), glyph_json));
                                    }
                                }
                                Ok::<_, CoreError>(out)
                            }));
                        }
                        let mut results = Vec::with_capacity(handles.len());
                        for h in handles {
                            results.push(h.join().map_err(|_| {
                                CoreError::Hydration(
                                    "Parallel glyph hydrate thread panicked".into(),
                                )
                            })??);
                        }
                        Ok(results)
                    });
                partial?.into_iter().flatten().collect()
            } else {
                let mut out = Vec::with_capacity(shard_ids.len());
                for doc_id in &shard_ids {
                    let doc = &docs_ref[doc_id];
                    let txn = doc.transact();
                    let Some(root) = txn.get_map("glyph") else {
                        continue;
                    };
                    let glyph_json = reconstruct_glyph_json(&txn, &root)?;
                    if let Some(name) = glyph_json.get("name").and_then(|v| v.as_str()) {
                        out.push((doc_id.clone(), name.to_string(), glyph_json));
                    }
                }
                out
            };

        for (doc_id, name_str, glyph_json) in reconstructed {
            self.glyph_name_to_shard
                .insert(name_str.clone(), doc_id);
            if !glyphs_by_name.contains_key(&name_str) {
                extra_glyph_order.push(name_str.clone());
            }
            glyphs_by_name.insert(name_str, glyph_json);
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
        font_from_stored(font_obj)
    }

    /// The font without its glyphs, as Babelfont JSON holding exactly the
    /// values the room stores: no defaults and no rounding.
    fn stored_header(&self) -> CoreResult<JsonMap<String, JsonValue>> {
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

        // Room Layout 2: overlay active `kerning:<n>` shards into `masters[i].kerning` / `kerning_rtl`
        let mut layout2_kern: HashMap<String, JsonMap<String, JsonValue>> = HashMap::new();
        let mut layout2_kern_rtl: HashMap<String, JsonMap<String, JsonValue>> = HashMap::new();
        let mut kerning_doc_ids: Vec<&String> = self
            .docs
            .keys()
            .filter(|doc_id| {
                doc_id.starts_with("kerning:")
                    && self
                        .room_layout
                        .as_ref()
                        .map_or(true, |layout| layout.is_active_kerning_shard(doc_id))
            })
            .collect();
        kerning_doc_ids.sort();
        for doc_id in kerning_doc_ids {
            let Some(doc) = self.docs.get(doc_id) else {
                continue;
            };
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
        if self.room_layout.is_some() {
            if let Some(JsonValue::Array(masters)) = font_obj.get_mut("masters") {
                for m in masters.iter_mut() {
                    if let Some(mobj) = m.as_object_mut() {
                        let mid = mobj
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        for (key, by_station) in [
                            ("kerning", &mut layout2_kern),
                            ("kerning_rtl", &mut layout2_kern_rtl),
                        ] {
                            match by_station.remove(&mid) {
                                Some(pairs) => mobj.insert(key.to_string(), pairs.into()),
                                None => mobj.remove(key),
                            };
                        }
                    }
                }
            }
        }

        Ok(font_obj)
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
        if self.room_layout.is_none()
            && self.layout1_edits.is_none()
            && (touched_core || !dirty_glyphs.is_empty())
        {
            let base = self.layout1_parts()?;
            self.layout1_edits = Some(Layout1Edits { base, ours: None });
        }
        let mut catalog_glyphs: Vec<(String, String)> = Vec::new(); // (glyph_id, glyph_name) for added + dirty glyphs
        let mut removed_shard_ids: Vec<String> = Vec::new();

        // 1. Handle removed glyphs: tombstone in catalog & prune `glyph:<gid>` from `self.docs`
        for name in removed_glyphs {
            if let Some(shard_id) = self.glyph_name_to_shard.remove(name) {
                self.docs.remove(&shard_id);
                self.pending_base_sv.remove(&shard_id);
                self.pending_glyph_push_meta.remove(&shard_id);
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

            let glyph_gid = shard_id.strip_prefix("glyph:").map(str::to_string);
            let mut sync_report = GlyphSyncReport::default();
            let mutated = self.mutate_shard_tracked(shard_id.clone(), true, |txn| {
                let glyph_map = txn.get_or_insert_map("glyph");
                if is_new {
                    if let Some(gid) = glyph_gid.as_deref() {
                        glyph_map.insert(txn, "id", Any::String(gid.into()));
                    }
                }
                sync_report = sync_glyph_json_into_ymap_tracked(txn, &glyph_map, &glyph_json)?;
                if is_new {
                    sync_report.root_changed = true;
                }
                Ok(())
            })?;
            if mutated {
                let entry = self
                    .pending_glyph_push_meta
                    .entry(shard_id)
                    .or_insert_with(|| GlyphShardPushMeta {
                        glyph_name: glyph_name.clone(),
                        changed_layer_ids: Vec::new(),
                        root_changed: false,
                    });
                entry.glyph_name = glyph_name;
                entry.root_changed |= sync_report.root_changed;
                for lid in sync_report.changed_layer_ids {
                    if !entry.changed_layer_ids.contains(&lid) {
                        entry.changed_layer_ids.push(lid);
                    }
                }
            }
        }

        let id_by_name: HashMap<String, String> = if catalog_glyphs.is_empty() {
            HashMap::new()
        } else {
            self.glyph_ids_by_name()
        };
        self.sync_font_deps(font, &catalog_glyphs, &removed_shard_ids, &id_by_name)?;

        // CT-26: Reconcile catalog metadata for added & modified glyphs (even when `touched_core` is false).
        if let Some(layout) = self.room_layout.clone() {
            for (gid, gname) in &catalog_glyphs {
                let Some(glyph) = font.glyphs.get(gname.as_str()) else {
                    continue;
                };
                let cdoc_id = layout.catalog_doc_id(gid);
                self.mutate_shard_tracked(cdoc_id, true, |txn| {
                    let cmap = txn.get_or_insert_map("catalog");
                    sync_catalog_entry_into_ymap(txn, &cmap, gid, glyph, &id_by_name)
                })?;
            }
            for gid in &removed_shard_ids {
                let cdoc_id = layout.catalog_doc_id(gid);
                self.mutate_shard_tracked(cdoc_id, true, |txn| {
                    let cmap = txn.get_or_insert_map("catalog");
                    tombstone_catalog_entry(txn, &cmap, gid)
                })?;
            }
        } else if !touched_core && !catalog_glyphs.is_empty() {
            self.mutate_shard_tracked("font-core".to_string(), false, |txn| {
                if let Some(font_map) = txn.get_map("font") {
                    if let Some(Value::YMap(cat_map)) = font_map.get(txn, "glyphCatalog") {
                        for (gid, gname) in &catalog_glyphs {
                            if let Some(glyph) = font.glyphs.get(gname.as_str()) {
                                sync_catalog_entry_into_ymap(
                                    txn,
                                    &cat_map,
                                    gid,
                                    glyph,
                                    &id_by_name,
                                )?;
                            }
                        }
                    }
                }
                Ok(())
            })?;
        }

        // 3. Write font-core (and Room Layout 2 `features`, `kerning:*` shards)
        if touched_core {
            // CT-7: serialize only header fields — never `serde_json::to_value(font)` over all glyphs!
            let ours = JsonValue::Object(serialize_font_header_fields(font)?);
            // CT-38: Like the glyphs, write only what this session edited.
            let stored = self.stored_header()?;
            let base = JsonValue::Object(serialize_font_header_fields(&font_from_stored(
                stored.clone(),
            )?)?);
            let stored = JsonValue::Object(stored);
            let header = merge_edits(&ours, &base, &stored);
            let header_obj = header.as_object().expect("a merged header is an object");
            let glyph_order: Vec<&str> = font.glyphs.iter().map(|g| g.name.as_str()).collect();

            // Room Layout 2: sync `features` and `kerning:<n>` shards
            if let Some(layout) = self.room_layout.clone() {
                // CT-4: Room Layout 2 `features` shard
                let feat_val = header_obj
                    .get("features")
                    .filter(|v| Some(*v) != stored.get("features"));
                if let Some(feat_val) = feat_val {
                    self.write_layout2_features(feat_val)?;
                }

                // Room Layout 2: sync `kerning:<n>` shards
                self.write_layout2_kerning(&layout, &base, &ours, false)?;
            }

            // Sync `font-core` (in Layout 2, `sync_core_font_into_ymap` strips
            // `kerning` and `kerning_rtl` from `masters`).
            let is_layout2 = self.room_layout.is_some();
            self.mutate_shard_tracked("font-core".to_string(), true, |txn| {
                let font_map = txn.get_or_insert_map("font");
                sync_core_font_into_ymap(
                    txn,
                    &font_map,
                    header_obj,
                    &stored,
                    &glyph_order,
                    is_layout2,
                    font,
                    &catalog_glyphs,
                    &id_by_name,
                    &removed_shard_ids,
                    removed_glyphs,
                )
            })?;
        }

        Ok(())
    }

    /// Let renamed glyphs keep their documents. Handles swaps.
    pub fn rename_glyph_shards(&mut self, renames: &[(smol_str::SmolStr, smol_str::SmolStr)]) {
        let moved: Vec<_> = renames
            .iter()
            .filter_map(|(old, new)| {
                let shard = self.glyph_name_to_shard.remove(old.as_str())?;
                Some((old, new, shard))
            })
            .collect();
        for (old, new, shard) in moved {
            // The name of a glyph deleted here and not pushed yet still stands
            // for that glyph’s document, which the renamed glyph then takes over.
            let taken = self.glyph_name_to_shard.contains_key(new.as_str());
            let name = if taken { old } else { new };
            self.glyph_name_to_shard.insert(name.to_string(), shard);
        }
    }

    fn glyph_ids_by_name(&self) -> HashMap<String, String> {
        self.glyph_name_to_shard
            .iter()
            .filter_map(|(name, shard)| {
                Some((name.clone(), shard.strip_prefix("glyph:")?.to_string()))
            })
            .collect()
    }

    /// CT-39: Keep the `font-deps` rows of the staged glyphs as
    /// `syncFontDepsFromFontJson` does in the browser. Does nothing while the
    /// document is not loaded: a second `edges` map would replace the room’s.
    fn sync_font_deps(
        &mut self,
        font: &Font,
        staged: &[(String, String)],
        removed_ids: &[String],
        id_by_name: &HashMap<String, String>,
    ) -> CoreResult<()> {
        if staged.is_empty() && removed_ids.is_empty() {
            return Ok(());
        }
        let Some(deps_doc) = self.docs.get("font-deps") else {
            return Ok(());
        };
        let is_empty = {
            let txn = deps_doc.transact();
            txn.get_map("deps").map_or(true, |deps| deps.len(&txn) == 0)
        };
        let all;
        let (sources, id_by_name) = if is_empty && self.holds_every_live_glyph() {
            all = self.glyph_ids_by_name();
            (all.iter().map(|(name, id)| (id, name)).collect(), &all)
        } else {
            (
                staged
                    .iter()
                    .map(|(id, name)| (id, name))
                    .collect::<Vec<_>>(),
                id_by_name,
            )
        };
        let rows: Vec<(&String, Vec<(String, &'static str)>, String)> = sources
            .into_iter()
            .filter_map(|(id, name)| {
                let glyph = font.glyphs.get(name.as_str())?;
                let (_, edges) = collect_typed_glyph_dep_edges(glyph, id, id_by_name);
                Some((id, edges, self.glyph_revision(id)))
            })
            .collect();
        self.mutate_shard_tracked("font-deps".to_string(), false, |txn| {
            let deps = txn.get_or_insert_map("deps");
            let edges_map = get_or_insert_child_map(txn, &deps, "edges");
            let revisions = get_or_insert_child_map(txn, &deps, "sourceRevision");
            for (id, edges, revision) in &rows {
                let stored = edges_map.get(txn, id).map(|row| yval_to_json(txn, row));
                let next: JsonMap<String, JsonValue> = edges
                    .iter()
                    .map(|(to, kind)| (to.clone(), (*kind).into()))
                    .collect();
                if stored.unwrap_or_else(|| serde_json::json!({})) != JsonValue::Object(next) {
                    if edges.is_empty() {
                        edges_map.remove(txn, id);
                    } else {
                        let row = get_or_insert_child_map(txn, &edges_map, id);
                        retain_ymap_keys(txn, &row, |to| edges.iter().any(|(id, _)| id == to));
                        for (to, kind) in edges {
                            set_if_changed_any(txn, &row, to, Any::String((*kind).into()));
                        }
                    }
                } else if revisions.get(txn, id).is_some() {
                    continue;
                }
                set_if_changed_any(txn, &revisions, id, Any::String(revision.as_str().into()));
            }
            for id in removed_ids {
                for map in [&edges_map, &revisions] {
                    if map.get(txn, id).is_some() {
                        map.remove(txn, id);
                    }
                }
            }
            Ok(())
        })?;
        Ok(())
    }

    fn holds_every_live_glyph(&self) -> bool {
        self.docs.iter().all(|(doc_id, doc)| {
            let txn = doc.transact();
            let catalog = if doc_id.starts_with("catalog:") {
                txn.get_map("catalog")
            } else if doc_id == "font-core" && self.room_layout.is_none() {
                match txn
                    .get_map("font")
                    .and_then(|font| font.get(&txn, "glyphCatalog"))
                {
                    Some(Value::YMap(catalog)) => Some(catalog),
                    _ => None,
                }
            } else {
                None
            };
            catalog.map_or(true, |catalog| {
                catalog.iter(&txn).all(|(id, entry)| {
                    !is_catalog_entry_live(&txn, entry)
                        || self.docs.contains_key(&format!("glyph:{id}"))
                })
            })
        })
    }

    /// The revision a browser stamped on a glyph document, or `"0"`.
    fn glyph_revision(&self, glyph_id: &str) -> String {
        self.docs
            .get(&format!("glyph:{glyph_id}"))
            .and_then(|doc| {
                let txn = doc.transact();
                ymap_string_field(&txn, &txn.get_map("sync")?, "revision")
            })
            .unwrap_or_else(|| "0".to_string())
    }

    /// CW-240: Snapshot `doc_id` before running `f` inside a mutable transaction
    /// and record `before_snap` in `pending_base_sv` whenever the transaction
    /// produced new blocks or deletions. Returns `true` if the shard mutated.
    fn mutate_shard_tracked<F>(
        &mut self,
        doc_id: String,
        create_if_missing: bool,
        f: F,
    ) -> CoreResult<bool>
    where
        F: FnOnce(&mut TransactionMut<'_>) -> CoreResult<()>,
    {
        let doc = if create_if_missing {
            self.docs.entry(doc_id.clone()).or_insert_with(Doc::new)
        } else {
            let Some(doc) = self.docs.get_mut(&doc_id) else {
                return Ok(false);
            };
            doc
        };
        let before_snap = doc.transact().snapshot();
        let had_deletes = {
            let mut txn = doc.transact_mut();
            f(&mut txn)?;
            !txn.delete_set().is_empty()
        };
        let mutated = had_deletes || doc.transact().state_vector() != before_snap.state_map;
        if mutated {
            self.pending_base_sv.entry(doc_id).or_insert(before_snap);
        }
        Ok(mutated)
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
        let updates =
            self.encode_push_updates_with_meta(font, dirty_glyphs, removed_glyphs, core_dirty)?;
        Ok(updates
            .into_iter()
            .map(|u| (u.shard_id, u.update_bytes))
            .collect())
    }

    /// CT-6: Like `encode_push_updates`, but also returns per-glyph-shard
    /// layer/root mutation metadata so cloud push envelopes can advertise exact
    /// layer-scoped changes instead of `allGlyphsChanged: true`.
    pub fn encode_push_updates_with_meta(
        &mut self,
        font: &Font,
        dirty_glyphs: &[String],
        removed_glyphs: &[String],
        core_dirty: bool,
    ) -> CoreResult<Vec<CloudPushShardUpdate>> {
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
        let mut out: Vec<CloudPushShardUpdate> = Vec::with_capacity(pending_keys.len());
        for shard_id in pending_keys {
            let Some(base_snap) = self.pending_base_sv.get(&shard_id) else {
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
            let diff = txn.encode_diff_v1(&base_snap.state_map);
            if !diff.is_empty() {
                let glyph_meta = self.pending_glyph_push_meta.get(&shard_id).cloned();
                out.push(CloudPushShardUpdate {
                    shard_id,
                    update_bytes: diff,
                    glyph_meta,
                });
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
    crate::yjs_utils::encode_state_as_update_v1_presized(&txn, &yrs::StateVector::default())
}

pub const CATALOG_GLYPHS_PER_BUCKET: usize = 2000;
pub const KERNING_PAIRS_PER_BUCKET: usize = 20000;
pub const MAX_LAYOUT_BUCKETS: u32 = 1024;

/// Choose canonical Room Layout 2 bucket counts for a font.
pub fn choose_room_layout(glyph_count: usize, kerning_pairs: usize) -> RoomLayout {
    let catalog_buckets = ((glyph_count + CATALOG_GLYPHS_PER_BUCKET - 1)
        / CATALOG_GLYPHS_PER_BUCKET)
        .clamp(1, MAX_LAYOUT_BUCKETS as usize) as u32;
    let kerning_buckets = ((kerning_pairs + KERNING_PAIRS_PER_BUCKET - 1)
        / KERNING_PAIRS_PER_BUCKET)
        .clamp(1, MAX_LAYOUT_BUCKETS as usize) as u32;
    RoomLayout {
        version: 2,
        catalog_buckets,
        kerning_buckets,
        catalog_base: 0,
        kerning_base: 0,
    }
}

fn push_record_metric_keys<'a>(record: &'a JsonValue, out: &mut Vec<&'a str>) {
    for key in ["leftMetricsKey", "rightMetricsKey", "widthMetricsKey"] {
        if let Some(s) = record.get(key).and_then(JsonValue::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                out.push(trimmed);
            }
        }
    }
    if let Some(fs) = record.get("format_specific").and_then(JsonValue::as_object) {
        for key in [
            "metric_left",
            "metric_right",
            "metric_width",
            "com.schriftgestalt.Glyphs.metricLeft",
            "com.schriftgestalt.Glyphs.metricRight",
        ] {
            if let Some(s) = fs.get(key).and_then(JsonValue::as_str) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    out.push(trimmed);
                }
            }
        }
    }
}

/// Collect both `component` and `metrics-key` dependency edges for one glyph,
/// matching `buildFontDepsForGlyphWithIndex` in `cloud-font-deps.ts`.
pub fn collect_glyph_dep_edges(
    glyph: &JsonValue,
    source_id: &str,
    id_by_name: &HashMap<String, String>,
) -> (Vec<String>, Vec<(String, &'static str)>) {
    let mut comp_ids: Vec<String> = Vec::new();
    let mut seen_comp: HashSet<String> = HashSet::new();
    let mut edges: HashMap<String, &'static str> = HashMap::new();

    if let Some(layers) = glyph.get("layers").and_then(JsonValue::as_array) {
        for layer in layers {
            if let Some(shapes) = layer.get("shapes").and_then(JsonValue::as_array) {
                for shape in shapes {
                    let reference = shape
                        .get("reference")
                        .and_then(JsonValue::as_str)
                        .or_else(|| {
                            shape
                                .get("Component")
                                .and_then(|c| c.get("reference"))
                                .and_then(JsonValue::as_str)
                        })
                        .or_else(|| {
                            shape
                                .get("data")
                                .and_then(|d| d.get("reference"))
                                .and_then(JsonValue::as_str)
                        });
                    if let Some(ref_name) = reference {
                        if let Some(target_id) = id_by_name.get(ref_name) {
                            if target_id != source_id && seen_comp.insert(target_id.clone()) {
                                comp_ids.push(target_id.clone());
                                edges.insert(target_id.clone(), "component");
                            }
                        }
                    }
                }
            }
        }
    }

    let mut raw_keys: Vec<&str> = Vec::new();
    push_record_metric_keys(glyph, &mut raw_keys);
    if let Some(layers) = glyph.get("layers").and_then(JsonValue::as_array) {
        for layer in layers {
            push_record_metric_keys(layer, &mut raw_keys);
        }
    }
    for raw in raw_keys {
        if let Some(crate::metrics::ParsedMetricsKey::GlyphRef {
            glyph_name: Some(ref_name),
            ..
        }) = crate::metrics::parse_metrics_key_with_glyphs(raw, |name| id_by_name.contains_key(name))
        {
            if let Some(target_id) = id_by_name.get(&ref_name) {
                if target_id != source_id {
                    edges
                        .entry(target_id.clone())
                        .and_modify(|k| {
                            if *k != "metrics-key" {
                                *k = "both";
                            }
                        })
                        .or_insert("metrics-key");
                }
            }
        }
    }

    let mut sorted_edges: Vec<(String, &'static str)> = edges.into_iter().collect();
    sorted_edges.sort_by(|a, b| a.0.cmp(&b.0));
    (comp_ids, sorted_edges)
}

/// Build a canonical Room Layout 2 glyph catalog entry JSON object.
pub fn build_glyph_catalog_entry_json(
    glyph: &JsonValue,
    glyph_id: &str,
    comp_ids: Vec<String>,
) -> JsonValue {
    let name = glyph.get("name").and_then(JsonValue::as_str).unwrap_or("");
    let codepoints: Vec<JsonValue> = glyph
        .get("codepoints")
        .and_then(JsonValue::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_u64().map(|n| JsonValue::Number(n.into())))
                .collect()
        })
        .unwrap_or_default();
    let exported = glyph
        .get("exported")
        .and_then(JsonValue::as_bool)
        .unwrap_or(true);
    let production_name = glyph
        .get("production_name")
        .or_else(|| glyph.get("productionName"))
        .and_then(JsonValue::as_str);

    let mut entry = JsonMap::new();
    entry.insert("glyphId".to_string(), JsonValue::String(glyph_id.to_string()));
    entry.insert("name".to_string(), JsonValue::String(name.to_string()));
    entry.insert("codepoints".to_string(), JsonValue::Array(codepoints));
    if let Some(pn) = production_name {
        entry.insert("productionName".to_string(), JsonValue::String(pn.to_string()));
    }
    entry.insert(
        "latestGlyphRevision".to_string(),
        JsonValue::String("0".to_string()),
    );
    entry.insert("exported".to_string(), JsonValue::Bool(exported));
    entry.insert("deleted".to_string(), JsonValue::Bool(false));
    entry.insert("generation".to_string(), JsonValue::Number(0.into()));
    if !comp_ids.is_empty() {
        entry.insert(
            "componentIds".to_string(),
            JsonValue::Array(comp_ids.into_iter().map(JsonValue::String).collect()),
        );
    }
    JsonValue::Object(entry)
}

/// Collect both `component` and `metrics-key` dependency edges directly from a
/// typed `babelfont::Glyph`, matching `collect_glyph_dep_edges` with zero JSON DOM.
pub fn collect_typed_glyph_dep_edges(
    glyph: &babelfont::Glyph,
    source_id: &str,
    id_by_name: &HashMap<String, String>,
) -> (Vec<String>, Vec<(String, &'static str)>) {
    let mut comp_ids: Vec<String> = Vec::new();
    let mut seen_comp: HashSet<String> = HashSet::new();
    let mut edges: HashMap<String, &'static str> = HashMap::new();

    for layer in &glyph.layers {
        for shape in &layer.shapes {
            if let babelfont::Shape::Component(comp) = shape {
                let ref_name = comp.reference.as_str();
                if let Some(target_id) = id_by_name.get(ref_name) {
                    if target_id != source_id && seen_comp.insert(target_id.clone()) {
                        comp_ids.push(target_id.clone());
                        edges.insert(target_id.clone(), "component");
                    }
                }
            }
        }
    }

    const FS_METRIC_KEYS: &[&str] = &[
        "metric_left",
        "metric_right",
        "metric_width",
        "com.schriftgestalt.Glyphs.metricLeft",
        "com.schriftgestalt.Glyphs.metricRight",
    ];
    let mut raw_keys: Vec<&str> = Vec::new();
    for key in FS_METRIC_KEYS {
        if let Some(s) = glyph.format_specific.get(*key).and_then(JsonValue::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                raw_keys.push(trimmed);
            }
        }
    }
    for layer in &glyph.layers {
        for key in FS_METRIC_KEYS {
            if let Some(s) = layer.format_specific.get(*key).and_then(JsonValue::as_str) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    raw_keys.push(trimmed);
                }
            }
        }
    }
    for raw in raw_keys {
        if let Some(crate::metrics::ParsedMetricsKey::GlyphRef {
            glyph_name: Some(ref_name),
            ..
        }) = crate::metrics::parse_metrics_key_with_glyphs(raw, |name| id_by_name.contains_key(name))
        {
            if let Some(target_id) = id_by_name.get(&ref_name) {
                if target_id != source_id {
                    edges
                        .entry(target_id.clone())
                        .and_modify(|k| {
                            if *k != "metrics-key" {
                                *k = "both";
                            }
                        })
                        .or_insert("metrics-key");
                }
            }
        }
    }

    let mut sorted_edges: Vec<(String, &'static str)> = edges.into_iter().collect();
    sorted_edges.sort_by(|a, b| a.0.cmp(&b.0));
    (comp_ids, sorted_edges)
}

/// Build a canonical Room Layout 2 glyph catalog entry JSON object directly
/// from a typed `babelfont::Glyph`.
pub fn build_typed_glyph_catalog_entry_json(
    glyph: &babelfont::Glyph,
    glyph_id: &str,
    comp_ids: Vec<String>,
) -> JsonValue {
    let mut entry = JsonMap::new();
    entry.insert("glyphId".to_string(), JsonValue::String(glyph_id.to_string()));
    entry.insert(
        "name".to_string(),
        JsonValue::String(glyph.name.to_string()),
    );
    entry.insert(
        "codepoints".to_string(),
        JsonValue::Array(
            glyph
                .codepoints
                .iter()
                .map(|&cp| JsonValue::Number((cp as u64).into()))
                .collect(),
        ),
    );
    if let Some(ref pn) = glyph.production_name {
        entry.insert(
            "productionName".to_string(),
            JsonValue::String(pn.to_string()),
        );
    }
    entry.insert(
        "latestGlyphRevision".to_string(),
        JsonValue::String("0".to_string()),
    );
    entry.insert("exported".to_string(), JsonValue::Bool(glyph.exported));
    entry.insert("deleted".to_string(), JsonValue::Bool(false));
    entry.insert("generation".to_string(), JsonValue::Number(0.into()));
    if !comp_ids.is_empty() {
        entry.insert(
            "componentIds".to_string(),
            JsonValue::Array(comp_ids.into_iter().map(JsonValue::String).collect()),
        );
    }
    JsonValue::Object(entry)
}

/// Result of decoding a single `glyph:<id>` cloud shard directly into Babelfont
/// JSON + dormant metadata, without allocating a persistent JS `Y.Doc`.
pub struct HydratedCloudGlyphShard {
    pub glyph_id: String,
    pub stored_name: Option<String>,
    pub sync_revision: Option<String>,
    pub is_empty: bool,
    pub glyph_json: Option<JsonValue>,
}

/// Result of decoding a single `glyph:<id>` cloud shard directly into a typed
/// `GlyphSlot` + dormant metadata, bypassing intermediate full-glyph JSON DOM.
pub struct HydratedCloudGlyphShardTyped {
    pub glyph_id: String,
    pub stored_name: Option<String>,
    pub sync_revision: Option<String>,
    pub is_empty: bool,
    pub glyph_slot: Option<crate::doc_store::GlyphSlot>,
}

/// Streaming Room Layout 2 seed encoder: encodes `font-core`, `font-deps`,
/// `features`, `catalog:<n>`, `kerning:<n>`, and `glyph:<id>` shards directly
/// from Babelfont Font JSON, dropping each `yrs::Doc` immediately after
/// encoding instead of retaining a `CloudRoomState`.
pub fn encode_seed_shards_from_font_json(
    font_val: &mut JsonValue,
    existing_glyph_ids: Option<&HashMap<String, String>>,
) -> CoreResult<Vec<(String, Vec<u8>)>> {
    let (_none, shards) =
        CloudRoomState::seed_from_font_json_inner(font_val, existing_glyph_ids, false)?;
    Ok(shards)
}

/// CT-17a: Streaming Room Layout 2 seed encoder directly from `RustDoc`:
/// clones only header fields (`doc.meta`) and streams each `GlyphSlot` one at a
/// time (dropping each glyph `serde_json::Value` and `yrs::Doc` immediately),
/// avoiding monolithic full-font JSON stringification and DOM materialization
/// while preserving 100% shard/CPK1 parity with `encode_seed_shards_from_font_json`.
pub fn encode_seed_shards_from_rust_doc(
    doc: &crate::doc_store::RustDoc,
    existing_glyph_ids: Option<&HashMap<String, String>>,
) -> CoreResult<Vec<(String, Vec<u8>)>> {
    let glyph_count = doc.glyphs.len();

    // 1. Assign stable glyph IDs and collect glyph order + name -> id map
    // directly from `doc.glyphs` without JSON serialization.
    let mut glyph_ids: Vec<String> = Vec::with_capacity(glyph_count);
    let mut glyph_order: Vec<JsonValue> = Vec::with_capacity(glyph_count);
    let mut id_by_name: HashMap<String, String> = HashMap::with_capacity(glyph_count);
    for slot in &doc.glyphs {
        let name = slot.name().unwrap_or("");
        let existing_id = existing_glyph_ids
            .and_then(|m| m.get(name))
            .map(|s| s.strip_prefix("glyph:").unwrap_or(s).to_string())
            .filter(|s| !s.is_empty());
        let gid = if let Some(id) = existing_id {
            id
        } else if let Some(id) = slot.id().filter(|s| !s.is_empty()) {
            id.to_string()
        } else {
            crate::handles::generate_stable_id()
        };
        if !name.is_empty() {
            id_by_name.insert(name.to_string(), gid.clone());
            glyph_order.push(JsonValue::String(name.to_string()));
        }
        glyph_ids.push(gid);
    }

    // 2. Clone header fields only (no `glyphs`), extract features + kerning.
    let mut root_obj = (*doc.meta).clone();
    let features_val = root_obj.remove("features");
    root_obj.remove("glyphCatalog");
    root_obj.remove("codepointIndex");
    root_obj.insert("glyphOrder".to_string(), JsonValue::Array(glyph_order));
    root_obj
        .entry("variation_sequences".to_string())
        .or_insert_with(|| JsonValue::Object(JsonMap::new()));
    root_obj
        .entry("cross_axis_mappings".to_string())
        .or_insert_with(|| JsonValue::Array(Vec::new()));

    let mut kerning_entries: Vec<(String, String, String, JsonValue)> = Vec::new();
    if let Some(JsonValue::Array(masters)) = root_obj.get_mut("masters") {
        for m in masters.iter_mut() {
            let Some(mobj) = m.as_object_mut() else {
                continue;
            };
            let master_id = mobj
                .get("id")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_string();
            let kern_l = mobj.remove("kerning");
            for (pair, val) in ydoc_write::flatten_kerning_map(kern_l.as_ref()) {
                kerning_entries.push((master_id.clone(), "l".to_string(), pair, val));
            }
            let kern_r = mobj.remove("kerning_rtl");
            for (pair, val) in ydoc_write::flatten_kerning_map(kern_r.as_ref()) {
                kerning_entries.push((master_id.clone(), "r".to_string(), pair, val));
            }
        }
    }

    let layout = choose_room_layout(glyph_count, kerning_entries.len());
    let catalog_buckets = layout.catalog_buckets;
    let kerning_buckets = layout.kerning_buckets;
    let total_shards = 3 + catalog_buckets as usize + kerning_buckets as usize + glyph_count;
    let mut shards: Vec<(String, Vec<u8>)> = Vec::with_capacity(total_shards);

    // 3. Build & encode font-core doc, then drop it immediately.
    {
        let core_val = JsonValue::Object(root_obj);
        let core_doc = Doc::new();
        {
            let layout_map = core_doc.get_or_insert_map("layout");
            let font_map = core_doc.get_or_insert_map("font");
            let mut txn = core_doc.transact_mut();
            layout_map.insert(&mut txn, "version", Any::BigInt(layout.version as i64));
            layout_map.insert(
                &mut txn,
                "catalogBuckets",
                Any::BigInt(layout.catalog_buckets as i64),
            );
            layout_map.insert(
                &mut txn,
                "kerningBuckets",
                Any::BigInt(layout.kerning_buckets as i64),
            );
            ydoc_write::json_to_core_font_map(&mut txn, &font_map, &core_val)
                .map_err(CoreError::Hydration)?;
        }
        shards.push(("font-core".to_string(), encode_ydoc_state(&core_doc)));
    }

    // 4. Stream each `GlyphSlot` one at a time to populate `font-deps`,
    // `catalog:<n>`, and encoded `glyph:<id>` bytes without holding a full-font JSON DOM.
    let mut glyph_shards: Vec<(String, Vec<u8>)> = Vec::with_capacity(glyph_count);
    {
        let catalog_docs: Vec<Doc> = (0..catalog_buckets).map(|_| Doc::new()).collect();
        let deps_doc = Doc::new();
        {
            let deps_root = deps_doc.get_or_insert_map("deps");
            let mut deps_txn = deps_doc.transact_mut();
            let edges_map: MapRef =
                deps_root.insert(&mut deps_txn, "edges", yrs::MapPrelim::<Any>::new());
            let rev_map: MapRef = deps_root.insert(
                &mut deps_txn,
                "sourceRevision",
                yrs::MapPrelim::<Any>::new(),
            );
            let catalog_maps: Vec<MapRef> = catalog_docs
                .iter()
                .map(|d| d.get_or_insert_map("catalog"))
                .collect();
            let mut catalog_txns: Vec<_> =
                catalog_docs.iter().map(|d| d.transact_mut()).collect();

            for (slot, gid) in doc.glyphs.iter().zip(glyph_ids.iter()) {
                match slot {
                    crate::doc_store::GlyphSlot::Typed(tg) => {
                        let (comp_ids, dep_edges) =
                            collect_typed_glyph_dep_edges(&tg.glyph, gid, &id_by_name);
                        if !dep_edges.is_empty() {
                            let src_map: MapRef = edges_map.insert(
                                &mut deps_txn,
                                gid.as_str(),
                                yrs::MapPrelim::<Any>::new(),
                            );
                            for (tid, kind) in &dep_edges {
                                src_map.insert(&mut deps_txn, tid.as_str(), *kind);
                            }
                        }
                        rev_map.insert(&mut deps_txn, gid.as_str(), "0");

                        let entry =
                            build_typed_glyph_catalog_entry_json(&tg.glyph, gid, comp_ids);
                        let bucket = bucket_for(gid, catalog_buckets) as usize;
                        ydoc_write::set_json_map_entry(
                            &mut catalog_txns[bucket],
                            &catalog_maps[bucket],
                            gid,
                            &entry,
                        )
                        .map_err(CoreError::Hydration)?;

                        let gdoc = Doc::new();
                        {
                            let gmap = gdoc.get_or_insert_map("glyph");
                            let mut gtxn = gdoc.transact_mut();
                            ydoc_write::fill_glyph_ymap_from_typed(&mut gtxn, &gmap, tg, gid)
                                .map_err(CoreError::Hydration)?;
                        }
                        glyph_shards.push((format!("glyph:{gid}"), encode_ydoc_state(&gdoc)));
                    }
                    crate::doc_store::GlyphSlot::Raw(_) => {
                        let mut gval = slot.to_value();
                        CloudRoomState::normalize_seed_glyph_json(&mut gval, gid);

                        let (comp_ids, dep_edges) = collect_glyph_dep_edges(&gval, gid, &id_by_name);
                        if !dep_edges.is_empty() {
                            let src_map: MapRef = edges_map.insert(
                                &mut deps_txn,
                                gid.as_str(),
                                yrs::MapPrelim::<Any>::new(),
                            );
                            for (tid, kind) in &dep_edges {
                                src_map.insert(&mut deps_txn, tid.as_str(), *kind);
                            }
                        }
                        rev_map.insert(&mut deps_txn, gid.as_str(), "0");

                        let entry = build_glyph_catalog_entry_json(&gval, gid, comp_ids);
                        let bucket = bucket_for(gid, catalog_buckets) as usize;
                        ydoc_write::set_json_map_entry(
                            &mut catalog_txns[bucket],
                            &catalog_maps[bucket],
                            gid,
                            &entry,
                        )
                        .map_err(CoreError::Hydration)?;

                        let gdoc = Doc::new();
                        {
                            let gmap = gdoc.get_or_insert_map("glyph");
                            let mut gtxn = gdoc.transact_mut();
                            ydoc_write::fill_glyph_ymap(&mut gtxn, &gmap, &gval)
                                .map_err(CoreError::Hydration)?;
                        }
                        glyph_shards.push((format!("glyph:{gid}"), encode_ydoc_state(&gdoc)));
                    }
                }
            }
        }

        shards.push(("font-deps".to_string(), encode_ydoc_state(&deps_doc)));
        drop(deps_doc);

        // 5. Build & encode features doc (same shard order as `encode_seed_shards_from_font_json`).
        {
            let features_doc = Doc::new();
            if let Some(ref fval) = features_val {
                let font_map = features_doc.get_or_insert_map("font");
                let mut txn = features_doc.transact_mut();
                ydoc_write::set_json_map_entry(&mut txn, &font_map, "features", fval)
                    .map_err(CoreError::Hydration)?;
            }
            drop(features_val);
            shards.push(("features".to_string(), encode_ydoc_state(&features_doc)));
        }

        for (i, cdoc) in catalog_docs.into_iter().enumerate() {
            shards.push((format!("catalog:{i}"), encode_ydoc_state(&cdoc)));
        }
    }
    drop(id_by_name);

    // 6. Build & encode kerning:<n> docs.
    {
        let kerning_docs: Vec<Doc> = (0..kerning_buckets).map(|_| Doc::new()).collect();
        {
            let kerning_maps: Vec<MapRef> = kerning_docs
                .iter()
                .map(|d| d.get_or_insert_map("kerning"))
                .collect();
            let mut kerning_txns: Vec<_> =
                kerning_docs.iter().map(|d| d.transact_mut()).collect();
            for (master_id, dir, pair, val) in kerning_entries {
                let first_side = pair.split(':').next().unwrap_or(&pair);
                let bucket = bucket_for(first_side, kerning_buckets) as usize;
                let key = format!("{master_id}|{dir}|{pair}");
                ydoc_write::set_json_map_entry(
                    &mut kerning_txns[bucket],
                    &kerning_maps[bucket],
                    &key,
                    &val,
                )
                .map_err(CoreError::Hydration)?;
            }
        }
        for (i, kdoc) in kerning_docs.into_iter().enumerate() {
            shards.push((format!("kerning:{i}"), encode_ydoc_state(&kdoc)));
        }
    }

    // 7. Append already-encoded `glyph:<id>` shards in canonical order.
    shards.extend(glyph_shards);
    Ok(shards)
}

/// Decode a single `glyph:<id>` Yjs v1 state update, validate drawing geometry
/// completeness, and reconstruct Babelfont glyph JSON + dormant metadata.
pub fn decode_cloud_glyph_shard_for_hydrate(
    glyph_id: &str,
    bytes: &[u8],
) -> Result<HydratedCloudGlyphShard, String> {
    let doc = Doc::new();
    if !bytes.is_empty() {
        let mut txn = doc.transact_mut();
        let update = Update::decode_v1(bytes)
            .map_err(|e| format!("Failed to decode Yjs update for glyph:{glyph_id}: {e}"))?;
        txn.apply_update(update);
    }
    let txn = doc.transact();
    let sync_revision = txn
        .get_map("sync")
        .and_then(|sync_map| match sync_map.get(&txn, "revision") {
            Some(Value::Any(Any::String(s))) if !s.is_empty() => Some(s.to_string()),
            _ => None,
        });
    let Some(glyph_map) = txn.get_map("glyph") else {
        return Ok(HydratedCloudGlyphShard {
            glyph_id: glyph_id.to_string(),
            stored_name: None,
            sync_revision,
            is_empty: true,
            glyph_json: None,
        });
    };
    let is_empty = glyph_map.len(&txn) == 0;
    if is_empty {
        return Ok(HydratedCloudGlyphShard {
            glyph_id: glyph_id.to_string(),
            stored_name: None,
            sync_revision,
            is_empty: true,
            glyph_json: None,
        });
    }
    // Validate drawing geometry completeness (same invariant as
    // `PatchSyncEngine._assertGeometryCompleteAfterConvergedState`).
    if let Some(Value::YMap(layers_by_id)) = glyph_map.get(&txn, "layers") {
        for (_lid, lval) in layers_by_id.iter(&txn) {
            if let Value::YMap(layer_map) = lval {
                ydoc_write::assert_drawing_geometry_complete(&txn, &layer_map)
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    let mut glyph_json =
        reconstruct_glyph_json(&txn, &glyph_map).map_err(|e| e.to_string())?;
    let stored_name = glyph_json
        .get("name")
        .and_then(JsonValue::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(obj) = glyph_json.as_object_mut() {
        if !obj.get("id").and_then(JsonValue::as_str).is_some_and(|s| !s.is_empty()) {
            obj.insert("id".to_string(), JsonValue::String(glyph_id.to_string()));
        }
    }
    Ok(HydratedCloudGlyphShard {
        glyph_id: glyph_id.to_string(),
        stored_name,
        sync_revision,
        is_empty: false,
        glyph_json: Some(glyph_json),
    })
}

fn yany_to_f64(val: &Value) -> Option<f64> {
    match val {
        Value::Any(Any::Number(n)) if n.is_finite() => Some(*n),
        Value::Any(Any::BigInt(n)) => Some(*n as f64),
        _ => None,
    }
}

fn yany_to_string(val: &Value) -> Option<String> {
    match val {
        Value::Any(Any::String(s)) => Some(s.to_string()),
        _ => None,
    }
}

fn ymap_to_format_specific<T: ReadTxn>(
    txn: &T,
    val: Value,
    strip_is_interpolated_false: bool,
) -> Option<babelfont::FormatSpecific> {
    let json_val = match val {
        Value::YMap(m) => ymap_to_json(txn, &m),
        Value::Any(Any::Map(m)) => any_to_json(&Any::Map(m)),
        _ => return None,
    };
    let JsonValue::Object(mut obj) = json_val else {
        return None;
    };
    if strip_is_interpolated_false && obj.get("isInterpolated") == Some(&JsonValue::Bool(false)) {
        obj.remove("isInterpolated");
    }
    let mut fs = babelfont::FormatSpecific::default();
    for (k, v) in obj {
        fs.insert(k, v);
    }
    Some(fs)
}

fn parse_layer_type_from_yval<T: ReadTxn>(txn: &T, val: Value) -> Option<babelfont::LayerType> {
    match val {
        Value::Any(Any::String(s)) if s.as_ref() == "FreeFloating" => {
            Some(babelfont::LayerType::FreeFloating)
        }
        Value::YMap(m) => {
            if let Some(t) = m.get(txn, "type").and_then(|v| yany_to_string(&v)) {
                match t.as_str() {
                    "FreeFloating" => Some(babelfont::LayerType::FreeFloating),
                    "DefaultForMaster" => m
                        .get(txn, "master")
                        .and_then(|v| yany_to_string(&v))
                        .map(babelfont::LayerType::DefaultForMaster),
                    "AssociatedWithMaster" => m
                        .get(txn, "master")
                        .and_then(|v| yany_to_string(&v))
                        .map(babelfont::LayerType::AssociatedWithMaster),
                    _ => None,
                }
            } else if let Some(mid) = m
                .get(txn, "DefaultForMaster")
                .and_then(|v| yany_to_string(&v))
            {
                Some(babelfont::LayerType::DefaultForMaster(mid))
            } else if let Some(mid) = m
                .get(txn, "AssociatedWithMaster")
                .and_then(|v| yany_to_string(&v))
            {
                Some(babelfont::LayerType::AssociatedWithMaster(mid))
            } else {
                None
            }
        }
        Value::Any(Any::Map(m)) => {
            let get_str = |k: &str| match m.get(k) {
                Some(Any::String(s)) => Some(s.to_string()),
                _ => None,
            };
            if let Some(t) = get_str("type") {
                match t.as_str() {
                    "FreeFloating" => Some(babelfont::LayerType::FreeFloating),
                    "DefaultForMaster" => {
                        get_str("master").map(babelfont::LayerType::DefaultForMaster)
                    }
                    "AssociatedWithMaster" => {
                        get_str("master").map(babelfont::LayerType::AssociatedWithMaster)
                    }
                    _ => None,
                }
            } else if let Some(mid) = get_str("DefaultForMaster") {
                Some(babelfont::LayerType::DefaultForMaster(mid))
            } else if let Some(mid) = get_str("AssociatedWithMaster") {
                Some(babelfont::LayerType::AssociatedWithMaster(mid))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn parse_node_type_str(s: &str) -> Option<babelfont::NodeType> {
    match s {
        "Move" => Some(babelfont::NodeType::Move),
        "Line" => Some(babelfont::NodeType::Line),
        "OffCurve" => Some(babelfont::NodeType::OffCurve),
        "Curve" => Some(babelfont::NodeType::Curve),
        "QCurve" => Some(babelfont::NodeType::QCurve),
        "Quartic" => Some(babelfont::NodeType::Quartic),
        "Hobby" => Some(babelfont::NodeType::Hobby),
        "Spiro" => Some(babelfont::NodeType::Spiro),
        "RaphNewSpiral" => Some(babelfont::NodeType::RaphNewSpiral),
        _ => None,
    }
}

fn parse_packed_xy_fast(raw: &str) -> Option<(f64, f64)> {
    crate::drawing_geometry::decode_packed_xy(raw).ok()
}

fn parse_decomposed_affine_from_yval<T: ReadTxn>(
    txn: &T,
    val: Value,
) -> Option<babelfont::DecomposedAffine> {
    let mut j = yval_to_json(txn, val);
    let normalize_order = j
        .get("order")
        .and_then(JsonValue::as_str)
        .is_some_and(|s| s != "Glyphs" && s != "RestOfTheWorld");
    if normalize_order {
        if let Some(obj) = j.as_object_mut() {
            obj.insert(
                "order".to_string(),
                JsonValue::String("RestOfTheWorld".to_string()),
            );
        }
    }
    serde_json::from_value(j).ok()
}

fn parse_shapes_from_ymap_typed<T: ReadTxn>(
    txn: &T,
    layer_map: &MapRef,
) -> Result<Option<(Vec<babelfont::Shape>, bool)>, String> {
    let Some(topo_val) = layer_map.get(txn, crate::drawing_geometry::DRAWING_GEOMETRY_TOPOLOGY_KEY)
    else {
        // Legacy pre-normalized empty drawings (e.g. v0.4.4 `space`) omitted both
        // `geometryTopology` and `shapes`; decode them cleanly as `shapes: []` while
        // still falling back on drawings with legacy `shapes` or partial geometry maps.
        if layer_map.get(txn, "shapes").is_none()
            && layer_map
                .get(txn, crate::drawing_geometry::DRAWING_NODE_POSITIONS_KEY)
                .is_none()
            && layer_map
                .get(txn, crate::drawing_geometry::DRAWING_SHAPE_DATA_KEY)
                .is_none()
        {
            return Ok(Some((Vec::new(), false)));
        }
        return Ok(None);
    };
    let Some(topo_raw) = yany_to_string(&topo_val) else {
        return Err("geometryTopology is not a string".to_string());
    };
    let topo = crate::drawing_geometry::decode_geometry_topology(&topo_raw)
        .map_err(|e| format!("Failed to parse geometryTopology: {e}"))?;
    let positions_map = match layer_map.get(txn, crate::drawing_geometry::DRAWING_NODE_POSITIONS_KEY)
    {
        Some(Value::YMap(m)) => m,
        None => {
            return Err(format!(
                "{} must be a Y.Map.",
                crate::drawing_geometry::DRAWING_NODE_POSITIONS_KEY
            ));
        }
        Some(_) => return Err("nodePositionsById is not a map".to_string()),
    };
    let shape_data_map = match layer_map.get(txn, crate::drawing_geometry::DRAWING_SHAPE_DATA_KEY) {
        Some(Value::YMap(m)) => m,
        None => {
            return Err(format!(
                "{} must be a Y.Map.",
                crate::drawing_geometry::DRAWING_SHAPE_DATA_KEY
            ));
        }
        Some(_) => return Err("shapeDataById is not a map".to_string()),
    };

    let mut shapes = Vec::with_capacity(topo.shapes.len());
    let mut saw_any_node = false;
    for tshape in topo.shapes {
        match tshape {
            crate::drawing_geometry::TopologyShape::Path {
                id,
                c,
                n,
                t,
                s,
                ..
            } => {
                if n.len() != t.len() || n.len() != s.len() {
                    return Err(format!("Path {id} topology arrays have mismatched lengths"));
                }
                let mut path_fs = babelfont::FormatSpecific::default();
                let mut node_fs_map: Option<JsonMap<String, JsonValue>> = None;
                let Some(entry_val) = shape_data_map.get(txn, id.as_str()) else {
                    return Err(format!("Missing data for path {id}."));
                };
                let entry_json = yval_to_json(txn, entry_val);
                let Some(mut obj) = entry_json.as_object().cloned() else {
                    return Ok(None);
                };
                if let Some(JsonValue::Object(nfs)) = obj.remove("_nodeFormatSpecific") {
                    node_fs_map = Some(nfs);
                }
                if let Some(fs_val) = obj.remove("format_specific") {
                    if let JsonValue::Object(fso) = fs_val {
                        for (fk, fv) in fso {
                            path_fs.insert(fk, fv);
                        }
                    } else {
                        return Ok(None);
                    }
                }
                if !obj.is_empty() {
                    return Ok(None);
                }
                let mut nodes = Vec::with_capacity(n.len());
                for ((node_id, nt_str), smooth) in
                    n.into_iter().zip(t.into_iter()).zip(s.into_iter())
                {
                    saw_any_node = true;
                    let Some(nodetype) = parse_node_type_str(&nt_str) else {
                        return Err(format!("Invalid nodetype {nt_str}"));
                    };
                    let pos_raw = positions_map
                        .get(txn, node_id.as_str())
                        .and_then(|v| yany_to_string(&v))
                        .ok_or_else(|| format!("Missing node position for {node_id}"))?;
                    let (x, y) = parse_packed_xy_fast(&pos_raw)
                        .ok_or_else(|| format!("Invalid packed xy for {node_id}"))?;
                    let mut nfs = babelfont::FormatSpecific::default();
                    if let Some(ref m) = node_fs_map {
                        if let Some(JsonValue::Object(nfo)) = m.get(&node_id) {
                            for (fk, fv) in nfo {
                                nfs.insert(fk.clone(), fv.clone());
                            }
                        }
                    }
                    nodes.push(babelfont::Node {
                        id: Some(node_id),
                        x,
                        y,
                        nodetype,
                        smooth,
                        format_specific: nfs,
                    });
                }
                shapes.push(babelfont::Shape::Path(babelfont::Path {
                    id: Some(id),
                    nodes,
                    closed: c,
                    format_specific: path_fs,
                }));
            }
            crate::drawing_geometry::TopologyShape::Component { id, .. } => {
                let Some(sd_val) = shape_data_map.get(txn, id.as_str()) else {
                    return Err(format!("Missing shapeDataById for component {id}"));
                };
                let Value::YMap(cm) = sd_val else {
                    return Ok(None);
                };
                let mut reference: Option<String> = None;
                let mut transform = babelfont::DecomposedAffine::default();
                let mut location: indexmap::IndexMap<String, fontdrasil::coords::DesignCoord> =
                    indexmap::IndexMap::new();
                let mut comp_fs = babelfont::FormatSpecific::default();
                for (ck, cv) in cm.iter(txn) {
                    if matches!(cv, Value::Any(Any::Undefined)) {
                        continue;
                    }
                    match ck {
                        "reference" => {
                            reference = yany_to_string(&cv);
                        }
                        "transform" => {
                            let Some(t) = parse_decomposed_affine_from_yval(txn, cv) else {
                                return Ok(None);
                            };
                            transform = t;
                        }
                        "location" => {
                            let j = yval_to_json(txn, cv);
                            if let Some(m) = j.as_object() {
                                for (tk, tv) in m {
                                    let Some(coord) = tv.as_f64() else {
                                        return Ok(None);
                                    };
                                    location.insert(
                                        tk.clone(),
                                        fontdrasil::coords::DesignCoord::new(coord),
                                    );
                                }
                            } else {
                                return Ok(None);
                            }
                        }
                        "format_specific" => {
                            let Some(fs) = ymap_to_format_specific(txn, cv, false) else {
                                return Ok(None);
                            };
                            comp_fs = fs;
                        }
                        _ => return Ok(None),
                    }
                }
                let Some(ref_name) = reference.filter(|r| !r.is_empty()) else {
                    return Err(format!("Component {id} missing reference"));
                };
                shapes.push(babelfont::Shape::Component(babelfont::Component {
                    id: Some(id),
                    reference: smol_str::SmolStr::new(ref_name),
                    transform,
                    location,
                    format_specific: comp_fs,
                }));
            }
        }
    }
    Ok(Some((shapes, saw_any_node)))
}

fn try_decode_glyph_map_typed<T: ReadTxn>(
    txn: &T,
    glyph_map: &MapRef,
    glyph_id: &str,
    require_offset: bool,
    station_name_by_id: &HashMap<String, String>,
) -> Result<Option<crate::doc_store::GlyphSlot>, String> {
    let mut name: Option<String> = None;
    let mut category: Option<babelfont::GlyphCategory> = None;
    let mut id_val: Option<String> = None;
    let mut exported = true;
    let mut production_name: Option<smol_str::SmolStr> = None;
    let mut codepoints: Vec<u32> = Vec::new();
    let mut direction: Option<babelfont::Direction> = None;
    let mut component_axes: Vec<babelfont::Axis> = Vec::new();
    let mut glyph_fs = babelfont::FormatSpecific::default();
    let mut extras = JsonMap::new();
    let mut json_flags: u8 = 0;

    for (k, v) in glyph_map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        match k {
            "layers" | "layerOrder" | crate::drawing_geometry::GLYPH_FORMAT_VERSION_KEY => {}
            "id" => {
                id_val = yany_to_string(&v).filter(|s| !s.is_empty());
            }
            "name" => {
                name = yany_to_string(&v);
            }
            "category" => {
                let Some(cat_str) = yany_to_string(&v) else {
                    return Ok(None);
                };
                category = match cat_str.as_str() {
                    "Base" => Some(babelfont::GlyphCategory::Base),
                    "Mark" => Some(babelfont::GlyphCategory::Mark),
                    "Ligature" => Some(babelfont::GlyphCategory::Ligature),
                    "Unknown" => Some(babelfont::GlyphCategory::Unknown),
                    _ => serde_json::from_value(JsonValue::String(cat_str)).ok(),
                };
                if category.is_none() {
                    return Ok(None);
                }
            }
            "exported" => {
                json_flags |= crate::doc_store::FLAG_EMIT_EXPORTED_TRUE;
                if let Value::Any(Any::Bool(b)) = v {
                    exported = b;
                } else {
                    return Ok(None);
                }
            }
            "production_name" => {
                if let Some(s) = yany_to_string(&v) {
                    production_name = Some(smol_str::SmolStr::new(s));
                } else if !matches!(v, Value::Any(Any::Null)) {
                    return Ok(None);
                }
            }
            "codepoints" => match v {
                Value::YMap(cp_map) => {
                    for (ck, cv) in cp_map.iter(txn) {
                        let truthy = match cv {
                            Value::Any(Any::Bool(b)) => b,
                            _ => true,
                        };
                        if truthy {
                            if let Ok(cp) = ck.parse::<u32>() {
                                codepoints.push(cp);
                            }
                        }
                    }
                    codepoints.sort_unstable();
                }
                Value::YArray(arr) => {
                    for item in arr.iter(txn) {
                        if let Some(n) = yany_to_f64(&item) {
                            if n >= 0.0 {
                                codepoints.push(n as u32);
                            }
                        }
                    }
                }
                _ => return Ok(None),
            },
            "direction" => {
                if !matches!(v, Value::Any(Any::Null)) {
                    let j = yval_to_json(txn, v);
                    let Ok(d) = serde_json::from_value::<babelfont::Direction>(j) else {
                        return Ok(None);
                    };
                    direction = Some(d);
                }
            }
            "component_axes" => {
                let j = yval_to_json(txn, v);
                let Ok(axes) = serde_json::from_value::<Vec<babelfont::Axis>>(j) else {
                    return Ok(None);
                };
                component_axes = axes;
            }
            "format_specific" => {
                json_flags |= crate::doc_store::FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC;
                let Some(fs) = ymap_to_format_specific(txn, v, false) else {
                    return Ok(None);
                };
                glyph_fs = fs;
            }
            other => {
                extras.insert(other.to_string(), yval_to_json(txn, v));
            }
        }
    }

    let Some(name_str) = name.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let Some(cat) = category else {
        return Ok(None);
    };

    let mut layers: Vec<babelfont::Layer> = Vec::new();
    let mut saw_any_node = false;
    if let Some(Value::YMap(layers_map)) = glyph_map.get(txn, "layers") {
        let ordered = ydoc_read::get_ordered_map_entries(
            txn,
            &layers_map,
            glyph_map.get(txn, "layerOrder"),
        );
        layers.reserve(ordered.len());
        for (drawing_id, drawing_val) in ordered {
            let Value::YMap(layer_map) = drawing_val else {
                return Err(format!("Drawing “{drawing_id}” is not a map in the document."));
            };
            let mut layer = babelfont::Layer::new(0.0);
            let mut saw_width = false;
            let mut saw_offset = false;
            let mut offset_val: f64 = 0.0;
            let mut saw_master = false;

            for (lk, lv) in layer_map.iter(txn) {
                if matches!(lv, Value::Any(Any::Undefined)) {
                    continue;
                }
                match lk {
                    "anchorsById"
                    | "anchorOrder"
                    | "guidesById"
                    | "guideOrder"
                    | "shapes"
                    | "anchors"
                    | "guides"
                    | crate::drawing_geometry::DRAWING_GEOMETRY_TOPOLOGY_KEY
                    | crate::drawing_geometry::DRAWING_NODE_POSITIONS_KEY
                    | crate::drawing_geometry::DRAWING_SHAPE_DATA_KEY => {}
                    "id" => {
                        layer.id = yany_to_string(&lv);
                    }
                    "name" => {
                        if !matches!(lv, Value::Any(Any::Null)) {
                            let Some(s) = yany_to_string(&lv) else {
                                return Ok(None);
                            };
                            layer.name = Some(s);
                        }
                    }
                    "width" => {
                        let Some(w) = yany_to_f64(&lv) else {
                            return Ok(None);
                        };
                        saw_width = true;
                        layer.width = w as f32;
                    }
                    crate::drawing_geometry::DRAWING_OFFSET_KEY => {
                        let Some(num) = yany_to_f64(&lv) else {
                            return Err(format!(
                                "Drawing “{drawing_id}” has a non-finite offset in the document."
                            ));
                        };
                        saw_offset = true;
                        offset_val = if num == 0.0 { 0.0 } else { num };
                    }
                    "master" => {
                        let Some(mt) = parse_layer_type_from_yval(txn, lv) else {
                            return Ok(None);
                        };
                        layer.master = mt;
                        saw_master = true;
                    }
                    "active" => {
                        if let Value::Any(Any::Bool(b)) = lv {
                            layer.active = b;
                        } else {
                            return Ok(None);
                        }
                    }
                    "is_background" => {
                        if let Value::Any(Any::Bool(b)) = lv {
                            layer.is_background = b;
                        } else {
                            return Ok(None);
                        }
                    }
                    "background_layer_id" => {
                        if !matches!(lv, Value::Any(Any::Null)) {
                            let Some(s) = yany_to_string(&lv) else {
                                return Ok(None);
                            };
                            layer.background_layer_id = Some(s);
                        }
                    }
                    "vertical_advance" => {
                        if !matches!(lv, Value::Any(Any::Null)) {
                            let Some(v) = yany_to_f64(&lv) else {
                                return Ok(None);
                            };
                            layer.vertical_advance = Some(v as f32);
                        }
                    }
                    "vertical_origin" => {
                        if !matches!(lv, Value::Any(Any::Null)) {
                            let Some(v) = yany_to_f64(&lv) else {
                                return Ok(None);
                            };
                            layer.vertical_origin = Some(v as f32);
                        }
                    }
                    "layer_index" => {
                        if !matches!(lv, Value::Any(Any::Null)) {
                            let Some(v) = yany_to_f64(&lv) else {
                                return Ok(None);
                            };
                            layer.layer_index = Some(v as i32);
                        }
                    }
                    "color" => {
                        if !matches!(lv, Value::Any(Any::Null)) {
                            let j = yval_to_json(txn, lv);
                            let Ok(c) = serde_json::from_value(j) else {
                                return Ok(None);
                            };
                            layer.color = Some(c);
                        }
                    }
                    "location" => {
                        if !matches!(lv, Value::Any(Any::Null)) {
                            let j = yval_to_json(txn, lv);
                            let Some(m) = j.as_object() else {
                                return Ok(None);
                            };
                            let mut loc = fontdrasil::coords::DesignLocation::new();
                            for (tk, tv) in m {
                                let Ok(tag) = tk.parse::<fontdrasil::types::Tag>() else {
                                    return Ok(None);
                                };
                                let Some(coord) = tv.as_f64() else {
                                    return Ok(None);
                                };
                                loc.insert(tag, fontdrasil::coords::DesignCoord::new(coord));
                            }
                            layer.location = Some(loc);
                        }
                    }
                    "smart_component_location" => {
                        if !matches!(lv, Value::Any(Any::Null)) {
                            let j = yval_to_json(txn, lv);
                            let Some(m) = j.as_object() else {
                                return Ok(None);
                            };
                            for (sk, sv) in m {
                                let Some(coord) = sv.as_f64() else {
                                    return Ok(None);
                                };
                                layer.smart_component_location.insert(
                                    sk.clone(),
                                    fontdrasil::coords::DesignCoord::new(coord),
                                );
                            }
                        }
                    }
                    "isInterpolated" => {
                        // Inline canonicalization: strip `isInterpolated: false`, fallback otherwise.
                        if !matches!(lv, Value::Any(Any::Bool(false))) {
                            return Ok(None);
                        }
                    }
                    "format_specific" => {
                        let Some(fs) = ymap_to_format_specific(txn, lv, true) else {
                            return Ok(None);
                        };
                        layer.format_specific = fs;
                    }
                    _ => return Ok(None),
                }
            }

            if !saw_width {
                return Ok(None);
            }
            if require_offset && !saw_offset {
                return Err(format!(
                    "Drawing “{drawing_id}” is missing offset in formatVersion >= 2 glyph shard."
                ));
            }
            if !saw_master {
                layer.master = babelfont::LayerType::FreeFloating;
            }
            crate::metrics::set_drawing_offset(
                &mut layer,
                if saw_offset { offset_val } else { 0.0 },
            );

            // Inline canonicalization: strip redundant default-station drawing name.
            if let babelfont::LayerType::DefaultForMaster(ref mid) = layer.master {
                if !mid.is_empty() {
                    let strip_name = layer.name.as_deref().is_some_and(|n| {
                        n.is_empty()
                            || station_name_by_id
                                .get(mid.as_str())
                                .is_some_and(|sn| sn == n)
                    });
                    if strip_name {
                        layer.name = None;
                    }
                }
            }

            // Shapes (direct from normalized geometry)
            let Some((shapes, layer_saw_node)) = parse_shapes_from_ymap_typed(txn, &layer_map)?
            else {
                return Ok(None);
            };
            saw_any_node |= layer_saw_node;
            layer.shapes = shapes;

            // Anchors (direct from anchorsById + anchorOrder)
            if let Some(Value::YMap(anchors_map)) = layer_map.get(txn, "anchorsById") {
                json_flags |= crate::doc_store::FLAG_EMIT_EMPTY_ANCHORS;
                for (_aid, aval) in ydoc_read::get_ordered_map_entries(
                    txn,
                    &anchors_map,
                    layer_map.get(txn, "anchorOrder"),
                ) {
                    let Value::YMap(am) = aval else {
                        return Ok(None);
                    };
                    let mut anc_id: Option<String> = None;
                    let mut anc_name = String::new();
                    let mut ax = 0.0;
                    let mut ay = 0.0;
                    let mut afs = babelfont::FormatSpecific::default();
                    for (ak, av) in am.iter(txn) {
                        if matches!(av, Value::Any(Any::Undefined)) {
                            continue;
                        }
                        match ak {
                            "id" => anc_id = yany_to_string(&av),
                            "name" => anc_name = yany_to_string(&av).unwrap_or_default(),
                            "x" => {
                                let Some(n) = yany_to_f64(&av) else {
                                    return Ok(None);
                                };
                                ax = n;
                            }
                            "y" => {
                                let Some(n) = yany_to_f64(&av) else {
                                    return Ok(None);
                                };
                                ay = n;
                            }
                            "format_specific" => {
                                let Some(fs) = ymap_to_format_specific(txn, av, false) else {
                                    return Ok(None);
                                };
                                afs = fs;
                            }
                            _ => return Ok(None),
                        }
                    }
                    layer.anchors.push(babelfont::Anchor {
                        id: anc_id,
                        name: anc_name,
                        x: ax,
                        y: ay,
                        format_specific: afs,
                    });
                }
            }

            // Guides (direct from guidesById + guideOrder; fallback on legacy shape)
            if let Some(Value::YMap(guides_map)) = layer_map.get(txn, "guidesById") {
                json_flags |= crate::doc_store::FLAG_EMIT_EMPTY_GUIDES;
                for (_gid_k, gval) in ydoc_read::get_ordered_map_entries(
                    txn,
                    &guides_map,
                    layer_map.get(txn, "guideOrder"),
                ) {
                    let gj = yval_to_json(txn, gval);
                    if gj.as_object().is_some_and(|go| {
                        go.contains_key("angle") || go.get("pos").is_some_and(JsonValue::is_array)
                    }) {
                        return Ok(None);
                    }
                    let Ok(guide) = serde_json::from_value::<babelfont::Guide>(gj) else {
                        return Ok(None);
                    };
                    layer.guides.push(guide);
                }
            }

            layers.push(layer);
        }
    }

    if !saw_any_node {
        json_flags |= crate::doc_store::FLAG_EMIT_SMOOTH_FALSE;
    } else {
        // Reconstructed geometry always emits `smooth: bool`.
        json_flags |= crate::doc_store::FLAG_EMIT_SMOOTH_FALSE;
    }

    let mut glyph = babelfont::Glyph::new(&name_str);
    glyph.production_name = production_name;
    glyph.category = cat;
    glyph.codepoints = codepoints;
    glyph.layers = layers;
    glyph.exported = exported;
    glyph.direction = direction;
    glyph.component_axes = component_axes;
    glyph.format_specific = glyph_fs;

    let final_id = Some(id_val.unwrap_or_else(|| glyph_id.to_string()));
    Ok(Some(crate::doc_store::GlyphSlot::from_typed(
        glyph,
        final_id,
        if extras.is_empty() { None } else { Some(extras) },
        json_flags,
    )))
}

/// Fast-path cloud glyph shard decoder: decodes `yrs::MapRef` directly into a
/// typed `GlyphSlot` (with inline default-station name strip, `isInterpolated: false`
/// strip, `formatVersion >= 2` offset validation & geometry completeness check),
/// falling back to `reconstruct_glyph_json` only for unknown/legacy keys.
pub fn decode_cloud_glyph_shard_typed(
    glyph_id: &str,
    bytes: &[u8],
    station_name_by_id: &HashMap<String, String>,
) -> Result<HydratedCloudGlyphShardTyped, String> {
    let doc = Doc::new();
    if !bytes.is_empty() {
        let mut txn = doc.transact_mut();
        let update = Update::decode_v1(bytes)
            .map_err(|e| format!("Failed to decode Yjs update for glyph:{glyph_id}: {e}"))?;
        txn.apply_update(update);
    }
    let txn = doc.transact();
    let sync_revision = txn
        .get_map("sync")
        .and_then(|sync_map| match sync_map.get(&txn, "revision") {
            Some(Value::Any(Any::String(s))) if !s.is_empty() => Some(s.to_string()),
            _ => None,
        });
    let Some(glyph_map) = txn.get_map("glyph") else {
        return Ok(HydratedCloudGlyphShardTyped {
            glyph_id: glyph_id.to_string(),
            stored_name: None,
            sync_revision,
            is_empty: true,
            glyph_slot: None,
        });
    };
    if glyph_map.len(&txn) == 0 {
        return Ok(HydratedCloudGlyphShardTyped {
            glyph_id: glyph_id.to_string(),
            stored_name: None,
            sync_revision,
            is_empty: true,
            glyph_slot: None,
        });
    }

    let glyph_format_version =
        match glyph_map.get(&txn, crate::drawing_geometry::GLYPH_FORMAT_VERSION_KEY) {
            Some(Value::Any(Any::BigInt(n))) => n,
            Some(Value::Any(Any::Number(n))) if n.is_finite() => n as i64,
            _ => 1,
        };
    let require_offset =
        glyph_format_version >= crate::drawing_geometry::GLYPH_FORMAT_VERSION_WITH_OFFSET;

    // Single-pass fused typed decode + geometry completeness + v2 offset validation.
    if let Some(slot) = try_decode_glyph_map_typed(
        &txn,
        &glyph_map,
        glyph_id,
        require_offset,
        station_name_by_id,
    )? {
        let stored_name = slot
            .name()
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        return Ok(HydratedCloudGlyphShardTyped {
            glyph_id: glyph_id.to_string(),
            stored_name,
            sync_revision,
            is_empty: false,
            glyph_slot: Some(slot),
        });
    }

    // Fallback path: validate drawing geometry completeness & v2 offset presence
    // on every drawing before JSON reconstruction (since `try_decode_glyph_map_typed`
    // may have bailed early on an unknown/legacy key).
    if let Some(Value::YMap(layers_map)) = glyph_map.get(&txn, "layers") {
        for (lid, lval) in layers_map.iter(&txn) {
            if let Value::YMap(layer_map) = lval {
                ydoc_write::assert_drawing_geometry_complete(&txn, &layer_map)
                    .map_err(|e| e.to_string())?;
                match layer_map.get(&txn, crate::drawing_geometry::DRAWING_OFFSET_KEY) {
                    Some(v) => {
                        if yany_to_f64(&v).is_none() {
                            return Err(format!(
                                "Drawing “{lid}” has a non-finite offset in the document."
                            ));
                        }
                    }
                    None if require_offset => {
                        return Err(format!(
                            "Drawing “{lid}” is missing offset in formatVersion >= 2 glyph shard."
                        ));
                    }
                    None => {}
                }
            }
        }
    }

    // Fallback to JSON reconstruction for unknown/legacy keys.
    let mut glyph_json =
        reconstruct_glyph_json(&txn, &glyph_map).map_err(|e| e.to_string())?;
    let stored_name = glyph_json
        .get("name")
        .and_then(JsonValue::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(obj) = glyph_json.as_object_mut() {
        if !obj
            .get("id")
            .and_then(JsonValue::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            obj.insert("id".to_string(), JsonValue::String(glyph_id.to_string()));
        }
    }
    crate::doc_store::canonicalize_glyph_value(&mut glyph_json, station_name_by_id);
    let slot = crate::doc_store::GlyphSlot::from_value(glyph_json);
    Ok(HydratedCloudGlyphShardTyped {
        glyph_id: glyph_id.to_string(),
        stored_name,
        sync_revision,
        is_empty: false,
        glyph_slot: Some(slot),
    })
}

// ── Y.Doc → JSON Reconstruction ─────────────────────────────────────────────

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

/// Round the numbers at `path` below `value` into `min..=max`; `*` stands for
/// every item. Rounds halves up, like the browser’s `Math.round`.
fn round_integers(value: &mut JsonValue, path: &[&str], min: f64, max: f64) {
    match (path, value) {
        ([], number) => {
            if let Some(v) = number.as_f64() {
                *number = JsonValue::from((v + 0.5).floor().clamp(min, max) as i64);
            }
        }
        (["*", rest @ ..], JsonValue::Array(items)) => {
            items
                .iter_mut()
                .for_each(|item| round_integers(item, rest, min, max));
        }
        (["*", rest @ ..], JsonValue::Object(fields)) => {
            fields
                .values_mut()
                .for_each(|item| round_integers(item, rest, min, max));
        }
        ([key, rest @ ..], JsonValue::Object(fields)) => {
            if let Some(item) = fields.get_mut(*key) {
                round_integers(item, rest, min, max);
            }
        }
        _ => {}
    }
}

/// CT-41: The browser stores plain numbers where Babelfont has integers, and
/// one fraction would make the whole room unreadable.
fn round_header_integers(header: &mut JsonValue) {
    const U16: (f64, f64) = (0.0, u16::MAX as f64);
    const I32: (f64, f64) = (i32::MIN as f64, i32::MAX as f64);
    const KERN: (f64, f64) = (i16::MIN as f64, i16::MAX as f64);
    for (path, (min, max)) in [
        (&["upm"][..], U16),
        (&["version", "*"], U16),
        (&["masters", "*", "metrics", "*"], I32),
        (&["masters", "*", "kerning", "*"], KERN),
        (&["masters", "*", "kerning_rtl", "*"], KERN),
        (&["masters", "*", "guides", "*", "color", "*"], I32),
    ] {
        round_integers(header, path, min, max);
    }
    for (key, max) in [
        ("head_flags", u16::MAX as u32),
        ("head_lowest_rec_ppem", u16::MAX as u32),
        ("os2_us_weight_class", u16::MAX as u32),
        ("os2_us_width_class", u16::MAX as u32),
        ("os2_fs_type", u16::MAX as u32),
        ("os2_family_class", u16::MAX as u32),
        ("os2_fs_selection", u16::MAX as u32),
        ("os2_unicode_range1", u32::MAX),
        ("os2_unicode_range2", u32::MAX),
        ("os2_unicode_range3", u32::MAX),
        ("os2_unicode_range4", u32::MAX),
        ("os2_code_page_range1", u32::MAX),
        ("os2_code_page_range2", u32::MAX),
    ] {
        round_integers(header, &["custom_ot_values", key], 0.0, max as f64);
        round_integers(
            header,
            &["masters", "*", "custom_ot_values", key],
            0.0,
            max as f64,
        );
    }
    for path in [
        &["custom_ot_values", "os2_panose", "*"][..],
        &["masters", "*", "custom_ot_values", "os2_panose", "*"],
    ] {
        round_integers(header, path, 0.0, u8::MAX as f64);
    }
}

fn round_glyph_integers(glyph: &mut JsonValue) {
    let (min, max) = (i32::MIN as f64, i32::MAX as f64);
    round_integers(glyph, &["codepoints", "*"], 0.0, u32::MAX as f64);
    round_integers(glyph, &["layers", "*", "layer_index"], min, max);
    round_integers(glyph, &["layers", "*", "color", "*"], min, max);
    round_integers(
        glyph,
        &["layers", "*", "guides", "*", "color", "*"],
        min,
        max,
    );
}

/// Read a header from `stored_header` (with or without `glyphs`) into the
/// typed model, filling in the keys Babelfont requires.
fn font_from_stored(mut header: JsonMap<String, JsonValue>) -> CoreResult<Font> {
    if let Some(JsonValue::Array(stations)) = header.get_mut("masters") {
        for station in stations.iter_mut().filter_map(JsonValue::as_object_mut) {
            for key in ["kerning", "metrics"] {
                station
                    .entry(key.to_string())
                    .or_insert_with(|| serde_json::json!({}));
            }
        }
    }
    for (key, default) in [
        ("date", serde_json::json!("2026-01-01T00:00:00Z")),
        (
            "features",
            serde_json::json!({"classes": {}, "prefixes": {}, "features": []}),
        ),
        ("names", serde_json::json!({})),
        ("glyphs", serde_json::json!([])),
    ] {
        header.entry(key.to_string()).or_insert(default);
    }
    let mut font = JsonValue::Object(header);
    round_header_integers(&mut font);
    for glyph in font["glyphs"].as_array_mut().into_iter().flatten() {
        round_glyph_integers(glyph);
    }
    serde_json::from_value(font)
        .map_err(|e| CoreError::Hydration(format!("Failed to deserialize hydrated font: {e}")))
}

/// What names an item of a stored list, or `None` when only its position does.
fn list_item_key(item: &JsonValue) -> Option<&str> {
    match item {
        JsonValue::Object(fields) => ["id", "tag", "name"]
            .iter()
            .filter_map(|key| fields.get(*key)?.as_str())
            .find(|value| !value.is_empty()),
        // OpenType features are `[tag, {code}]` pairs.
        JsonValue::Array(pair) => pair.first()?.as_str(),
        _ => None,
    }
}

/// Three-way merge of one value: `ours` is what this side holds now, `base`
/// what it held before its edits, `theirs` what the room stores.
///
/// Whatever equals `base` was not edited here and keeps the stored form. The
/// typed model can’t give that form back: it rounds some numbers to `f32` or to
/// integers, leaves out nulls and empty values, and drops keys it doesn’t know.
fn merge_edits(ours: &JsonValue, base: &JsonValue, theirs: &JsonValue) -> JsonValue {
    if json_values_numerically_equal(ours, base) {
        return theirs.clone();
    }
    match (ours, base, theirs) {
        (JsonValue::Object(ours), JsonValue::Object(base), JsonValue::Object(theirs)) => {
            let mut out: JsonMap<String, JsonValue> = theirs
                .iter()
                .filter(|(key, _)| !ours.contains_key(*key) && !base.contains_key(*key))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            for (key, value) in ours {
                let merged = match (base.get(key), theirs.get(key)) {
                    (Some(base), Some(theirs)) => merge_edits(value, base, theirs),
                    (Some(base), None) if json_values_numerically_equal(value, base) => continue,
                    _ => value.clone(),
                };
                out.insert(key.clone(), merged);
            }
            JsonValue::Object(out)
        }
        (JsonValue::Array(ours), JsonValue::Array(base), JsonValue::Array(theirs)) => {
            merge_list_edits(ours, base, theirs)
        }
        _ => ours.clone(),
    }
}

fn merge_list_edits(ours: &[JsonValue], base: &[JsonValue], theirs: &[JsonValue]) -> JsonValue {
    // Two items may share a key (two `kern` features): the nth stands for the nth.
    fn keyed(list: &[JsonValue]) -> Vec<Option<(&str, usize)>> {
        let mut seen: HashMap<&str, usize> = HashMap::new();
        list.iter()
            .map(|item| {
                let key = list_item_key(item)?;
                let nth = seen.entry(key).or_default();
                *nth += 1;
                Some((key, *nth))
            })
            .collect()
    }
    let (our_keys, base_keys, their_keys) = (keyed(ours), keyed(base), keyed(theirs));
    fn by_key<'a>(keys: &[Option<(&'a str, usize)>]) -> HashMap<(&'a str, usize), usize> {
        let indexed = keys.iter().enumerate();
        indexed.filter_map(|(i, key)| Some(((*key)?, i))).collect()
    }
    let (base_index, their_index) = (by_key(&base_keys), by_key(&their_keys));
    let same_lengths = ours.len() == base.len() && base.len() == theirs.len();

    let mut out = Vec::with_capacity(ours.len());
    for (i, item) in ours.iter().enumerate() {
        let (base_at, their_at) = match our_keys[i] {
            Some(key) => (
                base_index.get(&key).copied(),
                their_index.get(&key).copied(),
            ),
            None if same_lengths => (Some(i), Some(i)),
            None => {
                let at = base
                    .iter()
                    .position(|other| json_values_numerically_equal(item, other));
                (at, at.filter(|_| base.len() == theirs.len()))
            }
        };
        match (base_at.map(|at| &base[at]), their_at.map(|at| &theirs[at])) {
            (Some(base), Some(theirs)) => out.push(merge_edits(item, base, theirs)),
            (Some(base), None)
                if our_keys[i].is_some() && json_values_numerically_equal(item, base) => {}
            _ => out.push(item.clone()),
        }
    }
    // Items another window added meanwhile.
    let ours_index = by_key(&our_keys);
    for (item, key) in theirs.iter().zip(&their_keys) {
        if key.is_some_and(|key| !base_index.contains_key(&key) && !ours_index.contains_key(&key)) {
            out.push(item.clone());
        }
    }
    JsonValue::Array(out)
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

    // Strip cloud-shard metadata key (`formatVersion`) so reconstructed glyph JSON
    // never leaks Y.Doc schema versioning into Babelfont exports.
    obj.remove(crate::drawing_geometry::GLYPH_FORMAT_VERSION_KEY);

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
        let topo = crate::drawing_geometry::decode_geometry_topology(&topo_raw)
            .map_err(|e| CoreError::Hydration(format!("Failed to parse geometryTopology: {e}")))?;
        let shapes = crate::drawing_geometry::reconstruct_shapes_from_geometry(
            &topo,
            &positions,
            &shape_data,
            false,
        )
        .map_err(|e| CoreError::Hydration(e.message().to_string()))?;
        obj.insert("shapes".to_string(), JsonValue::Array(shapes));
    }

    // Strip zero `offset` and empty `format_specific` so fallback JSON matches
    // `try_decode_glyph_map_typed` and `babelfont::Layer` serde parity.
    if obj
        .get(crate::drawing_geometry::DRAWING_OFFSET_KEY)
        .and_then(JsonValue::as_f64)
        == Some(0.0)
    {
        obj.remove(crate::drawing_geometry::DRAWING_OFFSET_KEY);
    }
    if obj
        .get("format_specific")
        .and_then(JsonValue::as_object)
        .is_some_and(|fs| fs.is_empty())
    {
        obj.remove("format_specific");
    }

    Ok(JsonValue::Object(obj))
}

pub fn sync_glyph_json_into_ymap(
    txn: &mut TransactionMut<'_>,
    glyph_map: &MapRef,
    glyph_json: &JsonValue,
) -> CoreResult<()> {
    sync_glyph_json_into_ymap_tracked(txn, glyph_map, glyph_json).map(|_| ())
}

pub fn sync_glyph_json_into_ymap_tracked(
    txn: &mut TransactionMut<'_>,
    glyph_map: &MapRef,
    glyph_json: &JsonValue,
) -> CoreResult<GlyphSyncReport> {
    if !glyph_json.is_object() {
        return Err(CoreError::Hydration("Glyph JSON is not an object".into()));
    }
    // CT-38: Compare with what the model reads from the stored glyph, so a push
    // only writes what this session edited.
    let stored = reconstruct_glyph_json(txn, glyph_map)?;
    let merged;
    let mut readable = stored.clone();
    round_glyph_integers(&mut readable);
    let glyph_json = match serde_json::from_value::<babelfont::Glyph>(readable) {
        Ok(read) => {
            let base = serde_json::to_value(&read).map_err(|e| {
                CoreError::Hydration(format!("Failed to serialize glyph '{}': {e}", read.name))
            })?;
            merged = merge_edits(glyph_json, &base, &stored);
            &merged
        }
        Err(_) => glyph_json,
    };
    if *glyph_json == stored {
        return Ok(GlyphSyncReport::default());
    }
    let obj = glyph_json.as_object().expect("a merged glyph is an object");
    let stored_drawings: HashMap<&str, &JsonValue> = stored["layers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|drawing| Some((drawing["id"].as_str()?, drawing)))
        .collect();

    let sv_root_before = txn.state_vector();
    let ds_root_before = txn.delete_set().clone();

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
    if obj.get("codepoints") != stored.get("codepoints")
        || glyph_map.get(txn, "codepoints").is_none()
    {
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
        crate::ydoc_write::sync_membership_ymap(
            txn,
            &cp_map,
            desired_cps.iter().map(String::as_str),
        );
    }

    // Layers map + layerOrder array
    crate::ydoc_write::ensure_glyph_offset_format_v2(txn, glyph_map);
    let layers_map = get_or_insert_child_map(txn, glyph_map, "layers");
    let mut root_changed =
        txn.state_vector() != sv_root_before || *txn.delete_set() != ds_root_before;

    let mut desired_layer_ids: Vec<String> = Vec::new();
    let mut desired_layer_set: HashSet<String> = HashSet::new();
    let mut changed_layer_ids: Vec<String> = Vec::new();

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
            if stored_drawings.get(lid.as_str()) == Some(&layer_val) {
                continue;
            }

            let existed = layers_map.get(txn, lid.as_str()).is_some();
            let sv_layer_before = txn.state_vector();
            let ds_layer_before = txn.delete_set().clone();
            let drawing_map = get_or_insert_child_map(txn, &layers_map, &lid);
            sync_drawing_json_into_ymap(txn, &drawing_map, &lid, lobj)?;
            let layer_changed = !existed
                || txn.state_vector() != sv_layer_before
                || *txn.delete_set() != ds_layer_before;
            if layer_changed {
                changed_layer_ids.push(lid);
            }
            if !existed {
                root_changed = true;
            }
        }
    }

    let sv_tail_before = txn.state_vector();
    let ds_tail_before = txn.delete_set().clone();
    // Remove deleted layers
    retain_ymap_keys(txn, &layers_map, |k| desired_layer_set.contains(k));

    // Update `layerOrder` in place (CT-25)
    diff_yarray_strings(txn, glyph_map, "layerOrder", &desired_layer_ids);
    if txn.state_vector() != sv_tail_before || *txn.delete_set() != ds_tail_before {
        root_changed = true;
    }

    Ok(GlyphSyncReport {
        changed_layer_ids,
        root_changed,
    })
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
    let offset_val = lobj
        .get(crate::drawing_geometry::DRAWING_OFFSET_KEY)
        .and_then(JsonValue::as_f64)
        .filter(|v| v.is_finite())
        .map(|v| if v == 0.0 { 0.0 } else { v })
        .unwrap_or(0.0);
    set_if_changed_any(
        txn,
        drawing_map,
        crate::drawing_geometry::DRAWING_OFFSET_KEY,
        Any::Number(offset_val),
    );

    // Scalar/plain drawing properties
    for (k, v) in lobj {
        if matches!(
            k.as_str(),
            "id" | "offset" | "shapes" | "anchors" | "guides" | "format_specific"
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

    // `format_specific` child Y.Map (defensively strip legacy drawingOffset key if present)
    let cleaned_fs_owned: Option<JsonValue> = lobj
        .get("format_specific")
        .and_then(JsonValue::as_object)
        .filter(|fs| fs.contains_key(crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY))
        .map(|fs| {
            let mut m = fs.clone();
            m.remove(crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY);
            JsonValue::Object(m)
        });
    reconcile_optional_format_specific_ymap(
        txn,
        drawing_map,
        cleaned_fs_owned.as_ref().or_else(|| lobj.get("format_specific")),
    );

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
    if drawing_map.get(txn, "shapes").is_some() {
        drawing_map.remove(txn, "shapes");
    }
    let has_prev_topo = drawing_map.get(txn, "geometryTopology").is_some();
    if shapes.is_empty() && !has_prev_topo {
        return Ok(());
    }
    // CT-64: Only canonicalize component transforms here; let `write_drawing_geometry` ->
    // `split_shapes_for_ydoc` assign missing shape/node IDs collision-free so inserting an
    // ID-less shape before an existing shape never collides with an existing ID.
    let mut stamped: Vec<JsonValue> = shapes.to_vec();
    for shape_val in &mut stamped {
        let Some(sobj) = shape_val.as_object_mut() else {
            continue;
        };
        if sobj.get("reference").is_some_and(JsonValue::is_string) {
            let norm_tf = crate::ydoc_write::canonical_component_transform(sobj.get("transform"));
            sobj.remove("tcenter");
            sobj.insert("transform".into(), norm_tf);
        }
    }
    let layer_id = drawing_map
        .get(txn, "id")
        .and_then(|v| match v {
            Value::Any(Any::String(s)) => Some(s.to_string()),
            _ => None,
        })
        .unwrap_or_else(|| "drawing".to_string());
    let client_id = txn.doc().client_id();
    crate::ydoc_write::write_drawing_geometry(txn, drawing_map, &layer_id, &stamped, client_id)
        .map_err(CoreError::Hydration)
}

fn read_yarray_strings(txn: &impl ReadTxn, map: &MapRef, key: &str) -> Vec<String> {
    match map.get(txn, key) {
        Some(Value::YArray(arr)) => arr
            .iter(txn)
            .filter_map(|v| match v {
                Value::Any(Any::String(s)) => Some(s.to_string()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn claim_unique_id(candidate: Option<String>, used_ids: &mut HashSet<String>) -> String {
    let mut id = candidate.unwrap_or_else(|| Uuid::new_v4().to_string());
    if !used_ids.insert(id.clone()) {
        id = Uuid::new_v4().to_string();
        used_ids.insert(id.clone());
    }
    id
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
    let existing_order = read_yarray_strings(txn, drawing_map, order_key);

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
        let candidate = iobj
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                iobj.get("name")
                    .and_then(|v| v.as_str())
                    .and_then(|n| existing_by_name.get(n).cloned())
            })
            .or_else(|| existing_order.get(idx).cloned());
        let item_id = claim_unique_id(candidate, &mut used_ids);
        next_order.push(item_id.clone());

        let item_map = get_or_insert_child_map(txn, &by_id, &item_id);
        set_if_changed_any(txn, &item_map, "id", Any::String(item_id.clone().into()));
        // CT-24: Remove keys omitted by serde (e.g. cleared anchor/guide name, color, format_specific).
        reconcile_ymap_from_json_object(txn, &item_map, iobj, Some("id"));
    }

    // Remove deleted entries
    retain_ymap_keys(txn, &by_id, |k| used_ids.contains(k));

    diff_yarray_strings(txn, drawing_map, order_key, &next_order);
}

fn serialize_font_header_fields(font: &Font) -> CoreResult<JsonMap<String, JsonValue>> {
    fn insert_header_field<T: serde::Serialize + ?Sized>(
        header: &mut JsonMap<String, JsonValue>,
        key: &str,
        val: &T,
    ) -> CoreResult<()> {
        let jv = serde_json::to_value(val)
            .map_err(|e| CoreError::Hydration(format!("Failed to serialize font.{key}: {e}")))?;
        header.insert(key.to_string(), jv);
        Ok(())
    }

    let mut header = JsonMap::with_capacity(15);
    header.insert("upm".to_string(), JsonValue::from(font.upm));
    insert_header_field(&mut header, "version", &font.version)?;
    insert_header_field(&mut header, "date", &font.date)?;
    insert_header_field(&mut header, "names", &font.names)?;
    insert_header_field(&mut header, "axes", &font.axes)?;
    insert_header_field(&mut header, "instances", &font.instances)?;
    insert_header_field(&mut header, "masters", &font.masters)?;
    insert_header_field(&mut header, "first_kern_groups", &font.first_kern_groups)?;
    insert_header_field(&mut header, "second_kern_groups", &font.second_kern_groups)?;
    insert_header_field(&mut header, "features", &font.features)?;
    // CT-110: Include optional font-level metadata fields so `stage_local_edits`
    // persists edits to them instead of silently dropping them.
    if let Some(note) = font.note.as_ref() {
        header.insert("note".to_string(), JsonValue::from(note.as_str()));
    }
    if !font.custom_ot_values.is_empty() {
        insert_header_field(&mut header, "custom_ot_values", &font.custom_ot_values)?;
    }
    if !font.cross_axis_mappings.is_empty() {
        insert_header_field(&mut header, "cross_axis_mappings", &font.cross_axis_mappings)?;
    }
    if !font.variation_sequences.is_empty() {
        let mut nested: JsonMap<String, JsonValue> = JsonMap::new();
        for ((selector, codepoint), glyph) in &font.variation_sequences {
            let entry = nested
                .entry(selector.to_string())
                .or_insert_with(|| JsonValue::Object(JsonMap::new()));
            if let Some(inner) = entry.as_object_mut() {
                inner.insert(codepoint.to_string(), JsonValue::from(glyph.as_str()));
            }
        }
        header.insert("variation_sequences".to_string(), JsonValue::Object(nested));
    }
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
            reconcile_ymap_from_json_object(txn, &child, desired, None);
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
        let existing_order = read_yarray_strings(txn, features_map, "featureOrder");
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

            let candidate = existing_by_tag
                .get_mut(tag_str)
                .and_then(|list| {
                    if list.is_empty() {
                        None
                    } else {
                        Some(list.remove(0))
                    }
                })
                .or_else(|| existing_order.get(idx).cloned());
            let fid = claim_unique_id(candidate, &mut used_ids);
            next_order.push(fid.clone());

            let entry_map = get_or_insert_child_map(txn, &by_id, &fid);
            set_if_changed_ytype(txn, &entry_map, "tag", tag_val);
            set_if_changed_ytype(txn, &entry_map, "code", code_val);
        }

        retain_ymap_keys(txn, &by_id, |k| used_ids.contains(k));

        diff_yarray_strings(txn, features_map, "featureOrder", &next_order);
    }
}

/// A stored kerning value as the model reads it.
fn kerning_value(stored: &JsonValue) -> Option<i64> {
    Some((stored.as_f64()? + 0.5).floor() as i64)
}

/// Every kerning pair of a font header by its Layout 2 key, `<station>|<l|r>|<pair>`.
fn kerning_by_key(header: &JsonValue) -> HashMap<String, i64> {
    let mut out = HashMap::new();
    for station in header["masters"].as_array().into_iter().flatten() {
        let id = station["id"].as_str().unwrap_or("");
        if id.is_empty() {
            continue;
        }
        for (field, dir) in [("kerning", 'l'), ("kerning_rtl", 'r')] {
            for (pair, value) in station[field].as_object().into_iter().flatten() {
                if let Some(value) = kerning_value(value) {
                    out.insert(format!("{id}|{dir}|{pair}"), value);
                }
            }
        }
    }
    out
}

fn kerning_doc_id(layout: &RoomLayout, key: &str) -> String {
    layout.kerning_doc_id(key.splitn(3, '|').nth(2).unwrap_or(key))
}

/// The `glyphOrder` to store, or `None` when this session didn’t change it.
/// Names stored for glyphs this session doesn’t hold yet stay in place.
fn merge_glyph_order(stored: &[String], ours: &[&str], removed: &[String]) -> Option<Vec<String>> {
    let held: HashSet<&str> = ours.iter().copied().collect();
    let mut seen = HashSet::new();
    let unchanged = stored
        .iter()
        .map(String::as_str)
        .filter(|name| held.contains(name) && seen.insert(*name))
        .eq(ours.iter().copied());
    let gone = |name: &String| removed.contains(name) && !held.contains(name.as_str());
    if unchanged && !stored.iter().any(gone) {
        return None;
    }
    let mut out: Vec<String> = ours.iter().map(|name| name.to_string()).collect();
    let mut at = 0;
    for name in stored {
        if held.contains(name.as_str()) {
            at = out
                .iter()
                .position(|other| other == name)
                .map_or(at, |i| i + 1);
        } else if !gone(name) {
            out.insert(at, name.clone());
            at += 1;
        }
    }
    Some(out)
}

fn sync_core_font_into_ymap(
    txn: &mut TransactionMut<'_>,
    font_map: &MapRef,
    font_obj: &JsonMap<String, JsonValue>,
    stored: &JsonValue,
    glyph_order: &[&str],
    is_layout2: bool,
    font: &Font,
    catalog_glyphs: &[(String, String)],
    id_by_name: &HashMap<String, String>,
    removed_shard_ids: &[String],
    removed_names: &[String],
) -> CoreResult<()> {
    // Scalar/object font metadata (nested objects/arrays written as Y.Map/Y.Array)
    for key in ["upm", "version", "date", "names", "axes", "instances"] {
        if let Some(v) = font_obj.get(key) {
            set_if_changed_ytype(txn, font_map, key, v);
        }
    }
    // CT-110: Sync or clear optional font-level metadata fields.
    for key in [
        "note",
        "custom_ot_values",
        "variation_sequences",
        "cross_axis_mappings",
    ] {
        if let Some(v) = font_obj.get(key) {
            set_if_changed_ytype(txn, font_map, key, v);
        } else if font_map.get(txn, key).is_some() {
            font_map.remove(txn, key);
        }
    }

    // CT-4: Layout 1 stores OpenType features directly on `font-core.features`
    if !is_layout2 {
        let feat_val = font_obj
            .get("features")
            .filter(|v| Some(*v) != stored.get("features"));
        if let Some(feat_val) = feat_val {
            let fmap = get_or_insert_child_map(txn, font_map, "features");
            sync_features_into_ymap(txn, &fmap, feat_val);
        }
    }

    // Masters (in Layout 2, kerning lives in `kerning:<n>` shards, not on masters)
    let stations = |header: Option<&JsonValue>| {
        let mut list = header.cloned().unwrap_or_default();
        for station in list.as_array_mut().into_iter().flatten() {
            // CT-16b: Room Layout 2 keeps kerning exclusively in
            // `kerning:<n>` shards; omit `kerning` / `kerning_rtl` keys
            // from `font-core.masters` (never write empty `{}` maps).
            if let Some(fields) = station.as_object_mut().filter(|_| is_layout2) {
                fields.remove("kerning");
                fields.remove("kerning_rtl");
            }
        }
        list
    };
    let desired = stations(font_obj.get("masters"));
    if desired.is_array() && desired != stations(stored.get("masters")) {
        set_if_changed_ytype(txn, font_map, "masters", &desired);
    }

    // Kern groups as membership maps
    for key in ["first_kern_groups", "second_kern_groups"] {
        if let Some(JsonValue::Object(groups)) = font_obj.get(key) {
            if stored.get(key) != font_obj.get(key) {
                let gmap = get_or_insert_child_map(txn, font_map, key);
                retain_ymap_keys(txn, &gmap, |k| groups.contains_key(k));
                for (gname, members) in groups {
                    if stored[key].get(gname) == Some(members) {
                        continue;
                    }
                    let mmap = get_or_insert_child_map(txn, &gmap, gname);
                    let desired: HashSet<String> = members
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    crate::ydoc_write::sync_membership_ymap(
                        txn,
                        &mmap,
                        desired.iter().map(String::as_str),
                    );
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
            );
        }
    }

    // Update `glyphOrder` in place (CT-25)
    if let Some(order) = merge_glyph_order(
        &read_yarray_strings(txn, font_map, "glyphOrder"),
        glyph_order,
        removed_names,
    ) {
        diff_yarray_strings(txn, font_map, "glyphOrder", &order);
    }

    // Update Layout 1 `glyphCatalog` if it exists in font-core (CT-26)
    if !is_layout2 && (!catalog_glyphs.is_empty() || !removed_shard_ids.is_empty()) {
        if let Some(Value::YMap(cat_map)) = font_map.get(txn, "glyphCatalog") {
            for (gid, gname) in catalog_glyphs {
                if let Some(glyph) = font.glyphs.get(gname.as_str()) {
                    sync_catalog_entry_into_ymap(txn, &cat_map, gid, glyph, id_by_name)?;
                }
            }
            for gid in removed_shard_ids {
                tombstone_catalog_entry(txn, &cat_map, gid)?;
            }
        }
    }

    Ok(())
}

// ── Low-Level yrs Type Conversion Helpers ───────────────────────────────────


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
        let anys: Vec<Any> = desired.iter().map(|s| Any::String(s.as_str().into())).collect();
        parent.insert(txn, key, ArrayPrelim::from(anys));
        return;
    };
    let next_vals: Vec<JsonValue> = desired.iter().map(|s| JsonValue::String(s.clone())).collect();
    let _ = crate::ydoc_write::diff_json_array(txn, &arr, &next_vals);
}

/// Write one catalog entry as `patchCloudOwnedGlyphs` does in the browser.
fn sync_catalog_entry_into_ymap(
    txn: &mut TransactionMut<'_>,
    catalog_map: &MapRef,
    gid: &str,
    glyph: &babelfont::Glyph,
    id_by_name: &HashMap<String, String>,
) -> CoreResult<()> {
    fn codepoint_set(stored: &JsonValue) -> std::collections::BTreeSet<u64> {
        match stored {
            JsonValue::Object(members) => {
                let on = members.iter().filter(|(_, on)| on.as_bool() != Some(false));
                on.filter_map(|(key, _)| key.parse().ok()).collect()
            }
            JsonValue::Array(list) => list.iter().filter_map(JsonValue::as_u64).collect(),
            _ => Default::default(),
        }
    }
    let (component_ids, _) = collect_typed_glyph_dep_edges(glyph, gid, id_by_name);
    let fresh = build_typed_glyph_catalog_entry_json(glyph, gid, component_ids);
    let stored = match catalog_map.get(txn, gid) {
        Some(Value::YMap(entry)) => ymap_to_json(txn, &entry),
        _ => {
            return ydoc_write::set_json_map_entry(txn, catalog_map, gid, &fresh)
                .map_err(CoreError::Hydration);
        }
    };
    // An entry that stores no `deleted` keeps doing so: writing `false` could
    // win over another window’s concurrent delete.
    let mut next = stored.as_object().cloned().unwrap_or_default();
    for key in [
        "glyphId",
        "name",
        "codepoints",
        "productionName",
        "exported",
        "componentIds",
    ] {
        match fresh.get(key) {
            Some(codepoints)
                if key == "codepoints"
                    && codepoint_set(codepoints) == codepoint_set(&stored[key]) => {}
            Some(value) => {
                next.insert(key.to_string(), value.clone());
            }
            None if stored[key].is_null() => {}
            None => {
                next.remove(key);
            }
        }
    }
    if stored["deleted"] == true {
        next.insert("deleted".to_string(), false.into());
        next.insert("generation".to_string(), next_generation(&stored));
    }
    write_catalog_entry(txn, catalog_map, gid, &stored, next)
}

fn next_generation(entry: &JsonValue) -> JsonValue {
    JsonValue::from(entry["generation"].as_u64().unwrap_or(0) + 1)
}

/// Mark a glyph deleted as `tombstoneCatalogEntry` does in the browser.
fn tombstone_catalog_entry(
    txn: &mut TransactionMut<'_>,
    catalog_map: &MapRef,
    gid: &str,
) -> CoreResult<()> {
    let stored = catalog_map
        .get(txn, gid)
        .map(|entry| yval_to_json(txn, entry));
    let stored = stored.unwrap_or_default();
    if stored["deleted"] == true {
        return Ok(());
    }
    let mut next = JsonMap::new();
    for (key, default) in [
        ("glyphId", Some(gid)),
        ("name", Some("")),
        ("productionName", None),
        ("latestGlyphRevision", Some("0")),
    ] {
        if let Some(value) = stored[key].as_str().or(default) {
            next.insert(key.to_string(), value.into());
        }
    }
    next.insert("codepoints".to_string(), serde_json::json!([]));
    next.insert("exported".to_string(), false.into());
    next.insert("deleted".to_string(), true.into());
    next.insert("generation".to_string(), next_generation(&stored));
    write_catalog_entry(txn, catalog_map, gid, &stored, next)
}

fn write_catalog_entry(
    txn: &mut TransactionMut<'_>,
    catalog_map: &MapRef,
    gid: &str,
    stored: &JsonValue,
    next: JsonMap<String, JsonValue>,
) -> CoreResult<()> {
    if stored.as_object() == Some(&next) {
        return Ok(());
    }
    match catalog_map.get(txn, gid) {
        Some(Value::YMap(entry)) => ydoc_path::replace_ymap_contents(txn, &entry, &next),
        _ => ydoc_write::set_json_map_entry(txn, catalog_map, gid, &JsonValue::Object(next)),
    }
    .map_err(CoreError::Hydration)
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

fn reconcile_ymap_from_json_object(
    txn: &mut TransactionMut<'_>,
    map: &MapRef,
    obj: &JsonMap<String, JsonValue>,
    skip_key: Option<&str>,
) {
    retain_ymap_keys(txn, map, |k| skip_key == Some(k) || obj.contains_key(k));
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
        reconcile_ymap_from_json_object(txn, &fs_map, fs_obj, None);
    } else if let Some(Value::YMap(fs_map)) = parent.get(txn, "format_specific") {
        // CT-24: Empty `format_specific` in place, preserving the Y.Map container.
        retain_ymap_keys(txn, &fs_map, |_| false);
    }
}

fn json_values_numerically_equal(a: &JsonValue, b: &JsonValue) -> bool {
    crate::ydoc_write::json_values_equal(a, b)
}

fn set_if_changed_any(txn: &mut TransactionMut<'_>, map: &MapRef, key: &str, value: Any) {
    let desired_json = any_to_json(&value);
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
            reconcile_ymap_from_json_object(txn, child_map, obj, None);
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
                        reconcile_ymap_from_json_object(txn, &elem_map, obj, None);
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

pub fn json_to_any(val: &JsonValue) -> Any {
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
        Value::Any(any) => any_to_json(&any),
        Value::YMap(m) => ymap_to_json(txn, &m),
        Value::YArray(a) => yarray_to_json(txn, &a),
        Value::YText(t) => {
            use yrs::GetString;
            JsonValue::String(t.get_string(txn))
        }
        _ => JsonValue::Null,
    }
}

pub(crate) fn any_to_json(any: &Any) -> JsonValue {
    match any {
        Any::Null | Any::Undefined => JsonValue::Null,
        Any::Bool(b) => JsonValue::Bool(*b),
        Any::Number(n) => {
            if n.is_finite()
                && n.fract() == 0.0
                && *n >= (i64::MIN as f64)
                && *n <= (i64::MAX as f64)
            {
                JsonValue::Number((*n as i64).into())
            } else {
                serde_json::Number::from_f64(*n)
                    .map(JsonValue::Number)
                    .unwrap_or(JsonValue::Null)
            }
        }
        Any::BigInt(i) => JsonValue::Number((*i).into()),
        Any::String(s) => JsonValue::String(s.to_string()),
        Any::Array(arr) => JsonValue::Array(arr.iter().map(any_to_json).collect()),
        Any::Map(map) => {
            let mut out = JsonMap::new();
            for (k, v) in map.iter() {
                out.insert(k.clone(), any_to_json(v));
            }
            JsonValue::Object(out)
        }
        Any::Buffer(buf) => JsonValue::Array(buf.iter().map(|&b| JsonValue::from(b)).collect()),
    }
}

/// Zero-allocation byte-counting `io::Write` sink for exact-capacity JSON encoding.
struct CountingWriter(usize);

impl std::io::Write for CountingWriter {
    #[inline]
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }

    #[inline]
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Serialize `val` into an exact-capacity `String` using a zero-alloc counting pass
/// followed by a single pre-sized write pass (eliminates `Vec` doubling reallocs).
pub fn to_json_string_presized<T: serde::Serialize + ?Sized>(
    val: &T,
) -> Result<String, serde_json::Error> {
    let mut counter = CountingWriter(0);
    serde_json::to_writer(&mut counter, val)?;
    let mut buf = Vec::with_capacity(counter.0);
    serde_json::to_writer(&mut buf, val)?;
    Ok(String::from_utf8(buf).expect("serde_json produces valid UTF-8"))
}

/// CW-71: Zero-DOM streaming `serde::Serialize` wrapper over a `yrs::MapRef`.
pub struct YMapJsonSer<'a, T: ReadTxn> {
    pub txn: &'a T,
    pub map: &'a MapRef,
}

impl<'a, T: ReadTxn> serde::Serialize for YMapJsonSer<'a, T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut entries: Vec<(&str, Value)> = self.map.iter(self.txn).collect();
        entries.sort_unstable_by_key(|(k, _)| *k);
        let mut out = serializer.serialize_map(Some(entries.len()))?;
        for (k, v) in entries {
            out.serialize_entry(k, &YValJsonSer { txn: self.txn, val: &v })?;
        }
        out.end()
    }
}

/// CW-71: Zero-DOM streaming `serde::Serialize` wrapper over a `yrs::ArrayRef`.
pub struct YArrayJsonSer<'a, T: ReadTxn> {
    pub txn: &'a T,
    pub arr: &'a yrs::ArrayRef,
}

impl<'a, T: ReadTxn> serde::Serialize for YArrayJsonSer<'a, T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut out = serializer.serialize_seq(Some(self.arr.len(self.txn) as usize))?;
        for v in self.arr.iter(self.txn) {
            out.serialize_element(&YValJsonSer { txn: self.txn, val: &v })?;
        }
        out.end()
    }
}

/// CW-71: Zero-DOM streaming `serde::Serialize` wrapper over a `yrs::types::Value`.
pub struct YValJsonSer<'a, T: ReadTxn> {
    pub txn: &'a T,
    pub val: &'a Value,
}

impl<'a, T: ReadTxn> serde::Serialize for YValJsonSer<'a, T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.val {
            Value::Any(any) => YAnyJsonSer(any).serialize(serializer),
            Value::YMap(m) => YMapJsonSer { txn: self.txn, map: m }.serialize(serializer),
            Value::YArray(a) => YArrayJsonSer { txn: self.txn, arr: a }.serialize(serializer),
            Value::YText(t) => {
                use yrs::GetString;
                serializer.serialize_str(&t.get_string(self.txn))
            }
            _ => serializer.serialize_unit(),
        }
    }
}

/// CW-71: Zero-DOM streaming `serde::Serialize` wrapper over a `yrs::Any`.
pub struct YAnyJsonSer<'a>(pub &'a Any);

impl<'a> serde::Serialize for YAnyJsonSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::{SerializeMap, SerializeSeq};
        match self.0 {
            Any::Null | Any::Undefined => serializer.serialize_unit(),
            Any::Bool(b) => serializer.serialize_bool(*b),
            Any::Number(n) => {
                if n.is_finite()
                    && n.fract() == 0.0
                    && *n >= (i64::MIN as f64)
                    && *n <= (i64::MAX as f64)
                {
                    serializer.serialize_i64(*n as i64)
                } else if let Some(num) = serde_json::Number::from_f64(*n) {
                    num.serialize(serializer)
                } else {
                    serializer.serialize_unit()
                }
            }
            Any::BigInt(i) => serializer.serialize_i64(*i),
            Any::String(s) => serializer.serialize_str(s.as_ref()),
            Any::Array(arr) => {
                let mut out = serializer.serialize_seq(Some(arr.len()))?;
                for item in arr.iter() {
                    out.serialize_element(&YAnyJsonSer(item))?;
                }
                out.end()
            }
            Any::Map(map) => {
                let mut entries: Vec<(&str, &Any)> =
                    map.iter().map(|(k, v)| (k.as_str(), v)).collect();
                entries.sort_unstable_by_key(|(k, _)| *k);
                let mut out = serializer.serialize_map(Some(entries.len()))?;
                for (k, v) in entries {
                    out.serialize_entry(k, &YAnyJsonSer(v))?;
                }
                out.end()
            }
            Any::Buffer(buf) => {
                let mut out = serializer.serialize_seq(Some(buf.len()))?;
                for &b in buf.iter() {
                    out.serialize_element(&b)?;
                }
                out.end()
            }
        }
    }
}

/// CW-71: Stream a `yrs::MapRef` directly to an exact-sized JSON `String` without
/// allocating an intermediate `serde_json::Value` DOM.
pub fn ymap_to_json_string<T: ReadTxn>(
    txn: &T,
    map: &MapRef,
) -> Result<String, serde_json::Error> {
    to_json_string_presized(&YMapJsonSer { txn, map })
}

/// CW-71: Stream a `yrs::ArrayRef` directly to an exact-sized JSON `String` without
/// allocating an intermediate `serde_json::Value` DOM.
pub fn yarray_to_json_string<T: ReadTxn>(
    txn: &T,
    arr: &yrs::ArrayRef,
) -> Result<String, serde_json::Error> {
    to_json_string_presized(&YArrayJsonSer { txn, arr })
}

#[cfg(test)]
mod cw71_streaming_json_tests {
    use super::*;
    use yrs::{Array, ArrayPrelim, Doc, Map, MapPrelim, TextPrelim, Transact};

    #[test]
    fn cw71_streaming_ymap_and_yarray_match_dom_byte_for_byte() {
        let doc = Doc::with_client_id(1);
        let map = doc.get_or_insert_map("root");
        let arr = doc.get_or_insert_array("list");
        {
            let mut txn = doc.transact_mut();
            map.insert(&mut txn, "z_null", Any::Null);
            map.insert(&mut txn, "a_bool", Any::Bool(true));
            map.insert(&mut txn, "int_float", Any::Number(42.0));
            map.insert(&mut txn, "frac_float", Any::Number(3.25));
            map.insert(&mut txn, "nan_float", Any::Number(f64::NAN));
            map.insert(&mut txn, "bigint", Any::BigInt(-9007199254740993));
            map.insert(&mut txn, "str", Any::String("hello \"world\"\n".into()));
            map.insert(&mut txn, "buf", Any::Buffer(vec![1u8, 2, 255].into()));
            let mut nested_any_map = HashMap::new();
            nested_any_map.insert("b".to_string(), Any::Number(2.0));
            nested_any_map.insert("a".to_string(), Any::String("x".into()));
            map.insert(&mut txn, "any_map", Any::Map(std::sync::Arc::new(nested_any_map)));
            map.insert(
                &mut txn,
                "any_arr",
                Any::Array(vec![Any::Undefined, Any::Bool(false), Any::Number(1.5)].into()),
            );
            let sub_map = map.insert(&mut txn, "sub_map", MapPrelim::<Any>::new());
            sub_map.insert(&mut txn, "k2", Any::Number(2.0));
            sub_map.insert(&mut txn, "k1", Any::String("v1".into()));
            let sub_arr = map.insert(&mut txn, "sub_arr", ArrayPrelim::<Vec<Any>, Any>::from(vec![]));
            sub_arr.push_back(&mut txn, Any::Number(10.0));
            let sub_text = map.insert(&mut txn, "sub_text", TextPrelim::new("feature liga {}"));
            let _ = sub_text;

            arr.push_back(&mut txn, Any::String("first".into()));
            let elem_map = arr.push_back(&mut txn, MapPrelim::<Any>::new());
            elem_map.insert(&mut txn, "zeta", Any::Number(9.0));
            elem_map.insert(&mut txn, "alpha", Any::Bool(false));
        }
        let txn = doc.transact();
        let expected_map = serde_json::to_string(&ymap_to_json(&txn, &map)).unwrap();
        let actual_map = ymap_to_json_string(&txn, &map).unwrap();
        assert_eq!(actual_map, expected_map);

        let expected_arr = serde_json::to_string(&yarray_to_json(&txn, &arr)).unwrap();
        let actual_arr = yarray_to_json_string(&txn, &arr).unwrap();
        assert_eq!(actual_arr, expected_arr);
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
    crate::ydoc_write::canonical_component_transform(v)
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
    if let Some(JsonValue::Array(layers)) = gobj.get_mut("layers") {
        let mut seen_layers = HashSet::with_capacity(layers.len());
        layers.retain_mut(|layer_val| {
            let Some(lobj) = layer_val.as_object_mut() else { return false };
            let lid = ensure_unique_json_id(lobj, &mut seen_layers);
            let _ = lid;
            let (mut used_s, mut used_n) = (HashSet::new(), HashSet::new());
            if let Some(JsonValue::Array(shapes)) = lobj.get_mut("shapes") {
                for sv in shapes.iter_mut() {
                    let Some(sobj) = sv.as_object_mut() else { continue };
                    if !sobj.contains_key("nodes") && !sobj.contains_key("reference") { continue; }
                    ensure_unique_json_id(sobj, &mut used_s);
                    if sobj.get("reference").is_some_and(JsonValue::is_string) {
            let norm_tf = crate::ydoc_write::canonical_component_transform(sobj.get("transform"));
            sobj.remove("tcenter");
            sobj.insert("transform".into(), norm_tf);
        }
        if let Some(JsonValue::Array(nodes)) = sobj.get_mut("nodes") {
                        for nv in nodes.iter_mut() {
                            if let Some(nobj) = nv.as_object_mut() {
                                ensure_unique_json_id(nobj, &mut used_n);
                            }
                        }
                    } else if sobj.contains_key("reference") {
                        let norm_tf = normalize_component_transform_json(sobj.get("transform"));
                        sobj.remove("tcenter");
                        sobj.insert("transform".to_string(), norm_tf);
                    }
                }
            }
            for fk in ["anchors", "guides"] {
                if let Some(JsonValue::Array(items)) = lobj.get_mut(fk) {
                    let mut seen = HashSet::with_capacity(items.len());
                    for item in items.iter_mut() {
                        if let Some(iobj) = item.as_object_mut() {
                            ensure_unique_json_id(iobj, &mut seen);
                        }
                    }
                }
            }
            true
        });
    }
    let doc = Doc::with_options(yrs::Options {
        client_id,
        skip_gc: false,
        ..Default::default()
    });
    let glyph_map = doc.get_or_insert_map("glyph");
    let mut txn = doc.transact_mut();
    ydoc_write::fill_glyph_ymap(&mut txn, &glyph_map, glyph_json)
        .map_err(CoreError::Hydration)?;
    Ok(crate::yjs_utils::encode_state_as_update_v1_presized(
        &txn,
        &yrs::StateVector::default(),
    ))
}

#[cfg(test)]
mod stage4b_tests {
    use super::*;

    #[test]
    fn ct2_encode_seed_shards_matches_full_seed_and_batches_buckets() {
        let base_font = || {
            serde_json::json!({
                "upm": 1000,
                "masters": [{
                    "id": "m1",
                    "name": {"dflt": "Regular"},
                    "location": {},
                    "kerning": {
                        "A": {"V": -50, "W": -30},
                        "T": {"o": -40}
                    }
                }],
                "glyphs": [
                    {
                        "id": "g-A",
                        "name": "A",
                        "category": "Base",
                        "exported": true,
                        "codepoints": [65],
                        "layers": [{"id": "m1", "width": 600, "master": {"type": "DefaultForMaster", "master": "m1"}, "shapes": []}]
                    },
                    {
                        "id": "g-V",
                        "name": "V",
                        "category": "Base",
                        "exported": true,
                        "codepoints": [86],
                        "layers": [{"id": "m1", "width": 600, "master": {"type": "DefaultForMaster", "master": "m1"}, "shapes": []}]
                    }
                ]
            })
        };

        let mut f1 = base_font();
        let (_state, full_shards) = CloudRoomState::seed_from_font_json(&mut f1, None).unwrap();
        let mut f2 = base_font();
        let stream_shards = encode_seed_shards_from_font_json(&mut f2, None).unwrap();

        let full_ids: Vec<&str> = full_shards.iter().map(|(id, _)| id.as_str()).collect();
        let stream_ids: Vec<&str> = stream_shards.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(stream_ids, full_ids);

        // Verify glyph shard decodes cleanly via decode_cloud_glyph_shard_for_hydrate.
        let glyph_a = stream_shards
            .iter()
            .find(|(id, _)| id == "glyph:g-A")
            .expect("glyph:g-A shard present");
        let hydrated = decode_cloud_glyph_shard_for_hydrate("g-A", &glyph_a.1).unwrap();
        assert_eq!(hydrated.stored_name.as_deref(), Some("A"));
        assert!(!hydrated.is_empty);

        // Verify kerning bucket has all 3 pairs.
        let kern_shard = stream_shards
            .iter()
            .find(|(id, _)| id == "kerning:0")
            .expect("kerning:0 shard present");
        let kdoc = Doc::new();
        {
            let mut txn = kdoc.transact_mut();
            let u = Update::decode_v1(&kern_shard.1).unwrap();
            txn.apply_update(u);
        }
        let ktxn = kdoc.transact();
        let kmap = ktxn.get_map("kerning").unwrap();
        assert_eq!(kmap.len(&ktxn), 3);
    }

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

        // Modify glyph A, font names, a station, and OpenType features
        font.glyphs.get_mut("A").unwrap().layers[0].width = 750.0;
        font.masters[0]
            .metrics
            .insert(babelfont::MetricType::Ascender, 811);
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

        // CT-159: Committing only one shard (`glyph:g-A`) before a mid-push failure
        // means a subsequent retry ONLY re-exports the still-uncommitted shards.
        state.commit_push_shard("glyph:g-A");
        let updates_after_partial = state
            .encode_push_updates(&font, &["A".to_string()], &[], true)
            .unwrap();
        assert!(
            !updates_after_partial.iter().any(|(id, _)| id == "glyph:g-A"),
            "CT-159: committed shard glyph:g-A must not be re-exported on retry"
        );
        assert!(updates_after_partial.iter().any(|(id, _)| id == "font-core"));
        assert!(updates_after_partial.iter().any(|(id, _)| id == "features"));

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
        assert_eq!(
            e3["codepoints"],
            serde_json::json!({ "65": true, "913": true })
        );
        assert_eq!(e3["exported"], false);
        assert_eq!(e3["deleted"], false);
        assert!(e3.get("productionName").is_none());
    }

    #[test]
    fn ct8_kerning_rebase_ignores_and_prunes_retired_shards() {
        let initial_masters = serde_json::json!([
            {
                "id": "M1",
                "name": {"dflt": "Light"},
                "location": {"wght": 100},
                "metrics": {},
                "guides": [],
                "format_specific": {}
            }
        ]);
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
            insert_json_as_ytype(&mut txn, &font_map, "masters", &initial_masters);
            font_map.insert(&mut txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
            let room_layout = txn.get_or_insert_map("layout");
            room_layout.insert(&mut txn, "version", Any::Number(2.0));
            room_layout.insert(&mut txn, "catalogBuckets", Any::Number(3.0));
            room_layout.insert(&mut txn, "kerningBuckets", Any::Number(3.0));
            room_layout.insert(&mut txn, "catalogBase", Any::Number(0.0));
            room_layout.insert(&mut txn, "kerningBase", Any::Number(0.0));
        }
        let old_kern_doc = Doc::with_options(yrs::Options::with_client_id(2));
        {
            let mut txn = old_kern_doc.transact_mut();
            let kmap = txn.get_or_insert_map("kerning");
            kmap.insert(&mut txn, "M1|l|a:l", Any::Number(-61.0));
        }
        let core_bytes = encode_ydoc_state(&core_doc);
        let old_kern_bytes = encode_ydoc_state(&old_kern_doc);
        let (mut state, font_before) = CloudRoomState::from_document_set(&[
            ("font-core", &core_bytes),
            ("kerning:0", &old_kern_bytes),
        ])
        .unwrap();
        assert_eq!(
            font_before.masters[0]
                .kerning
                .get(&(babelfont::SmolStr::from("a"), babelfont::SmolStr::from("l"))),
            Some(&-61)
        );

        // Rebase kerningBase 0 -> 3 with 6 buckets (kerning:3..8) and write -91 on kerning:3.
        let core_rebased = Doc::with_options(yrs::Options::with_client_id(3));
        {
            let mut txn = core_rebased.transact_mut();
            let u = Update::decode_v1(&core_bytes).unwrap();
            txn.apply_update(u);
            let room_layout = txn.get_or_insert_map("layout");
            room_layout.insert(&mut txn, "kerningBuckets", Any::Number(6.0));
            room_layout.insert(&mut txn, "kerningBase", Any::Number(3.0));
        }
        let new_kern_doc = Doc::with_options(yrs::Options::with_client_id(4));
        {
            let mut txn = new_kern_doc.transact_mut();
            let kmap = txn.get_or_insert_map("kerning");
            kmap.insert(&mut txn, "M1|l|a:l", Any::Number(-91.0));
        }
        let core_rebased_bytes = encode_ydoc_state(&core_rebased);
        let new_kern_bytes = encode_ydoc_state(&new_kern_doc);
        let font_after = state
            .apply_remote_updates(&[
                ("font-core", &core_rebased_bytes),
                ("kerning:3", &new_kern_bytes),
            ])
            .unwrap();
        assert_eq!(
            font_after.masters[0]
                .kerning
                .get(&(babelfont::SmolStr::from("a"), babelfont::SmolStr::from("l"))),
            Some(&-91),
            "CT-8: active kerning:3..8 must win over retired kerning:0"
        );
        assert!(
            !state.docs.contains_key("kerning:0"),
            "CT-8: retired kerning:0 shard must be pruned after kerningBase rebase"
        );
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

    #[test]
    fn ct5_sync_glyph_json_canonicalizes_component_transforms() {
        use babelfont::{Component, Glyph, Layer, LayerType, Shape};

        let mut glyph = Glyph::new("Aacute");
        glyph.exported = true;
        let mut layer = Layer::new(600.0);
        layer.id = Some("m1".to_string());
        layer.master = LayerType::DefaultForMaster("m1".to_string());

        // 1. Identity component: babelfont::DecomposedAffine skips all 5 default fields when serialized!
        let id_comp = Component {
            reference: "A".into(),
            ..Default::default()
        };
        // 2. Translated component: babelfont::DecomposedAffine only serializes `translation`, omitting scale/rotation/skew/order!
        let mut trans_comp = Component {
            reference: "acutecomb".into(),
            ..Default::default()
        };
        trans_comp.transform.translation = (278.0, 120.0);

        layer.shapes.push(Shape::Component(id_comp));
        layer.shapes.push(Shape::Component(trans_comp));
        glyph.layers.push(layer);

        let glyph_json = serde_json::to_value(&glyph).expect("serialize babelfont::Glyph");
        // Confirm serde omitted default fields before sync (proving the test covers the bug).
        let raw_shapes = glyph_json["layers"][0]["shapes"].as_array().unwrap();
        assert!(raw_shapes[0].get("transform").is_none() || raw_shapes[0]["transform"].as_object().map_or(true, |o| o.len() < 5));
        assert!(raw_shapes[1]["transform"].as_object().unwrap().len() < 5);

        let doc = Doc::with_client_id(7);
        {
            let mut txn = doc.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            sync_glyph_json_into_ymap(&mut txn, &gmap, &glyph_json).unwrap();
        }

        let txn = doc.transact();
        let gmap = txn.get_map("glyph").unwrap();
        let read_back = reconstruct_glyph_json(&txn, &gmap).expect("reconstruct_glyph_json");
        let shapes = read_back["layers"][0]["shapes"].as_array().unwrap();
        assert_eq!(shapes.len(), 2);

        for (idx, shape) in shapes.iter().enumerate() {
            let tf = shape
                .get("transform")
                .and_then(JsonValue::as_object)
                .unwrap_or_else(|| panic!("CT-5: component {idx} missing transform object"));
            assert_eq!(
                tf.len(),
                5,
                "CT-5: component {idx} transform must have all 5 canonical keys, got {:?}",
                tf
            );
            for key in ["translation", "scale", "rotation", "skew", "order"] {
                assert!(
                    tf.contains_key(key),
                    "CT-5: component {idx} transform missing key {key}"
                );
            }
        }
        let t0 = shapes[0]["transform"]["translation"].as_array().unwrap();
        assert_eq!(
            (t0[0].as_f64().unwrap(), t0[1].as_f64().unwrap()),
            (0.0, 0.0)
        );
        let t1 = shapes[1]["transform"]["translation"].as_array().unwrap();
        assert_eq!(
            (t1[0].as_f64().unwrap(), t1[1].as_f64().unwrap()),
            (278.0, 120.0)
        );
    }

    #[test]
    fn ct6_layer_order_preserved_across_delete_and_reverse_order_undo() {
        let doc = Doc::with_client_id(11);
        let make_drawing = |id: &str| {
            serde_json::json!({
                "id": id,
                "width": 500,
                "master": { "type": "DefaultForMaster", "master": "m1" },
                "shapes": [],
                "anchors": [],
                "guides": []
            })
        };

        // 1. Insert 3 drawings with reverse-lexicographical IDs via set_ypath.
        {
            let mut txn = doc.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            gmap.insert(&mut txn, "name", Any::String("A".into()));
            gmap.insert(&mut txn, "layers", MapPrelim::<Any>::new());
            for id in ["z-rule1", "m-rule2", "a-rule3"] {
                let d = make_drawing(id);
                crate::ydoc_path::set_ypath(
                    &mut txn,
                    &gmap,
                    &[serde_json::json!("layers"), serde_json::json!(id)],
                    Some(&d),
                    false,
                )
                .unwrap();
            }
        }

        // 2. Delete "m-rule2" and "a-rule3".
        {
            let mut txn = doc.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            for id in ["m-rule2", "a-rule3"] {
                crate::ydoc_path::delete_ypath(
                    &mut txn,
                    &gmap,
                    &[serde_json::json!("layers"), serde_json::json!(id)],
                )
                .unwrap();
            }
        }

        // 3. Re-insert "a-rule3" first, then "m-rule2" (simulating reverse-order undo).
        {
            let mut txn = doc.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            for id in ["a-rule3", "m-rule2"] {
                let d = make_drawing(id);
                crate::ydoc_path::set_ypath(
                    &mut txn,
                    &gmap,
                    &[serde_json::json!("layers"), serde_json::json!(id)],
                    Some(&d),
                    false,
                )
                .unwrap();
            }
        }

        // 4. Read back and assert exact original insertion order ["z-rule1", "m-rule2", "a-rule3"].
        let txn = doc.transact();
        let gmap = txn.get_map("glyph").unwrap();
        let read_back = reconstruct_glyph_json(&txn, &gmap).expect("reconstruct_glyph_json");
        let layer_ids: Vec<&str> = read_back["layers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| l["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            layer_ids,
            vec!["z-rule1", "m-rule2", "a-rule3"],
            "CT-6: undo must restore drawings in original layerOrder, not lexicographical UUID order"
        );
    }

    #[test]
    fn pm11b_set_drawing_node_positions_matches_individual_set_ypath_calls() {
        let make_initial_doc = || {
            let doc = Doc::with_client_id(42);
            let nodes: Vec<serde_json::Value> = (0..50)
                .map(|i| {
                    serde_json::json!({
                        "x": i as f64 * 10.0,
                        "y": i as f64 * 5.0,
                        "nodetype": if i == 0 { "Line" } else { "Line" }
                    })
                })
                .collect();
            let drawing = serde_json::json!({
                "id": "d1",
                "width": 600,
                "master": { "type": "DefaultForMaster", "master": "m1" },
                "shapes": [
                    {
                        "id": "p1",
                        "nodes": nodes,
                        "closed": true
                    }
                ],
                "anchors": [],
                "guides": []
            });
            {
                let mut txn = doc.transact_mut();
                let gmap = txn.get_or_insert_map("glyph");
                gmap.insert(&mut txn, "name", Any::String("A".into()));
                gmap.insert(&mut txn, "layers", MapPrelim::<Any>::new());
                crate::ydoc_path::set_ypath(
                    &mut txn,
                    &gmap,
                    &[serde_json::json!("layers"), serde_json::json!("d1")],
                    Some(&drawing),
                    false,
                )
                .unwrap();
            }
            doc
        };

        let doc_single = make_initial_doc();
        let doc_batch = Doc::with_client_id(42);
        {
            let update = doc_single
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default());
            let mut txn = doc_batch.transact_mut();
            txn.apply_update(yrs::Update::decode_v1(&update).unwrap());
        }

        // Read the 50 generated node IDs from `nodePositionsById`.
        let node_ids: Vec<String> = {
            let txn = doc_single.transact();
            let gmap = txn.get_map("glyph").unwrap();
            let Value::YMap(layers) = gmap.get(&txn, "layers").unwrap() else {
                panic!("layers must be YMap");
            };
            let Value::YMap(dmap) = layers.get(&txn, "d1").unwrap() else {
                panic!("d1 must be YMap");
            };
            let Value::YMap(pos_map) = dmap.get(&txn, "nodePositionsById").unwrap() else {
                panic!("nodePositionsById must be YMap");
            };
            let mut ids: Vec<String> = pos_map.keys(&txn).map(str::to_string).collect();
            ids.sort();
            ids
        };
        assert_eq!(node_ids.len(), 50);

        let updates: Vec<(String, serde_json::Value)> = node_ids
            .iter()
            .enumerate()
            .map(|(i, id)| {
                let packed = format!("{} {}", (i as f64) * 10.0 + 12.5, (i as f64) * 5.0 - 7.25);
                (id.clone(), serde_json::Value::String(packed))
            })
            .collect();

        // 1. Apply 50 updates individually via `set_ypath` (50 separate transactions).
        for (node_id, val) in &updates {
            let mut txn = doc_single.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            let late = crate::ydoc_path::set_ypath(
                &mut txn,
                &gmap,
                &[
                    serde_json::json!("layers"),
                    serde_json::json!("d1"),
                    serde_json::json!("nodePositionsById"),
                    serde_json::json!(node_id),
                ],
                Some(val),
                false,
            )
            .unwrap();
            assert!(late.is_empty());
        }

        // 2. Apply all 50 updates in a single transaction via `set_drawing_node_positions`.
        {
            let mut txn = doc_batch.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            let late = crate::ydoc_path::set_drawing_node_positions(&mut txn, &gmap, "d1", &updates)
                .unwrap();
            assert!(late.is_empty());
        }

        // 3. Compare reconstructed glyph JSON AND raw `nodePositionsById` map state.
        let (json_single, raw_single) = {
            let txn = doc_single.transact();
            let gmap = txn.get_map("glyph").unwrap();
            let glyph_json = reconstruct_glyph_json(&txn, &gmap).unwrap();
            let Value::YMap(layers) = gmap.get(&txn, "layers").unwrap() else {
                panic!();
            };
            let Value::YMap(dmap) = layers.get(&txn, "d1").unwrap() else {
                panic!();
            };
            let pos_val = dmap.get(&txn, "nodePositionsById").unwrap();
            (glyph_json, crate::ydoc_path::yval_to_prelim_json(&txn, pos_val))
        };
        let (json_batch, raw_batch) = {
            let txn = doc_batch.transact();
            let gmap = txn.get_map("glyph").unwrap();
            let glyph_json = reconstruct_glyph_json(&txn, &gmap).unwrap();
            let Value::YMap(layers) = gmap.get(&txn, "layers").unwrap() else {
                panic!();
            };
            let Value::YMap(dmap) = layers.get(&txn, "d1").unwrap() else {
                panic!();
            };
            let pos_val = dmap.get(&txn, "nodePositionsById").unwrap();
            (glyph_json, crate::ydoc_path::yval_to_prelim_json(&txn, pos_val))
        };
        assert_eq!(raw_batch, raw_single);
        assert_eq!(json_batch, json_single);

        // 4. Edge cases: empty batch succeeds; missing drawing returns MISSING_DRAWING;
        //    invalid packed value fails atomically without mutating earlier entries.
        {
            let mut txn = doc_batch.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            assert!(
                crate::ydoc_path::set_drawing_node_positions(&mut txn, &gmap, "d1", &[])
                    .unwrap()
                    .is_empty()
            );
            let missing_err = crate::ydoc_path::set_drawing_node_positions(
                &mut txn,
                &gmap,
                "no-such-drawing",
                &updates[..1],
            )
            .unwrap_err();
            assert!(
                missing_err.starts_with("MISSING_DRAWING:"),
                "unexpected error: {missing_err}"
            );

            let bad_batch = vec![
                (node_ids[0].clone(), serde_json::json!("999 999")),
                (node_ids[1].clone(), serde_json::json!("not-a-coord")),
            ];
            let type_err = crate::ydoc_path::set_drawing_node_positions(
                &mut txn, &gmap, "d1", &bad_batch,
            )
            .unwrap_err();
            assert!(type_err.starts_with("TYPE:"), "unexpected error: {type_err}");
        }

        // Confirm atomic rollback/no-write on invalid batch: node_ids[0] is still unchanged.
        let raw_after_err = {
            let txn = doc_batch.transact();
            let gmap = txn.get_map("glyph").unwrap();
            let Value::YMap(layers) = gmap.get(&txn, "layers").unwrap() else {
                panic!();
            };
            let Value::YMap(dmap) = layers.get(&txn, "d1").unwrap() else {
                panic!();
            };
            crate::ydoc_path::yval_to_prelim_json(&txn, dmap.get(&txn, "nodePositionsById").unwrap())
        };
        assert_eq!(raw_after_err, raw_single);
    }

    #[test]
    fn ct9_rebase_migrates_pending_kerning_and_catalog_edits_and_prunes_retired_shards() {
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
                    "metrics": {},
                    "kerning": {},
                    "guides": []
                }]),
            );
            font_map.insert(
                &mut txn,
                "glyphOrder",
                ArrayPrelim::from([Any::String("A".into()), Any::String("V".into())]),
            );
            let layout_map = txn.get_or_insert_map("layout");
            layout_map.insert(&mut txn, "version", Any::Number(2.0));
            layout_map.insert(&mut txn, "catalogBuckets", Any::Number(1.0));
            layout_map.insert(&mut txn, "kerningBuckets", Any::Number(1.0));
            layout_map.insert(&mut txn, "catalogBase", Any::Number(0.0));
            layout_map.insert(&mut txn, "kerningBase", Any::Number(0.0));
        }
        let core_bytes = encode_ydoc_state(&core_doc);

        let mut g_a_json = serde_json::json!({
            "name": "A", "exported": true, "category": "Base", "codepoints": [65],
            "layers": [{"id": "m1", "width": 600, "master": {"type": "DefaultForMaster", "master": "m1"}, "shapes": [], "anchors": [], "guides": []}]
        });
        let g_a_bytes = encode_glyph_json_to_ydoc_v1(&mut g_a_json, 2).unwrap();
        let mut g_v_json = serde_json::json!({
            "name": "V", "exported": true, "category": "Base", "codepoints": [86],
            "layers": [{"id": "m1", "width": 600, "master": {"type": "DefaultForMaster", "master": "m1"}, "shapes": [], "anchors": [], "guides": []}]
        });
        let g_v_bytes = encode_glyph_json_to_ydoc_v1(&mut g_v_json, 3).unwrap();

        let cat0 = Doc::with_client_id(4);
        {
            let mut txn = cat0.transact_mut();
            let cmap = txn.get_or_insert_map("catalog");
            cmap.insert(&mut txn, "g-A", MapPrelim::from([("name".to_string(), Any::String("A".into()))]));
            cmap.insert(&mut txn, "g-V", MapPrelim::from([("name".to_string(), Any::String("V".into()))]));
        }
        let cat0_bytes = encode_ydoc_state(&cat0);

        let kern0 = Doc::with_client_id(5);
        {
            let mut txn = kern0.transact_mut();
            let kmap = txn.get_or_insert_map("kerning");
            kmap.insert(&mut txn, "m1|l|A:V", Any::Number(-40.0));
        }
        let kern0_bytes = encode_ydoc_state(&kern0);

        let (mut state, mut font) = CloudRoomState::from_document_set(&[
            ("font-core", &core_bytes),
            ("catalog:0", &cat0_bytes),
            ("kerning:0", &kern0_bytes),
            ("glyph:g-A", &g_a_bytes),
            ("glyph:g-V", &g_v_bytes),
        ])
        .unwrap();

        // Stage an uncommitted local kerning edit (-40 -> -75) and local glyph deletion (V) on base=0 shards.
        font.masters[0].kerning.insert(("A".into(), "V".into()), -75);
        font.glyphs.0.retain(|g| g.name.as_str() != "V");
        state
            .stage_local_edits(&font, &[], &["V".to_string()], true)
            .unwrap();
        assert!(state.pending_base_sv.contains_key("kerning:0"));
        assert!(state.pending_base_sv.contains_key("catalog:0"));

        // Remote rebases roomLayout to catalogBase=1, kerningBase=1 and seeds catalog:1 + kerning:1.
        let remote_core = hydrate_ydoc_from_updates(&[&core_bytes]).unwrap();
        {
            let mut txn = remote_core.transact_mut();
            let rl = txn.get_or_insert_map("layout");
            rl.insert(&mut txn, "catalogBase", Any::Number(1.0));
            rl.insert(&mut txn, "kerningBase", Any::Number(1.0));
        }
        let remote_core_bytes = encode_ydoc_state(&remote_core);

        let cat1 = Doc::with_client_id(14);
        {
            let mut txn = cat1.transact_mut();
            let cmap = txn.get_or_insert_map("catalog");
            cmap.insert(&mut txn, "g-A", MapPrelim::from([("name".to_string(), Any::String("A".into()))]));
            cmap.insert(&mut txn, "g-V", MapPrelim::from([("name".to_string(), Any::String("V".into()))]));
        }
        let cat1_bytes = encode_ydoc_state(&cat1);

        let kern1 = Doc::with_client_id(15);
        {
            let mut txn = kern1.transact_mut();
            let kmap = txn.get_or_insert_map("kerning");
            kmap.insert(&mut txn, "m1|l|A:V", Any::Number(-40.0));
        }
        let kern1_bytes = encode_ydoc_state(&kern1);

        let merged_font = state
            .apply_remote_updates(&[
                ("font-core", &remote_core_bytes),
                ("catalog:1", &cat1_bytes),
                ("kerning:1", &kern1_bytes),
            ])
            .unwrap();

        // Retired shards must be pruned from both `docs` and `pending_base_sv`.
        assert!(!state.docs.contains_key("kerning:0"));
        assert!(!state.docs.contains_key("catalog:0"));
        assert!(!state.pending_base_sv.contains_key("kerning:0"));
        assert!(!state.pending_base_sv.contains_key("catalog:0"));
        // Active rebased shards must have received the migrated local edits and pending_base_sv entries.
        assert!(state.pending_base_sv.contains_key("kerning:1"));
        assert!(state.pending_base_sv.contains_key("catalog:1"));
        assert_eq!(
            merged_font.masters[0]
                .kerning
                .get(&("A".into(), "V".into()))
                .copied(),
            Some(-75),
            "CT-9: migrated local kerning edit must survive rebase"
        );
        assert!(
            merged_font.glyphs.get("V").is_none(),
            "CT-9: migrated local catalog tombstone must survive rebase"
        );
    }

    #[test]
    fn ct15_rebase_ignores_historical_deletions_and_preserves_remote_edits() {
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
                    "metrics": {},
                    "kerning": {},
                    "guides": []
                }]),
            );
            font_map.insert(
                &mut txn,
                "glyphOrder",
                ArrayPrelim::from([Any::String("A".into()), Any::String("V".into())]),
            );
            let layout_map = txn.get_or_insert_map("layout");
            layout_map.insert(&mut txn, "version", Any::Number(2.0));
            layout_map.insert(&mut txn, "catalogBuckets", Any::Number(1.0));
            layout_map.insert(&mut txn, "kerningBuckets", Any::Number(1.0));
            layout_map.insert(&mut txn, "catalogBase", Any::Number(0.0));
            layout_map.insert(&mut txn, "kerningBase", Any::Number(0.0));
        }
        let core_bytes = encode_ydoc_state(&core_doc);

        // kerning:0 has a historical deletion of A:W BEFORE the client opens the room!
        let kern0 = Doc::with_client_id(5);
        {
            let mut txn = kern0.transact_mut();
            let kmap = txn.get_or_insert_map("kerning");
            kmap.insert(&mut txn, "m1|l|A:V", Any::Number(-40.0));
            kmap.insert(&mut txn, "m1|l|A:W", Any::Number(-20.0));
        }
        {
            let mut txn = kern0.transact_mut();
            let kmap = txn.get_or_insert_map("kerning");
            kmap.remove(&mut txn, "m1|l|A:W");
        }
        let kern0_bytes = encode_ydoc_state(&kern0);

        let (mut state, mut font) = CloudRoomState::from_document_set(&[
            ("font-core", &core_bytes),
            ("kerning:0", &kern0_bytes),
        ])
        .unwrap();

        // Locally edit ONLY A:V (-40 -> -65); A:W was already historically deleted.
        font.masters[0].kerning.insert(("A".into(), "V".into()), -65);
        state.stage_local_edits(&font, &[], &[], true).unwrap();

        // Remote rebases kerningBase=1 and concurrently re-adds A:W = -90 on kerning:1!
        let remote_core = hydrate_ydoc_from_updates(&[&core_bytes]).unwrap();
        {
            let mut txn = remote_core.transact_mut();
            let rl = txn.get_or_insert_map("layout");
            rl.insert(&mut txn, "kerningBase", Any::Number(1.0));
        }
        let remote_core_bytes = encode_ydoc_state(&remote_core);

        let kern1 = Doc::with_client_id(15);
        {
            let mut txn = kern1.transact_mut();
            let kmap = txn.get_or_insert_map("kerning");
            kmap.insert(&mut txn, "m1|l|A:V", Any::Number(-40.0));
            kmap.insert(&mut txn, "m1|l|A:W", Any::Number(-90.0));
        }
        let kern1_bytes = encode_ydoc_state(&kern1);

        let merged_font = state
            .apply_remote_updates(&[
                ("font-core", &remote_core_bytes),
                ("kerning:1", &kern1_bytes),
            ])
            .unwrap();

        assert_eq!(
            merged_font.masters[0].kerning.get(&("A".into(), "V".into())).copied(),
            Some(-65),
            "CT-15: local edit to A:V must migrate to kerning:1"
        );
        assert_eq!(
            merged_font.masters[0].kerning.get(&("A".into(), "W".into())).copied(),
            Some(-90),
            "CT-15: historical deletion of A:W on kerning:0 must NOT clobber remote A:W=-90 on kerning:1"
        );
    }

    #[test]
    fn ct29_layout2_hydrate_replaces_legacy_font_core_kerning_even_when_empty() {
        let core_doc = Doc::with_client_id(2901);
        {
            let mut txn = core_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            insert_json_as_ytype(&mut txn, &font_map, "upm", &serde_json::json!(1000));
            insert_json_as_ytype(&mut txn, &font_map, "version", &serde_json::json!([1, 0]));
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "date",
                &serde_json::json!("2026-01-01 00:00:00 +00:00"),
            );
            insert_json_as_ytype(&mut txn, &font_map, "names", &serde_json::json!({}));
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "masters",
                &serde_json::json!([{
                    "id": "m1",
                    "name": {"dflt": "Regular"},
                    "location": {},
                    "metrics": {},
                    "kerning": { "A\x1fV": -70 },
                    "guides": []
                }]),
            );
            let layout_map = txn.get_or_insert_map("layout");
            layout_map.insert(&mut txn, "version", Any::Number(2.0));
            layout_map.insert(&mut txn, "catalogBuckets", Any::Number(1.0));
            layout_map.insert(&mut txn, "kerningBuckets", Any::Number(1.0));
            layout_map.insert(&mut txn, "catalogBase", Any::Number(0.0));
            layout_map.insert(&mut txn, "kerningBase", Any::Number(0.0));
        }
        let core_bytes = encode_ydoc_state(&core_doc);
        let kern_doc = Doc::with_client_id(2902);
        let kern_bytes = encode_ydoc_state(&kern_doc);

        let (_state, font) = CloudRoomState::from_document_set(&[
            ("font-core", &core_bytes),
            ("kerning:0", &kern_bytes),
        ])
        .expect("hydrate Layout 2 room");
        assert!(
            font.masters[0].kerning.is_empty(),
            "CT-29: Layout 2 empty kerning:0 must replace legacy font-core kerning, not merge onto it"
        );
    }

    #[test]
    fn ct31_layout2_hydrate_ignores_legacy_font_core_glyph_catalog_tombstones() {
        let core_doc = Doc::with_client_id(3101);
        {
            let mut txn = core_doc.transact_mut();
            let font_map = txn.get_or_insert_map("font");
            insert_json_as_ytype(&mut txn, &font_map, "upm", &serde_json::json!(1000));
            insert_json_as_ytype(&mut txn, &font_map, "version", &serde_json::json!([1, 0]));
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "date",
                &serde_json::json!("2026-01-01 00:00:00 +00:00"),
            );
            insert_json_as_ytype(&mut txn, &font_map, "names", &serde_json::json!({}));
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "masters",
                &serde_json::json!([{
                    "id": "m1",
                    "name": {"dflt": "Regular"},
                    "location": {},
                    "metrics": {},
                    "kerning": {},
                    "guides": []
                }]),
            );
            // Legacy font-core.glyphCatalog carries a stale tombstone for g-live.
            insert_json_as_ytype(
                &mut txn,
                &font_map,
                "glyphCatalog",
                &serde_json::json!({ "g-live": { "deleted": true } }),
            );
            let layout_map = txn.get_or_insert_map("layout");
            layout_map.insert(&mut txn, "version", Any::Number(2.0));
            layout_map.insert(&mut txn, "catalogBuckets", Any::Number(1.0));
            layout_map.insert(&mut txn, "kerningBuckets", Any::Number(1.0));
            layout_map.insert(&mut txn, "catalogBase", Any::Number(0.0));
            layout_map.insert(&mut txn, "kerningBase", Any::Number(0.0));
        }
        let core_bytes = encode_ydoc_state(&core_doc);

        let cat_doc = Doc::with_client_id(3102);
        {
            let mut txn = cat_doc.transact_mut();
            let cat_map = txn.get_or_insert_map("catalog");
            insert_json_as_ytype(
                &mut txn,
                &cat_map,
                "g-live",
                &serde_json::json!({ "name": "A", "exported": true }),
            );
        }
        let cat_bytes = encode_ydoc_state(&cat_doc);

        let mut glyph_val = serde_json::json!({
            "name": "A",
            "category": "Base",
            "codepoints": [65],
            "exported": true,
            "layers": [{
                "id": "m1",
                "width": 500.0,
                "master": {"type": "DefaultForMaster", "master": "m1"},
                "shapes": [],
                "anchors": [],
                "guides": []
            }]
        });
        let glyph_bytes = encode_glyph_json_to_ydoc_v1(&mut glyph_val, 3103).unwrap();

        let (_state, font) = CloudRoomState::from_document_set(&[
            ("font-core", &core_bytes),
            ("catalog:0", &cat_bytes),
            ("glyph:g-live", &glyph_bytes),
        ])
        .expect("hydrate Layout 2 room");
        assert!(
            font.glyphs.get("A").is_some(),
            "CT-31: Layout 2 hydration must ignore legacy font-core.glyphCatalog tombstones"
        );
    }

    /// A Layout 2 room for glyphs `A` (outline) and `B` (component of `A`),
    /// with stations `m1` and `m2`.
    fn two_glyph_room() -> (CloudRoomState, Vec<(String, Vec<u8>)>) {
        let layer = |id: &str, shapes: JsonValue| {
            serde_json::json!({
                "id": id, "width": 500, "shapes": shapes,
                "master": { "type": "DefaultForMaster", "master": id },
                "anchors": [{ "id": format!("a{id}"), "name": "top", "x": 250, "y": 700 }],
                "guides": [{ "id": format!("g{id}"), "name": "g", "pos": { "x": 10, "y": 20, "angle": 30 } }]
            })
        };
        let path = |id: &str| {
            serde_json::json!([{ "id": format!("p{id}"), "closed": true, "nodes": [
                { "id": format!("{id}n0"), "x": 0, "y": 0, "nodetype": "Line" },
                { "id": format!("{id}n1"), "x": 100, "y": 0, "nodetype": "Line" },
                { "id": format!("{id}n2"), "x": 50, "y": 700, "nodetype": "Line" }
            ] }])
        };
        let component =
            |id: &str| serde_json::json!([{ "id": format!("c{id}"), "reference": "A" }]);
        let station = |id: &str, kerning: JsonValue| {
            serde_json::json!({
                "id": id, "name": { "dflt": id }, "location": {},
                "metrics": { "Ascender": 800 }, "kerning": kerning,
                "guides": [{ "id": format!("mg{id}"), "pos": { "x": 0, "y": 5 } }]
            })
        };
        let font: Font = serde_json::from_value(serde_json::json!({
            "upm": 1000, "version": [1, 0], "date": "2026-01-01T00:00:00Z",
            "axes": [], "instances": [], "names": { "family_name": { "dflt": "T" } },
            "masters": [station("m1", serde_json::json!({ "A:A": -20 })), station("m2", serde_json::json!({}))],
            "features": { "classes": { "X": { "code": "A" } }, "prefixes": {}, "features": [["kern", { "code": "# k" }]] },
            "glyphs": [
                { "name": "A", "category": "Base", "codepoints": [65], "exported": true,
                  "layers": [layer("m1", path("m1")), layer("m2", path("m2"))] },
                { "name": "B", "category": "Base", "codepoints": [66], "exported": true,
                  "layers": [layer("m1", component("m1")), layer("m2", component("m2"))] }
            ]
        }))
        .unwrap();
        CloudRoomState::seed_from_font(&font, None).unwrap()
    }

    fn reopen(state: &CloudRoomState) -> (CloudRoomState, Font) {
        let bytes: Vec<(String, Vec<u8>)> = state
            .docs
            .iter()
            .map(|(id, doc)| (id.clone(), encode_ydoc_state(doc)))
            .collect();
        let refs: Vec<(&str, &[u8])> = bytes
            .iter()
            .map(|(id, b)| (id.as_str(), b.as_slice()))
            .collect();
        CloudRoomState::from_document_set(&refs).unwrap()
    }

    fn root_json(state: &CloudRoomState, doc_id: &str, root: &str) -> JsonValue {
        let map = state.docs[doc_id].get_or_insert_map(root);
        let txn = state.docs[doc_id].transact();
        ymap_to_json(&txn, &map)
    }

    /// Write `value` at `path` below `root` as a browser would.
    fn browser_set(
        state: &CloudRoomState,
        doc_id: &str,
        root: &str,
        path: &[&str],
        value: JsonValue,
    ) {
        let doc = &state.docs[doc_id];
        let mut txn = doc.transact_mut();
        let mut map = txn.get_or_insert_map(root);
        for key in &path[..path.len() - 1] {
            map = match map.get(&txn, key) {
                Some(Value::YMap(child)) => child,
                Some(Value::YArray(items)) => match items.get(&txn, 0) {
                    Some(Value::YMap(child)) => child,
                    _ => panic!("{key} holds no map"),
                },
                _ => panic!("no {key} in {path:?}"),
            };
        }
        insert_json_as_ytype(&mut txn, &map, path[path.len() - 1], &value);
    }

    #[test]
    fn ct38_push_leaves_every_untouched_drawing_and_glyph_field_alone() {
        let m2 = ["layers", "m2"];
        let cases: Vec<(&str, Vec<&str>, JsonValue)> = vec![
            ("A", vec!["width"], serde_json::json!(512.3)),
            ("A", vec!["vertical_advance"], serde_json::json!(1000.7)),
            ("A", vec!["vertical_origin"], serde_json::json!(880.1)),
            (
                "A",
                vec!["guidesById", "gm2", "pos", "angle"],
                serde_json::json!(45.3),
            ),
            (
                "A",
                vec!["guidesById", "gm2", "pos", "angle"],
                serde_json::json!(0),
            ),
            (
                "A",
                vec!["guidesById", "gm2", "pos", "x"],
                serde_json::json!(10.1),
            ),
            ("A", vec!["guidesById", "gm2", "name"], JsonValue::Null),
            ("A", vec!["guidesById", "gm2", "color"], JsonValue::Null),
            (
                "A",
                vec!["anchorsById", "am2", "name"],
                serde_json::json!(""),
            ),
            (
                "A",
                vec!["anchorsById", "am2", "format_specific"],
                serde_json::json!({}),
            ),
            (
                "A",
                vec!["shapeDataById", "pm2", "format_specific"],
                serde_json::json!({}),
            ),
            (
                "B",
                vec!["shapeDataById", "cm2", "format_specific"],
                serde_json::json!({}),
            ),
            (
                "B",
                vec!["shapeDataById", "cm2", "location"],
                serde_json::json!({}),
            ),
            ("A", vec!["is_background"], serde_json::json!(false)),
            ("A", vec!["color"], JsonValue::Null),
            ("A", vec!["name"], JsonValue::Null),
            ("A", vec!["location"], JsonValue::Null),
            ("A", vec!["vertical_advance"], JsonValue::Null),
            ("A", vec!["smart_component_location"], serde_json::json!({})),
            ("A", vec!["#", "component_axes"], serde_json::json!([])),
            ("A", vec!["#", "production_name"], JsonValue::Null),
            ("A", vec!["#", "direction"], JsonValue::Null),
            ("A", vec!["#", "format_specific"], serde_json::json!({})),
        ];
        for (glyph, path, value) in cases {
            let (state, _) = two_glyph_room();
            let shard = state.shard_id_for_glyph(glyph).unwrap();
            let full: Vec<&str> = match path[0] {
                "#" => path[1..].to_vec(),
                _ => m2.iter().copied().chain(path.iter().copied()).collect(),
            };
            browser_set(&state, &shard, "glyph", &full, value.clone());
            let (mut state, mut font) = reopen(&state);
            let before = root_json(&state, &shard, "glyph");
            font.glyphs.get_mut(glyph).unwrap().layers[0].name = Some("edited".into());
            let updates = state
                .encode_push_updates_with_meta(&font, &[glyph.to_string()], &[], false)
                .unwrap();
            let ids: Vec<&str> = updates.iter().map(|u| u.shard_id.as_str()).collect();
            assert_eq!(ids, [shard.as_str()], "{full:?} = {value}");
            let meta = updates[0].glyph_meta.as_ref().unwrap();
            assert_eq!(meta.changed_layer_ids, ["m1"], "{full:?} = {value}");
            assert!(!meta.root_changed, "{full:?} = {value}");
            let mut expected = before;
            expected["layers"]["m1"]["name"] = "edited".into();
            let after = root_json(&state, &shard, "glyph");
            assert_eq!(after, expected, "{full:?} = {value}");
        }
    }

    #[test]
    fn ct38_push_of_one_kerning_pair_leaves_font_core_and_features_alone() {
        let (state, _) = two_glyph_room();
        for (path, value) in [
            (vec!["cross_axis_mappings"], serde_json::json!([])),
            (vec!["variation_sequences"], serde_json::json!({})),
            (vec!["custom_ot_values"], serde_json::json!({})),
            (vec!["note"], JsonValue::Null),
            (vec!["names", "designer"], serde_json::json!({})),
            (
                vec!["masters", "guides", "pos", "angle"],
                serde_json::json!(45.3),
            ),
            (vec!["masters", "format_specific"], serde_json::json!({})),
            (vec!["masters", "custom_ot_values"], serde_json::json!({})),
        ] {
            browser_set(&state, "font-core", "font", &path, value);
        }
        {
            // A glyph another window added: its document is not here yet.
            let doc = &state.docs["font-core"];
            let mut txn = doc.transact_mut();
            let root = txn.get_or_insert_map("font");
            let Some(Value::YArray(order)) = root.get(&txn, "glyphOrder") else {
                panic!("no glyphOrder")
            };
            order.insert(&mut txn, 1, "elsewhere");
        }
        let (mut state, mut font) = reopen(&state);
        let before = root_json(&state, "font-core", "font");
        font.masters[0].kerning.insert(("B".into(), "A".into()), -7);
        let updates = state.encode_push_updates(&font, &[], &[], true).unwrap();
        assert_eq!(root_json(&state, "font-core", "font"), before);
        let ids: Vec<&str> = updates.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(ids, ["kerning:0"]);
    }

    /// A composite of `component` that also takes its left sidebearing from it.
    fn composite(name: &str, component: &str, codepoint: u32) -> babelfont::Glyph {
        serde_json::from_value(serde_json::json!({
            "name": name, "category": "Base", "codepoints": [codepoint], "exported": true,
            "layers": [{
                "id": "m1", "width": 500, "master": { "type": "DefaultForMaster", "master": "m1" },
                "shapes": [{ "id": "c1", "reference": component }],
                "format_specific": { "metric_left": format!("={component}") }
            }]
        }))
        .unwrap()
    }

    fn glyph_id(state: &CloudRoomState, name: &str) -> String {
        let shard = state.shard_id_for_glyph(name).unwrap();
        shard.strip_prefix("glyph:").unwrap().to_string()
    }

    /// The expected values are what `syncCloudOwnedProjection` and
    /// `syncFontDepsFromFontJson` write for the same edits.
    #[test]
    fn ct39_glyph_edits_write_font_deps_and_catalog_like_the_browser() {
        let (mut state, _) = two_glyph_room();
        let (a, b) = (glyph_id(&state, "A"), glyph_id(&state, "B"));
        let mut font = state.hydrate_font().unwrap();

        // Add.
        font.glyphs.push(composite("Z", "A", 90));
        state
            .encode_push_updates(&font, &["Z".to_string()], &[], false)
            .unwrap();
        let z = glyph_id(&state, "Z");
        assert_eq!(
            root_json(&state, "font-deps", "deps"),
            serde_json::json!({
                "edges": { &b: { &a: "component" }, &z: { &a: "both" } },
                "sourceRevision": { &a: "0", &b: "0", &z: "0" }
            })
        );
        assert_eq!(
            root_json(&state, "catalog:0", "catalog")[&z],
            serde_json::json!({
                "glyphId": z, "name": "Z", "codepoints": [90], "componentIds": [&a],
                "latestGlyphRevision": "0", "exported": true, "deleted": false, "generation": 0
            })
        );
        state.commit_push();

        // An outline edit changes neither.
        font.glyphs.get_mut("B").unwrap().layers[0].width = 511.0;
        let updates = state
            .encode_push_updates(&font, &["B".to_string()], &[], false)
            .unwrap();
        let ids: Vec<&str> = updates.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(ids, [format!("glyph:{b}")]);

        // Change the component, drop the metrics key, and change the codepoints.
        *font.glyphs.get_mut("Z").unwrap() = composite("Z", "B", 91);
        font.glyphs.get_mut("Z").unwrap().layers[0].format_specific = Default::default();
        font.glyphs
            .get_mut("B")
            .unwrap()
            .layers
            .iter_mut()
            .for_each(|l| l.shapes.clear());
        let dirty = ["B".to_string(), "Z".to_string()];
        state
            .encode_push_updates(&font, &dirty, &[], false)
            .unwrap();
        assert_eq!(
            root_json(&state, "font-deps", "deps"),
            serde_json::json!({
                "edges": { &z: { &b: "component" } },
                "sourceRevision": { &a: "0", &b: "0", &z: "0" }
            })
        );
        let catalog = root_json(&state, "catalog:0", "catalog");
        assert!(catalog[&b].get("componentIds").is_none());
        assert_eq!(
            catalog[&z],
            serde_json::json!({
                "glyphId": z, "name": "Z", "codepoints": { "91": true }, "componentIds": [&b],
                "latestGlyphRevision": "0", "exported": true, "deleted": false, "generation": 0
            })
        );

        // Delete.
        font.glyphs.0.retain(|g| g.name.as_str() != "Z");
        state
            .encode_push_updates(&font, &[], &["Z".to_string()], true)
            .unwrap();
        assert_eq!(
            root_json(&state, "font-deps", "deps"),
            serde_json::json!({ "edges": {}, "sourceRevision": { &a: "0", &b: "0" } })
        );
        assert_eq!(
            root_json(&state, "catalog:0", "catalog")[&z],
            serde_json::json!({
                "glyphId": z, "name": "Z", "codepoints": {}, "latestGlyphRevision": "0",
                "exported": false, "deleted": true, "generation": 1
            })
        );
    }

    #[test]
    fn ct39_a_room_without_font_deps_gets_the_complete_index() {
        let (state, shards) = two_glyph_room();
        let (a, b) = (glyph_id(&state, "A"), glyph_id(&state, "B"));
        let with = |deps: Option<&'static [u8]>| {
            let mut refs: Vec<(&str, &[u8])> = shards
                .iter()
                .filter(|(id, _)| id != "font-deps")
                .map(|(id, bytes)| (id.as_str(), bytes.as_slice()))
                .collect();
            refs.extend(deps.map(|bytes| ("font-deps", bytes)));
            CloudRoomState::from_document_set(&refs).unwrap()
        };

        // Asked for, and the room has none.
        let (mut state, mut font) = with(Some(b""));
        font.glyphs.get_mut("A").unwrap().layers[0].width = 511.0;
        let updates = state
            .encode_push_updates(&font, &["A".to_string()], &[], false)
            .unwrap();
        assert!(updates.iter().any(|(id, _)| id == "font-deps"));
        assert_eq!(
            root_json(&state, "font-deps", "deps"),
            serde_json::json!({
                "edges": { &b: { &a: "component" } },
                "sourceRevision": { &a: "0", &b: "0" }
            })
        );

        // Never asked for: writing would replace the room’s index.
        let (mut state, mut font) = with(None);
        font.glyphs.push(composite("Z", "A", 90));
        let updates = state
            .encode_push_updates(&font, &["Z".to_string()], &[], false)
            .unwrap();
        assert!(!updates.iter().any(|(id, _)| id == "font-deps"));
    }

    #[test]
    fn ct39_two_peers_writing_the_same_font_deps_row_converge() {
        let (state, _) = two_glyph_room();
        let (a, b) = (glyph_id(&state, "A"), glyph_id(&state, "B"));
        let (mut one, mut font_one) = reopen(&state);
        let (mut two, mut font_two) = reopen(&state);
        let retarget = |font: &mut Font, metrics_key: &str| {
            for drawing in &mut font.glyphs.get_mut("A").unwrap().layers {
                let key = JsonValue::from(metrics_key);
                drawing.format_specific.insert("metric_left".into(), key);
            }
        };
        retarget(&mut font_one, "=B");
        retarget(&mut font_two, "=B");
        for drawing in &mut font_two.glyphs.get_mut("B").unwrap().layers {
            drawing.shapes.clear();
        }
        let ours = one
            .encode_push_updates(&font_one, &["A".to_string()], &[], false)
            .unwrap();
        let dirty = ["A".to_string(), "B".to_string()];
        let theirs = two
            .encode_push_updates(&font_two, &dirty, &[], false)
            .unwrap();
        one.apply_remote_updates(&as_refs(&theirs)).unwrap();
        two.apply_remote_updates(&as_refs(&ours)).unwrap();
        let expected = serde_json::json!({
            "edges": { &a: { &b: "metrics-key" } },
            "sourceRevision": { &a: "0", &b: "0" }
        });
        assert_eq!(root_json(&one, "font-deps", "deps"), expected);
        assert_eq!(root_json(&two, "font-deps", "deps"), expected);
        assert_eq!(
            root_json(&one, "catalog:0", "catalog"),
            root_json(&two, "catalog:0", "catalog")
        );
    }

    /// `two_glyph_room` as a Layout 1 room, and what its other windows send
    /// when a browser moves it to Layout 2.
    fn layout1_room() -> (Vec<(String, Vec<u8>)>, Vec<(String, Vec<u8>)>) {
        let (state, shards) = two_glyph_room();
        let (glyphs, layout2): (Vec<_>, Vec<_>) = shards
            .into_iter()
            .partition(|(id, _)| id.starts_with("glyph:") || id == "font-deps");
        let mut core = JsonValue::Object(state.stored_header().unwrap());
        core["glyphCatalog"] = root_json(&state, "catalog:0", "catalog");
        let doc = Doc::new();
        {
            let mut txn = doc.transact_mut();
            let font = txn.get_or_insert_map("font");
            for (key, value) in core.as_object().unwrap() {
                insert_json_as_ytype(&mut txn, &font, key, value);
            }
        }
        let mut before = glyphs;
        before.push(("font-core".to_string(), encode_ydoc_state(&doc)));
        {
            let mut txn = doc.transact_mut();
            let layout = txn.get_or_insert_map("layout");
            for (key, value) in [
                ("version", 2.0),
                ("catalogBuckets", 1.0),
                ("kerningBuckets", 1.0),
            ] {
                layout.insert(&mut txn, key, Any::Number(value));
            }
            let font = txn.get_or_insert_map("font");
            font.remove(&mut txn, "features");
            font.remove(&mut txn, "glyphCatalog");
            let Some(Value::YArray(stations)) = font.get(&txn, "masters") else {
                panic!("no masters")
            };
            for i in 0..stations.len(&txn) {
                if let Some(Value::YMap(station)) = stations.get(&txn, i) {
                    station.remove(&mut txn, "kerning");
                }
            }
        }
        let mut moved = vec![("font-core".to_string(), encode_ydoc_state(&doc))];
        moved.extend(layout2.into_iter().filter(|(id, _)| id != "font-core"));
        (before, moved)
    }

    fn as_refs(updates: &[(String, Vec<u8>)]) -> Vec<(&str, &[u8])> {
        updates
            .iter()
            .map(|(id, bytes)| (id.as_str(), bytes.as_slice()))
            .collect()
    }

    #[test]
    fn ct40_unsent_layout1_edits_follow_the_room_to_layout2() {
        // The layout can arrive before its shards do.
        for core_first in [false, true] {
            let (before, mut moved) = layout1_room();
            {
                // A pair and a class that another window added after the move.
                let (mut peer, mut font) = {
                    let mut all = as_refs(&before);
                    all.extend(as_refs(&moved));
                    CloudRoomState::from_document_set(&all).unwrap()
                };
                font.masters[0]
                    .kerning
                    .insert(("A".into(), "B".into()), -33);
                font.features
                    .classes
                    .insert("Y".into(), font.features.classes["X"].clone());
                let sent = peer.encode_push_updates(&font, &[], &[], true).unwrap();
                moved.extend(sent);
            }
            let (mut state, mut font) =
                CloudRoomState::from_document_set(&as_refs(&before)).unwrap();
            assert!(state.room_layout.is_none());
            assert_eq!(font.masters[0].kerning[&("A".into(), "A".into())], -20);
            let a = glyph_id(&state, "A");

            // An edit sent on Layout 1 is part of the room, not of this move.
            font.note = Some("sent".into());
            state.encode_push_updates(&font, &[], &[], true).unwrap();
            state.commit_push();

            font.masters[0].kerning.clear();
            font.masters[1]
                .kerning
                .insert(("B".into(), "A".into()), -77);
            font.features.features[0].1.code = "# edited".into();
            font.glyphs.get_mut("A").unwrap().codepoints = vec![65, 913];
            state
                .stage_local_edits(&font, &["A".to_string()], &[], true)
                .unwrap();
            if core_first {
                let (core, rest) = moved.split_at(1);
                state.apply_remote_updates(&as_refs(core)).unwrap();
                moved = rest.to_vec();
            }
            let merged = state.apply_remote_updates(&as_refs(&moved)).unwrap();

            let pairs = |station: usize| -> Vec<(String, i16)> {
                let kerning = &merged.masters[station].kerning;
                kerning
                    .iter()
                    .map(|((l, r), v)| (format!("{l}:{r}"), *v))
                    .collect()
            };
            assert_eq!(pairs(0), [("A:B".to_string(), -33)]);
            assert_eq!(pairs(1), [("B:A".to_string(), -77)]);
            assert_eq!(merged.features.features[0].1.code, "# edited");
            assert!(merged.features.classes.contains_key("Y"));
            let ids: HashSet<String> = state.pending_push_shard_ids().into_iter().collect();
            for id in ["kerning:0", "features", "catalog:0"] {
                assert!(ids.contains(id), "{id} not in {ids:?}");
            }
            let entry = &root_json(&state, "catalog:0", "catalog")[&a];
            assert_eq!(
                entry["codepoints"],
                serde_json::json!({ "65": true, "913": true })
            );

            // What is sent now is all another window needs.
            let sent = state.encode_push_updates(&merged, &[], &[], false).unwrap();
            state.commit_push();
            let (mut peer_before, mut peer_moved) = (before, moved);
            peer_before.append(&mut peer_moved);
            peer_before.extend(sent);
            let (_, peer) = CloudRoomState::from_document_set(&as_refs(&peer_before)).unwrap();
            assert_eq!(peer.masters[1].kerning, merged.masters[1].kerning);
            assert_eq!(peer.features.features[0].1.code, "# edited");
        }
    }

    #[test]
    fn ct40_edits_sent_to_layout1_just_after_the_move_are_not_lost() {
        let (before, mut moved) = layout1_room();
        let (mut state, mut font) = CloudRoomState::from_document_set(&as_refs(&before)).unwrap();
        font.masters[0]
            .kerning
            .insert(("A".into(), "A".into()), -50);
        font.masters[1]
            .kerning
            .insert(("B".into(), "A".into()), -77);
        moved.extend({
            let mut all = as_refs(&before);
            all.extend(as_refs(&moved));
            let (mut peer, mut font) = CloudRoomState::from_document_set(&all).unwrap();
            font.masters[0]
                .kerning
                .insert(("A".into(), "A".into()), -60);
            peer.encode_push_updates(&font, &[], &[], true).unwrap()
        });
        state.encode_push_updates(&font, &[], &[], true).unwrap();
        state.commit_push();
        let merged = state.apply_remote_updates(&as_refs(&moved)).unwrap();
        assert_eq!(merged.masters[1].kerning[&("B".into(), "A".into())], -77);
        // The value another window set in the new shard is newer.
        assert_eq!(merged.masters[0].kerning[&("A".into(), "A".into())], -60);
        assert_eq!(state.pending_push_shard_ids(), ["kerning:0"]);
    }

    #[test]
    fn ct40_layout1_edits_of_others_are_not_moved_as_ours() {
        let (before, moved) = layout1_room();
        let open = || CloudRoomState::from_document_set(&as_refs(&before)).unwrap();
        let (mut state, mut font) = open();
        font.masters[1]
            .kerning
            .insert(("B".into(), "A".into()), -77);
        state.stage_local_edits(&font, &[], &[], true).unwrap();
        // Another window’s Layout 1 edit, which a later one undid before the move.
        let (mut peer, mut peer_font) = open();
        peer_font.masters[0]
            .kerning
            .insert(("A".into(), "B".into()), -5);
        let sent = peer
            .encode_push_updates(&peer_font, &[], &[], true)
            .unwrap();
        state.apply_remote_updates(&as_refs(&sent)).unwrap();
        let merged = state.apply_remote_updates(&as_refs(&moved)).unwrap();
        assert_eq!(merged.masters[1].kerning.len(), 1);
        assert_eq!(merged.masters[0].kerning.len(), 1);
        assert_eq!(merged.masters[0].kerning[&("A".into(), "A".into())], -20);
    }

    #[test]
    fn ct41_a_fraction_in_an_integer_field_does_not_lock_the_room() {
        let color = serde_json::json!({ "r": 1.5, "g": 2.4, "b": -0.6, "a": 255.2 });
        let core: Vec<(Vec<&str>, JsonValue)> = vec![
            (vec!["upm"], serde_json::json!(1000.4)),
            (vec!["version"], serde_json::json!([1.2, 0.5])),
            (
                vec!["masters", "metrics", "Ascender"],
                serde_json::json!(799.5),
            ),
            (vec!["masters", "guides", "color"], color.clone()),
            (
                vec!["masters", "custom_ot_values"],
                serde_json::json!({ "os2_us_weight_class": 400.5, "os2_unicode_range1": 1.2,
                    "os2_panose": [2.2, 0, 5.5, 3, 0, 0, 0, 2, 0, 4] }),
            ),
            (
                vec!["custom_ot_values"],
                serde_json::json!({ "head_flags": 3.4, "os2_fs_type": -2, "os2_code_page_range2": 7.7 }),
            ),
        ];
        let glyph: Vec<(Vec<&str>, JsonValue)> = vec![
            (vec!["layers", "m1", "layer_index"], serde_json::json!(1.5)),
            (vec!["layers", "m1", "color"], color.clone()),
            (vec!["layers", "m1", "guidesById", "gm1", "color"], color),
        ];
        let (state, _) = two_glyph_room();
        let shard = state.shard_id_for_glyph("A").unwrap();
        for (doc_id, root, edits) in [
            ("font-core", "font", core),
            (shard.as_str(), "glyph", glyph),
        ] {
            for (path, value) in edits {
                browser_set(&state, doc_id, root, &path, value);
            }
        }
        browser_set(
            &state,
            "kerning:0",
            "kerning",
            &["m1|l|A:A"],
            serde_json::json!(-20.5),
        );
        browser_set(
            &state,
            "kerning:0",
            "kerning",
            &["m1|r|A:B"],
            serde_json::json!(1e6),
        );

        let (mut state, mut font) = reopen(&state);
        assert_eq!((font.upm, font.version), (1000, (1, 1)));
        let station = &font.masters[0];
        assert_eq!(station.metrics.values().copied().collect::<Vec<_>>(), [800]);
        assert_eq!(station.kerning[&("A".into(), "A".into())], -20);
        assert_eq!(station.kerning_rtl[&("A".into(), "B".into())], i16::MAX);
        assert_eq!(station.custom_ot_values.os2_us_weight_class, Some(401));
        assert_eq!(font.custom_ot_values.os2_fs_type, Some(0));
        let drawing = &font.glyphs.get("A").unwrap().layers[0];
        assert_eq!(drawing.layer_index, Some(2));
        let color = drawing.color.as_ref().unwrap();
        assert_eq!((color.r, color.g, color.b, color.a), (2, 2, -1, 255));

        // Opening the room and editing something else keeps the stored fractions.
        let before = root_json(&state, "kerning:0", "kerning");
        font.masters[0].kerning.insert(("B".into(), "A".into()), -7);
        font.glyphs.get_mut("A").unwrap().layers[1].width = 501.0;
        let updates = state
            .encode_push_updates_with_meta(&font, &["A".to_string()], &[], true)
            .unwrap();
        let ids: Vec<&str> = updates.iter().map(|u| u.shard_id.as_str()).collect();
        assert_eq!(ids, [shard.as_str(), "kerning:0"]);
        assert_eq!(
            updates[0].glyph_meta.as_ref().unwrap().changed_layer_ids,
            ["m2"]
        );
        let mut expected = before;
        expected["m1|l|B:A"] = (-7).into();
        assert_eq!(root_json(&state, "kerning:0", "kerning"), expected);
    }

    #[test]
    fn ct38_real_resets_still_reach_the_room() {
        let (state, _) = two_glyph_room();
        let shard = state.shard_id_for_glyph("A").unwrap();
        for (path, value) in [
            (
                vec!["layers", "m2", "guidesById", "gm2", "pos", "angle"],
                serde_json::json!(45.3),
            ),
            (
                vec!["layers", "m2", "vertical_advance"],
                serde_json::json!(1000.7),
            ),
            (
                vec!["layers", "m2", "color"],
                serde_json::json!({ "r": 1, "g": 2, "b": 3, "a": 4 }),
            ),
            (vec!["production_name"], serde_json::json!("uni0041")),
            (vec!["direction"], serde_json::json!("LeftToRight")),
            (
                vec!["component_axes"],
                serde_json::json!([{ "name": { "dflt": "w" }, "tag": "wdth" }]),
            ),
        ] {
            browser_set(&state, &shard, "glyph", &path, value);
        }
        browser_set(
            &state,
            "font-core",
            "font",
            &["note"],
            serde_json::json!("hi"),
        );
        let (mut state, mut font) = reopen(&state);
        let glyph = font.glyphs.get_mut("A").unwrap();
        assert!(glyph.production_name.is_some() && glyph.direction.is_some());
        assert_eq!(glyph.component_axes.len(), 1);
        glyph.production_name = None;
        glyph.direction = None;
        glyph.component_axes.clear();
        glyph.codepoints.clear();
        glyph.layers[1].guides[0].pos.angle = 0.0;
        glyph.layers[1].vertical_advance = None;
        glyph.layers[1].color = None;
        glyph.layers[1].anchors.clear();
        font.masters[0].kerning.clear();
        font.masters[0].guides.clear();
        font.features.classes.clear();
        font.note = None;
        state
            .encode_push_updates(&font, &["A".to_string()], &[], true)
            .unwrap();
        let (_, back) = reopen(&state);
        assert_eq!(
            serde_json::to_value(&back).unwrap(),
            serde_json::to_value(&font).unwrap()
        );
    }

    #[test]
    fn ct64_sync_drawing_geometry_inserting_idless_shape_before_existing_avoids_duplicate_id() {
        let doc = Doc::with_client_id(6401);
        let drawing_map = {
            let mut txn = doc.transact_mut();
            let dm = txn.get_or_insert_map("drawing");
            dm.insert(&mut txn, "id", Any::String("m1".into()));
            let existing = vec![serde_json::json!({
                "id": "shape-existing",
                "closed": true,
                "nodes": [
                    {"id": "n1", "x": 0.0, "y": 0.0, "nodetype": "Line"},
                    {"id": "n2", "x": 100.0, "y": 0.0, "nodetype": "Line"}
                ]
            })];
            sync_drawing_geometry_into_ymap(&mut txn, &dm, &existing).expect("initial sync");
            // Insert a brand-new ID-less shape BEFORE `shape-existing`:
            // previously index-based pre-stamping stamped index 0 with `shape-existing`,
            // colliding with index 1's explicit `shape-existing`!
            let updated = vec![
                serde_json::json!({
                    "closed": true,
                    "nodes": [
                        {"x": 10.0, "y": 10.0, "nodetype": "Line"},
                        {"x": 50.0, "y": 10.0, "nodetype": "Line"}
                    ]
                }),
                serde_json::json!({
                    "id": "shape-existing",
                    "closed": true,
                    "nodes": [
                        {"id": "n1", "x": 0.0, "y": 0.0, "nodetype": "Line"},
                        {"id": "n2", "x": 100.0, "y": 0.0, "nodetype": "Line"}
                    ]
                }),
            ];
            sync_drawing_geometry_into_ymap(&mut txn, &dm, &updated)
                .expect("CT-64: inserting ID-less shape before existing must not fail with duplicate id");
            dm
        };
        let txn = doc.transact();
        let read_back = crate::ydoc_read::from_ydrawing_map(&txn, &drawing_map, None, &mut Vec::new())
            .expect("read back");
        let shapes = read_back["shapes"].as_array().expect("shapes array");
        assert_eq!(shapes.len(), 2);
        let id0 = shapes[0]["id"].as_str().expect("assigned id0");
        let id1 = shapes[1]["id"].as_str().expect("existing id1");
        assert_eq!(id1, "shape-existing");
        assert_ne!(id0, id1);
    }
}


pub mod drawing_geometry {
// A drawing's outline as the Y.Doc stores it: the port of
// `splitShapesForYDoc` and `writeDrawingGeometry` in
// `webapp/js/drawing-geometry-ydoc.ts`.
//
// - `geometryTopology` is one JSON string: the shapes in order, each path's
//   closed flag, node ids, node types and smooth flags.
// - `nodePositionsById` maps each node id to its packed `"x y"` position.
// - `shapeDataById` maps each shape id to the shape's remaining fields.
//
// The worker writes drawings exactly as JS does, so a drawing written by
// either reads back the same, and readers never find a flat `shapes` key
// next to the maps. This module holds the pure parts; the Y.Doc write is in
// `batch_yjs_ops`.

use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::HashSet;

pub const GEOMETRY_TOPOLOGY_VERSION: u64 = 1;
pub const DRAWING_GEOMETRY_TOPOLOGY_KEY: &str = "geometryTopology";
pub const DRAWING_OFFSET_KEY: &str = "offset";
pub const GLYPH_FORMAT_VERSION_KEY: &str = "formatVersion";
pub const GLYPH_FORMAT_VERSION_WITH_OFFSET: i64 = 2;
pub const DRAWING_NODE_POSITIONS_KEY: &str = "nodePositionsById";
pub const DRAWING_SHAPE_DATA_KEY: &str = "shapeDataById";

const PATH_KIND: &str = "P";
const COMPONENT_KIND: &str = "C";
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// One shape of a topology. Field order is the order `JSON.stringify`
/// writes them in JS, so both encode a topology to the same string.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TopologyShape {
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

impl TopologyShape {
    pub(crate) fn id(&self) -> &str {
        match self {
            TopologyShape::Path { id, .. } | TopologyShape::Component { id, .. } => id,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GeometryTopology {
    pub v: u64,
    pub g: u64,
    pub shapes: Vec<TopologyShape>,
}

/// A drawing's shapes split for the Y.Doc. `positions` and `shape_data`
/// keep the order JS writes them in.
#[derive(Debug)]
pub struct SplitGeometry {
    pub topology: GeometryTopology,
    pub positions: Vec<(String, String)>,
    pub shape_data: Vec<(String, JsonMap<String, JsonValue>)>,
}

/// `String(number)` in JS: the shortest digits that read back as `value`,
/// in plain notation for exponents from -7 to 20 and in `1.5e+21` notation
/// outside them. `-0` is `"0"`.
fn js_number_to_string(value: f64) -> Result<String, String> {
    if !value.is_finite() {
        return Err("Node coordinates must be finite numbers.".to_string());
    }
    if value == 0.0 {
        return Ok("0".to_string());
    }
    let sign = if value < 0.0 { "-" } else { "" };
    // Rust's `{:e}` writes the same shortest round-trip digits JS uses.
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific
        .split_once('e')
        .ok_or_else(|| format!("Unexpected number format {scientific}"))?;
    let exponent: i32 = exponent
        .parse()
        .map_err(|_| format!("Unexpected number format {scientific}"))?;
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exponent + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let exponent_sign = if n - 1 >= 0 { "+" } else { "-" };
        let rest = if k > 1 {
            format!("{}.{}", &digits[..1], &digits[1..])
        } else {
            digits.clone()
        };
        format!("{rest}e{exponent_sign}{}", (n - 1).abs())
    };
    Ok(format!("{sign}{body}"))
}

/// `encodePackedXY`: a node position as `"x y"`.
pub fn encode_packed_xy(x: f64, y: f64) -> Result<String, String> {
    Ok(format!(
        "{} {}",
        js_number_to_string(x)?,
        js_number_to_string(y)?
    ))
}

/// `decodePackedXY`: parse a packed `"x y"` node position.
pub fn decode_packed_xy(packed: &str) -> Result<(f64, f64), String> {
    let mut parts = packed.split(' ');
    let Some(x_raw) = parts.next() else {
        return Err("Packed node position must be \"x y\".".to_string());
    };
    let Some(y_raw) = parts.next() else {
        return Err("Packed node position must be \"x y\".".to_string());
    };
    if parts.next().is_some() {
        return Err("Packed node position must be \"x y\".".to_string());
    }
    let x: f64 = x_raw
        .parse()
        .map_err(|_| "Packed node position must be finite.".to_string())?;
    let y: f64 = y_raw
        .parse()
        .map_err(|_| "Packed node position must be finite.".to_string())?;
    if !x.is_finite() || !y.is_finite() {
        return Err("Packed node position must be finite.".to_string());
    }
    Ok((x, y))
}

fn is_node_type(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "move" | "line" | "curve" | "qcurve" | "offcurve"
    )
}

/// `assertValidTopology`.
fn assert_valid_topology(topology: &GeometryTopology) -> Result<(), String> {
    if topology.g > MAX_SAFE_INTEGER {
        return Err("geometryTopology generation must be a non-negative integer.".to_string());
    }
    let mut shape_ids = HashSet::new();
    let mut node_ids = HashSet::new();
    for shape in &topology.shapes {
        let id = shape.id();
        if id.is_empty() {
            return Err("Each geometry shape must have a string id.".to_string());
        }
        if !shape_ids.insert(id.to_string()) {
            return Err(format!("Duplicate shape id {id}."));
        }
        match shape {
            TopologyShape::Path { k, n, t, s, .. } => {
                if k != PATH_KIND {
                    return Err(format!("Unknown geometry shape kind {k}."));
                }
                if n.len() != t.len() {
                    return Err(format!("Path {id} node/type length mismatch."));
                }
                if s.len() != n.len() {
                    return Err(format!("Path {id} smooth-flag length mismatch."));
                }
                if t.iter().any(|node_type| !is_node_type(node_type)) {
                    return Err(format!("Path {id} contains an invalid node type."));
                }
                for node_id in n {
                    if node_id.is_empty() {
                        return Err("Node ids must be non-empty strings.".to_string());
                    }
                    if !node_ids.insert(node_id.clone()) {
                        return Err(format!("Duplicate node id {node_id}."));
                    }
                }
            }
            TopologyShape::Component { k, .. } => {
                if k != COMPONENT_KIND {
                    return Err(format!("Unknown geometry shape kind {k}."));
                }
            }
        }
    }
    Ok(())
}

/// `encodeGeometryTopology`: the topology as the JSON string JS writes.
pub fn encode_geometry_topology(topology: &GeometryTopology) -> Result<String, String> {
    if topology.v != GEOMETRY_TOPOLOGY_VERSION {
        return Err(format!("Unknown geometry topology version {}.", topology.v));
    }
    assert_valid_topology(topology)?;
    serde_json::to_string(topology).map_err(|error| format!("geometryTopology: {error}"))
}

/// `decodeGeometryTopology`: a stored topology, refused when it is not one.
pub fn decode_geometry_topology(raw: &str) -> Result<GeometryTopology, String> {
    let parsed: JsonValue =
        serde_json::from_str(raw).map_err(|_| "geometryTopology is not valid JSON.".to_string())?;
    if parsed.get("v").and_then(JsonValue::as_u64) != Some(GEOMETRY_TOPOLOGY_VERSION) {
        return Err("Unknown or missing geometry topology version.".to_string());
    }
    if !parsed
        .get("g")
        .and_then(JsonValue::as_u64)
        .is_some_and(|g| g <= MAX_SAFE_INTEGER)
    {
        return Err("geometryTopology is missing a valid generation.".to_string());
    }
    if !parsed.get("shapes").is_some_and(JsonValue::is_array) {
        return Err("geometryTopology.shapes must be an array.".to_string());
    }
    // A path entry must carry every path field: an entry with `k: "P"` that
    // lacks one would otherwise read as a component.
    for shape in parsed["shapes"].as_array().into_iter().flatten() {
        if shape.get("k").and_then(JsonValue::as_str) == Some(PATH_KIND) {
            for field in ["c", "n", "t", "s"] {
                if shape.get(field).is_none() {
                    let id = shape.get("id").and_then(JsonValue::as_str).unwrap_or("?");
                    return Err(format!("Path {id} is missing its {field} field."));
                }
            }
        }
    }
    let topology: GeometryTopology = serde_json::from_value(parsed)
        .map_err(|error| format!("geometryTopology is malformed: {error}"))?;
    assert_valid_topology(&topology)?;
    Ok(topology)
}

fn non_empty_id(value: Option<&JsonValue>) -> Option<&str> {
    value
        .and_then(JsonValue::as_str)
        .filter(|id| !id.is_empty())
}

/// The ids a written shape list names itself, which no stored id may be
/// reused for.
fn written_ids(shapes: &[JsonValue]) -> HashSet<String> {
    let mut ids = HashSet::new();
    for shape in shapes {
        if let Some(id) = non_empty_id(shape.get("id")) {
            ids.insert(id.to_string());
        }
        for node in shape
            .get("nodes")
            .and_then(JsonValue::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(id) = non_empty_id(node.get("id")) {
                ids.insert(id.to_string());
            }
        }
    }
    ids
}

/// `splitShapesForYDoc`. A shape or node without an id takes the id the
/// stored topology has at the same place, when that shape is of the same
/// kind (and, for a path, has as many nodes) and no written id claims it, so
/// the worker rewriting an outline it read without ids moves the stored
/// nodes instead of creating new ones; otherwise it takes `new_id()`.
///
/// Inputs the worker never produces are refused, never filled in: a node
/// without a string `nodetype`, a path without a boolean `closed`, and a
/// coordinate that is not a number. A missing `smooth` is `false`, as
/// Babelfont leaves it out when it is.
pub fn split_shapes_for_ydoc(
    shapes: &[JsonValue],
    stored: Option<&GeometryTopology>,
    new_id: &mut dyn FnMut() -> String,
) -> Result<SplitGeometry, String> {
    let mut claimed = written_ids(shapes);
    let take_stored = |candidate: Option<&str>, claimed: &mut HashSet<String>| -> Option<String> {
        let candidate = candidate?;
        if claimed.contains(candidate) {
            return None;
        }
        claimed.insert(candidate.to_string());
        Some(candidate.to_string())
    };
    let mut topology = GeometryTopology {
        v: GEOMETRY_TOPOLOGY_VERSION,
        g: 0,
        shapes: Vec::with_capacity(shapes.len()),
    };
    let mut positions = Vec::new();
    let mut shape_data = Vec::with_capacity(shapes.len());

    for (index, raw_shape) in shapes.iter().enumerate() {
        let JsonValue::Object(shape) = raw_shape else {
            return Err("Drawing shapes must be objects.".to_string());
        };
        if shape.contains_key("Path") || shape.contains_key("Component") {
            return Err("Wrapped shapes are not allowed before Y.Doc write.".to_string());
        }
        let stored_shape = stored.and_then(|stored| stored.shapes.get(index));
        if let Some(JsonValue::Array(nodes)) = shape.get("nodes") {
            let stored_nodes = match stored_shape {
                Some(TopologyShape::Path { id, n, .. }) if n.len() == nodes.len() => {
                    Some((id.as_str(), n))
                }
                _ => None,
            };
            let id = match non_empty_id(shape.get("id")) {
                Some(id) => id.to_string(),
                None => take_stored(stored_nodes.map(|(id, _)| id), &mut claimed)
                    .unwrap_or_else(|| new_id()),
            };
            let closed = shape
                .get("closed")
                .and_then(JsonValue::as_bool)
                .ok_or_else(|| format!("Path {id} has no closed flag."))?;
            let mut node_ids = Vec::with_capacity(nodes.len());
            let mut types = Vec::with_capacity(nodes.len());
            let mut smooth = Vec::with_capacity(nodes.len());
            let mut node_format_specific = JsonMap::new();
            for (node_index, node) in nodes.iter().enumerate() {
                let JsonValue::Object(node) = node else {
                    return Err("Path nodes must be objects.".to_string());
                };
                let node_id = match non_empty_id(node.get("id")) {
                    Some(node_id) => node_id.to_string(),
                    None => take_stored(
                        stored_nodes
                            .and_then(|(_, n)| n.get(node_index))
                            .map(String::as_str),
                        &mut claimed,
                    )
                    .unwrap_or_else(|| new_id()),
                };
                let node_type = match node.get("nodetype") {
                    Some(JsonValue::String(nt)) if is_node_type(nt) => nt.as_str(),
                    None => return Err(format!("Node {node_id} has no nodetype.")),
                    Some(other) => {
                        return Err(format!("Node {node_id} has an invalid nodetype {other}."));
                    }
                };
                let coordinate = |axis: &str| {
                    node.get(axis)
                        .and_then(JsonValue::as_f64)
                        .ok_or_else(|| "Node coordinates must be finite numbers.".to_string())
                };
                positions.push((
                    node_id.clone(),
                    encode_packed_xy(coordinate("x")?, coordinate("y")?)?,
                ));
                types.push(node_type.to_string());
                smooth.push(node.get("smooth") == Some(&JsonValue::Bool(true)));
                if let Some(JsonValue::Object(fs)) = node.get("format_specific") {
                    if !fs.is_empty() {
                        node_format_specific
                            .insert(node_id.clone(), JsonValue::Object(fs.clone()));
                    }
                }
                node_ids.push(node_id);
            }
            topology.shapes.push(TopologyShape::Path {
                id: id.clone(),
                k: PATH_KIND.to_string(),
                c: closed,
                n: node_ids,
                t: types,
                s: smooth,
            });
            let mut rest = shape.clone();
            rest.remove("id");
            rest.remove("nodes");
            rest.remove("closed");
            if node_format_specific.is_empty() {
                rest.remove("_nodeFormatSpecific");
            } else {
                rest.insert(
                    "_nodeFormatSpecific".to_string(),
                    JsonValue::Object(node_format_specific),
                );
            }
            shape_data.push((id, rest));
        } else if shape
            .get("reference")
            .and_then(JsonValue::as_str)
            .is_some_and(|r| !r.is_empty())
        {
            let stored_id = match stored_shape {
                Some(TopologyShape::Component { id, .. }) => Some(id.as_str()),
                _ => None,
            };
            let id = match non_empty_id(shape.get("id")) {
                Some(id) => id.to_string(),
                None => take_stored(stored_id, &mut claimed).unwrap_or_else(|| new_id()),
            };
            topology.shapes.push(TopologyShape::Component {
                id: id.clone(),
                k: COMPONENT_KIND.to_string(),
            });
            let mut rest = shape.clone();
            rest.remove("id");
            shape_data.push((id, rest));
        } else {
            return Err(
                "TYPE:Shape must be a path with nodes or a component with reference.".to_string(),
            );
        }
    }
    Ok(SplitGeometry {
        topology,
        positions,
        shape_data,
    })
}

/// The generation a newly split topology gets: one more than the stored
/// one when its shapes changed (or when there is none), else the same.
pub fn next_generation(stored: Option<&GeometryTopology>, shapes: &[TopologyShape]) -> u64 {
    match stored {
        Some(stored) if stored.shapes == shapes => stored.g,
        Some(stored) => stored.g + 1,
        None => 1,
    }
}

/// Error kind distinguishing geometry integrity failures from type/schema errors.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GeometryReadError {
    Integrity(String),
    Type(String),
}

impl GeometryReadError {
    pub fn message(&self) -> &str {
        match self {
            GeometryReadError::Integrity(msg) | GeometryReadError::Type(msg) => msg,
        }
    }

    pub fn is_integrity(&self) -> bool {
        matches!(self, GeometryReadError::Integrity(_))
    }
}

impl std::fmt::Display for GeometryReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

/// `reconstructShapesFromGeometry`: rebuild flat Babelfont `shapes` JSON array
/// from a validated `GeometryTopology`, `nodePositionsById`, and `shapeDataById`.
pub fn reconstruct_shapes_from_geometry(
    topology: &GeometryTopology,
    positions: &JsonMap<String, JsonValue>,
    shape_data: &JsonMap<String, JsonValue>,
    validate_topology: bool,
) -> Result<Vec<JsonValue>, GeometryReadError> {
    if validate_topology {
        if topology.v != GEOMETRY_TOPOLOGY_VERSION {
            return Err(GeometryReadError::Type(format!(
                "Unknown geometry topology version {}.",
                topology.v
            )));
        }
        assert_valid_topology(topology).map_err(GeometryReadError::Type)?;
    }
    let mut shapes = Vec::with_capacity(topology.shapes.len());
    for entry in &topology.shapes {
        let entry_id = entry.id();
        let kind_label = match entry {
            TopologyShape::Path { .. } => "path",
            TopologyShape::Component { .. } => "component",
        };
        let stored_data = match shape_data.get(entry_id) {
            Some(JsonValue::Object(map)) => map,
            None => {
                return Err(GeometryReadError::Integrity(format!(
                    "Missing data for {kind_label} {entry_id}."
                )));
            }
            Some(_) => {
                return Err(GeometryReadError::Integrity(format!(
                    "The data of shape {entry_id} is not a map."
                )));
            }
        };
        let mut obj = stored_data.clone();
        match entry {
            TopologyShape::Path { id, c, n, t, s, .. } => {
                let node_fs_map = obj
                    .remove("_nodeFormatSpecific")
                    .and_then(|v| match v {
                        JsonValue::Object(m) => Some(m),
                        _ => None,
                    });
                let mut nodes = Vec::with_capacity(n.len());
                for (index, node_id) in n.iter().enumerate() {
                    let Some(packed_val) = positions.get(node_id) else {
                        return Err(GeometryReadError::Integrity(format!(
                            "Missing position for node {node_id}."
                        )));
                    };
                    let Some(packed) = packed_val.as_str() else {
                        return Err(GeometryReadError::Type(
                            "Packed node position must be a string.".to_string(),
                        ));
                    };
                    let (x, y) = decode_packed_xy(packed).map_err(GeometryReadError::Type)?;
                    let mut node_obj = JsonMap::new();
                    node_obj.insert("id".to_string(), JsonValue::String(node_id.clone()));
                    node_obj.insert("x".to_string(), serde_json::json!(x));
                    node_obj.insert("y".to_string(), serde_json::json!(y));
                    node_obj.insert("nodetype".to_string(), JsonValue::String(t[index].clone()));
                    node_obj.insert("smooth".to_string(), JsonValue::Bool(s[index]));
                    if let Some(fs) = node_fs_map
                        .as_ref()
                        .and_then(|m| m.get(node_id))
                        .filter(|v| v.as_object().is_some_and(|o| !o.is_empty()))
                    {
                        node_obj.insert("format_specific".to_string(), fs.clone());
                    }
                    nodes.push(JsonValue::Object(node_obj));
                }
                obj.insert("id".to_string(), JsonValue::String(id.clone()));
                obj.insert("closed".to_string(), JsonValue::Bool(*c));
                obj.insert("nodes".to_string(), JsonValue::Array(nodes));
                shapes.push(JsonValue::Object(obj));
            }
            TopologyShape::Component { id, .. } => {
                let valid_ref = obj
                    .get("reference")
                    .and_then(JsonValue::as_str)
                    .is_some_and(|r| !r.is_empty());
                if !valid_ref {
                    return Err(GeometryReadError::Integrity(format!(
                        "Component {id} is missing a valid reference."
                    )));
                }
                obj.insert("id".to_string(), JsonValue::String(id.clone()));
                shapes.push(JsonValue::Object(obj));
            }
        }
    }
    Ok(shapes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ct6_encode_push_updates_with_meta_tracks_layer_and_root_changes() {
        use crate::ydoc::{CloudRoomState, GlyphShardPushMeta};
        use babelfont::Font;
        let font_json = json!({
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01T00:00:00Z",
            "axes": [
                {
                    "name": {"dflt": "Weight"},
                    "tag": "wght",
                    "min": 400.0,
                    "default": 400.0,
                    "max": 700.0
                }
            ],
            "masters": [
                {
                    "id": "M1",
                    "name": {"dflt": "Regular"},
                    "location": {"wght": 400.0},
                    "metrics": {"Ascender": 800, "Descender": -200},
                    "kerning": {},
                    "guides": []
                },
                {
                    "id": "M2",
                    "name": {"dflt": "Bold"},
                    "location": {"wght": 700.0},
                    "metrics": {"Ascender": 800, "Descender": -200},
                    "kerning": {},
                    "guides": []
                }
            ],
            "instances": [],
            "glyphs": [
                {
                    "name": "idotless",
                    "exported": true,
                    "category": "Base",
                    "codepoints": [305],
                    "layers": [
                        {
                            "id": "M1",
                            "width": 250.0,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": [],
                            "anchors": [],
                            "guides": []
                        },
                        {
                            "id": "M2",
                            "width": 300.0,
                            "master": {"type": "DefaultForMaster", "master": "M2"},
                            "shapes": [],
                            "anchors": [],
                            "guides": []
                        }
                    ]
                }
            ],
            "features": {"classes": {}, "prefixes": {}, "features": []},
            "names": {"family_name": {"dflt": "CT6Test"}}
        });

        let mut font: Font = serde_json::from_value(font_json).unwrap();
        let (mut state, _shards) = CloudRoomState::seed_from_font(&font, None).unwrap();

        // 1. Edit only M1 width -> changed_layer_ids == ["M1"], root_changed == false
        font.glyphs.get_mut("idotless").unwrap().layers[0].width = 280.0;
        let updates = state
            .encode_push_updates_with_meta(&font, &["idotless".to_string()], &[], false)
            .unwrap();
        let g_upd = updates
            .iter()
            .find(|u| u.shard_id.starts_with("glyph:"))
            .expect("expected glyph shard update");
        assert_eq!(
            g_upd.glyph_meta,
            Some(GlyphShardPushMeta {
                glyph_name: "idotless".to_string(),
                changed_layer_ids: vec!["M1".to_string()],
                root_changed: false,
            })
        );

        // Retry before commit_push must preserve the exact same glyph_meta
        let retry_updates = state
            .encode_push_updates_with_meta(&font, &["idotless".to_string()], &[], false)
            .unwrap();
        let g_retry = retry_updates
            .iter()
            .find(|u| u.shard_id.starts_with("glyph:"))
            .expect("expected glyph shard update on retry");
        assert_eq!(g_retry.glyph_meta, g_upd.glyph_meta);

        // Commit push clears pending meta
        state.commit_push();

        // 2. Edit both M1 and M2 -> changed_layer_ids == ["M1", "M2"], root_changed == false
        {
            let g = font.glyphs.get_mut("idotless").unwrap();
            g.layers[0].width = 290.0;
            g.layers[1].width = 340.0;
        }
        let both_updates = state
            .encode_push_updates_with_meta(&font, &["idotless".to_string()], &[], false)
            .unwrap();
        let g_both = both_updates
            .iter()
            .find(|u| u.shard_id.starts_with("glyph:"))
            .expect("expected glyph shard update for both layers");
        assert_eq!(
            g_both.glyph_meta,
            Some(GlyphShardPushMeta {
                glyph_name: "idotless".to_string(),
                changed_layer_ids: vec!["M1".to_string(), "M2".to_string()],
                root_changed: false,
            })
        );
        state.commit_push();

        // 3. Edit glyph-root field (codepoints) -> root_changed == true
        font.glyphs
            .get_mut("idotless")
            .unwrap()
            .codepoints
            .push(0xE001);
        let root_updates = state
            .encode_push_updates_with_meta(&font, &["idotless".to_string()], &[], false)
            .unwrap();
        let g_root = root_updates
            .iter()
            .find(|u| u.shard_id.starts_with("glyph:"))
            .expect("expected glyph shard update for root change");
        let meta = g_root.glyph_meta.as_ref().expect("glyph_meta present");
        assert_eq!(meta.glyph_name, "idotless");
        assert!(meta.root_changed);
        assert!(meta.changed_layer_ids.is_empty());
        state.commit_push();

        // 4. Delete a layer -> root_changed == true
        font.glyphs.get_mut("idotless").unwrap().layers.pop();
        let del_updates = state
            .encode_push_updates_with_meta(&font, &["idotless".to_string()], &[], false)
            .unwrap();
        let g_del = del_updates
            .iter()
            .find(|u| u.shard_id.starts_with("glyph:"))
            .expect("expected glyph shard update for deleted layer");
        let del_meta = g_del.glyph_meta.as_ref().expect("glyph_meta present");
        assert_eq!(del_meta.glyph_name, "idotless");
        assert!(del_meta.root_changed);
    }

    #[test]
    fn cw228_delete_ypath_by_id_numeric_id_deletes_matching_id_not_index() {
        use yrs::{Array, Map, Transact};
        let doc = yrs::Doc::new();
        let root = doc.get_or_insert_map("glyph");
        {
            let mut txn = doc.transact_mut();
            let layers = root.insert(&mut txn, "layers", yrs::MapPrelim::<yrs::Any>::new());
            let drawing = layers.insert(&mut txn, "L1", yrs::MapPrelim::<yrs::Any>::new());
            let by_id = drawing.insert(&mut txn, "anchorsById", yrs::MapPrelim::<yrs::Any>::new());
            let a_top = by_id.insert(&mut txn, "top", yrs::MapPrelim::<yrs::Any>::new());
            a_top.insert(&mut txn, "name", "top");
            let a_zero = by_id.insert(&mut txn, "0", yrs::MapPrelim::<yrs::Any>::new());
            a_zero.insert(&mut txn, "name", "zero");
            let order = drawing.insert(
                &mut txn,
                "anchorOrder",
                yrs::ArrayPrelim::from(vec!["top", "0"]),
            );
            let _ = order;

            crate::ydoc_path::delete_ypath(
                &mut txn,
                &root,
                &[json!("layers"), json!("L1"), json!("anchorsById"), json!("0")],
            )
            .expect("delete anchorsById/0 must succeed");
        }
        let txn = doc.transact();
        let yrs::types::Value::YMap(layers) = root.get(&txn, "layers").unwrap() else {
            panic!("layers missing");
        };
        let yrs::types::Value::YMap(drawing) = layers.get(&txn, "L1").unwrap() else {
            panic!("L1 missing");
        };
        let yrs::types::Value::YMap(by_id) = drawing.get(&txn, "anchorsById").unwrap() else {
            panic!("anchorsById missing");
        };
        let yrs::types::Value::YArray(order) = drawing.get(&txn, "anchorOrder").unwrap() else {
            panic!("anchorOrder missing");
        };
        assert!(by_id.get(&txn, "top").is_some(), "CW-228: 'top' anchor must stay intact");
        assert!(by_id.get(&txn, "0").is_none(), "CW-228: '0' anchor must be deleted");
        assert_eq!(order.len(&txn), 1);
        assert_eq!(order.get(&txn, 0), Some(yrs::types::Value::Any(yrs::Any::String("top".into()))));
    }

    #[test]
    fn ct110_font_header_fields_roundtrip_note_custom_ot_var_seq_and_cross_axis() {
        use yrs::{ReadTxn, Transact};
        let seed_doc = yrs::Doc::new();
        let font_map = seed_doc.get_or_insert_map("font");
        {
            let mut txn = seed_doc.transact_mut();
            let init_val = serde_json::to_value(&babelfont::Font::new()).unwrap();
            for (k, v) in init_val.as_object().unwrap() {
                crate::ydoc::insert_json_as_ytype(&mut txn, &font_map, k, v);
            }
        }
        let seed_bytes = seed_doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        let (mut room, mut font) =
            crate::ydoc::CloudRoomState::from_document_set(&[("font-core", &seed_bytes)])
                .expect("init CloudRoomState");
        font.upm = 1000;
        font.masters
            .push(babelfont::Master::new("Regular", "M1", Default::default()));
        font.note = Some("Release notes".to_string());
        font.custom_ot_values.head_flags = Some(3);
        font.variation_sequences.insert((0xFE00, 0x0030), "zero.var".into());
        font.cross_axis_mappings.push(
            serde_json::from_value(json!({
                "description": "test-map",
                "input": {},
                "output": {},
                "active": true
            }))
            .unwrap(),
        );

        let _ = room
            .stage_local_edits(&font, &[], &[], true)
            .expect("stage_local_edits with optional header fields");
        let hydrated = room.hydrate_font().expect("hydrate_font");
        assert_eq!(hydrated.note.as_deref(), Some("Release notes"));
        assert_eq!(hydrated.custom_ot_values.head_flags, Some(3));
        assert_eq!(
            hydrated.variation_sequences.get(&(0xFE00, 0x0030)).map(|s| s.as_str()),
            Some("zero.var")
        );
        assert_eq!(hydrated.cross_axis_mappings.len(), 1);

        // Clearing optional fields must also remove them from font-core.
        let mut cleared = hydrated;
        cleared.note = None;
        cleared.custom_ot_values = Default::default();
        cleared.variation_sequences.clear();
        cleared.cross_axis_mappings.clear();
        let _ = room
            .stage_local_edits(&cleared, &[], &[], true)
            .expect("stage_local_edits after clearing");
        let hydrated2 = room.hydrate_font().expect("hydrate_font after clear");
        assert_eq!(hydrated2.note, None);
        assert!(hydrated2.custom_ot_values.is_empty());
        assert!(hydrated2.variation_sequences.is_empty());
        assert!(hydrated2.cross_axis_mappings.is_empty());
    }

    #[test]
    fn numbers_are_written_the_way_js_writes_them() {
        for (value, expected) in [
            (0.0, "0"),
            (-0.0, "0"),
            (100.0, "100"),
            (-12.5, "-12.5"),
            (0.1, "0.1"),
            (0.000001, "0.000001"),
            (0.0000001, "1e-7"),
            (1.5e-7, "1.5e-7"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e21, "1e+21"),
            (1.25e22, "1.25e+22"),
            (1.0 / 3.0, "0.3333333333333333"),
            (434.0, "434"),
        ] {
            assert_eq!(js_number_to_string(value).unwrap(), expected, "{value}");
        }
        assert!(js_number_to_string(f64::NAN).is_err());
    }

    fn counter() -> impl FnMut() -> String {
        let mut next = 0;
        move || {
            next += 1;
            format!("new-{next}")
        }
    }

    #[test]
    fn a_topology_encodes_to_the_string_js_writes() {
        let shapes = vec![
            json!({"id": "p", "closed": true, "nodes": [
                {"id": "a", "x": 1, "y": 2.5, "nodetype": "Line", "smooth": true},
                {"id": "b", "x": 3, "y": 4, "nodetype": "OffCurve"}
            ]}),
            json!({"id": "c", "reference": "A", "transform": {"translation": [0, 0]}}),
        ];
        let mut split = split_shapes_for_ydoc(&shapes, None, &mut counter()).unwrap();
        split.topology.g = next_generation(None, &split.topology.shapes);
        assert_eq!(
            encode_geometry_topology(&split.topology).unwrap(),
            r#"{"v":1,"g":1,"shapes":[{"id":"p","k":"P","c":true,"n":["a","b"],"t":["Line","OffCurve"],"s":[true,false]},{"id":"c","k":"C"}]}"#
        );
        assert_eq!(
            split.positions,
            vec![
                ("a".to_string(), "1 2.5".to_string()),
                ("b".to_string(), "3 4".to_string())
            ]
        );
        assert_eq!(JsonValue::Object(split.shape_data[0].1.clone()), json!({}));
        assert_eq!(
            JsonValue::Object(split.shape_data[1].1.clone()),
            json!({"reference": "A", "transform": {"translation": [0, 0]}})
        );
        let decoded =
            decode_geometry_topology(&encode_geometry_topology(&split.topology).unwrap()).unwrap();
        assert_eq!(decoded, split.topology);
    }

    #[test]
    fn shapes_without_ids_take_the_stored_ids_at_the_same_place() {
        let stored = split_shapes_for_ydoc(
            &[json!({"id": "p", "closed": true, "nodes": [
                {"id": "a", "x": 1, "y": 2, "nodetype": "Line"},
                {"id": "b", "x": 3, "y": 4, "nodetype": "Line"}
            ]})],
            None,
            &mut counter(),
        )
        .unwrap()
        .topology;
        let rewritten = split_shapes_for_ydoc(
            &[
                json!({"closed": true, "nodes": [
                    {"x": 10, "y": 2, "nodetype": "Line"},
                    {"id": "a", "x": 30, "y": 4, "nodetype": "Line"}
                ]}),
                json!({"reference": "B"}),
            ],
            Some(&stored),
            &mut counter(),
        )
        .unwrap();
        let TopologyShape::Path { id, n, .. } = &rewritten.topology.shapes[0] else {
            panic!("path expected");
        };
        assert_eq!(id, "p");
        // `a` is claimed by the written node, so the first node gets a new id.
        assert_eq!(n, &vec!["new-1".to_string(), "a".to_string()]);
        assert_eq!(rewritten.topology.shapes[1].id(), "new-2");
    }

    #[test]
    fn inputs_the_worker_never_writes_are_refused() {
        let mut ids = counter();
        for shape in [
            json!({"id": "p", "nodes": [{"id": "a", "x": 1, "y": 2, "nodetype": "Line"}]}),
            json!({"id": "p", "closed": true, "nodes": [{"id": "a", "x": 1, "y": 2}]}),
            json!({"id": "p", "closed": true, "nodes": [{"id": "a", "x": "1", "y": 2, "nodetype": "Line"}]}),
            json!({"id": "p", "closed": true, "nodes": [{"id": "a", "x": 1, "y": 2, "nodetype": "Bogus"}]}),
            json!({"Path": {"nodes": []}}),
            json!({"id": "x"}),
        ] {
            let result = split_shapes_for_ydoc(&[shape.clone()], None, &mut ids)
                .and_then(|split| encode_geometry_topology(&split.topology));
            assert!(result.is_err(), "{shape}");
        }
        let duplicate = split_shapes_for_ydoc(
            &[
                json!({"id": "p", "closed": true, "nodes": [{"id": "a", "x": 1, "y": 2, "nodetype": "Line"}]}),
                json!({"id": "q", "closed": true, "nodes": [{"id": "a", "x": 1, "y": 2, "nodetype": "Line"}]}),
            ],
            None,
            &mut ids,
        )
        .unwrap();
        assert!(encode_geometry_topology(&duplicate.topology).is_err());
    }

    #[test]
    fn a_damaged_stored_topology_is_refused() {
        for raw in [
            "not json",
            r#"{"v":2,"g":1,"shapes":[]}"#,
            r#"{"v":1,"shapes":[]}"#,
            r#"{"v":1,"g":1,"shapes":[{"id":"p","k":"P","c":true,"n":["a"],"t":["Line"]}]}"#,
            r#"{"v":1,"g":1,"shapes":[{"id":"p","k":"Q"}]}"#,
        ] {
            assert!(decode_geometry_topology(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn the_generation_moves_only_when_the_shapes_change() {
        let stored = GeometryTopology {
            v: 1,
            g: 4,
            shapes: vec![TopologyShape::Component {
                id: "c".into(),
                k: "C".into(),
            }],
        };
        assert_eq!(next_generation(Some(&stored), &stored.shapes), 4);
        assert_eq!(next_generation(Some(&stored), &[]), 5);
        assert_eq!(next_generation(None, &[]), 1);
    }
}

}


pub mod ydoc_read {
// Canonical `yrs::Doc` → Babelfont JSON read codec.
//
// Replaces the duplicated JS readers (`fromYType`, `fromYDrawing`, `fromYGlyphMap`,
// `yDocToJson`, `readLiveIndexedPairIds`) in `webapp/js/change-bridge-ydoc.ts`
// with a single Rust implementation operating directly on `yrs::MapRef` / `yrs::Doc`.

use crate::drawing_geometry::{
    DRAWING_GEOMETRY_TOPOLOGY_KEY, DRAWING_NODE_POSITIONS_KEY, DRAWING_OFFSET_KEY,
    DRAWING_SHAPE_DATA_KEY, GLYPH_FORMAT_VERSION_KEY, GLYPH_FORMAT_VERSION_WITH_OFFSET,
};
use crate::ydoc_write::{read_drawing_geometry, DRAWING_FORMAT_SPECIFIC_KEY};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::HashSet;
use yrs::types::Value;
use yrs::{Any, Array, Map, ReadTxn};

const MEMBERSHIP_DICT_KEYS: [&str; 5] = [
    "first_kern_groups",
    "second_kern_groups",
    "first_kern_groups_rtl",
    "second_kern_groups_rtl",
    "codepointIndex",
];

/// Error kind distinguishing `MissingDrawingError`, `DrawingGeometryIntegrityError`, and `TypeError`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum YDocReadError {
    MissingDrawing(String),
    GeometryIntegrity(String),
    Type(String),
}

impl YDocReadError {
    pub fn prefixed(&self) -> String {
        match self {
            YDocReadError::MissingDrawing(msg) => format!("MISSING_DRAWING:{msg}"),
            YDocReadError::GeometryIntegrity(msg) => format!("INTEGRITY:{msg}"),
            YDocReadError::Type(msg) => format!("TYPE:{msg}"),
        }
    }
}

use super::any_to_json;

pub fn membership_map_to_array<T: ReadTxn>(txn: &T, map: &yrs::MapRef, numeric: bool) -> JsonValue {
    if numeric {
        let mut nums: Vec<f64> = map
            .keys(txn)
            .filter_map(|k| k.parse::<f64>().ok().filter(|v| v.is_finite()))
            .collect();
        nums.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        JsonValue::Array(
            nums.into_iter()
                .map(|n| {
                    if n.fract() == 0.0 && n >= (i64::MIN as f64) && n <= (i64::MAX as f64) {
                        JsonValue::Number((n as i64).into())
                    } else {
                        serde_json::Number::from_f64(n)
                            .map(JsonValue::Number)
                            .unwrap_or(JsonValue::Null)
                    }
                })
                .collect(),
        )
    } else {
        let mut keys: Vec<String> = map.keys(txn).map(str::to_string).collect();
        keys.sort();
        JsonValue::Array(keys.into_iter().map(JsonValue::String).collect())
    }
}

fn kern_groups_from_y<T: ReadTxn>(txn: &T, value: Value) -> JsonValue {
    let mut result = JsonMap::new();
    let Value::YMap(groups_map) = value else {
        if let Value::Any(Any::Map(plain)) = value {
            for (group, names) in plain.iter() {
                let list = match names {
                    Any::Array(arr) => arr
                        .iter()
                        .map(|v| match v {
                            Any::String(s) => JsonValue::String(s.to_string()),
                            other => JsonValue::String(any_to_json(other).to_string()),
                        })
                        .collect(),
                    _ => Vec::new(),
                };
                result.insert(group.clone(), JsonValue::Array(list));
            }
        }
        return JsonValue::Object(result);
    };
    for (group, group_val) in groups_map.iter(txn) {
        match group_val {
            Value::YMap(m) => {
                result.insert(group.to_string(), membership_map_to_array(txn, &m, false));
            }
            Value::YArray(a) => {
                let items: Vec<JsonValue> = a
                    .iter(txn)
                    .map(|v| match v {
                        Value::Any(Any::String(s)) => JsonValue::String(s.to_string()),
                        Value::Any(other) => JsonValue::String(any_to_json(&other).to_string()),
                        _ => JsonValue::String(String::new()),
                    })
                    .collect();
                result.insert(group.to_string(), JsonValue::Array(items));
            }
            _ => {}
        }
    }
    JsonValue::Object(result)
}

fn indexed_keys(array_key: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match array_key {
        "anchors" => Some(("anchorsById", "anchorOrder", "anchor")),
        "guides" => Some(("guidesById", "guideOrder", "guide")),
        "features" => Some(("featuresById", "featureOrder", "feature")),
        "shapes" => Some(("shapesById", "shapeOrder", "shape")),
        "nodes" => Some(("nodesById", "nodeOrder", "node")),
        _ => None,
    }
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct SkippedPairTrace {
    pub glyphs: Vec<String>,
    pub order: String,
    pub deleted: Vec<String>,
    pub repeated: Vec<String>,
}

/// Read the live, deduplicated IDs of a keyed pair (`*ById` + `*Order`).
pub fn read_keyed_pair_ids<T: ReadTxn>(
    txn: &T,
    by_id: &yrs::MapRef,
    order: &yrs::ArrayRef,
    array_key: &str,
) -> Result<(Vec<String>, Vec<String>, Vec<String>), YDocReadError> {
    let (by_id_key, order_key, entry_name) = indexed_keys(array_key).ok_or_else(|| {
        YDocReadError::MissingDrawing(format!("Unknown indexed collection {array_key}"))
    })?;
    let mut ids = Vec::new();
    let mut deleted = Vec::new();
    let mut repeated = Vec::new();
    let mut listed = HashSet::new();
    for val in order.iter(txn) {
        let Value::Any(Any::String(id)) = val else {
            return Err(YDocReadError::MissingDrawing(format!(
                "The {array_key} are damaged in the document: {order_key} holds a value that is not an id."
            )));
        };
        let id_str = id.to_string();
        if !listed.insert(id_str.clone()) {
            repeated.push(id_str);
            continue;
        }
        if by_id.get(txn, &id_str).is_none() {
            deleted.push(id_str);
            continue;
        }
        ids.push(id_str);
    }
    for key in by_id.keys(txn) {
        if !listed.contains(key) {
            return Err(YDocReadError::MissingDrawing(format!(
                "Indexed-map integrity error: {by_id_key} holds {entry_name} id {key}, which {order_key} does not list."
            )));
        }
    }
    Ok((ids, deleted, repeated))
}

pub(crate) fn get_ordered_map_entries<T: ReadTxn>(
    txn: &T,
    map: &yrs::MapRef,
    order_val: Option<Value>,
) -> Vec<(String, Value)> {
    let mut entries = Vec::new();
    let mut included = HashSet::new();
    if let Some(Value::YArray(order)) = order_val {
        for val in order.iter(txn) {
            let id = match val {
                Value::Any(Any::String(s)) => s.to_string(),
                Value::Any(other) => any_to_json(&other).to_string(),
                _ => continue,
            };
            if !included.insert(id.clone()) {
                continue;
            }
            if let Some(entry) = map.get(txn, &id) {
                entries.push((id, entry));
            }
        }
    }
    for (id, entry) in map.iter(txn) {
        if included.insert(id.to_string()) {
            entries.push((id.to_string(), entry));
        }
    }
    entries
}

/// CW-87: Populate a `babelfont::FormatSpecific` directly from a `yrs::MapRef`
/// without building an intermediate `serde_json::Map`.
/// CW-229d: Minimum key count in a glyph or layer `format_specific` map before
/// offloading non-compile keys to `YRS_FS_BACKING`. Normal glyphs (<= 32 user/plugin
/// keys) retain all keys in `DOC_STORE` and `SHARED_ACTIVE_FONT` so worker exports
/// (`export_cached_font_as_babelfont_json`) remain 100% lossless, while bloated
/// metadata blobs (> 32 keys, e.g. 600+ parted fuzz keys) stay single-copy in
/// `YRS_DOC_ARENA`.
pub const YRS_FS_BACKING_MIN_KEYS: usize = 32;

pub fn from_ymap_to_format_specific<T: ReadTxn>(
    txn: &T,
    m: &yrs::MapRef,
) -> babelfont::FormatSpecific {
    from_ymap_to_format_specific_filtered(txn, m, |_| true)
}

/// CW-229d: Read all keys when `m.len(txn) <= YRS_FS_BACKING_MIN_KEYS`, or only
/// compile-relevant keys when `m.len(txn) > YRS_FS_BACKING_MIN_KEYS` (returning
/// `true` in the second tuple element when non-compile keys were offloaded).
pub fn from_ymap_to_format_specific_or_compile_if_large<T: ReadTxn>(
    txn: &T,
    m: &yrs::MapRef,
) -> (babelfont::FormatSpecific, bool) {
    if (m.len(txn) as usize) > YRS_FS_BACKING_MIN_KEYS {
        (from_ymap_to_compile_format_specific(txn, m), true)
    } else {
        (from_ymap_to_format_specific(txn, m), false)
    }
}

/// CW-229: Read only compile-relevant keys from a `format_specific` Y.Map so
/// `DOC_STORE` and `SHARED_ACTIVE_FONT` never duplicate large editor-only keys
/// that remain authoritative in `YRS_DOC_ARENA`.
pub fn from_ymap_to_compile_format_specific<T: ReadTxn>(
    txn: &T,
    m: &yrs::MapRef,
) -> babelfont::FormatSpecific {
    from_ymap_to_format_specific_filtered(
        txn,
        m,
        crate::compile::is_compile_relevant_glyph_or_layer_fs_key,
    )
}

fn from_ymap_to_format_specific_filtered<T: ReadTxn>(
    txn: &T,
    m: &yrs::MapRef,
    mut keep: impl FnMut(&str) -> bool,
) -> babelfont::FormatSpecific {
    let mut fs = babelfont::FormatSpecific::default();
    for (k, v) in m.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined))
            || k == crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY
            || !keep(k)
        {
            continue;
        }
        let val = crate::ydoc::yval_to_json(txn, v);
        fs.insert(k.to_string(), val);
    }
    fs
}

fn any_map_to_format_specific_filtered(
    map: &std::collections::HashMap<String, Any>,
    mut keep: impl FnMut(&str) -> bool,
) -> babelfont::FormatSpecific {
    let mut fs = babelfont::FormatSpecific::default();
    for (k, v) in map.iter() {
        if matches!(v, Any::Undefined)
            || k == crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY
            || !keep(k.as_str())
        {
            continue;
        }
        fs.insert(k.clone(), any_to_json(v));
    }
    fs
}

/// CW-99: Zero-DOM streaming `serde::Serialize` wrapper over a `yrs::MapRef` that
/// skips `Any::Undefined` entries (matching `from_ymap` semantics).
struct YMapSkipUndefinedJsonSer<'a, T: ReadTxn> {
    txn: &'a T,
    map: &'a yrs::MapRef,
}

impl<'a, T: ReadTxn> serde::Serialize for YMapSkipUndefinedJsonSer<'a, T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut entries: Vec<(&str, Value)> = self
            .map
            .iter(self.txn)
            .filter(|(_, v)| !matches!(v, Value::Any(Any::Undefined)))
            .collect();
        entries.sort_unstable_by_key(|(k, _)| *k);
        let mut out = serializer.serialize_map(Some(entries.len()))?;
        for (k, v) in entries {
            out.serialize_entry(
                k,
                &crate::ydoc::YValJsonSer {
                    txn: self.txn,
                    val: &v,
                },
            )?;
        }
        out.end()
    }
}

/// CW-99: Streaming JSON value that keeps large `format_specific` `yrs::MapRef`s
/// unmaterialized until `serde_json::to_writer`, avoiding intermediate
/// `serde_json::Value` DOM allocation.
pub enum StreamableYValue<'a, T: ReadTxn> {
    Json(JsonValue),
    YMapRef(&'a T, yrs::MapRef),
    Object(std::collections::BTreeMap<String, StreamableYValue<'a, T>>),
    Array(Vec<StreamableYValue<'a, T>>),
}

impl<'a, T: ReadTxn> serde::Serialize for StreamableYValue<'a, T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::{SerializeMap, SerializeSeq};
        match self {
            Self::Json(v) => v.serialize(serializer),
            Self::YMapRef(txn, map) => {
                YMapSkipUndefinedJsonSer { txn: *txn, map }.serialize(serializer)
            }
            Self::Object(map) => {
                let mut out = serializer.serialize_map(Some(map.len()))?;
                for (k, v) in map {
                    out.serialize_entry(k, v)?;
                }
                out.end()
            }
            Self::Array(items) => {
                let mut out = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    out.serialize_element(item)?;
                }
                out.end()
            }
        }
    }
}

fn json_obj_to_streamable<'a, T: ReadTxn>(
    val: JsonValue,
) -> std::collections::BTreeMap<String, StreamableYValue<'a, T>> {
    let mut out = std::collections::BTreeMap::new();
    if let JsonValue::Object(map) = val {
        for (k, v) in map {
            out.insert(k, StreamableYValue::Json(v));
        }
    }
    out
}

/// CW-99: Streaming version of `from_ydrawing_map` that streams non-empty
/// `format_specific` `Y.Map`s directly via `YMapSkipUndefinedJsonSer`.
pub fn from_ydrawing_map_streamable<'a, T: ReadTxn>(
    txn: &'a T,
    drawing_map: &yrs::MapRef,
    glyph_name: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<StreamableYValue<'a, T>, YDocReadError> {
    let fs_ymap = match drawing_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY) {
        Some(Value::YMap(m)) if m.len(txn) > 0 => Some(m),
        _ => None,
    };
    if let Some(fs_map) = fs_ymap {
        let (val, _) =
            from_ydrawing_map_inner(txn, drawing_map, glyph_name, traces, FsMode::SkipYMap, false)?;
        let mut out = json_obj_to_streamable(val);
        out.insert(
            DRAWING_FORMAT_SPECIFIC_KEY.to_string(),
            StreamableYValue::YMapRef(txn, fs_map),
        );
        Ok(StreamableYValue::Object(out))
    } else {
        Ok(StreamableYValue::Json(from_ydrawing_map(
            txn,
            drawing_map,
            glyph_name,
            traces,
        )?))
    }
}

/// CW-99 / CW-184: Streaming version of `from_yglyph_map` delegating to
/// `from_yglyph_map_inner(..., FsMode::SkipYMap)` and attaching glyph-level and
/// per-layer `format_specific` `Y.Map`s as unmaterialized `StreamableYValue::YMapRef`.
pub fn from_yglyph_map_streamable<'a, T: ReadTxn>(
    txn: &'a T,
    glyph_map: &yrs::MapRef,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<StreamableYValue<'a, T>, YDocReadError> {
    let (val, _has_glyph_fs, _layer_has_fs, layer_ids) =
        from_yglyph_map_inner(txn, glyph_map, traces, FsMode::SkipYMap)?;
    let mut out = json_obj_to_streamable(val);
    if let Some(fs_val) = glyph_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY) {
        match fs_val {
            Value::YMap(fs_map) => {
                out.insert(
                    DRAWING_FORMAT_SPECIFIC_KEY.to_string(),
                    StreamableYValue::YMapRef(txn, fs_map),
                );
            }
            Value::Any(Any::Map(_)) => {
                out.insert(
                    DRAWING_FORMAT_SPECIFIC_KEY.to_string(),
                    StreamableYValue::Json(from_yval(txn, fs_val, Some(DRAWING_FORMAT_SPECIFIC_KEY), traces)?),
                );
            }
            _ => {}
        }
    }
    if let Some(Value::YMap(drawings_map)) = glyph_map.get(txn, "layers") {
        if let Some(StreamableYValue::Json(JsonValue::Array(raw_drawings))) = out.remove("layers") {
            let mut stream_drawings = Vec::with_capacity(raw_drawings.len());
            for (drawing_val, drawing_id) in raw_drawings.into_iter().zip(layer_ids.iter()) {
                let fs_ymap = match drawings_map.get(txn, drawing_id.as_str()) {
                    Some(Value::YMap(dm)) => match dm.get(txn, DRAWING_FORMAT_SPECIFIC_KEY) {
                        Some(Value::YMap(m)) if m.len(txn) > 0 => Some(m),
                        _ => None,
                    },
                    _ => None,
                };
                if let Some(fs_map) = fs_ymap {
                    let mut d_out = json_obj_to_streamable(drawing_val);
                    d_out.insert(
                        DRAWING_FORMAT_SPECIFIC_KEY.to_string(),
                        StreamableYValue::YMapRef(txn, fs_map),
                    );
                    stream_drawings.push(StreamableYValue::Object(d_out));
                } else {
                    stream_drawings.push(StreamableYValue::Json(drawing_val));
                }
            }
            out.insert(
                "layers".to_string(),
                StreamableYValue::Array(stream_drawings),
            );
        }
    }
    Ok(StreamableYValue::Object(out))
}

/// CW-99: Streaming version of `from_ymap` (`fromYType` semantics) that avoids
/// materializing `format_specific` `Y.Map`s into `serde_json::Value` DOMs.
pub fn from_ymap_streamable<'a, T: ReadTxn>(
    txn: &'a T,
    map: &yrs::MapRef,
    parent_sub: Option<&str>,
    is_drawing: bool,
    glyph_name: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<StreamableYValue<'a, T>, YDocReadError> {
    if matches!(map.get(txn, "layers"), Some(Value::YMap(_))) {
        return from_yglyph_map_streamable(txn, map, traces);
    }
    if let Some(sub) = parent_sub {
        if MEMBERSHIP_DICT_KEYS.contains(&sub) {
            return Ok(StreamableYValue::Json(kern_groups_from_y(
                txn,
                Value::YMap(map.clone()),
            )));
        }
        if sub == DRAWING_FORMAT_SPECIFIC_KEY {
            return Ok(StreamableYValue::YMapRef(txn, map.clone()));
        }
    }
    if is_drawing
        || map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
        || matches!(map.get(txn, "anchorsById"), Some(Value::YMap(_)))
        || matches!(map.get(txn, "guidesById"), Some(Value::YMap(_)))
    {
        return from_ydrawing_map_streamable(txn, map, glyph_name, traces);
    }
    Ok(StreamableYValue::Json(from_ymap(
        txn, map, parent_sub, is_drawing, glyph_name, traces,
    )?))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FsMode {
    InlineJson,
    SkipYMap,
}

/// CW-97: Read a drawing `Y.Map` WITHOUT materializing its `format_specific`
/// `Y.Map`, so callers can validate `id` and geometry before displacing the old
/// layer and then read `format_specific` infallibly via `from_ymap_to_format_specific`.
pub fn from_ydrawing_map_without_fs<T: ReadTxn>(
    txn: &T,
    drawing_map: &yrs::MapRef,
    glyph_name: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<(JsonValue, Option<yrs::MapRef>, bool), YDocReadError> {
    let fs_ymap = match drawing_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY) {
        Some(Value::YMap(m)) if m.len(txn) > 0 => Some(m),
        _ => None,
    };
    let (val, has_fs) =
        from_ydrawing_map_inner(txn, drawing_map, glyph_name, traces, FsMode::SkipYMap, false)?;
    Ok((val, fs_ymap, has_fs))
}

/// Convert a drawing `Y.Map` back into flat Babelfont drawing JSON.
pub fn from_ydrawing_map<T: ReadTxn>(
    txn: &T,
    drawing_map: &yrs::MapRef,
    glyph_name: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    let (val, _) =
        from_ydrawing_map_inner(txn, drawing_map, glyph_name, traces, FsMode::InlineJson, false)?;
    Ok(val)
}

fn from_ydrawing_map_inner<T: ReadTxn>(
    txn: &T,
    drawing_map: &yrs::MapRef,
    glyph_name: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
    fs_mode: FsMode,
    require_offset: bool,
) -> Result<(JsonValue, bool), YDocReadError> {
    let mut obj = JsonMap::new();
    let mut has_fs_key = false;
    let mut saw_valid_offset = false;
    for (k, v) in drawing_map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        if k == DRAWING_OFFSET_KEY {
            let val = from_yval(txn, v, Some(k), traces)?;
            let Some(num) = val.as_f64().filter(|n| n.is_finite()) else {
                return Err(YDocReadError::MissingDrawing(
                    "Drawing has a non-finite offset in the document.".to_string(),
                ));
            };
            saw_valid_offset = true;
            if num != 0.0 {
                if let Some(n) = serde_json::Number::from_f64(num) {
                    obj.insert(k.to_string(), JsonValue::Number(n));
                }
            }
            continue;
        }
        if matches!(
            k,
            "anchorsById"
                | "anchorOrder"
                | "guidesById"
                | "guideOrder"
                | "shapes"
                | "anchors"
                | "guides"
                | DRAWING_GEOMETRY_TOPOLOGY_KEY
                | DRAWING_NODE_POSITIONS_KEY
                | DRAWING_SHAPE_DATA_KEY
        ) {
            continue;
        }
        if k == DRAWING_FORMAT_SPECIFIC_KEY {
            if let Value::YMap(ref fs_map) = v {
                if fs_map.len(txn) == 0 {
                    continue;
                }
                if fs_mode == FsMode::SkipYMap {
                    has_fs_key = true;
                    continue;
                }
            }
        }
        obj.insert(k.to_string(), from_yval(txn, v, Some(k), traces)?);
    }

    // Shapes: normalized geometry takes precedence; never fall back on integrity error.
    let shapes = if drawing_map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
        read_drawing_geometry(txn, drawing_map)
            .map_err(|err| {
                if err.is_integrity() {
                    YDocReadError::GeometryIntegrity(err.message().to_string())
                } else {
                    YDocReadError::Type(err.message().to_string())
                }
            })?
            .unwrap_or_default()
    } else if let Some(Value::YArray(shapes_arr)) = drawing_map.get(txn, "shapes") {
        let mut out = Vec::new();
        for item in shapes_arr.iter(txn) {
            out.push(from_yval(txn, item, None, traces)?);
        }
        out
    } else {
        Vec::new()
    };
    obj.insert("shapes".to_string(), JsonValue::Array(shapes));

    // CW-134: Shared indexed-pair / legacy flat-list decoder for anchors and guides.
    fn read_drawing_indexed_collection<T: ReadTxn>(
        txn: &T,
        drawing_map: &yrs::MapRef,
        glyph_name: Option<&str>,
        traces: &mut Vec<SkippedPairTrace>,
        collection_key: &str,
        by_id_key: &str,
        order_key: &str,
        singular: &str,
        validate_id: bool,
    ) -> Result<Option<JsonValue>, YDocReadError> {
        match (
            drawing_map.get(txn, by_id_key),
            drawing_map.get(txn, order_key),
        ) {
            (Some(Value::YMap(by_id)), Some(Value::YArray(order))) => {
                let (ids, deleted, repeated) =
                    read_keyed_pair_ids(txn, &by_id, &order, collection_key)?;
                if !deleted.is_empty() || !repeated.is_empty() {
                    traces.push(SkippedPairTrace {
                        glyphs: glyph_name.map(|g| vec![g.to_string()]).unwrap_or_default(),
                        order: order_key.to_string(),
                        deleted,
                        repeated,
                    });
                }
                let mut items = Vec::with_capacity(ids.len());
                for item_id in ids {
                    let Some(val) = by_id.get(txn, &item_id) else {
                        return Err(YDocReadError::MissingDrawing(format!(
                            "Indexed-map integrity error: {order_key} references missing {singular} id {item_id}."
                        )));
                    };
                    let item_json = from_yval(txn, val, None, traces)?;
                    if validate_id {
                        let valid_id = item_json
                            .as_object()
                            .and_then(|m| m.get("id"))
                            .and_then(JsonValue::as_str);
                        if valid_id != Some(item_id.as_str()) {
                            let actual = match valid_id {
                                Some(s) if !s.is_empty() => format!("the id “{s}”"),
                                _ => "no id".to_string(),
                            };
                            let label = if singular == "anchor" { "Anchor" } else { singular };
                            return Err(YDocReadError::MissingDrawing(format!(
                                "{label} “{item_id}” has {actual} in the document."
                            )));
                        }
                    }
                    items.push(item_json);
                }
                Ok(Some(JsonValue::Array(items)))
            }
            (None, None) => match drawing_map.get(txn, collection_key) {
                None => Ok(None),
                Some(Value::YArray(arr)) => {
                    let mut out = Vec::new();
                    for item in arr.iter(txn) {
                        out.push(from_yval(txn, item, None, traces)?);
                    }
                    Ok(Some(JsonValue::Array(out)))
                }
                Some(Value::Any(Any::Array(arr))) => Ok(Some(JsonValue::Array(
                    arr.iter().map(any_to_json).collect(),
                ))),
                Some(_) => Err(YDocReadError::MissingDrawing(format!(
                    "The {collection_key} are damaged in the document: the flat {collection_key} entry is not a list."
                ))),
            },
            (Some(Value::YMap(_)), _) => Err(YDocReadError::MissingDrawing(format!(
                "The {collection_key} are damaged in the document: {order_key} is missing or not a list."
            ))),
            _ => Err(YDocReadError::MissingDrawing(format!(
                "The {collection_key} are damaged in the document: {by_id_key} is missing or not a map."
            ))),
        }
    }

    if let Some(anchors) = read_drawing_indexed_collection(
        txn,
        drawing_map,
        glyph_name,
        traces,
        "anchors",
        "anchorsById",
        "anchorOrder",
        "anchor",
        true,
    )? {
        obj.insert("anchors".to_string(), anchors);
    }
    if let Some(guides) = read_drawing_indexed_collection(
        txn,
        drawing_map,
        glyph_name,
        traces,
        "guides",
        "guidesById",
        "guideOrder",
        "guide",
        false,
    )? {
        obj.insert("guides".to_string(), guides);
    }

    if require_offset && !saw_valid_offset {
        return Err(YDocReadError::MissingDrawing(
            "Drawing is missing its offset in the document.".to_string(),
        ));
    }

    if !obj.contains_key("master") {
        obj.insert(
            "master".to_string(),
            serde_json::json!({ "type": "FreeFloating" }),
        );
    }

    Ok((JsonValue::Object(obj), has_fs_key))
}

/// Convert a glyph `Y.Map` back into flat Babelfont glyph JSON.
pub fn from_yglyph_map<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    let (val, _, _, _) =
        from_yglyph_map_inner(txn, glyph_map, traces, FsMode::InlineJson)?;
    Ok(val)
}

/// CW-148: Phase 1 of two-phase glyph hydration — decode non-`format_specific` fields
/// and ordered layer IDs without materializing any `format_specific` `Y.Map`s yet.
pub fn from_yglyph_map_without_fs<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<(JsonValue, Vec<String>, bool, Vec<bool>), YDocReadError> {
    let (val, has_g, has_l, layer_ids) =
        from_yglyph_map_inner(txn, glyph_map, traces, FsMode::SkipYMap)?;
    Ok((val, layer_ids, has_g, has_l))
}

/// CW-148: Phase 2 of two-phase glyph hydration — read glyph-level and per-layer
/// `format_specific` directly into `babelfont::FormatSpecific` after `glyph_val` is dropped.
pub fn read_yglyph_format_specific<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    layer_ids: &[String],
) -> (
    Option<babelfont::FormatSpecific>,
    Vec<Option<babelfont::FormatSpecific>>,
) {
    read_yglyph_format_specific_filtered(txn, glyph_map, layer_ids, |_| true)
}

/// CW-229d: Read glyph & layer `format_specific` maps, retaining all keys when
/// a map has `<= YRS_FS_BACKING_MIN_KEYS` entries and filtering to compile-relevant
/// keys only when a map exceeds `YRS_FS_BACKING_MIN_KEYS`. Returns
/// `(glyph_fs, layer_fs, glyph_offloaded, offloaded_layer_ids)`.
pub fn read_yglyph_format_specific_with_offload_flags<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    layer_ids: &[String],
) -> (
    Option<babelfont::FormatSpecific>,
    Vec<Option<babelfont::FormatSpecific>>,
    bool,
    Vec<String>,
) {
    let (glyph_fs, glyph_offloaded) = match glyph_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY) {
        Some(Value::YMap(fs_map)) => {
            let (fs, offloaded) = from_ymap_to_format_specific_or_compile_if_large(txn, &fs_map);
            (Some(fs), offloaded)
        }
        Some(Value::Any(Any::Map(any_map))) => {
            if any_map.len() > YRS_FS_BACKING_MIN_KEYS {
                (
                    Some(any_map_to_format_specific_filtered(
                        &any_map,
                        crate::compile::is_compile_relevant_glyph_or_layer_fs_key,
                    )),
                    true,
                )
            } else {
                (
                    Some(any_map_to_format_specific_filtered(&any_map, |_| true)),
                    false,
                )
            }
        }
        _ => (None, false),
    };
    let mut layer_fs = Vec::with_capacity(layer_ids.len());
    let mut offloaded_layer_ids = Vec::new();
    if let Some(Value::YMap(drawings_map)) = glyph_map.get(txn, "layers") {
        for drawing_id in layer_ids {
            let (l_fs, l_offloaded) = match drawings_map.get(txn, drawing_id.as_str()) {
                Some(Value::YMap(dm)) => match dm.get(txn, DRAWING_FORMAT_SPECIFIC_KEY) {
                    Some(Value::YMap(fs_map)) => {
                        let (fs, offloaded) =
                            from_ymap_to_format_specific_or_compile_if_large(txn, &fs_map);
                        (Some(fs), offloaded)
                    }
                    Some(Value::Any(Any::Map(any_map))) => {
                        if any_map.len() > YRS_FS_BACKING_MIN_KEYS {
                            (
                                Some(any_map_to_format_specific_filtered(
                                    &any_map,
                                    crate::compile::is_compile_relevant_glyph_or_layer_fs_key,
                                )),
                                true,
                            )
                        } else {
                            (
                                Some(any_map_to_format_specific_filtered(&any_map, |_| true)),
                                false,
                            )
                        }
                    }
                    _ => (None, false),
                },
                _ => (None, false),
            };
            if l_offloaded {
                offloaded_layer_ids.push(drawing_id.clone());
            }
            layer_fs.push(l_fs);
        }
    }
    (glyph_fs, layer_fs, glyph_offloaded, offloaded_layer_ids)
}

/// CW-229: Filtered variant of `read_yglyph_format_specific` retaining only
/// compile-relevant keys in `DOC_STORE` / `SHARED_ACTIVE_FONT`.
pub fn read_yglyph_compile_format_specific<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    layer_ids: &[String],
) -> (
    Option<babelfont::FormatSpecific>,
    Vec<Option<babelfont::FormatSpecific>>,
) {
    read_yglyph_format_specific_filtered(
        txn,
        glyph_map,
        layer_ids,
        crate::compile::is_compile_relevant_glyph_or_layer_fs_key,
    )
}

fn read_yglyph_format_specific_filtered<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    layer_ids: &[String],
    mut keep: impl FnMut(&str) -> bool,
) -> (
    Option<babelfont::FormatSpecific>,
    Vec<Option<babelfont::FormatSpecific>>,
) {
    let glyph_fs = match glyph_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY) {
        Some(Value::YMap(fs_map)) => {
            Some(from_ymap_to_format_specific_filtered(txn, &fs_map, &mut keep))
        }
        Some(Value::Any(Any::Map(any_map))) => {
            Some(any_map_to_format_specific_filtered(&any_map, &mut keep))
        }
        _ => None,
    };
    let mut layer_fs = Vec::with_capacity(layer_ids.len());
    if let Some(Value::YMap(drawings_map)) = glyph_map.get(txn, "layers") {
        for drawing_id in layer_ids {
            let l_fs = match drawings_map.get(txn, drawing_id.as_str()) {
                Some(Value::YMap(dm)) => match dm.get(txn, DRAWING_FORMAT_SPECIFIC_KEY) {
                    Some(Value::YMap(fs_map)) => Some(from_ymap_to_format_specific_filtered(
                        txn, &fs_map, &mut keep,
                    )),
                    Some(Value::Any(Any::Map(any_map))) => {
                        Some(any_map_to_format_specific_filtered(&any_map, &mut keep))
                    }
                    _ => None,
                },
                _ => None,
            };
            layer_fs.push(l_fs);
        }
    }
    (glyph_fs, layer_fs)
}

/// CW-229: Locate the `format_specific` value on a glyph or one of its drawings.
fn locate_yglyph_fs_value<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    drawing_id: Option<&str>,
) -> Option<Value> {
    match drawing_id {
        None => glyph_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY),
        Some(did) => match glyph_map.get(txn, "layers") {
            Some(Value::YMap(drawings_map)) => match drawings_map.get(txn, did) {
                Some(Value::YMap(dm)) => dm.get(txn, DRAWING_FORMAT_SPECIFIC_KEY),
                _ => None,
            },
            _ => None,
        },
    }
}

/// CW-229: Read a single key from glyph or drawing `format_specific` in O(1).
pub fn read_yglyph_fs_key<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    drawing_id: Option<&str>,
    key: &str,
) -> Option<JsonValue> {
    match locate_yglyph_fs_value(txn, glyph_map, drawing_id)? {
        Value::YMap(fs_map) => match fs_map.get(txn, key)? {
            Value::Any(Any::Undefined) => None,
            v => Some(crate::ydoc::yval_to_json(txn, v)),
        },
        Value::Any(Any::Map(any_map)) => match any_map.get(key)? {
            Any::Undefined => None,
            v => Some(any_to_json(v)),
        },
        _ => None,
    }
}

/// CW-229: Check whether a key exists in glyph or drawing `format_specific` without allocating JSON.
pub fn has_yglyph_fs_key<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    drawing_id: Option<&str>,
    key: &str,
) -> bool {
    match locate_yglyph_fs_value(txn, glyph_map, drawing_id) {
        Some(Value::YMap(fs_map)) => fs_map
            .get(txn, key)
            .is_some_and(|v| !matches!(v, Value::Any(Any::Undefined))),
        Some(Value::Any(Any::Map(any_map))) => any_map
            .get(key)
            .is_some_and(|v| !matches!(v, Any::Undefined)),
        _ => false,
    }
}

/// CW-229: List non-compile `format_specific` keys on a glyph or drawing without allocating values.
pub fn list_yglyph_non_compile_fs_keys<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    drawing_id: Option<&str>,
) -> Vec<String> {
    let mut keys = Vec::new();
    match locate_yglyph_fs_value(txn, glyph_map, drawing_id) {
        Some(Value::YMap(fs_map)) => {
            for (k, v) in fs_map.iter(txn) {
                if !matches!(v, Value::Any(Any::Undefined))
                    && !crate::compile::is_compile_relevant_glyph_or_layer_fs_key(k)
                {
                    keys.push(k.to_string());
                }
            }
        }
        Some(Value::Any(Any::Map(any_map))) => {
            for (k, v) in any_map.iter() {
                if !matches!(v, Any::Undefined)
                    && !crate::compile::is_compile_relevant_glyph_or_layer_fs_key(k.as_str())
                {
                    keys.push(k.clone());
                }
            }
        }
        _ => {}
    }
    keys
}

/// CW-229: Read all non-compile `format_specific` entries on a glyph or drawing.
pub fn read_yglyph_non_compile_fs_entries<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    drawing_id: Option<&str>,
) -> JsonMap<String, JsonValue> {
    let mut out = JsonMap::new();
    match locate_yglyph_fs_value(txn, glyph_map, drawing_id) {
        Some(Value::YMap(fs_map)) => {
            for (k, v) in fs_map.iter(txn) {
                if !matches!(v, Value::Any(Any::Undefined))
                    && !crate::compile::is_compile_relevant_glyph_or_layer_fs_key(k)
                {
                    out.insert(k.to_string(), crate::ydoc::yval_to_json(txn, v));
                }
            }
        }
        Some(Value::Any(Any::Map(any_map))) => {
            for (k, v) in any_map.iter() {
                if !matches!(v, Any::Undefined)
                    && !crate::compile::is_compile_relevant_glyph_or_layer_fs_key(k.as_str())
                {
                    out.insert(k.clone(), any_to_json(v));
                }
            }
        }
        _ => {}
    }
    out
}

fn from_yglyph_map_inner<T: ReadTxn>(
    txn: &T,
    glyph_map: &yrs::MapRef,
    traces: &mut Vec<SkippedPairTrace>,
    fs_mode: FsMode,
) -> Result<(JsonValue, bool, Vec<bool>, Vec<String>), YDocReadError> {
    let mut obj = JsonMap::new();
    let mut has_glyph_fs = false;
    let mut layer_has_fs_list: Vec<bool> = Vec::new();
    let mut layer_ids: Vec<String> = Vec::new();
    let glyph_name = match glyph_map.get(txn, "name") {
        Some(Value::Any(Any::String(s))) => Some(s.to_string()),
        _ => None,
    };
    let glyph_format_version = match glyph_map.get(txn, GLYPH_FORMAT_VERSION_KEY) {
        Some(Value::Any(Any::BigInt(n))) => n,
        Some(Value::Any(Any::Number(n))) if n.is_finite() => n as i64,
        _ => 1,
    };
    let require_offset = glyph_format_version >= GLYPH_FORMAT_VERSION_WITH_OFFSET;
    for (k, v) in glyph_map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        if k == "layers" || k == "layerOrder" || k == GLYPH_FORMAT_VERSION_KEY {
            continue;
        }
        if k == "codepoints" {
            if let Value::YMap(cp_map) = v {
                obj.insert(k.to_string(), membership_map_to_array(txn, &cp_map, true));
                continue;
            }
        }
        if k == DRAWING_FORMAT_SPECIFIC_KEY && fs_mode == FsMode::SkipYMap {
            if matches!(v, Value::YMap(_) | Value::Any(Any::Map(_))) {
                has_glyph_fs = true;
                continue;
            }
        }
        obj.insert(k.to_string(), from_yval(txn, v, Some(k), traces)?);
    }
    if let Some(Value::YMap(drawings_map)) = glyph_map.get(txn, "layers") {
        let mut drawings = Vec::new();
        for (drawing_id, drawing_val) in
            get_ordered_map_entries(txn, &drawings_map, glyph_map.get(txn, "layerOrder"))
        {
            let Value::YMap(drawing_map) = drawing_val else {
                return Err(YDocReadError::MissingDrawing(format!(
                    "Drawing “{drawing_id}” is not a map in the document."
                )));
            };
            let (drawing_json, l_has_fs) = from_ydrawing_map_inner(
                txn,
                &drawing_map,
                glyph_name.as_deref(),
                traces,
                fs_mode,
                require_offset,
            )?;
            let stored_id = drawing_json
                .as_object()
                .and_then(|m| m.get("id"))
                .and_then(JsonValue::as_str);
            if stored_id != Some(drawing_id.as_str()) {
                let actual = match stored_id {
                    Some(s) if !s.is_empty() => format!("the id “{s}”"),
                    _ => "no id".to_string(),
                };
                return Err(YDocReadError::MissingDrawing(format!(
                    "Drawing “{drawing_id}” has {actual} in the document."
                )));
            }
            drawings.push(drawing_json);
            if fs_mode == FsMode::SkipYMap {
                layer_ids.push(drawing_id);
                layer_has_fs_list.push(l_has_fs);
            }
        }
        obj.insert("layers".to_string(), JsonValue::Array(drawings));
    }
    Ok((
        JsonValue::Object(obj),
        has_glyph_fs,
        layer_has_fs_list,
        layer_ids,
    ))
}

/// Convert any `yrs::MapRef` to Babelfont JSON (`fromYType` semantics).
pub fn from_ymap<T: ReadTxn>(
    txn: &T,
    map: &yrs::MapRef,
    parent_sub: Option<&str>,
    is_drawing: bool,
    glyph_name: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    if matches!(map.get(txn, "layers"), Some(Value::YMap(_))) {
        return from_yglyph_map(txn, map, traces);
    }
    if let Some(sub) = parent_sub {
        if MEMBERSHIP_DICT_KEYS.contains(&sub) {
            return Ok(kern_groups_from_y(txn, Value::YMap(map.clone())));
        }
    }
    if is_drawing
        || map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
        || matches!(map.get(txn, "anchorsById"), Some(Value::YMap(_)))
        || matches!(map.get(txn, "guidesById"), Some(Value::YMap(_)))
    {
        return from_ydrawing_map(txn, map, glyph_name, traces);
    }
    let mut obj = JsonMap::new();
    for (k, v) in map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        if k == "featuresById" || k == "featureOrder" {
            continue;
        }
        if MEMBERSHIP_DICT_KEYS.contains(&k) {
            obj.insert(k.to_string(), kern_groups_from_y(txn, v));
            continue;
        }
        obj.insert(k.to_string(), from_yval(txn, v, Some(k), traces)?);
    }
    if let Some(Value::YMap(by_id)) = map.get(txn, "featuresById") {
        let Some(Value::YArray(order)) = map.get(txn, "featureOrder") else {
            return Err(YDocReadError::MissingDrawing(
                "The features are damaged in the document: featureOrder is missing or not a list."
                    .to_string(),
            ));
        };
        let (ids, deleted, repeated) = read_keyed_pair_ids(txn, &by_id, &order, "features")?;
        if !deleted.is_empty() || !repeated.is_empty() {
            traces.push(SkippedPairTrace {
                glyphs: Vec::new(),
                order: "featureOrder".to_string(),
                deleted,
                repeated,
            });
        }
        let mut features = Vec::with_capacity(ids.len());
        for id in ids {
            let Some(Value::YMap(entry)) = by_id.get(txn, &id) else {
                return Err(YDocReadError::MissingDrawing(format!(
                    "The features are damaged in the document: feature {id} is not a map."
                )));
            };
            let Some(tag_val) = entry.get(txn, "tag") else {
                return Err(YDocReadError::MissingDrawing(format!(
                    "The features are damaged in the document: feature {id} has no tag."
                )));
            };
            let Some(code_val) = entry.get(txn, "code") else {
                return Err(YDocReadError::MissingDrawing(format!(
                    "The features are damaged in the document: feature {id} has no code."
                )));
            };
            features.push(JsonValue::Array(vec![
                from_yval(txn, tag_val, Some("tag"), traces)?,
                from_yval(txn, code_val, Some("code"), traces)?,
            ]));
        }
        obj.insert("features".to_string(), JsonValue::Array(features));
    }
    Ok(JsonValue::Object(obj))
}

/// Convert any `yrs::types::Value` to Babelfont JSON (`fromYType` semantics).
pub fn from_yval<T: ReadTxn>(
    txn: &T,
    value: Value,
    parent_sub: Option<&str>,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    match value {
        Value::YText(_) => Err(YDocReadError::Type(
            "Y.Text values are not supported in the font Y.Doc.".to_string(),
        )),
        Value::YMap(m) => from_ymap(txn, &m, parent_sub, false, None, traces),
        Value::YArray(a) => {
            let mut out = Vec::new();
            for item in a.iter(txn) {
                out.push(from_yval(txn, item, None, traces)?);
            }
            Ok(JsonValue::Array(out))
        }
        Value::Any(any) => Ok(any_to_json(&any)),
        _ => Ok(JsonValue::Null),
    }
}

/// Extract the full Babelfont Font JSON from a `font` root `Y.Map` (`yDocToJson`).
pub fn ydoc_font_map_to_json<T: ReadTxn>(
    txn: &T,
    font_map: &yrs::MapRef,
    traces: &mut Vec<SkippedPairTrace>,
) -> Result<JsonValue, YDocReadError> {
    let mut result = JsonMap::new();
    for (k, v) in font_map.iter(txn) {
        if matches!(v, Value::Any(Any::Undefined)) {
            continue;
        }
        if k == "glyphOrder" {
            continue;
        }
        if k == "glyphs" {
            if let Value::YMap(glyphs_map) = v {
                let mut glyphs = Vec::new();
                for (glyph_name, glyph_val) in
                    get_ordered_map_entries(txn, &glyphs_map, font_map.get(txn, "glyphOrder"))
                {
                    let Value::YMap(glyph_map) = glyph_val else {
                        continue;
                    };
                    let mut glyph_json = from_yglyph_map(txn, &glyph_map, traces)?;
                    if let Some(obj) = glyph_json.as_object_mut() {
                        let has_name = obj
                            .get("name")
                            .and_then(JsonValue::as_str)
                            .is_some_and(|s| !s.is_empty());
                        if !has_name {
                            obj.insert("name".to_string(), JsonValue::String(glyph_name));
                        }
                    }
                    glyphs.push(glyph_json);
                }
                result.insert("glyphs".to_string(), JsonValue::Array(glyphs));
                continue;
            }
        }
        if MEMBERSHIP_DICT_KEYS.contains(&k) {
            result.insert(k.to_string(), kern_groups_from_y(txn, v));
            continue;
        }
        result.insert(k.to_string(), from_yval(txn, v, Some(k), traces)?);
    }
    Ok(JsonValue::Object(result))
}

}


pub mod ydoc_write {
// Canonical Babelfont ↔ `yrs::Doc` writing, diffing, and validation helpers.
//
// Shared between the browser (`babelfont-fontc-build` WASM worker & main-thread
// `YRS_DOC_ARENA`) and standalone `counterpunch-py`, so all writers emit
// identical CRDT structures (`geometryTopology` / `nodePositionsById` /
// `shapeDataById`, `*ById` / `*Order` indexed collections, LCS array diffs,
// in-place map merges, and atomic tuple-array replacements).

use crate::drawing_geometry::{
    decode_geometry_topology, encode_geometry_topology, next_generation,
    reconstruct_shapes_from_geometry, split_shapes_for_ydoc, GeometryReadError,
    DRAWING_GEOMETRY_TOPOLOGY_KEY, DRAWING_NODE_POSITIONS_KEY, DRAWING_OFFSET_KEY,
    DRAWING_SHAPE_DATA_KEY, GLYPH_FORMAT_VERSION_KEY, GLYPH_FORMAT_VERSION_WITH_OFFSET,
};
use crate::ydoc::yval_to_json;
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use yrs::{Any, Array, ArrayPrelim, Map, MapPrelim, ReadTxn};

/// The drawing keys that hold its normalized outline (`drawing-geometry-ydoc.ts`).
pub const DRAWING_GEOMETRY_KEYS: [&str; 3] = [
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    DRAWING_NODE_POSITIONS_KEY,
    DRAWING_SHAPE_DATA_KEY,
];

/// The drawing key holding format-specific data, a keyed child map.
pub const DRAWING_FORMAT_SPECIFIC_KEY: &str = "format_specific";

/// Fixed-arity / positional Babelfont arrays (`(f64, f64)` / `(u16, u16)` /
/// `[u8; 10]` / `Axis.map` / positional `axisRules`).
/// Mutating these in place via `diff_json_array` merges concurrent inserts into
/// over-length `Y.Array`s. Replacing the `Y.Map` key atomically uses LWW so
/// concurrent updates always converge to a single valid `Y.Array`.
pub const ATOMIC_TUPLE_ARRAY_KEYS: &[&str] = &[
    "translation",
    "scale",
    "skew",
    "version",
    "os2_panose",
    "map",
    "axisRules",
    "lastPos",
];

/// The flat drawing list and the indexed-map pair the Y.Doc stores it as.
pub struct IndexedCollection {
    pub array_key: &'static str,
    pub by_id_key: &'static str,
    pub order_key: &'static str,
}

pub const DRAWING_INDEXED_COLLECTIONS: [IndexedCollection; 2] = [
    IndexedCollection {
        array_key: "anchors",
        by_id_key: "anchorsById",
        order_key: "anchorOrder",
    },
    IndexedCollection {
        array_key: "guides",
        by_id_key: "guidesById",
        order_key: "guideOrder",
    },
];

static GENERATED_ITEM_ID_COUNTER: AtomicU64 = AtomicU64::new(0);
static GENERATED_GEOMETRY_ID_COUNTER: AtomicU64 = AtomicU64::new(0);

// ── Drawing Identity & Indexed Collection Validation ─────────────────────────

pub fn validate_drawing_identity(layer_id: &str, layer_json: &JsonValue) -> Result<(), String> {
    let is_background = layer_json
        .get("is_background")
        .and_then(JsonValue::as_bool)
        == Some(true);
    validate_drawing_identity_as(layer_id, layer_json, is_background)
}

pub fn validate_drawing_identity_as(
    layer_id: &str,
    layer_json: &JsonValue,
    is_background: bool,
) -> Result<(), String> {
    let Some(fields) = layer_json.as_object() else {
        return Err(format!("drawing {layer_id} is not an object"));
    };
    match fields.get("id") {
        Some(JsonValue::String(id)) if id == layer_id => {}
        Some(JsonValue::String(id)) if !id.is_empty() => {
            return Err(format!(
                "drawing {layer_id} carries the id {id:?} of another drawing"
            ));
        }
        Some(_) => return Err(format!("drawing {layer_id} has an invalid id")),
        None => return Err(format!("drawing {layer_id} is missing its id")),
    }
    match fields.get("width") {
        Some(width) if width.as_f64().is_some_and(f64::is_finite) => {}
        Some(width) => {
            return Err(format!(
                "drawing {layer_id} has a width that is not a finite number: {width}"
            ));
        }
        None => return Err(format!("drawing {layer_id}: drawing has no width")),
    }
    match fields.get("master") {
        None => Ok(()),
        Some(master) => validate_station_link(layer_id, master, is_background),
    }
}

pub fn drawing_station_link(layer_id: &str, layer_json: &JsonValue) -> Result<JsonValue, String> {
    match layer_json.get("master") {
        None => Ok(serde_json::json!({ "type": "FreeFloating" })),
        Some(master) if master.is_object() => Ok(master.clone()),
        Some(_) => Err(format!("drawing {layer_id} master is not a station link")),
    }
}

pub fn validate_station_link(
    layer_id: &str,
    master: &JsonValue,
    is_background: bool,
) -> Result<(), String> {
    let Some(master) = master.as_object() else {
        return Err(format!("drawing {layer_id} master is not a station link"));
    };
    match master.get("type").and_then(JsonValue::as_str) {
        Some("FreeFloating") => Ok(()),
        Some("DefaultForMaster") | Some("AssociatedWithMaster") => {
            match master.get("master").and_then(JsonValue::as_str) {
                Some(station) if !station.is_empty() || is_background => Ok(()),
                _ => Err(format!("drawing {layer_id} master names no station")),
            }
        }
        _ => Err(format!("drawing {layer_id} master has no known type")),
    }
}

pub fn ids_in_order<'a>(
    by_id: &JsonMap<String, JsonValue>,
    order: &'a [JsonValue],
    by_id_key: &str,
    order_key: &str,
) -> Result<Vec<&'a str>, String> {
    let mut listed: HashSet<&str> = HashSet::with_capacity(order.len());
    let mut ids: Vec<&str> = Vec::with_capacity(order.len());
    for id_val in order {
        let id = id_val
            .as_str()
            .ok_or_else(|| format!("{order_key} holds an id that is not a string: {id_val}"))?;
        if !listed.insert(id) || !by_id.contains_key(id) {
            continue;
        }
        ids.push(id);
    }
    if let Some(unlisted) = by_id.keys().find(|id| !listed.contains(id.as_str())) {
        return Err(format!(
            "{by_id_key} holds {unlisted}, which {order_key} does not list"
        ));
    }
    Ok(ids)
}

pub fn items_in_order(
    by_id: &JsonMap<String, JsonValue>,
    order: &[JsonValue],
    by_id_key: &str,
    order_key: &str,
) -> Result<Vec<JsonValue>, String> {
    Ok(ids_in_order(by_id, order, by_id_key, order_key)?
        .into_iter()
        .filter_map(|id| by_id.get(id).cloned())
        .collect())
}

// ── JSON ↔ Yjs Value Diffing & Writing ───────────────────────────────────────

/// JSON equality that treats `434` and `434.0` as the same number, the way
/// a Yjs round trip does.
pub fn json_values_equal(left: &JsonValue, right: &JsonValue) -> bool {
    match (left, right) {
        (JsonValue::Number(left), JsonValue::Number(right)) => left.as_f64() == right.as_f64(),
        (JsonValue::Array(left), JsonValue::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| json_values_equal(left, right))
        }
        (JsonValue::Object(left), JsonValue::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, value)| {
                    right
                        .get(key)
                        .is_some_and(|other| json_values_equal(value, other))
                })
        }
        _ => left == right,
    }
}

pub fn map_entry_equals<T: ReadTxn>(
    txn: &T,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> bool {
    match map.get(txn, key) {
        None => false,
        Some(existing) => json_values_equal(&yval_to_json(txn, existing), value),
    }
}

pub fn invalid_width_write(key: &str, value: &JsonValue) -> Option<String> {
    (key == "width" && !value.as_f64().is_some_and(f64::is_finite)).then(|| {
        format!(
            "Refusing to write a width that is not a finite number: {}",
            value
        )
    })
}

pub fn json_number_to_any(number: &serde_json::Number) -> Result<Any, String> {
    number
        .as_f64()
        .filter(|value| value.is_finite())
        .map(Any::Number)
        .ok_or_else(|| {
            format!(
                "Refusing to write a number that is not a finite f64: {}",
                number
            )
        })
}

fn write_non_object_json_map_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    match value {
        JsonValue::Array(items) => {
            write_json_array_entry(txn, map, key, items)?;
        }
        JsonValue::String(text) => {
            map.insert(txn, key, text.clone());
        }
        JsonValue::Number(number) => {
            map.insert(txn, key, json_number_to_any(number)?);
        }
        JsonValue::Bool(flag) => {
            map.insert(txn, key, *flag);
        }
        JsonValue::Null => {
            map.insert(txn, key, Any::Null);
        }
        JsonValue::Object(_) => unreachable!("objects handled by caller"),
    }
    Ok(())
}

pub fn merge_json_map(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    object: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    for (key, value) in object {
        merge_json_map_entry(txn, map, key, value)?;
    }
    Ok(())
}

pub fn merge_json_map_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    if let Some(error) = invalid_width_write(key, value) {
        return Err(error);
    }
    if !value.is_object() && map_entry_equals(txn, map, key, value) {
        return Ok(());
    }
    if let JsonValue::Object(object) = value {
        if let Some(yrs::types::Value::YMap(existing)) = map.get(txn, key) {
            merge_json_map(txn, &existing, object)?;
        } else {
            set_json_map_entry(txn, map, key, value)?;
        }
        return Ok(());
    }
    write_non_object_json_map_entry(txn, map, key, value)
}

pub fn set_json_map_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    if map_entry_equals(txn, map, key, value) {
        return Ok(());
    }
    if let JsonValue::Object(object) = value {
        map.remove(txn, key);
        let child: yrs::MapRef = map.insert(txn, key, MapPrelim::<Any>::new());
        fill_json_map(txn, &child, object)?;
        return Ok(());
    }
    write_non_object_json_map_entry(txn, map, key, value)
}

pub fn fill_json_map(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    object: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    let is_feats_obj = object.get("features").is_some_and(JsonValue::is_array)
        && (object.contains_key("classes") || object.contains_key("prefixes"));
    for (key, value) in object {
        if is_feats_obj && key == "features" {
            crate::ydoc_path::apply_indexed_map_array(
                txn,
                map,
                "features",
                value.as_array().unwrap(),
            )?;
            continue;
        }
        set_json_map_entry(txn, map, key, value)?;
    }
    Ok(())
}

pub fn replace_json_map_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    let JsonValue::Object(object) = value else {
        return merge_json_map_entry(txn, map, key, value);
    };
    let Some(yrs::types::Value::YMap(existing)) = map.get(txn, key) else {
        return set_json_map_entry(txn, map, key, value);
    };
    replace_json_map(txn, &existing, object)
}

fn replace_json_map(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    object: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    for (key, value) in object {
        replace_json_map_entry(txn, map, key, value)?;
    }
    let stale: Vec<String> = map
        .keys(txn)
        .filter(|key| !object.contains_key(*key))
        .map(str::to_string)
        .collect();
    for key in stale {
        map.remove(txn, &key);
    }
    Ok(())
}

pub fn write_json_array_entry(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    items: &[JsonValue],
) -> Result<(), String> {
    if ATOMIC_TUPLE_ARRAY_KEYS.contains(&key) {
        if map.get(txn, key).is_some()
            && map_entry_equals(txn, map, key, &JsonValue::Array(items.to_vec()))
        {
            return Ok(());
        }
        let child: yrs::ArrayRef = map.insert(txn, key, ArrayPrelim::from(Vec::<Any>::new()));
        return fill_json_array(txn, &child, items);
    }
    if let Some(yrs::types::Value::YArray(existing)) = map.get(txn, key) {
        return diff_json_array_entry(txn, key, &existing, items);
    }
    let child: yrs::ArrayRef = map.insert(txn, key, ArrayPrelim::from(Vec::<Any>::new()));
    fill_json_array(txn, &child, items)
}

#[derive(Clone, Debug, PartialEq)]
pub enum ArrayEdit {
    Keep,
    Delete,
    Insert(usize),
}

const MAX_LCS_DP_CELLS: usize = 4_000_000;

pub fn array_edits(current: &[JsonValue], next: &[JsonValue]) -> Vec<ArrayEdit> {
    let min_len = current.len().min(next.len());
    let mut prefix = 0;
    while prefix < min_len && json_values_equal(&current[prefix], &next[prefix]) {
        prefix += 1;
    }
    if prefix == current.len() && prefix == next.len() {
        return vec![ArrayEdit::Keep; prefix];
    }
    let mut suffix = 0;
    while suffix < min_len - prefix
        && json_values_equal(
            &current[current.len() - 1 - suffix],
            &next[next.len() - 1 - suffix],
        )
    {
        suffix += 1;
    }

    let m = current.len() - prefix - suffix;
    let n = next.len() - prefix - suffix;
    let mut edits = Vec::with_capacity(prefix + m + n + suffix);
    edits.resize_with(prefix, || ArrayEdit::Keep);

    if m == 0 {
        for j in 0..n {
            edits.push(ArrayEdit::Insert(prefix + j));
        }
    } else if n == 0 {
        for _ in 0..m {
            edits.push(ArrayEdit::Delete);
        }
    } else if m.saturating_mul(n) > MAX_LCS_DP_CELLS {
        for _ in 0..m {
            edits.push(ArrayEdit::Delete);
        }
        for j in 0..n {
            edits.push(ArrayEdit::Insert(prefix + j));
        }
    } else {
        let mut dp = vec![0u32; (m + 1) * (n + 1)];
        let stride = n + 1;
        for i in 1..=m {
            for j in 1..=n {
                dp[i * stride + j] =
                    if json_values_equal(&current[prefix + i - 1], &next[prefix + j - 1]) {
                        dp[(i - 1) * stride + (j - 1)] + 1
                    } else {
                        dp[(i - 1) * stride + j].max(dp[i * stride + (j - 1)])
                    };
            }
        }
        let mut mid = Vec::with_capacity(m.max(n));
        let (mut i, mut j) = (m, n);
        while i > 0 || j > 0 {
            if i > 0 && j > 0 && json_values_equal(&current[prefix + i - 1], &next[prefix + j - 1])
            {
                mid.push(ArrayEdit::Keep);
                i -= 1;
                j -= 1;
            } else if j > 0 && (i == 0 || dp[i * stride + (j - 1)] >= dp[(i - 1) * stride + j]) {
                mid.push(ArrayEdit::Insert(prefix + j - 1));
                j -= 1;
            } else {
                mid.push(ArrayEdit::Delete);
                i -= 1;
            }
        }
        mid.reverse();
        edits.extend(mid);
    }

    edits.resize_with(edits.len() + suffix, || ArrayEdit::Keep);
    edits
}

pub fn diff_json_array(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    next: &[JsonValue],
) -> Result<(), String> {
    let current: Vec<JsonValue> = array
        .iter(txn)
        .map(|value| yval_to_json(txn, value))
        .collect();
    let mut cursor: u32 = 0;
    for edit in array_edits(&current, next) {
        match edit {
            ArrayEdit::Keep => cursor += 1,
            ArrayEdit::Delete => array.remove(txn, cursor),
            ArrayEdit::Insert(index) => {
                insert_json_array_value(txn, array, cursor, &next[index])?;
                cursor += 1;
            }
        }
    }
    Ok(())
}

/// Writes `next` to the list stored under `key`.
pub fn diff_json_array_entry(
    txn: &mut yrs::TransactionMut,
    key: &str,
    array: &yrs::ArrayRef,
    next: &[JsonValue],
) -> Result<(), String> {
    if key == crate::expand_strokes::PEN_POINTS_KEY {
        write_pen_points(txn, array, next)
    } else {
        diff_json_array(txn, array, next)
    }
}

/// How well `next` continues the stored pen point `current`; `None` when it is
/// another one. A pen stroke’s points have ids, those of a node only a place.
fn pen_point_match(current: &JsonValue, next: &JsonValue) -> Option<u64> {
    if json_values_equal(current, next) {
        return Some(1000);
    }
    let (was, is) = (current.as_object()?, next.as_object()?);
    let equal = |key: &str| match (was.get(key), is.get(key)) {
        (Some(left), Some(right)) => json_values_equal(left, right),
        (None, None) => true,
        _ => false,
    };
    if !equal("id") {
        return None;
    }
    if is.contains_key("id") || equal("t") {
        return Some(900);
    }
    let same_values = is.keys().filter(|key| was.contains_key(*key) && equal(key));
    // One that kept a value counts more than several that kept none.
    Some(1 + 10 * same_values.count().min(80) as u64)
}

/// Writes a list of pen points value by value: one that stays keeps its map,
/// so what somebody else changes in it at the same time stays too, and it
/// never becomes two points (CT-117).
fn write_pen_points(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    next: &[JsonValue],
) -> Result<(), String> {
    let current: Vec<JsonValue> = array
        .iter(txn)
        .map(|value| yval_to_json(txn, value))
        .collect();
    let (rows, columns) = (current.len(), next.len());
    if rows.saturating_mul(columns) > MAX_LCS_DP_CELLS {
        return diff_json_array(txn, array, next);
    }
    // best[i][j]: the best match of the points from i on with those from j on.
    let stride = columns + 1;
    let mut best = vec![0u64; (rows + 1) * stride];
    let mut matches = vec![None; rows * columns];
    for i in (0..rows).rev() {
        for j in (0..columns).rev() {
            let matched = pen_point_match(&current[i], &next[j]);
            matches[i * columns + j] = matched;
            let kept = matched.map_or(0, |value| value + best[(i + 1) * stride + j + 1]);
            best[i * stride + j] = kept
                .max(best[(i + 1) * stride + j])
                .max(best[i * stride + j + 1]);
        }
    }
    let (mut i, mut j, mut place) = (0, 0, 0u32);
    while i < rows || j < columns {
        let score = best[i * stride + j];
        let is_kept = i < rows
            && j < columns
            && matches[i * columns + j]
                .is_some_and(|value| value + best[(i + 1) * stride + j + 1] == score);
        if is_kept {
            if !json_values_equal(&current[i], &next[j]) {
                match (array.get(txn, place), &next[j]) {
                    (Some(yrs::types::Value::YMap(point)), JsonValue::Object(values)) => {
                        replace_json_map(txn, &point, values)?;
                    }
                    _ => {
                        array.remove(txn, place);
                        insert_json_array_value(txn, array, place, &next[j])?;
                    }
                }
            }
            (i, j, place) = (i + 1, j + 1, place + 1);
        } else if i < rows && best[(i + 1) * stride + j] == score {
            array.remove(txn, place);
            i += 1;
        } else {
            insert_json_array_value(txn, array, place, &next[j])?;
            (j, place) = (j + 1, place + 1);
        }
    }
    Ok(())
}

pub fn push_json_array_value(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    value: &JsonValue,
) -> Result<(), String> {
    insert_json_array_value(txn, array, array.len(txn), value)
}

pub fn insert_json_array_value(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    index: u32,
    value: &JsonValue,
) -> Result<(), String> {
    match value {
        JsonValue::Object(object) => {
            let child: yrs::MapRef = array.insert(txn, index, MapPrelim::<Any>::new());
            fill_json_map(txn, &child, object)?;
        }
        JsonValue::Array(items) => {
            let child: yrs::ArrayRef =
                array.insert(txn, index, ArrayPrelim::from(Vec::<Any>::new()));
            fill_json_array(txn, &child, items)?;
        }
        JsonValue::String(text) => {
            array.insert(txn, index, text.clone());
        }
        JsonValue::Number(number) => {
            array.insert(txn, index, json_number_to_any(number)?);
        }
        JsonValue::Bool(flag) => {
            array.insert(txn, index, *flag);
        }
        JsonValue::Null => {
            array.insert(txn, index, Any::Null);
        }
    }
    Ok(())
}

pub fn fill_json_array(
    txn: &mut yrs::TransactionMut,
    array: &yrs::ArrayRef,
    items: &[JsonValue],
) -> Result<(), String> {
    for item in items {
        push_json_array_value(txn, array, item)?;
    }
    Ok(())
}

// ── Keyed Array Sync (masters, instances, axes) ──────────────────────────────

pub fn keyed_entry_id<'a>(value: &'a JsonValue, key_field: &str) -> Option<&'a str> {
    value.get(key_field).and_then(JsonValue::as_str)
}

#[derive(Clone, Copy)]
pub enum KeptEntries<'a> {
    Untouched,
    Fields(&'a [&'a str]),
    Merged,
}

pub fn sync_keyed_array(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    next: &[JsonValue],
    key_field: &str,
    kept: KeptEntries<'_>,
) -> Result<(), String> {
    let array = match map.get(txn, key) {
        Some(yrs::types::Value::YArray(array)) => array,
        None => {
            let child: yrs::ArrayRef = map.insert(txn, key, ArrayPrelim::from(Vec::<Any>::new()));
            return fill_json_array(txn, &child, next);
        }
        Some(_) => {
            return Err(format!(
                "Refusing to write {}: the stored entry is not a Y.Array",
                key
            ));
        }
    };
    let id_of = |value: &JsonValue, which: &str| {
        keyed_entry_id(value, key_field)
            .map(|id| JsonValue::String(id.to_string()))
            .ok_or_else(|| {
                format!(
                    "Refusing to write {}: a {} entry has no {}",
                    key, which, key_field
                )
            })
    };
    let current_ids = array
        .iter(txn)
        .map(|value| id_of(&yval_to_json(txn, value), "stored"))
        .collect::<Result<Vec<_>, _>>()?;
    let next_ids = next
        .iter()
        .map(|value| id_of(value, "written"))
        .collect::<Result<Vec<_>, _>>()?;
    let mut cursor: u32 = 0;
    let mut kept_entries: Vec<(u32, usize)> = Vec::new();
    let mut next_index = 0usize;
    for edit in array_edits(&current_ids, &next_ids) {
        match edit {
            ArrayEdit::Keep => {
                kept_entries.push((cursor, next_index));
                next_index += 1;
                cursor += 1;
            }
            ArrayEdit::Delete => array.remove(txn, cursor),
            ArrayEdit::Insert(index) => {
                insert_json_array_value(txn, &array, cursor, &next[index])?;
                next_index = index + 1;
                cursor += 1;
            }
        }
    }
    if matches!(kept, KeptEntries::Untouched) {
        return Ok(());
    }
    for (position, index) in kept_entries {
        let Some(yrs::types::Value::YMap(entry)) = array.get(txn, position) else {
            return Err(format!(
                "Refusing to write {}: the stored entry {} is not a Y.Map",
                key, next_ids[index]
            ));
        };
        let JsonValue::Object(written) = &next[index] else {
            return Err(format!(
                "Refusing to write {}: the written entry {} is not an object",
                key, next_ids[index]
            ));
        };
        match kept {
            KeptEntries::Untouched => {}
            KeptEntries::Merged => merge_json_map(txn, &entry, written)?,
            KeptEntries::Fields(fields) => {
                for field in fields {
                    if let Some(value) = written.get(*field) {
                        merge_json_map_entry(txn, &entry, field, value)?;
                    }
                }
            }
        }
    }
    Ok(())
}

pub fn sync_keyed_array_membership(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    next: &[JsonValue],
) -> Result<(), String> {
    sync_keyed_array(txn, map, key, next, "id", KeptEntries::Untouched)
}

pub fn write_keyed_list_value(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
    key_field: &str,
    kept: KeptEntries<'_>,
) -> Result<(), String> {
    let JsonValue::Array(items) = value else {
        return Err(format!("Refusing to write {}: it is not a list", key));
    };
    sync_keyed_array(txn, map, key, items, key_field, kept)
}

// ── Component Transforms & Drawing Indexed Collections ───────────────────────

fn nonzero_number_or(value: Option<&JsonValue>, fallback: i64) -> JsonValue {
    match value {
        Some(JsonValue::Number(number)) if number.as_f64().is_some_and(|n| n != 0.0) => {
            JsonValue::Number(number.clone())
        }
        _ => JsonValue::from(fallback),
    }
}

fn number_pair_or(value: Option<&JsonValue>, fallback: i64) -> JsonValue {
    let items = value.and_then(JsonValue::as_array);
    JsonValue::Array(vec![
        nonzero_number_or(items.and_then(|items| items.first()), fallback),
        nonzero_number_or(items.and_then(|items| items.get(1)), fallback),
    ])
}

pub fn canonical_component_transform(transform: Option<&JsonValue>) -> JsonValue {
    if let Some(JsonValue::Array(arr)) = transform {
        if arr.len() == 6 {
            let nums: Option<[f64; 6]> = (|| {
                Some([
                    arr[0].as_f64()?,
                    arr[1].as_f64()?,
                    arr[2].as_f64()?,
                    arr[3].as_f64()?,
                    arr[4].as_f64()?,
                    arr[5].as_f64()?,
                ])
            })();
            if let Some(coeffs) = nums {
                if coeffs.iter().all(|v| v.is_finite()) {
                    let Ok(decomposed) =
                        babelfont::DecomposedAffine::try_from(kurbo::Affine::new(coeffs));
                    if let Ok(val) = serde_json::to_value(&decomposed) {
                        return canonical_component_transform(Some(&val));
                    }
                }
            }
        }
    }
    let record = transform.and_then(JsonValue::as_object);
    let skew = match record.and_then(|record| record.get("skew")) {
        Some(skew @ JsonValue::Array(_)) => number_pair_or(Some(skew), 0),
        other => JsonValue::Array(vec![nonzero_number_or(other, 0), JsonValue::from(0)]),
    };
    let order = match record.and_then(|record| record.get("order")) {
        Some(JsonValue::String(order)) if order == "Glyphs" || order == "RestOfTheWorld" => {
            order.clone()
        }
        _ => "RestOfTheWorld".to_string(),
    };
    let mut canonical = JsonMap::new();
    canonical.insert(
        "translation".into(),
        number_pair_or(record.and_then(|record| record.get("translation")), 0),
    );
    canonical.insert(
        "rotation".into(),
        nonzero_number_or(record.and_then(|record| record.get("rotation")), 0),
    );
    canonical.insert(
        "scale".into(),
        number_pair_or(record.and_then(|record| record.get("scale")), 1),
    );
    canonical.insert("skew".into(), skew);
    canonical.insert("order".into(), JsonValue::String(order));
    JsonValue::Object(canonical)
}

pub fn with_canonical_component_transforms(layer_json: &JsonValue) -> JsonValue {
    let mut layer = layer_json.clone();
    if let Some(shapes) = layer.get_mut("shapes").and_then(JsonValue::as_array_mut) {
        for shape in shapes.iter_mut() {
            let Some(shape) = shape.as_object_mut() else {
                continue;
            };
            if !shape.get("reference").is_some_and(JsonValue::is_string) {
                continue;
            }
            let transform = canonical_component_transform(shape.get("transform"));
            shape.insert("transform".into(), transform);
        }
    }
    layer
}

pub fn validate_drawing_for_write(layer_id: &str, layer_json: &JsonValue) -> Result<(), String> {
    if layer_json.get("geometryError").is_some() {
        return Err(format!(
            "Refusing to write drawing {} with a geometry error",
            layer_id
        ));
    }
    validate_drawing_identity(layer_id, layer_json)
        .map_err(|error| format!("Refusing to write {}", error))
}

fn generated_item_id(client_id: u64, layer_id: &str) -> String {
    let counter = GENERATED_ITEM_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{layer_id}-{client_id}-{counter}")
}

pub fn stored_collection_items<T: ReadTxn>(
    txn: &T,
    layer_map: &yrs::MapRef,
    collection: &IndexedCollection,
    layer_id: &str,
) -> Result<Vec<(String, Option<String>)>, String> {
    let item_name = |item: &JsonValue| {
        item.get("name")
            .and_then(JsonValue::as_str)
            .map(str::to_string)
    };
    let damaged = |detail: String| {
        format!(
            "Refusing to write drawing {}: its stored {} are damaged: {}",
            layer_id, collection.array_key, detail
        )
    };
    let mut items = Vec::new();
    match (
        layer_map.get(txn, collection.by_id_key),
        layer_map.get(txn, collection.order_key),
    ) {
        (None, None) => {}
        (Some(by_id), Some(order)) => {
            let JsonValue::Object(by_id) = yval_to_json(txn, by_id) else {
                return Err(damaged(format!("{} is not a map", collection.by_id_key)));
            };
            let JsonValue::Array(order) = yval_to_json(txn, order) else {
                return Err(damaged(format!("{} is not a list", collection.order_key)));
            };
            let ids = ids_in_order(&by_id, &order, collection.by_id_key, collection.order_key)
                .map_err(&damaged)?;
            for id in ids {
                let item = &by_id[id];
                if item.get("id").and_then(JsonValue::as_str) != Some(id) {
                    return Err(damaged(format!(
                        "{}.{} does not store its id",
                        collection.by_id_key, id
                    )));
                }
                items.push((id.to_string(), item_name(item)));
            }
        }
        (Some(_), None) => {
            return Err(damaged(format!(
                "{} is stored without {}",
                collection.by_id_key, collection.order_key
            )));
        }
        (None, Some(_)) => {
            return Err(damaged(format!(
                "{} is stored without {}",
                collection.order_key, collection.by_id_key
            )));
        }
    }
    if let Some(flat) = layer_map.get(txn, collection.array_key) {
        let JsonValue::Array(flat) = yval_to_json(txn, flat) else {
            return Err(damaged(format!(
                "the flat {} entry is not a list",
                collection.array_key
            )));
        };
        items.extend(flat.iter().filter_map(|item| {
            let id = item.get("id").and_then(JsonValue::as_str)?;
            Some((id.to_string(), item_name(item)))
        }));
    }
    Ok(items)
}

pub fn tidy_stored_collection_order(
    txn: &mut yrs::TransactionMut,
    layer_map: &yrs::MapRef,
    collection: &IndexedCollection,
) {
    let (Some(yrs::types::Value::YMap(by_id)), Some(yrs::types::Value::YArray(order))) = (
        layer_map.get(txn, collection.by_id_key),
        layer_map.get(txn, collection.order_key),
    ) else {
        return;
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut drop: Vec<u32> = Vec::new();
    for (index, value) in order.iter(txn).enumerate() {
        let yrs::types::Value::Any(Any::String(id)) = value else {
            continue;
        };
        let id = id.to_string();
        if !by_id.contains_key(txn, &id) || !seen.insert(id) {
            drop.push(index as u32);
        }
    }
    for index in drop.into_iter().rev() {
        order.remove(txn, index);
    }
}

pub fn write_collection_as_indexed_map(
    object: &mut JsonMap<String, JsonValue>,
    collection: &IndexedCollection,
    stored: &[(String, Option<String>)],
    client_id: u64,
    layer_id: &str,
    always: bool,
) -> Result<(), String> {
    let items = match object.remove(collection.array_key) {
        Some(JsonValue::Array(items)) => items,
        Some(_) => {
            return Err(format!(
                "Refusing to write drawing {}: {} is not a list",
                layer_id, collection.array_key
            ));
        }
        None if always => Vec::new(),
        None => return Ok(()),
    };
    let mut claimed: HashSet<String> = items
        .iter()
        .filter_map(|item| item.get("id").and_then(JsonValue::as_str))
        .map(str::to_string)
        .collect();
    let mut by_id = JsonMap::new();
    let mut order = Vec::with_capacity(items.len());
    for item in items {
        let JsonValue::Object(mut item) = item else {
            return Err(format!(
                "Refusing to write drawing {}: an item of {} is not an object",
                layer_id, collection.array_key
            ));
        };
        let id = match item.get("id") {
            Some(JsonValue::String(id)) if !id.is_empty() => id.clone(),
            None => {
                let name = item.get("name").and_then(JsonValue::as_str);
                let reused = stored.iter().find(|(id, stored_name)| {
                    name.is_some() && stored_name.as_deref() == name && !claimed.contains(id)
                });
                let id = match reused {
                    Some((id, _)) => id.clone(),
                    None => generated_item_id(client_id, layer_id),
                };
                claimed.insert(id.clone());
                id
            }
            Some(other) => {
                return Err(format!(
                    "Refusing to write drawing {}: an item of {} has an invalid id {}",
                    layer_id, collection.array_key, other
                ));
            }
        };
        item.insert("id".into(), JsonValue::String(id.clone()));
        if by_id.contains_key(&id) {
            return Err(format!(
                "Refusing to write drawing {}: {} entry {} appears twice in the written list",
                layer_id, collection.array_key, id
            ));
        }
        by_id.insert(id.clone(), JsonValue::Object(item));
        order.push(JsonValue::String(id));
    }
    object.insert(collection.by_id_key.into(), JsonValue::Object(by_id));
    object.insert(collection.order_key.into(), JsonValue::Array(order));
    Ok(())
}

// ── Normalized Drawing Geometry Read/Write on Y.Map ──────────────────────────

fn geometry_child_map(
    txn: &mut yrs::TransactionMut,
    layer_map: &yrs::MapRef,
    layer_id: &str,
    key: &str,
    may_create: bool,
) -> Result<yrs::MapRef, String> {
    match layer_map.get(txn, key) {
        Some(yrs::types::Value::YMap(existing)) => Ok(existing),
        Some(_) => Err(format!(
            "Refusing to write drawing {}: its {} is not a map",
            layer_id, key
        )),
        None if may_create => Ok(layer_map.insert(txn, key, MapPrelim::<Any>::new())),
        None => Err(format!(
            "Refusing to write drawing {}: the drawing’s geometry has no {} map",
            layer_id, key
        )),
    }
}

/// Write a drawing's normalized outline (`geometryTopology`, `nodePositionsById`,
/// `shapeDataById`) into `layer_map`.
pub fn write_drawing_geometry(
    txn: &mut yrs::TransactionMut,
    layer_map: &yrs::MapRef,
    layer_id: &str,
    shapes: &[JsonValue],
    client_id: u64,
) -> Result<(), String> {
    let refuse = |error: String| {
        if layer_id.is_empty() {
            error
        } else {
            format!("Refusing to write drawing {}: {}", layer_id, error)
        }
    };
    let stored = match layer_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
        None => None,
        Some(yrs::types::Value::Any(Any::String(raw))) => {
            Some(decode_geometry_topology(&raw).map_err(&refuse)?)
        }
        Some(_) => return Err(refuse("geometryTopology must be a JSON string.".to_string())),
    };
    let mut new_id = || {
        let counter = GENERATED_GEOMETRY_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
        format!("{layer_id}-g{client_id}-{counter}")
    };
    let mut split = split_shapes_for_ydoc(shapes, stored.as_ref(), &mut new_id).map_err(&refuse)?;
    split.topology.g = next_generation(stored.as_ref(), &split.topology.shapes);
    let encoded = encode_geometry_topology(&split.topology).map_err(&refuse)?;
    if layer_map.get(txn, "shapes").is_some() {
        layer_map.remove(txn, "shapes");
    }
    let stored_encoded = match layer_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
        Some(yrs::types::Value::Any(Any::String(raw))) => Some(raw.to_string()),
        _ => None,
    };
    if stored_encoded.as_deref() != Some(encoded.as_str()) {
        layer_map.insert(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY, encoded);
    }
    let may_create = stored.is_none();
    let positions = geometry_child_map(
        txn,
        layer_map,
        layer_id,
        DRAWING_NODE_POSITIONS_KEY,
        may_create,
    )?;
    for (node_id, packed) in split.positions {
        let unchanged = matches!(
            positions.get(txn, &node_id),
            Some(yrs::types::Value::Any(Any::String(current))) if current.as_ref() == packed
        );
        if !unchanged {
            positions.insert(txn, node_id, packed);
        }
    }
    let shape_data =
        geometry_child_map(txn, layer_map, layer_id, DRAWING_SHAPE_DATA_KEY, may_create)?;
    for (shape_id, data) in split.shape_data {
        replace_json_map_entry(txn, &shape_data, &shape_id, &JsonValue::Object(data))?;
    }
    Ok(())
}

fn require_geometry_child_map<T: ReadTxn>(
    txn: &T,
    layer_map: &yrs::MapRef,
    key: &str,
) -> Result<yrs::MapRef, GeometryReadError> {
    match layer_map.get(txn, key) {
        Some(yrs::types::Value::YMap(map)) => Ok(map),
        None => Err(GeometryReadError::Integrity(format!(
            "The drawing’s geometry has no {key} map."
        ))),
        Some(_) => Err(GeometryReadError::Integrity(format!(
            "The drawing’s {key} is not a map."
        ))),
    }
}

/// Read and reconstruct `shapes` from a drawing Y.Map's normalized geometry.
/// Returns `Ok(None)` when the drawing has no `geometryTopology`.
pub fn read_drawing_geometry<T: ReadTxn>(
    txn: &T,
    layer_map: &yrs::MapRef,
) -> Result<Option<Vec<JsonValue>>, GeometryReadError> {
    let Some(raw_topology) = layer_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) else {
        return Ok(None);
    };
    let yrs::types::Value::Any(Any::String(raw_str)) = raw_topology else {
        return Err(GeometryReadError::Type(
            "geometryTopology must be a JSON string.".to_string(),
        ));
    };
    let topology = decode_geometry_topology(&raw_str).map_err(GeometryReadError::Type)?;
    let positions_map = require_geometry_child_map(txn, layer_map, DRAWING_NODE_POSITIONS_KEY)?;
    let shape_data_map = require_geometry_child_map(txn, layer_map, DRAWING_SHAPE_DATA_KEY)?;
    let JsonValue::Object(positions) = crate::ydoc::ymap_to_json(txn, &positions_map) else {
        return Err(GeometryReadError::Integrity(
            "The drawing’s nodePositionsById is not a map.".to_string(),
        ));
    };
    let JsonValue::Object(shape_data) = crate::ydoc::ymap_to_json(txn, &shape_data_map) else {
        return Err(GeometryReadError::Integrity(
            "The drawing’s shapeDataById is not a map.".to_string(),
        ));
    };
    let shapes = reconstruct_shapes_from_geometry(&topology, &positions, &shape_data, false)?;
    Ok(Some(shapes))
}

/// Assert that a drawing's normalized geometry is complete without reconstructing JSON.
pub fn assert_drawing_geometry_complete<T: ReadTxn>(
    txn: &T,
    layer_map: &yrs::MapRef,
) -> Result<(), GeometryReadError> {
    let Some(raw_topology) = layer_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) else {
        return Ok(());
    };
    let yrs::types::Value::Any(Any::String(raw_str)) = raw_topology else {
        return Err(GeometryReadError::Type(
            "geometryTopology must be a JSON string.".to_string(),
        ));
    };
    let topology = decode_geometry_topology(&raw_str).map_err(GeometryReadError::Type)?;
    let positions_map = require_geometry_child_map(txn, layer_map, DRAWING_NODE_POSITIONS_KEY)?;
    let shape_data_map = require_geometry_child_map(txn, layer_map, DRAWING_SHAPE_DATA_KEY)?;
    for shape in &topology.shapes {
        match shape {
            crate::drawing_geometry::TopologyShape::Path { id, n, .. } => {
                if shape_data_map.get(txn, id).is_none() {
                    return Err(GeometryReadError::Integrity(format!(
                        "Missing data for path {id}."
                    )));
                }
                for node_id in n {
                    if positions_map.get(txn, node_id).is_none() {
                        return Err(GeometryReadError::Integrity(format!(
                            "Missing position for node {node_id}."
                        )));
                    }
                }
            }
            crate::drawing_geometry::TopologyShape::Component { id, .. } => {
                if shape_data_map.get(txn, id).is_none() {
                    return Err(GeometryReadError::Integrity(format!(
                        "Missing data for component {id}."
                    )));
                }
            }
        }
    }
    Ok(())
}

// ── Whole Drawing & Glyph Layer Writes ───────────────────────────────────────

pub fn replace_drawing_map_contents(
    txn: &mut yrs::TransactionMut,
    layer_map: &yrs::MapRef,
    object: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    for (key, value) in object {
        replace_json_map_entry(txn, layer_map, key, value)?;
    }
    let stale: Vec<String> = layer_map
        .keys(txn)
        .filter(|key| {
            !object.contains_key(*key)
                && !DRAWING_GEOMETRY_KEYS.contains(key)
                && !key.ends_with("ById")
                && !key.ends_with("Order")
        })
        .map(str::to_string)
        .collect();
    for key in stale {
        layer_map.remove(txn, &key);
    }
    Ok(())
}

/// Ensure `glyph_map` carries `formatVersion = 2` and every existing drawing in
/// `glyph_map.layers` has an explicit numeric `offset` (stamping `0.0` on any
/// legacy drawing that lacked one). Idempotent and O(1) once upgraded.
pub fn ensure_glyph_offset_format_v2(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
) {
    let current = match glyph_map.get(txn, GLYPH_FORMAT_VERSION_KEY) {
        Some(yrs::types::Value::Any(Any::BigInt(n))) => n,
        Some(yrs::types::Value::Any(Any::Number(n))) if n.is_finite() => n as i64,
        _ => 1,
    };
    if current >= GLYPH_FORMAT_VERSION_WITH_OFFSET {
        return;
    }
    glyph_map.insert(
        txn,
        GLYPH_FORMAT_VERSION_KEY,
        Any::BigInt(GLYPH_FORMAT_VERSION_WITH_OFFSET),
    );
    if let Some(yrs::types::Value::YMap(layers_map)) = glyph_map.get(txn, "layers") {
        let layer_maps: Vec<yrs::MapRef> = layers_map
            .iter(txn)
            .filter_map(|(_, v)| match v {
                yrs::types::Value::YMap(m) => Some(m),
                _ => None,
            })
            .collect();
        for layer_map in layer_maps {
            if layer_map.get(txn, DRAWING_OFFSET_KEY).is_none() {
                layer_map.insert(txn, DRAWING_OFFSET_KEY, Any::Number(0.0));
            }
        }
    }
}

pub fn write_drawing(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    layers_map: &yrs::MapRef,
    layer_id: &str,
    layer_json: &JsonValue,
) -> Result<(), String> {
    validate_drawing_for_write(layer_id, layer_json)?;
    ensure_glyph_offset_format_v2(txn, glyph_map);
    let JsonValue::Object(mut object) = with_canonical_component_transforms(layer_json) else {
        return Err(format!(
            "Refusing to write drawing {}: it is not an object",
            layer_id
        ));
    };
    if let Some(fs) = object
        .get_mut(DRAWING_FORMAT_SPECIFIC_KEY)
        .and_then(JsonValue::as_object_mut)
    {
        fs.remove(crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY);
    }
    match object.get(DRAWING_OFFSET_KEY) {
        None | Some(JsonValue::Null) => {
            object.insert(DRAWING_OFFSET_KEY.into(), serde_json::json!(0.0));
        }
        Some(v) if v.as_f64().is_some_and(f64::is_finite) => {
            let off = v.as_f64().unwrap();
            let canon = if off == 0.0 { 0.0 } else { off };
            if let Some(n) = serde_json::Number::from_f64(canon) {
                object.insert(DRAWING_OFFSET_KEY.into(), JsonValue::Number(n));
            }
        }
        Some(_) => {
            return Err("RESTING_WRITE:drawing offset is not a finite number".to_string());
        }
    }
    let shapes = match object.remove("shapes") {
        Some(JsonValue::Array(shapes)) => shapes,
        None | Some(JsonValue::Null) => Vec::new(),
        Some(_) => {
            return Err(format!(
                "Refusing to write drawing {}: shapes is not a list",
                layer_id
            ));
        }
    };
    for key in DRAWING_GEOMETRY_KEYS {
        if object.contains_key(key) {
            return Err(format!(
                "Refusing to write drawing {}: it carries the stored geometry key {}",
                layer_id, key
            ));
        }
    }
    match object.get(DRAWING_FORMAT_SPECIFIC_KEY) {
        Some(JsonValue::Object(_)) => {}
        None | Some(JsonValue::Null) => {
            object.insert(
                DRAWING_FORMAT_SPECIFIC_KEY.into(),
                JsonValue::Object(JsonMap::new()),
            );
        }
        Some(_) => {
            return Err("RESTING_WRITE:drawing format_specific is not a plain object".to_string());
        }
    }
    object
        .entry("master")
        .or_insert_with(|| serde_json::json!({ "type": "FreeFloating" }));
    let client_id = txn.doc().client_id();
    let layer_map = match layers_map.get(txn, layer_id) {
        Some(yrs::types::Value::YMap(layer_map)) => {
            for collection in &DRAWING_INDEXED_COLLECTIONS {
                let stored = stored_collection_items(txn, &layer_map, collection, layer_id)?;
                tidy_stored_collection_order(txn, &layer_map, collection);
                write_collection_as_indexed_map(
                    &mut object,
                    collection,
                    &stored,
                    client_id,
                    layer_id,
                    true,
                )?;
                if layer_map.get(txn, collection.array_key).is_some() {
                    layer_map.remove(txn, collection.array_key);
                }
            }
            replace_drawing_map_contents(txn, &layer_map, &object)?;
            layer_map
        }
        Some(_) => {
            return Err(format!(
                "Refusing to write drawing {}: the stored drawing is not a map",
                layer_id
            ));
        }
        None => {
            for collection in &DRAWING_INDEXED_COLLECTIONS {
                write_collection_as_indexed_map(
                    &mut object,
                    collection,
                    &[],
                    client_id,
                    layer_id,
                    true,
                )?;
            }
            let layer_map: yrs::MapRef = layers_map.insert(txn, layer_id, MapPrelim::<Any>::new());
            fill_json_map(txn, &layer_map, &object)?;
            layer_map
        }
    };
    write_drawing_geometry(txn, &layer_map, layer_id, &shapes, client_id)?;
    ensure_layer_order_contains(txn, glyph_map, layer_id)
}

pub fn ensure_layer_order_contains(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    layer_id: &str,
) -> Result<(), String> {
    match glyph_map.get(txn, "layerOrder") {
        Some(yrs::types::Value::YArray(order)) => {
            let already_present = (0..order.len(txn)).any(|index| {
                matches!(
                    order.get(txn, index),
                    Some(yrs::types::Value::Any(Any::String(value))) if value.as_ref() == layer_id
                )
            });
            if !already_present {
                order.push_back(txn, layer_id.to_string());
            }
        }
        Some(_) => {
            return Err("layerOrder entry is not a Y.Array".to_string());
        }
        None => {
            let order: yrs::ArrayRef =
                glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(Vec::<Any>::new()));
            order.push_back(txn, layer_id.to_string());
        }
    }
    Ok(())
}

pub fn remove_layer_id_from_order(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    layer_id: &str,
) {
    let Some(yrs::types::Value::YArray(order)) = glyph_map.get(txn, "layerOrder") else {
        return;
    };
    let mut index = 0;
    while index < order.len(txn) {
        let matches_layer = matches!(
            order.get(txn, index),
            Some(yrs::types::Value::Any(Any::String(value))) if value.as_ref() == layer_id
        );
        if matches_layer {
            order.remove(txn, index);
            continue;
        }
        index += 1;
    }
}

pub fn glyph_maps_for_layer_edit<T: ReadTxn>(
    txn: &T,
    font_map: &yrs::MapRef,
    glyph_name: &str,
) -> Result<(yrs::MapRef, yrs::MapRef), String> {
    let glyphs_value = font_map
        .get(txn, "glyphs")
        .ok_or_else(|| "Missing glyphs map in Y.Doc".to_string())?;
    let yrs::types::Value::YMap(glyphs_map) = glyphs_value else {
        return Err("glyphs entry is not a Y.Map".to_string());
    };

    let glyph_value = glyphs_map
        .get(txn, glyph_name)
        .ok_or_else(|| format!("Glyph {} not found in Y.Doc", glyph_name))?;
    let yrs::types::Value::YMap(glyph_map) = glyph_value else {
        return Err(format!("Glyph {} is not stored as a Y.Map", glyph_name));
    };

    let layers_value = glyph_map
        .get(txn, "layers")
        .ok_or_else(|| format!("Glyph {} has no layers map", glyph_name))?;
    let yrs::types::Value::YMap(layers_map) = layers_value else {
        return Err(format!("Glyph {} layers entry is not a Y.Map", glyph_name));
    };

    Ok((glyph_map, layers_map))
}

pub fn glyph_root_maps(txn: &yrs::TransactionMut) -> Result<(yrs::MapRef, yrs::MapRef), String> {
    let glyph_map = txn
        .get_map("glyph")
        .ok_or_else(|| "Missing glyph root map in glyph shard Y.Doc".to_string())?;
    let layers_value = glyph_map
        .get(txn, "layers")
        .ok_or_else(|| "Glyph shard has no layers map".to_string())?;
    let yrs::types::Value::YMap(layers_map) = layers_value else {
        return Err("Glyph shard layers entry is not a Y.Map".to_string());
    };
    Ok((glyph_map, layers_map))
}

pub fn upsert_layer_on_glyph_root(
    txn: &mut yrs::TransactionMut,
    layer_id: &str,
    layer_json: &JsonValue,
) -> Result<(), String> {
    let (glyph_map, layers_map) = glyph_root_maps(txn)?;
    write_drawing(txn, &glyph_map, &layers_map, layer_id, layer_json)
}

pub fn remove_layer_on_glyph_root(
    txn: &mut yrs::TransactionMut,
    layer_id: &str,
) -> Result<(), String> {
    let (glyph_map, layers_map) = glyph_root_maps(txn)?;
    layers_map.remove(txn, layer_id);
    remove_layer_id_from_order(txn, &glyph_map, layer_id);
    Ok(())
}

pub fn upsert_layer_json(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    glyph_name: &str,
    layer_id: &str,
    layer_json: &JsonValue,
) -> Result<(), String> {
    let (glyph_map, layers_map) = glyph_maps_for_layer_edit(txn, font_map, glyph_name)?;
    write_drawing(txn, &glyph_map, &layers_map, layer_id, layer_json)
}

pub fn remove_layer_json(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    glyph_name: &str,
    layer_id: &str,
) -> Result<(), String> {
    let (glyph_map, layers_map) = glyph_maps_for_layer_edit(txn, font_map, glyph_name)?;
    layers_map.remove(txn, layer_id);
    remove_layer_id_from_order(txn, &glyph_map, layer_id);
    Ok(())
}

// ── Whole Font / Glyph Hydration Writers (jsonToYDoc / jsonToCoreFontMap / fillGlyphYMap) ──

const MEMBERSHIP_DICT_KEYS: [&str; 5] = [
    "first_kern_groups",
    "second_kern_groups",
    "first_kern_groups_rtl",
    "second_kern_groups_rtl",
    "codepointIndex",
];

pub(crate) fn json_value_to_membership_key(v: &JsonValue) -> String {
    match v {
        JsonValue::String(s) => s.clone(),
        JsonValue::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

pub(crate) fn sync_membership_ymap<'a>(
    txn: &mut yrs::TransactionMut,
    map: &yrs::MapRef,
    items: impl IntoIterator<Item = &'a str>,
) {
    let want: HashSet<&'a str> = items.into_iter().collect();
    let stale: Vec<String> = map
        .keys(txn)
        .filter(|k| !want.contains(*k))
        .map(str::to_string)
        .collect();
    for k in stale {
        map.remove(txn, &k);
    }
    for item in want {
        if map.get(txn, item) != Some(yrs::types::Value::Any(Any::Bool(true))) {
            map.insert(txn, item, true);
        }
    }
}

pub fn write_membership_map(
    txn: &mut yrs::TransactionMut,
    parent: &yrs::MapRef,
    key: &str,
    items: &[String],
) {
    let map: yrs::MapRef = match parent.get(txn, key) {
        Some(yrs::types::Value::YMap(existing)) => existing,
        _ => parent.insert(txn, key, MapPrelim::<Any>::new()),
    };
    sync_membership_ymap(txn, &map, items.iter().map(String::as_str));
}

pub fn write_kern_groups_map(
    txn: &mut yrs::TransactionMut,
    parent: &yrs::MapRef,
    key: &str,
    groups: &JsonMap<String, JsonValue>,
) {
    let groups_map: yrs::MapRef = match parent.get(txn, key) {
        Some(yrs::types::Value::YMap(existing)) => existing,
        _ => parent.insert(txn, key, MapPrelim::<Any>::new()),
    };
    let stale: Vec<String> = groups_map
        .keys(txn)
        .filter(|k| !groups.contains_key(*k))
        .map(str::to_string)
        .collect();
    for k in stale {
        groups_map.remove(txn, &k);
    }
    for (group_name, members_val) in groups {
        let members: Vec<String> = match members_val {
            JsonValue::Array(arr) => arr
                .iter()
                .map(|v| match v {
                    JsonValue::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .collect(),
            JsonValue::Object(obj) => obj.keys().cloned().collect(),
            _ => Vec::new(),
        };
        write_membership_map(txn, &groups_map, group_name, &members);
    }
}

/// Flatten Babelfont nested or tuple-keyed kerning maps into `{ "left,right": value }`.
pub fn flatten_kerning_map(value: Option<&JsonValue>) -> JsonMap<String, JsonValue> {
    let mut out = JsonMap::new();
    let Some(JsonValue::Object(map)) = value else {
        return out;
    };
    for (k, v) in map {
        match v {
            JsonValue::Number(_) => {
                out.insert(k.clone(), v.clone());
            }
            JsonValue::Object(inner) => {
                for (right, val) in inner {
                    if val.is_number() {
                        out.insert(format!("{k},{right}"), val.clone());
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Populate `glyph_map` from a Babelfont glyph JSON object (`fillGlyphYMap`).
pub fn fill_glyph_ymap(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    glyph_json: &JsonValue,
) -> Result<(), String> {
    let Some(obj) = glyph_json.as_object() else {
        return Err("Glyph JSON must be an object".to_string());
    };
    glyph_map.insert(
        txn,
        GLYPH_FORMAT_VERSION_KEY,
        Any::BigInt(GLYPH_FORMAT_VERSION_WITH_OFFSET),
    );
    let mut wrote_layers = false;
    for (gk, gv) in obj {
        if gk == "layers" {
            let layers_map: yrs::MapRef = glyph_map.insert(txn, "layers", MapPrelim::<Any>::new());
            let _layer_order: yrs::ArrayRef =
                glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(Vec::<Any>::new()));
            match gv {
                JsonValue::Array(layers) => {
                    let mut seen_ids = HashSet::new();
                    for drawing_val in layers {
                        let drawing_id = drawing_val
                            .get("id")
                            .and_then(JsonValue::as_str)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                "RESTING_WRITE:drawing id is not a non-empty string".to_string()
                            })?;
                        if !seen_ids.insert(drawing_id.to_string()) {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{drawing_id}” appears twice"
                            ));
                        }
                        if drawing_val.get("master").is_none() {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{drawing_id}” has no station link"
                            ));
                        }
                        write_drawing(txn, glyph_map, &layers_map, drawing_id, drawing_val)?;
                    }
                }
                JsonValue::Object(layers_obj) => {
                    for (drawing_key, drawing_val) in layers_obj {
                        if !drawing_val.is_object() {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{drawing_key}” is not a plain object"
                            ));
                        }
                        let actual_id = drawing_val.get("id").and_then(JsonValue::as_str);
                        if actual_id != Some(drawing_key.as_str()) {
                            return Err(format!(
                                "RESTING_WRITE:drawing id “{}” does not match its key “{drawing_key}”",
                                actual_id.unwrap_or("undefined")
                            ));
                        }
                        if drawing_val.get("master").is_none() {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{drawing_key}” has no station link"
                            ));
                        }
                        write_drawing(txn, glyph_map, &layers_map, drawing_key, drawing_val)?;
                    }
                }
                _ => {}
            }
            wrote_layers = true;
        } else if gk == "codepoints" {
            if let JsonValue::Array(cps) = gv {
                let items: Vec<String> = cps
                    .iter()
                    .map(|v| match v {
                        JsonValue::String(s) => s.clone(),
                        other => other.to_string(),
                    })
                    .collect();
                write_membership_map(txn, glyph_map, "codepoints", &items);
            } else {
                set_json_map_entry(txn, glyph_map, gk, gv)?;
            }
        } else {
            set_json_map_entry(txn, glyph_map, gk, gv)?;
        }
    }
    if !wrote_layers {
        glyph_map.insert(txn, "layers", MapPrelim::<Any>::new());
        glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(Vec::<Any>::new()));
    }
    Ok(())
}

fn node_type_to_str(nt: babelfont::NodeType) -> &'static str {
    match nt {
        babelfont::NodeType::Move => "Move",
        babelfont::NodeType::Line => "Line",
        babelfont::NodeType::OffCurve => "OffCurve",
        babelfont::NodeType::Curve => "Curve",
        babelfont::NodeType::QCurve => "QCurve",
        babelfont::NodeType::Quartic => "Quartic",
        babelfont::NodeType::Hobby => "Hobby",
        babelfont::NodeType::Spiro => "Spiro",
        babelfont::NodeType::RaphNewSpiral => "RaphNewSpiral",
    }
}

fn glyph_category_to_string(cat: &babelfont::GlyphCategory) -> String {
    match cat {
        babelfont::GlyphCategory::Base => "Base".to_string(),
        babelfont::GlyphCategory::Mark => "Mark".to_string(),
        babelfont::GlyphCategory::Ligature => "Ligature".to_string(),
        babelfont::GlyphCategory::Unknown => "Unknown".to_string(),
        other => serde_json::to_value(other)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_else(|| "Unknown".to_string()),
    }
}

/// Populate `glyph_map` directly from a `TypedGlyph` (seed fast path),
/// emitting `formatVersion = 2` and explicit finite `offset` per drawing
/// without constructing intermediate full-glyph `serde_json::Value` DOMs.
pub fn fill_glyph_ymap_from_typed(
    txn: &mut yrs::TransactionMut,
    glyph_map: &yrs::MapRef,
    tg: &crate::doc_store::TypedGlyph,
    gid: &str,
) -> Result<(), String> {
    let g = tg.glyph.as_ref();
    // If any shape is opaque FormatSpecific, fall back to the JSON path.
    if g.layers.iter().any(|l| {
        l.shapes
            .iter()
            .any(|s| matches!(s, babelfont::Shape::FormatSpecific(_)))
    }) {
        let mut gval = tg.to_value();
        crate::ydoc::CloudRoomState::normalize_seed_glyph_json(&mut gval, gid);
        return fill_glyph_ymap(txn, glyph_map, &gval);
    }

    glyph_map.insert(
        txn,
        GLYPH_FORMAT_VERSION_KEY,
        Any::BigInt(GLYPH_FORMAT_VERSION_WITH_OFFSET),
    );
    glyph_map.insert(txn, "id", Any::String(gid.into()));
    glyph_map.insert(txn, "name", Any::String(g.name.as_str().into()));
    glyph_map.insert(
        txn,
        "category",
        Any::String(glyph_category_to_string(&g.category).into()),
    );
    if let Some(ref pn) = g.production_name {
        glyph_map.insert(txn, "production_name", Any::String(pn.as_str().into()));
    }
    if !g.codepoints.is_empty() {
        let items: Vec<String> = g.codepoints.iter().map(|cp| cp.to_string()).collect();
        write_membership_map(txn, glyph_map, "codepoints", &items);
    }
    if !g.exported || (tg.json_flags & crate::doc_store::FLAG_EMIT_EXPORTED_TRUE) != 0 {
        glyph_map.insert(txn, "exported", Any::Bool(g.exported));
    }
    if let Some(ref dir) = g.direction {
        if let Ok(v) = serde_json::to_value(dir) {
            set_json_map_entry(txn, glyph_map, "direction", &v)?;
        }
    }
    if !g.component_axes.is_empty() {
        if let Ok(v) = serde_json::to_value(&g.component_axes) {
            set_json_map_entry(txn, glyph_map, "component_axes", &v)?;
        }
    }
    if !babelfont::FormatSpecific::is_empty(&g.format_specific)
        || (tg.json_flags & crate::doc_store::FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC) != 0
    {
        let fs_map: yrs::MapRef =
            glyph_map.insert(txn, "format_specific", MapPrelim::<Any>::new());
        for (fk, fv) in g.format_specific.iter() {
            set_json_map_entry(txn, &fs_map, fk, fv)?;
        }
    }
    if let Some(ref extras) = tg.extras {
        for (ek, ev) in extras.iter() {
            set_json_map_entry(txn, glyph_map, ek, ev)?;
        }
    }

    let layers_map: yrs::MapRef = glyph_map.insert(txn, "layers", MapPrelim::<Any>::new());
    let layer_order: yrs::ArrayRef =
        glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(Vec::<Any>::new()));
    let client_id = txn.doc().client_id();
    let mut seen_layer_ids = HashSet::with_capacity(g.layers.len());

    for layer in &g.layers {
        let layer_id = layer
            .id
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "RESTING_WRITE:drawing id is not a non-empty string".to_string())?;
        if !seen_layer_ids.insert(layer_id.to_string()) {
            return Err(format!("RESTING_WRITE:drawing “{layer_id}” appears twice"));
        }
        let width = layer.width as f64;
        if !width.is_finite() {
            return Err(format!(
                "RESTING_WRITE:drawing “{layer_id}” width is not a finite number"
            ));
        }
        let off_raw = crate::metrics::drawing_offset(layer);
        if !off_raw.is_finite() {
            return Err("RESTING_WRITE:drawing offset is not a finite number".to_string());
        }
        let off = if off_raw == 0.0 { 0.0 } else { off_raw };

        let layer_map: yrs::MapRef = layers_map.insert(txn, layer_id, MapPrelim::<Any>::new());
        layer_order.push_back(txn, Any::String(layer_id.into()));

        layer_map.insert(txn, "id", Any::String(layer_id.into()));
        layer_map.insert(txn, "width", Any::Number(width));
        layer_map.insert(txn, DRAWING_OFFSET_KEY, Any::Number(off));
        if layer.active {
            layer_map.insert(txn, "active", Any::Bool(true));
        }
        if let Some(va) = layer.vertical_advance {
            layer_map.insert(txn, "vertical_advance", Any::Number(va as f64));
        }
        if let Some(vo) = layer.vertical_origin {
            layer_map.insert(txn, "vertical_origin", Any::Number(vo as f64));
        }
        if let Some(ref lname) = layer.name {
            layer_map.insert(txn, "name", Any::String(lname.as_str().into()));
        }
        if layer.is_background {
            layer_map.insert(txn, "is_background", Any::Bool(true));
        }
        if let Some(ref bg_id) = layer.background_layer_id {
            layer_map.insert(txn, "background_layer_id", Any::String(bg_id.as_str().into()));
        }
        if let Some(li) = layer.layer_index {
            layer_map.insert(txn, "layer_index", Any::BigInt(li as i64));
        }
        if let Some(ref color) = layer.color {
            if let Ok(v) = serde_json::to_value(color) {
                set_json_map_entry(txn, &layer_map, "color", &v)?;
            }
        }
        if let Some(ref loc) = layer.location {
            let loc_map: yrs::MapRef = layer_map.insert(txn, "location", MapPrelim::<Any>::new());
            for (tag, coord) in loc.iter() {
                loc_map.insert(txn, tag.to_string(), Any::Number(coord.to_f64()));
            }
        }
        if !layer.smart_component_location.is_empty() {
            let sloc_map: yrs::MapRef = layer_map.insert(
                txn,
                "smart_component_location",
                MapPrelim::<Any>::new(),
            );
            for (sk, coord) in layer.smart_component_location.iter() {
                sloc_map.insert(txn, sk.as_str(), Any::Number(coord.to_f64()));
            }
        }

        // Master / station link
        let master_map: yrs::MapRef = layer_map.insert(txn, "master", MapPrelim::<Any>::new());
        match &layer.master {
            babelfont::LayerType::DefaultForMaster(mid) => {
                master_map.insert(txn, "type", Any::String("DefaultForMaster".into()));
                master_map.insert(txn, "master", Any::String(mid.as_str().into()));
            }
            babelfont::LayerType::AssociatedWithMaster(mid) => {
                master_map.insert(txn, "type", Any::String("AssociatedWithMaster".into()));
                master_map.insert(txn, "master", Any::String(mid.as_str().into()));
            }
            babelfont::LayerType::FreeFloating => {
                master_map.insert(txn, "type", Any::String("FreeFloating".into()));
            }
        }

        // Drawing format_specific
        let fs_map: yrs::MapRef =
            layer_map.insert(txn, DRAWING_FORMAT_SPECIFIC_KEY, MapPrelim::<Any>::new());
        for (fk, fv) in layer.format_specific.iter() {
            if fk.as_str() == crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY {
                continue;
            }
            set_json_map_entry(txn, &fs_map, fk, fv)?;
        }

        // Anchors -> anchorsById + anchorOrder
        if !layer.anchors.is_empty()
            || (tg.json_flags & crate::doc_store::FLAG_EMIT_EMPTY_ANCHORS) != 0
        {
            let anchors_map: yrs::MapRef =
                layer_map.insert(txn, "anchorsById", MapPrelim::<Any>::new());
            let anchor_order: yrs::ArrayRef =
                layer_map.insert(txn, "anchorOrder", ArrayPrelim::from(Vec::<Any>::new()));
            for anchor in &layer.anchors {
                let aid = match anchor.id.as_deref().filter(|s| !s.is_empty()) {
                    Some(s) => s.to_string(),
                    None => {
                        let c = GENERATED_GEOMETRY_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
                        format!("{layer_id}-a{client_id}-{c}")
                    }
                };
                let am: yrs::MapRef = anchors_map.insert(txn, aid.as_str(), MapPrelim::<Any>::new());
                am.insert(txn, "id", Any::String(aid.as_str().into()));
                am.insert(txn, "name", Any::String(anchor.name.as_str().into()));
                am.insert(txn, "x", Any::Number(anchor.x));
                am.insert(txn, "y", Any::Number(anchor.y));
                if !babelfont::FormatSpecific::is_empty(&anchor.format_specific) {
                    let afs: yrs::MapRef =
                        am.insert(txn, "format_specific", MapPrelim::<Any>::new());
                    for (fk, fv) in anchor.format_specific.iter() {
                        set_json_map_entry(txn, &afs, fk, fv)?;
                    }
                }
                anchor_order.push_back(txn, Any::String(aid.into()));
            }
        }

        // Guides -> guidesById + guideOrder
        if !layer.guides.is_empty()
            || (tg.json_flags & crate::doc_store::FLAG_EMIT_EMPTY_GUIDES) != 0
        {
            let guides_map: yrs::MapRef =
                layer_map.insert(txn, "guidesById", MapPrelim::<Any>::new());
            let guide_order: yrs::ArrayRef =
                layer_map.insert(txn, "guideOrder", ArrayPrelim::from(Vec::<Any>::new()));
            for guide in &layer.guides {
                let guide_id = match guide.id.as_deref().filter(|s| !s.is_empty()) {
                    Some(s) => s.to_string(),
                    None => {
                        let c = GENERATED_GEOMETRY_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
                        format!("{layer_id}-gd{client_id}-{c}")
                    }
                };
                let gm: yrs::MapRef =
                    guides_map.insert(txn, guide_id.as_str(), MapPrelim::<Any>::new());
                gm.insert(txn, "id", Any::String(guide_id.as_str().into()));
                let pos_map: yrs::MapRef = gm.insert(txn, "pos", MapPrelim::<Any>::new());
                pos_map.insert(txn, "x", Any::Number(guide.pos.x as f64));
                pos_map.insert(txn, "y", Any::Number(guide.pos.y as f64));
                pos_map.insert(txn, "angle", Any::Number(guide.pos.angle as f64));
                if let Some(ref gname) = guide.name {
                    gm.insert(txn, "name", Any::String(gname.as_str().into()));
                }
                if let Some(ref color) = guide.color {
                    if let Ok(v) = serde_json::to_value(color) {
                        set_json_map_entry(txn, &gm, "color", &v)?;
                    }
                }
                if !babelfont::FormatSpecific::is_empty(&guide.format_specific) {
                    let gfs: yrs::MapRef =
                        gm.insert(txn, "format_specific", MapPrelim::<Any>::new());
                    for (fk, fv) in guide.format_specific.iter() {
                        set_json_map_entry(txn, &gfs, fk, fv)?;
                    }
                }
                guide_order.push_back(txn, Any::String(guide_id.into()));
            }
        }

        // Shapes -> geometryTopology + nodePositionsById + shapeDataById
        let mut topo_shapes = Vec::with_capacity(layer.shapes.len());
        let positions_map: yrs::MapRef =
            layer_map.insert(txn, DRAWING_NODE_POSITIONS_KEY, MapPrelim::<Any>::new());
        let shape_data_map: yrs::MapRef =
            layer_map.insert(txn, DRAWING_SHAPE_DATA_KEY, MapPrelim::<Any>::new());

        for shape in &layer.shapes {
            match shape {
                babelfont::Shape::Path(p) => {
                    let pid = match p.id.as_deref().filter(|s| !s.is_empty()) {
                        Some(s) => s.to_string(),
                        None => {
                            let c = GENERATED_GEOMETRY_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
                            format!("{layer_id}-g{client_id}-{c}")
                        }
                    };
                    let mut node_ids = Vec::with_capacity(p.nodes.len());
                    let mut types = Vec::with_capacity(p.nodes.len());
                    let mut smooth = Vec::with_capacity(p.nodes.len());
                    let mut node_fs = JsonMap::new();
                    for node in &p.nodes {
                        let nid = match node.id.as_deref().filter(|s| !s.is_empty()) {
                            Some(s) => s.to_string(),
                            None => {
                                let c =
                                    GENERATED_GEOMETRY_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
                                format!("{layer_id}-g{client_id}-{c}")
                            }
                        };
                        let packed =
                            crate::drawing_geometry::encode_packed_xy(node.x, node.y)?;
                        positions_map.insert(txn, nid.as_str(), Any::String(packed.into()));
                        types.push(node_type_to_str(node.nodetype).to_string());
                        smooth.push(node.smooth);
                        if !babelfont::FormatSpecific::is_empty(&node.format_specific) {
                            let mut nfo = JsonMap::new();
                            for (fk, fv) in node.format_specific.iter() {
                                nfo.insert(fk.clone(), fv.clone());
                            }
                            node_fs.insert(nid.clone(), JsonValue::Object(nfo));
                        }
                        node_ids.push(nid);
                    }
                    topo_shapes.push(crate::drawing_geometry::TopologyShape::Path {
                        id: pid.clone(),
                        k: "P".to_string(),
                        c: p.closed,
                        n: node_ids,
                        t: types,
                        s: smooth,
                    });
                    let has_pfs = !babelfont::FormatSpecific::is_empty(&p.format_specific);
                    let sm: yrs::MapRef =
                        shape_data_map.insert(txn, pid.as_str(), MapPrelim::<Any>::new());
                    if has_pfs {
                        let pfs: yrs::MapRef =
                            sm.insert(txn, "format_specific", MapPrelim::<Any>::new());
                        for (fk, fv) in p.format_specific.iter() {
                            set_json_map_entry(txn, &pfs, fk, fv)?;
                        }
                    }
                    if !node_fs.is_empty() {
                        set_json_map_entry(
                            txn,
                            &sm,
                            "_nodeFormatSpecific",
                            &JsonValue::Object(node_fs),
                        )?;
                    }
                }
                babelfont::Shape::Component(c) => {
                    let cid = match c.id.as_deref().filter(|s| !s.is_empty()) {
                        Some(s) => s.to_string(),
                        None => {
                            let cnt =
                                GENERATED_GEOMETRY_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
                            format!("{layer_id}-g{client_id}-{cnt}")
                        }
                    };
                    topo_shapes.push(crate::drawing_geometry::TopologyShape::Component {
                        id: cid.clone(),
                        k: "C".to_string(),
                    });
                    let sm: yrs::MapRef =
                        shape_data_map.insert(txn, cid.as_str(), MapPrelim::<Any>::new());
                    sm.insert(txn, "reference", Any::String(c.reference.as_str().into()));
                    let tm: yrs::MapRef = sm.insert(txn, "transform", MapPrelim::<Any>::new());
                    tm.insert(
                        txn,
                        "translation",
                        ArrayPrelim::from(vec![
                            Any::Number(c.transform.translation.0),
                            Any::Number(c.transform.translation.1),
                        ]),
                    );
                    tm.insert(
                        txn,
                        "scale",
                        ArrayPrelim::from(vec![
                            Any::Number(c.transform.scale.0),
                            Any::Number(c.transform.scale.1),
                        ]),
                    );
                    tm.insert(txn, "rotation", Any::Number(c.transform.rotation));
                    tm.insert(
                        txn,
                        "skew",
                        ArrayPrelim::from(vec![
                            Any::Number(c.transform.skew.0),
                            Any::Number(c.transform.skew.1),
                        ]),
                    );
                    let order_str = match c.transform.order {
                        babelfont::TransformOrder::Glyphs => "Glyphs",
                        babelfont::TransformOrder::RestOfTheWorld => "RestOfTheWorld",
                    };
                    tm.insert(txn, "order", Any::String(order_str.into()));
                    if !c.location.is_empty() {
                        let lm: yrs::MapRef = sm.insert(txn, "location", MapPrelim::<Any>::new());
                        for (tag, coord) in c.location.iter() {
                            lm.insert(txn, tag.to_string(), Any::Number(coord.to_f64()));
                        }
                    }
                    if !babelfont::FormatSpecific::is_empty(&c.format_specific) {
                        let cfs: yrs::MapRef =
                            sm.insert(txn, "format_specific", MapPrelim::<Any>::new());
                        for (fk, fv) in c.format_specific.iter() {
                            set_json_map_entry(txn, &cfs, fk, fv)?;
                        }
                    }
                }
                babelfont::Shape::FormatSpecific(_) => {}
            }
        }

        let topology = crate::drawing_geometry::GeometryTopology {
            v: crate::drawing_geometry::GEOMETRY_TOPOLOGY_VERSION,
            g: 1,
            shapes: topo_shapes,
        };
        let encoded = crate::drawing_geometry::encode_geometry_topology(&topology)?;
        layer_map.insert(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY, encoded);
    }

    Ok(())
}

fn write_font_map_common_entry(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<bool, String> {
    if key == "masters" {
        if let JsonValue::Array(stations) = value {
            let normalized: Vec<JsonValue> = stations
                .iter()
                .map(|station| {
                    let Some(obj) = station.as_object() else {
                        return station.clone();
                    };
                    let mut cloned = obj.clone();
                    cloned.insert(
                        "kerning".to_string(),
                        JsonValue::Object(flatten_kerning_map(obj.get("kerning"))),
                    );
                    cloned.insert(
                        "kerning_rtl".to_string(),
                        JsonValue::Object(flatten_kerning_map(obj.get("kerning_rtl"))),
                    );
                    JsonValue::Object(cloned)
                })
                .collect();
            set_json_map_entry(txn, font_map, key, &JsonValue::Array(normalized))?;
            return Ok(true);
        }
    }
    if MEMBERSHIP_DICT_KEYS.contains(&key) {
        if let JsonValue::Object(groups) = value {
            write_kern_groups_map(txn, font_map, key, groups);
            return Ok(true);
        }
    }
    if key == "features" && value.is_object() {
        let feat_map: yrs::MapRef = font_map.insert(txn, "features", MapPrelim::<Any>::new());
        crate::ydoc::sync_features_into_ymap(txn, &feat_map, value);
        return Ok(true);
    }
    Ok(false)
}

/// Populate `font_map` with every non-glyph field plus `glyphOrder` (`jsonToCoreFontMap`).
pub fn json_to_core_font_map(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    json: &JsonValue,
) -> Result<(), String> {
    let Some(obj) = json.as_object() else {
        return Err("Font JSON must be an object".to_string());
    };
    let resident_glyph_names: Vec<String> = match obj.get("glyphs") {
        Some(JsonValue::Array(arr)) => arr
            .iter()
            .filter_map(|g| g.get("name").and_then(JsonValue::as_str))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        Some(JsonValue::Object(map)) => map
            .values()
            .filter_map(|g| g.get("name").and_then(JsonValue::as_str))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };
    let explicit_order: Vec<String> = match obj.get("glyphOrder") {
        Some(JsonValue::Array(arr)) => arr
            .iter()
            .filter_map(|v| match v {
                JsonValue::String(s) if !s.is_empty() => Some(s.clone()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    let glyph_names = if !explicit_order.is_empty()
        && explicit_order.len() >= resident_glyph_names.len()
    {
        explicit_order
    } else {
        resident_glyph_names
    };
    for (key, value) in obj {
        if key == "glyphs" || key == "fontDeps" || key == "glyphOrder" {
            continue;
        }
        if key == "format_specific" {
            if let JsonValue::Object(fs_obj) = value {
                let mut cloned = fs_obj.clone();
                cloned.remove("com.counterpunch.cloud");
                if !cloned.is_empty() {
                    set_json_map_entry(txn, font_map, key, &JsonValue::Object(cloned))?;
                }
                continue;
            }
        }
        if write_font_map_common_entry(txn, font_map, key, value)? {
            continue;
        }
        set_json_map_entry(txn, font_map, key, value)?;
    }
    let glyph_order: yrs::ArrayRef =
        font_map.insert(txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
    for name in glyph_names {
        glyph_order.push_back(txn, name);
    }
    Ok(())
}

/// Populate `font_map` from a full Babelfont Font JSON object (`jsonToYDoc`).
pub fn json_to_ydoc(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    json: &JsonValue,
) -> Result<(), String> {
    let Some(obj) = json.as_object() else {
        return Err("Font JSON must be an object".to_string());
    };
    for (key, value) in obj {
        if key == "glyphs" {
            if let JsonValue::Array(glyphs) = value {
                let glyphs_map: yrs::MapRef =
                    font_map.insert(txn, "glyphs", MapPrelim::<Any>::new());
                let glyph_order: yrs::ArrayRef =
                    font_map.insert(txn, "glyphOrder", ArrayPrelim::from(Vec::<Any>::new()));
                for glyph_val in glyphs {
                    let name = glyph_val
                        .get("name")
                        .and_then(JsonValue::as_str)
                        .ok_or_else(|| "Glyph is missing string name".to_string())?;
                    let glyph_map: yrs::MapRef =
                        glyphs_map.insert(txn, name, MapPrelim::<Any>::new());
                    fill_glyph_ymap(txn, &glyph_map, glyph_val)?;
                    glyph_order.push_back(txn, name.to_string());
                }
                continue;
            }
        }
        if write_font_map_common_entry(txn, font_map, key, value)? {
            continue;
        }
        set_json_map_entry(txn, font_map, key, value)?;
    }
    Ok(())
}

}


pub mod ydoc_path {
// Canonical `yrs::Doc` path navigation, indexed-collection sync, and in-place
// drawing delta / map replacement helpers.
//
// Replaces the JS-side traversal & diffing logic in `change-bridge-ydoc.ts` so
// `getYPath`, `stabilizeIndexedMapPath`, `applyIndexedMapArray`,
// `replaceYMapContents`, `writeDrawingFormatSpecific`,
// `mergeDrawingDeltaIntoYMap`, `applyDrawingDelta`, `setYPath`, and
// `deleteYPath` execute in a single Rust WASM call directly on `yrs::Doc`.

use crate::drawing_geometry::{
    DRAWING_GEOMETRY_TOPOLOGY_KEY, DRAWING_NODE_POSITIONS_KEY, DRAWING_OFFSET_KEY,
    DRAWING_SHAPE_DATA_KEY,
};
use crate::handles::generate_stable_id;
use crate::ydoc::yval_to_json;
use crate::ydoc_read::{from_yval, read_keyed_pair_ids, SkippedPairTrace, YDocReadError};
use crate::ydoc_write::{
    array_edits, diff_json_array, diff_json_array_entry, ensure_glyph_offset_format_v2,
    fill_json_array, json_values_equal, read_drawing_geometry, replace_json_map_entry,
    set_json_map_entry, with_canonical_component_transforms, write_drawing_geometry, write_kern_groups_map,
    write_membership_map, ArrayEdit, ATOMIC_TUPLE_ARRAY_KEYS, DRAWING_FORMAT_SPECIFIC_KEY,
};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::{HashMap, HashSet};
use yrs::{Any, Array, ArrayPrelim, Map, MapPrelim, ReadTxn, Value as YValue};

pub const YMAP_INFRASTRUCTURE_KEYS: &[&str] = &[
    "kind",
    "anchorsById",
    "anchorOrder",
    "guidesById",
    "guideOrder",
    "featuresById",
    "featureOrder",
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    DRAWING_NODE_POSITIONS_KEY,
    DRAWING_SHAPE_DATA_KEY,
];

pub const RESTING_DRAWING_IDENTITY_KEYS: &[&str] = &["id", "width", "master"];

pub const RESTING_DRAWING_RUNTIME_KEYS: &[&str] = &[
    "_cachedBounds",
    "_cachedSvgPath",
    "_dirty",
    "geometryError",
];

pub const MEMBERSHIP_ARRAY_KEYS: &[&str] = &["codepoints"];

pub const MEMBERSHIP_DICT_KEYS: &[&str] = &[
    "first_kern_groups",
    "second_kern_groups",
    "first_kern_groups_rtl",
    "second_kern_groups_rtl",
    "codepointIndex",
];

pub fn indexed_pair_keys(array_key: &str) -> Option<(&'static str, &'static str)> {
    match array_key {
        "anchors" => Some(("anchorsById", "anchorOrder")),
        "guides" => Some(("guidesById", "guideOrder")),
        "features" => Some(("featuresById", "featureOrder")),
        _ => None,
    }
}

pub fn is_drawing_ymap<T: ReadTxn>(txn: &T, map: &yrs::MapRef) -> bool {
    map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
        || map.contains_key(txn, "anchorsById")
        || map.contains_key(txn, "guidesById")
        || map.contains_key(txn, "shapes")
}

/// Coerce purely-numeric string segments (when not after `glyphs`, `layers`, etc.,
/// matching `coerceNumericPath` in `change-bridge-ydoc.ts`).
pub fn coerce_numeric_segment(seg: &JsonValue) -> PathSeg {
    match seg {
        JsonValue::Number(n) => {
            if let Some(u) = n.as_u64() {
                PathSeg::Index(u as usize)
            } else {
                PathSeg::Key(n.to_string())
            }
        }
        JsonValue::String(s) => {
            if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(u) = s.parse::<usize>() {
                    if u.to_string() == *s {
                        return PathSeg::Index(u);
                    }
                }
            }
            PathSeg::Key(s.clone())
        }
        other => PathSeg::Key(other.to_string()),
    }
}

#[derive(Debug, Clone)]
pub enum PathSeg {
    Key(String),
    Index(usize),
}

impl PathSeg {
    pub fn as_str(&self) -> String {
        match self {
            PathSeg::Key(s) => s.clone(),
            PathSeg::Index(i) => i.to_string(),
        }
    }
}

pub enum GetPathOutcome {
    Undefined,
    YMap(yrs::MapRef),
    YArray(yrs::ArrayRef),
    Value(JsonValue),
}

/// Canonical `getYPath` executed directly on `yrs::Doc`.
fn resolve_feature_tuple_key<T: ReadTxn>(txn: &T, map: &yrs::MapRef, seg_str: String) -> String {
    if map.contains_key(txn, "tag")
        && map.contains_key(txn, "code")
        && matches!(seg_str.as_str(), "0" | "1" | "tag" | "code")
    {
        if seg_str == "0" || seg_str == "tag" {
            "tag".to_string()
        } else {
            "code".to_string()
        }
    } else {
        seg_str
    }
}

pub fn get_ypath<T: ReadTxn>(
    txn: &T,
    root: &yrs::MapRef,
    raw_path: &[JsonValue],
    ctx: &mut Vec<SkippedPairTrace>,
) -> Result<GetPathOutcome, YDocReadError> {
    let path: Vec<PathSeg> = raw_path.iter().map(coerce_numeric_segment).collect();
    enum Cur {
        Map(yrs::MapRef),
        Arr(yrs::ArrayRef),
        Plain(JsonValue),
    }
    let mut cur = Cur::Map(root.clone());
    let mut i = 0usize;

    while i < path.len() {
        let seg = &path[i];
        match cur {
            Cur::Map(map) => {
                let seg_str = seg.as_str();
                if seg_str == "shapes"
                    && (map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
                        || map.contains_key(txn, DRAWING_NODE_POSITIONS_KEY)
                        || map.contains_key(txn, DRAWING_SHAPE_DATA_KEY))
                {
                    let shapes = read_drawing_geometry(txn, &map)
                        .map_err(|e| {
                            if e.is_integrity() {
                                YDocReadError::GeometryIntegrity(e.message().to_string())
                            } else {
                                YDocReadError::Type(e.message().to_string())
                            }
                        })?
                        .unwrap_or_default();
                    cur = Cur::Plain(JsonValue::Array(shapes));
                    i += 1;
                    continue;
                }

                if let (PathSeg::Key(key), Some((by_id_key, order_key))) =
                    (seg, indexed_pair_keys(&seg_str))
                {
                    if let Some(YValue::YMap(by_id)) = map.get(txn, by_id_key) {
                        if let Some(next_seg) = path.get(i + 1) {
                            let target_id = match next_seg {
                                PathSeg::Index(idx) => {
                                    let Some(YValue::YArray(order)) = map.get(txn, order_key) else {
                                        return Err(YDocReadError::MissingDrawing(format!(
                                            "{by_id_key} is stored, but {order_key} is missing."
                                        )));
                                    };
                                    let (ids, _, _) =
                                        read_keyed_pair_ids(txn, &by_id, &order, key)?;
                                    match ids.get(*idx) {
                                        Some(id) => id.clone(),
                                        None => return Ok(GetPathOutcome::Undefined),
                                    }
                                }
                                PathSeg::Key(id) => id.clone(),
                            };
                            let Some(entry_val) = by_id.get(txn, &target_id) else {
                                return Ok(GetPathOutcome::Undefined);
                            };
                            i += 2;
                            if i >= path.len() && key == "features" {
                                if let YValue::YMap(fm) = entry_val {
                                    let rec = from_yval(txn, YValue::YMap(fm), None, ctx)?;
                                    let tag = rec.get("tag").cloned().unwrap_or(JsonValue::Null);
                                    let code = rec.get("code").cloned().unwrap_or(JsonValue::Null);
                                    return Ok(GetPathOutcome::Value(JsonValue::Array(vec![
                                        tag, code,
                                    ])));
                                }
                            }
                            cur = match entry_val {
                                YValue::YMap(m) => Cur::Map(m),
                                YValue::YArray(a) => Cur::Arr(a),
                                other => Cur::Plain(from_yval(txn, other, None, ctx)?),
                            };
                            continue;
                        } else {
                            let Some(YValue::YArray(order)) = map.get(txn, order_key) else {
                                return Err(YDocReadError::MissingDrawing(format!(
                                    "{by_id_key} is stored, but {order_key} is missing."
                                )));
                            };
                            let (ids, _, _) =
                                read_keyed_pair_ids(txn, &by_id, &order, key)?;
                            let mut out = Vec::with_capacity(ids.len());
                            for id in ids {
                                let Some(v) = by_id.get(txn, &id) else {
                                    continue;
                                };
                                let rec = from_yval(txn, v, None, ctx)?;
                                if key == "features" {
                                    let tag = rec.get("tag").cloned().unwrap_or(JsonValue::Null);
                                    let code = rec.get("code").cloned().unwrap_or(JsonValue::Null);
                                    out.push(JsonValue::Array(vec![tag, code]));
                                } else {
                                    out.push(rec);
                                }
                            }
                            return Ok(GetPathOutcome::Value(JsonValue::Array(out)));
                        }
                    }
                }

                let lookup_key = resolve_feature_tuple_key(txn, &map, seg_str);

                let Some(next_val) = map.get(txn, &lookup_key) else {
                    return Ok(GetPathOutcome::Undefined);
                };
                if matches!(next_val, YValue::Any(Any::Undefined)) {
                    return Ok(GetPathOutcome::Undefined);
                }
                cur = match next_val {
                    YValue::YMap(m) => Cur::Map(m),
                    YValue::YArray(a) => Cur::Arr(a),
                    other => Cur::Plain(from_yval(txn, other, Some(&lookup_key), ctx)?),
                };
                i += 1;
            }
            Cur::Arr(arr) => {
                let idx = match seg {
                    PathSeg::Index(idx) => *idx,
                    PathSeg::Key(s) => match s.parse::<usize>() {
                        Ok(u) => u,
                        Err(_) => return Ok(GetPathOutcome::Undefined),
                    },
                };
                let Some(next_val) = arr.get(txn, idx as u32) else {
                    return Ok(GetPathOutcome::Undefined);
                };
                if matches!(next_val, YValue::Any(Any::Undefined)) {
                    return Ok(GetPathOutcome::Undefined);
                }
                cur = match next_val {
                    YValue::YMap(m) => Cur::Map(m),
                    YValue::YArray(a) => Cur::Arr(a),
                    other => Cur::Plain(from_yval(txn, other, None, ctx)?),
                };
                i += 1;
            }
            Cur::Plain(val) => {
                let next_val = match val {
                    JsonValue::Array(mut arr) => {
                        let idx = match seg {
                            PathSeg::Index(idx) => *idx,
                            PathSeg::Key(s) => match s.parse::<usize>() {
                                Ok(u) => u,
                                Err(_) => return Ok(GetPathOutcome::Undefined),
                            },
                        };
                        if idx < arr.len() {
                            arr.swap_remove(idx)
                        } else {
                            return Ok(GetPathOutcome::Undefined);
                        }
                    }
                    JsonValue::Object(mut obj) => match obj.remove(&seg.as_str()) {
                        Some(v) => v,
                        None => return Ok(GetPathOutcome::Undefined),
                    },
                    _ => return Ok(GetPathOutcome::Undefined),
                };
                cur = Cur::Plain(next_val);
                i += 1;
            }
        }
    }

    match cur {
        Cur::Map(map) => {
            if !path.is_empty() {
                let last = path[path.len() - 1].as_str();
                if map
                    .get(txn, "featuresById")
                    .is_some_and(|v| matches!(v, YValue::YMap(_)))
                {
                    let val = from_yval(txn, YValue::YMap(map), Some(&last), ctx)?;
                    return Ok(GetPathOutcome::Value(val));
                }
                if last == "codepoints" {
                    let val = crate::ydoc_read::membership_map_to_array(txn, &map, true);
                    return Ok(GetPathOutcome::Value(val));
                }
                if MEMBERSHIP_DICT_KEYS.contains(&last.as_str()) {
                    let val = from_yval(txn, YValue::YMap(map), Some(&last), ctx)?;
                    return Ok(GetPathOutcome::Value(val));
                }
                if path.len() >= 2 {
                    let parent_key = path[path.len() - 2].as_str();
                    if MEMBERSHIP_DICT_KEYS.contains(&parent_key.as_str())
                        && matches!(path[path.len() - 1], PathSeg::Key(_))
                    {
                        let val =
                            crate::ydoc_read::membership_map_to_array(txn, &map, false);
                        return Ok(GetPathOutcome::Value(val));
                    }
                }
            }
            Ok(GetPathOutcome::YMap(map))
        }
        Cur::Arr(arr) => Ok(GetPathOutcome::YArray(arr)),
        Cur::Plain(val) => Ok(GetPathOutcome::Value(val)),
    }
}

/// Canonical `stabilizeIndexedMapPath`: replace numeric indices after
/// `anchors`/`guides`/`features` with their stable ids from `*Order`/`*ById`.
pub fn stabilize_indexed_map_path<T: ReadTxn>(
    txn: &T,
    root: &yrs::MapRef,
    path: &[JsonValue],
) -> Vec<JsonValue> {
    let mut next = path.to_vec();
    let mut cur_map = Some(root.clone());
    let mut i = 0usize;
    while i < next.len() {
        let Some(map) = cur_map.clone() else {
            break;
        };
        let seg_str = match &next[i] {
            JsonValue::String(s) => s.clone(),
            JsonValue::Number(n) => n.to_string(),
            other => other.to_string(),
        };
        if let Some((by_id_key, order_key)) = indexed_pair_keys(&seg_str) {
            if let Some(idx) = next.get(i + 1).and_then(JsonValue::as_u64) {
                if let (Some(YValue::YArray(order)), Some(YValue::YMap(by_id))) =
                    (map.get(txn, order_key), map.get(txn, by_id_key))
                {
                    if let Ok((ids, _, _)) =
                        read_keyed_pair_ids(txn, &by_id, &order, &seg_str)
                    {
                        if let Some(id) = ids.get(idx as usize) {
                            next[i + 1] = JsonValue::String(id.clone());
                            cur_map = match by_id.get(txn, id) {
                                Some(YValue::YMap(m)) => Some(m),
                                _ => None,
                            };
                            i += 2;
                            continue;
                        }
                    }
                }
            }
        }
        cur_map = match map.get(txn, &seg_str) {
            Some(YValue::YMap(m)) => Some(m),
            _ => None,
        };
        i += 1;
    }
    next
}

/// Write `format_specific` in place on a drawing map (emptied, never deleted).
pub fn write_drawing_format_specific(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    value: Option<&JsonValue>,
) -> Result<bool, String> {
    let existing = drawing_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY);
    let (fs_map, created) = match existing {
        Some(YValue::YMap(m)) => (m, false),
        None => (
            drawing_map.insert(txn, DRAWING_FORMAT_SPECIFIC_KEY, MapPrelim::<Any>::new()),
            true,
        ),
        Some(_) => {
            return Err(
                "MISSING_DRAWING:Drawing format_specific is not stored as a map.".to_string(),
            );
        }
    };
    match value {
        None | Some(JsonValue::Null) => {
            let keys: Vec<String> = fs_map.keys(txn).map(str::to_string).collect();
            for k in keys {
                fs_map.remove(txn, &k);
            }
        }
        Some(JsonValue::Object(obj)) => {
            if obj.contains_key(crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY) {
                let mut filtered = obj.clone();
                filtered.remove(crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY);
                replace_ymap_contents(txn, &fs_map, &filtered)?;
            } else {
                replace_ymap_contents(txn, &fs_map, obj)?;
            }
        }
        Some(_) => {
            return Err(
                "TYPE:Drawing format_specific must be an object or null.".to_string(),
            );
        }
    }
    Ok(created)
}

/// CW-201: Owned variant of `write_drawing_format_specific` that consumes
/// `serde_json::Map` by value (`into_iter()`) so entries drop as written.
pub fn write_drawing_format_specific_owned(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    value: Option<JsonValue>,
) -> Result<bool, String> {
    let existing = drawing_map.get(txn, DRAWING_FORMAT_SPECIFIC_KEY);
    let (fs_map, created) = match existing {
        Some(YValue::YMap(m)) => (m, false),
        None => (
            drawing_map.insert(txn, DRAWING_FORMAT_SPECIFIC_KEY, MapPrelim::<Any>::new()),
            true,
        ),
        Some(_) => {
            return Err(
                "MISSING_DRAWING:Drawing format_specific is not stored as a map.".to_string(),
            );
        }
    };
    match value {
        None | Some(JsonValue::Null) => {
            let keys: Vec<String> = fs_map.keys(txn).map(str::to_string).collect();
            for k in keys {
                fs_map.remove(txn, &k);
            }
        }
        Some(JsonValue::Object(mut obj)) => {
            obj.remove(crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY);
            let existing_keys: Vec<String> = fs_map.keys(txn).map(str::to_string).collect();
            for key in existing_keys {
                if !obj.contains_key(&key) && !YMAP_INFRASTRUCTURE_KEYS.contains(&key.as_str()) {
                    fs_map.remove(txn, &key);
                }
            }
            for (key, val) in obj.into_iter() {
                merge_ymap_value_entry(txn, &fs_map, &key, &val)?;
                // `key` and `val` drop immediately here as each entry is written.
            }
        }
        Some(_) => {
            return Err(
                "TYPE:Drawing format_specific must be an object or null.".to_string(),
            );
        }
    }
    Ok(created)
}

/// Tidy stale/duplicate ids out of an indexed pair's `*Order` Y.Array.
fn tidy_indexed_order(
    txn: &mut yrs::TransactionMut,
    by_id: &yrs::MapRef,
    order: &yrs::ArrayRef,
) {
    let mut seen: HashSet<String> = HashSet::new();
    let mut drop: Vec<u32> = Vec::new();
    for (idx, val) in order.iter(txn).enumerate() {
        if let YValue::Any(Any::String(id)) = val {
            let id_str = id.to_string();
            if !by_id.contains_key(txn, &id_str) || !seen.insert(id_str) {
                drop.push(idx as u32);
            }
        }
    }
    for idx in drop.into_iter().rev() {
        order.remove(txn, idx);
    }
}

/// Canonical `applyIndexedMapArray` for `anchors`, `guides`, and `features`.
pub fn apply_indexed_map_array(
    txn: &mut yrs::TransactionMut,
    owner: &yrs::MapRef,
    array_key: &str,
    items: &[JsonValue],
) -> Result<Vec<String>, String> {
    let Some((by_id_key, order_key)) = indexed_pair_keys(array_key) else {
        return Ok(Vec::new());
    };
    let mut late_maps = Vec::new();
    let (by_id, order) = match (owner.get(txn, by_id_key), owner.get(txn, order_key)) {
        (Some(YValue::YMap(m)), Some(YValue::YArray(a))) => (m, a),
        (Some(YValue::YMap(_)), None) => {
            return Err(format!(
                "MISSING_DRAWING:{by_id_key} is stored, but {order_key} is missing."
            ));
        }
        (None, Some(YValue::YArray(_))) => {
            return Err(format!(
                "MISSING_DRAWING:{order_key} is stored, but {by_id_key} is missing."
            ));
        }
        (None, None) => {
            if array_key != "features" {
                late_maps.push(by_id_key.to_string());
            }
            let m = owner.insert(txn, by_id_key, MapPrelim::<Any>::new());
            let a = owner.insert(txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
            (m, a)
        }
        (Some(YValue::YMap(_)), Some(_)) => {
            return Err(format!(
                "MISSING_DRAWING:{order_key} is not stored as a Y.Array."
            ));
        }
        (Some(_), _) => {
            return Err(format!(
                "MISSING_DRAWING:{by_id_key} is not stored as a Y.Map."
            ));
        }
        (None, Some(_)) => {
            return Err(format!(
                "MISSING_DRAWING:{order_key} is not stored as a Y.Array."
            ));
        }
    };
    if owner.contains_key(txn, array_key) {
        owner.remove(txn, array_key);
    }
    // Validate pair integrity before tidying so unlisted entries still throw.
    let _ = read_keyed_pair_ids(txn, &by_id, &order, array_key).map_err(|e| e.prefixed())?;
    tidy_indexed_order(txn, &by_id, &order);

    let current_order: Vec<JsonValue> = order
        .iter(txn)
        .map(|v| yval_to_json(txn, v))
        .collect();
    let mut existing_feature_ids_by_tag: HashMap<String, Vec<String>> = HashMap::new();
    if array_key == "features" {
        let mut visited: HashSet<String> = HashSet::new();
        let mut add_feat = |id: &str| {
            if !visited.insert(id.to_string()) {
                return;
            }
            if let Some(YValue::YMap(entry)) = by_id.get(txn, id) {
                if let Some(YValue::Any(Any::String(tag))) = entry.get(txn, "tag") {
                    existing_feature_ids_by_tag
                        .entry(tag.to_string())
                        .or_default()
                        .push(id.to_string());
                }
            }
        };
        for v in &current_order {
            if let Some(id) = v.as_str() {
                add_feat(id);
            }
        }
        let all_keys: Vec<String> = by_id.keys(txn).map(str::to_string).collect();
        for k in &all_keys {
            add_feat(k);
        }
    }

    let mut next_ids: Vec<JsonValue> = Vec::with_capacity(items.len());
    let mut seen_ids: HashSet<String> = HashSet::with_capacity(items.len());

    for item in items {
        if let Some(obj) = item.as_object() {
            if obj.contains_key("Path") || obj.contains_key("Component") {
                return Err(
                    "TYPE:Wrapped shapes are not allowed before writing to Y.Doc.".to_string(),
                );
            }
        }
        let normalized_feature_owned: Option<JsonValue> = if array_key == "features" {
            let (tag, code, explicit_id) = if let Some(arr) = item.as_array() {
                (arr.first().cloned(), arr.get(1).cloned(), None)
            } else if let Some(obj) = item.as_object() {
                (
                    obj.get("tag").cloned(),
                    obj.get("code").cloned(),
                    obj.get("id")
                        .and_then(JsonValue::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                )
            } else {
                (None, None, None)
            };
            if tag.is_none() || matches!(tag, Some(JsonValue::Null)) {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no tag".to_string(),
                );
            }
            if code.is_none() || matches!(code, Some(JsonValue::Null)) {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no code".to_string(),
                );
            }
            let id = explicit_id
                .or_else(|| {
                    tag.as_ref()
                        .and_then(JsonValue::as_str)
                        .and_then(|t| existing_feature_ids_by_tag.get(t))
                        .and_then(|list| list.iter().find(|cand| !seen_ids.contains(*cand)))
                        .cloned()
                })
                .unwrap_or_else(generate_stable_id);
            let mut m = JsonMap::new();
            m.insert("id".into(), JsonValue::String(id));
            m.insert("tag".into(), tag.unwrap());
            m.insert("code".into(), code.unwrap());
            Some(JsonValue::Object(m))
        } else {
            None
        };
        let item = normalized_feature_owned.as_ref().unwrap_or(item);
        let mut owned = item.clone();
        let id = owned
            .get("id")
            .and_then(JsonValue::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(generate_stable_id);
        if !seen_ids.insert(id.clone()) {
            return Err(format!(
                "RESTING_WRITE:{array_key} entry “{id}” appears twice in the written list"
            ));
        }
        if let Some(obj) = owned.as_object_mut() {
            obj.insert("id".into(), JsonValue::String(id.clone()));
        }
        next_ids.push(JsonValue::String(id.clone()));

        match by_id.get(txn, &id) {
            None => {
                crate::ydoc::insert_json_as_ytype(txn, &by_id, &id, &owned);
            }
            Some(YValue::YMap(existing_map)) => {
                if let Some(obj) = owned.as_object() {
                    replace_ymap_contents(txn, &existing_map, obj)?;
                } else {
                    return Err(format!(
                        "RESTING_WRITE:{array_key} entry “{id}” is not a map in the document or in the written list"
                    ));
                }
            }
            Some(_) => {
                return Err(format!(
                    "RESTING_WRITE:{array_key} entry “{id}” is not a map in the document or in the written list"
                ));
            }
        }
    }

    let stale: Vec<String> = by_id
        .keys(txn)
        .filter(|k| !seen_ids.contains(*k))
        .map(str::to_string)
        .collect();
    for k in stale {
        by_id.remove(txn, &k);
    }

    if current_order != next_ids {
        let mut cursor = 0u32;
        for edit in array_edits(&current_order, &next_ids) {
            match edit {
                ArrayEdit::Keep => cursor += 1,
                ArrayEdit::Delete => order.remove(txn, cursor),
                ArrayEdit::Insert(idx) => {
                    if let Some(id) = next_ids[idx].as_str() {
                        order.insert(txn, cursor, Any::String(id.into()));
                    }
                    cursor += 1;
                }
            }
        }
    }

    Ok(late_maps)
}

/// CW-184: Canonicalize component transforms and write a drawing's `shapes` array
/// into normalized `Y.Map` geometry.
fn write_canonical_drawing_shapes(
    txn: &mut yrs::TransactionMut,
    target: &yrs::MapRef,
    layer_id: &str,
    shapes_value: &JsonValue,
    client_id: u64,
) -> Result<(), String> {
    let canonical =
        with_canonical_component_transforms(&serde_json::json!({ "shapes": shapes_value }));
    let shapes = canonical
        .get("shapes")
        .and_then(JsonValue::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    write_drawing_geometry(txn, target, layer_id, shapes, client_id)
}

/// CW-184: Merge a generic JSON value into `target[key]` in place (shared by
/// `replace_ymap_contents` and `merge_drawing_delta_into_ymap`).
fn merge_ymap_value_entry(
    txn: &mut yrs::TransactionMut,
    target: &yrs::MapRef,
    key: &str,
    value: &JsonValue,
) -> Result<(), String> {
    match target.get(txn, key) {
        Some(YValue::YMap(existing_map)) if value.is_object() => {
            replace_ymap_contents(txn, &existing_map, value.as_object().unwrap())?;
        }
        Some(YValue::YArray(existing_arr)) if value.is_array() => {
            let next_arr = value.as_array().unwrap();
            if ATOMIC_TUPLE_ARRAY_KEYS.contains(&key) {
                let current = yval_to_json(txn, YValue::YArray(existing_arr));
                if !json_values_equal(&current, value) {
                    let new_arr: yrs::ArrayRef =
                        target.insert(txn, key, ArrayPrelim::from(Vec::<Any>::new()));
                    fill_json_array(txn, &new_arr, next_arr)?;
                }
            } else {
                diff_json_array_entry(txn, key, &existing_arr, next_arr)?;
            }
        }
        Some(existing_val) => {
            let current_json = yval_to_json(txn, existing_val);
            if !json_values_equal(&current_json, value) {
                replace_json_map_entry(txn, target, key, value)?;
            }
        }
        None => {
            set_json_map_entry(txn, target, key, value)?;
        }
    }
    Ok(())
}

/// Canonical `replaceYMapContents`: merge `next_record` into `target` in place,
/// preserving `YMAP_INFRASTRUCTURE_KEYS` and drawing identity/format_specific invariants.
pub fn replace_ymap_contents(
    txn: &mut yrs::TransactionMut,
    target: &yrs::MapRef,
    next_record: &JsonMap<String, JsonValue>,
) -> Result<(), String> {
    let target_is_drawing = is_drawing_ymap(txn, target);
    let existing_keys: Vec<String> = target.keys(txn).map(str::to_string).collect();
    for key in existing_keys {
        if !next_record.contains_key(&key)
            && !YMAP_INFRASTRUCTURE_KEYS.contains(&key.as_str())
            && !(target_is_drawing && RESTING_DRAWING_IDENTITY_KEYS.contains(&key.as_str()))
        {
            if target_is_drawing && key == DRAWING_FORMAT_SPECIFIC_KEY {
                write_drawing_format_specific(txn, target, None)?;
                continue;
            }
            if target_is_drawing && key == DRAWING_OFFSET_KEY {
                let already_zero = matches!(
                    target.get(txn, DRAWING_OFFSET_KEY),
                    Some(YValue::Any(Any::Number(n))) if n == 0.0 && n.is_sign_positive()
                );
                if !already_zero {
                    target.insert(txn, DRAWING_OFFSET_KEY, Any::Number(0.0));
                }
                continue;
            }
            target.remove(txn, &key);
        }
    }

    for (key, value) in next_record {
        if target_is_drawing && key == DRAWING_FORMAT_SPECIFIC_KEY {
            write_drawing_format_specific(txn, target, Some(value))?;
            continue;
        }
        if target_is_drawing && key == DRAWING_OFFSET_KEY {
            let canon = if value.is_null() {
                0.0
            } else {
                let Some(num) = value.as_f64().filter(|n| n.is_finite()) else {
                    return Err("RESTING_WRITE:drawing offset is not a finite number".to_string());
                };
                if num == 0.0 { 0.0 } else { num }
            };
            let already_set = matches!(
                target.get(txn, DRAWING_OFFSET_KEY),
                Some(YValue::Any(Any::Number(n)))
                    if n == canon && (canon != 0.0 || n.is_sign_positive())
            );
            if !already_set {
                target.insert(txn, DRAWING_OFFSET_KEY, Any::Number(canon));
            }
            continue;
        }
        if (key == "features"
            || ((key == "anchors" || key == "guides")
                && (target_is_drawing
                    || indexed_pair_keys(key)
                        .and_then(|(b, _)| target.get(txn, b))
                        .is_some_and(|v| matches!(v, YValue::YMap(_))))))
            && value.is_array()
        {
            apply_indexed_map_array(txn, target, key, value.as_array().unwrap())?;
            continue;
        }
        if MEMBERSHIP_ARRAY_KEYS.contains(&key.as_str()) && value.is_array() {
            let items: Vec<String> = value
                .as_array()
                .unwrap()
                .iter()
                .map(|v| match v {
                    JsonValue::String(s) => s.clone(),
                    JsonValue::Number(n) => n.to_string(),
                    other => other.to_string(),
                })
                .collect();
            write_membership_map(txn, target, key, &items);
            continue;
        }
        if MEMBERSHIP_DICT_KEYS.contains(&key.as_str()) && value.is_object() {
            write_kern_groups_map(txn, target, key, value.as_object().unwrap());
            continue;
        }
        if key == "shapes" && value.is_array() {
            let layer_id = target
                .get(txn, "id")
                .and_then(|v| match v {
                    YValue::Any(Any::String(s)) => Some(s.to_string()),
                    _ => None,
                })
                .unwrap_or_default();
            let client_id = txn.doc().client_id();
            write_canonical_drawing_shapes(txn, target, &layer_id, value, client_id)?;
            continue;
        }
        if key == "nodes" && !value.is_array() {
            return Err("TYPE:Y.Doc path nodes must be arrays.".to_string());
        }

        merge_ymap_value_entry(txn, target, key, value)?;
    }

    if target_is_drawing && !next_record.contains_key(DRAWING_OFFSET_KEY) {
        let already_zero = matches!(
            target.get(txn, DRAWING_OFFSET_KEY),
            Some(YValue::Any(Any::Number(n))) if n == 0.0 && n.is_sign_positive()
        );
        if !already_zero {
            target.insert(txn, DRAWING_OFFSET_KEY, Any::Number(0.0));
        }
    }
    Ok(())
}

/// Canonical `mergeDrawingDeltaIntoYMap`.
pub fn merge_drawing_delta_into_ymap(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    delta: &JsonMap<String, JsonValue>,
) -> Result<Vec<String>, String> {
    merge_drawing_delta_into_ymap_with_glyph(txn, None, drawing_map, delta)
}

/// Canonical `mergeDrawingDeltaIntoYMap` with an explicit parent `glyph_map`
/// (falls back to `txn.get_map("glyph")` for glyph-shard docs) so writing
/// `offset` lazily upgrades legacy v1 glyph shards to `formatVersion = 2`.
pub fn merge_drawing_delta_into_ymap_with_glyph(
    txn: &mut yrs::TransactionMut,
    parent_glyph_map: Option<&yrs::MapRef>,
    drawing_map: &yrs::MapRef,
    delta: &JsonMap<String, JsonValue>,
) -> Result<Vec<String>, String> {
    let mut late_maps = Vec::new();
    for runtime_key in RESTING_DRAWING_RUNTIME_KEYS {
        if drawing_map.contains_key(txn, runtime_key) {
            drawing_map.remove(txn, runtime_key);
        }
    }
    let layer_id = drawing_map
        .get(txn, "id")
        .and_then(|v| match v {
            YValue::Any(Any::String(s)) => Some(s.to_string()),
            _ => None,
        })
        .unwrap_or_default();
    let client_id = txn.doc().client_id();

    for (key, value) in delta {
        if key == DRAWING_OFFSET_KEY {
            if let Some(gm) = parent_glyph_map {
                ensure_glyph_offset_format_v2(txn, gm);
            } else if let Some(gm) = txn.get_map("glyph") {
                ensure_glyph_offset_format_v2(txn, &gm);
            }
            if value.is_null() {
                drawing_map.insert(txn, DRAWING_OFFSET_KEY, Any::Number(0.0));
            } else {
                let Some(num) = value.as_f64().filter(|n| n.is_finite()) else {
                    return Err(
                        "RESTING_WRITE:drawing offset is not a finite number".to_string(),
                    );
                };
                let canon = if num == 0.0 { 0.0 } else { num };
                drawing_map.insert(txn, DRAWING_OFFSET_KEY, Any::Number(canon));
            }
            continue;
        }
        if value.is_null() {
            if RESTING_DRAWING_IDENTITY_KEYS.contains(&key.as_str())
                || YMAP_INFRASTRUCTURE_KEYS.contains(&key.as_str())
            {
                continue;
            }
            if key == "shapes" {
                write_drawing_geometry(txn, drawing_map, &layer_id, &[], client_id)?;
                continue;
            }
            if key == "anchors" || key == "guides" {
                late_maps.extend(apply_indexed_map_array(txn, drawing_map, key, &[])?);
                continue;
            }
            if key == DRAWING_FORMAT_SPECIFIC_KEY {
                if write_drawing_format_specific(txn, drawing_map, None)? {
                    late_maps.push(DRAWING_FORMAT_SPECIFIC_KEY.to_string());
                }
                continue;
            }
            drawing_map.remove(txn, key);
        } else if key == DRAWING_FORMAT_SPECIFIC_KEY {
            if write_drawing_format_specific(txn, drawing_map, Some(value))? {
                late_maps.push(DRAWING_FORMAT_SPECIFIC_KEY.to_string());
            }
        } else if key == "shapes" && value.is_array() {
            write_canonical_drawing_shapes(txn, drawing_map, &layer_id, value, client_id)?;
        } else if (key == "anchors" || key == "guides") && value.is_array() {
            late_maps.extend(apply_indexed_map_array(
                txn,
                drawing_map,
                key,
                value.as_array().unwrap(),
            )?);
        } else {
            merge_ymap_value_entry(txn, drawing_map, key, value)?;
        }
    }
    Ok(late_maps)
}

// ── Track 1 Wave B: Canonical setYPath & deleteYPath ─────────────────────────

fn is_normalized_geometry(txn: &impl ReadTxn, map: &yrs::MapRef) -> bool {
    map.contains_key(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY)
        || map.contains_key(txn, DRAWING_NODE_POSITIONS_KEY)
        || map.contains_key(txn, DRAWING_SHAPE_DATA_KEY)
}

fn is_normalized_shape_data_path(rest: &[PathSeg]) -> bool {
    if rest.len() < 3 || rest[0].as_str() != "shapes" {
        return false;
    }
    if !matches!(rest[1], PathSeg::Index(_)) {
        return false;
    }
    !matches!(rest[2].as_str().as_str(), "nodes" | "closed" | "id")
}

fn locate_drawing_map<T: ReadTxn>(
    txn: &T,
    root: &yrs::MapRef,
    path: &[PathSeg],
    strict_missing: bool,
) -> Result<Option<(yrs::MapRef, String, usize)>, String> {
    let layers_index = if path.len() >= 4
        && path[0].as_str() == "glyphs"
        && path[2].as_str() == "layers"
    {
        2usize
    } else if path.len() >= 2 && path[0].as_str() == "layers" {
        0usize
    } else {
        return Ok(None);
    };

    let glyph_map = if layers_index == 2 {
        let Some(YValue::YMap(glyphs_map)) = root.get(txn, "glyphs") else {
            return if strict_missing {
                Err(format!(
                    "MISSING_DRAWING:Cannot write {}: glyph “{}” is missing.",
                    path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                    path[1].as_str()
                ))
            } else {
                Ok(None)
            };
        };
        match glyphs_map.get(txn, &path[1].as_str()) {
            Some(YValue::YMap(g)) => g,
            _ => {
                return if strict_missing {
                    Err(format!(
                        "MISSING_DRAWING:Cannot write {}: glyph “{}” is missing.",
                        path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                        path[1].as_str()
                    ))
                } else {
                    Ok(None)
                };
            }
        }
    } else {
        root.clone()
    };

    let Some(YValue::YMap(layers_map)) = glyph_map.get(txn, "layers") else {
        return if strict_missing {
            Err(format!(
                "MISSING_DRAWING:Cannot write {}: drawing “{}” is missing.",
                path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                path[layers_index + 1].as_str()
            ))
        } else {
            Ok(None)
        };
    };

    let drawing_id = path[layers_index + 1].as_str();
    let rest_start = layers_index + 2;
    match layers_map.get(txn, &drawing_id) {
        Some(YValue::YMap(drawing_map)) => Ok(Some((drawing_map, drawing_id, rest_start))),
        other => {
            if strict_missing && (other.is_some() || rest_start < path.len()) {
                Err(format!(
                    "MISSING_DRAWING:Cannot write {}: drawing “{}” is missing.",
                    path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                    drawing_id
                ))
            } else {
                Ok(None)
            }
        }
    }
}

fn set_deep_json(root: &mut JsonValue, path: &[PathSeg], value: JsonValue) {
    if path.is_empty() {
        return;
    }
    let mut cur = root;
    for i in 0..path.len() - 1 {
        let next_is_index = matches!(path[i + 1], PathSeg::Index(_));
        match &path[i] {
            PathSeg::Index(idx) => {
                if !cur.is_array() {
                    *cur = JsonValue::Array(Vec::new());
                }
                let arr = cur.as_array_mut().unwrap();
                while arr.len() <= *idx {
                    arr.push(JsonValue::Null);
                }
                if !arr[*idx].is_object() && !arr[*idx].is_array() {
                    arr[*idx] = if next_is_index {
                        JsonValue::Array(Vec::new())
                    } else {
                        JsonValue::Object(JsonMap::new())
                    };
                }
                cur = &mut arr[*idx];
            }
            PathSeg::Key(k) => {
                if !cur.is_object() {
                    *cur = JsonValue::Object(JsonMap::new());
                }
                let obj = cur.as_object_mut().unwrap();
                let needs_init = match obj.get(k) {
                    None => true,
                    Some(v) if next_is_index => !v.is_array(),
                    Some(v) => !v.is_object() && !v.is_array(),
                };
                if needs_init {
                    obj.insert(
                        k.clone(),
                        if next_is_index {
                            JsonValue::Array(Vec::new())
                        } else {
                            JsonValue::Object(JsonMap::new())
                        },
                    );
                }
                cur = obj.get_mut(k).unwrap();
            }
        }
    }
    match &path[path.len() - 1] {
        PathSeg::Index(idx) => {
            if let Some(arr) = cur.as_array_mut() {
                while arr.len() <= *idx {
                    arr.push(JsonValue::Null);
                }
                arr[*idx] = value;
            }
        }
        PathSeg::Key(k) => {
            if let Some(obj) = cur.as_object_mut() {
                obj.insert(k.clone(), value);
            }
        }
    }
}

fn delete_deep_json(root: &mut JsonValue, path: &[PathSeg]) -> bool {
    if path.is_empty() {
        return false;
    }
    let mut cur = root;
    for seg in &path[..path.len() - 1] {
        cur = match (cur, seg) {
            (JsonValue::Array(arr), PathSeg::Index(idx)) => match arr.get_mut(*idx) {
                Some(v) => v,
                None => return false,
            },
            (JsonValue::Object(obj), seg) => match obj.get_mut(&seg.as_str()) {
                Some(v) => v,
                None => return false,
            },
            _ => return false,
        };
    }
    match (cur, &path[path.len() - 1]) {
        (JsonValue::Array(arr), PathSeg::Index(idx)) if *idx < arr.len() => {
            arr.remove(*idx);
            true
        }
        (JsonValue::Object(obj), seg) => obj.remove(&seg.as_str()).is_some(),
        _ => false,
    }
}

fn mutate_normalized_shape_data(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    rest: &[PathSeg],
    mutate: impl FnOnce(&mut JsonValue, &[PathSeg]) -> bool,
    throw_on_oob: bool,
) -> Result<bool, String> {
    let raw_topo = match drawing_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
        Some(YValue::Any(Any::String(s))) => s.to_string(),
        _ => {
            return Err("INTEGRITY:geometryTopology must be a JSON string.".to_string());
        }
    };
    let topo = crate::drawing_geometry::decode_geometry_topology(&raw_topo)
        .map_err(|e| format!("TYPE:{e}"))?;
    let PathSeg::Index(shape_idx) = rest[1] else {
        return Ok(false);
    };
    let Some(topo_shape) = topo.shapes.get(shape_idx) else {
        if throw_on_oob {
            return Err(format!(
                "MISSING_DRAWING:Cannot write shapes.{}: the drawing has no shape {shape_idx}.",
                rest[1..].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
            ));
        }
        return Ok(false);
    };
    let (shape_id, is_component) = match topo_shape {
        crate::drawing_geometry::TopologyShape::Path { id, .. } => (id.as_str(), false),
        crate::drawing_geometry::TopologyShape::Component { id, .. } => (id.as_str(), true),
    };
    let Some(YValue::YMap(shape_data_map)) = drawing_map.get(txn, DRAWING_SHAPE_DATA_KEY) else {
        return Err(
            "INTEGRITY:The drawing’s geometry has no shapeDataById map.".to_string(),
        );
    };
    let Some(current_entry) = shape_data_map.get(txn, shape_id) else {
        let kind_label = if is_component { "component" } else { "path" };
        return Err(format!(
            "INTEGRITY:Missing data for {kind_label} {shape_id}."
        ));
    };
    let YValue::YMap(current_map) = current_entry else {
        return Err(format!(
            "INTEGRITY:The data of shape {shape_id} is not a map."
        ));
    };
    let mut next_data = yval_to_json(txn, YValue::YMap(current_map.clone()));
    if !next_data.is_object() {
        return Err(format!(
            "INTEGRITY:The data of shape {shape_id} is not a map."
        ));
    }
    if mutate(&mut next_data, &rest[2..]) {
        if is_component {
            let valid_ref = next_data
                .get("reference")
                .and_then(JsonValue::as_str)
                .is_some_and(|s| !s.is_empty());
            if !valid_ref {
                return Err(
                    "TYPE:Shape must be a path with nodes or a component with reference."
                        .to_string(),
                );
            }
            if let Some(obj) = next_data.as_object_mut() {
                obj.remove("tcenter");
                let t = crate::ydoc_write::canonical_component_transform(obj.get("transform"));
                obj.insert("transform".into(), t);
            }
        }
        if let Some(obj) = next_data.as_object_mut() {
            obj.remove("id");
            replace_ymap_contents(txn, &current_map, obj)?;
        }
    }
    Ok(true)
}

fn delete_normalized_shape_path(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    layer_id: &str,
    rest: &[PathSeg],
) -> Result<bool, String> {
    if rest.is_empty() || rest[0].as_str() != "shapes" || !is_normalized_geometry(txn, drawing_map)
    {
        return Ok(false);
    }
    let client_id = txn.doc().client_id();
    if rest.len() == 1 {
        write_drawing_geometry(txn, drawing_map, layer_id, &[], client_id)?;
        return Ok(true);
    }
    if is_normalized_shape_data_path(rest) {
        return mutate_normalized_shape_data(
            txn,
            drawing_map,
            rest,
            |next_data, sub| delete_deep_json(next_data, sub),
            false,
        );
    }
    let Some(mut shapes) = read_drawing_geometry(txn, drawing_map)
        .map_err(|e| {
            if e.is_integrity() {
                format!("INTEGRITY:{}", e.message())
            } else {
                format!("TYPE:{}", e.message())
            }
        })?
    else {
        return Ok(false);
    };
    let PathSeg::Index(shape_idx) = rest[1] else {
        return Ok(false);
    };
    if shape_idx >= shapes.len() {
        return Ok(false);
    }
    if rest.len() == 2 {
        shapes.remove(shape_idx);
        write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
        return Ok(true);
    }
    if rest.len() == 4 && rest[2].as_str() == "nodes" {
        let PathSeg::Index(node_idx) = rest[3] else {
            return Ok(false);
        };
        if let Some(nodes) = shapes[shape_idx]
            .get_mut("nodes")
            .and_then(JsonValue::as_array_mut)
        {
            if node_idx < nodes.len() {
                nodes.remove(node_idx);
                write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
                return Ok(true);
            }
        }
        return Ok(false);
    }
    if rest.len() >= 3 {
        if delete_deep_json(&mut shapes[shape_idx], &rest[2..]) {
            write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
        }
        return Ok(true);
    }
    Ok(false)
}

enum RawYContainer {
    Map(yrs::MapRef),
    Arr(yrs::ArrayRef),
}

fn resolve_raw_y_parent(
    txn: &mut yrs::TransactionMut,
    root: &yrs::MapRef,
    parent_path: &[PathSeg],
) -> Result<Option<RawYContainer>, String> {
    let mut cur = RawYContainer::Map(root.clone());
    let mut i = 0usize;
    while i < parent_path.len() {
        let seg = &parent_path[i];
        match cur {
            RawYContainer::Map(map) => {
                let seg_str = seg.as_str();
                if let (PathSeg::Key(key), Some((by_id_key, order_key))) =
                    (seg, indexed_pair_keys(&seg_str))
                {
                    if let Some(YValue::YMap(by_id)) = map.get(txn, by_id_key) {
                        let Some(next_seg) = parent_path.get(i + 1) else {
                            return Ok(None);
                        };
                        let id = match next_seg {
                            PathSeg::Index(idx) => {
                                let Some(YValue::YArray(order)) = map.get(txn, order_key) else {
                                    return Ok(None);
                                };
                                let (ids, _, _) = read_keyed_pair_ids(txn, &by_id, &order, key)
                                    .map_err(|e| e.prefixed())?;
                                match ids.get(*idx) {
                                    Some(id) => id.clone(),
                                    None => return Ok(None),
                                }
                            }
                            PathSeg::Key(id) => id.clone(),
                        };
                        cur = match by_id.get(txn, &id) {
                            Some(YValue::YMap(m)) => RawYContainer::Map(m),
                            Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                            _ => return Ok(None),
                        };
                        i += 2;
                        continue;
                    }
                }
                let lookup_key = resolve_feature_tuple_key(txn, &map, seg_str);
                cur = match map.get(txn, &lookup_key) {
                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                    _ => return Ok(None),
                };
                i += 1;
            }
            RawYContainer::Arr(arr) => {
                let PathSeg::Index(idx) = seg else {
                    return Ok(None);
                };
                if *idx >= arr.len(txn) as usize {
                    return Ok(None);
                }
                cur = match arr.get(txn, *idx as u32) {
                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                    _ => return Ok(None),
                };
                i += 1;
            }
        }
    }
    Ok(Some(cur))
}

fn delete_keyed_pair_entry(
    txn: &mut yrs::TransactionMut,
    by_id: &yrs::MapRef,
    order: &yrs::ArrayRef,
    array_key: &str,
    order_key: &str,
    target_seg: &PathSeg,
) -> Result<(), String> {
    tidy_indexed_order(txn, by_id, order);
    let id = match target_seg {
        PathSeg::Index(idx) => {
            if *idx >= order.len(txn) as usize {
                return Ok(());
            }
            match order.get(txn, *idx as u32) {
                Some(YValue::Any(Any::String(s))) => s.to_string(),
                _ => {
                    return Err(format!(
                        "MISSING_DRAWING:The {array_key} are damaged in the document: {order_key} holds a value that is not an id."
                    ));
                }
            }
        }
        PathSeg::Key(id) => id.clone(),
    };
    let len = order.len(txn);
    for idx in (0..len).rev() {
        if let Some(YValue::Any(Any::String(s))) = order.get(txn, idx) {
            if s.as_ref() == id.as_str() {
                order.remove(txn, idx);
            }
        }
    }
    by_id.remove(txn, &id);
    Ok(())
}

/// Canonical `deleteYPath` executed directly on `yrs::Doc`.
pub fn delete_ypath(
    txn: &mut yrs::TransactionMut,
    root: &yrs::MapRef,
    raw_path: &[JsonValue],
) -> Result<(), String> {
    if raw_path.is_empty() {
        return Ok(());
    }
    let path: Vec<PathSeg> = raw_path.iter().map(coerce_numeric_segment).collect();

    if let Some((drawing_map, drawing_id, rest_start)) =
        locate_drawing_map(txn, root, &path, false)?
    {
        let rest = &path[rest_start..];
        if rest.len() == 1 {
            let key = rest[0].as_str();
            if key == DRAWING_OFFSET_KEY {
                return Err("RESTING_WRITE:drawing offset may not be deleted".to_string());
            }
            if RESTING_DRAWING_IDENTITY_KEYS.contains(&key.as_str()) {
                return Err(format!(
                    "RESTING_WRITE:drawing {key} may not be deleted"
                ));
            }
            if key == DRAWING_FORMAT_SPECIFIC_KEY {
                write_drawing_format_specific(txn, &drawing_map, None)?;
                return Ok(());
            }
        }
        if delete_normalized_shape_path(txn, &drawing_map, &drawing_id, rest)? {
            return Ok(());
        }
    }

    if path.len() >= 2 {
        let second_last = path[path.len() - 2].as_str();
        let last_seg = &path[path.len() - 1];
        if let Some((by_id_key, order_key)) = indexed_pair_keys(&second_last) {
            if let Some(RawYContainer::Map(parent)) =
                resolve_raw_y_parent(txn, root, &path[..path.len() - 2])?
            {
                if let (Some(YValue::YMap(by_id)), Some(YValue::YArray(order))) =
                    (parent.get(txn, by_id_key), parent.get(txn, order_key))
                {
                    delete_keyed_pair_entry(
                        txn,
                        &by_id,
                        &order,
                        &second_last,
                        order_key,
                        last_seg,
                    )?;
                    return Ok(());
                }
            }
        }
        for (array_key, (by_id_key, order_key)) in [
            ("anchors", ("anchorsById", "anchorOrder")),
            ("guides", ("guidesById", "guideOrder")),
            ("features", ("featuresById", "featureOrder")),
        ] {
            if second_last == by_id_key || second_last == order_key {
                let Some(RawYContainer::Map(parent)) =
                    resolve_raw_y_parent(txn, root, &path[..path.len() - 2])?
                else {
                    return Ok(());
                };
                let (Some(YValue::YMap(by_id)), Some(YValue::YArray(order))) =
                    (parent.get(txn, by_id_key), parent.get(txn, order_key))
                else {
                    let missing = if matches!(parent.get(txn, by_id_key), Some(YValue::YMap(_))) {
                        format!("{order_key} is missing or not a list")
                    } else {
                        format!("{by_id_key} is missing or not a map")
                    };
                    return Err(format!(
                        "MISSING_DRAWING:The {array_key} are damaged in the document: {missing}."
                    ));
                };
                // CW-228: `by_id_key` paths always identify entries by string ID,
                // never by positional index (even for all-digit IDs like `"0"`).
                let key_seg;
                let target_seg = if second_last == by_id_key {
                    key_seg = PathSeg::Key(last_seg.as_str());
                    &key_seg
                } else {
                    last_seg
                };
                delete_keyed_pair_entry(txn, &by_id, &order, array_key, order_key, target_seg)?;
                return Ok(());
            }
        }
    }

    let Some(parent) = resolve_raw_y_parent(txn, root, &path[..path.len() - 1])? else {
        return Ok(());
    };
    let last_seg = &path[path.len() - 1];
    let last_str = last_seg.as_str();
    match parent {
        RawYContainer::Map(map) => {
            if let Some((by_id_key, order_key)) = indexed_pair_keys(&last_str) {
                if last_str == "features" {
                    map.remove(txn, by_id_key);
                    map.remove(txn, order_key);
                    map.remove(txn, "features");
                    return Ok(());
                }
                if is_drawing_ymap(txn, &map)
                    || map.get(txn, by_id_key).is_some_and(|v| matches!(v, YValue::YMap(_)))
                {
                    apply_indexed_map_array(txn, &map, &last_str, &[])?;
                    return Ok(());
                }
            }
            if let PathSeg::Index(idx) = last_seg {
                let is_cp = path.len() >= 2 && path[path.len() - 2].as_str() == "codepoints";
                let is_dict_member = path.len() >= 3
                    && MEMBERSHIP_DICT_KEYS.contains(&path[path.len() - 3].as_str().as_str());
                if is_cp || is_dict_member {
                    let arr = crate::ydoc_read::membership_map_to_array(txn, &map, is_cp);
                    if let Some(items) = arr.as_array() {
                        if *idx < items.len() {
                            let key = match &items[*idx] {
                                JsonValue::String(s) => s.clone(),
                                JsonValue::Number(n) => n.to_string(),
                                other => other.to_string(),
                            };
                            map.remove(txn, &key);
                        }
                    }
                    return Ok(());
                }
            }
            map.remove(txn, &last_str);
        }
        RawYContainer::Arr(arr) => {
            if let PathSeg::Index(idx) = last_seg {
                if *idx < arr.len(txn) as usize {
                    arr.remove(txn, *idx as u32);
                }
            }
        }
    }
    Ok(())
}

fn check_drawing_identity_leaf_write(
    txn: &impl ReadTxn,
    drawing_map: &yrs::MapRef,
    drawing_id: &str,
    key: &str,
    value: &JsonValue,
) -> Result<bool, String> {
    match key {
        "width" => {
            if !value.as_f64().is_some_and(f64::is_finite) {
                return Err(format!(
                    "RESTING_WRITE:drawing “{drawing_id}” width is not a finite number"
                ));
            }
        }
        "master" => {
            let is_bg = drawing_map.get(txn, "is_background")
                == Some(YValue::Any(Any::Bool(true)));
            crate::ydoc_write::validate_station_link(drawing_id, value, is_bg)
                .map_err(|e| format!("RESTING_WRITE:{e}"))?;
        }
        "id" => {
            if value.as_str() != Some(drawing_id) {
                return Err(format!(
                    "RESTING_WRITE:drawing id “{}” does not match its key “{drawing_id}”",
                    value
                ));
            }
        }
        _ => {}
    }
    if let Some(existing) = drawing_map.get(txn, key) {
        if !matches!(existing, YValue::YMap(_) | YValue::YArray(_)) {
            let cur = yval_to_json(txn, existing);
            if json_values_equal(&cur, value) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn write_normalized_shape_path(
    txn: &mut yrs::TransactionMut,
    drawing_map: &yrs::MapRef,
    layer_id: &str,
    rest: &[PathSeg],
    value: &JsonValue,
    insert: bool,
) -> Result<bool, String> {
    if rest.is_empty() {
        return Ok(false);
    }
    let client_id = txn.doc().client_id();
    if rest[0].as_str() != "shapes" {
        if rest[0].as_str() == DRAWING_NODE_POSITIONS_KEY && rest.len() == 2 {
            let packed = match value {
                JsonValue::String(s) => s.clone(),
                other => other.to_string(),
            };
            crate::drawing_geometry::decode_packed_xy(&packed)
                .map_err(|e| format!("TYPE:{e}"))?;
            let Some(YValue::YMap(pos_map)) = drawing_map.get(txn, DRAWING_NODE_POSITIONS_KEY)
            else {
                return Err(
                    "MISSING_DRAWING:Cannot write a node position: the drawing has no node positions map.".to_string(),
                );
            };
            let node_id = rest[1].as_str();
            let unchanged = matches!(
                pos_map.get(txn, &node_id),
                Some(YValue::Any(Any::String(s))) if s.as_ref() == packed.as_str()
            );
            if !unchanged {
                pos_map.insert(txn, node_id.as_str(), packed);
            }
            return Ok(true);
        }
        return Ok(false);
    }

    if rest.len() == 1 {
        let Some(arr) = value.as_array() else {
            if is_normalized_geometry(txn, drawing_map) {
                return Err("TYPE:Drawing shapes must be an array.".to_string());
            }
            return Ok(false);
        };
        let canonical =
            with_canonical_component_transforms(&serde_json::json!({ "shapes": arr }));
        let shapes = canonical
            .get("shapes")
            .and_then(JsonValue::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        write_drawing_geometry(txn, drawing_map, layer_id, shapes, client_id)?;
        return Ok(true);
    }

    if !is_normalized_geometry(txn, drawing_map) {
        return Err(format!(
            "MISSING_DRAWING:Cannot write shapes.{}: the drawing has no shapes.",
            rest[1..]
                .iter()
                .map(PathSeg::as_str)
                .collect::<Vec<_>>()
                .join(".")
        ));
    }

    // Fast path: single-axis node coordinate write `shapes.<idx>.nodes.<n>.x|y`
    if rest.len() == 5
        && rest[2].as_str() == "nodes"
        && matches!(rest[4].as_str().as_str(), "x" | "y")
    {
        let raw_topo = match drawing_map.get(txn, DRAWING_GEOMETRY_TOPOLOGY_KEY) {
            Some(YValue::Any(Any::String(s))) => s.to_string(),
            _ => return Err("INTEGRITY:geometryTopology must be a JSON string.".to_string()),
        };
        let topo = crate::drawing_geometry::decode_geometry_topology(&raw_topo)
            .map_err(|e| format!("TYPE:{e}"))?;
        let missing_err = |detail: String| -> String {
            let joined = rest[1..]
                .iter()
                .map(PathSeg::as_str)
                .collect::<Vec<_>>()
                .join(".");
            format!("MISSING_DRAWING:Cannot write shapes.{joined}: {detail}")
        };
        let PathSeg::Index(shape_idx) = rest[1] else {
            return Err(missing_err(format!("the drawing has no shape {}.", rest[1].as_str())));
        };
        let Some(topo_shape) = topo.shapes.get(shape_idx) else {
            return Err(missing_err(format!("the drawing has no shape {shape_idx}.")));
        };
        let crate::drawing_geometry::TopologyShape::Path { n, .. } = topo_shape else {
            return Err(missing_err(format!("shape {shape_idx} is not a path.")));
        };
        let PathSeg::Index(node_idx) = rest[3] else {
            return Err(missing_err(format!("the path has no node {}.", rest[3].as_str())));
        };
        let Some(node_id) = n.get(node_idx) else {
            return Err(missing_err(format!("the path has no node {node_idx}.")));
        };
        let Some(YValue::YMap(pos_map)) = drawing_map.get(txn, DRAWING_NODE_POSITIONS_KEY) else {
            return Err(
                "INTEGRITY:The drawing’s geometry has no nodePositionsById map.".to_string(),
            );
        };
        let Some(YValue::Any(Any::String(packed_cur))) = pos_map.get(txn, node_id.as_str()) else {
            return Err(format!("INTEGRITY:Missing position for node {node_id}."));
        };
        let (x, y) = crate::drawing_geometry::decode_packed_xy(&packed_cur)
            .map_err(|e| format!("TYPE:{e}"))?;
        let next_coord = value
            .as_f64()
            .ok_or_else(|| "TYPE:Node coordinates must be finite numbers.".to_string())?;
        let (nx, ny) = if rest[4].as_str() == "x" {
            (next_coord, y)
        } else {
            (x, next_coord)
        };
        let next_packed =
            crate::drawing_geometry::encode_packed_xy(nx, ny).map_err(|e| format!("TYPE:{e}"))?;
        if packed_cur.as_ref() != next_packed.as_str() {
            pos_map.insert(txn, node_id.as_str(), next_packed);
        }
        return Ok(true);
    }

    if is_normalized_shape_data_path(rest) {
        return mutate_normalized_shape_data(
            txn,
            drawing_map,
            rest,
            |next_data, sub| {
                set_deep_json(next_data, sub, value.clone());
                true
            },
            true,
        );
    }

    let Some(mut shapes) = read_drawing_geometry(txn, drawing_map).map_err(|e| {
        if e.is_integrity() {
            format!("INTEGRITY:{}", e.message())
        } else {
            format!("TYPE:{}", e.message())
        }
    })?
    else {
        return Ok(false);
    };

    let missing_err = |detail: String| -> String {
        let joined = rest[1..]
            .iter()
            .map(PathSeg::as_str)
            .collect::<Vec<_>>()
            .join(".");
        format!("MISSING_DRAWING:Cannot write shapes.{joined}: {detail}")
    };
    let PathSeg::Index(shape_idx) = rest[1] else {
        return Err(missing_err(format!("the drawing has no shape {}.", rest[1].as_str())));
    };
    if shape_idx > shapes.len() || (rest.len() > 2 && shape_idx == shapes.len()) {
        return Err(missing_err(format!("the drawing has no shape {shape_idx}.")));
    }
    if rest.len() == 2 {
        if insert || shape_idx == shapes.len() {
            shapes.insert(shape_idx, value.clone());
        } else {
            shapes[shape_idx] = value.clone();
        }
        let canonical =
            with_canonical_component_transforms(&serde_json::json!({ "shapes": shapes }));
        let next_shapes = canonical["shapes"].as_array().unwrap();
        write_drawing_geometry(txn, drawing_map, layer_id, next_shapes, client_id)?;
        return Ok(true);
    }
    if rest[2].as_str() == "nodes" {
        if rest.len() == 3 {
            if let Some(obj) = shapes[shape_idx].as_object_mut() {
                obj.insert("nodes".into(), value.clone());
            }
            write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
            return Ok(true);
        }
        let Some(nodes) = shapes[shape_idx]
            .get_mut("nodes")
            .and_then(JsonValue::as_array_mut)
        else {
            return Err(missing_err(format!("shape {shape_idx} is not a path.")));
        };
        let PathSeg::Index(node_idx) = rest[3] else {
            return Err(missing_err(format!("the path has no node {}.", rest[3].as_str())));
        };
        if node_idx > nodes.len() || (rest.len() > 4 && node_idx == nodes.len()) {
            return Err(missing_err(format!("the path has no node {node_idx}.")));
        }
        if rest.len() == 4 {
            if insert || node_idx == nodes.len() {
                nodes.insert(node_idx, value.clone());
            } else {
                nodes[node_idx] = value.clone();
            }
        } else {
            set_deep_json(&mut nodes[node_idx], &rest[4..], value.clone());
        }
        write_drawing_geometry(txn, drawing_map, layer_id, &shapes, client_id)?;
        return Ok(true);
    }
    set_deep_json(&mut shapes[shape_idx], &rest[2..], value.clone());
    let canonical = with_canonical_component_transforms(&serde_json::json!({ "shapes": shapes }));
    let next_shapes = canonical["shapes"].as_array().unwrap();
    write_drawing_geometry(txn, drawing_map, layer_id, next_shapes, client_id)?;
    Ok(true)
}

fn drawing_indexed_pair_array_key(key: &str) -> Option<&'static str> {
    match key {
        "anchorsById" | "anchorOrder" => Some("anchors"),
        "guidesById" | "guideOrder" => Some("guides"),
        _ => None,
    }
}

fn order_array_key(key: &str) -> Option<&'static str> {
    match key {
        "anchorOrder" => Some("anchors"),
        "guideOrder" => Some("guides"),
        "featureOrder" => Some("features"),
        "glyphOrder" => Some("glyphs"),
        "layerOrder" => Some("layers"),
        _ => None,
    }
}

fn indexed_entry_fields(
    array_key: &str,
    id: &str,
    value: &JsonValue,
    path_str: &str,
) -> Result<JsonMap<String, JsonValue>, String> {
    if array_key == "features" {
        if let Some(arr) = value.as_array() {
            let tag = arr.first().filter(|v| !v.is_null());
            let code = arr.get(1).filter(|v| !v.is_null());
            if tag.is_none() {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no tag".to_string(),
                );
            }
            if code.is_none() {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no code".to_string(),
                );
            }
            let mut m = JsonMap::new();
            m.insert("id".into(), JsonValue::String(id.to_string()));
            m.insert("tag".into(), tag.unwrap().clone());
            m.insert("code".into(), code.unwrap().clone());
            return Ok(m);
        }
        if let Some(obj) = value.as_object() {
            if obj.get("tag").map_or(true, JsonValue::is_null) {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no tag".to_string(),
                );
            }
            if obj.get("code").map_or(true, JsonValue::is_null) {
                return Err(
                    "RESTING_WRITE:a feature written to the document has no code".to_string(),
                );
            }
            let mut m = obj.clone();
            m.insert("id".into(), JsonValue::String(id.to_string()));
            return Ok(m);
        }
        return Err(format!(
            "MISSING_DRAWING:Cannot write {path_str}: feature entry must be a [tag, code] pair or object."
        ));
    }
    let Some(obj) = value.as_object() else {
        return Err(format!(
            "MISSING_DRAWING:Cannot write {path_str}: {array_key} entry must be an object."
        ));
    };
    let mut m = obj.clone();
    m.insert("id".into(), JsonValue::String(id.to_string()));
    Ok(m)
}

fn assert_order_write_only_reorders(
    txn: &impl ReadTxn,
    owner: &yrs::MapRef,
    order_key: &str,
    next_ids: &[String],
) -> Result<(), String> {
    let Some(array_key) = order_array_key(order_key) else {
        return Ok(());
    };
    let Some((by_id_key, _)) = indexed_pair_keys(array_key) else {
        return Ok(());
    };
    let Some(YValue::YMap(by_id)) = owner.get(txn, by_id_key) else {
        return Ok(());
    };
    let mut seen = HashSet::with_capacity(next_ids.len());
    for id in next_ids {
        if !seen.insert(id.as_str()) {
            return Err(format!(
                "MISSING_DRAWING:Cannot write {order_key}: may only reorder the {array_key} (repeats {id})."
            ));
        }
        if !by_id.contains_key(txn, id.as_str()) {
            return Err(format!(
                "MISSING_DRAWING:Cannot write {order_key}: may only reorder the {array_key} (adds {id})."
            ));
        }
    }
    for k in by_id.keys(txn) {
        if !seen.contains(k) {
            return Err(format!(
                "MISSING_DRAWING:Cannot write {order_key}: may only reorder the {array_key} (drops {k})."
            ));
        }
    }
    Ok(())
}

/// Canonical `setYPath` executed directly on `yrs::Doc`.
/// Returns any late child map paths created inside an existing drawing.
pub fn set_ypath(
    txn: &mut yrs::TransactionMut,
    root: &yrs::MapRef,
    raw_path: &[JsonValue],
    value: Option<&JsonValue>,
    insert: bool,
) -> Result<Vec<String>, String> {
    if raw_path.is_empty() {
        return Ok(Vec::new());
    }
    let path: Vec<PathSeg> = raw_path.iter().map(coerce_numeric_segment).collect();
    let path_str = path.iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".");
    let mut late_maps = Vec::new();

    let located = locate_drawing_map(txn, root, &path, true)?;
    if let Some((ref drawing_map, ref drawing_id, rest_start)) = located {
        let rest = &path[rest_start..];
        if rest.len() == 1 {
            let key = rest[0].as_str();
            if key == DRAWING_OFFSET_KEY {
                let Some(num) = value.and_then(JsonValue::as_f64).filter(|n| n.is_finite()) else {
                    return Err("RESTING_WRITE:drawing offset is not a finite number".to_string());
                };
                // Lazily upgrade a legacy glyph shard to formatVersion=2 in the same transaction.
                let parent_glyph_map = if path.first().is_some_and(|s| s.as_str() == "layers") {
                    Some(root.clone())
                } else if path.len() >= 3 && path[0].as_str() == "glyphs" {
                    match root.get(txn, "glyphs") {
                        Some(YValue::YMap(gm)) => match gm.get(txn, &path[1].as_str()) {
                            Some(YValue::YMap(g)) => Some(g),
                            _ => None,
                        },
                        _ => None,
                    }
                } else {
                    None
                };
                if let Some(gm) = parent_glyph_map {
                    ensure_glyph_offset_format_v2(txn, &gm);
                }
                let canon = if num == 0.0 { 0.0 } else { num };
                drawing_map.insert(txn, DRAWING_OFFSET_KEY, Any::Number(canon));
                return Ok(late_maps);
            }
            if RESTING_DRAWING_IDENTITY_KEYS.contains(&key.as_str()) {
                let val = value.unwrap_or(&JsonValue::Null);
                if check_drawing_identity_leaf_write(txn, drawing_map, drawing_id, &key, val)? {
                    return Ok(late_maps);
                }
            }
        }
        if let Some(val) = value {
            if write_normalized_shape_path(txn, drawing_map, drawing_id, rest, val, insert)? {
                return Ok(late_maps);
            }
        }
    }

    // Navigate to parent of target
    let mut cur = RawYContainer::Map(root.clone());
    let mut parent_map: Option<yrs::MapRef> = None;
    let mut i = 0usize;
    while i < path.len() - 1 {
        let seg = &path[i];
        let seg_str = seg.as_str();
        match cur {
            RawYContainer::Map(map) => {
                parent_map = Some(map.clone());
                if let (PathSeg::Key(key), Some((by_id_key, order_key))) =
                    (seg, indexed_pair_keys(&seg_str))
                {
                    let existing_by_id = match map.get(txn, by_id_key) {
                        Some(YValue::YMap(m)) => Some(m),
                        _ => None,
                    };
                    if existing_by_id.is_none() {
                        if let Some(YValue::YArray(flat_arr)) = map.get(txn, key.as_str()) {
                            cur = RawYContainer::Arr(flat_arr);
                            i += 1;
                            continue;
                        }
                        if matches!(key.as_str(), "anchors" | "guides") && !is_drawing_ymap(txn, &map)
                        {
                            let created =
                                map.insert(txn, key.as_str(), ArrayPrelim::from(Vec::<Any>::new()));
                            cur = RawYContainer::Arr(created);
                            i += 1;
                            continue;
                        }
                    }
                    let is_font_features_root = key == "features" && i == 0;
                    if !is_font_features_root {
                        let by_id = match existing_by_id {
                            Some(m) => m,
                            None => {
                                if matches!(map.get(txn, order_key), Some(_)) {
                                    return Err(format!(
                                        "MISSING_DRAWING:{order_key} is stored, but {by_id_key} is missing."
                                    ));
                                }
                                late_maps.push(by_id_key.to_string());
                                let m = map.insert(txn, by_id_key, MapPrelim::<Any>::new());
                                map.insert(txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
                                m
                            }
                        };
                        let Some(YValue::YArray(order)) = map.get(txn, order_key) else {
                            return Err(format!(
                                "MISSING_DRAWING:Cannot write {path_str}: {key} has no order."
                            ));
                        };
                        let next_seg = &path[i + 1];
                        let entry_is_target = i + 2 >= path.len();
                        match next_seg {
                            PathSeg::Index(idx) => {
                                let _ = read_keyed_pair_ids(txn, &by_id, &order, key)
                                    .map_err(|e| e.prefixed())?;
                                tidy_indexed_order(txn, &by_id, &order);
                                let cur_len = order.len(txn) as usize;
                                if entry_is_target {
                                    let val = value.unwrap_or(&JsonValue::Null);
                                    if insert || *idx >= cur_len {
                                        let new_id = if key == "features" {
                                            val.get("id")
                                                .and_then(JsonValue::as_str)
                                                .filter(|s| !s.is_empty())
                                                .map(str::to_string)
                                                .unwrap_or_else(generate_stable_id)
                                        } else {
                                            let Some(id_str) = val
                                                .get("id")
                                                .and_then(JsonValue::as_str)
                                                .filter(|s| !s.is_empty())
                                            else {
                                                return Err(format!(
                                                    "RESTING_WRITE:Cannot write {path_str}: {key} entry has no id."
                                                ));
                                            };
                                            id_str.to_string()
                                        };
                                        if by_id.contains_key(txn, &new_id) {
                                            return Err(format!(
                                                "RESTING_WRITE:Cannot write {path_str}: {key} entry “{new_id}” is already in the list."
                                            ));
                                        }
                                        let fields =
                                            indexed_entry_fields(key, &new_id, val, &path_str)?;
                                        crate::ydoc::insert_json_as_ytype(
                                            txn,
                                            &by_id,
                                            &new_id,
                                            &JsonValue::Object(fields),
                                        );
                                        let insert_idx = (*idx).min(cur_len) as u32;
                                        order.insert(txn, insert_idx, Any::String(new_id.into()));
                                        return Ok(late_maps);
                                    }
                                    let Some(YValue::Any(Any::String(entry_id))) =
                                        order.get(txn, *idx as u32)
                                    else {
                                        return Err(format!(
                                            "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry {idx}."
                                        ));
                                    };
                                    let entry_id_str = entry_id.to_string();
                                    if key != "features" {
                                        let Some(written_id) = val
                                            .get("id")
                                            .and_then(JsonValue::as_str)
                                            .filter(|s| !s.is_empty())
                                        else {
                                            return Err(format!(
                                                "RESTING_WRITE:Cannot write {path_str}: {key} entry has no id."
                                            ));
                                        };
                                        if written_id != entry_id_str {
                                            if by_id.contains_key(txn, written_id) {
                                                return Err(format!(
                                                    "RESTING_WRITE:Cannot write {path_str}: {key} entry “{written_id}” is stored at another place."
                                                ));
                                            }
                                            let fields = indexed_entry_fields(
                                                key,
                                                written_id,
                                                val,
                                                &path_str,
                                            )?;
                                            crate::ydoc::insert_json_as_ytype(
                                                txn,
                                                &by_id,
                                                written_id,
                                                &JsonValue::Object(fields),
                                            );
                                            order.insert(
                                                txn,
                                                *idx as u32,
                                                Any::String(written_id.into()),
                                            );
                                            return Ok(late_maps);
                                        }
                                    }
                                    let Some(YValue::YMap(entry_map)) =
                                        by_id.get(txn, &entry_id_str)
                                    else {
                                        return Err(format!(
                                            "MISSING_DRAWING:The {key} are damaged in the document: entry “{entry_id_str}” is not a map."
                                        ));
                                    };
                                    let fields =
                                        indexed_entry_fields(key, &entry_id_str, val, &path_str)?;
                                    replace_ymap_contents(txn, &entry_map, &fields)?;
                                    return Ok(late_maps);
                                }
                                if *idx >= cur_len {
                                    return Err(format!(
                                        "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry {idx}."
                                    ));
                                }
                                let Some(YValue::Any(Any::String(entry_id))) =
                                    order.get(txn, *idx as u32)
                                else {
                                    return Err(format!(
                                        "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry {idx}."
                                    ));
                                };
                                cur = match by_id.get(txn, entry_id.as_ref()) {
                                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                                    _ => {
                                        return Err(format!(
                                            "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry {idx}."
                                        ));
                                    }
                                };
                                i += 2;
                                continue;
                            }
                            PathSeg::Key(id) => {
                                let Some(entry_val) = by_id.get(txn, id.as_str()) else {
                                    return Err(format!(
                                        "MISSING_DRAWING:Cannot write {path_str}: {key} has no entry “{id}”."
                                    ));
                                };
                                if entry_is_target {
                                    let YValue::YMap(entry_map) = entry_val else {
                                        return Err(format!(
                                            "MISSING_DRAWING:The {key} are damaged in the document: entry “{id}” is not a map."
                                        ));
                                    };
                                    let val = value.unwrap_or(&JsonValue::Null);
                                    if key != "features" {
                                        let written_id = val
                                            .get("id")
                                            .and_then(JsonValue::as_str);
                                        if written_id != Some(id.as_str()) {
                                            return Err(format!(
                                                "RESTING_WRITE:Cannot write {path_str}: {key} entry must be a map whose id is “{id}”."
                                            ));
                                        }
                                    }
                                    let fields = indexed_entry_fields(key, id, val, &path_str)?;
                                    replace_ymap_contents(txn, &entry_map, &fields)?;
                                    return Ok(late_maps);
                                }
                                cur = match entry_val {
                                    YValue::YMap(m) => RawYContainer::Map(m),
                                    YValue::YArray(a) => RawYContainer::Arr(a),
                                    _ => {
                                        return Err(format!(
                                            "TYPE:Cannot write {path_str}: entry “{id}” is not a container."
                                        ));
                                    }
                                };
                                i += 2;
                                continue;
                            }
                        }
                    }
                }

                if map.contains_key(txn, "tag")
                    && map.contains_key(txn, "code")
                    && matches!(seg_str.as_str(), "0" | "1" | "tag" | "code")
                {
                    let field = if seg_str == "0" || seg_str == "tag" {
                        "tag"
                    } else {
                        "code"
                    };
                    cur = match map.get(txn, field) {
                        Some(YValue::YMap(m)) => RawYContainer::Map(m),
                        Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                        Some(_) => {
                            return Err(format!(
                                "TYPE:Cannot write {path_str}: feature {field} is a value, not a container."
                            ));
                        }
                        None => {
                            return Err(format!(
                                "MISSING_DRAWING:Cannot write {path_str}: the feature has no {field}."
                            ));
                        }
                    };
                    i += 1;
                    continue;
                }

                if map.get(txn, &seg_str).is_none() {
                    if let Some((ref d_map, _, _)) = located {
                        if d_map == &map {
                            if let Some(arr_key) = drawing_indexed_pair_array_key(&seg_str) {
                                let (by_id_key, order_key) = indexed_pair_keys(arr_key).unwrap();
                                if by_id_key == seg_str {
                                    return Err(format!(
                                        "MISSING_DRAWING:Cannot write {path_str}: {seg_str} has no entry “{}”.",
                                        path[i + 1].as_str()
                                    ));
                                }
                                late_maps.push(by_id_key.to_string());
                                map.insert(txn, by_id_key, MapPrelim::<Any>::new());
                                map.insert(txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
                            }
                        }
                    }
                }

                let is_by_id_parent = i > 0
                    && matches!(
                        path[i - 1].as_str().as_str(),
                        "anchorsById" | "guidesById" | "featuresById"
                    );
                if map.get(txn, &seg_str).is_none() && is_by_id_parent {
                    return Err(format!(
                        "MISSING_DRAWING:Cannot write {path_str}: {} has no entry “{seg_str}”.",
                        path[i - 1].as_str()
                    ));
                }

                cur = match map.get(txn, &seg_str) {
                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                    None => {
                        if let Some((_, _, rest_start)) = located {
                            if i >= rest_start {
                                late_maps.push(
                                    path[rest_start..=i]
                                        .iter()
                                        .map(PathSeg::as_str)
                                        .collect::<Vec<_>>()
                                        .join("."),
                                );
                            }
                        }
                        RawYContainer::Map(map.insert(txn, seg_str.as_str(), MapPrelim::<Any>::new()))
                    }
                    Some(_) => {
                        return Err(format!(
                            "TYPE:Cannot write {path_str}: {} is a value, not a container.",
                            path[..=i].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
                        ));
                    }
                };
                i += 1;
            }
            RawYContainer::Arr(arr) => {
                parent_map = None;
                let PathSeg::Index(idx) = seg else {
                    return Err(format!(
                        "MISSING_DRAWING:Cannot write {path_str}: {} has no entry {}.",
                        path[..i].iter().map(PathSeg::as_str).collect::<Vec<_>>().join("."),
                        seg_str
                    ));
                };
                if *idx >= arr.len(txn) as usize {
                    return Err(format!(
                        "MISSING_DRAWING:Cannot write {path_str}: {} has no entry {idx}.",
                        path[..i].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
                    ));
                }
                cur = match arr.get(txn, *idx as u32) {
                    Some(YValue::YMap(m)) => RawYContainer::Map(m),
                    Some(YValue::YArray(a)) => RawYContainer::Arr(a),
                    _ => {
                        return Err(format!(
                            "TYPE:Cannot write {path_str}: {} is a value, not a container.",
                            path[..=i].iter().map(PathSeg::as_str).collect::<Vec<_>>().join(".")
                        ));
                    }
                };
                i += 1;
            }
        }
    }

    let last_seg = &path[path.len() - 1];
    let last_str = last_seg.as_str();

    match cur {
        RawYContainer::Map(map) => {
            if last_str == "nodes" {
                return Err(
                    "TYPE:Nested nodes arrays are not a Y.Doc authority. Write geometryTopology and nodePositionsById.".to_string(),
                );
            }
            if let Some((ref d_map, _, _)) = located {
                if d_map == &map && map.get(txn, &last_str).is_none() {
                    if let Some(arr_key) = drawing_indexed_pair_array_key(&last_str) {
                        if matches!(map.get(txn, arr_key), Some(YValue::YArray(_))) {
                            return Err(format!(
                                "MISSING_DRAWING:Cannot write {last_str}: {arr_key} are stored as a flat list."
                            ));
                        }
                        let (by_id_key, order_key) = indexed_pair_keys(arr_key).unwrap();
                        late_maps.push(by_id_key.to_string());
                        map.insert(txn, by_id_key, MapPrelim::<Any>::new());
                        map.insert(txn, order_key, ArrayPrelim::from(Vec::<Any>::new()));
                    }
                }
            }
            if let Some(arr_key) = order_array_key(&last_str) {
                if let Some(YValue::YArray(existing_order)) = map.get(txn, &last_str) {
                    let next_ids: Vec<String> = value
                        .and_then(JsonValue::as_array)
                        .map(|arr| {
                            arr.iter()
                                .map(|v| match v {
                                    JsonValue::String(s) => s.clone(),
                                    other => other.to_string(),
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if !matches!(last_str.as_str(), "glyphOrder" | "layerOrder") {
                        if let Some((by_id_key, _)) = indexed_pair_keys(arr_key) {
                            if let Some(YValue::YMap(by_id)) = map.get(txn, by_id_key) {
                                tidy_indexed_order(txn, &by_id, &existing_order);
                            }
                        }
                        assert_order_write_only_reorders(txn, &map, &last_str, &next_ids)?;
                    }
                    let next_vals: Vec<JsonValue> =
                        next_ids.into_iter().map(JsonValue::String).collect();
                    diff_json_array(txn, &existing_order, &next_vals)?;
                    return Ok(late_maps);
                }
            }
            if let Some(val) = value {
                if indexed_pair_keys(&last_str).is_some()
                    && val.is_array()
                    && (last_str == "features"
                        || is_drawing_ymap(txn, &map)
                        || indexed_pair_keys(&last_str)
                            .and_then(|(b, _)| map.get(txn, b))
                            .is_some_and(|v| matches!(v, YValue::YMap(_))))
                {
                    late_maps.extend(apply_indexed_map_array(
                        txn,
                        &map,
                        &last_str,
                        val.as_array().unwrap(),
                    )?);
                    return Ok(late_maps);
                }
                if MEMBERSHIP_DICT_KEYS.contains(&last_str.as_str()) && val.is_object() {
                    write_kern_groups_map(txn, &map, &last_str, val.as_object().unwrap());
                    return Ok(late_maps);
                }
                if val.is_array()
                    && (last_str == "codepoints"
                        || (path.len() >= 2
                            && MEMBERSHIP_DICT_KEYS
                                .contains(&path[path.len() - 2].as_str().as_str())))
                {
                    let items: Vec<String> = val
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(crate::ydoc_write::json_value_to_membership_key)
                        .collect();
                    write_membership_map(txn, &map, &last_str, &items);
                    return Ok(late_maps);
                }
                if let PathSeg::Index(idx) = last_seg {
                    let is_cp = path.len() >= 2 && path[path.len() - 2].as_str() == "codepoints";
                    let is_dict = path.len() >= 3
                        && MEMBERSHIP_DICT_KEYS.contains(&path[path.len() - 3].as_str().as_str());
                    if is_cp || is_dict {
                        let mut items: Vec<String> =
                            crate::ydoc_read::membership_map_to_array(txn, &map, is_cp)
                                .as_array()
                                .map(|a| {
                                    a.iter()
                                        .map(crate::ydoc_write::json_value_to_membership_key)
                                        .collect()
                                })
                                .unwrap_or_default();
                        let val_str = crate::ydoc_write::json_value_to_membership_key(val);
                        if *idx < items.len() {
                            items[*idx] = val_str;
                        } else if *idx == items.len() {
                            items.push(val_str);
                        }
                        crate::ydoc_write::sync_membership_ymap(
                            txn,
                            &map,
                            items.iter().map(String::as_str),
                        );
                        return Ok(late_maps);
                    }
                }
                if map.contains_key(txn, "tag")
                    && map.contains_key(txn, "code")
                    && matches!(last_str.as_str(), "0" | "1" | "tag" | "code")
                {
                    let field = if last_str == "0" || last_str == "tag" {
                        "tag"
                    } else {
                        "code"
                    };
                    match map.get(txn, field) {
                        Some(YValue::YMap(em)) if val.is_object() => {
                            replace_ymap_contents(txn, &em, val.as_object().unwrap())?;
                        }
                        Some(ev) if json_values_equal(&yval_to_json(txn, ev.clone()), val) => {}
                        _ => {
                            replace_json_map_entry(txn, &map, field, val)?;
                        }
                    }
                    return Ok(late_maps);
                }
                if path.len() >= 2 && path[path.len() - 2].as_str() == "layers" {
                    let Some(obj) = val.as_object() else {
                        return Err(
                            "RESTING_WRITE:drawing is not a plain object".to_string(),
                        );
                    };
                    if let Some(YValue::YMap(existing_drawing)) = map.get(txn, &last_str) {
                        if obj.contains_key("master")
                            && obj.contains_key("shapes")
                            && !obj.contains_key("width")
                        {
                            return Err("RESTING_WRITE:drawing has no width".to_string());
                        }
                        let is_bg = obj
                            .get("is_background")
                            .and_then(JsonValue::as_bool)
                            .unwrap_or_else(|| {
                                existing_drawing.get(txn, "is_background")
                                    == Some(YValue::Any(Any::Bool(true)))
                            });
                        if let Some(w) = obj.get("width") {
                            if !w.as_f64().is_some_and(f64::is_finite) {
                                return Err(format!(
                                    "RESTING_WRITE:drawing “{last_str}” width is not a finite number"
                                ));
                            }
                        }
                        if let Some(m) = obj.get("master") {
                            crate::ydoc_write::validate_station_link(&last_str, m, is_bg)
                                .map_err(|e| format!("RESTING_WRITE:{e}"))?;
                        }
                        if let Some(id_val) = obj.get("id") {
                            if id_val.as_str() != Some(last_str.as_str()) {
                                return Err(format!(
                                    "RESTING_WRITE:drawing id “{id_val}” does not match its key “{last_str}”"
                                ));
                            }
                        }
                        late_maps.extend(merge_drawing_delta_into_ymap_with_glyph(
                            txn,
                            parent_map.as_ref(),
                            &existing_drawing,
                            obj,
                        )?);
                        return Ok(late_maps);
                    } else {
                        if obj.get("id").and_then(JsonValue::as_str) != Some(last_str.as_str()) {
                            return Err(format!(
                                "RESTING_WRITE:drawing id “{}” does not match its key “{last_str}”",
                                obj.get("id").unwrap_or(&JsonValue::Null)
                            ));
                        }
                        if !obj.contains_key("master") {
                            return Err(format!(
                                "RESTING_WRITE:drawing “{last_str}” has no station link"
                            ));
                        }
                        crate::ydoc_write::validate_drawing_identity(&last_str, val)
                            .map_err(|e| format!("RESTING_WRITE:{e}"))?;
                        let mut clean = obj.clone();
                        for rk in RESTING_DRAWING_RUNTIME_KEYS {
                            clean.remove(*rk);
                        }
                        match clean.get(DRAWING_OFFSET_KEY) {
                            None | Some(JsonValue::Null) => {
                                clean.insert(
                                    DRAWING_OFFSET_KEY.into(),
                                    serde_json::json!(0.0),
                                );
                            }
                            Some(v) if v.as_f64().is_some_and(f64::is_finite) => {
                                let off = v.as_f64().unwrap();
                                let canon = if off == 0.0 { 0.0 } else { off };
                                if let Some(n) = serde_json::Number::from_f64(canon) {
                                    clean.insert(DRAWING_OFFSET_KEY.into(), JsonValue::Number(n));
                                }
                            }
                            Some(_) => {
                                return Err(
                                    "RESTING_WRITE:drawing offset is not a finite number"
                                        .to_string(),
                                );
                            }
                        }
                        if let Some(ref glyph_map) = parent_map {
                            ensure_glyph_offset_format_v2(txn, glyph_map);
                        } else if let Some(gm) = txn.get_map("glyph") {
                            ensure_glyph_offset_format_v2(txn, &gm);
                        }
                        let dm: yrs::MapRef = map.insert(txn, last_str.as_str(), MapPrelim::<Any>::new());
                        let shapes = clean
                            .remove("shapes")
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default();
                        let anchors = clean
                            .remove("anchors")
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default();
                        let guides = clean
                            .remove("guides")
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default();
                        let fs = clean.remove(DRAWING_FORMAT_SPECIFIC_KEY);
                        for (k, v) in &clean {
                            set_json_map_entry(txn, &dm, k, v)?;
                        }
                        let canonical = with_canonical_component_transforms(
                            &serde_json::json!({ "shapes": shapes }),
                        );
                        write_drawing_geometry(
                            txn,
                            &dm,
                            &last_str,
                            canonical["shapes"].as_array().unwrap(),
                            txn.doc().client_id(),
                        )?;
                        apply_indexed_map_array(txn, &dm, "anchors", &anchors)?;
                        apply_indexed_map_array(txn, &dm, "guides", &guides)?;
                        write_drawing_format_specific(txn, &dm, fs.as_ref())?;
                        if let Some(ref glyph_map) = parent_map {
                            let layer_order: yrs::ArrayRef = match glyph_map.get(txn, "layerOrder") {
                                Some(YValue::YArray(arr)) => arr,
                                _ => {
                                    let mut existing_ids: Vec<String> = map
                                        .keys(txn)
                                        .filter(|k| *k != last_str.as_str())
                                        .map(str::to_string)
                                        .collect();
                                    existing_ids.sort();
                                    let prelim: Vec<Any> = existing_ids
                                        .into_iter()
                                        .map(|id| Any::String(id.into()))
                                        .collect();
                                    glyph_map.insert(txn, "layerOrder", ArrayPrelim::from(prelim))
                                }
                            };
                            let already_listed = layer_order.iter(txn).any(|v| {
                                matches!(v, YValue::Any(Any::String(s)) if s.as_ref() == last_str.as_str())
                            });
                            if !already_listed {
                                layer_order.push_back(txn, Any::String(last_str.clone().into()));
                            }
                        }
                        return Ok(late_maps);
                    }
                }
                if path.len() >= 2
                    && matches!(
                        path[path.len() - 2].as_str().as_str(),
                        "anchorsById" | "guidesById"
                    )
                {
                    let valid = val
                        .as_object()
                        .and_then(|o| o.get("id"))
                        .and_then(JsonValue::as_str)
                        == Some(last_str.as_str());
                    if !valid {
                        return Err(format!(
                            "RESTING_WRITE:{} entry “{last_str}” must be a map whose id is “{last_str}”",
                            path[path.len() - 2].as_str()
                        ));
                    }
                }
                if path.len() >= 2 && path[path.len() - 2].as_str() == DRAWING_NODE_POSITIONS_KEY {
                    let Some(s) = val.as_str() else {
                        return Err("TYPE:Packed node position must be a string.".to_string());
                    };
                    crate::drawing_geometry::decode_packed_xy(s)
                        .map_err(|e| format!("TYPE:{e}"))?;
                }
                if path.len() >= 2
                    && matches!(
                        path[path.len() - 2].as_str().as_str(),
                        "anchorsById" | "guidesById" | "featuresById"
                    )
                    && map.get(txn, &last_str).is_none()
                {
                    return Err(format!(
                        "MISSING_DRAWING:Cannot write {path_str}: a new entry is added with its place in the order, not into {} alone.",
                        path[path.len() - 2].as_str()
                    ));
                }
                if path.len() >= 2 && path[path.len() - 2].as_str() == DRAWING_NODE_POSITIONS_KEY {
                    return Err("TYPE:Packed node position must be a string.".to_string());
                }
                if let Some((ref d_map, _, _)) = located {
                    if d_map == &map && last_str == DRAWING_FORMAT_SPECIFIC_KEY {
                        if write_drawing_format_specific(txn, &map, Some(val))? {
                            late_maps.push(DRAWING_FORMAT_SPECIFIC_KEY.to_string());
                        }
                        return Ok(late_maps);
                    }
                }
                match map.get(txn, &last_str) {
                    Some(YValue::YArray(existing_arr)) if val.is_array() => {
                        let next_arr = val.as_array().unwrap();
                        if ATOMIC_TUPLE_ARRAY_KEYS.contains(&last_str.as_str()) {
                            let cur_j = yval_to_json(txn, YValue::YArray(existing_arr));
                            if !json_values_equal(&cur_j, val) {
                                let new_arr: yrs::ArrayRef = map.insert(
                                    txn,
                                    last_str.as_str(),
                                    ArrayPrelim::from(Vec::<Any>::new()),
                                );
                                fill_json_array(txn, &new_arr, next_arr)?;
                            }
                        } else {
                            diff_json_array_entry(txn, &last_str, &existing_arr, next_arr)?;
                        }
                    }
                    Some(YValue::YMap(existing_map)) if val.is_object() => {
                        replace_ymap_contents(txn, &existing_map, val.as_object().unwrap())?;
                    }
                    Some(existing_val)
                        if !matches!(existing_val, YValue::YMap(_) | YValue::YArray(_))
                            && json_values_equal(&yval_to_json(txn, existing_val.clone()), val) => {}
                    _ => {
                        replace_json_map_entry(txn, &map, &last_str, val)?;
                    }
                }
            } else {
                if path.len() >= 2 && path[path.len() - 2].as_str() == DRAWING_NODE_POSITIONS_KEY {
                    return Err("TYPE:Packed node position must be a string.".to_string());
                }
                if let Some((ref d_map, _, _)) = located {
                    if d_map == &map && last_str == DRAWING_FORMAT_SPECIFIC_KEY {
                        write_drawing_format_specific(txn, &map, None)?;
                        return Ok(late_maps);
                    }
                }
                map.remove(txn, &last_str);
            }
        }
        RawYContainer::Arr(arr) => {
            let PathSeg::Index(idx) = last_seg else {
                return Err(format!(
                    "MISSING_DRAWING:Cannot write {path_str}: index {last_str} is outside the list."
                ));
            };
            let len = arr.len(txn) as usize;
            if *idx > len {
                return Err(format!(
                    "MISSING_DRAWING:Cannot write {path_str}: index {idx} is outside the list."
                ));
            }
            let val = value.unwrap_or(&JsonValue::Null);
            if insert || *idx == len {
                crate::ydoc_write::insert_json_array_value(txn, &arr, *idx as u32, val)?;
            } else {
                match arr.get(txn, *idx as u32) {
                    Some(YValue::YMap(em)) if val.is_object() => {
                        replace_ymap_contents(txn, &em, val.as_object().unwrap())?;
                    }
                    Some(ev) if json_values_equal(&yval_to_json(txn, ev.clone()), val) => {}
                    _ => {
                        arr.remove(txn, *idx as u32);
                        crate::ydoc_write::insert_json_array_value(txn, &arr, *idx as u32, val)?;
                    }
                }
            }
        }
    }
    Ok(late_maps)
}

/// Batch-write `nodePositionsById` entries for a single drawing inside one `yrs` transaction.
///
/// Semantics match calling `set_ypath` on `["layers", drawing_id, "nodePositionsById", node_id]`
/// for each `(node_id, value)` pair, resolving `layers -> drawing_id -> nodePositionsById` once.
pub fn set_drawing_node_positions(
    txn: &mut yrs::TransactionMut,
    root: &yrs::MapRef,
    drawing_id: &str,
    entries: &[(String, JsonValue)],
) -> Result<Vec<String>, String> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    let Some(YValue::YMap(layers_map)) = root.get(txn, "layers") else {
        return Err(format!(
            "MISSING_DRAWING:Cannot write layers.{drawing_id}.{DRAWING_NODE_POSITIONS_KEY}: drawing “{drawing_id}” is missing."
        ));
    };
    let Some(YValue::YMap(drawing_map)) = layers_map.get(txn, drawing_id) else {
        return Err(format!(
            "MISSING_DRAWING:Cannot write layers.{drawing_id}.{DRAWING_NODE_POSITIONS_KEY}: drawing “{drawing_id}” is missing."
        ));
    };

    // Validate all packed coordinates before mutating so a single transaction stays atomic.
    let mut packed_entries: Vec<(&str, String)> = Vec::with_capacity(entries.len());
    for (node_id, value) in entries {
        let packed = match value {
            JsonValue::String(s) => s.clone(),
            other => other.to_string(),
        };
        crate::drawing_geometry::decode_packed_xy(&packed).map_err(|e| format!("TYPE:{e}"))?;
        packed_entries.push((node_id.as_str(), packed));
    }

    let Some(YValue::YMap(pos_map)) = drawing_map.get(txn, DRAWING_NODE_POSITIONS_KEY) else {
        return Err(
            "MISSING_DRAWING:Cannot write a node position: the drawing has no node positions map."
                .to_string(),
        );
    };

    for (node_id, packed) in packed_entries {
        let unchanged = matches!(
            pos_map.get(txn, node_id),
            Some(YValue::Any(Any::String(s))) if s.as_ref() == packed.as_str()
        );
        if !unchanged {
            pos_map.insert(txn, node_id, packed);
        }
    }

    Ok(Vec::new())
}

pub fn yval_to_prelim_json<T: yrs::ReadTxn>(txn: &T, v: YValue) -> JsonValue {
    match v {
        YValue::YMap(m) => {
            let mut entries = JsonMap::new();
            for (k, val) in m.iter(txn) {
                entries.insert(k.to_string(), yval_to_prelim_json(txn, val));
            }
            serde_json::json!({ "__ym": entries })
        }
        YValue::YArray(a) => {
            let items: Vec<JsonValue> = a.iter(txn).map(|val| yval_to_prelim_json(txn, val)).collect();
            serde_json::json!({ "__ya": items })
        }
        other => yval_to_json(txn, other),
    }
}

pub fn drawing_json_to_prelim_json(drawing: &JsonValue) -> Result<JsonValue, String> {
    use yrs::Transact;
    let doc = yrs::Doc::new();
    let gm = doc.get_or_insert_map("g");
    let mut txn = doc.transact_mut();
    let layers = gm.insert(&mut txn, "layers", MapPrelim::<Any>::new());
    let lid = drawing.get("id").and_then(JsonValue::as_str).unwrap_or("d");
    crate::ydoc_write::write_drawing(&mut txn, &gm, &layers, lid, drawing)?;
    let out = layers.get(&txn, lid).map(|v| yval_to_prelim_json(&txn, v)).unwrap_or(JsonValue::Null);
    Ok(out)
}

pub fn value_to_prelim_json(val: &JsonValue) -> Result<JsonValue, String> {
    use yrs::Transact;
    let doc = yrs::Doc::new();
    let root = doc.get_or_insert_map("r");
    let mut txn = doc.transact_mut();
    crate::ydoc_write::set_json_map_entry(&mut txn, &root, "v", val)?;
    let out = root.get(&txn, "v").map(|v| yval_to_prelim_json(&txn, v)).unwrap_or(JsonValue::Null);
    Ok(out)
}

pub fn apply_drawing_delta(
    txn: &mut yrs::TransactionMut,
    font_map: &yrs::MapRef,
    glyph_name: &str,
    drawing_id: &str,
    data: &JsonValue,
) -> Result<(Vec<String>, bool), String> {
    let gm = match font_map.get(txn, "glyphs") {
        Some(YValue::YMap(gs)) => match gs.get(txn, glyph_name) {
            Some(YValue::YMap(m)) => m,
            _ => return Err(format!("MISSING_DRAWING:Glyph “{glyph_name}” is missing from the document; its drawing “{drawing_id}” cannot be written.")),
        },
        _ if font_map.contains_key(txn, "layers")
            || matches!(font_map.get(txn, "name"), Some(YValue::Any(Any::String(s))) if s.as_ref() == glyph_name) => font_map.clone(),
        _ => return Err(format!("MISSING_DRAWING:Glyph “{glyph_name}” is missing from the document; its drawing “{drawing_id}” cannot be written.")),
    };
    let layers = match gm.get(txn, "layers") {
        Some(YValue::YMap(m)) => m,
        other => {
            let lbl = match gm.get(txn, "name") {
                Some(YValue::Any(Any::String(s))) => format!(" of “{s}”"),
                _ => String::new(),
            };
            return Err(format!(
                "MISSING_DRAWING:{}",
                if other.is_none() {
                    format!("The drawings{lbl} are missing from the document. Drawings are only created together with their glyph.")
                } else {
                    format!("The drawings{lbl} are not stored as a map keyed by drawing id.")
                }
            ));
        }
    };
    let check_id = |id: Option<&JsonValue>| -> Result<(), String> {
        if let Some(v) = id {
            if v.as_str() != Some(drawing_id) {
                let s = v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
                return Err(format!("RESTING_WRITE:drawing id “{s}” does not match its key “{drawing_id}”"));
            }
        }
        Ok(())
    };
    let Some(YValue::YMap(dm)) = layers.get(txn, drawing_id) else {
        check_id(data.get("id"))?;
        crate::ydoc_write::write_drawing(txn, &gm, &layers, drawing_id, data)?;
        return Ok((Vec::new(), true));
    };
    check_id(data.get("id"))?;
    let Some(obj) = data.as_object() else {
        return Err("RESTING_WRITE:drawing delta is not a plain object".to_string());
    };
    let late = merge_drawing_delta_into_ymap_with_glyph(txn, Some(&gm), &dm, obj)?;
    Ok((late, false))
}

pub fn build_drawing_diff_delta(
    drawing: &JsonValue,
    base: Option<&JsonValue>,
    drawing_id: &str,
    preserve_omitted: bool,
    include_old: bool,
) -> Option<JsonValue> {
    const ID_KEYS: &[&str] = &["id", "width", "master", "is_background", "background_of"];
    const RT_KEYS: &[&str] = &[
        "is_interpolated",
        "isInterpolated",
        "_font",
        "_glyph",
        "glyph",
        "_interpolationRequestId",
    ];
    const INFRA_KEYS: &[&str] = &[
        "kind", "anchorsById", "anchorOrder", "guidesById", "guideOrder",
        "featuresById", "featureOrder", "geometryTopology", "nodePositionsById", "shapeDataById",
    ];
    let skip = |k: &str| RT_KEYS.contains(&k) || INFRA_KEYS.contains(&k);
    let is_col = |k: &str| matches!(k, "shapes" | "anchors" | "guides");
    let d_obj = drawing.as_object()?;
    let b_obj = base.and_then(JsonValue::as_object);
    let mut delta = JsonMap::new();
    delta.insert("id".to_string(), JsonValue::String(drawing_id.to_string()));
    let mut old_vals = JsonMap::new();
    let mut changed = false;
    for pass in [false, true] {
        for (k, v) in d_obj {
            if is_col(k) != pass || skip(k) { continue; }
            let bv = b_obj.and_then(|b| b.get(k));
            if k == DRAWING_OFFSET_KEY {
                if b_obj.is_some() {
                    let v_num = if v.is_null() { Some(0.0) } else { v.as_f64() };
                    let b_num = bv.and_then(JsonValue::as_f64).unwrap_or(0.0);
                    if v_num.is_some_and(|n| n == b_num) {
                        continue;
                    }
                }
                let emit_val = if v.is_null() {
                    serde_json::json!(0.0)
                } else {
                    v.clone()
                };
                delta.insert(k.clone(), emit_val);
                if include_old {
                    if let Some(b) = bv {
                        old_vals.insert(k.clone(), b.clone());
                    } else {
                        old_vals.insert(k.clone(), serde_json::json!(0.0));
                    }
                }
                changed = true;
                continue;
            }
            if bv.is_some_and(|b| json_values_equal(v, b)) { continue; }
            delta.insert(k.clone(), v.clone());
            if include_old {
                if let Some(b) = bv {
                    old_vals.insert(k.clone(), b.clone());
                } else if !ID_KEYS.contains(&k.as_str()) {
                    old_vals.insert(k.clone(), if is_col(k) { JsonValue::Array(vec![]) } else { JsonValue::Null });
                }
            }
            changed = true;
        }
    }
    if !preserve_omitted {
        if let Some(b) = b_obj {
            for (k, bv) in b {
                if k == "id" || skip(k) || ID_KEYS.contains(&k.as_str()) || d_obj.contains_key(k) {
                    continue;
                }
                if k == DRAWING_OFFSET_KEY {
                    if bv.as_f64() == Some(0.0) {
                        continue;
                    }
                    delta.insert(k.clone(), serde_json::json!(0.0));
                    if include_old {
                        old_vals.insert(k.clone(), bv.clone());
                    }
                    changed = true;
                    continue;
                }
                if is_col(k) && bv.as_array().is_some_and(|a| a.is_empty()) {
                    continue;
                }
                delta.insert(k.clone(), if is_col(k) { JsonValue::Array(vec![]) } else { JsonValue::Null });
                if include_old {
                    old_vals.insert(k.clone(), bv.clone());
                }
                changed = true;
            }
        }
    }
    if changed {
        Some(serde_json::json!({ "delta": delta, "oldValues": old_vals }))
    } else {
        None
    }
}

/// Bulk-encode a JSON object's key/value entries into a root `yrs::MapRef`
/// named `root_map_name` and return its Yjs v1 state update bytes.
/// Used to seed Layout 2 `catalog:<bucket>` and `font-deps` documents in a
/// single Rust transaction instead of N individual JS↔WASM `map.set` calls.
pub fn encode_json_map_update_v1(
    root_map_name: &str,
    entries_json: &str,
) -> Result<Vec<u8>, String> {
    use yrs::{ReadTxn, Transact};
    let parsed: JsonValue = serde_json::from_str(entries_json)
        .map_err(|e| format!("encode_json_map_update_v1 parse error: {e}"))?;
    let Some(obj) = parsed.as_object() else {
        return Err("encode_json_map_update_v1 expected JSON object".to_string());
    };
    let doc = yrs::Doc::new();
    let map = doc.get_or_insert_map(root_map_name);
    let mut txn = doc.transact_mut();
    for (k, v) in obj {
        set_json_map_entry(&mut txn, &map, k, v)?;
    }
    Ok(txn.encode_state_as_update_v1(&yrs::StateVector::default()))
}

#[cfg(test)]
mod offset_and_typed_hydrate_tests {
    use super::*;
    use crate::doc_store::{GlyphSlot, RustDoc};
    use crate::ydoc_path::{build_drawing_diff_delta, merge_drawing_delta_into_ymap};
    use std::collections::HashMap;
    use yrs::updates::decoder::Decode;
    use yrs::{Any, Doc, Map, MapPrelim, ReadTxn, Transact};

    #[test]
    fn encode_json_map_update_v1_roundtrips_catalog_and_deps() {
        let payload = serde_json::json!({
            "g1": { "glyphId": "g1", "name": "a", "codepoints": [97], "generation": 1 },
            "g2": { "glyphId": "g2", "name": "b", "codepoints": [98], "generation": 1 }
        });
        let bytes = encode_json_map_update_v1("catalog", &payload.to_string()).unwrap();
        let doc = Doc::new();
        {
            let mut txn = doc.transact_mut();
            let update = yrs::Update::decode_v1(&bytes).unwrap();
            txn.apply_update(update);
        }
        let map = doc.get_or_insert_map("catalog");
        let txn = doc.transact();
        let out = yval_to_json(&txn, YValue::YMap(map));
        assert_eq!(out["g1"]["name"], "a");
        assert_eq!(out["g2"]["codepoints"][0], 98);
    }

    #[test]
    fn offset_to_zero_delta_and_v1_to_v2_upgrade() {
        // 1. Omitted "offset" and 0.0 are equal -> None
        let base_zero = serde_json::json!({"id": "l1", "width": 500.0});
        let draw_zero = serde_json::json!({"id": "l1", "width": 500.0, "offset": 0.0});
        assert!(build_drawing_diff_delta(&draw_zero, Some(&base_zero), "l1", false, false).is_none());

        // 2. Non-zero offset in base, omitted in drawing -> emits "offset": 0.0 (NOT null)
        let base_nonzero = serde_json::json!({"id": "l1", "width": 500.0, "offset": 25.0});
        let draw_omitted = serde_json::json!({"id": "l1", "width": 500.0});
        let diff =
            build_drawing_diff_delta(&draw_omitted, Some(&base_nonzero), "l1", false, false)
                .expect("expected delta");
        assert_eq!(diff["delta"]["offset"], serde_json::json!(0.0));

        // 3. Merging offset into legacy v1 glyph shard upgrades to formatVersion=2,
        //    stamps 0.0 on sibling drawings, canonicalizes -0.0 -> 0.0, and never deletes offset on Null.
        let doc = Doc::new();
        let glyph_map = doc.get_or_insert_map("glyph");
        let (l1, l2) = {
            let mut txn = doc.transact_mut();
            glyph_map.insert(&mut txn, "name", "A");
            let layers: yrs::MapRef = glyph_map.insert(&mut txn, "layers", MapPrelim::<Any>::new());
            let l1: yrs::MapRef = layers.insert(&mut txn, "l1", MapPrelim::<Any>::new());
            l1.insert(&mut txn, "id", "l1");
            l1.insert(&mut txn, "width", Any::Number(500.0));
            let l2: yrs::MapRef = layers.insert(&mut txn, "l2", MapPrelim::<Any>::new());
            l2.insert(&mut txn, "id", "l2");
            l2.insert(&mut txn, "width", Any::Number(600.0));
            (l1, l2)
        };

        {
            let mut txn = doc.transact_mut();
            let delta = serde_json::json!({"offset": 15.0});
            merge_drawing_delta_into_ymap(&mut txn, &l1, delta.as_object().unwrap()).unwrap();
        }
        {
            let txn = doc.transact();
            assert_eq!(
                glyph_map.get(&txn, crate::drawing_geometry::GLYPH_FORMAT_VERSION_KEY),
                Some(yrs::types::Value::Any(Any::BigInt(2)))
            );
            assert_eq!(
                l1.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(15.0)))
            );
            assert_eq!(
                l2.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(0.0)))
            );
        }

        // Null writes 0.0 (never removes offset); -0.0 canonicalizes to +0.0; non-numeric rejected.
        {
            let mut txn = doc.transact_mut();
            let null_delta = serde_json::json!({"offset": null});
            merge_drawing_delta_into_ymap(&mut txn, &l1, null_delta.as_object().unwrap()).unwrap();
            assert_eq!(
                l1.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(0.0)))
            );

            let neg_zero = serde_json::json!({"offset": -0.0});
            merge_drawing_delta_into_ymap(&mut txn, &l1, neg_zero.as_object().unwrap()).unwrap();
            if let Some(yrs::types::Value::Any(Any::Number(n))) = l1.get(&txn, DRAWING_OFFSET_KEY) {
                assert_eq!(n, 0.0);
                assert!(n.is_sign_positive());
            } else {
                panic!("expected Number(0.0)");
            }

            let bad = serde_json::json!({"offset": "NaN"});
            assert!(merge_drawing_delta_into_ymap(&mut txn, &l1, bad.as_object().unwrap()).is_err());
        }
    }

    #[test]
    fn decode_cloud_glyph_shard_typed_parity_and_fail_closed_missing_offset() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [
                { "id": "m1", "name": { "dflt": "Regular" }, "location": {}, "metrics": {}, "kerning": {} }
            ],
            "glyphs": [
                {
                    "id": "g-a",
                    "name": "A",
                    "category": "Base",
                    "codepoints": [65],
                    "exported": true,
                    "layers": [
                        {
                            "id": "l1",
                            "name": "Regular",
                            "width": 600.0,
                            "offset": 18.0,
                            "master": { "type": "DefaultForMaster", "master": "m1" },
                            "shapes": [
                                {
                                    "id": "p1",
                                    "closed": true,
                                    "nodes": [
                                        { "id": "n1", "x": 10.0, "y": 0.0, "nodetype": "Line", "smooth": false },
                                        { "id": "n2", "x": 210.0, "y": 700.0, "nodetype": "Line", "smooth": false }
                                    ]
                                }
                            ],
                            "anchors": [
                                { "id": "a1", "name": "top", "x": 110.0, "y": 720.0 }
                            ],
                            "format_specific": { "isInterpolated": false }
                        }
                    ]
                }
            ]
        });
        let doc = RustDoc::from_value(font_json).unwrap();
        let shards = crate::ydoc::encode_seed_shards_from_rust_doc(&doc, None).unwrap();
        let (_, glyph_bytes) = shards
            .iter()
            .find(|(id, _)| id == "glyph:g-a")
            .expect("glyph:g-a shard");

        let mut station_names = HashMap::new();
        station_names.insert("m1".to_string(), "Regular".to_string());

        let typed =
            crate::ydoc::decode_cloud_glyph_shard_typed("g-a", glyph_bytes, &station_names)
                .unwrap();
        assert_eq!(typed.stored_name.as_deref(), Some("A"));
        assert!(!typed.is_empty);
        let slot = typed.glyph_slot.expect("glyph_slot");
        let GlyphSlot::Typed(tg) = &slot else {
            panic!("expected GlyphSlot::Typed");
        };
        assert_eq!(tg.id.as_deref(), Some("g-a"));
        assert_eq!(tg.glyph.layers.len(), 1);
        let layer = &tg.glyph.layers[0];
        assert_eq!(layer.name, None, "redundant default-station name stripped");
        assert!(
            !layer.format_specific.contains_key("isInterpolated"),
            "isInterpolated: false stripped"
        );
        assert_eq!(crate::metrics::drawing_offset(layer), 18.0);
        assert_eq!(layer.anchors.len(), 1);
        assert_eq!(layer.anchors[0].name, "top");

        // Fail-closed: deleting "offset" from a v2 shard must return Err.
        let corrupt_doc = Doc::new();
        {
            let mut txn = corrupt_doc.transact_mut();
            let u = yrs::Update::decode_v1(glyph_bytes).unwrap();
            txn.apply_update(u);
            if let Some(gm) = txn.get_map("glyph") {
                if let Some(yrs::types::Value::YMap(layers)) = gm.get(&txn, "layers") {
                    if let Some(yrs::types::Value::YMap(lmap)) = layers.get(&txn, "l1") {
                        lmap.remove(&mut txn, DRAWING_OFFSET_KEY);
                    }
                }
            }
        }
        let corrupt_bytes = crate::ydoc::encode_ydoc_state(&corrupt_doc);
        let err = crate::ydoc::decode_cloud_glyph_shard_typed("g-a", &corrupt_bytes, &station_names);
        assert!(err.is_err(), "v2 shard missing offset must fail closed");
    }

    #[test]
    fn replace_ymap_contents_and_set_ypath_preserve_drawing_offset_invariants() {
        use crate::ydoc_path::{replace_ymap_contents, set_ypath};

        // 1. replace_ymap_contents on a drawing map never deletes `offset`,
        //    resets non-zero `offset` to 0.0 when omitted, stamps 0.0 when absent,
        //    normalizes Null / -0.0 -> +0.0, and rejects non-finite offset values.
        let doc = Doc::new();
        let drawing = doc.get_or_insert_map("drawing");
        {
            let mut txn = doc.transact_mut();
            drawing.insert(&mut txn, "id", "l1");
            drawing.insert(&mut txn, "width", Any::Number(500.0));
            drawing.insert(&mut txn, DRAWING_OFFSET_KEY, Any::Number(24.0));
            drawing.insert(&mut txn, "anchorsById", MapPrelim::<Any>::new());

            // Omitting `offset` resets 24.0 -> 0.0 instead of removing it.
            let next = serde_json::json!({ "id": "l1", "width": 520.0 });
            replace_ymap_contents(&mut txn, &drawing, next.as_object().unwrap()).unwrap();
            assert_eq!(
                drawing.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(0.0)))
            );

            // Legacy drawing missing `offset` still receives 0.0 when omitted.
            drawing.remove(&mut txn, DRAWING_OFFSET_KEY);
            let next2 = serde_json::json!({ "id": "l1", "width": 530.0 });
            replace_ymap_contents(&mut txn, &drawing, next2.as_object().unwrap()).unwrap();
            assert_eq!(
                drawing.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(0.0)))
            );

            // Null and -0.0 normalize to +0.0.
            let next_non_zero = serde_json::json!({ "id": "l1", "width": 530.0, "offset": 12.5 });
            replace_ymap_contents(&mut txn, &drawing, next_non_zero.as_object().unwrap()).unwrap();
            assert_eq!(
                drawing.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(12.5)))
            );

            let next_null = serde_json::json!({ "id": "l1", "width": 530.0, "offset": null });
            replace_ymap_contents(&mut txn, &drawing, next_null.as_object().unwrap()).unwrap();
            assert_eq!(
                drawing.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(0.0)))
            );

            let next_neg_zero = serde_json::json!({ "id": "l1", "width": 530.0, "offset": -0.0 });
            replace_ymap_contents(&mut txn, &drawing, next_neg_zero.as_object().unwrap()).unwrap();
            if let Some(yrs::types::Value::Any(Any::Number(n))) = drawing.get(&txn, DRAWING_OFFSET_KEY) {
                assert_eq!(n, 0.0);
                assert!(n.is_sign_positive());
            } else {
                panic!("expected Number(0.0)");
            }

            // Non-finite offset is rejected.
            let next_bad = serde_json::json!({ "id": "l1", "width": 530.0, "offset": "NaN" });
            let err = replace_ymap_contents(&mut txn, &drawing, next_bad.as_object().unwrap());
            assert_eq!(
                err.unwrap_err(),
                "RESTING_WRITE:drawing offset is not a finite number"
            );
        }

        // 2. set_ypath inserting a brand-new drawing under `layers.<id>` upgrades the parent
        //    glyph to formatVersion = 2, stamps 0.0 on sibling legacy drawings, normalizes
        //    omitted/null/-0.0 offset to +0.0, and rejects non-finite offsets.
        let gdoc = Doc::new();
        let glyph_map = gdoc.get_or_insert_map("glyph");
        let existing_layer = {
            let mut txn = gdoc.transact_mut();
            glyph_map.insert(&mut txn, "name", "A");
            let layers: yrs::MapRef = glyph_map.insert(&mut txn, "layers", MapPrelim::<Any>::new());
            let l1: yrs::MapRef = layers.insert(&mut txn, "l1", MapPrelim::<Any>::new());
            l1.insert(&mut txn, "id", "l1");
            l1.insert(&mut txn, "width", Any::Number(500.0));
            l1
        };

        {
            let mut txn = gdoc.transact_mut();
            let path = vec![serde_json::json!("layers"), serde_json::json!("l2")];
            let new_drawing = serde_json::json!({
                "id": "l2",
                "width": 600.0,
                "master": { "type": "DefaultForMaster", "master": "m2" },
                "shapes": []
            });
            set_ypath(&mut txn, &glyph_map, &path, Some(&new_drawing), false).unwrap();

            assert_eq!(
                glyph_map.get(&txn, crate::drawing_geometry::GLYPH_FORMAT_VERSION_KEY),
                Some(yrs::types::Value::Any(Any::BigInt(2)))
            );
            assert_eq!(
                existing_layer.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(0.0)))
            );
            let Some(yrs::types::Value::YMap(layers)) = glyph_map.get(&txn, "layers") else {
                panic!("expected layers map");
            };
            let Some(yrs::types::Value::YMap(l2)) = layers.get(&txn, "l2") else {
                panic!("expected new drawing l2");
            };
            assert_eq!(
                l2.get(&txn, DRAWING_OFFSET_KEY),
                Some(yrs::types::Value::Any(Any::Number(0.0)))
            );

            // -0.0 normalizes to +0.0 on new drawing.
            let path3 = vec![serde_json::json!("layers"), serde_json::json!("l3")];
            let new_drawing_neg_zero = serde_json::json!({
                "id": "l3",
                "width": 600.0,
                "offset": -0.0,
                "master": { "type": "DefaultForMaster", "master": "m3" },
                "shapes": []
            });
            set_ypath(&mut txn, &glyph_map, &path3, Some(&new_drawing_neg_zero), false).unwrap();
            let Some(yrs::types::Value::YMap(l3)) = layers.get(&txn, "l3") else {
                panic!("expected new drawing l3");
            };
            if let Some(yrs::types::Value::Any(Any::Number(n))) = l3.get(&txn, DRAWING_OFFSET_KEY) {
                assert_eq!(n, 0.0);
                assert!(n.is_sign_positive());
            } else {
                panic!("expected Number(0.0) on l3");
            }

            // Non-finite offset is rejected without inserting the drawing.
            let path4 = vec![serde_json::json!("layers"), serde_json::json!("l4")];
            let bad_drawing = serde_json::json!({
                "id": "l4",
                "width": 600.0,
                "offset": "bad",
                "master": { "type": "DefaultForMaster", "master": "m4" },
                "shapes": []
            });
            let err = set_ypath(&mut txn, &glyph_map, &path4, Some(&bad_drawing), false);
            assert_eq!(
                err.unwrap_err(),
                "RESTING_WRITE:drawing offset is not a finite number"
            );
            assert!(layers.get(&txn, "l4").is_none());
        }
    }

    #[test]
    fn wave9_ydoc_format_specific_strips_internal_drawing_offset() {
        let doc = yrs::Doc::new();
        let drawing = doc.get_or_insert_map("drawing");
        {
            let mut txn = doc.transact_mut();
            let fs_with_internal = serde_json::json!({
                "com.counterpunch.drawingOffset": 42.0,
                "user.key": "keep"
            });
            write_drawing_format_specific(&mut txn, &drawing, Some(&fs_with_internal)).unwrap();
            let Some(yrs::types::Value::YMap(fs_map)) = drawing.get(&txn, DRAWING_FORMAT_SPECIFIC_KEY) else {
                panic!("expected format_specific map");
            };
            assert!(fs_map.get(&txn, crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY).is_none());
            assert!(fs_map.get(&txn, "user.key").is_some());

            // Also test write_drawing_format_specific_owned
            let fs_owned = serde_json::json!({
                "com.counterpunch.drawingOffset": 99.0,
                "user.key2": "keep2"
            });
            write_drawing_format_specific_owned(&mut txn, &drawing, Some(fs_owned)).unwrap();
            assert!(fs_map.get(&txn, crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY).is_none());
            assert!(fs_map.get(&txn, "user.key2").is_some());

            // Even if a legacy Y.Map already contains com.counterpunch.drawingOffset,
            // from_ymap_to_format_specific must skip it.
            fs_map.insert(&mut txn, crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY, 55.0_f64);
            let parsed = crate::ydoc_read::from_ymap_to_format_specific(&txn, &fs_map);
            assert!(!parsed.contains_key(crate::metrics::LEGACY_DRAWING_OFFSET_FS_KEY));
            assert_eq!(parsed.get("user.key2"), Some(&serde_json::json!("keep2")));
        }
    }

    #[test]
    fn cw10_preserve_zero_guide_angle_does_not_dirty_untouched_layer() {
        let doc = yrs::Doc::new();
        let glyph_map = doc.get_or_insert_map("glyph");
        let initial = serde_json::json!({
            "name": "p",
            "category": "Base",
            "exported": true,
            "codepoints": [112],
            "layers": [
                {
                    "id": "M1",
                    "width": 500.0,
                    "offset": 0.0,
                    "master": { "type": "DefaultForMaster", "master": "M1" },
                    "shapes": []
                },
                {
                    "id": "M2",
                    "width": 537.0,
                    "offset": 0.0,
                    "master": { "type": "DefaultForMaster", "master": "M2" },
                    "shapes": [],
                    "guides": [
                        {
                            "id": "g85",
                            "name": "g85",
                            "pos": { "x": 152.0, "y": 156.0, "angle": 0.0 }
                        }
                    ]
                }
            ]
        });
        {
            let mut txn = doc.transact_mut();
            let _ = crate::ydoc::sync_glyph_json_into_ymap_tracked(&mut txn, &glyph_map, &initial)
                .unwrap();
        }
        // Now edit only M1 width and omit default-zero `angle` on M2's guide
        // (matching `babelfont::common::Position`'s `skip_serializing_if = "is_zero"`).
        let updated = serde_json::json!({
            "name": "p",
            "category": "Base",
            "exported": true,
            "codepoints": [112],
            "layers": [
                {
                    "id": "M1",
                    "width": 503.0,
                    "offset": 0.0,
                    "master": { "type": "DefaultForMaster", "master": "M1" },
                    "shapes": []
                },
                {
                    "id": "M2",
                    "width": 537.0,
                    "offset": 0.0,
                    "master": { "type": "DefaultForMaster", "master": "M2" },
                    "shapes": [],
                    "guides": [
                        {
                            "id": "g85",
                            "name": "g85",
                            "pos": { "x": 152.0, "y": 156.0 }
                        }
                    ]
                }
            ]
        });
        let report = {
            let mut txn = doc.transact_mut();
            crate::ydoc::sync_glyph_json_into_ymap_tracked(&mut txn, &glyph_map, &updated).unwrap()
        };
        assert_eq!(
            report.changed_layer_ids,
            vec!["M1".to_string()],
            "CW-10: untouched M2 with default-zero guide angle must not be marked changed"
        );
    }
}

}

#[cfg(test)]
mod pen_point_tests {
    use crate::expand_strokes::PEN_POINTS_KEY;
    use crate::ydoc::yval_to_json;
    use crate::ydoc_write::{json_values_equal, write_json_array_entry};
    use serde_json::{json, Value as JsonValue};
    use yrs::branch::{Branch, BranchID};
    use yrs::types::Value;
    use yrs::{Array, Doc, Map, MapRef, ReadTxn, Transact};

    fn write(doc: &Doc, map: &MapRef, points: &JsonValue) {
        let mut txn = doc.transact_mut();
        write_json_array_entry(&mut txn, map, PEN_POINTS_KEY, points.as_array().unwrap()).unwrap();
    }

    fn map_ids<T: ReadTxn>(txn: &T, map: &MapRef) -> Vec<BranchID> {
        let Some(Value::YArray(list)) = map.get(txn, PEN_POINTS_KEY) else {
            panic!("the pen points are not a list");
        };
        list.iter(txn)
            .map(|value| match value {
                Value::YMap(point) => AsRef::<Branch>::as_ref(&point).id(),
                _ => panic!("a pen point is not a map"),
            })
            .collect()
    }

    #[test]
    fn a_changed_pen_point_keeps_its_map() {
        for ids in [true, false] {
            let point = |id: &str, t: f64, width: f64| {
                if ids {
                    json!({"id": id, "t": t, "width": width})
                } else {
                    json!({"t": t, "width": width})
                }
            };
            let doc = Doc::new();
            let map = doc.get_or_insert_map("format_specific");
            write(
                &doc,
                &map,
                &json!([point("a", 0.2, 10.0), point("b", 0.6, 20.0), point("c", 1.0, 30.0)]),
            );
            let before = map_ids(&doc.transact(), &map);
            // “a” goes, “b” moves, a new one comes before “c”, which changes.
            let next = json!([
                point("b", 0.5, 20.0),
                point("d", 0.8, 40.0),
                point("c", 1.0, 35.0)
            ]);
            write(&doc, &map, &next);
            let txn = doc.transact();
            let after = map_ids(&txn, &map);
            assert_eq!(after.len(), 3);
            assert!(after[0] == before[1]);
            assert!(after[2] == before[2]);
            assert!(!before.contains(&after[1]));
            let stored = map.get(&txn, PEN_POINTS_KEY).unwrap();
            assert!(json_values_equal(&yval_to_json(&txn, stored), &next));
        }
    }
}
