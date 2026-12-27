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
use counterpunch_core::recomposition::is_component_automatic;
use counterpunch_core::shaping::{shape_ttf_bytes, shape_ttf_bytes_ex};
use counterpunch_core::{CoreError, FontHandle, FontOpenOptions, SessionArena};
use indexmap::IndexMap;
use pyo3::exceptions::{PyKeyError, PyPermissionError, PyRuntimeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict};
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

macro_rules! arena_pyfn {
    (
        $(#[$meta:meta])*
        fn $name:ident(handle: u32 $(, $arg:ident : $ty:ty)* $(,)?) -> $ret:ty
    ) => {
        #[pyfunction]
        $(#[$meta])*
        fn $name(handle: u32 $(, $arg: $ty)*) -> PyResult<$ret> {
            lock_arena()
                .$name(FontHandle(handle) $(, $arg)*)
                .map_err(map_err)
        }
    };
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

#[pyfunction]
#[pyo3(signature = (family_name=None, upm=1000, automatics=true))]
fn create_new_font(family_name: Option<&str>, upm: u16, automatics: bool) -> u32 {
    let opts = FontOpenOptions::live_editable(automatics);
    lock_arena().create_new_font(family_name, upm, opts).0
}

#[pyfunction]
fn open_path(path: &str, automatics: bool, read_only: bool) -> PyResult<u32> {
    let mut opts = FontOpenOptions::live_editable(automatics);
    opts.read_only = read_only;
    let h = lock_arena()
        .open_path(&PathBuf::from(path), opts)
        .map_err(map_err)?;
    Ok(h.0)
}

#[pyfunction]
fn open_json(json_str: &str, automatics: bool, read_only: bool) -> PyResult<u32> {
    let mut opts = FontOpenOptions::live_editable(automatics);
    opts.read_only = read_only;
    let h = lock_arena().open_json(json_str, opts).map_err(map_err)?;
    Ok(h.0)
}

#[pyfunction]
fn open_cloud_document_set(
    py: Python<'_>,
    docs: Vec<(String, Vec<u8>)>,
    read_only: bool,
) -> PyResult<u32> {
    py.allow_threads(|| {
        let refs: Vec<(&str, &[u8])> = docs
            .iter()
            .map(|(id, b)| (id.as_str(), b.as_slice()))
            .collect();
        let h = lock_arena()
            .open_cloud_document_set(&refs, read_only)
            .map_err(map_err)?;
        Ok(h.0)
    })
}

#[pyfunction]
#[pyo3(signature = (handle, attach=false))]
fn export_cloud_seed_document_set<'py>(
    py: Python<'py>,
    handle: u32,
    attach: bool,
) -> PyResult<Vec<(String, Bound<'py, PyBytes>)>> {
    let shards = py.allow_threads(|| {
        lock_arena()
            .export_cloud_seed_document_set(FontHandle(handle), attach)
            .map_err(map_err)
    })?;
    Ok(shards
        .into_iter()
        .map(|(id, buf)| (id, PyBytes::new(py, &buf)))
        .collect())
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

arena_pyfn!(fn cloud_shard_ids(handle: u32) -> Vec<String>);
arena_pyfn!(fn cloud_dirty_shard_ids(handle: u32) -> Vec<String>);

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
fn export_cloud_push_updates<'py>(
    py: Python<'py>,
    handle: u32,
) -> PyResult<Vec<(String, Bound<'py, PyBytes>)>> {
    let updates = lock_arena()
        .export_cloud_push_updates(FontHandle(handle))
        .map_err(map_err)?;
    Ok(updates
        .into_iter()
        .map(|(id, buf)| (id, PyBytes::new(py, &buf)))
        .collect())
}

#[pyfunction]
fn export_cloud_push_updates_with_meta<'py>(
    py: Python<'py>,
    handle: u32,
) -> PyResult<Vec<(String, Bound<'py, PyBytes>, Option<Bound<'py, PyDict>>)>> {
    let updates = lock_arena()
        .export_cloud_push_updates_with_meta(FontHandle(handle))
        .map_err(map_err)?;
    let mut out = Vec::with_capacity(updates.len());
    for u in updates {
        let meta_dict = match u.glyph_meta {
            Some(meta) => {
                let d = PyDict::new(py);
                d.set_item("glyph_name", meta.glyph_name)?;
                d.set_item("changed_layer_ids", meta.changed_layer_ids)?;
                d.set_item("root_changed", meta.root_changed)?;
                Some(d)
            }
            None => None,
        };
        out.push((u.shard_id, PyBytes::new(py, &u.update_bytes), meta_dict));
    }
    Ok(out)
}
arena_pyfn!(fn commit_cloud_push(handle: u32) -> ());
arena_pyfn!(fn commit_cloud_push_shard(handle: u32, shard_id: &str) -> ());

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

arena_pyfn!(fn to_json_string(handle: u32) -> String);

#[pyfunction]
#[pyo3(signature = (handle, remove_overlaps=true))]
fn expand_strokes(handle: u32, remove_overlaps: bool) -> PyResult<()> {
    lock_arena()
        .expand_strokes(FontHandle(handle), remove_overlaps)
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
#[pyo3(signature = (ttf_bytes, text, variations=None, features=None, direction=None, script=None, language=None))]
fn shape_ttf(
    ttf_bytes: &[u8],
    text: &str,
    variations: Option<Vec<(String, f32)>>,
    features: Option<Vec<String>>,
    direction: Option<&str>,
    script: Option<&str>,
    language: Option<&str>,
) -> PyResult<String> {
    let vars_owned = variations.unwrap_or_default();
    let var_refs: Vec<(&str, f32)> = vars_owned.iter().map(|(t, v)| (t.as_str(), *v)).collect();
    let feats_owned = features.unwrap_or_default();
    let feat_refs: Vec<&str> = feats_owned.iter().map(String::as_str).collect();
    let shaped = if direction.is_some() || script.is_some() || language.is_some() {
        shape_ttf_bytes_ex(ttf_bytes, text, &var_refs, &feat_refs, direction, script, language)
            .map_err(map_err)?
    } else {
        shape_ttf_bytes(ttf_bytes, text, &var_refs, &feat_refs).map_err(map_err)?
    };
    serde_json::to_string(&shaped).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

// ── Font-Level Queries & Mutations ───────────────────────────────────────────

arena_pyfn!(fn font_revision(handle: u32) -> u64);

#[pyfunction]
fn font_summary_json(handle: u32) -> PyResult<String> {
    let arena = lock_arena();
    let layer = arena.layer(FontHandle(handle)).map_err(map_err)?;
    Ok(serde_json::json!({
        "upm": layer.upm(),
        "version": layer.version(),
        "note": layer.note(),
        "date": layer.date().to_rfc3339(),
        "custom_ot_values": layer.custom_ot_values(),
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
#[pyo3(signature = (handle, field, lang, value=None))]
fn set_font_name(handle: u32, field: &str, lang: &str, value: Option<String>) -> PyResult<()> {
    lock_arena()
        .set_font_name(FontHandle(handle), field, lang, value)
        .map_err(map_err)
}

arena_pyfn!(fn set_upm(handle: u32, upm: u16) -> ());
arena_pyfn!(fn set_version(handle: u32, major: u16, minor: u16) -> ());
arena_pyfn!(fn set_note(handle: u32, note: Option<String>) -> ());
arena_pyfn!(fn set_date(handle: u32, iso_date: &str) -> ());

#[pyfunction]
#[pyo3(signature = (handle, key, value_json=None))]
fn set_custom_ot_value(handle: u32, key: &str, value_json: Option<&str>) -> PyResult<()> {
    let parsed = match value_json {
        Some(raw) => Some(
            serde_json::from_str::<serde_json::Value>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid JSON: {e}")))?,
        ),
        None => None,
    };
    lock_arena()
        .set_custom_ot_value(FontHandle(handle), key, parsed)
        .map_err(map_err)
}

arena_pyfn!(fn remove_axis(handle: u32, tag_or_id: &str) -> ());

#[pyfunction]
fn reorder_axes(handle: u32, tags_or_ids: Vec<String>) -> PyResult<()> {
    lock_arena()
        .reorder_axes(FontHandle(handle), &tags_or_ids)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, tag_or_id, name_json=None, tag=None, min=None, default=None, max=None, hidden=None, map_json=None))]
#[allow(clippy::too_many_arguments)]
fn update_axis(
    handle: u32,
    tag_or_id: &str,
    name_json: Option<&str>,
    tag: Option<String>,
    min: Option<f64>,
    default: Option<f64>,
    max: Option<f64>,
    hidden: Option<bool>,
    map_json: Option<&str>,
) -> PyResult<()> {
    let name = match name_json {
        Some(raw) => Some(
            serde_json::from_str::<babelfont::I18NDictionary>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid name JSON: {e}")))?,
        ),
        None => None,
    };
    let map = match map_json {
        Some("null") => Some(None),
        Some(raw) => Some(Some(
            serde_json::from_str::<Vec<(f64, f64)>>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid map JSON: {e}")))?,
        )),
        None => None,
    };
    let update = counterpunch_core::model_ops::AxisUpdate {
        name,
        tag,
        min,
        default,
        max,
        hidden,
        map,
    };
    lock_arena()
        .update_axis(FontHandle(handle), tag_or_id, update)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, station_id, lang, value=None))]
fn set_station_name(
    handle: u32,
    station_id: &str,
    lang: &str,
    value: Option<String>,
) -> PyResult<()> {
    lock_arena()
        .set_station_name(FontHandle(handle), station_id, lang, value)
        .map_err(map_err)
}

#[pyfunction]
fn set_station_location(
    handle: u32,
    station_id: &str,
    location: Vec<(String, f64)>,
) -> PyResult<()> {
    lock_arena()
        .set_station_location(FontHandle(handle), station_id, &location)
        .map_err(map_err)
}

#[pyfunction]
fn reorder_stations(handle: u32, station_ids: Vec<String>) -> PyResult<()> {
    lock_arena()
        .reorder_stations(FontHandle(handle), &station_ids)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, name_json, location, linked_style=None, requested_id=None))]
fn add_instance(
    handle: u32,
    name_json: &str,
    location: Vec<(String, f64)>,
    linked_style: Option<String>,
    requested_id: Option<String>,
) -> PyResult<String> {
    let name: babelfont::I18NDictionary = serde_json::from_str(name_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid name JSON: {e}")))?;
    lock_arena()
        .add_instance(FontHandle(handle), name, &location, linked_style, requested_id)
        .map_err(map_err)
}

arena_pyfn!(fn remove_instance(handle: u32, instance_id: &str) -> ());

#[pyfunction]
fn reorder_instances(handle: u32, instance_ids: Vec<String>) -> PyResult<()> {
    lock_arena()
        .reorder_instances(FontHandle(handle), &instance_ids)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, instance_id, name_json=None, location=None, linked_style_json=None))]
