"""End-to-end tests for Counterpunch Python API must-have GUI parity features."""

from __future__ import annotations

import json
from typing import Any
from unittest.mock import MagicMock

import pytest

from counterpunch import Font, ShapedGlyph
from counterpunch import _glyph_data


def _rect_font() -> Font:
    """Create a 2-station variable font with wght axis and a few glyphs."""
    font = Font.new("ParitySans", upm=1000)
    reg = font.stations[0]
    a = font.addGlyph("a", "Base", codepoints=[0x0061])
    d = a.findDrawingByStationId(reg.id)
    assert d is not None
    d.width = 500
    p = d.addPath(closed=True)
    p.appendNode(50, 0, "Line")
    p.appendNode(450, 0, "Line")
    p.appendNode(450, 500, "Line")
    p.appendNode(50, 500, "Line")

    h = font.addGlyph("H", "Base", codepoints=[0x0048])
    dh = h.findDrawingByStationId(reg.id)
    assert dh is not None
    dh.width = 600
    ph = dh.addPath(closed=True)
    ph.appendNode(60, 0, "Line")
    ph.appendNode(540, 0, "Line")
    ph.appendNode(540, 700, "Line")
    ph.appendNode(60, 700, "Line")

    font.addAxis(
        "wght",
        "Weight",
        min=400,
        default=400,
        max=700,
        existing_value=400,
    )
    font.addStation({"wght": 700}, name="Bold")
    return font


def test_font_new_and_metadata_crud():
    with Font.new("FreshSans", upm=2000) as font:
        assert font.upm == 2000
        assert font.names.family_name["dflt"] == "FreshSans"
        assert font.version == (1, 0)
        assert font.findGlyph(".notdef") is not None
        assert font.findGlyph("space") is not None
        assert font.counterpunchManagesKerningGroups is True

        # Writable Font Info fields
        font.upm = 1000
        assert font.upm == 1000
        font.version = (2, 5)
        assert font.version == (2, 5)
        font.note = "Release candidate"
        assert font.note == "Release candidate"
        font.note = None
        assert font.note is None
        font.date = "2026-06-15T12:00:00Z"
        assert font.date.startswith("2026-06-15")

        # Names set + delete localization
        font.names.designer["dflt"] = "Yanone"
        font.names.designer["de"] = "Yanone DE"
        assert font.names.designer["de"] == "Yanone DE"
        del font.names.designer["de"]
        assert "de" not in font.names.designer

        # Custom OT values set + delete
        font.custom_ot_values["os2_vendor_id"] = "CPCH"
        assert font.custom_ot_values["os2_vendor_id"] == "CPCH"
        del font.custom_ot_values["os2_vendor_id"]
        assert "os2_vendor_id" not in font.custom_ot_values

        # Blank font compiles cleanly
        ttf = font.compile(skip_features=True)
        assert len(ttf) > 100


def test_axes_stations_and_instances_crud():
    with _rect_font() as font:
        # Add second axis
        font.addAxis("wdth", "Width", min=75, default=100, max=125, existing_value=100)
        assert [ax.tag for ax in font.axes] == ["wght", "wdth"]

        # Update axis metadata including tag rename -> rewrites station locations
        wdth = font.findAxisByTag("wdth")
        assert wdth is not None
        wdth.name["dflt"] = "Stretch"
        wdth.min = 50
        wdth.max = 150
        wdth.hidden = True
        wdth.map = [(50, 0), (100, 100), (150, 200)]
        wdth.tag = "STRC"
        assert wdth.tag == "STRC"
        assert wdth.name["dflt"] == "Stretch"
        assert wdth.hidden is True
        assert wdth.map == [(50.0, 0.0), (100.0, 100.0), (150.0, 200.0)]
        assert "STRC" in font.stations[0].location
        assert "wdth" not in font.stations[0].location

        # Reorder axes & remove axis
        font.reorderAxes(["STRC", "wght"])
        assert [ax.tag for ax in font.axes] == ["STRC", "wght"]
        font.removeAxis("STRC")
        assert [ax.tag for ax in font.axes] == ["wght"]
        assert "STRC" not in font.stations[0].location

        # Station name, location, metrics delete, reorder
        s0, s1 = font.stations[0], font.stations[1]
        s0.name["dflt"] = "Book"
        s0.name["de"] = "Buch"
        assert s0.name["dflt"] == "Book"
        del s0.name["de"]
        assert "de" not in s0.name

        s1.location = {"wght": 750}
        assert s1.location["wght"] == 750.0

        s0.metrics["CapHeight"] = 710
        assert s0.metrics["CapHeight"] == 710
        del s0.metrics["CapHeight"]
        assert "CapHeight" not in s0.metrics

        font.reorderStations([s1.id, s0.id])
        assert [s.id for s in font.stations] == [s1.id, s0.id]

        # Instance CRUD
        inst_a = font.addInstance("Regular", {"wght": 400}, linked_style="Regular")
        inst_b = font.addInstance("Bold", {"wght": 700})
        assert len(font.instances) == 2
        inst_b.name["dflt"] = "Heavy"
        inst_b.location = {"wght": 750}
        inst_b.linked_style = "Bold"
        assert inst_b.name["dflt"] == "Heavy"
        assert inst_b.location["wght"] == 750.0
        assert inst_b.linked_style == "Bold"

        font.reorderInstances([inst_b.id, inst_a.id])
        assert [i.id for i in font.instances] == [inst_b.id, inst_a.id]
        inst_a.delete()
        assert [i.id for i in font.instances] == [inst_b.id]


