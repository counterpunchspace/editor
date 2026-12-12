//! Pure-Rust OpenType shaping powered by `harfrust` + `read-fonts`.
//!
//! Identical across native CPython (`counterpunch-py`) and WASM with zero C/C++
//! build dependencies.

use crate::error::{CoreError, CoreResult};
use harfrust::{Buffer, Direction, Feature, Font as HrFont, Language, Script, ShapeOptions, ShaperFont, Tag};
use read_fonts::TableProvider;
use serde::{Deserialize, Serialize};
use skrifa::instance::{LocationRef, Size};
use skrifa::outline::{DrawSettings, OutlinePen};
use skrifa::MetadataProvider as _;
use std::fmt::Write as _;
use std::str::FromStr;
use std::sync::Arc;

/// Cached `harfrust` + `skrifa` font handle with pre-parsed `HrFont` and
/// pre-computed `skrifa::instance::Location`. Rebuilt only on font creation or
/// variation changes, avoiding per-call TTF re-parsing and variation instancing.
pub struct CachedShaperFont {
    ttf_bytes: Arc<Vec<u8>>,
    base_font: HrFont,
    active_font: HrFont,
    skrifa_location: skrifa::instance::Location,
}

impl CachedShaperFont {
    /// Parse `ttf_bytes` once and cache the base `HrFont` + default `skrifa` location.
    pub fn new(ttf_bytes: Arc<Vec<u8>>) -> CoreResult<Self> {
        let base_font = HrFont::new(ttf_bytes.as_ref().clone(), 0).ok_or_else(|| {
            CoreError::Shaping("Failed to parse compiled font bytes".to_string())
        })?;
        let active_font = base_font.clone();
        let skrifa_location = skrifa::FontRef::new(ttf_bytes.as_slice())
            .map(|f| f.axes().location(std::iter::empty::<(&str, f32)>()))
            .unwrap_or_default();
        Ok(Self {
            ttf_bytes,
            base_font,
            active_font,
            skrifa_location,
        })
    }

    /// Return a new `CachedShaperFont` sharing the same `ttf_bytes` and `base_font`
    /// with updated variation coordinates.
    pub fn with_variations(&self, variations: &[(&str, f32)]) -> Self {
        let active_font = if variations.is_empty() {
            self.base_font.clone()
        } else {
            let hr_vars: Vec<harfrust::font::Variation> = variations
                .iter()
                .filter_map(|(tag_str, val)| {
                    let tag = Tag::from_str(tag_str).ok()?;
                    Some(harfrust::font::Variation::new(tag, *val))
                })
                .collect();
            self.base_font.instance_builder().variations(hr_vars).build()
        };
        let skrifa_location = skrifa::FontRef::new(self.ttf_bytes.as_slice())
            .map(|f| f.axes().location(variations.iter().copied()))
            .unwrap_or_default();
        Self {
            ttf_bytes: Arc::clone(&self.ttf_bytes),
            base_font: self.base_font.clone(),
            active_font,
            skrifa_location,
        }
    }

    /// Shape `text` using the cached `HrFont` without `post` glyph-name lookup,
    /// returning a packed `Vec<i32>` of `[g, cl, ax, ay, dx, dy, ...]` with
    /// UTF-16 code-unit cluster offsets matching JavaScript strings and `harfbuzz.js`.
    pub fn shape_packed_utf16(
        &self,
        text: &str,
        features: &[&str],
        direction: Option<&str>,
        script: Option<&str>,
        language: Option<&str>,
    ) -> CoreResult<Vec<i32>> {
        let shaper_font = ShaperFont::new(&self.active_font);
        let mut buffer = Buffer::new();
        buffer.push_str(text);

        if let Some(dir_str) = direction {
            let dir = match dir_str.to_ascii_lowercase().as_str() {
                "ltr" => Some(Direction::LeftToRight),
                "rtl" => Some(Direction::RightToLeft),
                "ttb" => Some(Direction::TopToBottom),
                "btt" => Some(Direction::BottomToTop),
                _ => None,
            };
            if let Some(d) = dir {
                buffer.set_direction(d);
            }
        }
        if let Some(script_str) = script {
            if !script_str.is_empty() {
                if let Ok(sc) = Script::from_str(script_str) {
                    buffer.set_script(Some(sc));
                }
            }
        }
        if let Some(lang_str) = language {
            if !lang_str.is_empty() {
                if let Ok(lang) = Language::from_str(lang_str) {
                    buffer.set_language(Some(lang));
                }
            }
        }
        buffer.guess_segment_properties();

        let hr_features: Vec<Feature> = features
            .iter()
            .filter_map(|f| Feature::from_str(f).ok())
            .collect();

        harfrust::shape(
            &shaper_font,
            &mut buffer,
            ShapeOptions::new().features(&hr_features),
        )
        .map_err(|e| CoreError::Shaping(format!("harfrust shaping failed: {e:?}")))?;

        let infos = buffer.glyph_infos();
        let positions = buffer.glyph_positions();
        let mut packed = Vec::with_capacity(infos.len() * 6);

        if text.is_ascii() {
            for (info, pos) in infos.iter().zip(positions.iter()) {
                packed.push(info.glyph_id as i32);
                packed.push(info.cluster as i32);
                packed.push(pos.x_advance);
                packed.push(pos.y_advance);
                packed.push(pos.x_offset);
                packed.push(pos.y_offset);
            }
        } else {
            let mut utf8_to_utf16 = vec![0u32; text.len() + 1];
            let mut u16_pos = 0u32;
            for (byte_idx, ch) in text.char_indices() {
                let ch_u16_len = ch.len_utf16() as u32;
                let ch_u8_len = ch.len_utf8();
                for b in 0..ch_u8_len {
                    utf8_to_utf16[byte_idx + b] = u16_pos;
                }
                u16_pos += ch_u16_len;
            }
            utf8_to_utf16[text.len()] = u16_pos;

            for (info, pos) in infos.iter().zip(positions.iter()) {
                let cl = utf8_to_utf16
                    .get(info.cluster as usize)
                    .copied()
                    .unwrap_or(info.cluster);
                packed.push(info.glyph_id as i32);
                packed.push(cl as i32);
                packed.push(pos.x_advance);
                packed.push(pos.y_advance);
                packed.push(pos.x_offset);
                packed.push(pos.y_offset);
            }
        }

        Ok(packed)
    }