fn update_instance(
    handle: u32,
    instance_id: &str,
    name_json: Option<&str>,
    location: Option<Vec<(String, f64)>>,
    linked_style_json: Option<&str>,
) -> PyResult<()> {
    let name = match name_json {
        Some(raw) => Some(
            serde_json::from_str::<babelfont::I18NDictionary>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid name JSON: {e}")))?,
        ),
        None => None,
    };
    let linked_style = match linked_style_json {
        Some("null") => Some(None),
        Some(raw) => Some(Some(
            serde_json::from_str::<String>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid linked_style JSON: {e}")))?,
        )),
        None => None,
    };
    lock_arena()
        .update_instance(
            FontHandle(handle),
            instance_id,
            name,
            location.as_deref(),
            linked_style,
        )
        .map_err(map_err)
}

arena_pyfn!(fn counterpunch_manages_features(handle: u32) -> bool);
arena_pyfn!(fn set_counterpunch_manages_features(handle: u32, enabled: bool) -> ());
arena_pyfn!(fn set_feature_class(handle: u32, name: &str, code: String, automatic: bool) -> ());
arena_pyfn!(fn remove_feature_class(handle: u32, name: &str) -> ());
arena_pyfn!(fn rename_feature_class(handle: u32, old_name: &str, new_name: &str) -> ());
arena_pyfn!(fn set_feature_prefix(handle: u32, name: &str, code: String, automatic: bool) -> ());
arena_pyfn!(fn remove_feature_prefix(handle: u32, name: &str) -> ());
arena_pyfn!(fn rename_feature_prefix(handle: u32, old_name: &str, new_name: &str) -> ());

