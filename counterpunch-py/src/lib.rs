//! PyO3 native extension (`counterpunch._core`) wrapping `counterpunch_core::SessionArena`.
//!
//! Python objects in `counterpunch.model` hold only lightweight opaque handles
//! (`font_handle: u32` + stable keys) and delegate all reads, writes, cascading
//! recomposition, `fontc` compilation, `harfrust` shaping, and `yrs` hydration
//! directly to this Rust kernel.

use babelfont::{GlyphCategory, LayerType, NodeType, Shape};
use counterpunch_core::compile::{
    compile_materialized_font, materialize_for_compile, CompileRequest,
};
use counterpunch_core::preflight::analyze_opentype_code;
use counterpunch_core::recomposition::{
    is_component_automatic, recompose_cascade, recompose_for_kerning_group_membership,
    recompose_for_kerning_pair,
};
use counterpunch_core::shaping::shape_ttf_bytes;
use counterpunch_core::{CoreError, FontHandle, FontOpenOptions, SessionArena};
use indexmap::IndexMap;
use pyo3::exceptions::{PyKeyError, PyPermissionError, PyRuntimeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::PyBytes;
use smol_str::SmolStr;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

static ARENA: LazyLock<Mutex<SessionArena>> = LazyLock::new(|| Mutex::new(SessionArena::new()));

fn lock_arena() -> std::sync::MutexGuard<'static, SessionArena> {
    ARENA.lock().unwrap_or_else(|e| e.into_inner())
}

fn map_err(err: CoreError) -> PyErr {
    match err {
        CoreError::ReadOnly(msg) => PyPermissionError::new_err(msg),
        CoreError::GlyphNotFound(msg)
        | CoreError::DrawingNotFound(msg)
        | CoreError::ShapeNotFound(msg)
        | CoreError::NodeNotFound(msg)
        | CoreError::AnchorNotFound(msg)
        | CoreError::StationNotFound(msg)
        | CoreError::AxisNotFound(msg) => PyKeyError::new_err(msg),
        CoreError::InvalidArgument(msg) => PyValueError::new_err(msg),
        other => PyRuntimeError::new_err(other.to_string()),
    }
}

fn parse_category(raw: &str) -> GlyphCategory {
    match raw {
        "Base" => GlyphCategory::Base,
        "Mark" => GlyphCategory::Mark,
        "Ligature" => GlyphCategory::Ligature,
        "Unknown" => GlyphCategory::Unknown,
        other => GlyphCategory::Custom(other.to_string()),
    }
}

