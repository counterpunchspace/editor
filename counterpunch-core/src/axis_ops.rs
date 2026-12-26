//! Pure-Rust axis addition (axis-only and axis-with-station-copies) for
//! `FontLayer`, shared by `SessionArena`, `model_bridge.rs` (copy-on-write
//! Inspect preview), and `counterpunch-py`.

use crate::error::{CoreError, CoreResult};
use crate::layer::FontLayer;
use babelfont::{Axis, Glyph, I18NDictionary, Instance, Layer, LayerType, Master};
use fontdrasil::coords::{DesignCoord, UserCoord};
use read_fonts::types::Tag;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddAxisStationCopy {
    pub source_station_id: String,
    #[serde(default)]
    pub new_station_id: Option<String>,
    #[serde(default)]
    pub new_station_name: Option<String>,
    pub value: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddAxisRequest {
    /// Explicit `Axis` record. When `None`, built from `tag`, `name`, `min`,
    /// `default`, `max`, `map`.
    #[serde(default)]
    pub axis: Option<Axis>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub default: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    #[serde(default)]
    pub map: Option<Vec<(f64, f64)>>,
    /// Designspace coordinate on the new axis assigned to existing stations,
    /// instances, and located drawings that do not already carry this tag.
    #[serde(default)]
    pub existing_value: f64,
    /// Station copies to create at new positions on the axis. Empty for
    /// axis-only addition.
    #[serde(default)]
    pub copies: Vec<AddAxisStationCopy>,
    /// Copy kerning, RTL kerning, and guides to new station copies.
    #[serde(default = "default_true")]
    pub copy_kerning: bool,
    /// Copy intermediate (`AssociatedWithMaster` with explicit location)
    /// drawings when copying stations.
    #[serde(default = "default_true")]
    pub copy_free_drawings: bool,
    /// Copy static instances at each new copy coordinate (only used when
    /// `instances` override is `None`).
    #[serde(default)]
    pub copy_instances: bool,
    /// Optional explicit replacement stations list (e.g. from `AddAxisModel.buildPlan`).
    #[serde(default)]
    pub masters: Option<Vec<Master>>,
    /// Optional explicit replacement instances list (e.g. from `AddAxisModel.buildPlan`).
    #[serde(default)]
    pub instances: Option<Vec<Instance>>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddAxisResult {
    pub axis_tag: String,
    pub axis_name: String,
    pub added_station_ids: Vec<String>,
    pub copied_drawing_count: usize,
    pub updated_drawing_count: usize,
    pub changed_glyphs: Vec<String>,
}

fn resolve_axis(req: &AddAxisRequest) -> Result<Axis, String> {
    if let Some(axis) = &req.axis {
        return Ok(axis.clone());
    }
    let tag_str = req
        .tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Axis tag is required".to_string())?;
    let tag = Tag::new_checked(tag_str.as_bytes())
        .map_err(|_| format!("Invalid 4-character axis tag '{}'", tag_str))?;
    let name_str = req
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(tag_str)
        .to_string();

    let mut axis = Axis::new(name_str, tag);
    let mut min_val = req.min;
    let mut max_val = req.max;
    let def_val = req.default.unwrap_or(req.existing_value);

    // Derive bounds from existing_value + copy values if not explicitly supplied.
    let mut all_vals = vec![req.existing_value, def_val];
    for c in &req.copies {
        if c.value.is_finite() {
            all_vals.push(c.value);
        }
    }
    if min_val.is_none() {
        min_val = all_vals.iter().copied().reduce(f64::min);
    }
    if max_val.is_none() {
        max_val = all_vals.iter().copied().reduce(f64::max);
    }
    let lo = min_val.unwrap_or(def_val);
    let hi = max_val.unwrap_or(def_val);
    if !lo.is_finite() || !def_val.is_finite() || !hi.is_finite() {
        return Err("Axis min, default, and max must be finite numbers".to_string());
    }
    axis.min = Some(UserCoord::new(lo));
    axis.default = Some(UserCoord::new(def_val));
    axis.max = Some(UserCoord::new(hi));
    if let Some(pairs) = &req.map {
        axis.map = Some(
            pairs
                .iter()
                .map(|&(u, d)| (UserCoord::new(u), DesignCoord::new(d)))
                .collect(),
        );
    } else {
        let mut pts: Vec<f64> = vec![lo, def_val, hi];
        pts.sort_by(|a, b| a.total_cmp(b));
        pts.dedup();
        axis.map = Some(
            pts.into_iter()
                .map(|v| (UserCoord::new(v), DesignCoord::new(v)))
                .collect(),
        );
    }
    Ok(axis)
}

/// Add an axis (and optionally station + drawing + instance copies) to `layer`
/// in pure Rust. Atomic: validates everything before mutating `layer`.
pub fn add_axis_in_layer(
    layer: &mut FontLayer,
    req: &AddAxisRequest,
) -> CoreResult<AddAxisResult> {
    if !req.existing_value.is_finite() {
        return Err(CoreError::InvalidArgument(
            "existingValue must be a finite number".to_string(),
        ));
    }
    let axis = resolve_axis(req).map_err(CoreError::InvalidArgument)?;
    let axis_tag = axis.tag;
    let axis_tag_str = axis_tag.to_string();
    let axis_name = axis
        .name
        .get_default()
        .cloned()
        .unwrap_or_else(|| axis_tag_str.clone());

    if layer.axes().iter().any(|a| a.tag == axis_tag) {
        return Err(CoreError::InvalidArgument(format!(
            "Axis '{}' is already present in this font",
            axis_tag_str
        )));
    }

    // Resolve copy specs with deterministic/generated station IDs.
    let existing_station_ids: HashSet<String> =
        layer.stations().iter().map(|s| s.id.clone()).collect();
    let mut used_ids = existing_station_ids.clone();
    let mut resolved_copies: Vec<(String, String, Option<String>, f64)> =
        Vec::with_capacity(req.copies.len());
    for c in &req.copies {
        if !c.value.is_finite() {
            return Err(CoreError::InvalidArgument(format!(
                "Copy coordinate for station '{}' must be finite",
                c.source_station_id
            )));
        }
        if !existing_station_ids.contains(&c.source_station_id) {
            return Err(CoreError::StationNotFound(format!(
                "Source station '{}' not found",
                c.source_station_id
            )));
        }
        let new_id = c
            .new_station_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("master-{}", uuid::Uuid::new_v4()));
        if !used_ids.insert(new_id.clone()) {
            return Err(CoreError::InvalidArgument(format!(
                "Duplicate station id '{}' in add_axis copies",
                new_id
            )));
        }
        resolved_copies.push((
            c.source_station_id.clone(),
            new_id,
            c.new_station_name.clone(),
            c.value,
        ));
    }

    // Build next stations list.
    let next_stations: Vec<Master> = if let Some(explicit) = &req.masters {
        explicit.clone()
    } else {
        let mut stations: Vec<Master> = layer
            .stations()
            .iter()
            .map(|s| {
                let mut cloned = s.clone();
                cloned
                    .location
                    .insert(axis_tag, DesignCoord::new(req.existing_value));
                cloned
            })
            .collect();
        for (source_id, new_id, new_name, value) in &resolved_copies {
            let source = layer
                .stations()
                .iter()
                .find(|s| s.id == *source_id)
                .ok_or_else(|| CoreError::StationNotFound(source_id.clone()))?;
            let mut copy = source.clone();
            copy.id = new_id.clone();
            let mut name_dict = I18NDictionary::new();
            let fallback_name = format!(
                "{} {}",
                source
                    .name
                    .get_default()
                    .map(String::as_str)
                    .unwrap_or(source_id.as_str()),
                axis_name
            );
            name_dict.set_default(
                new_name
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(fallback_name),
            );
            copy.name = name_dict;
            copy.location.insert(axis_tag, DesignCoord::new(*value));
            if !req.copy_kerning {
                copy.kerning.clear();
                copy.kerning_rtl.clear();
                copy.guides.clear();
            }
            stations.push(copy);
        }
        stations
    };

    // Build next instances list.
    let next_instances: Vec<Instance> = if let Some(explicit) = &req.instances {
        explicit.clone()
    } else {
        let mut instances: Vec<Instance> = layer
            .instances()
            .iter()
            .map(|inst| {
                let mut cloned = inst.clone();
                cloned
                    .location
                    .insert(axis_tag, DesignCoord::new(req.existing_value));
                cloned
            })
            .collect();
        if req.copy_instances && !resolved_copies.is_empty() {
            let mut distinct_vals: Vec<f64> = Vec::new();
            for (_, _, _, v) in &resolved_copies {
                if !distinct_vals.iter().any(|x| (*x - *v).abs() < 1e-9) {
                    distinct_vals.push(*v);
                }
            }
            for val in distinct_vals {
                for orig in layer.instances() {
                    if orig.variable {
                        continue;
                    }
                    let mut copy = orig.clone();
                    copy.id = format!("instance-{}", uuid::Uuid::new_v4());
                    copy.location.insert(axis_tag, DesignCoord::new(val));
                    instances.push(copy);
                }
            }
        }
        instances
    };

    // Plan all glyph layer edits before mutating `layer`.
    let mut updated_glyphs: Vec<Glyph> = Vec::new();
    let mut changed_glyphs: Vec<String> = Vec::new();
    let mut copied_drawing_count: usize = 0;
    let mut updated_drawing_count: usize = 0;

    for gname in layer.glyph_order() {
        let Some(glyph) = layer.get_glyph(&gname) else {
            continue;
        };
        let mut next_layers: Vec<Layer> = glyph.layers.clone();
        let mut glyph_changed = false;

        // 1. Stamp existing_value onto existing located drawings missing axis_tag.
        for l in &mut next_layers {
            if let Some(ref mut loc) = l.location {
                if loc.get(axis_tag).is_none() {
                    loc.insert(axis_tag, DesignCoord::new(req.existing_value));
                    updated_drawing_count += 1;
                    glyph_changed = true;
                }
            }
        }

        // 2. For each copied station, copy matching default/associated/background
        // drawings (matching `batch_ops::layer_copy_edits` semantics).
        if !resolved_copies.is_empty() {
            let by_id: HashMap<&str, &Layer> = glyph
                .layers
                .iter()
                .filter_map(|l| l.id.as_deref().filter(|id| !id.is_empty()).map(|id| (id, l)))
                .collect();

            for (source_id, new_master_id, _, value) in &resolved_copies {
                let mut selected: Vec<&str> = glyph
                    .layers
                    .iter()
                    .filter(|l| !l.is_background)
                    .filter(|l| match &l.master {
                        LayerType::DefaultForMaster(m) => m == source_id,
                        LayerType::AssociatedWithMaster(m) => {
                            m == source_id && (req.copy_free_drawings || l.location.is_none())
                        }
                        LayerType::FreeFloating => false,
                    })
                    .filter_map(|l| l.id.as_deref().filter(|id| !id.is_empty()))
                    .collect();

                // Pull in any referenced background drawings transitively.
                let mut idx = 0;
                while idx < selected.len() {
                    if let Some(bg_id) = by_id
                        .get(selected[idx])
                        .and_then(|l| l.background_layer_id.as_deref())
                        .filter(|id| !id.is_empty())
                    {
                        if by_id.contains_key(bg_id) && !selected.contains(&bg_id) {
                            selected.push(bg_id);
                        }
                    }
                    idx += 1;
                }

                let new_ids: HashMap<&str, String> = selected
                    .iter()
                    .map(|&old_id| {
                        let src = by_id[old_id];
                        let is_default = !src.is_background
                            && matches!(&src.master, LayerType::DefaultForMaster(m) if m == source_id);
                        let nid = if is_default {
                            new_master_id.clone()
                        } else {
                            format!("{}-{}", new_master_id, old_id)
                        };
                        (old_id, nid)
                    })
                    .collect();

                for &old_id in &selected {
                    let mut cloned = by_id[old_id].clone();
                    cloned.id = Some(new_ids[old_id].clone());
                    match &mut cloned.master {
                        LayerType::DefaultForMaster(m) if m == source_id => {
                            *m = new_master_id.clone();
                        }
                        LayerType::AssociatedWithMaster(m) if m == source_id => {
                            *m = new_master_id.clone();
                        }
                        _ => {}
                    }
                    if let Some(bg) = cloned.background_layer_id.as_deref() {
                        if let Some(new_bg) = new_ids.get(bg) {
                            cloned.background_layer_id = Some(new_bg.clone());
                        } else {
                            cloned.background_layer_id = None;
                        }
                    }
                    if let Some(ref mut loc) = cloned.location {
                        loc.insert(axis_tag, DesignCoord::new(*value));
                    }
                    next_layers.push(cloned);
                    copied_drawing_count += 1;
                    glyph_changed = true;
                }
            }
        }

        if glyph_changed {
            let mut next_glyph = glyph.clone();
            next_glyph.layers = next_layers;
            changed_glyphs.push(gname.to_string());
            updated_glyphs.push(next_glyph);
        }
    }

    // Commit atomically.
    layer.axes_mut().push(axis);
    *layer.stations_mut() = next_stations;
    *layer.instances_mut() = next_instances;
    for glyph in updated_glyphs {
        layer.put_glyph(glyph, None);
    }

    let added_station_ids = resolved_copies.into_iter().map(|(_, id, _, _)| id).collect();
    Ok(AddAxisResult {
        axis_tag: axis_tag_str,
        axis_name,
        added_station_ids,
        copied_drawing_count,
        updated_drawing_count,
        changed_glyphs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layer::SharedUnifiedFont;
    use babelfont::{Font, Glyph, Layer, LayerType, Master};
    use fontdrasil::coords::DesignLocation;
    use std::sync::Arc;

    fn make_single_axis_font() -> Font {
        let mut font = Font::new();
        font.upm = 1000;
        let mut wght = Axis::new("Weight".to_string(), Tag::new(b"wght"));
        wght.min = Some(UserCoord::new(400.0));
        wght.default = Some(UserCoord::new(400.0));
        wght.max = Some(UserCoord::new(700.0));
        font.axes.push(wght);

        let mut m1 = Master::new("Regular", "m-reg", {
            let mut l = DesignLocation::new();
            l.insert(Tag::new(b"wght"), DesignCoord::new(400.0));
            l
        });
        m1.kerning
            .insert(("A".into(), "V".into()), -40);
        let m2 = Master::new("Bold", "m-bold", {
            let mut l = DesignLocation::new();
            l.insert(Tag::new(b"wght"), DesignCoord::new(700.0));
            l
        });
        font.masters.push(m1);
        font.masters.push(m2);

        let mut g = Glyph::new("A");
        let mut l1 = Layer::new(600.0);
        l1.id = Some("m-reg".to_string());
        l1.master = LayerType::DefaultForMaster("m-reg".to_string());
        l1.background_layer_id = Some("bg-reg".to_string());

        let mut bg = Layer::new(600.0);
        bg.id = Some("bg-reg".to_string());
        bg.master = LayerType::AssociatedWithMaster("m-reg".to_string());
        bg.is_background = true;

        let mut l2 = Layer::new(640.0);
        l2.id = Some("m-bold".to_string());
        l2.master = LayerType::DefaultForMaster("m-bold".to_string());

        g.layers.push(l1);
        g.layers.push(bg);
        g.layers.push(l2);
        font.glyphs.0.push(g);
        font
    }

    #[test]
    fn add_axis_only_stamps_existing_stations() {
        let font = make_single_axis_font();
        let mut layer = FontLayer::from_shared(Arc::new(SharedUnifiedFont::from_font(font)));
        let res = add_axis_in_layer(
            &mut layer,
            &AddAxisRequest {
                tag: Some("wdth".to_string()),
                name: Some("Width".to_string()),
                min: Some(100.0),
                default: Some(100.0),
                max: Some(125.0),
                existing_value: 100.0,
                ..Default::default()
            },
        )
        .expect("add axis only");

        assert_eq!(res.axis_tag, "wdth");
        assert!(res.added_station_ids.is_empty());
        assert_eq!(layer.axes().len(), 2);
        assert_eq!(layer.stations().len(), 2);
        let wdth_tag = Tag::new(b"wdth");
        for st in layer.stations() {
            assert_eq!(st.location.get(wdth_tag), Some(DesignCoord::new(100.0)));
        }
    }

    #[test]
    fn add_axis_with_station_copies_remaps_backgrounds_and_kerning() {
        let font = make_single_axis_font();
        let mut layer = FontLayer::from_shared(Arc::new(SharedUnifiedFont::from_font(font)));
        let res = add_axis_in_layer(
            &mut layer,
            &AddAxisRequest {
                tag: Some("wdth".to_string()),
                name: Some("Width".to_string()),
                min: Some(100.0),
                default: Some(100.0),
                max: Some(125.0),
                existing_value: 100.0,
                copies: vec![AddAxisStationCopy {
                    source_station_id: "m-reg".to_string(),
                    new_station_id: Some("m-reg-wd".to_string()),
                    new_station_name: Some("Regular Expanded".to_string()),
                    value: 125.0,
                }],
                copy_kerning: false,
                copy_free_drawings: true,
                ..Default::default()
            },
        )
        .expect("add axis with copies");

        assert_eq!(res.added_station_ids, vec!["m-reg-wd".to_string()]);
        assert_eq!(res.copied_drawing_count, 2); // default + background
        assert_eq!(layer.stations().len(), 3);
        let copied_st = layer.stations().iter().find(|s| s.id == "m-reg-wd").unwrap();
        assert_eq!(copied_st.name.get_default().map(String::as_str), Some("Regular Expanded"));
        assert!(copied_st.kerning.is_empty());
        assert_eq!(
            copied_st.location.get(Tag::new(b"wdth")),
            Some(DesignCoord::new(125.0))
        );

        let g = layer.get_glyph("A").unwrap();
        let copied_layer = g.layers.iter().find(|l| l.id.as_deref() == Some("m-reg-wd")).unwrap();
        assert_eq!(
            copied_layer.background_layer_id.as_deref(),
            Some("m-reg-wd-bg-reg")
        );
        let copied_bg = g
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-reg-wd-bg-reg"))
            .unwrap();
        assert!(copied_bg.is_background);
    }
}