#[pyfunction]
fn positioning_rules(handle: u32) -> PyResult<String> {
    let rules = lock_arena()
        .positioning_rules(FontHandle(handle))
        .map_err(map_err)?;
    serde_json::to_string(&rules).map_err(|e| PyValueError::new_err(e.to_string()))
}

#[pyfunction]
fn feature_classes_with(handle: u32, glyph: &str) -> PyResult<Vec<(String, usize)>> {
    lock_arena()
        .feature_classes_with(FontHandle(handle), glyph)
        .map_err(map_err)
}

#[pyfunction]
fn match_positioning_rules(handle: u32, runs: Vec<Vec<String>>) -> PyResult<String> {
    let runs: Vec<Vec<SmolStr>> = runs
        .into_iter()
        .map(|run| run.into_iter().map(SmolStr::from).collect())
        .collect();
    let hits = lock_arena()
        .match_positioning_rules(FontHandle(handle), &runs)
        .map_err(map_err)?;
    serde_json::to_string(&hits).map_err(|e| PyValueError::new_err(e.to_string()))
}

#[pyfunction]
fn edit_positioning_rule(handle: u32, edit_json: &str) -> PyResult<Option<String>> {
    let edit: counterpunch_core::contextual_positioning::RuleEdit =
        serde_json::from_str(edit_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    lock_arena()
        .edit_positioning_rule(FontHandle(handle), &edit)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, tag, code, automatic=false, index=None))]
fn add_feature(
    handle: u32,
    tag: &str,
    code: String,
    automatic: bool,
    index: Option<usize>,
) -> PyResult<usize> {
    lock_arena()
        .add_feature(FontHandle(handle), tag, code, automatic, index)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, index, tag=None, code=None, automatic=None))]
fn set_feature(
    handle: u32,
    index: usize,
    tag: Option<String>,
    code: Option<String>,
    automatic: Option<bool>,
) -> PyResult<()> {
    lock_arena()
        .set_feature(FontHandle(handle), index, tag, code, automatic)
        .map_err(map_err)
}

arena_pyfn!(fn remove_feature(handle: u32, index: usize) -> ());

#[pyfunction]
fn reorder_features(handle: u32, indices: Vec<usize>) -> PyResult<()> {
    lock_arena()
        .reorder_features(FontHandle(handle), &indices)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, station_id, first, second, rtl=false))]
fn resolve_kerning_pair(
    handle: u32,
    station_id: &str,
    first: &str,
    second: &str,
    rtl: bool,
) -> PyResult<Option<f64>> {
    lock_arena()
        .resolve_kerning_pair(FontHandle(handle), station_id, first, second, rtl)
        .map_err(map_err)
}

arena_pyfn!(fn delete_kerning_group(handle: u32, is_first: bool, group_name: &str) -> usize);

#[pyfunction]
#[pyo3(signature = (handle, mode="fill-missing", hints_json=None))]
fn plan_automatic_kerning_groups(
    handle: u32,
    mode: &str,
    hints_json: Option<&str>,
) -> PyResult<String> {
    let parsed_mode = match mode {
        "replace-all" => counterpunch_core::kerning_groups::KerningGroupAutoMode::ReplaceAll,
        _ => counterpunch_core::kerning_groups::KerningGroupAutoMode::FillMissing,
    };
    let hints: std::collections::HashMap<
        SmolStr,
        counterpunch_core::kerning_groups::SkillKerningGroupHint,
    > = match hints_json {
        Some(raw) => serde_json::from_str(raw)
            .map_err(|e| PyValueError::new_err(format!("Invalid hints JSON: {e}")))?,
        None => Default::default(),
    };
    let empty_skip = std::collections::HashSet::new();
    let plan = lock_arena()
        .plan_automatic_kerning_groups(
            FontHandle(handle),
            &hints,
            parsed_mode,
            &empty_skip,
            None,
            None,
        )
        .map_err(map_err)?;
    serde_json::to_string(&plan).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (handle, mode="fill-missing", hints_json=None, enable_managed=true))]
fn apply_automatic_kerning_groups(
    handle: u32,
    mode: &str,
    hints_json: Option<&str>,
    enable_managed: bool,
) -> PyResult<String> {
    let parsed_mode = match mode {
        "replace-all" => counterpunch_core::kerning_groups::KerningGroupAutoMode::ReplaceAll,
        _ => counterpunch_core::kerning_groups::KerningGroupAutoMode::FillMissing,
    };
    let hints: std::collections::HashMap<
        SmolStr,
        counterpunch_core::kerning_groups::SkillKerningGroupHint,
    > = match hints_json {
        Some(raw) => serde_json::from_str(raw)
            .map_err(|e| PyValueError::new_err(format!("Invalid hints JSON: {e}")))?,
        None => Default::default(),
    };
    let empty_skip = std::collections::HashSet::new();
    let plan = lock_arena()
        .apply_automatic_kerning_groups(
            FontHandle(handle),
            &hints,
            parsed_mode,
            &empty_skip,
            None,
            None,
            enable_managed,
        )
        .map_err(map_err)?;
    serde_json::to_string(&plan).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, category=None, exported=None, production_name_json=None))]
fn set_glyph_metadata(
    handle: u32,
    glyph_name: &str,
    category: Option<&str>,
    exported: Option<bool>,
    production_name_json: Option<&str>,
) -> PyResult<()> {
    let parsed_cat = category.map(parse_category);
    let parsed_pn = match production_name_json {
        Some("null") => Some(None),
        Some(raw) => Some(Some(
            serde_json::from_str::<String>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid production_name JSON: {e}")))?,
        )),
        None => None,
    };
    lock_arena()
        .set_glyph_metadata(FontHandle(handle), glyph_name, parsed_cat, exported, parsed_pn)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, is_left, key=None))]
