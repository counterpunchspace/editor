//! Lossless, Copy-on-Write Rust-owned Babelfont document store (`RustDocStore`)
//! and `SharedUnifiedFont` (single shared typed Rust font in WASM linear memory).
//!
//! Stores the live editor font document purely in Rust linear memory (WASM heap
//! in the browser / native heap in Node Jest), eliminating `this._data` in
//! `babelfont-model.ts`, `this._fontJson` in `patch-sync-engine.ts`, and
//! duplicate worker `FONT_CACHE` copies in shared-memory mode.
//!
//! Every real glyph is stored as a typed `Arc<babelfont::Glyph>` inside
//! `GlyphSlot::Typed` (~48 bytes/node instead of ~500 bytes/node for
//! `serde_json::Value`), with automatic fallback to `GlyphSlot::Raw(Arc<Value>)`
//! for partial/mock test glyphs that do not satisfy `babelfont::Glyph` serde.
//! `copy_doc()` and `to_shared_unified()` share the exact same
//! `Arc<babelfont::Glyph>` pointers zero-copy; mutating a glyph clones only
//! that single glyph via `Arc::make_mut`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use smol_str::SmolStr;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum PathSeg {
    Index(usize),
    Key(String),
}

const FLAG_EMIT_EMPTY_ANCHORS: u8 = 1 << 0;
const FLAG_EMIT_EMPTY_GUIDES: u8 = 1 << 1;
const FLAG_EMIT_SMOOTH_FALSE: u8 = 1 << 2;
const FLAG_EMIT_EXPORTED_TRUE: u8 = 1 << 3;
const FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC: u8 = 1 << 4;
const FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC: u8 = 1 << 5;

/// A typed Babelfont glyph stored in `RustDoc` with lossless preservation of
/// editor-only fields (`id` and any rare extra top-level keys).
#[derive(Debug, Clone)]
pub struct TypedGlyph {
    pub glyph: Arc<babelfont::Glyph>,
    /// Editor-only glyph identity (`glyph.id`, not a field on `babelfont::Glyph`).
    pub id: Option<String>,
    /// Rare editor-only extra top-level keys on the glyph object.
    pub extras: Option<Arc<Map<String, Value>>>,
    /// Lossless JSON key-presence flags for optional empty arrays / default booleans.
    pub json_flags: u8,
}

impl TypedGlyph {
    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// Streaming serializer for `babelfont::DecomposedAffine` that ALWAYS emits
/// full resting fields (`translation`, `scale`, `rotation`, `skew`, `order`).
struct TypedDecomposedAffineSer<'a>(&'a babelfont::DecomposedAffine);

impl<'a> Serialize for TypedDecomposedAffineSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let t = self.0;
        let mut map = serializer.serialize_map(Some(5))?;
        map.serialize_entry("translation", &[t.translation.0, t.translation.1])?;
        map.serialize_entry("scale", &[t.scale.0, t.scale.1])?;
        map.serialize_entry("rotation", &t.rotation)?;
        map.serialize_entry("skew", &[t.skew.0, t.skew.1])?;
        map.serialize_entry("order", &t.order)?;
        map.end()
    }
}

/// Streaming serializer for `babelfont::Node` respecting `emit_smooth_false`.
struct TypedNodeSer<'a>(&'a babelfont::Node, bool);

impl<'a> Serialize for TypedNodeSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let n = self.0;
        let emit_smooth = n.smooth || self.1;
        let mut count = 3 + usize::from(emit_smooth); // x, y, nodetype, [smooth]
        if n.id.is_some() {
            count += 1;
        }
        if !babelfont::FormatSpecific::is_empty(&n.format_specific) {
            count += 1;
        }
        let mut map = serializer.serialize_map(Some(count))?;
        if let Some(id) = &n.id {
            map.serialize_entry("id", id)?;
        }
        map.serialize_entry("x", &n.x)?;
        map.serialize_entry("y", &n.y)?;
        map.serialize_entry("nodetype", &n.nodetype)?;
        if emit_smooth {
            map.serialize_entry("smooth", &n.smooth)?;
        }
        if !babelfont::FormatSpecific::is_empty(&n.format_specific) {
            map.serialize_entry("format_specific", &n.format_specific)?;
        }
        map.end()
    }
}

struct TypedNodeSliceSer<'a>(&'a [babelfont::Node], bool);

impl<'a> Serialize for TypedNodeSliceSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for n in self.0 {
            seq.serialize_element(&TypedNodeSer(n, self.1))?;
        }
        seq.end()
    }
}

/// Streaming serializer for `babelfont::Shape` that ALWAYS emits full resting
/// `"transform"` on components and respects `emit_smooth_false` on path nodes.
struct TypedShapeSer<'a>(&'a babelfont::Shape, bool);

impl<'a> Serialize for TypedShapeSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        match self.0 {
            babelfont::Shape::Path(p) => {
                let mut count = 2; // nodes, closed
                if p.id.is_some() {
                    count += 1;
                }
                if !babelfont::FormatSpecific::is_empty(&p.format_specific) {
                    count += 1;
                }
                let mut map = serializer.serialize_map(Some(count))?;
                if let Some(id) = &p.id {
                    map.serialize_entry("id", id)?;
                }
                map.serialize_entry("nodes", &TypedNodeSliceSer(&p.nodes, self.1))?;
                map.serialize_entry("closed", &p.closed)?;
                if !babelfont::FormatSpecific::is_empty(&p.format_specific) {
                    map.serialize_entry("format_specific", &p.format_specific)?;
                }
                map.end()
            }
            babelfont::Shape::Component(c) => {
                let mut count = 2; // reference, transform
                if c.id.is_some() {
                    count += 1;
                }
                if !c.location.is_empty() {
                    count += 1;
                }
                if !babelfont::FormatSpecific::is_empty(&c.format_specific) {
                    count += 1;
                }
                let mut map = serializer.serialize_map(Some(count))?;
                if let Some(id) = &c.id {
                    map.serialize_entry("id", id)?;
                }
                map.serialize_entry("reference", &c.reference)?;
                map.serialize_entry("transform", &TypedDecomposedAffineSer(&c.transform))?;
                if !c.location.is_empty() {
                    struct CompLocSer<'b>(
                        &'b indexmap::IndexMap<String, fontdrasil::coords::DesignCoord>,
                    );
                    impl<'b> Serialize for CompLocSer<'b> {
                        fn serialize<S2: serde::Serializer>(
                            &self,
                            s: S2,
                        ) -> Result<S2::Ok, S2::Error> {
                            use serde::ser::SerializeMap;
                            let mut m = s.serialize_map(Some(self.0.len()))?;
                            for (k, coord) in self.0.iter() {
                                m.serialize_entry(k, &coord.to_f64())?;
                            }
                            m.end()
                        }
                    }
                    map.serialize_entry("location", &CompLocSer(&c.location))?;
                }
                if !babelfont::FormatSpecific::is_empty(&c.format_specific) {
                    map.serialize_entry("format_specific", &c.format_specific)?;
                }
                map.end()
            }
            other => other.serialize(serializer),
        }
    }
}

struct TypedShapeSliceSer<'a>(&'a [babelfont::Shape], bool);

impl<'a> Serialize for TypedShapeSliceSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for s in self.0 {
            seq.serialize_element(&TypedShapeSer(s, self.1))?;
        }
        seq.end()
    }
}

/// Streaming serializer for `babelfont::Guide` that ALWAYS emits `pos.angle`
/// (even when `0.0`).
struct TypedGuideSer<'a>(&'a babelfont::Guide);

impl<'a> Serialize for TypedGuideSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let g = self.0;
        let mut count = 1; // pos
        if g.id.is_some() {
            count += 1;
        }
        if g.name.is_some() {
            count += 1;
        }
        if g.color.is_some() {
            count += 1;
        }
        if !babelfont::FormatSpecific::is_empty(&g.format_specific) {
            count += 1;
        }
        struct PosSer<'b>(&'b babelfont::Position);
        impl<'b> Serialize for PosSer<'b> {
            fn serialize<S2: serde::Serializer>(&self, s: S2) -> Result<S2::Ok, S2::Error> {
                use serde::ser::SerializeMap;
                let mut m = s.serialize_map(Some(3))?;
                m.serialize_entry("x", &self.0.x)?;
                m.serialize_entry("y", &self.0.y)?;
                m.serialize_entry("angle", &self.0.angle)?;
                m.end()
            }
        }
        let mut map = serializer.serialize_map(Some(count))?;
        if let Some(id) = &g.id {
            map.serialize_entry("id", id)?;
        }
        map.serialize_entry("pos", &PosSer(&g.pos))?;
        if let Some(name) = &g.name {
            map.serialize_entry("name", name)?;
        }
        if let Some(color) = &g.color {
            map.serialize_entry("color", color)?;
        }
        if !babelfont::FormatSpecific::is_empty(&g.format_specific) {
            map.serialize_entry("format_specific", &g.format_specific)?;
        }
        map.end()
    }
}

struct TypedGuideSliceSer<'a>(&'a [babelfont::Guide]);

impl<'a> Serialize for TypedGuideSliceSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for g in self.0 {
            seq.serialize_element(&TypedGuideSer(g))?;
        }
        seq.end()
    }
}

/// Streaming serializer for `babelfont::Layer` preserving lossless key presence
/// via `json_flags`.
struct TypedLayerSer<'a>(&'a babelfont::Layer, u8);

impl<'a> Serialize for TypedLayerSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let l = self.0;
        let flags = self.1;
        let emit_anchors = !l.anchors.is_empty() || (flags & FLAG_EMIT_EMPTY_ANCHORS) != 0;
        let emit_guides = !l.guides.is_empty() || (flags & FLAG_EMIT_EMPTY_GUIDES) != 0;
        let emit_smooth = (flags & FLAG_EMIT_SMOOTH_FALSE) != 0;
        let emit_fs = !babelfont::FormatSpecific::is_empty(&l.format_specific)
            || (flags & FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC) != 0;
        let mut count = 3; // width, master, shapes
        if l.active {
            count += 1;
        }
        if l.vertical_advance.is_some() {
            count += 1;
        }
        if l.vertical_origin.is_some() {
            count += 1;
        }
        if l.name.is_some() {
            count += 1;
        }
        if l.id.is_some() {
            count += 1;
        }
        if emit_guides {
            count += 1;
        }
        if emit_anchors {
            count += 1;
        }
        if l.color.is_some() {
            count += 1;
        }
        if l.layer_index.is_some() {
            count += 1;
        }
        if l.is_background {
            count += 1;
        }
        if l.background_layer_id.is_some() {
            count += 1;
        }
        if l.location.is_some() {
            count += 1;
        }
        if !l.smart_component_location.is_empty() {
            count += 1;
        }
        if emit_fs {
            count += 1;
        }

        let mut map = serializer.serialize_map(Some(count))?;
        if l.active {
            map.serialize_entry("active", &l.active)?;
        }
        map.serialize_entry("width", &l.width)?;
        if let Some(va) = l.vertical_advance {
            map.serialize_entry("vertical_advance", &va)?;
        }
        if let Some(vo) = l.vertical_origin {
            map.serialize_entry("vertical_origin", &vo)?;
        }
        if let Some(name) = &l.name {
            map.serialize_entry("name", name)?;
        }
        if let Some(id) = &l.id {
            map.serialize_entry("id", id)?;
        }
        map.serialize_entry("master", &l.master)?;
        if emit_guides {
            map.serialize_entry("guides", &TypedGuideSliceSer(&l.guides))?;
        }
        map.serialize_entry("shapes", &TypedShapeSliceSer(&l.shapes, emit_smooth))?;
        if emit_anchors {
            map.serialize_entry("anchors", &l.anchors)?;
        }
        if let Some(color) = &l.color {
            map.serialize_entry("color", color)?;
        }
        if let Some(li) = l.layer_index {
            map.serialize_entry("layer_index", &li)?;
        }
        if l.is_background {
            map.serialize_entry("is_background", &l.is_background)?;
        }
        if let Some(bg_id) = &l.background_layer_id {
            map.serialize_entry("background_layer_id", bg_id)?;
        }
        if let Some(loc) = &l.location {
            struct DesignLocSer<'b>(&'b fontdrasil::coords::DesignLocation);
            impl<'b> Serialize for DesignLocSer<'b> {
                fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                    use serde::ser::SerializeMap;
                    let mut m = s.serialize_map(None)?;
                    for (tag, coord) in self.0.iter() {
                        m.serialize_entry(&tag.to_string(), &coord.to_f64())?;
                    }
                    m.end()
                }
            }
            map.serialize_entry("location", &DesignLocSer(loc))?;
        }
        if !l.smart_component_location.is_empty() {
            struct SmartLocSer<'b>(&'b indexmap::IndexMap<String, fontdrasil::coords::DesignCoord>);
            impl<'b> Serialize for SmartLocSer<'b> {
                fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                    use serde::ser::SerializeMap;
                    let mut m = s.serialize_map(Some(self.0.len()))?;
                    for (k, coord) in self.0.iter() {
                        m.serialize_entry(k, &coord.to_f64())?;
                    }
                    m.end()
                }
            }
            map.serialize_entry("smart_component_location", &SmartLocSer(&l.smart_component_location))?;
        }
        if emit_fs {
            map.serialize_entry("format_specific", &l.format_specific)?;
        }
        map.end()
    }
}

struct TypedLayerSliceSer<'a>(&'a [babelfont::Layer], u8);

impl<'a> Serialize for TypedLayerSliceSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for l in self.0 {
            seq.serialize_element(&TypedLayerSer(l, self.1))?;
        }
        seq.end()
    }
}