    /// Horizontal advance width for `glyph_id` using the cached `skrifa` location.
    pub fn glyph_h_advance(&self, glyph_id: u32) -> f32 {
        let Ok(font) = skrifa::FontRef::new(self.ttf_bytes.as_slice()) else {
            return 0.0;
        };
        let metrics = font.glyph_metrics(
            Size::unscaled(),
            LocationRef::new(self.skrifa_location.coords()),
        );
        metrics
            .advance_width(skrifa::GlyphId::new(glyph_id))
            .unwrap_or(0.0)
    }

    /// SVG path string (`M...L...Q...C...Z`) for `glyph_id` using the cached `skrifa` location.
    pub fn glyph_to_svg_path(&self, glyph_id: u32) -> String {
        let Ok(font) = skrifa::FontRef::new(self.ttf_bytes.as_slice()) else {
            return String::new();
        };
        let outlines = font.outline_glyphs();
        let Some(glyph) = outlines.get(skrifa::GlyphId::new(glyph_id)) else {
            return String::new();
        };
        let settings = DrawSettings::unhinted(
            Size::unscaled(),
            LocationRef::new(self.skrifa_location.coords()),
        );
        let mut pen = SvgPathPen { out: String::new() };
        if glyph.draw(settings, &mut pen).is_err() {
            return String::new();
        }
        pen.out
    }

    /// Glyph name for `glyph_id` from the `post` table (falling back to `gid<N>`
    /// when within `maxp.num_glyphs`, or `""` when out of range), matching `hbFont.glyphName(gid)`.
    pub fn glyph_name(&self, glyph_id: u32) -> String {
        let Ok(font) = read_fonts::FontRef::new(self.ttf_bytes.as_slice()) else {
            return String::new();
        };
        if let Ok(maxp) = font.maxp() {
            if glyph_id >= u32::from(maxp.num_glyphs()) {
                return String::new();
            }
        }
        if let Ok(post) = font.post() {
            if let Some(name) = post.glyph_name(read_fonts::types::GlyphId16::new(glyph_id as u16))
            {
                return name.to_string();
            }
        }
        format!("gid{glyph_id}")
    }
}

/// One shaped glyph returned by `shape_ttf_bytes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShapedGlyph {
    pub glyph_id: u32,
    pub glyph_name: String,
    pub cluster: u32,
    pub x_advance: i32,
    pub y_advance: i32,
    pub x_offset: i32,
    pub y_offset: i32,
}

/// Shape `text` against compiled TTF/OTF bytes using `harfrust`.
///
/// - `variations`: list of `(axis_tag, user_coord)` pairs, e.g. `[("wght", 700.0)]`.
/// - `features`: list of OpenType feature strings, e.g. `["liga", "-kern", "ss01=1"]`.
pub fn shape_ttf_bytes(
    ttf_bytes: &[u8],
    text: &str,
    variations: &[(&str, f32)],
    features: &[&str],
) -> CoreResult<Vec<ShapedGlyph>> {
    shape_ttf_bytes_ex(ttf_bytes, text, variations, features, None, None, None)
}

