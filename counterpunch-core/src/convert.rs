//! Pure-Rust implementation of **Convert to Counterpunch**:
//! 1. Counterpunch glyph naming (Unicode Glyph Data, skill suggestions,
//!    feature-aware suffix normalization, follower suffixes & ligatures,
//!    and collision resolution) + simultaneous glyph renaming.
//! 2. Manual-to-automatic component alignment conversion.
//! 3. Automatic kerning-group assignment & kerning-pair migration.
//! 4. Automatic OpenType feature & class takeover with dangling-reference
//!    retention.

use std::collections::{HashMap, HashSet};

use babelfont::{Features, FormatSpecific};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;

use crate::error::CoreResult;
use crate::kerning_groups::{
    apply_automatic_kerning_groups, font_manages_kerning_groups, KerningGroupAutoMode,
    SkillKerningGroupHint,
};
use crate::layer::FontLayer;
use crate::preflight::rename_glyphs_in_layer;
use crate::recomposition::convert_matching_manual_components_to_automatic;

/// Font-level `format_specific` key controlling Counterpunch-managed automatic features.
pub const AUTOMATIC_FEATURES_KEY: &str = "com.counterpunch.automatic-features";
/// Feature/class/prefix `format_specific` key holding the generator stamp.
pub const GENERATOR_KEY: &str = "com.counterpunch.generator";
const CCMP_GENERATOR: &str = "space.counterpunch.ccmp";
const CCMP_BLOCK: &str = "decomposition";
const ARABIC_GENERATOR: &str = "space.counterpunch.arabic";

const DIGITS: [&str; 10] = [
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
];

const KNOWN_LOCL_TAGS: [&str; 23] = [
    "BGR", "SRB", "MKD", "RUS", "UKR", "PLK", "NSM", "NAV", "LVI", "MAH", "ROM", "MOL", "CAT",
    "NLD", "TRK", "AZE", "CRT", "TAT", "EWE", "URD", "FAR", "SND", "KSH",
];

fn default_true() -> bool {
    true
}

fn default_kerning_mode() -> KerningGroupAutoMode {
    KerningGroupAutoMode::FillMissing
}

/// Options controlling which stages of Convert to Counterpunch execute.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertToCounterpunchOptions {
    #[serde(default = "default_true")]
    pub rename_glyphs: bool,
    #[serde(default = "default_true")]
    pub automatic_components: bool,
    #[serde(default = "default_true")]
    pub automatic_kerning_groups: bool,
    #[serde(default = "default_kerning_mode")]
    pub kerning_groups_mode: KerningGroupAutoMode,
    #[serde(default = "default_true")]
    pub automatic_features: bool,
}

impl Default for ConvertToCounterpunchOptions {
    fn default() -> Self {
        Self {
            rename_glyphs: true,
            automatic_components: true,
            automatic_kerning_groups: true,
            kerning_groups_mode: KerningGroupAutoMode::FillMissing,
            automatic_features: true,
        }
    }
}

/// One generated OpenType feature or prefix block produced by a feature generator.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedFeatureBlock {
    pub block: String,
    pub tag: String,
    pub code: String,
    #[serde(default)]
    pub placement: Option<String>,
}

/// One generated OpenType glyph class produced by a feature generator.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedFeatureClass {
    pub name: String,
    pub code: String,
    pub block: String,
}

/// Output of one feature generator to apply during feature takeover.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedFeatureBatch {
    pub generator_id: String,
    pub version: String,
    pub capability: String,
    #[serde(default)]
    pub blocks: Vec<GeneratedFeatureBlock>,
    #[serde(default)]
    pub classes: Vec<GeneratedFeatureClass>,
}

/// External lookup tables / skill suggestions passed into Convert to Counterpunch.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertToCounterpunchInputs {
    /// Unicode codepoint -> canonical Counterpunch glyph name.
    #[serde(default)]
    pub codepoint_names: HashMap<u32, String>,
    /// Optional skill-suggested legacy renames (`old -> new`).
    #[serde(default)]
    pub extra_renames: HashMap<String, String>,
    /// Optional skill-suggested kerning group hints (`glyphName -> { left?, right? }`).
    #[serde(default)]
    pub kerning_skill_hints: HashMap<SmolStr, SkillKerningGroupHint>,
    /// Optional pre-generated feature batches from installed feature generators.
    #[serde(default)]
    pub generated_features: Vec<GeneratedFeatureBatch>,
}

/// A candidate glyph rename skipped due to collision or invalid target.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedGlyphRename {
    pub name: String,
    pub target: String,
    pub reason: String,
}

/// Result of planning Counterpunch glyph renames.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlyphRenamePlan {
    pub renames: Vec<(String, String)>,
    pub skipped: Vec<SkippedGlyphRename>,
}

/// Summary of applying automatic feature takeover in Rust.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeatureTakeoverResult {
    pub removed_count: usize,
    pub kept_count: usize,
    pub generated_count: usize,
    pub retained_keys: Vec<String>,
}

/// Structured summary returned by `convert_to_counterpunch`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertToCounterpunchResult {
    pub renamed: Vec<(String, String)>,
    pub skipped_renames: Vec<SkippedGlyphRename>,
    pub converted_glyph_names: Vec<String>,
    pub composite_glyph_count: usize,
    pub kerning_group_change_count: usize,
    pub migrated_kerning_pair_count: usize,
    pub preserved_kerning_exception_count: usize,
    pub excluded_tabular_kerning_count: usize,
    pub enabled_managed_kerning_groups: bool,
    pub removed_feature_count: usize,
    pub kept_feature_count: usize,
    pub generated_feature_count: usize,
}

// ---------------------------------------------------------------------------
// 1. Glyph rename planning (Unicode, followers, ligatures, feature-aware suffixes)
// ---------------------------------------------------------------------------

fn split_suffix(name: &str) -> (&str, &str) {
    match name.find('.') {
        Some(dot) => (&name[..dot], &name[dot..]),
        None => (name, ""),
    }
}

/// `shadda_kasraTanween-ar` -> `("shadda_kasraTanween", "-ar")`.
fn split_script(root: &str) -> (&str, &str) {
    if let Some(dash) = root.rfind('-') {
        let suffix = &root[dash + 1..];
        if (2..=4).contains(&suffix.len()) && suffix.bytes().all(|b| b.is_ascii_lowercase()) {
            return (&root[..dash], &root[dash..]);
        }
    }
    (root, "")
}

fn parse_uni_token(token: &str) -> Option<u32> {
    let hex = token.strip_prefix("uni")?;
    if !(4..=6).contains(&hex.len()) || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(hex, 16).ok()
}

fn token_name(
    token: &str,
    renames: &HashMap<String, String>,
    codepoint_names: &HashMap<u32, String>,
) -> Option<String> {
    if let Some(renamed) = renames.get(token) {
        return Some(split_script(renamed).0.to_string());
    }
    if let Some(cp) = parse_uni_token(token) {
        if let Some(target) = codepoint_names.get(&cp) {
            return Some(split_script(target).0.to_string());
        }
    }
    None
}