def test_opentype_features_crud_and_class_rename():
    with _rect_font() as font:
        assert font.counterpunchManagesFeatures is False
        font.setCounterpunchManagesFeatures(True)
        assert font.counterpunchManagesFeatures is True

        font.features.setClass("caps", "A H", automatic=False)
        font.features.setPrefix("defs", "# @caps stays in comment\nlookup L { sub @caps by a; } L;")
        idx0 = font.features.addFeature("liga", "sub @caps a by H;")
        idx1 = font.features.addFeature("calt", "sub a' @caps by H;", automatic=True)
        assert idx0 == 0 and idx1 == 1

        # Rename class -> rewrites @caps in features and prefixes, preserves comments
        font.features.renameClass("caps", "uppercase")
        assert "uppercase" in font.features.classes
        assert "caps" not in font.features.classes
        assert "@uppercase" in font.features.features[0][1]["code"]
        assert "# @caps stays in comment" in font.features.prefixes["defs"]["code"]
        assert "sub @uppercase by a;" in font.features.prefixes["defs"]["code"]

        # Edit, reorder, remove features/prefixes/classes
        font.features.setFeature(0, tag="dlig", code="sub H a by H;", automatic=True)
        assert font.features.features[0][0] == "dlig"
        assert font.features.features[0][1]["automatic"] is True
        font.features.reorderFeatures([1, 0])
        assert [f[0] for f in font.features.features] == ["calt", "dlig"]
        font.features.removeFeature(0)
        assert [f[0] for f in font.features.features] == ["dlig"]

        font.features.renamePrefix("defs", "lookups")
        assert "lookups" in font.features.prefixes
        font.features.removePrefix("lookups")
        assert "lookups" not in font.features.prefixes

        font.features.removeClass("uppercase")
        assert "uppercase" not in font.features.classes


def test_kerning_resolution_group_deletion_and_auto_groups():
    with _rect_font() as font:
        reg = font.stations[0]
        font.first_kern_groups = {"H_grp": ["H"]}
        font.second_kern_groups = {"a_grp": ["a"]}
        reg.kerning["@H_grp:@a_grp"] = -35
        assert reg.resolveKerning("H", "a") == -35.0
        reg.kerning["H:a"] = -50
        assert reg.resolveKerning("H", "a") == -50.0

        # Delete kerning group sweeps referencing pairs across all stations
        removed = font.deleteKerningGroup("first", "H_grp")
        assert removed == 1
        assert "H_grp" not in font.first_kern_groups
        assert "@H_grp:@a_grp" not in reg.kerning

        # Plan and apply automatic kerning groups
        plan = font.planAutomaticKerningGroups(mode="fill-missing")
        assert isinstance(plan, dict)
        applied = font.applyAutomaticKerningGroups(mode="fill-missing")
        assert isinstance(applied, dict)


def test_glyph_metadata_metrics_keys_guides_and_component_anchor():
    with _rect_font() as font:
        reg = font.stations[0]
        a = font.findGlyph("a")
        h = font.findGlyph("H")
        assert a is not None and h is not None

        a.category = "Mark"
        a.exported = False
        a.production_name = "uni0061"
        assert a.category == "Mark"
        assert a.exported is False
        assert a.production_name == "uni0061"
        a.category = "Base"
        a.exported = True

        # Metrics keys on glyph & drawing
        a.leftMetricsKey = "=H"
        assert a.leftMetricsKey == "=H"
        da = a.findDrawingByStationId(reg.id)
        assert da is not None
        assert da.resolveMetricsKey("left") == pytest.approx(60.0)
        da.rightMetricsKey = "==H+10"
        assert da.rightMetricsKey == "==H+10"
        assert da.resolveMetricsKey("right") == pytest.approx(70.0)

        # Guides writable on Station and Drawing
        sg = reg.addGuide({"x": 0, "y": 500, "angle": 0}, name="xh")
        sg.name = "x-height"
        sg.pos = {"x": 10, "y": 510, "angle": 5}
        sg.color = {"r": 255, "g": 0, "b": 0, "a": 255}
        assert sg.name == "x-height"
        assert sg.pos["y"] == pytest.approx(510.0)
        assert sg.color["r"] == 255

        dg = da.addGuide({"x": 100, "y": 0, "angle": 90}, name="stem")
        dg.name = "left-stem"
        dg.pos = {"x": 110, "y": 0, "angle": 90}
        assert dg.name == "left-stem"
        assert dg.pos["x"] == pytest.approx(110.0)

        # Component target anchor override
        comp_glyph = font.addGlyph("a.comp", "Base")
        dc = comp_glyph.findDrawingByStationId(reg.id)
        assert dc is not None
        c = dc.addComponent("a", automatic=True)
        c.anchor = "top_alt"
        assert c.anchor == "top_alt"
        c.anchor = None
        assert c.anchor is None


