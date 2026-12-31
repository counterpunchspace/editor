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

use crate::glyph_slots::GlyphSlots;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use smol_str::SmolStr;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Parse Babelfont's nested `variation_sequences` JSON object
/// (`{ "<selector_u32>": { "<codepoint_u32>": "<glyph_name>" } }`) directly
/// from a `serde_json::Value`, avoiding `serde_json::Value`'s limitation where
/// `MapDeserializer` yields string keys that fail `BTreeMap<u32, ...>` parsing.
pub fn parse_variation_sequences_from_json_value(
    val: &Value,
) -> Result<std::collections::BTreeMap<(u32, u32), SmolStr>, String> {
    let mut out = std::collections::BTreeMap::new();
    let Some(outer) = val.as_object() else {
        return Ok(out);
    };
    for (sel_str, inner_val) in outer {
        let sel: u32 = sel_str.parse().map_err(|_| {
            format!(
                "Failed to parse babelfont header: invalid variation_sequences selector {:?}",
                sel_str
            )
        })?;
        let Some(inner) = inner_val.as_object() else {
            return Err(format!(
                "Failed to parse babelfont header: expected object for variation_sequences[{}]",
                sel_str
            ));
        };
        for (cp_str, glyph_val) in inner {
            let cp: u32 = cp_str.parse().map_err(|_| {
                format!(
                    "Failed to parse babelfont header: invalid variation_sequences codepoint {:?}",
                    cp_str
                )
            })?;
            let Some(glyph_name) = glyph_val.as_str() else {
                return Err(format!(
                    "Failed to parse babelfont header: expected string for variation_sequences[{}][{}]",
                    sel_str, cp_str
                ));
            };
            out.insert((sel, cp), SmolStr::from(glyph_name));
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum PathSeg {
    Index(usize),
    Key(String),
}

pub(crate) const FLAG_EMIT_EMPTY_ANCHORS: u8 = 1 << 0;
pub(crate) const FLAG_EMIT_EMPTY_GUIDES: u8 = 1 << 1;
pub(crate) const FLAG_EMIT_SMOOTH_FALSE: u8 = 1 << 2;
pub(crate) const FLAG_EMIT_EXPORTED_TRUE: u8 = 1 << 3;
pub(crate) const FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC: u8 = 1 << 4;
pub(crate) const FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC: u8 = 1 << 5;

#[cfg(feature = "ydoc")]
use crate::ydoc::to_json_string_presized;

#[cfg(not(feature = "ydoc"))]
fn to_json_string_presized<T: Serialize + ?Sized>(val: &T) -> Result<String, serde_json::Error> {
    serde_json::to_string(val)
}

macro_rules! impl_typed_slice_ser {
    ($slice_ty:ident, $item_ty:ty, $elem_ser:ident) => {
        struct $slice_ty<'a>(&'a [$item_ty]);
        impl<'a> Serialize for $slice_ty<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeSeq;
                let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
                for item in self.0 {
                    seq.serialize_element(&$elem_ser(item))?;
                }
                seq.end()
            }
        }
    };
    ($slice_ty:ident, $item_ty:ty, $extra_ty:ty, $elem_ser:ident) => {
        struct $slice_ty<'a>(&'a [$item_ty], $extra_ty);
        impl<'a> Serialize for $slice_ty<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeSeq;
                let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
                for item in self.0 {
                    seq.serialize_element(&$elem_ser(item, self.1))?;
                }
                seq.end()
            }
        }
    };
}

struct StringDesignLocSer<'a>(&'a indexmap::IndexMap<String, fontdrasil::coords::DesignCoord>);

impl<'a> Serialize for StringDesignLocSer<'a> {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut m = s.serialize_map(Some(self.0.len()))?;
        for (k, coord) in self.0.iter() {
            m.serialize_entry(k, &coord.to_f64())?;
        }
        m.end()
    }
}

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

impl_typed_slice_ser!(TypedNodeSliceSer, babelfont::Node, bool, TypedNodeSer);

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
                    map.serialize_entry("location", &StringDesignLocSer(&c.location))?;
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

impl_typed_slice_ser!(TypedShapeSliceSer, babelfont::Shape, bool, TypedShapeSer);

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

impl_typed_slice_ser!(TypedGuideSliceSer, babelfont::Guide, TypedGuideSer);

/// CW-191: Internal-only flag bit passed to `TypedLayerSer` to omit `format_specific`
/// when serializing lightweight glyph snapshots (`get_glyph_light_json_string`).
const FLAG_OMIT_FORMAT_SPECIFIC: u8 = 1 << 7;

/// Streaming serializer for `babelfont::Layer` preserving lossless key presence
/// via `json_flags`.
struct TypedLayerSer<'a>(&'a babelfont::Layer, u8);

impl<'a> Serialize for TypedLayerSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let l = self.0;
        let flags = self.1;
        let omit_fs = (flags & FLAG_OMIT_FORMAT_SPECIFIC) != 0;
        let emit_anchors = !l.anchors.is_empty() || (flags & FLAG_EMIT_EMPTY_ANCHORS) != 0;
        let emit_guides = !l.guides.is_empty() || (flags & FLAG_EMIT_EMPTY_GUIDES) != 0;
        let emit_smooth = (flags & FLAG_EMIT_SMOOTH_FALSE) != 0;
        let offset = crate::metrics::drawing_offset(l);
        let emit_offset = offset != 0.0;
        let emit_fs = !omit_fs
            && (!babelfont::FormatSpecific::is_empty(&l.format_specific)
                || (flags & FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC) != 0);
        let mut count = 3; // width, master, shapes
        if l.active {
            count += 1;
        }
        if emit_offset {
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
        if emit_offset {
            map.serialize_entry("offset", &offset)?;
        }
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
            map.serialize_entry(
                "smart_component_location",
                &StringDesignLocSer(&l.smart_component_location),
            )?;
        }
        if emit_fs {
            map.serialize_entry("format_specific", &l.format_specific)?;
        }
        map.end()
    }
}

impl_typed_slice_ser!(TypedLayerSliceSer, babelfont::Layer, u8, TypedLayerSer);

struct TypedGlyphSer<'a>(&'a TypedGlyph, bool /* omit_fs */);

impl<'a> Serialize for TypedGlyphSer<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let tg = self.0;
        let omit_fs = self.1;
        let g = tg.glyph.as_ref();
        let emit_exported = !g.exported || (tg.json_flags & FLAG_EMIT_EXPORTED_TRUE) != 0;
        let mut count = 3 + usize::from(emit_exported); // name, category, layers, [exported]
        if tg.id.is_some() {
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
        let emit_fs = !omit_fs
            && (!babelfont::FormatSpecific::is_empty(&g.format_specific)
                || (tg.json_flags & FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC) != 0);
        if emit_fs {
            count += 1;
        }
        if let Some(extras) = &tg.extras {
            count += extras.len();
        }

        let layer_flags = if omit_fs {
            tg.json_flags | FLAG_OMIT_FORMAT_SPECIFIC
        } else {
            tg.json_flags
        };
        let mut map = serializer.serialize_map(Some(count))?;
        if let Some(id) = &tg.id {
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
        map.serialize_entry("layers", &TypedLayerSliceSer(&g.layers, layer_flags))?;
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
        if let Some(extras) = &tg.extras {
            for (k, v) in extras.iter() {
                map.serialize_entry(k, v)?;
            }
        }
        map.end()
    }
}

impl Serialize for TypedGlyph {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        TypedGlyphSer(self, false).serialize(serializer)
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
    /// Construct a `GlyphSlot::Typed` directly from a typed `babelfont::Glyph`
    /// without round-tripping through `serde_json::Value`.
    pub fn from_typed(
        glyph: babelfont::Glyph,
        id: Option<String>,
        extras: Option<Map<String, Value>>,
        json_flags: u8,
    ) -> Self {
        Self::Typed(TypedGlyph {
            glyph: Arc::new(glyph),
            id,
            extras: extras.filter(|m| !m.is_empty()).map(Arc::new),
            json_flags,
        })
    }

