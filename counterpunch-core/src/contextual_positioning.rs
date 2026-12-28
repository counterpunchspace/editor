//! Contextual positioning rules: read them out of OpenType feature code, match
//! them against shaped glyph runs, and edit them in place.
//!
//! Feature code is the only storage. A rule is any `pos` line with marked
//! glyphs, context, and inline values. Amounts that differ between stations are
//! Glyphs number values (`$name`), kept in the font’s and the stations’
//! `format_specific`, so the code itself never changes when a station’s amount
//! does. Every edit is a surgical replacement of the statement concerned:
//! comments, spacing and unrelated code stay byte-identical.

use crate::error::{CoreError, CoreResult};
use crate::layer::FontLayer;
use babelfont::GlyphCategory;
use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};

pub const NUMBER_NAMES_KEY: &str = "com.schriftgestalt.Glyphs.numberNames";
pub const NUMBER_VALUES_KEY: &str = "com.schriftgestalt.Glyphs.numberValues";
const AUTOMATIC_MARKER: &str = "# Automatic Code";
const EXAMPLE_PREFIX: &str = "# Example";
const KERNING_GROUP_PREFIX: &str = "# Kerning group ";
/// GPOS features that text gets without being switched on.
const POSITIONING_FEATURES: [&str; 6] = ["kern", "mark", "mkmk", "dist", "abvm", "blwm"];

// ── Tokens ───────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Word,
    Class,
    Number,
    Dollar,
    Text,
    Punct(u8),
}

#[derive(Debug, Clone, Copy)]
struct Token {
    kind: Kind,
    start: usize,
    end: usize,
}

fn is_name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-') || b >= 0x80
}

fn tokenize(code: &str) -> Vec<Token> {
    let bytes = code.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        let start = i;
        let kind = match b {
            _ if b.is_ascii_whitespace() => {
                i += 1;
                continue;
            }
            b'#' => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            b'"' => {
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    i += 1;
                }
                i = (i + 1).min(bytes.len());
                Kind::Text
            }
            b'@' => {
                i += 1;
                while i < bytes.len() && is_name_byte(bytes[i]) {
                    i += 1;
                }
                Kind::Class
            }
            b'$' => {
                i += 1;
                if bytes.get(i) == Some(&b'{') {
                    while i < bytes.len() && bytes[i] != b'}' {
                        i += 1;
                    }
                    i = (i + 1).min(bytes.len());
                } else {
                    while i < bytes.len()
                        && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_')
                    {
                        i += 1;
                    }
                }
                Kind::Dollar
            }
            b'0'..=b'9' => {
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'.') {
                    i += 1;
                }
                Kind::Number
            }
            b'-' if bytes.get(i + 1).is_some_and(u8::is_ascii_digit) => {
                i += 1;
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                Kind::Number
            }
            b'-' => {
                i += 1;
                Kind::Punct(b'-')
            }
            _ if is_name_byte(b) || b == b'\\' => {
                i += 1;
                while i < bytes.len() && is_name_byte(bytes[i]) {
                    i += 1;
                }
                Kind::Word
            }
            _ => {
                i += 1;
                Kind::Punct(b)
            }
        };
        tokens.push(Token { kind, start, end: i });
    }
    tokens
}

// ── Public shape of a rule ───────────────────────────────────────────────────

/// One number inside a value record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Amount {
    Literal { value: f64 },
    /// A Glyphs number value, without its `$`.
    Number { name: String },
    /// Anything else, such as `(wght=200:-10 wght=800:-40)`. Not editable.
    Other { code: String },
}

impl Amount {
    fn zero() -> Self {
        Amount::Literal { value: 0.0 }
    }

    fn to_fea(&self) -> String {
        match self {
            Amount::Literal { value } => format!("{}", value.round() as i64),
            Amount::Number { name } => format!("${name}"),
            Amount::Other { code } => code.clone(),
        }
    }
}

/// How far a marked glyph moves: x/y placement and x/y advance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleValue {
    /// xPlacement, yPlacement, xAdvance, yAdvance.
    pub amounts: [Amount; 4],
    /// Name of the `valueRecordDef` the statement refers to.
    pub record: Option<String>,
    /// Written as one number, the advance. Tells a kerning amount of zero from
    /// a move of zero (`<0 0 0 0>`).
    pub advance_only: bool,
}

impl RuleValue {
    fn zero(advance_only: bool) -> Self {
        RuleValue {
            amounts: std::array::from_fn(|_| Amount::zero()),
            record: None,
            advance_only,
        }
    }

    /// The same slot with new amounts. Kerning set back to zero stays kerning.
    fn with_amounts(&self, amounts: [Amount; 4]) -> Self {
        let kerns = self.advance_only || self.amounts[2] != Amount::zero();
        let is_zero = amounts.iter().all(|amount| *amount == Amount::zero());
        RuleValue { amounts, record: None, advance_only: kerns && is_zero }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SlotRole {
    Before,
    Marked,
    After,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleSlot {
    pub role: SlotRole,
    /// The slot as written: a glyph name, `@class`, or `[…]`.
    pub code: String,
    /// Name of the class when the slot is exactly one class.
    pub class_name: Option<String>,
    pub glyphs: Vec<String>,
    pub value: Option<RuleValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BetweenMarks {
    /// Marks the rule does not name are skipped.
    LookPast,
    /// Any mark in between keeps the rule from applying.
    Stop,
    /// The lookup names the marks that count.
    Custom { glyphs: Vec<String>, code: String },
}

/// A mark filter shows a rule every copy of the marks it names. To look past
/// one that stands on another letter, the rule needs a line of its own for it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnignoredMarks {
    pub code: String,
    /// The rule has these lines, but not for its outermost letters.
    pub is_limited: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleExample {
    pub text: String,
    /// Features beyond the default ones the example needs, such as `ss01`.
    pub features: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositioningRule {
    pub id: String,
    /// Index into the font’s features, or `None` when a prefix holds the feature.
    pub feature_index: Option<usize>,
    pub feature_tag: String,
    pub prefix_name: Option<String>,
    pub lookup: String,
    /// Zero-based line of the statement in its code block.
    pub line: usize,
    pub code: String,
    pub slots: Vec<RuleSlot>,
    /// `ignore pos` statements ahead of the rule in the same lookup.
    pub exceptions: Vec<Vec<RuleSlot>>,
    pub between: BetweenMarks,
    /// Marks that still keep the rule from applying although `between` says
    /// that marks are looked past; `None` when it is true of all marks.
    pub unignored: Option<UnignoredMarks>,
    pub example: Option<RuleExample>,
    /// Why the rule cannot be edited on canvas; `None` when it can.
    pub read_only_reason: Option<String>,
    /// Automatic mark attachment runs later and replaces this rule’s moves.
    pub overridden_by_automatic: bool,
    /// Ids of the other rules that share at least one amount with this one.
    pub shared_with: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositioningRules {
    pub rules: Vec<PositioningRule>,
    /// Number name → value per station id.
    pub numbers: IndexMap<String, IndexMap<String, f64>>,
    /// Class name → the kerning group it was made from.
    pub kerning_groups: IndexMap<String, KerningGroupRef>,
}

/// One place in a glyph run where a rule applies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleHit {
    pub rule_id: String,
    pub run: usize,
    /// Glyph index in the run for every slot, in slot order.
    pub glyphs: Vec<usize>,
}

// ── Parsed font code ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
enum BlockRef {
    Prefix(SmolStr),
    Feature(usize, SmolStr),
}

#[derive(Debug, Clone, Default)]
struct Flags {
    span: Option<(usize, usize)>,
    ignore_bases: bool,
    ignore_ligatures: bool,
    ignore_marks: bool,
    filter: Option<(HashSet<SmolStr>, String)>,
}

#[derive(Debug, Clone)]
struct ParsedSlot {
    marked: bool,
    code: String,
    class_name: Option<String>,
    glyphs: Vec<SmolStr>,
    value: Option<RuleValue>,
    /// Span of the value record; empty, right after the glyph, without one.
    value_span: (usize, usize),
}

#[derive(Debug, Clone)]
struct ParsedStatement {
    ignore: bool,
    start: usize,
    end: usize,
    slots: Vec<ParsedSlot>,
    read_only: Option<&'static str>,
}

#[derive(Debug, Clone)]
struct ParsedLookup {
    block: BlockRef,
    /// Tag of the `feature … { }` around it, written out inside a prefix.
    inline_tag: Option<SmolStr>,
    name: SmolStr,
    /// Whole `lookup … { … } …;` span; `None` for statements loose in a feature.
    span: Option<(usize, usize)>,
    /// Offset right after the lookup’s opening brace.
    body_start: usize,
    flags: Flags,
    statements: Vec<ParsedStatement>,
}

/// A `feature … { }` written out inside a prefix. UFO sources keep all their
/// feature code in one file, so there every feature is one of these.
#[derive(Debug, Clone)]
struct InlineFeature {
    prefix: SmolStr,
    tag: SmolStr,
    body: (usize, usize),
}

struct FontCode<'a> {
    layer: &'a FontLayer,
    glyphs: HashSet<SmolStr>,
    classes: HashMap<SmolStr, Vec<SmolStr>>,
    records: HashMap<SmolStr, [Amount; 4]>,
    record_spans: HashMap<SmolStr, (BlockRef, usize, usize)>,
    lookups: Vec<ParsedLookup>,
    inline_features: Vec<InlineFeature>,
    /// Lookup name → the features that call it by name.
    references: HashMap<SmolStr, Vec<(Option<usize>, SmolStr)>>,
    lookup_names: HashSet<SmolStr>,
}

fn blocks(layer: &FontLayer) -> Vec<(BlockRef, &str)> {
    let features = layer.features();
    let prefixes = features
        .prefixes
        .iter()
        .map(|(name, entry)| (BlockRef::Prefix(name.clone()), entry.code.as_str()));
    let tagged = features
        .features
        .iter()
        .enumerate()
        .map(|(i, (tag, entry))| (BlockRef::Feature(i, tag.clone()), entry.code.as_str()));
    prefixes.chain(tagged).collect()
}

fn block_code<'a>(layer: &'a FontLayer, block: &BlockRef) -> &'a str {
    let features = layer.features();
    match block {
        BlockRef::Prefix(name) => features
            .prefixes
            .get(name)
            .map(|entry| entry.code.as_str())
            .unwrap_or(""),
        BlockRef::Feature(index, _) => features
            .features
            .get(*index)
            .map(|(_, entry)| entry.code.as_str())
            .unwrap_or(""),
    }
}

/// Names of glyphs the font has but this layer has not loaded yet.
fn unloaded_names(layer: &FontLayer) -> Vec<SmolStr> {
    let root = layer.root_shared();
    if root.glyph_universe.len() <= root.glyphs.len() {
        return Vec::new();
    }
    root.glyph_universe
        .iter()
        .filter(|name| !root.glyph_index.contains_key(*name))
        .cloned()
        .collect()
}

fn is_mark(layer: &FontLayer, name: &str) -> bool {
    layer
        .get_glyph(name)
        .is_some_and(|glyph| glyph.category == GlyphCategory::Mark)
}

struct Cursor<'a> {
    code: &'a str,
    tokens: &'a [Token],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn peek(&self) -> Option<Token> {
        self.tokens.get(self.pos).copied()
    }
    fn text(&self, token: Token) -> &'a str {
        &self.code[token.start..token.end]
    }
    fn peek_text(&self) -> &'a str {
        self.peek().map(|t| self.text(t)).unwrap_or("")
    }
    fn next(&mut self) -> Option<Token> {
        let token = self.peek();
        self.pos += usize::from(token.is_some());
        token
    }
    fn eat(&mut self, punct: u8) -> bool {
        let hit = self.peek().is_some_and(|t| t.kind == Kind::Punct(punct));
        self.pos += usize::from(hit);
        hit
    }
}

