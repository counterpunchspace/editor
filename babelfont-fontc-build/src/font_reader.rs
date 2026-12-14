//! Thin `#[wasm_bindgen]` wrappers over `counterpunch_core::font_reader`.

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn get_glyph_name(font_bytes: &[u8], glyph_id: u16) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_glyph_name(font_bytes, glyph_id)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_glyph_order(font_bytes: &[u8]) -> Result<Vec<String>, JsValue> {
    counterpunch_core::font_reader::get_glyph_order(font_bytes).map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_stylistic_set_names(font_bytes: &[u8]) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_stylistic_set_names(font_bytes)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_font_features_with_tables(font_bytes: &[u8]) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_font_features_with_tables(font_bytes)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen]
pub fn get_font_axes(font_bytes: &[u8]) -> Result<String, JsValue> {
    counterpunch_core::font_reader::get_font_axes(font_bytes).map_err(|e| JsValue::from_str(&e))
}
