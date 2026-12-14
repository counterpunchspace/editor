//! Compiled binary font metadata and feature readers using `read-fonts`.

use read_fonts::tables::layout::FeatureParams;
use read_fonts::{FontRef, TableProvider};
use std::collections::{HashMap, HashSet};

pub fn get_glyph_name(font_bytes: &[u8], glyph_id: u16) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    if let Ok(post) = font.post() {
        if let Some(name) = post.glyph_name(read_fonts::types::GlyphId16::new(glyph_id)) {
            return Ok(name.to_string());
        }
    }
    Ok(format!("glyph{:05}", glyph_id))
}

pub fn get_glyph_order(font_bytes: &[u8]) -> Result<Vec<String>, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let glyph_count = font
        .maxp()
        .map_err(|e| format!("Failed to read maxp table: {:?}", e))?
        .num_glyphs();
    let mut glyph_order = Vec::with_capacity(glyph_count as usize);
    let post = font.post().ok();
    for gid in 0..glyph_count {
        if let Some(ref post_table) = post {
            if let Some(name) = post_table.glyph_name(read_fonts::types::GlyphId16::new(gid)) {
                glyph_order.push(name.to_string());
                continue;
            }
        }
        glyph_order.push(format!("glyph{:05}", gid));
    }
    Ok(glyph_order)
}

fn lookup_english_name(
    name_table: &read_fonts::tables::name::Name<'_>,
    name_id: read_fonts::types::NameId,
) -> Option<String> {
    name_table
        .name_record()
        .iter()
        .find(|rec| {
            rec.name_id() == name_id
                && rec.platform_id() == 3
                && rec.encoding_id() == 1
                && rec.language_id() == 0x0409
        })
        .and_then(|rec| rec.string(name_table.string_data()).ok())
        .map(|s| s.to_string())
}

fn collect_stylistic_set_names_from_feature_list(
    font: &FontRef<'_>,
    feature_list: &read_fonts::tables::layout::FeatureList<'_>,
    feature_names: &mut HashMap<String, String>,
) {
    let Ok(name_table) = font.name() else {
        return;
    };
    for record in feature_list.feature_records().iter() {
        let tag_str = record.feature_tag().to_string();
        if !tag_str.starts_with("ss") || tag_str.len() != 4 || feature_names.contains_key(&tag_str)
        {
            continue;
        }
        let Ok(feature_table) = record.feature(feature_list.offset_data()) else {
            continue;
        };
        let Some(Ok(FeatureParams::StylisticSet(ss_params))) = feature_table.feature_params()
        else {
            continue;
        };
        if let Some(name_str) = lookup_english_name(&name_table, ss_params.ui_name_id()) {
            feature_names.insert(tag_str, name_str);
        }
    }
}

pub fn get_stylistic_set_names(font_bytes: &[u8]) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let mut feature_names: HashMap<String, String> = HashMap::new();
    if let Ok(gsub) = font.gsub() {
        if let Ok(feature_list) = gsub.feature_list() {
            collect_stylistic_set_names_from_feature_list(&font, &feature_list, &mut feature_names);
        }
    }
    if let Ok(gpos) = font.gpos() {
        if let Ok(feature_list) = gpos.feature_list() {
            collect_stylistic_set_names_from_feature_list(&font, &feature_list, &mut feature_names);
        }
    }
    serde_json::to_string(&feature_names)
        .map_err(|e| format!("Failed to serialize feature names: {}", e))
}

fn collect_font_feature_tables(font: &FontRef<'_>) -> HashMap<String, Vec<&'static str>> {
    let mut features: HashMap<String, HashSet<&'static str>> = HashMap::new();
    if let Ok(gsub) = font.gsub() {
        if let Ok(feature_list) = gsub.feature_list() {
            for record in feature_list.feature_records().iter() {
                features
                    .entry(record.feature_tag().to_string())
                    .or_default()
                    .insert("GSUB");
            }
        }
    }
    if let Ok(gpos) = font.gpos() {
        if let Ok(feature_list) = gpos.feature_list() {
            for record in feature_list.feature_records().iter() {
                features
                    .entry(record.feature_tag().to_string())
                    .or_default()
                    .insert("GPOS");
            }
        }
    }
    features
        .into_iter()
        .map(|(tag, tables)| {
            let mut tables_vec: Vec<&'static str> = tables.into_iter().collect();
            tables_vec.sort();
            (tag, tables_vec)
        })
        .collect()
}

pub fn get_font_features_with_tables(font_bytes: &[u8]) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let features_with_tables = collect_font_feature_tables(&font);
    serde_json::to_string(&features_with_tables)
        .map_err(|e| format!("Failed to serialize features: {}", e))
}

pub fn get_font_axes(font_bytes: &[u8]) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let fvar = font
        .fvar()
        .map_err(|e| format!("No fvar table found: {:?}", e))?;
    let name_table = font.name().ok();
    let axes_array = fvar
        .axes()
        .map_err(|e| format!("Failed to read axes: {:?}", e))?;
    let mut axes = Vec::new();
    for axis_record in axes_array.iter() {
        let axis_name = name_table
            .as_ref()
            .and_then(|name| lookup_english_name(name, axis_record.axis_name_id()))
            .unwrap_or_else(|| axis_record.axis_tag().to_string());
        axes.push(serde_json::json!({
            "tag": axis_record.axis_tag().to_string(),
            "name": axis_name,
            "min": axis_record.min_value().to_f64(),
            "max": axis_record.max_value().to_f64(),
            "default": axis_record.default_value().to_f64()
        }));
    }
    serde_json::to_string(&axes).map_err(|e| format!("Failed to serialize axes: {}", e))
}