def test_path_node_geometry_booleans_measurements_and_interpolation():
    with _rect_font() as font:
        reg, bold = font.stations[0], font.stations[1]
        a = font.findGlyph("a")
        assert a is not None
        da = a.findDrawingByStationId(reg.id)
        db = a.findDrawingByStationId(bold.id)
        assert da is not None and db is not None

        # Node smooth & nodetype, Path closed
        p = da.paths[0]
        p.nodes[0].smooth = True
        assert p.nodes[0].smooth is True
        p.closed = False
        assert p.closed is False
        assert p.nodes[0].nodetype == "Move"
        p.closed = True
        assert p.closed is True

        # Reverse & setStartNode
        orig_pts = [(n.x, n.y) for n in p.nodes]
        p.setStartNode(2)
        assert (p.nodes[0].x, p.nodes[0].y) == orig_pts[2]
        p.reverse()
        assert (p.nodes[0].x, p.nodes[0].y) == orig_pts[2]
        assert (p.nodes[1].x, p.nodes[1].y) == orig_pts[1]
        p.reverse()
        p.setStartNode(2)
        assert [(n.x, n.y) for n in p.nodes] == orig_pts

        # Sidebearings at height & line intersections
        sbs = da.getSidebearingsAtHeight(250.0)
        assert sbs is not None
        assert sbs[0] == pytest.approx(50.0)
        assert sbs[1] == pytest.approx(50.0)
        hits = da.getIntersectionsOnLine(0.0, 250.0, 500.0, 250.0)
        assert len(hits) == 2

        # Transform path & drawing
        p.translate(10, 0)
        assert p.nodes[0].x == pytest.approx(60.0)
        da.translate(-10, 0)
        assert p.nodes[0].x == pytest.approx(50.0)

        # Destructive boolean union (removeOverlaps)
        p2 = da.addPath(closed=True)
        p2.appendNode(200, 0, "Line")
        p2.appendNode(480, 0, "Line")
        p2.appendNode(480, 500, "Line")
        p2.appendNode(200, 500, "Line")
        assert len(da.paths) == 2
        count = da.removeOverlaps()
        assert count == 1
        assert da.getBoundingBox()["maxX"] == pytest.approx(480.0)

        # Interpolation & per-drawing reinterpolation
        # Make bold wider so midpoint is distinct
        db.width = 600
        db.paths[0].nodes[1].x = 550
        db.paths[0].nodes[2].x = 550
        # Restore reg path to 4-node rectangle for compatible interpolation
        da.removeShape(0)
        p_clean = da.addPath(closed=True)
        p_clean.appendNode(50, 0, "Line")
        p_clean.appendNode(450, 0, "Line")
        p_clean.appendNode(450, 500, "Line")
        p_clean.appendNode(50, 500, "Line")

        mid = a.interpolate({"wght": 550})
        assert mid["width"] == pytest.approx(550.0)

        free = a.addDrawing(100, {"type": "FreeFloating"})
        free.location = {"wght": 550}
        free.reinterpolate()
        assert free.width == pytest.approx(550.0)


def test_qa_compatibility_contour_direction_and_extended_shaping():
    with _rect_font() as font:
        reg = font.stations[0]
        a = font.findGlyph("a")
        assert a is not None
        assert a.isCompatible is True
        assert "a" not in font.incompatibleGlyphs()

        # Reverse outer contour on Regular -> wrong contour direction
        da = a.findDrawingByStationId(reg.id)
        assert da is not None
        da.paths[0].reverse()
        assert "a" in font.wrongContourDirectionGlyphs()
        assert a.hasQaIssues is True
        assert any(m["checkId"] == "wrong_contour_direction" for m in a.qa)
        assert "a" in font.qaIssues()

        # Fix direction back -> clean
        da.paths[0].reverse()
        assert "a" not in font.wrongContourDirectionGlyphs()

        # Extended shaping with direction, script, language
        shaped = font.shape(
            "Ha",
            location={"wght": 400},
            direction="ltr",
            script="Latn",
            language="en",
            skip_features=True,
        )
        assert len(shaped) == 2
        assert [g.glyph_name for g in shaped] == ["H", "a"]