fn parse_nodetype(raw: &str) -> PyResult<NodeType> {
    match raw {
        "Move" => Ok(NodeType::Move),
        "Line" => Ok(NodeType::Line),
        "OffCurve" => Ok(NodeType::OffCurve),
        "Curve" => Ok(NodeType::Curve),
        "QCurve" => Ok(NodeType::QCurve),
        "Quartic" => Ok(NodeType::Quartic),
        "Hobby" => Ok(NodeType::Hobby),
        "Spiro" => Ok(NodeType::Spiro),
        "RaphNewSpiral" => Ok(NodeType::RaphNewSpiral),
        other => Err(PyValueError::new_err(format!("Unknown nodetype '{other}'"))),
    }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

#[pyfunction]
fn open_path(path: &str, automatics: bool, read_only: bool) -> PyResult<u32> {
    let mut opts = FontOpenOptions::live_editable(automatics);
    opts.read_only = read_only;
    opts.track_changes = !read_only;
    let h = lock_arena()
        .open_path(&PathBuf::from(path), opts)
        .map_err(map_err)?;
    Ok(h.0)
}

#[pyfunction]
fn open_json(json_str: &str, automatics: bool, read_only: bool) -> PyResult<u32> {
    let mut opts = FontOpenOptions::live_editable(automatics);
    opts.read_only = read_only;
    opts.track_changes = !read_only;
    let h = lock_arena().open_json(json_str, opts).map_err(map_err)?;
    Ok(h.0)
}

#[pyfunction]
fn open_cloud_document_set(docs: Vec<(String, Vec<u8>)>, read_only: bool) -> PyResult<u32> {
    let refs: Vec<(&str, &[u8])> = docs
        .iter()
        .map(|(id, b)| (id.as_str(), b.as_slice()))
        .collect();
    let h = lock_arena()
        .open_cloud_document_set(&refs, read_only)
        .map_err(map_err)?;
    Ok(h.0)
}

#[pyfunction]
fn discover_cloud_core_shards(font_core_updates: Vec<Vec<u8>>) -> PyResult<String> {
    let refs: Vec<&[u8]> = font_core_updates.iter().map(Vec::as_slice).collect();
    let discovered =
        counterpunch_core::ydoc::discover_shards_from_core(&refs).map_err(map_err)?;
    serde_json::to_string(&discovered).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
fn discover_cloud_catalog_glyphs(catalog_docs: Vec<(String, Vec<u8>)>) -> PyResult<Vec<String>> {
    let refs: Vec<(&str, &[u8])> = catalog_docs
        .iter()
        .map(|(id, b)| (id.as_str(), b.as_slice()))
        .collect();
    counterpunch_core::ydoc::discover_glyph_shards_from_catalogs(&refs).map_err(map_err)
}

#[pyfunction]
fn cloud_shard_ids(handle: u32) -> PyResult<Vec<String>> {
    lock_arena()
        .cloud_shard_ids(FontHandle(handle))
        .map_err(map_err)
}

#[pyfunction]
fn cloud_dirty_shard_ids(handle: u32) -> PyResult<Vec<String>> {
    lock_arena()
        .cloud_dirty_shard_ids(FontHandle(handle))
        .map_err(map_err)
}

#[pyfunction]
fn apply_cloud_remote_updates(handle: u32, updates: Vec<(String, Vec<u8>)>) -> PyResult<()> {
    let refs: Vec<(&str, &[u8])> = updates
        .iter()
        .map(|(id, b)| (id.as_str(), b.as_slice()))
        .collect();
    lock_arena()
        .apply_cloud_remote_updates(FontHandle(handle), &refs)
        .map_err(map_err)
}

#[pyfunction]
fn export_cloud_push_updates(handle: u32) -> PyResult<Vec<(String, Vec<u8>)>> {
    lock_arena()
        .export_cloud_push_updates(FontHandle(handle))
        .map_err(map_err)
}

#[pyfunction]
fn commit_cloud_push(handle: u32) -> PyResult<()> {
    lock_arena()
        .commit_cloud_push(FontHandle(handle))
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, automatics_override=None))]
fn copy_font(handle: u32, automatics_override: Option<bool>) -> PyResult<u32> {
    let h = lock_arena()
        .copy_font(FontHandle(handle), automatics_override)
        .map_err(map_err)?;
    Ok(h.0)
}

#[pyfunction]
fn apply_delta(target_handle: u32, source_handle: u32) -> PyResult<String> {
    let report = lock_arena()
        .apply_delta(FontHandle(target_handle), FontHandle(source_handle))
        .map_err(map_err)?;
    Ok(serde_json::json!({
        "modified_glyphs": report.modified_glyphs,
        "deleted_glyphs": report.deleted_glyphs,
        "stations_dirty": report.stations_dirty,
        "features_dirty": report.features_dirty,
        "kerning_groups_dirty": report.kerning_groups_dirty,
    })
    .to_string())
}

#[pyfunction]
fn drop_font(handle: u32) -> bool {
    lock_arena().drop_font(FontHandle(handle))
}

#[pyfunction]
#[pyo3(signature = (handle, target_path=None))]
fn save_font(handle: u32, target_path: Option<&str>) -> PyResult<Option<String>> {
    let pb = target_path.map(PathBuf::from);
    let plan = lock_arena()
        .save_font(FontHandle(handle), pb.as_deref())
        .map_err(map_err)?;
    match plan {
        Some(p) => Ok(Some(
            serde_json::to_string(&p).map_err(|e| PyRuntimeError::new_err(e.to_string()))?,
        )),
        None => Ok(None),
    }
}

#[pyfunction]
fn to_json_string(handle: u32) -> PyResult<String> {
    lock_arena()
        .to_json_string(FontHandle(handle))
        .map_err(map_err)
}