fn set_glyph_metrics_key(
    handle: u32,
    glyph_name: &str,
    is_left: bool,
    key: Option<String>,
) -> PyResult<()> {
    lock_arena()
        .set_glyph_metrics_key(FontHandle(handle), glyph_name, is_left, key)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, is_left, key=None))]
fn set_drawing_metrics_key(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    is_left: bool,
    key: Option<String>,
) -> PyResult<()> {
    lock_arena()
        .set_drawing_metrics_key(FontHandle(handle), glyph_name, drawing_id, is_left, key)
        .map_err(map_err)
}

arena_pyfn!(fn resolve_drawing_metrics_key(handle: u32, glyph_name: &str, drawing_id: &str, is_left: bool) -> Option<f64>);

#[pyfunction]
#[pyo3(signature = (handle, station_id, guide_index, x=None, y=None, angle=None, name_json=None, color_json=None))]
#[allow(clippy::too_many_arguments)]
fn update_station_guide(
    handle: u32,
    station_id: &str,
    guide_index: usize,
    x: Option<f64>,
    y: Option<f64>,
    angle: Option<f64>,
    name_json: Option<&str>,
    color_json: Option<&str>,
) -> PyResult<()> {
    let name = match name_json {
        Some("null") => Some(None),
        Some(raw) => Some(Some(
            serde_json::from_str::<String>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid name JSON: {e}")))?,
        )),
        None => None,
    };
    let color = match color_json {
        Some("null") => Some(None),
        Some(raw) => Some(Some(
            serde_json::from_str::<serde_json::Value>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid color JSON: {e}")))?,
        )),
        None => None,
    };
    lock_arena()
        .update_station_guide(FontHandle(handle), station_id, guide_index, x, y, angle, name, color)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, guide_index, x=None, y=None, angle=None, name_json=None, color_json=None))]
#[allow(clippy::too_many_arguments)]
fn update_drawing_guide(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    guide_index: usize,
    x: Option<f64>,
    y: Option<f64>,
    angle: Option<f64>,
    name_json: Option<&str>,
    color_json: Option<&str>,
) -> PyResult<()> {
    let name = match name_json {
        Some("null") => Some(None),
        Some(raw) => Some(Some(
            serde_json::from_str::<String>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid name JSON: {e}")))?,
        )),
        None => None,
    };
    let color = match color_json {
        Some("null") => Some(None),
        Some(raw) => Some(Some(
            serde_json::from_str::<serde_json::Value>(raw)
                .map_err(|e| PyValueError::new_err(format!("Invalid color JSON: {e}")))?,
        )),
        None => None,
    };
    lock_arena()
        .update_drawing_guide(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            guide_index,
            x,
            y,
            angle,
            name,
            color,
        )
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, shape_index, anchor=None))]
fn set_component_anchor(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    anchor: Option<String>,
) -> PyResult<()> {
    lock_arena()
        .set_component_anchor(FontHandle(handle), glyph_name, drawing_id, shape_index, anchor)
        .map_err(map_err)
}

arena_pyfn!(fn set_path_closed(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, closed: bool) -> ());

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, shape_index, node_index, nodetype=None, smooth=None))]
fn set_node_attributes(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    node_index: usize,
    nodetype: Option<&str>,
    smooth: Option<bool>,
) -> PyResult<()> {
    let parsed_nt = match nodetype {
        Some(raw) => Some(parse_nodetype(raw)?),
        None => None,
    };
    lock_arena()
        .set_node_attributes(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            node_index,
            parsed_nt,
            smooth,
        )
        .map_err(map_err)
}

arena_pyfn!(fn reverse_path(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize) -> ());
arena_pyfn!(fn set_path_start_node(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, node_index: usize) -> ());

#[pyfunction]
fn transform_path(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    affine: [f64; 6],
) -> PyResult<()> {
    lock_arena()
        .transform_path(FontHandle(handle), glyph_name, drawing_id, shape_index, affine)
        .map_err(map_err)
}

#[pyfunction]
fn transform_drawing(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    affine: [f64; 6],
) -> PyResult<()> {
    lock_arena()
        .transform_drawing(FontHandle(handle), glyph_name, drawing_id, affine)
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, op_name, shape_indices=None))]
fn apply_drawing_boolean(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    op_name: &str,
    shape_indices: Option<Vec<usize>>,
) -> PyResult<usize> {
    lock_arena()
        .apply_drawing_boolean(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            op_name,
            shape_indices.as_deref(),
        )
        .map_err(map_err)
}