impl Serialize for TypedGlyph {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let g = self.glyph.as_ref();
        let emit_exported = !g.exported || (self.json_flags & FLAG_EMIT_EXPORTED_TRUE) != 0;
        let mut count = 3 + usize::from(emit_exported); // name, category, layers, [exported]
        if self.id.is_some() {
            count += 1;
        }
        if g.production_name.is_some() {
            count += 1;
        }
        if !g.codepoints.is_empty() {
            count += 1;
        }
        if g.direction.is_some() {
            count += 1;
        }
        if !g.component_axes.is_empty() {
            count += 1;
        }
        let emit_fs = !babelfont::FormatSpecific::is_empty(&g.format_specific)
            || (self.json_flags & FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC) != 0;
        if emit_fs {
            count += 1;
        }
        if let Some(extras) = &self.extras {
            count += extras.len();
        }

        let mut map = serializer.serialize_map(Some(count))?;
        if let Some(id) = &self.id {
            map.serialize_entry("id", id)?;
        }
        map.serialize_entry("name", &g.name)?;
        if let Some(prod) = &g.production_name {
            map.serialize_entry("production_name", prod)?;
        }
        map.serialize_entry("category", &g.category)?;
        if !g.codepoints.is_empty() {
            map.serialize_entry("codepoints", &g.codepoints)?;
        }
        map.serialize_entry("layers", &TypedLayerSliceSer(&g.layers, self.json_flags))?;
        if emit_exported {
            map.serialize_entry("exported", &g.exported)?;
        }
        if let Some(dir) = &g.direction {
            map.serialize_entry("direction", dir)?;
        }
        if !g.component_axes.is_empty() {
            map.serialize_entry("component_axes", &g.component_axes)?;
        }
        if emit_fs {
            map.serialize_entry("format_specific", &g.format_specific)?;
        }
        if let Some(extras) = &self.extras {
            for (k, v) in extras.iter() {
                map.serialize_entry(k, v)?;
            }
        }
        map.end()
    }
}

fn is_known_babelfont_glyph_key(key: &str) -> bool {
    matches!(
        key,
        "name"
            | "production_name"
            | "category"
            | "codepoints"
            | "layers"
            | "exported"
            | "direction"
            | "component_axes"
            | "format_specific"
    )
}

/// CoW glyph slot in `RustDoc`.
#[derive(Debug, Clone)]
pub enum GlyphSlot {
    Typed(TypedGlyph),
    Raw(Arc<Value>),
}

