//! Designspace / userspace axis range extension helpers shared between
//! the browser UI (`locations.ts`) and standalone `counterpunch-py`.

use serde_json::{Map as JsonMap, Value as JsonValue};

fn extrapolate_userspace_for_designspace(map: &[(f64, f64)], design_value: f64) -> f64 {
    let mut sorted = map.to_vec();
    sorted.sort_by(|a, b| a.1.total_cmp(&b.1));
    if sorted.is_empty() {
        return design_value;
    }
    if sorted.len() == 1 {
        let (u, d) = sorted[0];
        return u + (design_value - d);
    }
    let min_design = sorted[0].1;
    let max_design = sorted[sorted.len() - 1].1;
    if design_value >= max_design {
        let (u0, d0) = sorted[sorted.len() - 2];
        let (u1, d1) = sorted[sorted.len() - 1];
        if d1 == d0 {
            return u1 + (design_value - d1);
        }
        return u0 + ((design_value - d0) * (u1 - u0)) / (d1 - d0);
    }
    if design_value <= min_design {
        let (u0, d0) = sorted[0];
        let (u1, d1) = sorted[1];
        if d1 == d0 {
            return u0 + (design_value - d0);
        }
        return u0 + ((design_value - d0) * (u1 - u0)) / (d1 - d0);
    }
    for pair in sorted.windows(2) {
        let (u0, d0) = pair[0];
        let (u1, d1) = pair[1];
        let min_seg = d0.min(d1);
        let max_seg = d0.max(d1);
        if design_value < min_seg || design_value > max_seg || d0 == d1 {
            continue;
        }
        return u0 + ((design_value - d0) * (u1 - u0)) / (d1 - d0);
    }
    sorted[sorted.len() - 1].0
}

fn piecewise_linear_designspace_to_userspace(map: &[(f64, f64)], design_value: f64) -> f64 {
    if map.is_empty() {
        return design_value;
    }
    let mut sorted = map.to_vec();
    sorted.sort_by(|a, b| a.1.total_cmp(&b.1));
    if design_value <= sorted[0].1 {
        return sorted[0].0;
    }
    if design_value >= sorted[sorted.len() - 1].1 {
        return sorted[sorted.len() - 1].0;
    }
    for pair in sorted.windows(2) {
        let (u0, d0) = pair[0];
        let (u1, d1) = pair[1];
        if design_value >= d0 && design_value <= d1 {
            if d1 == d0 {
                return u0;
            }
            return u0 + ((design_value - d0) * (u1 - u0)) / (d1 - d0);
        }
    }
    sorted[sorted.len() - 1].0
}

/// Extend axis userspace min/max (and map endpoints when present) so a station
/// designspace location is inside the declared axis range.
/// Returns `{ "axes": [...], "changed": bool }`.
pub fn extend_axes_for_designspace_location(
    axes: &[JsonValue],
    design_location: Option<&JsonMap<String, JsonValue>>,
) -> JsonValue {
    let Some(design_location) = design_location else {
        return serde_json::json!({ "axes": axes, "changed": false });
    };
    if axes.is_empty() || design_location.is_empty() {
        return serde_json::json!({ "axes": axes, "changed": false });
    }

    let mut changed = false;
    let mut next_axes = Vec::with_capacity(axes.len());

    for axis in axes {
        let Some(mut obj) = axis.as_object().cloned() else {
            next_axes.push(axis.clone());
            continue;
        };
        let Some(tag) = obj.get("tag").and_then(JsonValue::as_str).filter(|s| !s.is_empty()) else {
            next_axes.push(JsonValue::Object(obj));
            continue;
        };
        let Some(design_value) = design_location
            .get(tag)
            .and_then(JsonValue::as_f64)
            .filter(|v| v.is_finite())
        else {
            next_axes.push(JsonValue::Object(obj));
            continue;
        };

        let map: Vec<(f64, f64)> = obj
            .get("map")
            .and_then(JsonValue::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|pair| {
                        let p = pair.as_array()?;
                        let u = p.first()?.as_f64()?;
                        let d = p.get(1)?.as_f64()?;
                        if u.is_finite() && d.is_finite() {
                            Some((u, d))
                        } else {
                            None
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();

        let current_min = obj.get("min").and_then(JsonValue::as_f64).filter(|v| v.is_finite());
        let current_max = obj.get("max").and_then(JsonValue::as_f64).filter(|v| v.is_finite());

        if map.is_empty() {
            let mut next_min = current_min.unwrap_or(design_value);
            let mut next_max = current_max.unwrap_or(design_value);
            if design_value < next_min {
                next_min = design_value;
                changed = true;
            }
            if design_value > next_max {
                next_max = design_value;
                changed = true;
            }
            obj.insert("min".into(), serde_json::json!(next_min));
            obj.insert("max".into(), serde_json::json!(next_max));
            next_axes.push(JsonValue::Object(obj));
            continue;
        }

        let min_design = map.iter().map(|(_, d)| *d).fold(f64::INFINITY, f64::min);
        let max_design = map.iter().map(|(_, d)| *d).fold(f64::NEG_INFINITY, f64::max);
        let mut next_min = current_min.or(current_max).unwrap_or(f64::NAN);
        let mut next_max = current_max.or(current_min).unwrap_or(f64::NAN);
        let mut next_map = map.clone();

        if design_value < min_design || design_value > max_design {
            let userspace = extrapolate_userspace_for_designspace(&map, design_value);
            next_map.retain(|(u, d)| *u != userspace && *d != design_value);
            next_map.push((userspace, design_value));
            next_map.sort_by(|a, b| a.0.total_cmp(&b.0));
            if design_value > max_design {
                next_max = next_max.max(userspace);
            } else {
                next_min = next_min.min(userspace);
            }
            changed = true;
        } else {
            let userspace_at = piecewise_linear_designspace_to_userspace(&map, design_value);
            if userspace_at.is_finite() {
                if userspace_at < next_min {
                    next_min = userspace_at;
                    changed = true;
                }
                if userspace_at > next_max {
                    next_max = userspace_at;
                    changed = true;
                }
            }
        }

        obj.insert("min".into(), serde_json::json!(next_min));
        obj.insert("max".into(), serde_json::json!(next_max));
        obj.insert(
            "map".into(),
            JsonValue::Array(
                next_map
                    .into_iter()
                    .map(|(u, d)| serde_json::json!([u, d]))
                    .collect(),
            ),
        );
        next_axes.push(JsonValue::Object(obj));
    }

    serde_json::json!({ "axes": next_axes, "changed": changed })
}
