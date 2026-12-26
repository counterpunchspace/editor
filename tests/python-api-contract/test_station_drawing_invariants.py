"""Contract tests for station/drawing invariants, free/background drawings, and glyph ops."""

from __future__ import annotations

from typing import Any


def test_background_and_free_drawings(font: Any) -> None:
    glyph = font.findGlyph("a")
    reg_drawing = glyph.findDrawingByStationId("m-reg")
    assert reg_drawing is not None

    bg = glyph.addBackgroundDrawing(reg_drawing)
    assert bg is not None
    assert bg.is_background is True
    assert glyph.findDrawingById(bg.id) is not None

    # Free drawing (intermediate location not tied to a station)
    free = glyph.addDrawing(520, {"type": "FreeFloating"})
    free_id = free.id
    free.location = {"wght": 550}
    assert free.location.wght == 550
    assert glyph.findDrawingById(free_id) is not None

    glyph.removeDrawingById(free_id)
    assert glyph.findDrawingById(free_id) is None


def test_outline_compatibility(font: Any) -> None:
    glyph = font.findGlyph("a")
    compat = glyph.calculateOutlineCompatibility()
    assert compat["compatible"] is True

    # Break compatibility by adding an extra node to Regular only
    reg = glyph.findDrawingByStationId("m-reg")
    reg.paths[0].insertNode(1, 250, 0, "Line")
    compat_after = glyph.calculateOutlineCompatibility()
    assert compat_after["compatible"] is False


def test_add_duplicate_rename_and_delete_glyphs(font: Any) -> None:
    created = font.addGlyph("b", "Base")
    assert created.name == "b"
    assert font.findGlyph("b") is not None

    dup = font.duplicateGlyph(font.findGlyph("a"), "a.copy")
    assert dup.name == "a.copy"
    assert font.findGlyph("a.copy") is not None
    assert len(dup.drawings) == 2

    # Rename updates glyph lookup (renameMap is an iterable of [old, new] pairs)
    font.renameGlyphs([["a.copy", "a.renamed"]])
    assert font.findGlyph("a.copy") is None
    assert font.findGlyph("a.renamed") is not None

    # Preflight delete & actual delete
    preflight = font.preflightDeleteGlyphs(["a.renamed", "b"])
    assert preflight is not None
    font.deleteGlyphs(["a.renamed", "b"])
    assert font.findGlyph("a.renamed") is None
    assert font.findGlyph("b") is None


def test_component_dependency_queries(font: Any) -> None:
    direct = list(font.findDirectGlyphsUsingComponent("a"))
    assert "adieresis" in direct
    assert "adieresis.manual" in direct
    assert "adieresis.offset" in direct

    transitive = set(font.collectComponentDependentGlyphs(["a"]))
    assert "adieresis" in transitive
    assert "adieresis.dotbelow" in transitive
    assert "adieresis.offset" in transitive


def test_add_reinterpolate_and_remove_station(font: Any) -> None:
    glyph_a = font.findGlyph("a")
    w_reg = glyph_a.findDrawingByStationId("m-reg").width
    w_bold = glyph_a.findDrawingByStationId("m-bold").width
    expected_mid = round((w_reg + w_bold) / 2.0)

    med = font.addStation({"wght": 550}, name="Medium", station_id="m-med")
    assert med.id == "m-med"
    assert med.name.dflt == "Medium"
    assert font.findStation("m-med") is not None
    assert font.findStationByName("Medium") is not None

    med_drawing = glyph_a.findDrawingByStationId("m-med")
    assert med_drawing is not None
    assert med_drawing.width == expected_mid

    # Perturb width, then reinterpolate the station's drawings in pure Rust
    med_drawing.width = 999
    assert glyph_a.findDrawingByStationId("m-med").width == 999
    reinterp = med.reinterpolateDrawings()
    assert reinterp["stationId"] == "m-med"
    assert reinterp["reinterpolatedDrawingCount"] >= 1
    assert glyph_a.findDrawingByStationId("m-med").width == expected_mid

    # Remove the station and verify cleanup
    removed = med.delete()
    assert removed["removedStationIds"] == ["m-med"]
    assert font.findStation("m-med") is None
    assert glyph_a.findDrawingByStationId("m-med") is None


def test_add_axis_and_station_copies(font: Any) -> None:
    wdth = font.addAxis(
        "wdth",
        "Width",
        min=100,
        default=100,
        max=125,
        existing_value=100,
        copies=[
            {
                "sourceStationId": "m-reg",
                "newStationId": "m-reg-wide",
                "newStationName": "Regular Expanded",
                "value": 125,
            }
        ],
        copy_kerning=True,
        copy_free_drawings=True,
    )
    assert wdth.tag == "wdth"
    assert font.findAxisByTag("wdth") is not None
    reg = font.findStation("m-reg")
    assert reg is not None
    assert reg.location.wdth == 100
    wide = font.findStation("m-reg-wide")
    assert wide is not None
    assert wide.name.dflt == "Regular Expanded"
    assert wide.location.wdth == 125

    glyph_a = font.findGlyph("a")
    wide_drawing = glyph_a.findDrawingByStationId("m-reg-wide")
    assert wide_drawing is not None
    assert wide_drawing.width == glyph_a.findDrawingByStationId("m-reg").width
