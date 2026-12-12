//! Lossless, Copy-on-Write Rust-owned Babelfont document store (`RustDocStore`).
//!
//! Stores the live editor font document purely in Rust linear memory (WASM heap
//! in the browser / native heap in Node Jest), eliminating `this._data` in
//! `babelfont-model.ts` and `this._fontJson` in `patch-sync-engine.ts`.
//!
//! Every glyph is stored behind `Arc<serde_json::Value>`, so `copy_doc()` is
//! O(1) per glyph (sharing unchanged glyph outlines zero-copy) and mutating a
//! glyph clones only that single glyph via `Arc::make_mut`.

use serde::Deserialize;
use serde_json::{Map, Value};
use smol_str::SmolStr;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum PathSeg {
    Index(usize),
    Key(String),
}

#[derive(Debug, Clone)]
pub struct RustDoc {
    /// All top-level fields EXCEPT `"glyphs"`.
    pub meta: Arc<Map<String, Value>>,
    /// Ordered glyph records, each CoW-shared via `Arc`.
    pub glyphs: Vec<Arc<Value>>,
    /// First index of each glyph name in `glyphs`.
    pub glyph_index: HashMap<SmolStr, usize>,
    /// Monotonic revision counter bumped on every mutation.
    pub revision: u64,
}

impl RustDoc {
    pub fn from_json_str(json: &str) -> Result<Self, String> {
        let val: Value = serde_json::from_str(json)
            .map_err(|e| format!("Invalid font JSON: {e}"))?;
        Self::from_value(val)
    }

    pub fn from_value(val: Value) -> Result<Self, String> {
        let mut map = match val {
            Value::Object(m) => m,
            _ => return Err("Font root must be a JSON object".to_string()),
        };
        let raw_glyphs = match map.remove("glyphs") {
            Some(Value::Array(arr)) => arr,
            _ => Vec::new(),
        };
        let mut glyphs = Vec::with_capacity(raw_glyphs.len());
        let mut glyph_index = HashMap::with_capacity(raw_glyphs.len());
        for (i, g) in raw_glyphs.into_iter().enumerate() {
            if let Some(name) = g.get("name").and_then(Value::as_str) {
                glyph_index.entry(SmolStr::new(name)).or_insert(i);
            }
            glyphs.push(Arc::new(g));
        }
        Ok(Self {
            meta: Arc::new(map),
            glyphs,
            glyph_index,
            revision: 1,
        })
    }

    pub fn rebuild_glyph_index(&mut self) {
        self.glyph_index.clear();
        for (i, g) in self.glyphs.iter().enumerate() {
            if let Some(name) = g.get("name").and_then(Value::as_str) {
                self.glyph_index.entry(SmolStr::new(name)).or_insert(i);
            }
        }
    }

    /// O(1) insert or in-place replace of a glyph by `name`.
    pub fn upsert_glyph(&mut self, value: Value) {
        if let Some(name) = value.get("name").and_then(Value::as_str) {
            if let Some(&idx) = self.glyph_index.get(name) {
                self.glyphs[idx] = Arc::new(value);
                self.revision += 1;
                return;
            }
            let idx = self.glyphs.len();
            self.glyph_index.insert(SmolStr::new(name), idx);
            self.glyphs.push(Arc::new(value));
            self.revision += 1;
        }
    }

    /// Reorder `self.glyphs` (zero-clone `Arc` moves) to match `meta["glyphOrder"]`,
    /// preserving relative order for any glyphs not listed in `glyphOrder`.
    pub fn align_glyphs_to_glyph_order(&mut self) {
        let Some(order_arr) = self.meta.get("glyphOrder").and_then(Value::as_array) else {
            return;
        };
        if order_arr.is_empty() || self.glyphs.len() <= 1 {
            return;
        }
        let mut rank: HashMap<&str, usize> = HashMap::with_capacity(order_arr.len());
        for (i, v) in order_arr.iter().enumerate() {
            if let Some(name) = v.as_str() {
                rank.entry(name).or_insert(i);
            }
        }
        let fallback = rank.len();
        self.glyphs.sort_by_key(|g| {
            g.get("name")
                .and_then(Value::as_str)
                .and_then(|n| rank.get(n).copied())
                .unwrap_or(fallback)
        });
        self.rebuild_glyph_index();
        self.revision += 1;
    }

    pub fn to_value(&self) -> Value {
        let mut out = (*self.meta).clone();
        let glyphs: Vec<Value> = self.glyphs.iter().map(|g| (**g).clone()).collect();
        out.insert("glyphs".to_string(), Value::Array(glyphs));
        Value::Object(out)
    }

