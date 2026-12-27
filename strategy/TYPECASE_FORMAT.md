# Typecase & Typecabinet Font Format

## Status

Design record. Not scheduled. No loader or Babelfont converter is part of this note.

A human-readable, git-diff-friendly font source format in two isomorphic forms:

- **Single-file document:** `Family.typecase` — one self-contained plain-text file, easy to share, email, or archive.
- **Multi-file directory:** `Family.typecabinet/` — one compartment per glyph, kerning table, and feature file, built for git diffs and collaboration.

Both forms share one grammar, one parser, one serializer, and one **stateless canonical-byte contract**: two writers given the same semantic font always emit identical bytes, with zero reliance on incidental in-memory order or disk history. Converting between `.typecase` and `.typecabinet/` is lossless.

---

## 1. Design Principles

1. **Counterpunch Python API vocabulary.** Every top-level concept and field name mirrors the Counterpunch object model (`font`, `axes`, `stations`, `instances`, `glyphs`, `drawings`, `shapes`, `path`, `component`, `anchors`, `guides`, `background`, `variations`, `layers`, `width`, `offset`). Legacy terms (`master`, `intermediate`, `layer` for outlines) appear only at the Babelfont conversion boundary.
2. **UFO 3 + Designspace 5 + Babelfont completeness.** Every field Babelfont or UFO can store has a defined home — either as a first-class typed field, a binary asset in `images/` or `data/`, or a compact JSON `format_specific` bag.
3. **One-token git diffs.** Moving a point changes one token on one line. Adjusting spacing changes only `width:` and/or `offset:` without touching any path or component coordinates. Adding a glyph creates one `.glyph` file (plus one line in `glyph-order.txt` when the font keeps a custom glyph order) and never touches a filename manifest.
4. **No YAML surprises.** Indentation (two spaces) defines nesting. A static schema defines the type of every key. Strings never need quotes unless empty or padded with spaces, and a glyph named `no` or `true` stays a string.
5. **Zero extra keys for users.** Drawings reference stations using data the font already has — never synthetic slugs, aliases, or UUIDs.
6. **Swift, single-pass conversion.** A loader reads the format linearly into Babelfont JSON (or directly into Rust/TS structs) with zero backtracking, zero curve-extrema math, and no intermediate generic DOM.

---

## 2. Keying Drawings to Stations (Auto-Derived Station Names)

Every station drawing’s header key is **automatically derived at save-time** from `station.name.dflt` — no separate slug, alias, or UUID exists in the format. Because keys run to `:`, spaces are legal (`drawing Bold Condensed:`).

### Header rules (exact & unambiguous)

| Case | Header in `.glyph` / `.typecase` | How the loader attaches it |
| --- | --- | --- |
| **Unique, non-empty station name** | `drawing Regular:`<br>`drawing Bold Condensed:` | Matches `station.name.dflt` → `DefaultForMaster(station.id)` |
| **Duplicate station names** (e.g. two stations named “Regular”) | `drawing Regular (wght=80 wdth=100):`<br>`drawing Regular (wght=220 wdth=100):` | Matches station by name + full designspace location in `font.axes` order → `DefaultForMaster(station.id)` |
| **Empty station name** (unnamed station) | `drawing wght=220 wdth=75:` (or bare `drawing:` on a 0-axis font) | Matches unnamed station by exact full designspace location → `DefaultForMaster(station.id)` |
| **Free drawing** (not at a station) | `drawing wght=150 wdth=100:` (always full designspace location) | Contains `=` and matches no unnamed station → `FreeFloating` with `location` (no parent station stored; boundaries like `.glyphs` export derive default/nearest station automatically) |
| **Color-font layers** | `layers:` nested inside `drawing <station-key>:` with ordered `layer <palette>:` items | Bottom-to-top color layers referencing font `palettes:` (`0`, `1`, `foreground`, or literal `#rrggbb[aa]`), sharing the drawing’s `width`, `offset`, anchors, and guides |
| **Smart-component drawing** | `drawing Regular:` with `smart_location: ...` | Smart-component drawing associated with that station |
| **Background drawing** | `background:` nested inside any `drawing` | Sibling `Layer` with `is_background: true`, linked by `background_layer_id` |
| **Drawing copy** (uncompiled) | `copy Regular:` under `copies:` (with `name:` inside) | Non-compiled copy (`AssociatedWithMaster`, `name`, no location override) |
| **Variation** (bracket layers) | `variation wght=180..:` under `variations:` containing normal `drawing <station-key>:` blocks | Conditional feature-variation family (`axisRules`) |

