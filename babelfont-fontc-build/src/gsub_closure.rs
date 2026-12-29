//! Precomputed GSUB layout closure graph.
//!
//! Parses a font's AFDKO feature code once per FEA revision into a compact,
//! integer-indexed rule table so repeated `close_layout` queries (e.g. during
//! Arabic typing) run in <0.1 ms with zero `to_fea()` serialization and zero
//! `FeatureFile` AST clones.

use std::collections::{HashMap, HashSet};

use babelfont::Font;
use fea_rs_ast::{FeatureFile, GlyphContainer, LayoutVisitor, Statement};
use smol_str::SmolStr;

/// Precomputed GSUB closure graph for a single font feature revision.
pub struct GsubClosureGraph {
    names: Vec<SmolStr>,
    name_to_id: HashMap<SmolStr, u32>,
    /// CW-300: True when the font has non-empty FEA source.
    has_features: bool,
    /// CW-303: Non-comment FEA identifier tokens scanned from `fea_text`
    /// (covers GSUB, GPOS, markClass, classes, etc. without false-positiving
    /// on unreferenced glyphs that existed in `name_to_id` at graph build time).
    fea_referenced_names: HashSet<SmolStr>,
    /// CW-300: Glyph names expanded from FEA `GlyphRange` entries (even if not
    /// yet present in the font when the graph was built).
    fea_range_names: HashSet<SmolStr>,
    /// CW-300: Conservatively true if an unparsed/wildcard container was seen.
    has_unknown_range: bool,
    /// Context-free 1→N direct edges (unconditional SingleSubst / MultipleSubst / AlternateSubst).
    direct_edges: Vec<Vec<u32>>,
    /// Contextual single-substitution rules (non-empty prefix or suffix).
    contextual_single_rules: Vec<ContextualSingleRule>,
    /// General trigger rules (LigatureSubst, ReverseChainSubst, contextual Mult/Alt).
    /// Fires once every group in `required_any_of` has at least one member in the active set.
    trigger_rules: Vec<TriggerRule>,
}

struct ContextualSingleRule {
    required_any_of: Vec<Vec<u32>>,
    pairs: Vec<(u32, u32)>,
}

struct TriggerRule {
    required_any_of: Vec<Vec<u32>>,
    outputs: Vec<u32>,
}

impl GsubClosureGraph {
    /// CW-83: Return true when `name` was present in the glyph universe used to
    /// build this GSUB closure graph.
    pub fn contains_glyph(&self, name: &str) -> bool {
        self.name_to_id.contains_key(name)
    }

    /// CW-300 / CW-303: Return true if a glyph named `name` could be referenced
    /// by any FEA rule, class, GPOS/markClass statement, or `GlyphRange` in this
    /// font (conservatively true if any unparsed/wildcard range existed).
    pub fn may_affect_fea(&self, name: &str) -> bool {
        self.has_features
            && (self.has_unknown_range
                || self.fea_referenced_names.contains(name)
                || self.fea_range_names.contains(name))
    }

    /// Build a precomputed closure graph from a font's features and glyph universe.
    #[cfg(test)]
    pub fn build(font: &Font) -> Result<Self, String> {
        Self::build_with_universe(font, &[])
    }

    /// Build a precomputed closure graph from a font's features and an optional
    /// full glyph universe (e.g. from catalog / glyphOrder in sparse cloud fonts
    /// where `font.glyphs` holds only the hydrated working set).
    pub fn build_with_universe(font: &Font, universe_names: &[String]) -> Result<Self, String> {
        let fea_text = font.features.to_compilable_fea(font.source.as_deref());
        let mut seen: HashSet<&str> =
            HashSet::with_capacity(font.glyphs.len() + universe_names.len());
        let mut glyph_names: Vec<&str> =
            Vec::with_capacity(font.glyphs.len() + universe_names.len());
        for name in universe_names {
            if seen.insert(name.as_str()) {
                glyph_names.push(name.as_str());
            }
        }
        for glyph in font.glyphs.iter() {
            if seen.insert(glyph.name.as_str()) {
                glyph_names.push(glyph.name.as_str());
            }
        }
        let mut feature_file =
            FeatureFile::new_from_fea(&fea_text, Some(&glyph_names), font.source.clone())
                .map_err(|e| format!("FEA parse failed: {e}"))?;

        let has_features = !fea_text.trim().is_empty();
        let fea_referenced_names = if has_features {
            collect_fea_identifier_tokens(&fea_text)
        } else {
            HashSet::new()
        };
        let mut builder =
            GraphBuilder::new(font, universe_names, has_features, fea_referenced_names);
        builder
            .visit(&mut feature_file)
            .map_err(|e| format!("FEA closure graph build failed: {e}"))?;
        Ok(builder.finish())
    }

