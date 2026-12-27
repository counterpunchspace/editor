"""Structured TypedDict schemas and type aliases for Counterpunch’s Python API.

Zero native (`_core`) or browser (`js` / `pyodide`) imports so this module ships
in both standalone `counterpunch-py` and the Pyodide wheel. `generate-api-docs.py`
introspects every `TypedDict` and type alias here to emit the Data Types section
of `API.md` and `documentation/python/06-python-api.md`.
"""

from __future__ import annotations

from typing import Callable, Literal, TypedDict, Union

JsonPrimitive = Union[None, bool, int, float, str]
JsonValue = Union[JsonPrimitive, list["JsonValue"], dict[str, "JsonValue"]]

NodeType = Literal[
    "Move",
    "Line",
    "OffCurve",
    "Curve",
    "QCurve",
    "Quartic",
    "Hobby",
    "Spiro",
    "RaphNewSpiral",
]

GlyphCategory = Literal["Base", "Mark", "Ligature", "Unknown"]

StrokeCapStyle = Literal["butt", "round", "roundInscribed", "square"]
StrokeJoinStyle = Literal["round", "miter", "bevel"]
BooleanOperation = Literal["union", "difference", "intersection", "xor"]
KerningPairSide = Literal["first", "second"]
MetricsSide = Literal["left", "right"]
KerningGroupAutoMode = Literal["fill-missing", "replace-all"]
ShapingDirection = Literal["ltr", "rtl", "ttb", "btt"]

ProgressCallback = Union[bool, Callable[[str, int, int], None]]
CompileFilterSpec = Union[str, Callable[["Font"], None]]  # type: ignore[name-defined]


class GuidePosition(TypedDict, total=False):
    """2D position and angle of a `Guide` in font units and degrees.

    Example:
        ```python
        {"x": 0.0, "y": 500.0, "angle": 0.0}
        ```
    """

    x: float
    y: float
    angle: float


class GuideColor(TypedDict):
    """RGBA color of a `Guide` with integer channel values in `0..255`.

    Example:
        ```python
        {"r": 255, "g": 64, "b": 64, "a": 255}
        ```
    """

    r: int
    g: int
    b: int
    a: int


class BoundingBox(TypedDict):
    """Axis-aligned bounding box of a `Drawing` in font units.

    Example:
        ```python
        {"minX": 50.0, "minY": 0.0, "maxX": 450.0, "maxY": 700.0}
        ```
    """

    minX: float
    minY: float
    maxX: float
    maxY: float


class StationRef(TypedDict, total=False):
    """Babelfont station binding for a `Drawing` (`drawing.station` / `glyph.addDrawing`).

    Example:
        ```python
        {"type": "DefaultForMaster", "master": "station-id-regular"}
        # or for a free drawing:
        {"type": "FreeFloating"}
        ```
    """

    type: Literal["DefaultForMaster", "AssociatedWithMaster", "FreeFloating"]
    master: str


class AxisRule(TypedDict, total=False):
    """Per-axis range condition for a `FeatureVariationGlyph` (`min` / `max` in designspace).

    Example:
        ```python
        [{"min": 600.0, "max": 900.0}]
        ```
    """

    min: float
    max: float


class AxisStationCopy(TypedDict, total=False):
    """Specification for copying an existing station when adding an axis via `font.addAxis`.

    Example:
        ```python
        {"sourceStationId": regular.id, "axisValue": 700.0, "name": "Bold"}
        ```
    """

    sourceStationId: str
    axisValue: float
    name: str


class PathStrokeOptions(TypedDict, total=False):
    """Glyphs 3 live stroke settings passed to `path.stroke.set(...)` or assigned to `path.stroke`.

    Example:
        ```python
        {"width": 40.0, "height": 20.0, "position": 0.5, "capStart": "round", "capEnd": "round", "join": "round"}
        ```
    """

    width: float | None
    height: float | None
    position: float
    capStart: StrokeCapStyle
    capEnd: StrokeCapStyle
    join: StrokeJoinStyle