fn resolve_rename_collisions(
    glyph_order: &[SmolStr],
    candidates: &HashMap<String, String>,
) -> GlyphRenamePlan {
    let existing: HashSet<&str> = glyph_order.iter().map(|s| s.as_str()).collect();
    let mut renames: IndexMap<String, String> = IndexMap::new();
    for gname in glyph_order {
        if let Some(target) = candidates.get(gname.as_str()) {
            if target != gname.as_str() {
                renames.insert(gname.to_string(), target.clone());
            }
        }
    }
    let mut skipped: Vec<SkippedGlyphRename> = Vec::new();

    while !renames.is_empty() {
        let mut errors: Vec<(String, String)> = Vec::new();
        let mut target_owners: HashMap<&str, Vec<&str>> = HashMap::new();
        for (from, to) in &renames {
            if to.is_empty() || to.chars().any(|c| c.is_whitespace()) {
                errors.push((from.clone(), "Invalid target glyph name".to_string()));
                continue;
            }
            target_owners
                .entry(to.as_str())
                .or_default()
                .push(from.as_str());
        }
        for (from, to) in &renames {
            if errors.iter().any(|(f, _)| f == from) {
                continue;
            }
            if target_owners
                .get(to.as_str())
                .is_some_and(|owners| owners.len() > 1)
            {
                errors.push((
                    from.clone(),
                    format!("Duplicate target glyph name “{to}”"),
                ));
            } else if existing.contains(to.as_str()) && !renames.contains_key(to.as_str()) {
                errors.push((
                    from.clone(),
                    format!("Glyph “{to}” already exists"),
                ));
            }
        }
        if errors.is_empty() {
            break;
        }
        for (from, reason) in errors {
            if let Some(target) = renames.shift_remove(&from) {
                skipped.push(SkippedGlyphRename {
                    name: from,
                    target,
                    reason,
                });
            }
        }
    }

    GlyphRenamePlan {
        renames: renames.into_iter().collect(),
        skipped,
    }
}

fn plan_renames_pass(
    layer: &FontLayer,
    glyph_order: &[SmolStr],
    codepoint_names: &HashMap<u32, String>,
    extra: &HashMap<String, String>,
) -> GlyphRenamePlan {
    let mut candidates: HashMap<String, String> = HashMap::new();
    for gname in glyph_order {
        if let Some(glyph) = layer.get_glyph(gname) {
            if glyph.codepoints.len() == 1 {
                if let Some(target) = codepoint_names.get(&glyph.codepoints[0]) {
                    if target != gname.as_str() {
                        candidates.insert(gname.to_string(), target.clone());
                    }
                }
            }
        }
    }
    for (from, to) in extra {
        if from != to && !candidates.contains_key(from) {
            candidates.insert(from.clone(), to.clone());
        }
    }

    // Followers: suffixed variants and ligatures derive from renamed parts.
    for gname in glyph_order {
        if candidates.contains_key(gname.as_str()) {
            continue;
        }
        let (root, suffix) = split_suffix(gname);
        if !suffix.is_empty() {
            if let Some(root_target) = candidates.get(root) {
                candidates.insert(gname.to_string(), format!("{root_target}{suffix}"));
                continue;
            }
        }
        let (body, script) = split_script(root);
        let tokens: Vec<&str> = body.split('_').collect();
        if tokens.len() < 2 {
            continue;
        }
        let mut changed = false;
        let mut next: Vec<String> = Vec::with_capacity(tokens.len());
        for token in tokens {
            if let Some(mapped) = token_name(token, &candidates, codepoint_names) {
                if mapped != token {
                    changed = true;
                    next.push(mapped);
                    continue;
                }
            }
            next.push(token.to_string());
        }
        if changed {
            candidates.insert(
                gname.to_string(),
                format!("{}{script}{suffix}", next.join("_")),
            );
        }
    }

    resolve_rename_collisions(glyph_order, &candidates)
}

// --- Feature-aware suffix rename planning (ported from feature-code-reader.ts) ---

fn strip_fea_comments(code: &str) -> String {
    let mut out = String::with_capacity(code.len());
    for line in code.split('\n') {
        if let Some(idx) = line.find('#') {
            out.push_str(&line[..idx]);
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

fn is_fea_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')
}

fn collect_fea_classes(features: &Features) -> HashMap<String, Vec<String>> {
    let mut raw: HashMap<String, Vec<String>> = HashMap::new();
    let add_raw = |raw: &mut HashMap<String, Vec<String>>, name: &str, body: &str| {
        let key = if name.starts_with('@') {
            name.to_string()
        } else {
            format!("@{name}")
        };
        let clean = strip_fea_comments(body);
        let tokens: Vec<String> = clean
            .replace(['[', ']', ';'], " ")
            .split_whitespace()
            .map(str::to_string)
            .collect();
        if !tokens.is_empty() {
            raw.insert(key, tokens);
        }
    };

    for (name, entry) in &features.classes {
        if !entry.code.is_empty() {
            add_raw(&mut raw, name, &entry.code);
        }
    }

    let scan_inline = |raw: &mut HashMap<String, Vec<String>>, code: &str| {
        if code.is_empty() {
            return;
        }
        let clean = strip_fea_comments(code);
        let bytes = clean.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'@' {
                let start = i;
                i += 1;
                while i < bytes.len() && is_fea_ident_char(bytes[i]) {
                    i += 1;
                }
                let name = &clean[start..i];
                let mut j = i;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'=' {
                    j += 1;
                    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j < bytes.len() && bytes[j] == b'[' {
                        if let Some(close_rel) = clean[j + 1..].find(']') {
                            let body = &clean[j + 1..j + 1 + close_rel];
                            add_raw(raw, name, body);
                            i = j + 1 + close_rel + 1;
                            continue;
                        }
                    }
                }
            }
            i += 1;
        }
    };

    for entry in features.prefixes.values() {
        scan_inline(&mut raw, &entry.code);
    }
    for (_, entry) in &features.features {
        scan_inline(&mut raw, &entry.code);
    }

    fn resolve(
        key: &str,
        depth: usize,
        raw: &HashMap<String, Vec<String>>,
        seen: &mut HashSet<String>,
        expanded: &mut HashMap<String, Vec<String>>,
    ) -> Vec<String> {
        if let Some(existing) = expanded.get(key) {
            return existing.clone();
        }
        if depth > 4 || seen.contains(key) {
            return Vec::new();
        }
        let Some(tokens) = raw.get(key) else {
            return Vec::new();
        };
        seen.insert(key.to_string());
        let mut out = Vec::new();
        for tok in tokens {
            if tok.starts_with('@') {
                out.extend(resolve(tok, depth + 1, raw, seen, expanded));
            } else {
                out.push(tok.clone());
            }
        }
        seen.remove(key);
        expanded.insert(key.to_string(), out.clone());
        out
    }

    let mut expanded = HashMap::new();
    let keys: Vec<String> = raw.keys().cloned().collect();
    let mut seen = HashSet::new();
    for key in keys {
        resolve(&key, 0, &raw, &mut seen, &mut expanded);
    }
    expanded
}

fn collect_fea_lookups(features: &Features) -> HashMap<String, String> {
    let mut lookups = HashMap::new();
    let scan = |lookups: &mut HashMap<String, String>, code: &str| {
        if code.is_empty() {
            return;
        }
        let clean = strip_fea_comments(code);
        let mut pos = 0;
        while let Some(rel) = clean[pos..].find("lookup") {
            let start = pos + rel;
            let before_ok = start == 0
                || !clean.as_bytes()[start - 1].is_ascii_alphanumeric()
                    && clean.as_bytes()[start - 1] != b'_';
            let after = start + 6;
            if before_ok
                && after < clean.len()
                && clean.as_bytes()[after].is_ascii_whitespace()
            {
                let rest = clean[after..].trim_start();
                let name_end = rest
                    .bytes()
                    .take_while(|&b| is_fea_ident_char(b))
                    .count();
                if name_end > 0 {
                    let name = &rest[..name_end];
                    let after_name = rest[name_end..].trim_start();
                    if let Some(after_brace) = after_name.strip_prefix('{') {
                        if let Some(close_idx) = after_brace.find('}') {
                            let body = &after_brace[..close_idx];
                            let after_close = after_brace[close_idx + 1..].trim_start();
                            if after_close.starts_with(name) {
                                lookups.insert(name.to_string(), body.to_string());
                            }
                        }
                    }
                }
            }
            pos = after;
        }
    };

    for entry in features.prefixes.values() {
        scan(&mut lookups, &entry.code);
    }
    for (_, entry) in &features.features {
        scan(&mut lookups, &entry.code);
    }
    lookups
}

fn flatten_inline_lookups(clean: &str) -> String {
    // Strip `lookup <name> {` headers and `} <name>;` trailers so inner statements
    // remain in order when splitting on `;`.
    let bytes = clean.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"lookup")
            && (i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_'))
            && i + 6 < bytes.len()
            && bytes[i + 6].is_ascii_whitespace()
        {
            let mut j = i + 6;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let name_start = j;
            while j < bytes.len() && is_fea_ident_char(bytes[j]) {
                j += 1;
            }
            if j > name_start {
                let mut k = j;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b'{' {
                    i = k + 1;
                    continue;
                }
            }
        } else if bytes[i] == b'}' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let name_start = j;
            while j < bytes.len() && is_fea_ident_char(bytes[j]) {
                j += 1;
            }
            if j > name_start && j < bytes.len() && bytes[j] == b';' {
                out.push(b';');
                i = j + 1;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).expect("flatten_inline_lookups preserves UTF-8")
}

fn expand_glyph_atom(atom: &str, classes: &HashMap<String, Vec<String>>) -> Vec<String> {
    let trimmed = atom.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        let inner = rest.strip_suffix(']').unwrap_or(rest);
        let mut out = Vec::new();
        for tok in inner.split_whitespace() {
            if tok.starts_with('@') {
                if let Some(members) = classes.get(tok) {
                    out.extend(members.iter().cloned());
                }
            } else {
                out.push(tok.to_string());
            }
        }
        return out;
    }
    if trimmed.starts_with('@') {
        return classes.get(trimmed).cloned().unwrap_or_default();
    }
    vec![trimmed.to_string()]
}