    /// Compute the GSUB layout closure of `seeds` in O(V + E) integer operations.
    pub fn close(&self, seeds: &HashSet<SmolStr>) -> HashSet<SmolStr> {
        let num_glyphs = self.names.len();
        let mut present = vec![false; num_glyphs];
        let mut queue: Vec<u32> = Vec::with_capacity(seeds.len() * 2);

        // Preserve any seed names not interned in the FEA graph.
        let mut result: HashSet<SmolStr> = HashSet::with_capacity(seeds.len() * 2);
        for seed in seeds {
            if let Some(&id) = self.name_to_id.get(seed) {
                if !present[id as usize] {
                    present[id as usize] = true;
                    queue.push(id);
                }
            } else {
                result.insert(seed.clone());
            }
        }

        let mut trigger_fired = vec![false; self.trigger_rules.len()];
        let mut single_rule_ctx_ready = vec![false; self.contextual_single_rules.len()];

        loop {
            // 1. Drain context-free direct edges via BFS.
            let mut q_idx = 0;
            while q_idx < queue.len() {
                let u = queue[q_idx] as usize;
                q_idx += 1;
                for &v in &self.direct_edges[u] {
                    if !present[v as usize] {
                        present[v as usize] = true;
                        queue.push(v);
                    }
                }
            }
            queue.clear();

            let mut added_any = false;

            // 2. Check unfired trigger rules (LigatureSubst, ReverseChainSubst, contextual Mult/Alt).
            for (idx, rule) in self.trigger_rules.iter().enumerate() {
                if trigger_fired[idx] {
                    continue;
                }
                let all_satisfied = rule
                    .required_any_of
                    .iter()
                    .all(|group| group.iter().any(|&id| present[id as usize]));
                if all_satisfied {
                    trigger_fired[idx] = true;
                    for &out_id in &rule.outputs {
                        if !present[out_id as usize] {
                            present[out_id as usize] = true;
                            queue.push(out_id);
                            added_any = true;
                        }
                    }
                }
            }

            // 3. Check contextual SingleSubst rules.
            for (idx, rule) in self.contextual_single_rules.iter().enumerate() {
                if !single_rule_ctx_ready[idx] {
                    let ctx_ok = rule
                        .required_any_of
                        .iter()
                        .all(|group| group.iter().any(|&id| present[id as usize]));
                    if !ctx_ok {
                        continue;
                    }
                    single_rule_ctx_ready[idx] = true;
                }
                for &(from_id, to_id) in &rule.pairs {
                    if present[from_id as usize] && !present[to_id as usize] {
                        present[to_id as usize] = true;
                        queue.push(to_id);
                        added_any = true;
                    }
                }
            }

            if !added_any {
                break;
            }
        }

        for (id, &is_present) in present.iter().enumerate() {
            if is_present {
                result.insert(self.names[id].clone());
            }
        }
        result
    }
}

/// CW-303: Scan non-comment FEA identifier tokens from `fea_text` in a single
/// linear pass (<0.05 ms). Covers GSUB, GPOS, `markClass`, glyph classes, and
/// escaped `\name` identifiers while ignoring `# ...` comments and numbers.
fn collect_fea_identifier_tokens(fea_text: &str) -> HashSet<SmolStr> {
    let mut tokens = HashSet::new();
    for line in fea_text.lines() {
        let code = line.split('#').next().unwrap_or("");
        let bytes = code.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            while i < bytes.len() && !is_fea_ident_byte(bytes[i]) {
                i += 1;
            }
            let start = i;
            while i < bytes.len() && is_fea_ident_byte(bytes[i]) {
                i += 1;
            }
            if i > start {
                let tok = code[start..i].trim_start_matches('\\');
                if !tok.is_empty() && !tok.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
                    tokens.insert(SmolStr::from(tok));
                }
            }
        }
    }
    tokens
}