class PenPointOptions(TypedDict, total=False):
    """Glyphs 4 pen point settings passed to `node.addPenPoint(...)` or `pen_point.set(...)`.

    Example:
        ```python
        {"t": 1.0, "width": 80.0, "height": 30.0, "angle": 35.0, "position": 0.5}
        ```
    """

    t: float
    width: float | None
    height: float | None
    angle: float
    position: float | None
    progIn: float
    progOut: float


class GlyphDataRecord(TypedDict, total=False):
    """Unicode and naming metadata record returned by `glyph.glyphData`.

    Example:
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
    """

    codepoint: int
    character: str
    glyph_name: str
    name: str
    general_category: str
    category: str
    script: str
    script_extensions: list[str]
    block: str
    age: str
    bidi_class: str
    combining_class: str
    decomposition: str
    joining_type: str
    joining_group: str
    uppercase: str
    lowercase: str
    titlecase: str


class QaMessage(TypedDict):
    """Quality-assurance issue returned by `glyph.qa` and `font.qaIssues()`.

    Example:
        ```python
        {
            "sourceId": "auto-qa",
            "severity": "warning",
            "checkId": "wrong_contour_direction",
            "messageId": "a:wrong_contour_direction",
            "message": "Contour winding direction is reversed",
        }
        ```
    """

    sourceId: str
    severity: Literal["warning", "error"]
    checkId: str
    messageId: str
    message: str


class OutlineCompatibilityReport(TypedDict, total=False):
    """Result of `glyph.calculateOutlineCompatibility()`.

    Example:
        ```python
        {"compatible": True, "issues": []}
        ```
    """

    compatible: bool
    issues: list[dict[str, JsonValue]]


class FeatureVariationDrawingEntry(TypedDict):
    """Entry returned by `glyph.getFeatureVariationDrawingEntries()`.

    Example:
        ```python
        {"familyId": '[{"min":600}]', "drawing": drawing}
        ```
    """

    familyId: str
    drawing: "Drawing"  # type: ignore[name-defined]


class KerningSkillHint(TypedDict, total=False):
    """Per-glyph kerning group hint passed to `planAutomaticKerningGroups`, `applyAutomaticKerningGroups`, or `convertToCounterpunch`.

    Example:
        ```python
        {"first": "A", "second": "A"}
        ```
    """

    first: str
    second: str


class OpenTypeCodeAnalysis(TypedDict):
    """Result returned by `font.analyzeOpenTypeCode(code)`.

    Example:
        ```python
        {"hasGSUB": True, "hasGPOS": False}
        ```
    """

    hasGSUB: bool
    hasGPOS: bool


class FeatureCodeBlock(TypedDict, total=False):
    """OpenType feature, class, or prefix code entry stored in `font.features`.

    Example:
        ```python
        {"code": "sub f i by f_i;", "automatic": False}
        ```
    """

    code: str
    automatic: bool


class GeneratedFeatureSpec(TypedDict, total=False):
    """Generated feature block input for `font.convertToCounterpunch(generated_features=...)`.

    Example:
        ```python
        {"tag": "ccmp", "code": "sub a dieresiscomb by adieresis;", "automatic": True}
        ```
    """

    tag: str
    code: str
    automatic: bool


class DrawingJSON(TypedDict, total=False):
    """Resting or compile-facing Babelfont drawing dictionary (`drawing.toJSON()`, `glyph.interpolate(...)`).

    Example:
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
    """

    id: str
    name: str | None
    width: float
    master: StationRef
    location: dict[str, float]
    shapes: list[dict[str, JsonValue]]
    anchors: list[dict[str, JsonValue]]
    guides: list[dict[str, JsonValue]]
    is_background: bool
    background_layer_id: str | None
    format_specific: dict[str, JsonValue]


class DirtyReport(TypedDict):
    """Summary of modified glyphs and metadata returned by `font.dirty_report()` and `font.apply_delta()`.

    Example:
        ```python
        {
            "modified_glyphs": ["a", "adieresis"],
            "deleted_glyphs": [],
            "stations_dirty": False,
            "features_dirty": False,
            "kerning_groups_dirty": False,
        }
        ```
    """

    modified_glyphs: list[str]
    deleted_glyphs: list[str]
    stations_dirty: bool
    features_dirty: bool
    kerning_groups_dirty: bool