fn is_valid_atom(s: &str) -> bool {
    if s.starts_with('[') && s.ends_with(']') && s.len() > 2 && !s[1..s.len() - 1].contains(']') {
        return true;
    }
    if let Some(rest) = s.strip_prefix('@') {
        return !rest.is_empty() && rest.bytes().all(is_fea_ident_char);
    }
    !s.is_empty() && s.bytes().all(is_fea_ident_char)
}

fn extract_simple_subs_from_statement(
    stmt: &str,
    classes: &HashMap<String, Vec<String>>,
) -> Vec<(String, String)> {
    let trimmed = stmt.trim();
    let rest = if let Some(r) = trimmed.strip_prefix("substitute") {
        if r.starts_with(char::is_whitespace) {
            r.trim_start()
        } else {
            return Vec::new();
        }
    } else if let Some(r) = trimmed.strip_prefix("sub") {
        if r.starts_with(char::is_whitespace) {
            r.trim_start()
        } else {
            return Vec::new();
        }
    } else {
        return Vec::new();
    };

    // Split on ` by ` outside brackets.
    let mut in_bracket = false;
    let bytes = rest.as_bytes();
    let mut split_pos = None;
    for i in 0..bytes.len() {
        match bytes[i] {
            b'[' => in_bracket = true,
            b']' => in_bracket = false,
            _ if !in_bracket
                && i > 0
                && bytes[i - 1].is_ascii_whitespace()
                && bytes[i..].starts_with(b"by")
                && i + 2 < bytes.len()
                && bytes[i + 2].is_ascii_whitespace() =>
            {
                split_pos = Some(i);
                break;
            }
            _ => {}
        }
    }
    let Some(by_pos) = split_pos else {
        return Vec::new();
    };
    let lhs = rest[..by_pos].trim();
    let rhs = rest[by_pos + 2..].trim();
    if !is_valid_atom(lhs) || !is_valid_atom(rhs) {
        return Vec::new();
    }
    let srcs = expand_glyph_atom(lhs, classes);
    let dsts = expand_glyph_atom(rhs, classes);
    if srcs.is_empty() || srcs.len() != dsts.len() {
        return Vec::new();
    }
    srcs.into_iter()
        .zip(dsts)
        .filter(|(s, d)| s != d)
        .collect()
}

fn extract_subs_from_block(
    code: &str,
    classes: &HashMap<String, Vec<String>>,
    lookups: &HashMap<String, String>,
    depth: usize,
) -> Vec<(String, String)> {
    if depth > 3 {
        return Vec::new();
    }
    let clean = strip_fea_comments(code);
    let flattened = flatten_inline_lookups(&clean);
    let mut out = Vec::new();
    for raw_stmt in flattened.split(';') {
        let stmt = raw_stmt.trim();
        if stmt.is_empty() {
            continue;
        }
        if let Some(rest) = stmt.strip_prefix("lookup") {
            if rest.starts_with(char::is_whitespace) {
                let name = rest.trim();
                if !name.is_empty() && name.bytes().all(is_fea_ident_char) {
                    if let Some(body) = lookups.get(name) {
                        out.extend(extract_subs_from_block(body, classes, lookups, depth + 1));
                    }
                    continue;
                }
            }
        }
        out.extend(extract_simple_subs_from_statement(stmt, classes));
    }
    out
}