    pub fn to_json_string(&self) -> Result<String, String> {
        struct ArcValueSlice<'a>(&'a [Arc<Value>]);
        impl<'a> serde::Serialize for ArcValueSlice<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeSeq;
                let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
                for g in self.0 {
                    seq.serialize_element(g.as_ref())?;
                }
                seq.end()
            }
        }
        struct RustDocRef<'a>(&'a RustDoc);
        impl<'a> serde::Serialize for RustDocRef<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeMap;
                let mut map = serializer.serialize_map(Some(self.0.meta.len() + 1))?;
                for (k, v) in self.0.meta.iter() {
                    map.serialize_entry(k, v)?;
                }
                map.serialize_entry("glyphs", &ArcValueSlice(&self.0.glyphs))?;
                map.end()
            }
        }
        serde_json::to_string(&RustDocRef(self)).map_err(|e| e.to_string())
    }

    pub fn materialize_babelfont(&self) -> Result<babelfont::Font, String> {
        let json = self.to_json_string()?;
        serde_json::from_str::<babelfont::Font>(&json)
            .map_err(|e| format!("Failed to materialize babelfont::Font: {e}"))
    }

    fn resolve_glyph_index(&self, seg: &PathSeg) -> Option<usize> {
        match seg {
            PathSeg::Index(i) if *i < self.glyphs.len() => Some(*i),
            PathSeg::Key(name) => self.glyph_index.get(name.as_str()).copied(),
            _ => None,
        }
    }

    pub fn get_path(&self, path: &[PathSeg]) -> Option<&Value> {
        if path.is_empty() {
            return None;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    return None; // Caller should use glyph helpers or to_value
                }
                let g_idx = self.resolve_glyph_index(&path[1])?;
                let mut cur: &Value = self.glyphs[g_idx].as_ref();
                for seg in &path[2..] {
                    cur = step_ref(cur, seg)?;
                }
                return Some(cur);
            }
            let mut cur = self.meta.get(k)?;
            for seg in &path[1..] {
                cur = step_ref(cur, seg)?;
            }
            return Some(cur);
        }
        None
    }

    pub fn set_path(&mut self, path: &[PathSeg], value: Value) -> bool {
        if path.is_empty() {
            if let Ok(next) = Self::from_value(value) {
                self.meta = next.meta;
                self.glyphs = next.glyphs;
                self.glyph_index = next.glyph_index;
                self.revision += 1;
                return true;
            }
            return false;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    if let Value::Array(arr) = value {
                        self.glyphs = arr.into_iter().map(Arc::new).collect();
                        self.rebuild_glyph_index();
                        self.revision += 1;
                        return true;
                    }
                    return false;
                }
                if path.len() == 2 {
                    match &path[1] {
                        PathSeg::Index(i) if *i < self.glyphs.len() => {
                            let old_name = self.glyphs[*i]
                                .get("name")
                                .and_then(Value::as_str)
                                .map(SmolStr::new);
                            let new_name = value
                                .get("name")
                                .and_then(Value::as_str)
                                .map(SmolStr::new);
                            self.glyphs[*i] = Arc::new(value);
                            if old_name != new_name {
                                self.rebuild_glyph_index();
                            }
                            self.revision += 1;
                            return true;
                        }
                        PathSeg::Key(name) => {
                            if let Some(&idx) = self.glyph_index.get(name.as_str()) {
                                let old_name = self.glyphs[idx]
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .map(SmolStr::new);
                                let new_name = value
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .map(SmolStr::new);
                                self.glyphs[idx] = Arc::new(value);
                                if old_name != new_name {
                                    self.rebuild_glyph_index();
                                }
                            } else {
                                let idx = self.glyphs.len();
                                let final_name = value
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or(name.as_str())
                                    .to_string();
                                self.glyphs.push(Arc::new(value));
                                self.glyph_index.insert(SmolStr::new(final_name), idx);
                            }
                            self.revision += 1;
                            return true;
                        }
                        _ => return false,
                    }
                }
                let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                    return false;
                };
                let glyph_mut = Arc::make_mut(&mut self.glyphs[g_idx]);
                let ok = set_nested(glyph_mut, &path[2..], value);
                if ok {
                    if path.len() == 3 {
                        if let PathSeg::Key(field) = &path[2] {
                            if field == "name" {
                                self.rebuild_glyph_index();
                            }
                        }
                    }
                    self.revision += 1;
                }
                return ok;
            }

            let meta_mut = Arc::make_mut(&mut self.meta);
            if path.len() == 1 {
                meta_mut.insert(k.clone(), value);
                self.revision += 1;
                return true;
            }
            let entry = meta_mut
                .entry(k.clone())
                .or_insert_with(|| Value::Object(Map::new()));
            let ok = set_nested(entry, &path[1..], value);
            if ok {
                self.revision += 1;
            }
            return ok;
        }
        false
    }

    pub fn delete_path(&mut self, path: &[PathSeg]) -> bool {
        if path.is_empty() {
            return false;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    self.glyphs.clear();
                    self.glyph_index.clear();
                    self.revision += 1;
                    return true;
                }
                if path.len() == 2 {
                    let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                        return false;
                    };
                    self.glyphs.remove(g_idx);
                    self.rebuild_glyph_index();
                    self.revision += 1;
                    return true;
                }
                let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                    return false;
                };
                let glyph_mut = Arc::make_mut(&mut self.glyphs[g_idx]);
                let ok = delete_nested(glyph_mut, &path[2..]);
                if ok {
                    self.revision += 1;
                }
                return ok;
            }

            let meta_mut = Arc::make_mut(&mut self.meta);
            if path.len() == 1 {
                let removed = meta_mut.remove(k).is_some();
                if removed {
                    self.revision += 1;
                }
                return removed;
            }
            let Some(entry) = meta_mut.get_mut(k) else {
                return false;
            };
            let ok = delete_nested(entry, &path[1..]);
            if ok {
                self.revision += 1;
            }
            return ok;
        }
        false
    }

    pub fn array_len(&self, path: &[PathSeg]) -> i32 {
        if path.len() == 1 {
            if let PathSeg::Key(k) = &path[0] {
                if k == "glyphs" {
                    return self.glyphs.len() as i32;
                }
            }
        }
        match self.get_path(path) {
            Some(Value::Array(arr)) => arr.len() as i32,
            _ => -1,
        }
    }

    pub fn array_push(&mut self, path: &[PathSeg], value: Value) -> i32 {
        if path.len() == 1 {
            if let PathSeg::Key(k) = &path[0] {
                if k == "glyphs" {
                    let idx = self.glyphs.len();
                    if let Some(name) = value.get("name").and_then(Value::as_str) {
                        self.glyph_index.entry(SmolStr::new(name)).or_insert(idx);
                    }
                    self.glyphs.push(Arc::new(value));
                    self.revision += 1;
                    return self.glyphs.len() as i32;
                }
            }
        }
        if let Some(arr) = self.get_array_mut(path) {
            arr.push(value);
            let len = arr.len() as i32;
            self.revision += 1;
            return len;
        }
        -1
    }

    pub fn array_splice(
        &mut self,
        path: &[PathSeg],
        start: usize,
        delete_count: usize,
        items: Vec<Value>,
    ) -> Option<Vec<Value>> {
        if path.len() == 1 {
            if let PathSeg::Key(k) = &path[0] {
                if k == "glyphs" {
                    let s = start.min(self.glyphs.len());
                    let end = (s + delete_count).min(self.glyphs.len());
                    let replacement: Vec<Arc<Value>> = items.into_iter().map(Arc::new).collect();
                    let removed: Vec<Value> = self
                        .glyphs
                        .splice(s..end, replacement)
                        .map(|g| (*g).clone())
                        .collect();
                    self.rebuild_glyph_index();
                    self.revision += 1;
                    return Some(removed);
                }
            }
        }
        let arr = self.get_array_mut(path)?;
        let s = start.min(arr.len());
        let end = (s + delete_count).min(arr.len());
        let removed: Vec<Value> = arr.splice(s..end, items).collect();
        self.revision += 1;
        Some(removed)
    }

    fn get_array_mut(&mut self, path: &[PathSeg]) -> Option<&mut Vec<Value>> {
        if path.is_empty() {
            return None;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                let g_idx = self.resolve_glyph_index(path.get(1)?)?;
                let mut cur = Arc::make_mut(&mut self.glyphs[g_idx]);
                for seg in &path[2..] {
                    cur = step_mut(cur, seg)?;
                }
                return cur.as_array_mut();
            }
            let meta_mut = Arc::make_mut(&mut self.meta);
            let mut cur = meta_mut.get_mut(k)?;
            for seg in &path[1..] {
                cur = step_mut(cur, seg)?;
            }
            return cur.as_array_mut();
        }
        None
    }

    // ========================================================================
    // Hot zero-string integer-indexed accessors
    // ========================================================================

    pub fn drawing_count(&self, glyph_idx: usize) -> i32 {
        self.glyphs
            .get(glyph_idx)
            .and_then(|g| g.get("layers"))
            .and_then(Value::as_array)
            .map(|a| a.len() as i32)
            .unwrap_or(-1)
    }

    pub fn drawing_get_width(&self, glyph_idx: usize, layer_idx: usize) -> f64 {
        self.glyphs
            .get(glyph_idx)
            .and_then(|g| g.get("layers"))
            .and_then(Value::as_array)
            .and_then(|a| a.get(layer_idx))
            .and_then(|l| l.get("width"))
            .and_then(Value::as_f64)
            .unwrap_or(f64::NAN)
    }

    pub fn drawing_set_width(&mut self, glyph_idx: usize, layer_idx: usize, width: f64) -> bool {
        let Some(g) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        let Some(layer) = Arc::make_mut(g)
            .get_mut("layers")
            .and_then(Value::as_array_mut)
            .and_then(|a| a.get_mut(layer_idx))
            .and_then(Value::as_object_mut)
        else {
            return false;
        };
        let Some(num) = serde_json::Number::from_f64(width) else {
            return false;
        };
        layer.insert("width".to_string(), Value::Number(num));
        self.revision += 1;
        true
    }

    pub fn shape_count(&self, glyph_idx: usize, layer_idx: usize) -> i32 {
        self.glyphs
            .get(glyph_idx)
            .and_then(|g| g.get("layers"))
            .and_then(Value::as_array)
            .and_then(|a| a.get(layer_idx))
            .and_then(|l| l.get("shapes"))
            .and_then(Value::as_array)
            .map(|a| a.len() as i32)
            .unwrap_or(-1)
    }

    fn get_shape_ref(&self, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> Option<&Value> {
        self.glyphs
            .get(glyph_idx)?
            .get("layers")?
            .as_array()?
            .get(layer_idx)?
            .get("shapes")?
            .as_array()?
            .get(shape_idx)
    }

    pub fn shape_is_path(&self, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> bool {
        let Some(s) = self.get_shape_ref(glyph_idx, layer_idx, shape_idx) else {
            return false;
        };
        s.get("nodes").is_some() || s.get("Path").is_some()
    }

    pub fn node_count(&self, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> i32 {
        let Some(s) = self.get_shape_ref(glyph_idx, layer_idx, shape_idx) else {
            return -1;
        };
        let nodes = s
            .get("nodes")
            .or_else(|| s.get("Path").and_then(|p| p.get("nodes")));
        nodes.and_then(Value::as_array).map(|a| a.len() as i32).unwrap_or(-1)
    }

    pub fn node_get_coord(
        &self,
        glyph_idx: usize,
        layer_idx: usize,
        shape_idx: usize,
        node_idx: usize,
        axis: &str,
    ) -> f64 {
        let Some(s) = self.get_shape_ref(glyph_idx, layer_idx, shape_idx) else {
            return f64::NAN;
        };
        let Some(nodes) = s
            .get("nodes")
            .or_else(|| s.get("Path").and_then(|p| p.get("nodes")))
            .and_then(Value::as_array)
        else {
            return f64::NAN;
        };
        nodes
            .get(node_idx)
            .and_then(|n| n.get(axis))
            .and_then(Value::as_f64)
            .unwrap_or(f64::NAN)
    }

    pub fn node_set_xy(
        &mut self,
        glyph_idx: usize,
        layer_idx: usize,
        shape_idx: usize,
        node_idx: usize,
        x: f64,
        y: f64,
    ) -> bool {
        let (Some(nx), Some(ny)) = (
            serde_json::Number::from_f64(x),
            serde_json::Number::from_f64(y),
        ) else {
            return false;
        };
        let Some(g) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        let Some(shape) = Arc::make_mut(g)
            .get_mut("layers")
            .and_then(Value::as_array_mut)
            .and_then(|a| a.get_mut(layer_idx))
            .and_then(|l| l.get_mut("shapes"))
            .and_then(Value::as_array_mut)
            .and_then(|a| a.get_mut(shape_idx))
        else {
            return false;
        };
        let nodes = if shape.get("nodes").is_some() {
            shape.get_mut("nodes").and_then(Value::as_array_mut)
        } else {
            shape
                .get_mut("Path")
                .and_then(|p| p.get_mut("nodes"))
                .and_then(Value::as_array_mut)
        };
        let Some(node) = nodes
            .and_then(|a| a.get_mut(node_idx))
            .and_then(Value::as_object_mut)
        else {
            return false;
        };
        node.insert("x".to_string(), Value::Number(nx));
        node.insert("y".to_string(), Value::Number(ny));
        self.revision += 1;
        true
    }

    /// Pack a drawing's path contours into `[pathCount, (closed, nodeCount, (x, y, typeCode, smooth)...), ...]`.
    pub fn drawing_render_buffer(&self, glyph_idx: usize, layer_idx: usize) -> Vec<f64> {
        let Some(shapes) = self
            .glyphs
            .get(glyph_idx)
            .and_then(|g| g.get("layers"))
            .and_then(Value::as_array)
            .and_then(|a| a.get(layer_idx))
            .and_then(|l| l.get("shapes"))
            .and_then(Value::as_array)
        else {
            return vec![0.0];
        };

        let mut out = Vec::with_capacity(64);
        let mut path_count = 0usize;
        out.push(0.0); // placeholder for pathCount
        for shape in shapes {
            let path_obj = if shape.get("nodes").is_some() {
                shape
            } else if let Some(p) = shape.get("Path") {
                p
            } else {
                continue;
            };
            let Some(nodes) = path_obj.get("nodes").and_then(Value::as_array) else {
                continue;
            };
            path_count += 1;
            let closed = path_obj
                .get("closed")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            out.push(if closed { 1.0 } else { 0.0 });
            out.push(nodes.len() as f64);
            for n in nodes {
                out.push(n.get("x").and_then(Value::as_f64).unwrap_or(0.0));
                out.push(n.get("y").and_then(Value::as_f64).unwrap_or(0.0));
                let tc = match n.get("nodetype").and_then(Value::as_str).unwrap_or("Curve") {
                    "Move" | "move" => 0.0,
                    "Line" | "line" => 1.0,
                    "OffCurve" | "offcurve" => 2.0,
                    "QCurve" | "qcurve" => 4.0,
                    _ => 3.0,
                };
                out.push(tc);
                let smooth = n.get("smooth").and_then(Value::as_bool).unwrap_or(false);
                out.push(if smooth { 1.0 } else { 0.0 });
            }
        }
        out[0] = path_count as f64;
        out
    }

    /// Compute the exact sorted & filtered foreground drawing indices for a glyph
    /// (matching `Glyph.drawings` in `babelfont-model.ts`).
    ///
    /// Returns:
    /// - `vec![-1]` if the glyph or its `layers` array does not exist.
    /// - `vec![-2]` if any layer has a non-null untagged `master` (so dev-mode JS
    ///   can fall back and throw the exact `assertTaggedDrawingStation` error).
    /// - Otherwise, the sorted layer indices.
    pub fn glyph_drawing_indices(&self, glyph_idx: usize) -> Vec<i32> {
        let Some(layers) = self
            .glyphs
            .get(glyph_idx)
            .and_then(|g| g.get("layers"))
            .and_then(Value::as_array)
        else {
            return vec![-1];
        };

        let masters = self.meta.get("masters").and_then(Value::as_array);
        let Some(masters) = masters.filter(|m| !m.is_empty()) else {
            return (0..layers.len() as i32).collect();
        };

        let mut station_index_by_id: HashMap<&str, usize> = HashMap::with_capacity(masters.len());
        for (idx, m) in masters.iter().enumerate() {
            if let Some(id) = m.get("id").and_then(Value::as_str) {
                station_index_by_id.entry(id).or_insert(idx);
            }
        }

        let mut filtered: Vec<(usize, usize, u8)> = Vec::with_capacity(layers.len());
        for (i, layer) in layers.iter().enumerate() {
            if !layer.is_object() {
                continue;
            }
            if let Some(master_val) = layer.get("master") {
                if !master_val.is_null() && !is_tagged_drawing_station(master_val) {
                    return vec![-2];
                }
            }
            if layer
                .get("is_background")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                continue;
            }
            if is_feature_variation_layer_val(layer) {
                continue;
            }
            let master_obj = layer.get("master").and_then(Value::as_object);
            let m_type = master_obj
                .and_then(|m| m.get("type"))
                .and_then(Value::as_str);
            let is_default = m_type == Some("DefaultForMaster");
            let is_associated = m_type == Some("AssociatedWithMaster");
            let has_brace_loc = layer
                .get("location")
                .and_then(Value::as_object)
                .map(|o| !o.is_empty())
                .unwrap_or(false);

            if !is_default && !(is_associated && has_brace_loc) {
                continue;
            }

            let station_id = master_obj
                .and_then(|m| m.get("master"))
                .and_then(Value::as_str)
                .or_else(|| layer.get("_station").and_then(Value::as_str))
                .or_else(|| layer.get("id").and_then(Value::as_str));

            let Some(sid) = station_id else {
                continue;
            };
            let Some(&pos) = station_index_by_id.get(sid) else {
                continue;
            };
            let rank = if is_default { 0u8 } else { 1u8 };
            filtered.push((i, pos, rank));
        }

        filtered.sort_by_key(|&(_, pos, rank)| (pos, rank));
        filtered.into_iter().map(|(i, _, _)| i as i32).collect()
    }

    /// Return the shape indices of all paths in `(glyph_idx, layer_idx)`.
    pub fn drawing_path_indices(&self, glyph_idx: usize, layer_idx: usize) -> Vec<i32> {
        let Some(shapes) = self
            .glyphs
            .get(glyph_idx)
            .and_then(|g| g.get("layers"))
            .and_then(Value::as_array)
            .and_then(|a| a.get(layer_idx))
            .and_then(|l| l.get("shapes"))
            .and_then(Value::as_array)
        else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(shapes.len());
        for (i, s) in shapes.iter().enumerate() {
            if s.get("nodes").is_some() || s.get("Path").is_some() {
                out.push(i as i32);
            }
        }
        out
    }

    /// Compute exact Bézier bounding box `[min_x, min_y, max_x, max_y]` for a
    /// drawing, recursively resolving components with affine transforms.
    /// Returns an empty vec when the drawing has no geometry.
    pub fn drawing_bounds(
        &self,
        glyph_idx: usize,
        layer_idx: usize,
        include_anchors: bool,
    ) -> Vec<f64> {
        let Some(glyph) = self.glyphs.get(glyph_idx) else {
            return Vec::new();
        };
        let Some(layer) = glyph
            .get("layers")
            .and_then(Value::as_array)
            .and_then(|a| a.get(layer_idx))
        else {
            return Vec::new();
        };
        let station_id = layer_station_id(layer);
        let mut bounds: Option<kurbo::Rect> = None;
        let mut visited: std::collections::HashSet<usize> = std::collections::HashSet::new();
        visited.insert(glyph_idx);
        self.accumulate_layer_bounds(
            layer,
            kurbo::Affine::IDENTITY,
            station_id,
            &mut visited,
            &mut bounds,
        );
        if include_anchors {
            if let Some(anchors) = layer.get("anchors").and_then(Value::as_array) {
                for a in anchors {
                    if let (Some(x), Some(y)) = (
                        a.get("x").and_then(Value::as_f64),
                        a.get("y").and_then(Value::as_f64),
                    ) {
                        if x.is_finite() && y.is_finite() {
                            union_rect(&mut bounds, kurbo::Rect::new(x, y, x, y));
                        }
                    }
                }
            }
        }
        match bounds {
            Some(r) => vec![r.x0, r.y0, r.x1, r.y1],
            None => Vec::new(),
        }
    }

    fn accumulate_layer_bounds(
        &self,
        layer: &Value,
        transform: kurbo::Affine,
        station_id: Option<&str>,
        visited: &mut std::collections::HashSet<usize>,
        bounds: &mut Option<kurbo::Rect>,
    ) {
        let Some(shapes) = layer.get("shapes").and_then(Value::as_array) else {
            return;
        };
        for shape in shapes {
            if let Some(path_obj) = shape
                .get("Path")
                .or_else(|| shape.get("Contour"))
                .or_else(|| if shape.get("nodes").is_some() { Some(shape) } else { None })
            {
                accumulate_path_bounds(path_obj, transform, bounds);
                continue;
            }
            let comp_obj = shape
                .get("Component")
                .or_else(|| if shape.get("reference").is_some() { Some(shape) } else { None });
            if let Some(comp) = comp_obj {
                let Some(ref_name) = comp.get("reference").and_then(Value::as_str) else {
                    continue;
                };
                let Some(&ref_idx) = self.glyph_index.get(ref_name) else {
                    continue;
                };
                if !visited.insert(ref_idx) {
                    continue;
                }
                if let Some(ref_glyph) = self.glyphs.get(ref_idx) {
                    if let Some(ref_layer) = find_matching_layer(ref_glyph, station_id) {
                        let comp_affine = parse_component_affine(comp.get("transform"));
                        self.accumulate_layer_bounds(
                            ref_layer,
                            transform * comp_affine,
                            station_id,
                            visited,
                            bounds,
                        );
                    }
                }
                visited.remove(&ref_idx);
            }
        }
    }
}

fn is_tagged_drawing_station(val: &Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    let Some(t) = obj.get("type").and_then(Value::as_str) else {
        return false;
    };
    match t {
        "FreeFloating" => obj.get("master").map(Value::is_null).unwrap_or(true),
        "DefaultForMaster" | "AssociatedWithMaster" => {
            obj.get("master").and_then(Value::as_str).is_some()
        }
        _ => false,
    }
}

fn is_feature_variation_layer_val(layer: &Value) -> bool {
    if layer
        .get("is_background")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return false;
    }
    let is_assoc = layer
        .get("master")
        .and_then(Value::as_object)
        .and_then(|m| m.get("type"))
        .and_then(Value::as_str)
        == Some("AssociatedWithMaster");
    if !is_assoc {
        return false;
    }
    layer
        .get("format_specific")
        .and_then(Value::as_object)
        .and_then(|fs| fs.get("com.schriftgestalt.Glyphs.attr"))
        .and_then(Value::as_object)
        .and_then(|attr| attr.get("axisRules"))
        .and_then(Value::as_array)
        .is_some()
}

