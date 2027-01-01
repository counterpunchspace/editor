//! Font source file import/export (`open_font_file*`, `save_font_as_glyphs*`,
//! `export_cached_font_as_babelfont_json`, `save_font_source_entries*`, and
//! UFO / Designspace / Glyphs package sparse loaders).

use super::*;

/// Copy JS `Uint8Array` bytes once, preserving each byte as U+0000..U+00FF
/// (the same mapping as Latin-1 / `String.fromCharCode`). Binary plists stay intact.
pub(crate) fn js_open_font_contents_to_str(contents: &JsValue) -> Result<String, JsValue> {
    if let Some(text) = contents.as_string() {
        return Ok(text);
    }
    let array = contents.dyn_ref::<js_sys::Uint8Array>().ok_or_else(|| {
        JsValue::from_str("open_font_file contents must be a string or Uint8Array")
    })?;
    let mut bytes = vec![0u8; array.length() as usize];
    array.copy_to(&mut bytes);
    Ok(bytes.into_iter().map(char::from).collect())
}

/// The raw bytes of an `open_font_file` payload, for binary formats.
pub(crate) fn js_open_font_contents_to_bytes(contents: &JsValue) -> Result<Vec<u8>, JsValue> {
    if let Some(text) = contents.as_string() {
        return Ok(text.chars().map(|c| c as u32 as u8).collect());
    }
    let array = contents.dyn_ref::<js_sys::Uint8Array>().ok_or_else(|| {
        JsValue::from_str("open_font_file contents must be a string or Uint8Array")
    })?;
    Ok(array.to_vec())
}

/// Open a font file from various formats
///
/// Supports .glyphs, .glyphspackage, .ufo, .designspace, .vfj, .sfd, .ttf and .babelfont formats.
/// Loads the font, stores it in cache, and returns the babelfont JSON representation.
///
/// # Arguments
/// * `filename` - The name of the font file (used to determine format)
/// * `contents` - File contents as a JS string (text formats) or `Uint8Array` (raw bytes)
///
/// # Returns
/// * `String` - Babelfont JSON representation
pub(crate) fn sanitize_imported_font(font: &mut babelfont::Font) {
    // Drop malformed empty-reference components on import (e.g. IBM Plex Sans KR.glyphs)
    // so downstream Y.Doc geometry hydration never fails on a blank component ref.
    for glyph in &mut font.glyphs.0 {
        for layer in &mut glyph.layers {
            layer.shapes.retain(|shape| match shape {
                babelfont::Shape::Component(comp) => !comp.reference.trim().is_empty(),
                _ => true,
            });
        }
    }
}

pub(crate) fn parse_font_from_source(
    filename: &str,
    text_contents: Option<&str>,
    ttf_bytes: Option<&[u8]>,
) -> Result<babelfont::Font, String> {
    let path = std::path::PathBuf::from(filename);
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut font: babelfont::Font = match extension.as_str() {
        "ttf" => {
            let bytes = ttf_bytes.ok_or_else(|| "Missing .ttf bytes".to_string())?;
            babelfont::convertors::ttf::load_bytes(bytes)
                .map_err(|e| format!("Failed to load .ttf file: {}", e))?
        }
        _ => {
            let contents = text_contents.unwrap_or("");
            match extension.as_str() {
                "babelfont" => serde_json::from_str(contents)
                    .map_err(|e| format!("Failed to parse .babelfont JSON: {}", e))?,

                "glyphs" => babelfont::convertors::glyphs3::load_str(contents, path.clone())
                    .map_err(|e| format!("Failed to load .glyphs file: {:?}", e))?,

                "glyphspackage" => {
                    let entries: HashMap<String, String> = serde_json::from_str(contents)
                        .map_err(|e| {
                            format!("Failed to parse .glyphspackage entries JSON: {}", e)
                        })?;

                    babelfont::convertors::glyphs3::load_package_entries(path.clone(), &entries)
                        .map_err(|e| format!("Failed to load .glyphspackage: {:?}", e))?
                }

                "vfj" => babelfont::convertors::fontlab::load_str(contents)
                    .map_err(|e| format!("Failed to load .vfj file: {:?}", e))?,

                "sfd" => babelfont::convertors::fontforge::load_str(contents)
                    .map_err(|e| format!("Failed to load .sfd file: {:?}", e))?,

                "ufo" => {
                    let entries: HashMap<String, String> = serde_json::from_str(contents)
                        .map_err(|e| format!("Failed to parse .ufo entries JSON: {}", e))?;

                    babelfont::convertors::ufo::load_entries(path.clone(), &entries)
                        .map_err(|e| format!("Failed to load .ufo: {:?}", e))?
                }

                "designspace" => {
                    let entries: HashMap<String, String> = serde_json::from_str(contents)
                        .map_err(|e| {
                            format!("Failed to parse .designspace entries JSON: {}", e)
                        })?;

                    babelfont::convertors::designspace::load_entries(path.clone(), &entries)
                        .map_err(|e| format!("Failed to load .designspace: {:?}", e))?
                }

                _ => {
                    return Err(format!(
                        "Unsupported file format: .{}. Supported formats: .babelfont, .glyphs, .glyphspackage, .ufo, .designspace, .vfj, .sfd, .ttf",
                        extension
                    ));
                }
            }
        }
    };
    sanitize_imported_font(&mut font);
    Ok(font)
}

pub(crate) fn parse_font_from_file(filename: &str, raw_contents: JsValue) -> Result<babelfont::Font, JsValue> {
    let path = std::path::PathBuf::from(filename);
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    // Parse inside an inner scope so raw source text / package entry maps are
    // freed BEFORE returning (WASM linear memory can never shrink).
    if extension == "ttf" {
        let bytes = js_open_font_contents_to_bytes(&raw_contents)?;
        parse_font_from_source(filename, None, Some(&bytes)).map_err(|e| JsValue::from_str(&e))
    } else {
        let text_contents = js_open_font_contents_to_str(&raw_contents)?;
        parse_font_from_source(filename, Some(text_contents.as_str()), None)
            .map_err(|e| JsValue::from_str(&e))
    }
}

