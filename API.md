# Python API

*Auto-generated from Counterpunch’s unified Python Font Object Model (`counterpunch/model.py`)*

Counterpunch uses one shared Python Font Object Model across both the in-browser editor (Pyodide) and the standalone `counterpunch` Python package (`counterpunch-py`).

## Table of Contents

- [Overview](#overview)
- [Class Reference](#class-reference)
  - [Font](#font) — Counterpunch Font object model, unified across standalone `counterpunch-py` and in-browser Pyodide.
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
  - [Anchor](#anchor) — Anchor point in a `Drawing`.
  - [Guide](#guide) — Guideline attached to a `Drawing` or `Station`.
  - [Axis](#axis) — Variation axis in a variable font.
  - [Station](#station) — A station: a font-wide named location in the designspace carrying metrics, kerning, and guides.
  - [Instance](#instance) — Named instance in a variable font.
- [Browser Editor Extensions](#browser-editor-extensions)

---

## Overview

All objects in the hierarchy are live facades over the underlying font document—mutations take effect immediately. Every object supports `parent()` for navigating up to the root `Font`, value equality (`==`), hashing, and clean `repr()`/`str()` output.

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
```

### Properties

#### Read/Write Properties

- **`upm`** (`Any`)
- **`version`** (`Any`)
- **`note`** (`Any`)
- **`date`** (`Any`)
- **`first_kern_groups`** (`Any`)
- **`second_kern_groups`** (`Any`)

#### Read-Only Properties

- **`custom_ot_values`** (`_AttrDictProxy`): Font-wide OpenType table overrides (`OS/2`, `head`, `hhea`, `post`, `CFF`).
- **`names`** (`Any`)
- **`features`** (`Any`)
- **`axes`** (`Any`)
- **`stations`** (`Any`)
- **`instances`** (`Any`)
- **`glyphs`** (`Any`)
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

#### `@classmethod open_cloud(room_id: str, *, token: str | None = None, api_url: str | None = None, read_only: bool = False, sync: Literal['manual', 'auto'] = 'manual', progress: Any = True) -> Font`
Open a Counterpunch Cloud room by asset/room ID.

#### `save_to_cloud(name: str | None = None, *, token: str | None = None, api_url: str | None = None, attach: bool = True, progress: Any = True) -> str`
Seed this font to Counterpunch Cloud as a new asset and return its asset ID.

#### `cloud_shard_ids() -> list[str]`

#### `apply_cloud_updates(updates: Iterable[tuple[str, bytes]]) -> None`

#### `export_cloud_updates() -> list[tuple[str, bytes]]`

#### `commit_cloud_push() -> None`

#### `pull(shard_ids: Iterable[str] | None = None) -> list[str]`
Pull incremental remote updates from the connected Counterpunch Cloud room.

#### `push() -> dict[str, Any]`
Push dirty local shards to the connected Counterpunch Cloud room.

#### `copy(*, automatics: bool | None = None) -> Font`
Create an isolated O(1) copy-on-write clone of this font.

#### `apply_delta(source: Font) -> dict[str, Any]`
Promote edits from a `copy()` branch back onto this font atomically.

#### `dirty_report() -> dict[str, Any]`
Return a summary of glyphs and metadata modified in this session.

#### `close() -> None`
Release underlying native/session resources.

#### `save(path: str | FsPath | None = None) -> dict[str, Any] | None`
Save the font (in-place sparse save when `path` is omitted).

#### `toJSONString() -> str`
Serialize the font to a Babelfont JSON string.

#### `expandStrokes(remove_overlaps: bool = True) -> None`
Expand all stroked paths in the font into closed contours.

#### `expand_strokes(remove_overlaps: bool = True) -> None`
Expand all stroked paths in the font into closed contours.

#### `compile(*, subset: Iterable[str] | None = None, skip_features: bool = False, produce_varc_table: bool = False, feature_overlay: str | None = None, compile_filters: Iterable[Any] | None = None) -> bytes`
Compile this font to binary TTF bytes via `fontc`.

#### `shape(text: str, *, location: dict[str, float] | None = None, features: Iterable[str] | None = None, subset: Iterable[str] | None = None, skip_features: bool = False, direction: str | None = None, script: str | None = None, language: str | None = None) -> list[ShapedGlyph]`
Compile and shape `text` using pure-Rust `harfrust`.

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

#### `removeStations(station_ids: Iterable[str]) -> dict[str, Any]`
Remove one or more stations, restoring former free drawings and relinking/removing backgrounds.

#### `removeStation(station_id: str) -> dict[str, Any]`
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

#### `addAxis(tag: str, name: str | None = None, *, min: float | None = None, default: float | None = None, max: float | None = None, map: list[tuple[float, float]] | None = None, existing_value: float = 0.0, copies: list[dict[str, Any]] | None = None, copy_kerning: bool = True, copy_free_drawings: bool = True, copy_instances: bool = False) -> Axis`
Add an axis (and optionally copy existing stations, drawings, and instances) in pure Rust.

#### `addGlyph(name: str, category: str = 'Base', *, codepoints: list[int] | None = None) -> Glyph`
Add a new glyph to the font.

#### `duplicateGlyph(glyph: Glyph, new_name: str) -> Glyph`
Duplicate `glyph` under `new_name`.

#### `renameGlyphs(rename_map: Iterable[tuple[str, str]] | dict[str, str]) -> None`
Simultaneously rename glyphs and update all font-owned references.

#### `preflightDeleteGlyphs(names: Iterable[str]) -> dict[str, Any]`
Count cleanup hits for a proposed glyph deletion.

#### `deleteGlyphs(names: Iterable[str]) -> int`
Delete glyphs and clean all font-owned references.

#### `findDirectGlyphsUsingComponent(component_glyph_name: str) -> list[str]`
Return glyph names that directly reference `component_glyph_name`.

#### `collectComponentDependentGlyphs(seeds: Iterable[str]) -> set[str]`
Return all glyphs that transitively depend on any glyph in `seeds`.

#### `preflightManualComponentConversion() -> dict[str, Any]`
Preflight which manual composites can be converted to automatic alignment.

#### `convertMatchingManualComponentsToAutomatic() -> dict[str, Any]`
Convert eligible manual composites to automatic alignment.

#### `convertToCounterpunch(*, rename_glyphs: bool = True, automatic_components: bool = True, automatic_kerning_groups: bool = True, kerning_groups_mode: Literal['fill-missing', 'replace-all'] = 'fill-missing', automatic_features: bool = True, codepoint_names: dict[int, str] | None = None, extra_renames: dict[str, str] | None = None, kerning_skill_hints: dict[str, dict[str, str]] | None = None, generated_features: list[dict[str, Any]] | None = None) -> dict[str, Any]`
Run Convert to Counterpunch in pure Rust (glyph renames, automatic
components, automatic kerning groups with `kerning_groups_mode` set to
`'fill-missing'` or `'replace-all'`, and automatic OpenType features).

#### `rebuildAutomaticCompositesForKerningGroupMembership(pair_side: str, glyph_names: Iterable[str]) -> set[str]`
Rebuild automatic ligatures affected by a kerning-group membership change.

#### `setCounterpunchManagesKerningGroups(enabled: bool) -> None`
Enable or disable Counterpunch-managed kerning groups on this font.

#### `renameKerningGroup(pair_side: str, old_name: str, new_name: str) -> dict[str, Any]`
Rename a kerning group (`'first'` or `'second'`) and update all referencing pairs.

#### `mergeKerningGroups(pair_side: str, source_name: str, target_name: str) -> dict[str, Any]`
Merge `source_name` kerning group into `target_name` and migrate non-conflicting pairs.

#### `deleteKerningGroup(pair_side: str, group_name: str) -> int`
Delete a kerning group (`'first'` or `'second'`) and remove all referencing pairs across all stations.

#### `planAutomaticKerningGroups(*, mode: Literal['fill-missing', 'replace-all'] = 'fill-missing', hints: dict[str, dict[str, str]] | None = None) -> dict[str, Any]`
Preflight automatic kerning group assignments across the font.

#### `applyAutomaticKerningGroups(*, mode: Literal['fill-missing', 'replace-all'] = 'fill-missing', hints: dict[str, dict[str, str]] | None = None, enable_managed: bool = True) -> dict[str, Any]`
Assign automatic kerning groups across the font.

#### `setCounterpunchManagesFeatures(enabled: bool) -> None`
Enable or disable Counterpunch-managed automatic OpenType features.

#### `incompatibleGlyphs() -> list[str]`
Return names of all glyphs with incompatible outlines across stations.

#### `wrongContourDirectionGlyphs() -> list[str]`
Return names of all glyphs with wrong contour winding direction.

#### `qaIssues() -> dict[str, list[dict[str, Any]]]`
Return a mapping of glyph names to their QA warning messages.

#### `planKerningPairCleanup() -> dict[str, Any]`
Preflight kerning-pair promotion and redundant-exception cleanup.

#### `cleanUpKerningPairs() -> dict[str, Any]`
Promote unambiguous glyph pairs to group pairs and remove redundant exceptions.

#### `getPluginSetting(plugin_id: str, setting_id: str) -> Any`
Read a font-stored plugin setting.

#### `setPluginSetting(plugin_id: str, setting_id: str, value: Any) -> None`
Write a font-stored plugin setting.

#### `analyzeOpenTypeCode(code: str) -> dict[str, bool]`
Analyze OpenType feature code for GSUB/GPOS rules.

---

## Glyph

A glyph in a `Font`.

**Access:**
```python
glyph = font.findGlyph("A")  # or font.glyphs["A"] / font.glyphs[0]
```

### Properties

#### Read/Write Properties

- **`category`** (`Any`)
- **`exported`** (`Any`)
- **`production_name`** (`Any`)
- **`leftMetricsKey`** (`Any`)
- **`rightMetricsKey`** (`Any`)

#### Read-Only Properties

- **`name`** (`str`)
- **`isCompatible`** (`bool`): Whether this glyph’s main drawings are outline-compatible across stations.
- **`glyphData`** (`dict[str, Any] | None`): Unicode and naming metadata for this glyph (lazy-loaded from bundled glyph data).
- **`qa`** (`list[dict[str, Any]]`): Read-only quality-assurance messages for this glyph.
- **`hasQaIssues`** (`bool`): Whether QA checks report any issues for this glyph.
- **`codepoints`** (`_CodepointsProxy`): Live list of Unicode codepoints assigned to this glyph.
- **`drawings`** (`Sequence[Drawing]`): Foreground drawings of this glyph.
- **`anchors`** (`Sequence[Anchor]`): All anchors across all drawings of this glyph.
- **`featureVariations`** (`Sequence[FeatureVariationGlyph]`): Synthetic authorable views over this glyph’s feature-variation drawing families.

### Methods

#### `parent() -> Font`
Return the parent `Font`.

#### `interpolate(location: dict[str, float]) -> dict[str, Any]`
Interpolate this glyph at a designspace `location` and return the resulting drawing JSON.

#### `findFeatureVariation(name: str) -> FeatureVariationGlyph | None`
Find a feature-variation family on this glyph by name or family ID.

#### `findDrawingById(drawing_id: str) -> Drawing | None`
Find a drawing on this glyph by ID.

#### `findDrawingByStationId(station_id: str) -> Drawing | None`
Find a foreground drawing on this glyph by station ID.

#### `findDrawingByName(name: str) -> Drawing | None`
Find a foreground drawing on this glyph by explicit or computed name.

#### `addDrawing(width: float, station: dict[str, Any] | None = None, requestedDrawingId: str | None = None) -> Drawing`
Add a new drawing to the glyph.

#### `addBackgroundDrawing(foreground: Drawing) -> Drawing`
Add a paired background drawing for `foreground`.

#### `removeDrawingById(drawing_id: str) -> None`
Remove a drawing by its ID.

#### `calculateOutlineCompatibility() -> dict[str, Any]`
Compare outline structure compatibility across main drawings of this glyph.

#### `addFeatureVariation(axis_rules: list[dict[str, Any]]) -> FeatureVariationGlyph`
Create a feature-variation drawing family for this glyph.

#### `removeFeatureVariation(fv: FeatureVariationGlyph | str) -> None`
Delete every drawing belonging to a feature-variation family.

#### `getFeatureVariationDrawingEntries(family_id: str | None = None) -> list[dict[str, Any]]`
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

#### `setAxisRules(axis_rules: list[dict[str, Any]]) -> FeatureVariationGlyph`
Replace the shared feature-variation axis rules on every drawing in this family.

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

- **`name`** (`Any`)
- **`location`** (`Any`)
- **`width`** (`Any`)
- **`lsb`** (`Any`)
- **`rsb`** (`Any`)
- **`leftMetricsKey`** (`Any`)
- **`rightMetricsKey`** (`Any`)

#### Read-Only Properties

- **`id`** (`str`)
- **`is_background`** (`bool`)
- **`background_drawing_id`** (`Any`)
- **`station`** (`dict`)
- **`shapes`** (`_DeletableSequence[Shape]`): All shapes (paths and components) in this drawing.
- **`paths`** (`Sequence[Path]`): Direct `Path` objects in this drawing.
- **`components`** (`Sequence[Component]`): Direct `Component` objects in this drawing.
- **`anchors`** (`_DeletableSequence[Anchor]`): Anchors stored directly on this drawing.
- **`guides`** (`_DeletableSequence[Guide]`): Guidelines stored on this drawing.

### Methods

#### `parent() -> Glyph`
Return the owning `Glyph`.

#### `resolveMetricsKey(side: Literal['left', 'right'] = 'left') -> float | None`
Resolve the effective metrics key (`=H`, `==+10`, etc.) for this drawing on `side`.

#### `getSidebearingsAtHeight(y: float) -> tuple[float, float] | None`
Measure `(lsb, rsb)` of this drawing along the horizontal line at height `y`.

#### `getIntersectionsOnLine(x1: float, y1: float, x2: float, y2: float) -> list[tuple[float, float]]`
Return all `(x, y)` contour intersections along the segment `(x1, y1)` → `(x2, y2)`.

#### `transform(affine: Sequence[float]) -> None`
Apply a 2D affine matrix `[xx, xy, yx, yy, dx, dy]` to all shapes and anchors of this drawing.

#### `translate(dx: float, dy: float) -> None`
Translate all shapes and anchors of this drawing by `(dx, dy)`.

#### `scale(sx: float, sy: float | None = None, *, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Scale all shapes and anchors of this drawing about `origin`.

#### `rotate(degrees: float, *, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Rotate all shapes and anchors of this drawing counter-clockwise by `degrees` about `origin`.

#### `flip(*, horizontal: bool = True, vertical: bool = False, origin: tuple[float, float] = (0.0, 0.0)) -> None`
Mirror all shapes and anchors of this drawing horizontally and/or vertically about `origin`.

#### `booleanOp(op: Literal['union', 'difference', 'intersection', 'xor'], shape_indices: Iterable[int] | None = None) -> int`
Run a destructive boolean operation on this drawing’s paths and return the resulting path count.

#### `removeOverlaps(shape_indices: Iterable[int] | None = None) -> int`
Remove path overlaps on this drawing via boolean union.

#### `reinterpolate() -> None`
Reinterpolate this drawing from the glyph’s sibling station drawings.

#### `getBoundingBox(include_anchors: bool = False) -> dict[str, float] | None`
Return the canonical bounding box dict or ``None`` for an empty drawing.

#### `findAnchor(anchor_name: str) -> Anchor | None`
Find a stored anchor on this drawing by name.

#### `findGuide(guide_name: str) -> Guide | None`
Find a guide on this drawing by name.

#### `addGuide(pos: dict[str, Any], name: str | None = None, color: dict[str, Any] | None = None) -> Guide`
Add a new guide to this drawing.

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

#### `toJSON() -> dict[str, Any]`
Return the resting Babelfont JSON dict for this drawing.

#### `toCompileJSON() -> dict[str, Any]`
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

- **`closed`** (`Any`)
- **`boolean`** (`PathBoolean`): Non-destructive FIP001 boolean settings for this path.
- **`stroke`** (`PathStroke`): Live Glyphs 3 stroke settings for this path.

#### Read-Only Properties

- **`nodes`** (`_DeletableSequence[Node]`): Nodes belonging to this path.

### Methods

#### `reverse() -> None`
Reverse the contour direction of this path.

#### `setStartNode(index: int) -> None`
Rotate this closed path so the on-curve node at `index` becomes index 0.

#### `transform(affine: Sequence[float]) -> None`
Apply a 2D affine matrix `[xx, xy, yx, yy, dx, dy]` to all nodes of this path.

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

#### `insertNode(index: int, x: float, y: float, nodetype: str = 'Line', smooth: bool = False) -> Node`
Insert a node at the specified index.

#### `appendNode(x: float, y: float, nodetype: str = 'Line', smooth: bool = False) -> Node`
Append a node to the end of the path.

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
- **`position`** (`float`)
- **`capStart`** (`str`)
- **`capEnd`** (`str`)
- **`join`** (`str`)

#### Read-Only Properties

- **`enabled`** (`bool`)

### Methods

#### `parent() -> Path`
Return the owning `Path`.

#### `set(options: dict[str, Any] | None = None, **kwargs: Any) -> None`
Update multiple stroke properties in a single edit.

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
- **`operation`** (`str | None`)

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

- **`x`** (`Any`)
- **`y`** (`Any`)
- **`nodetype`** (`Any`)
- **`smooth`** (`Any`)

#### Read-Only Properties

- **`id`** (`Any`)
- **`penPoints`** (`list[PenPoint]`): Glyphs 4 pen points attached to this node and its incoming segment, sorted by `t`.
- **`penPoint`** (`PenPoint | None`): The pen point sitting directly on this node (`t == 1.0`), if any.

### Methods

#### `parent() -> Path`
Return the owning `Path`.

#### `addPenPoint(options: dict[str, Any] | None = None, *, t: float | None = None, width: float | None = None, height: float | None = None, angle: float | None = None, position: float | None = None, progIn: float | None = None, progOut: float | None = None) -> PenPoint`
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

- **`t`** (`float`)
- **`width`** (`float | None`)
- **`height`** (`float | None`)
- **`angle`** (`float`)
- **`position`** (`float | None`)
- **`progIn`** (`float`)
- **`progOut`** (`float`)

### Methods

#### `parent() -> Node`
Return the owning `Node`.

#### `set(options: dict[str, Any] | None = None, **kwargs: Any) -> None`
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

- **`reference`** (`Any`)
- **`automaticAlignment`** (`Any`)
- **`anchor`** (`Any`)

#### Read-Only Properties

- **`transform`** (`Any`)

### Methods

#### `parent() -> Shape`
Return the wrapping `Shape`.

#### `decompose() -> int | None`
Replace this component with transformed copies of its referenced paths.

---

## Anchor

Anchor point in a `Drawing`.

**Access:**
```python
anchor = drawing.findAnchor("top")  # or drawing.anchors[0]
```

### Properties

#### Read/Write Properties

- **`name`** (`Any`)
- **`x`** (`Any`)
- **`y`** (`Any`)

#### Read-Only Properties

- **`id`** (`Any`)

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
- **`pos`** (`dict[str, Any] | None`)
- **`color`** (`dict[str, Any] | None`)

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

- **`tag`** (`str`)
- **`name`** (`_AttrDictProxy`)
- **`min`** (`float | None`)
- **`default`** (`float | None`)
- **`max`** (`float | None`)
- **`hidden`** (`bool`)
- **`map`** (`list[tuple[float, float]] | None`)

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

- **`location`** (`_AttrDictProxy`): Designspace coordinates of this station.

#### Read-Only Properties

- **`id`** (`str`)
- **`name`** (`_AttrDictProxy`): Localized station name (`station.name.dflt`).
- **`metrics`** (`_AttrDictProxy`): Per-station vertical metrics (e.g. `XHeight`, `CapHeight`, `Ascender`, `Descender`).
- **`guides`** (`_DeletableSequence[Guide]`): Guidelines attached to this station.
- **`kerning`** (`_AttrDictProxy`): LTR kerning pairs keyed by `'left:right'` or `('left', 'right')`.
- **`kerning_rtl`** (`_AttrDictProxy`): RTL kerning pairs keyed by `'first:second'` or `('first', 'second')`.

### Methods

#### `parent() -> Font`
Return the parent `Font`.

#### `resolveKerning(first: str, second: str, *, rtl: bool = False) -> float | None`
Resolve the effective kerning value for `(first, second)` on this station, falling back to `@group` pairs.

#### `findGuide(guide_name: str) -> Guide | None`
Find a guide on this station by name.

#### `addGuide(pos: dict[str, Any], name: str | None = None, color: dict[str, Any] | None = None) -> Guide`
Add a new guide to this station.

#### `removeGuide(index: int) -> None`
Remove a guide at the specified index.

#### `reinterpolateDrawings() -> dict[str, Any]`
Reinterpolate every non-background drawing belonging to this station from the remaining stations.

#### `delete() -> dict[str, Any]`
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

- **`name`** (`_AttrDictProxy`)
- **`location`** (`_AttrDictProxy`)
- **`linked_style`** (`str | None`)

#### Read-Only Properties

- **`id`** (`str`)

### Methods

#### `parent() -> Font`
Return the parent `Font`.

#### `delete() -> None`
Remove this named instance from the parent font.

---

## Browser Editor Extensions

When running inside the Counterpunch browser editor (Pyodide), the preloaded `fonteditor` module exposes additional session helpers and UI-bound properties:

- **Global accessors:** `Font()`, `OtherFonts()`, `Glyph()`, `Drawing()`, `Station()`, `Context()`, `SetContextPatch(patch)`, `Notification(title, body="")`.
- **Drawing UI properties:** `drawing.selection` (live editable selection list), `drawing.linked`, `drawing.computedAnchors()`, `drawing.backgroundDrawing`.
- **Glyph editor metadata:** `glyph.glyphData`, `glyph.hasQaIssues`, `glyph.qa`.

---

*Generated by `scripts/generate-api-docs.py`*