impl GlyphSlot {
    /// Ingest a JSON glyph into `GlyphSlot::Typed` whenever it is a valid
    /// `babelfont::Glyph` (preserving `id` and any extra top-level keys losslessly),
    /// falling back to `GlyphSlot::Raw` for partial/malformed test fixtures.
    pub fn from_value(val: Value) -> Self {
        let Value::Object(mut obj) = val else {
            return Self::Raw(Arc::new(val));
        };
        // Require `name` and `category` so minimal unit-test mocks stay lossless Raw.
        if !obj.get("name").is_some_and(Value::is_string) || !obj.contains_key("category") {
            return Self::Raw(Arc::new(Value::Object(obj)));
        }
        // If any layer carries unknown keys or omits `shapes` (hand-crafted partial test mocks), keep Raw.
        // Also detect lossless JSON key-presence flags for empty anchors/guides and `smooth: false`.
        let mut json_flags: u8 = if obj.contains_key("exported") {
            FLAG_EMIT_EXPORTED_TRUE
        } else {
            0
        };
        if obj.contains_key("format_specific") {
            json_flags |= FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC;
        }
        let mut saw_any_node = false;
        if let Some(Value::Array(layers)) = obj.get("layers") {
            for l in layers {
                if let Some(lo) = l.as_object() {
                    if !lo.contains_key("shapes")
                        || lo.keys().any(|k| !is_known_babelfont_layer_key(k))
                    {
                        return Self::Raw(Arc::new(Value::Object(obj)));
                    }
                    if lo.contains_key("anchors") {
                        json_flags |= FLAG_EMIT_EMPTY_ANCHORS;
                    }
                    if lo.contains_key("format_specific") {
                        json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
                    }
                    if lo.contains_key("guides") {
                        json_flags |= FLAG_EMIT_EMPTY_GUIDES;
                        if let Some(Value::Array(guides)) = lo.get("guides") {
                            for gd in guides {
                                if let Some(go) = gd.as_object() {
                                    if go.contains_key("angle")
                                        || go.get("pos").is_some_and(Value::is_array)
                                    {
                                        return Self::Raw(Arc::new(Value::Object(obj)));
                                    }
                                }
                            }
                        }
                    }
                    if let Some(Value::Array(shapes)) = lo.get("shapes") {
                        for s in shapes {
                            if let Some(Value::Array(nodes)) = s.get("nodes") {
                                for n in nodes {
                                    saw_any_node = true;
                                    if n.get("smooth").is_some() {
                                        json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if !saw_any_node {
            json_flags |= FLAG_EMIT_SMOOTH_FALSE;
        }

        let id = match obj.remove("id") {
            Some(Value::String(s)) => Some(s),
            Some(other) => {
                obj.insert("id".to_string(), other);
                return Self::Raw(Arc::new(Value::Object(obj)));
            }
            None => None,
        };

        let mut extras = Map::new();
        let extra_keys: Vec<String> = obj
            .keys()
            .filter(|k| !is_known_babelfont_glyph_key(k))
            .cloned()
            .collect();
        for k in extra_keys {
            if let Some(v) = obj.remove(&k) {
                extras.insert(k, v);
            }
        }

        match serde_json::from_value::<babelfont::Glyph>(Value::Object(obj.clone())) {
            Ok(glyph) => {
                // If any path/component shape degraded to Shape::Opaque (e.g. partial test node missing `smooth`/`closed`), keep Raw.
                let has_degraded_opaque = glyph.layers.iter().any(|l| {
                    l.shapes.iter().any(|s| {
                        !matches!(s, babelfont::Shape::Path(_) | babelfont::Shape::Component(_))
                    })
                });
                if has_degraded_opaque {
                    if let Some(id_str) = id {
                        obj.insert("id".to_string(), Value::String(id_str));
                    }
                    for (k, v) in extras {
                        obj.insert(k, v);
                    }
                    return Self::Raw(Arc::new(Value::Object(obj)));
                }
                Self::Typed(TypedGlyph {
                    glyph: Arc::new(glyph),
                    id,
                    extras: if extras.is_empty() {
                        None
                    } else {
                        Some(Arc::new(extras))
                    },
                    json_flags,
                })
            }
            Err(_) => {
                if let Some(id_str) = id {
                    obj.insert("id".to_string(), Value::String(id_str));
                }
                for (k, v) in extras {
                    obj.insert(k, v);
                }
                Self::Raw(Arc::new(Value::Object(obj)))
            }
        }
    }

    pub fn name(&self) -> Option<&str> {
        match self {
            Self::Typed(t) => Some(t.glyph.name.as_str()),
            Self::Raw(v) => v.get("name").and_then(Value::as_str),
        }
    }

    pub fn id(&self) -> Option<&str> {
        match self {
            Self::Typed(t) => t.id.as_deref(),
            Self::Raw(v) => v.get("id").and_then(Value::as_str),
        }
    }

    pub fn to_value(&self) -> Value {
        match self {
            Self::Typed(t) => t.to_value(),
            Self::Raw(v) => (**v).clone(),
        }
    }

    pub fn as_typed_arc(&self) -> Option<&Arc<babelfont::Glyph>> {
        match self {
            Self::Typed(t) => Some(&t.glyph),
            Self::Raw(_) => None,
        }
    }

    pub fn to_babelfont_glyph_arc(&self) -> Option<Arc<babelfont::Glyph>> {
        match self {
            Self::Typed(t) => Some(Arc::clone(&t.glyph)),
            Self::Raw(v) => serde_json::from_value::<babelfont::Glyph>((**v).clone())
                .ok()
                .map(Arc::new),
        }
    }
}

impl Serialize for GlyphSlot {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Typed(t) => t.serialize(serializer),
            Self::Raw(v) => v.serialize(serializer),
        }
    }
}

fn is_known_babelfont_layer_key(key: &str) -> bool {
    matches!(
        key,
        "active"
            | "width"
            | "vertical_advance"
            | "vertical_origin"
            | "name"
            | "id"
            | "master"
            | "guides"
            | "shapes"
            | "anchors"
            | "color"
            | "layer_index"
            | "is_background"
            | "background_layer_id"
            | "location"
            | "smart_component_location"
            | "format_specific"
    )
}

/// The single authoritative typed font shared lock-free between the main thread
/// (`DOC_STORE` / `babelfont-model.ts` / Pyodide) and `fontc-worker`
/// (outlines, interpolation, subsetting, compilation).
///
/// Every glyph in `glyphs` is an `Arc<babelfont::Glyph>` pointing to the exact
/// same heap allocation held by `RustDoc.glyphs`. Editing one glyph replaces
/// only one `Arc` pointer — zero cloning of the rest of the font.
#[derive(Debug, Clone)]
pub struct SharedUnifiedFont {
    /// Non-glyph font header (`babelfont::Font` with `glyphs` empty).
    pub header: Arc<babelfont::Font>,
    /// CoW-shared typed glyphs.
    pub glyphs: Vec<Arc<babelfont::Glyph>>,
    /// O(1) lookup by glyph name into `glyphs`.
    pub glyph_index: HashMap<SmolStr, usize>,
    /// Full glyph-name universe from `glyphOrder` + `glyphCatalog` so sparse
    /// cloud rooms can parse FEA without keeping a duplicate worker `Y_DOC`.
    pub glyph_universe: Vec<SmolStr>,
    /// Monotonic revision counter.
    pub revision: u64,
}

impl SharedUnifiedFont {
    /// Split an owned `babelfont::Font` into a `SharedUnifiedFont` with zero
    /// glyph cloning (`std::mem::take` moves every glyph into its own `Arc`).
    pub fn from_font(mut font: babelfont::Font) -> Self {
        let raw_glyphs = std::mem::take(&mut font.glyphs.0);
        let mut glyphs = Vec::with_capacity(raw_glyphs.len());
        let mut glyph_index = HashMap::with_capacity(raw_glyphs.len());
        let mut glyph_universe = Vec::with_capacity(raw_glyphs.len());
        for (i, g) in raw_glyphs.into_iter().enumerate() {
            glyph_index.entry(g.name.clone()).or_insert(i);
            glyph_universe.push(g.name.clone());
            glyphs.push(Arc::new(g));
        }
        Self {
            header: Arc::new(font),
            glyphs,
            glyph_index,
            glyph_universe,
            revision: 1,
        }
    }

    pub fn get_glyph(&self, name: &str) -> Option<&babelfont::Glyph> {
        let idx = *self.glyph_index.get(name)?;
        self.glyphs.get(idx).map(|g| g.as_ref())
    }

    pub fn get_glyph_arc(&self, name: &str) -> Option<&Arc<babelfont::Glyph>> {
        let idx = *self.glyph_index.get(name)?;
        self.glyphs.get(idx)
    }

    /// Collect `roots` and all transitively referenced component glyphs present
    /// in `self.glyphs`.
    pub fn collect_component_closure<'a, S: AsRef<str>>(
        &'a self,
        roots: &[S],
        include_background: bool,
    ) -> HashSet<&'a str> {
        let mut needed: HashSet<&'a str> = HashSet::with_capacity(roots.len());
        let mut pending: Vec<&'a babelfont::Glyph> = Vec::with_capacity(roots.len());
        for root in roots {
            if let Some(glyph) = self.get_glyph(root.as_ref()) {
                if needed.insert(glyph.name.as_str()) {
                    pending.push(glyph);
                }
            }
        }
        while let Some(glyph) = pending.pop() {
            for layer in &glyph.layers {
                if !include_background && layer.is_background {
                    continue;
                }
                for shape in &layer.shapes {
                    if let babelfont::Shape::Component(component) = shape {
                        if let Some(target) = self.get_glyph(component.reference.as_str()) {
                            if needed.insert(target.name.as_str()) {
                                pending.push(target);
                            }
                        }
                    }
                }
            }
        }
        needed
    }

    /// Materialize a transient full `babelfont::Font` (used only for full-font
    /// export/save or legacy callers that require an owned `babelfont::Font`).
    pub fn materialize_full(&self) -> babelfont::Font {
        let mut font = (*self.header).clone();
        font.glyphs = babelfont::GlyphList(self.glyphs.iter().map(|g| (**g).clone()).collect());
        font
    }
}

#[derive(Debug, Clone)]
pub struct RustDoc {
    /// All top-level fields EXCEPT `"glyphs"`.
    pub meta: Arc<Map<String, Value>>,
    /// Ordered glyph records, CoW-shared via `GlyphSlot::Typed(Arc<babelfont::Glyph>)`
    /// (or `GlyphSlot::Raw` for partial test fixtures).
    pub glyphs: Vec<GlyphSlot>,
    /// First index of each glyph name in `glyphs`.
    pub glyph_index: HashMap<SmolStr, usize>,
    /// Monotonic revision counter bumped on every mutation.
    pub revision: u64,
    /// Monotonic revision counter bumped ONLY when `meta` changes, so
    /// `to_shared_unified()` can reuse the cached `header` `Arc` on glyph-only edits.
    pub meta_revision: u64,
    /// Cached parsed `header` (`babelfont::Font` with empty `glyphs`) paired with
    /// the `meta_revision` it was built for.
    pub cached_header: Option<(u64, Arc<babelfont::Font>)>,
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
            let slot = GlyphSlot::from_value(g);
            if let Some(name) = slot.name() {
                glyph_index.entry(SmolStr::new(name)).or_insert(i);
            }
            glyphs.push(slot);
        }
        Ok(Self {
            meta: Arc::new(map),
            glyphs,
            glyph_index,
            revision: 1,
            meta_revision: 1,
            cached_header: None,
        })
    }

    /// Build or update a `SharedUnifiedFont` view sharing this doc's exact
    /// `Arc<babelfont::Glyph>` pointers. Reuses `cached_header` in O(1) when
    /// `meta` has not changed since the last publish.
    pub fn to_shared_unified(&mut self) -> Result<SharedUnifiedFont, String> {
        let header = if let Some((rev, ref cached)) = self.cached_header {
            if rev == self.meta_revision {
                Arc::clone(cached)
            } else {
                let h = Arc::new(self.parse_header_font()?);
                self.cached_header = Some((self.meta_revision, Arc::clone(&h)));
                h
            }
        } else {
            let h = Arc::new(self.parse_header_font()?);
            self.cached_header = Some((self.meta_revision, Arc::clone(&h)));
            h
        };

        let mut glyphs = Vec::with_capacity(self.glyphs.len());
        let mut glyph_index = HashMap::with_capacity(self.glyphs.len());
        for slot in &self.glyphs {
            if let Some(g_arc) = slot.to_babelfont_glyph_arc() {
                let idx = glyphs.len();
                glyph_index.entry(g_arc.name.clone()).or_insert(idx);
                glyphs.push(g_arc);
            }
        }
        let mut universe_set: HashSet<SmolStr> = HashSet::with_capacity(glyphs.len());
        let mut glyph_universe: Vec<SmolStr> = Vec::with_capacity(glyphs.len());
        if let Some(order) = self.meta.get("glyphOrder").and_then(Value::as_array) {
            for v in order {
                if let Some(name) = v.as_str() {
                    let s = SmolStr::new(name);
                    if universe_set.insert(s.clone()) {
                        glyph_universe.push(s);
                    }
                }
            }
        }
        if let Some(cat) = self.meta.get("glyphCatalog").and_then(Value::as_object) {
            for entry in cat.values() {
                if entry.get("deleted").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                if let Some(name) = entry.get("name").and_then(Value::as_str) {
                    let s = SmolStr::new(name);
                    if universe_set.insert(s.clone()) {
                        glyph_universe.push(s);
                    }
                }
            }
        }
        for g in &glyphs {
            if universe_set.insert(g.name.clone()) {
                glyph_universe.push(g.name.clone());
            }
        }
        Ok(SharedUnifiedFont {
            header,
            glyphs,
            glyph_index,
            glyph_universe,
            revision: self.revision,
        })
    }

    fn parse_header_font(&self) -> Result<babelfont::Font, String> {
        let mut map = (*self.meta).clone();
        if !map.contains_key("version") {
            map.insert("version".to_string(), serde_json::json!([1, 0]));
        }
        if !map.contains_key("date") {
            map.insert(
                "date".to_string(),
                Value::String("2020-01-01 00:00:00 +00:00".to_string()),
            );
        }
        if !map.contains_key("names") {
            map.insert("names".to_string(), Value::Object(Map::new()));
        }
        if !map.contains_key("features") {
            if let Ok(v) = serde_json::to_value(babelfont::Features::default()) {
                map.insert("features".to_string(), v);
            }
        } else if let Some(features) = map.get_mut("features") {
            normalize_babelfont_feature_code(features);
        }
        if !map.contains_key("masters") {
            map.insert("masters".to_string(), Value::Array(Vec::new()));
        }
        map.insert("glyphs".to_string(), Value::Array(Vec::new()));
        let mut root = Value::Object(map);
        normalize_whole_floats(&mut root);
        serde_json::from_value::<babelfont::Font>(root)
            .map_err(|e| format!("Failed to parse babelfont header: {e}"))
    }

    pub fn typed_glyph_count(&self) -> usize {
        self.glyphs
            .iter()
            .filter(|g| matches!(g, GlyphSlot::Typed(_)))
            .count()
    }

    pub fn rebuild_glyph_index(&mut self) {
        self.glyph_index.clear();
        for (i, g) in self.glyphs.iter().enumerate() {
            if let Some(name) = g.name() {
                self.glyph_index.entry(SmolStr::new(name)).or_insert(i);
            }
        }
    }

    /// O(1) insert or in-place replace of a glyph from JSON by `name`.
    pub fn upsert_glyph(&mut self, value: Value) {
        let slot = GlyphSlot::from_value(value);
        if let Some(name) = slot.name().map(SmolStr::new) {
            if let Some(&idx) = self.glyph_index.get(name.as_str()) {
                self.glyphs[idx] = slot;
                self.revision += 1;
                return;
            }
            let idx = self.glyphs.len();
            self.glyph_index.insert(name, idx);
            self.glyphs.push(slot);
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
            g.name()
                .and_then(|n| rank.get(n).copied())
                .unwrap_or(fallback)
        });
        self.rebuild_glyph_index();
        self.revision += 1;
    }

    pub fn to_value(&self) -> Value {
        let mut out = (*self.meta).clone();
        let glyphs: Vec<Value> = self.glyphs.iter().map(GlyphSlot::to_value).collect();
        out.insert("glyphs".to_string(), Value::Array(glyphs));
        Value::Object(out)
    }

    pub fn to_json_string(&self) -> Result<String, String> {
        struct GlyphSlotSlice<'a>(&'a [GlyphSlot]);
        impl<'a> Serialize for GlyphSlotSlice<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeSeq;
                let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
                for g in self.0 {
                    seq.serialize_element(g)?;
                }
                seq.end()
            }
        }
        struct RustDocRef<'a>(&'a RustDoc);
        impl<'a> Serialize for RustDocRef<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeMap;
                let mut map = serializer.serialize_map(Some(self.0.meta.len() + 1))?;
                for (k, v) in self.0.meta.iter() {
                    map.serialize_entry(k, v)?;
                }
                map.serialize_entry("glyphs", &GlyphSlotSlice(&self.0.glyphs))?;
                map.end()
            }
        }
        serde_json::to_string(&RustDocRef(self)).map_err(|e| e.to_string())
    }

    pub fn materialize_babelfont(&self) -> Result<babelfont::Font, String> {
        // Fast path: parse tiny header + clone typed glyphs directly
        if let Ok(mut font) = self.parse_header_font() {
            let mut all_ok = true;
            let mut glyphs = Vec::with_capacity(self.glyphs.len());
            for slot in &self.glyphs {
                match slot {
                    GlyphSlot::Typed(t) => glyphs.push((*t.glyph).clone()),
                    GlyphSlot::Raw(v) => {
                        if let Ok(g) = serde_json::from_value::<babelfont::Glyph>((**v).clone()) {
                            glyphs.push(g);
                        } else {
                            all_ok = false;
                            break;
                        }
                    }
                }
            }
            if all_ok {
                font.glyphs = babelfont::GlyphList(glyphs);
                return Ok(font);
            }
        }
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

    pub fn get_path(&self, path: &[PathSeg]) -> Option<Cow<'_, Value>> {
        if path.is_empty() {
            return None;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    return None;
                }
                let g_idx = self.resolve_glyph_index(&path[1])?;
                return get_glyph_slot_path(&self.glyphs[g_idx], &path[2..]);
            }
            let mut cur = self.meta.get(k)?;
            for seg in &path[1..] {
                cur = step_ref(cur, seg)?;
            }
            return Some(Cow::Borrowed(cur));
        }
        None
    }

    /// Stream JSON directly from `TypedGlyph`, `TypedLayerSliceSer`,
    /// `TypedLayerSer`, `TypedShapeSliceSer`, `TypedShapeSer`,
    /// `TypedNodeSliceSer`, and `TypedGuideSliceSer` with zero intermediate
    /// `serde_json::Value` DOM allocation, falling back to `get_path` for
    /// `Raw` slots, font metadata, and rare sub-paths.
    pub fn get_path_json_string(
        &self,
        path: &[PathSeg],
    ) -> Result<Option<String>, serde_json::Error> {
        if path.is_empty() {
            return Ok(None);
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    return Ok(Some(serde_json::to_string(&self.glyphs)?));
                }
                let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                    return Ok(None);
                };
                if let GlyphSlot::Typed(t) = &self.glyphs[g_idx] {
                    if let Some(res) = get_typed_glyph_path_json_string(t, &path[2..]) {
                        return res;
                    }
                }
            }
        }
        match self.get_path(path) {
            Some(v) => Ok(Some(serde_json::to_string(v.as_ref())?)),
            None => Ok(None),
        }
    }

    pub fn get_path_kind(&self, path: &[PathSeg]) -> u8 {
        if path.is_empty() {
            return 7;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    return 6;
                }
                let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                    return 0;
                };
                if path.len() == 2 {
                    return 7;
                }
                if let GlyphSlot::Typed(t) = &self.glyphs[g_idx] {
                    if let Some(code) = typed_glyph_path_kind(t, &path[2..]) {
                        return code;
                    }
                }
            }
        }
        match self.get_path(path).as_deref() {
            None => 0,
            Some(Value::Null) => 1,
            Some(Value::Bool(false)) => 2,
            Some(Value::Bool(true)) => 3,
            Some(Value::Number(_)) => 4,
            Some(Value::String(_)) => 5,
            Some(Value::Array(_)) => 6,
            Some(Value::Object(_)) => 7,
        }
    }

    pub fn get_path_str(&self, path: &[PathSeg]) -> Option<String> {
        if let Some(PathSeg::Key(k)) = path.first() {
            if k == "glyphs" && path.len() >= 3 {
                let g_idx = self.resolve_glyph_index(&path[1])?;
                if let GlyphSlot::Typed(t) = &self.glyphs[g_idx] {
                    if let Some(opt_str) = typed_glyph_path_str(t, &path[2..]) {
                        return opt_str;
                    }
                }
            }
        }
        self.get_path(path)
            .and_then(|v| v.as_str().map(str::to_string))
    }

    pub fn get_path_f64(&self, path: &[PathSeg]) -> f64 {
        if let Some(PathSeg::Key(k)) = path.first() {
            if k == "glyphs" && path.len() >= 3 {
                if let Some(g_idx) = self.resolve_glyph_index(&path[1]) {
                    if let GlyphSlot::Typed(t) = &self.glyphs[g_idx] {
                        if let Some(val) = typed_glyph_path_f64(t, &path[2..]) {
                            return val;
                        }
                    }
                }
            }
        }
        self.get_path(path)
            .and_then(|v| v.as_f64())
            .unwrap_or(f64::NAN)
    }

    pub fn set_path(&mut self, path: &[PathSeg], value: Value) -> bool {
        if path.is_empty() {
            if let Ok(next) = Self::from_value(value) {
                self.meta = next.meta;
                self.glyphs = next.glyphs;
                self.glyph_index = next.glyph_index;
                self.revision += 1;
                self.meta_revision += 1;
                self.cached_header = None;
                return true;
            }
            return false;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    if let Value::Array(arr) = value {
                        self.glyphs = arr.into_iter().map(GlyphSlot::from_value).collect();
                        self.rebuild_glyph_index();
                        self.revision += 1;
                        return true;
                    }
                    return false;
                }
                if path.len() == 2 {
                    match &path[1] {
                        PathSeg::Index(i) if *i < self.glyphs.len() => {
                            let old_name = self.glyphs[*i].name().map(SmolStr::new);
                            let slot = GlyphSlot::from_value(value);
                            let new_name = slot.name().map(SmolStr::new);
                            self.glyphs[*i] = slot;
                            if old_name != new_name {
                                self.rebuild_glyph_index();
                            }
                            self.revision += 1;
                            return true;
                        }
                        PathSeg::Key(name) => {
                            let slot = GlyphSlot::from_value(value);
                            if let Some(&idx) = self.glyph_index.get(name.as_str()) {
                                let old_name = self.glyphs[idx].name().map(SmolStr::new);
                                let new_name = slot.name().map(SmolStr::new);
                                self.glyphs[idx] = slot;
                                if old_name != new_name {
                                    self.rebuild_glyph_index();
                                }
                            } else {
                                let idx = self.glyphs.len();
                                let final_name = slot
                                    .name()
                                    .map(SmolStr::new)
                                    .unwrap_or_else(|| SmolStr::new(name.as_str()));
                                self.glyphs.push(slot);
                                self.glyph_index.insert(final_name, idx);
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
                let ok = set_glyph_slot_path(&mut self.glyphs[g_idx], &path[2..], value);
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
                self.meta_revision += 1;
                return true;
            }
            let entry = meta_mut
                .entry(k.clone())
                .or_insert_with(|| Value::Object(Map::new()));
            let ok = set_nested(entry, &path[1..], value);
            if ok {
                self.revision += 1;
                self.meta_revision += 1;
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
                let ok = delete_glyph_slot_path(&mut self.glyphs[g_idx], &path[2..]);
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
                    self.meta_revision += 1;
                }
                return removed;
            }
            let Some(entry) = meta_mut.get_mut(k) else {
                return false;
            };
            let ok = delete_nested(entry, &path[1..]);
            if ok {
                self.revision += 1;
                self.meta_revision += 1;
            }
            return ok;
        }
        false
    }

    pub fn array_len(&self, path: &[PathSeg]) -> i32 {
        if let Some(PathSeg::Key(k)) = path.first() {
            if k == "glyphs" {
                if path.len() == 1 {
                    return self.glyphs.len() as i32;
                }
                if let Some(g_idx) = self.resolve_glyph_index(&path[1]) {
                    if let GlyphSlot::Typed(t) = &self.glyphs[g_idx] {
                        if let Some(len) = typed_glyph_array_len(t, &path[2..]) {
                            return len;
                        }
                    }
                }
            }
        }
        match self.get_path(path).as_deref() {
            Some(Value::Array(arr)) => arr.len() as i32,
            _ => -1,
        }
    }

    pub fn array_push(&mut self, path: &[PathSeg], value: Value) -> i32 {
        if let Some(PathSeg::Key(k)) = path.first() {
            if k == "glyphs" {
                if path.len() == 1 {
                    let idx = self.glyphs.len();
                    let slot = GlyphSlot::from_value(value);
                    if let Some(name) = slot.name() {
                        self.glyph_index.entry(SmolStr::new(name)).or_insert(idx);
                    }
                    self.glyphs.push(slot);
                    self.revision += 1;
                    return self.glyphs.len() as i32;
                }
                let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                    return -1;
                };
                let len = push_glyph_slot_array(&mut self.glyphs[g_idx], &path[2..], value);
                if len >= 0 {
                    self.revision += 1;
                }
                return len;
            }
        }
        if let Some(arr) = self.get_meta_array_mut(path) {
            arr.push(value);
            let len = arr.len() as i32;
            self.revision += 1;
            self.meta_revision += 1;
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
        if let Some(PathSeg::Key(k)) = path.first() {
            if k == "glyphs" {
                if path.len() == 1 {
                    let s = start.min(self.glyphs.len());
                    let end = s.saturating_add(delete_count).min(self.glyphs.len());
                    let replacement: Vec<GlyphSlot> =
                        items.into_iter().map(GlyphSlot::from_value).collect();
                    let removed: Vec<Value> = self
                        .glyphs
                        .splice(s..end, replacement)
                        .map(|g| g.to_value())
                        .collect();
                    self.rebuild_glyph_index();
                    self.revision += 1;
                    return Some(removed);
                }
                let g_idx = self.resolve_glyph_index(&path[1])?;
                let removed = splice_glyph_slot_array(
                    &mut self.glyphs[g_idx],
                    &path[2..],
                    start,
                    delete_count,
                    items,
                )?;
                self.revision += 1;
                return Some(removed);
            }
        }
        let arr = self.get_meta_array_mut(path)?;
        let s = start.min(arr.len());
        let end = s.saturating_add(delete_count).min(arr.len());
        let removed: Vec<Value> = arr.splice(s..end, items).collect();
        self.revision += 1;
        self.meta_revision += 1;
        Some(removed)
    }

    fn get_meta_array_mut(&mut self, path: &[PathSeg]) -> Option<&mut Vec<Value>> {
        if path.is_empty() {
            return None;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                return None;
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
    // Hot zero-string integer-indexed accessors (native typed fast path!)
    // ========================================================================

    pub fn drawing_get_width(&self, glyph_idx: usize, layer_idx: usize) -> f64 {
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => t
                .glyph
                .layers
                .get(layer_idx)
                .map(|l| l.width as f64)
                .unwrap_or(f64::NAN),
            Some(GlyphSlot::Raw(g)) => g
                .get("layers")
                .and_then(Value::as_array)
                .and_then(|a| a.get(layer_idx))
                .and_then(|l| l.get("width"))
                .and_then(Value::as_f64)
                .unwrap_or(f64::NAN),
            None => f64::NAN,
        }
    }

    pub fn drawing_set_width(&mut self, glyph_idx: usize, layer_idx: usize, width: f64) -> bool {
        if !width.is_finite() {
            return false;
        }
        let Some(slot) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        match slot {
            GlyphSlot::Typed(t) => {
                if layer_idx >= t.glyph.layers.len() {
                    return false;
                }
                Arc::make_mut(&mut t.glyph).layers[layer_idx].width = width as f32;
                self.revision += 1;
                true
            }
            GlyphSlot::Raw(g) => {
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
        }
    }

    fn get_raw_shape_ref(&self, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> Option<&Value> {
        let GlyphSlot::Raw(g) = self.glyphs.get(glyph_idx)? else {
            return None;
        };
        g.get("layers")?
            .as_array()?
            .get(layer_idx)?
            .get("shapes")?
            .as_array()?
            .get(shape_idx)
    }

    pub fn node_count(&self, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> i32 {
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => match t
                .glyph
                .layers
                .get(layer_idx)
                .and_then(|l| l.shapes.get(shape_idx))
            {
                Some(babelfont::Shape::Path(p)) => p.nodes.len() as i32,
                _ => -1,
            },
            Some(GlyphSlot::Raw(_)) => {
                let Some(s) = self.get_raw_shape_ref(glyph_idx, layer_idx, shape_idx) else {
                    return -1;
                };
                let nodes = s
                    .get("nodes")
                    .or_else(|| s.get("Path").and_then(|p| p.get("nodes")));
                nodes.and_then(Value::as_array).map(|a| a.len() as i32).unwrap_or(-1)
            }
            None => -1,
        }
    }

    pub fn node_get_coord(
        &self,
        glyph_idx: usize,
        layer_idx: usize,
        shape_idx: usize,
        node_idx: usize,
        axis: &str,
    ) -> f64 {
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => match t
                .glyph
                .layers
                .get(layer_idx)
                .and_then(|l| l.shapes.get(shape_idx))
            {
                Some(babelfont::Shape::Path(p)) => p
                    .nodes
                    .get(node_idx)
                    .map(|n| if axis == "x" { n.x } else { n.y })
                    .unwrap_or(f64::NAN),
                _ => f64::NAN,
            },
            Some(GlyphSlot::Raw(_)) => {
                let Some(s) = self.get_raw_shape_ref(glyph_idx, layer_idx, shape_idx) else {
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
            None => f64::NAN,
        }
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
        if !x.is_finite() || !y.is_finite() {
            return false;
        }
        let Some(slot) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        match slot {
            GlyphSlot::Typed(t) => {
                let valid = matches!(
                    t.glyph
                        .layers
                        .get(layer_idx)
                        .and_then(|l| l.shapes.get(shape_idx)),
                    Some(babelfont::Shape::Path(p)) if node_idx < p.nodes.len()
                );
                if !valid {
                    return false;
                }
                if let babelfont::Shape::Path(p) =
                    &mut Arc::make_mut(&mut t.glyph).layers[layer_idx].shapes[shape_idx]
                {
                    p.nodes[node_idx].x = x;
                    p.nodes[node_idx].y = y;
                    self.revision += 1;
                    return true;
                }
                false
            }
            GlyphSlot::Raw(g) => {
                let (Some(nx), Some(ny)) = (
                    serde_json::Number::from_f64(x),
                    serde_json::Number::from_f64(y),
                ) else {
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
        }
    }

    pub fn anchor_get_coord(
        &self,
        glyph_idx: usize,
        layer_idx: usize,
        anchor_idx: usize,
        axis: &str,
    ) -> f64 {
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => {
                let Some(anchor) = t
                    .glyph
                    .layers
                    .get(layer_idx)
                    .and_then(|l| l.anchors.get(anchor_idx))
                else {
                    return f64::NAN;
                };
                if axis == "x" {
                    anchor.x
                } else {
                    anchor.y
                }
            }
            Some(GlyphSlot::Raw(g)) => g
                .get("layers")
                .and_then(Value::as_array)
                .and_then(|a| a.get(layer_idx))
                .and_then(|l| l.get("anchors"))
                .and_then(Value::as_array)
                .and_then(|a| a.get(anchor_idx))
                .and_then(|a| a.get(axis))
                .and_then(Value::as_f64)
                .unwrap_or(f64::NAN),
            None => f64::NAN,
        }
    }

    pub fn anchor_set_xy(
        &mut self,
        glyph_idx: usize,
        layer_idx: usize,
        anchor_idx: usize,
        x: f64,
        y: f64,
    ) -> bool {
        if !x.is_finite() || !y.is_finite() {
            return false;
        }
        let Some(slot) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        match slot {
            GlyphSlot::Typed(t) => {
                let valid = t
                    .glyph
                    .layers
                    .get(layer_idx)
                    .is_some_and(|l| anchor_idx < l.anchors.len());
                if !valid {
                    return false;
                }
                let anchor = &mut Arc::make_mut(&mut t.glyph).layers[layer_idx].anchors[anchor_idx];
                anchor.x = x;
                anchor.y = y;
                self.revision += 1;
                true
            }
            GlyphSlot::Raw(g) => {
                let (Some(nx), Some(ny)) = (
                    serde_json::Number::from_f64(x),
                    serde_json::Number::from_f64(y),
                ) else {
                    return false;
                };
                let Some(anchor) = Arc::make_mut(g)
                    .get_mut("layers")
                    .and_then(Value::as_array_mut)
                    .and_then(|a| a.get_mut(layer_idx))
                    .and_then(|l| l.get_mut("anchors"))
                    .and_then(Value::as_array_mut)
                    .and_then(|a| a.get_mut(anchor_idx))
                    .and_then(Value::as_object_mut)
                else {
                    return false;
                };
                anchor.insert("x".to_string(), Value::Number(nx));
                anchor.insert("y".to_string(), Value::Number(ny));
                self.revision += 1;
                true
            }
        }
    }

    pub fn component_set_translation(
        &mut self,
        glyph_idx: usize,
        layer_idx: usize,
        shape_idx: usize,
        tx: f64,
        ty: f64,
    ) -> bool {
        if !tx.is_finite() || !ty.is_finite() {
            return false;
        }
        let Some(slot) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        match slot {
            GlyphSlot::Typed(t) => {
                let valid = matches!(
                    t.glyph
                        .layers
                        .get(layer_idx)
                        .and_then(|l| l.shapes.get(shape_idx)),
                    Some(babelfont::Shape::Component(_))
                );
                if !valid {
                    return false;
                }
                if let babelfont::Shape::Component(comp) =
                    &mut Arc::make_mut(&mut t.glyph).layers[layer_idx].shapes[shape_idx]
                {
                    comp.transform.translation = (tx, ty);
                    self.revision += 1;
                    return true;
                }
                false
            }
            GlyphSlot::Raw(g) => {
                let (Some(ntx), Some(nty)) = (
                    serde_json::Number::from_f64(tx),
                    serde_json::Number::from_f64(ty),
                ) else {
                    return false;
                };
                let Some(shape) = Arc::make_mut(g)
                    .get_mut("layers")
                    .and_then(Value::as_array_mut)
                    .and_then(|a| a.get_mut(layer_idx))
                    .and_then(|l| l.get_mut("shapes"))
                    .and_then(Value::as_array_mut)
                    .and_then(|a| a.get_mut(shape_idx))
                    .and_then(Value::as_object_mut)
                else {
                    return false;
                };
                let target = if shape.get("transform").is_some() {
                    shape.get_mut("transform").and_then(Value::as_object_mut)
                } else {
                    shape
                        .get_mut("Component")
                        .and_then(Value::as_object_mut)
                        .and_then(|c| c.get_mut("transform"))
                        .and_then(Value::as_object_mut)
                };
                let Some(transform) = target else {
                    return false;
                };
                transform.insert(
                    "translation".to_string(),
                    Value::Array(vec![Value::Number(ntx), Value::Number(nty)]),
                );
                self.revision += 1;
                true
            }
        }
    }

    /// Pack a drawing's path contours into `[pathCount, (closed, nodeCount, (x, y, typeCode, smooth)...), ...]`.
    pub fn drawing_render_buffer(&self, glyph_idx: usize, layer_idx: usize) -> Vec<f64> {
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => {
                let Some(layer) = t.glyph.layers.get(layer_idx) else {
                    return vec![0.0];
                };
                let mut out = Vec::with_capacity(64);
                let mut path_count = 0usize;
                out.push(0.0);
                for shape in &layer.shapes {
                    let babelfont::Shape::Path(p) = shape else {
                        continue;
                    };
                    path_count += 1;
                    out.push(if p.closed { 1.0 } else { 0.0 });
                    out.push(p.nodes.len() as f64);
                    for n in &p.nodes {
                        out.push(n.x);
                        out.push(n.y);
                        let tc = match n.nodetype {
                            babelfont::NodeType::Move => 0.0,
                            babelfont::NodeType::Line => 1.0,
                            babelfont::NodeType::OffCurve => 2.0,
                            babelfont::NodeType::QCurve => 4.0,
                            _ => 3.0,
                        };
                        out.push(tc);
                        out.push(if n.smooth { 1.0 } else { 0.0 });
                    }
                }
                out[0] = path_count as f64;
                out
            }
            Some(GlyphSlot::Raw(g)) => {
                let Some(shapes) = g
                    .get("layers")
                    .and_then(Value::as_array)
                    .and_then(|a| a.get(layer_idx))
                    .and_then(|l| l.get("shapes"))
                    .and_then(Value::as_array)
                else {
                    return vec![0.0];
                };

                let mut out = Vec::with_capacity(64);
                let mut path_count = 0usize;
                out.push(0.0);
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
            None => vec![0.0],
        }
    }

    /// Compute the exact sorted & filtered foreground drawing indices for a glyph
    /// (matching `Glyph.drawings` in `babelfont-model.ts`).
    pub fn glyph_drawing_indices(&self, glyph_idx: usize) -> Vec<i32> {
        let masters = self.meta.get("masters").and_then(Value::as_array);
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => {
                let layers = &t.glyph.layers;
                let Some(masters) = masters.filter(|m| !m.is_empty()) else {
                    return (0..layers.len() as i32).collect();
                };
                let mut station_index_by_id: HashMap<&str, usize> =
                    HashMap::with_capacity(masters.len());
                for (idx, m) in masters.iter().enumerate() {
                    if let Some(id) = m.get("id").and_then(Value::as_str) {
                        station_index_by_id.entry(id).or_insert(idx);
                    }
                }
                let mut filtered: Vec<(usize, usize, u8)> = Vec::with_capacity(layers.len());
                for (i, layer) in layers.iter().enumerate() {
                    if layer.is_background || layer.is_feature_variation() {
                        continue;
                    }
                    let (is_default, is_associated, sid) = match &layer.master {
                        babelfont::LayerType::DefaultForMaster(s) => (true, false, Some(s.as_str())),
                        babelfont::LayerType::AssociatedWithMaster(s) => {
                            (false, true, Some(s.as_str()))
                        }
                        babelfont::LayerType::FreeFloating => (false, false, layer.id.as_deref()),
                    };
                    let has_brace_loc = layer
                        .location
                        .as_ref()
                        .map(|loc| !loc.iter().next().is_none())
                        .unwrap_or(false);
                    if !is_default && !(is_associated && has_brace_loc) {
                        continue;
                    }
                    let Some(sid) = sid.or(layer.id.as_deref()) else {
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
            Some(GlyphSlot::Raw(g)) => {
                let Some(layers) = g.get("layers").and_then(Value::as_array) else {
                    return vec![-1];
                };
                let Some(masters) = masters.filter(|m| !m.is_empty()) else {
                    return (0..layers.len() as i32).collect();
                };
                let mut station_index_by_id: HashMap<&str, usize> =
                    HashMap::with_capacity(masters.len());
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
            None => vec![-1],
        }
    }

    /// Return the shape indices of all paths in `(glyph_idx, layer_idx)`.
    pub fn drawing_path_indices(&self, glyph_idx: usize, layer_idx: usize) -> Vec<i32> {
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => {
                let Some(layer) = t.glyph.layers.get(layer_idx) else {
                    return Vec::new();
                };
                let mut out = Vec::with_capacity(layer.shapes.len());
                for (i, s) in layer.shapes.iter().enumerate() {
                    if matches!(s, babelfont::Shape::Path(_)) {
                        out.push(i as i32);
                    }
                }
                out
            }
            Some(GlyphSlot::Raw(g)) => {
                let Some(shapes) = g
                    .get("layers")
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
            None => Vec::new(),
        }
    }

    /// Compute exact Bézier bounding box `[min_x, min_y, max_x, max_y]` for a
    /// drawing, recursively resolving components with affine transforms.
    pub fn drawing_bounds(
        &self,
        glyph_idx: usize,
        layer_idx: usize,
        include_anchors: bool,
    ) -> Vec<f64> {
        let Some(slot) = self.glyphs.get(glyph_idx) else {
            return Vec::new();
        };
        let mut bounds: Option<kurbo::Rect> = None;
        let mut visited: HashSet<usize> = HashSet::new();
        visited.insert(glyph_idx);

        match slot {
            GlyphSlot::Typed(t) => {
                let Some(layer) = t.glyph.layers.get(layer_idx) else {
                    return Vec::new();
                };
                let station_id = typed_layer_station_id(layer);
                self.accumulate_typed_layer_bounds(
                    layer,
                    kurbo::Affine::IDENTITY,
                    station_id,
                    &mut visited,
                    &mut bounds,
                );
                if include_anchors {
                    for a in &layer.anchors {
                        if a.x.is_finite() && a.y.is_finite() {
                            union_rect(&mut bounds, kurbo::Rect::new(a.x, a.y, a.x, a.y));
                        }
                    }
                }
            }
            GlyphSlot::Raw(g) => {
                let Some(layer) = g
                    .get("layers")
                    .and_then(Value::as_array)
                    .and_then(|a| a.get(layer_idx))
                else {
                    return Vec::new();
                };
                let station_id = layer_station_id(layer);
                self.accumulate_raw_layer_bounds(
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
            }
        }
        match bounds {
            Some(r) => vec![r.x0, r.y0, r.x1, r.y1],
            None => Vec::new(),
        }
    }

    fn accumulate_typed_layer_bounds(
        &self,
        layer: &babelfont::Layer,
        transform: kurbo::Affine,
        station_id: Option<&str>,
        visited: &mut HashSet<usize>,
        bounds: &mut Option<kurbo::Rect>,
    ) {
        for shape in &layer.shapes {
            match shape {
                babelfont::Shape::Path(p) => {
                    accumulate_typed_path_bounds(p, transform, bounds);
                }
                babelfont::Shape::Component(comp) => {
                    let Some(&ref_idx) = self.glyph_index.get(comp.reference.as_str()) else {
                        continue;
                    };
                    if !visited.insert(ref_idx) {
                        continue;
                    }
                    let comp_affine = comp.transform.as_affine();
                    match self.glyphs.get(ref_idx) {
                        Some(GlyphSlot::Typed(ref_t)) => {
                            if let Some(ref_layer) =
                                find_matching_typed_layer(&ref_t.glyph, station_id)
                            {
                                self.accumulate_typed_layer_bounds(
                                    ref_layer,
                                    transform * comp_affine,
                                    station_id,
                                    visited,
                                    bounds,
                                );
                            }
                        }
                        Some(GlyphSlot::Raw(ref_g)) => {
                            if let Some(ref_layer) = find_matching_layer(ref_g, station_id) {
                                self.accumulate_raw_layer_bounds(
                                    ref_layer,
                                    transform * comp_affine,
                                    station_id,
                                    visited,
                                    bounds,
                                );
                            }
                        }
                        None => {}
                    }
                    visited.remove(&ref_idx);
                }
                _ => {}
            }
        }
    }

    fn accumulate_raw_layer_bounds(
        &self,
        layer: &Value,
        transform: kurbo::Affine,
        station_id: Option<&str>,
        visited: &mut HashSet<usize>,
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
                let comp_affine = parse_component_affine(comp.get("transform"));
                match self.glyphs.get(ref_idx) {
                    Some(GlyphSlot::Typed(ref_t)) => {
                        if let Some(ref_layer) = find_matching_typed_layer(&ref_t.glyph, station_id)
                        {
                            self.accumulate_typed_layer_bounds(
                                ref_layer,
                                transform * comp_affine,
                                station_id,
                                visited,
                                bounds,
                            );
                        }
                    }
                    Some(GlyphSlot::Raw(ref_g)) => {
                        if let Some(ref_layer) = find_matching_layer(ref_g, station_id) {
                            self.accumulate_raw_layer_bounds(
                                ref_layer,
                                transform * comp_affine,
                                station_id,
                                visited,
                                bounds,
                            );
                        }
                    }
                    None => {}
                }
                visited.remove(&ref_idx);
            }
        }
    }
}

// ============================================================================
// TypedGlyph fast path helpers for generic path reads/writes
// ============================================================================

fn get_glyph_slot_path<'a>(slot: &'a GlyphSlot, sub: &[PathSeg]) -> Option<Cow<'a, Value>> {
    match slot {
        GlyphSlot::Raw(v) => {
            let mut cur: &Value = v.as_ref();
            for seg in sub {
                cur = step_ref(cur, seg)?;
            }
            Some(Cow::Borrowed(cur))
        }
        GlyphSlot::Typed(t) => get_typed_glyph_path(t, sub).map(Cow::Owned),
    }
}

fn get_typed_glyph_path_json_string(
    t: &TypedGlyph,
    sub: &[PathSeg],
) -> Option<Result<Option<String>, serde_json::Error>> {
    let g = t.glyph.as_ref();
    let emit_smooth = (t.json_flags & FLAG_EMIT_SMOOTH_FALSE) != 0;
    match sub {
        [] => Some(serde_json::to_string(t).map(Some)),
        [PathSeg::Key(k)] if k == "layers" => {
            Some(serde_json::to_string(&TypedLayerSliceSer(&g.layers, t.json_flags)).map(Some))
        }
        [PathSeg::Key(k), PathSeg::Index(l)] if k == "layers" => match g.layers.get(*l) {
            Some(layer) => {
                Some(serde_json::to_string(&TypedLayerSer(layer, t.json_flags)).map(Some))
            }
            None => Some(Ok(None)),
        },
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)] if k == "layers" => {
            let Some(layer) = g.layers.get(*l) else {
                return Some(Ok(None));
            };
            match f.as_str() {
                "shapes" => {
                    Some(serde_json::to_string(&TypedShapeSliceSer(&layer.shapes, emit_smooth)).map(Some))
                }
                "guides" => {
                    if layer.guides.is_empty() && (t.json_flags & FLAG_EMIT_EMPTY_GUIDES) == 0 {
                        Some(Ok(None))
                    } else {
                        Some(serde_json::to_string(&TypedGuideSliceSer(&layer.guides)).map(Some))
                    }
                }
                "anchors" => {
                    if layer.anchors.is_empty() && (t.json_flags & FLAG_EMIT_EMPTY_ANCHORS) == 0 {
                        Some(Ok(None))
                    } else {
                        Some(serde_json::to_string(&layer.anchors).map(Some))
                    }
                }
                _ => None,
            }
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si)]
            if k == "layers" && s == "shapes" =>
        {
            match g.layers.get(*l).and_then(|ly| ly.shapes.get(*si)) {
                Some(shape) => {
                    Some(serde_json::to_string(&TypedShapeSer(shape, emit_smooth)).map(Some))
                }
                None => Some(Ok(None)),
            }
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(n)]
            if k == "layers" && s == "shapes" && n == "nodes" =>
        {
            match g.layers.get(*l).and_then(|ly| ly.shapes.get(*si)) {
                Some(babelfont::Shape::Path(p)) => {
                    Some(serde_json::to_string(&TypedNodeSliceSer(&p.nodes, emit_smooth)).map(Some))
                }
                _ => Some(Ok(None)),
            }
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(n), PathSeg::Index(ni)]
            if k == "layers" && s == "shapes" && n == "nodes" =>
        {
            match g.layers.get(*l).and_then(|ly| ly.shapes.get(*si)) {
                Some(babelfont::Shape::Path(p)) => match p.nodes.get(*ni) {
                    Some(node) => {
                        Some(serde_json::to_string(&TypedNodeSer(node, emit_smooth)).map(Some))
                    }
                    None => Some(Ok(None)),
                },
                _ => Some(Ok(None)),
            }
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(gd), PathSeg::Index(gi)]
            if k == "layers" && gd == "guides" =>
        {
            match g.layers.get(*l).and_then(|ly| ly.guides.get(*gi)) {
                Some(guide) => Some(serde_json::to_string(&TypedGuideSer(guide)).map(Some)),
                None => Some(Ok(None)),
            }
        }
        _ => None,
    }
}

fn get_typed_glyph_path(t: &TypedGlyph, sub: &[PathSeg]) -> Option<Value> {
    if sub.is_empty() {
        return Some(t.to_value());
    }
    let g = t.glyph.as_ref();
    let PathSeg::Key(field) = &sub[0] else {
        return None;
    };
    let rest = &sub[1..];
    match field.as_str() {
        "id" => {
            if rest.is_empty() {
                t.id.as_ref().map(|s| Value::String(s.clone()))
            } else {
                None
            }
        }
        "name" => {
            if rest.is_empty() {
                Some(Value::String(g.name.to_string()))
            } else {
                None
            }
        }
        "production_name" => {
            if rest.is_empty() {
                g.production_name
                    .as_ref()
                    .map(|s| Value::String(s.to_string()))
            } else {
                None
            }
        }
        "exported" => {
            if rest.is_empty() {
                if g.exported {
                    // Matches serde skip_serializing_if = "is_true" when absent,
                    // or explicit true if caller reads it directly.
                    Some(Value::Bool(true))
                } else {
                    Some(Value::Bool(false))
                }
            } else {
                None
            }
        }
        "category" => {
            let v = serde_json::to_value(&g.category).ok()?;
            step_owned(v, rest)
        }
        "codepoints" => {
            if g.codepoints.is_empty() {
                return None;
            }
            if rest.is_empty() {
                return serde_json::to_value(&g.codepoints).ok();
            }
            if let [PathSeg::Index(i)] = rest {
                return g.codepoints.get(*i).map(|cp| Value::from(*cp));
            }
            None
        }
        "direction" => {
            let dir = g.direction.as_ref()?;
            let v = serde_json::to_value(dir).ok()?;
            step_owned(v, rest)
        }
        "component_axes" => {
            let v = serde_json::to_value(&g.component_axes).ok()?;
            step_owned(v, rest)
        }
        "format_specific" => {
            if babelfont::FormatSpecific::is_empty(&g.format_specific) {
                if rest.is_empty() && (t.json_flags & FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC) != 0 {
                    return Some(Value::Object(Map::new()));
                }
                return None;
            }
            let v = serde_json::to_value(&g.format_specific).ok()?;
            step_owned(v, rest)
        }
        "layers" => {
            if rest.is_empty() {
                return serde_json::to_value(&TypedLayerSliceSer(&g.layers, t.json_flags)).ok();
            }
            let PathSeg::Index(l_idx) = rest[0] else {
                return None;
            };
            let layer = g.layers.get(l_idx)?;
            get_typed_layer_path(layer, t.json_flags, &rest[1..])
        }
        other => {
            let extras = t.extras.as_ref()?;
            let mut cur = extras.get(other)?;
            for seg in rest {
                cur = step_ref(cur, seg)?;
            }
            Some(cur.clone())
        }
    }
}

fn get_typed_layer_path(layer: &babelfont::Layer, flags: u8, sub: &[PathSeg]) -> Option<Value> {
    if sub.is_empty() {
        return serde_json::to_value(&TypedLayerSer(layer, flags)).ok();
    }
    let emit_smooth = (flags & FLAG_EMIT_SMOOTH_FALSE) != 0;
    let PathSeg::Key(field) = &sub[0] else {
        return None;
    };
    let rest = &sub[1..];
    match field.as_str() {
        "width" if rest.is_empty() => {
            serde_json::Number::from_f64(layer.width as f64).map(Value::Number)
        }
        "id" if rest.is_empty() => layer.id.as_ref().map(|s| Value::String(s.clone())),
        "name" if rest.is_empty() => layer.name.as_ref().map(|s| Value::String(s.clone())),
        "is_background" if rest.is_empty() => {
            if layer.is_background {
                Some(Value::Bool(true))
            } else {
                None
            }
        }
        "background_layer_id" if rest.is_empty() => layer
            .background_layer_id
            .as_ref()
            .map(|s| Value::String(s.clone())),
        "active" if rest.is_empty() => {
            if layer.active {
                Some(Value::Bool(true))
            } else {
                None
            }
        }
        "master" => {
            let v = serde_json::to_value(&layer.master).ok()?;
            step_owned(v, rest)
        }
        "shapes" => {
            if rest.is_empty() {
                return serde_json::to_value(&TypedShapeSliceSer(&layer.shapes, emit_smooth)).ok();
            }
            let PathSeg::Index(s_idx) = rest[0] else {
                return None;
            };
            let shape = layer.shapes.get(s_idx)?;
            get_typed_shape_path(shape, emit_smooth, &rest[1..])
        }
        "anchors" => {
            if layer.anchors.is_empty() && (flags & FLAG_EMIT_EMPTY_ANCHORS) == 0 {
                return None;
            }
            if rest.is_empty() {
                return serde_json::to_value(&layer.anchors).ok();
            }
            let PathSeg::Index(a_idx) = rest[0] else {
                return None;
            };
            let anchor = layer.anchors.get(a_idx)?;
            if rest.len() == 1 {
                return serde_json::to_value(anchor).ok();
            }
            let v = serde_json::to_value(anchor).ok()?;
            step_owned(v, &rest[1..])
        }
        "guides" => {
            if layer.guides.is_empty() && (flags & FLAG_EMIT_EMPTY_GUIDES) == 0 {
                return None;
            }
            if rest.is_empty() {
                return serde_json::to_value(&TypedGuideSliceSer(&layer.guides)).ok();
            }
            let PathSeg::Index(g_idx) = rest[0] else {
                return None;
            };
            let guide = layer.guides.get(g_idx)?;
            if rest.len() == 1 {
                return serde_json::to_value(&TypedGuideSer(guide)).ok();
            }
            let v = serde_json::to_value(&TypedGuideSer(guide)).ok()?;
            step_owned(v, &rest[1..])
        }
        "format_specific" => {
            if babelfont::FormatSpecific::is_empty(&layer.format_specific) {
                if rest.is_empty() && (flags & FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC) != 0 {
                    return Some(Value::Object(Map::new()));
                }
                return None;
            }
            let v = serde_json::to_value(&layer.format_specific).ok()?;
            step_owned(v, rest)
        }
        _ => {
            let v = serde_json::to_value(layer).ok()?;
            step_owned(v, sub)
        }
    }
}

fn get_typed_shape_path(
    shape: &babelfont::Shape,
    emit_smooth: bool,
    sub: &[PathSeg],
) -> Option<Value> {
    if sub.is_empty() {
        return serde_json::to_value(&TypedShapeSer(shape, emit_smooth)).ok();
    }
    let PathSeg::Key(field) = &sub[0] else {
        return None;
    };
    let rest = &sub[1..];
    match shape {
        babelfont::Shape::Path(p) => match field.as_str() {
            "id" if rest.is_empty() => p.id.as_ref().map(|s| Value::String(s.clone())),
            "closed" if rest.is_empty() => Some(Value::Bool(p.closed)),
            "nodes" => {
                if rest.is_empty() {
                    return serde_json::to_value(&TypedNodeSliceSer(&p.nodes, emit_smooth)).ok();
                }
                let PathSeg::Index(n_idx) = rest[0] else {
                    return None;
                };
                let node = p.nodes.get(n_idx)?;
                if rest.len() == 1 {
                    return serde_json::to_value(&TypedNodeSer(node, emit_smooth)).ok();
                }
                if let [PathSeg::Key(nf)] = &rest[1..] {
                    return match nf.as_str() {
                        "x" => serde_json::Number::from_f64(node.x).map(Value::Number),
                        "y" => serde_json::Number::from_f64(node.y).map(Value::Number),
                        "smooth" => Some(Value::Bool(node.smooth)),
                        "id" => node.id.as_ref().map(|s| Value::String(s.clone())),
                        "nodetype" => serde_json::to_value(node.nodetype).ok(),
                        _ => {
                            let v = serde_json::to_value(node).ok()?;
                            step_owned(v, &rest[1..])
                        }
                    };
                }
                let v = serde_json::to_value(node).ok()?;
                step_owned(v, &rest[1..])
            }
            "format_specific" => {
                if babelfont::FormatSpecific::is_empty(&p.format_specific) {
                    return None;
                }
                let v = serde_json::to_value(&p.format_specific).ok()?;
                step_owned(v, rest)
            }
            _ => None,
        },
        babelfont::Shape::Component(c) => match field.as_str() {
            "id" if rest.is_empty() => c.id.as_ref().map(|s| Value::String(s.clone())),
            "reference" if rest.is_empty() => Some(Value::String(c.reference.to_string())),
            "transform" => {
                let v = serde_json::to_value(&TypedDecomposedAffineSer(&c.transform)).ok()?;
                step_owned(v, rest)
            }
            "location" => {
                if c.location.is_empty() {
                    return None;
                }
                let v = serde_json::to_value(c).ok()?;
                step_owned(v, sub)
            }
            "format_specific" => {
                if babelfont::FormatSpecific::is_empty(&c.format_specific) {
                    return None;
                }
                let v = serde_json::to_value(&c.format_specific).ok()?;
                step_owned(v, rest)
            }
            _ => None,
        },
        _ => {
            let v = serde_json::to_value(shape).ok()?;
            step_owned(v, sub)
        }
    }
}

fn step_owned(mut cur: Value, path: &[PathSeg]) -> Option<Value> {
    for seg in path {
        cur = match (cur, seg) {
            (Value::Object(mut m), PathSeg::Key(k)) => m.remove(k)?,
            (Value::Array(mut a), PathSeg::Index(i)) => {
                if *i < a.len() {
                    a.swap_remove(*i)
                } else {
                    return None;
                }
            }
            _ => return None,
        };
    }
    Some(cur)
}

fn typed_glyph_array_len(t: &TypedGlyph, sub: &[PathSeg]) -> Option<i32> {
    let g = t.glyph.as_ref();
    match sub {
        [PathSeg::Key(k)] if k == "layers" => Some(g.layers.len() as i32),
        [PathSeg::Key(k)] if k == "codepoints" => Some(g.codepoints.len() as i32),
        [PathSeg::Key(k)] if k == "component_axes" => Some(g.component_axes.len() as i32),
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)] if k == "layers" => {
            let layer = g.layers.get(*l)?;
            match f.as_str() {
                "shapes" => Some(layer.shapes.len() as i32),
                "anchors" => Some(layer.anchors.len() as i32),
                "guides" => Some(layer.guides.len() as i32),
                _ => None,
            }
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(n)]
            if k == "layers" && s == "shapes" && n == "nodes" =>
        {
            match g.layers.get(*l)?.shapes.get(*si)? {
                babelfont::Shape::Path(p) => Some(p.nodes.len() as i32),
                _ => Some(-1),
            }
        }
        _ => None,
    }
}