#[pyfunction]
fn interpolate_glyph_drawing(
    handle: u32,
    glyph_name: &str,
    location: Vec<(String, f64)>,
) -> PyResult<String> {
    let layer = lock_arena()
        .interpolate_glyph_drawing(FontHandle(handle), glyph_name, &location)
        .map_err(map_err)?;
    serde_json::to_string(&layer).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

arena_pyfn!(fn reinterpolate_drawing(handle: u32, glyph_name: &str, drawing_id: &str) -> ());
arena_pyfn!(fn drawing_sidebearings_at_height(handle: u32, glyph_name: &str, drawing_id: &str, y: f64) -> Option<(f64, f64)>);
arena_pyfn!(fn drawing_intersections_on_line(handle: u32, glyph_name: &str, drawing_id: &str, x1: f64, y1: f64, x2: f64, y2: f64) -> Vec<(f64, f64)>);
arena_pyfn!(fn incompatible_glyph_names(handle: u32) -> Vec<String>);
arena_pyfn!(fn wrong_contour_direction_glyph_names(handle: u32) -> Vec<String>);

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
        Some(g) => {
            let has_offset = g
                .layers
                .iter()
                .any(|l| counterpunch_core::metrics::drawing_offset(l).abs() > 1e-9);
            let json = if has_offset {
                let mut baked = g.clone();
                counterpunch_core::metrics::bake_drawing_offsets_in_glyph(&mut baked);
                serde_json::to_string(&baked)
            } else {
                serde_json::to_string(g)
            }
            .map_err(|e| PyRuntimeError::new_err(e.to_string()))?;
            Ok(Some(json))
        }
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

arena_pyfn!(fn duplicate_glyph(handle: u32, source_name: &str, new_name: &str) -> ());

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

arena_pyfn!(fn drawing_bounds(handle: u32, glyph_name: &str, drawing_id: &str, include_anchors: bool) -> Option<(f64, f64, f64, f64)>);
arena_pyfn!(fn decompose_component(handle: u32, glyph_name: &str, drawing_id: &str, shape_idx: usize) -> usize);
arena_pyfn!(fn drawing_lsb(handle: u32, glyph_name: &str, drawing_id: &str) -> f64);
arena_pyfn!(fn drawing_rsb(handle: u32, glyph_name: &str, drawing_id: &str) -> f64);
arena_pyfn!(fn is_automatic_aligned_drawing(handle: u32, glyph_name: &str, drawing_id: &str) -> bool);

#[pyfunction]
fn to_compile_drawing_json(handle: u32, glyph_name: &str, drawing_id: &str) -> PyResult<String> {
    let d = lock_arena()
        .to_compile_drawing(FontHandle(handle), glyph_name, drawing_id)
        .map_err(map_err)?;
    serde_json::to_string(&d).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

arena_pyfn!(fn set_drawing_width(handle: u32, glyph_name: &str, drawing_id: &str, width: f64) -> ());
arena_pyfn!(fn set_drawing_lsb(handle: u32, glyph_name: &str, drawing_id: &str, lsb: f64) -> ());
arena_pyfn!(fn set_drawing_rsb(handle: u32, glyph_name: &str, drawing_id: &str, rsb: f64) -> ());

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
    let require_master_id = |kind: &str| -> PyResult<String> {
        match master_id {
            Some(id) if !id.is_empty() => Ok(id),
            _ => Err(PyValueError::new_err(format!(
                "master_id must be a non-empty string for master_type={kind:?}"
            ))),
        }
    };
    let layer_type = match master_type {
        "DefaultForMaster" => LayerType::DefaultForMaster(require_master_id("DefaultForMaster")?),
        "AssociatedWithMaster" => {
            LayerType::AssociatedWithMaster(require_master_id("AssociatedWithMaster")?)
        }
        "FreeFloating" => LayerType::FreeFloating,
        other => {
            return Err(PyValueError::new_err(format!(
                "unknown master_type: {other:?}"
            )))
        }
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

arena_pyfn!(fn add_background_drawing(handle: u32, glyph_name: &str, foreground_drawing_id: &str) -> String);
arena_pyfn!(fn remove_drawing_by_id(handle: u32, glyph_name: &str, drawing_id: &str) -> ());
arena_pyfn!(fn set_drawing_location(handle: u32, glyph_name: &str, drawing_id: &str, location: Vec<(String, f64)>) -> ());
arena_pyfn!(fn set_node_position(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, node_index: usize, x: f64, y: f64) -> ());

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

arena_pyfn!(fn remove_node(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, node_index: usize) -> ());
arena_pyfn!(
    #[pyo3(signature = (handle, glyph_name, drawing_id, anchor_index, x=None, y=None, name=None))]
    fn update_anchor(handle: u32, glyph_name: &str, drawing_id: &str, anchor_index: usize, x: Option<f64>, y: Option<f64>, name: Option<String>) -> ()
);
arena_pyfn!(fn add_anchor(handle: u32, glyph_name: &str, drawing_id: &str, x: f64, y: f64, name: String) -> String);
arena_pyfn!(fn remove_anchor(handle: u32, glyph_name: &str, drawing_id: &str, anchor_index: usize) -> ());
arena_pyfn!(
    #[pyo3(signature = (handle, glyph_name, drawing_id, x, y, angle=0.0, name=None))]
    fn add_drawing_guide(handle: u32, glyph_name: &str, drawing_id: &str, x: f64, y: f64, angle: f64, name: Option<String>) -> String
);
arena_pyfn!(fn remove_drawing_guide(handle: u32, glyph_name: &str, drawing_id: &str, guide_index: usize) -> ());
arena_pyfn!(
    #[pyo3(signature = (handle, glyph_name, drawing_id, name=None))]
    fn set_drawing_name(handle: u32, glyph_name: &str, drawing_id: &str, name: Option<String>) -> ()
);
arena_pyfn!(
    #[pyo3(signature = (handle, station_id, x, y, angle=0.0, name=None))]
    fn add_station_guide(handle: u32, station_id: &str, x: f64, y: f64, angle: f64, name: Option<String>) -> String
);
arena_pyfn!(fn remove_station_guide(handle: u32, station_id: &str, guide_index: usize) -> ());
arena_pyfn!(fn set_glyph_codepoints(handle: u32, glyph_name: &str, codepoints: Vec<u32>) -> ());
arena_pyfn!(fn set_path_is_subtraction(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, is_subtraction: bool) -> ());
#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, shape_index, node_index, pen_points_json=None))]
fn set_node_pen_points_json(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    node_index: usize,
    pen_points_json: Option<String>,
) -> PyResult<()> {
    lock_arena()
        .set_node_pen_points_json(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            node_index,
            pen_points_json.as_deref(),
        )
        .map_err(map_err)
}

#[pyfunction]
#[pyo3(signature = (handle, glyph_name, drawing_id, shape_index, patch_json=None))]
fn set_path_stroke_json(
    handle: u32,
    glyph_name: &str,
    drawing_id: &str,
    shape_index: usize,
    patch_json: Option<String>,
) -> PyResult<()> {
    lock_arena()
        .set_path_stroke_json(
            FontHandle(handle),
            glyph_name,
            drawing_id,
            shape_index,
            patch_json.as_deref(),
        )
        .map_err(map_err)
}
arena_pyfn!(
    #[pyo3(signature = (handle, glyph_name, drawing_id, shape_index, remove_overlaps=false))]
    fn expand_path_stroke(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, remove_overlaps: bool) -> usize
);
arena_pyfn!(
    #[pyo3(signature = (handle, glyph_name, drawing_id, remove_overlaps=false))]
    fn expand_drawing_strokes(handle: u32, glyph_name: &str, drawing_id: &str, remove_overlaps: bool) -> ()
);
arena_pyfn!(
    #[pyo3(signature = (handle, glyph_name, drawing_id, shape_index, translation=None, scale=None, rotation=None, skew=None))]
    #[allow(clippy::too_many_arguments)]
    fn set_component_transform(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, translation: Option<(f64, f64)>, scale: Option<(f64, f64)>, rotation: Option<f64>, skew: Option<(f64, f64)>) -> ()
);
arena_pyfn!(fn set_component_reference(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, reference: &str) -> ());
arena_pyfn!(fn set_component_automatic_alignment(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize, automatic: bool) -> ());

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

arena_pyfn!(
    #[pyo3(signature = (handle, glyph_name, drawing_id, reference, automatic=false))]
    fn add_component(handle: u32, glyph_name: &str, drawing_id: &str, reference: &str, automatic: bool) -> String
);
arena_pyfn!(fn remove_shape(handle: u32, glyph_name: &str, drawing_id: &str, shape_index: usize) -> ());
arena_pyfn!(fn add_path(handle: u32, glyph_name: &str, drawing_id: &str, closed: bool) -> String);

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
fn convert_to_counterpunch(handle: u32, options_json: &str, inputs_json: &str) -> PyResult<String> {
    let options: counterpunch_core::convert::ConvertToCounterpunchOptions =
        serde_json::from_str(options_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    let inputs: counterpunch_core::convert::ConvertToCounterpunchInputs =
        serde_json::from_str(inputs_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    let res = lock_arena()
        .convert_to_counterpunch(FontHandle(handle), &options, &inputs)
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyValueError::new_err(e.to_string()))
}

arena_pyfn!(
    #[pyo3(signature = (handle, station_id, pair_key, value=None))]
    fn set_kerning_pair(handle: u32, station_id: &str, pair_key: &str, value: Option<i16>) -> ()
);
arena_pyfn!(
    #[pyo3(signature = (handle, station_id, pair_key, value=None))]
    fn set_kerning_rtl_pair(handle: u32, station_id: &str, pair_key: &str, value: Option<i16>) -> ()
);

#[pyfunction]
fn set_kern_groups(handle: u32, is_first: bool, groups_json: &str) -> PyResult<()> {
    let map: IndexMap<SmolStr, Vec<SmolStr>> =
        serde_json::from_str(groups_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    lock_arena()
        .set_kern_groups(FontHandle(handle), is_first, map)
        .map_err(map_err)
}

#[pyfunction]
fn counterpunch_manages_kerning_groups(handle: u32) -> PyResult<bool> {
    lock_arena()
        .counterpunch_manages_kerning_groups(FontHandle(handle))
        .map_err(map_err)
}

#[pyfunction]
fn set_counterpunch_manages_kerning_groups(handle: u32, enabled: bool) -> PyResult<bool> {
    lock_arena()
        .set_counterpunch_manages_kerning_groups(FontHandle(handle), enabled)
        .map_err(map_err)
}

#[pyfunction]
fn rename_kerning_group(
    handle: u32,
    is_first: bool,
    old_name: &str,
    new_name: &str,
) -> PyResult<String> {
    let res = lock_arena()
        .rename_kerning_group(FontHandle(handle), is_first, old_name, new_name)
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyValueError::new_err(e.to_string()))
}

#[pyfunction]
fn merge_kerning_groups(
    handle: u32,
    is_first: bool,
    source_name: &str,
    target_name: &str,
) -> PyResult<String> {
    let res = lock_arena()
        .merge_kerning_groups(FontHandle(handle), is_first, source_name, target_name)
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyValueError::new_err(e.to_string()))
}

#[pyfunction]
fn plan_kerning_pair_cleanup(handle: u32) -> PyResult<String> {
    let res = lock_arena()
        .plan_kerning_pair_cleanup(FontHandle(handle))
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyValueError::new_err(e.to_string()))
}

#[pyfunction]
fn apply_kerning_pair_cleanup(handle: u32) -> PyResult<String> {
    let res = lock_arena()
        .apply_kerning_pair_cleanup(FontHandle(handle))
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyValueError::new_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (handle, station_id, metric_name, value=None))]
fn set_station_metric(
    handle: u32,
    station_id: &str,
    metric_name: &str,
    value: Option<i32>,
) -> PyResult<()> {
    lock_arena()
        .set_station_metric(FontHandle(handle), station_id, metric_name, value)
        .map_err(map_err)
}

#[pyfunction]
fn add_station(handle: u32, request_json: &str) -> PyResult<String> {
    let req: counterpunch_core::station_ops::AddStationRequest =
        serde_json::from_str(request_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    let res = lock_arena()
        .add_station(FontHandle(handle), &req)
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
fn remove_stations(handle: u32, station_ids: Vec<String>) -> PyResult<String> {
    let res = lock_arena()
        .remove_stations(FontHandle(handle), &station_ids)
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
fn reinterpolate_station(handle: u32, station_id: &str) -> PyResult<String> {
    let res = lock_arena()
        .reinterpolate_station(FontHandle(handle), station_id)
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyRuntimeError::new_err(e.to_string()))
}

#[pyfunction]
fn add_axis(handle: u32, request_json: &str) -> PyResult<String> {
    let req: counterpunch_core::axis_ops::AddAxisRequest =
        serde_json::from_str(request_json).map_err(|e| PyValueError::new_err(e.to_string()))?;
    let res = lock_arena()
        .add_axis(FontHandle(handle), &req)
        .map_err(map_err)?;
    serde_json::to_string(&res).map_err(|e| PyRuntimeError::new_err(e.to_string()))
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

arena_pyfn!(fn remove_feature_variation(handle: u32, glyph_name: &str, family_id: &str) -> ());

#[pyfunction]
fn rebuild_automatic_composites_for_glyphs(
    handle: u32,
    glyph_names: Vec<String>,
) -> PyResult<Vec<String>> {
    lock_arena()
        .rebuild_automatic_composites_for_glyphs(FontHandle(handle), &glyph_names)
        .map_err(map_err)
}

#[pyfunction]
fn recompose_for_kerning_group_membership(
    handle: u32,
    glyph_names: Vec<String>,
) -> PyResult<Vec<String>> {
    lock_arena()
        .recompose_for_kerning_group_membership(FontHandle(handle), &glyph_names)
        .map_err(map_err)
}

#[pyfunction]
fn split_yjs_update<'py>(
    py: Python<'py>,
    update: &[u8],
    target_bytes: usize,
    max_bytes: usize,
) -> Option<Vec<Bound<'py, PyBytes>>> {
    counterpunch_core::update_split::split_yjs_update_v1(update, target_bytes, max_bytes)
        .map(|parts| parts.into_iter().map(|buf| PyBytes::new(py, &buf)).collect())
}

#[pyfunction]
fn decode_collab_live_frames_py<'py>(
    py: Python<'py>,
    data: &[u8],
) -> PyResult<Vec<Bound<'py, PyBytes>>> {
    let frames = counterpunch_core::session::decode_collab_live_frames(data)
        .map_err(pyo3::exceptions::PyRuntimeError::new_err)?;
    Ok(frames.into_iter().map(|b| PyBytes::new(py, &b)).collect())
}