/// Shape `text` with optional explicit direction (`"ltr"`/`"rtl"`/`"ttb"`/`"btt"`),
/// script tag (e.g. `"Arab"`, `"Latn"`), and BCP-47 language tag (e.g. `"ar"`, `"en"`).
pub fn shape_ttf_bytes_ex(
    ttf_bytes: &[u8],
    text: &str,
    variations: &[(&str, f32)],
    features: &[&str],
    direction: Option<&str>,
    script: Option<&str>,
    language: Option<&str>,
) -> CoreResult<Vec<ShapedGlyph>> {
    let base_font = HrFont::new(ttf_bytes.to_vec(), 0)
        .ok_or_else(|| CoreError::Shaping("Failed to parse compiled font bytes".to_string()))?;

    let font = if variations.is_empty() {
        base_font
    } else {
        let hr_vars: Vec<harfrust::font::Variation> = variations
            .iter()
            .filter_map(|(tag_str, val)| {
                let tag = Tag::from_str(tag_str).ok()?;
                Some(harfrust::font::Variation::new(tag, *val))
            })
            .collect();
        base_font.instance_builder().variations(hr_vars).build()
    };

    let shaper_font = ShaperFont::new(&font);
    let mut buffer = Buffer::new();
    buffer.push_str(text);

    if let Some(dir_str) = direction {
        let dir = match dir_str.to_ascii_lowercase().as_str() {
            "ltr" => Some(Direction::LeftToRight),
            "rtl" => Some(Direction::RightToLeft),
            "ttb" => Some(Direction::TopToBottom),
            "btt" => Some(Direction::BottomToTop),
            _ => None,
        };
        if let Some(d) = dir {
            buffer.set_direction(d);
        }
    }
    if let Some(script_str) = script {
        if !script_str.is_empty() {
            if let Ok(sc) = Script::from_str(script_str) {
                buffer.set_script(Some(sc));
            }
        }
    }
    if let Some(lang_str) = language {
        if !lang_str.is_empty() {
            if let Ok(lang) = Language::from_str(lang_str) {
                buffer.set_language(Some(lang));
            }
        }
    }
    buffer.guess_segment_properties();

    let hr_features: Vec<Feature> = features
        .iter()
        .filter_map(|f| Feature::from_str(f).ok())
        .collect();

    harfrust::shape(
        &shaper_font,
        &mut buffer,
        ShapeOptions::new().features(&hr_features),
    )
    .map_err(|e| CoreError::Shaping(format!("harfrust shaping failed: {e:?}")))?;

    let infos = buffer.glyph_infos();
    let positions = buffer.glyph_positions();

    let read_font = read_fonts::FontRef::new(ttf_bytes).ok();
    let post = read_font.as_ref().and_then(|f| f.post().ok());

    let mut shaped = Vec::with_capacity(infos.len());
    for (info, pos) in infos.iter().zip(positions.iter()) {
        let gid = info.glyph_id;
        let glyph_name = post
            .as_ref()
            .and_then(|p| p.glyph_name(read_fonts::types::GlyphId16::new(gid as u16)))
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("gid{gid}"));
        shaped.push(ShapedGlyph {
            glyph_id: gid,
            glyph_name,
            cluster: info.cluster,
            x_advance: pos.x_advance,
            y_advance: pos.y_advance,
            x_offset: pos.x_offset,
            y_offset: pos.y_offset,
        });
    }

    Ok(shaped)
}

struct SvgPathPen {
    out: String,
}

impl OutlinePen for SvgPathPen {
    fn move_to(&mut self, x: f32, y: f32) {
        let _ = write!(self.out, "M{x} {y}");
    }
    fn line_to(&mut self, x: f32, y: f32) {
        let _ = write!(self.out, "L{x} {y}");
    }
    fn quad_to(&mut self, cx0: f32, cy0: f32, x: f32, y: f32) {
        let _ = write!(self.out, "Q{cx0} {cy0} {x} {y}");
    }
    fn curve_to(&mut self, cx0: f32, cy0: f32, cx1: f32, cy1: f32, x: f32, y: f32) {
        let _ = write!(self.out, "C{cx0} {cy0} {cx1} {cy1} {x} {y}");
    }
    fn close(&mut self) {
        self.out.push('Z');
    }
}

/// Extract horizontal advance width for `glyph_id` at `variations` using `skrifa`.
pub fn glyph_h_advance(ttf_bytes: &[u8], glyph_id: u32, variations: &[(&str, f32)]) -> f32 {
    let Ok(font) = skrifa::FontRef::new(ttf_bytes) else {
        return 0.0;
    };
    let loc = font.axes().location(variations.iter().copied());
    let metrics = font.glyph_metrics(Size::unscaled(), LocationRef::new(loc.coords()));
    metrics
        .advance_width(skrifa::GlyphId::new(glyph_id))
        .unwrap_or(0.0)
}

/// Extract an SVG path string (`M...L...Q...C...Z`) for `glyph_id` at `variations`
/// using `skrifa`, matching `hbFont.glyphToPath(gid)`.
pub fn glyph_to_svg_path(ttf_bytes: &[u8], glyph_id: u32, variations: &[(&str, f32)]) -> String {
    let Ok(font) = skrifa::FontRef::new(ttf_bytes) else {
        return String::new();
    };
    let outlines = font.outline_glyphs();
    let Some(glyph) = outlines.get(skrifa::GlyphId::new(glyph_id)) else {
        return String::new();
    };
    let loc = font.axes().location(variations.iter().copied());
    let settings = DrawSettings::unhinted(Size::unscaled(), LocationRef::new(loc.coords()));
    let mut pen = SvgPathPen { out: String::new() };
    if glyph.draw(settings, &mut pen).is_err() {
        return String::new();
    }
    pen.out
}