#[pyfunction]
fn dirty_report_json(handle: u32) -> PyResult<String> {
    let r = lock_arena()
        .dirty_report(FontHandle(handle))
        .map_err(map_err)?;
    Ok(serde_json::json!({
        "modified_glyphs": r.modified_glyphs,
        "deleted_glyphs": r.deleted_glyphs,
        "glyph_order_dirty": r.glyph_order_dirty,
        "stations_dirty": r.stations_dirty,
        "axes_dirty": r.axes_dirty,
        "instances_dirty": r.instances_dirty,
        "features_dirty": r.features_dirty,
        "names_dirty": r.names_dirty,
        "kerning_groups_dirty": r.kerning_groups_dirty,
        "format_specific_dirty": r.format_specific_dirty,
        "font_info_dirty": r.font_info_dirty,
    })
    .to_string())
}

// ── Compilation & Shaping ────────────────────────────────────────────────────

#[pyfunction]
#[pyo3(signature = (handle, subset_glyphs=None, skip_features=false, produce_varc_table=false, feature_overlay=None))]
fn compile_font<'py>(
    py: Python<'py>,
    handle: u32,
    subset_glyphs: Option<Vec<String>>,
    skip_features: bool,
    produce_varc_table: bool,
    feature_overlay: Option<String>,
) -> PyResult<Bound<'py, PyBytes>> {
    let req = CompileRequest {
        subset_glyphs,
        skip_features,
        produce_varc_table,
        feature_overlay,
    };
    let font = {
        let arena = lock_arena();
        materialize_for_compile(&arena, FontHandle(handle), &req).map_err(map_err)?
    };
    let bytes = py
        .allow_threads(|| compile_materialized_font(font, &req))
        .map_err(map_err)?;
    Ok(PyBytes::new(py, &bytes))
}