    /// PM-298: O(1) pointer-identity equality for CoW glyph diffing.
    pub fn ptr_eq(&self, other: &Self) -> bool {
        match (self, other) {
            (GlyphSlot::Typed(a), GlyphSlot::Typed(b)) => {
                Arc::ptr_eq(&a.glyph, &b.glyph)
                    && a.id == b.id
                    && a.json_flags == b.json_flags
                    && match (&a.extras, &b.extras) {
                        (None, None) => true,
                        (Some(ea), Some(eb)) => Arc::ptr_eq(ea, eb),
                        _ => false,
                    }
            }
            (GlyphSlot::Raw(a), GlyphSlot::Raw(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }
}

fn guides_array_has_legacy_shape(guides: &[Value]) -> bool {
    guides.iter().filter_map(Value::as_object).any(|go| {
        go.contains_key("angle") || go.get("pos").is_some_and(Value::is_array)
    })
}

fn guides_have_legacy_shape(layer_obj: &Map<String, Value>) -> bool {
    layer_obj
        .get("guides")
        .and_then(Value::as_array)
        .is_some_and(|guides| guides_array_has_legacy_shape(guides))
}

fn is_non_opaque_shape(shape: &babelfont::Shape) -> bool {
    matches!(
        shape,
        babelfont::Shape::Path(_) | babelfont::Shape::Component(_)
    )
}

fn nodes_have_explicit_smooth(nodes: &[Value]) -> (bool, bool) {
    (
        !nodes.is_empty(),
        nodes.iter().any(|n| n.get("smooth").is_some()),
    )
}

fn shapes_have_explicit_smooth(shapes: &[Value]) -> (bool, bool) {
    shapes
        .iter()
        .filter_map(|s| s.get("nodes").and_then(Value::as_array))
        .fold((false, false), |(saw, smooth), nodes| {
            let (s, sm) = nodes_have_explicit_smooth(nodes);
            (saw || s, smooth || sm)
        })
}

fn update_layer_json_flags(lo: &Map<String, Value>, json_flags: &mut u8) -> bool {
    if lo.contains_key("anchors") {
        *json_flags |= FLAG_EMIT_EMPTY_ANCHORS;
    }
    if lo.contains_key("format_specific") {
        *json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
    }
    if lo.contains_key("guides") {
        *json_flags |= FLAG_EMIT_EMPTY_GUIDES;
    }
    if let Some(Value::Array(shapes)) = lo.get("shapes") {
        let (saw, smooth) = shapes_have_explicit_smooth(shapes);
        if smooth {
            *json_flags |= FLAG_EMIT_SMOOTH_FALSE;
        }
        return saw;
    }
    false
}

fn strip_zero_layer_offset(layer: &mut Value) {
    if let Some(lo) = layer.as_object_mut() {
        if lo.get("offset").and_then(Value::as_f64) == Some(0.0) {
            lo.remove("offset");
        }
    }
}

fn strip_zero_glyph_layer_offsets(obj: &mut Map<String, Value>) {
    if let Some(layers) = obj.get_mut("layers").and_then(Value::as_array_mut) {
        for layer in layers {
            strip_zero_layer_offset(layer);
        }
    }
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
            strip_zero_glyph_layer_offsets(&mut obj);
            return Self::Raw(Arc::new(Value::Object(obj)));
        }
        // If any layer carries unknown keys or omits `shapes` (hand-crafted partial test mocks), keep Raw.
        // Also detect lossless JSON key-presence flags for empty anchors/guides and `smooth: false`.
        let mut json_flags: u8 = 0;
        if obj.contains_key("exported") {
            json_flags |= FLAG_EMIT_EXPORTED_TRUE;
        }
        if obj.contains_key("format_specific") {
            json_flags |= FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC;
        }
        let mut saw_any_node = false;
        if let Some(Value::Array(layers)) = obj.get("layers") {
            for lo in layers.iter().filter_map(Value::as_object) {
                if !lo.contains_key("shapes")
                    || lo.keys().any(|k| !is_known_babelfont_layer_key(k))
                    || guides_have_legacy_shape(lo)
                {
                    strip_zero_glyph_layer_offsets(&mut obj);
                    return Self::Raw(Arc::new(Value::Object(obj)));
                }
                saw_any_node |= update_layer_json_flags(lo, &mut json_flags);
            }
        }
        if !saw_any_node {
            json_flags |= FLAG_EMIT_SMOOTH_FALSE;
        }

        let id = match obj.remove("id") {
            Some(Value::String(s)) => Some(s),
            Some(other) => {
                obj.insert("id".to_string(), other);
                strip_zero_glyph_layer_offsets(&mut obj);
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

        // CW-60: Temporarily detach glyph & layer `format_specific` maps before
        // cloning `parse_obj` so huge blobs are never duplicated during typed parse.
        let stashed_glyph_fs = obj.remove("format_specific");
        let mut stashed_layer_fs: Vec<Option<Value>> = Vec::new();
        let mut stashed_layer_offsets: Vec<Option<Value>> = Vec::new();
        if let Some(layers) = obj.get_mut("layers").and_then(Value::as_array_mut) {
            stashed_layer_fs.reserve(layers.len());
            stashed_layer_offsets.reserve(layers.len());
            for layer in layers.iter_mut() {
                let (fs, offset_val) = match layer.as_object_mut() {
                    Some(lo) => {
                        let fs = lo.remove("format_specific");
                        let off = lo.remove("offset");
                        (fs, off)
                    }
                    None => (None, None),
                };
                stashed_layer_fs.push(fs);
                stashed_layer_offsets.push(offset_val);
            }
        }

        // Normalize legacy/mock transform order strings (e.g. `"TRS"`) to `"RestOfTheWorld"`
        // on a parse copy so valid mock component glyphs parse into `GlyphSlot::Typed`.
        let mut parse_obj = obj.clone();
        if let Some(layers) = parse_obj.get_mut("layers").and_then(Value::as_array_mut) {
            for layer in layers {
                if let Some(shapes) = layer.get_mut("shapes").and_then(Value::as_array_mut) {
                    for shape in shapes {
                        if let Some(order) = shape
                            .get_mut("transform")
                            .and_then(Value::as_object_mut)
                            .and_then(|t| t.get_mut("order"))
                        {
                            if let Some(s) = order.as_str() {
                                if s != "Glyphs" && s != "RestOfTheWorld" {
                                    *order = Value::String("RestOfTheWorld".to_string());
                                }
                            }
                        }
                    }
                }
            }
        }

        // If any path/component shape degraded to Shape::Opaque (e.g. partial test node missing `smooth`/`closed`), keep Raw.
        if let Ok(mut glyph) = serde_json::from_value::<babelfont::Glyph>(Value::Object(parse_obj))
        {
            if glyph
                .layers
                .iter()
                .all(|l| l.shapes.iter().all(is_non_opaque_shape))
            {
                // CW-79: Pre-validate that all stashed `format_specific` values are JSON objects
                // so we can move them by value into `babelfont::FormatSpecific` with 0 bytes cloned.
                let fs_all_objects = stashed_glyph_fs.as_ref().is_none_or(Value::is_object)
                    && stashed_layer_fs.len() == glyph.layers.len()
                    && stashed_layer_fs
                        .iter()
                        .all(|o| o.as_ref().is_none_or(Value::is_object))
                    && stashed_layer_offsets.len() == glyph.layers.len()
                    && stashed_layer_offsets
                        .iter()
                        .all(|o| o.as_ref().is_none_or(|v| v.as_f64().is_some_and(f64::is_finite)));
                if fs_all_objects {
                    if let Some(fs_val) = stashed_glyph_fs {
                        glyph.format_specific =
                            serde_json::from_value::<babelfont::FormatSpecific>(fs_val)
                                .expect("validated JSON object converts to FormatSpecific");
                    }
                    for ((layer, fs_opt), off_opt) in glyph
                        .layers
                        .iter_mut()
                        .zip(stashed_layer_fs.into_iter())
                        .zip(stashed_layer_offsets.into_iter())
                    {
                        if let Some(fs_val) = fs_opt {
                            layer.format_specific =
                                serde_json::from_value::<babelfont::FormatSpecific>(fs_val)
                                    .expect("validated JSON object converts to FormatSpecific");
                        }
                        let off_val = off_opt.and_then(|v| v.as_f64()).unwrap_or(0.0);
                        crate::metrics::set_drawing_offset(layer, off_val);
                    }
                    return Self::Typed(TypedGlyph {
                        glyph: Arc::new(glyph),
                        id,
                        extras: (!extras.is_empty()).then(|| Arc::new(extras)),
                        json_flags,
                    });
                }
            }
        }
        if let Some(fs_val) = stashed_glyph_fs {
            obj.insert("format_specific".to_string(), fs_val);
        }
        if let Some(layers) = obj.get_mut("layers").and_then(Value::as_array_mut) {
            for ((layer, fs_opt), off_opt) in layers
                .iter_mut()
                .zip(stashed_layer_fs.into_iter())
                .zip(stashed_layer_offsets.into_iter())
            {
                if let Some(lo) = layer.as_object_mut() {
                    if let Some(fs_val) = fs_opt {
                        lo.insert("format_specific".to_string(), fs_val);
                    }
                    if let Some(off_val) = off_opt {
                        if off_val.as_f64() != Some(0.0) {
                            lo.insert("offset".to_string(), off_val);
                        }
                    }
                }
            }
        }
        if let Some(id_str) = id {
            obj.insert("id".to_string(), Value::String(id_str));
        }
        obj.extend(extras);
        Self::Raw(Arc::new(Value::Object(obj)))
    }

    /// CW-251: Attach pre-extracted glyph-level and per-layer `FormatSpecific` maps
    /// onto this slot (shared by `from_value_with_fs` and `attach_glyph_format_specific`).
    pub fn apply_format_specific(
        &mut self,
        glyph_fs: Option<babelfont::FormatSpecific>,
        layer_fs: Vec<Option<babelfont::FormatSpecific>>,
    ) {
        if glyph_fs.is_none() && !layer_fs.iter().any(Option::is_some) {
            return;
        }
        match self {
            Self::Typed(t) => {
                let g_mut = Arc::make_mut(&mut t.glyph);
                if let Some(fs) = glyph_fs {
                    g_mut.format_specific = fs;
                }
                for (layer, fs_opt) in g_mut.layers.iter_mut().zip(layer_fs.into_iter()) {
                    if let Some(fs) = fs_opt {
                        layer.format_specific = fs;
                    }
                }
            }
            Self::Raw(arc_v) => {
                if let Some(obj) = Arc::make_mut(arc_v).as_object_mut() {
                    if let Some(fs) = glyph_fs {
                        if let Ok(fv) = serde_json::to_value(fs) {
                            obj.insert("format_specific".to_string(), fv);
                        }
                    }
                    if let Some(layers) = obj.get_mut("layers").and_then(Value::as_array_mut) {
                        for (layer, fs_opt) in layers.iter_mut().zip(layer_fs.into_iter()) {
                            if let (Some(lo), Some(fs)) = (layer.as_object_mut(), fs_opt) {
                                if let Ok(fv) = serde_json::to_value(fs) {
                                    lo.insert("format_specific".to_string(), fv);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// CW-87: Construct a `GlyphSlot` from a glyph JSON value whose glyph-level and
    /// per-layer `format_specific` maps were already extracted directly into
    /// `babelfont::FormatSpecific` (avoiding intermediate `serde_json::Map` copies).
    pub fn from_value_with_fs(
        value: Value,
        glyph_fs: Option<babelfont::FormatSpecific>,
        layer_fs: Vec<Option<babelfont::FormatSpecific>>,
        has_glyph_fs: bool,
        layer_has_fs: Vec<bool>,
    ) -> Self {
        let mut slot = Self::from_value(value);
        if let Self::Typed(t) = &mut slot {
            if has_glyph_fs {
                t.json_flags |= FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC;
            }
            if layer_has_fs.iter().any(|&b| b) {
                t.json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
            }
        }
        slot.apply_format_specific(glyph_fs, layer_fs);
        slot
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

    pub fn set_id(&mut self, id: String) {
        match self {
            Self::Typed(t) => {
                t.id = Some(id);
            }
            Self::Raw(v) => {
                if let Some(obj) = Arc::make_mut(v).as_object_mut() {
                    obj.insert("id".to_string(), Value::String(id));
                }
            }
        }
    }

    /// CT-18a: Strip `isInterpolated: false` (top-level or in `format_specific`)
    /// and strip redundant default-station `drawing.name` (empty string or matching
    /// the station's name), matching `_canonicalizeFullStateRawFontJson`.
    /// Copy-on-write: avoids cloning the underlying `Arc` when nothing changes.
    pub fn canonicalize_drawings(&mut self, station_name_by_id: &HashMap<String, String>) -> bool {
        match self {
            Self::Typed(t) => {
                let needs_change = t.glyph.layers.iter().any(|layer| {
                    if layer.format_specific.get("isInterpolated") == Some(&Value::Bool(false)) {
                        return true;
                    }
                    if let babelfont::LayerType::DefaultForMaster(master_id) = &layer.master {
                        if !master_id.is_empty() {
                            if let Some(name) = layer.name.as_deref() {
                                if name.is_empty()
                                    || station_name_by_id
                                        .get(master_id.as_str())
                                        .is_some_and(|sn| sn == name)
                                {
                                    return true;
                                }
                            }
                        }
                    }
                    false
                });
                if !needs_change {
                    return false;
                }
                let g_mut = Arc::make_mut(&mut t.glyph);
                let mut modified = false;
                for layer in &mut g_mut.layers {
                    if layer.format_specific.get("isInterpolated") == Some(&Value::Bool(false)) {
                        layer.format_specific.remove("isInterpolated");
                        modified = true;
                    }
                    if let babelfont::LayerType::DefaultForMaster(master_id) = &layer.master {
                        if !master_id.is_empty() {
                            if let Some(name) = layer.name.as_deref() {
                                if name.is_empty()
                                    || station_name_by_id
                                        .get(master_id.as_str())
                                        .is_some_and(|sn| sn == name)
                                {
                                    layer.name = None;
                                    modified = true;
                                }
                            }
                        }
                    }
                }
                modified
            }
            Self::Raw(v) => {
                let needs_change = v
                    .get("layers")
                    .and_then(Value::as_array)
                    .is_some_and(|layers| {
                        layers
                            .iter()
                            .filter_map(Value::as_object)
                            .any(|lo| layer_json_needs_canonicalize(lo, station_name_by_id))
                    });
                if !needs_change {
                    return false;
                }
                canonicalize_glyph_value(Arc::make_mut(v), station_name_by_id)
            }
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
            Self::Raw(v) => {
                let mut norm = (**v).clone();
                if let Some(obj) = norm.as_object_mut() {
                    match obj.get("category").and_then(Value::as_str) {
                        Some("Base" | "Mark" | "Ligature" | "Unknown") => {}
                        _ => {
                            obj.insert("category".to_string(), Value::String("Base".to_string()));
                        }
                    }
                    if !obj.contains_key("exported") {
                        obj.insert("exported".to_string(), Value::Bool(true));
                    }
                    if let Some(layers) = obj.get_mut("layers").and_then(Value::as_array_mut) {
                        for layer in layers {
                            if let Some(lo) = layer.as_object_mut() {
                                lo.entry("width").or_insert_with(|| serde_json::json!(0.0));
                                match lo.get("master") {
                                    None => {
                                        lo.insert(
                                            "master".to_string(),
                                            Value::String("FreeFloating".to_string()),
                                        );
                                    }
                                    Some(Value::String(s))
                                        if s != "FreeFloating" =>
                                    {
                                        let m = s.clone();
                                        lo.insert(
                                            "master".to_string(),
                                            serde_json::json!({
                                                "type": "DefaultForMaster",
                                                "master": m,
                                            }),
                                        );
                                    }
                                    _ => {}
                                }
                            }
                            if let Some(shapes) =
                                layer.get_mut("shapes").and_then(Value::as_array_mut)
                            {
                                for shape in shapes {
                                    // Unwrap tagged-union `{ Path: ... }` / `{ Component: ... }`
                                    if let Some(so) = shape.as_object() {
                                        if so.len() == 1 {
                                            if let Some(inner) = so.get("Path").or_else(|| so.get("Component")) {
                                                *shape = inner.clone();
                                            }
                                        }
                                    }
                                    // Normalize 6-element array transform `[a, b, c, d, tx, ty]`
                                    if let Some(arr) =
                                        shape.get("transform").and_then(Value::as_array)
                                    {
                                        if arr.len() == 6 {
                                            let nums: Vec<f64> = arr
                                                .iter()
                                                .map(|v| v.as_f64().unwrap_or(0.0))
                                                .collect();
                                            let affine = kurbo::Affine::new([
                                                nums[0], nums[1], nums[2], nums[3], nums[4],
                                                nums[5],
                                            ]);
                                            let decomp =
                                                babelfont::DecomposedAffine::try_from(affine)
                                                    .unwrap_or_default();
                                            if let Ok(dv) = serde_json::to_value(&decomp) {
                                                if let Some(so) = shape.as_object_mut() {
                                                    so.insert("transform".to_string(), dv);
                                                }
                                            }
                                        }
                                    }
                                    if let Some(t) = shape
                                        .get_mut("transform")
                                        .and_then(Value::as_object_mut)
                                    {
                                        t.entry("translation")
                                            .or_insert_with(|| serde_json::json!([0.0, 0.0]));
                                        t.entry("scale")
                                            .or_insert_with(|| serde_json::json!([1.0, 1.0]));
                                        t.entry("rotation")
                                            .or_insert_with(|| serde_json::json!(0.0));
                                        t.entry("skew")
                                            .or_insert_with(|| serde_json::json!([0.0, 0.0]));
                                        let order = t
                                            .entry("order")
                                            .or_insert_with(|| {
                                                Value::String("RestOfTheWorld".to_string())
                                            });
                                        if let Some(s) = order.as_str() {
                                            if s != "Glyphs" && s != "RestOfTheWorld" {
                                                *order =
                                                    Value::String("RestOfTheWorld".to_string());
                                            }
                                        }
                                    }
                                    // Normalize `{ type: "l"|"c"|"q"|"o"|"m"|"ls"|"cs"|"qs", x, y }` nodes
                                    if let Some(nodes) =
                                        shape.get_mut("nodes").and_then(Value::as_array_mut)
                                    {
                                        for node in nodes {
                                            if let Some(no) = node.as_object_mut() {
                                                if !no.contains_key("nodetype") {
                                                    if let Some(t_str) =
                                                        no.remove("type").and_then(|v| {
                                                            v.as_str().map(str::to_string)
                                                        })
                                                    {
                                                        let (nt, smooth) = match t_str.as_str() {
                                                            "l" => ("Line", false),
                                                            "ls" => ("Line", true),
                                                            "c" => ("Curve", false),
                                                            "cs" => ("Curve", true),
                                                            "q" => ("QCurve", false),
                                                            "qs" => ("QCurve", true),
                                                            "o" => ("OffCurve", false),
                                                            "m" => ("Move", false),
                                                            _ => ("Line", false),
                                                        };
                                                        no.insert(
                                                            "nodetype".to_string(),
                                                            Value::String(nt.to_string()),
                                                        );
                                                        if smooth {
                                                            no.insert(
                                                                "smooth".to_string(),
                                                                Value::Bool(true),
                                                            );
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                let layer_offsets: Vec<Option<f64>> = norm
                    .get("layers")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|l| {
                                l.get("offset")
                                    .and_then(Value::as_f64)
                                    .filter(|v| v.is_finite() && *v != 0.0)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                round_glyph_integers(&mut norm);
                serde_json::from_value::<babelfont::Glyph>(norm)
                    .ok()
                    .map(|mut g| {
                        for (layer, maybe_off) in g.layers.iter_mut().zip(layer_offsets) {
                            if let Some(off) = maybe_off {
                                crate::metrics::set_drawing_offset(layer, off);
                            }
                        }
                        Arc::new(g)
                    })
            }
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
            | "offset"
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

fn layer_json_needs_canonicalize(
    lo: &Map<String, Value>,
    station_name_by_id: &HashMap<String, String>,
) -> bool {
    if lo.get("isInterpolated") == Some(&Value::Bool(false)) {
        return true;
    }
    if lo
        .get("format_specific")
        .and_then(Value::as_object)
        .and_then(|fs| fs.get("isInterpolated"))
        == Some(&Value::Bool(false))
    {
        return true;
    }
    if let Some(master_obj) = lo.get("master").and_then(Value::as_object) {
        if master_obj.get("type").and_then(Value::as_str) == Some("DefaultForMaster") {
            if let Some(master_id) = master_obj
                .get("master")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                if let Some(name) = lo.get("name").and_then(Value::as_str) {
                    if name.is_empty()
                        || station_name_by_id
                            .get(master_id)
                            .is_some_and(|sn| sn == name)
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// CT-18a: Canonicalize all drawings on a raw glyph JSON `Value` in-place:
/// strip `isInterpolated: false` (top-level and in `format_specific`) and strip
/// redundant default-station `drawing.name` (empty or matching station name).
pub fn canonicalize_glyph_value(
    glyph: &mut Value,
    station_name_by_id: &HashMap<String, String>,
) -> bool {
    let Some(layers) = glyph
        .as_object_mut()
        .and_then(|o| o.get_mut("layers"))
        .and_then(Value::as_array_mut)
    else {
        return false;
    };
    let mut modified = false;
    for layer in layers {
        let Some(lo) = layer.as_object_mut() else {
            continue;
        };
        if lo.get("isInterpolated") == Some(&Value::Bool(false)) {
            lo.remove("isInterpolated");
            modified = true;
        }
        if let Some(fs) = lo.get_mut("format_specific").and_then(Value::as_object_mut) {
            if fs.get("isInterpolated") == Some(&Value::Bool(false)) {
                fs.remove("isInterpolated");
                modified = true;
            }
        }
        let default_master_id = lo
            .get("master")
            .and_then(Value::as_object)
            .filter(|m| m.get("type").and_then(Value::as_str) == Some("DefaultForMaster"))
            .and_then(|m| m.get("master").and_then(Value::as_str))
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(master_id) = default_master_id {
            let strip_name = lo
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| {
                    name.is_empty()
                        || station_name_by_id
                            .get(master_id.as_str())
                            .is_some_and(|sn| sn == name)
                });
            if strip_name {
                lo.remove("name");
                modified = true;
            }
        }
    }
    modified
}

fn clone_layer_stripping_non_compile_fs(layer: &babelfont::Layer) -> babelfont::Layer {
    crate::compile::clone_layer_with(
        layer,
        layer.guides.clone(),
        layer.shapes.clone(),
        crate::compile::clone_compile_relevant_format_specific(&layer.format_specific),
    )
}

fn clone_glyph_stripping_non_compile_fs(
    glyph: &babelfont::Glyph,
    only_layer_idx: Option<usize>,
) -> babelfont::Glyph {
    let layers = glyph
        .layers
        .iter()
        .enumerate()
        .map(|(idx, l)| {
            if only_layer_idx.is_none_or(|target| target == idx) {
                clone_layer_stripping_non_compile_fs(l)
            } else {
                l.clone()
            }
        })
        .collect();
    let format_specific = if only_layer_idx.is_none() {
        crate::compile::clone_compile_relevant_format_specific(&glyph.format_specific)
    } else {
        glyph.format_specific.clone()
    };
    crate::compile::clone_glyph_with(glyph, layers, format_specific)
}

fn strip_non_compile_fs_in_place(fs: &mut babelfont::FormatSpecific) {
    *fs = crate::compile::clone_compile_relevant_format_specific(fs);
}

pub use crate::layer::{FontDelta, FontLayer, SharedUnifiedFont};

#[derive(Debug, Clone)]
pub struct RustDoc {
    /// All top-level fields EXCEPT `"glyphs"`.
    pub meta: Arc<Map<String, Value>>,
    /// Ordered glyph records, CoW-shared via `GlyphSlot::Typed(Arc<babelfont::Glyph>)`
    /// (or `GlyphSlot::Raw` for partial test fixtures).
    pub glyphs: GlyphSlots,
    /// First index of each glyph name in `glyphs`.
    pub glyph_index: HashMap<SmolStr, usize>,
    /// Monotonic revision counter bumped on every mutation.
    pub revision: u64,
    /// Monotonic revision counter bumped ONLY when `meta` changes.
    pub meta_revision: u64,
    /// CW-139: Monotonic revision counter bumped ONLY when `meta` keys that
    /// affect `parse_header_font()` change (excluding `"glyphOrder"` and `"glyphCatalog"`).
    pub header_revision: u64,
    /// Cached parsed `header` (`babelfont::Font` with empty `glyphs`) paired with
    /// the `header_revision` it was built for.
    pub cached_header: Option<(u64, Arc<babelfont::Font>)>,
    /// Cached `Arc<SharedUnifiedFont>` paired with the `revision` it was built for,
    /// enabling O(1) `with_layer` / `with_layer_mut` entry into `counterpunch-core`.
    pub cached_shared: Option<(u64, Arc<SharedUnifiedFont>)>,
    /// Monotonic topology revision bumped on structural edits (glyph add/remove,
    /// component/metrics-key changes), NOT on coordinate-only edits (node/anchor/width/LSB).
    pub topology_revision: u64,
    /// Cached reverse component & metrics-key dependency maps keyed by `topology_revision`.
    pub cached_dep_maps: Option<(u64, Arc<crate::recomposition::DependencyMaps>)>,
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
        let mut glyphs = GlyphSlots::with_capacity(raw_glyphs.len());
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
            header_revision: 1,
            cached_header: None,
            cached_shared: None,
            topology_revision: 1,
            cached_dep_maps: None,
        })
    }

    /// Return cached reverse component & metrics-key dependency maps in O(1) when
    /// `topology_revision` has not changed.
    pub fn dependency_maps(
        &mut self,
    ) -> Result<Arc<crate::recomposition::DependencyMaps>, String> {
        if let Some((rev, ref cached)) = self.cached_dep_maps {
            if rev == self.topology_revision {
                return Ok(Arc::clone(cached));
            }
        }
        let maps = self.with_layer(crate::recomposition::build_dependency_maps)?;
        let arc = Arc::new(maps);
        self.cached_dep_maps = Some((self.topology_revision, Arc::clone(&arc)));
        Ok(arc)
    }
}

/// CW-296: Read-only pre-scan of `RustDoc.meta` for glyph deletion cleanup,
/// letting JS skip serializing untouched kerning maps, kern groups, or features.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetaDeleteGlyphHits {
    pub kerning_stations: Vec<usize>,
    pub rtl_kerning_stations: Vec<usize>,
    pub first_kern_groups_hit: bool,
    pub second_kern_groups_hit: bool,
    pub features_hit: bool,
}

fn scan_kern_groups_for_deleted(
    groups_val: Option<&Value>,
    removed: &HashSet<&str>,
) -> (bool, HashSet<String>) {
    let mut keys: HashSet<String> = removed.iter().map(|&s| s.to_string()).collect();
    let mut hit = false;
    let Some(Value::Object(groups)) = groups_val else {
        return (false, keys);
    };
    for (group_name, members_val) in groups {
        let Value::Array(members) = members_val else {
            continue;
        };
        if !members
            .iter()
            .any(|m| m.as_str().is_some_and(|s| removed.contains(s)))
        {
            continue;
        }
        hit = true;
        // Group is emptied iff every member is in `removed`.
        if members
            .iter()
            .all(|m| m.as_str().is_some_and(|s| removed.contains(s)))
        {
            let stripped = group_name.strip_prefix('@').unwrap_or(group_name.as_str());
            keys.insert(format!("@{stripped}"));
        }
    }
    (hit, keys)
}

fn kerning_map_needs_delete_cleanup(
    kerning_val: Option<&Value>,
    left_keys: &HashSet<String>,
    right_keys: &HashSet<String>,
) -> bool {
    let Some(Value::Object(map)) = kerning_val else {
        return false;
    };
    for (key, val) in map {
        if !val.is_number() {
            return true;
        }
        let Some((left, right)) = key.split_once(':') else {
            return true;
        };
        if left_keys.contains(left) || right_keys.contains(right) {
            return true;
        }
    }
    false
}

fn features_code_hits_removed(code: &str, removed: &HashSet<&str>) -> bool {
    !code.is_empty()
        && removed
            .iter()
            .any(|&name| !name.is_empty() && code.contains(name))
}

impl RustDoc {
    /// CW-296: Scan `self.meta` directly in Rust (zero `FontLayer` materialization,
    /// zero glyph scan) to determine which stations' kerning/RTL-kerning, kern groups,
    /// and OpenType features need cleanup when deleting `removed`.
    pub fn meta_delete_glyph_hits(&self, removed: &HashSet<&str>) -> MetaDeleteGlyphHits {
        let mut out = MetaDeleteGlyphHits::default();
        if removed.is_empty() {
            return out;
        }
        let (first_hit, removed_left_keys) =
            scan_kern_groups_for_deleted(self.meta.get("first_kern_groups"), removed);
        let (second_hit, removed_right_keys) =
            scan_kern_groups_for_deleted(self.meta.get("second_kern_groups"), removed);
        out.first_kern_groups_hit = first_hit;
        out.second_kern_groups_hit = second_hit;

        if let Some(Value::Array(masters)) = self.meta.get("masters") {
            for (i, master) in masters.iter().enumerate() {
                if kerning_map_needs_delete_cleanup(
                    master.get("kerning"),
                    &removed_left_keys,
                    &removed_right_keys,
                ) {
                    out.kerning_stations.push(i);
                }
                // RTL kerning uses second_kern_groups on the first side and
                // first_kern_groups on the second side.
                if kerning_map_needs_delete_cleanup(
                    master.get("kerning_rtl"),
                    &removed_right_keys,
                    &removed_left_keys,
                ) {
                    out.rtl_kerning_stations.push(i);
                }
            }
        }

        if let Some(Value::Object(features)) = self.meta.get("features") {
            let mut hit = false;
            if let Some(Value::Object(classes)) = features.get("classes") {
                for entry in classes.values() {
                    if entry
                        .get("code")
                        .and_then(Value::as_str)
                        .is_some_and(|c| features_code_hits_removed(c, removed))
                    {
                        hit = true;
                        break;
                    }
                }
            }
            if !hit {
                if let Some(Value::Array(feat_list)) = features.get("features") {
                    for pair in feat_list {
                        if let Some(entry) = pair.as_array().and_then(|a| a.get(1)) {
                            if entry
                                .get("code")
                                .and_then(Value::as_str)
                                .is_some_and(|c| features_code_hits_removed(c, removed))
                            {
                                hit = true;
                                break;
                            }
                        }
                    }
                }
            }
            if !hit {
                if let Some(Value::Object(prefixes)) = features.get("prefixes") {
                    for entry in prefixes.values() {
                        if entry
                            .get("code")
                            .and_then(Value::as_str)
                            .is_some_and(|c| features_code_hits_removed(c, removed))
                        {
                            hit = true;
                            break;
                        }
                    }
                }
            }
            out.features_hit = hit;
        }

        out
    }

    /// CW-293: Return sorted unique glyph names referencing any glyph in `targets`
    /// via component references or metrics keys (backed by cached `dependency_maps()`,
    /// plus glyph-level `format_specific` metrics keys on zero-drawing glyphs).
    pub fn referencing_glyph_candidates(&mut self, targets: &[String]) -> Result<Vec<String>, String> {
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        let target_set: HashSet<&str> = targets.iter().map(String::as_str).collect();
        let dep_maps = self.dependency_maps()?;
        let mut candidates: HashSet<String> = HashSet::new();
        for t in targets {
            if let Some(deps) = dep_maps.comp_rev.get(t.as_str()) {
                for dep in deps {
                    if !target_set.contains(dep.as_str()) {
                        candidates.insert(dep.to_string());
                    }
                }
            }
            if let Some(deps) = dep_maps.metrics_rev.get(t.as_str()) {
                for dep in deps {
                    if !target_set.contains(dep.as_str()) {
                        candidates.insert(dep.to_string());
                    }
                }
            }
        }
        // Also scan background layers (which `dependency_maps()` excludes),
        // `RawJson` fallback slots, and zero-drawing glyphs whose glyph-level
        // `format_specific` carries `leftMetricsKey`/`rightMetricsKey`.
        for slot in &self.glyphs {
            let Some(g_arc) = slot.as_typed_arc() else {
                if let GlyphSlot::Raw(val) = slot {
                    let Some(g_name) = val.get("name").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    if target_set.contains(g_name) || candidates.contains(g_name) {
                        continue;
                    }
                    let mut matched = false;
                    if let Some(layers) = val.get("layers").and_then(|v| v.as_array()) {
                        for layer in layers {
                            if let Some(shapes) = layer.get("shapes").and_then(|v| v.as_array()) {
                                for shape in shapes {
                                    if let Some(r) = shape.get("reference").and_then(|v| v.as_str())
                                    {
                                        if target_set.contains(r) {
                                            candidates.insert(g_name.to_string());
                                            matched = true;
                                            break;
                                        }
                                    }
                                }
                            }
                            if matched {
                                break;
                            }
                            if let Some(fs) =
                                layer.get("format_specific").and_then(|v| v.as_object())
                            {
                                for key_name in [
                                    crate::metrics::GLYPH_METRIC_LEFT_KEY,
                                    crate::metrics::GLYPH_METRIC_RIGHT_KEY,
                                    "leftMetricsKey",
                                    "rightMetricsKey",
                                    "com.schriftgestalt.Glyphs.layer.leftMetricsKey",
                                    "com.schriftgestalt.Glyphs.layer.rightMetricsKey",
                                ] {
                                    let Some(raw) = fs.get(key_name).and_then(|v| v.as_str())
                                    else {
                                        continue;
                                    };
                                    let parsed = crate::metrics::parse_metrics_key_with_glyphs(
                                        raw,
                                        |name| self.glyph_index.contains_key(name),
                                    )
                                    .or_else(|| crate::metrics::parse_metrics_key(raw));
                                    if let Some(crate::metrics::ParsedMetricsKey::GlyphRef {
                                        glyph_name: Some(ref_name),
                                        ..
                                    }) = parsed
                                    {
                                        if target_set.contains(ref_name.as_str()) {
                                            candidates.insert(g_name.to_string());
                                            matched = true;
                                            break;
                                        }
                                    }
                                }
                            }
                            if matched {
                                break;
                            }
                        }
                    }
                    if !matched {
                        if let Some(fs) = val.get("format_specific").and_then(|v| v.as_object()) {
                            for key_name in [
                                crate::metrics::GLYPH_METRIC_LEFT_KEY,
                                crate::metrics::GLYPH_METRIC_RIGHT_KEY,
                                "leftMetricsKey",
                                "rightMetricsKey",
                                "com.schriftgestalt.Glyphs.glyph.leftMetricsKey",
                                "com.schriftgestalt.Glyphs.glyph.rightMetricsKey",
                            ] {
                                let Some(raw) = fs.get(key_name).and_then(|v| v.as_str()) else {
                                    continue;
                                };
                                let parsed = crate::metrics::parse_metrics_key_with_glyphs(
                                    raw,
                                    |name| self.glyph_index.contains_key(name),
                                )
                                .or_else(|| crate::metrics::parse_metrics_key(raw));
                                if let Some(crate::metrics::ParsedMetricsKey::GlyphRef {
                                    glyph_name: Some(ref_name),
                                    ..
                                }) = parsed
                                {
                                    if target_set.contains(ref_name.as_str()) {
                                        candidates.insert(g_name.to_string());
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                continue;
            };
            if target_set.contains(g_arc.name.as_str())
                || candidates.contains(g_arc.name.as_str())
            {
                continue;
            }
            let mut matched = false;
            for layer in &g_arc.layers {
                if !layer.is_background {
                    continue;
                }
                for shape in &layer.shapes {
                    if let babelfont::Shape::Component(c) = shape {
                        if target_set.contains(c.reference.as_str()) {
                            candidates.insert(g_arc.name.to_string());
                            matched = true;
                            break;
                        }
                    }
                }
                if matched {
                    break;
                }
                for key_name in [
                    crate::metrics::GLYPH_METRIC_LEFT_KEY,
                    crate::metrics::GLYPH_METRIC_RIGHT_KEY,
                    "leftMetricsKey",
                    "rightMetricsKey",
                    "com.schriftgestalt.Glyphs.layer.leftMetricsKey",
                    "com.schriftgestalt.Glyphs.layer.rightMetricsKey",
                ] {
                    let Some(raw) = layer
                        .format_specific
                        .get(key_name)
                        .and_then(|v| v.as_str())
                    else {
                        continue;
                    };
                    let parsed = crate::metrics::parse_metrics_key_with_glyphs(raw, |name| {
                        self.glyph_index.contains_key(name)
                    })
                    .or_else(|| crate::metrics::parse_metrics_key(raw));
                    if let Some(crate::metrics::ParsedMetricsKey::GlyphRef {
                        glyph_name: Some(ref_name),
                        ..
                    }) = parsed
                    {
                        if target_set.contains(ref_name.as_str()) {
                            candidates.insert(g_arc.name.to_string());
                            matched = true;
                            break;
                        }
                    }
                }
                if matched {
                    break;
                }
            }
            if matched || !g_arc.layers.is_empty() {
                continue;
            }
            for key_name in [
                crate::metrics::GLYPH_METRIC_LEFT_KEY,
                crate::metrics::GLYPH_METRIC_RIGHT_KEY,
                "leftMetricsKey",
                "rightMetricsKey",
                "com.schriftgestalt.Glyphs.glyph.leftMetricsKey",
                "com.schriftgestalt.Glyphs.glyph.rightMetricsKey",
            ] {
                let Some(raw) = g_arc
                    .format_specific
                    .get(key_name)
                    .and_then(|v| v.as_str())
                else {
                    continue;
                };
                let parsed = crate::metrics::parse_metrics_key_with_glyphs(raw, |name| {
                    self.glyph_index.contains_key(name)
                })
                .or_else(|| crate::metrics::parse_metrics_key(raw));
                if let Some(crate::metrics::ParsedMetricsKey::GlyphRef {
                    glyph_name: Some(ref_name),
                    ..
                }) = parsed
                {
                    if target_set.contains(ref_name.as_str()) {
                        candidates.insert(g_arc.name.to_string());
                        break;
                    }
                }
            }
        }
        let mut out: Vec<String> = candidates.into_iter().collect();
        out.sort();
        Ok(out)
    }

    /// Native single-pass scan of component references across all glyphs and layers.
    /// Returns `(glyph_name, unique_component_refs, has_automatic_aligned_drawing)` only
    /// for glyphs that contain at least one component, avoiding JS↔WASM proxy walks.
    pub fn scan_component_graph(&self) -> Vec<(String, Vec<String>, bool)> {
        let mut out: Vec<(String, Vec<String>, bool)> = Vec::new();
        for slot in &self.glyphs {
            if let Some(g_arc) = slot.as_typed_arc() {
                let mut refs: Vec<String> = Vec::new();
                let mut has_auto = false;
                for layer in &g_arc.layers {
                    if !has_auto
                        && !layer.is_background
                        && crate::recomposition::is_automatic_aligned_drawing(layer)
                    {
                        has_auto = true;
                    }
                    for shape in &layer.shapes {
                        if let babelfont::Shape::Component(c) = shape {
                            let r = c.reference.as_str();
                            if !r.is_empty() && !refs.iter().any(|existing| existing == r) {
                                refs.push(r.to_string());
                            }
                        }
                    }
                }
                if !refs.is_empty() {
                    out.push((g_arc.name.to_string(), refs, has_auto));
                }
            } else if let GlyphSlot::Raw(val) = slot {
                let Some(g_name) = val.get("name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Some(layers) = val.get("layers").and_then(|v| v.as_array()) else {
                    continue;
                };
                let mut refs: Vec<String> = Vec::new();
                let mut has_auto = false;
                for layer in layers {
                    let is_bg = layer
                        .get("is_background")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let Some(shapes) = layer.get("shapes").and_then(|v| v.as_array()) else {
                        continue;
                    };
                    let mut all_auto_components = !is_bg && !shapes.is_empty();
                    for shape in shapes {
                        let comp_obj = shape.get("Component").unwrap_or(shape);
                        if let Some(r) = comp_obj
                            .get("reference")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                        {
                            if !refs.iter().any(|existing| existing == r) {
                                refs.push(r.to_string());
                            }
                            if all_auto_components {
                                let align = comp_obj
                                    .get("format_specific")
                                    .and_then(|fs| fs.get(crate::metrics::COMPONENT_ALIGNMENT_KEY));
                                let is_auto = align
                                    .and_then(|v| v.as_i64())
                                    .is_some_and(|n| n == 1)
                                    || align
                                        .and_then(|v| v.as_f64())
                                        .is_some_and(|n| (n - 1.0).abs() < 1e-9);
                                if !is_auto {
                                    all_auto_components = false;
                                }
                            }
                        } else {
                            all_auto_components = false;
                        }
                    }
                    if all_auto_components {
                        has_auto = true;
                    }
                }
                if !refs.is_empty() {
                    out.push((g_name.to_string(), refs, has_auto));
                }
            }
        }
        out
    }

    /// Native single-pass scan and parse of non-background drawings that carry effective
    /// left or right metrics keys. Returns `(glyph_name, drawing_id, "left"|"right", ParsedMetricsKey)`
    /// using `self.glyph_index` directly in Rust — avoiding JS wrapper allocation and
    /// per-key JSON serialization of the font's glyph name set.
    pub fn scan_metrics_key_entries(
        &self,
    ) -> Vec<(String, String, &'static str, crate::metrics::ParsedMetricsKey)> {
        fn normalize_key(val: Option<&Value>) -> Option<String> {
            let s = val?.as_str()?.trim();
            if s.is_empty() {
                None
            } else {
                Some(s.to_string())
            }
        }
        fn local_to_public(s: &str) -> String {
            if s.starts_with('=') {
                format!("={s}")
            } else {
                format!("=={s}")
            }
        }
        let mut out: Vec<(String, String, &'static str, crate::metrics::ParsedMetricsKey)> =
            Vec::new();
        for slot in &self.glyphs {
            if let Some(g_arc) = slot.as_typed_arc() {
                let glyph_left =
                    normalize_key(g_arc.format_specific.get(crate::metrics::GLYPH_METRIC_LEFT_KEY));
                let glyph_right = normalize_key(
                    g_arc.format_specific.get(crate::metrics::GLYPH_METRIC_RIGHT_KEY),
                );
                for layer in &g_arc.layers {
                    if layer.is_background {
                        continue;
                    }
                    let Some(drawing_id) = layer.id.as_deref().filter(|id| !id.is_empty()) else {
                        continue;
                    };
                    let left = normalize_key(
                        layer
                            .format_specific
                            .get(crate::metrics::DRAWING_METRIC_LEFT_KEY),
                    )
                    .map(|s| local_to_public(&s))
                    .or_else(|| glyph_left.clone());
                    if let Some(ref raw) = left {
                        if let Some(parsed) = crate::metrics::parse_metrics_key_with_glyphs(
                            raw,
                            |name| self.glyph_index.contains_key(name),
                        ) {
                            out.push((
                                g_arc.name.to_string(),
                                drawing_id.to_string(),
                                "left",
                                parsed,
                            ));
                        }
                    }
                    let right = normalize_key(
                        layer
                            .format_specific
                            .get(crate::metrics::DRAWING_METRIC_RIGHT_KEY),
                    )
                    .map(|s| local_to_public(&s))
                    .or_else(|| glyph_right.clone());
                    if let Some(ref raw) = right {
                        if let Some(parsed) = crate::metrics::parse_metrics_key_with_glyphs(
                            raw,
                            |name| self.glyph_index.contains_key(name),
                        ) {
                            out.push((
                                g_arc.name.to_string(),
                                drawing_id.to_string(),
                                "right",
                                parsed,
                            ));
                        }
                    }
                }
            } else if let GlyphSlot::Raw(val) = slot {
                let Some(g_name) = val.get("name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let glyph_fs = val.get("format_specific").and_then(|v| v.as_object());
                let glyph_left = normalize_key(
                    glyph_fs.and_then(|fs| fs.get(crate::metrics::GLYPH_METRIC_LEFT_KEY)),
                );
                let glyph_right = normalize_key(
                    glyph_fs.and_then(|fs| fs.get(crate::metrics::GLYPH_METRIC_RIGHT_KEY)),
                );
                let Some(layers) = val.get("layers").and_then(|v| v.as_array()) else {
                    continue;
                };
                for layer in layers {
                    if layer
                        .get("is_background")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    let Some(drawing_id) = layer
                        .get("id")
                        .and_then(|v| v.as_str())
                        .filter(|id| !id.is_empty())
                    else {
                        continue;
                    };
                    let layer_fs = layer.get("format_specific").and_then(|v| v.as_object());
                    let left = normalize_key(
                        layer_fs.and_then(|fs| fs.get(crate::metrics::DRAWING_METRIC_LEFT_KEY)),
                    )
                    .map(|s| local_to_public(&s))
                    .or_else(|| glyph_left.clone());
                    if let Some(ref raw) = left {
                        if let Some(parsed) = crate::metrics::parse_metrics_key_with_glyphs(
                            raw,
                            |name| self.glyph_index.contains_key(name),
                        ) {
                            out.push((g_name.to_string(), drawing_id.to_string(), "left", parsed));
                        }
                    }
                    let right = normalize_key(
                        layer_fs.and_then(|fs| fs.get(crate::metrics::DRAWING_METRIC_RIGHT_KEY)),
                    )
                    .map(|s| local_to_public(&s))
                    .or_else(|| glyph_right.clone());
                    if let Some(ref raw) = right {
                        if let Some(parsed) = crate::metrics::parse_metrics_key_with_glyphs(
                            raw,
                            |name| self.glyph_index.contains_key(name),
                        ) {
                            out.push((
                                g_name.to_string(),
                                drawing_id.to_string(),
                                "right",
                                parsed,
                            ));
                        }
                    }
                }
            }
        }
        out
    }

    /// The revision of one glyph: another number after every write to it.
    pub fn glyph_revision(&self, name: &str) -> Option<u64> {
        self.glyphs.revision(*self.glyph_index.get(name)?)
    }

    /// Invalidate cached dependency maps (call on structural/component/metrics-key writes).
    #[inline]
    pub fn bump_topology_revision(&mut self) {
        self.topology_revision += 1;
        self.cached_dep_maps = None;
    }

    /// Return a cached `Arc<SharedUnifiedFont>` in O(1) when `revision` is unchanged.
    pub fn to_shared_unified_arc(&mut self) -> Result<Arc<SharedUnifiedFont>, String> {
        if let Some((rev, ref cached)) = self.cached_shared {
            if rev == self.revision {
                return Ok(Arc::clone(cached));
            }
        }
        let unified = Arc::new(self.to_shared_unified()?);
        self.cached_shared = Some((self.revision, Arc::clone(&unified)));
        Ok(unified)
    }

    /// CW-138: Share `DOC_STORE`'s exact lossless `Arc<babelfont::Glyph>` pointers
    /// into `SHARED_ACTIVE_FONT` (0 glyph clones, 100% lossless saves/exports).
    pub fn to_shared_active_font_arc(&mut self) -> Result<Arc<SharedUnifiedFont>, String> {
        self.to_shared_unified_arc()
    }

    /// Detach `self.cached_shared`'s `Arc<babelfont::Glyph>` reference for `g_idx`
    /// so `self.glyphs[g_idx]` has `Arc::strong_count == 1` (enabling in-place
    /// mutation or immediate drop before allocating replacement data).
    /// When `clear_if_shared` is true (`CW-81`), drops `self.cached_shared` if
    /// `Arc::get_mut` returns `None`; when false (`CW-50` / `CW-89`), leaves it
    /// intact so `update_cached_shared_glyph` keeps `cached_shared` warm.
    fn detach_cached_shared_glyph(&mut self, prev_rev: u64, g_idx: usize, clear_if_shared: bool) {
        let old_name = self.glyphs.get(g_idx).and_then(|s| s.name()).map(SmolStr::new);
        let mut clear_cached = false;
        if let Some((crev, cached)) = self.cached_shared.as_mut() {
            if *crev != prev_rev {
                clear_cached = true;
            } else if let Some(name) = old_name.as_deref() {
                if let Some(&s_idx) = cached.glyph_index.get(name) {
                    if let Some(shared_mut) = Arc::get_mut(cached) {
                        shared_mut.glyphs[s_idx] = Arc::new(babelfont::Glyph::new(""));
                    } else if clear_if_shared {
                        clear_cached = true;
                    }
                }
            }
        }
        if clear_cached {
            self.cached_shared = None;
        }
    }

    /// CW-74 / CW-81: Release the old `Arc<babelfont::Glyph>` from both `self.glyphs[i]`
    /// and `self.cached_shared` BEFORE allocating a replacement glyph, returning
    /// `(prev_rev, old_name)` so `finish_glyph_slot_replace` can swap the new `Arc`
    /// back in and preserve `CW-50` O(1) warmth.
    pub fn prepare_glyph_slot_replace(&mut self, i: usize) -> Option<(u64, Option<SmolStr>)> {
        if i >= self.glyphs.len() {
            return None;
        }
        let prev_rev = self.revision;
        let old_name = self.glyphs[i].name().map(SmolStr::new);
        self.detach_cached_shared_glyph(prev_rev, i, true);
        self.glyphs[i] = GlyphSlot::Raw(Arc::new(Value::Null));
        Some((prev_rev, old_name))
    }

    /// CW-84: Restore consistent index/cache/revision state if a glyph replacement
    /// prepared by `prepare_glyph_slot_replace` fails before `finish_glyph_slot_replace`.
    pub fn abort_glyph_slot_replace(&mut self) {
        self.cached_shared = None;
        self.revision += 1;
        self.rebuild_glyph_index();
        self.bump_topology_revision();
    }

    /// CW-87: Complete a glyph slot replacement with pre-extracted `FormatSpecific`.
    pub fn finish_glyph_slot_replace_with_fs(
        &mut self,
        i: usize,
        prev_rev: u64,
        old_name: Option<SmolStr>,
        value: Value,
        glyph_fs: Option<babelfont::FormatSpecific>,
        layer_fs: Vec<Option<babelfont::FormatSpecific>>,
        has_glyph_fs: bool,
        layer_has_fs: Vec<bool>,
    ) -> bool {
        let slot =
            GlyphSlot::from_value_with_fs(value, glyph_fs, layer_fs, has_glyph_fs, layer_has_fs);
        if i >= self.glyphs.len() {
            return false;
        }
        let new_name = slot.name().map(SmolStr::new);
        self.glyphs[i] = slot;
        let renamed = old_name != new_name;
        if renamed {
            self.rebuild_glyph_index();
            self.cached_shared = None;
        }
        self.revision += 1;
        if !renamed {
            self.update_cached_shared_glyph(prev_rev, i);
        }
        self.bump_topology_revision();
        true
    }

    /// CW-196: Shared helper for `strip_glyph_non_compile_format_specific` and
    /// `prepare_glyph_layer_replace_preserving_compile_keys`.
    fn strip_typed_slot_non_compile_fs(slot: &mut GlyphSlot, layer_idx: Option<usize>) {
        if let GlyphSlot::Typed(t) = slot {
            if let Some(g_mut) = Arc::get_mut(&mut t.glyph) {
                match layer_idx {
                    Some(idx) => {
                        strip_non_compile_fs_in_place(&mut g_mut.layers[idx].format_specific);
                    }
                    None => {
                        strip_non_compile_fs_in_place(&mut g_mut.format_specific);
                        for l in &mut g_mut.layers {
                            strip_non_compile_fs_in_place(&mut l.format_specific);
                        }
                    }
                }
            } else {
                t.glyph = Arc::new(clone_glyph_stripping_non_compile_fs(&t.glyph, layer_idx));
            }
        }
    }

    /// CW-158: Strip ONLY non-compile-relevant `format_specific` keys from `glyphs[glyph_idx]`
    /// (preserving all shapes, `id`, `width`, `master`, and compile-relevant keys) so callers
    /// can publish a valid stripped `Arc<Glyph>` into `SHARED_ACTIVE_FONT` to release old
    /// multi-MB `format_specific` before reading replacement data.
    pub fn strip_glyph_non_compile_format_specific(&mut self, glyph_idx: usize) -> bool {
        let has_non_compile = match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => {
                t.glyph.format_specific.iter().any(|(k, _)| {
                    !crate::compile::is_compile_relevant_glyph_or_layer_fs_key(k.as_str())
                }) || t.glyph.layers.iter().any(|l| {
                    l.format_specific.iter().any(|(k, _)| {
                        !crate::compile::is_compile_relevant_glyph_or_layer_fs_key(k.as_str())
                    })
                })
            }
            _ => return false,
        };
        if !has_non_compile {
            return false;
        }
        let prev_rev = self.revision;
        self.detach_cached_shared_glyph(prev_rev, glyph_idx, true);
        Self::strip_typed_slot_non_compile_fs(&mut self.glyphs[glyph_idx], None);
        self.update_cached_shared_glyph(prev_rev, glyph_idx);
        true
    }

    /// CW-158: Prepare a single-layer replacement by stripping ONLY non-compile-relevant
    /// `format_specific` keys from `layers[layer_idx]` (never installing `Layer::default()`),
    /// so publishing to `SHARED_ACTIVE_FONT` before reading `fs_ymap` never exposes a torn layer.
    pub fn prepare_glyph_layer_replace_preserving_compile_keys(
        &mut self,
        glyph_idx: usize,
        drawing_id: &str,
    ) -> Option<(u64, usize, bool)> {
        let (layer_idx, has_non_compile) = match self.glyphs.get(glyph_idx)? {
            GlyphSlot::Typed(t) => {
                let idx = t
                    .glyph
                    .layers
                    .iter()
                    .position(|l| l.id.as_deref() == Some(drawing_id))?;
                let has_nc = t.glyph.layers[idx].format_specific.iter().any(|(k, _)| {
                    !crate::compile::is_compile_relevant_glyph_or_layer_fs_key(k.as_str())
                });
                (idx, has_nc)
            }
            GlyphSlot::Raw(_) => return None,
        };
        let prev_rev = self.revision;
        self.detach_cached_shared_glyph(prev_rev, glyph_idx, true);
        if has_non_compile {
            Self::strip_typed_slot_non_compile_fs(&mut self.glyphs[glyph_idx], Some(layer_idx));
        }
        Some((prev_rev, layer_idx, has_non_compile))
    }

    /// CW-148 / CW-154: Attach Phase-2 `format_specific` maps directly onto `glyphs[glyph_idx]`
    /// after Phase-1 `glyph_val` JSON has been parsed and dropped. Detaches `cached_shared`'s
    /// slot BEFORE `Arc::make_mut` so `strong_count == 1` avoids cloning the glyph when unshared.
    pub fn attach_glyph_format_specific(
        &mut self,
        glyph_idx: usize,
        glyph_fs: Option<babelfont::FormatSpecific>,
        layer_fs: Vec<Option<babelfont::FormatSpecific>>,
    ) {
        if glyph_idx >= self.glyphs.len() {
            return;
        }
        let rev = self.revision;
        self.detach_cached_shared_glyph(rev, glyph_idx, true);
        self.glyphs[glyph_idx].apply_format_specific(glyph_fs, layer_fs);
        self.update_cached_shared_glyph(rev, glyph_idx);
    }

    /// CW-87: Complete a single-layer replacement prepared by `prepare_glyph_layer_replace`.
    pub fn finish_glyph_layer_replace(
        &mut self,
        glyph_idx: usize,
        layer_idx: usize,
        prev_rev: u64,
        mut layer_val: Value,
        mut layer_fs: Option<babelfont::FormatSpecific>,
        has_layer_fs: bool,
    ) -> bool {
        let Some(slot) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        let mut parsed_fast = false;
        if let GlyphSlot::Typed(t) = slot {
            if layer_idx < t.glyph.layers.len() {
                if let Some(lo) = layer_val.as_object() {
                    if lo.contains_key("shapes")
                        && !lo.keys().any(|key| !is_known_babelfont_layer_key(key))
                        && !guides_have_legacy_shape(lo)
                    {
                        // CW-160: Deserialize borrowing `&layer_val` directly (zero `.clone()`).
                        if let Ok(mut layer) =
                            <babelfont::Layer as serde::Deserialize>::deserialize(&layer_val)
                        {
                            if layer.shapes.iter().all(is_non_opaque_shape) {
                                update_layer_json_flags(lo, &mut t.json_flags);
                                if has_layer_fs {
                                    t.json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
                                }
                                if let Some(fs) = layer_fs.take() {
                                    layer.format_specific = fs;
                                }
                                if let Some(off) = lo
                                    .get("offset")
                                    .and_then(Value::as_f64)
                                    .filter(|v| v.is_finite())
                                {
                                    crate::metrics::set_drawing_offset(&mut layer, off);
                                } else {
                                    crate::metrics::set_drawing_offset(&mut layer, 0.0);
                                }
                                if let Some(g_mut) = Arc::get_mut(&mut t.glyph) {
                                    g_mut.layers[layer_idx] = layer;
                                } else {
                                    let mut cloned =
                                        clone_glyph_replacing_layer_with_default(&t.glyph, layer_idx);
                                    cloned.layers[layer_idx] = layer;
                                    t.glyph = Arc::new(cloned);
                                }
                                parsed_fast = true;
                            }
                        }
                    }
                }
            }
        }
        if !parsed_fast {
            if let (Some(lo), Some(fs)) = (layer_val.as_object_mut(), layer_fs) {
                if let Ok(fv) = serde_json::to_value(fs) {
                    lo.insert("format_specific".to_string(), fv);
                }
            }
            let sub = [PathSeg::Key("layers".to_string()), PathSeg::Index(layer_idx)];
            if !set_glyph_slot_path(&mut self.glyphs[glyph_idx], &sub, layer_val) {
                self.abort_glyph_slot_replace();
                return false;
            }
            self.cached_shared = None;
        }
        self.revision += 1;
        if parsed_fast {
            self.update_cached_shared_glyph(prev_rev, glyph_idx);
        }
        self.bump_topology_revision();
        true
    }

    /// CW-88: Compute the drawing fingerprint directly from a typed `babelfont::Layer`
    /// (zero JSON serialization) or fall back to JSON for `GlyphSlot::Raw`.
    pub fn compute_drawing_fingerprint(&self, glyph_name: &str, drawing_id: &str) -> Option<String> {
        let &g_idx = self.glyph_index.get(glyph_name)?;
        match &self.glyphs[g_idx] {
            GlyphSlot::Typed(t) => {
                let layer = t
                    .glyph
                    .layers
                    .iter()
                    .find(|l| l.id.as_deref() == Some(drawing_id))?;
                Some(crate::preflight::compute_drawing_fingerprint_from_layer(
                    layer,
                ))
            }
            GlyphSlot::Raw(v) => {
                let layers = v.get("layers")?.as_array()?;
                let layer = layers.iter().find(|l| {
                    l.get("id").and_then(Value::as_str) == Some(drawing_id)
                })?;
                crate::preflight::compute_drawing_fingerprint_from_json(layer)
            }
        }
    }

    /// CW-50: Update a single glyph slot in `self.cached_shared` in place when
    /// `cached_shared` was built for `prev_rev` and the glyph's name did not change,
    /// keeping `to_shared_unified_arc()` O(1) across single-glyph path mutations.
    fn update_cached_shared_glyph(&mut self, prev_rev: u64, g_idx: usize) {
        let Some((crev, cached)) = self.cached_shared.take() else {
            return;
        };
        if crev != prev_rev {
            return;
        }
        let Some(slot) = self.glyphs.get(g_idx) else {
            return;
        };
        let Some(name) = slot.name() else {
            return;
        };
        let Some(&s_idx) = cached.glyph_index.get(name) else {
            return;
        };
        let Some(arc) = slot.to_babelfont_glyph_arc() else {
            return;
        };
        let mut next = Arc::unwrap_or_clone(cached);
        next.glyphs[s_idx] = arc;
        next.revision = self.revision;
        self.cached_shared = Some((self.revision, Arc::new(next)));
    }

    /// Execute a read-only `counterpunch-core` domain query directly against a
    /// zero-copy `FontLayer` view of this `RustDoc`.
    pub fn with_layer<R>(&mut self, f: impl FnOnce(&FontLayer) -> R) -> Result<R, String> {
        let shared = self.to_shared_unified_arc()?;
        let layer = FontLayer::from_shared(shared);
        Ok(f(&layer))
    }

    /// Execute a mutating `counterpunch-core` domain operation (`recomposition`,
    /// `metrics`, `kerning`, `preflight`, etc.) directly against a zero-copy
    /// `FontLayer` view of this `RustDoc`, committing only the changed
    /// `Arc<babelfont::Glyph>` pointers and dirty header fields back in O(delta).
    ///
    /// Returns `(closure_result, modified_glyph_names)`.
    pub fn with_layer_mut<R>(
        &mut self,
        f: impl FnOnce(&mut FontLayer) -> R,
    ) -> Result<(R, Vec<SmolStr>), String> {
        let shared = self.to_shared_unified_arc()?;
        let mut layer = FontLayer::from_shared(Arc::clone(&shared));
        let result = f(&mut layer);
        if layer.delta.is_empty() {
            return Ok((result, Vec::new()));
        }
        let modified_glyphs = self.apply_font_delta(layer.delta, shared);
        Ok((result, modified_glyphs))
    }

    /// Fallible variant of [`Self::with_layer_mut`]: discards `layer.delta`
    /// (leaving `self` untouched) when `f` returns `Err`.
    pub fn with_layer_mut_result<R, E>(
        &mut self,
        f: impl FnOnce(&mut FontLayer) -> Result<R, E>,
    ) -> Result<Result<(R, Vec<SmolStr>), E>, String> {
        let shared = self.to_shared_unified_arc()?;
        let mut layer = FontLayer::from_shared(Arc::clone(&shared));
        let result = match f(&mut layer) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        if layer.delta.is_empty() {
            return Ok(Ok((result, Vec::new())));
        }
        let modified_glyphs = self.apply_font_delta(layer.delta, shared);
        Ok(Ok((result, modified_glyphs)))
    }

    fn apply_font_delta(
        &mut self,
        delta: FontDelta,
        prev_shared: Arc<SharedUnifiedFont>,
    ) -> Vec<SmolStr> {
        let mut modified: Vec<SmolStr> = Vec::with_capacity(delta.glyphs.len());
        let mut deleted_names: HashSet<SmolStr> = HashSet::new();
        let mut had_insert = false;
        let mut had_topology_change = false;
        let mut updated_arcs: Vec<Arc<babelfont::Glyph>> = Vec::with_capacity(delta.glyphs.len());

        for (name, entry) in delta.glyphs {
            match entry {
                Some(arc_glyph) => {
                    modified.push(name.clone());
                    updated_arcs.push(Arc::clone(&arc_glyph));
                    if let Some(&idx) = self.glyph_index.get(&name) {
                        match &mut self.glyphs[idx] {
                            GlyphSlot::Typed(t) => {
                                if !had_topology_change
                                    && glyph_topology_changed(&t.glyph, &arc_glyph)
                                {
                                    had_topology_change = true;
                                }
                                t.glyph = arc_glyph;
                            }
                            slot => {
                                had_topology_change = true;
                                *slot = GlyphSlot::Typed(TypedGlyph {
                                    glyph: arc_glyph,
                                    id: None,
                                    extras: None,
                                    json_flags: 0,
                                });
                            }
                        }
                    } else {
                        had_insert = true;
                        let idx = self.glyphs.len();
                        self.glyph_index.insert(name, idx);
                        self.glyphs.push(GlyphSlot::Typed(TypedGlyph {
                            glyph: arc_glyph,
                            id: None,
                            extras: None,
                            json_flags: 0,
                        }));
                    }
                }
                None => {
                    modified.push(name.clone());
                    if self.glyph_index.contains_key(&name) {
                        deleted_names.insert(name);
                    }
                }
            }
        }
        // CW-291: Batch all deletions into a single O(N) `retain` + one `rebuild_glyph_index`.
        let had_delete = !deleted_names.is_empty();
        if had_delete {
            self.cached_shared = None;
            self.glyphs
                .retain(|slot| !slot.name().is_some_and(|n| deleted_names.contains(n)));
            self.rebuild_glyph_index();
        }

        let mut header_changed = false;
        let mut meta_changed = false;
        fn insert_meta_opt<T: Serialize>(
            meta: &mut Arc<Map<String, Value>>,
            header_changed: &mut bool,
            meta_changed: &mut bool,
            key: &str,
            opt: Option<T>,
        ) {
            if let Some(val) = opt {
                if let Ok(v) = serde_json::to_value(val) {
                    Arc::make_mut(meta).insert(key.to_string(), v);
                    *header_changed = true;
                    *meta_changed = true;
                }
            }
        }
        insert_meta_opt(&mut self.meta, &mut header_changed, &mut meta_changed, "masters", delta.stations);
        insert_meta_opt(&mut self.meta, &mut header_changed, &mut meta_changed, "axes", delta.axes);
        insert_meta_opt(&mut self.meta, &mut header_changed, &mut meta_changed, "instances", delta.instances);
        insert_meta_opt(&mut self.meta, &mut header_changed, &mut meta_changed, "features", delta.features);
        insert_meta_opt(&mut self.meta, &mut header_changed, &mut meta_changed, "names", delta.names);
        insert_meta_opt(
            &mut self.meta,
            &mut header_changed,
            &mut meta_changed,
            "first_kern_groups",
            delta.first_kern_groups,
        );
        insert_meta_opt(
            &mut self.meta,
            &mut header_changed,
            &mut meta_changed,
            "second_kern_groups",
            delta.second_kern_groups,
        );
        if let Some(next_fs) = delta.format_specific {
            if let Ok(Value::Object(mut next_obj)) = serde_json::to_value(next_fs) {
                // Preserve non-compile keys (such as `com.schriftgestalt.Glyphs.userData`)
                // that `parse_header_font` stripped from `prev_shared.header.format_specific`.
                if let Some(Value::Object(prev_meta_fs)) = self.meta.get("format_specific") {
                    for (k, v) in prev_meta_fs {
                        if !next_obj.contains_key(k)
                            && !prev_shared.header.format_specific.contains_key(k)
                        {
                            next_obj.insert(k.clone(), v.clone());
                        }
                    }
                }
                Arc::make_mut(&mut self.meta)
                    .insert("format_specific".to_string(), Value::Object(next_obj));
                header_changed = true;
                meta_changed = true;
            }
        }
        if let Some(upm) = delta.upm {
            Arc::make_mut(&mut self.meta).insert("upm".to_string(), Value::from(upm));
            header_changed = true;
            meta_changed = true;
        }
        if let Some((maj, min)) = delta.version {
            Arc::make_mut(&mut self.meta)
                .insert("version".to_string(), serde_json::json!([maj, min]));
            header_changed = true;
            meta_changed = true;
        }
        let mut reordered = false;
        if let Some(order) = delta.glyph_order {
            if !order.is_empty() && !self.glyphs.is_empty() {
                let rank: HashMap<&str, usize> = order
                    .iter()
                    .enumerate()
                    .map(|(i, s)| (s.as_str(), i))
                    .collect();
                let fallback = order.len();
                let mut needs_sort = false;
                let mut prev_rank = 0usize;
                for (i, slot) in self.glyphs.iter().enumerate() {
                    let r = slot
                        .name()
                        .and_then(|n| rank.get(n).copied())
                        .unwrap_or(fallback);
                    if i > 0 && r < prev_rank {
                        needs_sort = true;
                        break;
                    }
                    prev_rank = r;
                }
                if needs_sort {
                    self.glyphs.sort_by_key(|slot| {
                        slot.name()
                            .and_then(|n| rank.get(n).copied())
                            .unwrap_or(fallback)
                    });
                    self.rebuild_glyph_index();
                    self.cached_shared = None;
                    reordered = true;
                }
            }
            let order_val = Value::Array(
                order
                    .iter()
                    .map(|s| Value::String(s.to_string()))
                    .collect(),
            );
            if self.meta.contains_key("glyphOrder") {
                Arc::make_mut(&mut self.meta).insert("glyphOrder".to_string(), order_val);
                // CW-291: `glyphOrder` is not part of `cached_header` — bump `meta_revision`
                // without invalidating `cached_header` or bumping `header_revision`.
                meta_changed = true;
            }
        }

        self.revision += 1;
        if meta_changed || had_delete || had_insert || had_topology_change || reordered {
            self.bump_topology_revision();
        }
        if meta_changed {
            self.meta_revision += 1;
            if header_changed {
                self.header_revision += 1;
                self.cached_header = None;
            }
            self.cached_shared = None;
        } else if !had_delete && !reordered {
            // CW-65: Drop `self.cached_shared` before unwrapping `prev_shared` so
            // `strong_count == 1` moves `Vec<Arc<Glyph>>` in place with zero clone.
            self.cached_shared = None;
            let mut next_shared = Arc::unwrap_or_clone(prev_shared);
            for g_arc in updated_arcs {
                if let Some(&idx) = next_shared.glyph_index.get(g_arc.name.as_str()) {
                    next_shared.glyphs[idx] = g_arc;
                } else {
                    let idx = next_shared.glyphs.len();
                    Arc::make_mut(&mut next_shared.glyph_index).insert(g_arc.name.clone(), idx);
                    if !next_shared.glyph_universe.iter().any(|n| n == &g_arc.name) {
                        Arc::make_mut(&mut next_shared.glyph_universe).push(g_arc.name.clone());
                    }
                    next_shared.glyphs.push(g_arc);
                }
            }
            next_shared.revision = self.revision;
            self.cached_shared = Some((self.revision, Arc::new(next_shared)));
        } else {
            self.cached_shared = None;
        }

        modified
    }

    /// Return the cached parsed header `Arc<babelfont::Font>` in O(1) when
    /// `header_revision` has not changed, or re-parse only the header (without
    /// rebuilding the full `glyphs` / `glyph_index` / `glyph_universe` vectors).
    pub fn get_or_parse_cached_header(&mut self) -> Result<Arc<babelfont::Font>, String> {
        if let Some((rev, ref cached)) = self.cached_header {
            if rev == self.header_revision {
                return Ok(Arc::clone(cached));
            }
            // CW-139: Drop old cached header & shared view BEFORE parsing replacement
            // so old + new header fonts never overlap in WASM linear memory.
            self.cached_header = None;
            self.cached_shared = None;
        } else {
            self.cached_shared = None;
        }
        let h = Arc::new(self.parse_header_font()?);
        self.cached_header = Some((self.header_revision, Arc::clone(&h)));
        Ok(h)
    }

    /// Build or update a `SharedUnifiedFont` view sharing this doc's exact
    /// `Arc<babelfont::Glyph>` pointers. Reuses `cached_header` in O(1) when
    /// `header_revision` has not changed since the last publish.
    pub fn to_shared_unified(&mut self) -> Result<SharedUnifiedFont, String> {
        let header = self.get_or_parse_cached_header()?;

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
            glyph_index: Arc::new(glyph_index),
            glyph_universe: Arc::new(glyph_universe),
            revision: self.revision,
            header_revision: self.header_revision,
            meta_revision: self.meta_revision,
            publish_seq: 0,
        })
    }

    /// CW-27 / CW-160: Deserialize `babelfont::Font` header directly from `&*self.meta`
    /// via a borrowed `serde::Deserializer` (`BorrowedHeaderDeserializer`), skipping huge
    /// non-Babelfont keys (`glyphCatalog`, `glyphOrder`) with ZERO `Vec<u8>` serialization
    /// and ZERO `(*self.meta).clone()`.
    fn parse_header_font(&self) -> Result<babelfont::Font, String> {
        use serde::de::{
            self, Deserialize, DeserializeSeed, Deserializer, EnumAccess, IntoDeserializer,
            MapAccess, SeqAccess, VariantAccess, Visitor,
        };

        #[derive(Clone, Copy)]
        struct NormalizedValDe<'de>(&'de Value);

        fn int_float_as_i64(n: &serde_json::Number) -> Option<i64> {
            let f = n.as_f64()?;
            if f.is_finite()
                && f.fract() == 0.0
                && f >= (i64::MIN as f64)
                && f <= (i64::MAX as f64)
                && n.as_i64().is_none()
                && n.as_u64().is_none()
            {
                Some(f as i64)
            } else {
                None
            }
        }

        // CT-41: The browser stores plain numbers where Babelfont has integers,
        // and one fraction would refuse the whole header. Rounds halves up and
        // clamps, like `round_integers`.
        macro_rules! round_to_integer {
            ($($method:ident $visit:ident $int:ty),*) => {$(
                fn $method<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
                    match self.0.as_f64() {
                        Some(f) => visitor.$visit((f + 0.5).floor() as $int),
                        None => self.deserialize_any(visitor),
                    }
                }
            )*};
        }

        struct NormalizedSeqDe<'de>(std::slice::Iter<'de, Value>);
        impl<'de> SeqAccess<'de> for NormalizedSeqDe<'de> {
            type Error = serde_json::Error;
            fn next_element_seed<T: DeserializeSeed<'de>>(
                &mut self,
                seed: T,
            ) -> Result<Option<T::Value>, Self::Error> {
                match self.0.next() {
                    Some(v) => seed.deserialize(NormalizedValDe(v)).map(Some),
                    None => Ok(None),
                }
            }
            fn size_hint(&self) -> Option<usize> {
                Some(self.0.len())
            }
        }

        struct NormalizedMapDe<'de> {
            iter: serde_json::map::Iter<'de>,
            val: Option<&'de Value>,
        }
        impl<'de> MapAccess<'de> for NormalizedMapDe<'de> {
            type Error = serde_json::Error;
            fn next_key_seed<K: DeserializeSeed<'de>>(
                &mut self,
                seed: K,
            ) -> Result<Option<K::Value>, Self::Error> {
                match self.iter.next() {
                    Some((k, v)) => {
                        self.val = Some(v);
                        seed.deserialize(k.as_str().into_deserializer()).map(Some)
                    }
                    None => Ok(None),
                }
            }
            fn next_value_seed<V: DeserializeSeed<'de>>(
                &mut self,
                seed: V,
            ) -> Result<V::Value, Self::Error> {
                let v = self.val.take().expect("value without key");
                seed.deserialize(NormalizedValDe(v))
            }
            fn size_hint(&self) -> Option<usize> {
                Some(self.iter.len())
            }
        }

        struct NormalizedEnumDe<'de> {
            variant: &'de str,
            value: Option<&'de Value>,
        }
        impl<'de> EnumAccess<'de> for NormalizedEnumDe<'de> {
            type Error = serde_json::Error;
            type Variant = NormalizedVariantDe<'de>;
            fn variant_seed<V: DeserializeSeed<'de>>(
                self,
                seed: V,
            ) -> Result<(V::Value, Self::Variant), Self::Error> {
                let v = seed.deserialize(self.variant.into_deserializer())?;
                Ok((v, NormalizedVariantDe(self.value)))
            }
        }
        struct NormalizedVariantDe<'de>(Option<&'de Value>);
        impl<'de> VariantAccess<'de> for NormalizedVariantDe<'de> {
            type Error = serde_json::Error;
            fn unit_variant(self) -> Result<(), Self::Error> {
                match self.0 {
                    None => Ok(()),
                    Some(v) => Deserialize::deserialize(NormalizedValDe(v)),
                }
            }
            fn newtype_variant_seed<T: DeserializeSeed<'de>>(
                self,
                seed: T,
            ) -> Result<T::Value, Self::Error> {
                match self.0 {
                    Some(v) => seed.deserialize(NormalizedValDe(v)),
                    None => Err(de::Error::invalid_type(de::Unexpected::UnitVariant, &"newtype variant")),
                }
            }
            fn tuple_variant<V: Visitor<'de>>(
                self,
                _len: usize,
                visitor: V,
            ) -> Result<V::Value, Self::Error> {
                match self.0 {
                    Some(Value::Array(arr)) => visitor.visit_seq(NormalizedSeqDe(arr.iter())),
                    Some(v) => v.deserialize_any(visitor),
                    None => Err(de::Error::invalid_type(de::Unexpected::UnitVariant, &"tuple variant")),
                }
            }
            fn struct_variant<V: Visitor<'de>>(
                self,
                _fields: &'static [&'static str],
                visitor: V,
            ) -> Result<V::Value, Self::Error> {
                match self.0 {
                    Some(Value::Object(obj)) => visitor.visit_map(NormalizedMapDe {
                        iter: obj.iter(),
                        val: None,
                    }),
                    Some(v) => v.deserialize_any(visitor),
                    None => Err(de::Error::invalid_type(de::Unexpected::UnitVariant, &"struct variant")),
                }
            }
        }

        impl<'de> Deserializer<'de> for NormalizedValDe<'de> {
            type Error = serde_json::Error;

            fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
                match self.0 {
                    Value::Null => visitor.visit_unit(),
                    Value::Bool(b) => visitor.visit_bool(*b),
                    Value::Number(n) => {
                        if let Some(i) = int_float_as_i64(n) {
                            visitor.visit_i64(i)
                        } else {
                            self.0.deserialize_any(visitor)
                        }
                    }
                    Value::String(s) => visitor.visit_borrowed_str(s.as_str()),
                    Value::Array(arr) => visitor.visit_seq(NormalizedSeqDe(arr.iter())),
                    Value::Object(obj) => visitor.visit_map(NormalizedMapDe {
                        iter: obj.iter(),
                        val: None,
                    }),
                }
            }

            fn deserialize_option<V: Visitor<'de>>(
                self,
                visitor: V,
            ) -> Result<V::Value, Self::Error> {
                match self.0 {
                    Value::Null => visitor.visit_none(),
                    _ => visitor.visit_some(self),
                }
            }

            fn deserialize_newtype_struct<V: Visitor<'de>>(
                self,
                _name: &'static str,
                visitor: V,
            ) -> Result<V::Value, Self::Error> {
                visitor.visit_newtype_struct(self)
            }

            fn deserialize_enum<V: Visitor<'de>>(
                self,
                _name: &'static str,
                _variants: &'static [&'static str],
                visitor: V,
            ) -> Result<V::Value, Self::Error> {
                match self.0 {
                    Value::String(s) => visitor.visit_enum(NormalizedEnumDe {
                        variant: s.as_str(),
                        value: None,
                    }),
                    Value::Object(obj) => {
                        let mut iter = obj.iter();
                        let Some((k, v)) = iter.next() else {
                            return Err(de::Error::invalid_value(
                                de::Unexpected::Map,
                                &"map with a single key",
                            ));
                        };
                        if iter.next().is_some() {
                            return Err(de::Error::invalid_value(
                                de::Unexpected::Map,
                                &"map with a single key",
                            ));
                        }
                        visitor.visit_enum(NormalizedEnumDe {
                            variant: k.as_str(),
                            value: Some(v),
                        })
                    }
                    other => other.deserialize_any(visitor),
                }
            }

            round_to_integer! {
                deserialize_i8 visit_i8 i8, deserialize_i16 visit_i16 i16,
                deserialize_i32 visit_i32 i32, deserialize_u8 visit_u8 u8,
                deserialize_u16 visit_u16 u16, deserialize_u32 visit_u32 u32
            }
            serde::forward_to_deserialize_any! {
                bool i64 i128 u64 u128 f32 f64 char str string
                bytes byte_buf unit unit_struct seq tuple tuple_struct map struct
                identifier ignored_any
            }
        }

        struct FilteredFontFsMapAccess<'de> {
            iter: serde_json::map::Iter<'de>,
            pending_val: Option<&'de Value>,
            hoisted_inktraps: Option<&'de Value>,
        }
        impl<'de> MapAccess<'de> for FilteredFontFsMapAccess<'de> {
            type Error = serde_json::Error;
            fn next_key_seed<K: DeserializeSeed<'de>>(
                &mut self,
                seed: K,
            ) -> Result<Option<K::Value>, Self::Error> {
                for (k, v) in self.iter.by_ref() {
                    if crate::compile::is_non_compile_font_format_specific_key(k.as_str()) {
                        continue;
                    }
                    self.pending_val = Some(v);
                    return seed.deserialize(k.as_str().into_deserializer()).map(Some);
                }
                if let Some(v) = self.hoisted_inktraps.take() {
                    self.pending_val = Some(v);
                    return seed
                        .deserialize(
                            crate::inktrap::INKTRAP_FORMAT_SPECIFIC_KEY.into_deserializer(),
                        )
                        .map(Some);
                }
                Ok(None)
            }
            fn next_value_seed<V: DeserializeSeed<'de>>(
                &mut self,
                seed: V,
            ) -> Result<V::Value, Self::Error> {
                let v = self.pending_val.take().expect("value without key");
                seed.deserialize(NormalizedValDe(v))
            }
        }
        struct FilteredFontFsDe<'de>(&'de Map<String, Value>);
        impl<'de> Deserializer<'de> for FilteredFontFsDe<'de> {
            type Error = serde_json::Error;
            fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
                // CW-272: Hoist `com.counterpunch.inktraps` from `com.schriftgestalt.Glyphs.userData`
                // when not already at top level so reopened `.glyphs` files keep inktraps while
                // still stripping the rest of `Glyphs.userData`.
                let hoisted_inktraps = if !self
                    .0
                    .contains_key(crate::inktrap::INKTRAP_FORMAT_SPECIFIC_KEY)
                {
                    self.0
                        .get("com.schriftgestalt.Glyphs.userData")
                        .and_then(Value::as_object)
                        .and_then(|ud| ud.get(crate::inktrap::INKTRAP_FORMAT_SPECIFIC_KEY))
                } else {
                    None
                };
                visitor.visit_map(FilteredFontFsMapAccess {
                    iter: self.0.iter(),
                    pending_val: None,
                    hoisted_inktraps,
                })
            }
            fn deserialize_newtype_struct<V: Visitor<'de>>(
                self,
                _name: &'static str,
                visitor: V,
            ) -> Result<V::Value, Self::Error> {
                visitor.visit_newtype_struct(self)
            }
            serde::forward_to_deserialize_any! {
                bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
                bytes byte_buf option unit unit_struct seq tuple
                tuple_struct map struct enum identifier ignored_any
            }
        }