### Edge cases & git-diff behaviour

- **Drawing order in `drawings:`:** Sorted canonically by **designspace location ascending along `font.axes`** (tie-broken by station key). Free drawings slot naturally between stations in geometric order.
- **Reordering stations in `font.type`:** **0 glyph diffs** (because `drawings:` sorts by designspace location, not `font.stations` order).
- **Moving a station’s coordinates** (`wght=220` → `wght=240`): **0 glyph diffs** (unless coordinates cross another station’s order or the station was disambiguated by location due to a duplicate/empty name).
- **Renaming a station** (“Regular” → “Roman”): updates 1 header line per glyph (`drawing Regular:` → `drawing Roman:`) — an honest diff that keeps files matching the UI with zero stale aliases.
- **Station name containing `=` or `(`:** Auto-disambiguated with full location (`<name> (<full location>)`) so it can never be mistaken for a free-drawing coordinate.
- **Sparse fonts:** Omit the `drawing` block for stations a glyph does not define. An empty drawing is a present `drawing <station-key>:` with no `shapes:`.
- **Kerning files per station:** Named deterministically from the station key (`kerning/Regular.kern`, `kerning/Bold Condensed.kern`). Because `font.type` already lists every station, `.kern` files need no `station:` header — the loader computes each station’s filename directly.

---

## 3. Package Layout (`Family.typecabinet/`)

```text
Family.typecabinet/
  font.type                    # identity, date, names, axes, stations, instances, palettes, custom_ot_values
  glyph-order.txt              # optional: one glyph name per line (only when custom order matters)
  glyphs/
    A_.glyph
    a.glyph
    f_f_i.glyph
    _notdef.glyph
  kerning/
    groups.kern                # first_kern_groups and second_kern_groups
    Regular.kern               # LTR kerning for Regular (pure pairs; filename derived from station key)
    Bold Condensed.kern
    rtl/
      Regular.kern             # only when RTL kerning exists
  features/
    config.type                # prefixes order, features order, include_paths, Features.format_specific
    classes/
      UPPERCASE.fea
    prefixes/
      languagesystems.fea
    ccmp.fea                   # named by tag (liga.fea, liga-2.fea only on duplicate tags; never numbered)
    liga.fea
  variation-sequences.txt      # only when UVS pairs exist
  images/                      # UFO-compatible PNG reference images
  data/                        # UFO-compatible arbitrary tool data (hint programs, etc.)
```

### Why there is no `glyphs/contents` manifest

In UFO, `contents.plist` is the single largest source of git merge conflicts: two people adding different glyphs on different branches always collide on the same file.

Typecabinet drops the manifest completely:

1. **Deterministic case-safe filenames.** Every glyph name maps deterministically to a filename using the standard UFO case-safe rule (`A` → `A_.glyph`, `a` → `a.glyph`, `.notdef` → `_notdef.glyph`, Windows reserved names prefixed with `_`, illegal characters replaced with `_`, names over 240 chars suffixed with an 8-hex-char SHA-256 hash).
2. **`name:` inside the file is authoritative.** Each `.glyph` file starts with `name: <glyphName>`. Loading scans `glyphs/*.glyph`, and lazy/sparse tools can jump straight to a single glyph in O(1) via the deterministic filename rule.
3. **Minimal-conflict glyph additions.** Without a `contents` manifest, adding a glyph creates `glyphs/<name>.glyph` — and if the font keeps a custom glyph order, adds one line to `glyph-order.txt` (which git merges cleanly whenever branches insert in different places, cutting UFO’s `contents.plist` + `lib.plist` shared-file surface in half). Fonts without a custom `glyph-order.txt` touch only the new `.glyph` file.
4. **`glyph-order.txt` is pure order.** One glyph name per line. Glyphs present in `glyphs/` but absent from `glyph-order.txt` append in sorted name order. Reordering glyphs never touches `.glyph` files.