/// Extract the referenced glyph name from a Glyphs metrics-key string,
/// matching `webapp/js/metrics-key-parser.ts` (`matchGlyphNamePrefix`):
/// scan right-to-left over `@`, `+`, `-`, `*`, `/` against `known_glyph_names`
/// so hyphenated glyph names (`alef-ar`, `beh-ar+20`, `=|a-cy-10`) and
/// `@`-height expressions (`=H@200`, `=|O@100+15`) resolve accurately.
pub(crate) fn extract_metric_dep_glyph_name(
    raw_key: &str,
    known_glyph_names: &HashSet<&str>,
) -> Option<String> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Strip leading Glyphs metric-key prefixes (`==`, `=`, optional `|`).
    let after_eq = trimmed
        .strip_prefix("==")
        .or_else(|| trimmed.strip_prefix('='))
        .unwrap_or(trimmed)
        .trim();
    if after_eq.is_empty() {
        return None;
    }
    // Automatic offset (`=+20`, `=-10`) or plain numeric constant (`=100`, `100`):
    // no glyph reference.
    let rest = after_eq.strip_prefix('|').unwrap_or(after_eq).trim();
    if rest.is_empty() {
        return None;
    }
    if rest.starts_with('+') || rest.starts_with('-') {
        let digits = &rest[1..];
        if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit() || c == '.') {
            return None;
        }
    }
    // Fast exact match against the font's glyph universe.
    if known_glyph_names.contains(rest) {
        return Some(rest.to_string());
    }
    // Right-to-left longest-prefix match before `@`, `+`, `-`, `*`, `/` or whitespace,
    // preserving glyph names that contain `-` (e.g. `alef-ar`, `beh-ar.init`).
    let is_suffix_op = |b: u8| matches!(b, b'@' | b'+' | b'-' | b'*' | b'/' | b' ' | b'\t');
    for (idx, _) in rest.char_indices().rev() {
        if idx == 0 {
            break;
        }
        let byte = rest.as_bytes()[idx];
        if !is_suffix_op(byte) {
            continue;
        }
        let candidate = rest[..idx].trim_end();
        if !candidate.is_empty() && known_glyph_names.contains(candidate) {
            return Some(candidate.to_string());
        }
    }
    // Fallback for references to glyphs not present in `known_glyph_names`.
    let base = rest
        .split(|c: char| {
            c == '@' || c == '+' || c == '-' || c == '*' || c == '/' || c.is_whitespace()
        })
        .next()
        .unwrap_or("")
        .trim();
    if base.is_empty() || base.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    Some(base.to_string())
}

#[derive(serde::Serialize)]
pub(crate) struct SparseGlyphCatalogEntry {
    pub(crate) name: String,
    pub(crate) codepoints: Vec<u32>,
    pub(crate) category: babelfont::GlyphCategory,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) production_name: Option<String>,
    pub(crate) exported: bool,
    pub(crate) component_deps: Vec<String>,
    pub(crate) metrics_deps: Vec<String>,
}

pub(crate) fn build_sparse_glyph_catalog(
    font: &babelfont::Font,
) -> (Vec<String>, Vec<SparseGlyphCatalogEntry>) {
    const METRIC_KEYS: [&str; 6] = [
        "com.schriftgestalt.Glyphs.metricLeft",
        "com.schriftgestalt.Glyphs.metricRight",
        "com.schriftgestalt.Glyphs.metricWidth",
        "metric_left",
        "metric_right",
        "metric_width",
    ];

    let known_glyph_names: HashSet<&str> = font.glyphs.iter().map(|g| g.name.as_str()).collect();
    let mut glyph_order = Vec::with_capacity(font.glyphs.len());
    let mut catalog = Vec::with_capacity(font.glyphs.len());

    for glyph in font.glyphs.iter() {
        let name = glyph.name.to_string();
        glyph_order.push(name.clone());

        let mut comp_deps: Vec<String> = Vec::new();
        let mut metrics_deps: Vec<String> = Vec::new();

        for key in &METRIC_KEYS {
            if let Some(raw) = format_specific_string(&glyph.format_specific, key) {
                if let Some(dep) = extract_metric_dep_glyph_name(&raw, &known_glyph_names) {
                    if dep != name && !metrics_deps.contains(&dep) {
                        metrics_deps.push(dep);
                    }
                }
            }
        }

        for layer in &glyph.layers {
            for shape in &layer.shapes {
                if let babelfont::Shape::Component(comp) = shape {
                    let reference = comp.reference.to_string();
                    if !reference.is_empty() && !comp_deps.contains(&reference) {
                        comp_deps.push(reference);
                    }
                }
            }
            for key in &METRIC_KEYS {
                if let Some(raw) = format_specific_string(&layer.format_specific, key) {
                    if let Some(dep) = extract_metric_dep_glyph_name(&raw, &known_glyph_names) {
                        if dep != name && !metrics_deps.contains(&dep) {
                            metrics_deps.push(dep);
                        }
                    }
                }
            }
        }

        catalog.push(SparseGlyphCatalogEntry {
            name,
            codepoints: glyph.codepoints.clone(),
            category: glyph.category.clone(),
            production_name: glyph.production_name.as_ref().map(|s| s.to_string()),
            exported: glyph.exported,
            component_deps: comp_deps,
            metrics_deps,
        });
    }

    (glyph_order, catalog)
}

#[wasm_bindgen]
pub fn open_font_file(filename: &str, contents: JsValue) -> Result<String, JsValue> {
    web_sys::console::log_1(&format!("[Rust] Opening font file: {}", filename).into());
    let font = parse_font_from_file(filename, contents)?;

    web_sys::console::log_1(
        &format!(
            "[Rust] Successfully loaded font with {} glyphs",
            font.glyphs.len()
        )
        .into(),
    );

    // Serialize to JSON for JavaScript without populating FONT_CACHE here:
    // `seedYdoc` / `init_ydoc_from_state` rebuilds worker caches from the JS
    // Y.Doc snapshot so CRDT identities and cache epochs stay coherent.
    let json = serde_json::to_string(&font)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize font to JSON: {}", e)))?;

    web_sys::console::log_1(&format!("[Rust] Serialized to JSON ({} bytes)", json.len()).into());

    Ok(json)
}