        struct BorrowedHeaderMapAccess<'de> {
            meta_iter: serde_json::map::Iter<'de>,
            overrides: &'de [(&'static str, Value)],
            override_idx: usize,
            pending_val: Option<(&'de str, &'de Value)>,
        }
        impl<'de> MapAccess<'de> for BorrowedHeaderMapAccess<'de> {
            type Error = serde_json::Error;
            fn next_key_seed<K: DeserializeSeed<'de>>(
                &mut self,
                seed: K,
            ) -> Result<Option<K::Value>, Self::Error> {
                for (k, v) in self.meta_iter.by_ref() {
                    if k == "glyphCatalog"
                        || k == "glyphOrder"
                        || k == "glyphs"
                        || self.overrides.iter().any(|(ok, _)| *ok == k.as_str())
                    {
                        continue;
                    }
                    self.pending_val = Some((k.as_str(), v));
                    return seed.deserialize(k.as_str().into_deserializer()).map(Some);
                }
                if let Some((k, v)) = self.overrides.get(self.override_idx) {
                    self.override_idx += 1;
                    self.pending_val = Some((*k, v));
                    return seed.deserialize((*k).into_deserializer()).map(Some);
                }
                Ok(None)
            }
            fn next_value_seed<V: DeserializeSeed<'de>>(
                &mut self,
                seed: V,
            ) -> Result<V::Value, Self::Error> {
                let (k, v) = self.pending_val.take().expect("value without key");
                if k == "format_specific" {
                    if let Value::Object(fs_map) = v {
                        return seed.deserialize(FilteredFontFsDe(fs_map));
                    }
                }
                seed.deserialize(NormalizedValDe(v))
            }
        }

        struct BorrowedHeaderDeserializer<'de> {
            meta: &'de Map<String, Value>,
            overrides: &'de [(&'static str, Value)],
        }
        impl<'de> Deserializer<'de> for BorrowedHeaderDeserializer<'de> {
            type Error = serde_json::Error;
            fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
                visitor.visit_map(BorrowedHeaderMapAccess {
                    meta_iter: self.meta.iter(),
                    overrides: self.overrides,
                    override_idx: 0,
                    pending_val: None,
                })
            }
            serde::forward_to_deserialize_any! {
                bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
                bytes byte_buf option unit unit_struct newtype_struct seq tuple
                tuple_struct map struct enum identifier ignored_any
            }
        }

        let meta = &*self.meta;
        let mut overrides: Vec<(&'static str, Value)> = Vec::with_capacity(10);
        overrides.push(("glyphs", Value::Array(Vec::new())));

        if !meta.contains_key("upm") {
            overrides.push(("upm", serde_json::json!(1000)));
        }
        if !meta.contains_key("version") {
            overrides.push(("version", serde_json::json!([1, 0])));
        }
        match meta.get("date").and_then(Value::as_str) {
            None | Some("") => {
                overrides.push((
                    "date",
                    Value::String("2020-01-01 00:00:00 +00:00".to_string()),
                ));
            }
            Some(s) if s.len() == 10 && s.as_bytes()[4] == b'-' && s.as_bytes()[7] == b'-' => {
                overrides.push(("date", Value::String(format!("{s} 00:00:00 +00:00"))));
            }
            Some(_) => {}
        }
        if matches!(meta.get("custom_ot_values"), Some(Value::Array(_))) {
            overrides.push(("custom_ot_values", Value::Object(Map::new())));
        }
        let mut parsed_variation_sequences: Option<
            std::collections::BTreeMap<(u32, u32), SmolStr>,
        > = None;
        if let Some(vs_val) = meta.get("variation_sequences") {
            match vs_val {
                Value::Array(_) => {
                    overrides.push(("variation_sequences", Value::Object(Map::new())));
                }
                Value::Object(map) if !map.is_empty() => {
                    // CW-241: `babelfont::Font`'s `variation_sequences_de`
                    // deserializes `BTreeMap<u32, BTreeMap<u32, SmolStr>>`,
                    // which fails under `serde_json::Value`'s `MapDeserializer`
                    // (expects u32, receives JSON string key). Parse here and
                    // override with `{}` during `Font::deserialize`.
                    parsed_variation_sequences =
                        Some(parse_variation_sequences_from_json_value(vs_val)?);
                    overrides.push(("variation_sequences", Value::Object(Map::new())));
                }
                _ => {}
            }
        }
        if !meta.contains_key("names") {
            overrides.push(("names", Value::Object(Map::new())));
        }
        if !meta.contains_key("features") {
            if let Ok(v) = serde_json::to_value(babelfont::Features::default()) {
                overrides.push(("features", v));
            }
        } else if let Some(features) = meta.get("features") {
            let entry_needs_norm = |v: &Value| {
                !matches!(
                    v.as_object().and_then(|o| o.get("code")),
                    Some(Value::String(_))
                )
            };
            let needs_feat_norm = features.as_object().is_some_and(|fo| {
                !fo.contains_key("classes")
                    || !fo.contains_key("prefixes")
                    || !fo.contains_key("features")
                    || fo
                        .get("classes")
                        .and_then(Value::as_object)
                        .is_some_and(|m| m.values().any(entry_needs_norm))
                    || fo
                        .get("prefixes")
                        .and_then(Value::as_object)
                        .is_some_and(|m| m.values().any(entry_needs_norm))
                    || fo
                        .get("features")
                        .and_then(Value::as_array)
                        .is_some_and(|arr| {
                            arr.iter().any(|entry| {
                                entry
                                    .as_array()
                                    .and_then(|pair| pair.get(1))
                                    .is_some_and(entry_needs_norm)
                            })
                        })
            });
            if needs_feat_norm {
                let mut f = features.clone();
                if let Some(fo) = f.as_object_mut() {
                    fo.entry("classes")
                        .or_insert_with(|| Value::Object(Map::new()));
                    fo.entry("prefixes")
                        .or_insert_with(|| Value::Object(Map::new()));
                    fo.entry("features")
                        .or_insert_with(|| Value::Array(Vec::new()));
                }
                normalize_babelfont_feature_code(&mut f);
                overrides.push(("features", f));
            }
        }
        if let Some(Value::Array(axes)) = meta.get("axes") {
            let needs_axes_norm = axes.iter().any(|a| {
                a.as_object().is_some_and(|ao| {
                    !ao.contains_key("name") || matches!(ao.get("name"), Some(Value::String(_)))
                })
            });
            if needs_axes_norm {
                let mut cloned_axes = axes.clone();
                for a in cloned_axes.iter_mut() {
                    if let Some(ao) = a.as_object_mut() {
                        if !ao.contains_key("name") {
                            let fallback = ao
                                .get("tag")
                                .and_then(Value::as_str)
                                .unwrap_or("Axis")
                                .to_string();
                            let mut i18n = Map::new();
                            i18n.insert("dflt".to_string(), Value::String(fallback));
                            ao.insert("name".to_string(), Value::Object(i18n));
                        } else if let Some(Value::String(s)) = ao.get("name").cloned() {
                            let mut i18n = Map::new();
                            i18n.insert("dflt".to_string(), Value::String(s));
                            ao.insert("name".to_string(), Value::Object(i18n));
                        }
                    }
                }
                overrides.push(("axes", Value::Array(cloned_axes)));
            }
        }
        if !meta.contains_key("masters") {
            overrides.push(("masters", Value::Array(Vec::new())));
        } else if let Some(Value::Array(masters)) = meta.get("masters") {
            let needs_masters_norm = masters.iter().any(|m| {
                m.as_object().is_some_and(|mo| {
                    matches!(mo.get("name"), Some(Value::String(_)))
                        || !mo.contains_key("metrics")
                        || !mo.contains_key("location")
                        || !mo.contains_key("kerning")
                        || !mo.contains_key("guides")
                })
            });
            if needs_masters_norm {
                let mut cloned_masters = masters.clone();
                for m in cloned_masters.iter_mut() {
                    if let Some(mo) = m.as_object_mut() {
                        if let Some(Value::String(s)) = mo.get("name").cloned() {
                            let mut i18n = Map::new();
                            i18n.insert("dflt".to_string(), Value::String(s));
                            mo.insert("name".to_string(), Value::Object(i18n));
                        }
                        if !mo.contains_key("metrics") {
                            mo.insert("metrics".to_string(), Value::Object(Map::new()));
                        }
                        if !mo.contains_key("location") {
                            mo.insert("location".to_string(), Value::Object(Map::new()));
                        }
                        if !mo.contains_key("kerning") {
                            mo.insert("kerning".to_string(), Value::Object(Map::new()));
                        }
                        if !mo.contains_key("guides") {
                            mo.insert("guides".to_string(), Value::Array(Vec::new()));
                        }
                    }
                }
                overrides.push(("masters", Value::Array(cloned_masters)));
            }
        }

        let view = BorrowedHeaderDeserializer {
            meta,
            overrides: &overrides,
        };
        let mut font = babelfont::Font::deserialize(view)
            .map_err(|e| format!("Failed to parse babelfont header: {e}"))?;
        if let Some(vs) = parsed_variation_sequences {
            font.variation_sequences = vs;
        }
        Ok(font)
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
        self.upsert_glyph_slot(GlyphSlot::from_value(value));
    }

    /// O(1) insert or in-place replace of an already-constructed `GlyphSlot` by `name`.
    pub fn upsert_glyph_slot(&mut self, slot: GlyphSlot) {
        if let Some(name) = slot.name().map(SmolStr::new) {
            let prev_rev = self.revision;
            self.bump_topology_revision();
            let g_arc = slot.to_babelfont_glyph_arc();
            if let Some(&idx) = self.glyph_index.get(name.as_str()) {
                self.glyphs[idx] = slot;
                self.revision += 1;
                self.update_cached_shared_glyph(prev_rev, idx);
                return;
            }
            let idx = self.glyphs.len();
            self.glyph_index.insert(name.clone(), idx);
            self.glyphs.push(slot);
            self.revision += 1;
            if let (Some(arc), Some((crev, cached))) = (g_arc, self.cached_shared.take()) {
                if crev == prev_rev {
                    let mut next = (*cached).clone();
                    let s_idx = next.glyphs.len();
                    Arc::make_mut(&mut next.glyph_index).insert(name.clone(), s_idx);
                    if !next.glyph_universe.iter().any(|n| n == &name) {
                        Arc::make_mut(&mut next.glyph_universe).push(name);
                    }
                    next.glyphs.push(arc);
                    next.revision = self.revision;
                    self.cached_shared = Some((self.revision, Arc::new(next)));
                }
            }
        }
    }

    /// CT-20: Clear `cached_shared` before batch glyph mutations or in-place
    /// `Arc::make_mut` rewrites so `upsert_glyph` stays O(1) per glyph and CoW
    /// mutations never clone against a stale `cached_shared` reference.
    pub fn clear_cached_shared(&mut self) {
        self.cached_shared = None;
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
        self.cached_shared = None;
    }

    /// Build a `station_id -> station_name` map from `self.meta["masters"]`
    /// matching `_canonicalizeFullStateRawFontJson`.
    pub fn station_name_by_id(&self) -> HashMap<String, String> {
        let mut out = HashMap::new();
        let Some(stations) = self.meta.get("masters").and_then(Value::as_array) else {
            return out;
        };
        for station in stations {
            let Some(obj) = station.as_object() else {
                continue;
            };
            let Some(station_id) = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let station_name = match obj.get("name") {
                Some(Value::String(s)) => s.as_str(),
                Some(Value::Object(m)) => m.get("dflt").and_then(Value::as_str).unwrap_or(""),
                _ => "",
            };
            if !station_name.is_empty() {
                out.insert(station_id.to_string(), station_name.to_string());
            }
        }
        out
    }

    /// CT-18a: Canonicalize all drawings in `self.glyphs` in-place, returning
    /// `true` if any drawing was modified.
    pub fn canonicalize_drawings(&mut self) -> bool {
        let station_names = self.station_name_by_id();
        // CT-20: Drop `cached_shared` before mutating `GlyphSlot::Typed` so
        // `Arc::make_mut(&mut t.glyph)` mutates in place instead of cloning
        // every glyph against a stale `cached_shared` ref, and never retains a
        // stale `cached_shared`.
        self.cached_shared = None;
        let mut modified = false;
        for slot in &mut self.glyphs {
            if slot.canonicalize_drawings(&station_names) {
                modified = true;
            }
        }
        if modified {
            self.revision += 1;
        }
        modified
    }

    pub fn to_value(&self) -> Value {
        let mut out = (*self.meta).clone();
        let glyphs: Vec<Value> = self.glyphs.iter().map(GlyphSlot::to_value).collect();
        out.insert("glyphs".to_string(), Value::Array(glyphs));
        Value::Object(out)
    }

    pub fn to_json_string(&self) -> Result<String, String> {
        self.to_json_string_with_glyph_overrides(&HashMap::new())
    }

    /// CW-262: Stream `self.glyphs` directly via `to_json_string_presized`, substituting
    /// pre-merged JSON values only for glyph indices present in `glyph_overrides`
    /// (zero full-array DOM parse/re-serialize).
    pub fn glyphs_to_json_string_with_overrides(
        &self,
        glyph_overrides: &HashMap<usize, Value>,
    ) -> Result<String, String> {
        struct GlyphSlotSlice<'a> {
            glyphs: &'a [GlyphSlot],
            overrides: &'a HashMap<usize, Value>,
        }
        impl<'a> Serialize for GlyphSlotSlice<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeSeq;
                let mut seq = serializer.serialize_seq(Some(self.glyphs.len()))?;
                for (i, g) in self.glyphs.iter().enumerate() {
                    if let Some(ov) = self.overrides.get(&i) {
                        seq.serialize_element(ov)?;
                    } else {
                        seq.serialize_element(g)?;
                    }
                }
                seq.end()
            }
        }
        crate::ydoc::to_json_string_presized(&GlyphSlotSlice {
            glyphs: &self.glyphs,
            overrides: glyph_overrides,
        })
        .map_err(|e| e.to_string())
    }

    /// CW-248: Stream `RustDoc` directly via `to_json_string_presized`, substituting
    /// pre-merged JSON values only for glyph indices present in `glyph_overrides`
    /// (zero full-font DOM parse/re-serialize).
    pub fn to_json_string_with_glyph_overrides(
        &self,
        glyph_overrides: &HashMap<usize, Value>,
    ) -> Result<String, String> {
        struct GlyphSlotSlice<'a> {
            glyphs: &'a [GlyphSlot],
            overrides: &'a HashMap<usize, Value>,
        }
        impl<'a> Serialize for GlyphSlotSlice<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeSeq;
                let mut seq = serializer.serialize_seq(Some(self.glyphs.len()))?;
                for (i, g) in self.glyphs.iter().enumerate() {
                    if let Some(ov) = self.overrides.get(&i) {
                        seq.serialize_element(ov)?;
                    } else {
                        seq.serialize_element(g)?;
                    }
                }
                seq.end()
            }
        }
        struct RustDocRef<'a> {
            doc: &'a RustDoc,
            overrides: &'a HashMap<usize, Value>,
        }
        impl<'a> Serialize for RustDocRef<'a> {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeMap;
                let mut map = serializer.serialize_map(Some(self.doc.meta.len() + 1))?;
                for (k, v) in self.doc.meta.iter() {
                    map.serialize_entry(k, v)?;
                }
                map.serialize_entry(
                    "glyphs",
                    &GlyphSlotSlice {
                        glyphs: &self.doc.glyphs,
                        overrides: self.overrides,
                    },
                )?;
                map.end()
            }
        }
        crate::ydoc::to_json_string_presized(&RustDocRef {
            doc: self,
            overrides: glyph_overrides,
        })
        .map_err(|e| e.to_string())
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
                        let mut readable = (**v).clone();
                        round_glyph_integers(&mut readable);
                        if let Ok(mut g) = serde_json::from_value::<babelfont::Glyph>(readable) {
                            if let Some(arr) = v.get("layers").and_then(Value::as_array) {
                                for (layer, lv) in g.layers.iter_mut().zip(arr.iter()) {
                                    if let Some(off) = lv
                                        .get("offset")
                                        .and_then(Value::as_f64)
                                        .filter(|n| n.is_finite() && *n != 0.0)
                                    {
                                        crate::metrics::set_drawing_offset(layer, off);
                                    }
                                }
                            }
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

    pub fn resolve_glyph_index(&self, seg: &PathSeg) -> Option<usize> {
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

    /// CW-100 / CW-104: Reorder/filter `self.glyphs` in place by moving kept `GlyphSlot`s
    /// by value and dropping removed slots without JSON serialization.
    /// Returns:
    /// - `0`: invalid (`keep_indices` contains an out-of-bounds or duplicate index; no mutation)
    /// - `1`: unchanged (`keep_indices == [0..len)`; O(N) no-op)
    /// - `2`: mutated
    pub fn reorder_glyphs(&mut self, keep_indices: &[usize]) -> u8 {
        let len = self.glyphs.len();
        let mut seen = vec![false; len];
        for &idx in keep_indices {
            if idx >= len || seen[idx] {
                return 0;
            }
            seen[idx] = true;
        }
        if keep_indices.len() == len
            && keep_indices
                .iter()
                .enumerate()
                .all(|(i, &idx)| i == idx)
        {
            return 1;
        }
        self.cached_shared = None;
        let mut slots: Vec<Option<GlyphSlot>> = std::mem::take(&mut self.glyphs)
            .into_iter()
            .map(Some)
            .collect();
        let mut next = GlyphSlots::with_capacity(keep_indices.len());
        for &idx in keep_indices {
            if let Some(slot) = slots[idx].take() {
                next.push(slot);
            }
        }
        drop(slots);
        self.glyphs = next;
        self.rebuild_glyph_index();
        self.revision += 1;
        self.bump_topology_revision();
        2
    }

    /// CW-106: Clear `layer.format_specific` on every layer of `glyph_idx` in place
    /// (detaching `cached_shared` if needed so `Arc::make_mut` mutates in place,
    /// without bumping `topology_revision`).
    /// CW-229 / CW-235: Materialize non-compile `format_specific` keys from `YRS_DOC_ARENA`
    /// into `self.glyphs[glyph_idx]` right before a local key-level mutation/delete,
    /// without bumping `revision` or `topology_revision` (preserving existing keys in `DOC_STORE`).
    pub fn merge_non_compile_format_specific(
        &mut self,
        glyph_idx: usize,
        layer_idx: Option<usize>,
        entries: serde_json::Map<String, Value>,
    ) {
        if entries.is_empty() || glyph_idx >= self.glyphs.len() {
            return;
        }
        let prev_rev = self.revision;
        self.detach_cached_shared_glyph(prev_rev, glyph_idx, false);
        match &mut self.glyphs[glyph_idx] {
            GlyphSlot::Typed(t) => {
                let g_mut = Arc::make_mut(&mut t.glyph);
                match layer_idx {
                    None => {
                        for (k, v) in entries {
                            if !g_mut.format_specific.contains_key(k.as_str()) {
                                g_mut.format_specific.insert(k, v);
                            }
                        }
                    }
                    Some(li) => {
                        if let Some(layer) = g_mut.layers.get_mut(li) {
                            for (k, v) in entries {
                                if !layer.format_specific.contains_key(k.as_str()) {
                                    layer.format_specific.insert(k, v);
                                }
                            }
                        }
                    }
                }
            }
            GlyphSlot::Raw(raw_arc) => {
                let raw_val = Arc::make_mut(raw_arc);
                let target_obj = match layer_idx {
                    None => raw_val.as_object_mut(),
                    Some(li) => raw_val
                        .get_mut("layers")
                        .and_then(Value::as_array_mut)
                        .and_then(|arr| arr.get_mut(li))
                        .and_then(Value::as_object_mut),
                };
                if let Some(obj) = target_obj {
                    let fs_val = obj
                        .entry("format_specific".to_string())
                        .or_insert_with(|| Value::Object(serde_json::Map::new()));
                    if let Some(fs_map) = fs_val.as_object_mut() {
                        for (k, v) in entries {
                            fs_map.entry(k).or_insert(v);
                        }
                    }
                }
            }
        }
        self.update_cached_shared_glyph(prev_rev, glyph_idx);
    }

    pub fn clear_glyph_format_specific(&mut self, glyph_idx: usize) -> bool {
        if glyph_idx >= self.glyphs.len() {
            return false;
        }
        let prev_rev = self.revision;
        self.detach_cached_shared_glyph(prev_rev, glyph_idx, false);
        match &mut self.glyphs[glyph_idx] {
            GlyphSlot::Typed(t) => {
                let any_non_empty = t
                    .glyph
                    .layers
                    .iter()
                    .any(|l| !babelfont::FormatSpecific::is_empty(&l.format_specific));
                if any_non_empty {
                    // CW-149: When `Arc::strong_count > 1` (e.g. `SHARED_ACTIVE_FONT` still
                    // holds the old Arc), clone without `layer.format_specific` instead of
                    // calling `Arc::make_mut` which would deep-clone all 600+ keys only to drop them!
                    if let Some(g_mut) = Arc::get_mut(&mut t.glyph) {
                        for layer in &mut g_mut.layers {
                            layer.format_specific = babelfont::FormatSpecific::default();
                        }
                    } else {
                        t.glyph = Arc::new(clone_glyph_without_layer_format_specific(&t.glyph));
                    }
                }
                t.json_flags &= !FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
            }
            GlyphSlot::Raw(arc_v) => {
                if let Some(layers) = Arc::make_mut(arc_v)
                    .as_object_mut()
                    .and_then(|o| o.get_mut("layers"))
                    .and_then(Value::as_array_mut)
                {
                    for layer in layers {
                        if let Some(lo) = layer.as_object_mut() {
                            lo.remove("format_specific");
                        }
                    }
                }
            }
        }
        self.revision += 1;
        self.update_cached_shared_glyph(prev_rev, glyph_idx);
        true
    }

    /// CW-100: Check whether `path` exists without serializing typed `format_specific`
    /// maps to `serde_json::Value`.
    pub fn has_path_fast(&self, path: &[PathSeg]) -> bool {
        if path.is_empty() {
            return true;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    return true;
                }
                let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                    return false;
                };
                if let GlyphSlot::Typed(t) = &self.glyphs[g_idx] {
                    match &path[2..] {
                        [] => return true,
                        [PathSeg::Key(f)] if f == "format_specific" => {
                            return !babelfont::FormatSpecific::is_empty(&t.glyph.format_specific)
                                || (t.json_flags & FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC) != 0;
                        }
                        [PathSeg::Key(f), PathSeg::Key(fk)] if f == "format_specific" => {
                            return t.glyph.format_specific.contains_key(fk.as_str());
                        }
                        [PathSeg::Key(l), PathSeg::Index(li), PathSeg::Key(f)]
                            if l == "layers" && f == "format_specific" =>
                        {
                            return t.glyph.layers.get(*li).is_some_and(|ly| {
                                !babelfont::FormatSpecific::is_empty(&ly.format_specific)
                                    || (t.json_flags & FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC) != 0
                            });
                        }
                        [PathSeg::Key(l), PathSeg::Index(li), PathSeg::Key(f), PathSeg::Key(fk)]
                            if l == "layers" && f == "format_specific" =>
                        {
                            return t
                                .glyph
                                .layers
                                .get(*li)
                                .is_some_and(|ly| ly.format_specific.contains_key(fk.as_str()));
                        }
                        _ => {}
                    }
                }
            }
        }
        self.get_path(path).is_some()
    }

    /// CW-100: List object keys at `path` without serializing typed `format_specific`
    /// maps to `serde_json::Value`.
    pub fn object_keys_fast(&self, path: &[PathSeg]) -> Option<Vec<String>> {
        if path.is_empty() {
            let mut keys: Vec<String> = self.meta.keys().cloned().collect();
            keys.push("glyphs".to_string());
            return Some(keys);
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" && path.len() >= 3 {
                let g_idx = self.resolve_glyph_index(&path[1])?;
                if let GlyphSlot::Typed(t) = &self.glyphs[g_idx] {
                    match &path[2..] {
                        [PathSeg::Key(f)] if f == "format_specific" => {
                            if !babelfont::FormatSpecific::is_empty(&t.glyph.format_specific)
                                || (t.json_flags & FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC) != 0
                            {
                                return Some(
                                    t.glyph
                                        .format_specific
                                        .iter()
                                        .map(|(k, _)| k.clone())
                                        .collect(),
                                );
                            }
                            return None;
                        }
                        [PathSeg::Key(l), PathSeg::Index(li), PathSeg::Key(f)]
                            if l == "layers" && f == "format_specific" =>
                        {
                            let ly = t.glyph.layers.get(*li)?;
                            if !babelfont::FormatSpecific::is_empty(&ly.format_specific)
                                || (t.json_flags & FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC) != 0
                            {
                                return Some(
                                    ly.format_specific
                                        .iter()
                                        .map(|(k, _)| k.clone())
                                        .collect(),
                                );
                            }
                            return None;
                        }
                        _ => {}
                    }
                }
            }
        }
        self.get_path(path)
            .as_deref()
            .and_then(Value::as_object)
            .map(|o| o.keys().cloned().collect())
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
                    return Ok(Some(to_json_string_presized(&self.glyphs)?));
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
            Some(v) => Ok(Some(to_json_string_presized(v.as_ref())?)),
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

    fn snapshot_single_glyph_for_topology(&self, path: &[PathSeg]) -> Option<(usize, usize, u64)> {
        if !path_may_affect_topology(path) {
            return None;
        }
        if matches!(path.first(), Some(PathSeg::Key(k)) if k == "glyphs") && path.len() >= 2 {
            if matches!(path.get(2), Some(PathSeg::Key(k)) if k == "id" || k == "name") {
                return None;
            }
            let g_idx = self.resolve_glyph_index(&path[1])?;
            if let GlyphSlot::Typed(t) = &self.glyphs[g_idx] {
                return Some((self.glyphs.len(), g_idx, glyph_topology_hash(&t.glyph)));
            }
        }
        None
    }

    fn finish_topology_check(
        &mut self,
        path: &[PathSeg],
        prev_glyph: Option<(usize, usize, u64)>,
    ) {
        if !path_may_affect_topology(path) {
            return;
        }
        if let Some((prev_len, g_idx, old_hash)) = prev_glyph {
            if self.glyphs.len() == prev_len {
                if let Some(GlyphSlot::Typed(t)) = self.glyphs.get(g_idx) {
                    if glyph_topology_hash(&t.glyph) == old_hash {
                        return;
                    }
                }
            }
        }
        self.bump_topology_revision();
    }

    pub fn set_path(&mut self, path: &[PathSeg], value: Value) -> bool {
        let prev_glyph = self.snapshot_single_glyph_for_topology(path);
        let ok = self.set_path_inner(path, value);
        if ok {
            self.finish_topology_check(path, prev_glyph);
        }
        ok
    }

    fn set_path_inner(&mut self, path: &[PathSeg], value: Value) -> bool {
        if path.is_empty() {
            if let Ok(next) = Self::from_value(value) {
                self.meta = next.meta;
                self.glyphs = next.glyphs;
                self.glyph_index = next.glyph_index;
                self.revision += 1;
                self.meta_revision += 1;
                self.header_revision += 1;
                self.cached_header = None;
                self.cached_shared = None;
                return true;
            }
            return false;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    if let Value::Array(arr) = value {
                        // CW-100: Drop old cached_shared and glyphs before allocating replacements.
                        self.cached_shared = None;
                        self.glyphs.clear();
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
                            // CW-60 / CW-74: Release old glyph Arc from both `self.glyphs[*i]`
                            // and uniquely-owned `self.cached_shared` BEFORE allocating the new one.
                            let (prev_rev, old_name) = self.prepare_glyph_slot_replace(*i).unwrap();
                            let slot = GlyphSlot::from_value(value);
                            let new_name = slot.name().map(SmolStr::new);
                            self.glyphs[*i] = slot;
                            let renamed = old_name != new_name;
                            if renamed {
                                self.rebuild_glyph_index();
                                self.cached_shared = None;
                            }
                            self.revision += 1;
                            if !renamed {
                                self.update_cached_shared_glyph(prev_rev, *i);
                            }
                            return true;
                        }
                        PathSeg::Key(name) => {
                            if let Some(&idx) = self.glyph_index.get(name.as_str()) {
                                // CW-160: Release old glyph Arc from both `self.glyphs[idx]`
                                // and uniquely-owned `self.cached_shared` BEFORE allocating.
                                let (prev_rev, old_name) =
                                    self.prepare_glyph_slot_replace(idx).unwrap();
                                let slot = GlyphSlot::from_value(value);
                                let new_name = slot.name().map(SmolStr::new);
                                self.glyphs[idx] = slot;
                                let renamed = old_name != new_name;
                                if renamed {
                                    self.rebuild_glyph_index();
                                    self.cached_shared = None;
                                }
                                self.revision += 1;
                                if !renamed {
                                    self.update_cached_shared_glyph(prev_rev, idx);
                                }
                            } else {
                                let slot = GlyphSlot::from_value(value);
                                let idx = self.glyphs.len();
                                let final_name = slot
                                    .name()
                                    .map(SmolStr::new)
                                    .unwrap_or_else(|| SmolStr::new(name.as_str()));
                                self.glyphs.push(slot);
                                self.glyph_index.insert(final_name, idx);
                                self.revision += 1;
                            }
                            return true;
                        }
                        _ => return false,
                    }
                }
                let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                    return false;
                };
                let prev_rev = self.revision;
                // CW-89: Detach `cached_shared`'s Arc ref for `g_idx` before mutating
                // so `Arc::make_mut(&mut t.glyph)` mutates in place with 0 bytes cloned.
                self.detach_cached_shared_glyph(prev_rev, g_idx, false);
                let ok = set_glyph_slot_path(&mut self.glyphs[g_idx], &path[2..], value);
                if ok {
                    let mut renamed = false;
                    if path.len() == 3 {
                        if let PathSeg::Key(field) = &path[2] {
                            if field == "name" {
                                self.rebuild_glyph_index();
                                renamed = true;
                            }
                        }
                    }
                    self.revision += 1;
                    if !renamed {
                        self.update_cached_shared_glyph(prev_rev, g_idx);
                    } else {
                        self.cached_shared = None;
                    }
                } else {
                    self.update_cached_shared_glyph(prev_rev, g_idx);
                }
                return ok;
            }

            let meta_mut = Arc::make_mut(&mut self.meta);
            let affects_header = Self::path_affects_header(path);
            if path.len() == 1 {
                meta_mut.insert(k.clone(), value);
                self.revision += 1;
                self.meta_revision += 1;
                if affects_header {
                    self.header_revision += 1;
                }
                return true;
            }
            let entry = meta_mut
                .entry(k.clone())
                .or_insert_with(|| Value::Object(Map::new()));
            let ok = set_nested(entry, &path[1..], value);
            if ok {
                self.revision += 1;
                self.meta_revision += 1;
                if affects_header {
                    self.header_revision += 1;
                }
            }
            return ok;
        }
        false
    }

    pub fn delete_path(&mut self, path: &[PathSeg]) -> bool {
        let prev_glyph = self.snapshot_single_glyph_for_topology(path);
        let ok = self.delete_path_inner(path);
        if ok {
            self.finish_topology_check(path, prev_glyph);
        }
        ok
    }

    fn delete_path_inner(&mut self, path: &[PathSeg]) -> bool {
        if path.is_empty() {
            return false;
        }
        if let PathSeg::Key(k) = &path[0] {
            if k == "glyphs" {
                if path.len() == 1 {
                    // CW-291: Drop `cached_shared` before clearing `self.glyphs`.
                    self.cached_shared = None;
                    self.glyphs.clear();
                    self.glyph_index.clear();
                    self.revision += 1;
                    return true;
                }
                if path.len() == 2 {
                    let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                        return false;
                    };
                    // CW-291: Drop `cached_shared` before removing glyph.
                    self.cached_shared = None;
                    self.glyphs.remove(g_idx);
                    self.rebuild_glyph_index();
                    self.revision += 1;
                    return true;
                }
                let Some(g_idx) = self.resolve_glyph_index(&path[1]) else {
                    return false;
                };
                let prev_rev = self.revision;
                // CW-108: Detach `cached_shared`'s Arc ref so `Arc::make_mut` mutates in place.
                self.detach_cached_shared_glyph(prev_rev, g_idx, false);
                let ok = delete_glyph_slot_path(&mut self.glyphs[g_idx], &path[2..]);
                if ok {
                    self.revision += 1;
                }
                self.update_cached_shared_glyph(prev_rev, g_idx);
                return ok;
            }

            let meta_mut = Arc::make_mut(&mut self.meta);
            let affects_header = Self::path_affects_header(path);
            if path.len() == 1 {
                let removed = meta_mut.remove(k).is_some();
                if removed {
                    self.revision += 1;
                    self.meta_revision += 1;
                    if affects_header {
                        self.header_revision += 1;
                    }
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
                if affects_header {
                    self.header_revision += 1;
                }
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
        let prev_glyph = self.snapshot_single_glyph_for_topology(path);
        let len = self.array_push_inner(path, value);
        if len >= 0 {
            self.finish_topology_check(path, prev_glyph);
        }
        len
    }

    fn array_push_inner(&mut self, path: &[PathSeg], value: Value) -> i32 {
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
                let prev_rev = self.revision;
                // CW-108: Detach `cached_shared`'s Arc ref so `Arc::make_mut` mutates in place.
                self.detach_cached_shared_glyph(prev_rev, g_idx, false);
                let len = push_glyph_slot_array(&mut self.glyphs[g_idx], &path[2..], value);
                if len >= 0 {
                    self.revision += 1;
                }
                self.update_cached_shared_glyph(prev_rev, g_idx);
                return len;
            }
        }
        if let Some(arr) = self.get_meta_array_mut(path) {
            arr.push(value);
            let len = arr.len() as i32;
            self.revision += 1;
            self.meta_revision += 1;
            if Self::path_affects_header(path) {
                self.header_revision += 1;
            }
            return len;
        }
        -1
    }

    fn resolve_splice_bounds(
        len: usize,
        start: isize,
        delete_count: Option<usize>,
    ) -> (usize, usize) {
        let s = if start < 0 {
            len.saturating_sub(start.unsigned_abs())
        } else {
            (start as usize).min(len)
        };
        let end = match delete_count {
            Some(dc) => s.saturating_add(dc).min(len),
            None => len,
        };
        (s, end)
    }

    /// CW-80 / CW-94: Splice an array in place and discard removed elements directly
    /// without converting spliced-out `GlyphSlot`s to `serde_json::Value` or JSON.
    pub fn array_splice_discard(
        &mut self,
        path: &[PathSeg],
        start: isize,
        delete_count: Option<usize>,
        items: Vec<Value>,
    ) -> Result<bool, String> {
        let prev_glyph = self.snapshot_single_glyph_for_topology(path);
        let Some(_) = self.array_splice_core(path, start, delete_count, items, false) else {
            return Ok(false);
        };
        self.finish_topology_check(path, prev_glyph);
        Ok(true)
    }

    pub fn array_splice(
        &mut self,
        path: &[PathSeg],
        start: usize,
        delete_count: usize,
        items: Vec<Value>,
    ) -> Option<Vec<Value>> {
        let prev_glyph = self.snapshot_single_glyph_for_topology(path);
        let removed =
            self.array_splice_core(path, start as isize, Some(delete_count), items, true)?;
        self.finish_topology_check(path, prev_glyph);
        Some(removed)
    }

    fn array_splice_core(
        &mut self,
        path: &[PathSeg],
        start: isize,
        delete_count: Option<usize>,
        items: Vec<Value>,
        collect_removed: bool,
    ) -> Option<Vec<Value>> {
        if let Some(PathSeg::Key(k)) = path.first() {
            if k == "glyphs" {
                if path.len() == 1 {
                    // CW-80: Release cached_shared BEFORE splicing `self.glyphs` so old
                    // glyph Arcs can drop immediately instead of overlapping in memory.
                    self.cached_shared = None;
                    let (s, end) =
                        Self::resolve_splice_bounds(self.glyphs.len(), start, delete_count);
                    let is_pure_delete = items.is_empty();
                    let had_unique_names = self.glyph_index.len() == self.glyphs.len();
                    let removed = if is_pure_delete && had_unique_names {
                        // CW-291: Update `glyph_index` in place for pure deletions (O(1) at tail).
                        let delta = end - s;
                        let mut removed_names: Vec<SmolStr> = Vec::with_capacity(delta);
                        for slot in &self.glyphs[s..end] {
                            if let Some(name) = slot.name() {
                                removed_names.push(SmolStr::new(name));
                            }
                        }
                        let out = if collect_removed {
                            self.glyphs.drain(s..end).map(|g| g.to_value()).collect()
                        } else {
                            drop(self.glyphs.drain(s..end));
                            Vec::new()
                        };
                        for name in &removed_names {
                            self.glyph_index.remove(name.as_str());
                        }
                        if delta > 0 && s < self.glyphs.len() {
                            for idx in self.glyph_index.values_mut() {
                                if *idx >= end {
                                    *idx -= delta;
                                }
                            }
                        }
                        out
                    } else {
                        let replacement: Vec<GlyphSlot> =
                            items.into_iter().map(GlyphSlot::from_value).collect();
                        let out = if collect_removed {
                            self.glyphs
                                .splice(s..end, replacement)
                                .into_iter()
                                .map(|g| g.to_value())
                                .collect()
                        } else {
                            drop(self.glyphs.splice(s..end, replacement));
                            Vec::new()
                        };
                        self.rebuild_glyph_index();
                        out
                    };
                    self.revision += 1;
                    return Some(removed);
                }
                let g_idx = self.resolve_glyph_index(&path[1])?;
                // CW-94: Read sub-array length in O(1) via `array_len` without `get_path`.
                let len = self.array_len(path).max(0) as usize;
                let (s, end) = Self::resolve_splice_bounds(len, start, delete_count);
                let prev_rev = self.revision;
                self.detach_cached_shared_glyph(prev_rev, g_idx, false);
                let Some(removed) = splice_glyph_slot_array(
                    &mut self.glyphs[g_idx],
                    &path[2..],
                    s,
                    end - s,
                    items,
                    collect_removed,
                ) else {
                    // CW-111: Restore `cached_shared`'s glyph entry on splice failure
                    // so it is never left holding the empty placeholder glyph.
                    self.update_cached_shared_glyph(prev_rev, g_idx);
                    return None;
                };
                self.revision += 1;
                self.update_cached_shared_glyph(prev_rev, g_idx);
                return Some(removed);
            }
        }
        let arr = self.get_meta_array_mut(path)?;
        let (s, end) = Self::resolve_splice_bounds(arr.len(), start, delete_count);
        let removed = if collect_removed {
            arr.splice(s..end, items).collect()
        } else {
            drop(arr.splice(s..end, items));
            Vec::new()
        };
        self.revision += 1;
        self.meta_revision += 1;
        if Self::path_affects_header(path) {
            self.header_revision += 1;
        }
        Some(removed)
    }

    fn path_affects_header(path: &[PathSeg]) -> bool {
        match path.first() {
            Some(PathSeg::Key(k)) => match k.as_str() {
                "glyphOrder" | "glyphCatalog" | "glyphRevisions" | "fontDeps" => false,
                "format_specific" => !matches!(
                    path.get(1),
                    Some(PathSeg::Key(sub))
                        if sub == "com.counterpunch.tabs"
                            || sub == "com.schriftgestalt.Glyphs.displayStrings"
                ),
                _ => true,
            },
            _ => true,
        }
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

    /// CW-191: Serialize `glyphs[glyph_idx]` to JSON omitting both glyph-level
    /// and layer-level `format_specific` maps while preserving all other fields.
    pub fn get_glyph_light_json_string(&self, glyph_idx: usize) -> Option<String> {
        match self.glyphs.get(glyph_idx)? {
            GlyphSlot::Typed(t) => to_json_string_presized(&TypedGlyphSer(t, true)).ok(),
            GlyphSlot::Raw(v) => {
                let Some(obj) = v.as_object() else {
                    return to_json_string_presized(v.as_ref()).ok();
                };
                let mut light = Map::with_capacity(obj.len());
                for (k, val) in obj {
                    if k == "format_specific" {
                        continue;
                    }
                    if k == "layers" {
                        if let Some(layers) = val.as_array() {
                            let stripped: Vec<Value> = layers
                                .iter()
                                .map(|lv| match lv.as_object() {
                                    Some(lo) => {
                                        let mut m = Map::with_capacity(lo.len());
                                        for (lk, lval) in lo {
                                            if lk != "format_specific" {
                                                m.insert(lk.clone(), lval.clone());
                                            }
                                        }
                                        Value::Object(m)
                                    }
                                    None => lv.clone(),
                                })
                                .collect();
                            light.insert(k.clone(), Value::Array(stripped));
                            continue;
                        }
                    }
                    light.insert(k.clone(), val.clone());
                }
                to_json_string_presized(&Value::Object(light)).ok()
            }
        }
    }

    // ========================================================================
    // Hot zero-string integer-indexed accessors (native typed fast path!)
    // ========================================================================

    /// CW-196: Shared raw-layer lookup helper.
    fn get_raw_layer_ref(&self, glyph_idx: usize, layer_idx: usize) -> Option<&Value> {
        let GlyphSlot::Raw(g) = self.glyphs.get(glyph_idx)? else {
            return None;
        };
        g.get("layers")?.as_array()?.get(layer_idx)
    }

    /// CW-196: Shared raw shape nodes slice lookup (supports both flat and `{"Path": ...}`).
    fn raw_shape_nodes(shape: &Value) -> Option<&Vec<Value>> {
        shape
            .get("nodes")
            .or_else(|| shape.get("Path").and_then(|p| p.get("nodes")))
            .and_then(Value::as_array)
    }

    fn raw_shape_nodes_mut(shape: &mut Value) -> Option<&mut Vec<Value>> {
        if shape.get("nodes").is_some() {
            shape.get_mut("nodes").and_then(Value::as_array_mut)
        } else {
            shape
                .get_mut("Path")
                .and_then(|p| p.get_mut("nodes"))
                .and_then(Value::as_array_mut)
        }
    }

    pub fn drawing_get_width(&self, glyph_idx: usize, layer_idx: usize) -> f64 {
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => t
                .glyph
                .layers
                .get(layer_idx)
                .map(|l| l.width as f64)
                .unwrap_or(f64::NAN),
            Some(GlyphSlot::Raw(_)) => self
                .get_raw_layer_ref(glyph_idx, layer_idx)
                .and_then(|l| l.get("width"))
                .and_then(Value::as_f64)
                .unwrap_or(f64::NAN),
            None => f64::NAN,
        }
    }

    pub fn drawing_get_offset(&self, glyph_idx: usize, layer_idx: usize) -> f64 {
        match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => t
                .glyph
                .layers
                .get(layer_idx)
                .map(crate::metrics::drawing_offset)
                .unwrap_or(f64::NAN),
            Some(GlyphSlot::Raw(_)) => self
                .get_raw_layer_ref(glyph_idx, layer_idx)
                .map(|l| {
                    l.get("offset")
                        .and_then(Value::as_f64)
                        .filter(|v| v.is_finite())
                        .map(Self::canonical_coord)
                        .unwrap_or(0.0)
                })
                .unwrap_or(f64::NAN),
            None => f64::NAN,
        }
    }

    pub fn drawing_set_offset(&mut self, glyph_idx: usize, layer_idx: usize, offset: f64) -> bool {
        let offset = Self::canonical_coord(offset);
        if !offset.is_finite() {
            return false;
        }
        let Some(num) = serde_json::Number::from_f64(offset) else {
            return false;
        };
        let prev_rev = self.revision;
        let Some(slot) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        let ok = match slot {
            GlyphSlot::Typed(t) => {
                if layer_idx >= t.glyph.layers.len() {
                    return false;
                }
                let layer = &mut Arc::make_mut(&mut t.glyph).layers[layer_idx];
                if !crate::metrics::set_drawing_offset(layer, offset) {
                    return false;
                }
                self.revision += 1;
                true
            }
            GlyphSlot::Raw(g) => {
                let Some(layer) =
                    Self::get_raw_layer_mut(g, layer_idx).and_then(Value::as_object_mut)
                else {
                    return false;
                };
                if offset == 0.0 {
                    layer.remove("offset");
                } else {
                    layer.insert("offset".to_string(), Value::Number(num));
                }
                self.revision += 1;
                true
            }
        };
        if ok {
            self.update_cached_shared_glyph(prev_rev, glyph_idx);
        }
        ok
    }

    #[inline]
    fn canonical_coord(v: f64) -> f64 {
        if v == 0.0 { 0.0 } else { v }
    }

    fn finite_json_pair(x: f64, y: f64) -> Option<(serde_json::Number, serde_json::Number)> {
        let x = Self::canonical_coord(x);
        let y = Self::canonical_coord(y);
        Some((
            serde_json::Number::from_f64(x)?,
            serde_json::Number::from_f64(y)?,
        ))
    }

    fn get_raw_layer_mut(g: &mut Arc<Value>, layer_idx: usize) -> Option<&mut Value> {
        Arc::make_mut(g)
            .get_mut("layers")?
            .as_array_mut()?
            .get_mut(layer_idx)
    }

    fn get_raw_shape_mut(
        g: &mut Arc<Value>,
        layer_idx: usize,
        shape_idx: usize,
    ) -> Option<&mut Value> {
        Self::get_raw_layer_mut(g, layer_idx)?
            .get_mut("shapes")?
            .as_array_mut()?
            .get_mut(shape_idx)
    }

    pub fn drawing_set_width(&mut self, glyph_idx: usize, layer_idx: usize, width: f64) -> bool {
        let width = Self::canonical_coord(width);
        let width_f32 = width as f32;
        if !width_f32.is_finite() {
            return false;
        }
        let width_f32 = if width_f32 == 0.0 { 0.0 } else { width_f32 };
        let Some(num) = serde_json::Number::from_f64(width) else {
            return false;
        };
        let prev_rev = self.revision;
        let Some(slot) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        let ok = match slot {
            GlyphSlot::Typed(t) => {
                if layer_idx >= t.glyph.layers.len() {
                    return false;
                }
                Arc::make_mut(&mut t.glyph).layers[layer_idx].width = width_f32;
                self.revision += 1;
                true
            }
            GlyphSlot::Raw(g) => {
                let Some(layer) =
                    Self::get_raw_layer_mut(g, layer_idx).and_then(Value::as_object_mut)
                else {
                    return false;
                };
                layer.insert("width".to_string(), Value::Number(num));
                self.revision += 1;
                true
            }
        };
        if ok {
            self.update_cached_shared_glyph(prev_rev, glyph_idx);
        }
        ok
    }

    fn get_raw_shape_ref(&self, glyph_idx: usize, layer_idx: usize, shape_idx: usize) -> Option<&Value> {
        self.get_raw_layer_ref(glyph_idx, layer_idx)?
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
            Some(GlyphSlot::Raw(_)) => self
                .get_raw_shape_ref(glyph_idx, layer_idx, shape_idx)
                .and_then(Self::raw_shape_nodes)
                .map(|a| a.len() as i32)
                .unwrap_or(-1),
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
            Some(GlyphSlot::Raw(_)) => self
                .get_raw_shape_ref(glyph_idx, layer_idx, shape_idx)
                .and_then(Self::raw_shape_nodes)
                .and_then(|nodes| nodes.get(node_idx))
                .and_then(|n| n.get(axis))
                .and_then(Value::as_f64)
                .unwrap_or(f64::NAN),
            None => f64::NAN,
        }
    }

    fn set_raw_xy_object(
        obj: Option<&mut Map<String, Value>>,
        nx: serde_json::Number,
        ny: serde_json::Number,
        revision: &mut u64,
    ) -> bool {
        let Some(obj) = obj else {
            return false;
        };
        obj.insert("x".to_string(), Value::Number(nx));
        obj.insert("y".to_string(), Value::Number(ny));
        *revision += 1;
        true
    }

    fn mutate_glyph_xy_pair(
        &mut self,
        glyph_idx: usize,
        x: f64,
        y: f64,
        validate_typed: impl FnOnce(&babelfont::Glyph) -> bool,
        apply_typed: impl FnOnce(&mut babelfont::Glyph),
        apply_raw: impl FnOnce(&mut Arc<Value>, serde_json::Number, serde_json::Number, &mut u64) -> bool,
    ) -> bool {
        let Some((nx, ny)) = Self::finite_json_pair(x, y) else {
            return false;
        };
        let prev_rev = self.revision;
        let Some(slot) = self.glyphs.get_mut(glyph_idx) else {
            return false;
        };
        let ok = match slot {
            GlyphSlot::Typed(t) => {
                if !validate_typed(&t.glyph) {
                    return false;
                }
                apply_typed(Arc::make_mut(&mut t.glyph));
                self.revision += 1;
                true
            }
            GlyphSlot::Raw(g) => apply_raw(g, nx, ny, &mut self.revision),
        };
        if ok {
            self.update_cached_shared_glyph(prev_rev, glyph_idx);
        }
        ok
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
        let x = Self::canonical_coord(x);
        let y = Self::canonical_coord(y);
        self.mutate_glyph_xy_pair(
            glyph_idx,
            x,
            y,
            |g| {
                matches!(
                    g.layers.get(layer_idx).and_then(|l| l.shapes.get(shape_idx)),
                    Some(babelfont::Shape::Path(p)) if node_idx < p.nodes.len()
                )
            },
            |g| {
                if let babelfont::Shape::Path(p) = &mut g.layers[layer_idx].shapes[shape_idx] {
                    p.nodes[node_idx].x = x;
                    p.nodes[node_idx].y = y;
                }
            },
            |g, nx, ny, rev| {
                let node = Self::get_raw_shape_mut(g, layer_idx, shape_idx)
                    .and_then(Self::raw_shape_nodes_mut)
                    .and_then(|a| a.get_mut(node_idx))
                    .and_then(Value::as_object_mut);
                Self::set_raw_xy_object(node, nx, ny, rev)
            },
        )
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
            Some(GlyphSlot::Raw(_)) => self
                .get_raw_layer_ref(glyph_idx, layer_idx)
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
        let x = Self::canonical_coord(x);
        let y = Self::canonical_coord(y);
        self.mutate_glyph_xy_pair(
            glyph_idx,
            x,
            y,
            |g| {
                g.layers
                    .get(layer_idx)
                    .is_some_and(|l| anchor_idx < l.anchors.len())
            },
            |g| {
                let anchor = &mut g.layers[layer_idx].anchors[anchor_idx];
                anchor.x = x;
                anchor.y = y;
            },
            |g, nx, ny, rev| {
                let anchor = Self::get_raw_layer_mut(g, layer_idx)
                    .and_then(|l| l.get_mut("anchors"))
                    .and_then(Value::as_array_mut)
                    .and_then(|a| a.get_mut(anchor_idx))
                    .and_then(Value::as_object_mut);
                Self::set_raw_xy_object(anchor, nx, ny, rev)
            },
        )
    }

    pub fn component_set_translation(
        &mut self,
        glyph_idx: usize,
        layer_idx: usize,
        shape_idx: usize,
        tx: f64,
        ty: f64,
    ) -> bool {
        let tx = Self::canonical_coord(tx);
        let ty = Self::canonical_coord(ty);
        self.mutate_glyph_xy_pair(
            glyph_idx,
            tx,
            ty,
            |g| {
                matches!(
                    g.layers.get(layer_idx).and_then(|l| l.shapes.get(shape_idx)),
                    Some(babelfont::Shape::Component(_))
                )
            },
            |g| {
                if let babelfont::Shape::Component(comp) =
                    &mut g.layers[layer_idx].shapes[shape_idx]
                {
                    comp.transform.translation = (tx, ty);
                }
            },
            |g, ntx, nty, rev| {
                let Some(shape) = Self::get_raw_shape_mut(g, layer_idx, shape_idx)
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
                *rev += 1;
                true
            },
        )
    }

    /// Compute the exact sorted & filtered foreground drawing indices for a glyph
    /// (matching `Glyph.drawings` in `babelfont-model.ts`).
    pub fn glyph_drawing_indices(&self, glyph_idx: usize) -> Vec<i32> {
        let layer_count = match self.glyphs.get(glyph_idx) {
            Some(GlyphSlot::Typed(t)) => t.glyph.layers.len(),
            Some(GlyphSlot::Raw(g)) => match g.get("layers").and_then(Value::as_array) {
                Some(layers) => layers.len(),
                None => return vec![-1],
            },
            None => return vec![-1],
        };
        let Some(masters) = self
            .meta
            .get("masters")
            .and_then(Value::as_array)
            .filter(|m| !m.is_empty())
        else {
            return (0..layer_count as i32).collect();
        };
        let station_index_by_id = build_station_index_map(masters);
        let mut filtered: Vec<(usize, usize, u8)> = Vec::with_capacity(layer_count);
        match &self.glyphs[glyph_idx] {
            GlyphSlot::Typed(t) => {
                for (i, layer) in t.glyph.layers.iter().enumerate() {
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
                        .map(|loc| loc.iter().next().is_some())
                        .unwrap_or(false);
                    push_station_drawing_if_eligible(
                        &mut filtered,
                        &station_index_by_id,
                        i,
                        is_default,
                        is_associated,
                        has_brace_loc,
                        sid.or(layer.id.as_deref()),
                    );
                }
            }
            GlyphSlot::Raw(g) => {
                let layers = g.get("layers").and_then(Value::as_array).unwrap();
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
                        || is_feature_variation_layer_val(layer)
                    {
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
                    let sid = master_obj
                        .and_then(|m| m.get("master"))
                        .and_then(Value::as_str)
                        .or_else(|| layer.get("_station").and_then(Value::as_str))
                        .or_else(|| layer.get("id").and_then(Value::as_str));
                    push_station_drawing_if_eligible(
                        &mut filtered,
                        &station_index_by_id,
                        i,
                        is_default,
                        is_associated,
                        has_brace_loc,
                        sid,
                    );
                }
            }
        }
        filtered.sort_by_key(|&(_, pos, rank)| (pos, rank));
        filtered.into_iter().map(|(i, _, _)| i as i32).collect()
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
                    let off = crate::metrics::drawing_offset(layer);
                    for a in &layer.anchors {
                        if a.x.is_finite() && a.y.is_finite() {
                            let ax = a.x + off;
                            union_rect(&mut bounds, kurbo::Rect::new(ax, a.y, ax, a.y));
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
                    let off = layer
                        .get("offset")
                        .and_then(Value::as_f64)
                        .filter(|v| v.is_finite())
                        .unwrap_or(0.0);
                    if let Some(anchors) = layer.get("anchors").and_then(Value::as_array) {
                        for a in anchors {
                            if let (Some(x), Some(y)) = (
                                a.get("x").and_then(Value::as_f64),
                                a.get("y").and_then(Value::as_f64),
                            ) {
                                if x.is_finite() && y.is_finite() {
                                    let ax = x + off;
                                    union_rect(&mut bounds, kurbo::Rect::new(ax, y, ax, y));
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
        let off = crate::metrics::drawing_offset(layer);
        let layer_transform = if off != 0.0 {
            transform * kurbo::Affine::translate((off, 0.0))
        } else {
            transform
        };
        for shape in &layer.shapes {
            match shape {
                babelfont::Shape::Path(p) => {
                    accumulate_typed_path_bounds(p, layer_transform, bounds);
                }
                babelfont::Shape::Component(comp) => {
                    let Some(&ref_idx) = self.glyph_index.get(comp.reference.as_str()) else {
                        continue;
                    };
                    let comp_affine = comp.transform.as_affine();
                    self.accumulate_glyph_ref_bounds(
                        ref_idx,
                        layer_transform * comp_affine,
                        station_id,
                        visited,
                        bounds,
                    );
                }
                _ => {}
            }
        }
    }

    fn accumulate_glyph_ref_bounds(
        &self,
        ref_idx: usize,
        transform: kurbo::Affine,
        station_id: Option<&str>,
        visited: &mut HashSet<usize>,
        bounds: &mut Option<kurbo::Rect>,
    ) {
        if !visited.insert(ref_idx) {
            return;
        }
        match self.glyphs.get(ref_idx) {
            Some(GlyphSlot::Typed(ref_t)) => {
                if let Some(ref_layer) = find_matching_typed_layer(&ref_t.glyph, station_id) {
                    self.accumulate_typed_layer_bounds(
                        ref_layer, transform, station_id, visited, bounds,
                    );
                }
            }
            Some(GlyphSlot::Raw(ref_g)) => {
                if let Some(ref_layer) = find_matching_layer(ref_g, station_id) {
                    self.accumulate_raw_layer_bounds(
                        ref_layer, transform, station_id, visited, bounds,
                    );
                }
            }
            None => {}
        }
        visited.remove(&ref_idx);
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
        let off = layer
            .get("offset")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .unwrap_or(0.0);
        let layer_transform = if off != 0.0 {
            transform * kurbo::Affine::translate((off, 0.0))
        } else {
            transform
        };
        for shape in shapes {
            if let Some(path_obj) = shape
                .get("Path")
                .or_else(|| shape.get("Contour"))
                .or_else(|| if shape.get("nodes").is_some() { Some(shape) } else { None })
            {
                accumulate_path_bounds(path_obj, layer_transform, bounds);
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
                let comp_affine = parse_component_affine(comp.get("transform"));
                self.accumulate_glyph_ref_bounds(
                    ref_idx,
                    layer_transform * comp_affine,
                    station_id,
                    visited,
                    bounds,
                );
            }
        }
    }
}

fn push_station_drawing_if_eligible(
    filtered: &mut Vec<(usize, usize, u8)>,
    station_index_by_id: &HashMap<&str, usize>,
    idx: usize,
    is_default: bool,
    is_associated: bool,
    has_brace_loc: bool,
    sid: Option<&str>,
) {
    if !is_default && !(is_associated && has_brace_loc) {
        return;
    }
    let Some(sid) = sid else {
        return;
    };
    let Some(&pos) = station_index_by_id.get(sid) else {
        return;
    };
    filtered.push((idx, pos, if is_default { 0 } else { 1 }));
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
        [] => Some(to_json_string_presized(t).map(Some)),
        [PathSeg::Key(k)] if k == "format_specific" => {
            if babelfont::FormatSpecific::is_empty(&g.format_specific) {
                if (t.json_flags & FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC) != 0 {
                    Some(Ok(Some("{}".to_string())))
                } else {
                    Some(Ok(None))
                }
            } else {
                Some(to_json_string_presized(&g.format_specific).map(Some))
            }
        }
        [PathSeg::Key(k)] if k == "layers" => {
            Some(to_json_string_presized(&TypedLayerSliceSer(&g.layers, t.json_flags)).map(Some))
        }
        [PathSeg::Key(k), PathSeg::Index(l)] if k == "layers" => match g.layers.get(*l) {
            Some(layer) => {
                Some(to_json_string_presized(&TypedLayerSer(layer, t.json_flags)).map(Some))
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
                "format_specific" => {
                    if babelfont::FormatSpecific::is_empty(&layer.format_specific) {
                        if (t.json_flags & FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC) != 0 {
                            Some(Ok(Some("{}".to_string())))
                        } else {
                            Some(Ok(None))
                        }
                    } else {
                        Some(to_json_string_presized(&layer.format_specific).map(Some))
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
        "offset" if rest.is_empty() => {
            let off = crate::metrics::drawing_offset(layer);
            if off != 0.0 {
                serde_json::Number::from_f64(off).map(Value::Number)
            } else {
                None
            }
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
            let v = serde_json::to_value(&TypedLayerSer(layer, flags)).ok()?;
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
                "offset" => Some(
                    if crate::metrics::drawing_offset(layer) != 0.0 {
                        4
                    } else {
                        0
                    },
                ),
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
        [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)]
            if k == "layers" && f == "offset" =>
        {
            Some(
                g.layers
                    .get(*l)
                    .map(crate::metrics::drawing_offset)
                    .unwrap_or(f64::NAN),
            )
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

/// CW-251: Shared helper cloning a `babelfont::Glyph` while mapping each layer.
fn clone_glyph_with_mapped_layers(
    g: &babelfont::Glyph,
    mut map_layer: impl FnMut(usize, &babelfont::Layer) -> babelfont::Layer,
) -> babelfont::Glyph {
    babelfont::Glyph {
        name: g.name.clone(),
        production_name: g.production_name.clone(),
        category: g.category.clone(),
        codepoints: g.codepoints.clone(),
        layers: g
            .layers
            .iter()
            .enumerate()
            .map(|(i, l)| map_layer(i, l))
            .collect(),
        exported: g.exported,
        direction: g.direction,
        component_axes: g.component_axes.clone(),
        format_specific: g.format_specific.clone(),
    }
}

/// CW-149 / CW-251: Clone a `babelfont::Glyph` with every layer's `format_specific` empty,
/// avoiding a deep clone of large `format_specific` blobs when `Arc::strong_count > 1`.
fn clone_glyph_without_layer_format_specific(g: &babelfont::Glyph) -> babelfont::Glyph {
    clone_glyph_with_mapped_layers(g, |_, l| babelfont::Layer {
        active: l.active,
        width: l.width,
        offset: l.offset,
        vertical_advance: l.vertical_advance,
        vertical_origin: l.vertical_origin,
        name: l.name.clone(),
        id: l.id.clone(),
        master: l.master.clone(),
        guides: l.guides.clone(),
        shapes: l.shapes.clone(),
        anchors: l.anchors.clone(),
        color: l.color,
        layer_index: l.layer_index,
        is_background: l.is_background,
        background_layer_id: l.background_layer_id.clone(),
        location: l.location.clone(),
        smart_component_location: l.smart_component_location.clone(),
        format_specific: babelfont::FormatSpecific::default(),
    })
}

/// CW-149 / CW-251: Clone a `babelfont::Glyph` replacing `layers[layer_idx]` with `Layer::default()`,
/// avoiding deep-cloning the displaced layer's geometry and `format_specific` when shared.
fn clone_glyph_replacing_layer_with_default(
    g: &babelfont::Glyph,
    layer_idx: usize,
) -> babelfont::Glyph {
    clone_glyph_with_mapped_layers(g, |i, l| {
        if i == layer_idx {
            babelfont::Layer::default()
        } else {
            l.clone()
        }
    })
}

/// Round the numbers at `path` below `value` into `min..=max`; `*` stands for
/// every item. Rounds halves up, like the browser’s `Math.round`.
pub(crate) fn round_integers(value: &mut Value, path: &[&str], min: f64, max: f64) {
    match (path, value) {
        ([], number) => {
            if let Some(v) = number.as_f64() {
                *number = Value::from((v + 0.5).floor().clamp(min, max) as i64);
            }
        }
        (["*", rest @ ..], Value::Array(items)) => {
            items
                .iter_mut()
                .for_each(|item| round_integers(item, rest, min, max));
        }
        (["*", rest @ ..], Value::Object(fields)) => {
            fields
                .values_mut()
                .for_each(|item| round_integers(item, rest, min, max));
        }
        ([key, rest @ ..], Value::Object(fields)) => {
            if let Some(item) = fields.get_mut(*key) {
                round_integers(item, rest, min, max);
            }
        }
        _ => {}
    }
}

/// CT-41: The browser stores plain numbers where Babelfont has integers.
pub(crate) fn round_glyph_integers(glyph: &mut Value) {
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

pub fn hash_json_value<H: std::hash::Hasher>(val: &Value, h: &mut H) {
    use std::hash::Hash;
    match val {
        Value::Null => 0u8.hash(h),
        Value::Bool(b) => {
            1u8.hash(h);
            b.hash(h);
        }
        Value::Number(n) => {
            2u8.hash(h);
            if let Some(u) = n.as_u64() {
                0u8.hash(h);
                u.hash(h);
            } else if let Some(i) = n.as_i64() {
                1u8.hash(h);
                i.hash(h);
            } else if let Some(f) = n.as_f64() {
                2u8.hash(h);
                // Normalize -0.0 to +0.0 to match Value::PartialEq.
                let bits = if f == 0.0 { 0.0f64.to_bits() } else { f.to_bits() };
                bits.hash(h);
            }
        }
        Value::String(s) => {
            3u8.hash(h);
            s.hash(h);
        }
        Value::Array(arr) => {
            4u8.hash(h);
            arr.len().hash(h);
            for item in arr {
                hash_json_value(item, h);
            }
        }
        Value::Object(map) => {
            5u8.hash(h);
            map.len().hash(h);
            for (k, v) in map {
                k.hash(h);
                hash_json_value(v, h);
            }
        }
    }
}

/// CW-108: Stack-only `u64` digest of the glyph fields that affect reverse
/// dependency topology (`glyph_topology_changed`), avoiding `Arc::clone(&t.glyph)`
/// so `Arc::strong_count` stays 1 during in-place mutations and glyph replacement.
fn glyph_topology_hash(g: &babelfont::Glyph) -> u64 {
    use crate::metrics::{
        DRAWING_METRIC_LEFT_KEY, DRAWING_METRIC_RIGHT_KEY, GLYPH_METRIC_LEFT_KEY,
        GLYPH_METRIC_RIGHT_KEY,
    };
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut h = DefaultHasher::new();
    g.name.as_str().hash(&mut h);
    for key in [GLYPH_METRIC_LEFT_KEY, GLYPH_METRIC_RIGHT_KEY] {
        match g.format_specific.get(key) {
            Some(v) => {
                1u8.hash(&mut h);
                hash_json_value(v, &mut h);
            }
            None => 0u8.hash(&mut h),
        }
    }
    g.layers.len().hash(&mut h);
    for l in &g.layers {
        l.id.as_deref().hash(&mut h);
        l.is_background.hash(&mut h);
        match &l.master {
            babelfont::LayerType::DefaultForMaster(m) => {
                0u8.hash(&mut h);
                m.hash(&mut h);
            }
            babelfont::LayerType::AssociatedWithMaster(m) => {
                1u8.hash(&mut h);
                m.hash(&mut h);
            }
            babelfont::LayerType::FreeFloating => {
                2u8.hash(&mut h);
            }
        }
        for key in [DRAWING_METRIC_LEFT_KEY, DRAWING_METRIC_RIGHT_KEY] {
            match l.format_specific.get(key) {
                Some(v) => {
                    1u8.hash(&mut h);
                    hash_json_value(v, &mut h);
                }
                None => 0u8.hash(&mut h),
            }
        }
        let mut comp_count = 0usize;
        for s in &l.shapes {
            if let babelfont::Shape::Component(c) = s {
                comp_count += 1;
                c.reference.as_str().hash(&mut h);
            }
        }
        comp_count.hash(&mut h);
    }
    h.finish()
}

fn glyph_topology_changed(old: &babelfont::Glyph, new: &babelfont::Glyph) -> bool {
    use crate::metrics::{
        DRAWING_METRIC_LEFT_KEY, DRAWING_METRIC_RIGHT_KEY, GLYPH_METRIC_LEFT_KEY,
        GLYPH_METRIC_RIGHT_KEY,
    };
    if old.format_specific.get(GLYPH_METRIC_LEFT_KEY)
        != new.format_specific.get(GLYPH_METRIC_LEFT_KEY)
        || old.format_specific.get(GLYPH_METRIC_RIGHT_KEY)
            != new.format_specific.get(GLYPH_METRIC_RIGHT_KEY)
    {
        return true;
    }
    if old.layers.len() != new.layers.len() {
        return true;
    }
    for (ol, nl) in old.layers.iter().zip(new.layers.iter()) {
        if ol.id != nl.id
            || ol.is_background != nl.is_background
            || ol.master != nl.master
            || ol.format_specific.get(DRAWING_METRIC_LEFT_KEY)
                != nl.format_specific.get(DRAWING_METRIC_LEFT_KEY)
            || ol.format_specific.get(DRAWING_METRIC_RIGHT_KEY)
                != nl.format_specific.get(DRAWING_METRIC_RIGHT_KEY)
        {
            return true;
        }
        let mut old_comps = ol.shapes.iter().filter_map(|s| match s {
            babelfont::Shape::Component(c) => Some(c.reference.as_str()),
            _ => None,
        });
        let mut new_comps = nl.shapes.iter().filter_map(|s| match s {
            babelfont::Shape::Component(c) => Some(c.reference.as_str()),
            _ => None,
        });
        loop {
            match (old_comps.next(), new_comps.next()) {
                (None, None) => break,
                (Some(a), Some(b)) if a == b => continue,
                _ => return true,
            }
        }
    }
    false
}

/// CW-12: Return `true` if a path write/delete/push/splice may alter the reverse
/// component or metrics-key dependency graph (`cached_dep_maps`).
fn path_may_affect_topology(path: &[PathSeg]) -> bool {
    let Some(PathSeg::Key(root)) = path.first() else {
        return true;
    };
    if root == "glyphs" {
        if path.len() <= 2 {
            return true;
        }
        let PathSeg::Key(field) = &path[2] else {
            return true;
        };
        return match field.as_str() {
            "name" | "id" | "format_specific" => true,
            "layers" => {
                if path.len() <= 4 {
                    return true;
                }
                let PathSeg::Key(layer_field) = &path[4] else {
                    return true;
                };
                match layer_field.as_str() {
                    "width" | "offset" | "height" | "anchors" | "guides" => false,
                    "shapes" => {
                        // Editing a path's nodes/closed or a component's transform/location
                        // does not alter component references or metrics keys.
                        !matches!(
                            path.get(6),
                            Some(PathSeg::Key(k))
                                if matches!(k.as_str(), "nodes" | "transform" | "closed" | "location")
                        )
                    }
                    _ => true,
                }
            }
            _ => false,
        };
    }
    matches!(
        root.as_str(),
        "masters" | "first_kern_groups" | "second_kern_groups" | "glyphOrder"
    )
}

fn set_glyph_slot_path(slot: &mut GlyphSlot, sub: &[PathSeg], mut value: Value) -> bool {
    match slot {
        GlyphSlot::Raw(v) => match sub {
            [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)]
                if k == "layers" && f == "offset" =>
            {
                if value.as_f64() == Some(0.0) {
                    let Some(layer) = Arc::make_mut(v)
                        .get_mut("layers")
                        .and_then(Value::as_array_mut)
                        .and_then(|arr| arr.get_mut(*l))
                        .and_then(Value::as_object_mut)
                    else {
                        return false;
                    };
                    layer.remove("offset");
                    true
                } else {
                    set_nested(Arc::make_mut(v), sub, value)
                }
            }
            [PathSeg::Key(k), PathSeg::Index(_)] if k == "layers" => {
                strip_zero_layer_offset(&mut value);
                set_nested(Arc::make_mut(v), sub, value)
            }
            _ => set_nested(Arc::make_mut(v), sub, value),
        },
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
                // CW-294: Typed in-place scalar & glyph-level `format_specific` fast paths.
                [PathSeg::Key(k)] if k == "codepoints" => {
                    if let Some(arr) = value.as_array() {
                        let mut parsed_cps = Vec::with_capacity(arr.len());
                        let mut all_valid = true;
                        for item in arr {
                            if let Some(cp) = item.as_u64().and_then(|n| u32::try_from(n).ok()) {
                                parsed_cps.push(cp);
                            } else {
                                all_valid = false;
                                break;
                            }
                        }
                        if all_valid {
                            Arc::make_mut(&mut t.glyph).codepoints = parsed_cps;
                            return true;
                        }
                    }
                }
                [PathSeg::Key(k)] if k == "exported" => {
                    if let Some(b) = value.as_bool() {
                        Arc::make_mut(&mut t.glyph).exported = b;
                        if b {
                            t.json_flags |= FLAG_EMIT_EXPORTED_TRUE;
                        }
                        return true;
                    }
                }
                [PathSeg::Key(k)] if k == "production_name" => match value {
                    Value::String(s) => {
                        Arc::make_mut(&mut t.glyph).production_name = Some(SmolStr::new(s));
                        return true;
                    }
                    Value::Null => {
                        Arc::make_mut(&mut t.glyph).production_name = None;
                        return true;
                    }
                    _ => {}
                },
                [PathSeg::Key(k)] if k == "format_specific" => {
                    if value.is_object() {
                        // Drop old `format_specific` before moving `value` by value.
                        std::mem::take(&mut Arc::make_mut(&mut t.glyph).format_specific);
                        let fs = serde_json::from_value::<babelfont::FormatSpecific>(value)
                            .expect("validated JSON object converts to FormatSpecific");
                        t.json_flags |= FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC;
                        Arc::make_mut(&mut t.glyph).format_specific = fs;
                        return true;
                    }
                }
                [PathSeg::Key(k), PathSeg::Key(fk)] if k == "format_specific" => {
                    Arc::make_mut(&mut t.glyph)
                        .format_specific
                        .insert(fk.clone(), value);
                    t.json_flags |= FLAG_EMIT_EMPTY_GLYPH_FORMAT_SPECIFIC;
                    return true;
                }
                [PathSeg::Key(k), PathSeg::Index(l)] if k == "layers" => {
                    if *l < t.glyph.layers.len() {
                        if let Some(lo) = value.as_object_mut() {
                            if lo.contains_key("shapes")
                                && !lo.keys().any(|key| !is_known_babelfont_layer_key(key))
                                && !guides_have_legacy_shape(lo)
                            {
                                // CW-89 / CW-160: Stash `format_specific`, borrow `&value` for
                                // `babelfont::Layer::deserialize` (zero `.clone()`), drop old
                                // layer without cloning 600+ old `format_specific` keys, then
                                // move `format_specific` by value.
                                let stashed_fs = lo.remove("format_specific");
                                let stashed_offset = lo.remove("offset");
                                let fs_is_valid = stashed_fs.as_ref().is_none_or(Value::is_object);
                                let offset_is_valid = stashed_offset
                                    .as_ref()
                                    .is_none_or(|v| v.as_f64().is_some_and(f64::is_finite));
                                let parsed_layer = if fs_is_valid && offset_is_valid {
                                    <babelfont::Layer as serde::Deserialize>::deserialize(&value)
                                        .ok()
                                } else {
                                    None
                                };
                                if let Some(mut layer) = parsed_layer {
                                    if layer.shapes.iter().all(is_non_opaque_shape) {
                                        if let Some(lo_ref) = value.as_object() {
                                            update_layer_json_flags(lo_ref, &mut t.json_flags);
                                        }
                                        if stashed_fs.is_some() {
                                            t.json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
                                        }
                                        if let Some(g_mut) = Arc::get_mut(&mut t.glyph) {
                                            g_mut.layers[*l] = babelfont::Layer::default();
                                        } else {
                                            t.glyph = Arc::new(
                                                clone_glyph_replacing_layer_with_default(
                                                    &t.glyph, *l,
                                                ),
                                            );
                                        }
                                        if let Some(fs_val) = stashed_fs {
                                            layer.format_specific =
                                                serde_json::from_value::<babelfont::FormatSpecific>(
                                                    fs_val,
                                                )
                                                .expect("validated JSON object converts to FormatSpecific");
                                        }
                                        let off_val = stashed_offset
                                            .and_then(|v| v.as_f64())
                                            .unwrap_or(0.0);
                                        crate::metrics::set_drawing_offset(&mut layer, off_val);
                                        Arc::make_mut(&mut t.glyph).layers[*l] = layer;
                                        return true;
                                    }
                                }
                                if let Some(lo_mut) = value.as_object_mut() {
                                    if let Some(fs_val) = stashed_fs {
                                        lo_mut.insert("format_specific".to_string(), fs_val);
                                    }
                                    if let Some(off_val) = stashed_offset {
                                        lo_mut.insert("offset".to_string(), off_val);
                                    }
                                }
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(f)]
                    if k == "layers" && *l < t.glyph.layers.len() =>
                {
                    match f.as_str() {
                        "width" => {
                            if let Some(w) = value.as_f64() {
                                let w_f32 = RustDoc::canonical_coord(w) as f32;
                                if w_f32.is_finite() {
                                    Arc::make_mut(&mut t.glyph).layers[*l].width =
                                        if w_f32 == 0.0 { 0.0 } else { w_f32 };
                                    return true;
                                }
                            }
                        }
                        "offset" => {
                            if let Some(off) = value.as_f64() {
                                if off.is_finite() {
                                    let layer = &mut Arc::make_mut(&mut t.glyph).layers[*l];
                                    if crate::metrics::set_drawing_offset(layer, off) {
                                        return true;
                                    }
                                }
                            }
                        }
                        "shapes" => {
                            if let Some(arr) = value.as_array() {
                                if let Ok(shapes) =
                                    <Vec<babelfont::Shape> as serde::Deserialize>::deserialize(&value)
                                {
                                    if shapes.iter().all(is_non_opaque_shape) {
                                        if shapes_have_explicit_smooth(arr).1 {
                                            t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                                        }
                                        Arc::make_mut(&mut t.glyph).layers[*l].shapes = shapes;
                                        return true;
                                    }
                                }
                            }
                        }
                        "anchors" => {
                            if value.is_array() {
                                if let Ok(anchors) =
                                    <Vec<babelfont::Anchor> as serde::Deserialize>::deserialize(&value)
                                {
                                    t.json_flags |= FLAG_EMIT_EMPTY_ANCHORS;
                                    Arc::make_mut(&mut t.glyph).layers[*l].anchors = anchors;
                                    return true;
                                }
                            }
                        }
                        "guides" => {
                            if let Some(arr) = value.as_array() {
                                if !guides_array_has_legacy_shape(arr) {
                                    if let Ok(guides) =
                                        <Vec<babelfont::Guide> as serde::Deserialize>::deserialize(
                                            &value,
                                        )
                                    {
                                        t.json_flags |= FLAG_EMIT_EMPTY_GUIDES;
                                        Arc::make_mut(&mut t.glyph).layers[*l].guides = guides;
                                        return true;
                                    }
                                }
                            }
                        }
                        "format_specific" => {
                            if value.is_object() {
                                // CW-89: Drop old `format_specific` before moving `value` by value.
                                std::mem::take(
                                    &mut Arc::make_mut(&mut t.glyph).layers[*l].format_specific,
                                );
                                let fs = serde_json::from_value::<babelfont::FormatSpecific>(value)
                                    .expect("validated JSON object converts to FormatSpecific");
                                t.json_flags |= FLAG_EMIT_EMPTY_LAYER_FORMAT_SPECIFIC;
                                Arc::make_mut(&mut t.glyph).layers[*l].format_specific = fs;
                                return true;
                            }
                        }
                        "name" => match value {
                            Value::String(s) => {
                                Arc::make_mut(&mut t.glyph).layers[*l].name = Some(s);
                                return true;
                            }
                            Value::Null => {
                                Arc::make_mut(&mut t.glyph).layers[*l].name = None;
                                return true;
                            }
                            _ => {}
                        },
                        "id" => match value {
                            Value::String(s) => {
                                Arc::make_mut(&mut t.glyph).layers[*l].id = Some(s);
                                return true;
                            }
                            Value::Null => {
                                Arc::make_mut(&mut t.glyph).layers[*l].id = None;
                                return true;
                            }
                            _ => {}
                        },
                        "background_layer_id" => match value {
                            Value::String(s) => {
                                Arc::make_mut(&mut t.glyph).layers[*l].background_layer_id =
                                    Some(s);
                                return true;
                            }
                            Value::Null => {
                                Arc::make_mut(&mut t.glyph).layers[*l].background_layer_id = None;
                                return true;
                            }
                            _ => {}
                        },
                        _ => {}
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
                            <babelfont::Shape as serde::Deserialize>::deserialize(&value)
                        {
                            if is_non_opaque_shape(&shape) {
                                if value
                                    .get("nodes")
                                    .and_then(Value::as_array)
                                    .is_some_and(|nodes| nodes_have_explicit_smooth(nodes).1)
                                {
                                    t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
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
                                <Vec<babelfont::Node> as serde::Deserialize>::deserialize(&value)
                            {
                                if nodes_have_explicit_smooth(arr).1 {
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
                        match nf.as_str() {
                            "x" => {
                                if let Some(v) = value.as_f64() {
                                    if let babelfont::Shape::Path(p) =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                    {
                                        p.nodes[*ni].x = RustDoc::canonical_coord(v);
                                        return true;
                                    }
                                }
                            }
                            "y" => {
                                if let Some(v) = value.as_f64() {
                                    if let babelfont::Shape::Path(p) =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                    {
                                        p.nodes[*ni].y = RustDoc::canonical_coord(v);
                                        return true;
                                    }
                                }
                            }
                            "smooth" => {
                                if let Some(b) = value.as_bool() {
                                    if let babelfont::Shape::Path(p) =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                    {
                                        p.nodes[*ni].smooth = b;
                                        return true;
                                    }
                                }
                            }
                            "id" => {
                                if let Some(s) = value.as_str() {
                                    if let babelfont::Shape::Path(p) =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                    {
                                        p.nodes[*ni].id = Some(s.to_string());
                                        return true;
                                    }
                                }
                            }
                            "nodetype" => {
                                if let Ok(nt) =
                                    <babelfont::NodeType as serde::Deserialize>::deserialize(&value)
                                {
                                    if let babelfont::Shape::Path(p) =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                    {
                                        p.nodes[*ni].nodetype = nt;
                                        return true;
                                    }
                                }
                            }
                            "format_specific" => {
                                if value.is_object() {
                                    if let babelfont::Shape::Path(p) =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                    {
                                        std::mem::take(&mut p.nodes[*ni].format_specific);
                                        p.nodes[*ni].format_specific =
                                            serde_json::from_value::<babelfont::FormatSpecific>(
                                                value,
                                            )
                                            .expect(
                                                "validated JSON object converts to FormatSpecific",
                                            );
                                        return true;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(a), PathSeg::Index(ai), PathSeg::Key(af)]
                    if k == "layers" && a == "anchors" =>
                {
                    if *l < t.glyph.layers.len() && *ai < t.glyph.layers[*l].anchors.len() {
                        match af.as_str() {
                            "x" => {
                                if let Some(v) = value.as_f64() {
                                    Arc::make_mut(&mut t.glyph).layers[*l].anchors[*ai].x =
                                        RustDoc::canonical_coord(v);
                                    return true;
                                }
                            }
                            "y" => {
                                if let Some(v) = value.as_f64() {
                                    Arc::make_mut(&mut t.glyph).layers[*l].anchors[*ai].y =
                                        RustDoc::canonical_coord(v);
                                    return true;
                                }
                            }
                            "name" => {
                                if let Some(s) = value.as_str() {
                                    Arc::make_mut(&mut t.glyph).layers[*l].anchors[*ai].name =
                                        s.to_string();
                                    return true;
                                }
                            }
                            "id" => {
                                if let Some(s) = value.as_str() {
                                    Arc::make_mut(&mut t.glyph).layers[*l].anchors[*ai].id =
                                        Some(s.to_string());
                                    return true;
                                }
                            }
                            "format_specific" => {
                                if value.is_object() {
                                    let anchor =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].anchors[*ai];
                                    std::mem::take(&mut anchor.format_specific);
                                    anchor.format_specific =
                                        serde_json::from_value::<babelfont::FormatSpecific>(value)
                                            .expect(
                                                "validated JSON object converts to FormatSpecific",
                                            );
                                    return true;
                                }
                            }
                            _ => {}
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(f)]
                    if k == "layers" && s == "shapes" =>
                {
                    match f.as_str() {
                        "transform" => {
                            if matches!(
                                t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                                Some(babelfont::Shape::Component(_))
                            ) {
                                if let Ok(decomposed) =
                                    <babelfont::DecomposedAffine as serde::Deserialize>::deserialize(
                                        &value,
                                    )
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
                        "closed" => {
                            if let Some(b) = value.as_bool() {
                                if matches!(
                                    t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                                    Some(babelfont::Shape::Path(_))
                                ) {
                                    if let babelfont::Shape::Path(p) =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                    {
                                        p.closed = b;
                                        return true;
                                    }
                                }
                            }
                        }
                        "reference" => {
                            if let Value::String(ref_name) = value {
                                if matches!(
                                    t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                                    Some(babelfont::Shape::Component(_))
                                ) {
                                    if let babelfont::Shape::Component(c) =
                                        &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                                    {
                                        c.reference = SmolStr::new(ref_name);
                                        return true;
                                    }
                                }
                                value = Value::String(ref_name);
                            }
                        }
                        "format_specific" => {
                            if value.is_object()
                                && matches!(
                                    t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                                    Some(
                                        babelfont::Shape::Path(_) | babelfont::Shape::Component(_)
                                    )
                                )
                            {
                                match &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si] {
                                    babelfont::Shape::Path(p) => {
                                        std::mem::take(&mut p.format_specific);
                                        p.format_specific =
                                            serde_json::from_value::<babelfont::FormatSpecific>(
                                                value,
                                            )
                                            .expect(
                                                "validated JSON object converts to FormatSpecific",
                                            );
                                        return true;
                                    }
                                    babelfont::Shape::Component(c) => {
                                        std::mem::take(&mut c.format_specific);
                                        c.format_specific =
                                            serde_json::from_value::<babelfont::FormatSpecific>(
                                                value,
                                            )
                                            .expect(
                                                "validated JSON object converts to FormatSpecific",
                                            );
                                        return true;
                                    }
                                    babelfont::Shape::FormatSpecific(_) => {}
                                }
                            }
                        }
                        _ => {}
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(fs), PathSeg::Key(fk)]
                    if k == "layers" && s == "shapes" && fs == "format_specific" =>
                {
                    if matches!(
                        t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                        Some(babelfont::Shape::Path(_) | babelfont::Shape::Component(_))
                    ) {
                        match &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si] {
                            babelfont::Shape::Path(p) => {
                                p.format_specific.insert(fk.clone(), value);
                                return true;
                            }
                            babelfont::Shape::Component(c) => {
                                c.format_specific.insert(fk.clone(), value);
                                return true;
                            }
                            babelfont::Shape::FormatSpecific(_) => {}
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s), PathSeg::Index(si), PathSeg::Key(n), PathSeg::Index(ni), PathSeg::Key(fs), PathSeg::Key(fk)]
                    if k == "layers"
                        && s == "shapes"
                        && n == "nodes"
                        && fs == "format_specific" =>
                {
                    if matches!(
                        t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                        Some(babelfont::Shape::Path(p)) if *ni < p.nodes.len()
                    ) {
                        if let babelfont::Shape::Path(p) =
                            &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                        {
                            p.nodes[*ni].format_specific.insert(fk.clone(), value);
                            return true;
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(a), PathSeg::Index(ai), PathSeg::Key(fs), PathSeg::Key(fk)]
                    if k == "layers" && a == "anchors" && fs == "format_specific" =>
                {
                    if t.glyph
                        .layers
                        .get(*l)
                        .is_some_and(|ly| *ai < ly.anchors.len())
                    {
                        Arc::make_mut(&mut t.glyph).layers[*l].anchors[*ai]
                            .format_specific
                            .insert(fk.clone(), value);
                        return true;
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
            // CW-210: In-place typed fast paths for `format_specific` key deletion
            // (avoids cloning the entire glyph via `t.to_value()` + `GlyphSlot::from_value`).
            match sub {
                [PathSeg::Key(fs), PathSeg::Key(k)] if fs == "format_specific" => {
                    if !t.glyph.format_specific.contains_key(k.as_str()) {
                        return false;
                    }
                    return Arc::make_mut(&mut t.glyph)
                        .format_specific
                        .remove(k.as_str())
                        .is_some();
                }
                [PathSeg::Key(layers), PathSeg::Index(l), PathSeg::Key(fs), PathSeg::Key(k)]
                    if layers == "layers" && fs == "format_specific" =>
                {
                    if *l >= t.glyph.layers.len()
                        || !t.glyph.layers[*l].format_specific.contains_key(k.as_str())
                    {
                        return false;
                    }
                    return Arc::make_mut(&mut t.glyph).layers[*l]
                        .format_specific
                        .remove(k.as_str())
                        .is_some();
                }
                [PathSeg::Key(layers), PathSeg::Index(l), PathSeg::Key(shapes), PathSeg::Index(s), PathSeg::Key(fs), PathSeg::Key(k)]
                    if layers == "layers" && shapes == "shapes" && fs == "format_specific" =>
                {
                    let has_key = t
                        .glyph
                        .layers
                        .get(*l)
                        .and_then(|layer| layer.shapes.get(*s))
                        .is_some_and(|shape| match shape {
                            babelfont::Shape::Path(p) => p.format_specific.contains_key(k.as_str()),
                            babelfont::Shape::Component(c) => {
                                c.format_specific.contains_key(k.as_str())
                            }
                            babelfont::Shape::FormatSpecific(_) => false,
                        });
                    if !has_key {
                        return false;
                    }
                    return match &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*s] {
                        babelfont::Shape::Path(p) => p.format_specific.remove(k.as_str()).is_some(),
                        babelfont::Shape::Component(c) => {
                            c.format_specific.remove(k.as_str()).is_some()
                        }
                        babelfont::Shape::FormatSpecific(_) => false,
                    };
                }
                // CW-288: Typed in-place delete fast paths for optional layer fields,
                // anchor `format_specific`, and node `format_specific`.
                [PathSeg::Key(layers), PathSeg::Index(l), PathSeg::Key(field)]
                    if layers == "layers" && *l < t.glyph.layers.len() =>
                {
                    match field.as_str() {
                        "background_layer_id" => {
                            if t.glyph.layers[*l].background_layer_id.is_none() {
                                return false;
                            }
                            Arc::make_mut(&mut t.glyph).layers[*l].background_layer_id = None;
                            return true;
                        }
                        "location" => {
                            if t.glyph.layers[*l].location.is_none() {
                                return false;
                            }
                            Arc::make_mut(&mut t.glyph).layers[*l].location = None;
                            return true;
                        }
                        "smart_component_location" => {
                            if t.glyph.layers[*l].smart_component_location.is_empty() {
                                return false;
                            }
                            Arc::make_mut(&mut t.glyph).layers[*l]
                                .smart_component_location
                                .clear();
                            return true;
                        }
                        _ => {}
                    }
                }
                [PathSeg::Key(layers), PathSeg::Index(l), PathSeg::Key(anchors), PathSeg::Index(a), PathSeg::Key(fs), PathSeg::Key(k)]
                    if layers == "layers" && anchors == "anchors" && fs == "format_specific" =>
                {
                    let has_key = t
                        .glyph
                        .layers
                        .get(*l)
                        .and_then(|ly| ly.anchors.get(*a))
                        .is_some_and(|an| an.format_specific.contains_key(k.as_str()));
                    if !has_key {
                        return false;
                    }
                    return Arc::make_mut(&mut t.glyph).layers[*l].anchors[*a]
                        .format_specific
                        .remove(k.as_str())
                        .is_some();
                }
                [PathSeg::Key(layers), PathSeg::Index(l), PathSeg::Key(shapes), PathSeg::Index(s), PathSeg::Key(nodes), PathSeg::Index(n), PathSeg::Key(fs), PathSeg::Key(k)]
                    if layers == "layers"
                        && shapes == "shapes"
                        && nodes == "nodes"
                        && fs == "format_specific" =>
                {
                    let has_key = t
                        .glyph
                        .layers
                        .get(*l)
                        .and_then(|ly| ly.shapes.get(*s))
                        .is_some_and(|sh| match sh {
                            babelfont::Shape::Path(p) => p
                                .nodes
                                .get(*n)
                                .is_some_and(|nd| nd.format_specific.contains_key(k.as_str())),
                            _ => false,
                        });
                    if !has_key {
                        return false;
                    }
                    return match &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*s] {
                        babelfont::Shape::Path(p) => {
                            p.nodes[*n].format_specific.remove(k.as_str()).is_some()
                        }
                        _ => false,
                    };
                }
                _ => {}
            }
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

fn push_glyph_slot_array(slot: &mut GlyphSlot, sub: &[PathSeg], mut value: Value) -> i32 {
    match slot {
        GlyphSlot::Raw(v) => {
            if matches!(sub, [PathSeg::Key(k)] if k == "layers") {
                strip_zero_layer_offset(&mut value);
            }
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
            // CW-283: Typed in-place push fast paths avoiding full glyph JSON round-trip.
            match sub {
                [PathSeg::Key(k)] if k == "codepoints" => {
                    if let Some(cp) = value.as_u64().and_then(|n| u32::try_from(n).ok()) {
                        let g = Arc::make_mut(&mut t.glyph);
                        g.codepoints.push(cp);
                        return g.codepoints.len() as i32;
                    }
                }
                [PathSeg::Key(k)] if k == "layers" => {
                    if let Some(lo) = value.as_object() {
                        let offset_opt = lo.get("offset");
                        let offset_ok = match offset_opt {
                            None => true,
                            Some(v) => v.as_f64().is_some_and(f64::is_finite),
                        };
                        if offset_ok
                            && !guides_have_legacy_shape(lo)
                            && !lo.keys().any(|key| !is_known_babelfont_layer_key(key))
                        {
                            if let Ok(mut layer) =
                                <babelfont::Layer as serde::Deserialize>::deserialize(&value)
                            {
                                if layer.shapes.iter().all(is_non_opaque_shape) {
                                    if let Some(off_val) = offset_opt.and_then(Value::as_f64) {
                                        crate::metrics::set_drawing_offset(&mut layer, off_val);
                                    }
                                    update_layer_json_flags(lo, &mut t.json_flags);
                                    let g = Arc::make_mut(&mut t.glyph);
                                    g.layers.push(layer);
                                    return g.layers.len() as i32;
                                }
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s)]
                    if k == "layers" && s == "shapes" =>
                {
                    if *l < t.glyph.layers.len() {
                        if let Ok(shape) =
                            <babelfont::Shape as serde::Deserialize>::deserialize(&value)
                        {
                            if is_non_opaque_shape(&shape) {
                                if value
                                    .get("nodes")
                                    .and_then(Value::as_array)
                                    .is_some_and(|nodes| nodes_have_explicit_smooth(nodes).1)
                                {
                                    t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                                }
                                let shapes = &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes;
                                shapes.push(shape);
                                return shapes.len() as i32;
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
                        if let Ok(node) =
                            <babelfont::Node as serde::Deserialize>::deserialize(&value)
                        {
                            if value.get("smooth").is_some() {
                                t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                            }
                            if let babelfont::Shape::Path(p) =
                                &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                            {
                                p.nodes.push(node);
                                return p.nodes.len() as i32;
                            }
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s)]
                    if k == "layers" && s == "anchors" =>
                {
                    if *l < t.glyph.layers.len() {
                        if let Ok(anchor) =
                            <babelfont::Anchor as serde::Deserialize>::deserialize(&value)
                        {
                            let anchors = &mut Arc::make_mut(&mut t.glyph).layers[*l].anchors;
                            anchors.push(anchor);
                            return anchors.len() as i32;
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(s)]
                    if k == "layers" && s == "guides" =>
                {
                    if *l < t.glyph.layers.len()
                        && !value.as_object().is_some_and(|go| {
                            go.contains_key("angle")
                                || go.get("pos").is_some_and(Value::is_array)
                        })
                    {
                        if let Ok(guide) =
                            <babelfont::Guide as serde::Deserialize>::deserialize(&value)
                        {
                            let guides = &mut Arc::make_mut(&mut t.glyph).layers[*l].guides;
                            guides.push(guide);
                            return guides.len() as i32;
                        }
                    }
                }
                _ => {}
            }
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
    mut items: Vec<Value>,
    collect_removed: bool,
) -> Option<Vec<Value>> {
    match slot {
        GlyphSlot::Raw(v) => {
            if matches!(sub, [PathSeg::Key(k)] if k == "layers") {
                for item in &mut items {
                    strip_zero_layer_offset(item);
                }
            }
            let mut cur = Arc::make_mut(v);
            for seg in sub {
                cur = step_mut(cur, seg)?;
            }
            let arr = cur.as_array_mut()?;
            let s = start.min(arr.len());
            let end = s.saturating_add(delete_count).min(arr.len());
            if collect_removed {
                Some(arr.splice(s..end, items).collect())
            } else {
                drop(arr.splice(s..end, items));
                Some(Vec::new())
            }
        }
        GlyphSlot::Typed(t) => {
            // CW-210 / CW-288: Typed in-place splice fast paths avoiding full glyph JSON round-trip.
            match sub {
                [PathSeg::Key(k)] if k == "layers" => {
                    let mut parsed_layers = Vec::with_capacity(items.len());
                    let mut all_valid = true;
                    let mut flags_delta = t.json_flags;
                    for item in &items {
                        let Some(lo) = item.as_object() else {
                            all_valid = false;
                            break;
                        };
                        let offset_opt = lo.get("offset");
                        let offset_ok = match offset_opt {
                            None => true,
                            Some(v) => v.as_f64().is_some_and(f64::is_finite),
                        };
                        if !offset_ok
                            || guides_have_legacy_shape(lo)
                            || lo.keys().any(|key| !is_known_babelfont_layer_key(key))
                        {
                            all_valid = false;
                            break;
                        }
                        match <babelfont::Layer as serde::Deserialize>::deserialize(item) {
                            Ok(mut layer) if layer.shapes.iter().all(is_non_opaque_shape) => {
                                if let Some(off_val) = offset_opt.and_then(Value::as_f64) {
                                    crate::metrics::set_drawing_offset(&mut layer, off_val);
                                }
                                update_layer_json_flags(lo, &mut flags_delta);
                                parsed_layers.push(layer);
                            }
                            _ => {
                                all_valid = false;
                                break;
                            }
                        }
                    }
                    if all_valid {
                        t.json_flags = flags_delta;
                        let g = Arc::make_mut(&mut t.glyph);
                        let s = start.min(g.layers.len());
                        let end = s.saturating_add(delete_count).min(g.layers.len());
                        let removed = if collect_removed {
                            g.layers
                                .splice(s..end, parsed_layers)
                                .map(|ly| {
                                    serde_json::to_value(TypedLayerSer(&ly, t.json_flags))
                                        .unwrap_or(Value::Null)
                                })
                                .collect()
                        } else {
                            drop(g.layers.splice(s..end, parsed_layers));
                            Vec::new()
                        };
                        return Some(removed);
                    }
                }
                [PathSeg::Key(k)] if k == "codepoints" => {
                    let mut parsed_cps = Vec::with_capacity(items.len());
                    let mut all_valid = true;
                    for item in &items {
                        if let Some(cp) = item.as_u64().and_then(|n| u32::try_from(n).ok()) {
                            parsed_cps.push(cp);
                        } else {
                            all_valid = false;
                            break;
                        }
                    }
                    if all_valid {
                        let g = Arc::make_mut(&mut t.glyph);
                        let s = start.min(g.codepoints.len());
                        let end = s.saturating_add(delete_count).min(g.codepoints.len());
                        let removed = if collect_removed {
                            g.codepoints
                                .splice(s..end, parsed_cps)
                                .map(Value::from)
                                .collect()
                        } else {
                            drop(g.codepoints.splice(s..end, parsed_cps));
                            Vec::new()
                        };
                        return Some(removed);
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(sf)]
                    if k == "layers" && sf == "shapes" && *l < t.glyph.layers.len() =>
                {
                    let mut parsed_shapes = Vec::with_capacity(items.len());
                    let mut all_valid = true;
                    let mut emit_smooth = false;
                    for item in &items {
                        match <babelfont::Shape as serde::Deserialize>::deserialize(item) {
                            Ok(shape) if is_non_opaque_shape(&shape) => {
                                if item
                                    .get("nodes")
                                    .and_then(Value::as_array)
                                    .is_some_and(|nodes| nodes_have_explicit_smooth(nodes).1)
                                {
                                    emit_smooth = true;
                                }
                                parsed_shapes.push(shape);
                            }
                            _ => {
                                all_valid = false;
                                break;
                            }
                        }
                    }
                    if all_valid {
                        if emit_smooth {
                            t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                        }
                        let emit_smooth_false = (t.json_flags & FLAG_EMIT_SMOOTH_FALSE) != 0;
                        let shapes = &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes;
                        let s = start.min(shapes.len());
                        let end = s.saturating_add(delete_count).min(shapes.len());
                        let removed = if collect_removed {
                            shapes
                                .splice(s..end, parsed_shapes)
                                .map(|sh| {
                                    serde_json::to_value(TypedShapeSer(&sh, emit_smooth_false))
                                        .unwrap_or(Value::Null)
                                })
                                .collect()
                        } else {
                            drop(shapes.splice(s..end, parsed_shapes));
                            Vec::new()
                        };
                        return Some(removed);
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(sf), PathSeg::Index(si), PathSeg::Key(nf)]
                    if k == "layers"
                        && sf == "shapes"
                        && nf == "nodes"
                        && matches!(
                            t.glyph.layers.get(*l).and_then(|ly| ly.shapes.get(*si)),
                            Some(babelfont::Shape::Path(_))
                        ) =>
                {
                    let mut parsed_nodes = Vec::with_capacity(items.len());
                    let mut all_valid = true;
                    let mut emit_smooth = false;
                    for item in &items {
                        match <babelfont::Node as serde::Deserialize>::deserialize(item) {
                            Ok(node) => {
                                if item.get("smooth").is_some() {
                                    emit_smooth = true;
                                }
                                parsed_nodes.push(node);
                            }
                            Err(_) => {
                                all_valid = false;
                                break;
                            }
                        }
                    }
                    if all_valid {
                        if emit_smooth {
                            t.json_flags |= FLAG_EMIT_SMOOTH_FALSE;
                        }
                        let emit_smooth_false = (t.json_flags & FLAG_EMIT_SMOOTH_FALSE) != 0;
                        if let babelfont::Shape::Path(p) =
                            &mut Arc::make_mut(&mut t.glyph).layers[*l].shapes[*si]
                        {
                            let s = start.min(p.nodes.len());
                            let end = s.saturating_add(delete_count).min(p.nodes.len());
                            let removed = if collect_removed {
                                p.nodes
                                    .splice(s..end, parsed_nodes)
                                    .map(|nd| {
                                        serde_json::to_value(TypedNodeSer(&nd, emit_smooth_false))
                                            .unwrap_or(Value::Null)
                                    })
                                    .collect()
                            } else {
                                drop(p.nodes.splice(s..end, parsed_nodes));
                                Vec::new()
                            };
                            return Some(removed);
                        }
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(af)]
                    if k == "layers" && af == "anchors" && *l < t.glyph.layers.len() =>
                {
                    let mut parsed_anchors = Vec::with_capacity(items.len());
                    let mut all_valid = true;
                    for item in &items {
                        match <babelfont::Anchor as serde::Deserialize>::deserialize(item) {
                            Ok(anchor) => parsed_anchors.push(anchor),
                            Err(_) => {
                                all_valid = false;
                                break;
                            }
                        }
                    }
                    if all_valid {
                        let anchors = &mut Arc::make_mut(&mut t.glyph).layers[*l].anchors;
                        let s = start.min(anchors.len());
                        let end = s.saturating_add(delete_count).min(anchors.len());
                        let removed = if collect_removed {
                            anchors
                                .splice(s..end, parsed_anchors)
                                .map(|an| serde_json::to_value(an).unwrap_or(Value::Null))
                                .collect()
                        } else {
                            drop(anchors.splice(s..end, parsed_anchors));
                            Vec::new()
                        };
                        return Some(removed);
                    }
                }
                [PathSeg::Key(k), PathSeg::Index(l), PathSeg::Key(gf)]
                    if k == "layers" && gf == "guides" && *l < t.glyph.layers.len() =>
                {
                    let mut parsed_guides = Vec::with_capacity(items.len());
                    let mut all_valid = true;
                    for item in &items {
                        if item.as_object().is_some_and(|go| {
                            go.contains_key("angle")
                                || go.get("pos").is_some_and(Value::is_array)
                        }) {
                            all_valid = false;
                            break;
                        }
                        match <babelfont::Guide as serde::Deserialize>::deserialize(item) {
                            Ok(guide) => parsed_guides.push(guide),
                            Err(_) => {
                                all_valid = false;
                                break;
                            }
                        }
                    }
                    if all_valid {
                        let guides = &mut Arc::make_mut(&mut t.glyph).layers[*l].guides;
                        let s = start.min(guides.len());
                        let end = s.saturating_add(delete_count).min(guides.len());
                        let removed = if collect_removed {
                            guides
                                .splice(s..end, parsed_guides)
                                .map(|gd| serde_json::to_value(gd).unwrap_or(Value::Null))
                                .collect()
                        } else {
                            drop(guides.splice(s..end, parsed_guides));
                            Vec::new()
                        };
                        return Some(removed);
                    }
                }
                _ => {}
            }
            let mut val = t.to_value();
            let mut cur = &mut val;
            for seg in sub {
                cur = step_mut(cur, seg)?;
            }
            let arr = cur.as_array_mut()?;
            let s = start.min(arr.len());
            let end = s.saturating_add(delete_count).min(arr.len());
            let removed: Vec<Value> = if collect_removed {
                arr.splice(s..end, items).collect()
            } else {
                drop(arr.splice(s..end, items));
                Vec::new()
            };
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

fn accumulate_points_bounds(
    pts: &[(kurbo::Point, bool)],
    closed: bool,
    bounds: &mut Option<kurbo::Rect>,
) {
    use kurbo::{CubicBez, Line, Point, QuadBez, Shape as KurboShape};

    if pts.is_empty() {
        return;
    }
    let first_on = pts.iter().position(|&(_, is_off)| !is_off);
    let Some(start_idx) = first_on else {
        for &(p, _) in pts {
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
        let (pt, is_off) = pts[(start_idx + step) % n];
        if is_off {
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

fn accumulate_typed_path_bounds(
    path: &babelfont::Path,
    transform: kurbo::Affine,
    bounds: &mut Option<kurbo::Rect>,
) {
    if let Some(expanded) = crate::pen::expand_pen_path(path) {
        for exp in &expanded {
            accumulate_typed_path_bounds(exp, transform, bounds);
        }
        return;
    }
    if path.nodes.is_empty() {
        return;
    }
    let mut pts: Vec<(kurbo::Point, bool)> = Vec::with_capacity(path.nodes.len());
    for n in &path.nodes {
        if !n.x.is_finite() || !n.y.is_finite() {
            continue;
        }
        let is_off = matches!(n.nodetype, babelfont::NodeType::OffCurve);
        pts.push((transform * kurbo::Point::new(n.x, n.y), is_off));
    }
    accumulate_points_bounds(&pts, path.closed, bounds);
}

fn build_station_index_map(masters: &[Value]) -> HashMap<&str, usize> {
    let mut map = HashMap::with_capacity(masters.len());
    for (idx, m) in masters.iter().enumerate() {
        if let Some(id) = m.get("id").and_then(Value::as_str) {
            map.entry(id).or_insert(idx);
        }
    }
    map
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
        let read_f64_pair = |key: &str, default: f64| -> (f64, f64) {
            let arr = obj.get(key).and_then(Value::as_array);
            (
                arr.and_then(|a| a.first())
                    .and_then(Value::as_f64)
                    .unwrap_or(default),
                arr.and_then(|a| a.get(1))
                    .and_then(Value::as_f64)
                    .unwrap_or(default),
            )
        };
        let translation = read_f64_pair("translation", 0.0);
        let scale = read_f64_pair("scale", 1.0);
        let rot = obj.get("rotation").and_then(Value::as_f64).unwrap_or(0.0);
        let skew = read_f64_pair("skew", 0.0);
        let decomposed = babelfont::DecomposedAffine {
            translation,
            scale,
            rotation: rot,
            skew,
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
    if let Some(expanded) = crate::pen::expand_pen_path_json_value(path_obj) {
        for contour in &expanded {
            let mut pts: Vec<(kurbo::Point, bool)> = Vec::with_capacity(contour.nodes.len());
            for n in &contour.nodes {
                if !n.x.is_finite() || !n.y.is_finite() {
                    continue;
                }
                let is_off = n.nodetype == "OffCurve" || n.nodetype == "o";
                pts.push((transform * kurbo::Point::new(n.x, n.y), is_off));
            }
            accumulate_points_bounds(&pts, contour.closed, bounds);
        }
        return;
    }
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

    let mut pts: Vec<(kurbo::Point, bool)> = Vec::with_capacity(nodes.len());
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
        let is_off = matches!(
            n.get("nodetype").and_then(Value::as_str),
            Some("OffCurve" | "offcurve")
        );
        pts.push((transform * kurbo::Point::new(x, y), is_off));
    }
    accumulate_points_bounds(&pts, closed, bounds);
}

pub fn normalize_babelfont_feature_code(features: &mut Value) {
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

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlyphDiffEntry {
    pub name: String,
    pub before_index: Option<usize>,
    pub after_index: Option<usize>,
}

/// Capability-token write guard that restricts mutations and closes to an
/// explicit allowlist of sandbox handles while untrusted/sandboxed code runs.
#[derive(Debug, Clone)]
struct SandboxWriteGuard {
    token: String,
    allowed_handles: HashSet<u32>,
}

#[derive(Default)]
pub struct RustDocStore {
    next_id: u32,
    docs: HashMap<u32, RustDoc>,
    sandbox_guard: Option<SandboxWriteGuard>,
}

impl RustDocStore {
    pub fn new() -> Self {
        Self {
            next_id: 1,
            docs: HashMap::new(),
            sandbox_guard: None,
        }
    }

    /// Enter sandbox write-guard mode. While active, only `allowed_handle` (and
    /// any new handles created by `copy_doc` or `open_*` during the guard) may
    /// be mutated or closed. Exiting requires the exact same non-empty `token`.
    pub fn enter_sandbox_write_guard(
        &mut self,
        allowed_handle: u32,
        token: String,
    ) -> Result<(), String> {
        if token.is_empty() {
            return Err("Sandbox write guard token must not be empty.".to_string());
        }
        if self.sandbox_guard.is_some() {
            return Err("Sandbox write guard is already active.".to_string());
        }
        if !self.docs.contains_key(&allowed_handle) {
            return Err(format!("DocHandle {allowed_handle} not found"));
        }
        let mut allowed_handles = HashSet::new();
        allowed_handles.insert(allowed_handle);
        self.sandbox_guard = Some(SandboxWriteGuard {
            token,
            allowed_handles,
        });
        Ok(())
    }

    /// Exit sandbox write-guard mode. Fails unless `token` matches the active guard.
    pub fn exit_sandbox_write_guard(&mut self, token: &str) -> Result<(), String> {
        let Some(ref guard) = self.sandbox_guard else {
            return Err("Sandbox write guard is not active.".to_string());
        };
        if guard.token != token {
            return Err("Invalid sandbox write guard token.".to_string());
        }
        self.sandbox_guard = None;
        Ok(())
    }

    pub fn is_sandbox_guard_active(&self) -> bool {
        self.sandbox_guard.is_some()
    }

    pub fn is_handle_writable(&self, handle: u32) -> bool {
        match &self.sandbox_guard {
            None => true,
            Some(guard) => guard.allowed_handles.contains(&handle),
        }
    }

    pub fn assert_handle_writable(&self, handle: u32) -> Result<(), String> {
        if self.is_handle_writable(handle) {
            Ok(())
        } else {
            Err("Font editing is locked by the sandbox write guard.".to_string())
        }
    }

    pub fn open_json(&mut self, json: &str) -> Result<u32, String> {
        let doc = RustDoc::from_json_str(json)?;
        Ok(self.insert_doc(doc))
    }

    pub fn open_value(&mut self, value: Value) -> Result<u32, String> {
        let doc = RustDoc::from_value(value)?;
        Ok(self.insert_doc(doc))
    }

    pub fn insert_doc(&mut self, doc: RustDoc) -> u32 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        self.docs.insert(id, doc);
        if let Some(ref mut guard) = self.sandbox_guard {
            guard.allowed_handles.insert(id);
        }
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
        if !self.is_handle_writable(handle) {
            return false;
        }
        if let Some(ref mut guard) = self.sandbox_guard {
            guard.allowed_handles.remove(&handle);
        }
        self.docs.remove(&handle).is_some()
    }

    pub fn get(&self, handle: u32) -> Option<&RustDoc> {
        self.docs.get(&handle)
    }

    pub fn get_mut(&mut self, handle: u32) -> Option<&mut RustDoc> {
        if !self.is_handle_writable(handle) {
            return None;
        }
        self.docs.get_mut(&handle)
    }

    /// Execute a purely read-only `FontLayer` query against `handle` even while
    /// the sandbox write guard is active. Only lazy read caches on `RustDoc`
    /// (`cached_header` / `cached_shared`) may be populated; the closure only
    /// receives an immutable `&FontLayer`.
    pub fn with_layer_read<R>(
        &mut self,
        handle: u32,
        f: impl FnOnce(&FontLayer) -> R,
    ) -> Result<Option<R>, String> {
        let Some(doc) = self.docs.get_mut(&handle) else {
            return Ok(None);
        };
        doc.with_layer(f).map(Some)
    }

    /// PM-298: O(|glyphs|) pointer-identity diff between two CoW `RustDoc` snapshots.
    /// Returns only glyphs that were added, removed, or whose underlying `Arc` differs
    /// (`!GlyphSlot::ptr_eq`), with zero JSON serialization of untouched glyphs.
    pub fn diff_changed_glyph_names(
        &self,
        before_handle: u32,
        after_handle: u32,
    ) -> Result<Vec<GlyphDiffEntry>, String> {
        let before = self
            .docs
            .get(&before_handle)
            .ok_or_else(|| format!("DocHandle {before_handle} not found"))?;
        let after = self
            .docs
            .get(&after_handle)
            .ok_or_else(|| format!("DocHandle {after_handle} not found"))?;
        let mut out = Vec::new();
        for (after_idx, slot) in after.glyphs.iter().enumerate() {
            let Some(name) = slot.name() else {
                continue;
            };
            match before.glyph_index.get(name).copied() {
                Some(before_idx) => {
                    if !before.glyphs[before_idx].ptr_eq(slot) {
                        out.push(GlyphDiffEntry {
                            name: name.to_string(),
                            before_index: Some(before_idx),
                            after_index: Some(after_idx),
                        });
                    }
                }
                None => {
                    out.push(GlyphDiffEntry {
                        name: name.to_string(),
                        before_index: None,
                        after_index: Some(after_idx),
                    });
                }
            }
        }
        for (before_idx, slot) in before.glyphs.iter().enumerate() {
            let Some(name) = slot.name() else {
                continue;
            };
            if !after.glyph_index.contains_key(name) {
                out.push(GlyphDiffEntry {
                    name: name.to_string(),
                    before_index: Some(before_idx),
                    after_index: None,
                });
            }
        }
        Ok(out)
    }
}

impl crate::FontDomainStore for RustDoc {
    fn with_font_layer<R>(&mut self, f: impl FnOnce(&FontLayer) -> R) -> Result<R, String> {
        self.with_layer(f)
    }

    fn with_font_layer_mut<R>(
        &mut self,
        f: impl FnOnce(&mut FontLayer) -> R,
    ) -> Result<(R, Vec<SmolStr>), String> {
        self.with_layer_mut(f)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn font_domain_store_runs_identically_on_rust_doc_and_font_layer() {
        use crate::FontDomainStore;

        let font_json = r#"{
            "upm": 1000,
            "masters": [{"id": "m1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "l1",
                    "master": {"type": "DefaultForMaster", "master": "m1"},
                    "width": 500,
                    "shapes": [],
                    "anchors": [],
                    "format_specific": {"com.schriftgestalt.Glyphs.metricLeft": "=ghost"}
                }]
            }]
        }"#;

        fn resolve_via_store<S: FontDomainStore>(
            store: &mut S,
        ) -> crate::recomposition::MetricsKeyResolution {
            store
                .with_font_layer(|layer| {
                    let g = layer.get_glyph("a").unwrap();
                    let d = &g.layers[0];
                    crate::recomposition::resolve_metrics_key_detailed(
                        layer,
                        g,
                        d,
                        crate::metrics::SidebearingSide::Left,
                    )
                })
                .unwrap()
        }

        let mut rust_doc = RustDoc::from_json_str(font_json).unwrap();
        let res_doc = resolve_via_store(&mut rust_doc);

        let shared = rust_doc.to_shared_unified_arc().unwrap();
        let mut font_layer = FontLayer::from_shared(shared);
        let res_layer = resolve_via_store(&mut font_layer);

        assert_eq!(res_doc, res_layer);
        assert!(res_doc
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Unknown glyph reference"));
    }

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

    #[test]
    fn stage_a_with_layer_mut_cascades_zero_copy() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "masters": [{"id": "m1", "name": {"dflt": "Regular"}, "location": {}, "metrics": {}, "kerning": {}, "guides": []}],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "l-A",
                        "width": 600.0,
                        "master": {"type": "DefaultForMaster", "master": "m1"},
                        "shapes": [{
                            "closed": true,
                            "nodes": [
                                {"x": 50.0, "y": 0.0, "nodetype": "Line"},
                                {"x": 550.0, "y": 0.0, "nodetype": "Line"},
                                {"x": 300.0, "y": 700.0, "nodetype": "Line"}
                            ]
                        }],
                        "anchors": [{"name": "top", "x": 300.0, "y": 700.0}]
                    }]
                },
                {
                    "name": "acutecomb",
                    "category": "Mark",
                    "exported": true,
                    "layers": [{
                        "id": "l-ac",
                        "width": 0.0,
                        "master": {"type": "DefaultForMaster", "master": "m1"},
                        "shapes": [],
                        "anchors": [{"name": "_top", "x": 100.0, "y": 500.0}]
                    }]
                },
                {
                    "name": "Aacute",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "l-Aa",
                        "width": 600.0,
                        "master": {"type": "DefaultForMaster", "master": "m1"},
                        "shapes": [
                            {
                                "reference": "A",
                                "transform": {"translation": [0.0, 0.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "tcenter": [0.0, 0.0]},
                                "format_specific": {crate::metrics::COMPONENT_ALIGNMENT_KEY: 1}
                            },
                            {
                                "reference": "acutecomb",
                                "transform": {"translation": [200.0, 200.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "tcenter": [0.0, 0.0]},
                                "format_specific": {crate::metrics::COMPONENT_ALIGNMENT_KEY: 1}
                            }
                        ],
                        "anchors": []
                    }]
                },
                {
                    "name": "untouched",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "l-u",
                        "width": 500.0,
                        "master": {"type": "DefaultForMaster", "master": "m1"},
                        "shapes": [],
                        "anchors": []
                    }]
                }
            ]
        });

        let mut doc = RustDoc::from_value(font_json).expect("open doc");
        let untouched_before = Arc::clone(doc.glyphs[3].as_typed_arc().expect("typed"));

        let (cascaded, modified) = doc
            .with_layer_mut(|layer| {
                if let Some(a) = layer.get_glyph_mut("A") {
                    a.layers[0].anchors[0].x = 340.0;
                }
                crate::recomposition::recompose_cascade(layer, &["A".into()], Some("m1"))
            })
            .expect("with_layer_mut");

        assert!(cascaded.iter().any(|g| g == "Aacute"));
        assert!(modified.iter().any(|g| g == "A"));
        assert!(modified.iter().any(|g| g == "Aacute"));
        // Untouched glyph shares the exact same Arc allocation (zero-copy!).
        let untouched_after = doc.glyphs[3].as_typed_arc().expect("typed");
        assert!(Arc::ptr_eq(&untouched_before, untouched_after));
        // Aacute's second component shifted by +40 in X (340 - 100 = 240).
        let aacute = doc.glyphs[2].as_typed_arc().expect("typed");
        if let babelfont::Shape::Component(c) = &aacute.layers[0].shapes[1] {
            assert!((c.transform.translation.0 - 240.0).abs() < 1e-6);
        } else {
            panic!("expected component");
        }
    }

    #[test]
    fn cw12_dependency_maps_invalidated_on_glyph_add_and_metrics_key_write() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "axes": [],
            "masters": [
                { "id": "m1", "name": { "dflt": "Regular" }, "location": {}, "metrics": {}, "kerning": {}, "guides": [] }
            ],
            "instances": [],
            "glyphs": [
                {
                    "name": "q",
                    "exported": true,
                    "category": "Base",
                    "codepoints": [113],
                    "layers": [
                        { "id": "m1", "width": 500, "master": { "type": "DefaultForMaster", "master": "m1" }, "shapes": [], "anchors": [], "guides": [] }
                    ]
                },
                {
                    "name": "existing",
                    "exported": true,
                    "category": "Base",
                    "codepoints": [],
                    "layers": [
                        { "id": "m1", "width": 500, "master": { "type": "DefaultForMaster", "master": "m1" }, "shapes": [], "anchors": [], "guides": [] }
                    ]
                }
            ]
        });

        let mut doc = RustDoc::from_value(font_json).expect("open doc");

        // 1. Warm cached_dep_maps before `dep` exists.
        let maps0 = doc.dependency_maps().expect("initial dependency_maps");
        assert!(maps0.metrics_rev.get("q").is_none());

        // 2. Hydrate a new glyph `dep` referencing `=q` via `array_push`.
        let dep_json = serde_json::json!({
            "name": "dep",
            "exported": true,
            "category": "Base",
            "codepoints": [],
            "format_specific": {
                "metric_left": "=q",
                "metric_right": "=q"
            },
            "layers": [
                { "id": "m1", "width": 500, "master": { "type": "DefaultForMaster", "master": "m1" }, "shapes": [], "anchors": [], "guides": [] }
            ]
        });
        assert!(doc.array_push(&[PathSeg::Key("glyphs".into())], dep_json) > 0);

        let maps1 = doc.dependency_maps().expect("post-push dependency_maps");
        let q_deps = maps1
            .metrics_rev
            .get("q")
            .expect("CW-12: q must have metrics-key dependents after hydrating dep");
        assert!(
            q_deps.iter().any(|g| g == "dep"),
            "CW-12: dep must be in q's metrics_rev, got {:?}",
            q_deps
        );

        // 3. Updating `format_specific.metric_left` on an existing glyph via `set_path`
        //    must also invalidate cached_dep_maps.
        assert!(doc.set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Key("existing".into()),
                PathSeg::Key("format_specific".into()),
                PathSeg::Key("metric_left".into()),
            ],
            serde_json::json!("=q"),
        ));
        let maps2 = doc
            .dependency_maps()
            .expect("post-metrics-key dependency_maps");
        let q_deps2 = maps2
            .metrics_rev
            .get("q")
            .expect("CW-12: q must still have dependents");
        assert!(
            q_deps2.iter().any(|g| g == "existing"),
            "CW-12: existing must be in q's metrics_rev after set_path, got {:?}",
            q_deps2
        );
    }

    #[test]
    fn a_fraction_in_an_integer_field_does_not_refuse_the_font() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000.4,
            "version": [1, 0],
            "date": "2026-01-01 00:00:00 +00:00",
            "names": {},
            "axes": [],
            "masters": [{
                "name": "Regular",
                "id": "m1",
                "location": {},
                "metrics": { "Ascender": 799.5, "Descender": -200.5 },
                "kerning": { "A:A": -20.5, "A:B": 1e6 },
                "custom_ot_values": { "os2_us_weight_class": 400.5, "os2_fs_type": -2 }
            }],
            "features": { "classes": {}, "prefixes": {}, "features": [] },
            "glyphs": [{
                "id": "gA",
                "name": "A",
                "category": "Base",
                "codepoints": [65],
                "exported": true,
                "layers": [{
                    "id": "m1",
                    "master": { "type": "DefaultForMaster", "master": "m1" },
                    "width": 500,
                    "layer_index": 1.5,
                    "shapes": [],
                    "anchors": [],
                    "guides": []
                }]
            }]
        }))
        .expect("open doc");
        let shared = doc.to_shared_unified().expect("compile header");
        assert_eq!(shared.header.upm, 1000);
        let station = &shared.header.masters[0];
        let metrics: Vec<i32> = station.metrics.values().copied().collect();
        assert!(metrics.contains(&800) && metrics.contains(&-200), "{metrics:?}");
        let kerning: Vec<i16> = station.kerning.values().copied().collect();
        assert!(kerning.contains(&-20) && kerning.contains(&i16::MAX), "{kerning:?}");
        assert_eq!(station.custom_ot_values.os2_us_weight_class, Some(401));
        assert_eq!(station.custom_ot_values.os2_fs_type, Some(0));
        assert_eq!(shared.glyphs.len(), 1);
        assert_eq!(shared.glyphs[0].layers[0].layer_index, Some(2));
    }

    #[test]
    fn cw27_parse_header_font_normalizes_without_cloning_meta() {
        let font_json = serde_json::json!({
            "upm": 1000.0,
            "version": [1.0, 0.0],
            "date": "2026-01-01 00:00:00 +00:00",
            "names": { "family_name": { "dflt": "Test" } },
            "axes": [
                {
                    "name": "Weight",
                    "tag": "wght",
                    "id": "ax1",
                    "min": 100.0,
                    "default": 400.0,
                    "max": 900.0,
                    "map": []
                }
            ],
            "masters": [
                {
                    "name": "Regular",
                    "id": "m1",
                    "location": { "ax1": 400.0 },
                    "metrics": { "Ascender": 800.0, "Descender": -200.0 },
                    "kerning": {}
                }
            ],
            "features": {
                "classes": {},
                "prefixes": {},
                "features": [["kern", "pos a b -25;"]]
            },
            "glyphCatalog": { "a": { "codepoints": [97] } },
            "glyphOrder": ["a"],
            "glyphs": []
        });
        let doc = RustDoc::from_value(font_json).expect("open doc");
        let header = doc.parse_header_font().expect("parse_header_font");
        assert_eq!(header.upm, 1000);
        assert_eq!(header.axes.len(), 1);
        assert_eq!(header.axes[0].name.get_default().map(String::as_str), Some("Weight"));
        assert_eq!(header.masters.len(), 1);
        assert_eq!(header.masters[0].name.get_default().map(String::as_str), Some("Regular"));
        assert!(header.glyphs.0.is_empty());

        // CW-30: feature entries with `{}` or `{"code": null}` must trigger normalization to `""`.
        let feat_null_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01 00:00:00 +00:00",
            "names": {},
            "axes": [],
            "masters": [],
            "features": {
                "classes": { "empty_cls": {} },
                "prefixes": { "null_pfx": { "code": null } },
                "features": [["liga", {}], ["kern", { "code": null }]]
            },
            "glyphs": []
        });
        let doc2 = RustDoc::from_value(feat_null_json).expect("open doc2");
        let header2 = doc2
            .parse_header_font()
            .expect("CW-30: parse_header_font must normalize {} and {code:null} feature entries");
        assert_eq!(header2.features.classes.get("empty_cls").map(|c| c.code.as_str()), Some(""));
        assert_eq!(header2.features.prefixes.get("null_pfx").map(|c| c.code.as_str()), Some(""));
        assert_eq!(header2.features.features.len(), 2);
        assert_eq!(header2.features.features[0].1.code, "");
        assert_eq!(header2.features.features[1].1.code, "");
    }

    #[test]
    fn cw50_and_cw51_single_glyph_path_updates_cached_shared_and_strips_non_compile_blobs_only_in_shared_active_font() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01 00:00:00 +00:00",
            "names": {},
            "axes": [],
            "masters": [{
                "id": "M1",
                "name": {"dflt": "Regular"},
                "location": {},
                "metrics": {},
                "kerning": {},
                "guides": []
            }],
            "glyphs": [{
                "name": "A",
                "category": "Base",
                "codepoints": [65],
                "exported": true,
                "format_specific": {
                    "com.schriftgestalt.Glyphs.glyph.leftMetricsKey": "=H",
                    "metric_left": "=H",
                    "fuzz.hugeBlob": "x".repeat(4096)
                },
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": [],
                    "anchors": [],
                    "guides": [],
                    "format_specific": {
                        "com.schriftgestalt.Glyphs.alignment": 1,
                        "fuzz.layerPayload": [1, 2, 3, 4]
                    }
                }]
            }]
        });
        let mut doc = RustDoc::from_value(font_json).expect("open doc");
        let s1 = doc.to_shared_unified_arc().expect("warm cached_shared");
        assert_eq!(s1.revision, doc.revision);

        // CW-50: Single-glyph width mutation keeps cached_shared updated in place at new revision.
        assert!(doc.set_path(
            &[
                PathSeg::Key("glyphs".to_string()),
                PathSeg::Index(0),
                PathSeg::Key("layers".to_string()),
                PathSeg::Index(0),
                PathSeg::Key("width".to_string()),
            ],
            serde_json::json!(620.0),
        ));
        assert_eq!(
            doc.cached_shared.as_ref().map(|(rev, _)| *rev),
            Some(doc.revision),
            "CW-50: set_path on single glyph must keep cached_shared warm"
        );
        let s2 = doc.to_shared_unified_arc().expect("O(1) cached_shared hit");
        assert_eq!(s2.glyphs[0].layers[0].width, 620.0);

        // CW-138: SHARED_ACTIVE_FONT shares DOC_STORE's exact lossless Arc<Glyph> pointers
        // (0 clones, 100% lossless format_specific preservation for saves/exports).
        let active = doc.to_shared_active_font_arc().expect("shared active font");
        assert!(Arc::ptr_eq(&s2, &active));
        let active_g = &active.glyphs[0];
        assert!(active_g.format_specific.contains_key("metric_left"));
        assert!(active_g
            .format_specific
            .contains_key("com.schriftgestalt.Glyphs.glyph.leftMetricsKey"));
        assert!(active_g.format_specific.contains_key("fuzz.hugeBlob"));
        assert!(active_g.layers[0]
            .format_specific
            .contains_key("com.schriftgestalt.Glyphs.alignment"));
        assert!(active_g.layers[0]
            .format_specific
            .contains_key("fuzz.layerPayload"));

        // DOC_STORE still has the full lossless blobs!
        let stored_blob = doc.get_path(&[
            PathSeg::Key("glyphs".to_string()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".to_string()),
            PathSeg::Key("fuzz.hugeBlob".to_string()),
        ]);
        assert!(stored_blob.is_some(), "CW-51: DOC_STORE must remain lossless");
        let stored_layer_blob = doc.get_path(&[
            PathSeg::Key("glyphs".to_string()),
            PathSeg::Index(0),
            PathSeg::Key("layers".to_string()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".to_string()),
            PathSeg::Key("fuzz.layerPayload".to_string()),
        ]);
        assert!(
            stored_layer_blob.is_some(),
            "CW-51: DOC_STORE layer format_specific must remain lossless"
        );

        // CW-56: drawing_set_width keeps cached_shared warm in place.
        let _ = doc.to_shared_unified_arc().expect("warm");
        assert!(doc.drawing_set_width(0, 0, 710.0));
        assert_eq!(
            doc.cached_shared.as_ref().map(|(rev, _)| *rev),
            Some(doc.revision),
            "CW-56: drawing_set_width must keep cached_shared warm"
        );
        assert_eq!(doc.to_shared_unified_arc().unwrap().glyphs[0].layers[0].width, 710.0);

        // CW-60: Replacing glyphs[0] preserves full lossless format_specific roundtrip.
        let replacement = serde_json::json!({
            "name": "A",
            "category": "Base",
            "codepoints": [65],
            "exported": true,
            "format_specific": { "custom.key": { "nested": [1, 2, 3] } },
            "layers": [{
                "id": "M1",
                "width": 555.0,
                "master": {"type": "DefaultForMaster", "master": "M1"},
                "shapes": [],
                "anchors": [],
                "guides": [],
                "format_specific": { "custom.layer": "ok" }
            }]
        });
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".to_string()), PathSeg::Index(0)],
            replacement,
        ));
        assert_eq!(
            doc.get_path(&[
                PathSeg::Key("glyphs".to_string()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".to_string()),
                PathSeg::Key("custom.key".to_string()),
                PathSeg::Key("nested".to_string()),
            ])
            .as_deref(),
            Some(&serde_json::json!([1, 2, 3]))
        );
        assert_eq!(
            doc.get_path(&[
                PathSeg::Key("glyphs".to_string()),
                PathSeg::Index(0),
                PathSeg::Key("layers".to_string()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".to_string()),
                PathSeg::Key("custom.layer".to_string()),
            ])
            .as_deref(),
            Some(&serde_json::json!("ok"))
        );
    }

    #[test]
    fn cw139_header_revision_ignores_glyph_order_and_catalog_mutations() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "axes": [],
            "masters": [{
                "id": "M1",
                "name": {"dflt": "Regular"},
                "location": {},
                "metrics": {},
                "kerning": {}
            }],
            "glyphOrder": ["a"],
            "glyphCatalog": {},
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": []
                }]
            }]
        }))
        .expect("doc");

        let s1 = doc.to_shared_unified_arc().expect("shared 1");
        let h_rev_1 = doc.header_revision;
        let m_rev_1 = doc.meta_revision;

        // Mutating glyphOrder or glyphCatalog must bump meta_revision but NOT header_revision.
        assert!(doc.set_path(
            &[PathSeg::Key("glyphOrder".into())],
            serde_json::json!(["a", "b"]),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphCatalog".into()), PathSeg::Key("g1".into())],
            serde_json::json!({"name": "a"}),
        ));
        assert!(doc.meta_revision > m_rev_1);
        assert_eq!(doc.header_revision, h_rev_1);
        let s2 = doc.to_shared_unified_arc().expect("shared 2");
        assert!(
            Arc::ptr_eq(&s1.header, &s2.header),
            "CW-139: glyphOrder/glyphCatalog edits must reuse cached_header Arc"
        );

        // Mutating upm must bump header_revision and rebuild cached_header.
        assert!(doc.set_path(&[PathSeg::Key("upm".into())], serde_json::json!(2000)));
        assert_eq!(doc.header_revision, h_rev_1 + 1);
        let s3 = doc.to_shared_unified_arc().expect("shared 3");
        assert!(!Arc::ptr_eq(&s2.header, &s3.header));
        assert_eq!(s3.header.upm, 2000);
    }

    #[test]
    fn cw73_format_specific_and_presized_typed_glyph_json_parity() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "format_specific": {"fuzz.blob": "hello", "metric_left": "=H"},
                    "layers": [
                        {
                            "id": "M1",
                            "width": 600,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": [],
                            "format_specific": {"com.schriftgestalt.Glyphs.alignment": 1}
                        },
                        {
                            "id": "M2",
                            "width": 500,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": []
                        }
                    ]
                },
                {
                    "name": "B",
                    "category": "Base",
                    "format_specific": {},
                    "layers": [
                        {
                            "id": "M1",
                            "width": 500,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": [],
                            "format_specific": {}
                        }
                    ]
                },
                {
                    "name": "C",
                    "category": "Base",
                    "layers": [
                        {
                            "id": "M1",
                            "width": 500,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": []
                        }
                    ]
                }
            ]
        }))
        .unwrap();

        let paths: Vec<Vec<PathSeg>> = vec![
            vec![PathSeg::Key("glyphs".into()), PathSeg::Index(0)],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".into()),
            ],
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
                PathSeg::Key("format_specific".into()),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(1),
                PathSeg::Key("format_specific".into()),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(1),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".into()),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(2),
                PathSeg::Key("format_specific".into()),
            ],
            vec![
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(2),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".into()),
            ],
        ];
        for path in &paths {
            let expected = doc.get_path(path).map(|v| v.into_owned());
            let actual = doc
                .get_path_json_string(path)
                .unwrap()
                .map(|s| serde_json::from_str::<Value>(&s).unwrap());
            assert_eq!(actual, expected, "mismatch for path {path:?}");
        }
        // Verify presized matches serde_json::to_string byte-for-byte on TypedGlyph
        if let GlyphSlot::Typed(ref t) = doc.glyphs[0] {
            assert_eq!(
                doc.get_path_json_string(&paths[0]).unwrap().unwrap(),
                serde_json::to_string(t).unwrap()
            );
            assert_eq!(
                doc.get_path_json_string(&paths[1]).unwrap().unwrap(),
                serde_json::to_string(&t.glyph.format_specific).unwrap()
            );
            assert_eq!(
                doc.get_path_json_string(&paths[4]).unwrap().unwrap(),
                serde_json::to_string(&t.glyph.layers[0].format_specific).unwrap()
            );
        } else {
            panic!("expected TypedGlyph");
        }
        // Verify empty format_specific with flag emits "{}"
        assert_eq!(
            doc.get_path_json_string(&paths[5]).unwrap().as_deref(),
            Some("{}")
        );
        assert_eq!(
            doc.get_path_json_string(&paths[6]).unwrap().as_deref(),
            Some("{}")
        );
        // Verify omitted empty format_specific without flag returns None
        assert_eq!(doc.get_path_json_string(&paths[7]).unwrap(), None);
        assert_eq!(doc.get_path_json_string(&paths[8]).unwrap(), None);
        let _ = &mut doc;
    }

    #[test]
    fn cw74_prepare_glyph_slot_replace_releases_old_arc_and_keeps_cached_shared_warm() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "A",
                "category": "Base",
                "layers": [{
                    "id": "M1",
                    "width": 600,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": []
                }]
            }]
        }))
        .unwrap();

        // Warm cached_shared, then drop our local Arc so cached_shared is uniquely owned.
        let weak_old = {
            let shared = doc.to_shared_unified_arc().unwrap();
            assert_eq!(shared.glyphs[0].layers[0].width, 600.0);
            Arc::downgrade(&shared.glyphs[0])
        };
        assert!(weak_old.upgrade().is_some());

        let (prev_rev, old_name) = doc.prepare_glyph_slot_replace(0).unwrap();
        // Old Arc<Glyph> must ALREADY be freed before the replacement is allocated.
        assert!(
            weak_old.upgrade().is_none(),
            "old glyph Arc should be released before allocating replacement"
        );

        assert!(doc.finish_glyph_slot_replace_with_fs(
            0,
            prev_rev,
            old_name,
            serde_json::json!({
                "name": "A",
                "category": "Base",
                "layers": [{
                    "id": "M1",
                    "width": 750,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": []
                }]
            }),
            None,
            Vec::new(),
            false,
            vec![false],
        ));
        // cached_shared must still be warm at doc.revision!
        assert_eq!(doc.cached_shared.as_ref().map(|(r, _)| *r), Some(doc.revision));
        let shared2 = doc.to_shared_unified_arc().unwrap();
        assert_eq!(shared2.glyphs[0].layers[0].width, 750.0);
    }

    #[test]
    fn cw79_from_value_moves_object_format_specific_and_preserves_raw_fallback() {
        // Valid object format_specific on glyph and layer -> GlyphSlot::Typed with full data.
        let valid = serde_json::json!({
            "name": "A",
            "category": "Base",
            "format_specific": {"metric_left": "=H", "fuzz.blob": "payload"},
            "layers": [{
                "id": "M1",
                "width": 600,
                "master": {"type": "DefaultForMaster", "master": "M1"},
                "shapes": [],
                "format_specific": {"com.schriftgestalt.Glyphs.alignment": 1}
            }]
        });
        match GlyphSlot::from_value(valid) {
            GlyphSlot::Typed(t) => {
                assert_eq!(
                    t.glyph.format_specific.get("fuzz.blob"),
                    Some(&serde_json::json!("payload"))
                );
                assert_eq!(
                    t.glyph.layers[0]
                        .format_specific
                        .get("com.schriftgestalt.Glyphs.alignment"),
                    Some(&serde_json::json!(1))
                );
            }
            GlyphSlot::Raw(_) => panic!("expected TypedGlyph for valid object format_specific"),
        }

        // Non-object format_specific -> falls back to GlyphSlot::Raw losslessly.
        let non_obj = serde_json::json!({
            "name": "B",
            "category": "Base",
            "format_specific": "not-an-object",
            "layers": [{
                "id": "M1",
                "width": 500,
                "master": {"type": "DefaultForMaster", "master": "M1"},
                "shapes": []
            }]
        });
        match GlyphSlot::from_value(non_obj) {
            GlyphSlot::Raw(v) => {
                assert_eq!(v.get("format_specific"), Some(&serde_json::json!("not-an-object")));
            }
            GlyphSlot::Typed(_) => panic!("expected Raw fallback for non-object format_specific"),
        }
    }

    #[test]
    fn cw80_array_splice_discard_drops_glyphs_and_updates_bookkeeping() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {"name": "A", "category": "Base", "layers": [{"id": "M1", "width": 600, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "B", "category": "Base", "layers": [{"id": "M1", "width": 500, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]},
                {"name": "C", "category": "Base", "layers": [{"id": "M1", "width": 400, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ]
        }))
        .unwrap();
        let weak_b = {
            let shared = doc.to_shared_unified_arc().unwrap();
            Arc::downgrade(&shared.glyphs[1])
        };
        let topo_before = doc.topology_revision;
        let rev_before = doc.revision;
        assert!(doc
            .array_splice_discard(&[PathSeg::Key("glyphs".into())], 1, Some(1), Vec::new())
            .unwrap());
        assert!(doc.cached_shared.is_none());
        assert!(weak_b.upgrade().is_none(), "spliced glyph B should be dropped immediately");
        assert_eq!(doc.glyphs.len(), 2);
        assert_eq!(doc.glyph_index.get("A"), Some(&0));
        assert_eq!(doc.glyph_index.get("B"), None);
        assert_eq!(doc.glyph_index.get("C"), Some(&1));
        assert_eq!(doc.revision, rev_before + 1);
        assert!(doc.topology_revision > topo_before);
    }

    #[test]
    fn cw81_and_cw84_prepare_clears_stale_or_shared_cache_and_abort_recovers() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {"name": "A", "category": "Base", "layers": [{"id": "M1", "width": 600, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]}
            ]
        }))
        .unwrap();
        // Hold an external clone of cached_shared so Arc::get_mut returns None.
        let held = doc.to_shared_unified_arc().unwrap();
        let _ = doc.prepare_glyph_slot_replace(0).unwrap();
        assert!(
            doc.cached_shared.is_none(),
            "CW-81: prepare_glyph_slot_replace must clear cached_shared when Arc::get_mut is None"
        );
        drop(held);

        let rev_before_abort = doc.revision;
        let topo_before_abort = doc.topology_revision;
        doc.abort_glyph_slot_replace();
        assert!(doc.cached_shared.is_none());
        assert_eq!(doc.revision, rev_before_abort + 1);
        assert!(doc.topology_revision > topo_before_abort);
        assert!(
            !doc.glyph_index.contains_key("A"),
            "CW-84: abort must rebuild glyph_index after placeholder slot"
        );
    }

    #[cfg(feature = "ydoc")]
    #[test]
    fn cw87_split_fs_ydoc_and_layer_replace_match_full_json_parity() {
        use yrs::{Doc, Map, ReadTxn, Transact, WriteTxn};
        let glyph_json = serde_json::json!({
            "name": "A",
            "category": "Base",
            "format_specific": {"metric_left": "=H", "fuzz.blob": "glyph-data"},
            "layers": [{
                "id": "M1",
                "width": 600,
                "master": {"type": "DefaultForMaster", "master": "M1"},
                "shapes": [{
                    "id": "s1",
                    "closed": true,
                    "nodes": [
                        {"id": "n1", "x": 10.0, "y": 20.0, "nodetype": "Line", "smooth": false},
                        {"id": "n2", "x": 110.0, "y": 20.0, "nodetype": "Line", "smooth": false}
                    ]
                }],
                "anchors": [{"id": "a1", "name": "top", "x": 60.0, "y": 500.0}],
                "format_specific": {"com.schriftgestalt.Glyphs.alignment": 1, "fuzz.layer": "layer-data"}
            }]
        });
        let ydoc = Doc::with_client_id(1);
        {
            let mut txn = ydoc.transact_mut();
            let gmap = txn.get_or_insert_map("glyph");
            crate::ydoc::sync_glyph_json_into_ymap(&mut txn, &gmap, &glyph_json).unwrap();
        }
        let txn = ydoc.transact();
        let gmap = txn.get_map("glyph").unwrap();

        let mut t1 = Vec::new();
        let full_val = crate::ydoc_read::from_yglyph_map(&txn, &gmap, &mut t1).unwrap();
        let mut t2 = Vec::new();
        let (split_val, layer_ids, has_g_fs, l_has_fs) =
            crate::ydoc_read::from_yglyph_map_without_fs(&txn, &gmap, &mut t2).unwrap();
        let (g_fs, l_fs) =
            crate::ydoc_read::read_yglyph_format_specific(&txn, &gmap, &layer_ids);

        let slot_full = GlyphSlot::from_value(full_val);
        let slot_split = GlyphSlot::from_value_with_fs(split_val, g_fs, l_fs, has_g_fs, l_has_fs);
        assert_eq!(slot_split.to_value(), slot_full.to_value());

        // Also test single-layer prepare + finish replace parity and CW-88 fingerprint.
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [slot_full.to_value()]
        }))
        .unwrap();
        let fp_before = doc.compute_drawing_fingerprint("A", "M1").unwrap();
        let layers_map = match gmap.get(&txn, "layers") {
            Some(yrs::types::Value::YMap(m)) => m,
            _ => panic!("expected layers map"),
        };
        let drawing_map = match layers_map.get(&txn, "M1") {
            Some(yrs::types::Value::YMap(m)) => m,
            _ => panic!("expected M1 drawing map"),
        };
        let (prev_rev, l_idx, _) = doc
            .prepare_glyph_layer_replace_preserving_compile_keys(0, "M1")
            .unwrap();
        let mut t3 = Vec::new();
        let (d_val, d_fs_map, d_has_fs) =
            crate::ydoc_read::from_ydrawing_map_without_fs(&txn, &drawing_map, Some("A"), &mut t3)
                .unwrap();
        let d_fs = d_fs_map
            .map(|m| crate::ydoc_read::from_ymap_to_format_specific(&txn, &m));
        assert!(doc.finish_glyph_layer_replace(0, l_idx, prev_rev, d_val, d_fs, d_has_fs));
        assert_eq!(doc.compute_drawing_fingerprint("A", "M1").unwrap(), fp_before);
        assert_eq!(doc.glyphs[0].to_value(), slot_full.to_value());

        // CW-99: Streaming from_ymap / from_ydrawing_map matches DOM serialization byte-for-byte.
        let mut t4 = Vec::new();
        let dom_glyph_str = serde_json::to_string(
            &crate::ydoc_read::from_ymap(&txn, &gmap, None, false, None, &mut t4).unwrap(),
        )
        .unwrap();
        let mut t5 = Vec::new();
        let stream_glyph_str = crate::ydoc::to_json_string_presized(
            &crate::ydoc_read::from_ymap_streamable(&txn, &gmap, None, false, None, &mut t5)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stream_glyph_str, dom_glyph_str);

        let mut t6 = Vec::new();
        let dom_drawing_str = serde_json::to_string(
            &crate::ydoc_read::from_ydrawing_map(&txn, &drawing_map, Some("A"), &mut t6).unwrap(),
        )
        .unwrap();
        let mut t7 = Vec::new();
        let stream_drawing_str = crate::ydoc::to_json_string_presized(
            &crate::ydoc_read::from_ydrawing_map_streamable(
                &txn,
                &drawing_map,
                Some("A"),
                &mut t7,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(stream_drawing_str, dom_drawing_str);
    }

    #[test]
    fn cw100_reorder_glyphs_and_fast_format_specific_queries() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "format_specific": {"k1": 1, "k2": 2},
                    "layers": [{"id": "M1", "width": 600, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": [], "format_specific": {"lk": "v"}}]
                },
                {
                    "name": "B",
                    "category": "Base",
                    "layers": [{"id": "M1", "width": 500, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]
                },
                {
                    "name": "C",
                    "category": "Base",
                    "layers": [{"id": "M1", "width": 400, "master": {"type": "DefaultForMaster", "master": "M1"}, "shapes": []}]
                }
            ]
        }))
        .unwrap();

        // Fast format_specific has_path & object_keys
        assert!(doc.has_path_fast(&[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into())]));
        assert!(doc.has_path_fast(&[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into()), PathSeg::Key("k1".into())]));
        assert!(!doc.has_path_fast(&[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into()), PathSeg::Key("missing".into())]));
        assert!(!doc.has_path_fast(&[PathSeg::Key("glyphs".into()), PathSeg::Index(1), PathSeg::Key("format_specific".into())]));
        assert_eq!(
            doc.object_keys_fast(&[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into())]),
            Some(vec!["k1".to_string(), "k2".to_string()])
        );
        assert_eq!(
            doc.object_keys_fast(&[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into())]),
            Some(vec!["lk".to_string()])
        );

        // Invalid reorder (out-of-bounds or duplicate) returns 0 without mutating
        let rev0 = doc.revision;
        assert_eq!(doc.reorder_glyphs(&[0, 99]), 0);
        assert_eq!(doc.reorder_glyphs(&[0, 0]), 0);
        assert_eq!(doc.revision, rev0);

        // Identity reorder returns 1 (unchanged) with zero mutation
        assert_eq!(doc.reorder_glyphs(&[0, 1, 2]), 1);
        assert_eq!(doc.revision, rev0);

        // Reorder & filter returns 2 (mutated) and drops B immediately
        let weak_b = {
            let s = doc.to_shared_unified_arc().unwrap();
            Arc::downgrade(&s.glyphs[1])
        };
        assert_eq!(doc.reorder_glyphs(&[2, 0]), 2);
        assert!(weak_b.upgrade().is_none());
        assert_eq!(doc.glyphs.len(), 2);
        assert_eq!(doc.glyphs[0].name(), Some("C"));
        assert_eq!(doc.glyphs[1].name(), Some("A"));
        assert_eq!(doc.glyph_index.get("C"), Some(&0));
        assert_eq!(doc.glyph_index.get("A"), Some(&1));
        assert_eq!(doc.glyph_index.get("B"), None);
    }

    #[test]
    fn cw106_clear_glyph_format_specific_preserves_topology_revision() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "A",
                "category": "Base",
                "format_specific": {"glyph_key": "keep"},
                "layers": [{
                    "id": "M1",
                    "width": 600,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": [],
                    "format_specific": {"fuzz.huge": "x".repeat(256)}
                }]
            }]
        }))
        .unwrap();
        let _ = doc.to_shared_unified_arc().unwrap();
        let topo_before = doc.topology_revision;
        let rev_before = doc.revision;

        assert!(!doc.clear_glyph_format_specific(99));
        assert!(doc.clear_glyph_format_specific(0));
        assert_eq!(doc.revision, rev_before + 1);
        assert_eq!(
            doc.topology_revision, topo_before,
            "CW-106: clearing layer format_specific must not bump topology_revision"
        );
        assert_eq!(doc.cached_shared.as_ref().map(|(r, _)| *r), Some(doc.revision));
        if let GlyphSlot::Typed(ref t) = doc.glyphs[0] {
            assert!(babelfont::FormatSpecific::is_empty(
                &t.glyph.layers[0].format_specific
            ));
            assert_eq!(
                t.glyph.format_specific.get("glyph_key"),
                Some(&serde_json::json!("keep"))
            );
        } else {
            panic!("expected TypedGlyph");
        }
    }

    #[test]
    fn set_path_shapes_preserves_topology_and_cached_shared() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01 00:00:00 +00:00",
            "names": {},
            "axes": [],
            "masters": [{ "name": { "dflt": "Regular" }, "id": "m1", "location": {}, "metrics": {}, "kerning": {}, "guides": [] }],
            "glyphs": [
                {
                    "name": "a",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "l-a",
                        "master": { "type": "DefaultForMaster", "master": "m1" },
                        "width": 500.0,
                        "shapes": [{
                            "nodes": [
                                { "x": 10.0, "y": 0.0, "nodetype": "Line" },
                                { "x": 100.0, "y": 0.0, "nodetype": "Line" },
                                { "x": 100.0, "y": 500.0, "nodetype": "Line" }
                            ],
                            "closed": true
                        }],
                        "anchors": []
                    }]
                },
                {
                    "name": "adieresis",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "l-ad",
                        "master": { "type": "DefaultForMaster", "master": "m1" },
                        "width": 500.0,
                        "shapes": [{
                            "reference": "a",
                            "transform": {"translation": [0.0, 0.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "tcenter": [0.0, 0.0]}
                        }],
                        "anchors": []
                    }]
                }
            ]
        });
        let mut doc = RustDoc::from_value(font_json).expect("open doc");
        assert!(doc.glyphs[0].as_typed_arc().is_some(), "glyph a must be Typed");
        assert!(doc.glyphs[1].as_typed_arc().is_some(), "glyph adieresis must be Typed");
        let maps1 = doc.dependency_maps().expect("initial dep maps");
        let shared1 = doc.to_shared_unified_arc().expect("initial shared");
        assert_eq!(shared1.revision, doc.revision);
        let topo1 = doc.topology_revision;

        // 1. Replacing layers[0].shapes with updated path node coords must NOT bump topology_revision
        //    and MUST keep cached_shared up to date at the new revision.
        let path_shapes = vec![
            PathSeg::Key("glyphs".into()),
            PathSeg::Key("a".into()),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("shapes".into()),
        ];
        assert!(doc.set_path(
            &path_shapes,
            serde_json::json!([{
                "nodes": [
                    { "x": 25.0, "y": 0.0, "nodetype": "Line" },
                    { "x": 115.0, "y": 0.0, "nodetype": "Line" },
                    { "x": 115.0, "y": 500.0, "nodetype": "Line" }
                ],
                "closed": true
            }])
        ));
        assert_eq!(
            doc.topology_revision, topo1,
            "path-only shapes rewrite must preserve topology_revision"
        );
        let maps2 = doc.dependency_maps().expect("dep maps still cached");
        assert!(Arc::ptr_eq(&maps1, &maps2), "cached_dep_maps Arc must stay warm");
        assert_eq!(
            doc.cached_shared.as_ref().map(|(r, _)| *r),
            Some(doc.revision),
            "cached_shared must stay warm in O(1) across single-glyph set_path"
        );
        let shared2 = doc.to_shared_unified_arc().expect("warm shared");
        let a_idx = shared2.glyph_index["a"];
        match &shared2.glyphs[a_idx].layers[0].shapes[0] {
            babelfont::Shape::Path(p) => assert_eq!(p.nodes[0].x, 25.0),
            other => panic!("expected Path, got {:?}", other),
        }

        // 2. Updating a component's transform (same reference) must NOT bump topology_revision.
        let ad_shapes = vec![
            PathSeg::Key("glyphs".into()),
            PathSeg::Key("adieresis".into()),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("shapes".into()),
        ];
        assert!(doc.set_path(
            &ad_shapes,
            serde_json::json!([{
                "reference": "a",
                "transform": {"translation": [10.0, 0.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "tcenter": [0.0, 0.0]}
            }])
        ));
        assert_eq!(
            doc.topology_revision, topo1,
            "component transform-only rewrite must preserve topology_revision"
        );

        // 3. Changing component references MUST bump topology_revision and refresh dep maps.
        assert!(doc.set_path(
            &ad_shapes,
            serde_json::json!([
                {
                    "reference": "a",
                    "transform": {"translation": [0.0, 0.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "tcenter": [0.0, 0.0]}
                },
                {
                    "reference": "dieresiscomb",
                    "transform": {"translation": [0.0, 0.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "tcenter": [0.0, 0.0]}
                }
            ])
        ));
        assert_eq!(
            doc.topology_revision,
            topo1 + 1,
            "adding a component reference must bump topology_revision"
        );
        let maps3 = doc.dependency_maps().expect("rebuilt dep maps");
        assert!(!Arc::ptr_eq(&maps1, &maps3));
        assert!(
            maps3
                .comp_rev
                .get("dieresiscomb")
                .is_some_and(|v| v.iter().any(|g| g == "adieresis"))
        );
    }

    #[test]
    fn cw108_and_cw111_topology_hash_and_splice_failure_restore() {
        let mut doc = RustDoc::from_value(serde_json::json!({
            "upm": 1000,
            "axes": [],
            "masters": [{
                "id": "M1",
                "name": {"dflt": "Regular"},
                "location": {},
                "metrics": {},
                "kerning": {}
            }],
            "glyphs": [
                {
                    "name": "a",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "M1",
                        "width": 500.0,
                        "master": {"type": "DefaultForMaster", "master": "M1"},
                        "shapes": [
                            {"nodes": [{"x": 0.0, "y": 0.0, "nodetype": "Line"}, {"x": 100.0, "y": 0.0, "nodetype": "Line"}], "closed": true}
                        ]
                    }]
                }
            ]
        }))
        .expect("doc");

        // Warm cached_shared (strong_count = 1 after drop of returned Arc? No, keep it in doc only).
        let _ = doc.to_shared_unified_arc().expect("shared");
        let topo0 = doc.topology_revision;

        // CW-108: array_splice_discard on a path-only shapes edit must preserve topology_revision.
        let shapes_path = vec![
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("shapes".into()),
        ];
        assert!(doc
            .array_splice_discard(
                &shapes_path,
                0,
                Some(1),
                vec![serde_json::json!({
                    "nodes": [{"x": 10.0, "y": 0.0, "nodetype": "Line"}, {"x": 120.0, "y": 0.0, "nodetype": "Line"}],
                    "closed": true
                })],
            )
            .unwrap());
        assert_eq!(
            doc.topology_revision, topo0,
            "CW-108: path-only array_splice_discard must not bump topology_revision"
        );

        // CW-111: failing array_splice on a non-array sub-path must restore cached_shared
        // instead of leaving an empty placeholder glyph.
        let invalid_array_path = vec![
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("width".into()),
        ];
        assert!(doc.array_splice(&invalid_array_path, 0, 1, vec![]).is_none());
        let shared = doc.to_shared_unified_arc().expect("shared after failed splice");
        let g = shared.get_glyph("a").expect("glyph `a` must still be present");
        assert_eq!(g.name.as_str(), "a");
        assert_eq!(g.layers.len(), 1);
        assert_eq!(g.layers[0].width, 500.0);

        // CW-108: array_push adding a component must bump topology_revision and update cached_shared.
        let len = doc.array_push(
            &shapes_path,
            serde_json::json!({
                "reference": "b",
                "transform": {"translation": [0.0, 0.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "order": "Glyphs"}
            }),
        );
        assert_eq!(len, 2);
        assert_eq!(doc.topology_revision, topo0 + 1);
        let shared2 = doc.to_shared_unified_arc().expect("shared after push");
        assert_eq!(shared2.get_glyph("a").unwrap().layers[0].shapes.len(), 2);

        // CW-108: delete_path failure must also restore cached_shared.
        let bad_del_path = vec![
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(99),
        ];
        assert!(!doc.delete_path(&bad_del_path));
        let shared3 = doc.to_shared_unified_arc().expect("shared after failed delete");
        assert_eq!(shared3.get_glyph("a").unwrap().name.as_str(), "a");
    }

    #[test]
    fn cw191_get_glyph_light_json_omits_format_specific_and_preserves_other_fields() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "id": "gid-a",
                "name": "a",
                "category": "Base",
                "codepoints": [97],
                "format_specific": {"big.glyph.key": "huge-payload"},
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": [],
                    "anchors": [{"name": "top", "x": 250.0, "y": 500.0}],
                    "format_specific": {"big.layer.key": "huge-layer-payload"}
                }]
            }]
        });
        let doc = RustDoc::from_value(font_json).expect("open doc");
        let light_str = doc.get_glyph_light_json_string(0).expect("light json");
        let light: Value = serde_json::from_str(&light_str).expect("valid json");
        assert_eq!(light["id"], "gid-a");
        assert_eq!(light["name"], "a");
        assert_eq!(light["codepoints"], serde_json::json!([97]));
        assert!(light.get("format_specific").is_none());
        assert_eq!(light["layers"][0]["width"], 500.0);
        assert_eq!(light["layers"][0]["anchors"][0]["name"], "top");
        assert!(light["layers"][0].get("format_specific").is_none());
    }

    #[test]
    fn cw220_parse_header_font_filters_non_compile_font_format_specific() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "format_specific": {
                "com.counterpunch.tabs": [{"text": "ABC"}],
                "com.schriftgestalt.Glyphs.displayStrings": ["hello"],
                "com.schriftgestalt.Glyphs.userData": {"k": "v"},
                "fuzz.payload": "huge",
                "norad.lib": "editor-only",
                "com.schriftgestalt.Glyphs.numberNames": ["stem"],
                "com.schriftgestalt.Glyphs.customParameters": []
            },
            "glyphs": []
        });
        let doc = RustDoc::from_value(font_json).expect("open doc");
        let header = doc.parse_header_font().expect("parse header");
        assert!(!header.format_specific.contains_key("com.counterpunch.tabs"));
        assert!(!header.format_specific.contains_key("com.schriftgestalt.Glyphs.displayStrings"));
        assert!(!header.format_specific.contains_key("com.schriftgestalt.Glyphs.userData"));
        assert!(!header.format_specific.contains_key("fuzz.payload"));
        assert!(!header.format_specific.contains_key("norad.lib"));
        assert!(header.format_specific.contains_key("com.schriftgestalt.Glyphs.numberNames"));
        assert!(header.format_specific.contains_key("com.schriftgestalt.Glyphs.customParameters"));

        // CW-272: Hoist `com.counterpunch.inktraps` from `Glyphs.userData` while stripping the rest.
        let ud_font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "format_specific": {
                "com.schriftgestalt.Glyphs.userData": {
                    "com.counterpunch.inktraps": { "enabled": true, "maxDepth": 40.0 },
                    "otherEditorKey": "drop-me"
                }
            },
            "glyphs": []
        });
        let ud_doc = RustDoc::from_value(ud_font_json).expect("open ud doc");
        let ud_header = ud_doc.parse_header_font().expect("parse ud header");
        assert!(!ud_header
            .format_specific
            .contains_key("com.schriftgestalt.Glyphs.userData"));
        assert_eq!(
            ud_header
                .format_specific
                .get(crate::inktrap::INKTRAP_FORMAT_SPECIFIC_KEY)
                .and_then(|v| v.get("enabled"))
                .and_then(Value::as_bool),
            Some(true),
            "CW-272: com.counterpunch.inktraps must be hoisted from Glyphs.userData"
        );
    }

    #[test]
    fn cw246_canonical_neg_zero_in_drawing_set_width_and_typed_set_path() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "L1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": [{
                        "nodes": [{"x": 10.0, "y": 20.0, "nodetype": "Line", "smooth": false}],
                        "closed": true
                    }],
                    "anchors": [{"name": "top", "x": 30.0, "y": 40.0}]
                }]
            }]
        });
        let mut doc = RustDoc::from_value(font_json).expect("open doc");
        assert!(doc.drawing_set_width(0, 0, -0.0));
        assert!(doc.drawing_get_width(0, 0).is_sign_positive());

        let p_w = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("width".into()),
        ];
        assert!(doc.set_path(&p_w, serde_json::json!(-0.0)));
        assert!(doc.drawing_get_width(0, 0).is_sign_positive());

        let p_nx = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("shapes".into()),
            PathSeg::Index(0),
            PathSeg::Key("nodes".into()),
            PathSeg::Index(0),
            PathSeg::Key("x".into()),
        ];
        let p_ny = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("shapes".into()),
            PathSeg::Index(0),
            PathSeg::Key("nodes".into()),
            PathSeg::Index(0),
            PathSeg::Key("y".into()),
        ];
        assert!(doc.set_path(&p_nx, serde_json::json!(-0.0)));
        assert!(doc.set_path(&p_ny, serde_json::json!(-0.0)));
        let p_ax = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("anchors".into()),
            PathSeg::Index(0),
            PathSeg::Key("x".into()),
        ];
        let p_ay = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("anchors".into()),
            PathSeg::Index(0),
            PathSeg::Key("y".into()),
        ];
        assert!(doc.set_path(&p_ax, serde_json::json!(-0.0)));
        assert!(doc.set_path(&p_ay, serde_json::json!(-0.0)));

        let g = doc.glyphs[0].as_typed_arc().expect("typed glyph");
        if let babelfont::Shape::Path(ref p) = g.layers[0].shapes[0] {
            assert!(p.nodes[0].x.is_sign_positive());
            assert!(p.nodes[0].y.is_sign_positive());
        } else {
            panic!("expected path");
        }
        assert!(g.layers[0].anchors[0].x.is_sign_positive());
        assert!(g.layers[0].anchors[0].y.is_sign_positive());
    }

    #[test]
    fn pm298_diff_changed_glyph_names_reports_only_added_removed_and_mutated() {
        let mut store = RustDocStore::new();
        let before = store
            .open_json(
                r#"{
                    "upm": 1000,
                    "version": [1, 0],
                    "glyphs": [
                        {"name": "a", "category": "Base", "layers": [{"id": "M1", "width": 500, "shapes": []}]},
                        {"name": "b", "category": "Base", "layers": [{"id": "M1", "width": 500, "shapes": []}]},
                        {"name": "c", "category": "Base", "layers": [{"id": "M1", "width": 500, "shapes": []}]}
                    ]
                }"#,
            )
            .unwrap();
        let after = store.copy_doc(before).unwrap();
        // Identical CoW copy must report zero changed glyphs.
        assert!(store.diff_changed_glyph_names(before, after).unwrap().is_empty());

        // Mutate "b" width, remove "c", add "d", leave "a" untouched.
        let doc_after = store.get_mut(after).unwrap();
        assert!(doc_after.set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(1),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("width".into()),
            ],
            serde_json::json!(620),
        ));
        doc_after
            .array_splice_discard(&[PathSeg::Key("glyphs".into())], 2, Some(1), vec![])
            .unwrap();
        assert!(
            doc_after.array_push(
                &[PathSeg::Key("glyphs".into())],
                serde_json::json!({"name": "d", "category": "Base", "layers": [{"id": "M1", "width": 400, "shapes": []}]}),
            ) > 0
        );

        let diff = store.diff_changed_glyph_names(before, after).unwrap();
        assert_eq!(
            diff,
            vec![
                GlyphDiffEntry {
                    name: "b".to_string(),
                    before_index: Some(1),
                    after_index: Some(1),
                },
                GlyphDiffEntry {
                    name: "d".to_string(),
                    before_index: None,
                    after_index: Some(2),
                },
                GlyphDiffEntry {
                    name: "c".to_string(),
                    before_index: Some(2),
                    after_index: None,
                },
            ]
        );
    }

    #[test]
    fn cw283_push_glyph_slot_array_typed_fast_paths_preserve_typed_slot() {
        let mut store = RustDocStore::new();
        let h = store
            .open_json(
                r#"{
                    "upm": 1000,
                    "version": [1, 0],
                    "glyphs": [
                        {
                            "name": "a",
                            "category": "Base",
                            "codepoints": [97],
                            "layers": [
                                {"id": "M1", "width": 500, "shapes": [], "anchors": [], "guides": []}
                            ]
                        }
                    ]
                }"#,
            )
            .unwrap();
        let doc = store.get_mut(h).unwrap();
        assert_eq!(doc.typed_glyph_count(), 1);

        // 1. codepoints
        assert_eq!(
            doc.array_push(
                &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("codepoints".into())],
                serde_json::json!(65),
            ),
            2
        );
        // 2. layers
        assert_eq!(
            doc.array_push(
                &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into())],
                serde_json::json!({"id": "M2", "width": 600, "shapes": []}),
            ),
            2
        );
        // 3. layers[0].shapes
        assert_eq!(
            doc.array_push(
                &[
                    PathSeg::Key("glyphs".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("layers".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("shapes".into()),
                ],
                serde_json::json!({"closed": true, "nodes": [{"x": 0, "y": 0, "nodetype": "Line", "smooth": false}]}),
            ),
            1
        );
        // 4. layers[0].anchors
        assert_eq!(
            doc.array_push(
                &[
                    PathSeg::Key("glyphs".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("layers".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("anchors".into()),
                ],
                serde_json::json!({"name": "top", "x": 250, "y": 700}),
            ),
            1
        );
        // 5. layers[0].guides
        assert_eq!(
            doc.array_push(
                &[
                    PathSeg::Key("glyphs".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("layers".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("guides".into()),
                ],
                serde_json::json!({"name": "cap", "pos": {"x": 0.0, "y": 700.0, "angle": 0.0}}),
            ),
            1
        );

        assert_eq!(doc.typed_glyph_count(), 1, "CW-283: glyph must stay GlyphSlot::Typed");
        let g = doc.glyphs[0].as_typed_arc().expect("typed glyph");
        assert_eq!(g.codepoints, vec![97, 65]);
        assert_eq!(g.layers.len(), 2);
        assert_eq!(g.layers[0].shapes.len(), 1);
        assert_eq!(g.layers[0].anchors.len(), 1);
        assert_eq!(g.layers[0].guides.len(), 1);
    }

    #[test]
    fn cw286_and_cw288_push_splice_delete_typed_fast_paths_and_unknown_layer_key_fallback() {
        let mut store = RustDocStore::new();
        let h = store
            .open_json(
                r#"{
                    "upm": 1000,
                    "version": [1, 0],
                    "glyphs": [
                        {
                            "name": "a",
                            "category": "Base",
                            "layers": [
                                {
                                    "id": "M1",
                                    "width": 500,
                                    "background_layer_id": "BG1",
                                    "location": {"wght": 400.0},
                                    "smart_component_location": {"width": 100.0},
                                    "shapes": [
                                        {
                                            "closed": true,
                                            "nodes": [
                                                {"x": 0, "y": 0, "nodetype": "Line", "smooth": false, "format_specific": {"k": 1}},
                                                {"x": 100, "y": 0, "nodetype": "Line", "smooth": false}
                                            ]
                                        }
                                    ],
                                    "anchors": [
                                        {"name": "top", "x": 50, "y": 700, "format_specific": {"ak": 2}}
                                    ],
                                    "guides": [
                                        {"name": "g1", "pos": {"x": 0.0, "y": 700.0, "angle": 0.0}}
                                    ]
                                }
                            ]
                        }
                    ]
                }"#,
            )
            .unwrap();
        let doc = store.get_mut(h).unwrap();
        assert_eq!(doc.typed_glyph_count(), 1);

        // CW-288: push node in-place stays Typed
        assert_eq!(
            doc.array_push(
                &[
                    PathSeg::Key("glyphs".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("layers".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("shapes".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("nodes".into()),
                ],
                serde_json::json!({"x": 100, "y": 100, "nodetype": "Line", "smooth": false}),
            ),
            3
        );
        assert_eq!(doc.typed_glyph_count(), 1);

        // CW-288: splice nodes, shapes, anchors, guides, layers in-place stays Typed
        let removed_nodes = doc
            .array_splice(
                &[
                    PathSeg::Key("glyphs".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("layers".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("shapes".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("nodes".into()),
                ],
                1,
                1,
                vec![serde_json::json!({"x": 50, "y": 0, "nodetype": "Line", "smooth": false})],
            )
            .unwrap();
        assert_eq!(removed_nodes.len(), 1);
        assert_eq!(doc.typed_glyph_count(), 1);

        let removed_anchors = doc
            .array_splice(
                &[
                    PathSeg::Key("glyphs".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("layers".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("anchors".into()),
                ],
                0,
                0,
                vec![serde_json::json!({"name": "bottom", "x": 50, "y": 0})],
            )
            .unwrap();
        assert!(removed_anchors.is_empty());
        assert_eq!(doc.typed_glyph_count(), 1);

        let removed_guides = doc
            .array_splice(
                &[
                    PathSeg::Key("glyphs".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("layers".into()),
                    PathSeg::Index(0),
                    PathSeg::Key("guides".into()),
                ],
                0,
                1,
                vec![serde_json::json!({"name": "g2", "pos": {"x": 0.0, "y": 500.0, "angle": 0.0}})],
            )
            .unwrap();
        assert_eq!(removed_guides.len(), 1);
        assert_eq!(doc.typed_glyph_count(), 1);

        let removed_layers = doc
            .array_splice(
                &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into())],
                1,
                0,
                vec![serde_json::json!({"id": "M2", "width": 600, "shapes": []})],
            )
            .unwrap();
        assert!(removed_layers.is_empty());
        assert_eq!(doc.typed_glyph_count(), 1);

        // CW-288: delete fast paths stay Typed
        assert!(doc.delete_path(&[
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("background_layer_id".into()),
        ]));
        assert!(doc.delete_path(&[
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("location".into()),
        ]));
        assert!(doc.delete_path(&[
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("smart_component_location".into()),
        ]));
        assert!(doc.delete_path(&[
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("anchors".into()),
            PathSeg::Index(1),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("ak".into()),
        ]));
        assert!(doc.delete_path(&[
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("shapes".into()),
            PathSeg::Index(0),
            PathSeg::Key("nodes".into()),
            PathSeg::Index(0),
            PathSeg::Key("format_specific".into()),
            PathSeg::Key("k".into()),
        ]));
        assert_eq!(doc.typed_glyph_count(), 1, "CW-288: all delete fast paths must stay Typed");

        // CW-286: pushing a layer with an unknown key must fall back to Raw and preserve the key
        assert_eq!(
            doc.array_push(
                &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into())],
                serde_json::json!({"id": "M3", "width": 700, "shapes": [], "customUnknownKey": 42}),
            ),
            3
        );
        assert_eq!(doc.typed_glyph_count(), 0, "CW-286: unknown layer key must fall back to Raw");
        assert_eq!(
            doc.get_path(&[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(2),
                PathSeg::Key("customUnknownKey".into()),
            ])
            .as_deref(),
            Some(&serde_json::json!(42))
        );
    }

    #[test]
    fn cw291_and_cw293_and_cw294_delete_fast_paths_referencing_candidates_and_typed_set_paths() {
        let mut store = RustDocStore::new();
        let h = store
            .open_json(
                r#"{
                    "upm": 1000,
                    "version": [1, 0],
                    "glyphOrder": ["base", "comp", "mdep", "zerolayer", "tail"],
                    "glyphs": [
                        {
                            "name": "base",
                            "category": "Base",
                            "exported": true,
                            "layers": [{"id": "M1", "width": 500, "shapes": [{"closed": true, "nodes": [{"x": 0, "y": 0, "nodetype": "Line", "smooth": false}]}], "anchors": [{"name": "top", "x": 100, "y": 700}]}]
                        },
                        {
                            "name": "comp",
                            "category": "Base",
                            "exported": true,
                            "layers": [{"id": "M1", "width": 500, "shapes": [{"reference": "base", "transform": {"translation": [0, 0], "scale": [1, 1], "rotation": 0, "skew": [0, 0], "order": "Glyphs"}}]}]
                        },
                        {
                            "name": "mdep",
                            "category": "Base",
                            "exported": true,
                            "layers": [{"id": "M1", "width": 500, "format_specific": {"com.schriftgestalt.Glyphs.metricLeft": "=base"}, "shapes": []}]
                        },
                        {
                            "name": "zerolayer",
                            "category": "Base",
                            "exported": true,
                            "format_specific": {"metric_left": "=base"},
                            "layers": []
                        },
                        {
                            "name": "tail",
                            "category": "Base",
                            "exported": true,
                            "layers": [{"id": "M1", "width": 500, "shapes": []}]
                        }
                    ]
                }"#,
            )
            .unwrap();
        let doc = store.get_mut(h).unwrap();

        // CW-293: referencing_glyph_candidates finds component dep, drawing metrics dep, AND zero-layer glyph-level metrics dep.
        let cands = doc
            .referencing_glyph_candidates(&["base".to_string()])
            .unwrap();
        assert_eq!(cands, vec!["comp", "mdep", "zerolayer"]);

        // CW-294: typed in-place set_glyph_slot_path fast paths keep glyph Typed.
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("codepoints".into())],
            serde_json::json!([65, 97]),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("exported".into())],
            serde_json::json!(false),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("production_name".into())],
            serde_json::json!("uni0041"),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into())],
            serde_json::json!({"g1": 1}),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into()), PathSeg::Key("g2".into())],
            serde_json::json!(2),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into()), PathSeg::Index(0), PathSeg::Key("name".into())],
            serde_json::json!("Regular"),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into()), PathSeg::Index(0), PathSeg::Key("background_layer_id".into())],
            serde_json::json!("BG1"),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into()), PathSeg::Index(0), PathSeg::Key("shapes".into()), PathSeg::Index(0), PathSeg::Key("closed".into())],
            serde_json::json!(false),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into()), PathSeg::Index(0), PathSeg::Key("shapes".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into()), PathSeg::Key("sk".into())],
            serde_json::json!("sv"),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into()), PathSeg::Index(0), PathSeg::Key("shapes".into()), PathSeg::Index(0), PathSeg::Key("nodes".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into()), PathSeg::Key("nk".into())],
            serde_json::json!("nv"),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(0), PathSeg::Key("layers".into()), PathSeg::Index(0), PathSeg::Key("anchors".into()), PathSeg::Index(0), PathSeg::Key("format_specific".into()), PathSeg::Key("ak".into())],
            serde_json::json!("av"),
        ));
        assert!(doc.set_path(
            &[PathSeg::Key("glyphs".into()), PathSeg::Index(1), PathSeg::Key("layers".into()), PathSeg::Index(0), PathSeg::Key("shapes".into()), PathSeg::Index(0), PathSeg::Key("reference".into())],
            serde_json::json!("tail"),
        ));
        assert_eq!(doc.typed_glyph_count(), 5, "CW-294: all typed fast paths must keep glyphs Typed");

        // CW-291: pure deletion via array_splice_discard updates glyph_index in place accurately.
        assert!(doc.array_splice_discard(&[PathSeg::Key("glyphs".into())], 1, Some(2), vec![]).unwrap());
        assert_eq!(doc.glyphs.len(), 3);
        assert_eq!(doc.glyph_index.get("base"), Some(&0));
        assert_eq!(doc.glyph_index.get("zerolayer"), Some(&1));
        assert_eq!(doc.glyph_index.get("tail"), Some(&2));
        assert!(doc.glyph_index.get("comp").is_none());
        assert!(doc.glyph_index.get("mdep").is_none());
    }

    #[test]
    fn cw296_meta_delete_glyph_hits_covers_kerning_rtl_groups_and_features() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "first_kern_groups": {
                "grp_only_a": ["a"],
                "grp_ab": ["a", "b"]
            },
            "second_kern_groups": {
                "grp_only_c": ["c"]
            },
            "masters": [
                {
                    "id": "M0",
                    "name": {"dflt": "Regular"},
                    "location": {},
                    "kerning": {"@grp_only_a:x": -20, "x:y": 10},
                    "kerning_rtl": {"x:y": -5}
                },
                {
                    "id": "M1",
                    "name": {"dflt": "Bold"},
                    "location": {},
                    "kerning": {"@grp_ab:x": -15},
                    "kerning_rtl": {"@grp_only_c:x": -30}
                },
                {
                    "id": "M2",
                    "name": {"dflt": "Malformed"},
                    "location": {},
                    "kerning": {"badkey": 5},
                    "kerning_rtl": {"x:y": {"nested": -10}}
                }
            ],
            "features": {
                "classes": {"cls1": {"code": "x y z"}},
                "features": [["liga", {"code": "sub a b by a_b;"}]],
                "prefixes": {"pref": {"code": "# ok"}}
            },
            "glyphs": []
        });
        let doc = RustDoc::from_json_str(&font_json.to_string()).unwrap();

        // Deleting "a": hits first_kern_groups (empties grp_only_a -> M0 kerning),
        // does NOT empty grp_ab (so M1 kerning untouched), hits M2 malformed kerning/rtl,
        // and hits features ("sub a b by a_b;").
        let del_a: HashSet<&str> = ["a"].into_iter().collect();
        let hits_a = doc.meta_delete_glyph_hits(&del_a);
        assert!(hits_a.first_kern_groups_hit);
        assert!(!hits_a.second_kern_groups_hit);
        assert_eq!(hits_a.kerning_stations, vec![0, 2]);
        assert_eq!(hits_a.rtl_kerning_stations, vec![2]);
        assert!(hits_a.features_hit);

        // Deleting "c": hits second_kern_groups (empties grp_only_c -> M1 kerning_rtl),
        // does NOT hit features.
        let del_c: HashSet<&str> = ["c"].into_iter().collect();
        let hits_c = doc.meta_delete_glyph_hits(&del_c);
        assert!(!hits_c.first_kern_groups_hit);
        assert!(hits_c.second_kern_groups_hit);
        assert_eq!(hits_c.kerning_stations, vec![2]);
        assert_eq!(hits_c.rtl_kerning_stations, vec![1, 2]);
        assert!(!hits_c.features_hit);

        // Deleting untouched glyph "z_none": only malformed station M2 hits.
        let del_none: HashSet<&str> = ["z_none"].into_iter().collect();
        let hits_none = doc.meta_delete_glyph_hits(&del_none);
        assert!(!hits_none.first_kern_groups_hit);
        assert!(!hits_none.second_kern_groups_hit);
        assert_eq!(hits_none.kerning_stations, vec![2]);
        assert_eq!(hits_none.rtl_kerning_stations, vec![2]);
        assert!(!hits_none.features_hit);
    }

    #[test]
    fn cw297_node_and_anchor_format_specific_mutate_in_place_without_fallback() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [{"id": "M1", "name": {"dflt": "Regular"}, "location": {}}],
            "glyphs": [{
                "name": "a",
                "category": "Base",
                "exported": true,
                "layers": [{
                    "id": "M1",
                    "width": 500.0,
                    "master": {"type": "DefaultForMaster", "master": "M1"},
                    "shapes": [{
                        "nodes": [{"x": 10.0, "y": 20.0, "nodetype": "Line", "smooth": false}],
                        "closed": true
                    }],
                    "anchors": [{"name": "top", "x": 250.0, "y": 700.0}]
                }]
            }]
        });
        let mut doc = RustDoc::from_json_str(&font_json.to_string()).unwrap();
        assert_eq!(doc.typed_glyph_count(), 1);
        let ptr_before = Arc::as_ptr(doc.glyphs[0].as_typed_arc().unwrap());

        // Whole-map node.format_specific write must hit the typed in-place fast path
        // (same Arc allocation when strong_count == 1, no GlyphSlot::from_value rebuild).
        assert!(doc.set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("shapes".into()),
                PathSeg::Index(0),
                PathSeg::Key("nodes".into()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".into()),
            ],
            serde_json::json!({"com.counterpunch.nodeTag": 42}),
        ));
        let ptr_after_node = Arc::as_ptr(doc.glyphs[0].as_typed_arc().unwrap());
        assert_eq!(
            ptr_before, ptr_after_node,
            "CW-297: node.format_specific must mutate Arc<Glyph> in place without fallback rebuild"
        );

        // Whole-map anchor.format_specific write must also hit the typed in-place fast path.
        assert!(doc.set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("anchors".into()),
                PathSeg::Index(0),
                PathSeg::Key("format_specific".into()),
            ],
            serde_json::json!({"com.counterpunch.anchorTag": "ok"}),
        ));
        let ptr_after_anchor = Arc::as_ptr(doc.glyphs[0].as_typed_arc().unwrap());
        assert_eq!(
            ptr_before, ptr_after_anchor,
            "CW-297: anchor.format_specific must mutate Arc<Glyph> in place without fallback rebuild"
        );

        // Verify values stored cleanly on the typed glyph.
        let g = doc.glyphs[0].as_typed_arc().unwrap();
        if let babelfont::Shape::Path(p) = &g.layers[0].shapes[0] {
            assert_eq!(
                p.nodes[0].format_specific.get("com.counterpunch.nodeTag"),
                Some(&serde_json::json!(42))
            );
        } else {
            panic!("expected Path shape");
        }
        assert_eq!(
            g.layers[0].anchors[0]
                .format_specific
                .get("com.counterpunch.anchorTag"),
            Some(&serde_json::json!("ok"))
        );
    }

    #[test]
    fn sandbox_write_guard_locks_live_doc_and_allows_sandbox_and_child_clones() {
        let mut store = RustDocStore::new();
        let live = store
            .open_json(r#"{"upm": 1000, "glyphs": [{"name": "a", "layers": []}]}"#)
            .unwrap();
        let other = store
            .open_json(r#"{"upm": 1000, "glyphs": [{"name": "b", "layers": []}]}"#)
            .unwrap();
        let work = store.copy_doc(live).unwrap();

        // Empty token and unknown handle are rejected.
        assert!(store.enter_sandbox_write_guard(work, String::new()).is_err());
        assert!(store
            .enter_sandbox_write_guard(999_999, "tok-1".to_string())
            .is_err());

        // Enter sandbox guard on `work`.
        store
            .enter_sandbox_write_guard(work, "secret-token-123".to_string())
            .unwrap();
        assert!(store.is_sandbox_guard_active());
        assert!(!store.is_handle_writable(live));
        assert!(!store.is_handle_writable(other));
        assert!(store.is_handle_writable(work));

        // Nested guard entry is rejected.
        assert!(store
            .enter_sandbox_write_guard(live, "hijack".to_string())
            .is_err());

        // Live and other handles cannot be mutated or closed.
        assert!(store.get_mut(live).is_none());
        assert!(store.assert_handle_writable(live).is_err());
        assert!(!store.close_doc(live));
        assert!(store.get(live).is_some());
        assert!(store.get_mut(other).is_none());
        assert!(!store.close_doc(other));

        // Work handle can still be mutated.
        assert!(store.get_mut(work).is_some());

        // Child clone created from work (e.g., `with font.copy() as trial:`) is writable and closeable.
        let child = store.copy_doc(work).unwrap();
        assert!(store.is_handle_writable(child));
        assert!(store.get_mut(child).is_some());
        assert!(store.close_doc(child));
        assert!(store.get(child).is_none());

        // Wrong token cannot exit guard.
        assert!(store.exit_sandbox_write_guard("wrong-token").is_err());
        assert!(store.is_sandbox_guard_active());
        assert!(store.get_mut(live).is_none());

        // Matching token exits guard and restores live writability.
        store.exit_sandbox_write_guard("secret-token-123").unwrap();
        assert!(!store.is_sandbox_guard_active());
        assert!(store.is_handle_writable(live));
        assert!(store.get_mut(live).is_some());
        assert!(store.close_doc(work));
    }

    #[test]
    fn canonicalize_drawings_strips_false_interpolated_and_redundant_station_names() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "masters": [
                { "id": "M1", "name": { "dflt": "Regular" } },
                { "id": "M2", "name": "Bold" }
            ],
            "glyphs": [
                {
                    "id": "g-typed",
                    "name": "A",
                    "category": "Base",
                    "layers": [
                        {
                            "id": "L1",
                            "name": "Regular",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": [],
                            "format_specific": { "isInterpolated": false, "keepMe": 1 }
                        },
                        {
                            "id": "L2",
                            "name": "",
                            "width": 650,
                            "master": { "type": "DefaultForMaster", "master": "M2" },
                            "shapes": []
                        },
                        {
                            "id": "L3",
                            "name": "CustomName",
                            "width": 620,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": [],
                            "format_specific": { "isInterpolated": true }
                        },
                        {
                            "id": "L4",
                            "name": "Regular",
                            "width": 610,
                            "master": { "type": "AssociatedWithMaster", "master": "M1" },
                            "shapes": []
                        }
                    ]
                },
                {
                    "id": "g-raw",
                    "name": "B",
                    "layers": [
                        {
                            "id": "RB1",
                            "name": "Bold",
                            "width": 500,
                            "isInterpolated": false,
                            "master": { "type": "DefaultForMaster", "master": "M2" },
                            "shapes": []
                        }
                    ]
                }
            ]
        });

        let mut doc = RustDoc::from_value(font_json).unwrap();
        assert!(matches!(doc.glyphs[0], GlyphSlot::Typed(_)));
        assert!(matches!(doc.glyphs[1], GlyphSlot::Raw(_)));

        let rev_before = doc.revision;
        assert!(doc.canonicalize_drawings());
        assert_eq!(doc.revision, rev_before + 1);

        // Idempotent: second call reports false and does not bump revision.
        assert!(!doc.canonicalize_drawings());
        assert_eq!(doc.revision, rev_before + 1);

        let a_val = doc.glyphs[0].to_value();
        let a_layers = a_val["layers"].as_array().unwrap();
        // L1: matching station name ("Regular") stripped, isInterpolated: false stripped, keepMe kept.
        assert!(a_layers[0].get("name").is_none());
        assert!(a_layers[0]["format_specific"].get("isInterpolated").is_none());
        assert_eq!(a_layers[0]["format_specific"]["keepMe"], serde_json::json!(1));
        // L2: empty default-station name stripped.
        assert!(a_layers[1].get("name").is_none());
        // L3: custom name preserved, isInterpolated: true preserved.
        assert_eq!(a_layers[2]["name"], serde_json::json!("CustomName"));
        assert_eq!(
            a_layers[2]["format_specific"]["isInterpolated"],
            serde_json::json!(true)
        );
        // L4: non-default-station drawing name preserved even if it matches station name.
        assert_eq!(a_layers[3]["name"], serde_json::json!("Regular"));

        let b_val = doc.glyphs[1].to_value();
        let b_layers = b_val["layers"].as_array().unwrap();
        assert!(b_layers[0].get("isInterpolated").is_none());
        assert!(b_layers[0].get("name").is_none());
    }

    #[test]
    fn ct20_clear_cached_shared_align_and_canonicalize_drawings_in_place() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "glyphOrder": ["B", "A"],
            "masters": [
                { "id": "M1", "name": { "dflt": "Regular" }, "location": {}, "metrics": {} }
            ],
            "glyphs": [
                {
                    "id": "g-a",
                    "name": "A",
                    "category": "Base",
                    "exported": true,
                    "layers": [
                        {
                            "id": "L1",
                            "name": "Regular",
                            "width": 500,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": [],
                            "format_specific": { "isInterpolated": false }
                        }
                    ]
                },
                {
                    "id": "g-b",
                    "name": "B",
                    "category": "Base",
                    "exported": true,
                    "layers": [
                        {
                            "id": "L2",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": []
                        }
                    ]
                }
            ]
        });

        let mut doc = RustDoc::from_value(font_json).unwrap();
        // Warm cached_shared, then verify clear_cached_shared drops it.
        let shared1 = doc.to_shared_active_font_arc().unwrap();
        assert!(doc.cached_shared.is_some());
        drop(shared1);
        doc.clear_cached_shared();
        assert!(doc.cached_shared.is_none());

        // Warm cached_shared, then verify canonicalize_drawings drops it before
        // Arc::make_mut so the Typed glyph mutates in place (same Arc ptr) and
        // does not leave a stale cached_shared.
        let _ = doc.to_shared_active_font_arc().unwrap();
        assert!(doc.cached_shared.is_some());
        let ptr_before = doc.glyphs[0]
            .as_typed_arc()
            .map(Arc::as_ptr)
            .expect("typed glyph A");
        assert!(doc.canonicalize_drawings());
        assert!(
            doc.cached_shared.is_none(),
            "CT-20: canonicalize_drawings must clear cached_shared"
        );
        let ptr_after = doc.glyphs[0]
            .as_typed_arc()
            .map(Arc::as_ptr)
            .expect("typed glyph A");
        assert_eq!(
            ptr_before, ptr_after,
            "CT-20: canonicalize_drawings must mutate Typed glyph in place when only cached_shared held a ref"
        );

        // Warm cached_shared, then verify align_glyphs_to_glyph_order clears it
        // and rebuilds with the new glyph order.
        let _ = doc.to_shared_active_font_arc().unwrap();
        assert!(doc.cached_shared.is_some());
        doc.align_glyphs_to_glyph_order();
        assert!(
            doc.cached_shared.is_none(),
            "CT-20: align_glyphs_to_glyph_order must clear cached_shared"
        );
        assert_eq!(doc.glyphs[0].name(), Some("B"));
        assert_eq!(doc.glyphs[1].name(), Some("A"));
        let shared2 = doc.to_shared_active_font_arc().unwrap();
        assert_eq!(shared2.glyphs[0].name.as_str(), "B");
        assert_eq!(shared2.glyphs[1].name.as_str(), "A");
    }

    #[test]
    fn wave9_drawing_offset_never_leaks_or_clobbers_in_doc_store() {
        use serde_json::json;
        // 1. GlyphSlot::from_value clears stale internal drawingOffset in format_specific when offset is omitted.
        let font_json = json!({
            "upm": 1000,
            "axes": [],
            "masters": [{ "id": "M1", "name": { "dflt": "Regular" }, "location": {} }],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "exported": true,
                    "layers": [
                        {
                            "id": "L1",
                            "width": 500,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": [],
                            "format_specific": {
                                "com.counterpunch.drawingOffset": 77.0,
                                "user.key": "keep"
                            }
                        }
                    ]
                }
            ]
        });
        let mut doc = RustDoc::from_value(font_json).unwrap();
        let g = doc.glyphs[0].as_typed_arc().expect("typed glyph A");
        assert_eq!(crate::metrics::drawing_offset(&g.layers[0]), 0.0);
        assert_eq!(
            g.layers[0].format_specific.get("user.key"),
            Some(&json!("keep"))
        );

        // 2. Set offset = 42.5, then clear_glyph_format_specific (both unique and shared Arc paths).
        assert!(doc.set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
                PathSeg::Key("offset".into()),
            ],
            json!(42.5),
        ));
        // Unique Arc path:
        assert!(doc.clear_glyph_format_specific(0));
        let g_after_unique = doc.glyphs[0].as_typed_arc().expect("typed glyph A");
        assert_eq!(crate::metrics::drawing_offset(&g_after_unique.layers[0]), 42.5);
        assert!(g_after_unique.layers[0].format_specific.get("user.key").is_none());

        // Shared Arc path (hold an extra Arc clone + add a public key first):
        let mut merge_entries = serde_json::Map::new();
        merge_entries.insert("user.key2".to_string(), json!("v2"));
        doc.merge_non_compile_format_specific(0, Some(0), merge_entries);
        let shared_hold = Arc::clone(doc.glyphs[0].as_typed_arc().expect("typed glyph A"));
        assert_eq!(crate::metrics::drawing_offset(&shared_hold.layers[0]), 42.5);
        assert_eq!(
            shared_hold.layers[0].format_specific.get("user.key2"),
            Some(&json!("v2"))
        );
        assert!(doc.clear_glyph_format_specific(0));
        drop(shared_hold);
        let g_after_shared = doc.glyphs[0].as_typed_arc().expect("typed glyph A");
        assert_eq!(crate::metrics::drawing_offset(&g_after_shared.layers[0]), 42.5);
        assert!(g_after_shared.layers[0].format_specific.get("user.key2").is_none());

        // 3. set_glyph_slot_path for ["layers", 0] without offset resets Layer.offset to 0.0.
        assert!(doc.set_path(
            &[
                PathSeg::Key("glyphs".into()),
                PathSeg::Index(0),
                PathSeg::Key("layers".into()),
                PathSeg::Index(0),
            ],
            json!({
                "id": "L1",
                "width": 500,
                "master": { "type": "DefaultForMaster", "master": "M1" },
                "shapes": [],
                "format_specific": {
                    "user.key3": "v3"
                }
            }),
        ));
        let g_replaced = doc.glyphs[0].as_typed_arc().expect("typed glyph A");
        assert_eq!(crate::metrics::drawing_offset(&g_replaced.layers[0]), 0.0);
        assert_eq!(
            g_replaced.layers[0].format_specific.get("user.key3"),
            Some(&json!("v3"))
        );

        // 4. Native Layer.offset round-trips directly through serde_json without hoisting.
        let mut layer = g_replaced.layers[0].clone();
        crate::metrics::set_drawing_offset(&mut layer, 25.0);
        let serialized = serde_json::to_value(&layer).unwrap();
        assert_eq!(serialized["offset"], json!(25.0));
        assert!(serialized["format_specific"]
            .get("com.counterpunch.drawingOffset")
            .is_none());
    }

    #[test]
    fn cw7_zero_offset_omitted_after_set_and_reset_on_modified_and_sibling_layers() {
        use serde_json::json;

        let font_json = json!({
            "upm": 1000,
            "axes": [],
            "masters": [
                { "id": "M1", "name": { "dflt": "Regular" }, "location": {} },
                { "id": "M2", "name": { "dflt": "Bold" }, "location": {} }
            ],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "layers": [
                        {
                            "id": "L1",
                            "width": 500,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": []
                        },
                        {
                            "id": "L2",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M2" },
                            "shapes": []
                        }
                    ]
                },
                {
                    "name": "B_raw",
                    "layers": [
                        {
                            "id": "L1_raw",
                            "width": 500,
                            "offset": 0,
                            "shapes": []
                        },
                        {
                            "id": "L2_raw",
                            "width": 600,
                            "shapes": []
                        }
                    ]
                }
            ]
        });

        let mut doc = RustDoc::from_value(font_json).unwrap();
        assert!(matches!(doc.glyphs[0], GlyphSlot::Typed(_)));
        assert!(matches!(doc.glyphs[1], GlyphSlot::Raw(_)));

        // Typed glyph: set offset = 15.0 on L1 via drawing_set_offset.
        // L1 emits "offset": 15.0; sibling L2 must omit "offset".
        assert!(doc.drawing_set_offset(0, 0, 15.0));
        let parsed: Value = serde_json::from_str(&doc.to_json_string().unwrap()).unwrap();
        assert_eq!(parsed["glyphs"][0]["layers"][0].get("offset"), Some(&json!(15.0)));
        assert!(
            parsed["glyphs"][0]["layers"][1].get("offset").is_none(),
            "sibling layer must not emit explicit offset: 0"
        );

        // Reset L1 offset back to 0.0 -> both L1 and sibling L2 omit "offset".
        assert!(doc.drawing_set_offset(0, 0, 0.0));
        let parsed: Value = serde_json::from_str(&doc.to_json_string().unwrap()).unwrap();
        assert!(
            parsed["glyphs"][0]["layers"][0].get("offset").is_none(),
            "modified layer must omit offset after reset to 0.0"
        );
        assert!(
            parsed["glyphs"][0]["layers"][1].get("offset").is_none(),
            "sibling layer must omit offset after reset to 0.0"
        );
        let l0_off_path = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(0),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("offset".into()),
        ];
        assert!(doc.get_path(&l0_off_path).is_none());
        assert_eq!(doc.get_path_kind(&l0_off_path), 0);

        // Typed glyph: set_path to 15.0 then reset via set_path to 0.0.
        assert!(doc.set_path(&l0_off_path, json!(15.0)));
        assert_eq!(doc.get_path(&l0_off_path).as_deref(), Some(&json!(15.0)));
        assert_eq!(doc.get_path_kind(&l0_off_path), 4);
        assert!(doc.set_path(&l0_off_path, json!(0.0)));
        let parsed: Value = serde_json::from_str(&doc.to_json_string().unwrap()).unwrap();
        assert!(parsed["glyphs"][0]["layers"][0].get("offset").is_none());
        assert!(parsed["glyphs"][0]["layers"][1].get("offset").is_none());

        // Raw glyph: initial "offset": 0 was stripped on construction; drawing_set_offset & set_path omit 0.0.
        let parsed_raw_init: Value = serde_json::from_str(&doc.to_json_string().unwrap()).unwrap();
        assert!(parsed_raw_init["glyphs"][1]["layers"][0].get("offset").is_none());

        assert!(doc.drawing_set_offset(1, 0, 15.0));
        assert!(doc.drawing_set_offset(1, 0, 0.0));
        let raw_off_path = [
            PathSeg::Key("glyphs".into()),
            PathSeg::Index(1),
            PathSeg::Key("layers".into()),
            PathSeg::Index(0),
            PathSeg::Key("offset".into()),
        ];
        let parsed: Value = serde_json::from_str(&doc.to_json_string().unwrap()).unwrap();
        assert!(parsed["glyphs"][1]["layers"][0].get("offset").is_none());
        assert!(parsed["glyphs"][1]["layers"][1].get("offset").is_none());

        assert!(doc.set_path(&raw_off_path, json!(15.0)));
        assert!(doc.set_path(&raw_off_path, json!(0.0)));
        let parsed: Value = serde_json::from_str(&doc.to_json_string().unwrap()).unwrap();
        assert!(parsed["glyphs"][1]["layers"][0].get("offset").is_none());
        assert!(parsed["glyphs"][1]["layers"][1].get("offset").is_none());
    }

    #[test]
    fn scan_component_graph_and_metrics_key_entries_match_model_contract() {
        use serde_json::json;
        let mut font = json!({
            "upm": 1000,
            "axes": [],
            "masters": [{ "id": "M1", "name": { "dflt": "Regular" }, "location": {} }],
            "glyphs": [
                {
                    "name": "A",
                    "layers": [
                        {
                            "id": "L_A",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "shapes": []
                        }
                    ]
                },
                {
                    "name": "Aacute",
                    "format_specific": { "metric_left": "A" },
                    "layers": [
                        {
                            "id": "L_Aacute",
                            "width": 600,
                            "master": { "type": "DefaultForMaster", "master": "M1" },
                            "format_specific": {
                                "com.schriftgestalt.Glyphs.metricRight": "=A+10"
                            },
                            "shapes": [
                                {
                                    "reference": "A",
                                    "transform": { "translation": [0.0, 0.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "tcenter": [0.0, 0.0] },
                                    "format_specific": { "com.schriftgestalt.Glyphs.alignment": 1 }
                                },
                                {
                                    "reference": "acutecomb",
                                    "transform": { "translation": [200.0, 0.0], "scale": [1.0, 1.0], "rotation": 0.0, "skew": [0.0, 0.0], "tcenter": [0.0, 0.0] },
                                    "format_specific": { "com.schriftgestalt.Glyphs.alignment": 1 }
                                }
                            ]
                        },
                        {
                            "id": "L_Aacute_bg",
                            "width": 600,
                            "is_background": true,
                            "master": { "type": "AssociatedWithMaster", "master": "M1" },
                            "shapes": []
                        }
                    ]
                }
            ]
        });
        let doc = RustDoc::from_value(font.take()).unwrap();

        let graph = doc.scan_component_graph();
        assert_eq!(graph.len(), 1);
        assert_eq!(graph[0].0, "Aacute");
        assert_eq!(graph[0].1, vec!["A".to_string(), "acutecomb".to_string()]);
        assert!(graph[0].2, "Aacute should be flagged as automatic-aligned");

        let keys = doc.scan_metrics_key_entries();
        assert_eq!(keys.len(), 2, "background layer and unkeyed glyph A must be excluded");
        assert_eq!(keys[0].0, "Aacute");
        assert_eq!(keys[0].1, "L_Aacute");
        assert_eq!(keys[0].2, "left");
        assert_eq!(
            keys[0].3,
            crate::metrics::ParsedMetricsKey::GlyphRef {
                glyph_name: Some("A".to_string()),
                offset_y: None,
                op: None,
                opposite_side: false,
            }
        );
        assert_eq!(keys[1].0, "Aacute");
        assert_eq!(keys[1].1, "L_Aacute");
        assert_eq!(keys[1].2, "right");
        assert_eq!(
            keys[1].3,
            crate::metrics::ParsedMetricsKey::GlyphRef {
                glyph_name: Some("A".to_string()),
                offset_y: None,
                op: Some((crate::metrics::MetricsOp::Add, 10.0)),
                opposite_side: false,
            }
        );
    }

    #[test]
    fn cw2_with_layer_mut_result_discards_delta_on_err() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "axes": [],
            "masters": [{"id": "m1", "name": {"dflt": "Regular"}, "location": {}, "metrics": {}}],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "exported": true,
                    "layers": [{
                        "id": "m1",
                        "width": 500.0,
                        "master": {"type": "DefaultForMaster", "master": "m1"},
                        "shapes": [],
                        "anchors": []
                    }]
                }
            ]
        });
        let mut doc = RustDoc::from_value(font_json).expect("open doc");
        let rev_before = doc.revision;
        let res = doc
            .with_layer_mut_result(|layer| -> Result<(), &'static str> {
                if let Some(a) = layer.get_glyph_mut("A") {
                    a.layers[0].width = 999.0;
                }
                Err("boom")
            })
            .expect("outer ok");
        assert_eq!(res, Err("boom"));
        assert_eq!(doc.revision, rev_before);
        let a = doc.glyphs[0].as_typed_arc().expect("typed");
        assert_eq!(a.layers[0].width, 500.0);
    }

    #[test]
    fn cw4_glyph_order_resort_without_meta_glyph_order_updates_cached_shared() {
        let font_json = serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "axes": [],
            "masters": [{"id": "m1", "name": {"dflt": "Regular"}, "location": {}, "metrics": {}}],
            "glyphs": [
                {
                    "name": "A",
                    "category": "Base",
                    "exported": true,
                    "layers": [{"id": "m1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "m1"}, "shapes": [], "anchors": []}]
                },
                {
                    "name": "B",
                    "category": "Base",
                    "exported": true,
                    "layers": [{"id": "m1", "width": 500.0, "master": {"type": "DefaultForMaster", "master": "m1"}, "shapes": [], "anchors": []}]
                }
            ]
        });
        let mut doc = RustDoc::from_value(font_json).expect("open doc");
        assert!(!doc.meta.contains_key("glyphOrder"));

        // Warm `cached_shared` before reordering.
        let shared_before = doc.to_shared_unified_arc().expect("shared before");
        let names_before: Vec<&str> = shared_before
            .glyphs
            .iter()
            .map(|g| g.name.as_str())
            .collect();
        assert_eq!(names_before, vec!["A", "B"]);
        let topo_before = doc.topology_revision;

        // Reorder via `with_layer_mut`.
        doc.with_layer_mut(|layer| {
            *layer.glyph_order_mut() = vec![SmolStr::new("B"), SmolStr::new("A")];
        })
        .expect("reorder");

        assert!(doc.topology_revision > topo_before);
        let shared_after = doc.to_shared_unified_arc().expect("shared after");
        let names_after: Vec<&str> = shared_after
            .glyphs
            .iter()
            .map(|g| g.name.as_str())
            .collect();
        assert_eq!(names_after, vec!["B", "A"]);
        assert_eq!(shared_after.glyph_index.get("B"), Some(&0));
        assert_eq!(shared_after.glyph_index.get("A"), Some(&1));
    }
}
