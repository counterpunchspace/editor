// Glyph Outlines Module
//
// This module provides functions for extracting glyph outlines with component flattening
// for efficient batch rendering in the overview.
// Optimized with persistent caching across requests for the same location.

use babelfont::{Layer, Node, Shape};
use fontdrasil::coords::DesignLocation;
use kurbo::{Affine, PathEl, Point, Shape as KurboShape};
use serde_json::Value as JsonValue;
use smol_str::SmolStr;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::ops::Deref;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use wasm_bindgen::prelude::*;

use crate::interpolation::{
    get_or_interpolate_cached_layer, interpolate_vertical_metrics, parse_userspace_location,
    serialize_layer_with_components_cached,
};

// Global persistent cache for glyph outline results
// Key: glyph_name, Value: complete result JSON object
static OUTLINE_CACHE: Mutex<Option<OutlineCache>> = Mutex::new(None);

// Global persistent cache for compact binary overview glyph records
// Key: glyph_name, Value: encoded binary record (ready to concatenate)
static OVERVIEW_BINARY_CACHE: Mutex<Option<OverviewBinaryCache>> = Mutex::new(None);

// Global persistent cache for interpolated layers (components)
// This dramatically speeds up composite glyphs that share base components
static LAYER_CACHE: Mutex<Option<LayerCache>> = Mutex::new(None);

// Reverse component map: base glyph name -> set of composite glyph names that reference it.
// Built lazily from OUTLINE_CACHE results (which contain flattened shapes).
static COMPONENT_DEPENDENTS: Mutex<Option<HashMap<String, HashSet<String>>>> = Mutex::new(None);

// CW-53: Monotonic epoch bumped on every cache invalidation so in-flight
// outline/overview computations never persist stale results over newer data.
static OUTLINE_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);

const MAX_OUTLINE_CACHE_ENTRIES: usize = 48;
const MAX_OVERVIEW_BINARY_CACHE_ENTRIES: usize = 150;
const MAX_LAYER_CACHE_ENTRIES: usize = 48;

struct OutlineCache {
    location_json: String,
    flatten_components: bool,
    results: HashMap<String, String>,
    order: VecDeque<String>,
}

fn join_json_objects(items: &[&str]) -> String {
    let total_bytes: usize =
        2 + items.iter().map(|s| s.len()).sum::<usize>() + items.len().saturating_sub(1);
    let mut out = String::with_capacity(total_bytes);
    out.push('[');
    for (idx, item) in items.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(item);
    }
    out.push(']');
    out
}

struct OverviewBinaryCache {
    location_json: String,
    records: HashMap<String, Vec<u8>>,
    order: VecDeque<String>,
}

struct LayerCache {
    cache_key: String,
    layers: HashMap<String, Arc<Layer>>,
    order: VecDeque<String>,
}

fn collect_missing_unique_glyphs<V>(
    glyph_names: &[String],
    cached: Option<&HashMap<String, V>>,
) -> Vec<String> {
    let mut glyphs_to_process: Vec<String> = Vec::new();
    let mut seen_missing: HashSet<&str> = HashSet::new();
    for glyph_name in glyph_names {
        let is_cached = cached.is_some_and(|map| map.contains_key(glyph_name));
        if !is_cached && seen_missing.insert(glyph_name.as_str()) {
            glyphs_to_process.push(glyph_name.clone());
        }
    }
    glyphs_to_process
}

fn evict_lru_overflow<V>(
    map: &mut HashMap<String, V>,
    order: &mut VecDeque<String>,
    max_entries: usize,
) {
    while map.len() > max_entries {
        let Some(oldest) = order.pop_front() else {
            break;
        };
        map.remove(&oldest);
    }
}

fn layer_cache_key(location_json: &str, extrapolate: bool, domain: &str) -> String {
    format!(
        "{}\u{1e}extrapolate={}\u{1e}domain={}",
        location_json, extrapolate, domain
    )
}

fn ensure_layer_cache_for_key(cache_key: &str) -> RefCell<HashMap<String, Arc<Layer>>> {
    let mut cache_guard = crate::lock_unpoisoned(&LAYER_CACHE);
    if let Some(ref mut cache) = *cache_guard {
        if cache.cache_key == cache_key {
            // Move the map out in O(1) instead of deep-cloning every Layer on each lookup.
            return RefCell::new(std::mem::take(&mut cache.layers));
        }
    }

    *cache_guard = Some(LayerCache {
        cache_key: cache_key.to_string(),
        layers: HashMap::new(),
        order: VecDeque::new(),
    });
    RefCell::new(HashMap::new())
}

fn persist_layer_cache(
    cache_key: &str,
    start_epoch: u64,
    initial_len: usize,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
) {
    let incoming = std::mem::take(&mut *layer_cache.borrow_mut());
    if incoming.is_empty() || OUTLINE_CACHE_EPOCH.load(Ordering::Acquire) != start_epoch {
        return;
    }

    let mut cache_guard = crate::lock_unpoisoned(&LAYER_CACHE);
    if OUTLINE_CACHE_EPOCH.load(Ordering::Acquire) != start_epoch {
        return;
    }
    if cache_guard
        .as_ref()
        .map_or(true, |cache| cache.cache_key != cache_key)
    {
        *cache_guard = Some(LayerCache {
            cache_key: cache_key.to_string(),
            layers: HashMap::new(),
            order: VecDeque::new(),
        });
    }

    if let Some(ref mut cache) = *cache_guard {
        if cache.layers.is_empty() {
            cache.layers = incoming;
            // Steady-state cache hit: no layers were added or evicted while taken.
            if cache.layers.len() != initial_len || cache.order.len() != initial_len {
                cache.order.retain(|name| cache.layers.contains_key(name));
                let new_keys: Vec<String> = {
                    let known: HashSet<&str> = cache.order.iter().map(String::as_str).collect();
                    cache
                        .layers
                        .keys()
                        .filter(|name| !known.contains(name.as_str()))
                        .cloned()
                        .collect()
                };
                cache.order.extend(new_keys);
            }
        } else {
            for (name, layer) in incoming {
                if !cache.layers.contains_key(&name) {
                    cache.order.push_back(name.clone());
                }
                cache.layers.insert(name, layer);
            }
        }
        evict_lru_overflow(&mut cache.layers, &mut cache.order, MAX_LAYER_CACHE_ENTRIES);
    }
}

/// Record which glyphs each glyph's result depends on, down every level of
/// nested components: a cached `Aacute.ss01` holds the outline of `A` inside
/// `Aacute`, so a change to `A` must reach it even when `Aacute` itself was
/// never fetched.
fn record_component_dependencies(font: &babelfont::Font, layer: &Layer, glyph_name: &str) {
    if !layer
        .shapes
        .iter()
        .any(|shape| matches!(shape, Shape::Component(_)))
    {
        return;
    }
    record_component_dependencies_batch(font, &[(glyph_name, layer)]);
}

/// Batched component-dependency recorder: locks `COMPONENT_DEPENDENTS` once
/// per batch, shares a single `visited` set across the batch, and builds a
/// lazy O(1) `HashMap<&str, &Glyph>` index only once lookup count reaches a
/// threshold (so single-glyph slider frames on large fonts never allocate a
/// 17k-entry HashMap for 1–3 component lookups).
const COMPONENT_DEP_INDEX_THRESHOLD: usize = 8;
const MAX_COMPONENT_DEPENDENTS_BASES: usize = 256;

fn record_component_dependencies_batch(font: &babelfont::Font, entries: &[(&str, &Layer)]) {
    if entries.is_empty() {
        return;
    }
    let mut glyph_index: Option<HashMap<&str, &babelfont::Glyph>> = None;
    let mut lookup_count: usize = 0;
    let needs_prune = {
        let mut deps = crate::lock_unpoisoned(&COMPONENT_DEPENDENTS);
        let dep_map = deps.get_or_insert_with(HashMap::new);
        let mut visited: HashSet<String> = HashSet::new();
        let mut pending: Vec<(String, Vec<String>)> = Vec::with_capacity(entries.len());

        for &(glyph_name, layer) in entries {
            let refs = component_references(layer.shapes.iter());
            if !refs.is_empty() {
                pending.push((glyph_name.to_string(), refs));
            }
        }

        while let Some((dependent, references)) = pending.pop() {
            for reference in references {
                dep_map
                    .entry(reference.clone())
                    .or_insert_with(HashSet::new)
                    .insert(dependent.clone());
                if !visited.insert(reference.clone()) {
                    continue;
                }
                lookup_count += 1;
                let glyph = if let Some(ref index) = glyph_index {
                    index.get(reference.as_str()).copied()
                } else if lookup_count >= COMPONENT_DEP_INDEX_THRESHOLD {
                    let index = glyph_index
                        .insert(font.glyphs.iter().map(|g| (g.name.as_str(), g)).collect());
                    index.get(reference.as_str()).copied()
                } else {
                    font.glyphs.get(reference.as_str())
                };
                if let Some(glyph) = glyph {
                    let nested = component_references(
                        glyph
                            .layers
                            .iter()
                            .filter(|layer| !layer.is_background)
                            .flat_map(|layer| layer.shapes.iter()),
                    );
                    if !nested.is_empty() {
                        pending.push((reference, nested));
                    }
                }
            }
        }
        dep_map.len() > MAX_COMPONENT_DEPENDENTS_BASES
    };
    // CW-142: Prune evicted dependents when `COMPONENT_DEPENDENTS` exceeds cap,
    // acquiring cache locks sequentially (CW-05 non-nested mutex discipline).
    if needs_prune {
        let mut live: HashSet<String> = HashSet::new();
        if let Some(c) = crate::lock_unpoisoned(&OUTLINE_CACHE).as_ref() {
            live.extend(c.results.keys().cloned());
        }
        if let Some(c) = crate::lock_unpoisoned(&OVERVIEW_BINARY_CACHE).as_ref() {
            live.extend(c.records.keys().cloned());
        }
        if let Some(c) = crate::lock_unpoisoned(&LAYER_CACHE).as_ref() {
            live.extend(c.layers.keys().cloned());
        }
        let exceeded_cap = {
            let mut deps = crate::lock_unpoisoned(&COMPONENT_DEPENDENTS);
            if let Some(ref mut dep_map) = *deps {
                // CW-189: Fixed-point retain so multi-hop chains (A -> B -> C where
                // C is in `live` and B is an intermediate base key) survive pruning.
                loop {
                    let mut changed = false;
                    let active_bases: HashSet<String> = dep_map.keys().cloned().collect();
                    dep_map.retain(|_, dependents| {
                        let before = dependents.len();
                        dependents.retain(|d| live.contains(d) || active_bases.contains(d));
                        if dependents.len() != before {
                            changed = true;
                        }
                        !dependents.is_empty()
                    });
                    if !changed {
                        break;
                    }
                }
                dep_map.len() > MAX_COMPONENT_DEPENDENTS_BASES
            } else {
                false
            }
        };
        if exceeded_cap {
            // CW-189: Release COMPONENT_DEPENDENTS lock first and reset all outline
            // caches together so no cached composite loses its dependency edges.
            clear_outline_cache();
        }
    }
}

fn component_references<'a>(shapes: impl Iterator<Item = &'a Shape>) -> Vec<String> {
    let mut seen: HashSet<&'a str> = HashSet::new();
    let mut references: Vec<String> = Vec::new();
    for shape in shapes {
        if let Shape::Component(component) = shape {
            if seen.insert(component.reference.as_str()) {
                references.push(component.reference.to_string());
            }
        }
    }
    references
}