fn extract_locl_subs(
    code: &str,
    classes: &HashMap<String, Vec<String>>,
    lookups: &HashMap<String, String>,
) -> Vec<(String, String, String)> {
    let clean = strip_fea_comments(code);
    let flattened = flatten_inline_lookups(&clean);
    let mut out = Vec::new();
    let mut language = "dflt".to_string();

    for raw_stmt in flattened.split(';') {
        let stmt = raw_stmt.trim();
        if stmt.is_empty() {
            continue;
        }
        if let Some(rest) = stmt.strip_prefix("script") {
            if rest.starts_with(char::is_whitespace) {
                let tag = rest.trim();
                if (3..=4).contains(&tag.len())
                    && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    language = "dflt".to_string();
                    continue;
                }
            }
        }
        if let Some(rest) = stmt.strip_prefix("language") {
            if rest.starts_with(char::is_whitespace) {
                let parts: Vec<&str> = rest.split_whitespace().collect();
                if !parts.is_empty()
                    && (3..=4).contains(&parts[0].len())
                    && parts[0]
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    && (parts.len() == 1
                        || (parts.len() == 2
                            && matches!(parts[1], "exclude_dflt" | "include_dflt")))
                {
                    language = parts[0].to_string();
                    continue;
                }
            }
        }
        if let Some(rest) = stmt.strip_prefix("lookup") {
            if rest.starts_with(char::is_whitespace) {
                let name = rest.trim();
                if !name.is_empty() && name.bytes().all(is_fea_ident_char) {
                    if language != "dflt" {
                        if let Some(body) = lookups.get(name) {
                            for (src, dst) in extract_subs_from_block(body, classes, lookups, 1) {
                                out.push((language.clone(), src, dst));
                            }
                        }
                    }
                    continue;
                }
            }
        }
        if language != "dflt" {
            for (src, dst) in extract_simple_subs_from_statement(stmt, classes) {
                out.push((language.clone(), src, dst));
            }
        }
    }
    out
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FigWidth {
    Proportional,
    Tabular,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FigHeight {
    Lining,
    Oldstyle,
}

#[derive(Default)]
struct FigSuffixInfo {
    width: Option<FigWidth>,
    height: Option<FigHeight>,
    same_height_as: HashSet<String>,
    same_width_as: HashSet<String>,
}

fn figure_key_for(w: Option<FigWidth>, h: Option<FigHeight>) -> Option<&'static str> {
    match (w?, h?) {
        (FigWidth::Proportional, FigHeight::Lining) => Some("lf"),
        (FigWidth::Tabular, FigHeight::Lining) => Some("tf"),
        (FigWidth::Proportional, FigHeight::Oldstyle) => Some("osf"),
        (FigWidth::Tabular, FigHeight::Oldstyle) => Some("tosf"),
    }
}

fn plan_feature_aware_suffix_renames(
    features: &Features,
    glyph_names: &HashSet<String>,
    encoded_glyph_names: &HashSet<String>,
    base_renames: &HashMap<String, String>,
) -> HashMap<String, String> {
    if features.features.is_empty() {
        return HashMap::new();
    }
    let classes = collect_fea_classes(features);
    let lookups = collect_fea_lookups(features);

    let mut by_tag: HashMap<&str, Vec<(String, String)>> = HashMap::new();
    let mut locl: Vec<(String, String, String)> = Vec::new();

    for (tag, entry) in &features.features {
        if entry.code.is_empty() {
            continue;
        }
        if tag == "locl" {
            locl.extend(extract_locl_subs(&entry.code, &classes, &lookups));
        } else if matches!(
            tag.as_str(),
            "tnum" | "pnum" | "onum" | "lnum" | "zero" | "numr" | "dnom" | "sups" | "subs" | "sinf"
                | "smcp" | "c2sc" | "case" | "frac"
        ) {
            let subs = extract_subs_from_block(&entry.code, &classes, &lookups, 0);
            if !subs.is_empty() {
                by_tag.entry(tag.as_str()).or_default().extend(subs);
            }
        }
    }

    let mut renames: HashMap<String, String> = HashMap::new();
    let mut used_targets: HashSet<String> = glyph_names.clone();

    let canonical_name = |name: &str| -> String {
        base_renames
            .get(name)
            .cloned()
            .unwrap_or_else(|| name.to_string())
    };

    let mut propose = |from: &str, to: String| {
        if from.is_empty() || to.is_empty() || from == to {
            return;
        }
        if !glyph_names.contains(from) || encoded_glyph_names.contains(from) {
            return;
        }
        if !from.contains('.') || renames.contains_key(from) || used_targets.contains(&to) {
            return;
        }
        used_targets.insert(to.clone());
        renames.insert(from.to_string(), to);
    };

    // 1. locl
    let mut locl_targets: HashMap<String, (HashSet<String>, HashSet<String>)> = HashMap::new();
    for (lang, src, dst) in &locl {
        if !glyph_names.contains(dst) || encoded_glyph_names.contains(dst) || !dst.contains('.') {
            continue;
        }
        let entry = locl_targets.entry(dst.clone()).or_default();
        entry.0.insert(canonical_name(src));
        entry.1.insert(lang.clone());
    }
    for (dst, (bases, tags)) in &locl_targets {
        if tags.len() != 1 || bases.len() != 1 {
            continue;
        }
        let tag = tags.iter().next().unwrap();
        if !KNOWN_LOCL_TAGS.contains(&tag.as_str()) {
            continue;
        }
        let base = bases.iter().next().unwrap();
        let needle = format!(".locl{tag}");
        let already_canonical = dst
            .match_indices(&needle)
            .any(|(idx, _)| {
                let end = idx + needle.len();
                end == dst.len() || dst.as_bytes()[end] == b'.'
            });
        if already_canonical {
            continue;
        }
        propose(dst, format!("{base}.locl{tag}"));
    }

    // 2. Figures (tnum, pnum, onum, lnum)
    let mut by_suffix: IndexMap<String, FigSuffixInfo> = IndexMap::new();
    let digit_pairs = |tag: &str| -> Vec<(String, String)> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        if let Some(subs) = by_tag.get(tag) {
            for (src, dst) in subs {
                let (s_base, s_suf) = split_suffix(src);
                let (d_base, d_suf) = split_suffix(dst);
                if !DIGITS.contains(&s_base) || s_base != d_base {
                    continue;
                }
                if s_suf.contains(".zero")
                    || d_suf.contains(".zero")
                    || s_suf.contains(".slash")
                    || d_suf.contains(".slash")
                {
                    continue;
                }
                let key = (s_suf.to_string(), d_suf.to_string());
                if seen.insert(key.clone()) {
                    out.push(key);
                }
            }
        }
        out
    };

    for (tag, src_w, dst_w) in [
        ("tnum", FigWidth::Proportional, FigWidth::Tabular),
        ("pnum", FigWidth::Tabular, FigWidth::Proportional),
    ] {
        for (s_suf, d_suf) in digit_pairs(tag) {
            {
                let a = by_suffix.entry(s_suf.clone()).or_default();
                if a.width.is_none() {
                    a.width = Some(src_w);
                }
                a.same_height_as.insert(d_suf.clone());
            }
            {
                let b = by_suffix.entry(d_suf.clone()).or_default();
                b.width = Some(dst_w);
                b.same_height_as.insert(s_suf);
            }
        }
    }
    for (tag, src_h, dst_h) in [
        ("onum", FigHeight::Lining, FigHeight::Oldstyle),
        ("lnum", FigHeight::Oldstyle, FigHeight::Lining),
    ] {
        for (s_suf, d_suf) in digit_pairs(tag) {
            {
                let a = by_suffix.entry(s_suf.clone()).or_default();
                if a.height.is_none() {
                    a.height = Some(src_h);
                }
                a.same_width_as.insert(d_suf.clone());
            }
            {
                let b = by_suffix.entry(d_suf.clone()).or_default();
                b.height = Some(dst_h);
                b.same_width_as.insert(s_suf);
            }
        }
    }

    loop {
        let mut changed = false;
        let keys: Vec<String> = by_suffix.keys().cloned().collect();
        for key in keys {
            let (h, w, same_h, same_w) = {
                let info = &by_suffix[&key];
                (
                    info.height,
                    info.width,
                    info.same_height_as.clone(),
                    info.same_width_as.clone(),
                )
            };
            if let Some(height) = h {
                for peer in same_h {
                    if let Some(p) = by_suffix.get_mut(&peer) {
                        if p.height.is_none() {
                            p.height = Some(height);
                            changed = true;
                        }
                    }
                }
            }
            if let Some(width) = w {
                for peer in same_w {
                    if let Some(p) = by_suffix.get_mut(&peer) {
                        if p.width.is_none() {
                            p.width = Some(width);
                            changed = true;
                        }
                    }
                }
            }
        }
        if !changed {
            break;
        }
    }

    for (suf, info) in &by_suffix {
        if suf.is_empty() {
            continue;
        }
        let Some(resolved) = figure_key_for(info.width, info.height) else {
            continue;
        };
        let canonical = format!(".{resolved}");
        if suf == &canonical {
            continue;
        }
        for d in DIGITS {
            let from = format!("{d}{suf}");
            if glyph_names.contains(&from) {
                propose(&from, format!("{d}{canonical}"));
            }
        }
    }

    // 3. Slashed zero
    if let Some(subs) = by_tag.get("zero") {
        for (src, dst) in subs {
            if src == "zero" && dst != "zero.zero" && dst.starts_with("zero.") {
                propose(dst, "zero.zero".to_string());
            }
        }
    }

    // 4. Small caps
    if let Some(subs) = by_tag.get("smcp") {
        for (src, dst) in subs {
            let base = canonical_name(src);
            if !base.contains('.') && dst.ends_with(".smcp") {
                propose(dst, format!("{base}.sc"));
            }
        }
    }

    // 5. Numerators / denominators
    for tag in ["numr", "dnom"] {
        if let Some(subs) = by_tag.get(tag) {
            for (src, dst) in subs {
                if DIGITS.contains(&src.as_str())
                    && dst.contains('.')
                    && dst != &format!("{src}.{tag}")
                {
                    propose(dst, format!("{src}.{tag}"));
                }
            }
        }
    }

    // 6. Superscripts / subscripts
    for tag in ["sups", "subs"] {
        if let Some(subs) = by_tag.get(tag) {
            for (src, dst) in subs {
                if DIGITS.contains(&src.as_str())
                    && dst.contains('.')
                    && dst != &format!("{src}.{tag}")
                {
                    propose(dst, format!("{src}.{tag}"));
                }
            }
        }
    }

    // 7. Case-sensitive forms
    if let Some(subs) = by_tag.get("case") {
        for (src, dst) in subs {
            let base = canonical_name(src);
            if !base.contains('.') && dst.ends_with(".cap") {
                propose(dst, format!("{base}.case"));
            }
        }
    }

    renames
}