### Feature filenames without renames

Feature filenames never carry positional numbers (`01-`, `02-`). Exact feature order lives strictly in `features/config.type`. Files are named by OpenType tag (`ccmp.fea`, `liga.fea`), appending `-2`, `-3` only when the same tag appears more than once (`liga.fea`, `liga-2.fea`). Reordering or inserting features touches only `features/config.type` — zero file renames.

### Human-friendly extensions

Every file inside `.typecabinet/` carries a clear extension (`.type`, `.glyph`, `.kern`, `.fea`, `.txt`) so OS file browsers, editors, and syntax highlighters recognize them immediately. Plain files and directories only — no symlinks.

---

## 4. Grammar & Schema-Directed Typing

Every `.type`, `.glyph`, `.kern`, and `.typecase` file uses the exact same line grammar:

- **Encoding:** UTF-8, LF line endings, 2-space indent, single trailing newline, no tabs, no trailing spaces.
- **Comments & blanks:** `#` starts a comment to end of line. Blank lines are ignored (canonical writers emit one blank line between top-level sections).
- **Key-value lines:** `key: value` (scalar) or `key:` followed by an indented block (map or list). Keys run to the first `:`, so kerning pairs and station names can contain spaces (`A V: -50`, `drawing Bold Condensed:`).
- **List items:** Inside a list block (`drawings:`, `layers:`, `shapes:`, `axes:`, `stations:`, `instances:`, `palettes:`, `copies:`, `variations:`, `glyphs:`), a known head keyword (`drawing`, `layer`, `path`, `component`, `axis`, `station`, `instance`, `palette`, `copy`, `variation`, `glyph`) starts a new element. Indented lines below it belong to that element.
- **Header-plus-body:** A list item or keyed entry may carry inline tokens on its header line *and* indented child fields below it (e.g. `component: acute 300 700` followed by `rotate: 15`, or `drawing Regular:` followed by `width: 600`).
- **Schema-directed types:** The parser knows the exact type of every key from a static schema table:
  - `string` — rest of line verbatim; quoted with `"..."` *only* if empty or containing leading/trailing spaces or `#`.
  - `int` / `number` — exact decimal, no `.0` on integers, shortest round-trip decimal for fractions; component `rotate:` rounded statelessly to 6 decimal degrees (`1e-6°`), stripping trailing zeros and `-0`.
  - `bool` — `true` or `false` (default values omitted on write).
  - `datetime` — ISO-8601 UTC (`2026-01-15 12:00:00Z`) for `date` (font creation date).
  - `i18n` — shorthand `key: Value` means `{"dflt": "Value"}`; an indented block gives per-language entries (`dflt:`, `de:`, `fr:`).
  - `location` — space-separated `tag=value` pairs (`wght=80 wdth=100`).
  - `hex-list` — space-separated uppercase hex (`0041 0061`).
  - `code` — multiline indented text block (indent stripped on read) for AFDKO feature code or notes.
  - `json` — **used exclusively for `format_specific` and trailing node bags**. Always one canonical compact JSON object (`keys` sorted, no extra spaces), parsed directly with `JSON.parse` / `serde_json`.

---

## 5. File Examples

### `font.type`

