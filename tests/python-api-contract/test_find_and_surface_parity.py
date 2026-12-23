"""Contract tests verifying unified `counterpunch.model` class identity,
surface parity, `find*` lookups across all named collections, `parent()`
navigation, and keyword argument support on both CPython and Pyodide.
"""

from __future__ import annotations

from typing import Any


def test_unified_model_classes_and_surface_parity(font: Any) -> None:
    """Both CPython and Pyodide must serve the exact same `counterpunch.model` classes."""
    assert type(font).__module__ == "counterpunch.model"
    assert type(font).__name__ == "Font"

    glyph = font.findGlyph("a")
    drawing = glyph.findDrawingByStationId("m-reg")
    anchor = drawing.findAnchor("top")
    shape = drawing.shapes[0]
    path = shape.asPath()
    node = path.nodes[0]
    station = font.findStation("m-reg")
    guide = station.findGuide("x-height")
    axis = font.findAxisByTag("wght")
    instance = font.instances[0]

    for obj, expected_name in [
        (glyph, "Glyph"),
        (drawing, "Drawing"),
        (anchor, "Anchor"),
        (shape, "Shape"),
        (path, "Path"),
        (node, "Node"),
        (station, "Station"),
        (guide, "Guide"),
        (axis, "Axis"),
        (instance, "Instance"),
    ]:
        assert type(obj).__module__ == "counterpunch.model"
        assert type(obj).__name__ == expected_name

    # Public find* surface check
    for method in (
        "findGlyph",
        "findGlyphByCodepoint",
        "findAxisByTag",
        "findAxisById",
        "findAxisByName",
        "findStation",
        "findStationById",
        "findStationByName",
        "findInstance",
        "findInstanceById",
        "findInstanceByName",
    ):
        assert callable(getattr(font, method)), f"Font missing {method}"

    for method in ("findDrawingById", "findDrawingByStationId", "findDrawingByName", "findFeatureVariation"):
        assert callable(getattr(glyph, method)), f"Glyph missing {method}"

    for method in ("findAnchor", "findGuide"):
        assert callable(getattr(drawing, method)), f"Drawing missing {method}"

    assert callable(getattr(station, "findGuide")), "Station missing findGuide"


def test_find_methods_across_all_named_collections(font: Any) -> None:
    """Every named object in the Font Object Model is directly addressable via `find*`."""
    # Font -> Axis
    ax_by_tag = font.findAxisByTag("wght")
    ax_by_name = font.findAxisByName("Weight")
    assert ax_by_tag is not None
    assert ax_by_name == ax_by_tag
    assert font.findAxisByName("Nonexistent") is None

    # Font -> Station (by ID, ById alias, default name, localized name)
    st_id = font.findStation("m-reg")
    assert st_id is not None
    assert font.findStationById("m-reg") == st_id
    assert font.findStationByName("Regular") == st_id
    assert font.findStationByName("Normal") == st_id  # German localized name in fixture
    assert font.findStationByName("Nonexistent") is None

    # Font -> Instance (by ID, ById alias, name)
    inst0 = font.instances[0]
    assert font.findInstance(inst0.id) == inst0
    assert font.findInstanceById(inst0.id) == inst0
    assert font.findInstanceByName("Regular") == inst0
    assert font.findInstanceByName("Nonexistent") is None

    # Glyph -> Drawing (by ID, station ID, computed name, explicit name)
    glyph = font.findGlyph("a")
    assert glyph is not None
    drawing = glyph.findDrawingByStationId("m-reg")
    assert drawing is not None
    assert glyph.findDrawingById(drawing.id) == drawing
    assert glyph.findDrawingByName("Regular") == drawing
    drawing.name = "CustomRegular"
    assert glyph.findDrawingByName("CustomRegular") == drawing
    drawing.name = None

    # Drawing -> Anchor
    top = drawing.findAnchor("top")
    assert top is not None
    assert top.name == "top"
    assert abs(top.x - 250.0) <= 0.01
    assert abs(top.y - 520.0) <= 0.01
    assert drawing.findAnchor("nonexistent_anchor") is None

    # Drawing -> Guide (add, find, remove)
    assert drawing.findGuide("cap-guide") is None
    g_added = drawing.addGuide({"x": 100, "y": 500, "angle": 0}, "cap-guide")
    assert g_added.name == "cap-guide"
    found_dg = drawing.findGuide("cap-guide")
    assert found_dg is not None and found_dg.name == "cap-guide"
    drawing.removeGuide(len(drawing.guides) - 1)
    assert drawing.findGuide("cap-guide") is None

    # Station -> Guide (existing + add, find, remove)
    xh = st_id.findGuide("x-height")
    assert xh is not None and xh.name == "x-height"
    st_id.addGuide({"x": 0, "y": 700, "angle": 0}, "cap-height")
    cap_g = st_id.findGuide("cap-height")
    assert cap_g is not None and cap_g.name == "cap-height"
    st_id.removeGuide(len(st_id.guides) - 1)
    assert st_id.findGuide("cap-height") is None

    # Glyph -> FeatureVariationGlyph -> Drawing
    fv = glyph.addFeatureVariation([{"min": 550, "max": 700}])
    assert glyph.findFeatureVariation(fv.id) == fv
    assert fv.findDrawingByStationId("m-reg") is not None
    glyph.removeFeatureVariation(fv)


def test_parent_navigation_and_keyword_arguments(font: Any) -> None:
    """`parent()` navigates cleanly up to `Font`, and keyword arguments work on both backends."""
    glyph = font.findGlyph("a")
    drawing = glyph.findDrawingByStationId("m-reg")
    anchor = drawing.findAnchor("top")
    path = drawing.paths[0]
    shape = path.parent()
    node = path.nodes[0]
    station = font.findStation("m-reg")
    guide = station.findGuide("x-height")
    axis = font.findAxisByTag("wght")
    instance = font.instances[0]

    assert node.parent() == path
    assert shape.parent() == drawing
    assert anchor.parent() == drawing
    assert drawing.parent() == glyph
    assert glyph.parent() == font
    assert guide.parent() == station
    assert station.parent() == font
    assert axis.parent() == font
    assert instance.parent() == font

    # Keyword arguments on unified Python methods
    new_path = drawing.addPath(closed=False)
    appended = new_path.appendNode(10, 20, nodetype="Line", smooth=False)
    assert abs(appended.x - 10.0) <= 0.01
    assert abs(appended.y - 20.0) <= 0.01
    drawing.removeShape(len(drawing.shapes) - 1)