/// Plan Counterpunch glyph renames in pure Rust (Unicode names + optional skill
/// suggestions + feature-aware suffix normalization + followers + collision check).
pub fn plan_counterpunch_glyph_renames(
    layer: &FontLayer,
    codepoint_names: &HashMap<u32, String>,
    extra_renames: &HashMap<String, String>,
) -> GlyphRenamePlan {
    let glyph_order = layer.glyph_order();
    let base = plan_renames_pass(layer, &glyph_order, codepoint_names, &HashMap::new());

    let glyph_name_set: HashSet<String> = glyph_order.iter().map(|s| s.to_string()).collect();
    let encoded_glyph_names: HashSet<String> = glyph_order
        .iter()
        .filter(|gname| {
            layer
                .get_glyph(gname)
                .is_some_and(|g| !g.codepoints.is_empty())
        })
        .map(|s| s.to_string())
        .collect();

    let mut base_plus_extra: HashMap<String, String> = base.renames.into_iter().collect();
    for (from, to) in extra_renames {
        base_plus_extra.insert(from.clone(), to.clone());
    }

    let feature_renames = plan_feature_aware_suffix_renames(
        layer.features(),
        &glyph_name_set,
        &encoded_glyph_names,
        &base_plus_extra,
    );

    let mut merged_extra = extra_renames.clone();
    for (from, to) in feature_renames {
        merged_extra.entry(from).or_insert(to);
    }

    plan_renames_pass(layer, &glyph_order, codepoint_names, &merged_extra)
}

// ---------------------------------------------------------------------------
// 2. Managed ccmp / Arabic shell names
// ---------------------------------------------------------------------------

fn generator_stamp_fs(fs: &FormatSpecific) -> Option<(&str, &str)> {
    let stamp = fs.get(GENERATOR_KEY)?.as_object()?;
    let generator = stamp.get("generator")?.as_str()?;
    let block = stamp.get("block")?.as_str()?;
    Some((generator, block))
}

fn extract_sub_lhs(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    let rest = trimmed.strip_prefix("sub")?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = rest.trim_start();
    let mut parts = rest.split_whitespace();
    let lhs = parts.next()?;
    let by_kw = parts.next()?;
    if by_kw != "by" {
        return None;
    }
    Some(lhs)
}

/// Glyphs replaced by the managed `ccmp` decomposition block or Arabic `isol` forms.
pub fn ccmp_shell_names(features: &Features) -> HashSet<SmolStr> {
    let mut names = HashSet::new();
    for (tag, code) in &features.features {
        if !code.automatic || code.code.is_empty() {
            continue;
        }
        let Some((gen, block)) = generator_stamp_fs(&code.format_specific) else {
            continue;
        };
        let is_ccmp = gen == CCMP_GENERATOR && block == CCMP_BLOCK;
        let is_arabic_isol = gen == ARABIC_GENERATOR && block == "forms" && tag == "isol";
        if !is_ccmp && !is_arabic_isol {
            continue;
        }
        for line in code.code.lines() {
            if let Some(lhs) = extract_sub_lhs(line) {
                names.insert(SmolStr::new(lhs));
            }
        }
    }
    names
}

// ---------------------------------------------------------------------------
// 3. Automatic OpenType feature & class takeover (ported from managed-features.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct StrippedBlock {
    key: String,
    kind: BlockKind,
    name: String,
    code: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BlockKind {
    Class,
    Prefix,
    Feature,
}

fn feature_block_key(kind: BlockKind, name: &str, index: usize) -> String {
    match kind {
        BlockKind::Class => format!("class:{name}"),
        BlockKind::Prefix => format!("prefix:{name}"),
        BlockKind::Feature => format!("feature:{name}:{index}"),
    }
}