```text
format: 1
upm: 1000
version: 1 0
date: 2026-01-15 12:00:00Z
note: Primary production source

names:
  family_name:
    dflt: Counterpunch Sans
    de: Counterpunch Grotesk
  preferred_subfamily_name: Regular
  designer: Yanone
  copyright: Copyright 2026 Counterpunch

axes:
  axis wght:
    name: Weight
    min: 100
    default: 400
    max: 900
    map:
      100: 0
      400: 80
      900: 220
  axis wdth:
    name: Width
    min: 75
    default: 100
    max: 100

cross_axis_mappings:
  mapping:
    description: Narrow heavy weights slightly
    input: wght=220 wdth=100
    output: wght=220 wdth=95

stations:
  station Regular:
    location: wght=80 wdth=100
    metrics:
      ascender: 800
      descender: -200
      cap_height: 700
      x_height: 500
    guides:
      overshoot: 0 512
        color: 0.2 0.6 1 0.5
    custom_ot_values:
      cff_blue_values: -12 0 500 512 700 712

  station Bold Condensed:
    location: wght=220 wdth=75
    metrics:
      ascender: 800
      descender: -200
      cap_height: 700
      x_height: 510

instances:
  instance Regular:
    location: wght=80 wdth=100
    linked_style: Regular
  instance Bold Condensed:
    location: wght=220 wdth=75

palettes:
  palette Default:
    usable_with: light
    0: #e61a1a
    1: #1a1ae6
  palette Dark:
    usable_with: dark
    0: #ff5555
    1: #6688ff

custom_ot_values:
  os2_vendor_id: CNTP
  os2_fs_type: 0
  post_is_fixed_pitch: false

format_specific: {"com.schriftgestalt.Glyphs.appVersion":"3401"}
```

### `glyphs/A_.glyph`

```text
name: A
unicode: 0041
category: Base
left_metrics_key: H
right_metrics_key: H

drawings:
  drawing Regular:
    width: 600
    offset: 10
    shapes:
      path: l 118 0 cs 158 40 {"com.schriftgestalt.Glyphs.userData":{"label":"entry"}} l 530 0 l 530 700 l 118 700
        subtraction: true
      component: acute 300 700
        rotate: 15
        auto_align: false
      path: open m 0 0 l 100 0
    anchors:
      top: 300 700
        format_specific: {"com.schriftgestalt.Glyphs.anchorLocked":true}
    guides:
      xheight: 0 500
    background:
      shapes:
        path: l 90 0 l 510 0 l 510 690 l 90 690
    format_specific: {"com.schriftgestalt.Glyphs.colorLabel":3}

  drawing wght=150 wdth=100:
    width: 620
    shapes:
      path: l 110 0 l 550 0 l 550 700 l 110 700

  drawing Bold Condensed:
    width: 560
    shapes:
      path: l 100 0 l 500 0 l 500 700 l 100 700

copies:
  copy Regular:
    name: Dec 12 sketch
    width: 600
    shapes:
      path: l 100 0 l 500 0 l 500 700 l 100 700

variations:
  variation wght=180..:
    drawing Regular:
      width: 600
      shapes:
        path: l 110 0 l 530 0 l 530 700 l 110 700
```

#### Shapes ordering & color layers

- **`shapes:` is one freely sortable list** interleaving `path:` and `component:` entries in exact z-order (required for `fip001` boolean subtraction and matching `Babelfont::Layer.shapes` and the upcoming `drawing.shapes` Python API).
- **Color fonts** nest an ordered `layers:` block inside `drawing:` — list order is bottom-to-top z-order, no `layer_index` needed, and colors reference `palettes:` in `font.type` (CPAL v0/v1) rather than repeating RGBA values on every glyph:

```text
drawings:
  drawing Regular:
    width: 600
    offset: 10
    anchors:
      top: 300 700
    layers:
      layer 0:
        shapes:
          path: l 118 0 l 530 0 l 530 700 l 118 700
      layer 1:
        shapes:
          path: l 200 100 l 450 100 l 450 600 l 200 600
      layer foreground:
        shapes:
          component: accent 0 0
```

Because `layers:` sits inside each station’s `drawing:`, future COLRv1 paints (`alpha:`, `blend:`, linear/radial/sweep gradients) interpolate naturally across stations.

#### Node group tokens (on `path:` lines)

Direct 1:1 spelling of Babelfont nodes — no curve-topology rebuilding:

| Token | Meaning | Token | Meaning |
| --- | --- | --- | --- |
| `m x y` | Move | `ms x y` | Smooth move |
| `l x y` | Line | `ls x y` | Smooth line |
| `o x y` | Off-curve | `c x y` | Cubic curve |
| `cs x y` | Smooth cubic | `q x y` | Quadratic curve |
| `qs x y` | Smooth quadratic | `{...}` | Optional trailing node `format_specific` |