#[inline]
fn is_fea_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'\\')
}

struct GraphBuilder {
    names: Vec<SmolStr>,
    name_to_id: HashMap<SmolStr, u32>,
    has_features: bool,
    fea_referenced_names: HashSet<SmolStr>,
    fea_range_names: HashSet<SmolStr>,
    has_unknown_range: bool,
    direct_edges: Vec<Vec<u32>>,
    contextual_single_rules: Vec<ContextualSingleRule>,
    trigger_rules: Vec<TriggerRule>,
    class_definitions: HashMap<SmolStr, Vec<u32>>,
}

impl GraphBuilder {
    fn new(
        font: &Font,
        universe_names: &[String],
        has_features: bool,
        fea_referenced_names: HashSet<SmolStr>,
    ) -> Self {
        let cap = font.glyphs.len() + universe_names.len();
        let mut builder = Self {
            names: Vec::with_capacity(cap),
            name_to_id: HashMap::with_capacity(cap),
            has_features,
            fea_referenced_names,
            fea_range_names: HashSet::new(),
            has_unknown_range: false,
            direct_edges: Vec::with_capacity(cap),
            contextual_single_rules: Vec::new(),
            trigger_rules: Vec::new(),
            class_definitions: HashMap::with_capacity(font.features.classes.len()),
        };
        // Intern `universe_names` first so GlyphRange indices follow the full
        // canonical universe rather than arbitrary sparse hydration order.
        for name in universe_names {
            let smol = SmolStr::from(name.as_str());
            builder.intern(&smol);
        }
        for glyph in font.glyphs.iter() {
            builder.intern(&glyph.name);
        }
        builder
    }

    fn intern(&mut self, name: &SmolStr) -> u32 {
        if let Some(&id) = self.name_to_id.get(name) {
            return id;
        }
        let id = self.names.len() as u32;
        self.names.push(name.clone());
        self.name_to_id.insert(name.clone(), id);
        self.direct_edges.push(Vec::new());
        id
    }

    fn expand_container_ids(&mut self, gc: &GlyphContainer, out: &mut Vec<u32>) {
        match gc {
            GlyphContainer::GlyphName(gn) => {
                let id = self.intern(&gn.name);
                out.push(id);
            }
            GlyphContainer::GlyphClass(class) => {
                for item in &class.glyphs {
                    self.expand_container_ids(item, out);
                }
            }
            GlyphContainer::GlyphClassName(name) => {
                let key = name.trim_start_matches('@');
                if let Some(members) = self.class_definitions.get(key) {
                    out.extend_from_slice(members);
                } else if let Some(members) = self.class_definitions.get(name.as_str()) {
                    out.extend_from_slice(members);
                }
            }
            GlyphContainer::GlyphRange(range) => {
                // CW-115 / CW-300: Expand FEA glyph ranges by name (`a - c` -> `a`, `b`, `c`)
                // and record all expanded names so newly added glyphs inside a range
                // still trigger FEA invalidation via `may_affect_fea`.
                let mut any = false;
                for name in range.glyphset() {
                    any = true;
                    self.fea_range_names.insert(SmolStr::from(name.as_str()));
                    if let Some(&id) = self.name_to_id.get(name.as_str()) {
                        out.push(id);
                    }
                }
                if !any {
                    self.has_unknown_range = true;
                }
            }
            GlyphContainer::GlyphNameOrRange(name) => {
                let id = self.intern(name);
                out.push(id);
            }
            _ => {
                self.has_unknown_range = true;
            }
        }
    }

