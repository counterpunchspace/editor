"""Contract tests for all 13 documented Python Font Object Model classes (API.md)."""

from __future__ import annotations

from typing import Any


def _approx(actual: float, expected: float, eps: float = 0.01) -> None:
    assert abs(float(actual) - float(expected)) <= eps, (
        f"Expected {expected} (±{eps}), got {actual}"
    )


def test_font_and_metadata_live_mappings(font: Any) -> None:
    assert font.upm == 1000
    assert font.names.family_name.dflt == "ContractSans"
    assert font.names.family_name.de == "VertragSans"

    font.names.family_name.dflt = "UpdatedSans"
    assert font.names.family_name.dflt == "UpdatedSans"
    assert font.names.family_name.as_dict()["dflt"] == "UpdatedSans"

    assert len(font.axes) == 1
    assert len(font.stations) == 2
    assert len(font.instances) == 2
    assert len(font.glyphs) >= 12


def test_axis_station_and_instance_classes(font: Any) -> None:
    axis = font.findAxisByTag("wght")
    assert axis is not None
    assert axis.id == "axis-wght"
    assert axis.tag == "wght"
    assert axis.name.dflt == "Weight"
    assert axis.min == 400
    assert axis.default == 400
    assert axis.max == 700

    reg = font.findStation("m-reg")
    bold = font.findStation("m-bold")
    assert reg is not None and bold is not None
    assert reg.name.dflt == "Regular"
    assert reg.name.de == "Normal"
    assert reg.location.wght == 400
    assert bold.location.wght == 700
    assert reg.metrics.Ascender == 800
    assert reg.metrics.XHeight == 500
    reg.metrics.XHeight = 515
    assert reg.metrics.XHeight == 515

    # Station guide
    assert len(reg.guides) == 1
    guide = reg.guides[0]
    assert guide.name == "x-height"

    # Instance
    inst = font.instances[0]
    assert inst.name.dflt == "Regular"
    assert inst.location.wght == 400


def test_glyph_drawing_shape_path_node_and_anchor(font: Any) -> None:
    glyph = font.findGlyph("a")
    assert glyph is not None
    assert glyph.name == "a"
    assert font.findGlyphByCodepoint(0x0061).name == "a"
    assert len(glyph.drawings) == 2

    drawing = glyph.findDrawingByStationId("m-reg")
    assert drawing is not None
    assert drawing.id == "a-reg"
    assert drawing.station.master == "m-reg"
    _approx(drawing.width, 500)
    _approx(drawing.lsb, 50)
    _approx(drawing.rsb, 50)

    # Shape -> Path -> Node
    assert len(drawing.shapes) == 1
    shape = drawing.shapes[0]
    assert shape.isPath() is True
    assert shape.isComponent() is False
    path = shape.asPath()
    assert path.closed is True
    assert len(path.nodes) == 4

    n0 = path.nodes[0]
    _approx(n0.x, 50)
    _approx(n0.y, 0)
    assert n0.nodetype == "Line"

    # Structural node insert & remove
    inserted = path.insertNode(1, 250, 0, "Line")
    assert len(path.nodes) == 5
    _approx(inserted.x, 250)
    path.removeNode(1)
    assert len(path.nodes) == 4

    # Anchors
    assert len(drawing.anchors) == 2
    top = [anc for anc in drawing.anchors if anc.name == "top"][0]
    _approx(top.x, 250)
    _approx(top.y, 520)

    added = drawing.addAnchor(250, 250, "center")
    assert added.name == "center"
    assert len(drawing.anchors) == 3
    drawing.removeAnchor(2)
    assert len(drawing.anchors) == 2


def test_component_and_shape_wrapper(font: Any) -> None:
    glyph = font.findGlyph("adieresis")
    drawing = glyph.findDrawingByStationId("m-reg")
    assert len(drawing.shapes) == 2
    assert len(drawing.components) == 2
    assert drawing.shapes[0].isComponent() is True
    assert drawing.shapes[0].isPath() is False

    c0 = drawing.components[0]
    c1 = drawing.components[1]
    assert c0.reference == "a"
    assert c1.reference == "dieresiscomb"
    assert c0.automaticAlignment is True
    assert c1.automaticAlignment is True
    _approx(c1.transform.translation[0], 70)
    _approx(c1.transform.translation[1], 0)


def test_feature_variation_glyph_class(font: Any) -> None:
    glyph = font.findGlyph("a")
    fv = glyph.addFeatureVariation([{"min": 550, "max": 700}])
    assert fv is not None
    entries = glyph.getFeatureVariationDrawingEntries()
    assert len(entries) >= 1

    fv = fv.setAxisRules([{"min": 600, "max": 700}])
    glyph.removeFeatureVariation(fv.id)
    assert len(glyph.getFeatureVariationDrawingEntries()) == 0


def test_collection_iteration_and_plugin_settings(font: Any) -> None:
    names = [g.name for g in font.glyphs]
    assert "a" in names
    assert "adieresis" in names
    assert "A_V" in names

    font.setPluginSetting("space.counterpunch.contract", "threshold", 42)
    assert font.getPluginSetting("space.counterpunch.contract", "threshold") == 42
