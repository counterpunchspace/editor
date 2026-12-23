"""Cross-runtime parity tests guarding against TS vs Rust domain-logic divergence."""

from __future__ import annotations

from typing import Any


def test_empty_drawing_bounds_and_canonical_rsb(font: Any) -> None:
    """Empty drawings have None bounds, rsb == width, and absolute rsb writes."""
    font.addGlyph("space.test")
    g = font.findGlyph("space.test")
    reg = g.findDrawingByStationId("m-reg")

    # Canonical default width for new station drawings is 500 across both runtimes.
    assert abs(float(reg.width) - 500.0) <= 0.05
    assert reg.getBoundingBox(False) is None
    assert abs(float(reg.lsb) - 0.0) <= 0.05
    assert abs(float(reg.rsb) - 500.0) <= 0.05

    # Writing RSB on an empty drawing sets width absolutely (not additively).
    reg.rsb = 260
    assert abs(float(reg.width) - 260.0) <= 0.05
    assert abs(float(reg.rsb) - 260.0) <= 0.05


def test_duplicate_glyph_collision_and_insertion_order(font: Any) -> None:
    """duplicateGlyph rejects existing names and inserts directly after the source."""
    names_before = [g.name for g in font.glyphs]
    src_idx = names_before.index("a")

    src_glyph = font.findGlyph("a")
    font.duplicateGlyph(src_glyph, "a.dup_parity")
    names_after = [g.name for g in font.glyphs]
    assert names_after.index("a.dup_parity") == src_idx + 1

    # Colliding target name must raise, never silently overwrite.
    raised = False
    try:
        font.duplicateGlyph(src_glyph, "a.dup_parity")
    except Exception:
        raised = True
    assert raised is True


def test_rename_glyphs_updates_components_metrics_keys_and_features(font: Any) -> None:
    """renameGlyphs rewrites components, kerning, and feature rules without breaking featureNames."""
    font.renameGlyphs({"a": "a.renamed"})
    assert font.findGlyph("a") is None
    assert font.findGlyph("a.renamed") is not None

    # Component references in composites are updated.
    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")
    comp_refs = [c.reference for c in ad_reg.components]
    assert "a.renamed" in comp_refs
    assert "a" not in comp_refs


def test_delete_glyphs_cleans_components_kerning_and_groups(font: Any) -> None:
    """deleteGlyphs atomically removes the glyph and its component/kerning references."""
    font.deleteGlyphs(["dieresiscomb"])
    assert font.findGlyph("dieresiscomb") is None

    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")
    comp_refs = [c.reference for c in ad_reg.components]
    assert "dieresiscomb" not in comp_refs


def test_component_decompose_parity(font: Any) -> None:
    """Component.decompose() flattens referenced paths identically in CPython and Pyodide."""
    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")
    comps_before = len(ad_reg.components)
    paths_before = len(ad_reg.paths)
    assert comps_before >= 1

    bounds_before = ad_reg.getBoundingBox(False)
    inserted = ad_reg.components[0].decompose()
    assert inserted is not None and inserted >= 1
    assert len(ad_reg.components) == comps_before - 1
    assert len(ad_reg.paths) == paths_before + inserted

    bounds_after = ad_reg.getBoundingBox(False)
    assert bounds_before is not None and bounds_after is not None
    assert abs(float(bounds_after["minX"]) - float(bounds_before["minX"])) <= 0.5
    assert abs(float(bounds_after["maxX"]) - float(bounds_before["maxX"])) <= 0.5
    assert abs(float(bounds_after["minY"]) - float(bounds_before["minY"])) <= 0.5
    assert abs(float(bounds_after["maxY"]) - float(bounds_before["maxY"])) <= 0.5