    fn intern_container(&mut self, gc: &GlyphContainer) -> Vec<u32> {
        let mut ids = Vec::new();
        self.expand_container_ids(gc, &mut ids);
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    fn build_context_groups(
        &mut self,
        prefix: &[GlyphContainer],
        suffix: &[GlyphContainer],
    ) -> Vec<Vec<u32>> {
        let mut groups = Vec::with_capacity(prefix.len() + suffix.len());
        for gc in prefix.iter().chain(suffix.iter()) {
            groups.push(self.intern_container(gc));
        }
        groups
    }

    fn add_direct_edge(&mut self, from: u32, to: u32) {
        if from == to {
            return;
        }
        self.direct_edges[from as usize].push(to);
    }

    fn handle_single_subst(&mut self, stmt: &fea_rs_ast::SingleSubstStatement) {
        let mut mapping_from = Vec::with_capacity(stmt.glyphs.len());
        for gc in &stmt.glyphs {
            self.expand_container_ids(gc, &mut mapping_from);
        }
        let mut mapping_to = Vec::with_capacity(stmt.replacement.len());
        for gc in &stmt.replacement {
            self.expand_container_ids(gc, &mut mapping_to);
        }

        let pairs: Vec<(u32, u32)> = if mapping_from.len() == mapping_to.len() {
            mapping_from.into_iter().zip(mapping_to).collect()
        } else if mapping_to.len() == 1 && !mapping_from.is_empty() {
            let to_id = mapping_to[0];
            mapping_from
                .into_iter()
                .map(|from_id| (from_id, to_id))
                .collect()
        } else {
            return;
        };

        if stmt.prefix.is_empty() && stmt.suffix.is_empty() {
            for (from_id, to_id) in pairs {
                self.add_direct_edge(from_id, to_id);
            }
        } else {
            let required_any_of = self.build_context_groups(&stmt.prefix, &stmt.suffix);
            self.contextual_single_rules.push(ContextualSingleRule {
                required_any_of,
                pairs,
            });
        }
    }

    fn record_subst_rule(
        &mut self,
        from_ids: Vec<u32>,
        out_ids: Vec<u32>,
        prefix: &[fea_rs_ast::GlyphContainer],
        suffix: &[fea_rs_ast::GlyphContainer],
    ) {
        if from_ids.is_empty() || out_ids.is_empty() {
            return;
        }
        if prefix.is_empty() && suffix.is_empty() {
            for &from_id in &from_ids {
                for &to_id in &out_ids {
                    self.add_direct_edge(from_id, to_id);
                }
            }
        } else {
            let mut required_any_of = self.build_context_groups(prefix, suffix);
            required_any_of.push(from_ids);
            self.trigger_rules.push(TriggerRule {
                required_any_of,
                outputs: out_ids,
            });
        }
    }

    fn record_contextual_rule(
        &mut self,
        glyphs: &[fea_rs_ast::GlyphContainer],
        out_ids: Vec<u32>,
        prefix: &[fea_rs_ast::GlyphContainer],
        suffix: &[fea_rs_ast::GlyphContainer],
    ) {
        if out_ids.is_empty() {
            return;
        }
        let mut required_any_of = self.build_context_groups(prefix, suffix);
        for gc in glyphs {
            required_any_of.push(self.intern_container(gc));
        }
        self.trigger_rules.push(TriggerRule {
            required_any_of,
            outputs: out_ids,
        });
    }

    fn handle_multiple_subst(&mut self, stmt: &fea_rs_ast::MultipleSubstStatement) {
        let from_ids = self.intern_container(&stmt.glyph);
        let mut out_ids: Vec<u32> = Vec::new();
        for rep in &stmt.replacement {
            out_ids.extend(self.intern_container(rep));
        }
        out_ids.sort_unstable();
        out_ids.dedup();
        self.record_subst_rule(from_ids, out_ids, &stmt.prefix, &stmt.suffix);
    }

    fn handle_alternate_subst(&mut self, stmt: &fea_rs_ast::AlternateSubstStatement) {
        let from_ids = self.intern_container(&stmt.glyph);
        let out_ids = self.intern_container(&stmt.replacement);
        self.record_subst_rule(from_ids, out_ids, &stmt.prefix, &stmt.suffix);
    }

    fn handle_ligature_subst(&mut self, stmt: &fea_rs_ast::LigatureSubstStatement) {
        let out_ids = self.intern_container(&stmt.replacement);
        self.record_contextual_rule(&stmt.glyphs, out_ids, &stmt.prefix, &stmt.suffix);
    }

    fn handle_reverse_chain_subst(&mut self, stmt: &fea_rs_ast::ReverseChainSingleSubstStatement) {
        let mut out_ids: Vec<u32> = Vec::new();
        for rep in &stmt.replacements {
            out_ids.extend(self.intern_container(rep));
        }
        out_ids.sort_unstable();
        out_ids.dedup();
        self.record_contextual_rule(&stmt.glyphs, out_ids, &stmt.prefix, &stmt.suffix);
    }

    fn handle_glyph_class_def(&mut self, stmt: &fea_rs_ast::GlyphClassDefinition) {
        let name: SmolStr = stmt.name.clone().into();
        let mut members = Vec::with_capacity(stmt.glyphs.glyphs.len());
        for gc in &stmt.glyphs.glyphs {
            self.expand_container_ids(gc, &mut members);
        }
        self.class_definitions.insert(name, members);
    }

    fn finish(mut self) -> GsubClosureGraph {
        for edges in &mut self.direct_edges {
            if edges.len() > 1 {
                edges.sort_unstable();
                edges.dedup();
            }
        }
        GsubClosureGraph {
            names: self.names,
            name_to_id: self.name_to_id,
            has_features: self.has_features,
            fea_referenced_names: self.fea_referenced_names,
            fea_range_names: self.fea_range_names,
            has_unknown_range: self.has_unknown_range,
            direct_edges: self.direct_edges,
            contextual_single_rules: self.contextual_single_rules,
            trigger_rules: self.trigger_rules,
        }
    }
}

impl LayoutVisitor for GraphBuilder {
    fn depth_first(&self) -> bool {
        true
    }