### `kerning/groups.kern` & `kerning/Regular.kern`

```text
# kerning/groups.kern
first:
  A:
    A
    Aacute
    Agrave
second:
  T:
    T
    Tcedilla
```

```text
# kerning/Regular.kern
@A @T: -40
@A o: -20
A T: -30
A V: -50
```

- Multiple group membership on the same side is allowed (unlike UFO’s one-group restriction).
- Group order under `first:` and `second:` is semantic (first-listed group wins on multi-group lookup); glyph members inside each group are sorted lexicographically.
- Zero-value pairs are omitted unless overriding a non-zero group pair.
- `kerning/rtl/Regular.kern` uses the exact same syntax.

### `features/`

- `features/config.type` holds **only font-level structure**: `prefixes:` (ordered list of prefix names, since prefix order matters in AFDKO), `features:` (ordered list of feature filenames, preserving exact OpenType execution order), `include_paths:`, and font-level `Features.format_specific`.
- `features/classes/<Name>.fea`, `features/prefixes/<Name>.fea`, and `features/<tag>.fea` are **valid AFDKO `.fea` files** with zero extra indentation. Per-item metadata lives at the top of the `.fea` file as optional leading `#` comment directives (omitted when default/empty):

```fea
# automatic: true
# format_specific: {"com.schriftgestalt.Glyphs.disabled":true,"com.schriftgestalt.Glyphs.notes":"old liga"}
sub f i by f_i;
```

Any `#` comment that isn’t a leading `# automatic:` or `# format_specific:` directive is preserved verbatim as a normal AFDKO comment. (In single-file `.typecase`, each class/prefix/feature uses a standard indented `code:` block so everything stays under one parser.)

### Single-file form (`Family.typecase`)

Uses the exact same grammar in one file: `font.type` content at the top, followed by `kern_groups:`, `kerning:` (one `station <station-key>:` block per station, plus `kerning_rtl:` when present), `features:`, `variation_sequences:`, `glyphs:` (each `glyph <name>:` block identical to a `.glyph` file, in glyph order), and optional base64 `images:` / `data:` blocks.

---

## 6. Spacing Without Rewriting Nodes (`width` + `offset`)

To keep pure spacing edits as 1–2 line git diffs across **every** drawing type — with zero `bounds:` caching, zero rounding rules, and zero cross-glyph cascades — the format defines two uniform fields on every drawing:

- **`width:`** — the advance width (always written).
- **`offset:`** — optional horizontal shift applied to all stored shapes, anchors, and color layers (defaults to `0`; omitted when `0`).

### How it works

- **Every drawing** (path-only, auto-aligned composite, manual composite, mixed paths + components, color, or inkless) uses the exact same schema.
- **On load:** `screen_x = local_x + offset` for every path node, anchor, and component translation across all shapes and color layers. Instant O(1) pass, zero curve-extrema math.
- **On spacing edits (once `offset` is active in the live model):**
  - Adjusting `rsb` changes only `width:` (1 line).
  - Adjusting `lsb` changes only `offset:` and `width:` (1–2 lines, **0 path or component lines touched**).
  - Before `offset` is adopted in the live model, `offset` is simply `0` (omitted), so format v1 works immediately with no format version bump later.
- **Interpolation:** `width` and `offset` both interpolate linearly across variable axes (unlike `lsb`/`rsb`, which fail to interpolate linearly when curve extremes shift between nodes).
- **UI & Python API:** `drawing.lsb` and `drawing.rsb` stay computed properties, just like today — editing `drawing.lsb` updates `offset` and `width` instead of shifting every node.
- **Foreign-format export & import:** Exporting to formats without `offset` (UFO, `.glyphs`, Designspace, compiled binaries) **bakes `offset` into coordinates** (`x += offset`, `offset = 0`) and never stashes `offset` in a private `lib` or `userData` key (where external edits could make it stale or cause double-shifts). Importing from UFO or `.glyphs` always starts with `offset = 0`. Because `(local_x, offset)` and `(local_x + offset, 0)` are geometrically identical, baking is 100% lossless.
- **Explicit “Bake offsets” action:** Counterpunch can expose a deliberate maintenance command to re-zero accumulated offsets across a font (`local_x += offset`, `offset = 0`) whenever a designer wants local coordinates aligned back to screen coordinates — normal saves never bake `offset` automatically.