/// Retained-size estimate for overview outline / interpolated-layer caches.
pub fn outline_cache_memory_stats() -> (u64, usize, u64, usize) {
    let (outline_bytes, outline_entries) = {
        let mut total_bytes = 0u64;
        let mut total_entries = 0usize;
        {
            let cache = crate::lock_unpoisoned(&OUTLINE_CACHE);
            if let Some(cache) = cache.as_ref() {
                total_bytes += crate::cache_memory::str_bytes(&cache.location_json)
                    + cache
                        .results
                        .iter()
                        .map(|(name, value)| {
                            crate::cache_memory::str_bytes(name)
                                + crate::cache_memory::str_bytes(value)
                        })
                        .sum::<u64>();
                total_entries += cache.results.len();
            }
        }
        {
            let cache = crate::lock_unpoisoned(&OVERVIEW_BINARY_CACHE);
            if let Some(cache) = cache.as_ref() {
                total_bytes += crate::cache_memory::str_bytes(&cache.location_json)
                    + cache
                        .records
                        .iter()
                        .map(|(name, bytes)| {
                            crate::cache_memory::str_bytes(name) + bytes.capacity() as u64
                        })
                        .sum::<u64>();
                total_entries += cache.records.len();
            }
        }
        (total_bytes, total_entries)
    };
    let (layer_bytes, layer_entries) = {
        let cache = crate::lock_unpoisoned(&LAYER_CACHE);
        match cache.as_ref() {
            Some(cache) => (
                crate::cache_memory::str_bytes(&cache.cache_key)
                    + cache
                        .layers
                        .iter()
                        .map(|(name, layer)| {
                            crate::cache_memory::str_bytes(name)
                                + crate::cache_memory::layer_bytes(layer)
                        })
                        .sum::<u64>(),
                cache.layers.len(),
            ),
            None => (0, 0),
        }
    };
    (outline_bytes, outline_entries, layer_bytes, layer_entries)
}

/// Clear all caches (call when font changes)
pub fn clear_outline_cache() {
    OUTLINE_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
    {
        let mut cache = crate::lock_unpoisoned(&OUTLINE_CACHE);
        *cache = None;
    }
    {
        let mut cache = crate::lock_unpoisoned(&OVERVIEW_BINARY_CACHE);
        *cache = None;
    }
    {
        let mut cache = crate::lock_unpoisoned(&LAYER_CACHE);
        *cache = None;
    }
    {
        let mut deps = crate::lock_unpoisoned(&COMPONENT_DEPENDENTS);
        *deps = None;
    }
}

/// Clear outline/layer cache entries for a batch of glyphs and any composites
/// that (transitively) reference them in a single pass per cache.
/// CW-194: Clear transient outline/layer caches before unified-mode `fontc`
/// compiles while keeping `OVERVIEW_BINARY_CACHE` and `COMPONENT_DEPENDENTS` warm.
pub fn clear_transient_outline_caches_for_compile() {
    OUTLINE_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
    *crate::lock_unpoisoned(&OUTLINE_CACHE) = None;
    *crate::lock_unpoisoned(&LAYER_CACHE) = None;
}

pub fn clear_outline_cache_for_glyphs<'a>(glyph_names: impl IntoIterator<Item = &'a str>) {
    // Collect the set of glyph names to invalidate: the direct glyphs plus
    // any composite glyphs that (transitively) reference them.
    let mut direct_glyphs: HashSet<String> = HashSet::new();
    let mut to_invalidate: HashSet<String> = HashSet::new();
    let mut queue: Vec<String> = Vec::new();
    for glyph_name in glyph_names {
        if to_invalidate.insert(glyph_name.to_string()) {
            direct_glyphs.insert(glyph_name.to_string());
            queue.push(glyph_name.to_string());
        }
    }
    if to_invalidate.is_empty() {
        return;
    }
    OUTLINE_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);

    {
        let mut deps = crate::lock_unpoisoned(&COMPONENT_DEPENDENTS);
        if let Some(ref mut dep_map) = *deps {
            // BFS to find transitive dependents (e.g. A -> Aacute -> Aacute.ss01)
            while let Some(base) = queue.pop() {
                if let Some(dependents) = dep_map.get(&base) {
                    for dep in dependents {
                        if to_invalidate.insert(dep.clone()) {
                            queue.push(dep.clone());
                        }
                    }
                }
            }
            // Prune reverse-dependency edges pointing to any directly updated
            // glyph so removing a glyph's last component never leaves stale
            // edges when `record_component_dependencies` skips locking for
            // path-only glyphs.
            dep_map.retain(|_, dependents| {
                for name in &direct_glyphs {
                    dependents.remove(name);
                }
                !dependents.is_empty()
            });
        }
    }

    // Remove from OUTLINE_CACHE
    {
        let mut cache = crate::lock_unpoisoned(&OUTLINE_CACHE);
        if let Some(ref mut c) = *cache {
            for name in &to_invalidate {
                c.results.remove(name);
            }
            c.order.retain(|name| !to_invalidate.contains(name));
        }
    }

    // Remove from OVERVIEW_BINARY_CACHE
    {
        let mut cache = crate::lock_unpoisoned(&OVERVIEW_BINARY_CACHE);
        if let Some(ref mut c) = *cache {
            for name in &to_invalidate {
                c.records.remove(name);
            }
            c.order.retain(|name| !to_invalidate.contains(name));
        }
    }

    // Remove from LAYER_CACHE (interpolated layers)
    {
        let mut cache = crate::lock_unpoisoned(&LAYER_CACHE);
        if let Some(ref mut c) = *cache {
            for name in &to_invalidate {
                c.layers.remove(name);
            }
            c.order.retain(|name| !to_invalidate.contains(name));
        }
    }
}

/// Clear outline/layer cache entries for a single glyph and any composites
/// that reference it as a component.  Much cheaper than clear_outline_cache()
/// when only one glyph has changed.
#[cfg(test)]
pub fn clear_outline_cache_for_glyph(glyph_name: &str) {
    clear_outline_cache_for_glyphs([glyph_name]);
}

/// Get outlines for multiple glyphs with optional component flattening
///
/// # Arguments
/// * `font` - Reference to the font
/// * `glyph_names` - List of glyph names to process
/// * `location_json` - JSON object with axis tags and values in USER SPACE, e.g., '{"wght": 400.0}'. Empty object '{}' uses default location.
/// * `flatten_components` - If true, resolves and flattens all components into paths
///
/// # Returns
/// * `String` - JSON array of glyph outline data: '[{"name": "A", "width": 600, "shapes": [...], "bounds": {...}}, ...]'
pub fn interpolate_glyph_json_cached(
    font: &babelfont::Font,
    glyph_name: &str,
    location_json: &str,
    extrapolate: bool,
) -> Result<String, JsValue> {
    interpolate_glyph_json_cached_for_domain(font, glyph_name, location_json, extrapolate, "")
}

fn normalize_location_json(location_json: &str) -> &str {
    if location_json.trim().is_empty() {
        "{}"
    } else {
        location_json
    }
}

fn invalidate_layer_cache_if_key_changed(current_key: &str) {
    let mut cache_guard = crate::lock_unpoisoned(&LAYER_CACHE);
    if let Some(ref cache) = *cache_guard {
        if cache.cache_key != current_key {
            *cache_guard = None;
        }
    }
}

struct LayerCacheGuard<'a> {
    cache_key: &'a str,
    start_epoch: u64,
    initial_len: usize,
    layers: RefCell<HashMap<String, Arc<Layer>>>,
}

impl<'a> LayerCacheGuard<'a> {
    fn take(cache_key: &'a str) -> Self {
        Self::take_with_epoch(cache_key, OUTLINE_CACHE_EPOCH.load(Ordering::Acquire))
    }

    fn take_with_epoch(cache_key: &'a str, start_epoch: u64) -> Self {
        let layers = ensure_layer_cache_for_key(cache_key);
        let initial_len = layers.borrow().len();
        Self {
            cache_key,
            start_epoch,
            initial_len,
            layers,
        }
    }
}

impl Drop for LayerCacheGuard<'_> {
    fn drop(&mut self) {
        persist_layer_cache(
            self.cache_key,
            self.start_epoch,
            self.initial_len,
            &self.layers,
        );
    }
}

fn interpolate_glyph_json_cached_for_domain_inner(
    font: &babelfont::Font,
    glyph_name: &str,
    location_json: &str,
    extrapolate: bool,
    domain: &str,
) -> Result<String, String> {
    let normalized_location = normalize_location_json(location_json);
    let cache_key = layer_cache_key(normalized_location, extrapolate, domain);
    let (location_map, design_location) = parse_userspace_location(font, normalized_location)?;
    let layer_cache_guard = LayerCacheGuard::take(&cache_key);

    let (layer, _) = get_or_interpolate_cached_layer(
        font,
        glyph_name,
        &design_location,
        extrapolate,
        &layer_cache_guard.layers,
    )
    .map_err(|e| format!("Interpolation failed: {}", e))?;

    let json_cache: RefCell<HashMap<String, JsonValue>> = RefCell::new(HashMap::new());
    let mut result = serialize_layer_with_components_cached(
        &layer,
        font,
        &design_location,
        extrapolate,
        &layer_cache_guard.layers,
        &json_cache,
    )
    .map_err(|e| format!("Serialization error: {}", e))?;

    let vertical_metrics = interpolate_vertical_metrics(font, &design_location, extrapolate)
        .map_err(|e| format!("Vertical metrics interpolation error: {}", e))?;

    if let Some(obj) = result.as_object_mut() {
        obj.insert(
            "_interpolationLocation".to_string(),
            serde_json::to_value(&location_map)
                .map_err(|e| format!("Failed to serialize location: {}", e))?,
        );
        obj.insert("_verticalMetrics".to_string(), vertical_metrics);
    }

    record_component_dependencies(font, &layer, glyph_name);
    drop(layer_cache_guard);

    serde_json::to_string(&result).map_err(|e| format!("Failed to serialize result: {}", e))
}