#[pyfunction]
fn parse_cpk1_pack_with_receipts_py<'py>(
    py: Python<'py>,
    data: &[u8],
) -> PyResult<(
    std::collections::HashMap<String, Bound<'py, PyBytes>>,
    std::collections::HashMap<String, u64>,
    Vec<String>,
)> {
    let parsed = counterpunch_core::session::parse_cpk1_pack_with_receipts(data)
        .map_err(pyo3::exceptions::PyRuntimeError::new_err)?;
    let shards = parsed
        .shards
        .into_iter()
        .map(|(k, v)| (k, PyBytes::new(py, &v)))
        .collect();
    Ok((shards, parsed.receipts, parsed.deferred))
}

#[pyfunction]
fn encode_cpk1_seed_pack_py<'py>(
    py: Python<'py>,
    shards: Vec<(String, Vec<u8>)>,
) -> PyResult<Bound<'py, PyBytes>> {
    let encoded = py.allow_threads(|| {
        let refs: Vec<(&str, &[u8])> = shards
            .iter()
            .map(|(id, b)| (id.as_str(), b.as_slice()))
            .collect();
        counterpunch_core::session::encode_cpk1_seed_pack(&refs)
    });
    Ok(PyBytes::new(py, &encoded))
}

#[pyfunction]
fn parse_cpk1_seed_response_py(
    data: &[u8],
) -> PyResult<(std::collections::HashMap<String, String>, Vec<String>)> {
    let parsed = counterpunch_core::session::parse_cpk1_seed_response(data)
        .map_err(pyo3::exceptions::PyRuntimeError::new_err)?;
    Ok((parsed.receipts_json, parsed.deferred))
}