---

## 7. Canonical Ordering Rules (Stateless Bytes)

Every collection in `.typecase` / `.typecabinet/` has an explicit, stateless ordering rule:

| Collection | Rule | Reason |
| --- | --- | --- |
| `axes`, `stations`, `instances`, `palettes`, `glyph-order.txt`, `shapes`, color `layers`, `prefixes` & `features` order, `kerning/groups.kern` group order | **Preserved** | Semantically meaningful order (rendering z-order, lookup precedence, OpenType table order) |
| `drawings:` inside a glyph | **Sorted** by designspace location ascending along `font.axes`, tie-broken by station key | Stateless; 0 glyph diffs on station reorder; natural geometric order |
| `anchors:` | **Sorted** by `(name, x, y)` | Non-semantic insertion order |
| `guides:` | **Sorted** by `(name, y, x, angle)` (named first) | Non-semantic insertion order |
| `copies:` | **Sorted** by `(station_key, name)` | Non-semantic insertion order |
| `variations:` | **Sorted** by axis rules in `font.axes` order (`min`, `max`) | Non-semantic insertion order |
| `cross_axis_mappings:` | **Sorted** by `(input, output)` in `font.axes` order | Non-semantic insertion order |
| `kerning` pairs | **Sorted** lexicographically by `(first, second)` | Clean 1-line pair diffs |
| `kerning/groups.kern` members | **Sorted** lexicographically by glyph name | Reordering glyphs never dirties groups |
| `variation-sequences.txt` | **Sorted** by `(base_codepoint, selector_codepoint)` | Clean diffs |
| `format_specific` JSON keys | **Sorted** lexicographically, compact single-line JSON | Byte-identical round-trips |

---

## 8. UFO 3 & Babelfont Completeness Checklist

| Domain | Babelfont / UFO coverage | Where it lives in Typecabinet |
| --- | --- | --- |
| Font metadata | `upm`, `version`, `date` (creation date), `note`, all 23 localized `names`, `custom_ot_values` (`head`, `OS/2`, `post`, `CFF`) | `font.type` |
| Designspace | `axes` (`min`, `default`, `max`, `map`, `values`, `hidden`), `cross_axis_mappings` (avar2), `stations`, `instances` (`custom_names`, `variable`, `linked_style`) | `font.type` |
| Station data | `name`, `location`, `active`, all 30+ `MetricType`s + custom metrics, `guides`, `custom_ot_values` | `font.type` |
| Color palettes | Font-level CPAL v0/v1 palettes (`usable_with: light \| dark`, localized names, `#rrggbb[aa]` slots); raw `ufo2ft` color lib keys round-trip via `format_specific` until Babelfont compiles COLR/CPAL | `font.type` |
| Glyphs | `name`, `production_name`, `codepoints`, `category`, `exported`, `direction`, `component_axes`, `left_metrics_key`, `right_metrics_key` | `glyphs/*.glyph` |
| Drawings | Station key or full free-drawing `location`, `active`, `width`, optional `offset`, `vertical_advance`, `vertical_origin`, `left_metrics_key`/`right_metrics_key`, ordered color `layers:` (referencing `palettes:`), `smart_location`, `background`, `copies`, `variations` | `glyphs/*.glyph` |
| Shapes | Freely sortable single list of `path` (open/closed, `subtraction`) + `component` (decomposed `translation`, `scale`, `rotate`, `skew`, `order`, variable `location`, `anchor`, `auto_align`) | `glyphs/*.glyph` |
| Nodes, Anchors, Guides | All 9 node types + smooth + per-node bag; named anchors (including `caret_`/`vcaret_`); horizontal/vertical/angled guides + color | `glyphs/*.glyph` |
| Kerning | Multi-membership `first`/`second` groups; per-station LTR & RTL pairs; explicit zero overrides | `kerning/` |
| Features | `classes`, `prefixes`, ordered `features` (including duplicate tags via `tag-2.fea`), `include_paths`, `automatic` flag | `features/` |
| CJK UVS | `variation_sequences` | `variation-sequences.txt` |
| Reference images & blobs | UFO `images/*.png` + glyph `image` transform/color; UFO `data/*` | `images/`, `data/` (or base64 in `.typecase`) |
| Unknown / app-specific data | UFO `lib`, Glyphs `userData`/`customParameters`/`attr`, Fontra `customData`, plugin settings | Compact sorted JSON `format_specific` on all 13 Babelfont types |