fn layer_station_id(layer: &Value) -> Option<&str> {
    layer
        .get("master")
        .and_then(Value::as_object)
        .and_then(|m| m.get("master"))
        .and_then(Value::as_str)
        .or_else(|| layer.get("_station").and_then(Value::as_str))
        .or_else(|| layer.get("id").and_then(Value::as_str))
}

fn find_matching_layer<'a>(glyph: &'a Value, station_id: Option<&str>) -> Option<&'a Value> {
    let layers = glyph.get("layers").and_then(Value::as_array)?;
    if let Some(sid) = station_id {
        for l in layers {
            if l.get("is_background").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            if is_feature_variation_layer_val(l) {
                continue;
            }
            if let Some(m) = l.get("master").and_then(Value::as_object) {
                if m.get("type").and_then(Value::as_str) == Some("DefaultForMaster")
                    && m.get("master").and_then(Value::as_str) == Some(sid)
                {
                    return Some(l);
                }
            }
        }
        for l in layers {
            if l.get("is_background").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            if layer_station_id(l) == Some(sid) {
                return Some(l);
            }
        }
    }
    layers
        .iter()
        .find(|l| !l.get("is_background").and_then(Value::as_bool).unwrap_or(false))
        .or_else(|| layers.first())
}

fn parse_component_affine(transform: Option<&Value>) -> kurbo::Affine {
    let Some(t) = transform else {
        return kurbo::Affine::IDENTITY;
    };
    if let Some(arr) = t.as_array() {
        if arr.len() == 6 {
            let mut c = [0.0f64; 6];
            for (i, v) in arr.iter().enumerate() {
                c[i] = v.as_f64().unwrap_or(if i == 0 || i == 3 { 1.0 } else { 0.0 });
            }
            return kurbo::Affine::new(c);
        }
    }
    if let Some(obj) = t.as_object() {
        let tx = obj
            .get("translation")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let ty = obj
            .get("translation")
            .and_then(Value::as_array)
            .and_then(|a| a.get(1))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let sx = obj
            .get("scale")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_f64)
            .unwrap_or(1.0);
        let sy = obj
            .get("scale")
            .and_then(Value::as_array)
            .and_then(|a| a.get(1))
            .and_then(Value::as_f64)
            .unwrap_or(1.0);
        let rot = obj.get("rotation").and_then(Value::as_f64).unwrap_or(0.0);
        let skx = obj
            .get("skew")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let sky = obj
            .get("skew")
            .and_then(Value::as_array)
            .and_then(|a| a.get(1))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let decomposed = babelfont::DecomposedAffine {
            translation: (tx, ty),
            scale: (sx, sy),
            rotation: rot,
            skew: (skx, sky),
            ..Default::default()
        };
        return decomposed.as_affine();
    }
    kurbo::Affine::IDENTITY
}