pub(crate) fn open_font_file_sparse_with_parser<E, F>(parse: F) -> Result<String, E>
where
    F: FnOnce() -> Result<babelfont::Font, E>,
    E: From<String>,
{
    let mut font = parse()?;

    #[cfg(target_arch = "wasm32")]
    web_sys::console::log_1(
        &format!(
            "[Rust] Successfully loaded sparse local font with {} glyphs",
            font.glyphs.len()
        )
        .into(),
    );

    let (glyph_order, glyph_catalog) = build_sparse_glyph_catalog(&font);

    // Temporarily swap out `font.glyphs` in O(1) to serialize core metadata
    // without cloning or serializing any glyph outlines.
    let all_glyphs = std::mem::take(&mut font.glyphs);
    let core_font_json = serde_json::to_string(&font)
        .map_err(|e| E::from(format!("Failed to serialize core font JSON: {}", e)))?;
    font.glyphs = all_glyphs;

    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SparseOpenEnvelope<'a> {
        core_font_json: &'a str,
        glyph_order: &'a [String],
        glyph_catalog: &'a [SparseGlyphCatalogEntry],
    }

    let envelope = SparseOpenEnvelope {
        core_font_json: &core_font_json,
        glyph_order: &glyph_order,
        glyph_catalog: &glyph_catalog,
    };
    let envelope_json = serde_json::to_string(&envelope)
        .map_err(|e| E::from(format!("Failed to serialize sparse open response: {}", e)))?;

    // CW-255: Commit new worker state only after every fallible parse and
    // serialization step succeeds so a failed sparse open never wipes the
    // currently open font's FONT_CACHE / Y_DOC / LOCAL_SPARSE_BACKED_FONT.
    reset_ydoc_set();
    install_native_font_cache(font);
    LOCAL_SPARSE_BACKED_FONT.store(true, Ordering::Relaxed);

    Ok(envelope_json)
}

/// Zero-monolithic-JSON local sparse open: parses the source ONCE into
/// `FONT_CACHE`, populates `CANONICAL_GLYPH_INDEX_CACHE` & feature caches,
/// and returns only `{ coreFontJson, glyphOrder, glyphCatalog }` (no drawings).
#[wasm_bindgen]
pub fn open_font_file_sparse(filename: &str, contents: JsValue) -> Result<String, JsValue> {
    web_sys::console::log_1(&format!("[Rust] Opening font file (sparse): {}", filename).into());
    open_font_file_sparse_with_parser(|| parse_font_from_file(filename, contents))
}

pub(crate) const COUNTERPUNCH_TABS_FORMAT_KEY: &str = "com.counterpunch.tabs";
pub(crate) const GLYPHS_DISPLAY_STRINGS_KEY: &str = "com.schriftgestalt.Glyphs.displayStrings";
pub(crate) const GLYPHS_USER_DATA_FORMAT_KEY: &str = "com.schriftgestalt.Glyphs.userData";
pub(crate) const UFO_LIB_FORMAT_KEY: &str = "norad.lib";

/// Read the editor tab keys from `Y_DOC` `format_specific` without cloning the
/// rest of `format_specific`.
pub(crate) fn read_editor_tabs_format_specific_from_core_txn(
    txn: &yrs::TransactionMut<'_>,
) -> Option<(Option<serde_json::Value>, Option<serde_json::Value>)> {
    let font_map = txn.get_map("font")?;
    let fs_val = font_map.get(txn, "format_specific")?;
    let yrs::types::Value::YMap(fs_map) = fs_val else {
        return None;
    };
    let tabs = fs_map
        .get(txn, COUNTERPUNCH_TABS_FORMAT_KEY)
        .and_then(|v| yrs_value_to_json(v, txn).ok());
    let display_strings = fs_map
        .get(txn, GLYPHS_DISPLAY_STRINGS_KEY)
        .and_then(|v| yrs_value_to_json(v, txn).ok());
    if tabs.is_none() && display_strings.is_none() {
        return None;
    }
    Some((tabs, display_strings))
}

/// Patch only the editor tab metadata keys in `FONT_CACHE.format_specific` so
/// source saves (`save_cached_font_as_glyphs`, `export_cached_font_as_babelfont_json`,
/// `save_cached_font_source_entries`) stay current without invalidating any
/// compile cache or preview overlay.
pub(crate) fn patch_editor_tabs_format_specific_in_font_cache(
    tabs: Option<serde_json::Value>,
    display_strings: Option<serde_json::Value>,
) {
    let mut cache = lock_unpoisoned(&FONT_CACHE);
    let Some(font_arc) = cache.as_mut() else {
        return;
    };
    // CW-109: Early-return before `Arc::make_mut` if both metadata values already match.
    let tabs_changed = tabs.as_ref().is_some_and(|val| {
        font_arc.format_specific.get(COUNTERPUNCH_TABS_FORMAT_KEY) != Some(val)
    });
    let display_strings_changed = display_strings.as_ref().is_some_and(|val| {
        font_arc.format_specific.get(GLYPHS_DISPLAY_STRINGS_KEY) != Some(val)
    });
    if !tabs_changed && !display_strings_changed {
        return;
    }
    let font = Arc::make_mut(font_arc);
    if tabs_changed {
        if let Some(val) = tabs {
            font.format_specific
                .insert(COUNTERPUNCH_TABS_FORMAT_KEY.to_string(), val);
        }
    }
    if display_strings_changed {
        if let Some(val) = display_strings {
            font.format_specific
                .insert(GLYPHS_DISPLAY_STRINGS_KEY.to_string(), val);
        }
    }
}