fn typed_glyph_path_kind(t: &TypedGlyph, sub: &[PathSeg]) -> Option<u8> {
    let g = t.glyph.as_ref();
    match sub {
        [PathSeg::Key(k)] => match k.as_str() {
            "name" => Some(5),
            "id" => Some(if t.id.is_some() { 5 } else { 0 }),
            "layers" | "component_axes" => Some(6),
            "codepoints" => Some(if g.codepoints.is_empty() { 0 } else { 6 }),
            "exported" => Some(if g.exported { 3 } else { 2 }),
            _ => None,
        },
        [PathSeg::Key(k), PathSeg::Index(l)] if k == "layers" => {
            Some(if *l < g.layers.len() { 7 } else { 0 })
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)] if k == "layers" => {
            let Some(layer) = g.layers.get(*l) else {
                return Some(0);
            };
            match f.as_str() {
                "width" => Some(4),
                "id" => Some(if layer.id.is_some() { 5 } else { 0 }),
                "name" => Some(if layer.name.is_some() { 5 } else { 0 }),
                "shapes" => Some(6),
                "anchors" => Some(
                    if !layer.anchors.is_empty() || (t.json_flags & FLAG_EMIT_EMPTY_ANCHORS) != 0 {
                        6
                    } else {
                        0
                    },
                ),
                "guides" => Some(
                    if !layer.guides.is_empty() || (t.json_flags & FLAG_EMIT_EMPTY_GUIDES) != 0 {
                        6
                    } else {
                        0
                    },
                ),
                "is_background" => Some(if layer.is_background { 3 } else { 0 }),
                "active" => Some(if layer.active { 3 } else { 0 }),
                "master" => Some(7),
                _ => None,
            }
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si)]
            if k == "layers" && s == "shapes" =>
        {
            Some(if g.layers.get(*l).and_then(|ly| ly.shapes.get(*si)).is_some() {
                7
            } else {
                0
            })
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(f)]
            if k == "layers" && s == "shapes" =>
        {
            let Some(shape) = g.layers.get(*l).and_then(|ly| ly.shapes.get(*si)) else {
                return Some(0);
            };
            match (shape, f.as_str()) {
                (babelfont::Shape::Path(_), "nodes") => Some(6),
                (babelfont::Shape::Path(p), "closed") => Some(if p.closed { 3 } else { 2 }),
                (babelfont::Shape::Path(p), "id") => Some(if p.id.is_some() { 5 } else { 0 }),
                (babelfont::Shape::Path(_), "reference") => Some(0),
                (babelfont::Shape::Component(_), "reference") => Some(5),
                (babelfont::Shape::Component(c), "id") => Some(if c.id.is_some() { 5 } else { 0 }),
                (babelfont::Shape::Component(_), "nodes") => Some(0),
                _ => None,
            }
        }
        _ => None,
    }
}

