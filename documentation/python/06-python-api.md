# Python API

*Auto-generated from Counterpunch’s unified Python Font Object Model (`counterpunch/model.py`)*

Counterpunch uses one shared Python Font Object Model across both the in-browser editor (Pyodide) and the standalone `counterpunch` Python package (`counterpunch-py`).

## Table of Contents

- [Overview](#overview)
- [Class Reference](#class-reference)
  - [Font](#font) — Counterpunch Font object model, unified across standalone `counterpunch-py` and in-browser Pyodide.
  - [FontNames](#fontnames) — Live view over `font.names` (OpenType name table).
  - [Features](#features) — Live view and editor over `font.features` (`classes`, `prefixes`, `features`).
  - [Glyph](#glyph) — A glyph in a `Font`.
  - [FeatureVariationGlyph](#featurevariationglyph) — An authorable view over one conditional Glyphs feature-variation drawing family.
  - [Drawing](#drawing) — A glyph’s drawing at a station, or a free drawing at a location of its own.
  - [Shape](#shape) — Shape wrapper that contains either a `Path` or a `Component`.
  - [Path](#path) — Path (contour) in a `Drawing`.
  - [PathStroke](#pathstroke) — Live Glyphs 3 stroke settings on a `Path` (`path.stroke`).
  - [PathBoolean](#pathboolean) — Non-destructive FIP001 boolean settings on a `Path` (`path.boolean`).
  - [Node](#node) — Point in a `Path`.
  - [PenPoint](#penpoint) — Glyphs 4 pen point attached to a `Node` (`node.penPoint` / `node.penPoints`).
  - [Component](#component) — Component referencing another glyph inside a `Drawing`.
  - [ComponentTransform](#componenttransform) — Live decomposed affine transform on a `Component`.
  - [Anchor](#anchor) — Anchor point in a `Drawing`.
  - [Guide](#guide) — Guideline attached to a `Drawing` or `Station`.
  - [Axis](#axis) — Variation axis in a variable font.
  - [Station](#station) — A station: a font-wide named location in the designspace carrying metrics, kerning, and guides.
  - [Instance](#instance) — Named instance in a variable font.
  - [ShapedGlyph](#shapedglyph) — One shaped glyph entry returned by `Font.shape()` or `shape_ttf_bytes()`.
- [Data Types & Schemas](#data-types--schemas)
- [Browser Editor Extensions](#browser-editor-extensions)

---

## Overview

All objects in the hierarchy are live facades over the underlying font document—mutations take effect immediately. Every object supports `parent()` for navigating up to the root `Font`, value equality (`==`), hashing, and clean `repr()`/`str()` output.

### Conventions & Units

- **Font coordinates & metrics:** Font units, Y-up.
- **Userspace vs. designspace:** `Axis.min`, `Axis.default`, and `Axis.max` are in **userspace**; `Station.location`, `Instance.location`, `Drawing.location`, and `AxisRule` are in **designspace**; `Axis.map` pairs are `(userspace, designspace)`.
- **Angles:** `ComponentTransform.rotation` and `skew` are in **radians**; `Guide.pos["angle"]`, `Path.rotate(degrees)`, `Drawing.rotate(degrees)`, and `PenPoint.angle` are in **degrees**.
- **Colors:** `GuideColor` channels (`r`, `g`, `b`, `a`) are integers in `0..255`.
- **Live dicts:** Dict-like properties (`font.names.*`, `font.custom_ot_values`, `station.name`, `station.metrics`, `station.kerning`, `station.kerning_rtl`) are mutated in-place (`d[k] = v`, `del d[k]`) even when the property itself cannot be reassigned.

### Addressing Named Objects

Every named collection provides `find*` helpers so you never need to scan lists manually:

```python
glyph = font.findGlyph("a")                 # or font.glyphs["a"]
axis = font.findAxisByTag("wght")           # or font.findAxisByName("Weight")
station = font.findStationByName("Regular") # or font.findStation(station_id)
instance = font.findInstanceByName("Bold")  # or font.findInstance(instance_id)
drawing = glyph.findDrawingByStationId(station.id)  # or glyph.findDrawingByName("Regular")
anchor = drawing.findAnchor("top")
guide = drawing.findGuide("x-height")       # or station.findGuide("x-height")
```

---

## Class Reference

## Font

Counterpunch Font object model, unified across standalone `counterpunch-py` and in-browser Pyodide.

**Access:**
```python
# In the browser editor (fonteditor is preloaded):
font = Font()

# In standalone Python (counterpunch-py):
from counterpunch import Font
font = Font.open("MyFont.glyphspackage", automatics=True)
# Or create a blank font:
font = Font.new("MySans", upm=1000)
```

### Properties

#### Read/Write Properties

- **`upm`** (`int`): Units per em (e.g. `1000` or `2048`).
- **`version`** (`tuple[int, int]`): Font version as `(major, minor)`.
- **`note`** (`str | None`): Optional free-form font note.
- **`date`** (`str | None`): Font creation date as an ISO-8601 / RFC 3339 timestamp string.
- **`first_kern_groups`** (`dict[str, list[str]]`): First-side (left in LTR, right in RTL) kerning groups mapping group name to glyph names.
- **`second_kern_groups`** (`dict[str, list[str]]`): Second-side (right in LTR, left in RTL) kerning groups mapping group name to glyph names.

#### Read-Only Properties

- **`custom_ot_values`** (`dict[str, JsonValue]`): Live font-wide OpenType table overrides dict mutated in-place (`font.custom_ot_values["os2_vendor_id"] = "CPCH"`, `del font.custom_ot_values["os2_vendor_id"]`). Uses Babelfont snake_case keys such as `os2_vendor_id`, `os2_weight_class`, `os2_width_class`, `os2_fs_selection`, `post_italic_angle`, `hhea_ascender`.
- **`names`** (`FontNames`): Live view over OpenType name table fields (`font.names.family_name['dflt']`).
- **`features`** (`Features`): Live view and editor over OpenType `classes`, `prefixes`, and `features`.
- **`axes`** (`Sequence[Axis]`): Ordered variation axes in the font.
- **`stations`** (`Sequence[Station]`): Ordered stations (designspace masters) in the font.
- **`instances`** (`Sequence[Instance]`): Ordered named instances in the font.
- **`glyphs`** (`Sequence[Glyph]`): Live glyph collection supporting index and name lookup (`font.glyphs['a']`).
- **`counterpunchManagesKerningGroups`** (`bool`): Whether Counterpunch manages automatic kerning groups on this font.
- **`counterpunchManagesFeatures`** (`bool`): Whether Counterpunch manages automatic OpenType features on this font.

### Methods

#### `@classmethod new(family_name: str | None = None, *, upm: int = 1000, automatics: bool = True) -> Font`
Create a blank `Font` matching GUI File → New (1000 UPM, Regular station, `.notdef`, `space`).

#### `@classmethod open(path: str | FsPath, *, automatics: bool, read_only: bool = False) -> Font`
Open a local font source (`.babelfont`, `.glyphs`, `.glyphspackage`, `.ufo`, `.designspace`, `.vfj`, `.ttf`/`.otf`).

#### `@classmethod fromJSONString(json_str: str, *, automatics: bool = True, read_only: bool = False) -> Font`
Create a `Font` instance from a Babelfont JSON string.

#### `@classmethod from_json_string(json_str: str, *, automatics: bool = True, read_only: bool = False) -> Font`
Create a `Font` instance from a Babelfont JSON string.

#### `@classmethod from_cloud_snapshot(documents: Iterable[tuple[str, bytes]], *, read_only: bool = False) -> Font`
Hydrate a `Font` from raw `(shard_id, yjs_update_bytes)` documents.

#### `@classmethod open_cloud(room_id: str, *, token: str | None = None, api_url: str | None = None, read_only: bool = False, sync: Literal['manual', 'auto'] = 'manual', progress: ProgressCallback = True) -> Font`
Open a Counterpunch Cloud room by asset/room ID.

#### `save_to_cloud(name: str | None = None, *, token: str | None = None, api_url: str | None = None, attach: bool = True, progress: ProgressCallback = True) -> str`
Seed this font to Counterpunch Cloud as a new asset and return its asset ID.

#### `cloud_shard_ids() -> list[str]`
Return all Y.Doc shard IDs loaded in this cloud font session.

#### `apply_cloud_updates(updates: Iterable[tuple[str, bytes]]) -> None`
Apply raw `(shard_id, yjs_update_bytes)` cloud updates to this font.

#### `export_cloud_updates() -> list[tuple[str, bytes]]`
Export pending local edits as `(shard_id, yjs_update_bytes)` pairs.

#### `commit_cloud_push() -> None`
Mark all exported cloud updates as acknowledged by the room.

#### `pull(shard_ids: Iterable[str] | None = None) -> list[str]`
Pull incremental remote updates from the connected Counterpunch Cloud room.

#### `push() -> PushResult`
Push dirty local shards to the connected Counterpunch Cloud room.

#### `copy(*, automatics: bool | None = None) -> Font`
Create an isolated O(1) copy-on-write clone of this font.

#### `apply_delta(source: Font) -> DirtyReport`
Promote edits from a `copy()` branch back onto this font atomically.

#### `dirty_report() -> DirtyReport`
Return a summary of glyphs and metadata modified in this session.

#### `close() -> None`
Release underlying native/session resources.

#### `save(path: str | FsPath | None = None) -> SparseSavePlan | None`
Save the font (in-place sparse save when `path` is omitted).

#### `toJSONString() -> str`
Serialize the font to a Babelfont JSON string.

#### `expandStrokes(remove_overlaps: bool = True) -> None`
Expand all stroked paths in the font into closed contours.

#### `expand_strokes(remove_overlaps: bool = True) -> None`
Expand all stroked paths in the font into closed contours.

#### `compile(*, subset: Iterable[str] | None = None, skip_features: bool = False, produce_varc_table: bool = False, feature_overlay: str | None = None, compile_filters: Iterable[CompileFilterSpec] | None = None) -> bytes`
Compile this font to binary TTF bytes via `fontc`.

#### `shape(text: str, *, location: dict[str, float] | None = None, features: Iterable[str] | None = None, subset: Iterable[str] | None = None, skip_features: bool = False, direction: ShapingDirection | None = None, script: str | None = None, language: str | None = None) -> list[ShapedGlyph]`
Compile and shape `text` using pure-Rust `harfrust`.

`script` takes an ISO 15924 tag (e.g. `'Latn'`, `'Arab'`), `language` takes a BCP-47 tag
(e.g. `'en'`, `'ar'`), and `features` takes OpenType feature tags (e.g. `['smcp', '-liga']`).

**Example:**
```python
shaped = font.shape("Hello", location={"wght": 700}, direction="ltr", script="Latn", language="en")
```

#### `findAxisByTag(tag: str) -> Axis | None`
Find an axis by its 4-character OpenType tag (e.g. `'wght'`).

#### `findAxisById(axis_id: str) -> Axis | None`
Find an axis by its ID.

#### `findAxisByName(name: str) -> Axis | None`
Find an axis by its localized name (checks default language first).

#### `findStation(station_id: str) -> Station | None`
Find a station by ID.

#### `findStationById(station_id: str) -> Station | None`
Find a station by ID.

#### `findStationByName(name: str) -> Station | None`
Find a station by its localized name (checks default language first).

#### `findInstance(instance_id: str) -> Instance | None`
Find a named instance by ID.

#### `findInstanceById(instance_id: str) -> Instance | None`
Find a named instance by ID.

#### `findInstanceByName(name: str) -> Instance | None`
Find a named instance by its localized name (checks default language first).

#### `findGlyph(name: str) -> Glyph | None`
Find a glyph by name.

#### `findGlyphByCodepoint(codepoint: int) -> Glyph | None`
Find a glyph by Unicode codepoint.

#### `addStation(location: dict[str, float] | None = None, *, name: str | None = None, metric_template_station_id: str | None = None, station_id: str | None = None) -> Station`
Add a new station at `location` with interpolated drawings and automatic composite recomposition.

#### `removeStations(station_ids: Iterable[str]) -> RemoveStationsResult`
Remove one or more stations, restoring former free drawings and relinking/removing backgrounds.

#### `removeStation(station_id: str) -> RemoveStationsResult`
Remove a single station by ID.

#### `reorderStations(station_ids: Iterable[str]) -> None`
Reorder stations to match `station_ids`.

#### `removeAxis(tag_or_id: str) -> None`
Remove an axis by tag or ID, cleaning up locations and feature-variation rules.

#### `reorderAxes(tags_or_ids: Iterable[str]) -> None`
Reorder axes by tag or ID permutation, remapping feature-variation rules.

#### `addInstance(name: str | dict[str, str], location: dict[str, float] | None = None, *, linked_style: str | None = None, instance_id: str | None = None) -> Instance`
Add a named instance to the font.

#### `removeInstance(instance_id: str) -> None`
Remove a named instance by ID.

#### `reorderInstances(instance_ids: Iterable[str]) -> None`
Reorder named instances to match `instance_ids`.

#### `addAxis(tag: str, name: str | None = None, *, min: float | None = None, default: float | None = None, max: float | None = None, map: list[tuple[float, float]] | None = None, existing_value: float = 0.0, copies: list[AxisStationCopy] | None = None, copy_kerning: bool = True, copy_free_drawings: bool = True, copy_instances: bool = False) -> Axis`
Add an axis (and optionally copy existing stations, drawings, and instances) in pure Rust.

**Example:**
```python
axis = font.addAxis("wght", "Weight", min=400, default=400, max=700, existing_value=400)
```

#### `addGlyph(name: str, category: GlyphCategory | str = 'Base', *, codepoints: list[int] | None = None) -> Glyph`
Add a new glyph to the font. `codepoints` are integer Unicode values (e.g. `[0x0041]`, not `'U+0041'`).

#### `duplicateGlyph(glyph: Glyph, new_name: str) -> Glyph`
Duplicate `glyph` under `new_name`.

#### `renameGlyphs(rename_map: Iterable[tuple[str, str]] | dict[str, str]) -> None`
Simultaneously rename glyphs and update all font-owned references.

#### `preflightDeleteGlyphs(names: Iterable[str]) -> DeleteGlyphsPreflight`
Count cleanup hits for a proposed glyph deletion.

#### `deleteGlyphs(names: Iterable[str]) -> int`
Delete glyphs and clean all font-owned references.

#### `findDirectGlyphsUsingComponent(component_glyph_name: str) -> list[str]`
Return glyph names that directly reference `component_glyph_name`.

#### `collectComponentDependentGlyphs(seeds: Iterable[str]) -> set[str]`
Return all glyphs that transitively depend on any glyph in `seeds`.

#### `preflightManualComponentConversion() -> ManualConversionPreflight`
Preflight which manual composites can be converted to automatic alignment.

#### `convertMatchingManualComponentsToAutomatic() -> ManualConversionPreflight`
Convert eligible manual composites to automatic alignment.

#### `convertToCounterpunch(*, rename_glyphs: bool = True, automatic_components: bool = True, automatic_kerning_groups: bool = True, kerning_groups_mode: KerningGroupAutoMode = 'fill-missing', automatic_features: bool = True, codepoint_names: dict[int, str] | None = None, extra_renames: dict[str, str] | None = None, kerning_skill_hints: dict[str, KerningSkillHint] | None = None, generated_features: list[GeneratedFeatureSpec] | None = None) -> ConvertToCounterpunchResult`
Run Convert to Counterpunch in pure Rust (glyph renames, automatic
components, automatic kerning groups with `kerning_groups_mode` set to
`'fill-missing'` or `'replace-all'`, and automatic OpenType features).

#### `rebuildAutomaticCompositesForKerningGroupMembership(pair_side: KerningPairSide, glyph_names: Iterable[str]) -> set[str]`
Rebuild automatic ligatures affected by a kerning-group membership change.

#### `setCounterpunchManagesKerningGroups(enabled: bool) -> None`
Enable or disable Counterpunch-managed kerning groups on this font.

#### `renameKerningGroup(pair_side: KerningPairSide, old_name: str, new_name: str) -> KerningGroupRenameResult`
Rename a kerning group (`'first'` or `'second'`) and update all referencing pairs.

#### `mergeKerningGroups(pair_side: KerningPairSide, source_name: str, target_name: str) -> KerningGroupMergeResult`
Merge `source_name` kerning group into `target_name` and migrate non-conflicting pairs.

#### `deleteKerningGroup(pair_side: KerningPairSide, group_name: str) -> int`
Delete a kerning group (`'first'` or `'second'`) and remove all referencing pairs across all stations.

#### `planAutomaticKerningGroups(*, mode: KerningGroupAutoMode = 'fill-missing', hints: dict[str, KerningSkillHint] | None = None) -> KerningGroupPlan`
Preflight automatic kerning group assignments across the font.

#### `applyAutomaticKerningGroups(*, mode: KerningGroupAutoMode = 'fill-missing', hints: dict[str, KerningSkillHint] | None = None, enable_managed: bool = True) -> KerningGroupPlan`
Assign automatic kerning groups across the font.

#### `setCounterpunchManagesFeatures(enabled: bool) -> None`
Enable or disable Counterpunch-managed automatic OpenType features.

#### `incompatibleGlyphs() -> list[str]`
Return names of all glyphs with incompatible outlines across stations.

#### `wrongContourDirectionGlyphs() -> list[str]`
Return names of all glyphs with wrong contour winding direction.

#### `qaIssues() -> dict[str, list[QaMessage]]`
Return a mapping of glyph names to their QA warning messages.

#### `planKerningPairCleanup() -> KerningPairCleanupPlan`
Preflight kerning-pair promotion and redundant-exception cleanup.

#### `cleanUpKerningPairs() -> KerningPairCleanupPlan`
Promote unambiguous glyph pairs to group pairs and remove redundant exceptions.

#### `getPluginSetting(plugin_id: str, setting_id: str) -> JsonValue`
Read a font-stored plugin setting.

#### `setPluginSetting(plugin_id: str, setting_id: str, value: JsonValue) -> None`
Write a font-stored plugin setting.

#### `analyzeOpenTypeCode(code: str) -> OpenTypeCodeAnalysis`
Analyze OpenType feature code for GSUB/GPOS rules.

---

## FontNames

Live view over `font.names` (OpenType name table).

Access any OpenType name field as an attribute or key, using `"dflt"` as the default language key
(or any BCP-47 tag such as `"de"`, `"fr"`). Delete a localization with `del font.names.designer["de"]`.

Valid field names:
`copyright`, `family_name`, `preferred_subfamily_name`, `unique_id`, `full_name`, `version`,
`postscript_name`, `trademark`, `manufacturer`, `designer`, `description`, `manufacturer_url`,
`designer_url`, `license`, `license_url`, `typographic_family`, `typographic_subfamily`
(alias: `style_name`), `compatible_full_name`, `sample_text`, `postscript_cid_name`,
`wws_family_name`, `wws_subfamily_name`, `variations_postscript_name_prefix`.

**Access:**
```python
font.names.family_name["dflt"] = "MySans"
```

### Methods

#### `as_dict() -> dict[str, dict[str, str]]`
Return all localized name fields as a plain nested dict.

#### `to_py() -> dict[str, dict[str, str]]`
Return all localized name fields as a plain nested dict.

---

## Features

Live view and editor over `font.features` (`classes`, `prefixes`, `features`).

**Access:**
```python
font.features.addFeature("liga", "sub f i by f_i;")
```

### Properties

#### Read-Only Properties

- **`classes`** (`dict[str, FeatureCodeBlock]`): Named OpenType glyph classes (keys without leading `@`).
- **`prefixes`** (`dict[str, FeatureCodeBlock]`): Named OpenType prefixes (lookups and language-system declarations).
- **`features`** (`list[tuple[str, FeatureCodeBlock]]`): Ordered list of `(tag, FeatureCodeBlock)` OpenType feature entries.

### Methods

#### `setClass(name: str, code: str, *, automatic: bool = False) -> None`
Create or update an OpenType feature class (without leading `@`).

**Example:**
```python
font.features.setClass("uppercase", "A B C H O")
```

#### `removeClass(name: str) -> None`
Delete an OpenType feature class by name.

#### `renameClass(old_name: str, new_name: str) -> None`
Rename an OpenType feature class and update `@class` references across all features, classes, and prefixes.

#### `setPrefix(name: str, code: str, *, automatic: bool = False) -> None`
Create or update an OpenType feature prefix.

#### `removePrefix(name: str) -> None`
Delete an OpenType feature prefix by name.

#### `renamePrefix(old_name: str, new_name: str) -> None`
Rename an OpenType feature prefix.

#### `addFeature(tag: str, code: str, *, automatic: bool = False, index: int | None = None) -> int`
Append or insert an OpenType feature entry and return its index.

**Example:**
```python
idx = font.features.addFeature("liga", "sub f i by f_i;")
```

#### `setFeature(index: int, *, tag: str | None = None, code: str | None = None, automatic: bool | None = None) -> None`
Update an OpenType feature entry at `index`.

#### `removeFeature(index: int) -> None`
Delete an OpenType feature entry at `index`.

#### `reorderFeatures(indices: Iterable[int]) -> None`
Reorder OpenType feature entries by index permutation.

#### `to_py() -> dict[str, JsonValue]`
Return the raw features dictionary.

---

## Glyph

A glyph in a `Font`.

**Access:**
```python
glyph = font.findGlyph("A")  # or font.glyphs["A"] / font.glyphs[0]
```

### Properties

#### Read/Write Properties

- **`category`** (`GlyphCategory | str`): Glyph category (`'Base'`, `'Mark'`, `'Ligature'`, `'Unknown'`, or custom string).
- **`exported`** (`bool`): Whether this glyph is included in compiled binary fonts.
- **`production_name`** (`str | None`): Optional production glyph name used on binary export.
- **`leftMetricsKey`** (`str | None`): Glyph-level left sidebearing metrics key (e.g. `'=H'`, `'=a+10'`).
- **`rightMetricsKey`** (`str | None`): Glyph-level right sidebearing metrics key (e.g. `'=H'`, `'=a-10'`).

#### Read-Only Properties

- **`name`** (`str`): Unique glyph name.
- **`isCompatible`** (`bool`): Whether this glyph’s main drawings are outline-compatible across stations.
- **`glyphData`** (`GlyphDataRecord | None`): Unicode and naming metadata for this glyph (lazy-loaded from bundled glyph data).
- **`qa`** (`list[QaMessage]`): Read-only quality-assurance messages for this glyph.
- **`hasQaIssues`** (`bool`): Whether QA checks report any issues for this glyph.
- **`codepoints`** (`list[int]`): Live list of Unicode codepoints assigned to this glyph.
- **`drawings`** (`Sequence[Drawing]`): Foreground drawings of this glyph.
- **`anchors`** (`Sequence[Anchor]`): All anchors across all drawings of this glyph.
- **`featureVariations`** (`Sequence[FeatureVariationGlyph]`): Synthetic authorable views over this glyph’s feature-variation drawing families.

### Methods

#### `parent() -> Font`
Return the parent `Font`.

#### `interpolate(location: dict[str, float]) -> DrawingJSON`
Interpolate this glyph at a designspace `location` and return the resulting drawing JSON.

**Example:**
```python
mid = glyph.interpolate({"wght": 550.0})
```

#### `findFeatureVariation(name: str) -> FeatureVariationGlyph | None`
Find a feature-variation family on this glyph by name or family ID.

#### `findDrawingById(drawing_id: str) -> Drawing | None`
Find a drawing on this glyph by ID.

#### `findDrawingByStationId(station_id: str) -> Drawing | None`
Find a foreground drawing on this glyph by station ID.

#### `findDrawingByName(name: str) -> Drawing | None`
Find a foreground drawing on this glyph by explicit or computed name.

#### `addDrawing(width: float, station: StationRef | None = None, requestedDrawingId: str | None = None) -> Drawing`
Add a new drawing to the glyph.

**Example:**
```python
free = glyph.addDrawing(500, {"type": "FreeFloating"})
free.location = {"wght": 550}
```

#### `addBackgroundDrawing(foreground: Drawing) -> Drawing`
Add a paired background drawing for `foreground`.

#### `removeDrawingById(drawing_id: str) -> None`
Remove a drawing by its ID.

#### `calculateOutlineCompatibility() -> OutlineCompatibilityReport`
Compare outline structure compatibility across main drawings of this glyph.

#### `addFeatureVariation(axis_rules: list[AxisRule]) -> FeatureVariationGlyph`
Create a feature-variation drawing family for this glyph.

**Example:**
```python
fv = glyph.addFeatureVariation([{"min": 600.0}])
```

#### `removeFeatureVariation(fv: FeatureVariationGlyph | str) -> None`
Delete every drawing belonging to a feature-variation family.

#### `getFeatureVariationDrawingEntries(family_id: str | None = None) -> list[FeatureVariationDrawingEntry]`
List raw feature-variation drawing entries on this glyph.

---

## FeatureVariationGlyph

An authorable view over one conditional Glyphs feature-variation drawing family.

**Access:**
```python
fv = glyph.featureVariations[0]
```

### Properties

#### Read-Only Properties

- **`id`** (`str`)
- **`name`** (`str`)
- **`drawings`** (`list[Drawing]`)

### Methods

#### `parent() -> Glyph`
Return the owning `Glyph`.

#### `setAxisRules(axis_rules: list[AxisRule]) -> FeatureVariationGlyph`
Replace the shared feature-variation axis rules on every drawing in this family.

**Example:**
```python
fv.setAxisRules([{"min": 600.0, "max": 900.0}])
```

#### `findDrawingById(drawing_id: str) -> Drawing | None`
Find a drawing in this variation family by ID.

#### `findDrawingByStationId(station_id: str) -> Drawing | None`
Find a drawing in this variation family by station ID.

#### `findDrawingByName(name: str) -> Drawing | None`
Find a drawing in this variation family by explicit or computed name.

---

## Drawing

A glyph’s drawing at a station, or a free drawing at a location of its own.

**Access:**
```python
drawing = glyph.findDrawingByStationId(station.id)  # or glyph.drawings[0]
```

### Properties

#### Read/Write Properties

- **`name`** (`str | None`): Explicit drawing name (if set).
- **`location`** (`dict[str, float]`): Designspace coordinates of this drawing (for free drawings, e.g. `{"wght": 550.0}`).
- **`width`** (`float`): Advance width in font units.
- **`lsb`** (`float`): Left sidebearing in font units.
- **`rsb`** (`float`): Right sidebearing in font units.
- **`leftMetricsKey`** (`str | None`): Drawing-level left sidebearing metrics key (e.g. `'==H'`, `'==+10'`).
- **`rightMetricsKey`** (`str | None`): Drawing-level right sidebearing metrics key (e.g. `'==H'`, `'==-10'`).

#### Read-Only Properties

- **`id`** (`str`)
- **`is_background`** (`bool`): Whether this drawing is a background reference drawing.
- **`background_drawing_id`** (`str | None`): ID of the paired background drawing, if any.
- **`station`** (`StationRef`): Babelfont station binding (`DefaultForMaster`, `AssociatedWithMaster`, or `FreeFloating`).
- **`shapes`** (`Sequence[Shape]`): All shapes (paths and components) in this drawing.
- **`paths`** (`Sequence[Path]`): Direct `Path` objects in this drawing.
- **`components`** (`Sequence[Component]`): Direct `Component` objects in this drawing.
- **`anchors`** (`Sequence[Anchor]`): Anchors stored directly on this drawing.
- **`guides`** (`Sequence[Guide]`): Guidelines stored on this drawing.

### Methods

#### `parent() -> Glyph`
Return the owning `Glyph`.

#### `resolveMetricsKey(side: MetricsSide = 'left') -> float | None`
Resolve the effective metrics key (`=H`, `==+10`, etc.) for this drawing on `side`.

#### `getSidebearingsAtHeight(y: float) -> tuple[float, float] | None`
Measure `(lsb, rsb)` of this drawing along the horizontal line at height `y`.

#### `getIntersectionsOnLine(x1: float, y1: float, x2: float, y2: float) -> list[tuple[float, float]]`
Return all `(x, y)` contour intersections along the segment `(x1, y1)` → `(x2, y2)`.

#### `transform(affine: Sequence[float]) -> None`
Apply a 2D affine matrix `[xx, xy, yx, yy, dx, dy]` to all shapes and anchors of this drawing (`x' = xx*x + yx*y + dx`, `y' = xy*x + yy*y + dy`).

#### `translate(dx: float, dy: float) -> None`
Translate all shapes and anchors of this drawing by `(dx, dy)`.

#### `scale(sx: float, sy: float | None = None, *, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Scale all shapes and anchors of this drawing about `origin`.

#### `rotate(degrees: float, *, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Rotate all shapes and anchors of this drawing counter-clockwise by `degrees` about `origin`.

#### `flip(*, horizontal: bool = True, vertical: bool = False, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Mirror all shapes and anchors of this drawing horizontally and/or vertically about `origin`.

#### `booleanOp(op: BooleanOperation, shape_indices: Iterable[int] | None = None) -> int`
Run a destructive boolean operation on this drawing’s paths (all paths when `shape_indices` is `None`) and return the resulting path count.

#### `removeOverlaps(shape_indices: Iterable[int] | None = None) -> int`
Remove path overlaps on this drawing via boolean union.

#### `reinterpolate() -> None`
Reinterpolate this drawing from the glyph’s sibling station drawings.

#### `getBoundingBox(include_anchors: bool = False) -> BoundingBox | None`
Return the canonical bounding box dict or `None` for an empty drawing.

#### `findAnchor(anchor_name: str) -> Anchor | None`
Find a stored anchor on this drawing by name.

#### `findGuide(guide_name: str) -> Guide | None`
Find a guide on this drawing by name.

#### `addGuide(pos: GuidePosition, name: str | None = None, color: GuideColor | None = None) -> Guide`
Add a new guide to this drawing.

**Example:**
```python
drawing.addGuide({"x": 100, "y": 0, "angle": 90}, name="left-stem")
```

#### `removeGuide(index: int) -> None`
Remove a guide at the specified index.

#### `isAutomaticAlignedDrawing() -> bool`
Return whether this drawing is automatically composed and aligned.

#### `addPath(closed: bool = True) -> Path`
Add a new path to the drawing.

#### `expandStrokes(removeOverlaps: bool = False) -> None`
Expand all stroked paths in this drawing into closed contours.

#### `addComponent(reference: str, *, automatic: bool = False) -> Component`
Add a new component referencing `reference` to this drawing.

#### `removeShape(index: int) -> None`
Remove a shape at the specified index.

#### `addAnchor(x: float, y: float, name: str = '') -> Anchor`
Add a new anchor to the drawing.

#### `removeAnchor(index: int) -> None`
Remove an anchor at the specified index.

#### `toJSON() -> DrawingJSON`
Return the resting Babelfont JSON dict for this drawing.

#### `toCompileJSON() -> DrawingJSON`
Return the compile-facing Babelfont JSON dict for this drawing.

#### `getStationId() -> str | None`
Return the station ID linked to this drawing, if any.

#### `getStation() -> Station | None`
Return the resolved `Station` object for this drawing, if any.

#### `getComputedName() -> str`
Return the explicit drawing name, or a computed name from its station/location.

---

## Shape

Shape wrapper that contains either a `Path` or a `Component`.

**Access:**
```python
shape = drawing.shapes[0]
```

### Methods

#### `parent() -> Drawing`
Return the owning `Drawing`.

#### `isPath() -> bool`
Check whether this shape is a `Path`.

#### `isComponent() -> bool`
Check whether this shape is a `Component`.

#### `asPath() -> Path`
Return this shape as a `Path` (raises `TypeError` if not a path).

#### `asComponent() -> Component`
Return this shape as a `Component` (raises `TypeError` if not a component).

---

## Path

Path (contour) in a `Drawing`.

**Access:**
```python
path = drawing.paths[0]
```

### Properties

#### Read/Write Properties

- **`closed`** (`bool`): Whether the contour is closed (`True`) or open (`False`).
- **`boolean`** (`PathBoolean`): Non-destructive FIP001 boolean settings for this path.
- **`stroke`** (`PathStroke`): Live Glyphs 3 stroke settings for this path.

#### Read-Only Properties

- **`nodes`** (`Sequence[Node]`): Nodes belonging to this path.

### Methods

#### `reverse() -> None`
Reverse the contour direction of this path.

#### `setStartNode(index: int) -> None`
Rotate this closed path so the on-curve node at `index` becomes index 0.

#### `transform(affine: Sequence[float]) -> None`
Apply a 2D affine matrix `[xx, xy, yx, yy, dx, dy]` to all nodes of this path (`x' = xx*x + yx*y + dx`, `y' = xy*x + yy*y + dy`).

#### `translate(dx: float, dy: float) -> None`
Translate all nodes of this path by `(dx, dy)`.

#### `scale(sx: float, sy: float | None = None, *, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Scale this path about `origin`.

#### `rotate(degrees: float, *, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Rotate this path counter-clockwise by `degrees` about `origin`.

#### `flip(*, horizontal: bool = True, vertical: bool = False, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Mirror this path horizontally and/or vertically about `origin`.

#### `parent() -> Shape`
Return the wrapping `Shape`.

#### `insertNode(index: int, x: float, y: float, nodetype: NodeType = 'Line', smooth: bool = False) -> Node`
Insert a node at `index`. For cubic curves, place two `'OffCurve'` nodes before the target `'Curve'` node.

#### `appendNode(x: float, y: float, nodetype: NodeType = 'Line', smooth: bool = False) -> Node`
Append a node to the end of the path.

**Example:**
```python
p = drawing.addPath(closed=True)
p.appendNode(0, 0, "Line")
p.appendNode(50, 0, "OffCurve")
p.appendNode(100, 50, "OffCurve")
p.appendNode(100, 100, "Curve", smooth=True)
```

#### `removeNode(index: int) -> None`
Remove a node at the specified index.

---

## PathStroke

Live Glyphs 3 stroke settings on a `Path` (`path.stroke`).

**Access:**
```python
stroke = path.stroke
```

### Properties

#### Read/Write Properties

- **`width`** (`float | None`)
- **`height`** (`float | None`)
- **`position`** (`float`): Stroke alignment across the skeleton (`0.0` = left/inside, `0.5` = center, `1.0` = right/outside).
- **`capStart`** (`StrokeCapStyle`): Start cap style (`'butt'`, `'round'`, `'roundInscribed'`, `'square'`).
- **`capEnd`** (`StrokeCapStyle`): End cap style (`'butt'`, `'round'`, `'roundInscribed'`, `'square'`).
- **`join`** (`StrokeJoinStyle`): Corner join style (`'miter'`, `'round'`, `'bevel'`).

#### Read-Only Properties

- **`enabled`** (`bool`)

### Methods

#### `parent() -> Path`
Return the owning `Path`.

#### `set(options: PathStrokeOptions | None = None, *, width: float | None = None, height: float | None = None, position: float | None = None, capStart: StrokeCapStyle | int | None = None, capEnd: StrokeCapStyle | int | None = None, join: StrokeJoinStyle | int | None = None) -> None`
Update multiple stroke properties in a single edit.

**Example:**
```python
path.stroke.set(width=40, capStart="round", capEnd="round", join="round")
```

#### `clear() -> None`
Remove all stroke attributes from this path.

#### `expand(removeOverlaps: bool = False) -> list[Path]`
Bake this stroked path into editable closed contours on its parent drawing.

---

## PathBoolean

Non-destructive FIP001 boolean settings on a `Path` (`path.boolean`).

**Access:**
```python
boolean = path.boolean
```

### Properties

#### Read/Write Properties

- **`isSubtraction`** (`bool`)
- **`operation`** (`Literal['subtraction'] | None`): Active non-destructive FIP001 boolean operation (`'subtraction'` or `None`).

### Methods

#### `parent() -> Path`
Return the owning `Path`.

#### `clear() -> None`
Clear any FIP001 boolean operation, restoring a normal additive path.

---

## Node

Point in a `Path`.

**Access:**
```python
node = path.nodes[0]
```

### Properties

#### Read/Write Properties

- **`x`** (`float`): Horizontal coordinate in font units.
- **`y`** (`float`): Vertical coordinate in font units.
- **`nodetype`** (`NodeType`): Babelfont node type (`'Move'`, `'Line'`, `'OffCurve'`, `'Curve'`, `'QCurve'`).
- **`smooth`** (`bool`): Whether this on-curve node has a smooth tangent connection.

#### Read-Only Properties

- **`id`** (`str | None`): Stable node identifier.
- **`penPoints`** (`list[PenPoint]`): Glyphs 4 pen points attached to this node and its incoming segment, sorted by `t`.
- **`penPoint`** (`PenPoint | None`): The pen point sitting directly on this node (`t == 1.0`), if any.

### Methods

#### `parent() -> Path`
Return the owning `Path`.

#### `addPenPoint(options: PenPointOptions | None = None, *, t: float | None = None, width: float | None = None, height: float | None = None, angle: float | None = None, position: float | None = None, progIn: float | None = None, progOut: float | None = None) -> PenPoint`
Add or update a Glyphs 4 pen point along this node’s incoming segment.

#### `removePenPoint(index_or_pp: int | PenPoint) -> None`
Remove a pen point by index or `PenPoint` reference.

#### `clearPenPoints() -> None`
Remove all pen points attached to this node.

---

## PenPoint

Glyphs 4 pen point attached to a `Node` (`node.penPoint` / `node.penPoints`).

**Access:**
```python
pp = node.penPoint  # or node.penPoints[0]
```

### Properties

#### Read/Write Properties

- **`t`** (`float`): Curve parameter along the node’s incoming segment in `0.0..1.0` (`1.0` sits directly on the node).
- **`width`** (`float | None`): Stroke width in font units at this pen point.
- **`height`** (`float | None`): Optional calligraphic nib height in font units.
- **`angle`** (`float`): Nib angle in **degrees**.
- **`position`** (`float | None`): Stroke alignment across the skeleton (`0.0` = left/inside, `0.5` = center, `1.0` = right/outside).
- **`progIn`** (`float`): Incoming width-transition progression exponent (default `1.0` = linear).
- **`progOut`** (`float`): Outgoing width-transition progression exponent (default `1.0` = linear).

### Methods

#### `parent() -> Node`
Return the owning `Node`.

#### `set(options: PenPointOptions | None = None, *, t: float | None = None, width: float | None = None, height: float | None = None, angle: float | None = None, position: float | None = None, progIn: float | None = None, progOut: float | None = None) -> None`
Update multiple pen-point properties in one edit.

#### `remove() -> None`
Remove this pen point from its owning node.

---

## Component

Component referencing another glyph inside a `Drawing`.

**Access:**
```python
component = drawing.components[0]
```

### Properties

#### Read/Write Properties

- **`reference`** (`str`): Name of the referenced glyph.
- **`automaticAlignment`** (`bool`): Whether this component participates in automatic composite alignment.
- **`anchor`** (`str | None`): Optional target anchor override for automatic component attachment.

#### Read-Only Properties

- **`transform`** (`ComponentTransform`): Live decomposed affine transform (`translation`, `scale`, `rotation`, `skew`).

### Methods

#### `parent() -> Shape`
Return the wrapping `Shape`.

#### `decompose() -> int | None`
Replace this component with transformed copies of its referenced paths.

---

## ComponentTransform

Live decomposed affine transform on a `Component`.

**Access:**
```python
component.transform.translation = [120, 0]
```

### Properties

#### Read/Write Properties

- **`translation`** (`list[float]`): `[tx, ty]` translation offset in font units.
- **`scale`** (`list[float]`): `[sx, sy]` scale factors.
- **`rotation`** (`float`): Rotation angle in radians.
- **`skew`** (`list[float]`): `[skewX, skewY]` skew angles in radians.

### Methods

#### `as_dict() -> dict[str, list[float] | float]`
Return the transform as a plain dictionary.

#### `to_py() -> dict[str, list[float] | float]`
Return the transform as a plain dictionary.

---

## Anchor

Anchor point in a `Drawing`.

**Access:**
```python
anchor = drawing.findAnchor("top")  # or drawing.anchors[0]
```

### Properties

#### Read/Write Properties

- **`name`** (`str`): Anchor name (e.g. `'top'`, `'_top'`).
- **`x`** (`float`): Horizontal coordinate in font units.
- **`y`** (`float`): Vertical coordinate in font units.

#### Read-Only Properties

- **`id`** (`str | None`): Stable anchor identifier.

### Methods

#### `parent() -> Drawing`
Return the owning `Drawing`.

---

## Guide

Guideline attached to a `Drawing` or `Station`.

**Access:**
```python
guide = drawing.findGuide("x-height")  # or station.findGuide("x-height")
```

### Properties

#### Read/Write Properties

- **`name`** (`str | None`)
- **`pos`** (`GuidePosition | None`): 2D position and angle (`{"x": ..., "y": ..., "angle": ...}`).
- **`color`** (`GuideColor | None`): Optional RGBA guide color (`{"r": 0..255, "g": 0..255, "b": 0..255, "a": 0..255}`).

#### Read-Only Properties

- **`id`** (`str | None`)

### Methods

#### `parent() -> Drawing | Station | None`
Return the owning `Drawing` or `Station`, if known.

---

## Axis

Variation axis in a variable font.

**Access:**
```python
axis = font.findAxisByTag("wght")  # or font.findAxisByName("Weight")
```

### Properties

#### Read/Write Properties

- **`tag`** (`str`): 4-character OpenType axis tag (e.g. `'wght'`, `'wdth'`). Renaming rewrites station/instance/drawing locations.
- **`name`** (`dict[str, str]`): Localized axis name dict (e.g. `axis.name["dflt"] = "Weight"`).
- **`min`** (`float | None`): Minimum axis value in **userspace** coordinates.
- **`default`** (`float | None`): Default axis value in **userspace** coordinates.
- **`max`** (`float | None`): Maximum axis value in **userspace** coordinates.
- **`hidden`** (`bool`): Whether this axis is hidden in user-facing font menus.
- **`map`** (`list[tuple[float, float]] | None`): Optional piecewise-linear `[(userspace, designspace), ...]` axis mapping (`avar`).

#### Read-Only Properties

- **`id`** (`str`)

### Methods

#### `parent() -> Font`
Return the parent `Font`.

#### `delete() -> None`
Remove this axis from the parent font.

---

## Station

A station: a font-wide named location in the designspace carrying metrics, kerning, and guides.

**Access:**
```python
station = font.findStationByName("Regular")  # or font.findStation(id)
```

### Properties

#### Read/Write Properties

- **`location`** (`dict[str, float]`): Designspace coordinates of this station (e.g. `{"wght": 700.0}`).

#### Read-Only Properties

- **`id`** (`str`)
- **`name`** (`dict[str, str]`): Live localized station name dict (mutated in-place: `station.name["dflt"] = "Bold"`, `del station.name["de"]`).
- **`metrics`** (`dict[str, int]`): Live per-station vertical metrics dict (mutated in-place: `station.metrics["XHeight"] = 520`, `del station.metrics["CapHeight"]`). Standard keys: `XHeight`, `CapHeight`, `Ascender`, `Descender`, `ItalicAngle`, `HheaAscender`, `HheaDescender`, `HheaLineGap`, `TypoAscender`, `TypoDescender`, `TypoLineGap`, `WinAscent`, `WinDescent`, `UnderlinePosition`, `UnderlineThickness`, `StrikeoutPosition`, `StrikeoutSize`.
- **`guides`** (`Sequence[Guide]`): Guidelines attached to this station.
- **`kerning`** (`dict[str, int]`): Live LTR kerning pairs dict mutated in-place (`station.kerning["A:V"] = -40` or `station.kerning[("A", "V")] = -40`; `del station.kerning["A:V"]`; prefix groups with `@`).
- **`kerning_rtl`** (`dict[str, int]`): Live RTL kerning pairs dict mutated in-place (`station.kerning_rtl["reh-ar:alef-ar"] = -60`; `del` to remove; prefix groups with `@`).

### Methods

#### `parent() -> Font`
Return the parent `Font`.

#### `resolveKerning(first: str, second: str, *, rtl: bool = False) -> float | None`
Resolve the effective kerning value for `(first, second)` on this station, falling back to `@group` pairs.

#### `findGuide(guide_name: str) -> Guide | None`
Find a guide on this station by name.

#### `addGuide(pos: GuidePosition, name: str | None = None, color: GuideColor | None = None) -> Guide`
Add a new guide to this station.

**Example:**
```python
station.addGuide({"x": 0, "y": 500, "angle": 0}, name="x-height")
```

#### `removeGuide(index: int) -> None`
Remove a guide at the specified index.

#### `reinterpolateDrawings() -> ReinterpolateStationResult`
Reinterpolate every non-background drawing belonging to this station from the remaining stations.

#### `delete() -> RemoveStationsResult`
Remove this station and its drawings from the parent font.

---

## Instance

Named instance in a variable font.

**Access:**
```python
instance = font.findInstanceByName("Bold")  # or font.instances[0]
```

### Properties

#### Read/Write Properties

- **`name`** (`dict[str, str]`): Localized instance name dict (e.g. `instance.name["dflt"] = "Bold"`).
- **`location`** (`dict[str, float]`): Designspace coordinates of this named instance (e.g. `{"wght": 700.0}`).
- **`linked_style`** (`str | None`)

#### Read-Only Properties

- **`id`** (`str`)

### Methods

#### `parent() -> Font`
Return the parent `Font`.

#### `delete() -> None`
Remove this named instance from the parent font.

---

## ShapedGlyph

One shaped glyph entry returned by `Font.shape()` or `shape_ttf_bytes()`.

**Access:**
```python
shaped = font.shape("Hello")  # list[ShapedGlyph]
```

### Properties

#### Read-Only Properties

- **`glyph_id`** (`int`)
- **`glyph_name`** (`str`)
- **`cluster`** (`int`)
- **`x_advance`** (`int`)
- **`y_advance`** (`int`)
- **`x_offset`** (`int`)
- **`y_offset`** (`int`)

---

## Data Types & Schemas

### Type Aliases

| Type | Definition |
| --- | --- |
| `JsonPrimitive` | `Union[None, bool, int, float, str]` |
| `JsonValue` | `Union[JsonPrimitive, list['JsonValue'], dict[str, 'JsonValue']]` |
| `NodeType` | `Literal['Move', 'Line', 'OffCurve', 'Curve', 'QCurve', 'Quartic', 'Hobby', 'Spiro', 'RaphNewSpiral']` |
| `GlyphCategory` | `Literal['Base', 'Mark', 'Ligature', 'Unknown']` |
| `StrokeCapStyle` | `Literal['butt', 'round', 'roundInscribed', 'square']` |
| `StrokeJoinStyle` | `Literal['round', 'miter', 'bevel']` |
| `BooleanOperation` | `Literal['union', 'difference', 'intersection', 'xor']` |
| `KerningPairSide` | `Literal['first', 'second']` |
| `MetricsSide` | `Literal['left', 'right']` |
| `KerningGroupAutoMode` | `Literal['fill-missing', 'replace-all']` |
| `ShapingDirection` | `Literal['ltr', 'rtl', 'ttb', 'btt']` |
| `ProgressCallback` | `Union[bool, Callable[[str, int, int], None]]` |
| `CompileFilterSpec` | `Union[str, Callable[['Font'], None]]` |

### GuidePosition

2D position and angle of a `Guide` in font units and degrees.

**Example:**
```python
{"x": 0.0, "y": 500.0, "angle": 0.0}
```

| Field | Type |
| --- | --- |
| `x` | `float` |
| `y` | `float` |
| `angle` | `float` |

### GuideColor

RGBA color of a `Guide` with integer channel values in `0..255`.

**Example:**
```python
{"r": 255, "g": 64, "b": 64, "a": 255}
```

| Field | Type |
| --- | --- |
| `r` | `int` |
| `g` | `int` |
| `b` | `int` |
| `a` | `int` |

### BoundingBox

Axis-aligned bounding box of a `Drawing` in font units.

**Example:**
```python
{"minX": 50.0, "minY": 0.0, "maxX": 450.0, "maxY": 700.0}
```

| Field | Type |
| --- | --- |
| `minX` | `float` |
| `minY` | `float` |
| `maxX` | `float` |
| `maxY` | `float` |

### StationRef

Babelfont station binding for a `Drawing` (`drawing.station` / `glyph.addDrawing`).

**Example:**
```python
{"type": "DefaultForMaster", "master": "station-id-regular"}
# or for a free drawing:
{"type": "FreeFloating"}
```

| Field | Type |
| --- | --- |
| `type` | `Literal['DefaultForMaster', 'AssociatedWithMaster', 'FreeFloating']` |
| `master` | `str` |

### AxisRule

Per-axis range condition for a `FeatureVariationGlyph` (`min` / `max` in designspace).

**Example:**
```python
[{"min": 600.0, "max": 900.0}]
```

| Field | Type |
| --- | --- |
| `min` | `float` |
| `max` | `float` |

### AxisStationCopy

Specification for copying an existing station when adding an axis via `font.addAxis`.

**Example:**
```python
{"sourceStationId": regular.id, "axisValue": 700.0, "name": "Bold"}
```

| Field | Type |
| --- | --- |
| `sourceStationId` | `str` |
| `axisValue` | `float` |
| `name` | `str` |

### PathStrokeOptions

Glyphs 3 live stroke settings passed to `path.stroke.set(...)` or assigned to `path.stroke`.

**Example:**
```python
{"width": 40.0, "height": 20.0, "position": 0.5, "capStart": "round", "capEnd": "round", "join": "round"}
```

| Field | Type |
| --- | --- |
| `width` | `float \| None` |
| `height` | `float \| None` |
| `position` | `float` |
| `capStart` | `StrokeCapStyle` |
| `capEnd` | `StrokeCapStyle` |
| `join` | `StrokeJoinStyle` |

### PenPointOptions

Glyphs 4 pen point settings passed to `node.addPenPoint(...)` or `pen_point.set(...)`.

**Example:**
```python
{"t": 1.0, "width": 80.0, "height": 30.0, "angle": 35.0, "position": 0.5}
```

| Field | Type |
| --- | --- |
| `t` | `float` |
| `width` | `float \| None` |
| `height` | `float \| None` |
| `angle` | `float` |
| `position` | `float \| None` |
| `progIn` | `float` |
| `progOut` | `float` |

### GlyphDataRecord

Unicode and naming metadata record returned by `glyph.glyphData`.

**Example:**
```python
{
    "codepoint": 97,
    "character": "a",
    "glyph_name": "a",
    "name": "LATIN SMALL LETTER A",
    "general_category": "Ll",
    "script": "Latin",
    "block": "Basic Latin",
    "age": "1.1",
}
```

| Field | Type |
| --- | --- |
| `codepoint` | `int` |
| `character` | `str` |
| `glyph_name` | `str` |
| `name` | `str` |
| `general_category` | `str` |
| `category` | `str` |
| `script` | `str` |
| `script_extensions` | `list[str]` |
| `block` | `str` |
| `age` | `str` |
| `bidi_class` | `str` |
| `combining_class` | `str` |
| `decomposition` | `str` |
| `joining_type` | `str` |
| `joining_group` | `str` |
| `uppercase` | `str` |
| `lowercase` | `str` |
| `titlecase` | `str` |

### QaMessage

Quality-assurance issue returned by `glyph.qa` and `font.qaIssues()`.

**Example:**
```python
{
    "sourceId": "auto-qa",
    "severity": "warning",
    "checkId": "wrong_contour_direction",
    "messageId": "a:wrong_contour_direction",
    "message": "Contour winding direction is reversed",
}
```

| Field | Type |
| --- | --- |
| `sourceId` | `str` |
| `severity` | `Literal['warning', 'error']` |
| `checkId` | `str` |
| `messageId` | `str` |
| `message` | `str` |

### OutlineCompatibilityReport

Result of `glyph.calculateOutlineCompatibility()`.

**Example:**
```python
{"compatible": True, "issues": []}
```

| Field | Type |
| --- | --- |
| `compatible` | `bool` |
| `issues` | `list[dict[str, JsonValue]]` |

### FeatureVariationDrawingEntry

Entry returned by `glyph.getFeatureVariationDrawingEntries()`.

**Example:**
```python
{"familyId": '[{"min":600}]', "drawing": drawing}
```

| Field | Type |
| --- | --- |
| `familyId` | `str` |
| `drawing` | `'Drawing'` |

### KerningSkillHint

Per-glyph kerning group hint passed to `planAutomaticKerningGroups`, `applyAutomaticKerningGroups`, or `convertToCounterpunch`.

**Example:**
```python
{"first": "A", "second": "A"}
```

| Field | Type |
| --- | --- |
| `first` | `str` |
| `second` | `str` |

### OpenTypeCodeAnalysis

Result returned by `font.analyzeOpenTypeCode(code)`.

**Example:**
```python
{"hasGSUB": True, "hasGPOS": False}
```

| Field | Type |
| --- | --- |
| `hasGSUB` | `bool` |
| `hasGPOS` | `bool` |

### FeatureCodeBlock

OpenType feature, class, or prefix code entry stored in `font.features`.

**Example:**
```python
{"code": "sub f i by f_i;", "automatic": False}
```

| Field | Type |
| --- | --- |
| `code` | `str` |
| `automatic` | `bool` |

### GeneratedFeatureSpec

Generated feature block input for `font.convertToCounterpunch(generated_features=...)`.

**Example:**
```python
{"tag": "ccmp", "code": "sub a dieresiscomb by adieresis;", "automatic": True}
```

| Field | Type |
| --- | --- |
| `tag` | `str` |
| `code` | `str` |
| `automatic` | `bool` |

### DrawingJSON

Resting or compile-facing Babelfont drawing dictionary (`drawing.toJSON()`, `glyph.interpolate(...)`).

**Example:**
```python
{
    "id": "a-reg",
    "width": 500.0,
    "master": {"type": "DefaultForMaster", "master": "m-reg"},
    "shapes": [],
    "anchors": [],
    "guides": [],
    "is_background": False,
}
```

| Field | Type |
| --- | --- |
| `id` | `str` |
| `name` | `str \| None` |
| `width` | `float` |
| `master` | `StationRef` |
| `location` | `dict[str, float]` |
| `shapes` | `list[dict[str, JsonValue]]` |
| `anchors` | `list[dict[str, JsonValue]]` |
| `guides` | `list[dict[str, JsonValue]]` |
| `is_background` | `bool` |
| `background_layer_id` | `str \| None` |
| `format_specific` | `dict[str, JsonValue]` |

### DirtyReport

Summary of modified glyphs and metadata returned by `font.dirty_report()` and `font.apply_delta()`.

**Example:**
```python
{
    "modified_glyphs": ["a", "adieresis"],
    "deleted_glyphs": [],
    "stations_dirty": False,
    "features_dirty": False,
    "kerning_groups_dirty": False,
}
```

| Field | Type |
| --- | --- |
| `modified_glyphs` | `list[str]` |
| `deleted_glyphs` | `list[str]` |
| `stations_dirty` | `bool` |
| `features_dirty` | `bool` |
| `kerning_groups_dirty` | `bool` |

### PushResult

Result returned by `font.push()`.

**Example:**
```python
{"pushed_shards": ["font-core", "glyph:a"]}
```

| Field | Type |
| --- | --- |
| `pushed_shards` | `list[str]` |

### SparseSavePlan

Sparse package save summary returned by `font.save()` on `.ufo` / `.glyphspackage` sources.

**Example:**
```python
{"write_glyphs": ["a", "adieresis"], "delete_glyphs": [], "write_metadata_files": ["order.plist"]}
```

| Field | Type |
| --- | --- |
| `write_glyphs` | `list[str]` |
| `delete_glyphs` | `list[str]` |
| `write_metadata_files` | `list[str]` |

### RemoveStationsResult

Summary returned by `font.removeStations()` / `station.delete()`.

**Example:**
```python
{"removedStationIds": ["m-bold"], "restoredFreeDrawings": 0}
```

| Field | Type |
| --- | --- |
| `removedStationIds` | `list[str]` |
| `restoredFreeDrawings` | `int` |

### ReinterpolateStationResult

Summary returned by `station.reinterpolateDrawings()`.

**Example:**
```python
{"stationId": "m-med", "reinterpolatedGlyphs": ["a", "H"]}
```

| Field | Type |
| --- | --- |
| `stationId` | `str` |
| `reinterpolatedGlyphs` | `list[str]` |

### DeleteGlyphsPreflight

Reference-cleanup counts returned by `font.preflightDeleteGlyphs()`.

**Example:**
```python
{"componentReferences": 2, "kerningPairs": 4, "metricsKeyReferences": 1, "featureReferences": 0}
```

| Field | Type |
| --- | --- |
| `componentReferences` | `int` |
| `kerningPairs` | `int` |
| `metricsKeyReferences` | `int` |
| `featureReferences` | `int` |

### ManualConversionPreflight

Eligibility summary returned by `font.preflightManualComponentConversion()` and `convertMatchingManualComponentsToAutomatic()`.

**Example:**
```python
{"convertedGlyphNames": ["adieresis"], "compositeGlyphCount": 1}
```

| Field | Type |
| --- | --- |
| `convertedGlyphNames` | `list[str]` |
| `compositeGlyphCount` | `int` |

### ConvertToCounterpunchResult

Summary returned by `font.convertToCounterpunch()`.

**Example:**
```python
{"renamedGlyphs": 12, "convertedComposites": 5, "assignedKerningGroups": 40, "updatedFeatures": 3}
```

| Field | Type |
| --- | --- |
| `renamedGlyphs` | `int` |
| `convertedComposites` | `int` |
| `assignedKerningGroups` | `int` |
| `updatedFeatures` | `int` |

### KerningGroupRenameResult

Summary returned by `font.renameKerningGroup()`.

**Example:**
```python
{"oldName": "A", "newName": "A_alt", "updatedPairs": 14}
```

| Field | Type |
| --- | --- |
| `oldName` | `str` |
| `newName` | `str` |
| `updatedPairs` | `int` |

### KerningGroupMergeResult

Summary returned by `font.mergeKerningGroups()`.

**Example:**
```python
{"sourceName": "A_alt", "targetName": "A", "migratedPairs": 6, "droppedConflicts": 1}
```

| Field | Type |
| --- | --- |
| `sourceName` | `str` |
| `targetName` | `str` |
| `migratedPairs` | `int` |
| `droppedConflicts` | `int` |

### KerningGroupPlan

Summary returned by `font.planAutomaticKerningGroups()` and `font.applyAutomaticKerningGroups()`.

**Example:**
```python
{"assignedFirst": 24, "assignedSecond": 24, "unchanged": 10}
```

| Field | Type |
| --- | --- |
| `assignedFirst` | `int` |
| `assignedSecond` | `int` |
| `unchanged` | `int` |

### KerningPairCleanupPlan

Summary returned by `font.planKerningPairCleanup()` and `font.cleanUpKerningPairs()`.

**Example:**
```python
{"promotedPairs": 8, "removedExceptions": 3}
```

| Field | Type |
| --- | --- |
| `promotedPairs` | `int` |
| `removedExceptions` | `int` |

---

## Browser Editor Extensions

When running inside the Counterpunch browser editor (Pyodide), the preloaded `fonteditor` module exposes additional session helpers and UI-bound properties:

- **Global accessors:** `Font()`, `OtherFonts()`, `Glyph()`, `Drawing()`, `Station()`, `Context()`, `SetContextPatch(patch)`, `Notification(title, body="")`.
- **Drawing UI properties:** `drawing.selection` (live editable selection list), `drawing.linked`, `drawing.computedAnchors()`, `drawing.backgroundDrawing`.
- **Glyph editor metadata:** `glyph.glyphData`, `glyph.hasQaIssues`, `glyph.qa`.

---

*Generated by `scripts/generate-api-docs.py`*