pub fn interpolate_glyph_json_cached_for_domain(
    font: &babelfont::Font,
    glyph_name: &str,
    location_json: &str,
    extrapolate: bool,
    domain: &str,
) -> Result<String, JsValue> {
    interpolate_glyph_json_cached_for_domain_inner(
        font,
        glyph_name,
        location_json,
        extrapolate,
        domain,
    )
    .map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
pub fn get_glyphs_outlines(
    font: &babelfont::Font,
    glyph_names: &[String],
    location_json: &str,
    flatten_components: bool,
) -> Result<String, JsValue> {
    get_glyphs_outlines_with_loader(glyph_names, location_json, flatten_components, |_| Ok(font))
}

pub fn get_glyphs_outlines_lazy<F>(
    glyph_names: &[String],
    location_json: &str,
    flatten_components: bool,
    load_font: F,
) -> Result<String, JsValue>
where
    F: FnOnce(&[String]) -> Result<Arc<babelfont::Font>, JsValue>,
{
    get_glyphs_outlines_with_loader(glyph_names, location_json, flatten_components, load_font)
}

trait GlyphBatchCache<V> {
    fn entries(&self) -> &HashMap<String, V>;
    fn entries_mut(&mut self) -> (&mut HashMap<String, V>, &mut VecDeque<String>);
}

impl GlyphBatchCache<String> for OutlineCache {
    fn entries(&self) -> &HashMap<String, String> {
        &self.results
    }
    fn entries_mut(&mut self) -> (&mut HashMap<String, String>, &mut VecDeque<String>) {
        (&mut self.results, &mut self.order)
    }
}

impl GlyphBatchCache<Vec<u8>> for OverviewBinaryCache {
    fn entries(&self) -> &HashMap<String, Vec<u8>> {
        &self.records
    }
    fn entries_mut(&mut self) -> (&mut HashMap<String, Vec<u8>>, &mut VecDeque<String>) {
        (&mut self.records, &mut self.order)
    }
}

#[allow(clippy::too_many_arguments)]
fn resolve_cached_glyph_batch<C, V, Out, R, F>(
    cache_mutex: &Mutex<Option<C>>,
    max_entries: usize,
    glyph_names: &[String],
    location_json: &str,
    empty_output: impl FnOnce() -> Out,
    cache_matches: impl Fn(&C, &str) -> bool,
    new_cache: impl FnOnce(&str) -> C,
    assemble: impl Fn(&[String], &HashMap<String, V>) -> Out,
    load_font: F,
    warn_on_interp_error: bool,
    mut encode_glyph: impl FnMut(
        &babelfont::Font,
        &str,
        &Layer,
        &DesignLocation,
        &RefCell<HashMap<String, Arc<Layer>>>,
        bool,
        &mut HashSet<SmolStr>,
    ) -> Result<V, JsValue>,
) -> Result<Out, JsValue>
where
    C: GlyphBatchCache<V>,
    V: Clone,
    R: Deref<Target = babelfont::Font>,
    F: FnOnce(&[String]) -> Result<R, JsValue>,
{
    if glyph_names.is_empty() {
        return Ok(empty_output());
    }
    let start_epoch = OUTLINE_CACHE_EPOCH.load(Ordering::Acquire);
    let normalized_location = normalize_location_json(location_json);
    let current_layer_cache_key = layer_cache_key(normalized_location, false, "");

    {
        let mut cache_guard = crate::lock_unpoisoned(cache_mutex);
        if let Some(ref cache) = *cache_guard {
            if !cache_matches(cache, normalized_location) {
                *cache_guard = None;
            }
        }
    }
    invalidate_layer_cache_if_key_changed(&current_layer_cache_key);

    let glyphs_to_process: Vec<String> = {
        let cache_guard = crate::lock_unpoisoned(cache_mutex);
        if let Some(ref cache) = *cache_guard {
            let entries = cache.entries();
            if glyph_names.iter().all(|name| entries.contains_key(name)) {
                return Ok(assemble(glyph_names, entries));
            }
            collect_missing_unique_glyphs(glyph_names, Some(entries))
        } else {
            collect_missing_unique_glyphs::<V>(glyph_names, None)
        }
    };

    let mut new_results: Vec<(String, V)> = Vec::new();
    if !glyphs_to_process.is_empty() {
        let font_ref = load_font(&glyphs_to_process)?;
        let font: &babelfont::Font = &font_ref;
        let (_, design_location) =
            parse_userspace_location(font, normalized_location).map_err(|e| JsValue::from_str(&e))?;
        // Wrap persistent layer cache in RAII guard so early `?` errors never drop it (CW-36, CW-53).
        let layer_cache_guard = LayerCacheGuard::take_with_epoch(&current_layer_cache_key, start_epoch);
        let layer_cache = &layer_cache_guard.layers;
        new_results.reserve(glyphs_to_process.len());
        let mut composite_dep_entries: Vec<(&str, Arc<Layer>)> = Vec::new();
        let mut visited: HashSet<SmolStr> = HashSet::new();

        for glyph_name in &glyphs_to_process {
            let (layer, _) = match get_or_interpolate_cached_layer(
                font,
                glyph_name,
                &design_location,
                false,
                layer_cache,
            ) {
                Ok(pair) => pair,
                Err(e) => {
                    if warn_on_interp_error && !e.contains("GlyphNotFound") {
                        web_sys::console::warn_1(&JsValue::from_str(&format!(
                            "Interpolation failed for '{}': {}",
                            glyph_name, e
                        )));
                    }
                    continue;
                }
            };
            let has_components = layer
                .shapes
                .iter()
                .any(|shape| matches!(shape, Shape::Component(_)));
            let encoded = encode_glyph(
                font,
                glyph_name,
                &layer,
                &design_location,
                layer_cache,
                has_components,
                &mut visited,
            )?;
            new_results.push((glyph_name.clone(), encoded));
            if has_components {
                composite_dep_entries.push((glyph_name.as_str(), layer));
            }
        }

        // CW-05: drop LAYER_CACHE guard before locking COMPONENT_DEPENDENTS / result cache.
        drop(layer_cache_guard);
        if !composite_dep_entries.is_empty()
            && OUTLINE_CACHE_EPOCH.load(Ordering::Acquire) == start_epoch
        {
            let dep_refs: Vec<(&str, &Layer)> = composite_dep_entries
                .iter()
                .map(|(name, layer)| (*name, layer.as_ref()))
                .collect();
            record_component_dependencies_batch(font, &dep_refs);
        }
    }

    // CW-53: If an invalidation or location switch occurred while computing,
    // skip persisting stale entries into `cache_mutex` while still returning
    // the freshly computed results to the caller.
    let mut cache_guard = crate::lock_unpoisoned(cache_mutex);
    let cache_stale = OUTLINE_CACHE_EPOCH.load(Ordering::Acquire) != start_epoch
        || cache_guard
            .as_ref()
            .is_some_and(|c| !cache_matches(c, normalized_location));
    if cache_stale {
        let mut temp_map: HashMap<String, V> = HashMap::with_capacity(glyph_names.len());
        // CW-70: Preserve already-cached entries from a still-location-matching cache
        // before overlaying `new_results`, so partial-miss batches return all requested glyphs.
        if let Some(ref c) = *cache_guard {
            if cache_matches(c, normalized_location) {
                let entries = c.entries();
                for name in glyph_names {
                    if let Some(existing) = entries.get(name) {
                        temp_map.insert(name.clone(), existing.clone());
                    }
                }
            }
        }
        for (name, value) in new_results {
            temp_map.insert(name, value);
        }
        return Ok(assemble(glyph_names, &temp_map));
    }
    let cache = cache_guard.get_or_insert_with(|| new_cache(normalized_location));
    let (entries, order) = cache.entries_mut();
    for (name, value) in new_results {
        if !entries.contains_key(&name) {
            order.push_back(name.clone());
        }
        entries.insert(name, value);
    }
    let output = assemble(glyph_names, entries);
    evict_lru_overflow(entries, order, max_entries);
    Ok(output)
}

fn get_glyphs_outlines_with_loader<R, F>(
    glyph_names: &[String],
    location_json: &str,
    flatten_components: bool,
    load_font: F,
) -> Result<String, JsValue>
where
    R: Deref<Target = babelfont::Font>,
    F: FnOnce(&[String]) -> Result<R, JsValue>,
{
    let json_cache: RefCell<HashMap<String, JsonValue>> = RefCell::new(HashMap::new());
    resolve_cached_glyph_batch(
        &OUTLINE_CACHE,
        MAX_OUTLINE_CACHE_ENTRIES,
        glyph_names,
        location_json,
        || "[]".to_string(),
        |cache, normalized| {
            cache.location_json == normalized && cache.flatten_components == flatten_components
        },
        |normalized| OutlineCache {
            location_json: normalized.to_string(),
            flatten_components,
            results: HashMap::new(),
            order: VecDeque::new(),
        },
        |names, entries| {
            let borrowed: Vec<&str> = names
                .iter()
                .filter_map(|name| entries.get(name).map(String::as_str))
                .collect();
            join_json_objects(&borrowed)
        },
        load_font,
        true,
        |font, glyph_name, layer, design_location, layer_cache, has_components, visited| {
            let (shapes_json, bounds) = if flatten_components {
                visited.clear();
                if has_components {
                    visited.insert(SmolStr::from(glyph_name));
                }
                let (flattened, _, _) = flatten_layer_components_cached(
                    font,
                    layer,
                    design_location,
                    layer_cache,
                    visited,
                    0,
                )?;
                let json = serde_json::to_value(&flattened)
                    .map_err(|e| JsValue::from_str(&format!("Serialization failed: {}", e)))?;
                let bounds = calculate_bounds(&flattened);
                (json, bounds)
            } else {
                let layer_json = serialize_layer_with_components_cached(
                    layer,
                    font,
                    design_location,
                    false,
                    layer_cache,
                    &json_cache,
                )
                .map_err(|e| JsValue::from_str(&e))?;
                let shapes_json = layer_json
                    .get("shapes")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!([]));
                visited.clear();
                if has_components {
                    visited.insert(SmolStr::from(glyph_name));
                }
                let mut bounds_acc = BoundsAccumulator::new();
                accumulate_layer_bounds_cached(
                    font,
                    layer,
                    design_location,
                    layer_cache,
                    Affine::IDENTITY,
                    visited,
                    0,
                    &mut bounds_acc,
                );
                (shapes_json, bounds_acc.to_json())
            };

            let result = serde_json::json!({
                "name": glyph_name,
                "width": layer.width,
                "shapes": shapes_json,
                "bounds": bounds,
            });
            serde_json::to_string(&result)
                .map_err(|e| JsValue::from_str(&format!("Failed to serialize results: {}", e)))
        },
    )
}

/// Cycle-guarded component-layer lookup helper shared by outline flattening and
/// overview binary traversal. Inserts `ref_key` into `visited`, resolves its
/// interpolated layer via `layer_cache`, invokes `f`, and always removes `ref_key`
/// from `visited` before returning.
fn with_resolved_component_layer<R>(
    font: &babelfont::Font,
    ref_key: &SmolStr,
    location: &DesignLocation,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
    visited: &mut HashSet<SmolStr>,
    f: impl FnOnce(Result<(Arc<Layer>, bool), String>, &mut HashSet<SmolStr>) -> R,
) -> Option<R> {
    if !visited.insert(ref_key.clone()) {
        return None;
    }
    let lookup = get_or_interpolate_cached_layer(
        font,
        ref_key.as_str(),
        location,
        false,
        layer_cache,
    );
    let res = f(lookup, visited);
    visited.remove(ref_key);
    Some(res)
}

/// Flatten all components in a layer into paths, using a cache for interpolated layers
/// and cycle/depth guards so cyclic component references never overflow the stack.
/// Returns (flattened_shapes, component_cache_hits, component_cache_misses)
fn flatten_layer_components_cached(
    font: &babelfont::Font,
    layer: &Layer,
    location: &DesignLocation,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
    visited: &mut HashSet<SmolStr>,
    depth: u8,
) -> Result<(Vec<Shape>, usize, usize), JsValue> {
    if depth > 16 {
        return Ok((Vec::new(), 0, 0));
    }
    let mut flattened_shapes = Vec::new();
    let mut comp_hits = 0usize;
    let mut comp_misses = 0usize;

    for shape in &layer.shapes {
        match shape {
            Shape::Path(_) => {
                flattened_shapes.push(shape.clone());
            }
            // Opaque format-specific data has no outline.
            Shape::FormatSpecific(_) => {}
            Shape::Component(component) => {
                let Some(flatten_res) = with_resolved_component_layer(
                    font,
                    &component.reference,
                    location,
                    layer_cache,
                    visited,
                    |lookup, visited| match lookup {
                        Ok((ref_layer, was_hit)) => {
                            if was_hit {
                                comp_hits += 1;
                            } else {
                                comp_misses += 1;
                            }
                            Some(flatten_layer_components_cached(
                                font,
                                &ref_layer,
                                location,
                                layer_cache,
                                visited,
                                depth + 1,
                            ))
                        }
                        Err(e) => {
                            comp_misses += 1;
                            web_sys::console::warn_1(&JsValue::from_str(&format!(
                                "Failed to interpolate component '{}': {}",
                                component.reference, e
                            )));
                            None
                        }
                    },
                )
                .flatten() else {
                    continue;
                };
                let (ref_shapes, sub_hits, sub_misses) = flatten_res?;
                comp_hits += sub_hits;
                comp_misses += sub_misses;

                // Apply component transformation to each shape in place (avoids
                // reallocating `Vec<Node>` and cloning every `node.id` / `format_specific`).
                let comp_affine = component.transform.as_affine();
                for ref_shape in ref_shapes {
                    if let Shape::Path(mut path) = ref_shape {
                        transform_nodes_in_place(&mut path.nodes, &comp_affine);
                        flattened_shapes.push(Shape::Path(path));
                    }
                }
            }
        }
    }

    Ok((flattened_shapes, comp_hits, comp_misses))
}