/// CW-109: Combined single-clone (or zero-clone when owned/unchanged) helper for
/// optional Glyphs save-format version override and mirroring
/// `format_specific["com.counterpunch.tabs"]` into a format-native bag
/// (`com.schriftgestalt.Glyphs.userData` for Glyphs or `norad.lib` for UFO / Designspace).
pub(crate) fn prepare_font_for_source_save<'a>(
    font: std::borrow::Cow<'a, babelfont::Font>,
    bag_key: &str,
    glyphs_save_version: Option<u8>,
    mirror_tabs: bool,
) -> std::borrow::Cow<'a, babelfont::Font> {
    let target_version = glyphs_save_version.filter(|&v| v > 0);
    let needs_version = target_version.is_some_and(|v| {
        font.format_specific
            .get(GLYPHS_SAVE_FORMAT_VERSION_KEY)
            .and_then(|x| x.as_u64())
            != Some(v as u64)
    });
    let needs_tabs = mirror_tabs
        && font
            .format_specific
            .get(COUNTERPUNCH_TABS_FORMAT_KEY)
            .is_some_and(|tabs_val| {
                font.format_specific
                    .get(bag_key)
                    .and_then(|v| v.as_object())
                    .and_then(|m| m.get(COUNTERPUNCH_TABS_FORMAT_KEY))
                    != Some(tabs_val)
            });
    let needs_offsets = font.glyphs.iter().any(|g| {
        g.layers
            .iter()
            .any(|l| counterpunch_core::metrics::drawing_offset(l).abs() > 1e-9)
    });
    if !needs_version && !needs_tabs && !needs_offsets {
        return font;
    }
    let mut owned = font.into_owned();
    if needs_offsets {
        counterpunch_core::metrics::bake_drawing_offsets_in_font(&mut owned);
    }
    if let Some(v) = target_version.filter(|_| needs_version) {
        owned.format_specific.insert(
            GLYPHS_SAVE_FORMAT_VERSION_KEY.to_string(),
            serde_json::json!(v),
        );
    }
    if needs_tabs {
        if let Some(tabs_val) = owned
            .format_specific
            .get(COUNTERPUNCH_TABS_FORMAT_KEY)
            .cloned()
        {
            let mut bag = match owned.format_specific.get(bag_key) {
                Some(serde_json::Value::Object(map)) => map.clone(),
                _ => serde_json::Map::new(),
            };
            bag.insert(COUNTERPUNCH_TABS_FORMAT_KEY.to_string(), tabs_val);
            owned
                .format_specific
                .insert(bag_key.to_string(), serde_json::Value::Object(bag));
        }
    }
    std::borrow::Cow::Owned(owned)
}

#[cfg(test)]
pub(crate) fn font_with_mirrored_tabs_for_bag<'a>(
    font: &'a babelfont::Font,
    bag_key: &str,
) -> std::borrow::Cow<'a, babelfont::Font> {
    prepare_font_for_source_save(std::borrow::Cow::Borrowed(font), bag_key, None, true)
}

pub(crate) fn font_to_glyphs_string(
    font: std::borrow::Cow<'_, babelfont::Font>,
    glyphs_save_version: Option<u8>,
) -> Result<String, JsValue> {
    // CW-109: Single-clone (or zero-clone when owned / already matching) preparation
    // combining optional saveFormatVersion and com.counterpunch.tabs mirroring.
    let prepared = prepare_font_for_source_save(
        font,
        GLYPHS_USER_DATA_FORMAT_KEY,
        glyphs_save_version,
        true,
    );
    prepared
        .as_glyphslib()
        .map_err(|e| JsValue::from_str(&format!("Failed to convert font to Glyphs: {:?}", e)))?
        .to_string()
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize Glyphs file: {}", e)))
}

/// CW-249: In unified mode, clear derived/debug caches before rebuilding the full
/// `babelfont::Font` for source export so peak WASM memory doesn't stack compile caches
/// with the materialized export font.
pub(crate) fn get_font_for_source_save() -> Result<Arc<babelfont::Font>, JsValue> {
    if crate::model_bridge::SHARED_MEMORY_UNIFIED_MODE.load(Ordering::Relaxed) {
        clear_derived_font_caches(false);
        lock_unpoisoned(&DEBUG_FONT_BYTES_CACHE).clear();
    }
    get_or_rebuild_font_cache()
}

/// CW-258: Obtain the source-save font as `Cow::Owned` when `strong_count == 1`
/// (zero clone in unified mode) or `Cow::Borrowed` otherwise, and pass to `f`.
pub(crate) fn with_font_for_source_save<R>(
    f: impl FnOnce(std::borrow::Cow<'_, babelfont::Font>) -> Result<R, JsValue>,
) -> Result<R, JsValue> {
    let font_arc;
    let font_cow = match Arc::try_unwrap(get_font_for_source_save()?) {
        Ok(owned) => std::borrow::Cow::Owned(owned),
        Err(arc) => {
            font_arc = arc;
            std::borrow::Cow::Borrowed(font_arc.as_ref())
        }
    };
    f(font_cow)
}

/// Serialize a babelfont JSON string as a Glyphs 3 source file.
///
/// Input: a babelfont JSON string (as produced by `open_font_file`).
/// Output: the textual contents of a `.glyphs` file.
#[wasm_bindgen]
pub fn save_font_as_glyphs(babelfont_json: String) -> Result<String, JsValue> {
    let font: babelfont::Font = serde_json::from_str(&babelfont_json)
        .map_err(|e| JsValue::from_str(&format!("Failed to parse babelfont JSON: {}", e)))?;
    // CW-249: Free raw JSON string immediately after parsing.
    drop(babelfont_json);
    font_to_glyphs_string(std::borrow::Cow::Owned(font), None)
}

pub(crate) const GLYPHS_SAVE_FORMAT_VERSION_KEY: &str = "com.schriftgestalt.Glyphs.saveFormatVersion";

/// Serialize the worker's complete cached `FONT_CACHE` directly as a Glyphs 3
/// source file (zero JS→Rust monolithic JSON round-trip).
#[wasm_bindgen]
pub fn save_cached_font_as_glyphs() -> Result<String, JsValue> {
    with_font_for_source_save(|font_cow| font_to_glyphs_string(font_cow, None))
}

/// Serialize the worker's complete cached `FONT_CACHE` as a Glyphs source file
/// in the requested format version (`3` or `4`), without mutating `FONT_CACHE`.
#[wasm_bindgen]
pub fn save_cached_font_as_glyphs_with_version(version: u8) -> Result<String, JsValue> {
    with_font_for_source_save(|font_cow| font_to_glyphs_string(font_cow, Some(version)))
}

/// CW-150: Zero-materialize serializer for `SharedUnifiedFont` matching `babelfont::Font`'s
/// exact serde JSON layout without cloning all glyphs via `materialize_full()`.
pub(crate) struct SharedGlyphListSer<'a>(&'a [Arc<babelfont::Glyph>]);