#[pyfunction]
#[pyo3(signature = (ttf_bytes, text, variations=None, features=None))]
fn shape_ttf(
    ttf_bytes: &[u8],
    text: &str,
    variations: Option<Vec<(String, f32)>>,
    features: Option<Vec<String>>,
) -> PyResult<String> {
    let vars_owned = variations.unwrap_or_default();
    let var_refs: Vec<(&str, f32)> = vars_owned.iter().map(|(t, v)| (t.as_str(), *v)).collect();
    let feats_owned = features.unwrap_or_default();
    let feat_refs: Vec<&str> = feats_owned.iter().map(String::as_str).collect();
    let shaped = shape_ttf_bytes(ttf_bytes, text, &var_refs, &feat_refs).map_err(map_err)?;
    serde_json::to_string(&shaped).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

// ── Font-Level Queries & Mutations ───────────────────────────────────────────

#[pyfunction]
fn font_revision(handle: u32) -> PyResult<u64> {
    lock_arena()
        .font_revision(FontHandle(handle))
        .map_err(map_err)
}

#[pyfunction]
fn font_summary_json(handle: u32) -> PyResult<String> {
    let arena = lock_arena();
    let layer = arena.layer(FontHandle(handle)).map_err(map_err)?;
    Ok(serde_json::json!({
        "upm": layer.upm(),
        "version": layer.version(),
        "glyph_order": layer.glyph_order(),
        "axes": layer.axes(),
        "stations": layer.stations(),
        "instances": layer.instances(),
        "names": layer.names(),
        "features": layer.features(),
        "first_kern_groups": layer.first_kern_groups(),
        "second_kern_groups": layer.second_kern_groups(),
        "format_specific": layer.format_specific(),
    })
    .to_string())
}

#[pyfunction]
fn set_font_name(handle: u32, field: &str, lang: &str, value: String) -> PyResult<()> {
    lock_arena()
        .set_font_name(FontHandle(handle), field, lang, value)
        .map_err(map_err)
}

#[pyfunction]
fn get_plugin_setting(handle: u32, plugin_id: &str, setting_id: &str) -> PyResult<Option<String>> {
    let val = lock_arena()
        .get_plugin_setting(FontHandle(handle), plugin_id, setting_id)
        .map_err(map_err)?;
    Ok(val.map(|v| v.to_string()))
}

#[pyfunction]
fn set_plugin_setting(
    handle: u32,
    plugin_id: &str,
    setting_id: &str,
    value_json: &str,
) -> PyResult<()> {
    let val: serde_json::Value =
        serde_json::from_str(value_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    lock_arena()
        .set_plugin_setting(FontHandle(handle), plugin_id, setting_id, val)
        .map_err(map_err)
}

#[pyfunction]
fn find_glyph_by_codepoint(handle: u32, codepoint: u32) -> PyResult<Option<String>> {
    let res = lock_arena()
        .find_glyph_by_codepoint(FontHandle(handle), codepoint)
        .map_err(map_err)?;
    Ok(res.map(|s| s.to_string()))
}

#[pyfunction]
fn get_glyph_json(handle: u32, glyph_name: &str) -> PyResult<Option<String>> {
    let arena = lock_arena();
    let layer = arena.layer(FontHandle(handle)).map_err(map_err)?;
    match layer.get_glyph(glyph_name) {
        Some(g) => Ok(Some(
            serde_json::to_string(g).map_err(|e| PyRuntimeError::new_err(e.to_string()))?,
        )),
        None => Ok(None),
    }
}

#[pyfunction]
fn add_glyph(handle: u32, name: &str, category: &str, codepoints: Vec<u32>) -> PyResult<()> {
    lock_arena()
        .add_glyph(
            FontHandle(handle),
            name,
            parse_category(category),
            codepoints,
        )
        .map_err(map_err)
}

#[pyfunction]
fn duplicate_glyph(handle: u32, source_name: &str, new_name: &str) -> PyResult<()> {
    lock_arena()
        .duplicate_glyph(FontHandle(handle), source_name, new_name)
        .map_err(map_err)
}

#[pyfunction]
fn rename_glyphs(handle: u32, renames: Vec<(String, String)>) -> PyResult<()> {
    lock_arena()
        .rename_glyphs(FontHandle(handle), &renames)
        .map_err(map_err)?;
    Ok(())
}

#[pyfunction]
fn delete_glyphs(handle: u32, names: Vec<String>) -> PyResult<usize> {
    lock_arena()
        .delete_glyphs(FontHandle(handle), &names)
        .map_err(map_err)
}

#[pyfunction]
fn preflight_delete_glyphs(handle: u32, names: Vec<String>) -> PyResult<String> {
    let p = lock_arena()
        .preflight_delete_glyphs(FontHandle(handle), &names)
        .map_err(map_err)?;
    serde_json::to_string(&p).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
fn find_direct_component_dependents(handle: u32, glyph_name: &str) -> PyResult<Vec<String>> {
    let list = lock_arena()
        .find_direct_component_dependents(FontHandle(handle), glyph_name)
        .map_err(map_err)?;
    Ok(list.into_iter().map(|s| s.to_string()).collect())
}

#[pyfunction]
fn collect_component_dependent_glyphs(handle: u32, seeds: Vec<String>) -> PyResult<Vec<String>> {
    let smol: Vec<SmolStr> = seeds.into_iter().map(SmolStr::from).collect();
    let set = lock_arena()
        .collect_component_dependent_glyphs(FontHandle(handle), &smol)
        .map_err(map_err)?;
    Ok(set.into_iter().map(|s| s.to_string()).collect())
}

#[pyfunction]
fn calculate_outline_compatibility(handle: u32, glyph_name: &str) -> PyResult<String> {
    let c = lock_arena()
        .calculate_outline_compatibility(FontHandle(handle), glyph_name)
        .map_err(map_err)?;
    serde_json::to_string(&c).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
fn analyze_opentype_code_py(code: &str) -> PyResult<String> {
    let res = analyze_opentype_code(code);
    Ok(serde_json::json!({
        "hasGSUB": res.has_gsub,
        "hasGPOS": res.has_gpos,
    })
    .to_string())
}

// ── Drawing, Node, Anchor, Component, Variation, Station Mutations ───────────

#[pyfunction]
fn drawing_lsb(handle: u32, glyph_name: &str, drawing_id: &str) -> PyResult<f64> {
    lock_arena()
        .drawing_lsb(FontHandle(handle), glyph_name, drawing_id)
        .map_err(map_err)
}

#[pyfunction]
fn drawing_rsb(handle: u32, glyph_name: &str, drawing_id: &str) -> PyResult<f64> {
    lock_arena()
        .drawing_rsb(FontHandle(handle), glyph_name, drawing_id)
        .map_err(map_err)
}

#[pyfunction]
fn is_automatic_aligned_drawing(handle: u32, glyph_name: &str, drawing_id: &str) -> PyResult<bool> {
    lock_arena()
        .is_automatic_aligned_drawing(FontHandle(handle), glyph_name, drawing_id)
        .map_err(map_err)
}

#[pyfunction]
fn to_compile_drawing_json(handle: u32, glyph_name: &str, drawing_id: &str) -> PyResult<String> {
    let d = lock_arena()
        .to_compile_drawing(FontHandle(handle), glyph_name, drawing_id)
        .map_err(map_err)?;
    serde_json::to_string(&d).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
fn set_drawing_width(handle: u32, glyph_name: &str, drawing_id: &str, width: f64) -> PyResult<()> {
    lock_arena()
        .set_drawing_width(FontHandle(handle), glyph_name, drawing_id, width)
        .map_err(map_err)
}

#[pyfunction]
fn set_drawing_lsb(handle: u32, glyph_name: &str, drawing_id: &str, lsb: f64) -> PyResult<()> {
    lock_arena()
        .set_drawing_lsb(FontHandle(handle), glyph_name, drawing_id, lsb)
        .map_err(map_err)
}

#[pyfunction]
fn set_drawing_rsb(handle: u32, glyph_name: &str, drawing_id: &str, rsb: f64) -> PyResult<()> {
    lock_arena()
        .set_drawing_rsb(FontHandle(handle), glyph_name, drawing_id, rsb)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, width, master_type, master_id=None, requested_id=None))]
fn add_drawing(
    handle: u32,
    glyph_name: &str,
    width: f64,
    master_type: &str,
    master_id: Option<String>,
    requested_id: Option<String>,
) -> PyResult<String> {
    let layer_type = match master_type {
        "DefaultForMaster" => LayerType::DefaultForMaster(master_id.unwrap_or_default()),
        "AssociatedWithMaster" => LayerType::AssociatedWithMaster(master_id.unwrap_or_default()),
        _ => LayerType::FreeFloating,
    };
    lock_arena()
        .add_drawing(
            FontHandle(handle),
            glyph_name,
            width,
            layer_type,
            requested_id,
        )
        .map_err(map_err)
}

#[pyfunction]
fn add_background_drawing(
    handle: u32,
    glyph_name: &str,
    foreground_drawing_id: &str,
) -> PyResult<String> {
    lock_arena()
        .add_background_drawing(FontHandle(handle), glyph_name, foreground_drawing_id)
        .map_err(map_err)
}

#[pyfunction]
fn remove_drawing_by_id(handle: u32, glyph_name: &str, drawing_id: &str) -> PyResult<()> {
    lock_arena()
        .remove_drawing_by_id(FontHandle(handle), glyph_name, drawing_id)
        .map_err(map_err)
}

#[pyfunction]
fn set_drawing_location(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    location: Vec<(String, f64)>,
) -> PyResult<()> {
    lock_arena()
        .set_drawing_location(FontHandle(handle), glyph_name, drawing_id, location)
        .map_err(map_err)
}

#[pyfunction]
fn set_node_position(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    node_index: usize,
    x: f64,
    y: f64,
) -> PyResult<()> {
    lock_arena()
        .set_node_position(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            node_index,
            x,
            y,
        )
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, shape_index, node_index, x, y, nodetype="Line", smooth=false))]
fn insert_node(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    node_index: usize,
    x: f64,
    y: f64,
    nodetype: &str,
    smooth: bool,
) -> PyResult<String> {
    let nt = parse_nodetype(nodetype)?;
    lock_arena()
        .insert_node(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            node_index,
            x,
            y,
            nt,
            smooth,
        )
        .map_err(map_err)
}

#[pyfunction]
fn remove_node(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    node_index: usize,
) -> PyResult<()> {
    lock_arena()
        .remove_node(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            node_index,
        )
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, anchor_index, x=None, y=None, name=None))]
fn update_anchor(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    anchor_index: usize,
    x: Option<f64>,
    y: Option<f64>,
    name: Option<String>,
) -> PyResult<()> {
    lock_arena()
        .update_anchor(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            anchor_index,
            x,
            y,
            name,
        )
        .map_err(map_err)
}