fn union_rect(acc: &mut Option<kurbo::Rect>, r: kurbo::Rect) {
    *acc = Some(match *acc {
        Some(prev) => prev.union(r),
        None => r,
    });
}

fn accumulate_path_bounds(
    path_obj: &Value,
    transform: kurbo::Affine,
    bounds: &mut Option<kurbo::Rect>,
) {
    use kurbo::{CubicBez, Line, Point, QuadBez, Shape as KurboShape};

    let Some(nodes) = path_obj.get("nodes").and_then(Value::as_array) else {
        return;
    };
    if nodes.is_empty() {
        return;
    }
    let closed = path_obj
        .get("closed")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let mut pts: Vec<(Point, u8)> = Vec::with_capacity(nodes.len());
    for n in nodes {
        let (Some(x), Some(y)) = (
            n.get("x").and_then(Value::as_f64),
            n.get("y").and_then(Value::as_f64),
        ) else {
            continue;
        };
        if !x.is_finite() || !y.is_finite() {
            continue;
        }
        let kind = match n.get("nodetype").and_then(Value::as_str).unwrap_or("Line") {
            "OffCurve" | "offcurve" => 2u8,
            "Move" | "move" => 0u8,
            "QCurve" | "qcurve" => 4u8,
            "Curve" | "curve" => 3u8,
            _ => 1u8,
        };
        pts.push((transform * Point::new(x, y), kind));
    }
    if pts.is_empty() {
        return;
    }

    let first_on = pts.iter().position(|&(_, k)| k != 2);
    let Some(start_idx) = first_on else {
        // Only off-curve points: union their positions
        for &(p, _) in &pts {
            union_rect(bounds, kurbo::Rect::new(p.x, p.y, p.x, p.y));
        }
        return;
    };

    let n = pts.len();
    let mut prev_on = pts[start_idx].0;
    union_rect(bounds, kurbo::Rect::new(prev_on.x, prev_on.y, prev_on.x, prev_on.y));

    let mut off: Vec<Point> = Vec::with_capacity(4);
    let step_count = if closed { n } else { n - 1 - start_idx };
    for step in 1..=step_count {
        let (pt, kind) = pts[(start_idx + step) % n];
        if kind == 2 {
            off.push(pt);
            continue;
        }
        match off.len() {
            0 => {
                union_rect(bounds, Line::new(prev_on, pt).bounding_box());
            }
            1 => {
                union_rect(bounds, QuadBez::new(prev_on, off[0], pt).bounding_box());
            }
            2 => {
                union_rect(
                    bounds,
                    CubicBez::new(prev_on, off[0], off[1], pt).bounding_box(),
                );
            }
            _ => {
                // TrueType multi-offcurve quadratic spline with implied midpoints
                let mut cur_start = prev_on;
                for idx in 0..off.len() - 1 {
                    let mid = cur_start.lerp(off[idx + 1], 0.5);
                    let _ = mid;
                    let implied = off[idx].midpoint(off[idx + 1]);
                    union_rect(bounds, QuadBez::new(cur_start, off[idx], implied).bounding_box());
                    cur_start = implied;
                }
                union_rect(
                    bounds,
                    QuadBez::new(cur_start, *off.last().unwrap(), pt).bounding_box(),
                );
            }
        }
        off.clear();
        prev_on = pt;
    }
}

