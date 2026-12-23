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
        // CW-120: Share `ttf_bytes` zero-copy with `harfrust::Font` instead of cloning.
        let shared: Arc<dyn AsRef<[u8]> + Send + Sync> =
            Arc::clone(&ttf_bytes) as Arc<dyn AsRef<[u8]> + Send + Sync>;
        let base_font = HrFont::new(shared, 0).ok_or_else(|| {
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

    /// Borrow the underlying compiled TTF/OTF bytes zero-copy.
    pub fn ttf_bytes(&self) -> &[u8] {
        self.ttf_bytes.as_slice()
    }

    /// Return a new `CachedShaperFont` sharing the same `ttf_bytes` and `base_font`
    /// with updated variation coordinates.
    pub fn with_variations(&self, variations: &[(&str, f32)]) -> Self {
        let active_font = instantiate_hr_font(&self.base_font, variations);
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
        let buffer = shape_into_buffer(
            &self.active_font,
            text,
            features,
            direction,
            script,
            language,
        )?;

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

fn instantiate_hr_font(base_font: &HrFont, variations: &[(&str, f32)]) -> HrFont {
    if variations.is_empty() {
        return base_font.clone();
    }
    let hr_vars: Vec<harfrust::font::Variation> = variations
        .iter()
        .filter_map(|(tag_str, val)| {
            let tag = Tag::from_str(tag_str).ok()?;
            Some(harfrust::font::Variation::new(tag, *val))
        })
        .collect();
    base_font.instance_builder().variations(hr_vars).build()
}

fn pad_ot_tag_bytes(tag: &str) -> Option<[u8; 4]> {
    let trimmed = tag.trim();
    if trimmed.is_empty() || trimmed.len() > 4 || !trimmed.is_ascii() {
        return None;
    }
    let mut bytes = [b' '; 4];
    for (i, b) in trimmed.as_bytes().iter().enumerate() {
        bytes[i] = *b;
    }
    Some(bytes)
}

fn encode_ot_tag_hex(tag: &str) -> Option<String> {
    let bytes = pad_ot_tag_bytes(tag)?;
    let mut hex = String::with_capacity(8);
    for b in bytes {
        let _ = write!(hex, "{b:02x}");
    }
    Some(hex)
}

fn encode_ot_script_subtag(tag: &str) -> Option<String> {
    let trimmed = tag.trim();
    if trimmed.eq_ignore_ascii_case("DFLT") {
        // HarfBuzz/HarfRust flips case bits on `dflt`/`DFLT` after parsing
        // `x-hbsc`, so `hbscdflt` resolves to `Tag(DFLT)` whereas hex `DFLT`
        // would flip to `Tag(dflt)`.
        return Some("hbscdflt".to_string());
    }
    encode_ot_tag_hex(trimmed).map(|hex| format!("hbsc-{hex}"))
}

fn encode_ot_lang_subtag(tag: &str) -> Option<String> {
    encode_ot_tag_hex(tag).map(|hex| format!("hbot-{hex}"))
}

fn build_ot_private_use_language(
    ot_script: Option<&str>,
    ot_lang: Option<&str>,
) -> Option<String> {
    match (
        ot_script.and_then(encode_ot_script_subtag),
        ot_lang.and_then(encode_ot_lang_subtag),
    ) {
        (Some(sc), Some(lang)) => Some(format!("x-{sc}-{lang}")),
        (Some(sc), None) => Some(format!("x-{sc}")),
        (None, Some(lang)) => Some(format!("x-{lang}")),
        (None, None) => None,
    }
}

fn shape_into_buffer(
    font: &HrFont,
    text: &str,
    features: &[&str],
    direction: Option<&str>,
    script: Option<&str>,
    language: Option<&str>,
) -> CoreResult<Buffer> {
    let shaper_font = ShaperFont::new(font);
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

    let script_trimmed = script.map(str::trim).filter(|s| !s.is_empty());
    let lang_trimmed = language.map(str::trim).filter(|s| !s.is_empty());

    let ot_script_strict = script_trimmed.and_then(|s| s.strip_prefix("ot:"));
    let ot_script_hybrid = script_trimmed.and_then(|s| s.strip_prefix("ot-hybrid:"));
    let ot_lang = lang_trimmed.and_then(|s| s.strip_prefix("ot:"));

    if ot_script_strict.is_some() || ot_script_hybrid.is_some() || ot_lang.is_some() {
        // CW-17: Preserve explicit ISO script when paired with an `ot:` language tag.
        if ot_script_strict.is_none() && ot_script_hybrid.is_none() {
            if let Some(s) = script_trimmed {
                if let Ok(sc) = Script::from_str(s) {
                    buffer.set_script(Some(sc));
                }
            }
        }
        buffer.guess_segment_properties();
        let detected_script = buffer.script();

        let applied_ot_script: Option<&str> = if let Some(tag) = ot_script_strict {
            Some(tag)
        } else if let Some(tag) = ot_script_hybrid {
            match detected_script {
                None => Some(tag),
                Some(sc) => {
                    let matches = pad_ot_tag_bytes(tag)
                        .map(|b| sc.tags().as_slice().contains(&Tag::new(&b)))
                        .unwrap_or(false);
                    if matches {
                        Some(tag)
                    } else {
                        None
                    }
                }
            }
        } else {
            None
        };

        let applied_ot_lang: Option<&str> = ot_lang
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case("dflt"));

        let hb_tag = build_ot_private_use_language(applied_ot_script, applied_ot_lang);

        if let Some(tag_str) = hb_tag {
            // CW-17: Preserve explicit BCP-47 language when paired with an `ot:` script tag.
            let lang_tag = if ot_lang.is_none() {
                if let Some(raw_lang) = lang_trimmed {
                    format!("{raw_lang}-{tag_str}")
                } else {
                    tag_str
                }
            } else {
                tag_str
            };
            if let Ok(lang) = Language::from_str(&lang_tag) {
                buffer.set_language(Some(lang));
            }
        } else if let Some(raw_lang) = lang_trimmed.filter(|_| ot_lang.is_none()) {
            if let Ok(lang) = Language::from_str(raw_lang) {
                buffer.set_language(Some(lang));
            }
        }
    } else {
        if let Some(script_str) = script_trimmed {
            if let Ok(sc) = Script::from_str(script_str) {
                buffer.set_script(Some(sc));
            }
        }
        if let Some(lang_str) = lang_trimmed {
            if let Ok(lang) = Language::from_str(lang_str) {
                buffer.set_language(Some(lang));
            }
        }
        buffer.guess_segment_properties();
    }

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

    Ok(buffer)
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
    let font = instantiate_hr_font(&base_font, variations);
    let buffer = shape_into_buffer(&font, text, features, direction, script, language)?;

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_ot_tag_hex_pads_and_formats() {
        assert_eq!(encode_ot_tag_hex("TRK").as_deref(), Some("54524b20"));
        assert_eq!(encode_ot_tag_hex("DFLT").as_deref(), Some("44464c54"));
        assert_eq!(encode_ot_tag_hex("latn").as_deref(), Some("6c61746e"));
        assert_eq!(encode_ot_tag_hex("dev2").as_deref(), Some("64657632"));
        assert_eq!(encode_ot_tag_hex(""), None);
        assert_eq!(encode_ot_tag_hex("TOOLONG"), None);
    }

    #[test]
    fn harfrust_accepts_private_use_ot_tags() {
        let combined = build_ot_private_use_language(Some("dev2"), Some("MAR")).unwrap();
        let lang = Language::from_str(&combined).expect("valid private-use language tag");
        let (scripts, langs) = Script::tags_for_language(None, Some(&lang));
        assert_eq!(scripts.as_slice(), &[Tag::new(b"dev2")]);
        assert_eq!(langs.as_slice(), &[Tag::new(b"MAR ")]);

        let dflt_only = build_ot_private_use_language(Some("DFLT"), None).unwrap();
        let lang_dflt = Language::from_str(&dflt_only).expect("valid DFLT script tag");
        let (scripts2, langs2) = Script::tags_for_language(Some(Script::LATIN), Some(&lang_dflt));
        assert_eq!(scripts2.as_slice(), &[Tag::new(b"DFLT")]);
        assert!(langs2.as_slice().is_empty());

        let dflt_with_lang = build_ot_private_use_language(Some("DFLT"), Some("TRK")).unwrap();
        let lang_dflt_trk = Language::from_str(&dflt_with_lang).expect("valid DFLT+TRK tag");
        let (scripts3, langs3) =
            Script::tags_for_language(Some(Script::LATIN), Some(&lang_dflt_trk));
        assert_eq!(scripts3.as_slice(), &[Tag::new(b"DFLT")]);
        assert_eq!(langs3.as_slice(), &[Tag::new(b"TRK ")]);
    }

    #[test]
    fn cw17_mixed_iso_script_and_ot_language_preserves_script() {
        // Apply ISO script ("Arab") before guess_segment_properties() when paired
        // with an `ot:` language ("ot:URD") on neutral/Latin text.
        let mut buffer = Buffer::new();
        buffer.push_str("123");
        let sc = Script::from_str("Arab").expect("valid ISO script");
        buffer.set_script(Some(sc));
        buffer.guess_segment_properties();
        assert_eq!(buffer.script(), Some(Script::ARABIC));

        let hb_tag = build_ot_private_use_language(None, Some("URD")).unwrap();
        let lang = Language::from_str(&hb_tag).expect("valid ot lang tag");
        buffer.set_language(Some(lang));

        let (scripts, langs) = Script::tags_for_language(buffer.script(), buffer.language());
        assert_eq!(scripts.as_slice(), &[Tag::new(b"arab")]);
        assert_eq!(langs.as_slice(), &[Tag::new(b"URD ")]);
    }

    #[test]
    fn cw17_mixed_ot_script_and_bcp47_language_preserves_language() {
        // Combine BCP-47 language ("tr") with `ot:` script private-use tag ("x-hbscdflt" / "x-hbsc-...").
        let hb_tag = build_ot_private_use_language(Some("DFLT"), None).unwrap();
        let combined = format!("tr-{hb_tag}");
        let lang = Language::from_str(&combined).expect("valid combined BCP-47 + ot script tag");
        let (scripts, langs) = Script::tags_for_language(Some(Script::LATIN), Some(&lang));
        assert_eq!(scripts.as_slice(), &[Tag::new(b"DFLT")]);
        assert_eq!(langs.as_slice(), &[Tag::new(b"TRK ")]);

        let hb_dev2 = build_ot_private_use_language(Some("dev2"), None).unwrap();
        let combined_mr = format!("mr-{hb_dev2}");
        let lang_mr = Language::from_str(&combined_mr).expect("valid mr + dev2 tag");
        let (scripts2, langs2) = Script::tags_for_language(None, Some(&lang_mr));
        assert_eq!(scripts2.as_slice(), &[Tag::new(b"dev2")]);
        assert_eq!(langs2.as_slice(), &[Tag::new(b"MAR ")]);
    }
}