#[pyfunction]
fn add_anchor(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    x: f64,
    y: f64,
    name: String,
) -> PyResult<String> {
    lock_arena()
        .add_anchor(FontHandle(handle), glyph_name, drawing_id, x, y, name)
        .map_err(map_err)
}

#[pyfunction]
fn remove_anchor(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    anchor_index: usize,
) -> PyResult<()> {
    lock_arena()
        .remove_anchor(FontHandle(handle), glyph_name, drawing_id, anchor_index)
        .map_err(map_err)
}

#[pyfunction]
fn set_glyph_codepoints(handle: u32, glyph_name: &str, codepoints: Vec<u32>) -> PyResult<()> {
    lock_arena()
        .set_glyph_codepoints(FontHandle(handle), glyph_name, codepoints)
        .map_err(map_err)
}

#[pyfunction]
fn set_path_is_subtraction(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    is_subtraction: bool,
) -> PyResult<()> {
    lock_arena()
        .set_path_is_subtraction(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            is_subtraction,
        )
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, shape_index, translation=None, scale=None, rotation=None, skew=None))]
#[allow(clippy::too_many_arguments)]
fn set_component_transform(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    translation: Option<(f64, f64)>,
    scale: Option<(f64, f64)>,
    rotation: Option<f64>,
    skew: Option<(f64, f64)>,
) -> PyResult<()> {
    lock_arena()
        .set_component_transform(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            translation,
            scale,
            rotation,
            skew,
        )
        .map_err(map_err)
}

