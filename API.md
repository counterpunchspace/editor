# Font Object Model API Documentation

*Auto-generated from JavaScript object model introspection*


## Table of Contents


- [Overview](#overview)
- [Class Reference](#class-reference)
  - [Font](#font) - 
  - [Glyph](#glyph) - 
  - [FeatureVariationGlyph](#featurevariationglyph) - An authorable view over one conditional Glyphs feature-variation drawing family.
  - [Drawing](#drawing) - A glyph’s drawing at a station, or a free drawing at a location of its own
  - [Shape](#shape) - Shape wrapper that can contain either a Component or a Path
  - [Path](#path) - Path (contour) in a drawing
  - [PathStroke](#pathstroke) - Live Glyphs 3 stroke settings on a Path (`path.stroke`).
Backed directly by `format_specific["com.schriftgestalt.Glyphs.attr"]`.
  - [PathBoolean](#pathboolean) - Non-destructive FIP001 boolean settings on a Path (`path.boolean`).
  - [Node](#node) - Point in a path
  - [PenPoint](#penpoint) - Glyphs 4 pen point attached to a `Node` (`node.penPoint` / `node.penPoints`).
Modulates stroke width, height, calligraphic angle, and position at `t = 0`
(on the node) or `0 < t < 1` (along the outgoing segment).
  - [Component](#component) - 
  - [Anchor](#anchor) - Anchor point in a drawing
  - [Guide](#guide) - 
  - [Axis](#axis) - Variation axis in a variable font
  - [Station](#station) - A station: a font-wide named location in the designspace that carries metrics, kerning and guides
  - [Instance](#instance) - Named instance in a variable font
- [Complete Examples](#complete-examples)
- [Tips and Best Practices](#tips-and-best-practices)

---

## Overview

The Font Object Model provides an object-oriented interface for manipulating font data.
All objects are lightweight facades over the underlying JSON data - changes are immediately
reflected in the font structure.

### Accessing the Font Model

```python
# Get the current font (fonteditor module is pre-loaded)
font = Font()
```

### Dictionary Access (Python wrappers)

Dictionary-like object model fields are wrapped as live Python mappings.
Use attribute access when the name is a Python identifier, including I18N
language tags (`name.dflt`) and designspace locations (`location.wght`).
Do not use `.get()`. Index kerning by pair key
(`kerning["A:V"]`).

```python
font = Font()
station = font.stations[0]

# Pair-key kerning dictionary
station.kerning["A:V"] = -80

# Per-station vertical metrics
xh = station.metrics.XHeight
station.metrics.Ascender = 800

# I18N: language tags are attributes
print(font.names.family_name.dflt)
font.names.family_name.dflt = "My Family"
font.names.family_name.de = "Meine Familie"
font.names.family_name.fr = "Ma Famille"
print(station.name.dflt)
station.name.dflt = "Standard"

# Designspace location
print(station.location)
print(station.location.wght)

# Optional snapshot copy when needed
kerning_snapshot = station.kerning.as_dict()
```

### System Notifications

`Notification(title, body="")` posts an OS notification. The first call may ask the browser for permission. The open font family name is included when a font is open. Repeating the same title and body shows the banner again without stacking a new Notification Center item.

```python
Notification("Export complete", "MyFont.otf written")
```

Use this for a requested action finishing, not as automatic confirmation of routine edits.

### Shared Plugin Context

```python
ctx = Context()
ctx.runCount = getattr(ctx, "runCount", 0) + 1
SetContextPatch({"lastRun": {"count": ctx.runCount}})
```

### Parent Navigation

All objects in the hierarchy have a `parent()` method that returns their parent object,
allowing navigation up the object tree to the root Font object.

**Example:**
```python
# Navigate from node up to font
node = font.glyphs[0].drawings[0].paths[0].nodes[0]
path = node.parent()      # Path object
shape = path.parent()     # Shape object
drawing = shape.parent()    # Drawing object
glyph = drawing.parent()    # Glyph object
font = glyph.parent()     # Font object
```

---


## Class Reference


## Font

**Access:**
```python
# fonteditor module is pre-loaded
font = Font()
```

### Properties

#### Read/Write Properties

- **`upm`** (float | int)
- **`version`** ([number, number])
- **`axes`** (list[[Axis](#axis)] | None)
- **`instances`** (list[[Instance](#instance)] | None)
- **`stations`** (list[[Station](#station)] | None)
- **`note`** (str | None)
- **`date`** (str)
- **`names`** (Names): OpenType name table. Fields are attributes (`family_name`,
`preferred_subfamily_name`, `full_name`, `copyright`, `unique_id`,
`version`, `postscript_name`, `trademark`, `manufacturer`, `designer`,
`description`, `manufacturer_url`, `designer_url`, `license`,
`license_url`, `typographic_family`, `typographic_subfamily`,
`compatible_full_name`, `sample_text`, `postscript_cid_name`,
`wws_family_name`, `wws_subfamily_name`,
`variations_postscript_name_prefix`). Access language tags as attributes
(`font.names.family_name.dflt`). Do not use `.get()`.

**Example:**
```python
print(font.names.family_name.dflt)
font.names.family_name.dflt = "My Family"
```
- **`custom_ot_values`** (dict[str, Any] | None): Font-wide OpenType table overrides as a live dict (not a list).
Known keys include `head_flags`, `head_lowest_rec_ppem`,
`os2_us_weight_class`, `os2_us_width_class`, `os2_fs_type`,
`os2_family_class`, `os2_panose`, `os2_unicode_range1`–`4`,
`os2_vendor_id`, `os2_fs_selection`, `os2_code_page_range1`/`2`,
`cff_blue_values`, `cff_other_blues`, `cff_family_blues`,
`cff_family_other_blues`, `cff_stem_snap_h`, `cff_stem_snap_v`.
Station-varying metrics belong on `Station.metrics`, not here.

**Example:**
```python
font.custom_ot_values.os2_us_weight_class = 400
```
- **`variation_sequences`** (dict | None): Unicode Variation Sequences mapped to glyph names. Nested as
selector codepoint → unicode → glyph name when present.
- **`cross_axis_mappings`** (list[Babelfont.CrossAxisMapping] | None): Cross-axis mappings (avar2) mapping input designspace coordinates to
output coordinates.
- **`features`** (dict): OpenType features as a live dict with `classes`, `prefixes`, `features`,
and optional `include_paths`. Class/prefix values are `{ code, automatic? }`.
`features` is a list of `[tag, code_dict]` pairs. Class names have no
leading `@`.

**Example:**
```python
font.features.classes["vowels"].code
font.features.features[0][0]  # feature tag
```
- **`first_kern_groups`** (dict | None): Kerning groups for the first (left, in LTR) operand: group name (no `@`)
→ glyph names. Generally keyed by the glyph's *right-side* profile.
- **`second_kern_groups`** (dict | None): Kerning groups for the second (right, in LTR) operand: group name (no `@`)
→ glyph names. Generally keyed by the glyph's *left-side* profile.
- **`source`** (str | None)

#### Read-Only Properties

- **`MAX_HYDRATED_DRAWING_WRAPPER_GLYPHS`** (Any)
- **`topologyVersion`** (float | int)
- **`docHandle`** (float | int): Rust `RustDocStore` handle backing this font in WASM linear memory.
- **`glyphCount`** (float | int)
- **`glyphs`** (list[[Glyph](#glyph)])
- **`counterpunchManagesFeatures`** (bool): Whether Counterpunch regenerates automatic OpenType features after glyph
operations. An unset font infers it from existing generator stamps.

### Methods

#### `consumeLastAutomaticCompositeRebuildUsedRustCascade() -> bool`
#### `deferMetricsKeyRecompute(glyphName: str, stationId: str | None = None) -> None`
#### `flushDeferredMetricsKeyRecomputes() -> None`
#### `consumeLastFlushedMetricsKeyTargets() -> Set<string> | None`
#### `clearDeferredMetricsKeyRecomputes() -> None`
#### `getRustDocView() -> Babelfont.Font`
Stateless Rust-backed Proxy view over this font document (zero JS heap copy).

#### `toJSON() -> Babelfont.Font`
#### `rebuildAutomaticCompositesForGlyphs(changedGlyphNames: Set<string> | None = None, options: { allowedGlyphNames?: Set<string>; preferredDrawingId?: string | null; preferredSourceGlyphName?: string | null; preserveGlyphNames?: Set<string>; stationId?: string; } | None = None) -> Set<string>`
#### `rebuildAutomaticCompositesForKerningPair(firstKey: str, secondKey: str) -> Set<string>`
Collect composite glyph names that reference any glyph matching a
kerning operand (`glyphName` or `@groupName`) via the reverse component
index.

#### `rebuildAutomaticCompositesForKerningGroupMembership(_pairSide: 'first' | 'second', glyphNames: Iterable<string>) -> Set<string>`
Rebuild automatic ligatures that use one of these glyphs as the
corresponding unattached-base operand after a kern-group membership edit.

#### `preflightManualComponentConversion() -> { convertibleGlyphNames: string[]; compositeGlyphCount: number; }`
Enable automatic alignment only on glyphs where every non-empty
foreground drawing preflights: the composition engine can place every
component (anchor attachment, unattached non-mark bases including
ligatures with LTR kerning, or a single non-mark component), and the
result matches stored translations and width on all of those drawings.
Manual components that would move, or drawings whose advance would
change, stay manual.

`compositeGlyphCount` is how many glyphs have at least one component.
`convertedGlyphNames` is the subset that this run marked automatic.

#### `convertMatchingManualComponentsToAutomatic() -> { convertedGlyphNames: Set<string>; compositeGlyphCount: number; }`
#### `collectMetricsKeyDependentGlyphs(sourceGlyphNames: Iterable<string>) -> Set<string>`
Collect glyphs whose metrics keys / automatic-offset edges depend on the
given source glyphs, whether or not their stored sidebearings currently
need updating. Used by cascading commit so live-already-synced
dependents are still persisted into Yjs.

#### `collectMetricsKeyPrerequisiteGlyphs(glyphNames: Iterable<string>) -> Set<string>`
Return the transitive metrics-key prerequisites of glyphs that must be
recomposed live. A visible glyph can reference a hidden glyph through a
metrics key (for example a.ss03 =|n); its value is not correct until the
hidden reference and its own prerequisites have settled. The live
recomposition closure uses this to close its allowed mutation set before
running the same work queue as the all-scope commit path.

#### `recomputeMetricsKeys(changedGlyphNames: Set<string> | None = None, options: { allowedGlyphNames?: Set<string>; skipAutomaticCompositeRebuild?: boolean; skipInitialAutomaticCompositeRebuild?: boolean; preserveGlyphNames?: Set<string>; stationId?: string; } | None = None) -> Set<string>`
#### `setCounterpunchManagesFeatures(on: bool) -> None`
Set the switch as an undoable edit.

#### `findGlyph(name: str) -> [Glyph](#glyph) | None`
Find a glyph by name

**Example:**
```python
glyph = font.findGlyph("A")
if glyph:
    print(glyph.name)
```

#### `renameGlyphs(renameMap: GlyphRenameMap, options: GlyphRenameOptions | None = None) -> None`
Rename glyphs and every font-owned reference to them in one undoable
transaction. The mapping is simultaneous, so swaps are safe.
`referenceRewires` is the Rename Glyph(s) dialog's optional plan:
for glyphs in the rename set, component bases and metrics keys that
are not themselves being renamed are rewritten to those targets.

#### `resolveGlyphView(name: str) -> [Glyph](#glyph) | FeatureVariationGlyph | None`
Resolve an editor glyph token to an authorable drawing view. A literal glyph
name resolves to its persisted Glyph; `base.feaVar.N` resolves to the
corresponding synthetic feature-variation family.

#### `findGlyphByCodepoint(codepoint: float | int) -> [Glyph](#glyph) | None`
Find a glyph by codepoint

**Example:**
```python
glyph = font.findGlyphByCodepoint(0x0041)  # Find 'A'
```

#### `getForwardComponentIndex() -> Map<string, Set<string>>`
#### `invalidateReverseComponentIndex() -> None`
#### `carryPureTopologyCachesFrom(prev: [Font](#font)) -> None`
Carry pure glyph-topology caches (`_reverseComponentIndex`,
`_forwardComponentIndex`, `_glyphNamesByLengthDesc`, `_glyphNameSet`)
from a previous `Font` wrapper backed by the same `RustDocStore` handle
when the sync did not touch glyph membership, names, or component shapes.
`_metricsKeyDependencyEntries` is left null so metrics-key edits rebuild
it lazily on demand.

#### `invalidateReverseComponentIndexForGlyphs(glyphNames: list[readonly string]) -> None`
Incrementally update cached component & metrics-key dependency graphs
for a small set of modified glyphs without re-scanning the entire font.

#### `invalidateMetricsKeyDependencyEntries() -> None`
Drop only the metrics-key dependency cache. Call when a metrics key is
added, changed, or removed without the glyph set changing.

#### `getGlyphNamesByLengthDesc() -> list[str]`
Returns glyph names sorted by length descending, cached. Used by metrics-key
parsing for longest-prefix matching. Cache is invalidated when glyphs are
added/removed/renamed (see `invalidateReverseComponentIndex`).

#### `findDirectGlyphsUsingComponent(componentGlyphName: str) -> list[str]`
#### `collectComponentDependentGlyphs(componentGlyphNames: Iterable<string>, options: { includeSourceGlyphNames?: boolean; retainGlyphNames?: Set<string>; } | None = None) -> Set<string>`
#### `invalidateLayoutCachesForGlyphs(glyphNames: Iterable<string>) -> None`
Invalidate automatic composition layout caches for all drawings
of the specified glyphs. Call before recomputing compositions
so that stale cached layouts from a previous frame are not reused.

#### `findGlyphsUsingComponent(componentGlyphName: str) -> list[str]`
Find all glyphs that reference a given glyph as a component
This recursively finds glyphs at each nesting level

**Example:**
```python
glyphs = font.findGlyphsUsingComponent("o")
# Returns ["ö", "õ", "ø", ...] if they use "o" as a component
```

#### `duplicateGlyph(glyph: [Glyph](#glyph), newName: str, existingDrawingIds: Set<string> | None = None) -> [Glyph](#glyph)`
#### `allocateUniqueGlyphName(baseName: str) -> str`
Next free glyph name using Glyphs-style .001 / .002 suffixes.
`a` → `a`; if taken → `a.001`, then `a.002`, …

#### `duplicateGlyphs(names: Iterable<string>) -> list[[Glyph](#glyph)]`
Duplicate each named glyph under a unique .001-style name.
Each clone is inserted directly after its source, loses codepoints,
regenerates drawing IDs, and keeps station references.

#### `findAxisByTag(tag: str) -> [Axis](#axis) | None`
Find an axis by tag

**Example:**
```python
weight_axis = font.findAxisByTag("wght")
```

#### `findStation(id: str) -> [Station](#station) | None`
Find a station by ID

#### `getStationTopologyGate() -> StationTopologyGate`
Whether stations may be added, removed, or reinterpolated now. Cloud
fonts refuse while some glyphs are not downloaded.

#### `addStation(station: Babelfont.Master | None = None, options: AddStationOptions | None = None) -> Promise<Station | null>`
#### `addAxisWithStationCopies(plan: AxisStationCopyPlan, label: str) -> Promise<void>`
Adds an axis and copies existing stations along it as one undo step.
The worker writes the core document once and each glyph's new drawings
in a single transaction per glyph.

#### `removeStationsByIds(stationIds: list[str]) -> Promise<boolean>`
#### `findInsertIndexAfterName(baseName: str) -> float | int`
Index at which to insert a new glyph that belongs with `baseName`.
Strips a trailing `.NNN` so clipboard names like `a.001` still land
with the `a` / `a.NNN` family. Prefers immediately after the last
existing family sibling; otherwise appends.

#### `addGlyph(name: str, category: Babelfont.GlyphCategory | str, options: { insertIndex?: number } | None = None) -> [Glyph](#glyph)`
Add a new glyph to the font.

Seeds one empty DefaultForMaster drawing for every font station, using
`Glyph.addDrawing()` so Python and the UI share the same constructor.

**Example:**
```python
glyph = font.addGlyph("myGlyph", "Base")
```

#### `addGlyphs(glyphs: Array<{ name: string; codepoints: number[]; category?: Babelfont.GlyphCategory | string; }>) -> list[[Glyph](#glyph)]`
Add several Unicode-backed glyphs as one undoable document edit.

#### `preflightDeleteGlyphs(names: Iterable<string>) -> GlyphDeletePreflight`
Count cleanup hits for a proposed glyph deletion and collect preview
details for the confirm dialog.

#### `deleteGlyphs(names: Iterable<string>) -> None`
Delete glyphs and clean font-owned references in one undoable
transaction. Always cleans features/classes/prefixes, metrics keys,
components, kerning (LTR + RTL), and kern-group membership (dropping
empty groups).

#### `removeGlyph(name: str) -> bool`
Remove a glyph by name

**Example:**
```python
font.removeGlyph("oldGlyph")
```

#### `toJSONString(options: { compileFacing?: boolean; glyphBodies?: ReadonlySet<string>; } | None = None) -> str`
Serialize the font back to a `.babelfont` JSON string, indented by two
spaces for readable diffs.

With `glyphBodies`, only those glyphs keep their outlines, anchors,
guides and drawing libs; every other glyph keeps its drawing metadata
(ids, stations, widths) as a cheap stub. Serializers that write some
glyphs' files still see the whole glyph set and every station's drawings.

A large font's string can go over the engine's string length limit;
`toJSONParts` serializes glyph by glyph instead.

#### `toJSONParts(options: { compileFacing?: boolean; glyphBodies?: ReadonlySet<string>; } | None = None) -> BabelfontJsonParts`
The same JSON as `toJSONString`, one string per glyph: see
`BabelfontJsonParts`. No string holds the whole font.

#### `fromJSONString(json: str) -> [Font](#font)`
Create a Font instance from JSON string

#### `fromData(data: Babelfont.Font) -> [Font](#font)`
Create a Font instance from parsed JSON data

#### `toString() -> str`
#### `analyzeFeatureTables(featureTag: str) -> { hasGSUB: boolean; hasGPOS: boolean; }`
Analyze a feature's code to determine if it contains GSUB and/or GPOS rules

**Example:**
```python
const analysis = font.analyzeFeatureTables("liga")
if (analysis.hasGSUB) console.log("Feature has substitution rules")
```

#### `analyzeOpenTypeCode(code: str) -> { hasGSUB: boolean; hasGPOS: boolean; }`
Analyze OpenType feature code to determine if it contains GSUB and/or GPOS rules
This is a general-purpose method that can analyze code from features, prefixes, or other sources

**Example:**
```python
const analysis = font.analyzeOpenTypeCode("substitute a by b;")
if (analysis.hasGSUB) console.log("Code contains substitution rules")
```

#### `analyzePrefix(prefixName: str) -> { hasGSUB: boolean; hasGPOS: boolean; }`
Analyze a prefix's code to determine if it contains GSUB and/or GPOS rules

**Example:**
```python
const analysis = font.analyzePrefix("myLookup")
if (analysis.hasGSUB) console.log("Prefix contains substitution rules")
```

#### `copy() -> [Font](#font)`
Create an isolated O(1) copy-on-write clone of this font (`trackChanges = false`)
directly in Rust `RustDocStore` (Arc-per-glyph sharing, zero JS heap copy).
Mutations on the clone never touch Yjs, undo history, or UI state, and
can be compiled or shaped via `compile()` / `shape()` in Rust.

#### `compile(options: RustCompileOptions | None = None) -> Uint8Array`
Compile this font (live or `copy()` clone) to binary TTF bytes via the
shared Rust `counterpunch-core` (`fontc`) kernel.

#### `shape(text: str, location: dict | None = None, number>, features: list[str] | None = None) -> list[unknown]`
Compile and shape `text` using pure-Rust `harfrust` inside the shared
Rust WASM kernel.

#### `close() -> None`
Release the associated Rust `RustDocStore` handle immediately.

---


## Glyph

**Access:**
```python
glyph = font.glyphs[0]
# or
glyph = font.findGlyph("A")
```

### Properties

#### Read/Write Properties

- **`leftMetricsKey`** (str | None)
- **`rightMetricsKey`** (str | None)
- **`name`** (str)
- **`production_name`** (str | None)
- **`category`** (Babelfont.GlyphCategory)
- **`codepoints`** (list[float | int] | None)
- **`exported`** (bool | None)
- **`direction`** (Babelfont.Direction | None)

#### Read-Only Properties

- **`featureVariations`** (list[FeatureVariationGlyph]): Synthetic, authorable views over this glyph's raw Glyphs feature-variation drawings.
- **`BUILTIN_CATEGORIES`** (Any)
- **`id`** (str)
- **`glyphData`** (dict | None): Read-only Unicode metadata from the bundled Glyph Data catalog.
Encoded base glyphs win over editable glyph names; dotted glyphs inherit
the identity of their base glyph before a name fallback is attempted.
A glyph with several code points (`Delta` as U+0394 and U+2206) uses
its first one.
Fields include `character`, `glyph_name`, `name`, `codepoint`,
`general_category`, `category`, `script`, `script_extensions`, `block`,
`age`, `joining_type`, `joining_group`, `decomposition`,
`combining_class`, `bidi_class`, `uppercase`, `lowercase`, `titlecase`.
- **`hasQaIssues`** (bool): Whether built-in Auto QA reports anything for this glyph, the same
checks as `qa` without building the messages. Read-only.

**Example:**
```python
if glyph.hasQaIssues:
    print(glyph.name)
```
- **`qa`** (list[GlyphQaMessage]): Read-only quality-assurance messages for this glyph. Built-in Auto QA
plus future plugin checks. Each item is a dict with `sourceId`,
`severity`, `checkId`, `message`, and `messageId`. Empty when no
checks fire. Does not write the font.

**Example:**
```python
for message in glyph.qa:
    print(message.checkId, message.message)
```
- **`drawings`** (list[[Drawing](#drawing)] | None)
- **`isCompatible`** (bool): Returns True/False based on whether the outline structure (components + paths + anchors) is compatible across all main drawings of this glyph.

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `getFeatureVariationDrawingEntries(familyId: str | None = None) -> Array<{ familyId: string; drawing: Drawing }>`
#### `addFeatureVariation(axisRules: list[dict]) -> FeatureVariationGlyph`
Create one associated feature-variation drawing for every base drawing,
copying each drawing's materialized background when present.

#### `removeFeatureVariation(featureVariation: FeatureVariationGlyph | str) -> None`
Delete every raw drawing belonging to a feature-variation family.

#### `normalizeCategory(value: Babelfont.GlyphCategory | str | None) -> Babelfont.GlyphCategory`
#### `applyComputedAnchors(anchorNames: list[str]) -> bool`
Copy computed component-stack anchors onto every foreground drawing.
An empty list writes every computed anchor; otherwise only the named
anchors that exist in the computed set are added or updated.

Only use this for advanced mark placement (for example, overriding where
subsequent marks attach on top of a composite glyph). To move components
in automatically composed glyphs, move the anchors in the underlying
base or mark glyphs instead.

**Example:**
```python
glyph.applyComputedAnchors()
glyph.applyComputedAnchors(["top"])
```

#### `addDrawing(width: float | int, station: dict | None = None, requestedDrawingId: str | None | None = None) -> [Drawing](#drawing)`
Add a new drawing to the glyph.

Default drawings (`DefaultForMaster`) use the station id as the drawing id so fontc
can resolve each source to a station location.

**Example:**
```python
drawing = glyph.addDrawing(500)  # 500 units wide
drawing = glyph.addDrawing(500, {"type": "DefaultForMaster", "master": station.id}, station.id)
```

#### `addBackgroundDrawing(foreground: [Drawing](#drawing)) -> [Drawing](#drawing)`
#### `removeDrawing(index: float | int) -> None`
Remove a drawing at the specified index

#### `removeDrawingById(id: str) -> None`
Remove a drawing by its backing-array ID.

#### `findDrawingById(id: str) -> [Drawing](#drawing) | None`
Find a drawing by ID

#### `findDrawingByStationId(stationId: str) -> [Drawing](#drawing) | None`
Find a drawing by station ID

#### `calculateOutlineCompatibility() -> { compatible: boolean; drawingCount: number; referenceDrawingId?: string; incompatibleDrawingIds: string[]; }`
Compare outline structure across main drawings (the same list shown in the UI).

Source fingerprints include path `fip001-boolean` flags. When any path in
this glyph or its component tree is a subtraction cutter, compatibility
also ANDs post-boolean (Linesweeper) fingerprints from the compile worker.

#### `toString() -> str`
---


## FeatureVariationGlyph

An authorable view over one conditional Glyphs feature-variation drawing family.

### Properties

All properties are read-only:

- **`name`** (str)
- **`axisRules`** (list[dict]): Shared Glyphs feature-variation conditions. Each item is `{ min?, max? }`
for the corresponding font axis (same order as `font.axes`).

**Example:**
```python
feature_variation.axisRules[0].min
```
- **`drawings`** (list[[Drawing](#drawing)])

### Methods

#### `setAxisRules(axisRules: list[dict]) -> FeatureVariationGlyph`
Replace the shared Glyphs feature-variation rules on every raw family drawing.

#### `findDrawingById(id: str) -> [Drawing](#drawing) | None`
#### `findDrawingByStationId(stationId: str) -> [Drawing](#drawing) | None`
#### `addDrawing(width: float | int, station: dict | None = None, requestedDrawingId: str | None | None = None) -> [Drawing](#drawing)`
#### `removeDrawing(index: float | int) -> None`
#### `removeDrawingById(id: str) -> None`
#### `toString() -> str`
---


## Drawing

A glyph’s drawing at a station, or a free drawing at a location of its own

**Access:**
```python
drawing = glyph.drawings[0]
```

### Properties

#### Read/Write Properties

- **`leftMetricsKey`** (str | None)
- **`rightMetricsKey`** (str | None)
- **`width`** (float | int)
- **`lsb`** (float | int): Get the left sidebearing (LSB) - the distance from x=0 to the left edge of the bounding box
- **`rsb`** (float | int): Get the right sidebearing (RSB) - the distance from the right edge of the bounding box to the advance width
- **`linked`** (bool): Whether this drawing is linked for editor multi-drawing operations.
This is editor-only runtime state keyed by glyph and drawing ID; it is not persisted into font data.
- **`name`** (str | None)
- **`id`** (str | None)
- **`station`** (dict | None): Tagged drawing-to-station link: `{ "type": "DefaultForMaster", "master": id }`,
`"AssociatedWithMaster"`, or `"FreeFloating"` (`master` optional).

**Example:**
```python
drawing.station["type"]  # `type` is a Python keyword
drawing.station.master
```
- **`smart_component_location`** (dict[str, float | int] | None): Smart-component location: glyph-axis tag → userspace value.
- **`selection`** (list[SelectableDrawingObject]): Current UI selection on this drawing.
Assign a node, anchor, component, guide, or a list of them to replace the selection.
- **`color`** (dict | None): RGBA color channels `r`, `g`, `b`, `a`.
- **`drawing_index`** (float | int | None)
- **`is_background`** (bool | None)
- **`background_drawing_id`** (str | None)
- **`location`** (dict[str, float | int] | None): The free drawing’s own designspace location. Access axis tags as attributes
(`drawing.location.wght`). Absent when the drawing sits at its station.

#### Read-Only Properties

- **`guides`** (list[[Guide](#guide)] | None)
- **`paths`** (list[[Path](#path)]): Direct path objects in this drawing, ready to use without Shape.asPath()

**Example:**
```python
path = drawing.paths[0]
```
- **`components`** (list[[Component](#component)]): Direct component objects in this drawing, ready to use without Shape.asComponent()

**Example:**
```python
component = drawing.components[0]
```
- **`anchors`** (list[[Anchor](#anchor)] | None)
- **`backgroundDrawing`** ([Drawing](#drawing)): The paired background drawing. Empty backgrounds are transient until a path
or component is added, so merely accessing this property does not alter
the glyph.
- **`fingerprint`** (str): Returns a normalized outline-compatibility fingerprint for this drawing.
The fingerprint includes components, paths, and anchors, with anchors
sorted by name and guides excluded.

### Methods

#### `toJSON() -> Unsafe`
[object Object],[object Object],[object Object]

#### `toCompileJSON() -> Unsafe`
Compile-facing serialization: applies automatic `=+/-=` left offsets to
component translates so fontc / worker preview see physical ink and
advance. Must not be written back into the resting model or Yjs.

#### `invalidateShapeCache() -> None`
Force shape wrapper rebuild on next access.
Call after replacing `data.shapes` externally so that
setDirectSidebearing operates on the current shapes array.

#### `invalidateContentCaches() -> None`
#### `invalidateLayoutCache() -> None`
Invalidate only the automatic composition layout cache.
Cheaper than full invalidateContentCaches() when only
anchor/composition state has changed (not shapes/guides).

#### `getAutomaticCompositionSourceCacheKey() -> object`
#### `syncFromEditorDrawingData(drawingData: { width?: number; height?: number; vertWidth?: number; shapes?: Unsafe[]; anchors?: Unsafe[]; guides?: Unsafe[]; format_specific?: Record<string, Unsafe>; }) -> None`
Bulk-sync mutable properties from the outline editor's working
copy into this drawing's model data. Skips the expensive toJSON()
round-trip and layout recomputation that would otherwise occur
for automatic-aligned drawings.

Must be called inside withSuppressedModelRecording so that the
individual property mutations don't trigger recordAndMarkDirty.

#### `clearEffectiveSidebearingKey(side: SidebearingSide) -> None`
#### `setDirectSidebearing(side: SidebearingSide, value: float | int) -> None`
#### `translateMaterializedBackgroundDrawingContentsX(deltaX: float | int) -> None`
Keep an existing background drawing aligned with a foreground X shift.
Virtual empty backgrounds remain unmaterialized and are intentionally ignored.

#### `recomputeOwnMetricsKeys() -> bool`
Resolve and apply this drawing's own metrics keys (left/right)
without scanning the full font. Use during interactive editing
(keyboard/mouse) where only the current drawing needs updating.

#### `isVariationDrawing() -> bool`
True for a drawing of a variation: one that replaces its glyph inside
an axis range, listed under the glyph's variations.

**Example:**
```python
if drawing.isVariationDrawing(): print("variation")
```

#### `isAutomaticAlignedDrawing() -> bool`
#### `matchesAutomaticCompositionPreflight() -> bool`
In-memory preflight for migrating manual composites. The composition
engine must be able to place every component, and the result must match
stored translations and width. Eligible layouts today: unattached
non-mark bases (including ligatures, using LTR kerning between them),
two or more components where every non-base attaches by anchors, or a
single component whose referenced glyph is not a mark (Unicode general
category does not start with M). Does not mutate the drawing.

#### `assignAutomaticCompositeKerningGroups() -> bool`
Copy kerning groups from resolved automatic bases onto this glyph.
Invoked only when enabling automatic alignment makes the drawing automatic.

#### `getAutomaticComponentTargetAnchorOptions(component: [Component](#component)) -> list[str]`
#### `rebuildAutomaticComposition(_sourceDataCache: WeakMap<object | None = None, unknown>) -> bool`
#### `applyAutomaticCompositionToDrawingData(drawingData: { shapes?: Unsafe[]; width?: number; }) -> bool`
Apply automatic component anchoring and derived width to mutable drawing
data using canonical Rust layout computation.

#### `resolveMetricsKey(side: SidebearingSide, stack: Set<string>) -> MetricsKeyResolution`
#### `applySidebearingInput(side: SidebearingSide, rawValue: str) -> MetricsKeyResolution`
#### `getPathSegment() -> list[(string | number)]`
#### `getStation() -> [Station](#station) | None`
Get the resolved station object for this drawing.
Returns a Station only when this drawing is a DefaultForMaster drawing.

#### `getComputedName() -> str`
#### `findAnchor(anchorName: str) -> [Anchor](#anchor) | None`
#### `computedAnchors() -> ComputedAnchorMap`
Anchors inherited from this drawing’s component stack, in this drawing’s
coordinate space. Stored anchors on this drawing are not included; later
components overwrite earlier names. Nested components are walked
recursively unless this drawing already stores an incoming attachment
anchor (`_top`, `_bottom`, …): those nested shapes are drawings, not
identity, so their anchors are omitted.

Use anchor propagation only for advanced mark placement (such as
attaching additional marks onto a composite glyph). To move components
in automatically composed glyphs, move the anchors in the underlying
base or mark glyphs instead.

**Example:**
```python
anchors = drawing.computedAnchors()
top = anchors["top"]
```

#### `addShape(shape: Babelfont.Shape) -> [Shape](#shape)`
Add a new shape to the drawing

#### `addPath(closed: bool | dict, Unsafe>) -> [Path](#path)`
Add a new path to the drawing

**Example:**
```python
path = drawing.addPath(closed=True)
```

#### `expandStrokes() -> None`
Expand all stroked paths in this drawing into editable closed contours in one undoable edit.

**Example:**
```python
drawing.expandStrokes()
```

#### `addComponent(reference: str, transform: list[float | int] | dict | None = None) -> [Component](#component)`
Add a new component to the drawing. If the drawing is then eligible for
automatic composition (component-only, and the engine can place every
component — including unattached non-mark bases as a ligature), automatic
alignment is enabled on every component and the drawing is recomposed in
the same transaction.

**Example:**
```python
component = drawing.addComponent("A")
# With transformation matrix (legacy 6-element format converted to DecomposedAffine)
component = drawing.addComponent("acutecomb", [1, 0, 0, 1, 250, 500])
```

#### `insertShapeAt(index: float | int, shape: Babelfont.Shape) -> [Shape](#shape)`
Insert a new shape at the specified index

#### `moveShapes(indexes: list[float | int], command: ShapeZOrderCommand) -> Map<number, number>`
Move selected shapes as a unit in z-order. Linked drawings with a matching
fingerprint receive the same index permutation.

`backward` / `forward` swap each selected index with the adjacent
unselected neighbor so relative selection order is preserved.
`back` / `front` extract the selection in current order and insert it
at the start or end.

#### `splitOpenPathAtNode(pathOrIndex: float | int | [Shape](#shape) | [Path](#path), nodeIndex: float | int) -> { shapeIndex: number; insertedShapeIndex: number } | None`
Split an open path into two open paths at an interior on-curve node.

#### `connectOpenPathEndpoints(sourcePathOrIndex: float | int | [Shape](#shape) | [Path](#path), sourceEdge: 'start' | 'end', targetPathOrIndex: float | int | [Shape](#shape) | [Path](#path), targetEdge: 'start' | 'end') -> { shapeIndex: number; boundaryNodeIndex: number; closed: boolean; } | None`
Connect two open-path endpoints or close a single open path by merging its endpoints.

#### `removeShape(shapeOrIndex: float | int | [Shape](#shape) | [Path](#path) | [Component](#component), options: { skipAutomaticRebuild?: boolean } | None = None) -> None`
Remove a shape at the specified index

#### `addAnchor(x: float | int, y: float | int, name: str | None = None) -> [Anchor](#anchor)`
Add a new anchor to the drawing

**Example:**
```python
anchor = drawing.addAnchor(250, 700, "top")
```

#### `addGuide(pos: dict, name: str | None = None, color: dict | None = None) -> [Guide](#guide)`
#### `removeAnchor(index: float | int) -> None`
Remove an anchor at the specified index

#### `removeGuide(index: float | int) -> None`
#### `processPathSegments(pathData: { nodes: Unsafe[]; closed?: boolean; }) -> Array<{ points: Array<{ x: number; y: number }>; type: 'line' | 'quadratic' | 'cubic'; }>`
Process a path into Bezier curve segments
Handles the babelfont node format where:
- Nodes can have 'type' (lowercase: o, c, l, q, etc.) or 'nodetype' (capitalized: OffCurve, Curve, Line, etc.)
- Segments are sequences: [oncurve] [offcurve*] [oncurve]
- For closed paths, the path can start with offcurve nodes

#### `getPathSegmentDescriptors(pathData: { nodes: Unsafe[]; closed?: boolean; }) -> Array<{ segmentId: number; type: 'line' | 'quadratic' | 'cubic'; points: Array<{ x: number; y: number }>; startNodeIndex: number; endNodeIndex: number; controlNodeIndices: number[]; runStartNodeIndex: number; runEndNodeIndex: number; runControlNodeIndices: number[]; segmentIndexInRun: number; wrapsAround: boolean; }>`
#### `calculatePathBounds(pathData: { nodes?: Unsafe[]; closed?: boolean; }) -> GlyphBounds | None`
#### `calculateShapeBounds(shapes: list[Unsafe] | None, parentTransform: list[float | int]) -> GlyphBounds | None`
#### `calculateSvgPathBounds(pathData: str) -> GlyphBounds | None`
#### `getAllPaths() -> list[Babelfont.Path]`
Get all paths in this drawing including transformed paths from components (recursively flattened)

#### `calculateBoundingBox(drawingData: Unsafe, includeAnchors: bool, font: [Font](#font) | None = None, stationId: str | None = None, matchingSource: [Drawing](#drawing) | None = None) -> GlyphBounds | None`
Calculate bounding box for drawing data

#### `getBoundingBox(includeAnchors: bool) -> GlyphBounds | None`
Calculate bounding box for this drawing

#### `intersectPathsWithLine(paths: Array<{ nodes?: Unsafe[]; closed?: boolean }>, p1: { x: number; y: number }, p2: { x: number; y: number }) -> Array<{ x: number; y: number; t: number }>`
Intersections of a line segment with already-flattened paths.
Points are sorted by t along the line (0 at p1, 1 at p2).

#### `getIntersectionsOnLine(p1: { x: number; y: number }, p2: { x: number; y: number }, includeComponents: bool) -> Array<{ x: number; y: number; t: number }>`
Calculate intersections between a line segment and all paths in this drawing

#### `getSidebearingsAtHeight(y: float | int) -> { left: number; right: number; } | None`
Calculate sidebearings at a given Y height by measuring distance from glyph edges to first/last outline intersections

#### `getMatchingDrawingOnGlyph(glyphName: str) -> [Drawing](#drawing) | None`
Find the exact matching stored drawing on another glyph for this drawing's
effective designspace location.
Background drawings resolve through their partner foreground drawing.

#### `toString() -> str`
---


## Shape

Shape wrapper that can contain either a Component or a Path

**Access:**
```python
path = drawing.paths[0]
shape = path.parent()
```

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `isComponent() -> bool`
Check if this shape is a component

#### `isPath() -> bool`
Check if this shape is a path

#### `asComponent() -> [Component](#component)`
Get as Component (throws if not a component)

#### `asPath() -> [Path](#path)`
Get as Path (throws if not a path)

#### `toString() -> str`
---


## Path

Path (contour) in a drawing

**Access:**
```python
path = drawing.paths[0]
```

### Properties

#### Read/Write Properties

- **`nodes`** (list[[Node](#node)])
- **`closed`** (bool)
- **`format_specific`** (dict | None)
- **`boolean`** ([PathBoolean](#pathboolean)): Non-destructive FIP001 boolean settings for this path (`path.boolean.isSubtraction`, `path.boolean.operation`).
- **`stroke`** ([PathStroke](#pathstroke)): Live Glyphs 3 stroke settings for this path (`path.stroke.width`, `path.stroke.capStart`, `path.stroke.expand()`).

#### Read-Only Properties

- **`id`** (str | None): Stable identifier for CRDT addressing. Generated on load; preserved across edits.

### Methods

#### `withDrawingFingerprintChangeEvent(fn: () => T) -> T`
#### `getPathSegment() -> list[(string | number)]`
#### `insertNode(index: float | int, x: float | int, y: float | int, nodetype: Babelfont.NodeType, smooth: bool | None = None) -> [Node](#node)`
Insert a node at the specified index

**Example:**
```python
path.insertNode(1, 150, 250, "Line")  # Insert at index 1
```

#### `removeNode(index: float | int) -> None`
Remove a node at the specified index

**Example:**
```python
path.removeNode(0)  # Remove first node
```

#### `appendNode(x: float | int, y: float | int, nodetype: Babelfont.NodeType, smooth: bool | None = None) -> [Node](#node)`
Append a node to the end of the path

**Example:**
```python
path.appendNode(100, 200, "Line")
path.appendNode(300, 400, "Curve", smooth=True)
```

#### `toString() -> str`
---


## PathStroke

Live Glyphs 3 stroke settings on a Path (`path.stroke`).
Backed directly by `format_specific["com.schriftgestalt.Glyphs.attr"]`.

**Access:**
```python
stroke = path.stroke
```

### Properties

#### Read/Write Properties

- **`width`** (float | int | None): Primary horizontal stroke width in font units (`None` when unstroked). Setting `<= 0` or `None` disables stroking.
- **`height`** (float | int | None): Optional vertical nib height for calligraphic contrast (`None` means uniform nib equal to `width`).
- **`position`** (float | int): Stroke alignment relative to the skeleton path: `0.0` outside, `0.5` center, `1.0` inside.
- **`capStart`** (StrokeCapStyle): Start cap style for open paths: `"butt"`, `"round"`, `"roundInscribed"`, or `"square"`.
- **`capEnd`** (StrokeCapStyle): End cap style for open paths: `"butt"`, `"round"`, `"roundInscribed"`, or `"square"`.
- **`join`** (StrokeJoinStyle): Corner join style: `"miter"`, `"round"`, or `"bevel"`.

#### Read-Only Properties

- **`enabled`** (bool): Whether live stroking is active on this path (`width > 0`).

### Methods

#### `set(options: PathStrokeOptions | None) -> None`
Update multiple stroke properties in a single undoable edit.
Pass `cap` to set both `capStart` and `capEnd` at once, or `None` to clear stroking.

**Example:**
```python
path.stroke.set({"width": 80, "height": 48, "cap": "round", "join": "round"})
```

#### `clear() -> None`
Remove all stroke attributes from this path.

#### `expand() -> list[[Path](#path)]`
Bake this stroked path into editable closed contours on its parent drawing.
Returns the newly created `Path` objects.

#### `toString() -> str`
---


## PathBoolean

Non-destructive FIP001 boolean settings on a Path (`path.boolean`).

**Access:**
```python
boolean = path.boolean
```

### Properties

All properties are read/write:

- **`isSubtraction`** (bool): Whether this path subtracts from shapes below it (`fip001-boolean`).
- **`operation`** ('subtraction' | None): Active FIP001 boolean operation (`"subtraction"` or `None`).

### Methods

#### `clear() -> None`
Clear any FIP001 boolean operation, restoring a normal additive path.

#### `toString() -> str`
---


## Node

Point in a path

**Access:**
```python
node = path.nodes[0]
```

### Properties

#### Read/Write Properties

- **`x`** (float | int)
- **`y`** (float | int)
- **`nodetype`** (Babelfont.NodeType)
- **`smooth`** (bool | None)
- **`format_specific`** (dict | None): Format-specific metadata on this node (e.g. Glyphs 4 `userData.penPoints`).

#### Read-Only Properties

- **`penPoints`** (list[[PenPoint](#penpoint)]): Glyphs 4 pen points attached to this node and its outgoing segment, sorted by `t`.

**Example:**
```python
pp = node.addPenPoint({"width": 80, "height": 24, "angle": 30})
node.penPoints
```
- **`penPoint`** ([PenPoint](#penpoint) | None): The pen point anchored directly on this node (`t == 1.0` on its incoming segment),
or `None` if absent. Matches Glyphs 4 `GSPenPoint` incoming-segment ownership.

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `addPenPoint(options: { t?: number; width?: number | null; height?: number | null; angle?: number | null; position?: number | null; progIn?: number | null; progOut?: number | null; } | None = None) -> [PenPoint](#penpoint)`
Add a Glyphs 4 pen point along this node’s incoming segment (`t = 1.0` on the node by default,
`t = 0.0` at the previous on-curve node, `0 < t < 1` mid-segment).

**Example:**
```python
pp = node.addPenPoint({"width": 96, "height": 32, "angle": 35})
mid = node.addPenPoint({"t": 0.5, "width": 120, "progIn": 0.5, "progOut": 1.5})
```

#### `removePenPoint(indexOrPenPoint: float | int | [PenPoint](#penpoint)) -> None`
Remove a pen point from this node by index or `PenPoint` reference.

#### `clearPenPoints() -> None`
Remove all pen points attached to this node.

#### `toString() -> str`
---


## PenPoint

Glyphs 4 pen point attached to a `Node` (`node.penPoint` / `node.penPoints`).
Modulates stroke width, height, calligraphic angle, and position at `t = 0`
(on the node) or `0 < t < 1` (along the outgoing segment).

**Access:**
```python
pp = node.penPoint  # or node.penPoints[0]
```

### Properties

All properties are read/write:

- **`t`** (float | int): Position along the node’s incoming segment (`0` = previous on-curve node, `1` = on this node).
- **`width`** (float | int | None): Horizontal nib width override in font units (`None` inherits path stroke width).
- **`height`** (float | int | None): Vertical nib height override (`None` inherits path height or own width).
- **`angle`** (float | int): Calligraphic nib rotation in degrees counter-clockwise (default `0`).
- **`position`** (float | int | None): Stroke alignment override (`0.0` outside, `0.5` center, `1.0` inside; `None` inherits path).
- **`progIn`** (float | int): Incoming transition progression (`1.0` smooth default, `0.0` linear).
- **`progOut`** (float | int): Outgoing transition progression (`1.0` smooth default, `0.0` linear).

### Methods

#### `set(options: { t?: number; width?: number | null; height?: number | null; angle?: number | null; position?: number | null; progIn?: number | null; progOut?: number | null; }) -> None`
Update multiple pen-point properties in one edit.

#### `remove() -> None`
Remove this pen point from its owning node.

#### `toString() -> str`
---


## Component

**Access:**
```python
component = drawing.components[0]
```

### Properties

All properties are read/write:

- **`reference`** (str)
- **`transform`** (dict): Decomposed affine: `translation` [x, y], `scale` [x, y],
`rotation` (degrees), `skew` [x, y], `order` (`Glyphs` or
`RestOfTheWorld`).

When `component.automaticAlignment` is `true`, `translation` is managed
automatically from anchor attachment and cannot be moved manually; move
the anchor on the base or mark glyph instead, or set
`component.automaticAlignment = false` first.

**Example:**
```python
component.transform.translation = [10, 0]
```
- **`location`** (dict[str, float | int] | None): Variable-component location. Access axis tags as attributes
(`component.location.wght`).
- **`anchor`** (str | None): Glyphs attachment anchor name stored in format_specific.
- **`automaticAlignment`** (bool): Whether this component explicitly opts into Glyphs automatic alignment.
Unlike isAutomaticAligned(), this is per-component metadata and does not
depend on the rest of its containing drawing.

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `isAutomaticAligned() -> bool`
Returns whether every component in the containing drawing explicitly opts
into Glyphs automatic alignment.

#### `hasExplicitManualAlignment() -> bool`
Returns whether this component itself carries Glyphs' explicit manual
alignment metadata, independent of the drawing's effective state.

#### `toAffineArray() -> list[float | int]`
Convert transform to affine matrix array [a, b, c, d, e, f]
Uses the proper DecomposedAffineTransform utility

#### `toString() -> str`
#### `decompose() -> float | int | None`
Replace this component with its recursively flattened outlines in place.
Nested components are expanded with accumulated transforms. Returns the
number of paths inserted, or `None` if the component is not on a drawing.

**Example:**
```python
count = component.decompose()
```

#### `getTransformedPaths() -> list[Babelfont.Path]`
Get all paths from this component with transforms applied recursively
Automatically determines the correct station by walking up the parent chain

---


## Anchor

Anchor point in a drawing

**Access:**
```python
anchor = drawing.anchors[0]
```

### Properties

All properties are read/write:

- **`x`** (float | int)
- **`y`** (float | int)
- **`name`** (str | None)

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `toString() -> str`
---


## Guide

**Access:**
```python
guide = drawing.guides[0]
# or
guide = station.guides[0]
```

### Properties

All properties are read/write:

- **`selected`** (bool): Whether this guide is selected in the active outline editor.
- **`pos`** (dict): Guide position: `x`, `y`, optional `angle` in degrees.

**Example:**
```python
guide.pos.y = 700
```
- **`name`** (str | None)
- **`color`** (dict | None): RGBA color channels `r`, `g`, `b`, `a`.

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `toString() -> str`
---


## Axis

Variation axis in a variable font

**Access:**
```python
axis = font.axes[0]
# or
axis = font.findAxisByTag("wght")
```

### Properties

All properties are read/write:

- **`name`** (I18NDictionary): Localized axis name. Access language tags as attributes
(`axis.name.dflt`). Do not use `.get()`.
- **`tag`** (str)
- **`id`** (str)
- **`min`** (float | int | None)
- **`max`** (float | int | None)
- **`default`** (float | int | None)
- **`map`** (list[[number, number]] | None): avar mapping: list of `[userspace, designspace]` coordinate pairs.
- **`hidden`** (bool | None)
- **`values`** (list[float | int] | None)

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `toString() -> str`
---


## Station

A station: a font-wide named location in the designspace that carries metrics, kerning and guides

**Access:**
```python
station = font.stations[0]
# or
station = font.findStation("station-id")
```

### Properties

#### Read/Write Properties

- **`name`** (I18NDictionary): Localized station name. Access language tags as attributes
(`station.name.dflt`). Do not use `.get()`.
- **`id`** (str)
- **`location`** (dict[str, float | int] | None): Station location in designspace. Access axis tags as attributes
(`station.location.wght`).

**Example:**
```python
print(station.location)
print(station.location.wght)
```
- **`metrics`** (StationMetrics): Per-station vertical metrics. Access as attributes: `XHeight`, `CapHeight`,
`Ascender`, `Descender`, `ItalicAngle`, `HheaAscender`, `HheaDescender`,
`HheaLineGap`, `WinAscent`, `WinDescent`, `TypoAscender`, `TypoDescender`,
`TypoLineGap`, `SubscriptXSize`, `SubscriptYSize`, `SubscriptXOffset`,
`SubscriptYOffset`, `SuperscriptXSize`, `SuperscriptYSize`,
`SuperscriptXOffset`, `SuperscriptYOffset`, `StrikeoutSize`,
`StrikeoutPosition`, `UnderlinePosition`, `UnderlineThickness`,
`HheaCaretSlopeRise`, `HheaCaretSlopeRun`, `HheaCaretOffset`.

**Example:**
```python
xh = station.metrics.XHeight
station.metrics.Ascender = 800
```
- **`kerning`** (dict): LTR kerning: pair key `"left:right"` → value. Keys are glyph names or
`@groupName` (first vs second group from key position).

**Example:**
```python
station.kerning["A:V"] = -80
```
- **`kerning_rtl`** (dict): RTL kerning: pair key `"first:second"` → value, same operand rules
as LTR.

**Example:**
```python
station.kerning_rtl["reh-ar:alef-ar"] = -80
```
- **`custom_ot_values`** (dict[str, Any] | None): Per-station OpenType table overrides as a live dict (not a list).
Same keys as `Font.custom_ot_values`. Station-varying vertical metrics
belong on `metrics`, not here.

#### Read-Only Properties

- **`guides`** (list[[Guide](#guide)] | None)

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `addGuide(pos: dict, name: str | None = None, color: dict | None = None) -> [Guide](#guide)`
#### `removeGuide(index: float | int) -> None`
#### `reinterpolateDrawings() -> Promise<void>`
#### `delete() -> Promise<boolean>`
#### `toString() -> str`
---


## Instance

Named instance in a variable font

**Access:**
```python
instance = font.instances[0]
```

### Properties

All properties are read/write:

- **`id`** (str)
- **`name`** (I18NDictionary): Localized instance name. Access language tags as attributes
(`instance.name.dflt`). Do not use `.get()`.
- **`location`** (dict[str, float | int] | None): Instance location in designspace. Access axis tags as attributes
(`instance.location.wght`).
- **`custom_names`** (Names): Same OpenType name-table fields as `Font.names`. Access language tags as
attributes (`instance.custom_names.family_name.dflt`). Do not use
`.get()`.
- **`variable`** (bool | None)
- **`linked_style`** (str | None)

### Methods

#### `getPathSegment() -> list[(string | number)]`
#### `toString() -> str`
---


## Complete Examples

### Example 1: Creating a Simple Glyph

```python
# Get the font
font = Font()

# Create a new glyph
glyph = font.addGlyph("myGlyph", "Base")

# Add a drawing
drawing = glyph.addDrawing(500)  # 500 units wide

# Create a rectangle path
path = drawing.addPath(closed=True)
path.appendNode(100, 0, "Line")
path.appendNode(400, 0, "Line")
path.appendNode(400, 700, "Line")
path.appendNode(100, 700, "Line")

print(f"Created glyph: {glyph.name}")
```

### Example 2: Modifying Existing Glyphs

```python
font = Font()

# Find glyph A
glyph_a = font.findGlyph("A")
if glyph_a:
    drawing = glyph_a.drawings[0]
    
    # Modify all nodes
    for path in drawing.paths:
        for node in path.nodes:
            node.x += 10  # Shift 10 units right
            node.y += 5   # Shift 5 units up
    
    # Add an anchor
    drawing.addAnchor(250, 700, "top")
    
    print(f"Modified {glyph_a.name}")
```

### Example 3: Working with Components

```python
font = Font()

# Create a glyph with a component
glyph = font.addGlyph("Aacute", "Base")
drawing = glyph.addDrawing(600)

# Add base letter component
base = drawing.addComponent("A")

# Add accent component with transformation
# Transform: [scaleX, skewX, skewY, scaleY, translateX, translateY]
accent = drawing.addComponent("acutecomb", [1, 0, 0, 1, 250, 500])

print(f"Created {glyph.name} with components")
```

### Example 4: Iterating Through Font

```python
font = Font()

# Count nodes across all glyphs
total_nodes = 0
for glyph in font.glyphs:
    if glyph.drawings:
        for drawing in glyph.drawings:
            for path in drawing.paths:
                total_nodes += len(path.nodes)

print(f"Total nodes in font: {total_nodes}")
```

### Example 5: Working with Variable Fonts

```python
font = Font()

# Check if font has axes
if font.axes:
    print("Variable font axes:")
    for axis in font.axes:
        print(f"  {axis.tag}: {axis.min} - {axis.max} (default: {axis.default})")
    
    # Check stations
    if font.stations:
        print(f"\nFont has {len(font.stations)} stations:")
        for station in font.stations:
            location_str = ", ".join(f"{k}={v}" for k, v in (station.location or {}).items())
            print(f"  Station: {location_str}")
```

### Example 6: Batch Processing Glyphs

```python
font = Font()

# Scale all glyphs by 1.5x
scale_factor = 1.5

for glyph in font.glyphs:
    if glyph.drawings:
        for drawing in glyph.drawings:
            # Scale width
            drawing.width *= scale_factor
            
            # Scale all outline paths
            for path in drawing.paths:
                for node in path.nodes:
                    node.x *= scale_factor
                    node.y *= scale_factor
            
            # Scale anchors
            if drawing.anchors:
                for anchor in drawing.anchors:
                    anchor.x *= scale_factor
                    anchor.y *= scale_factor

print(f"Scaled {len(font.glyphs)} glyphs by {scale_factor}x")
```

### Example 7: Kerning and i18n Dictionaries

```python
font = Font()
station = font.stations[0]

# Pair-key kerning
station.kerning["A:V"] = -90
station.kerning["A:W"] = -70

# Read values
av_value = station.kerning["A:V"]
print(f"A/V kerning: {av_value}")

# Update localized names
font.names.family_name.dflt = "Counterpunch Sans"
font.names.family_name.de = "Counterpunch Sans DE"
font.names.family_name.fr = "Counterpunch Sans FR"
```

### Example 8: Editing OpenType Features List

```python
font = Font()

# features is a live list-like wrapper
feature_items = font.features.features

# Append a new feature tuple: [tag, code-record]
feature_items.append(["liga", {"code": "sub f i by fi;"}])

# Insert at the top
feature_items.insert(0, ["kern", {"code": "pos A V -80;"}])

# Remove entries with normal list operations
if len(feature_items) > 5:
    feature_items.pop()

del feature_items[0]
```

---

## Tips and Best Practices

### Performance

- Changes to properties are immediately reflected in the underlying JSON data
- No need to "save" or "commit" changes - they are live
- Dictionary-like fields are live Python mappings (no routine `.to_py()` needed)
- Array fields (for example `font.features.features`) are live list-like wrappers
- For batch operations, group changes together to minimize redraws

### Type Checking

```python
# Use the filtered convenience collections when you know what you want
for path in drawing.paths:
    # Work with path

for component in drawing.components:
    # Work with component
```

### Safe Property Access

```python
# Check for optional properties
if glyph.drawings:
    for drawing in glyph.drawings:
        for path in drawing.paths:
            for node in path.nodes:
                print(f"Node at ({node.x}, {node.y})")
```

### Guardrails for Dictionary Fields

Dictionary-like fields reject scalar overwrite assignments to prevent broken model state.

```python
# ❌ Avoid replacing a language table with a string
# font.names.family_name = "My Font"
# font.names.family_name.get("dflt")

# ✅ Language tags are attributes
font.names.family_name.dflt = "My Font"

# ✅ Or replace with a full mapping
font.names.family_name = {
    "dflt": "My Font",
    "de": "Meine Schrift"
}
```

### Accessing Nodes Example

```python
# Direct access (may fail if properties are None)
# glyph.drawings[0].paths[0].nodes  # DON'T DO THIS

# Safe access with checks:
drawing = glyph.drawings[0] if glyph.drawings else None
if drawing and drawing.paths:
    path = drawing.paths[0]
    nodes = path.nodes
    print(f"Path has {len(nodes)} nodes")
```

### Coordinate System

- Origin (0, 0) is at the baseline on the left
- Y-axis points upward
- All coordinates are in font units (1/upm of the em square)

### Common Issues

**Q: Why does `glyph.drawings[0].paths[0].nodes` fail?**

A: Optional properties may be `None`. Use safe access:
```python
# Check each step
if glyph.drawings and len(glyph.drawings) > 0:
    drawing = glyph.drawings[0]
    if drawing.paths and len(drawing.paths) > 0:
        path = drawing.paths[0]
        nodes = path.nodes  # Now safe to access
```

**Q: How do I access only paths or only components in a drawing?**

A: Use `drawing.paths` and `drawing.components` directly:
```python
for path in drawing.paths:
    print(len(path.nodes))

for component in drawing.components:
    print(component.reference)
```

---

*Generated by `scripts/generate-api-docs.mjs`*
