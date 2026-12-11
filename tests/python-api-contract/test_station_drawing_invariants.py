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