fn strip_automatic_blocks(
    features: &Features,
    retain: &HashSet<String>,
) -> (Features, Vec<StrippedBlock>, Vec<StrippedBlock>) {
    let mut removed = Vec::new();
    let mut kept = Vec::new();

    let mut next_classes = IndexMap::new();
    for (name, entry) in &features.classes {
        let key = feature_block_key(BlockKind::Class, name, 0);
        if !entry.automatic {
            next_classes.insert(name.clone(), entry.clone());
        } else if retain.contains(&key) {
            kept.push(StrippedBlock {
                key,
                kind: BlockKind::Class,
                name: name.to_string(),
                code: entry.code.clone(),
            });
            next_classes.insert(name.clone(), entry.clone());
        } else {
            removed.push(StrippedBlock {
                key,
                kind: BlockKind::Class,
                name: name.to_string(),
                code: entry.code.clone(),
            });
        }
    }

    let mut next_prefixes = IndexMap::new();
    for (name, entry) in &features.prefixes {
        let key = feature_block_key(BlockKind::Prefix, name, 0);
        if !entry.automatic {
            next_prefixes.insert(name.clone(), entry.clone());
        } else if retain.contains(&key) {
            kept.push(StrippedBlock {
                key,
                kind: BlockKind::Prefix,
                name: name.to_string(),
                code: entry.code.clone(),
            });
            next_prefixes.insert(name.clone(), entry.clone());
        } else {
            removed.push(StrippedBlock {
                key,
                kind: BlockKind::Prefix,
                name: name.to_string(),
                code: entry.code.clone(),
            });
        }
    }

    let mut next_features = Vec::new();
    let mut tag_counts: HashMap<&str, usize> = HashMap::new();
    for (tag, entry) in &features.features {
        let tag_index = *tag_counts.get(tag.as_str()).unwrap_or(&0);
        tag_counts.insert(tag.as_str(), tag_index + 1);
        let key = feature_block_key(BlockKind::Feature, tag, tag_index);
        if !entry.automatic {
            next_features.push((tag.clone(), entry.clone()));
        } else if retain.contains(&key) {
            kept.push(StrippedBlock {
                key,
                kind: BlockKind::Feature,
                name: tag.to_string(),
                code: entry.code.clone(),
            });
            next_features.push((tag.clone(), entry.clone()));
        } else {
            removed.push(StrippedBlock {
                key,
                kind: BlockKind::Feature,
                name: tag.to_string(),
                code: entry.code.clone(),
            });
        }
    }

    let next = Features {
        classes: next_classes,
        prefixes: next_prefixes,
        features: next_features,
        include_paths: features.include_paths.clone(),
        format_specific: features.format_specific.clone(),
    };
    (next, removed, kept)
}

fn is_fea_name_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_fea_name_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