class PushResult(TypedDict):
    """Result returned by `font.push()`.

    Example:
        ```python
        {"pushed_shards": ["font-core", "glyph:a"]}
        ```
    """

    pushed_shards: list[str]


class SparseSavePlan(TypedDict, total=False):
    """Sparse package save summary returned by `font.save()` on `.ufo` / `.glyphspackage` sources.

    Example:
        ```python
        {"write_glyphs": ["a", "adieresis"], "delete_glyphs": [], "write_metadata_files": ["order.plist"]}
        ```
    """

    write_glyphs: list[str]
    delete_glyphs: list[str]
    write_metadata_files: list[str]


class RemoveStationsResult(TypedDict, total=False):
    """Summary returned by `font.removeStations()` / `station.delete()`.

    Example:
        ```python
        {"removedStationIds": ["m-bold"], "restoredFreeDrawings": 0}
        ```
    """

    removedStationIds: list[str]
    restoredFreeDrawings: int


class ReinterpolateStationResult(TypedDict, total=False):
    """Summary returned by `station.reinterpolateDrawings()`.

    Example:
        ```python
        {"stationId": "m-med", "reinterpolatedGlyphs": ["a", "H"]}
        ```
    """

    stationId: str
    reinterpolatedGlyphs: list[str]


class DeleteGlyphsPreflight(TypedDict, total=False):
    """Reference-cleanup counts returned by `font.preflightDeleteGlyphs()`.

    Example:
        ```python
        {"componentReferences": 2, "kerningPairs": 4, "metricsKeyReferences": 1, "featureReferences": 0}
        ```
    """

    componentReferences: int
    kerningPairs: int
    metricsKeyReferences: int
    featureReferences: int


class ManualConversionPreflight(TypedDict, total=False):
    """Eligibility summary returned by `font.preflightManualComponentConversion()` and `convertMatchingManualComponentsToAutomatic()`.

    Example:
        ```python
        {"convertedGlyphNames": ["adieresis"], "compositeGlyphCount": 1}
        ```
    """

    convertedGlyphNames: list[str]
    compositeGlyphCount: int


class ConvertToCounterpunchResult(TypedDict, total=False):
    """Summary returned by `font.convertToCounterpunch()`.

    Example:
        ```python
        {"renamedGlyphs": 12, "convertedComposites": 5, "assignedKerningGroups": 40, "updatedFeatures": 3}
        ```
    """

    renamedGlyphs: int
    convertedComposites: int
    assignedKerningGroups: int
    updatedFeatures: int


class KerningGroupRenameResult(TypedDict, total=False):
    """Summary returned by `font.renameKerningGroup()`.

    Example:
        ```python
        {"oldName": "A", "newName": "A_alt", "updatedPairs": 14}
        ```
    """

    oldName: str
    newName: str
    updatedPairs: int


class KerningGroupMergeResult(TypedDict, total=False):
    """Summary returned by `font.mergeKerningGroups()`.

    Example:
        ```python
        {"sourceName": "A_alt", "targetName": "A", "migratedPairs": 6, "droppedConflicts": 1}
        ```
    """

    sourceName: str
    targetName: str
    migratedPairs: int
    droppedConflicts: int


class KerningGroupPlan(TypedDict, total=False):
    """Summary returned by `font.planAutomaticKerningGroups()` and `font.applyAutomaticKerningGroups()`.

    Example:
        ```python
        {"assignedFirst": 24, "assignedSecond": 24, "unchanged": 10}
        ```
    """

    assignedFirst: int
    assignedSecond: int
    unchanged: int


class KerningPairCleanupPlan(TypedDict, total=False):
    """Summary returned by `font.planKerningPairCleanup()` and `font.cleanUpKerningPairs()`.

    Example:
        ```python
        {"promotedPairs": 8, "removedExceptions": 3}
        ```
    """

    promotedPairs: int
    removedExceptions: int