fn step_ref<'a>(cur: &'a Value, seg: &PathSeg) -> Option<&'a Value> {
    match seg {
        PathSeg::Index(i) => cur.as_array()?.get(*i),
        PathSeg::Key(k) => cur.as_object()?.get(k),
    }
}

fn step_mut<'a>(cur: &'a mut Value, seg: &PathSeg) -> Option<&'a mut Value> {
    match seg {
        PathSeg::Index(i) => cur.as_array_mut()?.get_mut(*i),
        PathSeg::Key(k) => cur.as_object_mut()?.get_mut(k),
    }
}

fn set_nested(cur: &mut Value, path: &[PathSeg], value: Value) -> bool {
    if path.is_empty() {
        *cur = value;
        return true;
    }
    if path.len() == 1 {
        match &path[0] {
            PathSeg::Key(k) => {
                if let Some(obj) = cur.as_object_mut() {
                    obj.insert(k.clone(), value);
                    return true;
                }
                return false;
            }
            PathSeg::Index(i) => {
                if let Some(arr) = cur.as_array_mut() {
                    if *i < arr.len() {
                        arr[*i] = value;
                        return true;
                    }
                    if *i == arr.len() {
                        arr.push(value);
                        return true;
                    }
                }
                return false;
            }
        }
    }
    match &path[0] {
        PathSeg::Key(k) => {
            if let Some(obj) = cur.as_object_mut() {
                let next = obj.entry(k.clone()).or_insert_with(|| match &path[1] {
                    PathSeg::Index(_) => Value::Array(Vec::new()),
                    PathSeg::Key(_) => Value::Object(Map::new()),
                });
                return set_nested(next, &path[1..], value);
            }
            false
        }
        PathSeg::Index(i) => {
            if let Some(arr) = cur.as_array_mut() {
                if let Some(next) = arr.get_mut(*i) {
                    return set_nested(next, &path[1..], value);
                }
            }
            false
        }
    }
}