impl serde::Serialize for SharedGlyphListSer<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq as _;
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for glyph in self.0 {
            seq.serialize_element(glyph.as_ref())?;
        }
        seq.end()
    }
}

pub(crate) struct VariationSequencesSer<'a>(&'a std::collections::BTreeMap<(u32, u32), SmolStr>);

impl serde::Serialize for VariationSequencesSer<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut nested: std::collections::BTreeMap<u32, std::collections::BTreeMap<u32, &SmolStr>> =
            std::collections::BTreeMap::new();
        for ((selector, codepoint), glyph) in self.0 {
            nested
                .entry(*selector)
                .or_default()
                .insert(*codepoint, glyph);
        }
        serde::Serialize::serialize(&nested, serializer)
    }
}

pub(crate) struct SharedFontExportSer<'a>(&'a counterpunch_core::layer::SharedUnifiedFont);

impl serde::Serialize for SharedFontExportSer<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap as _;
        let h = self.0.header.as_ref();
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("upm", &h.upm)?;
        map.serialize_entry("version", &h.version)?;
        if !h.axes.is_empty() {
            map.serialize_entry("axes", &h.axes)?;
        }
        if !h.cross_axis_mappings.is_empty() {
            map.serialize_entry("cross_axis_mappings", &h.cross_axis_mappings)?;
        }
        if !h.instances.is_empty() {
            map.serialize_entry("instances", &h.instances)?;
        }
        if !h.masters.is_empty() {
            map.serialize_entry("masters", &h.masters)?;
        }
        map.serialize_entry("glyphs", &SharedGlyphListSer(&self.0.glyphs))?;
        if h.note.is_some() {
            map.serialize_entry("note", &h.note)?;
        }
        map.serialize_entry("date", &h.date)?;
        map.serialize_entry("names", &h.names)?;
        if !h.custom_ot_values.is_empty() {
            map.serialize_entry("custom_ot_values", &h.custom_ot_values)?;
        }
        if !h.variation_sequences.is_empty() {
            map.serialize_entry(
                "variation_sequences",
                &VariationSequencesSer(&h.variation_sequences),
            )?;
        }
        map.serialize_entry("features", &h.features)?;
        if !h.first_kern_groups.is_empty() {
            map.serialize_entry("first_kern_groups", &h.first_kern_groups)?;
        }
        if !h.second_kern_groups.is_empty() {
            map.serialize_entry("second_kern_groups", &h.second_kern_groups)?;
        }
        if !babelfont::FormatSpecific::is_empty(&h.format_specific) {
            map.serialize_entry("format_specific", &h.format_specific)?;
        }
        if h.source.is_some() {
            map.serialize_entry("source", &h.source)?;
        }
        map.end()
    }
}

/// CW-156: Return the byte length of the longest valid UTF-8 prefix of `buf` when `buf`
/// contains valid UTF-8 bytes possibly truncated mid-codepoint at the tail (1–3 trailing bytes).
#[cfg(any(target_arch = "wasm32", test))]
pub(crate) fn utf8_complete_prefix_len(buf: &[u8]) -> usize {
    match std::str::from_utf8(buf) {
        Ok(_) => buf.len(),
        Err(e) => {
            if e.error_len().is_none() {
                e.valid_up_to()
            } else {
                buf.len()
            }
        }
    }
}

/// CW-156: Streaming `std::io::Write` backed by a single reusable 64 KiB scratch buffer that
/// flushes UTF-8-aligned slices directly into a `js_sys::Array` of `JsString`, avoiding a
/// contiguous multi-MB Rust `String` allocation in WASM linear memory on full-font JSON export.
#[cfg(target_arch = "wasm32")]
pub(crate) struct ChunkedJsStringWriter {
    buf: Vec<u8>,
    chunks: js_sys::Array,
}

#[cfg(target_arch = "wasm32")]
impl ChunkedJsStringWriter {
    const CHUNK_CAPACITY: usize = 64 * 1024;

    fn new() -> Self {
        Self {
            buf: Vec::with_capacity(Self::CHUNK_CAPACITY),
            chunks: js_sys::Array::new(),
        }
    }

    fn flush_complete_utf8(&mut self) -> std::io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let valid_len = utf8_complete_prefix_len(&self.buf);
        if valid_len == 0 {
            return Ok(());
        }
        let s = std::str::from_utf8(&self.buf[..valid_len])
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        self.chunks.push(&js_sys::JsString::from(s));
        let rem = self.buf.len() - valid_len;
        if rem > 0 {
            self.buf.copy_within(valid_len.., 0);
        }
        self.buf.truncate(rem);
        Ok(())
    }

    fn finish(mut self) -> Result<js_sys::JsString, JsValue> {
        self.flush_complete_utf8()
            .map_err(|e| JsValue::from_str(&format!("Failed to flush .babelfont JSON: {e}")))?;
        if !self.buf.is_empty() {
            let s = std::str::from_utf8(&self.buf).map_err(|e| {
                JsValue::from_str(&format!("Invalid UTF-8 in .babelfont JSON: {e}"))
            })?;
            self.chunks.push(&js_sys::JsString::from(s));
            self.buf.clear();
        }
        Ok(self.chunks.join(""))
    }
}