Machine-local fields (`source` path, CRDT/session IDs, per-glyph save timestamps like `last_change`) are excluded so saves are deterministic across machines.

---

## 9. Conversion Pipeline & Implementation Plan

### Conversion architecture (Rust in `babelfont-rs` + WASM/TS in `editor`)

Putting the canonical parser and serializer in `babelfont-rs` (alongside `convertors/ufo.rs` and `convertors/glyphs3.rs`) gives both the Rust CLI/compiler and the Counterpunch browser editor (via WASM) the exact same byte-identical implementation.

**Load (`Typecase / Typecabinet → Babelfont::Font`):**
1. Parse `font.type` via the line-indent scanner into `Font` metadata, `date`, `axes`, `cross_axis_mappings`, `stations` (minting deterministic or fresh station IDs), `instances`, and `palettes`. Build the station lookup table (`station_key → station_id`, computing automatic full-location disambiguation for duplicate or empty station names).
2. Parse `kerning/groups.kern` and, for each station in `font.type`, load its deterministically named `kerning/<station-filename>.kern` (and `kerning/rtl/<station-filename>.kern` if present).
3. Parse `features/` and optional `variation-sequences.txt`.
4. Read `glyph-order.txt` (if present) and parse `glyphs/*.glyph` (parallelizable across files). For each drawing, resolve its header via the station lookup table (or load as `FreeFloating` with full `location`), preserve `offset` (or apply `+offset` into coordinates when loading into an offset-unaware consumer), and flatten `background:`/`copies:`/`variations:`/`layers:` into Babelfont `layers[]`.
5. Order glyphs by `glyph-order.txt` (appending unlisted glyphs sorted by name).

**Save (`Babelfont::Font → Typecase / Typecabinet`):**
1. Derive each station’s canonical key (`station.name.dflt`, auto-disambiguated with full `axis=value` location if duplicated, empty, or containing `=` / `(`).
2. Project `layers[]` back into `drawings` (sorted by designspace location along `font.axes`), nested `background`, color `layers`, `copies`, and `variations`.
3. Write `width` and optional `offset` (omitted when `0`), round `rotate` statelessly to 6 decimal degrees, and sort all non-semantic collections per Section 7.
4. Emit canonical bytes (fixed key order, omitted defaults, sorted JSON keys, LF, 2-space indent).

### Phased rollout

1. **Phase 1 — Spec & golden fixtures:** Lock the schema table and canonical-byte rules; write hand-verified golden fixtures (static Latin, variable multi-axis, duplicate/unnamed stations, Arabic RTL kerning, CJK vertical metrics + UVS, color font with CPAL palettes, smart components, variations).
2. **Phase 2 — Core Rust parser/serializer in `babelfont-rs`:** Implement both `.typecase` (single-file) and `.typecabinet/` (directory) using the shared block parser. Prove 100% lossless round-trip (`Babelfont → Typecase/Typecabinet → Babelfont` and byte-identical re-saves).
3. **Phase 3 — Editor integration:** Expose open/save in `editor` (single `.typecase` file, `.typecabinet/` disk folder, plus GitHub repository support).
4. **Phase 4 — In-memory `offset` adoption:** Adopt `offset` in `Babelfont::Layer`, Counterpunch’s live `Drawing` model, and cloud rooms (with backcompat fixtures per `AGENTS.md`) so interactive sidebearing edits leave local node coordinates untouched end-to-end.