fn delete_nested(cur: &mut Value, path: &[PathSeg]) -> bool {
    if path.is_empty() {
        return false;
    }
    if path.len() == 1 {
        match &path[0] {
            PathSeg::Key(k) => {
                return cur
                    .as_object_mut()
                    .map(|o| o.remove(k).is_some())
                    .unwrap_or(false);
            }
            PathSeg::Index(i) => {
                if let Some(arr) = cur.as_array_mut() {
                    if *i < arr.len() {
                        arr.remove(*i);
                        return true;
                    }
                }
                return false;
            }
        }
    }
    let Some(next) = step_mut(cur, &path[0]) else {
        return false;
    };
    delete_nested(next, &path[1..])
}

#[derive(Default)]
pub struct RustDocStore {
    next_id: u32,
    docs: HashMap<u32, RustDoc>,
}

impl RustDocStore {
    pub fn new() -> Self {
        Self {
            next_id: 1,
            docs: HashMap::new(),
        }
    }

    pub fn open_json(&mut self, json: &str) -> Result<u32, String> {
        let doc = RustDoc::from_json_str(json)?;
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        self.docs.insert(id, doc);
        Ok(id)
    }

    pub fn copy_doc(&mut self, handle: u32) -> Result<u32, String> {
        let cloned = self
            .docs
            .get(&handle)
            .ok_or_else(|| format!("DocHandle {handle} not found"))?
            .clone();
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        self.docs.insert(id, cloned);
        Ok(id)
    }