/// Transform path nodes in place by a transformation matrix.
fn transform_nodes_in_place(nodes: &mut [Node], transform: &Affine) {
    for node in nodes {
        let transformed = *transform * Point::new(node.x, node.y);
        node.x = transformed.x;
        node.y = transformed.y;
    }
}

struct BoundsAccumulator {
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
}

impl BoundsAccumulator {
    fn new() -> Self {
        Self {
            min_x: f64::INFINITY,
            min_y: f64::INFINITY,
            max_x: f64::NEG_INFINITY,
            max_y: f64::NEG_INFINITY,
        }
    }

    fn include_point(&mut self, x: f64, y: f64) {
        self.min_x = self.min_x.min(x);
        self.min_y = self.min_y.min(y);
        self.max_x = self.max_x.max(x);
        self.max_y = self.max_y.max(y);
    }

    fn include_path(&mut self, path: &babelfont::Path, affine: &Affine) {
        match path.to_kurbo() {
            Ok(mut bez_path) => {
                if *affine != Affine::IDENTITY {
                    bez_path.apply_affine(*affine);
                }
                let bbox = bez_path.bounding_box();
                self.include_point(bbox.min_x(), bbox.min_y());
                self.include_point(bbox.max_x(), bbox.max_y());
            }
            Err(_) => {
                // Fall back to raw node bounds if the path is malformed.
                for node in &path.nodes {
                    let pt = if *affine != Affine::IDENTITY {
                        *affine * Point::new(node.x, node.y)
                    } else {
                        Point::new(node.x, node.y)
                    };
                    self.include_point(pt.x, pt.y);
                }
            }
        }
    }

    fn to_json(&self) -> serde_json::Value {
        if self.min_x.is_finite() {
            serde_json::json!({
                "xMin": self.min_x,
                "yMin": self.min_y,
                "xMax": self.max_x,
                "yMax": self.max_y,
            })
        } else {
            serde_json::json!({
                "xMin": 0,
                "yMin": 0,
                "xMax": 0,
                "yMax": 0,
            })
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn accumulate_layer_bounds_cached(
    font: &babelfont::Font,
    layer: &Layer,
    location: &DesignLocation,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
    affine: Affine,
    visited: &mut HashSet<SmolStr>,
    depth: u8,
    bounds: &mut BoundsAccumulator,
) {
    if depth > 16 {
        return;
    }
    for shape in &layer.shapes {
        match shape {
            Shape::Path(path) => {
                bounds.include_path(path, &affine);
            }
            Shape::FormatSpecific(_) => {}
            Shape::Component(component) => {
                let ref_key = &component.reference;
                if !visited.insert(ref_key.clone()) {
                    continue;
                }
                let ref_layer = get_or_interpolate_cached_layer(
                    font,
                    ref_key.as_str(),
                    location,
                    false,
                    layer_cache,
                )
                .ok()
                .map(|(l, _)| l);
                if let Some(ref_layer) = ref_layer {
                    let child_affine = affine * component.transform.as_affine();
                    accumulate_layer_bounds_cached(
                        font,
                        &ref_layer,
                        location,
                        layer_cache,
                        child_affine,
                        visited,
                        depth + 1,
                        bounds,
                    );
                }
                visited.remove(ref_key);
            }
        }
    }
}

/// Calculate bounding box for shapes
fn calculate_bounds(shapes: &[Shape]) -> serde_json::Value {
    let mut bounds = BoundsAccumulator::new();
    for shape in shapes {
        if let Shape::Path(path) = shape {
            bounds.include_path(path, &Affine::IDENTITY);
        }
    }
    bounds.to_json()
}

const OVERVIEW_CMD_MOVE_TO: u8 = 0;
const OVERVIEW_CMD_LINE_TO: u8 = 1;
const OVERVIEW_CMD_QUAD_TO: u8 = 2;
const OVERVIEW_CMD_CURVE_TO: u8 = 3;
const OVERVIEW_CMD_CLOSE_PATH: u8 = 4;

const OVERVIEW_FILL_PATH: u8 = 0;
const OVERVIEW_FILL_AUTO: u8 = 1;
const OVERVIEW_FILL_MANUAL: u8 = 2;
const OVERVIEW_RUN_SUBTRACT_BIT: u8 = 4;

const OVERVIEW_GLYPH_FLAG_HAS_COMPONENTS: u8 = 1;
const OVERVIEW_GLYPH_FLAG_HAS_SUBTRACTION: u8 = 2;
const OVERVIEW_GLYPH_FLAG_HAS_EMPTY_COMPONENT: u8 = 4;

const GLYPHS_COMPONENT_ALIGNMENT_KEY: &str = "com.schriftgestalt.Glyphs.alignment";

struct OverviewContourRun {
    flags: u8,
    cmds: Vec<u8>,
}

struct OverviewGlyphBuilder {
    runs: Vec<OverviewContourRun>,
    x_min: f64,
    y_min: f64,
    x_max: f64,
    y_max: f64,
    has_components: bool,
    has_subtraction: bool,
    has_empty_component: bool,
}

impl OverviewGlyphBuilder {
    fn new() -> Self {
        Self {
            runs: Vec::new(),
            x_min: f64::INFINITY,
            y_min: f64::INFINITY,
            x_max: f64::NEG_INFINITY,
            y_max: f64::NEG_INFINITY,
            has_components: false,
            has_subtraction: false,
            has_empty_component: false,
        }
    }

    fn include_point(&mut self, x: f64, y: f64) {
        if x.is_finite() && y.is_finite() {
            self.x_min = self.x_min.min(x);
            self.y_min = self.y_min.min(y);
            self.x_max = self.x_max.max(x);
            self.y_max = self.y_max.max(y);
        }
    }

    fn push_bez_path(&mut self, bez: &kurbo::BezPath, fill_kind: u8, subtract: bool) {
        let bbox = bez.bounding_box();
        if bbox.min_x().is_finite()
            && bbox.min_y().is_finite()
            && bbox.max_x().is_finite()
            && bbox.max_y().is_finite()
        {
            self.include_point(bbox.min_x(), bbox.min_y());
            self.include_point(bbox.max_x(), bbox.max_y());
        }
        if subtract {
            self.has_subtraction = true;
        }
        let run_flags = (fill_kind & 0b11)
            | if subtract {
                OVERVIEW_RUN_SUBTRACT_BIT
            } else {
                0
            };
        // Merge consecutive non-subtracting contours of the same fill kind into one Path2D run.
        let can_merge = !subtract && self.runs.last().is_some_and(|last| last.flags == run_flags);
        if !can_merge {
            self.runs.push(OverviewContourRun {
                flags: run_flags,
                cmds: Vec::with_capacity(64),
            });
        }
        let Some(run) = self.runs.last_mut() else {
            return;
        };
        let cmds = &mut run.cmds;

        #[inline]
        fn canonical_f32_le_bytes(v: f64) -> [u8; 4] {
            let f = v as f32;
            (if f == 0.0 { 0.0_f32 } else { f }).to_le_bytes()
        }

        let mut emitted_close = false;
        for el in bez.elements() {
            match *el {
                PathEl::MoveTo(p) => {
                    cmds.push(OVERVIEW_CMD_MOVE_TO);
                    cmds.extend_from_slice(&canonical_f32_le_bytes(p.x));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(p.y));
                }
                PathEl::LineTo(p) => {
                    cmds.push(OVERVIEW_CMD_LINE_TO);
                    cmds.extend_from_slice(&canonical_f32_le_bytes(p.x));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(p.y));
                }
                PathEl::QuadTo(c, p) => {
                    cmds.push(OVERVIEW_CMD_QUAD_TO);
                    cmds.extend_from_slice(&canonical_f32_le_bytes(c.x));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(c.y));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(p.x));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(p.y));
                }
                PathEl::CurveTo(c1, c2, p) => {
                    cmds.push(OVERVIEW_CMD_CURVE_TO);
                    cmds.extend_from_slice(&canonical_f32_le_bytes(c1.x));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(c1.y));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(c2.x));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(c2.y));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(p.x));
                    cmds.extend_from_slice(&canonical_f32_le_bytes(p.y));
                }
                PathEl::ClosePath => {
                    cmds.push(OVERVIEW_CMD_CLOSE_PATH);
                    emitted_close = true;
                }
            }
        }
        if !emitted_close {
            cmds.push(OVERVIEW_CMD_CLOSE_PATH);
        }
    }

    fn encode_record(&self, glyph_name: &str, width: f32) -> Vec<u8> {
        #[inline]
        fn canonical_f32_bytes(v: f32) -> [u8; 4] {
            (if v == 0.0 { 0.0_f32 } else { v }).to_le_bytes()
        }
        let name_bytes = glyph_name.as_bytes();
        let total_cmd_bytes: usize = self.runs.iter().map(|r| 5 + r.cmds.len()).sum();
        let mut out = Vec::with_capacity(2 + name_bytes.len() + 20 + 1 + 2 + total_cmd_bytes);
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(&canonical_f32_bytes(width));
        let (x_min, y_min, x_max, y_max) = if self.x_min.is_finite() {
            (
                self.x_min as f32,
                self.y_min as f32,
                self.x_max as f32,
                self.y_max as f32,
            )
        } else {
            (0.0f32, 0.0f32, 0.0f32, 0.0f32)
        };
        out.extend_from_slice(&canonical_f32_bytes(x_min));
        out.extend_from_slice(&canonical_f32_bytes(y_min));
        out.extend_from_slice(&canonical_f32_bytes(x_max));
        out.extend_from_slice(&canonical_f32_bytes(y_max));

        let mut flags = 0u8;
        if self.has_components {
            flags |= OVERVIEW_GLYPH_FLAG_HAS_COMPONENTS;
        }
        if self.has_subtraction {
            flags |= OVERVIEW_GLYPH_FLAG_HAS_SUBTRACTION;
        }
        if self.has_empty_component {
            flags |= OVERVIEW_GLYPH_FLAG_HAS_EMPTY_COMPONENT;
        }
        out.push(flags);

        let run_count = self.runs.len().min(u16::MAX as usize);
        out.extend_from_slice(&(run_count as u16).to_le_bytes());
        for run in self.runs.iter().take(run_count) {
            out.push(run.flags);
            out.extend_from_slice(&(run.cmds.len() as u32).to_le_bytes());
            out.extend_from_slice(&run.cmds);
        }
        out
    }
}