def test_bundled_lazy_glyph_data_and_convert_defaults():
    # Reset module cache to verify lazy loading
    _glyph_data._BY_CODEPOINT = None
    _glyph_data._BY_NAME = None
    _glyph_data._CODEPOINT_NAMES = None
    assert _glyph_data.is_loaded() is False

    with _rect_font() as font:
        # Still not loaded until glyph.glyphData is accessed!
        assert _glyph_data.is_loaded() is False

        a = font.findGlyph("a")
        assert a is not None
        gd = a.glyphData
        assert _glyph_data.is_loaded() is True
        assert gd is not None
        assert gd["codepoint"] == 0x0061
        assert gd["script"] == "Latin"
        assert gd["general_category"] == "Ll"
        assert gd["character"] == "a"

        # Suffixed alternate inherits from base glyph
        alt = font.addGlyph("a.ss01", "Base")
        assert alt.glyphData is not None
        assert alt.glyphData["codepoint"] == 0x0061

        # Name lookup without codepoint
        alef = font.addGlyph("alef-ar", "Base")
        assert alef.glyphData is not None
        assert alef.glyphData["codepoint"] == 0x0627
        assert alef.glyphData["script"] == "Arabic"

        # Convert to Counterpunch auto-populates codepoint_names from bundled glyph data
        uni_g = font.addGlyph("uni0628", "Base", codepoints=[0x0628])
        assert uni_g is not None
        res = font.convertToCounterpunch(
            rename_glyphs=True,
            automatic_components=False,
            automatic_kerning_groups=False,
            automatic_features=False,
        )
        assert font.findGlyph("beh-ar") is not None


def test_compile_and_shape_route_through_backend_for_pyodide_parity():
    backend = MagicMock()
    backend.compile_font.return_value = b"FAKE_TTF"
    backend.shape_ttf.return_value = [
        {
            "glyph_id": 1,
            "glyph_name": "a",
            "cluster": 0,
            "x_advance": 500,
            "y_advance": 0,
            "x_offset": 0,
            "y_offset": 0,
        }
    ]
    font = Font(backend)
    assert font.compile(subset=["a"], skip_features=True) == b"FAKE_TTF"
    backend.compile_font.assert_called_once_with(
        subset=["a"],
        skip_features=True,
        produce_varc_table=False,
        feature_overlay=None,
    )
    shaped = font.shape("a", direction="ltr", script="Latn", language="en")
    assert len(shaped) == 1
    assert isinstance(shaped[0], ShapedGlyph)
    assert shaped[0].glyph_name == "a"
    backend.shape_ttf.assert_called_once()


def test_generated_api_docs_have_zero_any_and_include_data_schemas():
    import re
    from pathlib import Path

    repo_root = Path(__file__).resolve().parents[2]
    for rel in ("API.md", "documentation/python/06-python-api.md"):
        text = (repo_root / rel).read_text(encoding="utf-8")
        matches = re.findall(r"\bAny\b", text)
        assert matches == [], f"Found {len(matches)} `Any` occurrences in {rel}"
        assert "## Data Types & Schemas" in text
        assert "### GuidePosition" in text
        assert "### GlyphDataRecord" in text
        assert "### QaMessage" in text
        assert "## Features" in text
        assert "## FontNames" in text
        assert "## ComponentTransform" in text
        # Internal plumbing & duplicate aliases must stay out of public API docs
        for hidden in (
            "commit_cloud_push",
            "export_cloud_updates",
            "apply_cloud_updates",
            "cloud_shard_ids",
            "from_cloud_snapshot",
            "toCompileJSON",
            "getFeatureVariationDrawingEntries",
            "rebuildAutomaticCompositesForKerningGroupMembership",
            "analyzeOpenTypeCode",
            "from_json_string",
            "expand_strokes",
            "findStationById",
            "findInstanceById",
        ):
            assert hidden not in text, f"Hidden/internal symbol `{hidden}` leaked into {rel}"

        # Stripping standalone-only markers (as in-browser python_api_docs does)
        # removes compile/shape/copy/I/O while keeping core editing APIs intact
        browser_view = re.sub(
            r"<!--\s*standalone-only-start\s*-->[\s\S]*?<!--\s*standalone-only-end\s*-->\n?",
            "",
            text,
        )
        for standalone_only in (
            "#### `compile(",
            "#### `shape(",
            "#### `copy(",
            "#### `save(",
            "#### `@classmethod open_cloud(",
            "## ShapedGlyph",
        ):
            assert standalone_only not in browser_view, f"Standalone-only `{standalone_only}` leaked into browser view"
        assert "## Font" in browser_view
        assert "## Glyph" in browser_view
        assert "#### `addFeature(" in browser_view