#[pyfunction]
fn set_component_reference(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    reference: &str,
) -> PyResult<()> {
    lock_arena()
        .set_component_reference(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            reference,
        )
        .map_err(map_err)
}

#[pyfunction]
fn set_component_automatic_alignment(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    automatic: bool,
) -> PyResult<()> {
    lock_arena()
        .set_component_automatic_alignment(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            automatic,
        )
        .map_err(map_err)
}

#[pyfunction]
fn get_component_automatic_alignment(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
) -> PyResult<bool> {
    let arena = lock_arena();
    let layer = arena.layer(FontHandle(handle)).map_err(map_err)?;
    let glyph = layer
        .get_glyph(glyph_name)
        .ok_or_else(|| PyKeyError::new_err(glyph_name.to_string()))?;
    let drawing = glyph
        .layers
        .iter()
        .find(|d| d.id.as_deref() == Some(drawing_id))
        .ok_or_else(|| PyKeyError::new_err(drawing_id.to_string()))?;
    let shape = drawing
        .shapes
        .get(shape_index)
        .ok_or_else(|| PyKeyError::new_err(shape_index.to_string()))?;
    let Shape::Component(comp) = shape else {
        return Err(PyValueError::new_err("Shape is not a Component"));
    };
    Ok(is_component_automatic(comp))
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, reference, automatic=false))]
fn add_component(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    reference: &str,
    automatic: bool,
) -> PyResult<String> {
    lock_arena()
        .add_component(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            reference,
            automatic,
        )
        .map_err(map_err)
}

#[pyfunction]
fn remove_shape(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
) -> PyResult<()> {
    lock_arena()
        .remove_shape(FontHandle(handle), glyph_name, drawing_id, shape_index)
        .map_err(map_err)
}

#[pyfunction]
fn add_path(handle: u32, glyph_name: &str, drawing_id: &str, closed: bool) -> PyResult<String> {
    lock_arena()
        .add_path(FontHandle(handle), glyph_name, drawing_id, closed)
        .map_err(map_err)
}

#[pyfunction]
fn preflight_manual_component_conversion(handle: u32) -> PyResult<String> {
    let p = lock_arena()
        .preflight_manual_component_conversion(FontHandle(handle))
        .map_err(map_err)?;
    Ok(serde_json::json!({
        "convertibleGlyphNames": p.convertible_glyph_names,
        "compositeGlyphCount": p.composite_glyph_count,
    })
    .to_string())
}

#[pyfunction]
fn convert_matching_manual_components_to_automatic(handle: u32) -> PyResult<String> {
    let p = lock_arena()
        .convert_matching_manual_components_to_automatic(FontHandle(handle))
        .map_err(map_err)?;
    Ok(serde_json::json!({
        "convertedGlyphNames": p.convertible_glyph_names,
        "compositeGlyphCount": p.composite_glyph_count,
    })
    .to_string())
}

#[pyfunction]
#[pyo3(signature = (handle, station_id, pair_key, value=None))]
fn set_kerning_pair(
    handle: u32,
    station_id: &str,
    pair_key: &str,
    value: Option<i16>,
) -> PyResult<()> {
    lock_arena()
        .set_kerning_pair(FontHandle(handle), station_id, pair_key, value)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, station_id, pair_key, value=None))]