#[cfg(target_arch = "wasm32")]
impl std::io::Write for ChunkedJsStringWriter {
    fn write(&mut self, mut data: &[u8]) -> std::io::Result<usize> {
        let total = data.len();
        while !data.is_empty() {
            let avail = Self::CHUNK_CAPACITY.saturating_sub(self.buf.len());
            if avail == 0 {
                self.flush_complete_utf8()?;
                continue;
            }
            let take = data.len().min(avail);
            self.buf.extend_from_slice(&data[..take]);
            data = &data[take..];
            if self.buf.len() >= Self::CHUNK_CAPACITY {
                self.flush_complete_utf8()?;
            }
        }
        Ok(total)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.flush_complete_utf8()
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn serialize_shared_font_as_babelfont_json(
    shared: &counterpunch_core::layer::SharedUnifiedFont,
) -> Result<String, JsValue> {
    counterpunch_core::ydoc::to_json_string_presized(&SharedFontExportSer(shared))
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize .babelfont JSON: {}", e)))
}

/// Serialize the worker's complete cached `FONT_CACHE` (or `SHARED_ACTIVE_FONT` in
/// unified mode, zero-materialize) directly as `.babelfont` JSON.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn export_cached_font_as_babelfont_json() -> Result<js_sys::JsString, JsValue> {
    let mut writer = ChunkedJsStringWriter::new();
    if lock_unpoisoned(&FONT_CACHE).is_none() {
        if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref() {
            serde_json::to_writer(&mut writer, &SharedFontExportSer(shared)).map_err(|e| {
                JsValue::from_str(&format!("Failed to serialize .babelfont JSON: {}", e))
            })?;
            return writer.finish();
        }
    }
    let font = get_or_rebuild_font_cache()?;
    serde_json::to_writer(&mut writer, &*font)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize .babelfont JSON: {}", e)))?;
    writer.finish()
}

/// Serialize the worker's complete cached `FONT_CACHE` (or `SHARED_ACTIVE_FONT` in
/// unified mode, zero-materialize) directly as `.babelfont` JSON.
#[cfg(not(target_arch = "wasm32"))]
#[wasm_bindgen]
pub fn export_cached_font_as_babelfont_json() -> Result<String, JsValue> {
    if lock_unpoisoned(&FONT_CACHE).is_none() {
        if let Some(shared) = crate::model_bridge::SHARED_ACTIVE_FONT.load().as_deref() {
            return serialize_shared_font_as_babelfont_json(shared);
        }
    }
    let font = get_or_rebuild_font_cache()?;
    counterpunch_core::ydoc::to_json_string_presized(&*font)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize .babelfont JSON: {}", e)))
}

/// What `save_font_source_entries` writes.
#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceSaveRequest {
    /// Only these glyphs' files (plus font-level files with `font_level`);
    /// `None` writes the whole source.
    #[serde(default)]
    glyphs: Option<Vec<String>>,
    #[serde(default)]
    font_level: bool,
    /// UFO and designspace: the existing `layercontents.plist` and
    /// `contents.plist` files, whose directory and file names the save keeps,
    /// and `features.fea`; also the paths of `.glif` files that weren't read,
    /// which a new glyph must not take.
    #[serde(default)]
    layout_entries: HashMap<String, String>,
    /// UFO and designspace: the font was read from there, so that features
    /// nobody edited stay as they are.
    #[serde(default)]
    is_origin: bool,
    /// UFO and designspace: another app may have added glyphs there that the
    /// font didn't get.
    #[serde(default)]
    is_changed_elsewhere: bool,
    /// Designspace only: the document's file name in the project folder.
    #[serde(default)]
    document: String,
    /// Designspace only: the document's text on disk, if it is there. It tells
    /// which UFO each station is in.
    #[serde(default)]
    document_text: Option<String>,
    /// Designspace only: the names of what else is in the document's folder.
    #[serde(default)]
    names_on_disk: Vec<String>,
    /// Glyphs package only: optional target Glyphs format version (`3` or `4`).
    #[serde(default)]
    glyphs_save_version: Option<u8>,
}

pub(crate) fn js_error(context: &str) -> impl Fn(babelfont::BabelfontError) -> JsValue + '_ {
    move |e| JsValue::from_str(&format!("{context}: {e}"))
}

/// Serialize a babelfont JSON string as the files of a folder source.
///
/// `format` is `"ufo"`, `"glyphspackage"` or `"designspace"`; a designspace
/// project's paths are relative to the document's folder, and its request
/// names the `document`. `request_json` is
/// `{ "glyphs": [names] | null, "fontLevel": bool, "layoutEntries": { path: text } }`:
/// with `glyphs`, only those glyphs' files are written (and the font-level
/// files with `fontLevel`), so that a change to one glyph saves one file.
/// `documentText` is the text of the designspace document on disk, and
/// `namesOnDisk` names what else is in its folder: no new UFO takes its place.
/// `isOrigin` says that the font was read from there: anywhere else its UFOs
/// get the code of the files that their features include. With
/// `isChangedElsewhere`, glyphs that only the files have are another app's and
/// stay.
///
/// Returns `{ "files": { path: text }, "removed": [path] }` with paths relative
/// to the source folder; `removed` lists files a partial save made obsolete.
/// `own_features` lists a designspace's UFOs that keep other features than those
/// that were edited.
/// A partial UFO save that would change the UFO's glyph set or layers returns
/// `{ "needsFullSave": reason }` instead.
pub(crate) fn save_font_source_entries_for_font(
    format: &str,
    font: std::borrow::Cow<'_, babelfont::Font>,
    request_json: &str,
) -> Result<String, JsValue> {
    let request: SourceSaveRequest = serde_json::from_str(request_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid save request: {}", e)))?;
    // CW-109: Skip tab mirroring on glyph-only partial saves (font-level files aren't emitted).
    let include_font_level = request.glyphs.is_none() || request.font_level;
    fn serialize_ufo_save(
        save: babelfont::convertors::ufo::UfoSave,
    ) -> Result<String, serde_json::Error> {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct NeedsFullSaveResponse<'a> {
            needs_full_save: &'a str,
        }
        match save {
            babelfont::convertors::ufo::UfoSave::Entries(entries) => {
                serde_json::to_string(&entries)
            }
            babelfont::convertors::ufo::UfoSave::NeedsFullSave(reason) => {
                serde_json::to_string(&NeedsFullSaveResponse {
                    needs_full_save: &reason,
                })
            }
        }
    }
    let own = |layout: babelfont::convertors::ufo::UfoLayout| match request.is_origin {
        true if !request.is_changed_elsewhere => layout.as_unchanged_origin(),
        true => layout.as_origin(),
        false => layout,
    };
    let result = match format {
        "ufo" => {
            let prepared =
                prepare_font_for_source_save(font, UFO_LIB_FORMAT_KEY, None, include_font_level);
            let layout =
                babelfont::convertors::ufo::UfoLayout::from_entries(&request.layout_entries)
                    .map(own)
                    .map_err(js_error("Failed to read UFO layout"))?;
            let save = babelfont::convertors::ufo::save_entries(
                &prepared,
                babelfont::convertors::ufo::UfoSaveRequest {
                    layout: Some(&layout),
                    glyphs: request.glyphs.as_deref(),
                    font_level: request.font_level,
                },
            )
            .map_err(js_error("Failed to save UFO"))?;
            serialize_ufo_save(save)
        }
        "designspace" => {
            let prepared =
                prepare_font_for_source_save(font, UFO_LIB_FORMAT_KEY, None, include_font_level);
            let on_disk = babelfont::convertors::designspace::OnDisk {
                document: request.document_text.as_deref(),
                names: &request.names_on_disk,
                is_origin: request.is_origin,
            };
            let layouts = babelfont::convertors::designspace::layouts_for_font(
                &prepared,
                on_disk,
                &request.layout_entries,
            )
            .map_err(js_error("Failed to read UFO layouts"))?
            .into_iter()
            .map(|(ufo, layout)| (ufo, own(layout)))
            .collect();
            let save = babelfont::convertors::designspace::save_entries(
                &prepared,
                babelfont::convertors::designspace::DesignspaceSaveRequest {
                    document: &request.document,
                    on_disk,
                    layouts: &layouts,
                    glyphs: request.glyphs.as_deref(),
                    font_level: request.font_level,
                },
            )
            .map_err(js_error("Failed to save designspace"))?;
            serialize_ufo_save(save)
        }
        "glyphspackage" => {
            let prepared = prepare_font_for_source_save(
                font,
                GLYPHS_USER_DATA_FORMAT_KEY,
                request.glyphs_save_version,
                include_font_level,
            );
            serde_json::to_string(
                &babelfont::convertors::glyphs3::save_package_entries(
                    &prepared,
                    babelfont::convertors::glyphs3::PackageSaveRequest {
                        glyphs: request.glyphs.as_deref(),
                        font_level: request.font_level,
                    },
                )
                .map_err(js_error("Failed to save .glyphspackage"))?,
            )
        }
        other => {
            return Err(JsValue::from_str(&format!(
                "Unsupported folder source format: {other}"
            )))
        }
    };
    result.map_err(|e| JsValue::from_str(&format!("Failed to serialize entries: {}", e)))
}