fn typed_glyph_path_str(t: &TypedGlyph, sub: &[PathSeg]) -> Option<Option<String>> {
    let g = t.glyph.as_ref();
    match sub {
        [PathSeg::Key(k)] if k == "name" => Some(Some(g.name.to_string())),
        [PathSeg::Key(k)] if k == "id" => Some(t.id.clone()),
        [PathSeg::Key(k)] if k == "production_name" => {
            Some(g.production_name.as_ref().map(|s| s.to_string()))
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)] if k == "layers" => {
            let layer = g.layers.get(*l)?;
            match f.as_str() {
                "id" => Some(layer.id.clone()),
                "name" => Some(layer.name.clone()),
                "background_layer_id" => Some(layer.background_layer_id.clone()),
                _ => None,
            }
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(f)]
            if k == "layers" && s == "shapes" =>
        {
            let shape = g.layers.get(*l)?.shapes.get(*si)?;
            match (shape, f.as_str()) {
                (babelfont::Shape::Path(p), "id") => Some(p.id.clone()),
                (babelfont::Shape::Component(c), "id") => Some(c.id.clone()),
                (babelfont::Shape::Component(c), "reference") => Some(Some(c.reference.to_string())),
                _ => None,
            }
        }
        _ => None,
    }
}

fn typed_glyph_path_f64(t: &TypedGlyph, sub: &[PathSeg]) -> Option<f64> {
    let g = t.glyph.as_ref();
    match sub {
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)] if k == "layers" && f == "width" => {
            Some(g.layers.get(*l).map(|ly| ly.width as f64).unwrap_or(f64::NAN))
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(n), PathSeg::Index(ni), PathSeg::Key(coord)]
            if k == "layers" && s == "shapes" && n == "nodes" && (coord == "x" || coord == "y") =>
        {
            match g.layers.get(*l)?.shapes.get(*si)? {
                babelfont::Shape::Path(p) => {
                    let node = p.nodes.get(*ni)?;
                    Some(if coord == "x" { node.x } else { node.y })
                }
                _ => Some(f64::NAN),
            }
        }
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(a), PathSeg::Index(ai), PathSeg::Key(coord)]
            if k == "layers" && a == "anchors" && (coord == "x" || coord == "y") =>
        {
            let anchor = g.layers.get(*l)?.anchors.get(*ai)?;
            Some(if coord == "x" { anchor.x } else { anchor.y })
        }
        _ => None,
    }
}

