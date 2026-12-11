//! Pure-Rust OpenType shaping powered by `harfrust` + `read-fonts`.
//!
//! Identical across native CPython (`counterpunch-py`) and WASM with zero C/C++
//! build dependencies.

use crate::error::{CoreError, CoreResult};
use harfrust::{Buffer, Feature, Font as HrFont, ShapeOptions, ShaperFont, Tag};
use read_fonts::TableProvider;
use serde::{Deserialize, Serialize};
use std::str::FromStr;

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
