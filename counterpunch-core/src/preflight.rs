//! Preflights, outline compatibility, glyph rename/delete, and OpenType code analysis.

use crate::error::{CoreError, CoreResult};
use crate::layer::FontLayer;
use babelfont::{Glyph, Shape};
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
use std::collections::{HashMap, HashSet};

/// Result of `Glyph.calculateOutlineCompatibility()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutlineCompatibility {
    pub compatible: bool,
    pub drawing_count: usize,
    pub reference_drawing_id: Option<String>,
    pub incompatible_drawing_ids: Vec<String>,
}

/// Check whether all foreground drawings of `glyph` have compatible shape/path/node topology.
pub fn calculate_outline_compatibility(glyph: &Glyph) -> OutlineCompatibility {
    // Only compare main interpolating drawings (default station drawings and
    // brace/intermediate drawings with an explicit designspace location),
    // skipping background and non-interpolating free-floating/bracket layers.
    let fg: Vec<_> = glyph
        .layers
        .iter()
        .filter(|d| {
            !d.is_background
                && match &d.master {
                    babelfont::LayerType::DefaultForMaster(_) => true,
                    babelfont::LayerType::AssociatedWithMaster(_) => d
                        .location
                        .as_ref()
                        .is_some_and(|loc| loc.iter().next().is_some()),
                    babelfont::LayerType::FreeFloating => false,
                }
        })
        .collect();
    if fg.len() <= 1 {
        return OutlineCompatibility {
            compatible: true,
            drawing_count: fg.len(),
            reference_drawing_id: fg.first().and_then(|d| d.id.clone()),
            incompatible_drawing_ids: Vec::new(),
        };
    }

    let ref_drawing = fg[0];
    let ref_sig = drawing_topology_signature(ref_drawing);
    let mut incompatible = Vec::new();
    for drawing in &fg[1..] {
        if drawing_topology_signature(drawing) != ref_sig {
            incompatible.push(drawing.id.clone().unwrap_or_default());
        }
    }

    OutlineCompatibility {
        compatible: incompatible.is_empty(),
        drawing_count: fg.len(),
        reference_drawing_id: ref_drawing.id.clone(),
        incompatible_drawing_ids: incompatible,
    }
}

#[derive(PartialEq, Eq)]
struct PathSig {
    closed: bool,
    node_types: Vec<u8>,
    is_subtraction: bool,
}

#[derive(PartialEq, Eq)]
struct DrawingSig {
    components: Vec<SmolStr>,
    paths: Vec<PathSig>,
    anchors: Vec<String>,
}

fn path_has_subtraction_flag(fs: &babelfont::FormatSpecific) -> bool {
    if fs.get("fip001-boolean").and_then(|v| v.as_str()) == Some("subtraction") {
        return true;
    }
    fs.get("com.schriftgestalt.Glyphs.attr")
        .and_then(|v| v.get("fip001-boolean"))
        .and_then(|v| v.as_str())
        == Some("subtraction")
}

fn drawing_topology_signature(drawing: &babelfont::Layer) -> DrawingSig {
    let mut components = Vec::new();
    let mut paths = Vec::new();
    for s in &drawing.shapes {
        match s {
            Shape::Path(p) => {
                paths.push(PathSig {
                    closed: p.closed,
                    node_types: p
                        .nodes
                        .iter()
                        .map(|n| match n.nodetype {
                            // Open-path endpoints can round-trip as either Move or Line
                            // while remaining structurally equivalent for interpolation.
                            babelfont::NodeType::Move | babelfont::NodeType::Line => 1,
                            babelfont::NodeType::OffCurve => 2,
                            babelfont::NodeType::Curve => 3,
                            babelfont::NodeType::QCurve => 4,
                            babelfont::NodeType::Quartic => 5,
                            babelfont::NodeType::Hobby => 6,
                            babelfont::NodeType::Spiro => 7,
                            babelfont::NodeType::RaphNewSpiral => 8,
                        })
                        .collect(),
                    is_subtraction: path_has_subtraction_flag(&p.format_specific),
                });
            }
            Shape::Component(c) => {
                components.push(c.reference.clone());
            }
            Shape::FormatSpecific(_) => {}
        }
    }
    let mut anchors: Vec<String> = drawing.anchors.iter().map(|a| a.name.clone()).collect();
    anchors.sort();
    DrawingSig {
        components,
        paths,
        anchors,
    }
}

/// Result of `Font.analyzeOpenTypeCode()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeatureTableAnalysis {
    pub has_gsub: bool,
    pub has_gpos: bool,
}