impl<'a> FontCode<'a> {
    fn parse(layer: &'a FontLayer) -> Self {
        let mut font = FontCode {
            layer,
            glyphs: layer
                .glyph_order()
                .into_iter()
                .chain(unloaded_names(layer))
                .collect(),
            classes: HashMap::new(),
            records: HashMap::new(),
            record_spans: HashMap::new(),
            lookups: Vec::new(),
            inline_features: Vec::new(),
            references: HashMap::new(),
            lookup_names: HashSet::new(),
        };
        let features = layer.features();
        // Classes may name classes listed after them, so resolve until stable.
        for _ in 0..4 {
            let mut changed = false;
            for (name, entry) in &features.classes {
                let tokens = tokenize(&entry.code);
                let mut cursor = Cursor { code: &entry.code, tokens: &tokens, pos: 0 };
                let members = font.class_members(&mut cursor);
                if font.classes.get(name) != Some(&members) {
                    font.classes.insert(name.clone(), members);
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        for (block, code) in blocks(layer) {
            if matches!(&block, BlockRef::Feature(_, tag) if !POSITIONING_FEATURES.contains(&tag.as_str()))
            {
                continue;
            }
            font.parse_block(block, code);
        }
        font
    }

    fn push_member(&self, name: &str, out: &mut IndexSet<SmolStr>) {
        let name = name.trim_start_matches('\\');
        if self.glyphs.contains(name) {
            out.insert(SmolStr::new(name));
            return;
        }
        for (at, _) in name.match_indices('-') {
            if self.glyphs.contains(&name[..at]) && self.glyphs.contains(&name[at + 1..]) {
                push_range(&name[..at], &name[at + 1..], out);
                return;
            }
        }
        out.insert(SmolStr::new(name));
    }

    /// Members up to a closing `]` or the end of the tokens.
    fn class_members(&self, cursor: &mut Cursor) -> Vec<SmolStr> {
        let mut out: IndexSet<SmolStr> = IndexSet::new();
        while let Some(token) = cursor.next() {
            match token.kind {
                Kind::Punct(b']') => break,
                Kind::Word => {
                    let first = cursor.text(token);
                    let dash = cursor.peek().is_some_and(|t| t.kind == Kind::Punct(b'-'));
                    let last = cursor.tokens.get(cursor.pos + 1).copied();
                    if let (true, Some(last)) = (dash, last.filter(|t| t.kind == Kind::Word)) {
                        push_range(first, cursor.text(last), &mut out);
                        cursor.pos += 2;
                    } else {
                        self.push_member(first, &mut out);
                    }
                }
                Kind::Class => {
                    if let Some(members) = self.classes.get(&cursor.text(token)[1..]) {
                        out.extend(members.iter().cloned());
                    }
                }
                _ => {}
            }
        }
        out.into_iter().collect()
    }

    fn amount(&self, cursor: &mut Cursor) -> Option<Amount> {
        let token = cursor.next()?;
        let text = cursor.text(token);
        match token.kind {
            Kind::Number => text.parse().ok().map(|value| Amount::Literal { value }),
            Kind::Dollar if !text.starts_with("${") => {
                Some(Amount::Number { name: text[1..].to_string() })
            }
            Kind::Dollar => Some(Amount::Other { code: text.to_string() }),
            Kind::Punct(b'(') => {
                while let Some(next) = cursor.next() {
                    if next.kind == Kind::Punct(b')') {
                        return Some(Amount::Other {
                            code: cursor.code[token.start..next.end].to_string(),
                        });
                    }
                }
                None
            }
            _ => None,
        }
    }

    /// `<x y xAdvance yAdvance>`, `<xAdvance>`, `<NAME>`, `<NULL>` or a bare
    /// advance. `Err` for anything that is not a value record, such as anchors.
    fn value(&self, cursor: &mut Cursor) -> Result<Option<RuleValue>, ()> {
        let Some(token) = cursor.peek() else { return Ok(None) };
        let advance_only = |amount| [Amount::zero(), Amount::zero(), amount, Amount::zero()];
        match token.kind {
            Kind::Number | Kind::Dollar | Kind::Punct(b'(') => {
                let amount = self.amount(cursor).ok_or(())?;
                Ok(Some(RuleValue {
                    amounts: advance_only(amount),
                    record: None,
                    advance_only: true,
                }))
            }
            Kind::Punct(b'<') => {
                cursor.pos += 1;
                if cursor.peek().is_some_and(|t| t.kind == Kind::Word) {
                    let name = cursor.peek_text().to_string();
                    cursor.pos += 1;
                    if !cursor.eat(b'>') {
                        return Err(());
                    }
                    let amounts = if name == "NULL" {
                        std::array::from_fn(|_| Amount::zero())
                    } else {
                        self.records.get(name.as_str()).cloned().ok_or(())?
                    };
                    return Ok(Some(RuleValue {
                        amounts,
                        record: (name != "NULL").then_some(name),
                        advance_only: false,
                    }));
                }
                let mut amounts = Vec::new();
                while !cursor.eat(b'>') {
                    amounts.push(self.amount(cursor).ok_or(())?);
                }
                let single = amounts.len() == 1;
                let amounts = match amounts.len() {
                    1 => advance_only(amounts.remove(0)),
                    4 => amounts.try_into().map_err(|_| ())?,
                    _ => return Err(()),
                };
                Ok(Some(RuleValue { amounts, record: None, advance_only: single }))
            }
            _ => Ok(None),
        }
    }

    /// Parse the glyph pattern between `pos` and `;`. `None` when the statement
    /// is not a contextual one this module understands.
    fn pattern(&self, cursor: &mut Cursor, end: usize) -> Option<(Vec<ParsedSlot>, Option<&'static str>)> {
        let mut slots: Vec<ParsedSlot> = Vec::new();
        let mut read_only = None;
        while cursor.pos < end {
            let token = cursor.next()?;
            let text = cursor.text(token);
            let (code_end, class_name, glyphs) = match token.kind {
                Kind::Punct(b'[') => {
                    let glyphs = self.class_members(cursor);
                    let close = cursor.tokens[cursor.pos.checked_sub(1)?];
                    (close.end, None, glyphs)
                }
                Kind::Class => (
                    token.end,
                    Some(text[1..].to_string()),
                    self.classes.get(&text[1..]).cloned().unwrap_or_default(),
                ),
                Kind::Word if text == "lookup" => {
                    cursor.next()?;
                    read_only = Some("This rule runs another lookup. Edit it in the feature code.");
                    continue;
                }
                Kind::Word => {
                    let mut out = IndexSet::new();
                    self.push_member(text, &mut out);
                    (token.end, None, out.into_iter().collect())
                }
                _ => return None,
            };
            let code = cursor.code[token.start..code_end].to_string();
            let marked = cursor.eat(b'\'');
            let glyph_end = if marked { cursor.tokens[cursor.pos - 1].end } else { code_end };
            let value_start = cursor.pos;
            let value = self.value(cursor).ok()?;
            let value_span = match cursor.pos > value_start {
                true => (cursor.tokens[value_start].start, cursor.tokens[cursor.pos - 1].end),
                false => (glyph_end, glyph_end),
            };
            slots.push(ParsedSlot { marked, code, class_name, glyphs, value, value_span });
        }
        let first = slots.iter().position(|slot| slot.marked)?;
        let last = slots.iter().rposition(|slot| slot.marked)?;
        if slots[first..=last].iter().any(|slot| !slot.marked) {
            return None;
        }
        Some((slots, read_only))
    }

    fn lookup_flags(&self, cursor: &mut Cursor, end: usize) -> Flags {
        let mut flags = Flags::default();
        while cursor.pos < end {
            let Some(token) = cursor.next() else { break };
            match cursor.text(token) {
                "IgnoreBaseGlyphs" => flags.ignore_bases = true,
                "IgnoreLigatures" => flags.ignore_ligatures = true,
                "IgnoreMarks" => flags.ignore_marks = true,
                "UseMarkFilteringSet" | "MarkAttachmentType" => {
                    let start = cursor.pos;
                    let Some(open) = cursor.next() else { break };
                    let members = if open.kind == Kind::Punct(b'[') {
                        self.class_members(cursor)
                    } else {
                        self.classes
                            .get(cursor.text(open).trim_start_matches('@'))
                            .cloned()
                            .unwrap_or_default()
                    };
                    let code = cursor.code
                        [cursor.tokens[start].start..cursor.tokens[cursor.pos - 1].end]
                        .to_string();
                    flags.filter = Some((members.into_iter().collect(), code));
                }
                text if token.kind == Kind::Number => {
                    let bits: u32 = text.parse().unwrap_or(0);
                    flags.ignore_bases = bits & 2 != 0;
                    flags.ignore_ligatures = bits & 4 != 0;
                    flags.ignore_marks = bits & 8 != 0;
                }
                _ => {}
            }
        }
        flags
    }

    fn parse_block(&mut self, block: BlockRef, code: &str) {
        enum Scope {
            Lookup(usize),
            Feature(usize),
            Other,
        }
        let tokens = tokenize(code);
        let mut cursor = Cursor { code, tokens: &tokens, pos: 0 };
        let mut scopes: Vec<Scope> = Vec::new();
        let mut loose_flags = Flags::default();
        let mut loose: Option<usize> = None;
        while let Some(first) = cursor.peek() {
            if first.kind == Kind::Punct(b'}') {
                cursor.pos += 1;
                let mut end = first.end;
                while let Some(token) = cursor.next() {
                    end = token.end;
                    if token.kind == Kind::Punct(b';') {
                        break;
                    }
                }
                match scopes.pop() {
                    Some(Scope::Lookup(index)) => {
                        if let Some(span) = self.lookups[index].span.as_mut() {
                            span.1 = end;
                        }
                    }
                    Some(Scope::Feature(index)) => {
                        self.inline_features[index].body.1 = first.start;
                        loose_flags = Flags::default();
                        loose = None;
                    }
                    _ => {}
                }
                continue;
            }
            // One statement: up to `;`, or up to the `{` that opens a block.
            let begin = cursor.pos;
            let mut stop = begin;
            while tokens
                .get(stop)
                .is_some_and(|t| !matches!(t.kind, Kind::Punct(b';' | b'{' | b'}')))
            {
                stop += 1;
            }
            let end = tokens.get(stop).map(|t| t.end).unwrap_or(code.len());
            let opens = tokens.get(stop).is_some_and(|t| t.kind == Kind::Punct(b'{'));
            let closes = tokens.get(stop).is_some_and(|t| t.kind == Kind::Punct(b'}'));
            let word = cursor.text(first);
            cursor.pos = begin + 1;
            let inline_tag = scopes.iter().rev().find_map(|scope| match scope {
                Scope::Feature(index) => Some(self.inline_features[*index].tag.clone()),
                _ => None,
            });
            if opens {
                if word == "lookup" {
                    let name = SmolStr::new(cursor.peek_text());
                    self.lookup_names.insert(name.clone());
                    scopes.push(Scope::Lookup(self.lookups.len()));
                    self.lookups.push(ParsedLookup {
                        block: block.clone(),
                        inline_tag,
                        name,
                        span: Some((first.start, end)),
                        body_start: end,
                        flags: Flags::default(),
                        statements: Vec::new(),
                    });
                    loose = None;
                } else if let ("feature", BlockRef::Prefix(prefix)) = (word, &block) {
                    scopes.push(Scope::Feature(self.inline_features.len()));
                    self.inline_features.push(InlineFeature {
                        prefix: prefix.clone(),
                        tag: SmolStr::new(cursor.peek_text()),
                        body: (end, code.len()),
                    });
                    loose_flags = Flags::default();
                    loose = None;
                } else {
                    scopes.push(Scope::Other);
                }
                cursor.pos = stop + 1;
                continue;
            }
            let current = scopes.iter().rev().find_map(|scope| match scope {
                Scope::Lookup(index) => Some(*index),
                _ => None,
            });
            match word {
                "lookup" => {
                    let name = SmolStr::new(cursor.peek_text());
                    let caller = match &block {
                        BlockRef::Feature(index, tag) => Some((Some(*index), tag.clone())),
                        BlockRef::Prefix(_) => inline_tag
                            .filter(|tag| POSITIONING_FEATURES.contains(&tag.as_str()))
                            .map(|tag| (None, tag)),
                    };
                    if let Some(caller) = caller {
                        self.references.entry(name).or_default().push(caller);
                    }
                    loose = None;
                }
                "lookupflag" => {
                    let mut flags = self.lookup_flags(&mut cursor, stop);
                    flags.span = Some((first.start, end));
                    match current {
                        Some(index) => self.lookups[index].flags = flags,
                        None => {
                            loose_flags = flags;
                            loose = None;
                        }
                    }
                }
                "valueRecordDef" => {
                    if let Ok(Some(value)) = self.value(&mut cursor) {
                        let name = SmolStr::new(cursor.peek_text());
                        self.record_spans
                            .insert(name.clone(), (block.clone(), first.start, end));
                        self.records.insert(name, value.amounts);
                    }
                }
                "pos" | "position" | "ignore" => {
                    let ignore = word == "ignore";
                    if ignore {
                        let what = cursor.next().map(|t| cursor.text(t));
                        if !matches!(what, Some("pos" | "position")) {
                            cursor.pos = stop + 1;
                            continue;
                        }
                    }
                    if let Some((slots, read_only)) = self.pattern(&mut cursor, stop) {
                        let has_value = slots.iter().any(|slot| slot.value.is_some());
                        if ignore || has_value || read_only.is_some() {
                            let index = current.or(loose).unwrap_or_else(|| {
                                self.lookups.push(ParsedLookup {
                                    block: block.clone(),
                                    inline_tag: inline_tag.clone(),
                                    name: SmolStr::default(),
                                    span: None,
                                    body_start: first.start,
                                    flags: loose_flags.clone(),
                                    statements: Vec::new(),
                                });
                                self.lookups.len() - 1
                            });
                            if current.is_none() {
                                loose = Some(index);
                            }
                            self.lookups[index].statements.push(ParsedStatement {
                                ignore,
                                start: first.start,
                                end,
                                slots,
                                read_only,
                            });
                        }
                    }
                }
                _ if first.kind == Kind::Class && cursor.eat(b'=') => {
                    let members = if cursor.eat(b'[') {
                        self.class_members(&mut cursor)
                    } else {
                        self.classes
                            .get(cursor.peek_text().trim_start_matches('@'))
                            .cloned()
                            .unwrap_or_default()
                    };
                    self.classes.insert(SmolStr::new(&word[1..]), members);
                }
                _ => {}
            }
            cursor.pos = if closes { stop } else { stop + 1 };
        }
    }

    fn skips(&self, flags: &Flags, name: &SmolStr) -> bool {
        match self.layer.get_glyph(name).map(|glyph| &glyph.category) {
            Some(GlyphCategory::Mark) => {
                flags.ignore_marks
                    || flags
                        .filter
                        .as_ref()
                        .is_some_and(|(members, _)| !members.contains(name))
            }
            Some(GlyphCategory::Ligature) => flags.ignore_ligatures,
            Some(GlyphCategory::Base) => flags.ignore_bases,
            _ => false,
        }
    }

    fn feature_of(&self, lookup: &ParsedLookup) -> Option<(Option<usize>, SmolStr)> {
        match (&lookup.block, &lookup.inline_tag) {
            (BlockRef::Feature(index, tag), _) => Some((Some(*index), tag.clone())),
            (BlockRef::Prefix(_), Some(tag))
                if POSITIONING_FEATURES.contains(&tag.as_str()) =>
            {
                Some((None, tag.clone()))
            }
            (BlockRef::Prefix(_), _) => self
                .references
                .get(&lookup.name)
                .and_then(|tags| tags.first())
                .cloned(),
        }
    }
}

fn push_range(first: &str, last: &str, out: &mut IndexSet<SmolStr>) {
    let common = first
        .bytes()
        .zip(last.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    let tail = first
        .bytes()
        .rev()
        .zip(last.bytes().rev())
        .take_while(|(a, b)| a == b)
        .count()
        .min(first.len().min(last.len()) - common);
    let (from, to) = (&first[common..first.len() - tail], &last[common..last.len() - tail]);
    let (prefix, suffix) = (&first[..common], &first[first.len() - tail..]);
    if let (Ok(a), Ok(b)) = (from.parse::<u32>(), to.parse::<u32>()) {
        let width = from.len();
        out.extend((a..=b).map(|n| SmolStr::new(format!("{prefix}{n:0width$}{suffix}"))));
    } else if let ([a], [b]) = (from.as_bytes(), to.as_bytes()) {
        out.extend((*a..=*b).map(|c| SmolStr::new(format!("{prefix}{}{suffix}", c as char))));
    } else {
        out.insert(SmolStr::new(first));
        out.insert(SmolStr::new(last));
    }
}

// ── Reading rules ────────────────────────────────────────────────────────────

fn number_names(layer: &FontLayer) -> Vec<String> {
    layer
        .format_specific()
        .get(NUMBER_NAMES_KEY)
        .and_then(|value| value.as_array())
        .map(|names| {
            names
                .iter()
                .map(|name| name.as_str().unwrap_or("").to_string())
                .collect()
        })
        .unwrap_or_default()
}

fn station_numbers(station: &babelfont::Master, count: usize) -> Vec<f64> {
    let mut values: Vec<f64> = station
        .format_specific
        .get(NUMBER_VALUES_KEY)
        .and_then(|value| value.as_array())
        .map(|values| values.iter().map(|v| v.as_f64().unwrap_or(0.0)).collect())
        .unwrap_or_default();
    values.resize(count.max(values.len()), 0.0);
    values
}

fn parse_example(line: &str) -> Option<RuleExample> {
    let rest = line.trim().strip_prefix(EXAMPLE_PREFIX)?.trim_start();
    let (features, text) = match rest.strip_prefix('(') {
        Some(inner) => {
            let (list, tail) = inner.split_once(')')?;
            (
                list.split([',', ' '])
                    .map(|tag| tag.trim().trim_start_matches('+').to_string())
                    .filter(|tag| !tag.is_empty())
                    .collect(),
                tail,
            )
        }
        None => (Vec::new(), rest),
    };
    let text = text.trim_start().strip_prefix(':')?.trim();
    (!text.is_empty()).then(|| RuleExample { text: text.to_string(), features })
}

/// Span of the `# Example:` line that belongs to a statement: the nearest one
/// above it, else the first one in its lookup.
fn example_span(code: &str, from: usize, statement: usize, to: usize) -> Option<(usize, usize)> {
    let mut found: Option<(usize, usize)> = None;
    let mut offset = from;
    for line in code[from..to].split('\n') {
        if parse_example(line).is_some() && (offset < statement || found.is_none()) {
            let indent = line.len() - line.trim_start().len();
            found = Some((offset + indent, offset + line.trim_end().len()));
        }
        offset += line.len() + 1;
    }
    found
}

/// Where the comments that belong to a loose statement start: the comment
/// lines directly above it.
fn loose_comment_start(code: &str, statement: usize) -> usize {
    let mut start = code[..statement].rfind('\n').map(|at| at + 1).unwrap_or(0);
    while start > 0 {
        let previous = code[..start - 1].rfind('\n').map(|at| at + 1).unwrap_or(0);
        let line = code[previous..start - 1].trim();
        if !line.starts_with('#') || line.starts_with(AUTOMATIC_MARKER) {
            break;
        }
        start = previous;
    }
    start
}

fn rule_slots(slots: &[ParsedSlot]) -> Vec<RuleSlot> {
    let first = slots.iter().position(|slot| slot.marked).unwrap_or(0);
    slots
        .iter()
        .enumerate()
        .map(|(index, slot)| RuleSlot {
            role: match (slot.marked, index < first) {
                (true, _) => SlotRole::Marked,
                (false, true) => SlotRole::Before,
                (false, false) => SlotRole::After,
            },
            code: slot.code.clone(),
            class_name: slot.class_name.clone(),
            glyphs: slot.glyphs.iter().map(|g| g.to_string()).collect(),
            value: slot.value.clone(),
        })
        .collect()
}

fn shared_names(rule: &PositioningRule) -> HashSet<String> {
    rule.slots
        .iter()
        .filter_map(|slot| slot.value.as_ref())
        .flat_map(|value| {
            let numbers = value.amounts.iter().filter_map(|amount| match amount {
                Amount::Number { name } => Some(format!("${name}")),
                _ => None,
            });
            numbers.chain(value.record.clone()).collect::<Vec<_>>()
        })
        .collect()
}

/// Most lines a rule is written in to look past the marks it names itself.
const MAX_LINES: usize = 9;

/// The marks a lookup’s filter lets through.
#[derive(Debug, Clone)]
struct Marks {
    /// As a slot of a rule: a name, `@class`, or `[…]`.
    code: String,
    glyphs: Vec<SmolStr>,
    /// The glyphs of every name and class in `code`. Those of one class count
    /// as alternatives: a letter carries one of them at a time.
    parts: Vec<Vec<SmolStr>>,
}

impl Marks {
    /// Reads the names and classes of a mark filter that has `glyphs`.
    fn parse(font: &FontCode, code: &str, glyphs: Vec<SmolStr>) -> Self {
        let inner = code.trim().trim_start_matches('[').trim_end_matches(']').trim();
        let words: Vec<&str> = inner.split_whitespace().collect();
        let parts = words
            .iter()
            .map(|word| match word.strip_prefix('@') {
                Some(class) => font.classes.get(class).cloned(),
                None => font.glyphs.contains(*word).then(|| vec![SmolStr::new(word)]),
            })
            .collect::<Option<Vec<_>>>()
            .unwrap_or_else(|| vec![glyphs.clone()]);
        let code = if words.len() > 1 { format!("[{inner}]") } else { inner.to_string() };
        Marks { code, glyphs, parts }
    }

    fn cover(&self, slot: &ParsedSlot) -> bool {
        !slot.glyphs.is_empty() && slot.glyphs.iter().all(|name| self.glyphs.contains(name))
    }
}

/// One `pos` line of a rule.
#[derive(Debug, Clone)]
struct Line {
    slots: Vec<ParsedSlot>,
    /// Index in `slots` for every slot of the rule.
    places: Vec<usize>,
}

/// The lines that make a rule look past `marks` where it does not name them:
/// the rule itself, then one for every way such marks can stand in between.
/// The flag is true when there would be too many, and the letters farthest
/// from the glyphs that move go without.
fn rule_lines(slots: &[ParsedSlot], marks: &Marks) -> (Vec<Line>, bool) {
    let first = slots.iter().position(|slot| slot.marked).unwrap_or(0);
    let last = slots.iter().rposition(|slot| slot.marked).unwrap_or(first);
    // A letter carries one such mark, or two when there are different ones.
    let room = marks.parts.len().min(2);
    // For every letter with its marks: the ways to add marks, as slot indices
    // to add one before, and how far it is from the glyphs that move.
    let mut letters: Vec<(usize, Vec<Vec<usize>>)> = Vec::new();
    let mut start = 0;
    while start < slots.len() {
        let mut end = start + 1;
        while end < slots.len() && marks.cover(&slots[end]) {
            end += 1;
        }
        let own: Vec<usize> = (start..end).filter(|i| marks.cover(&slots[*i])).collect();
        let free = room.saturating_sub(own.len());
        let is_last = end == slots.len();
        let mover = own.iter().copied().find(|i| slots[*i].marked);
        let mut ways = vec![vec![]];
        if let Some(mover) = mover {
            let is_named = |part: &Vec<SmolStr>| {
                part.iter().any(|name| own.iter().any(|i| slots[*i].glyphs.contains(name)))
            };
            if free > 0 && !marks.parts.iter().all(is_named) {
                if mover > start {
                    ways.push(vec![mover]);
                }
                if !is_last {
                    ways.push(vec![end]);
                }
            }
        } else if !is_last {
            ways.extend((1..=free).map(|count| vec![end; count]));
        }
        if ways.len() > 1 {
            let distance = first.saturating_sub(end - 1) + start.saturating_sub(last);
            letters.push((distance, ways));
        }
        start = end;
    }
    letters.sort_by_key(|(distance, _)| *distance);
    let mut combined: Vec<Vec<usize>> = vec![vec![]];
    let mut is_limited = false;
    for (_, ways) in letters {
        if combined.len() * ways.len() > MAX_LINES {
            is_limited = true;
            break;
        }
        combined = combined
            .iter()
            .flat_map(|known| ways.iter().map(|way| [&known[..], &way[..]].concat()))
            .collect();
    }
    combined.sort_by_key(Vec::len);
    let lines = combined
        .into_iter()
        .map(|added| {
            let mut line = Line { slots: Vec::new(), places: Vec::new() };
            for (index, slot) in slots.iter().enumerate() {
                for _ in added.iter().filter(|at| **at == index) {
                    line.slots.push(ParsedSlot {
                        marked: index > first && index <= last,
                        class_name: marks.code.strip_prefix('@').map(str::to_string),
                        code: marks.code.clone(),
                        glyphs: marks.glyphs.clone(),
                        value: None,
                        value_span: (0, 0),
                    });
                }
                line.places.push(line.slots.len());
                line.slots.push(slot.clone());
            }
            line
        })
        .collect();
    (lines, is_limited)
}

/// Whether two lines do the same, however their glyphs are listed.
fn is_same_line(a: &[ParsedSlot], b: &[ParsedSlot]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(a, b)| {
            a.marked == b.marked
                && a.value == b.value
                && a.glyphs.iter().collect::<HashSet<_>>() == b.glyphs.iter().collect()
        })
}

/// A rule’s statements in the lookup, first to last, with the index in each
/// for every slot of the rule.
type RuleStatements = Vec<(usize, Vec<usize>)>;

/// Finds the statements that together are one rule, and what each rule does
/// not look past. The key is the statement that names no marks to look past.
/// An empty line keeps statements apart, such as a rule for one of these marks
/// that still has the same amounts.
fn joined_statements(
    code: &str,
    lookup: &ParsedLookup,
    marks: &Marks,
) -> HashMap<usize, (RuleStatements, Option<UnignoredMarks>)> {
    let statements = &lookup.statements;
    let mut order: Vec<usize> = (0..statements.len())
        .filter(|i| !statements[*i].ignore && statements[*i].read_only.is_none())
        .collect();
    order.sort_by_key(|i| statements[*i].slots.len());
    let is_apart = |at: usize| {
        let gap = &code[statements[at - 1].end..statements[at].start];
        let lines: Vec<&str> = gap.split('\n').collect();
        lines.len() > 2 && lines[1..lines.len() - 1].iter().any(|line| line.trim().is_empty())
    };
    let mut taken: HashSet<usize> = HashSet::new();
    let mut found = HashMap::new();
    for own in order {
        if taken.contains(&own) {
            continue;
        }
        let (lines, is_limited) = rule_lines(&statements[own].slots, marks);
        let count = lines.len();
        let block = ((own + 1).saturating_sub(count)..=own).find_map(|start| {
            (start..start + count)
                .map(|at| {
                    let statement = statements.get(at)?;
                    if statement.ignore || taken.contains(&at) || (at > start && is_apart(at)) {
                        return None;
                    }
                    let line = lines.iter().find(|l| is_same_line(&l.slots, &statement.slots))?;
                    Some((at, line.places.clone()))
                })
                .collect::<Option<RuleStatements>>()
        });
        let is_whole = block.is_some();
        let block =
            block.unwrap_or_else(|| vec![(own, (0..statements[own].slots.len()).collect())]);
        taken.extend(block.iter().map(|(at, _)| *at));
        let unignored = (!is_whole || is_limited)
            .then(|| UnignoredMarks { code: marks.code.clone(), is_limited: is_whole });
        found.insert(own, (block, unignored));
    }
    found
}

struct Located {
    lookup: usize,
    statement: usize,
    /// Every line of the rule, `statement` included.
    lines: RuleStatements,
}

fn collect(font: &FontCode) -> (Vec<PositioningRule>, Vec<Located>) {
    let mut rules: Vec<PositioningRule> = Vec::new();
    let mut located = Vec::new();
    let mut ordinals: HashMap<String, usize> = HashMap::new();
    for (lookup_index, lookup) in font.lookups.iter().enumerate() {
        let code = block_code(font.layer, &lookup.block);
        let feature = font.feature_of(lookup);
        // A lookup no positioning feature uses never runs.
        let Some((feature_index, tag)) = feature else { continue };
        let owner = match &lookup.block {
            BlockRef::Prefix(name) => format!("p:{name}"),
            BlockRef::Feature(index, _) => format!("f:{index}"),
        };
        // A mark filter holds marks only, so what it shares with the rule is marks.
        let named: HashSet<&SmolStr> = lookup
            .statements
            .iter()
            .flat_map(|statement| statement.slots.iter().flat_map(|slot| slot.glyphs.iter()))
            .collect();
        let between = match &lookup.flags {
            flags if flags.ignore_marks => BetweenMarks::LookPast,
            Flags { filter: Some((members, _)), .. }
                if members.iter().all(|member| named.contains(member)) =>
            {
                BetweenMarks::LookPast
            }
            Flags { filter: Some((members, code)), .. } => {
                let mut glyphs: Vec<String> = members.iter().map(|m| m.to_string()).collect();
                glyphs.sort();
                BetweenMarks::Custom { glyphs, code: code.clone() }
            }
            _ => BetweenMarks::Stop,
        };
        let body_end = lookup.span.map(|span| span.1).unwrap_or(code.len());
        // Automatic code belongs to the feature block its marker stands in.
        let marker = match &lookup.block {
            BlockRef::Feature(..) => code.find(AUTOMATIC_MARKER),
            BlockRef::Prefix(prefix) => font
                .inline_features
                .iter()
                .find(|inline| {
                    inline.prefix == *prefix
                        && (inline.body.0..inline.body.1).contains(&lookup.body_start)
                })
                .and_then(|inline| {
                    let found = code[inline.body.0..inline.body.1].find(AUTOMATIC_MARKER)?;
                    Some(inline.body.0 + found)
                }),
        };
        let mut joined = match (&between, &lookup.flags.filter) {
            (BetweenMarks::LookPast, Some((members, filter))) if !lookup.flags.ignore_marks => {
                let mut glyphs: Vec<SmolStr> = members.iter().cloned().collect();
                glyphs.sort();
                joined_statements(code, lookup, &Marks::parse(font, filter, glyphs))
            }
            _ => HashMap::new(),
        };
        let further_lines: HashSet<usize> = joined
            .iter()
            .flat_map(|(own, (lines, _))| {
                lines.iter().map(|(at, _)| *at).filter(move |at| at != own)
            })
            .collect();
        let mut exceptions = Vec::new();
        for (statement_index, statement) in lookup.statements.iter().enumerate() {
            if further_lines.contains(&statement_index) {
                continue;
            }
            let (lines, unignored) = joined.remove(&statement_index).unwrap_or_else(|| {
                (vec![(statement_index, (0..statement.slots.len()).collect())], None)
            });
            let slots = rule_slots(&statement.slots);
            if statement.ignore {
                exceptions.push(slots);
                continue;
            }
            let key = format!("{owner}:{}", lookup.name);
            let ordinal = ordinals.entry(key.clone()).or_insert(0);
            let id = format!("{key}:{ordinal}");
            *ordinal += 1;
            let from = match lookup.span {
                Some(_) => lookup.body_start,
                None => loose_comment_start(code, statement.start),
            };
            let to = if lookup.span.is_some() { body_end } else { statement.start };
            let example = example_span(code, from, statement.start, to)
                .and_then(|(start, end)| parse_example(&code[start..end]));
            let moves_marks = statement
                .slots
                .iter()
                .filter(|slot| slot.value.is_some())
                .any(|slot| {
                    slot.glyphs.iter().any(|name| {
                        is_mark(font.layer, name)
                            || lookup
                                .flags
                                .filter
                                .as_ref()
                                .is_some_and(|(members, _)| members.contains(name))
                    })
                });
            let overridden_by_automatic = moves_marks
                && (tag == "kern"
                    || (matches!(tag.as_str(), "mark" | "mkmk")
                        && marker.is_some_and(|at| at > statement.start)));
            let unsupported = statement.slots.iter().any(|slot| {
                slot.value.as_ref().is_some_and(|value| {
                    value.amounts.iter().any(|a| matches!(a, Amount::Other { .. }))
                })
            });
            rules.push(PositioningRule {
                id,
                feature_index,
                feature_tag: tag.to_string(),
                prefix_name: match &lookup.block {
                    BlockRef::Prefix(name) => Some(name.to_string()),
                    BlockRef::Feature(..) => None,
                },
                lookup: lookup.name.to_string(),
                line: code[..statement.start].matches('\n').count(),
                code: lines
                    .iter()
                    .map(|(at, _)| &lookup.statements[*at])
                    .map(|line| &code[line.start..line.end])
                    .collect::<Vec<_>>()
                    .join("\n"),
                slots,
                exceptions: exceptions.clone(),
                between: between.clone(),
                unignored,
                example,
                read_only_reason: statement
                    .read_only
                    .or(unsupported.then_some(
                        "This rule’s amount is a formula. Edit it in the feature code.",
                    ))
                    .map(str::to_string),
                overridden_by_automatic,
                shared_with: Vec::new(),
            });
            located.push(Located { lookup: lookup_index, statement: statement_index, lines });
        }
    }
    let names: Vec<HashSet<String>> = rules.iter().map(shared_names).collect();
    let ids: Vec<String> = rules.iter().map(|rule| rule.id.clone()).collect();
    for (index, rule) in rules.iter_mut().enumerate() {
        rule.shared_with = (0..ids.len())
            .filter(|other| *other != index && !names[index].is_disjoint(&names[*other]))
            .map(|other| ids[other].clone())
            .collect();
    }
    (rules, located)
}

/// All contextual positioning rules in the font’s feature code.
pub fn list_rules(layer: &FontLayer) -> PositioningRules {
    let font = FontCode::parse(layer);
    let (rules, _) = collect(&font);
    let names = number_names(layer);
    let mut numbers: IndexMap<String, IndexMap<String, f64>> =
        names.iter().map(|name| (name.clone(), IndexMap::new())).collect();
    for station in layer.stations() {
        for (name, value) in names.iter().zip(station_numbers(station, names.len())) {
            numbers[name.as_str()].insert(station.id.clone(), value);
        }
    }
    PositioningRules { rules, numbers, kerning_groups: kerning_group_classes(layer) }
}

// ── Matching ─────────────────────────────────────────────────────────────────

/// Glyph index of every slot when `statement` matches with its first marked
/// glyph at `at`; the way HarfBuzz matches a chaining context.
/// Feature classes a glyph is in, smallest first, as (name, member count).
pub fn classes_with_glyph(layer: &FontLayer, glyph: &str) -> Vec<(String, usize)> {
    let mut found: Vec<(String, usize)> = FontCode::parse(layer)
        .classes
        .iter()
        .filter(|(_, members)| members.iter().any(|name| name == glyph))
        .map(|(name, members)| (name.to_string(), members.len()))
        .collect();
    found.sort_by(|a, b| (a.1, &a.0).cmp(&(b.1, &b.0)));
    found
}

fn match_at(
    statement: &ParsedStatement,
    run: &[SmolStr],
    skipped: &[bool],
    at: usize,
) -> Option<Vec<usize>> {
    let first = statement.slots.iter().position(|slot| slot.marked)?;
    let mut hit = vec![0; statement.slots.len()];
    let mut index = at;
    for (offset, slot) in statement.slots[first..].iter().enumerate() {
        if offset > 0 {
            index += 1;
            while *skipped.get(index)? {
                index += 1;
            }
        }
        if !slot.glyphs.contains(run.get(index)?) {
            return None;
        }
        hit[first + offset] = index;
    }
    let mut index = at;
    for (position, slot) in statement.slots[..first].iter().enumerate().rev() {
        index = index.checked_sub(1)?;
        while skipped[index] {
            index = index.checked_sub(1)?;
        }
        if !slot.glyphs.contains(&run[index]) {
            return None;
        }
        hit[position] = index;
    }
    Some(hit)
}

fn match_parsed(
    font: &FontCode,
    rules: &[PositioningRule],
    located: &[Located],
    runs: &[Vec<SmolStr>],
) -> Vec<RuleHit> {
    let ids: HashMap<(usize, usize), (&str, &[usize])> = located
        .iter()
        .zip(rules)
        .flat_map(|(at, rule)| {
            at.lines.iter().map(|(statement, places)| {
                ((at.lookup, *statement), (rule.id.as_str(), &places[..]))
            })
        })
        .collect();
    let used: HashSet<usize> = located.iter().map(|at| at.lookup).collect();
    let mut hits = Vec::new();
    for (run_index, run) in runs.iter().enumerate() {
        for (lookup_index, lookup) in font.lookups.iter().enumerate() {
            if !used.contains(&lookup_index) {
                continue;
            }
            let skipped: Vec<bool> =
                run.iter().map(|name| font.skips(&lookup.flags, name)).collect();
            let mut at = 0;
            while at < run.len() {
                let found = (!skipped[at])
                    .then(|| {
                        lookup.statements.iter().enumerate().find_map(|(index, statement)| {
                            match_at(statement, run, &skipped, at).map(|glyphs| (index, glyphs))
                        })
                    })
                    .flatten();
                let Some((index, glyphs)) = found else {
                    at += 1;
                    continue;
                };
                let statement = &lookup.statements[index];
                let last = statement.slots.iter().rposition(|slot| slot.marked).unwrap_or(0);
                at = glyphs[last] + 1;
                if let Some((id, places)) = ids.get(&(lookup_index, index)) {
                    let glyphs = places.iter().map(|place| glyphs[*place]).collect();
                    hits.push(RuleHit { rule_id: id.to_string(), run: run_index, glyphs });
                }
            }
        }
    }
    hits
}

/// Every place where a rule applies in `runs`: glyph names in logical order,
/// one list per shaping run.
pub fn match_rules(layer: &FontLayer, runs: &[Vec<SmolStr>]) -> Vec<RuleHit> {
    let font = FontCode::parse(layer);
    let (rules, located) = collect(&font);
    match_parsed(&font, &rules, &located, runs)
}

// ── Editing rules ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuleKind {
    /// Moves marks: `mkmk`, after the automatic code.
    Marks,
    /// Contextual kerning: `kern`, before the automatic code.
    Kerning,
    /// Moves letters and leaves their neighbours in place: `kern`, like
    /// kerning, because many apps apply `mkmk` to marks only.
    Placement,
}

impl RuleKind {
    fn feature(self) -> &'static str {
        match self {
            RuleKind::Marks => "mkmk",
            RuleKind::Kerning | RuleKind::Placement => "kern",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KerningSide {
    First,
    Second,
}

impl KerningSide {
    fn name(self) -> &'static str {
        match self {
            KerningSide::First => "first",
            KerningSide::Second => "second",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KerningGroupRef {
    pub side: KerningSide,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotSpec {
    /// Glyph names and `@classes`, separated by spaces.
    #[serde(default)]
    pub code: String,
    /// Use a kerning group instead of `code`; its class is created if needed.
    #[serde(default)]
    pub kerning_group: Option<KerningGroupRef>,
    #[serde(default)]
    pub moves: bool,
    /// Slot of the existing rule whose value this slot keeps.
    #[serde(default)]
    pub from: Option<usize>,
}

/// Amounts for one slot at one station, in font units. `None` leaves a
/// component as it is.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueEdit {
    pub slot: usize,
    pub station_id: String,
    pub amounts: [Option<f64>; 4],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverrideSlot {
    pub glyph: SmolStr,
    /// Slot of the existing rule; `None` for a mark that rule looks past.
    #[serde(default)]
    pub from: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RuleEdit {
    Create {
        kind: RuleKind,
        #[serde(default)]
        lookup: Option<String>,
        slots: Vec<SlotSpec>,
        /// Skip marks the rule does not name.
        look_past_marks: bool,
        #[serde(default)]
        example: Option<RuleExample>,
        #[serde(default)]
        value: Option<ValueEdit>,
    },
    /// A rule for single glyphs an existing rule covers. It goes ahead of that
    /// rule in the same lookup, so it applies instead of it, and starts with
    /// the same amounts.
    CreateOverride {
        rule_id: String,
        /// One glyph per slot of the existing rule, and any marks between them
        /// that the new rule names in addition.
        slots: Vec<OverrideSlot>,
        #[serde(default)]
        example: Option<RuleExample>,
    },
    SetValue {
        rule_id: String,
        value: ValueEdit,
        /// Detach from amounts other rules share.
        #[serde(default)]
        only_this_rule: bool,
    },
    SetSlots {
        rule_id: String,
        slots: Vec<SlotSpec>,
    },
    SetBetween {
        rule_id: String,
        look_past_marks: bool,
    },
    SetExample {
        rule_id: String,
        example: Option<RuleExample>,
    },
    Delete {
        rule_id: String,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeatureCodeEdit {
    pub index: usize,
    pub tag: String,
    pub code: String,
    /// The feature is new and goes in at `index`.
    pub insert: bool,
}

/// Everything an edit changes, as whole values the model can record.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditPlan {
    pub classes: IndexMap<String, String>,
    pub prefixes: IndexMap<String, String>,
    pub features: Vec<FeatureCodeEdit>,
    pub number_names: Option<Vec<String>>,
    /// Station id → all of its number values.
    pub number_values: IndexMap<String, Vec<f64>>,
    /// The rule edited or created; `None` after a deletion.
    pub rule_id: Option<String>,
    /// Glyphs to load before this edit can be planned. The rest is empty then.
    pub needs_glyphs: Vec<String>,
}

fn invalid(message: impl Into<String>) -> CoreError {
    CoreError::InvalidArgument(message.into())
}

fn identifier(raw: &str) -> String {
    let mut out: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    while out.contains("__") {
        out = out.replace("__", "_");
    }
    let out = out.trim_matches('_').to_string();
    match out.chars().next() {
        Some(c) if c.is_ascii_digit() => format!("n{out}"),
        Some(_) => out,
        None => "rule".to_string(),
    }
}

fn unique(base: &str, taken: impl Fn(&str) -> bool) -> String {
    if !taken(base) {
        return base.to_string();
    }
    (2..)
        .map(|n| format!("{base}_{n}"))
        .find(|name| !taken(name))
        .unwrap_or_default()
}

/// Extend a span over its whole line when nothing else is on it.
fn whole_line(code: &str, (start, end): (usize, usize)) -> (usize, usize) {
    let line_start = code[..start].rfind('\n').map(|at| at + 1).unwrap_or(0);
    let line_end = code[end..].find('\n').map(|at| end + at);
    let blank = code[line_start..start].trim().is_empty()
        && code[end..line_end.unwrap_or(code.len())].trim().is_empty();
    match (blank, line_end) {
        (true, Some(line_end)) => (line_start, line_end + 1),
        (true, None) => (line_start.saturating_sub(1), code.len()),
        _ => (start, end),
    }
}

fn indent_at(code: &str, offset: usize) -> &str {
    let line = &code[code[..offset].rfind('\n').map(|at| at + 1).unwrap_or(0)..offset];
    &line[..line.len() - line.trim_start().len()]
}

/// How the number for each amount of a value record is named.
const AMOUNT_SUFFIX: [&str; 4] = ["x", "y", "kern", "y_advance"];

/// A rule as it is to stand in its lookup.
struct Draft {
    slots: Vec<ParsedSlot>,
    /// The statements it is written in so far; none for a new rule.
    statements: Vec<usize>,
    /// Looks past marks it names itself too, which takes further lines.
    looks_past: bool,
    is_changed: bool,
}

struct Editor<'a> {
    font: FontCode<'a>,
    names: Vec<String>,
    names_changed: bool,
    values: IndexMap<String, Vec<f64>>,
    changed_stations: HashSet<String>,
    replacements: Vec<(BlockRef, usize, usize, String)>,
    new_feature: Option<(String, String)>,
    classes: IndexMap<String, String>,
    /// Glyphs whose category an edit asked for but which are not loaded.
    unloaded: RefCell<IndexSet<String>>,
}

impl<'a> Editor<'a> {
    fn is_mark(&self, name: &str) -> bool {
        if self.font.layer.get_glyph(name).is_none() && self.font.glyphs.contains(name) {
            self.unloaded.borrow_mut().insert(name.to_string());
        }
        is_mark(self.font.layer, name)
    }

    fn new(layer: &'a FontLayer) -> Self {
        let names = number_names(layer);
        let values = layer
            .stations()
            .iter()
            .map(|station| (station.id.clone(), station_numbers(station, names.len())))
            .collect();
        Editor {
            font: FontCode::parse(layer),
            names,
            names_changed: false,
            values,
            changed_stations: HashSet::new(),
            replacements: Vec::new(),
            new_feature: None,
            classes: IndexMap::new(),
            unloaded: RefCell::default(),
        }
    }

    fn set_number(&mut self, index: usize, station_id: &str, value: f64) -> CoreResult<()> {
        let values = self
            .values
            .get_mut(station_id)
            .ok_or_else(|| CoreError::StationNotFound(station_id.to_string()))?;
        if values.len() <= index {
            values.resize(index + 1, 0.0);
        }
        if values[index] != value {
            values[index] = value;
            self.changed_stations.insert(station_id.to_string());
        }
        Ok(())
    }

    /// Add a number that has `initial(station)` everywhere but at `station_id`.
    fn add_number(
        &mut self,
        base: &str,
        initial: &Amount,
        station_id: &str,
        value: f64,
    ) -> CoreResult<Amount> {
        if !self.values.contains_key(station_id) {
            return Err(CoreError::StationNotFound(station_id.to_string()));
        }
        // One station needs no number value: the amount is the same everywhere.
        if self.values.len() == 1 {
            return Ok(Amount::Literal { value });
        }
        let source = match initial {
            Amount::Number { name } => self.names.iter().position(|n| n == name),
            _ => None,
        };
        let name = unique(&identifier(base), |name| self.names.iter().any(|n| n == name));
        let index = self.names.len();
        self.names.push(name.clone());
        self.names_changed = true;
        for (station, values) in &mut self.values {
            let start = match initial {
                Amount::Literal { value } => *value,
                _ => source.and_then(|i| values.get(i).copied()).unwrap_or(0.0),
            };
            values.resize(index, 0.0);
            values.push(if station == station_id { value } else { start });
            self.changed_stations.insert(station.clone());
        }
        Ok(Amount::Number { name })
    }

    /// The same amounts at every station, but not shared with any other rule.
    fn copy_amounts(&mut self, current: &[Amount; 4], base: &str) -> CoreResult<[Amount; 4]> {
        let mut next = current.clone();
        let Some(station) = self.values.keys().next().cloned() else { return Ok(next) };
        // The advance first, as in `edit_amounts`.
        for axis in [2, 0, 1, 3] {
            let Amount::Number { name } = &current[axis] else { continue };
            let mut done = [2, 0, 1].into_iter().take_while(|other| *other != axis);
            if let Some(same) = done.find(|other| current[*other] == current[axis]) {
                next[axis] = next[same].clone();
                continue;
            }
            let value = self
                .names
                .iter()
                .position(|n| n == name)
                .and_then(|index| self.values[&station].get(index).copied())
                .unwrap_or(0.0);
            let base = format!("{base}_{}", AMOUNT_SUFFIX[axis]);
            next[axis] = self.add_number(&base, &current[axis], &station, value)?;
        }
        Ok(next)
    }

    /// New amounts for a slot. `shared` keeps numbers in place.
    fn edit_amounts(
        &mut self,
        current: &[Amount; 4],
        edit: &ValueEdit,
        base: &str,
        shared: bool,
    ) -> CoreResult<[Amount; 4]> {
        let mut next = current.clone();
        let mut created: Vec<(Amount, f64, Amount)> = Vec::new();
        // The advance first, so that kerning that also shifts (right to left)
        // names its one number after the kerning.
        for axis in [2, 0, 1, 3] {
            let Some(value) = edit.amounts[axis].map(f64::round) else { continue };
            let before = &current[axis];
            if let Amount::Other { .. } = before {
                return Err(invalid("This amount is a formula. Edit it in the feature code."));
            }
            if matches!(before, Amount::Literal { value: old } if *old == value) {
                continue;
            }
            if let (Amount::Number { name }, true) = (before, shared) {
                let index = match self.names.iter().position(|n| n == name) {
                    Some(index) => index,
                    None => {
                        self.names.push(name.clone());
                        self.names_changed = true;
                        self.names.len() - 1
                    }
                };
                self.set_number(index, &edit.station_id, value)?;
                continue;
            }
            if let Some((_, _, amount)) =
                created.iter().find(|(from, v, _)| from == before && *v == value)
            {
                next[axis] = amount.clone();
                continue;
            }
            let amount = self.add_number(
                &format!("{base}_{}", AMOUNT_SUFFIX[axis]),
                before,
                &edit.station_id,
                value,
            )?;
            created.push((before.clone(), value, amount.clone()));
            next[axis] = amount;
        }
        Ok(next)
    }

    /// Turn what the user typed for a slot into feature code.
    fn slot_code(&mut self, spec: &SlotSpec, old: &[ParsedSlot]) -> CoreResult<(String, Vec<SmolStr>)> {
        if let Some(group) = &spec.kerning_group {
            let class = self.kerning_group_class(group)?;
            return Ok((format!("@{}", class.0), class.1));
        }
        let code = spec.code.trim();
        if let Some(slot) = spec.from.and_then(|index| old.get(index)) {
            if code.is_empty() || code == slot.code {
                return Ok((slot.code.clone(), slot.glyphs.clone()));
            }
        }
        let inner = code.strip_prefix('[').and_then(|c| c.strip_suffix(']')).unwrap_or(code);
        let mut words: Vec<&str> = inner.split([' ', '\n', '\t', ',']).filter(|w| !w.is_empty()).collect();
        words.dedup();
        let mut members: IndexSet<SmolStr> = IndexSet::new();
        for word in &words {
            if let Some(name) = word.strip_prefix('@') {
                let class = self
                    .font
                    .classes
                    .get(name)
                    .ok_or_else(|| invalid(format!("There is no class “@{name}”.")))?;
                members.extend(class.iter().cloned());
            } else if self.font.glyphs.contains(*word) {
                members.insert(SmolStr::new(*word));
            } else {
                return Err(invalid(format!("There is no glyph “{word}”.")));
            }
        }
        if members.is_empty() {
            return Err(invalid("Name at least one glyph or class."));
        }
        let glyphs: Vec<SmolStr> = members.iter().cloned().collect();
        if let [word] = words[..] {
            return Ok((word.to_string(), glyphs));
        }
        // The same set as a class the font already has: use the class.
        let class = self
            .font
            .layer
            .features()
            .classes
            .keys()
            .find(|name| {
                self.font.classes.get(*name).is_some_and(|class| {
                    class.len() == members.len() && class.iter().all(|m| members.contains(m))
                })
            });
        Ok(match class {
            Some(name) => (format!("@{name}"), glyphs),
            None => (format!("[{}]", words.join(" ")), glyphs),
        })
    }

    fn kerning_group_class(&mut self, group: &KerningGroupRef) -> CoreResult<(String, Vec<SmolStr>)> {
        let layer = self.font.layer;
        let groups = match group.side {
            KerningSide::First => layer.first_kern_groups(),
            KerningSide::Second => layer.second_kern_groups(),
        };
        let bare = group.name.trim_start_matches('@');
        let members = groups
            .get(bare)
            .filter(|members| !members.is_empty())
            .ok_or_else(|| invalid(format!("There is no kerning group “{bare}”.")))?
            .clone();
        let header = format!("{KERNING_GROUP_PREFIX}{} {bare}", group.side.name());
        let existing = layer
            .features()
            .classes
            .iter()
            .find(|(_, entry)| entry.code.lines().next().map(str::trim) == Some(header.as_str()))
            .map(|(name, _)| name.to_string());
        let in_prefix = layer.features().prefixes.values().find_map(|entry| {
            group_classes_in(&entry.code)
                .into_iter()
                .find(|(_, start, end)| {
                    entry.code[*start..*end].lines().next().map(str::trim) == Some(header.as_str())
                })
                .map(|(name, ..)| name.to_string())
        });
        if let (None, Some(name)) = (&existing, in_prefix) {
            return Ok((name, members));
        }
        let name = existing.unwrap_or_else(|| {
            unique(&format!("kern_{}_{}", group.side.name(), identifier(bare)), |name| {
                self.font.classes.contains_key(name) || self.classes.contains_key(name)
            })
        });
        self.classes.insert(name.clone(), kerning_class_code(&header, &members));
        Ok((name, members))
    }

    /// The statement `pos …;` for `slots`, with the values they carry over.
    fn statement(
        &mut self,
        slots: &[SlotSpec],
        old: &[ParsedSlot],
    ) -> CoreResult<(String, Vec<ParsedSlot>)> {
        let first = slots.iter().position(|slot| slot.moves);
        let last = slots.iter().rposition(|slot| slot.moves);
        let (Some(first), Some(last)) = (first, last) else {
            return Err(invalid("At least one glyph has to move."));
        };
        if slots.len() < 2 {
            return Err(invalid("A rule needs at least one glyph before or after the ones it moves."));
        }
        let mut parsed = Vec::new();
        for (index, spec) in slots.iter().enumerate() {
            let (code, glyphs) = self.slot_code(spec, old)?;
            let marked = (first..=last).contains(&index);
            let kept = spec.from.and_then(|from| old.get(from)).and_then(|slot| slot.value.clone());
            let value = spec.moves.then(|| {
                kept.unwrap_or_else(|| RuleValue::zero(false))
            });
            parsed.push(ParsedSlot {
                marked,
                class_name: code.strip_prefix('@').map(str::to_string),
                code,
                glyphs,
                value,
                value_span: (0, 0),
            });
        }
        Ok((statement_code(&parsed), parsed))
    }

    /// The `lookupflag` that skips every mark the slots do not name, and the
    /// marks they do name.
    fn look_past<'s>(
        &self,
        slots: impl Iterator<Item = &'s ParsedSlot>,
    ) -> (String, Option<Marks>) {
        let mut parts: IndexMap<String, Vec<&SmolStr>> = IndexMap::new();
        let mut named: IndexSet<SmolStr> = IndexSet::new();
        for slot in slots {
            let marks: Vec<&SmolStr> =
                slot.glyphs.iter().filter(|name| self.is_mark(name)).collect();
            if marks.is_empty() {
                continue;
            }
            named.extend(marks.iter().map(|name| (*name).clone()));
            if marks.len() == slot.glyphs.len() {
                let code = slot.code.trim_start_matches('[').trim_end_matches(']');
                parts.insert(code.to_string(), marks);
            } else {
                parts.extend(marks.iter().map(|m| (m.to_string(), vec![*m])));
            }
        }
        if parts.is_empty() {
            return ("lookupflag IgnoreMarks;".to_string(), None);
        }
        // What a class already has need not be named beside it.
        let codes: Vec<&str> = parts
            .iter()
            .filter(|(code, marks)| {
                !parts.iter().any(|(other, more)| {
                    other != *code
                        && more.len() > marks.len()
                        && marks.iter().all(|mark| more.contains(mark))
                })
            })
            .map(|(code, _)| code.as_str())
            .collect();
        let list = codes.join(" ");
        let set = match list.starts_with('@') && !list.contains(' ') {
            true => list.clone(),
            false => format!("[{list}]"),
        };
        let marks = Marks::parse(&self.font, &list, named.into_iter().collect());
        (format!("lookupflag UseMarkFilteringSet {set};"), Some(marks))
    }

    /// Bring a lookup’s flag and lines in step with its rules. Returns the
    /// lines of the new one among them.
    fn write_rules(
        &mut self,
        lookup: &ParsedLookup,
        rules: &[Draft],
        looks_past: bool,
    ) -> CoreResult<Vec<String>> {
        let mut marks = None;
        if looks_past {
            let ignored = lookup.statements.iter().filter(|statement| statement.ignore);
            let slots = ignored
                .flat_map(|statement| statement.slots.iter())
                .chain(rules.iter().flat_map(|rule| rule.slots.iter()));
            let (flag, named) = self.look_past(slots);
            let is_set = match (&named, &lookup.flags.filter) {
                (None, _) => lookup.flags.ignore_marks,
                (Some(named), Some((members, _))) => {
                    !lookup.flags.ignore_marks
                        && named.glyphs.iter().collect::<HashSet<_>>() == members.iter().collect()
                }
                _ => false,
            };
            if !is_set {
                self.write_flag(lookup, Some(flag))?;
            }
            marks = named;
        }
        let code = block_code(self.font.layer, &lookup.block);
        let mut new = Vec::new();
        for rule in rules {
            let lines: Vec<Vec<ParsedSlot>> = match &marks {
                Some(marks) if rule.looks_past => {
                    rule_lines(&rule.slots, marks).0.into_iter().map(|line| line.slots).collect()
                }
                _ => vec![rule.slots.clone()],
            };
            let text: Vec<String> = lines.iter().map(|slots| statement_code(slots)).collect();
            let old: Vec<&ParsedStatement> =
                rule.statements.iter().map(|at| &lookup.statements[*at]).collect();
            let Some((first, others)) = old.split_first() else {
                new = text;
                continue;
            };
            let is_written = !rule.is_changed
                && old.len() == lines.len()
                && old.iter().all(|old| lines.iter().any(|new| is_same_line(new, &old.slots)));
            if is_written {
                continue;
            }
            let indent = indent_at(code, first.start);
            let text = text.join(&format!("\n{indent}"));
            self.replacements.push((lookup.block.clone(), first.start, first.end, text));
            for other in others {
                let (start, end) = whole_line(code, (other.start, other.end));
                self.replacements.push((lookup.block.clone(), start, end, String::new()));
            }
        }
        Ok(new)
    }

    /// Let a filter that names marks no rule names also see those of `slots`.
    fn add_to_filter(
        &mut self,
        lookup: &ParsedLookup,
        between: &BetweenMarks,
        slots: &[ParsedSlot],
    ) -> CoreResult<()> {
        let BetweenMarks::Custom { glyphs, code } = between else { return Ok(()) };
        let missing: IndexSet<&str> = slots
            .iter()
            .flat_map(|slot| slot.glyphs.iter())
            .filter(|name| self.is_mark(name))
            .map(SmolStr::as_str)
            .filter(|name| !glyphs.iter().any(|g| g == name))
            .collect();
        if missing.is_empty() {
            return Ok(());
        }
        let list: Vec<&str> = missing.into_iter().collect();
        let known = code.trim_start_matches('[').trim_end_matches(']');
        let flag = format!("lookupflag UseMarkFilteringSet [{known} {}];", list.join(" "));
        self.write_flag(lookup, Some(flag))
    }

    fn write_flag(&mut self, lookup: &ParsedLookup, flag: Option<String>) -> CoreResult<()> {
        if lookup.span.is_none() {
            return Err(invalid(
                "This rule is not in a lookup of its own. Edit how it treats marks in the feature code.",
            ));
        }
        let code = block_code(self.font.layer, &lookup.block);
        match (lookup.flags.span, flag) {
            (Some((start, end)), Some(flag)) if code[start..end] != flag => {
                self.replacements.push((lookup.block.clone(), start, end, flag));
            }
            (Some(span), None) => {
                let (start, end) = whole_line(code, span);
                self.replacements.push((lookup.block.clone(), start, end, String::new()));
            }
            (None, Some(flag)) => {
                let indent = lookup
                    .statements
                    .first()
                    .map(|statement| indent_at(code, statement.start))
                    .unwrap_or("    ");
                let at = lookup.body_start;
                self.replacements
                    .push((lookup.block.clone(), at, at, format!("\n{indent}{flag}")));
            }
            _ => {}
        }
        Ok(())
    }

    fn finish(self, rule_id: Option<String>) -> EditPlan {
        let layer = self.font.layer;
        let mut plan = EditPlan {
            rule_id,
            needs_glyphs: self.unloaded.into_inner().into_iter().collect(),
            ..EditPlan::default()
        };
        let mut codes: Vec<(BlockRef, String)> = Vec::new();
        let mut replacements = self.replacements;
        replacements.sort_by(|a, b| (b.1, b.2).cmp(&(a.1, a.2)));
        for (block, start, end, text) in replacements {
            let position = codes.iter().position(|(b, _)| *b == block).unwrap_or_else(|| {
                codes.push((block.clone(), block_code(layer, &block).to_string()));
                codes.len() - 1
            });
            codes[position].1.replace_range(start..end, &text);
        }
        for (block, code) in codes {
            if code == block_code(layer, &block) {
                continue;
            }
            match block {
                BlockRef::Prefix(name) => {
                    plan.prefixes.insert(name.to_string(), code);
                }
                BlockRef::Feature(index, tag) => plan.features.push(FeatureCodeEdit {
                    index,
                    tag: tag.to_string(),
                    code,
                    insert: false,
                }),
            }
        }
        if let Some((tag, code)) = self.new_feature {
            plan.features.push(FeatureCodeEdit {
                index: layer.features().features.len(),
                tag,
                code,
                insert: true,
            });
        }
        for (name, code) in self.classes {
            let current = layer.features().classes.get(name.as_str());
            if current.map(|entry| entry.code.as_str()) != Some(code.as_str()) {
                plan.classes.insert(name, code);
            }
        }
        if self.names_changed {
            plan.number_names = Some(self.names);
        }
        for (station, values) in self.values {
            if self.changed_stations.contains(&station) {
                plan.number_values.insert(station, values);
            }
        }
        plan
    }
}

fn kerning_class_code(header: &str, members: &[SmolStr]) -> String {
    format!("{header}\n{}", join_names(members))
}

fn join_names(names: &[SmolStr]) -> String {
    let list: Vec<&str> = names.iter().map(SmolStr::as_str).collect();
    list.join(" ")
}

fn value_code(value: &RuleValue) -> String {
    match &value.record {
        Some(name) => format!("<{name}>"),
        None if value.advance_only => value.amounts[2].to_fea(),
        None => {
            let parts: Vec<String> = value.amounts.iter().map(Amount::to_fea).collect();
            format!("<{}>", parts.join(" "))
        }
    }
}

fn statement_code(slots: &[ParsedSlot]) -> String {
    let mut out = String::from("pos");
    for slot in slots {
        out.push(' ');
        out.push_str(&slot.code);
        if slot.marked {
            out.push('\'');
        }
        if let Some(value) = &slot.value {
            out.push(' ');
            out.push_str(&value_code(value));
        }
    }
    out.push(';');
    out
}

fn example_line(example: &RuleExample) -> String {
    let text: String = example.text.split_whitespace().collect::<Vec<_>>().join(" ");
    if example.features.is_empty() {
        format!("{EXAMPLE_PREFIX}: {text}")
    } else {
        format!("{EXAMPLE_PREFIX} ({}): {text}", example.features.join(", "))
    }
}

/// Where a new rule goes in a feature: kerning ahead of the automatic code,
/// mark moves behind it, and always ahead of the first `script` or `language`
/// statement there, so that the rule serves every writing script.
fn insertion_point(code: &str, kind: RuleKind) -> usize {
    let marker = code.find(AUTOMATIC_MARKER);
    let (from, to) = match (kind, marker) {
        (RuleKind::Marks, Some(at)) => {
            (code[at..].find('\n').map(|n| at + n + 1).unwrap_or(code.len()), code.len())
        }
        (RuleKind::Marks, None) => (0, code.len()),
        (_, Some(at)) => (0, code[..at].rfind('\n').map(|n| n + 1).unwrap_or(0)),
        (_, None) => (0, 0),
    };
    let mut depth = 0;
    for token in tokenize(code) {
        match token.kind {
            Kind::Punct(b'{') => depth += 1,
            Kind::Punct(b'}') => depth -= 1,
            Kind::Word
                if depth == 0
                    && (from..to).contains(&token.start)
                    && matches!(&code[token.start..token.end], "script" | "language") =>
            {
                return token.start;
            }
            _ => {}
        }
    }
    to
}

/// How often `$name` occurs in the font’s feature code.
fn number_uses(layer: &FontLayer, name: &str) -> usize {
    let features = layer.features();
    let codes = blocks(layer)
        .into_iter()
        .map(|(_, code)| code)
        .chain(features.classes.values().map(|entry| entry.code.as_str()));
    codes.map(|code| uses_in(code, name)).sum()
}

fn uses_in(code: &str, name: &str) -> usize {
    let needle = format!("${name}");
    tokenize(code)
        .into_iter()
        .filter(|token| {
            let text = &code[token.start..token.end];
            token.kind == Kind::Dollar
                && (text == needle || (text.starts_with("${") && text.contains(name)))
        })
        .count()
}

/// Work out what an edit changes, without changing the font.
pub fn plan_edit(layer: &FontLayer, edit: &RuleEdit) -> CoreResult<EditPlan> {
    let plan = plan_loaded_edit(layer, edit)?;
    Ok(match plan.needs_glyphs.is_empty() {
        true => plan,
        false => EditPlan { needs_glyphs: plan.needs_glyphs, ..EditPlan::default() },
    })
}

fn plan_loaded_edit(layer: &FontLayer, edit: &RuleEdit) -> CoreResult<EditPlan> {
    let mut editor = Editor::new(layer);
    if let RuleEdit::Create { kind, lookup, slots, look_past_marks, example, value } = edit {
        return plan_create(
            editor,
            *kind,
            lookup.as_deref(),
            slots,
            *look_past_marks,
            example.as_ref(),
            value.as_ref(),
        );
    }
    let (RuleEdit::CreateOverride { rule_id, .. }
    | RuleEdit::SetValue { rule_id, .. }
    | RuleEdit::SetSlots { rule_id, .. }
    | RuleEdit::SetBetween { rule_id, .. }
    | RuleEdit::SetExample { rule_id, .. }
    | RuleEdit::Delete { rule_id }) = edit
    else {
        unreachable!("creation is handled above")
    };
    let (rules, located) = collect(&editor.font);
    let index = rules
        .iter()
        .position(|rule| rule.id == *rule_id)
        .ok_or_else(|| invalid("This rule is no longer in the feature code."))?;
    let rule = &rules[index];
    let lookup = editor.font.lookups[located[index].lookup].clone();
    let statement = lookup.statements[located[index].statement].clone();
    let code = block_code(layer, &lookup.block);
    let read_only = rule.read_only_reason.as_deref();
    if let (Some(reason), true) = (
        read_only,
        matches!(
            edit,
            RuleEdit::CreateOverride { .. } | RuleEdit::SetValue { .. } | RuleEdit::SetSlots { .. }
        ),
    ) {
        return Err(invalid(reason));
    }
    let base = if lookup.name.is_empty() {
        default_lookup_name(&statement.slots)
    } else {
        lookup.name.to_string()
    };
    // Every rule of the lookup; they share its flag, so one can affect all.
    let mut drafts: Vec<Draft> = Vec::new();
    let mut own = 0;
    for (at, (place, other)) in located.iter().zip(&rules).enumerate() {
        if place.lookup != located[index].lookup {
            continue;
        }
        if at == index {
            own = drafts.len();
        }
        drafts.push(Draft {
            slots: lookup.statements[place.statement].slots.clone(),
            statements: place.lines.iter().map(|(at, _)| *at).collect(),
            looks_past: other.read_only_reason.is_none()
                && other.unignored.as_ref().is_none_or(|marks| marks.is_limited),
            is_changed: false,
        });
    }
    let looks_past = matches!(rule.between, BetweenMarks::LookPast);
    let mut remaining = Some(rule_id.clone());
    match edit {
        RuleEdit::Create { .. } => {}
        RuleEdit::CreateOverride { slots: named, example, .. } => {
            let kept: Vec<usize> = named.iter().filter_map(|slot| slot.from).collect();
            let covered = kept.iter().copied().eq(0..statement.slots.len())
                && named.iter().all(|slot| match slot.from {
                    Some(from) => statement.slots[from].glyphs.contains(&slot.glyph),
                    None => editor.is_mark(&slot.glyph) || !editor.unloaded.borrow().is_empty(),
                });
            if !covered {
                return Err(invalid("The existing rule does not cover these glyphs."));
            }
            // The same glyphs stay marked: a lookup only compares rules that
            // start at the same glyph.
            let first = named.iter().position(|s| s.from.is_some_and(|i| statement.slots[i].marked));
            let last = named.iter().rposition(|s| s.from.is_some_and(|i| statement.slots[i].marked));
            let mut slots: Vec<ParsedSlot> = named
                .iter()
                .enumerate()
                .map(|(index, slot)| ParsedSlot {
                    marked: Some(index) >= first && Some(index) <= last,
                    code: slot.glyph.to_string(),
                    class_name: None,
                    glyphs: vec![slot.glyph.clone()],
                    value: slot.from.and_then(|from| statement.slots[from].value.clone()),
                    value_span: (0, 0),
                })
                .collect();
            let base = default_lookup_name(&slots);
            let movers = slots.iter().filter(|slot| slot.value.is_some()).count();
            for (index, slot) in slots.iter_mut().enumerate() {
                let Some(value) = &slot.value else { continue };
                let base = if movers > 1 { format!("{base}_{}", index + 1) } else { base.clone() };
                let amounts = editor.copy_amounts(&value.amounts, &base)?;
                slot.value = Some(RuleValue { amounts, record: None, ..value.clone() });
            }
            let top = &lookup.statements[drafts[own].statements[0]];
            editor.add_to_filter(&lookup, &rule.between, &slots)?;
            drafts.push(Draft {
                slots,
                statements: Vec::new(),
                looks_past: true,
                is_changed: true,
            });
            let lines = editor.write_rules(&lookup, &drafts, looks_past)?;
            let indent = indent_at(code, top.start);
            let mut text = String::new();
            if let Some(example) = example {
                text.push_str(&format!("{}\n{indent}", example_line(example)));
            }
            for line in lines {
                text.push_str(&format!("{line}\n{indent}"));
            }
            if kept.len() < named.len() {
                text.insert(text.len() - indent.len(), '\n');
            }
            let block = lookup.block.clone();
            let at = match lookup.span {
                // The comments above a loose rule stay with it.
                None => {
                    let line = loose_comment_start(code, top.start);
                    let comment = &code[line..top.start];
                    line + comment.len() - comment.trim_start().len()
                }
                Some((_, end)) => {
                    // A rule’s example is the nearest one above it, so the
                    // existing rule takes its own along.
                    let old = example_span(code, lookup.body_start, top.start, end)
                        .filter(|_| example.is_some());
                    if let Some((from, to)) = old {
                        text.push_str(&format!("{}\n{indent}", &code[from..to]));
                        let is_own = from < top.start
                            && !lookup
                                .statements
                                .iter()
                                .any(|other| (from..top.start).contains(&other.start));
                        if is_own {
                            let (from, to) = whole_line(code, (from, to));
                            editor.replacements.push((block.clone(), from, to, String::new()));
                        }
                    }
                    top.start
                }
            };
            editor.replacements.push((block, at, at, text));
        }
        RuleEdit::SetValue { value, only_this_rule, .. } => {
            let slot = statement
                .slots
                .get(value.slot)
                .filter(|slot| slot.marked)
                .ok_or_else(|| invalid("This glyph does not move in the rule."))?;
            let current = slot.value.clone().unwrap_or_else(|| RuleValue::zero(false));
            let shared = !only_this_rule;
            let movers = statement.slots.iter().filter(|slot| slot.value.is_some()).count();
            let base = if movers > 1 { format!("{base}_{}", value.slot + 1) } else { base };
            let amounts = editor.edit_amounts(&current.amounts, value, &base, shared)?;
            if amounts != current.amounts {
                let record = current
                    .record
                    .as_deref()
                    .filter(|_| shared)
                    .and_then(|name| Some((name, editor.font.record_spans.get(name)?.clone())));
                match record {
                    Some((name, (block, start, end))) => {
                        let value = value_code(&current.with_amounts(amounts));
                        editor
                            .replacements
                            .push((block, start, end, format!("valueRecordDef {value} {name};")));
                    }
                    None => {
                        let text = value_code(&current.with_amounts(amounts));
                        for (at, places) in &located[index].lines {
                            let slot = &lookup.statements[*at].slots[places[value.slot]];
                            let (start, end) = slot.value_span;
                            let space = if start == end { " " } else { "" };
                            editor.replacements.push((
                                lookup.block.clone(),
                                start,
                                end,
                                format!("{space}{text}"),
                            ));
                        }
                    }
                }
            }
        }
        RuleEdit::SetSlots { slots, .. } => {
            let (_, parsed) = editor.statement(slots, &statement.slots)?;
            editor.add_to_filter(&lookup, &rule.between, &parsed)?;
            drafts[own].slots = parsed;
            drafts[own].is_changed = true;
            editor.write_rules(&lookup, &drafts, looks_past)?;
        }
        RuleEdit::SetBetween { look_past_marks, .. } => {
            if !look_past_marks {
                editor.write_flag(&lookup, None)?;
            }
            drafts[own].looks_past = read_only.is_none();
            editor.write_rules(&lookup, &drafts, *look_past_marks)?;
        }
        RuleEdit::SetExample { example, .. } => {
            let (from, to) = match lookup.span {
                Some((_, end)) => (lookup.body_start, end),
                None => (loose_comment_start(code, statement.start), statement.start),
            };
            let old = example_span(code, from, statement.start, to);
            let block = lookup.block.clone();
            match (old, example) {
                (Some((start, end)), Some(example)) => {
                    editor.replacements.push((block, start, end, example_line(example)));
                }
                (Some(span), None) => {
                    let (start, end) = whole_line(code, span);
                    editor.replacements.push((block, start, end, String::new()));
                }
                (None, Some(example)) => {
                    let indent = indent_at(code, statement.start);
                    let at = statement.start;
                    let text = format!("{}\n{indent}", example_line(example));
                    editor.replacements.push((block, at, at, text));
                }
                (None, None) => {}
            }
        }
        RuleEdit::Delete { .. } => {
            remaining = None;
            let lines: Vec<&ParsedStatement> = drafts[own]
                .statements
                .iter()
                .map(|at| &lookup.statements[*at])
                .collect();
            let is_only = drafts.len() == 1;
            let mut spans: Vec<(usize, usize)> = match lookup.span {
                Some(span) if is_only => vec![whole_line(code, span)],
                _ => lines.iter().map(|s| whole_line(code, (s.start, s.end))).collect(),
            };
            // The empty line that set the rule apart from the next one.
            if let Some((_, end)) = spans.last_mut().filter(|_| !is_only) {
                if code[*end..].starts_with('\n') {
                    *end += 1;
                }
            }
            if lookup.span.is_none() {
                let top = lines[0].start;
                let comments = loose_comment_start(code, top);
                if let Some((example, _)) = example_span(code, comments, top, top) {
                    let start = &mut spans[0].0;
                    *start = (*start).min(whole_line(code, (example, example)).0);
                }
            }
            // Close the gap a whole lookup leaves behind.
            if is_only && code[..spans[0].0].ends_with("\n\n") {
                spans[0].0 -= 1;
            }
            let mut after = code.to_string();
            for (start, end) in spans.into_iter().rev() {
                after.replace_range(start..end, "");
                editor.replacements.push((lookup.block.clone(), start, end, String::new()));
            }
            let gone: HashSet<usize> = shared_names(rule)
                .iter()
                .filter_map(|name| name.strip_prefix('$'))
                .filter(|name| {
                    number_uses(layer, name) <= uses_in(code, name)
                        && !tokenize(&after)
                            .iter()
                            .any(|t| after[t.start..t.end].trim_start_matches('$') == *name)
                        && rule.shared_with.is_empty()
                        && statement.slots.iter().all(|slot| {
                            slot.value.as_ref().is_none_or(|value| value.record.is_none())
                        })
                })
                .filter_map(|name| editor.names.iter().position(|n| n == name))
                .collect();
            drafts.remove(own);
            if !drafts.is_empty() {
                editor.write_rules(&lookup, &drafts, looks_past)?;
            }
            if !gone.is_empty() {
                let mut position = 0;
                editor.names.retain(|_| {
                    position += 1;
                    !gone.contains(&(position - 1))
                });
                editor.names_changed = true;
                for (station, values) in &mut editor.values {
                    let mut position = 0;
                    values.retain(|_| {
                        position += 1;
                        !gone.contains(&(position - 1))
                    });
                    editor.changed_stations.insert(station.clone());
                }
            }
        }
    }
    Ok(editor.finish(remaining))
}

fn slot_label(slot: &ParsedSlot) -> String {
    match &slot.class_name {
        // A class made from a kerning group goes by the group’s name.
        Some(name) => ["kern_first_", "kern_second_"]
            .iter()
            .find_map(|prefix| name.strip_prefix(prefix))
            .unwrap_or(name)
            .to_string(),
        None => slot.glyphs.first().map(|name| name.to_string()).unwrap_or_default(),
    }
}

fn default_lookup_name(slots: &[ParsedSlot]) -> String {
    let first = slots.iter().position(|slot| slot.marked).unwrap_or(0);
    let last = slots.iter().rposition(|slot| slot.marked).unwrap_or(first);
    let mover = slots.get(first).map(slot_label).unwrap_or_default();
    match (slots.get(last + 1), first.checked_sub(1).and_then(|i| slots.get(i))) {
        (Some(after), _) => identifier(&format!("{mover}_before_{}", slot_label(after))),
        (None, Some(before)) => identifier(&format!("{mover}_after_{}", slot_label(before))),
        (None, None) => identifier(&mover),
    }
}

fn plan_create(
    mut editor: Editor,
    kind: RuleKind,
    lookup: Option<&str>,
    slots: &[SlotSpec],
    look_past_marks: bool,
    example: Option<&RuleExample>,
    value: Option<&ValueEdit>,
) -> CoreResult<EditPlan> {
    let layer = editor.font.layer;
    let (_, mut parsed) = editor.statement(slots, &[])?;
    for value in parsed.iter_mut().filter_map(|slot| slot.value.as_mut()) {
        value.advance_only = kind == RuleKind::Kerning;
    }
    let wanted = lookup.map(identifier).unwrap_or_else(|| default_lookup_name(&parsed));
    let mut taken = editor.font.lookup_names.clone();
    for (_, code) in blocks(layer) {
        let tokens = tokenize(code);
        for pair in tokens.windows(2) {
            if &code[pair[0].start..pair[0].end] == "lookup" {
                taken.insert(SmolStr::new(&code[pair[1].start..pair[1].end]));
            }
        }
    }
    let name = unique(&wanted, |name| taken.contains(name));
    if let Some(edit) = value {
        let current = parsed
            .get(edit.slot)
            .and_then(|slot| slot.value.clone())
            .ok_or_else(|| invalid("This glyph does not move in the rule."))?;
        let movers = parsed.iter().filter(|slot| slot.value.is_some()).count();
        let base = if movers > 1 { format!("{name}_{}", edit.slot + 1) } else { name.clone() };
        let amounts = editor.edit_amounts(&current.amounts, edit, &base, false)?;
        parsed[edit.slot].value = Some(current.with_amounts(amounts));
    }
    let mut text = format!("lookup {name} {{\n");
    if let Some(example) = example {
        text.push_str(&format!("    {}\n", example_line(example)));
    }
    let mut lines = vec![statement_code(&parsed)];
    if look_past_marks {
        let (flag, marks) = editor.look_past(parsed.iter());
        text.push_str(&format!("    {flag}\n"));
        if let Some(marks) = marks {
            let (all, _) = rule_lines(&parsed, &marks);
            lines = all.iter().map(|line| statement_code(&line.slots)).collect();
        }
    }
    for line in lines {
        text.push_str(&format!("    {line}\n"));
    }
    text.push_str(&format!("}} {name};\n"));

    let tag = kind.feature();
    let candidates: Vec<(usize, &str)> = layer
        .features()
        .features
        .iter()
        .enumerate()
        .filter(|(_, (t, _))| t == tag)
        .map(|(i, (_, entry))| (i, entry.code.as_str()))
        .collect();
    let home = candidates
        .iter()
        .find(|(_, code)| code.contains(AUTOMATIC_MARKER))
        .or(candidates.last())
        .copied();
    let feature = home.map(|(index, code)| {
        (BlockRef::Feature(index, SmolStr::new(tag)), code, 0, format!("f:{index}"))
    });
    // A feature written out in a prefix (UFO sources) takes the rule itself.
    let inline: Vec<_> = editor
        .font
        .inline_features
        .iter()
        .filter(|inline| inline.tag == tag)
        .map(|inline| {
            let block = BlockRef::Prefix(inline.prefix.clone());
            let code = &block_code(layer, &block)[inline.body.0..inline.body.1];
            (block, code, inline.body.0, format!("p:{}", inline.prefix))
        })
        .collect();
    let home = feature.or_else(|| {
        inline
            .iter()
            .find(|(_, code, ..)| code.contains(AUTOMATIC_MARKER))
            .or(inline.last())
            .cloned()
    });
    let owner = match home {
        Some((block, code, offset, owner)) => {
            let at = insertion_point(code, kind);
            let (before, after) = (&code[..at], &code[at..]);
            let mut lead = String::new();
            if (offset > 0 || !before.is_empty()) && !before.ends_with('\n') {
                lead.push('\n');
            }
            if !before.trim().is_empty() && !before.ends_with("\n\n") {
                lead.push('\n');
            }
            let tail = if after.trim().is_empty() || after.starts_with('\n') { "" } else { "\n" };
            editor.replacements.push((
                block,
                offset + at,
                offset + at,
                format!("{lead}{text}{tail}"),
            ));
            owner
        }
        None => {
            let code = match kind {
                RuleKind::Marks => format!("{AUTOMATIC_MARKER}\n\n{text}"),
                _ => format!("{text}\n{AUTOMATIC_MARKER}\n"),
            };
            editor.new_feature = Some((tag.to_string(), code));
            format!("f:{}", layer.features().features.len())
        }
    };
    Ok(editor.finish(Some(format!("{owner}:{name}:0"))))
}

/// The code a class made from a kerning group should have now; `None` when it
/// was not made from one, or its group is gone.
fn current_group_class(layer: &FontLayer, code: &str) -> Option<String> {
    let KerningGroupRef { side, name } = group_of_class(code)?;
    let group = name.as_str();
    let groups = match side {
        KerningSide::First => layer.first_kern_groups(),
        KerningSide::Second => layer.second_kern_groups(),
    };
    // A renamed group keeps its glyphs, so its class finds it by them.
    let current = code.split_once('\n').map(|(_, list)| list.trim()).unwrap_or("");
    let (group, members) = groups
        .get_key_value(group)
        .or_else(|| groups.iter().find(|(_, members)| join_names(members) == current))
        .filter(|(_, members)| !members.is_empty())?;
    let header = format!("{KERNING_GROUP_PREFIX}{} {group}", side.name());
    Some(kerning_class_code(&header, members))
}

/// The kerning group in the header of a class made from one.
fn group_of_class(code: &str) -> Option<KerningGroupRef> {
    let header = code.lines().next()?.trim();
    let (side, name) = header.strip_prefix(KERNING_GROUP_PREFIX)?.split_once(' ')?;
    let side = match side {
        "first" => KerningSide::First,
        "second" => KerningSide::Second,
        _ => return None,
    };
    Some(KerningGroupRef { side, name: name.to_string() })
}

/// Every class made from a kerning group, with its group.
fn kerning_group_classes(layer: &FontLayer) -> IndexMap<String, KerningGroupRef> {
    let features = layer.features();
    let own = features.classes.iter().map(|(name, entry)| (name.to_string(), &entry.code[..]));
    let in_prefixes = features.prefixes.values().flat_map(|entry| {
        group_classes_in(&entry.code)
            .into_iter()
            .map(|(name, start, end)| (name.to_string(), &entry.code[start..end]))
    });
    own.chain(in_prefixes)
        .filter_map(|(name, code)| Some((name, group_of_class(code)?)))
        .collect()
}

/// Classes made from kerning groups that stand in prefix code, as in UFO
/// sources: (class name, span between the brackets).
fn group_classes_in(code: &str) -> Vec<(&str, usize, usize)> {
    let open = format!("[{KERNING_GROUP_PREFIX}");
    code.match_indices(&open)
        .filter_map(|(at, _)| {
            let end = at + code[at..].find(']')?;
            let name = code[..at].trim_end().strip_suffix('=')?.trim_end();
            let name = &name[name.rfind('@')? + 1..];
            Some((name, at + 1, end))
        })
        .collect()
}

/// Bring the classes made from kerning groups in line with the groups.
pub fn plan_kerning_group_classes(layer: &FontLayer) -> EditPlan {
    let mut plan = EditPlan::default();
    let features = layer.features();
    for (name, entry) in &features.classes {
        if let Some(code) = current_group_class(layer, &entry.code) {
            if code != entry.code {
                plan.classes.insert(name.to_string(), code);
            }
        }
    }
    for (name, entry) in &features.prefixes {
        let mut code = entry.code.clone();
        for (_, start, end) in group_classes_in(&entry.code).into_iter().rev() {
            if let Some(current) = current_group_class(layer, entry.code[start..end].trim_end()) {
                if current != entry.code[start..end].trim_end() {
                    code.replace_range(start..end, &format!("{current}\n"));
                }
            }
        }
        if code != entry.code {
            plan.prefixes.insert(name.to_string(), code);
        }
    }
    plan
}

/// Write a plan into the font.
pub fn apply_plan(layer: &mut FontLayer, plan: &EditPlan) -> CoreResult<()> {
    if !plan.needs_glyphs.is_empty() {
        return Err(invalid(format!(
            "Load these glyphs before editing the rule: {}",
            plan.needs_glyphs.join(", ")
        )));
    }
    for (name, code) in &plan.classes {
        crate::model_ops::set_feature_class_in_layer(layer, name, code.clone(), false)?;
    }
    for (name, code) in &plan.prefixes {
        crate::model_ops::set_feature_prefix_in_layer(layer, name, code.clone(), false)?;
    }
    for feature in &plan.features {
        if feature.insert {
            crate::model_ops::add_feature_in_layer(
                layer,
                &feature.tag,
                feature.code.clone(),
                false,
                Some(feature.index),
            )?;
        } else {
            crate::model_ops::set_feature_in_layer(
                layer,
                feature.index,
                None,
                Some(feature.code.clone()),
                Some(false),
            )?;
        }
    }
    if let Some(names) = &plan.number_names {
        layer
            .format_specific_mut()
            .insert(NUMBER_NAMES_KEY.to_string(), serde_json::json!(names));
    }
    if !plan.number_values.is_empty() {
        for station in layer.stations_mut() {
            if let Some(values) = plan.number_values.get(station.id.as_str()) {
                station
                    .format_specific
                    .insert(NUMBER_VALUES_KEY.to_string(), number_array(values));
            }
        }
    }
    Ok(())
}

/// Whole numbers stay integers, as Glyphs writes them.
fn number_array(values: &[f64]) -> serde_json::Value {
    values
        .iter()
        .map(|value| {
            if value.fract() == 0.0 {
                serde_json::json!(*value as i64)
            } else {
                serde_json::json!(value)
            }
        })
        .collect()
}

// ── Example texts ────────────────────────────────────────────────────────────

/// Common letters first, so that examples read like words people know.
const LETTER_ORDER: &str = "بلنيسمرادتكهوحفقعجصطثخذزشضظغةىپچژکگیٹڈڑںےANTVOaeonrtilsuhdcmgpfvwyAVTYLPKRFbnm\u{0650}\u{064E}\u{064F}\u{0651}\u{0652}\u{0301}\u{0308}\u{0303}";
const MAX_CANDIDATES: usize = 400;
const MAX_EXAMPLES: usize = 60;
const SHAPING_BUDGET: usize = 6000;
/// Shaping tries per glyph, so one no text reaches does not starve the others.
const ATTEMPTS_PER_GLYPH: usize = 150;
const MAX_CORES: usize = 40;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExampleCandidates {
    /// Characters that can turn into the rule’s glyphs, plus joining letters.
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivedExample {
    pub text: String,
    /// The rule’s glyph in this text, per slot.
    pub glyphs: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivedExamples {
    pub examples: Vec<DerivedExample>,
    /// Glyphs of the rule no text was found for.
    pub missing: Vec<String>,
}

fn is_rtl(ch: char) -> bool {
    matches!(u32::from(ch),
        0x0590..=0x08FF | 0xFB1D..=0xFDFF | 0xFE70..=0xFEFF | 0x10800..=0x10FFF | 0x1E800..=0x1EFFF)
}

fn joins(ch: char) -> bool {
    matches!(u32::from(ch), 0x0600..=0x08FF | 0x1E900..=0x1E95F | 0x10AC0..=0x10AFF)
}

fn letter_rank(ch: char) -> usize {
    let code = u32::from(ch) as usize;
    match LETTER_ORDER.chars().position(|c| c == ch) {
        Some(at) => at,
        // Presentation forms last.
        None if matches!(code, 0xFB00..=0xFEFF) => 1_000_000 + code,
        None => 1_000 + code,
    }
}

/// Which characters each glyph of a rule can come from, going backwards
/// through the font’s substitutions.
///
/// `unloaded` has the code points of glyphs the font has not loaded.
fn sources_by_glyph(
    font: &FontCode,
    targets: &IndexSet<SmolStr>,
    unloaded: &HashMap<SmolStr, Vec<u32>>,
) -> HashMap<SmolStr, Vec<char>> {
    let mut parents: HashMap<SmolStr, IndexSet<SmolStr>> = HashMap::new();
    for (_, code) in blocks(font.layer) {
        let tokens = tokenize(code);
        let mut start = 0;
        while start < tokens.len() {
            let stop = (start..tokens.len())
                .find(|i| matches!(tokens[*i].kind, Kind::Punct(b';' | b'{' | b'}')))
                .unwrap_or(tokens.len());
            let word = &code[tokens[start].start..tokens[start].end];
            if matches!(word, "sub" | "substitute" | "rsub" | "reversesub") {
                let split = (start..stop).find(|i| {
                    matches!(&code[tokens[*i].start..tokens[*i].end], "by" | "from")
                });
                if let Some(split) = split {
                    let sets = |from: usize, to: usize| {
                        let mut sets: Vec<(bool, Vec<SmolStr>)> = Vec::new();
                        let mut cursor = Cursor { code, tokens: &tokens[..to], pos: from };
                        while let Some(token) = cursor.next() {
                            let members = match token.kind {
                                Kind::Punct(b'[') => font.class_members(&mut cursor),
                                Kind::Class => font
                                    .classes
                                    .get(&cursor.text(token)[1..])
                                    .cloned()
                                    .unwrap_or_default(),
                                Kind::Word => vec![SmolStr::new(cursor.text(token))],
                                _ => continue,
                            };
                            sets.push((cursor.eat(b'\''), members));
                        }
                        sets
                    };
                    let mut inputs = sets(start + 1, split);
                    if inputs.iter().any(|(marked, _)| *marked) {
                        inputs.retain(|(marked, _)| *marked);
                    }
                    let outputs = sets(split + 1, stop);
                    let pairwise = inputs.len() == 1
                        && outputs.len() == 1
                        && inputs[0].1.len() == outputs[0].1.len();
                    for (_, input) in &inputs {
                        for (_, output) in &outputs {
                            if pairwise {
                                for (from, to) in input.iter().zip(output) {
                                    parents.entry(to.clone()).or_default().insert(from.clone());
                                }
                            } else {
                                for to in output {
                                    parents
                                        .entry(to.clone())
                                        .or_default()
                                        .extend(input.iter().cloned());
                                }
                            }
                        }
                    }
                }
            }
            start = stop + 1;
        }
    }
    let mut out = HashMap::new();
    for target in targets {
        let mut seen: HashSet<SmolStr> = HashSet::from([target.clone()]);
        let mut queue = VecDeque::from([target.clone()]);
        let mut chars: Vec<char> = Vec::new();
        while let Some(name) = queue.pop_front() {
            let codepoints = font
                .layer
                .get_glyph(&name)
                .map(|glyph| &glyph.codepoints)
                .or_else(|| unloaded.get(&name));
            chars.extend(codepoints.into_iter().flatten().filter_map(|cp| char::from_u32(*cp)));
            for parent in parents.get(&name).into_iter().flatten() {
                if seen.insert(parent.clone()) {
                    queue.push_back(parent.clone());
                }
            }
        }
        chars.sort_by_key(|ch| letter_rank(*ch));
        chars.dedup();
        out.insert(target.clone(), chars);
    }
    out
}

fn wrappers(
    font: &FontCode,
    sample: Option<char>,
    starts_with_mark: bool,
    unloaded: &HashMap<SmolStr, Vec<u32>>,
) -> (Vec<String>, Vec<String>) {
    let encoded = |ch: &char| {
        font.layer.glyph_order().iter().any(|name| {
            font.layer
                .get_glyph(name)
                .is_some_and(|glyph| glyph.codepoints.contains(&u32::from(*ch)))
        }) || unloaded.values().any(|codepoints| codepoints.contains(&u32::from(*ch)))
    };
    let (before, after): (&[char], &[char]) = match sample {
        Some(ch) if joins(ch) => (&['ب', 'ل', 'د'], &['ا', 'ب', 'د']),
        Some(ch) if is_rtl(ch) => (&['א', 'ב'], &['א']),
        Some(ch) if starts_with_mark && u32::from(ch) < 0x530 => (&['n', 'o', 'H'], &['n']),
        _ => (&[], &[]),
    };
    let list = |chars: &[char]| {
        std::iter::once(String::new())
            .chain(chars.iter().filter(|ch| encoded(ch)).map(|ch| ch.to_string()))
            .collect()
    };
    (list(before), list(after))
}

fn rule_members(rule: &PositioningRule) -> IndexSet<SmolStr> {
    rule.slots
        .iter()
        .flat_map(|slot| slot.glyphs.iter().map(SmolStr::new))
        .collect()
}

fn find_rule<'r>(rules: &'r [PositioningRule], rule_id: &str) -> CoreResult<&'r PositioningRule> {
    rules
        .iter()
        .find(|rule| rule.id == rule_id)
        .ok_or_else(|| invalid("This rule is no longer in the feature code."))
}

/// Characters a font compiled for `derive_examples` has to contain.
pub fn example_candidates(
    layer: &FontLayer,
    rule_id: &str,
    unloaded: &HashMap<SmolStr, Vec<u32>>,
) -> CoreResult<ExampleCandidates> {
    let font = FontCode::parse(layer);
    let (rules, _) = collect(&font);
    let rule = find_rule(&rules, rule_id)?;
    let sources = sources_by_glyph(&font, &rule_members(rule), unloaded);
    let mut chars: IndexSet<char> = IndexSet::new();
    // Best letters of every glyph first, so the cap never drops a whole glyph.
    let deepest = sources.values().map(Vec::len).max().unwrap_or(0);
    for depth in 0..deepest {
        for member in rule_members(rule) {
            if let Some(ch) = sources.get(&member).and_then(|chars| chars.get(depth)) {
                if chars.len() < MAX_CANDIDATES {
                    chars.insert(*ch);
                }
            }
        }
    }
    let (before, after) = wrappers(&font, chars.first().copied(), true, unloaded);
    chars.extend(before.iter().chain(&after).flat_map(|text| text.chars()));
    if chars.iter().any(|ch| joins(*ch)) {
        chars.insert('\u{200D}');
    }
    Ok(ExampleCandidates { text: chars.into_iter().collect() })
}

/// Texts in which the rule applies, one per glyph the rule names, each one
/// verified by shaping. `shape` returns the font’s own glyph names (never
/// production names) in logical order.
pub fn derive_examples(
    layer: &FontLayer,
    rule_id: &str,
    unloaded: &HashMap<SmolStr, Vec<u32>>,
    mut shape: impl FnMut(&str) -> Vec<SmolStr>,
) -> CoreResult<DerivedExamples> {
    let font = FontCode::parse(layer);
    let (rules, located) = collect(&font);
    let rule = find_rule(&rules, rule_id)?;
    let only = located
        .into_iter()
        .zip(&rules)
        .find(|(_, r)| r.id == rule.id)
        .map(|(at, r)| (at, r.clone()));
    let Some((only, only_rule)) = only else { return Ok(DerivedExamples::default()) };
    let (only, only_rule) = ([only], [only_rule]);
    let members = rule_members(rule);
    let mut sources = sources_by_glyph(&font, &members, unloaded);
    let mut outputs: HashMap<char, Vec<SmolStr>> = HashMap::new();
    let mut budget = SHAPING_BUDGET;

    // What each candidate turns into by itself and joined on either side.
    let candidates: IndexSet<char> = sources.values().flatten().copied().collect();
    for ch in candidates.into_iter().take(MAX_CANDIDATES) {
        let contexts: &[(&str, &str)] = if joins(ch) {
            &[("", ""), ("", "\u{200D}"), ("\u{200D}", "\u{200D}"), ("\u{200D}", "")]
        } else {
            &[("", "")]
        };
        for (before, after) in contexts {
            budget = budget.saturating_sub(1);
            let glyphs = shape(&format!("{before}{ch}{after}"));
            for glyph in &glyphs {
                if let Some(chars) = sources.get_mut(glyph) {
                    if !chars.contains(&ch) {
                        chars.push(ch);
                    }
                }
            }
            outputs.entry(ch).or_default().extend(glyphs);
        }
    }
    for chars in sources.values_mut() {
        chars.sort_by_key(|ch| letter_rank(*ch));
    }

    let mut result = DerivedExamples::default();
    let mut covered: HashSet<(usize, String)> = HashSet::new();
    let slots: Vec<Vec<SmolStr>> = rule
        .slots
        .iter()
        .map(|slot| {
            let mut glyphs: Vec<SmolStr> = slot.glyphs.iter().map(SmolStr::new).collect();
            glyphs.sort_by_key(|name| {
                let chars = sources.get(name);
                // Marks typed by themselves combine with any letter; dots do not.
                let typed = chars.is_some_and(|chars| chars.iter().any(|ch| is_mark_char(*ch)));
                let rank = chars.and_then(|chars| {
                    chars
                        .iter()
                        .filter(|ch| !typed || is_mark_char(**ch))
                        .map(|ch| letter_rank(*ch))
                        .min()
                });
                (is_mark(layer, name) && !typed, rank.unwrap_or(usize::MAX))
            });
            glyphs
        })
        .collect();
    // The slot with the most glyphs shows the most when it leads.
    let mut order: Vec<usize> = (0..slots.len()).collect();
    order.sort_by_key(|index| std::cmp::Reverse(slots[*index].len()));
    let sample = sources.values().flatten().copied().find(|ch| !is_mark_char(*ch));
    let starts_with_mark = slots[0].iter().any(|name| is_mark(layer, name));
    let (before, after) = wrappers(&font, sample, starts_with_mark, unloaded);
    // Bare text first, then with as few letters around it as possible.
    let mut surroundings: Vec<(usize, &String, &String)> = Vec::new();
    for (i, head) in before.iter().enumerate() {
        for (j, tail) in after.iter().enumerate() {
            surroundings.push((i + j, head, tail));
        }
    }
    surroundings.sort_by_key(|(cost, ..)| *cost);
    let surroundings: Vec<(&String, &String)> =
        surroundings.into_iter().map(|(_, head, tail)| (head, tail)).collect();
    for lead in order {
        for target in &slots[lead] {
            if covered.contains(&(lead, target.to_string()))
                || result.examples.len() >= MAX_EXAMPLES
            {
                continue;
            }
            let mut cores: IndexSet<String> = IndexSet::new();
            for glyphs in combinations(&slots, lead, target) {
                cores.extend(spellings(&glyphs, &sources, &outputs));
            }
            cores.truncate(MAX_CORES);
            let mut attempts = ATTEMPTS_PER_GLYPH;
            let found = surroundings.iter().find_map(|(head, tail)| {
                cores.iter().find_map(|core| {
                    if budget == 0 || attempts == 0 {
                        return None;
                    }
                    budget -= 1;
                    attempts -= 1;
                    let text = format!("{head}{core}{tail}");
                    let run = vec![shape(&text)];
                    match_parsed(&font, &only_rule, &only, &run)
                        .into_iter()
                        .find(|hit| run[0][hit.glyphs[lead]] == *target)
                        .map(|hit| DerivedExample {
                            text,
                            glyphs: hit
                                .glyphs
                                .iter()
                                .map(|index| run[0][*index].to_string())
                                .collect(),
                        })
                })
            });
            if let Some(example) = found {
                for (index, glyph) in example.glyphs.iter().enumerate() {
                    covered.insert((index, glyph.clone()));
                }
                if !result.examples.iter().any(|known| known.text == example.text) {
                    result.examples.push(example);
                }
            }
        }
    }
    let reached: HashSet<&str> = covered.iter().map(|(_, glyph)| glyph.as_str()).collect();
    result.missing = members
        .iter()
        .filter(|name| !reached.contains(name.as_str()))
        .map(|name| name.to_string())
        .collect();
    Ok(result)
}

fn is_mark_char(ch: char) -> bool {
    matches!(u32::from(ch),
        0x0300..=0x036F | 0x0591..=0x05C7 | 0x0610..=0x061A | 0x064B..=0x065F | 0x0670
        | 0x06D6..=0x06ED | 0x08CA..=0x08FF)
}

/// Glyph sequences for a rule with `target` in slot `lead`, likeliest first.
fn combinations(slots: &[Vec<SmolStr>], lead: usize, target: &SmolStr) -> Vec<Vec<SmolStr>> {
    let mut out: Vec<Vec<SmolStr>> = vec![Vec::new()];
    for (index, slot) in slots.iter().enumerate() {
        let options: Vec<&SmolStr> =
            if index == lead { vec![target] } else { slot.iter().take(4).collect() };
        let mut next = Vec::new();
        for prefix in &out {
            for option in &options {
                let mut glyphs = prefix.clone();
                glyphs.push((*option).clone());
                next.push(glyphs);
            }
        }
        next.truncate(64);
        out = next;
    }
    out
}

/// Character sequences that may shape to `glyphs`. A character that makes
/// several of them in a row, such as a letter and its dots, is used once.
fn spellings(
    glyphs: &[SmolStr],
    sources: &HashMap<SmolStr, Vec<char>>,
    outputs: &HashMap<char, Vec<SmolStr>>,
) -> Vec<String> {
    let mut out: Vec<(String, Option<char>)> = vec![(String::new(), None)];
    for (index, glyph) in glyphs.iter().enumerate() {
        let Some(chars) = sources.get(glyph).filter(|chars| !chars.is_empty()) else {
            return Vec::new();
        };
        // Try a letter that also brings the next glyph, such as its dots, first.
        let next_chars = glyphs.get(index + 1).and_then(|next| sources.get(next));
        let mut likely: Vec<char> = chars.clone();
        likely.sort_by_key(|ch| !next_chars.is_some_and(|next| next.contains(ch)));
        let mut next = Vec::new();
        for (text, last) in &out {
            if last.is_some_and(|ch| {
                chars.contains(&ch) && outputs.get(&ch).is_some_and(|made| made.len() > 1)
            }) {
                next.push((text.clone(), *last));
            }
            for ch in likely.iter().take(4) {
                next.push((format!("{text}{ch}"), Some(*ch)));
            }
        }
        next.sort_by_key(|(text, _)| text.chars().count());
        next.truncate(12);
        out = next;
    }
    out.into_iter().map(|(text, _)| text).collect()
}

/// Whether text starting with `ch` is laid out right to left.
pub fn is_right_to_left(ch: char) -> bool {
    is_rtl(ch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layer::FontLayer;

    fn fustat() -> FontLayer {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../webapp/examples/Fustat.glyphs");
        FontLayer::from_font(babelfont::load(path).expect("Fustat loads"))
    }

    fn feature_code<'a>(layer: &'a FontLayer, tag: &str) -> &'a str {
        layer
            .features()
            .features
            .iter()
            .find(|(t, _)| t == tag)
            .map(|(_, entry)| entry.code.as_str())
            .unwrap_or("")
    }

    fn spec(code: &str, moves: bool) -> SlotSpec {
        SlotSpec { code: code.into(), kerning_group: None, moves, from: None }
    }

    fn named(glyphs: &[&str]) -> Vec<OverrideSlot> {
        glyphs
            .iter()
            .enumerate()
            .map(|(index, glyph)| OverrideSlot { glyph: SmolStr::new(glyph), from: Some(index) })
            .collect()
    }

    fn apply(layer: &mut FontLayer, edit: RuleEdit) -> EditPlan {
        let plan = plan_edit(layer, &edit).expect("edit plans");
        apply_plan(layer, &plan).expect("plan applies");
        plan
    }

    fn station(layer: &FontLayer, index: usize) -> String {
        layer.stations()[index].id.clone()
    }

    #[test]
    fn lists_fustats_own_rules() {
        let layer = fustat();
        let list = list_rules(&layer);
        let dots: Vec<_> =
            list.rules.iter().filter(|rule| rule.lookup.starts_with("beh_dots")).collect();
        assert_eq!(dots.len(), 3, "{:#?}", list.rules.iter().map(|r| &r.id).collect::<Vec<_>>());
        for rule in &dots {
            assert_eq!(rule.feature_tag, "mark");
            assert_eq!(rule.shared_with.len(), 2);
            assert!(rule.read_only_reason.is_none());
            assert!(!rule.overridden_by_automatic);
            let value = rule.slots[1].value.as_ref().unwrap();
            assert_eq!(value.record.as_deref(), Some("DOTSHIFT"));
            assert_eq!(value.amounts[0], Amount::Number { name: "dotshift".into() });
        }
        assert_eq!(dots[1].exceptions.len(), 2);
        let values: Vec<f64> = list.numbers["dotshift"].values().copied().collect();
        assert_eq!(values, [-87.0, -76.0, -62.0]);
    }

    #[test]
    fn shared_change_touches_only_the_number() {
        let mut layer = fustat();
        let before = feature_code(&layer, "mark").to_string();
        let id = list_rules(&layer).rules[0].id.clone();
        let station_id = station(&layer, 1);
        let plan = apply(
            &mut layer,
            RuleEdit::SetValue {
                rule_id: id,
                value: ValueEdit {
                    slot: 1,
                    station_id: station_id.clone(),
                    amounts: [Some(-40.0), None, None, None],
                },
                only_this_rule: false,
            },
        );
        assert!(plan.features.is_empty() && plan.prefixes.is_empty() && plan.number_names.is_none());
        assert_eq!(plan.number_values.len(), 1);
        assert_eq!(feature_code(&layer, "mark"), before);
        assert_eq!(list_rules(&layer).numbers["dotshift"][&station_id], -40.0);
    }

    #[test]
    fn own_change_detaches_one_rule() {
        let mut layer = fustat();
        let before = feature_code(&layer, "mark").to_string();
        let id = list_rules(&layer).rules[2].id.clone();
        let station_id = station(&layer, 0);
        let edit = |x, y| RuleEdit::SetValue {
            rule_id: id.clone(),
            value: ValueEdit {
                slot: 1,
                station_id: station_id.clone(),
                amounts: [Some(x), Some(y), None, None],
            },
            only_this_rule: true,
        };
        apply(&mut layer, edit(-50.0, 0.0));
        let list = list_rules(&layer);
        assert!(list.rules[2].shared_with.is_empty());
        assert_eq!(list.rules[0].shared_with.len(), 1);
        let values: Vec<f64> = list.numbers["beh_dots_2_x"].values().copied().collect();
        assert_eq!(values, [-50.0, -76.0, -62.0]);
        let after = feature_code(&layer, "mark");
        let changed = before.lines().zip(after.lines()).filter(|(a, b)| a != b).count();
        assert_eq!((changed, before.lines().count()), (1, after.lines().count()));
    }

    #[test]
    fn shared_change_of_a_literal_edits_the_record() {
        let mut layer = fustat();
        let id = list_rules(&layer).rules[0].id.clone();
        let station_id = station(&layer, 0);
        let plan = apply(
            &mut layer,
            RuleEdit::SetValue {
                rule_id: id,
                value: ValueEdit { slot: 1, station_id, amounts: [None, Some(12.0), None, None] },
                only_this_rule: false,
            },
        );
        assert!(plan.features.is_empty());
        assert!(plan.prefixes.values().any(|code| code
            .contains("valueRecordDef <$dotshift $beh_dots_1_y 0 0> DOTSHIFT;")));
        assert_eq!(list_rules(&layer).rules[2].shared_with.len(), 2);
    }

    fn low_join(layer: &FontLayer) -> RuleEdit {
        RuleEdit::Create {
            kind: RuleKind::Marks,
            lookup: Some("low join".into()),
            slots: vec![
                spec("behDotless-ar.init", false),
                spec("@behdotbelow", true),
                spec("dal-ar.fina reh-ar.fina", false),
            ],
            look_past_marks: true,
            example: Some(RuleExample { text: "بد".into(), features: vec![] }),
            value: Some(ValueEdit {
                slot: 1,
                station_id: station(layer, 0),
                amounts: [Some(-30.0), None, None, None],
            }),
        }
    }

    #[test]
    fn creates_edits_and_deletes_a_mark_rule() {
        let mut layer = fustat();
        let original = feature_code(&layer, "mkmk").to_string();
        let names = number_names(&layer);
        let edit = low_join(&layer);
        let plan = apply(&mut layer, edit);
        let id = plan.rule_id.clone().unwrap();
        let code = feature_code(&layer, "mkmk");
        let text = "lookup low_join {\n    # Example: بد\n    lookupflag UseMarkFilteringSet @behdotbelow;\n    pos behDotless-ar.init @behdotbelow' <$low_join_x 0 0 0> [dal-ar.fina reh-ar.fina];\n} low_join;\n";
        assert!(code.contains(text), "{code}");
        assert!(code.find(AUTOMATIC_MARKER).unwrap() < code.find("lookup low_join").unwrap());
        let list = list_rules(&layer);
        let rule = list.rules.iter().find(|rule| rule.id == id).expect("id is right");
        assert_eq!(rule.example.as_ref().unwrap().text, "بد");
        assert!(matches!(rule.between, BetweenMarks::LookPast));
        assert_eq!(list.numbers["low_join_x"].values().copied().collect::<Vec<_>>(), [-30.0, 0.0, 0.0]);

        // Two more glyphs of context, the value kept.
        let keep = |from, moves| SlotSpec { from: Some(from), ..spec("", moves) };
        let slots = vec![keep(0, false), keep(1, true), keep(2, false), spec("alef-ar", false)];
        apply(&mut layer, RuleEdit::SetSlots { rule_id: id.clone(), slots });
        assert!(feature_code(&layer, "mkmk").contains(
            "pos behDotless-ar.init @behdotbelow' <$low_join_x 0 0 0> [dal-ar.fina reh-ar.fina] alef-ar;"
        ));
        apply(&mut layer, RuleEdit::SetBetween { rule_id: id.clone(), look_past_marks: false });
        assert!(!feature_code(&layer, "mkmk").contains("lookupflag UseMarkFilteringSet @behdotbelow;\n    pos behDotless"));
        apply(&mut layer, RuleEdit::SetBetween { rule_id: id.clone(), look_past_marks: true });
        apply(&mut layer, RuleEdit::SetExample { rule_id: id.clone(), example: None });
        assert!(!feature_code(&layer, "mkmk").contains("# Example"));

        apply(&mut layer, RuleEdit::Delete { rule_id: id });
        assert!(original.is_empty());
        assert_eq!(feature_code(&layer, "mkmk").trim(), AUTOMATIC_MARKER);
        assert_eq!(number_names(&layer), names);
        for station in layer.stations() {
            assert!(station_numbers(station, 0).len() <= names.len());
        }
    }

    #[test]
    fn kerning_and_a_move_of_one_letter_stay_apart_at_zero() {
        let mut layer = fustat();
        let create = |kind| RuleEdit::Create {
            kind,
            lookup: None,
            slots: vec![spec("L", false), spec("quotesingle", true), spec("A", false)],
            look_past_marks: true,
            example: None,
            value: None,
        };
        let value_of = |layer: &FontLayer, id: &str| {
            let rules = list_rules(layer).rules;
            let rule = rules.into_iter().find(|rule| rule.id == id).unwrap();
            assert_eq!(rule.feature_tag, "kern");
            rule.slots[1].value.clone().unwrap()
        };
        apply(&mut layer, create(RuleKind::Kerning));
        apply(&mut layer, create(RuleKind::Placement));
        let code = feature_code(&layer, "kern");
        assert!(code.contains("pos L quotesingle' 0 A;"), "{code}");
        assert!(code.contains("pos L quotesingle' <0 0 0 0> A;"), "{code}");
        assert!(code.rfind("quotesingle'").unwrap() < code.find(AUTOMATIC_MARKER).unwrap());
        let ids: Vec<String> = list_rules(&layer)
            .rules
            .into_iter()
            .filter(|rule| rule.feature_tag == "kern")
            .map(|rule| rule.id)
            .collect();
        assert!(value_of(&layer, &ids[0]).advance_only);
        assert!(!value_of(&layer, &ids[1]).advance_only);

        let kerned = RuleValue { amounts: std::array::from_fn(|i| Amount::Literal {
            value: if i == 0 || i == 2 { -40.0 } else { 0.0 },
        }), record: None, advance_only: false };
        let zero = || std::array::from_fn(|_| Amount::zero());
        assert_eq!(value_code(&kerned.with_amounts(zero())), "0");
        assert_eq!(value_code(&RuleValue::zero(false).with_amounts(zero())), "<0 0 0 0>");
    }

    #[test]
    fn kerning_rule_goes_before_the_automatic_code_and_shares_one_number() {
        let mut layer = fustat();
        let station_id = station(&layer, 2);
        apply(
            &mut layer,
            RuleEdit::Create {
                kind: RuleKind::Kerning,
                lookup: None,
                slots: vec![spec("reh-ar", true), spec("waw-ar", false), spec("alef-ar", false)],
                look_past_marks: true,
                example: None,
                value: Some(ValueEdit {
                    slot: 0,
                    station_id,
                    amounts: [Some(-40.0), None, Some(-40.0), None],
                }),
            },
        );
        let code = feature_code(&layer, "kern");
        assert!(code.contains("lookupflag IgnoreMarks;"), "{code}");
        assert!(code.contains(
            "pos reh-ar' <$reh_ar_before_waw_ar_kern 0 $reh_ar_before_waw_ar_kern 0> waw-ar alef-ar;"
        ), "{code}");
        assert!(code.find("lookup reh_ar").unwrap() < code.find(AUTOMATIC_MARKER).unwrap());
    }

    #[test]
    fn kerning_groups_become_classes_that_follow_the_group() {
        let mut layer = fustat();
        let (name, members) = layer
            .first_kern_groups()
            .iter()
            .find(|(_, members)| members.len() > 1)
            .map(|(name, members)| (name.to_string(), members.clone()))
            .expect("Fustat has kerning groups");
        let group = KerningGroupRef { side: KerningSide::First, name: name.clone() };
        let slot = SlotSpec { kerning_group: Some(group), ..spec("", true) };
        let edit = RuleEdit::Create {
            kind: RuleKind::Kerning,
            lookup: None,
            slots: vec![slot, spec("alef-ar", false)],
            look_past_marks: true,
            example: None,
            value: None,
        };
        let plan = apply(&mut layer, edit);
        assert_eq!(plan.classes.len(), 1);
        let class = plan.classes.keys().next().unwrap();
        let listed = list_rules(&layer);
        assert_eq!(listed.kerning_groups[class.as_str()].side, KerningSide::First);
        assert_eq!(listed.kerning_groups[class.as_str()].name, name);
        assert!(!plan.rule_id.as_deref().unwrap().contains("kern_first"));
        assert_eq!(plan_kerning_group_classes(&layer), EditPlan::default());
        layer.first_kern_groups_mut()[name.as_str()] = members[..1].to_vec();
        let synced = plan_kerning_group_classes(&layer);
        assert!(synced.classes[0].ends_with(&format!("\n{}", members[0])));
    }

    /// The font as a UFO source gives it back: every feature in one prefix.
    fn as_ufo(layer: &mut FontLayer) {
        let mut code = String::new();
        let features = layer.features();
        for (name, entry) in &features.classes {
            code.push_str(&format!("@{name} = [{}\n];\n", entry.code));
        }
        for entry in features.prefixes.values() {
            code.push_str(&format!("{}\n", entry.code));
        }
        for (tag, entry) in &features.features {
            code.push_str(&format!("feature {tag} {{\n{}\n}} {tag};\n", entry.code));
        }
        let features = layer.features_mut();
        features.classes.clear();
        features.prefixes.clear();
        features.features.clear();
        crate::model_ops::set_feature_prefix_in_layer(layer, "anonymous", code, false).unwrap();
    }

    #[test]
    fn features_written_out_in_one_prefix_work_like_separate_ones() {
        let mut layer = fustat();
        let tagged = list_rules(&layer);
        as_ufo(&mut layer);
        let listed = list_rules(&layer);
        assert_eq!(listed.rules.len(), tagged.rules.len());
        for (one, other) in listed.rules.iter().zip(&tagged.rules) {
            assert_eq!((&one.code, &one.feature_tag), (&other.code, &other.feature_tag));
            assert_eq!(one.overridden_by_automatic, other.overridden_by_automatic);
            assert_eq!(one.prefix_name.as_deref(), Some("anonymous"));
            assert_eq!(one.feature_index, None);
        }

        let (name, members) = layer
            .second_kern_groups()
            .iter()
            .find(|(_, members)| members.len() > 1)
            .map(|(name, members)| (name.to_string(), members.clone()))
            .unwrap();
        let create = |lookup: &str| RuleEdit::Create {
            kind: RuleKind::Kerning,
            lookup: Some(lookup.into()),
            slots: vec![
                spec("alef-ar", true),
                SlotSpec {
                    kerning_group: Some(KerningGroupRef {
                        side: KerningSide::Second,
                        name: name.clone(),
                    }),
                    ..spec("", false)
                },
            ],
            look_past_marks: true,
            example: None,
            value: None,
        };
        // Without a kern feature the rule brings its own, which the next save
        // writes into the same file.
        let first = apply(&mut layer, create("one"));
        assert!(first.features[0].insert);
        as_ufo(&mut layer);

        // From then on, rules go into that feature, and the class is reused.
        let second = apply(&mut layer, create("two"));
        assert!(second.features.is_empty() && second.classes.is_empty());
        let code = &second.prefixes["anonymous"];
        assert_eq!(code.matches("feature kern").count(), 1);
        assert!(code.find("lookup two").unwrap() < code.rfind(AUTOMATIC_MARKER).unwrap());
        let id = second.rule_id.unwrap();
        let listed = list_rules(&layer);
        assert!(listed.rules.iter().any(|rule| rule.id == id));
        assert!(listed.kerning_groups.values().any(|group| group.name == name));

        // The class still follows its group.
        layer.second_kern_groups_mut()[name.as_str()] = members[..1].to_vec();
        let synced = plan_kerning_group_classes(&layer);
        assert!(synced.prefixes["anonymous"]
            .contains(&format!("[{KERNING_GROUP_PREFIX}second {name}\n{}\n]", members[0])));
        apply_plan(&mut layer, &synced).unwrap();
        assert_eq!(plan_kerning_group_classes(&layer), EditPlan::default());

        let before = list_rules(&layer).rules.len();
        apply(&mut layer, RuleEdit::Delete { rule_id: id });
        assert_eq!(list_rules(&layer).rules.len(), before - 1);
    }

    #[test]
    fn matching_follows_ignore_lines_and_mark_filters() {
        let layer = fustat();
        let hits = |names: &[&str]| -> Vec<String> {
            let run: Vec<SmolStr> = names.iter().map(SmolStr::new).collect();
            match_rules(&layer, &[run]).into_iter().map(|hit| hit.rule_id).collect()
        };
        let dot = "behdotbelow-ar";
        let dot = if layer.get_glyph(dot).is_some() { dot.to_string() } else {
            FontCode::parse(&layer).classes["behdotbelow"][0].to_string()
        };
        assert_eq!(hits(&["behDotless-ar.init", &dot, "alef-ar.fina"]).len(), 1);
        assert_eq!(hits(&["behDotless-ar.init", &dot, "alef-ar.fina", "kasra-ar"]).len(), 0);
        assert_eq!(hits(&["behDotless-ar.init", &dot, "fatha-ar", "alef-ar.fina"]).len(), 1);
        assert_eq!(hits(&["behDotless-ar.medi", &dot, "alef-ar.fina"]).len(), 0);
    }

    #[test]
    fn classes_are_listed_by_size() {
        let classes = classes_with_glyph(&fustat(), "dotbelow-ar");
        assert!(classes.iter().any(|(name, size)| name == "behdotbelow" && *size > 1));
        assert!(classes.windows(2).all(|pair| pair[0].1 <= pair[1].1));
    }

    /// The browser holds only the glyphs in use; the others are names.
    #[test]
    fn a_partly_loaded_font_reads_rules_but_asks_for_marks_before_writing() {
        let full = fustat();
        let mut shared = (**full.root_shared()).clone();
        let kept = ["behDotless-ar.init", "dotbelow-ar", "dal-ar.fina"];
        shared.glyphs.retain(|glyph| kept.contains(&glyph.name.as_str()));
        shared.glyph_index = std::sync::Arc::new(
            shared.glyphs.iter().enumerate().map(|(i, g)| (g.name.clone(), i)).collect(),
        );
        let layer = FontLayer::from_shared(std::sync::Arc::new(shared));

        let listed = |layer| serde_json::to_value(list_rules(layer).rules).unwrap();
        assert_eq!(listed(&layer), listed(&full));
        let edit = low_join(&full);
        let plan = plan_edit(&layer, &edit).unwrap();
        assert!(plan.needs_glyphs.iter().any(|name| name == "twodotshorizontalbelow-ar"));
        assert!(plan.features.is_empty() && plan.rule_id.is_none());
        assert!(apply_plan(&mut layer.clone(), &plan).is_err());

        let unloaded: HashMap<SmolStr, Vec<u32>> = full
            .glyph_order()
            .iter()
            .filter_map(|name| Some((name.clone(), full.get_glyph(name)?.codepoints.clone())))
            .collect();
        let id = &list_rules(&full).rules[0].id;
        assert_eq!(
            example_candidates(&layer, id, &unloaded).unwrap().text,
            example_candidates(&full, id, &HashMap::new()).unwrap().text
        );
    }

    #[test]
    fn unknown_names_and_rules_without_context_are_refused() {
        let layer = fustat();
        let create = |slots| RuleEdit::Create {
            kind: RuleKind::Marks,
            lookup: None,
            slots,
            look_past_marks: true,
            example: None,
            value: None,
        };
        for slots in [
            vec![spec("nosuchglyph", true), spec("alef-ar", false)],
            vec![spec("@nosuchclass", true), spec("alef-ar", false)],
            vec![spec("alef-ar", true)],
            vec![spec("alef-ar", false), spec("reh-ar", false)],
        ] {
            assert!(plan_edit(&layer, &create(slots)).is_err());
        }
    }

    #[test]
    fn a_rule_for_glyphs_another_rule_covers_goes_ahead_of_it() {
        let mut layer = fustat();
        let edit = low_join(&layer);
        let wide = apply(&mut layer, edit).rule_id.unwrap();
        let over = |glyphs: [&str; 3], text: Option<&str>| RuleEdit::CreateOverride {
            rule_id: wide.clone(),
            slots: named(&glyphs),
            example: text.map(|text| RuleExample { text: text.into(), features: vec![] }),
        };
        let dot = list_rules(&layer).rules.iter().find(|r| r.id == wide).unwrap().slots[1].glyphs[0].clone();
        assert!(plan_edit(&layer, &over(["behDotless-ar.init", &dot, "alef-ar.fina"], None)).is_err());
        let id = apply(&mut layer, over(["behDotless-ar.init", &dot, "reh-ar.fina"], Some("بر")))
            .rule_id
            .unwrap();
        let code = feature_code(&layer, "mkmk").to_string();
        let text = format!("lookup low_join {{\n    lookupflag UseMarkFilteringSet @behdotbelow;\n    # Example: بر\n    pos behDotless-ar.init {dot}' <${}_x 0 0 0> reh-ar.fina;\n    # Example: بد\n    pos behDotless-ar.init @behdotbelow' <$low_join_x 0 0 0> [dal-ar.fina reh-ar.fina];\n}} low_join;\n",
            identifier(&format!("{dot}_before_reh-ar.fina")));
        assert!(code.contains(&text), "{code}");

        let list = list_rules(&layer);
        let at = list.rules.iter().position(|rule| rule.id == id).unwrap();
        let (new, old) = (&list.rules[at], &list.rules[at + 1]);
        assert!(new.shared_with.is_empty() && old.shared_with.is_empty());
        assert!(matches!(new.between, BetweenMarks::LookPast));
        assert_eq!(new.example.as_ref().unwrap().text, "بر");
        assert_eq!(old.example.as_ref().unwrap().text, "بد");
        let values = |rule: &PositioningRule| match &rule.slots[1].value.as_ref().unwrap().amounts[0] {
            Amount::Number { name } => list.numbers[name.as_str()].values().copied().collect::<Vec<_>>(),
            other => panic!("{other:?}"),
        };
        assert_eq!(values(new), values(old));
        let run = vec!["behDotless-ar.init".into(), SmolStr::new(&dot), "reh-ar.fina".into()];
        let hits = match_rules(&layer, &[run]);
        assert!(hits.iter().any(|hit| hit.rule_id == new.id));
        assert!(!hits.iter().any(|hit| hit.rule_id == old.id));

        #[cfg(all(feature = "compiler", feature = "shaping"))]
        {
            use crate::shaping::shape_ttf_bytes;
            let shape = |layer: &FontLayer, text: &str| -> Vec<i32> {
                shape_ttf_bytes(&compile(layer), text, &[("wght", 200.0)], &[])
                    .unwrap()
                    .iter()
                    .map(|glyph| glyph.x_offset)
                    .collect()
            };
            let before = (shape(&layer, "بر"), shape(&layer, "بد"));
            let value = ValueEdit {
                slot: 1,
                station_id: station(&layer, 0),
                amounts: [Some(-70.0), None, None, None],
            };
            apply(&mut layer, RuleEdit::SetValue { rule_id: id.clone(), value, only_this_rule: false });
            let after = (shape(&layer, "بر"), shape(&layer, "بد"));
            let moved: Vec<i32> =
                after.0.iter().zip(&before.0).map(|(a, b)| a - b).filter(|d| *d != 0).collect();
            // In place of the wide rule’s −30, not on top of it.
            assert_eq!(moved, [-40]);
            assert_eq!(after.1, before.1);
        }

        apply(&mut layer, RuleEdit::Delete { rule_id: id });
        let code = feature_code(&layer, "mkmk");
        assert!(!code.contains("before_reh"), "{code}");
        assert!(code.contains("# Example: بد\n    pos behDotless-ar.init @behdotbelow'"), "{code}");
    }

    /// `kasra` on an alef that follows a reh, 80 down at the first station.
    fn low_kasra(layer: &FontLayer, before: &[&str]) -> RuleEdit {
        let mut slots: Vec<SlotSpec> = before.iter().map(|name| spec(name, false)).collect();
        slots.extend([spec("alef-ar.short", false), spec("kasra-ar", true)]);
        RuleEdit::Create {
            kind: RuleKind::Marks,
            lookup: Some("low_kasra".into()),
            value: Some(ValueEdit {
                slot: slots.len() - 1,
                station_id: station(layer, 0),
                amounts: [None, Some(-80.0), None, None],
            }),
            slots,
            look_past_marks: true,
            example: None,
        }
    }

    fn lines_of(layer: &FontLayer, lookup: &str) -> Vec<String> {
        let code = feature_code(layer, "mkmk");
        let start = code.find(&format!("lookup {lookup} {{")).unwrap();
        let end = start + code[start..].find('}').unwrap();
        code[start..end].lines().map(str::trim).filter(|l| l.starts_with("pos")).map(String::from).collect()
    }

    fn rule(layer: &FontLayer, id: &str) -> PositioningRule {
        list_rules(layer).rules.into_iter().find(|rule| rule.id == id).unwrap()
    }

    fn hits(layer: &FontLayer, run: &[&str]) -> Vec<(String, Vec<usize>)> {
        match_rules(layer, &[run.iter().map(SmolStr::new).collect()])
            .into_iter()
            .map(|hit| (hit.rule_id, hit.glyphs))
            .collect()
    }

    #[test]
    fn a_rule_looks_past_the_mark_it_moves_on_another_letter() {
        let mut layer = fustat();
        let names = number_names(&layer);
        let edit = low_kasra(&layer, &["reh-ar.fina"]);
        let id = apply(&mut layer, edit).rule_id.unwrap();
        let both = [
            "pos reh-ar.fina alef-ar.short kasra-ar' <0 $low_kasra_y 0 0>;",
            "pos reh-ar.fina kasra-ar alef-ar.short kasra-ar' <0 $low_kasra_y 0 0>;",
        ];
        assert_eq!(lines_of(&layer, "low_kasra"), both);

        // One rule, and the same slots whichever line applies.
        let list = list_rules(&layer);
        assert_eq!(list.rules.iter().filter(|r| r.lookup == "low_kasra").count(), 1);
        assert_eq!(rule(&layer, &id).slots.len(), 3);
        assert!(rule(&layer, &id).unignored.is_none());
        let plain = ["reh-ar.fina", "alef-ar.short", "kasra-ar"];
        let vowelled = ["reh-ar.fina", "kasra-ar", "alef-ar.short", "kasra-ar"];
        assert_eq!(hits(&layer, &plain), [(id.clone(), vec![0, 1, 2])]);
        assert_eq!(hits(&layer, &vowelled), [(id.clone(), vec![0, 2, 3])]);

        #[cfg(all(feature = "compiler", feature = "shaping"))]
        {
            use crate::shaping::shape_ttf_bytes;
            let light = [("wght", 200.0)];
            let offsets = |font: &[u8], text: &str| -> Vec<i32> {
                let glyphs = shape_ttf_bytes(font, text, &light, &[]).unwrap();
                glyphs.iter().map(|glyph| glyph.y_offset).collect()
            };
            let (before, after) = (compile(&fustat()), compile(&layer));
            for text in ["مراِ", "مرِاِ", "مرَّاِ", "مرِّاِ"] {
                let moved: Vec<i32> = offsets(&after, text)
                    .iter()
                    .zip(offsets(&before, text))
                    .map(|(a, b)| a - b)
                    .collect();
                // Right to left: the alef’s kasra comes out first.
                assert_eq!((moved[0], &moved[1..]), (-80, &vec![0; moved.len() - 1][..]), "{text}");
            }
        }

        // An amount given to a rule of zeros, and other slots, reach all lines.
        let value = ValueEdit {
            slot: 2,
            station_id: station(&layer, 0),
            amounts: [Some(15.0), None, None, None],
        };
        apply(&mut layer, RuleEdit::SetValue { rule_id: id.clone(), value, only_this_rule: false });
        assert!(lines_of(&layer, "low_kasra").iter().all(|l| l.ends_with("<$low_kasra_x $low_kasra_y 0 0>;")));
        let keep = |from, moves| SlotSpec { from: Some(from), ..spec("", moves) };
        let slots = vec![spec("reh-ar.fina dal-ar.fina", false), keep(1, false), keep(2, true)];
        apply(&mut layer, RuleEdit::SetSlots { rule_id: id.clone(), slots });
        let lines = lines_of(&layer, "low_kasra");
        assert_eq!(lines.len(), 2);
        assert!(lines.iter().all(|l| l.starts_with("pos [reh-ar.fina dal-ar.fina] ")), "{lines:?}");

        // Any mark stops it, then none does again.
        apply(&mut layer, RuleEdit::SetBetween { rule_id: id.clone(), look_past_marks: false });
        assert_eq!(lines_of(&layer, "low_kasra").len(), 1);
        assert!(matches!(rule(&layer, &id).between, BetweenMarks::Stop));
        apply(&mut layer, RuleEdit::SetBetween { rule_id: id.clone(), look_past_marks: true });
        assert_eq!(lines_of(&layer, "low_kasra"), lines);

        apply(&mut layer, RuleEdit::Delete { rule_id: id });
        assert!(!feature_code(&layer, "mkmk").contains("low_kasra"));
        assert_eq!(number_names(&layer), names);
    }

    #[test]
    fn a_mark_looked_past_can_become_part_of_an_overriding_rule() {
        let mut layer = fustat();
        let edit = low_kasra(&layer, &["reh-ar.fina"]);
        let wide = apply(&mut layer, edit).rule_id.unwrap();
        let with = |mark: &str| RuleEdit::CreateOverride {
            rule_id: wide.clone(),
            slots: [("reh-ar.fina", Some(0)), (mark, None), ("alef-ar.short", Some(1)), ("kasra-ar", Some(2))]
                .into_iter()
                .map(|(glyph, from)| OverrideSlot { glyph: glyph.into(), from })
                .collect(),
            example: None,
        };
        assert!(plan_edit(&layer, &with("alef-ar.short")).is_err());
        let vowelled = ["reh-ar.fina", "kasra-ar", "alef-ar.short", "kasra-ar"];
        let mut other = layer.clone();

        let id = apply(&mut layer, with("kasra-ar")).rule_id.unwrap();
        let list = list_rules(&layer);
        let rules: Vec<_> = list.rules.iter().filter(|r| r.lookup == "low_kasra").collect();
        assert_eq!(rules.iter().map(|r| r.slots.len()).collect::<Vec<_>>(), [4, 3]);
        assert!(rules.iter().all(|r| r.unignored.is_none()));
        assert_eq!(hits(&layer, &vowelled), [(id, vec![0, 1, 2, 3])]);

        // A mark that was filtered out so far: the filter lets it through, and
        // the wide rule still looks past it, alone or beside a kasra.
        let id = apply(&mut other, with("shadda-ar")).rule_id.unwrap();
        let wide = id.replace(":0", ":1");
        assert!(rule(&other, &wide).unignored.is_none(), "{}", feature_code(&other, "mkmk"));
        assert_eq!(rule(&other, &wide).slots.len(), 3);
        assert_eq!(hits(&other, &vowelled), [(wide.clone(), vec![0, 2, 3])]);
        let shadda = ["reh-ar.fina", "shadda-ar", "alef-ar.short", "kasra-ar"];
        assert_eq!(hits(&other, &shadda), [(id.clone(), vec![0, 1, 2, 3])]);
        let both = ["reh-ar.fina", "shadda-ar", "kasra-ar", "alef-ar.short", "kasra-ar"];
        assert_eq!(hits(&other, &both), [(id.clone(), vec![0, 1, 3, 4])]);
        let turned = ["reh-ar.fina", "kasra-ar", "shadda-ar", "alef-ar.short", "kasra-ar"];
        assert_eq!(hits(&other, &turned).len(), 1);
        let own = ["reh-ar.fina", "alef-ar.short", "shadda-ar", "kasra-ar"];
        assert_eq!(hits(&other, &own), [(wide, vec![0, 1, 3])]);

        // Without it, the filter and the lines are as they were.
        let before = lines_of(&layer, "low_kasra").split_off(1);
        apply(&mut other, RuleEdit::Delete { rule_id: id });
        assert_eq!(lines_of(&other, "low_kasra"), before);
    }

    #[test]
    fn a_rule_for_a_mark_looked_past_stays_apart_with_the_same_amounts() {
        let mut layer = fustat();
        let RuleEdit::Create { kind, lookup, slots, .. } = low_kasra(&layer, &["reh-ar.fina"]) else {
            unreachable!()
        };
        let edit =
            RuleEdit::Create { kind, lookup, value: None, slots, look_past_marks: true, example: None };
        let wide = apply(&mut layer, edit).rule_id.unwrap();
        let before = feature_code(&layer, "mkmk").to_string();
        let edit = RuleEdit::CreateOverride {
            rule_id: wide,
            slots: [("reh-ar.fina", Some(0)), ("kasra-ar", None), ("alef-ar.short", Some(1)), ("kasra-ar", Some(2))]
                .into_iter()
                .map(|(glyph, from)| OverrideSlot { glyph: glyph.into(), from })
                .collect(),
            example: None,
        };
        let id = apply(&mut layer, edit).rule_id.unwrap();
        assert!(lines_of(&layer, "low_kasra").iter().all(|line| line.ends_with("<0 0 0 0>;")));
        assert_eq!(rule(&layer, &id).slots.len(), 4);
        assert_eq!(rule(&layer, &id.replace(":0", ":1")).slots.len(), 3);
        let vowelled = ["reh-ar.fina", "kasra-ar", "alef-ar.short", "kasra-ar"];
        assert_eq!(hits(&layer, &vowelled), [(id.clone(), vec![0, 1, 2, 3])]);
        apply(&mut layer, RuleEdit::Delete { rule_id: id });
        assert_eq!(feature_code(&layer, "mkmk"), before);
    }

    #[test]
    fn lines_are_limited_and_single_ones_from_the_font_are_kept() {
        let mut layer = fustat();
        let edit = low_kasra(&layer, &["behDotless-ar.init", "behDotless-ar.medi", "behDotless-ar.medi", "reh-ar.fina"]);
        let id = apply(&mut layer, edit).rule_id.unwrap();
        assert_eq!(lines_of(&layer, "low_kasra").len(), 8);
        let rule_now = rule(&layer, &id);
        assert!(rule_now.unignored.unwrap().is_limited);
        assert_eq!(rule_now.slots.len(), 6);

        // One line written by hand stays one line until the user asks for more.
        let mut layer = fustat();
        let mkmk = layer.features().features.iter().position(|(tag, _)| tag == "mkmk");
        let line = "pos reh-ar.fina alef-ar.short kasra-ar' <0 -9 0 0>;";
        let mut plan = EditPlan::default();
        plan.features.push(FeatureCodeEdit {
            index: mkmk.unwrap_or(layer.features().features.len()),
            tag: "mkmk".into(),
            code: format!("lookup own {{\n    lookupflag UseMarkFilteringSet [kasra-ar];\n    {line}\n}} own;\n"),
            insert: mkmk.is_none(),
        });
        apply_plan(&mut layer, &plan).unwrap();
        let id = list_rules(&layer).rules.into_iter().find(|r| r.lookup == "own").unwrap().id;
        assert!(rule(&layer, &id).unignored.is_some_and(|marks| !marks.is_limited));
        let keep = |from, moves| SlotSpec { from: Some(from), ..spec("", moves) };
        let slots = vec![spec("dal-ar.fina", false), keep(1, false), keep(2, true)];
        apply(&mut layer, RuleEdit::SetSlots { rule_id: id.clone(), slots });
        assert_eq!(lines_of(&layer, "own").len(), 1);
        apply(&mut layer, RuleEdit::SetBetween { rule_id: id.clone(), look_past_marks: true });
        assert_eq!(lines_of(&layer, "own").len(), 2);
        assert!(rule(&layer, &id).unignored.is_none());
    }

    #[test]
    fn a_loose_rule_keeps_its_comments_when_another_goes_ahead_of_it() {
        let mut layer = fustat();
        let own = "# Example: AVA\npos @Uppercase V' -20 A;\n";
        let kern = layer.features().features.iter().position(|(tag, _)| tag == "kern");
        let mut plan = EditPlan::default();
        plan.features.push(FeatureCodeEdit {
            index: kern.unwrap_or(layer.features().features.len()),
            tag: "kern".into(),
            code: own.into(),
            insert: kern.is_none(),
        });
        apply_plan(&mut layer, &plan).unwrap();
        let wide = list_rules(&layer).rules.into_iter().find(|r| r.feature_tag == "kern").unwrap();
        let slots = named(&["L", "V", "A"]);
        let example = Some(RuleExample { text: "LVA".into(), features: vec![] });
        apply(&mut layer, RuleEdit::CreateOverride { rule_id: wide.id, slots, example });
        assert_eq!(feature_code(&layer, "kern"), format!("# Example: LVA\npos L V' -20 A;\n{own}"));
    }

    #[cfg(all(feature = "compiler", feature = "shaping"))]
    fn compile(layer: &FontLayer) -> Vec<u8> {
        let mut font = layer.materialize_font(None);
        // The editor’s fonts keep the working names; this compiler has no switch.
        for glyph in font.glyphs.iter_mut() {
            glyph.production_name = Some(glyph.name.clone());
        }
        crate::compile::compile_materialized_font(font, &crate::compile::CompileRequest::default())
            .expect("compiles")
    }

    #[cfg(all(feature = "compiler", feature = "shaping"))]
    #[test]
    fn a_created_rule_moves_the_dot_and_examples_are_real() {
        use crate::shaping::shape_ttf_bytes;
        let mut layer = fustat();
        let before = compile(&layer);
        let edit = low_join(&layer);
        let id = apply(&mut layer, edit).rule_id.unwrap();
        let after = compile(&layer);
        let light = [("wght", 200.0)];
        let a = shape_ttf_bytes(&before, "بد", &light, &[]).unwrap();
        let b = shape_ttf_bytes(&after, "بد", &light, &[]).unwrap();
        let moved: Vec<_> = a
            .iter()
            .zip(&b)
            .map(|(a, b)| (b.x_offset - a.x_offset, b.y_offset - a.y_offset))
            .filter(|delta| *delta != (0, 0))
            .collect();
        assert_eq!(moved, [(-30, 0)]);

        // Compiled names lose their hyphens.
        let own: HashMap<String, SmolStr> = layer
            .glyph_order()
            .iter()
            .map(|name| (name.replace('-', ""), SmolStr::new(name)))
            .collect();
        let shape = |bytes: &[u8], text: &str| -> Vec<SmolStr> {
            let mut names: Vec<SmolStr> = shape_ttf_bytes(bytes, text, &[], &[])
                .unwrap()
                .into_iter()
                .map(|glyph| own.get(&glyph.glyph_name).cloned().unwrap_or_default())
                .collect();
            if text.chars().any(is_rtl) {
                names.reverse();
            }
            names
        };
        for rule in list_rules(&layer).rules {
            assert!(!example_candidates(&layer, &rule.id, &HashMap::new()).unwrap().text.is_empty());
            let found = derive_examples(&layer, &rule.id, &HashMap::new(), |text| {
                shape(&after, text)
            })
            .unwrap();
            println!("{} {:?} missing {:?}", rule.id,
                found.examples.iter().map(|e| &e.text).collect::<Vec<_>>(), found.missing);
            assert!(!found.examples.is_empty(), "{}", rule.id);
            for example in &found.examples {
                assert_eq!(example.glyphs.len(), rule.slots.len());
                for (glyph, slot) in example.glyphs.iter().zip(&rule.slots) {
                    assert!(slot.glyphs.iter().any(|name| name == glyph));
                }
            }
        }
        let list = list_rules(&layer);
        assert!(list.rules.iter().any(|rule| rule.id == id));
    }
}