fn set_glyph_slot_path(slot: &mut GlyphSlot, sub: &[PathSeg], value: Value) -> bool {
    match slot {
        GlyphSlot::Raw(v) => set_nested(Arc::make_mut(v), sub, value),
        GlyphSlot::Typed(t) => {
            // Fast in-place typed mutations (zero JSON round-trip)
            match sub {
                [PathSeg::Key(k)] if k == "id" => {
                    if let Value::String(s) = value {
                        t.id = Some(s);
                        return true;
                    }
                }
                [PathSeg::Key(k)] if k == "name" => {
                    if let Value::String(s) = value {
                        Arc::make_mut(&mut t.glyph).name = SmolStr::new(s);
                        return true;
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l)] if k == "layers" => {
                    if *l < t.glyph.layers.len() {
                        if let Some(lo) = value.as_object() {
                            let guides_ok = lo
                                .get("guides")
                                .and_then(Value::as_array)
                                .is_none_or(|guides| {
                                    !guides.iter().any(|gd| {
                                        gd.as_object().is_some_and(|go| {
                                            go.contains_key("angle")
                                                || go.get("pos").is_some_and(Value::is_array)
                                        })
                                    })
                                });
                            if lo.contains_key("shapes")
                                && !lo.keys().any(|key| !is_known_babelfont_layer_key(key))
                                && guides_ok
                            {
                                if let Ok(layer) =
                                    serde_json::from_value::<babelfont::Layer>(value.clone())
                                {
                                    let no_opaque = layer.shapes.iter().all(|s| {
                                        matches!(
                                            s,
                                            babelfont::Shape::Path(_)
                                                | babelfont::Shape::Component(_)
                                        )
                                    });
                                    if no_opaque {
                                        if lo.contains_key("anchors") {
                                            t.json_flags |= FLAG_EMIT_EMPTY_ANCHORS;
                                        }
                                        if lo.contains_key("guides") {
                                            t.json_flags |= FLAG_EMIT_EMPTY_GUIDES;
                                        }
                                        if lo.contains_key("format_specific") {
                                            t.json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
                                        }
                                        if let Some(Value::Array(shapes)) = lo.get("shapes") {
                                            if shapes.iter().any(|s| {
                                                s.get("nodes").and_then(Value::as_array).is_some_and(
                                                    |nodes| {
                                                        nodes
                                                            .iter()
                                                            .any(|n| n.get("smooth").is_some())
                                                    },
                                                )
                                            }) {
                                                t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                                            }
                                        }
                                        Arc::make_mut(&mut t.glyph).layers[*l] = layer;
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)]
                    if k == "layers" && f == "width" =>
                {
                    if let Some(w) = value.as_f64() {
                        if *l < t.glyph.layers.len() {
                            Arc::make_mut(&mut t.glyph).layers[*l].width = w as f32;
                            return true;
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)]
                    if k == "layers" && f == "shapes" =>
                {
                    if *l < t.glyph.layers.len() {
                        if let Some(arr) = value.as_array() {
                            if let Ok(shapes) =
                                serde_json::from_value::<Vec<babelfont::Shape>>(value.clone())
                            {
                                let no_opaque = shapes.iter().all(|s| {
                                    matches!(
                                        s,
                                        babelfont::Shape::Path(_) | babelfont::Shape::Component(_)
                                    )
                                });
                                if no_opaque {
                                    if arr.iter().any(|s| {
                                        s.get("nodes").and_then(Value::as_array).is_some_and(
                                            |nodes| nodes.iter().any(|n| n.get("smooth").is_some()),
                                        )
                                    }) {
                                        t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                                    }
                                    Arc::make_mut(&mut t.glyph).layers[*l].shapes = shapes;
                                    return true;
                                }
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)]
                    if k == "layers" && f == "anchors" =>
                {
                    if *l < t.glyph.layers.len() && value.is_array() {
                        if let Ok(anchors) =
                            serde_json::from_value::<Vec<babelfont::Anchor>>(value.clone())
                        {
                            t.json_flags |= FLAG_EMIT_EMPTY_ANCHORS;
                            Arc::make_mut(&mut t.glyph).layers[*l].anchors = anchors;
                            return true;
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)]
                    if k == "layers" && f == "guides" =>
                {
                    if *l < t.glyph.layers.len() {
                        if let Some(arr) = value.as_array() {
                            let has_legacy = arr.iter().any(|gd| {
                                gd.as_object().is_some_and(|go| {
                                    go.contains_key("angle")
                                        || go.get("pos").is_some_and(Value::is_array)
                                })
                            });
                            if !has_legacy {
                                if let Ok(guides) =
                                    serde_json::from_value::<Vec<babelfont::Guide>>(value.clone())
                                {
                                    t.json_flags |= FLAG_EMIT_EMPTY_GUIDES;
                                    Arc::make_mut(&mut t.glyph).layers[*l].guides = guides;
                                    return true;
                                }
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)]
                    if k == "layers" && f == "format_specific" =>
                {
                    if *l < t.glyph.layers.len() && value.is_object() {
                        if let Ok(fs) =
                            serde_json::from_value::<babelfont::FormatSpecific>(value.clone())
                        {
                            t.json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
                            Arc::make_mut(&mut t.glyph).layers[*l].format_specific = fs;
                            return true;
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f), PathSeg::Key(fk)]
                    if k == "layers" && f == "format_specific" =>
                {
                    if *l < t.glyph.layers.len() {
                        Arc::make_mut(&mut t.glyph).layers[*l]
                            .format_specific
                            .insert(fk.clone(), value);
                        t.json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
                        return true;
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si)]
                    if k == "layers" && s == "shapes" =>
                {
                    if *l < t.glyph.layers.len() && *si < t.glyph.layers[*l].shapes.len() {
                        if let Ok(shape) =
                            serde_json::from_value::<babelfont::Shape>(value.clone())
                        {
                            if matches!(
                                shape,
                                babelfont::Shape::Path(_) | babelfont::Shape::Component(_)
                            ) {
                                if let Some(nodes) = value.get("nodes").and_then(Value::as_array) {
                                    if nodes.iter().any(|n| n.get("smooth").is_some()) {
                                        t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                                    }
                                }
                                Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si] = shape;
                                return true;
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(n)]
                    if k == "layers" && s == "shapes" && n == "nodes" =>
                {
                    if matches!(
                        t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                        Some(babelfont::Shape::Path(_))
                    ) {
                        if let Some(arr) = value.as_array() {
                            if let Ok(nodes) =
                                serde_json::from_value::<Vec<babelfont::Node>>(value.clone())
                            {
                                if arr.iter().any(|nd| nd.get("smooth").is_some()) {
                                    t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                                }
                                if let babelfont::Shape::Path(p) =
                                    &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                {
                                    p.nodes = nodes;
                                    return true;
                                }
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(n), PathSeg::Index(ni), PathSeg::Key(nf)]
                    if k == "layers" && s == "shapes" && n == "nodes" =>
                {
                    let valid = matches!(
                        t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                        Some(babelfont::Shape::Path(p)) if *ni < p.nodes.len()
                    );
                    if valid {
                        if let babelfont::Shape::Path(p) =
                            &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                        {
                            let node = &mut p.nodes[*ni];
                            match nf.as_str() {
                                "x" => {
                                    if let Some(v) = value.as_f64() {
                                        node.x = v;
                                        return true;
                                    }
                                }
                                "y" => {
                                    if let Some(v) = value.as_f64() {
                                        node.y = v;
                                        return true;
                                    }
                                }
                                "smooth" => {
                                    if let Some(b) = value.as_bool() {
                                        node.smooth = b;
                                        return true;
                                    }
                                }
                                "id" => {
                                    if let Some(s) = value.as_str() {
                                        node.id = Some(s.to_string());
                                        return true;
                                    }
                                }
                                "nodetype" => {
                                    if let Ok(nt) = serde_json::from_value(value.clone()) {
                                        node.nodetype = nt;
                                        return true;
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(a), PathSeg::Index(ai), PathSeg::Key(af)]
                    if k == "layers" && a == "anchors" =>
                {
                    if *l < t.glyph.layers.len() && *ai < t.glyph.layers[*l].anchors.len() {
                        let anchor = &mut Arc::make_mut(&mut t.glyph).layers[*l].anchors[*ai];
                        match af.as_str() {
                            "x" => {
                                if let Some(v) = value.as_f64() {
                                    anchor.x = v;
                                    return true;
                                }
                            }
                            "y" => {
                                if let Some(v) = value.as_f64() {
                                    anchor.y = v;
                                    return true;
                                }
                            }
                            "name" => {
                                if let Some(s) = value.as_str() {
                                    anchor.name = s.to_string();
                                    return true;
                                }
                            }
                            "id" => {
                                if let Some(s) = value.as_str() {
                                    anchor.id = Some(s.to_string());
                                    return true;
                                }
                            }
                            _ => {}
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(f)]
                    if k == "layers" && s == "shapes" && f == "transform" =>
                {
                    if matches!(
                        t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                        Some(babelfont::Shape::Component(_))
                    ) {
                        if let Ok(decomposed) =
                            serde_json::from_value::<babelfont::DecomposedAffine>(value.clone())
                        {
                            if let babelfont::Shape::Component(c) =
                                &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                            {
                                c.transform = decomposed;
                                return true;
                            }
                        }
                    }
                }
                _ => {}
            }

            // General fallback: mutate single glyph JSON and re-ingest into Typed/Raw
            let mut val = t.to_value();
            if set_nested(&mut val, sub, value) {
                *slot = GlyphSlot::from_value(val);
                true
            } else {
                false
            }
        }
    }
}

fn delete_glyph_slot_path(slot: &mut GlyphSlot, sub: &[PathSeg]) -> bool {
    match slot {
        GlyphSlot::Raw(v) => delete_nested(Arc::make_mut(v), sub),
        GlyphSlot::Typed(t) => {
            let mut val = t.to_value();
            if delete_nested(&mut val, sub) {
                *slot = GlyphSlot::from_value(val);
                true
            } else {
                false
            }
        }
    }
}

fn push_glyph_slot_array(slot: &mut GlyphSlot, sub: &[PathSeg], value: Value) -> i32 {
    match slot {
        GlyphSlot::Raw(v) => {
            let mut cur = Arc::make_mut(v);
            for seg in sub {
                let Some(next) = step_mut(cur, seg) else {
                    return -1;
                };
                cur = next;
            }
            if let Some(arr) = cur.as_array_mut() {
                arr.push(value);
                arr.len() as i32
            } else {
                -1
            }
        }
        GlyphSlot::Typed(t) => {
            let mut val = t.to_value();
            let mut cur = &mut val;
            for (i, seg) in sub.iter().enumerate() {
                if i + 1 == sub.len() {
                    if let PathSeg::Key(k) = seg {
                        if let Some(obj) = cur.as_object_mut() {
                            let arr_val = obj
                                .entry(k.clone())
                                .or_insert_with(|| Value::Array(Vec::new()));
                            if let Some(arr) = arr_val.as_array_mut() {
                                arr.push(value);
                                let len = arr.len() as i32;
                                *slot = GlyphSlot::from_value(val);
                                return len;
                            }
                        }
                        return -1;
                    }
                }
                let Some(next) = step_mut(cur, seg) else {
                    return -1;
                };
                cur = next;
            }
            if let Some(arr) = cur.as_array_mut() {
                arr.push(value);
                let len = arr.len() as i32;
                *slot = GlyphSlot::from_value(val);
                len
            } else {
                -1
            }
        }
    }
}

fn splice_glyph_slot_array(
    slot: &mut GlyphSlot,
    sub: &[PathSeg],
    start: usize,
    delete_count: usize,
    items: Vec<Value>,
) -> Option<Vec<Value>> {
    match slot {
        GlyphSlot::Raw(v) => {
            let mut cur = Arc::make_mut(v);
            for seg in sub {
                cur = step_mut(cur, seg)?;
            }
            let arr = cur.as_array_mut()?;
            let s = start.min(arr.len());
            let end = s.saturating_add(delete_count).min(arr.len());
            Some(arr.splice(s..end, items).collect())
        }
        GlyphSlot::Typed(t) => {
            let mut val = t.to_value();
            let mut cur = &mut val;
            for seg in sub {
                cur = step_mut(cur, seg)?;
            }
            let arr = cur.as_array_mut()?;
            let s = start.min(arr.len());
            let end = s.saturating_add(delete_count).min(arr.len());
            let removed: Vec<Value> = arr.splice(s..end, items).collect();
            *slot = GlyphSlot::from_value(val);
            Some(removed)
        }
    }
}

// ============================================================================
// Bounds & layer matching helpers (typed + raw)
// ============================================================================

fn typed_layer_station_id(layer: &babelfont::Layer) -> Option<&str> {
    match &layer.master {
        babelfont::LayerType::DefaultForMaster(s)
        | babelfont::LayerType::AssociatedWithMaster(s) => Some(s.as_str()),
        babelfont::LayerType::FreeFloating => layer.id.as_deref(),
    }
}

fn find_matching_typed_layer<'a>(
    glyph: &'a babelfont::Glyph,
    station_id: Option<&str>,
) -> Option<&'a babelfont::Layer> {
    if let Some(sid) = station_id {
        for l in &glyph.layers {
            if l.is_background || l.is_feature_variation() {
                continue;
            }
            if let babelfont::LayerType::DefaultForMaster(m) = &l.master {
                if m == sid {
                    return Some(l);
                }
            }
        }
        for l in &glyph.layers {
            if l.is_background {
                continue;
            }
            if typed_layer_station_id(l) == Some(sid) {
                return Some(l);
            }
        }
    }
    glyph
        .layers
        .iter()
        .find(|l| !l.is_background)
        .or_else(|| glyph.layers.first())
}

fn accumulate_typed_path_bounds(
    path: &babelfont::Path,
    transform: kurbo::Affine,
    bounds: &mut Option<kurbo::Rect>,
) {
    use kurbo::{CubicBez, Line, Point, QuadBez, Shape as KurboShape};

    if path.nodes.is_empty() {
        return;
    }
    let mut pts: Vec<(Point, u8)> = Vec::with_capacity(path.nodes.len());
    for n in &path.nodes {
        if !n.x.is_finite() || !n.y.is_finite() {
            continue;
        }
        let kind = match n.nodetype {
            babelfont::NodeType::OffCurve => 2u8,
            babelfont::NodeType::Move => 0u8,
            babelfont::NodeType::QCurve => 4u8,
            babelfont::NodeType::Curve => 3u8,
            _ => 1u8,
        };
        pts.push((transform * Point::new(n.x, n.y), kind));
    }
    if pts.is_empty() {
        return;
    }
    let first_on = pts.iter().position(|&(_, k)| k != 2);
    let Some(start_idx) = first_on else {
        for &(p, _) in &pts {
            union_rect(bounds, kurbo::Rect::new(p.x, p.y, p.x, p.y));
        }
        return;
    };

    let n = pts.len();
    let mut prev_on = pts[start_idx].0;
    union_rect(bounds, kurbo::Rect::new(prev_on.x, prev_on.y, prev_on.x, prev_on.y));

    let mut off: Vec<Point> = Vec::with_capacity(4);
    let step_count = if path.closed { n } else { n - 1 - start_idx };
    for step in 1..=step_count {
        let (pt, kind) = pts[(start_idx + step) % n];
        if kind == 2 {
            off.push(pt);
            continue;
        }
        match off.len() {
            0 => union_rect(bounds, Line::new(prev_on, pt).bounding_box()),
            1 => union_rect(bounds, QuadBez::new(prev_on, off[0], pt).bounding_box()),
            2 => union_rect(
                bounds,
                CubicBez::new(prev_on, off[0], off[1], pt).bounding_box(),
            ),
            _ => {
                let mut cur_start = prev_on;
                for idx in 0..off.len() - 1 {
                    let implied = off[idx].midpoint(off[idx + 1]);
                    union_rect(
                        bounds,
                        QuadBez::new(cur_start, off[idx], implied).bounding_box(),
                    );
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
            0 => union_rect(bounds, Line::new(prev_on, pt).bounding_box()),
            1 => union_rect(bounds, QuadBez::new(prev_on, off[0], pt).bounding_box()),
            2 => union_rect(
                bounds,
                CubicBez::new(prev_on, off[0], off[1], pt).bounding_box(),
            ),
            _ => {
                let mut cur_start = prev_on;
                for idx in 0..off.len() - 1 {
                    let implied = off[idx].midpoint(off[idx + 1]);
                    union_rect(
                        bounds,
                        QuadBez::new(cur_start, off[idx], implied).bounding_box(),
                    );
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

fn normalize_babelfont_feature_code(features: &mut Value) {
    let Some(obj) = features.as_object_mut() else {
        return;
    };
    for key in ["classes", "prefixes"] {
        if let Some(Value::Object(entries)) = obj.get_mut(key) {
            for value in entries.values_mut() {
                normalize_possibly_automatic_code(value);
            }
        }
    }
    if let Some(Value::Array(entries)) = obj.get_mut("features") {
        for entry in entries {
            let Some(pair) = entry.as_array_mut() else {
                continue;
            };
            if pair.len() >= 2 {
                normalize_possibly_automatic_code(&mut pair[1]);
            }
        }
    }
}

fn normalize_possibly_automatic_code(value: &mut Value) {
    match value {
        Value::String(code) => {
            *value = serde_json::json!({ "code": code });
        }
        Value::Null => {
            *value = serde_json::json!({ "code": "" });
        }
        Value::Object(map) => match map.get("code") {
            Some(Value::String(_)) => {}
            Some(Value::Null) | None => {
                map.insert("code".to_string(), Value::String(String::new()));
            }
            Some(_) => {}
        },
        _ => {
            *value = serde_json::json!({ "code": "" });
        }
    }
}

fn normalize_whole_floats(val: &mut Value) {
    match val {
        Value::Number(n) => {
            if !n.is_i64() && !n.is_u64() {
                if let Some(f) = n.as_f64() {
                    if f.is_finite() && f.fract() == 0.0 {
                        if f >= 0.0 && f <= (i64::MAX as f64) {
                            *val = Value::Number(serde_json::Number::from(f as u64));
                        } else if f >= (i64::MIN as f64) && f <= (i64::MAX as f64) {
                            *val = Value::Number(serde_json::Number::from(f as i64));
                        }
                    }
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                normalize_whole_floats(item);
            }
        }
        Value::Object(map) => {
            for v in map.values_mut() {
                normalize_whole_floats(v);
            }
        }
        _ => {}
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
        Ok(self.insert_doc(doc))
    }

    pub fn insert_doc(&mut self, doc: RustDoc) -> u32 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        self.docs.insert(id, doc);
        id
    }

    pub fn copy_doc(&mut self, handle: u32) -> Result<u32, String> {
        let cloned = self
            .docs
            .get(&handle)
            .ok_or_else(|| format!("DocHandle {handle} not found"))?
            .clone();
        Ok(self.insert_doc(cloned))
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
                    "version": [1, 0],
                    "glyphCatalog": {"g1": {"name": "A"}},
                    "glyphs": [
                        {
                            "id": "g1",
                            "name": "A",
                            "category": "Base",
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

        // Real Babelfont glyph is stored as GlyphSlot::Typed!
        assert_eq!(store.get(h1).unwrap().typed_glyph_count(), 1);

        let h2 = store.copy_doc(h1).unwrap();
        // Zero-copy Arc sharing before mutation
        assert!(Arc::ptr_eq(
            store.get(h1).unwrap().glyphs[0].as_typed_arc().unwrap(),
            store.get(h2).unwrap().glyphs[0].as_typed_arc().unwrap(),
        ));

        assert!(store.get_mut(h2).unwrap().node_set_xy(0, 0, 0, 0, 55.0, 25.0));
        assert!(store.get_mut(h2).unwrap().drawing_set_width(0, 0, 750.0));

        // CoW separated after mutation
        assert!(!Arc::ptr_eq(
            store.get(h1).unwrap().glyphs[0].as_typed_arc().unwrap(),
            store.get(h2).unwrap().glyphs[0].as_typed_arc().unwrap(),
        ));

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
        assert_eq!(store.get(h1).unwrap().glyphs[0].id(), Some("g1"));

        // SharedUnifiedFont shares exact same Arc<babelfont::Glyph> zero-copy!
        let shared = store.get_mut(h2).unwrap().to_shared_unified().unwrap();
        assert!(Arc::ptr_eq(
            store.get(h2).unwrap().glyphs[0].as_typed_arc().unwrap(),
            &shared.glyphs[0],
        ));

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
        let roundtrip: Value =
            serde_json::from_str(&store.get(h2).unwrap().to_json_string().unwrap()).unwrap();
        assert_eq!(roundtrip["upm"], 1000);
        assert_eq!(roundtrip["glyphs"][0]["id"], "g1");
        assert_eq!(roundtrip["glyphs"][0]["name"], "A");
        assert_eq!(roundtrip["glyphs"][0]["layers"][0]["width"], 750.0);
    }

    #[test]
    fn partial_mock_glyph_falls_back_to_raw_losslessly() {
        let mut store = RustDocStore::new();
        let h = store
            .open_json(r#"{"upm": 1000, "glyphs": [{"name": "A", "layers": [{"width": 500}]}]}"#)
            .unwrap();
        assert_eq!(store.get(h).unwrap().typed_glyph_count(), 0);
        assert_eq!(store.get(h).unwrap().drawing_get_width(0, 0), 500.0);
        assert!(store.get_mut(h).unwrap().drawing_set_width(0, 0, 620.0));
        assert_eq!(store.get(h).unwrap().drawing_get_width(0, 0), 620.0);
    }

    #[test]
    fn parse_header_font_normalizes_incomplete_feature_code_entries() {
        let mut store = RustDocStore::new();
        let h = store
            .open_json(
                r##"{
                    "upm": 1000,
                    "features": {
                        "classes": {
                            "c0": {},
                            "c1": { "automatic": true },
                            "c2": "a b c",
                            "c3": null
                        },
                        "prefixes": {
                            "p0": {}
                        },
                        "features": [
                            ["ss01", {}],
                            ["ss02", { "code": "# ok" }]
                        ]
                    },
                    "glyphs": []
                }"##,
            )
            .unwrap();
        let shared = store.get_mut(h).unwrap().to_shared_unified().unwrap();
        assert_eq!(shared.header.features.classes.len(), 4);
        assert_eq!(shared.header.features.classes.get("c2").unwrap().code, "a b c");
        assert_eq!(shared.header.features.classes.get("c0").unwrap().code, "");
        assert_eq!(shared.header.features.features.len(), 2);
        assert_eq!(shared.header.features.features[0].1.code, "");
        assert_eq!(shared.header.features.features[1].1.code, "# ok");
    }

    #[test]
    fn cw21_to_shared_unified_skips_tombstoned_glyph_catalog_entries() {
        let mut store = RustDocStore::new();
        let h = store
            .open_json(
                r##"{
                    "upm": 1000,
                    "glyphCatalog": {
                        "g1": { "name": "A" },
                        "g2": { "name": "DeletedGlyph", "deleted": true },
                        "g3": { "name": "B", "deleted": false }
                    },
                    "glyphs": []
                }"##,
            )
            .unwrap();
        let shared = store.get_mut(h).unwrap().to_shared_unified().unwrap();
        assert!(shared.glyph_universe.contains(&SmolStr::new("A")));
        assert!(shared.glyph_universe.contains(&SmolStr::new("B")));
        assert!(
            !shared.glyph_universe.contains(&SmolStr::new("DeletedGlyph")),
            "tombstoned glyphCatalog entries must not appear in glyph_universe"
        );
    }

    #[test]
    fn cw34_typed_fast_path_set_roundtrips_and_fallback_safety() {
        let mut store = RustDocStore::new();
        let h = store
            .open_json(
                r#"{
                    "upm": 1000,
                    "glyphs": [{
                        "id": "g1",
                        "name": "A",
                        "category": "Base",
                        "layers": [{
                            "id": "l1",
                            "width": 600,
                            "master": {"type": "DefaultForMaster", "master": "m1"},
                            "shapes": [{
                                "nodes": [
                                    {"x": 0.0, "y": 0.0, "nodetype": "Line"},
                                    {"x": 100.0, "y": 0.0, "nodetype": "Line"},
                                    {"x": 100.0, "y": 500.0, "nodetype": "Line"}
                                ],
                                "closed": true
                            }]
                        }]
                    }]
                }"#,
            )
            .unwrap();
        assert_eq!(store.get(h).unwrap().typed_glyph_count(), 1);

        // 1. Set shapes[0].nodes in-place (stays Typed, sets FLAG_EMIT_SMOOTH_FALSE)
        assert!(store.get_mut(h).unwrap().set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("shapes".into()),
                PathSeg::Index(0),
                PathSeg::Key("nodes".into()),
            ],
            serde_json::json!([
                {"x": 10.0, "y": 20.0, "nodetype": "Line", "smooth": false},
                {"x": 200.0, "y": 20.0, "nodetype": "Line", "smooth": true}
            ]),
        ));
        assert_eq!(store.get(h).unwrap().typed_glyph_count(), 1);
        let nodes_v = store
            .get(h)
            .unwrap()
            .get_path(&[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("shapes".into()),
                PathSeg::Index(0),
                PathSeg::Key("nodes".into()),
            ])
            .unwrap();
        assert_eq!(nodes_v.as_array().unwrap().len(), 2);
        assert_eq!(nodes_v[0]["smooth"], false);

        // 2. Set shapes[0] in-place
        assert!(store.get_mut(h).unwrap().set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("shapes".into()),
                PathSeg::Index(0),
            ],
            serde_json::json!({
                "nodes": [{"x": 5.0, "y": 6.0, "nodetype": "Line", "smooth": false}],
                "closed": false
            }),
        ));
        assert_eq!(store.get(h).unwrap().typed_glyph_count(), 1);

        // 3. Set anchors, guides, format_specific, format_specific[k] in-place
        assert!(store.get_mut(h).unwrap().set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("anchors".into()),
            ],
            serde_json::json!([{"name": "top", "x": 300.0, "y": 700.0}]),
        ));
        assert!(store.get_mut(h).unwrap().set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("guides".into()),
            ],
            serde_json::json!([{"pos": {"x": 0.0, "y": 500.0, "angle": 0.0}, "name": "mid"}]),
        ));
        assert!(store.get_mut(h).unwrap().set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".into()),
            ],
            serde_json::json!({"com.example.a": 1}),
        ));
        assert!(store.get_mut(h).unwrap().set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".into()),
                PathSeg::Key("com.example.b".into()),
            ],
            serde_json::json!("hello"),
        ));
        assert_eq!(store.get(h).unwrap().typed_glyph_count(), 1);

        // 4. Set layers[0] in-place
        assert!(store.get_mut(h).unwrap().set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
            ],
            serde_json::json!({
                "id": "l1",
                "width": 720.0,
                "master": {"type": "DefaultForMaster", "master": "m1"},
                "shapes": [],
                "anchors": [],
                "guides": [],
                "format_specific": {}
            }),
        ));
        assert_eq!(store.get(h).unwrap().typed_glyph_count(), 1);
        assert_eq!(store.get(h).unwrap().drawing_get_width(0, 0), 720.0);

        // 5. Fallback safety: legacy guide format falls back to Raw losslessly
        assert!(store.get_mut(h).unwrap().set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("guides".into()),
            ],
            serde_json::json!([{"pos": [10, 20], "angle": 45}]),
        ));
        assert_eq!(store.get(h).unwrap().typed_glyph_count(), 0);
        let legacy_guides = store
            .get(h)
            .unwrap()
            .get_path(&[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("guides".into()),
            ])
            .unwrap();
        assert_eq!(legacy_guides[0]["angle"], 45);
    }

    #[test]
    fn cw35_get_path_json_string_matches_get_path() {
        let mut store = RustDocStore::new();
        let h = store
            .open_json(
                r#"{
                    "upm": 1000,
                    "glyphs": [{
                        "id": "g1",
                        "name": "A",
                        "category": "Base",
                        "layers": [{
                            "id": "l1",
                            "width": 600,
                            "master": {"type": "DefaultForMaster", "master": "m1"},
                            "shapes": [{
                                "nodes": [
                                    {"x": 0.0, "y": 0.0, "nodetype": "Line", "smooth": false},
                                    {"x": 100.0, "y": 500.0, "nodetype": "Line", "smooth": true}
                                ],
                                "closed": true
                            }],
                            "anchors": [{"name": "top", "x": 300.0, "y": 700.0}],
                            "guides": [{"pos": {"x": 0.0, "y": 500.0, "angle": 0.0}, "name": "mid"}]
                        }]
                    }]
                }"#,
            )
            .unwrap();
        let doc = store.get(h).unwrap();
        assert_eq!(doc.typed_glyph_count(), 1);

        let paths: Vec<Vec<PathSeg>> = vec![
            vec![PathSeg::Key("upm".into())],
            vec![PathSeg::Key("glyphs".into()), PathSeg::Index(0)],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("shapes".into()),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("shapes".into()),
                PathSeg::Index(0),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("shapes".into()),
                PathSeg::Index(0),
                PathSeg::Key("nodes".into()),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("guides".into()),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("anchors".into()),
            ],
        ];
        for p in &paths {
            let streamed = doc.get_path_json_string(p).unwrap().unwrap();
            let via_val = serde_json::to_string(doc.get_path(p).unwrap().as_ref()).unwrap();
            let v1: Value = serde_json::from_str(&streamed).unwrap();
            let v2: Value = serde_json::from_str(&via_val).unwrap();
            assert_eq!(v1, v2, "mismatch for path {:?}", p);
        }
        assert!(doc
            .get_path_json_string(&[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(99),
            ])
            .unwrap()
            .is_none());
    }
}