    fn visit_statement(&mut self, statement: &mut Statement) -> bool {
        match statement {
            Statement::SingleSubst(stmt) => self.handle_single_subst(stmt),
            Statement::MultipleSubst(stmt) => self.handle_multiple_subst(stmt),
            Statement::AlternateSubst(stmt) => self.handle_alternate_subst(stmt),
            Statement::LigatureSubst(stmt) => self.handle_ligature_subst(stmt),
            Statement::ReverseChainSubst(stmt) => self.handle_reverse_chain_subst(stmt),
            Statement::GlyphClassDefinition(stmt) => self.handle_glyph_class_def(stmt),
            _ => {}
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m15_glyph_range_expands_unloaded_universe_names_in_sparse_font() {
        let mut font = Font::new();
        // Hydrated working set only contains `a` (sparse cloud font).
        font.glyphs.push(babelfont::Glyph::new("a"));
        let mut font_val = serde_json::to_value(&font).unwrap();
        font_val["features"]["features"] = serde_json::json!([
            ["ss01", { "code": "sub [a - c] by [a.ss01 - c.ss01];", "automatic": false }]
        ]);
        let font: Font = serde_json::from_value(font_val).unwrap();

        let universe = vec![
            "a".to_string(),
            "b".to_string(),
            "c".to_string(),
            "a.ss01".to_string(),
            "b.ss01".to_string(),
            "c.ss01".to_string(),
        ];
        let graph = GsubClosureGraph::build_with_universe(&font, &universe)
            .expect("build_with_universe should parse range over sparse universe");

        let seeds: HashSet<SmolStr> = [SmolStr::from("b")].into_iter().collect();
        let closed = graph.close(&seeds);
        assert!(
            closed.contains(&SmolStr::from("b.ss01")),
            "sparse GlyphRange must expand unloaded glyphs in universe (got {:?})",
            closed
        );
    }

    #[test]
    fn m16_glyph_range_independent_of_sparse_hydration_order() {
        let mut font = Font::new();
        // Sparse font hydrated out of order: only `c` is loaded, while `universe`
        // lists the full canonical order `a, b, c`.
        font.glyphs.push(babelfont::Glyph::new("c"));
        let mut font_val = serde_json::to_value(&font).unwrap();
        font_val["features"]["features"] = serde_json::json!([
            ["ss01", { "code": "sub [a - c] by [a.ss01 - c.ss01];", "automatic": false }]
        ]);
        let font: Font = serde_json::from_value(font_val).unwrap();

        let universe = vec![
            "a".to_string(),
            "b".to_string(),
            "c".to_string(),
            "a.ss01".to_string(),
            "b.ss01".to_string(),
            "c.ss01".to_string(),
        ];
        let graph = GsubClosureGraph::build_with_universe(&font, &universe)
            .expect("build_with_universe should handle out-of-order sparse hydration");

        let seeds: HashSet<SmolStr> = [SmolStr::from("b"), SmolStr::from("c")]
            .into_iter()
            .collect();
        let closed = graph.close(&seeds);
        assert!(
            closed.contains(&SmolStr::from("b.ss01")) && closed.contains(&SmolStr::from("c.ss01")),
            "GlyphRange [a - c] must expand regardless of sparse font.glyphs order (got {:?})",
            closed
        );
    }

    #[test]
    fn m19_preexpanded_feature_classes_resolve_and_inline_override_wins() {
        let mut font = Font::new();
        for name in ["a", "b", "a.alt", "b.alt", "c", "c.alt"] {
            font.glyphs.push(babelfont::Glyph::new(name));
        }
        let mut font_val = serde_json::to_value(&font).unwrap();
        font_val["features"]["classes"] = serde_json::json!({
            "src": { "code": "a b", "automatic": false },
            "dst": { "code": "a.alt b.alt", "automatic": false }
        });
        font_val["features"]["features"] = serde_json::json!([
            ["ss01", { "code": "sub @src by @dst;\n@src = [c];\n@dst = [c.alt];\nsub @src by @dst;", "automatic": false }]
        ]);
        let font: Font = serde_json::from_value(font_val).unwrap();

        let graph = GsubClosureGraph::build(&font).expect("graph build should succeed");
        let seeds: HashSet<SmolStr> = [SmolStr::from("a"), SmolStr::from("c")]
            .into_iter()
            .collect();
        let closed = graph.close(&seeds);
        assert!(closed.contains(&SmolStr::from("a.alt")));
        assert!(closed.contains(&SmolStr::from("c.alt")));
    }

    #[test]
    fn m20_preinterned_class_preserves_order_and_dedups_direct_edges() {
        let mut font = Font::new();
        for name in ["a", "b", "c", "a.sc", "b.sc", "c.sc"] {
            font.glyphs.push(babelfont::Glyph::new(name));
        }
        let mut font_val = serde_json::to_value(&font).unwrap();
        font_val["features"]["classes"] = serde_json::json!({
            "lc": { "code": "c a b", "automatic": false },
            "sc": { "code": "c.sc a.sc b.sc", "automatic": false }
        });
        font_val["features"]["features"] = serde_json::json!([
            [
                "smcp",
                {
                    "code": "sub @lc by @sc;\nsub a by a.sc;\nsub a by a.sc;",
                    "automatic": false
                }
            ]
        ]);
        let font: Font = serde_json::from_value(font_val).unwrap();

        let graph = GsubClosureGraph::build(&font).expect("graph build should succeed");
        let a_id = graph.name_to_id[&SmolStr::from("a")] as usize;
        assert_eq!(
            graph.direct_edges[a_id].len(),
            1,
            "duplicate direct edges should be deduplicated in finish()"
        );
        let closed_b = graph.close(&[SmolStr::from("b")].into_iter().collect());
        assert!(closed_b.contains(&SmolStr::from("b.sc")));
        assert!(!closed_b.contains(&SmolStr::from("a.sc")));
        assert!(!closed_b.contains(&SmolStr::from("c.sc")));
    }

    #[test]
    fn m22_class_comments_and_nested_class_refs_do_not_pollute_graph() {
        let mut font = Font::new();
        for name in ["a", "b", "c", "a.alt", "b.alt", "c.alt"] {
            font.glyphs.push(babelfont::Glyph::new(name));
        }
        let mut font_val = serde_json::to_value(&font).unwrap();
        font_val["features"]["classes"] = serde_json::json!({
            "base": { "code": "a b # comment words", "automatic": false },
            "src": { "code": "@base c # nested ref", "automatic": false },
            "dst": { "code": "a.alt b.alt c.alt", "automatic": false }
        });
        font_val["features"]["features"] = serde_json::json!([
            ["ss01", { "code": "sub @src by @dst;", "automatic": false }]
        ]);
        let font: Font = serde_json::from_value(font_val).unwrap();

        let graph = GsubClosureGraph::build(&font).expect("graph build should succeed");
        assert!(
            !graph.name_to_id.contains_key(&SmolStr::from("#")),
            "comment marker must not be interned"
        );
        assert!(
            !graph.name_to_id.contains_key(&SmolStr::from("comment")),
            "comment prose must not be interned"
        );
        assert!(
            !graph.name_to_id.contains_key(&SmolStr::from("@base")),
            "nested @class token must not be interned as a glyph name"
        );
        let closed_b = graph.close(&[SmolStr::from("b")].into_iter().collect());
        assert!(closed_b.contains(&SmolStr::from("b.alt")));
        let closed_c = graph.close(&[SmolStr::from("c")].into_iter().collect());
        assert!(closed_c.contains(&SmolStr::from("c.alt")));
    }

    #[test]
    fn cw115_glyph_range_expands_by_name_independent_of_glyph_order() {
        let mut font = Font::new();
        // Deliberately reverse/scramble glyph order so `a` > `c` in font order,
        // and place an unrelated glyph `x` between them.
        for name in ["c", "x", "b", "a", "a.alt", "b.alt", "c.alt"] {
            font.glyphs.push(babelfont::Glyph::new(name));
        }
        let mut font_val = serde_json::to_value(&font).unwrap();
        font_val["features"]["features"] = serde_json::json!([
            ["ss01", { "code": "sub [a - c] by [a.alt - c.alt];", "automatic": false }]
        ]);
        let font: Font = serde_json::from_value(font_val).unwrap();

        let graph = GsubClosureGraph::build(&font).expect("graph build should succeed");
        let closed_b = graph.close(&[SmolStr::from("b")].into_iter().collect());
        assert!(closed_b.contains(&SmolStr::from("b.alt")));
        assert!(!closed_b.contains(&SmolStr::from("x")));
        let closed_a = graph.close(&[SmolStr::from("a")].into_iter().collect());
        assert!(closed_a.contains(&SmolStr::from("a.alt")));
        let closed_c = graph.close(&[SmolStr::from("c")].into_iter().collect());
        assert!(closed_c.contains(&SmolStr::from("c.alt")));
    }

    #[test]
    fn cw300_may_affect_fea_detects_named_and_range_glyphs_but_skips_unrelated() {
        let mut font = Font::new();
        for name in ["a", "c", "a.alt", "c.alt"] {
            font.glyphs.push(babelfont::Glyph::new(name));
        }
        let mut font_val = serde_json::to_value(&font).unwrap();
        font_val["features"]["features"] = serde_json::json!([
            ["ss01", { "code": "sub [a - c] by [a.alt - c.alt];", "automatic": false }]
        ]);
        let font: Font = serde_json::from_value(font_val).unwrap();

        let graph = GsubClosureGraph::build(&font).expect("graph build should succeed");
        assert!(graph.may_affect_fea("a"));
        assert!(
            graph.may_affect_fea("b"),
            "CW-300: glyph inside FEA GlyphRange [a - c] must report may_affect_fea = true even if absent at build time"
        );
        assert!(
            !graph.may_affect_fea("z_unrelated"),
            "CW-300: brand-new glyph outside FEA names and ranges must report may_affect_fea = false"
        );
    }

    #[test]
    fn cw303_may_affect_fea_ignores_existing_unreferenced_glyphs_and_comments() {
        let mut font = Font::new();
        for name in ["a", "a.alt", "unused_existing", "comment_only", "gpos_target"] {
            font.glyphs.push(babelfont::Glyph::new(name));
        }
        let mut font_val = serde_json::to_value(&font).unwrap();
        font_val["features"]["features"] = serde_json::json!([
            ["ss01", { "code": "# comment_only is ignored\nsub a by a.alt;", "automatic": false }],
            ["kern", { "code": "pos gpos_target a -20;", "automatic": false }]
        ]);
        let font: Font = serde_json::from_value(font_val).unwrap();

        let graph = GsubClosureGraph::build(&font).expect("graph build should succeed");
        assert!(graph.contains_glyph("unused_existing"));
        assert!(
            !graph.may_affect_fea("unused_existing"),
            "CW-303: existing glyph absent from FEA must report may_affect_fea = false"
        );
        assert!(
            !graph.may_affect_fea("comment_only"),
            "CW-303: glyph mentioned only in FEA comment must report may_affect_fea = false"
        );
        assert!(graph.may_affect_fea("a"));
        assert!(graph.may_affect_fea("a.alt"));
        assert!(
            graph.may_affect_fea("gpos_target"),
            "CW-303: glyph mentioned in GPOS rule must report may_affect_fea = true"
        );
    }
}