/// Lightweight lexical check for GSUB (`sub`/`rsub`) and GPOS (`pos`/`enum pos`) statements.
pub fn analyze_opentype_code(code: &str) -> FeatureTableAnalysis {
    let mut has_gsub = false;
    let mut has_gpos = false;
    for raw_line in code.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        for &tok in &tokens {
            if tok == "sub" || tok == "substitute" || tok == "rsub" || tok == "reversesub" {
                has_gsub = true;
            } else if tok == "pos" || tok == "position" {
                has_gpos = true;
            }
        }
    }
    FeatureTableAnalysis { has_gsub, has_gpos }
}

/// Summary of references affected by deleting a set of glyphs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlyphDeletePreflight {
    pub target_glyphs: Vec<String>,
    pub affected_component_glyphs: Vec<String>,
    pub affected_kerning_pairs: usize,
}

/// Inspect what deleting `names` would affect across components and kerning.
pub fn preflight_delete_glyphs(layer: &FontLayer, names: &[String]) -> GlyphDeletePreflight {
    let delete_set: HashSet<&str> = names.iter().map(String::as_str).collect();
    let mut affected_component_glyphs = Vec::new();
    for gname in layer.glyph_order() {
        if delete_set.contains(gname.as_str()) {
            continue;
        }
        if let Some(glyph) = layer.get_glyph(&gname) {
            let uses_deleted = glyph.layers.iter().any(|d| {
                d.shapes.iter().any(|s| match s {
                    Shape::Component(c) => delete_set.contains(c.reference.as_str()),
                    _ => false,
                })
            });
            if uses_deleted {
                affected_component_glyphs.push(gname.to_string());
            }
        }
    }

    let mut affected_kerning_pairs = 0usize;
    for station in layer.stations() {
        for (left, right) in station.kerning.keys() {
            if delete_set.contains(left.as_str()) || delete_set.contains(right.as_str()) {
                affected_kerning_pairs += 1;
            }
        }
        for (left, right) in station.kerning_rtl.keys() {
            if delete_set.contains(left.as_str()) || delete_set.contains(right.as_str()) {
                affected_kerning_pairs += 1;
            }
        }
    }

    GlyphDeletePreflight {
        target_glyphs: names.to_vec(),
        affected_component_glyphs,
        affected_kerning_pairs,
    }
}

/// Rename glyphs across the font layer, updating `glyph_order`, component references,
/// kerning pairs, and kerning groups.
pub fn rename_glyphs_in_layer(
    layer: &mut FontLayer,
    renames: &[(String, String)],
) -> CoreResult<Vec<(SmolStr, SmolStr)>> {
    let mut map: HashMap<SmolStr, SmolStr> = HashMap::new();
    for (old, new) in renames {
        if old == new {
            continue;
        }
        if layer.get_glyph(old).is_none() {
            return Err(CoreError::GlyphNotFound(old.clone()));
        }
        if new.is_empty() {
            return Err(CoreError::InvalidArgument(
                "Target glyph name cannot be empty".to_string(),
            ));
        }
        map.insert(SmolStr::new(old), SmolStr::new(new));
    }
    if map.is_empty() {
        return Ok(Vec::new());
    }

    // Check target collisions against glyphs not being renamed away, and reject duplicate targets
    let mut seen_targets: HashSet<&SmolStr> = HashSet::with_capacity(map.len());
    for new_name in map.values() {
        if !seen_targets.insert(new_name) {
            return Err(CoreError::InvalidArgument(format!(
                "Duplicate rename target glyph '{new_name}'"
            )));
        }
        if layer.get_glyph(new_name).is_some() && !map.contains_key(new_name) {
            return Err(CoreError::InvalidArgument(format!(
                "Cannot rename to existing glyph '{new_name}'"
            )));
        }
    }

    // Extract renamed glyphs
    let mut moved: Vec<(SmolStr, SmolStr, Glyph)> = Vec::new();
    for (old_name, new_name) in &map {
        let mut glyph = layer.get_glyph(old_name).unwrap().clone();
        glyph.name = new_name.clone();
        moved.push((old_name.clone(), new_name.clone(), glyph));
    }

    // Apply removals and insertions in delta
    for (old_name, _, _) in &moved {
        layer.delta.glyphs.insert(old_name.clone(), None);
    }
    for (_, new_name, glyph) in &moved {
        layer
            .delta
            .glyphs
            .insert(new_name.clone(), Some(std::sync::Arc::new(glyph.clone())));
    }

    // Update glyph_order in place
    let order = layer.glyph_order_mut();
    for item in order.iter_mut() {
        if let Some(next) = map.get(item) {
            *item = next.clone();
        }
    }

    // Rewrite component references across all glyphs
    let all_names = layer.glyph_order();
    for gname in all_names {
        let needs_rewrite = layer.get_glyph(&gname).is_some_and(|g| {
            g.layers.iter().any(|d| {
                d.shapes.iter().any(|s| match s {
                    Shape::Component(c) => map.contains_key(&c.reference),
                    _ => false,
                })
            })
        });
        if needs_rewrite {
            if let Some(g) = layer.get_glyph_mut(&gname) {
                for d in &mut g.layers {
                    for s in &mut d.shapes {
                        if let Shape::Component(c) = s {
                            if let Some(next) = map.get(&c.reference) {
                                c.reference = next.clone();
                            }
                        }
                    }
                }
            }
        }
    }

    // Rewrite kerning groups
    for members in layer.first_kern_groups_mut().values_mut() {
        for m in members.iter_mut() {
            if let Some(next) = map.get(m) {
                *m = next.clone();
            }
        }
    }
    for members in layer.second_kern_groups_mut().values_mut() {
        for m in members.iter_mut() {
            if let Some(next) = map.get(m) {
                *m = next.clone();
            }
        }
    }

    // Rewrite station kerning pairs
    for station in layer.stations_mut() {
        let mut new_kern = indexmap::IndexMap::with_capacity(station.kerning.len());
        for ((l, r), v) in &station.kerning {
            let nl = map.get(l).cloned().unwrap_or_else(|| l.clone());
            let nr = map.get(r).cloned().unwrap_or_else(|| r.clone());
            new_kern.insert((nl, nr), *v);
        }
        station.kerning = new_kern;

        let mut new_rtl = indexmap::IndexMap::with_capacity(station.kerning_rtl.len());
        for ((l, r), v) in &station.kerning_rtl {
            let nl = map.get(l).cloned().unwrap_or_else(|| l.clone());
            let nr = map.get(r).cloned().unwrap_or_else(|| r.clone());
            new_rtl.insert((nl, nr), *v);
        }
        station.kerning_rtl = new_rtl;
    }

    Ok(moved.into_iter().map(|(o, n, _)| (o, n)).collect())
}