    pub fn close_doc(&mut self, handle: u32) -> bool {
        self.docs.remove(&handle).is_some()
    }

    pub fn get(&self, handle: u32) -> Option<&RustDoc> {
        self.docs.get(&handle)
    }

    pub fn get_mut(&mut self, handle: u32) -> Option<&mut RustDoc> {
        self.docs.get_mut(&handle)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cow_copy_isolates_mutations_and_packs_render_buffer() {
        let mut store = RustDocStore::new();
        let h1 = store
            .open_json(
                r#"{
                    "upm": 1000,
                    "glyphCatalog": {"g1": {"name": "A"}},
                    "glyphs": [
                        {
                            "id": "g1",
                            "name": "A",
                            "layers": [
                                {
                                    "id": "m1",
                                    "width": 600,
                                    "shapes": [
                                        {
                                            "closed": true,
                                            "nodes": [
                                                {"x": 10, "y": 20, "nodetype": "Line", "smooth": false},
                                                {"x": 110, "y": 20, "nodetype": "Line", "smooth": false},
                                                {"x": 60, "y": 700, "nodetype": "Line", "smooth": false}
                                            ]
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                }"#,
            )
            .unwrap();

        let h2 = store.copy_doc(h1).unwrap();
        assert!(store.get_mut(h2).unwrap().node_set_xy(0, 0, 0, 0, 55.0, 25.0));
        assert!(store.get_mut(h2).unwrap().drawing_set_width(0, 0, 750.0));

        // Original is untouched
        assert_eq!(store.get(h1).unwrap().node_get_coord(0, 0, 0, 0, "x"), 10.0);
        assert_eq!(store.get(h1).unwrap().drawing_get_width(0, 0), 600.0);

        // Clone has updated values
        assert_eq!(store.get(h2).unwrap().node_get_coord(0, 0, 0, 0, "x"), 55.0);
        assert_eq!(store.get(h2).unwrap().drawing_get_width(0, 0), 750.0);

        // Editor-specific fields (glyphCatalog, glyph.id) preserved losslessly
        let cat = store
            .get(h1)
            .unwrap()
            .get_path(&[PathSeg::Key("glyphCatalog".into()), PathSeg::Key("g1".into())])
            .unwrap();
        assert_eq!(cat["name"], "A");

        // Packed render buffer
        let buf = store.get(h2).unwrap().drawing_render_buffer(0, 0);
        assert_eq!(buf[0], 1.0); // 1 path
        assert_eq!(buf[1], 1.0); // closed
        assert_eq!(buf[2], 3.0); // 3 nodes
        assert_eq!(buf[3], 55.0);
        assert_eq!(buf[4], 25.0);

        // Exact drawing bounds and streaming JSON
        let bounds = store.get(h2).unwrap().drawing_bounds(0, 0, false);
        assert_eq!(bounds, vec![55.0, 20.0, 110.0, 700.0]);
        assert_eq!(store.get(h2).unwrap().drawing_path_indices(0, 0), vec![0]);
        assert_eq!(store.get(h2).unwrap().glyph_drawing_indices(0), vec![0]);
        let roundtrip: Value = serde_json::from_str(&store.get(h2).unwrap().to_json_string().unwrap()).unwrap();
        assert_eq!(roundtrip["upm"], 1000);
        assert_eq!(roundtrip["glyphs"][0]["name"], "A");
    }
}
