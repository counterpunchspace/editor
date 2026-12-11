"""Contract tests ensuring 100% identical `str()` / `repr()` (`print()`) output
across both browser Pyodide (`fonteditor.py` / `babelfont-model.ts`) and
standalone native CPython (`counterpunch-py`).
"""

from __future__ import annotations

import json

from fixtures import make_contract_font_dict


def _assert_repr_and_str(obj: object, expected: str) -> None:
    got_repr = repr(obj)
    got_str = str(obj)
    assert got_repr == expected, f"repr mismatch: expected {expected!r}, got {got_repr!r}"
    assert got_str == expected, f"str mismatch: expected {expected!r}, got {got_str!r}"


def test_repr_font_axis_station_instance(font) -> None:
    # Contract fixture has 2 stations, 1 axis (wght 400-400-700), 2 instances
    glyph_count = len(font.glyphs)
    _assert_repr_and_str(
        font,
        f'<Font "ContractSans" {glyph_count} glyphs 1 axes, 2 stations>',
    )

    axis = font.findAxisByTag("wght")
    _assert_repr_and_str(axis, '<Axis "Weight" tag="wght" 400-400-700>')

    station_reg = font.findStation("m-reg")
    _assert_repr_and_str(station_reg, '<Station "Regular" id="m-reg" wght=400>')

    inst_bold = [i for i in font.instances if i.id == "inst-bold"][0]
    _assert_repr_and_str(inst_bold, '<Instance "Bold" wght=700>')


def test_repr_glyph_drawing_shape_path_node_anchor(font) -> None:
    g_a = font.findGlyph("a")
    _assert_repr_and_str(g_a, '<Glyph "a" [U+0061] 2 drawings>')

    g_notdef = font.findGlyph(".notdef")
    if g_notdef is not None:
        _assert_repr_and_str(g_notdef, f'<Glyph ".notdef" [none] {len(g_notdef.drawings)} drawings>')

    d_reg = g_a.findDrawingByStationId("m-reg")
    _assert_repr_and_str(d_reg, '<Drawing width=500 station="m-reg" shapes=1>')

    s0 = d_reg.shapes[0]
    p0 = s0.asPath()
    _assert_repr_and_str(p0, "<Path closed 4 nodes>")
    _assert_repr_and_str(s0, "<Shape:<Path closed 4 nodes>>")

    n0 = p0.nodes[0]
    _assert_repr_and_str(n0, "<Node (50, 0) Line>")

    top_anc = [a for a in d_reg.anchors if a.name == "top"][0]
    _assert_repr_and_str(top_anc, '<Anchor "top" (250, 520)>')


def test_repr_component_and_free_drawing(font) -> None:
    g_adieresis = font.findGlyph("adieresis")
    d_reg = g_adieresis.findDrawingByStationId("m-reg")
    comp_shape = d_reg.shapes[0]
    comp = comp_shape.asComponent()
    # Base component `a` at origin (0, 0) omits default translate/rotate/scale/skew
    _assert_repr_and_str(comp, '<Component "a">')
    _assert_repr_and_str(comp_shape, '<Shape:<Component "a">>')

    # Second component `dieresiscomb` has a non-zero translation
    comp2 = d_reg.shapes[1].asComponent()
    r2 = repr(comp2)
    assert r2.startswith('<Component "dieresiscomb"'), f"Unexpected component repr: {r2!r}"
    assert str(comp2) == r2

    # Free drawing (no station) reports station="none"
    free_d = font.findGlyph("a").addDrawing(500, {"type": "FreeFloating"})
    _assert_repr_and_str(free_d, '<Drawing width=500 station="none" shapes=0>')


def test_repr_single_station_font_and_guide(backend) -> None:
    data = make_contract_font_dict()
    data["axes"] = []
    data["masters"] = [data["masters"][0]]
    data["masters"][0]["guides"] = [
        {"id": "g1", "name": "x-line", "pos": {"x": 0, "y": 500, "angle": 0}},
        {"id": "g2", "name": "italic", "pos": {"x": 100, "y": 0, "angle": 12}},
    ]
    data["instances"] = []
    for g in data["glyphs"]:
        g["layers"] = [g["layers"][0]]

    single = backend.make_font(data)
    # Single-station font omits "N axes, M stations" suffix
    _assert_repr_and_str(single, f'<Font "ContractSans" {len(single.glyphs)} glyphs>')

    guides = single.findStation("m-reg").guides
    _assert_repr_and_str(guides[0], '<Guide "x-line" (0, 500)>')
    _assert_repr_and_str(guides[1], '<Guide "italic" (100, 0) angle=12°>')