// ── Feature-Code Delete-Glyph Helpers (shared by delete-glyphs-preflight.ts) ─

const DELETED_GLYPH_COMMENT_MARKER: &str = "[deleted glyph]";

fn is_fea_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

fn strip_fea_comments_and_strings(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            break;
        }
        if b == b'"' || b == b'\'' {
            let quote = b;
            i += 1;
            while i < bytes.len() && bytes[i] != quote {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // Safe to copy UTF-8 char
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn contains_word_feature_names(s: &str) -> bool {
    let needle = "featureNames";
    let bytes = s.as_bytes();
    let mut start = 0;
    while let Some(pos) = s[start..].find(needle) {
        let abs = start + pos;
        let end = abs + needle.len();
        let before_ok = abs == 0 || !(bytes[abs - 1].is_ascii_alphanumeric() || bytes[abs - 1] == b'_');
        let after_ok = end == bytes.len() || !(bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_');
        if before_ok && after_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

#[derive(Default)]
struct FeatureNamesScanState {
    depth: usize,
    pending: bool,
}

impl FeatureNamesScanState {
    fn consume_line(&mut self, line: &str) -> bool {
        let stripped = strip_fea_comments_and_strings(line);
        let was_inside = self.depth > 0 || self.pending;
        if !was_inside && contains_word_feature_names(&stripped) {
            self.pending = true;
        }
        let inside = self.depth > 0 || self.pending;
        if !inside {
            return false;
        }
        for ch in stripped.chars() {
            if ch == '{' {
                self.depth += 1;
                self.pending = false;
            } else if ch == '}' {
                self.depth = self.depth.saturating_sub(1);
            }
        }
        was_inside || inside
    }
}

/// Iterate non-comment, non-@class glyph-name tokens in a FEA snippet.
fn visit_fea_glyph_tokens<'a>(code: &'a str, mut f: impl FnMut(&'a str)) {
    let bytes = code.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'@' && i + 1 < bytes.len() && is_fea_ident_char(bytes[i + 1]) {
            i += 1;
            while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                i += 1;
            }
            continue;
        }
        if is_fea_ident_char(b) {
            let start = i;
            while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                i += 1;
            }
            f(&code[start..i]);
            continue;
        }
        i += 1;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlyphDeleteFeatureLine {
    #[serde(rename = "lineNumber")]
    pub line_number: usize,
    pub text: String,
}

pub fn feature_code_references_deleted_glyph(code: &str, deleted: &HashSet<&str>) -> bool {
    if deleted.is_empty() {
        return false;
    }
    let mut found = false;
    visit_fea_glyph_tokens(code, |tok| {
        if deleted.contains(tok) {
            found = true;
        }
    });
    found
}

pub fn count_deleted_glyph_tokens_in_feature_code(code: &str, deleted: &HashSet<&str>) -> usize {
    if deleted.is_empty() {
        return 0;
    }
    let mut state = FeatureNamesScanState::default();
    let mut count = 0usize;
    for line in code.split('\n') {
        if state.consume_line(line) {
            continue;
        }
        visit_fea_glyph_tokens(line, |tok| {
            if deleted.contains(tok) {
                count += 1;
            }
        });
    }
    count
}

pub fn collect_feature_lines_referencing_deleted_glyphs(
    code: &str,
    deleted: &HashSet<&str>,
) -> Vec<GlyphDeleteFeatureLine> {
    let mut out = Vec::new();
    if deleted.is_empty() {
        return out;
    }
    let mut state = FeatureNamesScanState::default();
    for (idx, line) in code.split('\n').enumerate() {
        if state.consume_line(line) {
            continue;
        }
        let body = line.trim();
        if body.is_empty() || body.starts_with('#') {
            continue;
        }
        if feature_code_references_deleted_glyph(line, deleted) {
            out.push(GlyphDeleteFeatureLine {
                line_number: idx + 1,
                text: line.to_string(),
            });
        }
    }
    out
}

pub fn strip_deleted_glyph_tokens_from_class_code(code: &str, deleted: &HashSet<&str>) -> String {
    let bytes = code.as_bytes();
    let mut stripped = String::with_capacity(code.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            let start = i;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            stripped.push_str(&code[start..i]);
            continue;
        }
        if b == b'@' && i + 1 < bytes.len() && is_fea_ident_char(bytes[i + 1]) {
            let start = i;
            i += 1;
            while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                i += 1;
            }
            stripped.push_str(&code[start..i]);
            continue;
        }
        if is_fea_ident_char(b) {
            let start = i;
            while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                i += 1;
            }
            let tok = &code[start..i];
            if !deleted.contains(tok) {
                stripped.push_str(tok);
            }
            continue;
        }
        let ch = code[i..].chars().next().unwrap();
        stripped.push(ch);
        i += ch.len_utf8();
    }
    stripped
        .split('\n')
        .map(|line| {
            let mut collapsed = String::with_capacity(line.len());
            let mut prev_ws = false;
            for ch in line.trim_matches(|c| c == ' ' || c == '\t').chars() {
                if ch == ' ' || ch == '\t' {
                    if !prev_ws {
                        collapsed.push(' ');
                        prev_ws = true;
                    }
                } else {
                    collapsed.push(ch);
                    prev_ws = false;
                }
            }
            collapsed
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn comment_out_feature_lines_referencing_deleted_glyphs(
    code: &str,
    deleted: &HashSet<&str>,
) -> String {
    if code.is_empty() || deleted.is_empty() {
        return code.to_string();
    }
    let mut state = FeatureNamesScanState::default();
    let mut out = Vec::new();
    for line in code.split('\n') {
        if state.consume_line(line) {
            out.push(line.to_string());
            continue;
        }
        let body_start = line
            .find(|c: char| !c.is_whitespace())
            .unwrap_or(line.len());
        let leading = &line[..body_start];
        let body = &line[body_start..];
        if body.is_empty()
            || body.starts_with('#')
            || !feature_code_references_deleted_glyph(body, deleted)
            || body.contains(DELETED_GLYPH_COMMENT_MARKER)
        {
            out.push(line.to_string());
        } else {
            out.push(format!("{leading}# {DELETED_GLYPH_COMMENT_MARKER} {body}"));
        }
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use babelfont::Font;
    use std::sync::Arc;

    #[test]
    fn cw23_rename_glyphs_rejects_duplicate_targets() {
        let mut font = Font::new();
        font.glyphs.push(Glyph::new("A"));
        font.glyphs.push(Glyph::new("B"));
        let mut layer = FontLayer::from_base(Arc::new(font));

        let err = rename_glyphs_in_layer(
            &mut layer,
            &[
                ("A".to_string(), "C".to_string()),
                ("B".to_string(), "C".to_string()),
            ],
        )
        .unwrap_err();
        assert!(
            matches!(err, CoreError::InvalidArgument(_)),
            "expected InvalidArgument for duplicate rename targets, got: {err:?}"
        );
    }
}
