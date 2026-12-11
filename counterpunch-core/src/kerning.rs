//! Kerning lookup, group resolution, and pair-key helpers.

use crate::layer::FontLayer;
use smol_str::SmolStr;

/// Parse a `"left:right"` pair key into `(left, right)`.
pub fn parse_pair_key(key: &str) -> Option<(SmolStr, SmolStr)> {
    let sep = key.find(':')?;
    if sep == 0 || sep + 1 >= key.len() {
        return None;
    }
    Some((SmolStr::new(&key[..sep]), SmolStr::new(&key[sep + 1..])))
}

/// Format `(left, right)` as `"left:right"`.
pub fn format_pair_key(left: &str, right: &str) -> String {
    format!("{left}:{right}")
}

/// Find the `@group` key in `first_kern_groups` containing `glyph_name`, if any.
pub fn first_kern_group_key(layer: &FontLayer, glyph_name: &str) -> Option<SmolStr> {
    for (group_name, members) in layer.first_kern_groups() {
        if members.iter().any(|m| m.as_str() == glyph_name) {
            return Some(SmolStr::new(format!("@{group_name}")));
        }
    }
    None
}

/// Find the `@group` key in `second_kern_groups` containing `glyph_name`, if any.
pub fn second_kern_group_key(layer: &FontLayer, glyph_name: &str) -> Option<SmolStr> {
    for (group_name, members) in layer.second_kern_groups() {
        if members.iter().any(|m| m.as_str() == glyph_name) {
            return Some(SmolStr::new(format!("@{group_name}")));
        }
    }
    None
}

/// Resolve the effective LTR kerning value between two glyph names at `station_id`.
///
/// Precedence (highest to lowest):
/// 1. `(first, second)`
/// 2. `(first, @second_group)`
/// 3. `(@first_group, second)`
/// 4. `(@first_group, @second_group)`
pub fn resolve_ltr_kerning(
    layer: &FontLayer,
    station_id: &str,
    first_glyph: &str,
    second_glyph: &str,
) -> f64 {
    let Some(station) = layer.stations().iter().find(|s| s.id == station_id) else {
        return 0.0;
    };

    let f_key = SmolStr::new(first_glyph);
    let s_key = SmolStr::new(second_glyph);
    if let Some(&val) = station.kerning.get(&(f_key.clone(), s_key.clone())) {
        return val as f64;
    }

    let second_group = second_kern_group_key(layer, second_glyph);
    if let Some(sg) = &second_group {
        if let Some(&val) = station.kerning.get(&(f_key.clone(), sg.clone())) {
            return val as f64;
        }
    }

    let first_group = first_kern_group_key(layer, first_glyph);
    if let Some(fg) = &first_group {
        if let Some(&val) = station.kerning.get(&(fg.clone(), s_key)) {
            return val as f64;
        }
    }

    if let (Some(fg), Some(sg)) = (first_group, second_group) {
        if let Some(&val) = station.kerning.get(&(fg, sg)) {
            return val as f64;
        }
    }

    0.0
}

/// Return all glyph names represented by a kerning operand (`"A"` or `"@kern1_A"`).
pub fn expand_kerning_operand(layer: &FontLayer, side: KerningSide, operand: &str) -> Vec<SmolStr> {
    if let Some(group_name) = operand.strip_prefix('@') {
        let groups = match side {
            KerningSide::First => layer.first_kern_groups(),
            KerningSide::Second => layer.second_kern_groups(),
        };
        groups.get(group_name).cloned().unwrap_or_default()
    } else if operand.is_empty() {
        Vec::new()
    } else {
        vec![SmolStr::new(operand)]
    }
}

/// Which side of a kerning pair a group belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KerningSide {
    First,
    Second,
}