fn scan_fea_symbols(code: &str) -> (HashSet<String>, HashSet<String>, HashSet<String>, HashSet<String>) {
    let source = strip_fea_comments(code);
    let bytes = source.as_bytes();
    let mut def_classes = HashSet::new();
    let mut def_lookups = HashSet::new();
    let mut ref_classes = HashSet::new();
    let mut ref_lookups = HashSet::new();

    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'@' && i + 1 < bytes.len() && is_fea_name_start(bytes[i + 1]) {
            let start = i + 1;
            let mut j = start + 1;
            while j < bytes.len() && is_fea_name_cont(bytes[j]) {
                j += 1;
            }
            let name = &source[start..j];
            let mut k = j;
            while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b'=' {
                def_classes.insert(name.to_string());
            } else {
                ref_classes.insert(name.to_string());
            }
            i = j;
            continue;
        }
        if bytes[i..].starts_with(b"markClass")
            && (i == 0 || !is_fea_name_cont(bytes[i - 1]))
            && i + 9 < bytes.len()
            && !is_fea_name_cont(bytes[i + 9])
        {
            if let Some(semi_rel) = source[i + 9..].find(';') {
                let stmt = &source[i + 9..i + 9 + semi_rel];
                if let Some(at_pos) = stmt.rfind('@') {
                    let candidate = stmt[at_pos + 1..].trim();
                    if !candidate.is_empty()
                        && is_fea_name_start(candidate.as_bytes()[0])
                        && candidate.bytes().all(is_fea_name_cont)
                    {
                        def_classes.insert(candidate.to_string());
                    }
                }
            }
        }
        if bytes[i..].starts_with(b"lookup")
            && (i == 0 || !is_fea_name_cont(bytes[i - 1]))
            && i + 6 < bytes.len()
            && bytes[i + 6].is_ascii_whitespace()
        {
            let mut j = i + 6;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && is_fea_name_start(bytes[j]) {
                let name_start = j;
                j += 1;
                while j < bytes.len() && is_fea_name_cont(bytes[j]) {
                    j += 1;
                }
                let name = &source[name_start..j];
                let mut k = j;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b';' {
                    ref_lookups.insert(name.to_string());
                } else {
                    // `lookup <name> {` or `lookup <name> useExtension {`
                    let after_name = source[k..].trim_start();
                    if after_name.starts_with('{')
                        || after_name
                            .strip_prefix("useExtension")
                            .is_some_and(|r| r.trim_start().starts_with('{'))
                    {
                        def_lookups.insert(name.to_string());
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }

    (def_classes, def_lookups, ref_classes, ref_lookups)
}

fn undefined_fea_references(features: &Features) -> (HashSet<String>, HashSet<String>) {
    let mut defined_classes: HashSet<String> =
        features.classes.keys().map(|k| k.to_string()).collect();
    let mut defined_lookups: HashSet<String> = HashSet::new();
    let mut used_classes: HashSet<String> = HashSet::new();
    let mut used_lookups: HashSet<String> = HashSet::new();

    for body in features
        .classes
        .values()
        .map(|c| c.code.as_str())
        .chain(features.prefixes.values().map(|c| c.code.as_str()))
        .chain(features.features.iter().map(|(_, c)| c.code.as_str()))
    {
        if body.is_empty() {
            continue;
        }
        let (dc, dl, rc, rl) = scan_fea_symbols(body);
        defined_classes.extend(dc);
        defined_lookups.extend(dl);
        used_classes.extend(rc);
        used_lookups.extend(rl);
    }

    let missing_classes = used_classes
        .into_iter()
        .filter(|c| !defined_classes.contains(c))
        .collect();
    let missing_lookups = used_lookups
        .into_iter()
        .filter(|l| !defined_lookups.contains(l))
        .collect();
    (missing_classes, missing_lookups)
}

fn block_defines_any(
    block: &StrippedBlock,
    missing_classes: &HashSet<String>,
    missing_lookups: &HashSet<String>,
) -> bool {
    if block.kind == BlockKind::Class && missing_classes.contains(&block.name) {
        return true;
    }
    let (dc, dl, _, _) = scan_fea_symbols(&block.code);
    dc.iter().any(|c| missing_classes.contains(c))
        || dl.iter().any(|l| missing_lookups.contains(l))
}

fn build_stamped_code<T: serde::de::DeserializeOwned>(
    code: String,
    existing_fs: Option<&FormatSpecific>,
    generator_id: &str,
    version: &str,
    block: &str,
    capability: &str,
) -> T {
    let mut fs = existing_fs.cloned().unwrap_or_default();
    fs.insert(
        GENERATOR_KEY.to_string(),
        serde_json::json!({
            "generator": generator_id,
            "version": version,
            "block": block,
            "capability": capability,
        }),
    );
    serde_json::from_value(serde_json::json!({
        "code": code,
        "automatic": true,
        "format_specific": fs,
    }))
    .expect("valid PossiblyAutomaticCode JSON")
}

fn apply_generator_map_entry(
    features: &mut Features,
    is_prefix: bool,
    key: &str,
    code: &str,
    generator_id: &str,
    version: &str,
    block: &str,
    capability: &str,
) {
    let map = if is_prefix {
        &mut features.prefixes
    } else {
        &mut features.classes
    };
    let existing = map.get(key);
    let existing_gen =
        existing.and_then(|e| generator_stamp_fs(&e.format_specific).map(|(g, _)| g.to_string()));
    if code.trim().is_empty() {
        if existing_gen.as_deref() == Some(generator_id) {
            map.shift_remove(key);
        }
        return;
    }
    if let Some(ex) = existing {
        if !ex.automatic
            || existing_gen
                .as_deref()
                .is_some_and(|g| g != generator_id)
        {
            return;
        }
        if ex.code == code && ex.automatic {
            return;
        }
    }
    let next = build_stamped_code(
        code.to_string(),
        existing.map(|e| &e.format_specific),
        generator_id,
        version,
        block,
        capability,
    );
    map.insert(SmolStr::new(key), next);
}

fn apply_generated_batches(features: &mut Features, batches: &[GeneratedFeatureBatch]) {
    for batch in batches {
        for block in &batch.blocks {
            if block.placement.as_deref() == Some("prefix") {
                apply_generator_map_entry(
                    features,
                    true,
                    &block.block,
                    &block.code,
                    &batch.generator_id,
                    &batch.version,
                    &block.block,
                    &batch.capability,
                );
                continue;
            }
            let index = features.features.iter().position(|(tag, code)| {
                tag == &block.tag
                    && generator_stamp_fs(&code.format_specific)
                        .is_some_and(|(g, b)| g == batch.generator_id && b == block.block)
            });
            if let Some(idx) = index {
                if !features.features[idx].1.automatic {
                    continue;
                }
            }
            if block.code.trim().is_empty() {
                if let Some(idx) = index {
                    features.features.remove(idx);
                }
                continue;
            }
            let existing = index.map(|idx| features.features[idx].1.clone());
            if existing
                .as_ref()
                .is_some_and(|e| e.code == block.code && e.automatic)
            {
                continue;
            }
            let entry = (
                SmolStr::new(&block.tag),
                build_stamped_code(
                    block.code.clone(),
                    existing.as_ref().map(|e| &e.format_specific),
                    &batch.generator_id,
                    &batch.version,
                    &block.block,
                    &batch.capability,
                ),
            );
            if let Some(idx) = index {
                features.features.remove(idx);
            }
            if block.placement.as_deref() == Some("first") {
                let first_owned = features
                    .features
                    .iter()
                    .position(|(_, code)| {
                        generator_stamp_fs(&code.format_specific)
                            .is_some_and(|(g, _)| g == batch.generator_id)
                    })
                    .unwrap_or(0);
                features.features.insert(first_owned, entry);
            } else if let Some(idx) = index {
                features.features.insert(idx, entry);
            } else {
                features.features.push(entry);
            }
        }
        for cls in &batch.classes {
            apply_generator_map_entry(
                features,
                false,
                &cls.name,
                &cls.code,
                &batch.generator_id,
                &batch.version,
                &cls.block,
                &batch.capability,
            );
        }
    }
}

fn count_generated_blocks(features: &Features) -> usize {
    features
        .classes
        .values()
        .filter(|c| generator_stamp_fs(&c.format_specific).is_some())
        .count()
        + features
            .prefixes
            .values()
            .filter(|c| generator_stamp_fs(&c.format_specific).is_some())
            .count()
        + features
            .features
            .iter()
            .filter(|(_, c)| generator_stamp_fs(&c.format_specific).is_some())
            .count()
}

/// Enable `com.counterpunch.automatic-features` on `layer`, strip automatic blocks
/// (retaining any that manual code still references), and apply `generated` batches.
pub fn apply_feature_takeover_in_layer(
    layer: &mut FontLayer,
    generated: &[GeneratedFeatureBatch],
) -> FeatureTakeoverResult {
    layer.format_specific_mut().insert(
        AUTOMATIC_FEATURES_KEY.to_string(),
        serde_json::Value::Bool(true),
    );
    let original = layer.features().clone();
    let mut retain: HashSet<String> = HashSet::new();
    loop {
        let (mut stripped, removed, kept) = strip_automatic_blocks(&original, &retain);
        apply_generated_batches(&mut stripped, generated);
        let (missing_classes, missing_lookups) = undefined_fea_references(&stripped);
        let needed: Vec<String> = removed
            .iter()
            .filter(|b| block_defines_any(b, &missing_classes, &missing_lookups))
            .map(|b| b.key.clone())
            .collect();
        if needed.is_empty() {
            let generated_count = count_generated_blocks(&stripped);
            let mut retained_keys: Vec<String> = retain.into_iter().collect();
            retained_keys.sort();
            *layer.features_mut() = stripped;
            return FeatureTakeoverResult {
                removed_count: removed.len(),
                kept_count: kept.len(),
                generated_count,
                retained_keys,
            };
        }
        for key in needed {
            retain.insert(key);
        }
    }
}

// ---------------------------------------------------------------------------
// 4. Unified Convert to Counterpunch pipeline
// ---------------------------------------------------------------------------

/// Run Convert to Counterpunch in pure Rust on `layer`.
pub fn convert_to_counterpunch(
    layer: &mut FontLayer,
    options: &ConvertToCounterpunchOptions,
    inputs: &ConvertToCounterpunchInputs,
) -> CoreResult<ConvertToCounterpunchResult> {
    let mut result = ConvertToCounterpunchResult::default();

    // 1. Glyph renames first so components, kerning groups, and features see final names.
    if options.rename_glyphs {
        let plan = plan_counterpunch_glyph_renames(
            layer,
            &inputs.codepoint_names,
            &inputs.extra_renames,
        );
        result.skipped_renames = plan.skipped;
        if !plan.renames.is_empty() {
            let moved = rename_glyphs_in_layer(layer, &plan.renames)?;
            result.renamed = moved
                .into_iter()
                .map(|(old, new)| (old.to_string(), new.to_string()))
                .collect();
        }
    }

    // 2. Manual-to-automatic component alignment.
    if options.automatic_components {
        let preflight = convert_matching_manual_components_to_automatic(layer);
        result.converted_glyph_names = preflight.convertible_glyph_names;
        result.composite_glyph_count = preflight.composite_glyph_count;
    }

    // 3. Automatic kerning groups + kerning-pair migration.
    if options.automatic_kerning_groups {
        let was_managed = font_manages_kerning_groups(layer);
        let skip_glyphs = ccmp_shell_names(layer.features());
        let plan = apply_automatic_kerning_groups(
            layer,
            &inputs.kerning_skill_hints,
            options.kerning_groups_mode,
            &skip_glyphs,
            None,
            None,
            true,
        );
        result.kerning_group_change_count = plan.changes.len();
        result.migrated_kerning_pair_count = plan.migrated_pair_count;
        result.preserved_kerning_exception_count = plan.preserved_exception_count;
        result.excluded_tabular_kerning_count = plan
            .changes
            .iter()
            .filter(|c| c.source == "exclude:tabular")
            .map(|c| c.glyph.as_str())
            .collect::<HashSet<_>>()
            .len();
        result.enabled_managed_kerning_groups = !was_managed;
    }

    // 4. Automatic OpenType features & classes takeover.
    if options.automatic_features {
        let takeover = apply_feature_takeover_in_layer(layer, &inputs.generated_features);
        result.removed_feature_count = takeover.removed_count;
        result.kept_feature_count = takeover.kept_count;
        result.generated_feature_count = takeover.generated_count;
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use babelfont::{Font, Glyph, GlyphCategory, Layer, Master, Shape};

    fn make_layer_with_glyphs(glyphs: Vec<Glyph>) -> FontLayer {
        let mut font = Font::new();
        let mut master = Master::new("Regular", "m1", Default::default());
        master.metrics.insert(babelfont::MetricType::Ascender, 800);
        master.metrics.insert(babelfont::MetricType::Descender, -200);
        font.masters.push(master);
        for g in glyphs {
            font.glyphs.push(g);
        }
        FontLayer::from_font(font)
    }

    fn make_glyph(name: &str, codepoints: Vec<u32>, cat: GlyphCategory) -> Glyph {
        let mut g = Glyph::new(name);
        g.codepoints = codepoints;
        g.category = cat;
        let mut l = Layer::new(500.0);
        l.id = Some("m1".to_string());
        l.master = babelfont::LayerType::DefaultForMaster("m1".to_string());
        g.layers.push(l);
        g
    }

    #[test]
    fn renames_encoded_followers_ligatures_and_feature_suffixes() {
        let mut layer = make_layer_with_glyphs(vec![
            make_glyph("uni0627", vec![0x0627], GlyphCategory::Base),
            make_glyph("uni0627.fina", vec![], GlyphCategory::Base),
            make_glyph("uni0644", vec![0x0644], GlyphCategory::Base),
            make_glyph("uni0644_uni0627", vec![], GlyphCategory::Ligature),
            make_glyph("a", vec![0x0061], GlyphCategory::Base),
            make_glyph("a.smcp", vec![], GlyphCategory::Base),
            make_glyph("zero", vec![0x0030], GlyphCategory::Base),
            make_glyph("zero.slash", vec![], GlyphCategory::Base),
        ]);
        layer.features_mut().features.push((
            SmolStr::new("smcp"),
            serde_json::from_value(serde_json::json!({
                "code": "sub a by a.smcp;",
                "automatic": false,
            }))
            .unwrap(),
        ));
        layer.features_mut().features.push((
            SmolStr::new("zero"),
            serde_json::from_value(serde_json::json!({
                "code": "sub zero by zero.slash;",
                "automatic": false,
            }))
            .unwrap(),
        ));

        let mut cp_names = HashMap::new();
        cp_names.insert(0x0627, "alef-ar".to_string());
        cp_names.insert(0x0644, "lam-ar".to_string());

        let plan = plan_counterpunch_glyph_renames(&layer, &cp_names, &HashMap::new());
        let map: HashMap<String, String> = plan.renames.into_iter().collect();
        assert_eq!(map.get("uni0627").map(String::as_str), Some("alef-ar"));
        assert_eq!(
            map.get("uni0627.fina").map(String::as_str),
            Some("alef-ar.fina")
        );
        assert_eq!(
            map.get("uni0644_uni0627").map(String::as_str),
            Some("lam_alef")
        );
        assert_eq!(map.get("a.smcp").map(String::as_str), Some("a.sc"));
        assert_eq!(map.get("zero.slash").map(String::as_str), Some("zero.zero"));
    }

    #[test]
    fn feature_takeover_retains_referenced_automatic_class() {
        let mut layer = make_layer_with_glyphs(vec![make_glyph(
            "a",
            vec![0x0061],
            GlyphCategory::Base,
        )]);
        layer.features_mut().classes.insert(
            SmolStr::new("Needed"),
            serde_json::from_value(serde_json::json!({
                "code": "a",
                "automatic": true,
            }))
            .unwrap(),
        );
        layer.features_mut().classes.insert(
            SmolStr::new("Unused"),
            serde_json::from_value(serde_json::json!({
                "code": "a",
                "automatic": true,
            }))
            .unwrap(),
        );
        layer.features_mut().features.push((
            SmolStr::new("calt"),
            serde_json::from_value(serde_json::json!({
                "code": "sub @Needed by a;",
                "automatic": false,
            }))
            .unwrap(),
        ));

        let res = apply_feature_takeover_in_layer(&mut layer, &[]);
        assert_eq!(res.removed_count, 1);
        assert_eq!(res.kept_count, 1);
        assert!(layer.features().classes.contains_key("Needed"));
        assert!(!layer.features().classes.contains_key("Unused"));
        assert_eq!(
            layer.format_specific().get(AUTOMATIC_FEATURES_KEY),
            Some(&serde_json::Value::Bool(true))
        );
    }

    #[test]
    fn unified_convert_runs_all_four_stages() {
        let mut a = make_glyph("uni0041", vec![0x0041], GlyphCategory::Base);
        a.layers[0].width = 600.0;
        let mut comp_glyph = make_glyph("Acopy", vec![], GlyphCategory::Base);
        comp_glyph.layers[0].width = 600.0;
        comp_glyph.layers[0].shapes.push(Shape::Component(
            babelfont::Component {
                reference: SmolStr::new("uni0041"),
                ..Default::default()
            },
        ));

        let mut layer = make_layer_with_glyphs(vec![a, comp_glyph]);
        let mut inputs = ConvertToCounterpunchInputs::default();
        inputs.codepoint_names.insert(0x0041, "A".to_string());
        inputs.kerning_skill_hints.insert(
            SmolStr::new("A"),
            SkillKerningGroupHint {
                left: Some(SmolStr::new("A")),
                right: Some(SmolStr::new("A")),
                exclude: false,
            },
        );

        let res = convert_to_counterpunch(
            &mut layer,
            &ConvertToCounterpunchOptions::default(),
            &inputs,
        )
        .unwrap();

        assert_eq!(res.renamed, vec![("uni0041".to_string(), "A".to_string())]);
        assert_eq!(res.converted_glyph_names, vec!["Acopy".to_string()]);
        assert!(res.enabled_managed_kerning_groups);
        assert!(res.kerning_group_change_count >= 2);
        assert!(layer.get_glyph("A").is_some());
        assert!(layer.get_glyph("uni0041").is_none());
        assert_eq!(
            layer.format_specific().get(AUTOMATIC_FEATURES_KEY),
            Some(&serde_json::Value::Bool(true))
        );
    }

    #[test]
    fn cw1_non_ascii_utf8_fea_does_not_panic_or_mojibake() {
        let fea = r#"
featureNames {
    name "Alternative É — 日本語";
};
lookup inner_alt {
    sub a by a.alt;
} inner_alt;
markClass acutecomb <anchor 0 0> @MC_top;
"#;
        let flattened = flatten_inline_lookups(fea);
        assert!(
            flattened.contains("Alternative É — 日本語"),
            "UTF-8 text must be preserved without mojibake: {flattened}"
        );
        assert!(flattened.contains("sub a by a.alt;"));

        let subs = extract_simple_subs_from_statement(
            r#"sub "É" by "é""#,
            &HashMap::new(),
        );
        // Invalid glyph atom quotes -> empty, but must not panic on UTF-8 bytes.
        assert!(subs.is_empty());

        let (def_classes, def_lookups, _ref_classes, _ref_lookups) = scan_fea_symbols(fea);
        assert!(def_classes.contains("MC_top"));
        assert!(def_lookups.contains("inner_alt"));
    }
}