#[wasm_bindgen]
pub fn save_font_source_entries(
    format: &str,
    babelfont_json: String,
    request_json: &str,
) -> Result<String, JsValue> {
    let font: babelfont::Font = serde_json::from_str(&babelfont_json)
        .map_err(|e| JsValue::from_str(&format!("Failed to parse babelfont JSON: {}", e)))?;
    // CW-249: Free raw JSON string immediately after parsing.
    drop(babelfont_json);
    save_font_source_entries_for_font(format, std::borrow::Cow::Owned(font), request_json)
}

/// Serialize the worker's complete cached `FONT_CACHE` as folder source entries
/// (`"ufo"`, `"glyphspackage"`, or `"designspace"`) without JS→Rust JSON transfer.
#[wasm_bindgen]
pub fn save_cached_font_source_entries(
    format: &str,
    request_json: &str,
) -> Result<String, JsValue> {
    with_font_for_source_save(|font_cow| {
        save_font_source_entries_for_font(format, font_cow, request_json)
    })
}

/// The glyphs that changed `.glif` files of a UFO belong to, with every
/// `.glif` file of each glyph across layers.
///
/// `layout_entries_json` is the UFO’s `metainfo.plist`, `layercontents.plist` and
/// `contents.plist` files by path, `paths_json` the changed paths relative to
/// the UFO. Returns `{ "glyphs": { name: [path] }, "unknown": [path] }`, where
/// `unknown` lists paths that are not a known glyph's file.
#[wasm_bindgen]
pub fn ufo_glyph_files_for_paths(
    layout_entries_json: &str,
    paths_json: &str,
) -> Result<String, JsValue> {
    let layout = parse_ufo_layout(layout_entries_json)?;
    let paths: Vec<String> = serde_json::from_str(paths_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid paths: {}", e)))?;
    let mut glyphs = serde_json::Map::new();
    let mut unknown = vec![];
    for path in paths {
        match layout.glyph_at(&path) {
            Some(name) => {
                glyphs
                    .entry(name.to_string())
                    .or_insert_with(|| serde_json::json!(layout.glyph_paths(name)));
            }
            None => unknown.push(path),
        }
    }
    Ok(serde_json::json!({ "glyphs": glyphs, "unknown": unknown }).to_string())
}

/// What opening a folder source leaves out, see
/// [`babelfont::convertors::folder_source::unread`].
///
/// `request_json` is `{ "format", "ufoDirs": [path], "paths": [path],
/// "texts": { path: text } }`: the source's files, and the text of a
/// package's `order.plist` or the UFOs' `layercontents.plist`,
/// `contents.plist` and feature files. Returns `{ "files": [path],
/// "missing": [glyph name], "includes": [name], "include_places": [path] }`.
/// A package's glyph can be in a file by another name, which takes the texts
/// of `files` to find out.
#[wasm_bindgen]
pub fn unread_source_files(request_json: &str) -> Result<String, JsValue> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Request {
        format: String,
        #[serde(default)]
        ufo_dirs: Vec<String>,
        paths: Vec<String>,
        texts: HashMap<String, String>,
    }
    let request: Request = serde_json::from_str(request_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid request: {}", e)))?;
    let unread = babelfont::convertors::folder_source::unread(
        &request.format,
        &request.ufo_dirs,
        &request.paths,
        &|path| request.texts.get(path).cloned(),
    )
    .map_err(js_error("Failed to read the font’s glyph list"))?;
    serde_json::to_string(&unread)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize files: {}", e)))
}

pub(crate) fn parse_ufo_layout(
    layout_entries_json: &str,
) -> Result<babelfont::convertors::ufo::UfoLayout, JsValue> {
    let entries: HashMap<String, String> = serde_json::from_str(layout_entries_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid layout entries: {}", e)))?;
    babelfont::convertors::ufo::UfoLayout::from_entries(&entries)
        .map_err(js_error("Failed to read UFO layout"))
}

/// CW-195: Shared `.glif` parsing & serialization helper for `load_ufo_glyphs`
/// and `load_designspace_glyphs`.
pub(crate) fn load_glifs_and_serialize<F>(
    glifs_json: &str,
    glyph_names_json: &str,
    load_fn: F,
) -> Result<String, JsValue>
where
    F: FnOnce(&HashMap<String, String>, &[String]) -> Result<Vec<babelfont::Glyph>, JsValue>,
{
    let glifs: HashMap<String, String> = serde_json::from_str(glifs_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid glif files: {}", e)))?;
    let names: Vec<String> = serde_json::from_str(glyph_names_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid glyph names: {}", e)))?;
    let glyphs = load_fn(&glifs, &names)?;
    serde_json::to_string(&glyphs)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize glyphs: {}", e)))
}

/// Loads UFO glyphs from their `.glif` files alone, with layers assigned to
/// the master `master_id`. Only layers and codepoints are meaningful; the
/// rest of a UFO glyph lives in its `lib.plist`. Returns a JSON array of
/// babelfont glyphs.
#[wasm_bindgen]
pub fn load_ufo_glyphs(
    layout_entries_json: &str,
    glifs_json: &str,
    glyph_names_json: &str,
    master_id: &str,
) -> Result<String, JsValue> {
    let layout = parse_ufo_layout(layout_entries_json)?;
    load_glifs_and_serialize(glifs_json, glyph_names_json, |glifs, names| {
        babelfont::convertors::ufo::load_glyphs_from_glifs(&layout, glifs, names, master_id)
            .map_err(js_error("Failed to load UFO glyphs"))
    })
}

/// The UFOs a designspace document's sources live in, as a JSON array of
/// paths relative to the document.
#[wasm_bindgen]
pub fn designspace_source_files(document: &str) -> Result<String, JsValue> {
    let files = babelfont::convertors::designspace::source_files(document)
        .map_err(js_error("Failed to read designspace"))?;
    serde_json::to_string(&files)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize files: {}", e)))
}

pub(crate) fn parse_designspace_layouts(
    document: &str,
    layout_entries_json: &str,
) -> Result<HashMap<String, babelfont::convertors::ufo::UfoLayout>, JsValue> {
    let entries: HashMap<String, String> = serde_json::from_str(layout_entries_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid layout entries: {}", e)))?;
    babelfont::convertors::designspace::layouts_from_entries(document, &entries)
        .map_err(js_error("Failed to read UFO layouts"))
}

/// [`ufo_glyph_files_for_paths`] for a designspace project: the glyphs that
/// changed `.glif` files belong to, with each glyph's files in every UFO. Also
/// returns `"stations": [[id, file, layer | null]]`, the ones that
/// `load_designspace_glyphs` gives the drawings to.
#[wasm_bindgen]
pub fn designspace_glyph_files_for_paths(
    document: &str,
    layout_entries_json: &str,
    paths_json: &str,
) -> Result<String, JsValue> {
    let layouts = parse_designspace_layouts(document, layout_entries_json)?;
    let paths: Vec<String> = serde_json::from_str(paths_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid paths: {}", e)))?;
    let (glyphs, unknown) =
        babelfont::convertors::designspace::glyph_files_for_paths(document, &layouts, &paths)
            .map_err(js_error("Failed to locate glyph files"))?;
    let stations = babelfont::convertors::designspace::source_stations(document)
        .map_err(js_error("Failed to read designspace"))?;
    Ok(
        serde_json::json!({ "glyphs": glyphs, "unknown": unknown, "stations": stations })
            .to_string(),
    )
}

/// Loads designspace glyphs from their `.glif` files alone, across all
/// masters. Only layers and codepoints are meaningful. Returns a JSON array of
/// babelfont glyphs.
#[wasm_bindgen]
pub fn load_designspace_glyphs(
    document: &str,
    layout_entries_json: &str,
    glifs_json: &str,
    glyph_names_json: &str,
) -> Result<String, JsValue> {
    let layouts = parse_designspace_layouts(document, layout_entries_json)?;
    load_glifs_and_serialize(glifs_json, glyph_names_json, |glifs, names| {
        babelfont::convertors::designspace::load_glyphs_from_glifs(document, &layouts, glifs, names)
            .map_err(js_error("Failed to load designspace glyphs"))
    })
}

/// Loads `.glyphspackage` glyphs from their glyph files alone, with the font
/// context of the package's `fontinfo.plist`.
///
/// Returns `{ "glyphs": [babelfont glyph], "kernGroups": { name: [first, second] } }`,
/// the kerning groups each glyph's file puts it in (`null` for none), and as
/// `"stations"` the ids of the package's stations.
#[wasm_bindgen]
pub fn load_glyphspackage_glyphs(
    fontinfo: &str,
    glyph_files_json: &str,
) -> Result<String, JsValue> {
    let files: HashMap<String, String> = serde_json::from_str(glyph_files_json)
        .map_err(|e| JsValue::from_str(&format!("Invalid glyph files: {}", e)))?;
    let font = babelfont::convertors::glyphs3::load_package_glyphs(fontinfo, &files)
        .map_err(js_error("Failed to load .glyphspackage glyphs"))?;
    fn group_of<'a>(
        mut groups: impl Iterator<Item = (&'a SmolStr, &'a Vec<SmolStr>)>,
        name: &str,
    ) -> Option<String> {
        groups
            .find(|(_, members)| members.iter().any(|m| m == name))
            .map(|(group, _)| group.to_string())
    }
    let mut kern_groups = serde_json::Map::new();
    for glyph in font.glyphs.iter() {
        kern_groups.insert(
            glyph.name.to_string(),
            serde_json::json!([
                group_of(font.first_kern_groups.iter(), &glyph.name),
                group_of(font.second_kern_groups.iter(), &glyph.name)
            ]),
        );
    }
    let glyphs = serde_json::to_value(&font.glyphs)
        .map_err(|e| JsValue::from_str(&format!("Failed to serialize glyphs: {}", e)))?;
    let stations: Vec<&str> = font.masters.iter().map(|m| m.id.as_str()).collect();
    Ok(
        serde_json::json!({ "glyphs": glyphs, "kernGroups": kern_groups, "stations": stations })
            .to_string(),
    )
}