fn component_fill_kind(component: &babelfont::Component, inherited_fill: u8) -> u8 {
    if inherited_fill != OVERVIEW_FILL_PATH {
        return inherited_fill;
    }
    let is_auto = component
        .format_specific
        .get(GLYPHS_COMPONENT_ALIGNMENT_KEY)
        .and_then(|v| v.as_i64())
        == Some(1);
    if is_auto {
        OVERVIEW_FILL_AUTO
    } else {
        OVERVIEW_FILL_MANUAL
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_overview_binary_shapes(
    font: &babelfont::Font,
    layer: &Layer,
    location: &DesignLocation,
    layer_cache: &RefCell<HashMap<String, Arc<Layer>>>,
    affine: Affine,
    fill_kind: u8,
    visited: &mut HashSet<SmolStr>,
    depth: u8,
    builder: &mut OverviewGlyphBuilder,
) -> usize {
    if depth > 16 {
        return 0;
    }
    let mut emitted_contours = 0usize;
    for shape in &layer.shapes {
        match shape {
            Shape::Path(path) => {
                // CW-101: Expand stroked paths (both open and closed) before filtering
                // out unclosed paths, applying `affine` after component-local expansion.
                let subtract = babelfont::filters::path_is_subtraction(path);
                if let Ok(Some(expanded)) =
                    counterpunch_core::expand_strokes::expand_stroked_path(path)
                {
                    for exp_path in &expanded {
                        if let Ok(mut bez) = exp_path.to_kurbo() {
                            if affine != Affine::IDENTITY {
                                bez.apply_affine(affine);
                            }
                            builder.push_bez_path(&bez, fill_kind, subtract);
                            emitted_contours += 1;
                        }
                    }
                    continue;
                }
                if !path.closed || path.nodes.is_empty() {
                    continue;
                }
                if let Ok(mut bez) = path.to_kurbo() {
                    if affine != Affine::IDENTITY {
                        bez.apply_affine(affine);
                    }
                    builder.push_bez_path(&bez, fill_kind, subtract);
                    emitted_contours += 1;
                }
            }
            Shape::FormatSpecific(_) => {}
            Shape::Component(component) => {
                builder.has_components = true;
                let child_affine = affine * component.transform.as_affine();
                let child_fill = component_fill_kind(component, fill_kind);
                let Some(child_count) = with_resolved_component_layer(
                    font,
                    &component.reference,
                    location,
                    layer_cache,
                    visited,
                    |lookup, visited| match lookup {
                        Ok((ref_layer, _)) => collect_overview_binary_shapes(
                            font,
                            &ref_layer,
                            location,
                            layer_cache,
                            child_affine,
                            child_fill,
                            visited,
                            depth + 1,
                            builder,
                        ),
                        Err(_) => 0,
                    },
                ) else {
                    continue;
                };
                if child_count == 0 {
                    builder.has_empty_component = true;
                } else {
                    emitted_contours += child_count;
                }
            }
        }
    }
    emitted_contours
}

/// Compact binary overview outline batch encoder: walks each glyph and its
/// components once in Rust, merges adjacent non-subtracting contours of the
/// same fill kind, and returns a single packed `Vec<u8>` ready for zero-copy
/// `Transferable` handoff to the main thread.
#[cfg(test)]
pub fn get_glyphs_overview_binary(
    font: &babelfont::Font,
    glyph_names: &[String],
    location_json: &str,
) -> Result<Vec<u8>, JsValue> {
    get_glyphs_overview_binary_with_loader(glyph_names, location_json, |_| Ok(font))
}

pub fn get_glyphs_overview_binary_lazy<F>(
    glyph_names: &[String],
    location_json: &str,
    load_font: F,
) -> Result<Vec<u8>, JsValue>
where
    F: FnOnce(&[String]) -> Result<Arc<babelfont::Font>, JsValue>,
{
    get_glyphs_overview_binary_with_loader(glyph_names, location_json, load_font)
}

fn assemble_overview_binary_packet(
    glyph_names: &[String],
    records: &HashMap<String, Vec<u8>>,
) -> Vec<u8> {
    let mut total_bytes = 4usize;
    let mut ordered_count = 0u32;
    for glyph_name in glyph_names {
        if let Some(record) = records.get(glyph_name) {
            total_bytes += record.len();
            ordered_count += 1;
        }
    }
    let mut packet = Vec::with_capacity(total_bytes);
    packet.extend_from_slice(&ordered_count.to_le_bytes());
    for glyph_name in glyph_names {
        if let Some(record) = records.get(glyph_name) {
            packet.extend_from_slice(record);
        }
    }
    packet
}

fn get_glyphs_overview_binary_with_loader<R, F>(
    glyph_names: &[String],
    location_json: &str,
    load_font: F,
) -> Result<Vec<u8>, JsValue>
where
    R: Deref<Target = babelfont::Font>,
    F: FnOnce(&[String]) -> Result<R, JsValue>,
{
    resolve_cached_glyph_batch(
        &OVERVIEW_BINARY_CACHE,
        MAX_OVERVIEW_BINARY_CACHE_ENTRIES,
        glyph_names,
        location_json,
        || 0u32.to_le_bytes().to_vec(),
        |cache, normalized| cache.location_json == normalized,
        |normalized| OverviewBinaryCache {
            location_json: normalized.to_string(),
            records: HashMap::new(),
            order: VecDeque::new(),
        },
        assemble_overview_binary_packet,
        load_font,
        false,
        |font, glyph_name, layer, design_location, layer_cache, has_components, visited| {
            let mut builder = OverviewGlyphBuilder::new();
            if has_components {
                visited.clear();
                visited.insert(SmolStr::from(glyph_name));
            }
            collect_overview_binary_shapes(
                font,
                layer,
                design_location,
                layer_cache,
                Affine::IDENTITY,
                OVERVIEW_FILL_PATH,
                visited,
                0,
                &mut builder,
            );
            Ok(builder.encode_record(glyph_name, layer.width))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m8_interpolate_error_preserves_existing_layer_cache() {
        clear_outline_cache();

        let location_json = "{}";
        let cache_key = layer_cache_key(location_json, false, "");
        {
            let mut guard = LAYER_CACHE.lock().unwrap();
            let mut layers = HashMap::new();
            layers.insert("A".to_string(), Arc::new(babelfont::Layer::default()));
            let mut order = VecDeque::new();
            order.push_back("A".to_string());
            *guard = Some(LayerCache {
                cache_key: cache_key.clone(),
                layers,
                order,
            });
        }

        // Empty font: interpolating "missing_glyph" returns Err.
        let empty_font = babelfont::Font::new();
        let result = interpolate_glyph_json_cached_for_domain_inner(
            &empty_font,
            "missing_glyph",
            location_json,
            false,
            "",
        );
        assert!(result.is_err(), "missing glyph should return Err");

        let guard = LAYER_CACHE.lock().unwrap();
        let cached = guard
            .as_ref()
            .expect("LAYER_CACHE must remain populated after error");
        assert!(
            cached.layers.contains_key("A"),
            "existing LAYER_CACHE entry 'A' must not be dropped when another glyph fails"
        );
        drop(guard);
        clear_outline_cache();
    }

    #[test]
    fn m15_flatten_cyclic_components_terminates_without_stack_overflow() {
        let mut font = babelfont::Font::new();
        font.masters.push(babelfont::Master::new(
            "Regular",
            "m0",
            DesignLocation::new(),
        ));

        let mut g_a = babelfont::Glyph::new("A");
        let mut l_a = babelfont::Layer::new(500.0);
        l_a.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        l_a.shapes.push(Shape::Component(babelfont::Component {
            reference: "B".into(),
            ..Default::default()
        }));
        g_a.layers.push(l_a.clone());

        let mut g_b = babelfont::Glyph::new("B");
        let mut l_b = babelfont::Layer::new(500.0);
        l_b.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        l_b.shapes.push(Shape::Component(babelfont::Component {
            reference: "A".into(),
            ..Default::default()
        }));
        g_b.layers.push(l_b);

        font.glyphs.push(g_a);
        font.glyphs.push(g_b);

        let layer_cache = RefCell::new(HashMap::new());
        let mut visited = HashSet::new();
        visited.insert(SmolStr::from("A"));
        let (shapes, _, _) = flatten_layer_components_cached(
            &font,
            &l_a,
            &DesignLocation::new(),
            &layer_cache,
            &mut visited,
            0,
        )
        .expect("cyclic components must terminate cleanly");
        assert!(shapes.is_empty());
    }

    #[test]
    fn m15_outline_cache_keys_on_flatten_components_flag() {
        clear_outline_cache();

        let mut font = babelfont::Font::new();
        let master = babelfont::Master::new("Regular", "m0", DesignLocation::new());
        font.masters.push(master);

        let mut base = babelfont::Glyph::new("base");
        let mut base_layer = babelfont::Layer::new(500.0);
        base_layer.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        base_layer.shapes.push(Shape::Path(babelfont::Path {
            closed: true,
            nodes: vec![
                Node {
                    x: 0.0,
                    y: 0.0,
                    nodetype: babelfont::NodeType::Line,
                    ..Default::default()
                },
                Node {
                    x: 100.0,
                    y: 0.0,
                    nodetype: babelfont::NodeType::Line,
                    ..Default::default()
                },
                Node {
                    x: 50.0,
                    y: 100.0,
                    nodetype: babelfont::NodeType::Line,
                    ..Default::default()
                },
            ],
            ..Default::default()
        }));
        base.layers.push(base_layer);

        let mut comp = babelfont::Glyph::new("comp");
        let mut comp_layer = babelfont::Layer::new(500.0);
        comp_layer.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        comp_layer
            .shapes
            .push(Shape::Component(babelfont::Component {
                reference: "base".into(),
                ..Default::default()
            }));
        comp.layers.push(comp_layer);

        font.glyphs.push(base);
        font.glyphs.push(comp);

        let flattened_json = get_glyphs_outlines(&font, &["comp".to_string()], "{}", true).unwrap();
        let flattened: Vec<JsonValue> = serde_json::from_str(&flattened_json).unwrap();
        assert!(
            flattened[0]["shapes"][0].get("nodes").is_some(),
            "flattened mode must return path nodes"
        );

        let unflattened_json =
            get_glyphs_outlines(&font, &["comp".to_string()], "{}", false).unwrap();
        let unflattened: Vec<JsonValue> = serde_json::from_str(&unflattened_json).unwrap();
        assert_eq!(
            unflattened[0]["shapes"][0]
                .get("reference")
                .and_then(|v| v.as_str()),
            Some("base"),
            "non-flattened mode must not receive cached flattened shapes"
        );

        clear_outline_cache();
    }

    #[test]
    fn m16_get_glyphs_outlines_empty_location_uses_mapped_default_designspace() {
        clear_outline_cache();

        let mut font = babelfont::Font::new();
        let wght = babelfont::Tag::new(b"wght");
        let mut axis = babelfont::Axis::new("Weight".to_string(), wght);
        axis.min = Some(fontdrasil::coords::UserCoord::new(100.0));
        axis.default = Some(fontdrasil::coords::UserCoord::new(400.0));
        axis.max = Some(fontdrasil::coords::UserCoord::new(900.0));
        // Non-identity user->design map: user 400 maps to design 40 (not 400!).
        axis.map = Some(vec![
            (
                fontdrasil::coords::UserCoord::new(100.0),
                fontdrasil::coords::DesignCoord::new(0.0),
            ),
            (
                fontdrasil::coords::UserCoord::new(400.0),
                fontdrasil::coords::DesignCoord::new(40.0),
            ),
            (
                fontdrasil::coords::UserCoord::new(900.0),
                fontdrasil::coords::DesignCoord::new(100.0),
            ),
        ]);
        font.axes.push(axis);

        let mut m0 = babelfont::Master::new(
            "Light",
            "m0",
            DesignLocation::from(vec![(wght, fontdrasil::coords::DesignCoord::new(0.0))]),
        );
        m0.id = "m0".to_string();
        let mut m1 = babelfont::Master::new(
            "Regular",
            "m1",
            DesignLocation::from(vec![(wght, fontdrasil::coords::DesignCoord::new(40.0))]),
        );
        m1.id = "m1".to_string();
        let mut m2 = babelfont::Master::new(
            "Bold",
            "m2",
            DesignLocation::from(vec![(wght, fontdrasil::coords::DesignCoord::new(100.0))]),
        );
        m2.id = "m2".to_string();
        font.masters.push(m0);
        font.masters.push(m1);
        font.masters.push(m2);

        let mut g = babelfont::Glyph::new("A");
        let mut l0 = babelfont::Layer::new(400.0);
        l0.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        let mut l1 = babelfont::Layer::new(600.0);
        l1.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        let mut l2 = babelfont::Layer::new(900.0);
        l2.master = babelfont::LayerType::DefaultForMaster("m2".to_string());
        g.layers.push(l0);
        g.layers.push(l1);
        g.layers.push(l2);
        font.glyphs.push(g);

        let json = get_glyphs_outlines(&font, &["A".to_string()], "{}", true).unwrap();
        let results: Vec<JsonValue> = serde_json::from_str(&json).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(
            results[0]["width"].as_f64(),
            Some(600.0),
            "empty location must interpolate at mapped default designspace (40 -> width 600), not raw UserCoord 400"
        );

        clear_outline_cache();
    }

    #[test]
    fn m16_get_glyphs_overview_binary_lazy_skips_loader_on_full_cache_hit() {
        clear_outline_cache();

        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "m0", DesignLocation::new());
        master.id = "m0".to_string();
        font.masters.push(master);

        let mut glyph = babelfont::Glyph::new("A");
        let mut layer = babelfont::Layer::new(500.0);
        layer.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        glyph.layers.push(layer);
        font.glyphs.push(glyph);

        let mut loads = 0usize;
        let first = get_glyphs_overview_binary_lazy(&["A".to_string()], "{}", |_| {
            loads += 1;
            Ok(Arc::new(font.clone()))
        })
        .unwrap();
        assert_eq!(loads, 1);

        let second = get_glyphs_overview_binary_lazy(&["A".to_string()], "{}", |_| {
            loads += 1;
            panic!("loader must not be invoked on a 100% OVERVIEW_BINARY_CACHE hit");
        })
        .unwrap();
        assert_eq!(loads, 1);
        assert_eq!(first, second);

        clear_outline_cache();
    }

    #[test]
    fn m17_clear_outline_cache_for_glyph_prunes_lru_order_queues() {
        clear_outline_cache();

        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "m0", DesignLocation::new());
        master.id = "m0".to_string();
        font.masters.push(master);

        let mut glyph = babelfont::Glyph::new("A");
        let mut layer = babelfont::Layer::new(500.0);
        layer.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        glyph.layers.push(layer);
        font.glyphs.push(glyph);

        let names = vec!["A".to_string()];
        let _ = get_glyphs_outlines(&font, &names, "{}", true).unwrap();
        let _ = get_glyphs_overview_binary(&font, &names, "{}").unwrap();

        clear_outline_cache_for_glyph("A");

        {
            let guard = OUTLINE_CACHE.lock().unwrap();
            let cache = guard.as_ref().unwrap();
            assert!(!cache.results.contains_key("A"));
            assert!(!cache.order.iter().any(|n| n == "A"));
        }
        {
            let guard = OVERVIEW_BINARY_CACHE.lock().unwrap();
            let cache = guard.as_ref().unwrap();
            assert!(!cache.records.contains_key("A"));
            assert!(!cache.order.iter().any(|n| n == "A"));
        }
        {
            let guard = LAYER_CACHE.lock().unwrap();
            let cache = guard.as_ref().unwrap();
            assert!(!cache.layers.contains_key("A"));
            assert!(!cache.order.iter().any(|n| n == "A"));
        }

        clear_outline_cache();
    }

    #[test]
    fn m17_overview_binary_stops_cyclic_components_in_linear_time() {
        clear_outline_cache();

        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "m0", DesignLocation::new());
        master.id = "m0".to_string();
        font.masters.push(master);

        let make_cyclic = |name: &str, ref1: &str, ref2: &str| {
            let mut g = babelfont::Glyph::new(name);
            let mut l = babelfont::Layer::new(500.0);
            l.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
            let mut p = babelfont::Path::default();
            p.closed = true;
            p.nodes = vec![
                Node {
                    x: 0.0,
                    y: 0.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    id: None,
                    format_specific: Default::default(),
                },
                Node {
                    x: 100.0,
                    y: 0.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    id: None,
                    format_specific: Default::default(),
                },
                Node {
                    x: 100.0,
                    y: 100.0,
                    nodetype: babelfont::NodeType::Line,
                    smooth: false,
                    id: None,
                    format_specific: Default::default(),
                },
            ];
            l.shapes.push(Shape::Path(p));
            l.shapes.push(Shape::Component(babelfont::Component {
                reference: ref1.into(),
                ..Default::default()
            }));
            l.shapes.push(Shape::Component(babelfont::Component {
                reference: ref2.into(),
                ..Default::default()
            }));
            g.layers.push(l);
            g
        };

        // Two mutual component refs each: without a visited set this would recurse 2^16 times.
        font.glyphs.push(make_cyclic("A", "B", "B"));
        font.glyphs.push(make_cyclic("B", "A", "A"));

        let packet = get_glyphs_overview_binary(&font, &["A".to_string()], "{}").unwrap();
        assert!(
            packet.len() < 4096,
            "cyclic components must terminate immediately via visited set, got {} bytes",
            packet.len()
        );

        clear_outline_cache();
    }

    #[test]
    fn m18_removing_last_component_prunes_stale_reverse_dependency_edge() {
        clear_outline_cache();

        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "m0", DesignLocation::new());
        master.id = "m0".to_string();
        font.masters.push(master);

        let mut base = babelfont::Glyph::new("A");
        let mut l_a = babelfont::Layer::new(500.0);
        l_a.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        base.layers.push(l_a);

        let mut comp = babelfont::Glyph::new("Aacute");
        let mut l_comp = babelfont::Layer::new(500.0);
        l_comp.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        l_comp.shapes.push(Shape::Component(babelfont::Component {
            reference: "A".into(),
            ..Default::default()
        }));
        comp.layers.push(l_comp);

        font.glyphs.push(base);
        font.glyphs.push(comp);

        // Fetch Aacute while it references A -> records reverse edge A -> Aacute.
        let _ = get_glyphs_overview_binary(&font, &["Aacute".to_string()], "{}").unwrap();
        {
            let deps = COMPONENT_DEPENDENTS.lock().unwrap();
            assert!(
                deps.as_ref()
                    .and_then(|m| m.get("A"))
                    .is_some_and(|set| set.contains("Aacute")),
                "initial composite fetch must record A -> Aacute reverse dependency"
            );
        }

        // Remove Aacute's last component and invalidate Aacute.
        font.glyphs.get_mut("Aacute").unwrap().layers[0]
            .shapes
            .clear();
        clear_outline_cache_for_glyph("Aacute");

        // Re-fetch path-only Aacute (fast-path skips COMPONENT_DEPENDENTS lock).
        let _ = get_glyphs_overview_binary(&font, &["Aacute".to_string()], "{}").unwrap();
        {
            let deps = COMPONENT_DEPENDENTS.lock().unwrap();
            assert!(
                !deps
                    .as_ref()
                    .and_then(|m| m.get("A"))
                    .is_some_and(|set| set.contains("Aacute")),
                "removing Aacute's last component must not leave a stale A -> Aacute edge"
            );
        }

        clear_outline_cache();
    }

    #[test]
    fn m18_interpolate_vertical_metrics_batches_shared_locations() {
        let mut font = babelfont::Font::new();
        let wght = babelfont::Tag::new(b"wght");
        let mut axis = babelfont::Axis::new("Weight".to_string(), wght);
        axis.min = Some(fontdrasil::coords::UserCoord::new(400.0));
        axis.default = Some(fontdrasil::coords::UserCoord::new(400.0));
        axis.max = Some(fontdrasil::coords::UserCoord::new(700.0));
        font.axes.push(axis);

        let mut m0 = babelfont::Master::new(
            "Regular",
            "m0",
            DesignLocation::from(vec![(wght, fontdrasil::coords::DesignCoord::new(400.0))]),
        );
        m0.metrics.insert(babelfont::MetricType::Ascender, 800);
        m0.metrics.insert(babelfont::MetricType::Descender, -200);
        m0.metrics.insert(babelfont::MetricType::WinDescent, 200);
        m0.metrics.insert(
            babelfont::MetricType::Custom("CustomMetric".to_string()),
            100,
        );

        let mut m1 = babelfont::Master::new(
            "Bold",
            "m1",
            DesignLocation::from(vec![(wght, fontdrasil::coords::DesignCoord::new(700.0))]),
        );
        m1.metrics.insert(babelfont::MetricType::Ascender, 900);
        m1.metrics.insert(babelfont::MetricType::Descender, -240);
        m1.metrics.insert(babelfont::MetricType::WinDescent, 240);
        // CustomMetric intentionally absent in m1 (single-location metric).
        font.masters.push(m0);
        font.masters.push(m1);

        let mid = DesignLocation::from(vec![(wght, fontdrasil::coords::DesignCoord::new(550.0))]);
        let metrics = interpolate_vertical_metrics(&font, &mid, false).unwrap();
        assert_eq!(metrics["Ascender"].as_f64(), Some(850.0));
        assert_eq!(metrics["Descender"].as_f64(), Some(-220.0));
        assert_eq!(metrics["WinDescent"].as_f64(), Some(-220.0));
        assert_eq!(metrics["CustomMetric"].as_f64(), Some(100.0));
    }

    #[test]
    fn m21_record_component_dependencies_ignores_background_layers() {
        clear_outline_cache();

        let mut font = babelfont::Font::new();
        let mut nested = babelfont::Glyph::new("Nested");
        let mut nested_bg = babelfont::Layer::new(500.0);
        nested_bg.is_background = true;
        nested_bg
            .shapes
            .push(Shape::Component(babelfont::Component {
                reference: "BgOnly".into(),
                ..Default::default()
            }));
        let mut nested_fg = babelfont::Layer::new(500.0);
        nested_fg
            .shapes
            .push(Shape::Component(babelfont::Component {
                reference: "FgBase".into(),
                ..Default::default()
            }));
        nested.layers.push(nested_bg);
        nested.layers.push(nested_fg);
        font.glyphs.push(nested);

        let mut root_layer = babelfont::Layer::new(500.0);
        root_layer
            .shapes
            .push(Shape::Component(babelfont::Component {
                reference: "Nested".into(),
                ..Default::default()
            }));

        record_component_dependencies(&font, &root_layer, "Root");

        let deps = COMPONENT_DEPENDENTS.lock().unwrap();
        let dep_map = deps.as_ref().expect("COMPONENT_DEPENDENTS populated");
        assert!(dep_map.contains_key("Nested"));
        assert!(dep_map.contains_key("FgBase"));
        assert!(
            !dep_map.contains_key("BgOnly"),
            "background-layer components must not register reverse dependencies"
        );
        drop(deps);
        clear_outline_cache();
    }

    #[test]
    fn m27_clear_outline_cache_for_glyphs_batches_transitive_dependents() {
        clear_outline_cache();

        {
            let mut deps = COMPONENT_DEPENDENTS.lock().unwrap();
            let map = deps.get_or_insert_with(HashMap::new);
            map.insert("A".to_string(), HashSet::from(["Aacute".to_string()]));
            map.insert(
                "Aacute".to_string(),
                HashSet::from(["Aacute.ss01".to_string()]),
            );
            map.insert("B".to_string(), HashSet::from(["Bhook".to_string()]));
        }
        {
            let mut cache = OUTLINE_CACHE.lock().unwrap();
            let mut results = HashMap::new();
            let mut order = VecDeque::new();
            for name in ["A", "Aacute", "Aacute.ss01", "B", "Bhook", "C"] {
                results.insert(
                    name.to_string(),
                    serde_json::json!({ "name": name }).to_string(),
                );
                order.push_back(name.to_string());
            }
            *cache = Some(OutlineCache {
                location_json: "{}".to_string(),
                flatten_components: true,
                results,
                order,
            });
        }

        // Duplicate "A" plus "B" in one batch should evict A, Aacute, Aacute.ss01, B, Bhook,
        // while keeping unrelated "C" intact.
        clear_outline_cache_for_glyphs(["A", "A", "B"]);

        {
            let cache = OUTLINE_CACHE.lock().unwrap();
            let c = cache.as_ref().expect("OUTLINE_CACHE retained");
            assert!(c.results.contains_key("C"));
            assert_eq!(c.results.len(), 1);
            assert_eq!(c.order.len(), 1);
            assert_eq!(c.order[0], "C");
        }
        clear_outline_cache();
    }

    #[test]
    fn m28_empty_glyph_names_short_circuit_without_loading_font() {
        clear_outline_cache();
        let json = get_glyphs_outlines_with_loader::<&babelfont::Font, _>(&[], "{}", true, |_| {
            panic!("load_font must not be called for empty glyph_names")
        })
        .expect("empty glyph_names should return empty JSON array");
        assert_eq!(json, "[]");

        let binary =
            get_glyphs_overview_binary_with_loader::<&babelfont::Font, _>(&[], "{}", |_| {
                panic!("load_font must not be called for empty glyph_names")
            })
            .expect("empty glyph_names should return empty binary header");
        assert_eq!(binary, 0u32.to_le_bytes().to_vec());
    }

    #[test]
    fn m29_non_flattened_bounds_match_flattened_bounds_for_nested_composites() {
        clear_outline_cache();

        let mut font = babelfont::Font::new();
        font.masters.push(babelfont::Master::new(
            "Regular",
            "m0",
            DesignLocation::new(),
        ));

        let mut base = babelfont::Glyph::new("base");
        let mut base_layer = babelfont::Layer::new(500.0);
        base_layer.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        base_layer.shapes.push(Shape::Path(babelfont::Path {
            nodes: vec![
                Node {
                    x: 10.0,
                    y: 20.0,
                    nodetype: babelfont::NodeType::Line,
                    ..Default::default()
                },
                Node {
                    x: 110.0,
                    y: 20.0,
                    nodetype: babelfont::NodeType::Line,
                    ..Default::default()
                },
                Node {
                    x: 110.0,
                    y: 220.0,
                    nodetype: babelfont::NodeType::Line,
                    ..Default::default()
                },
                Node {
                    x: 10.0,
                    y: 220.0,
                    nodetype: babelfont::NodeType::Line,
                    ..Default::default()
                },
            ],
            closed: true,
            ..Default::default()
        }));
        base.layers.push(base_layer);

        let mut mid = babelfont::Glyph::new("mid");
        let mut mid_layer = babelfont::Layer::new(600.0);
        mid_layer.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        let mut mid_comp = babelfont::Component {
            reference: "base".into(),
            ..Default::default()
        };
        mid_comp.transform.translation = (50.0, 100.0);
        mid_layer.shapes.push(Shape::Component(mid_comp));
        mid.layers.push(mid_layer);

        let mut top = babelfont::Glyph::new("top");
        let mut top_layer = babelfont::Layer::new(700.0);
        top_layer.master = babelfont::LayerType::DefaultForMaster("m0".to_string());
        let mut top_comp = babelfont::Component {
            reference: "mid".into(),
            ..Default::default()
        };
        top_comp.transform.translation = (25.0, -40.0);
        top_layer.shapes.push(Shape::Component(top_comp));
        top.layers.push(top_layer);

        font.glyphs.push(base);
        font.glyphs.push(mid);
        font.glyphs.push(top);

        let flat_json = get_glyphs_outlines(&font, &["top".to_string()], "{}", true)
            .expect("flattened outlines");
        let unflat_json = get_glyphs_outlines(&font, &["top".to_string()], "{}", false)
            .expect("non-flattened outlines");

        let flat_val: JsonValue = serde_json::from_str(&flat_json).unwrap();
        let unflat_val: JsonValue = serde_json::from_str(&unflat_json).unwrap();
        assert_eq!(
            flat_val[0]["bounds"], unflat_val[0]["bounds"],
            "non-flattened zero-clone bounds must match flattened bounds"
        );
        assert_eq!(unflat_val[0]["bounds"]["xMin"].as_f64(), Some(85.0));
        assert_eq!(unflat_val[0]["bounds"]["yMin"].as_f64(), Some(80.0));
        assert_eq!(unflat_val[0]["bounds"]["xMax"].as_f64(), Some(185.0));
        assert_eq!(unflat_val[0]["bounds"]["yMax"].as_f64(), Some(280.0));
        clear_outline_cache();
    }

    #[test]
    fn m29_persist_layer_cache_preserves_order_on_hit_and_evicts_oldest_on_overflow() {
        clear_outline_cache();
        let key = layer_cache_key("{}", false, "");
        {
            let guard = LayerCacheGuard::take(&key);
            let mut layers = guard.layers.borrow_mut();
            layers.insert("g0".to_string(), Arc::new(Layer::default()));
            layers.insert("g1".to_string(), Arc::new(Layer::default()));
        }
        // Steady-state hit: no new entries inserted.
        {
            let guard = LayerCacheGuard::take(&key);
            assert_eq!(guard.initial_len, 2);
            assert!(guard.layers.borrow().contains_key("g0"));
        }
        {
            let cache_guard = LAYER_CACHE.lock().unwrap();
            let cache = cache_guard.as_ref().expect("LAYER_CACHE populated");
            assert_eq!(cache.layers.len(), 2);
            assert_eq!(cache.order.len(), 2);
        }
        // Overflow past MAX_LAYER_CACHE_ENTRIES: must evict down to cap.
        {
            let guard = LayerCacheGuard::take(&key);
            let mut layers = guard.layers.borrow_mut();
            for i in 2..=(MAX_LAYER_CACHE_ENTRIES + 5) {
                layers.insert(format!("g{i}"), Arc::new(Layer::default()));
            }
        }
        {
            let cache_guard = LAYER_CACHE.lock().unwrap();
            let cache = cache_guard.as_ref().expect("LAYER_CACHE populated");
            assert_eq!(cache.layers.len(), MAX_LAYER_CACHE_ENTRIES);
            assert_eq!(cache.order.len(), MAX_LAYER_CACHE_ENTRIES);
            assert!(!cache.layers.contains_key("g0"));
        }
        clear_outline_cache();
    }

    #[test]
    fn m31_record_component_dependencies_batch_tracks_shared_and_nested_composites() {
        clear_outline_cache();
        let mut font = babelfont::Font::new();

        let mut base = babelfont::Glyph::new("A");
        base.layers.push(Layer::new(500.0));
        font.glyphs.push(base);

        let mut mark = babelfont::Glyph::new("acute");
        mark.layers.push(Layer::new(0.0));
        font.glyphs.push(mark);

        let mut aacute = babelfont::Glyph::new("Aacute");
        let mut aacute_layer = Layer::new(500.0);
        aacute_layer
            .shapes
            .push(Shape::Component(babelfont::Component {
                reference: smol_str::SmolStr::from("A"),
                ..Default::default()
            }));
        aacute_layer
            .shapes
            .push(Shape::Component(babelfont::Component {
                reference: smol_str::SmolStr::from("acute"),
                ..Default::default()
            }));
        aacute.layers.push(aacute_layer.clone());
        font.glyphs.push(aacute);

        let mut nested = babelfont::Glyph::new("Aacute.ss01");
        let mut nested_layer = Layer::new(500.0);
        nested_layer
            .shapes
            .push(Shape::Component(babelfont::Component {
                reference: smol_str::SmolStr::from("Aacute"),
                ..Default::default()
            }));
        nested.layers.push(nested_layer.clone());
        font.glyphs.push(nested);

        record_component_dependencies_batch(
            &font,
            &[("Aacute", &aacute_layer), ("Aacute.ss01", &nested_layer)],
        );

        let deps = COMPONENT_DEPENDENTS.lock().unwrap();
        let dep_map = deps.as_ref().expect("COMPONENT_DEPENDENTS populated");
        assert!(dep_map["A"].contains("Aacute"));
        assert!(dep_map["acute"].contains("Aacute"));
        assert!(dep_map["Aacute"].contains("Aacute.ss01"));
        drop(deps);

        clear_outline_cache();
    }

    #[test]
    fn m32_record_component_dependencies_batch_tracks_new_nested_component_and_threshold() {
        clear_outline_cache();
        let mut font = babelfont::Font::new();
        for name in ["A", "C", "B", "D"] {
            font.glyphs.push(babelfont::Glyph::new(name));
        }
        // Initially B references A, D references B.
        let mut b_layer = Layer::new(500.0);
        b_layer.shapes.push(Shape::Component(babelfont::Component {
            reference: smol_str::SmolStr::from("A"),
            ..Default::default()
        }));
        font.glyphs.get_mut("B").unwrap().layers.push(b_layer);

        let mut d_layer = Layer::new(500.0);
        d_layer.shapes.push(Shape::Component(babelfont::Component {
            reference: smol_str::SmolStr::from("B"),
            ..Default::default()
        }));
        font.glyphs
            .get_mut("D")
            .unwrap()
            .layers
            .push(d_layer.clone());

        record_component_dependencies_batch(&font, &[("D", &d_layer)]);
        {
            let deps = COMPONENT_DEPENDENTS.lock().unwrap();
            let dep_map = deps.as_ref().unwrap();
            assert!(dep_map["B"].contains("D"));
            assert!(dep_map["A"].contains("B"));
        }

        // Now B gains a new component C while B is already a key in dep_map;
        // re-recording D must still descend into B and record C -> B.
        font.glyphs.get_mut("B").unwrap().layers[0]
            .shapes
            .push(Shape::Component(babelfont::Component {
                reference: smol_str::SmolStr::from("C"),
                ..Default::default()
            }));
        record_component_dependencies_batch(&font, &[("D", &d_layer)]);
        {
            let deps = COMPONENT_DEPENDENTS.lock().unwrap();
            let dep_map = deps.as_ref().unwrap();
            assert!(
                dep_map.get("C").is_some_and(|set| set.contains("B")),
                "newly added component C on existing composite B must be recorded"
            );
        }

        // Also exercise the above-threshold HashMap index path (>= 8 lookups).
        let mut many_layer = Layer::new(500.0);
        for i in 0..10 {
            let name = format!("base_{i}");
            font.glyphs.push(babelfont::Glyph::new(&name));
            many_layer
                .shapes
                .push(Shape::Component(babelfont::Component {
                    reference: smol_str::SmolStr::from(name),
                    ..Default::default()
                }));
        }
        record_component_dependencies_batch(&font, &[("many", &many_layer)]);
        {
            let deps = COMPONENT_DEPENDENTS.lock().unwrap();
            let dep_map = deps.as_ref().unwrap();
            for i in 0..10 {
                assert!(dep_map[&format!("base_{i}")].contains("many"));
            }
        }
        clear_outline_cache();
    }

    #[test]
    fn m37_outline_cache_hit_matches_miss_and_reports_memory_stats() {
        clear_outline_cache();
        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "M1", DesignLocation::new());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        font.masters.push(master);
        let mut glyph = babelfont::Glyph::new("A");
        let mut layer = Layer::new(600.0);
        layer.id = Some("M1".to_string());
        layer.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        glyph.layers.push(layer);
        font.glyphs.push(glyph);

        let names = vec!["A".to_string()];
        let miss_json = get_glyphs_outlines(&font, &names, "{}", true).unwrap();
        let hit_json = get_glyphs_outlines_lazy(&names, "{}", true, |_| {
            panic!("loader must not be invoked on 100% OUTLINE_CACHE hit");
        })
        .unwrap();
        assert_eq!(miss_json, hit_json);
        let parsed: Vec<JsonValue> = serde_json::from_str(&hit_json).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["name"], "A");

        let (outline_bytes, outline_entries, _, _) = outline_cache_memory_stats();
        assert_eq!(outline_entries, 1);
        assert!(outline_bytes > 0);
        clear_outline_cache();
    }

    #[test]
    fn cw53_in_flight_invalidation_skips_persisting_stale_outline_and_layer_cache() {
        clear_outline_cache();
        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "M1", DesignLocation::new());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        font.masters.push(master);
        let mut glyph = babelfont::Glyph::new("A");
        let mut layer = Layer::new(600.0);
        layer.id = Some("M1".to_string());
        layer.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
        glyph.layers.push(layer);
        font.glyphs.push(glyph);

        let names = vec!["A".to_string()];
        // Simulate a concurrent invalidation occurring while `load_font` is running.
        let font_arc = Arc::new(font);
        let json = get_glyphs_outlines_lazy(&names, "{}", true, |_| {
            clear_outline_cache();
            Ok(Arc::clone(&font_arc))
        })
        .expect("caller still receives computed results");
        let parsed: Vec<JsonValue> = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["name"], "A");

        // Stale results must NOT have been persisted into OUTLINE_CACHE or LAYER_CACHE.
        let (_, outline_entries, _, layer_entries) = outline_cache_memory_stats();
        assert_eq!(outline_entries, 0, "CW-53: stale outline must not be persisted");
        assert_eq!(layer_entries, 0, "CW-53: stale layer must not be persisted");
        clear_outline_cache();
    }

    #[test]
    fn cw70_stale_partial_miss_batch_still_returns_already_cached_glyphs() {
        clear_outline_cache();
        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "M1", DesignLocation::new());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        font.masters.push(master);
        for name in ["A", "B", "C"] {
            let mut glyph = babelfont::Glyph::new(name);
            let mut layer = Layer::new(600.0);
            layer.id = Some("M1".to_string());
            layer.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
            glyph.layers.push(layer);
            font.glyphs.push(glyph);
        }

        // Warm OUTLINE_CACHE with A.
        let _ = get_glyphs_outlines(&font, &["A".to_string()], "{}", true).unwrap();

        // Request [A, B]: A is cached, B is missing. While loading B, invalidate unrelated glyph C
        // (bumping OUTLINE_CACHE_EPOCH while leaving A in the location-matching cache!).
        let font_arc = Arc::new(font);
        let json = get_glyphs_outlines_lazy(
            &["A".to_string(), "B".to_string()],
            "{}",
            true,
            |_| {
                clear_outline_cache_for_glyphs(["C"]);
                Ok(Arc::clone(&font_arc))
            },
        )
        .expect("partial-miss batch succeeds");
        let parsed: Vec<JsonValue> = serde_json::from_str(&json).unwrap();
        let returned_names: Vec<&str> = parsed
            .iter()
            .filter_map(|v| v.get("name").and_then(|n| n.as_str()))
            .collect();
        assert_eq!(
            returned_names,
            vec!["A", "B"],
            "CW-70: stale partial-miss batch must return BOTH cached A and newly computed B"
        );
        clear_outline_cache();
    }

    #[test]
    fn cw101_collect_overview_binary_shapes_expands_open_and_closed_stroked_paths() {
        let mut font = babelfont::Font::new();
        let mut master = babelfont::Master::new("Regular", "M1", DesignLocation::new());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        font.masters.push(master);

        let make_stroked = |closed: bool| {
            let mut p = babelfont::Path {
                nodes: vec![
                    babelfont::Node {
                        x: 50.0,
                        y: 50.0,
                        nodetype: babelfont::NodeType::Move,
                        smooth: false,
                        id: None,
                        format_specific: Default::default(),
                    },
                    babelfont::Node {
                        x: 250.0,
                        y: 50.0,
                        nodetype: babelfont::NodeType::Line,
                        smooth: false,
                        id: None,
                        format_specific: Default::default(),
                    },
                    babelfont::Node {
                        x: 250.0,
                        y: 250.0,
                        nodetype: babelfont::NodeType::Line,
                        smooth: false,
                        id: None,
                        format_specific: Default::default(),
                    },
                ],
                closed,
                ..Default::default()
            };
            p.format_specific.insert(
                "com.schriftgestalt.Glyphs.attr".to_string(),
                serde_json::json!({ "strokeWidth": 40 }),
            );
            p
        };

        for (name, closed) in [("open_stroke", false), ("closed_stroke", true)] {
            let mut layer = Layer::new(500.0);
            layer.id = Some("M1".to_string());
            layer.master = babelfont::LayerType::DefaultForMaster("M1".to_string());
            layer.shapes.push(Shape::Path(make_stroked(closed)));
            let layer_cache = RefCell::new(HashMap::new());
            let mut visited = HashSet::new();
            let mut builder = OverviewGlyphBuilder::new();
            let count = collect_overview_binary_shapes(
                &font,
                &layer,
                &DesignLocation::new(),
                &layer_cache,
                Affine::IDENTITY,
                0,
                &mut visited,
                0,
                &mut builder,
            );
            assert!(
                count > 0,
                "CW-101: stroked path ({name}, closed={closed}) must emit overview contours"
            );
        }
    }

    #[test]
    fn cw189_component_dependents_prune_preserves_multihop_and_resets_on_cap_overflow() {
        clear_outline_cache();
        // Seed live cache with only the leaf composite `C` (not intermediate `B`).
        {
            let mut cache = crate::lock_unpoisoned(&OUTLINE_CACHE);
            let mut results = HashMap::new();
            results.insert("C".to_string(), "{}".to_string());
            let mut order = VecDeque::new();
            order.push_back("C".to_string());
            *cache = Some(OutlineCache {
                location_json: "{}".to_string(),
                flatten_components: false,
                results,
                order,
            });
        }
        // Build a multi-hop chain A -> B -> C plus dead bases exceeding the cap,
        // and verify pruning keeps A -> B -> C while dropping dead entries.
        let mut font = babelfont::Font::new();
        font.glyphs.push(babelfont::Glyph::new("A"));
        let mut g_b = babelfont::Glyph::new("B");
        let mut l_b = Layer::new(500.0);
        l_b.shapes.push(Shape::Component(babelfont::Component {
            reference: SmolStr::new("A"),
            transform: Default::default(),
            location: Default::default(),
            id: None,
            format_specific: Default::default(),
        }));
        g_b.layers.push(l_b);
        font.glyphs.push(g_b);

        let mut l_c = Layer::new(500.0);
        l_c.shapes.push(Shape::Component(babelfont::Component {
            reference: SmolStr::new("B"),
            transform: Default::default(),
            location: Default::default(),
            id: None,
            format_specific: Default::default(),
        }));

        {
            let mut deps = crate::lock_unpoisoned(&COMPONENT_DEPENDENTS);
            let map = deps.get_or_insert_with(HashMap::new);
            map.entry("A".to_string()).or_default().insert("B".to_string());
            map.entry("B".to_string()).or_default().insert("C".to_string());
            for i in 0..=MAX_COMPONENT_DEPENDENTS_BASES {
                map.entry(format!("dead_base_{i}"))
                    .or_default()
                    .insert(format!("dead_dep_{i}"));
            }
        }
        record_component_dependencies_batch(&font, &[("C", &l_c)]);
        {
            let deps = crate::lock_unpoisoned(&COMPONENT_DEPENDENTS);
            let map = deps.as_ref().expect("dep map must exist");
            assert!(
                map.get("A").is_some_and(|s| s.contains("B")),
                "CW-189: multi-hop edge A -> B must survive pruning when C is live"
            );
            assert!(
                map.get("B").is_some_and(|s| s.contains("C")),
                "CW-189: leaf edge B -> C must survive pruning when C is live"
            );
            assert!(
                !map.contains_key("dead_base_0"),
                "CW-189: dead entries must be pruned"
            );
        }

        // Now make all MAX+1 bases live so pruning cannot reduce below cap -> full reset!
        {
            let mut cache = crate::lock_unpoisoned(&OUTLINE_CACHE);
            let c = cache.as_mut().unwrap();
            let mut deps = crate::lock_unpoisoned(&COMPONENT_DEPENDENTS);
            let map = deps.as_mut().unwrap();
            for i in 0..=MAX_COMPONENT_DEPENDENTS_BASES {
                let dep = format!("live_dep_{i}");
                c.results.insert(dep.clone(), "{}".to_string());
                map.entry(format!("live_base_{i}")).or_default().insert(dep);
            }
        }
        record_component_dependencies_batch(&font, &[("C", &l_c)]);
        assert!(
            crate::lock_unpoisoned(&OUTLINE_CACHE).is_none(),
            "CW-189: cap overflow after pruning must reset OUTLINE_CACHE together with COMPONENT_DEPENDENTS"
        );
        assert!(
            crate::lock_unpoisoned(&COMPONENT_DEPENDENTS).is_none(),
            "CW-189: cap overflow after pruning must reset COMPONENT_DEPENDENTS"
        );
    }

    #[test]
    fn cw242_overview_binary_canonicalizes_negative_zero() {
        let mut neg_path = kurbo::BezPath::new();
        neg_path.move_to((-0.0, -0.0));
        neg_path.line_to((419.0, -14.0));
        neg_path.line_to((-0.0, 525.0));
        neg_path.close_path();

        let mut pos_path = kurbo::BezPath::new();
        pos_path.move_to((0.0, 0.0));
        pos_path.line_to((419.0, -14.0));
        pos_path.line_to((0.0, 525.0));
        pos_path.close_path();

        let mut b_neg = OverviewGlyphBuilder::new();
        b_neg.push_bez_path(&neg_path, OVERVIEW_FILL_PATH, false);
        let bytes_neg = b_neg.encode_record("a", -0.0_f32);

        let mut b_pos = OverviewGlyphBuilder::new();
        b_pos.push_bez_path(&pos_path, OVERVIEW_FILL_PATH, false);
        let bytes_pos = b_pos.encode_record("a", 0.0_f32);

        assert_eq!(
            bytes_neg, bytes_pos,
            "CW-242: negative zero (-0.0) must encode identically to +0.0 in overview binary packets"
        );
    }
}