fn set_kerning_rtl_pair(
    handle: u32,
    station_id: &str,
    pair_key: &str,
    value: Option<i16>,
) -> PyResult<()> {
    lock_arena()
        .set_kerning_rtl_pair(FontHandle(handle), station_id, pair_key, value)
        .map_err(map_err)
}

#[pyfunction]
fn set_kern_groups(handle: u32, is_first: bool, groups_json: &str) -> PyResult<()> {
    let map: IndexMap<SmolStr, Vec<SmolStr>> =
        serde_json::from_str(groups_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    lock_arena()
        .set_kern_groups(FontHandle(handle), is_first, map)
        .map_err(map_err)
}

#[pyfunction]
fn set_station_metric(
    handle: u32,
    station_id: &str,
    metric_name: &str,
    value: i32,
) -> PyResult<()> {
    lock_arena()
        .set_station_metric(FontHandle(handle), station_id, metric_name, value)
        .map_err(map_err)
}

#[pyfunction]
fn add_feature_variation(handle: u32, glyph_name: &str, axis_rules_json: &str) -> PyResult<String> {
    let rules: Vec<serde_json::Value> =
        serde_json::from_str(axis_rules_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    lock_arena()
        .add_feature_variation(FontHandle(handle), glyph_name, rules)
        .map_err(map_err)
}

#[pyfunction]
fn set_feature_variation_axis_rules(
    handle: u32,
    glyph_name: &str,
    family_id: &str,
    axis_rules_json: &str,
) -> PyResult<String> {
    let rules: Vec<serde_json::Value> =
        serde_json::from_str(axis_rules_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    lock_arena()
        .set_feature_variation_axis_rules(FontHandle(handle), glyph_name, family_id, rules)
        .map_err(map_err)
}

#[pyfunction]
fn remove_feature_variation(handle: u32, glyph_name: &str, family_id: &str) -> PyResult<()> {
    lock_arena()
        .remove_feature_variation(FontHandle(handle), glyph_name, family_id)
        .map_err(map_err)
}

#[pyfunction]
fn rebuild_automatic_composites_for_glyphs(
    handle: u32,
    glyph_names: Vec<String>,
) -> PyResult<Vec<String>> {
    let arena = lock_arena();
    let _ = arena.layer(FontHandle(handle)).map_err(map_err)?;
    let _ = glyph_names;
    // Note: eager automatics already run on every mutation; this entry point is
    // kept for API.md parity when scripts call it explicitly.
    let _ = (
        recompose_cascade,
        recompose_for_kerning_pair,
        recompose_for_kerning_group_membership,
    );
    Ok(Vec::new())
}

#[pymodule]
fn _core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(open_path, m)?)?;
    m.add_function(wrap_pyfunction!(open_json, m)?)?;
    m.add_function(wrap_pyfunction!(open_cloud_document_set, m)?)?;
    m.add_function(wrap_pyfunction!(discover_cloud_core_shards, m)?)?;
    m.add_function(wrap_pyfunction!(discover_cloud_catalog_glyphs, m)?)?;
    m.add_function(wrap_pyfunction!(cloud_shard_ids, m)?)?;
    m.add_function(wrap_pyfunction!(cloud_dirty_shard_ids, m)?)?;
    m.add_function(wrap_pyfunction!(apply_cloud_remote_updates, m)?)?;
    m.add_function(wrap_pyfunction!(export_cloud_push_updates, m)?)?;
    m.add_function(wrap_pyfunction!(commit_cloud_push, m)?)?;
    m.add_function(wrap_pyfunction!(copy_font, m)?)?;
    m.add_function(wrap_pyfunction!(apply_delta, m)?)?;
    m.add_function(wrap_pyfunction!(drop_font, m)?)?;
    m.add_function(wrap_pyfunction!(save_font, m)?)?;
    m.add_function(wrap_pyfunction!(to_json_string, m)?)?;
    m.add_function(wrap_pyfunction!(dirty_report_json, m)?)?;
    m.add_function(wrap_pyfunction!(compile_font, m)?)?;
    m.add_function(wrap_pyfunction!(shape_ttf, m)?)?;
    m.add_function(wrap_pyfunction!(font_revision, m)?)?;
    m.add_function(wrap_pyfunction!(font_summary_json, m)?)?;
    m.add_function(wrap_pyfunction!(set_font_name, m)?)?;
    m.add_function(wrap_pyfunction!(get_plugin_setting, m)?)?;
    m.add_function(wrap_pyfunction!(set_plugin_setting, m)?)?;
    m.add_function(wrap_pyfunction!(find_glyph_by_codepoint, m)?)?;
    m.add_function(wrap_pyfunction!(get_glyph_json, m)?)?;
    m.add_function(wrap_pyfunction!(add_glyph, m)?)?;
    m.add_function(wrap_pyfunction!(duplicate_glyph, m)?)?;
    m.add_function(wrap_pyfunction!(rename_glyphs, m)?)?;
    m.add_function(wrap_pyfunction!(delete_glyphs, m)?)?;
    m.add_function(wrap_pyfunction!(preflight_delete_glyphs, m)?)?;
    m.add_function(wrap_pyfunction!(find_direct_component_dependents, m)?)?;
    m.add_function(wrap_pyfunction!(collect_component_dependent_glyphs, m)?)?;
    m.add_function(wrap_pyfunction!(calculate_outline_compatibility, m)?)?;
    m.add_function(wrap_pyfunction!(analyze_opentype_code_py, m)?)?;
    m.add_function(wrap_pyfunction!(drawing_lsb, m)?)?;
    m.add_function(wrap_pyfunction!(drawing_rsb, m)?)?;
    m.add_function(wrap_pyfunction!(is_automatic_aligned_drawing, m)?)?;
    m.add_function(wrap_pyfunction!(to_compile_drawing_json, m)?)?;
    m.add_function(wrap_pyfunction!(set_drawing_width, m)?)?;
    m.add_function(wrap_pyfunction!(set_drawing_lsb, m)?)?;
    m.add_function(wrap_pyfunction!(set_drawing_rsb, m)?)?;
    m.add_function(wrap_pyfunction!(add_drawing, m)?)?;
    m.add_function(wrap_pyfunction!(add_background_drawing, m)?)?;
    m.add_function(wrap_pyfunction!(remove_drawing_by_id, m)?)?;
    m.add_function(wrap_pyfunction!(set_drawing_location, m)?)?;
    m.add_function(wrap_pyfunction!(set_node_position, m)?)?;
    m.add_function(wrap_pyfunction!(insert_node, m)?)?;
    m.add_function(wrap_pyfunction!(remove_node, m)?)?;
    m.add_function(wrap_pyfunction!(update_anchor, m)?)?;
    m.add_function(wrap_pyfunction!(add_anchor, m)?)?;
    m.add_function(wrap_pyfunction!(remove_anchor, m)?)?;
    m.add_function(wrap_pyfunction!(set_glyph_codepoints, m)?)?;
    m.add_function(wrap_pyfunction!(set_path_is_subtraction, m)?)?;
    m.add_function(wrap_pyfunction!(set_component_transform, m)?)?;
    m.add_function(wrap_pyfunction!(set_component_reference, m)?)?;
    m.add_function(wrap_pyfunction!(set_component_automatic_alignment, m)?)?;
    m.add_function(wrap_pyfunction!(get_component_automatic_alignment, m)?)?;
    m.add_function(wrap_pyfunction!(add_component, m)?)?;
    m.add_function(wrap_pyfunction!(remove_shape, m)?)?;
    m.add_function(wrap_pyfunction!(add_path, m)?)?;
    m.add_function(wrap_pyfunction!(preflight_manual_component_conversion, m)?)?;
    m.add_function(wrap_pyfunction!(
        convert_matching_manual_components_to_automatic,
        m
    )?)?;
    m.add_function(wrap_pyfunction!(set_kerning_pair, m)?)?;
    m.add_function(wrap_pyfunction!(set_kerning_rtl_pair, m)?)?;
    m.add_function(wrap_pyfunction!(set_kern_groups, m)?)?;
    m.add_function(wrap_pyfunction!(set_station_metric, m)?)?;
    m.add_function(wrap_pyfunction!(add_feature_variation, m)?)?;
    m.add_function(wrap_pyfunction!(set_feature_variation_axis_rules, m)?)?;
    m.add_function(wrap_pyfunction!(remove_feature_variation, m)?)?;
    m.add_function(wrap_pyfunction!(
        rebuild_automatic_composites_for_glyphs,
        m
    )?)?;
    Ok(())
}