#[pymodule]
fn _core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(create_new_font, m)?)?;
    m.add_function(wrap_pyfunction!(open_path, m)?)?;
    m.add_function(wrap_pyfunction!(open_json, m)?)?;
    m.add_function(wrap_pyfunction!(open_cloud_document_set, m)?)?;
    m.add_function(wrap_pyfunction!(export_cloud_seed_document_set, m)?)?;
    m.add_function(wrap_pyfunction!(discover_cloud_core_shards, m)?)?;
    m.add_function(wrap_pyfunction!(discover_cloud_catalog_glyphs, m)?)?;
    m.add_function(wrap_pyfunction!(cloud_shard_ids, m)?)?;
    m.add_function(wrap_pyfunction!(cloud_dirty_shard_ids, m)?)?;
    m.add_function(wrap_pyfunction!(apply_cloud_remote_updates, m)?)?;
    m.add_function(wrap_pyfunction!(export_cloud_push_updates, m)?)?;
    m.add_function(wrap_pyfunction!(export_cloud_push_updates_with_meta, m)?)?;
    m.add_function(wrap_pyfunction!(commit_cloud_push, m)?)?;
    m.add_function(wrap_pyfunction!(commit_cloud_push_shard, m)?)?;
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
    m.add_function(wrap_pyfunction!(set_upm, m)?)?;
    m.add_function(wrap_pyfunction!(set_version, m)?)?;
    m.add_function(wrap_pyfunction!(set_note, m)?)?;
    m.add_function(wrap_pyfunction!(set_date, m)?)?;
    m.add_function(wrap_pyfunction!(set_custom_ot_value, m)?)?;
    m.add_function(wrap_pyfunction!(remove_axis, m)?)?;
    m.add_function(wrap_pyfunction!(reorder_axes, m)?)?;
    m.add_function(wrap_pyfunction!(update_axis, m)?)?;
    m.add_function(wrap_pyfunction!(set_station_name, m)?)?;
    m.add_function(wrap_pyfunction!(set_station_location, m)?)?;
    m.add_function(wrap_pyfunction!(reorder_stations, m)?)?;
    m.add_function(wrap_pyfunction!(add_instance, m)?)?;
    m.add_function(wrap_pyfunction!(remove_instance, m)?)?;
    m.add_function(wrap_pyfunction!(reorder_instances, m)?)?;
    m.add_function(wrap_pyfunction!(update_instance, m)?)?;
    m.add_function(wrap_pyfunction!(counterpunch_manages_features, m)?)?;
    m.add_function(wrap_pyfunction!(set_counterpunch_manages_features, m)?)?;
    m.add_function(wrap_pyfunction!(set_feature_class, m)?)?;
    m.add_function(wrap_pyfunction!(remove_feature_class, m)?)?;
    m.add_function(wrap_pyfunction!(rename_feature_class, m)?)?;
    m.add_function(wrap_pyfunction!(set_feature_prefix, m)?)?;
    m.add_function(wrap_pyfunction!(remove_feature_prefix, m)?)?;
    m.add_function(wrap_pyfunction!(rename_feature_prefix, m)?)?;
    m.add_function(wrap_pyfunction!(positioning_rules, m)?)?;
    m.add_function(wrap_pyfunction!(feature_classes_with, m)?)?;
    m.add_function(wrap_pyfunction!(match_positioning_rules, m)?)?;
    m.add_function(wrap_pyfunction!(edit_positioning_rule, m)?)?;
    m.add_function(wrap_pyfunction!(add_feature, m)?)?;
    m.add_function(wrap_pyfunction!(set_feature, m)?)?;
    m.add_function(wrap_pyfunction!(remove_feature, m)?)?;
    m.add_function(wrap_pyfunction!(reorder_features, m)?)?;
    m.add_function(wrap_pyfunction!(resolve_kerning_pair, m)?)?;
    m.add_function(wrap_pyfunction!(delete_kerning_group, m)?)?;
    m.add_function(wrap_pyfunction!(plan_automatic_kerning_groups, m)?)?;
    m.add_function(wrap_pyfunction!(apply_automatic_kerning_groups, m)?)?;
    m.add_function(wrap_pyfunction!(set_glyph_metadata, m)?)?;
    m.add_function(wrap_pyfunction!(set_glyph_metrics_key, m)?)?;
    m.add_function(wrap_pyfunction!(set_drawing_metrics_key, m)?)?;
    m.add_function(wrap_pyfunction!(resolve_drawing_metrics_key, m)?)?;
    m.add_function(wrap_pyfunction!(update_station_guide, m)?)?;
    m.add_function(wrap_pyfunction!(update_drawing_guide, m)?)?;
    m.add_function(wrap_pyfunction!(set_component_anchor, m)?)?;
    m.add_function(wrap_pyfunction!(set_path_closed, m)?)?;
    m.add_function(wrap_pyfunction!(set_node_attributes, m)?)?;
    m.add_function(wrap_pyfunction!(reverse_path, m)?)?;
    m.add_function(wrap_pyfunction!(set_path_start_node, m)?)?;
    m.add_function(wrap_pyfunction!(transform_path, m)?)?;
    m.add_function(wrap_pyfunction!(transform_drawing, m)?)?;
    m.add_function(wrap_pyfunction!(apply_drawing_boolean, m)?)?;
    m.add_function(wrap_pyfunction!(interpolate_glyph_drawing, m)?)?;
    m.add_function(wrap_pyfunction!(reinterpolate_drawing, m)?)?;
    m.add_function(wrap_pyfunction!(drawing_sidebearings_at_height, m)?)?;
    m.add_function(wrap_pyfunction!(drawing_intersections_on_line, m)?)?;
    m.add_function(wrap_pyfunction!(incompatible_glyph_names, m)?)?;
    m.add_function(wrap_pyfunction!(wrong_contour_direction_glyph_names, m)?)?;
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
    m.add_function(wrap_pyfunction!(drawing_bounds, m)?)?;
    m.add_function(wrap_pyfunction!(decompose_component, m)?)?;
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
    m.add_function(wrap_pyfunction!(add_drawing_guide, m)?)?;
    m.add_function(wrap_pyfunction!(remove_drawing_guide, m)?)?;
    m.add_function(wrap_pyfunction!(set_drawing_name, m)?)?;
    m.add_function(wrap_pyfunction!(add_station_guide, m)?)?;
    m.add_function(wrap_pyfunction!(remove_station_guide, m)?)?;
    m.add_function(wrap_pyfunction!(set_glyph_codepoints, m)?)?;
    m.add_function(wrap_pyfunction!(set_path_is_subtraction, m)?)?;
    m.add_function(wrap_pyfunction!(set_path_stroke_json, m)?)?;
    m.add_function(wrap_pyfunction!(set_node_pen_points_json, m)?)?;
    m.add_function(wrap_pyfunction!(expand_path_stroke, m)?)?;
    m.add_function(wrap_pyfunction!(expand_drawing_strokes, m)?)?;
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
    m.add_function(wrap_pyfunction!(convert_to_counterpunch, m)?)?;
    m.add_function(wrap_pyfunction!(set_kerning_pair, m)?)?;
    m.add_function(wrap_pyfunction!(set_kerning_rtl_pair, m)?)?;
    m.add_function(wrap_pyfunction!(set_kern_groups, m)?)?;
    m.add_function(wrap_pyfunction!(counterpunch_manages_kerning_groups, m)?)?;
    m.add_function(wrap_pyfunction!(
        set_counterpunch_manages_kerning_groups,
        m
    )?)?;
    m.add_function(wrap_pyfunction!(rename_kerning_group, m)?)?;
    m.add_function(wrap_pyfunction!(merge_kerning_groups, m)?)?;
    m.add_function(wrap_pyfunction!(plan_kerning_pair_cleanup, m)?)?;
    m.add_function(wrap_pyfunction!(apply_kerning_pair_cleanup, m)?)?;
    m.add_function(wrap_pyfunction!(set_station_metric, m)?)?;
    m.add_function(wrap_pyfunction!(add_station, m)?)?;
    m.add_function(wrap_pyfunction!(remove_stations, m)?)?;
    m.add_function(wrap_pyfunction!(reinterpolate_station, m)?)?;
    m.add_function(wrap_pyfunction!(add_axis, m)?)?;
    m.add_function(wrap_pyfunction!(add_feature_variation, m)?)?;
    m.add_function(wrap_pyfunction!(set_feature_variation_axis_rules, m)?)?;
    m.add_function(wrap_pyfunction!(remove_feature_variation, m)?)?;
    m.add_function(wrap_pyfunction!(
        rebuild_automatic_composites_for_glyphs,
        m
    )?)?;
    m.add_function(wrap_pyfunction!(
        recompose_for_kerning_group_membership,
        m
    )?)?;
    m.add_function(wrap_pyfunction!(split_yjs_update, m)?)?;
    m.add_function(wrap_pyfunction!(decode_collab_live_frames_py, m)?)?;
    m.add_function(wrap_pyfunction!(parse_cpk1_pack_with_receipts_py, m)?)?;
    m.add_function(wrap_pyfunction!(encode_cpk1_seed_pack_py, m)?)?;
    m.add_function(wrap_pyfunction!(parse_cpk1_seed_response_py, m)?)?;
    m.add_function(wrap_pyfunction!(expand_strokes, m)?)?;
    Ok(())
}
