"""Deterministic Babelfont fixtures for the Counterpunch Python API contract suite.

Pure Python (no Pyodide, JS, or CPython-only imports) so the exact same fixtures
run in Pyodide (Phase 0 baseline) and native CPython `counterpunch-py` (Phase 2).
"""

from __future__ import annotations

from copy import deepcopy


ALIGNMENT_KEY = "com.schriftgestalt.Glyphs.alignment"
METRIC_LEFT_KEY = "metric_left"
METRIC_RIGHT_KEY = "metric_right"


def _rect_path(x0: float, y0: float, x1: float, y1: float, path_id: str) -> dict:
    return {
        "id": path_id,
        "closed": True,
        "nodes": [
            {"id": f"{path_id}-n0", "x": x0, "y": y0, "nodetype": "Line"},
            {"id": f"{path_id}-n1", "x": x1, "y": y0, "nodetype": "Line"},
            {"id": f"{path_id}-n2", "x": x1, "y": y1, "nodetype": "Line"},
            {"id": f"{path_id}-n3", "x": x0, "y": y1, "nodetype": "Line"},
        ],
        "format_specific": {},
    }


def _component(
    reference: str,
    comp_id: str,
    tx: float = 0.0,
    ty: float = 0.0,
    *,
    automatic: bool,
) -> dict:
    return {
        "id": comp_id,
        "reference": reference,
        "transform": {
            "translation": [tx, ty],
            "scale": [1.0, 1.0],
            "rotation": 0.0,
            "skew": [0.0, 0.0],
            "tcenter": [0.0, 0.0],
        },
        "format_specific": {
            ALIGNMENT_KEY: 1 if automatic else -1,
        },
    }


def _anchor(name: str, x: float, y: float, anchor_id: str) -> dict:
    return {
        "id": anchor_id,
        "name": name,
        "x": x,
        "y": y,
        "format_specific": {},
    }


def _layer(
    layer_id: str,
    master_id: str,
    width: float,
    shapes: list[dict],
    anchors: list[dict] | None = None,
    guides: list[dict] | None = None,
    format_specific: dict | None = None,
) -> dict:
    return {
        "id": layer_id,
        "width": width,
        "shapes": shapes,
        "anchors": anchors or [],
        "guides": guides or [],
        "master": {"type": "DefaultForMaster", "master": master_id},
        "is_background": False,
        "format_specific": format_specific or {},
    }


def make_contract_font_dict() -> dict:
    """Return a rich 2-station variable Babelfont dict with explicit automatic composites.

    Stations:
      - m-reg  (Regular, wght=400)
      - m-bold (Bold,    wght=700)

    Base & mark glyphs:
      - a             (Base,   Regular [50..450, 0..500] w=500, top=(250,520), bottom=(250,-20))
      - dieresiscomb  (Mark,   Regular [100..260, 560..660] w=0, _top=(180,520))
      - acutecomb     (Mark,   Regular [120..220, 560..700] w=0, _top=(170,520))
      - dotbelowcomb  (Mark,   Regular [140..220, -140..-60] w=0, _bottom=(180,-20))
      - A             (Base,   Regular [40..560, 0..700] w=600, group kern1_A)
      - V             (Base,   Regular [30..570, 0..700] w=600, group kern2_V)
      - n             (Base,   metric_left="=a", metric_right="=a+20")
      - m             (Base,   metric_left="=adieresis", metric_right="=adieresis")

    Composite glyphs:
      - adieresis          (AUTOMATIC: a + dieresiscomb)
      - adieresis.dotbelow (AUTOMATIC transitive: adieresis + dotbelowcomb)
      - A_V                (AUTOMATIC ligature: A + V, uses LTR kerning)
      - A.dup              (AUTOMATIC standalone single component: A)
      - adieresis.offset   (AUTOMATIC + relative metrics keys: metric_left="=+25", metric_right="=-15")
      - adieresis.manual   (MANUAL negative control: alignment=-1, must not cascade)
    """
    m_reg = "m-reg"
    m_bold = "m-bold"

    data = {
        "upm": 1000,
        "version": [1, 0],
        "date": "2026-01-01T00:00:00Z",
        "axes": [
            {
                "id": "axis-wght",
                "name": {"dflt": "Weight"},
                "tag": "wght",
                "min": 400,
                "default": 400,
                "max": 700,
                "hidden": False,
                "values": [],
                "format_specific": {},
            }
        ],
        "masters": [
            {
                "id": m_reg,
                "name": {"dflt": "Regular", "de": "Normal"},
                "location": {"wght": 400},
                "metrics": {
                    "Ascender": 800,
                    "CapHeight": 700,
                    "XHeight": 500,
                    "Descender": -200,
                },
                "guides": [
                    {
                        "id": "guide-reg-x",
                        "name": "x-height",
                        "pos": [0, 500, 0],
                        "format_specific": {},
                    }
                ],
                "kerning": {
                    "A:V": -40,
                    "@kern1_A:@kern2_V": -20,
                },
                "kerning_rtl": {
                    "reh-ar:alef-ar": -60,
                },
                "format_specific": {},
            },
            {
                "id": m_bold,
                "name": {"dflt": "Bold", "de": "Fett"},
                "location": {"wght": 700},
                "metrics": {
                    "Ascender": 820,
                    "CapHeight": 700,
                    "XHeight": 520,
                    "Descender": -200,
                },
                "guides": [],
                "kerning": {
                    "A:V": -60,
                    "@kern1_A:@kern2_V": -30,
                },
                "format_specific": {},
            },
        ],
        "instances": [
            {
                "id": "inst-reg",
                "name": {"dflt": "Regular"},
                "location": {"wght": 400},
                "custom_names": {},
                "format_specific": {},
            },
            {
                "id": "inst-bold",
                "name": {"dflt": "Bold"},
                "location": {"wght": 700},
                "custom_names": {},
                "format_specific": {},
            },
        ],
        "names": {
            "family_name": {"dflt": "ContractSans", "de": "VertragSans"},
            "designer": {"dflt": "Counterpunch"},
        },
        "first_kern_groups": {
            "kern1_A": ["A"],
        },
        "second_kern_groups": {
            "kern2_V": ["V"],
        },
        "features": {
            "classes": {"UPPER": {"code": "A V", "automatic": False}},
            "prefixes": {"languagesystems": {"code": "languagesystem DFLT dflt;", "automatic": False}},
            "features": [
                ["liga", {"code": "sub A V by A_V;", "automatic": False}],
            ],
            "include_paths": [],
        },
        "custom_ot_values": [],
        "variation_sequences": {},
        "format_specific": {},
        "glyphs": [
            # Base glyph: a
            {
                "name": "a",
                "production_name": None,
                "category": "Base",
                "codepoints": [0x0061],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "a-reg",
                        m_reg,
                        500,
                        [_rect_path(50, 0, 450, 500, "a-reg-p0")],
                        anchors=[
                            _anchor("top", 250, 520, "a-reg-anc-top"),
                            _anchor("bottom", 250, -20, "a-reg-anc-bot"),
                        ],
                    ),
                    _layer(
                        "a-bold",
                        m_bold,
                        560,
                        [_rect_path(40, 0, 520, 520, "a-bold-p0")],
                        anchors=[
                            _anchor("top", 280, 540, "a-bold-anc-top"),
                            _anchor("bottom", 280, -20, "a-bold-anc-bot"),
                        ],
                    ),
                ],
            },
            # Mark: dieresiscomb
            {
                "name": "dieresiscomb",
                "production_name": None,
                "category": "Mark",
                "codepoints": [0x0308],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "dieresis-reg",
                        m_reg,
                        0,
                        [_rect_path(100, 560, 260, 660, "dieresis-reg-p0")],
                        anchors=[_anchor("_top", 180, 520, "dieresis-reg-anc-top")],
                    ),
                    _layer(
                        "dieresis-bold",
                        m_bold,
                        0,
                        [_rect_path(90, 580, 270, 690, "dieresis-bold-p0")],
                        anchors=[_anchor("_top", 180, 540, "dieresis-bold-anc-top")],
                    ),
                ],
            },
            # Mark: acutecomb
            {
                "name": "acutecomb",
                "production_name": None,
                "category": "Mark",
                "codepoints": [0x0301],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "acute-reg",
                        m_reg,
                        0,
                        [_rect_path(120, 560, 220, 700, "acute-reg-p0")],
                        anchors=[_anchor("_top", 170, 520, "acute-reg-anc-top")],
                    ),
                    _layer(
                        "acute-bold",
                        m_bold,
                        0,
                        [_rect_path(110, 580, 230, 720, "acute-bold-p0")],
                        anchors=[_anchor("_top", 170, 540, "acute-bold-anc-top")],
                    ),
                ],
            },
            # Mark: dotbelowcomb
            {
                "name": "dotbelowcomb",
                "production_name": None,
                "category": "Mark",
                "codepoints": [0x0323],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "dotbelow-reg",
                        m_reg,
                        0,
                        [_rect_path(140, -140, 220, -60, "dotbelow-reg-p0")],
                        anchors=[_anchor("_bottom", 180, -20, "dotbelow-reg-anc-bot")],
                    ),
                    _layer(
                        "dotbelow-bold",
                        m_bold,
                        0,
                        [_rect_path(130, -150, 230, -50, "dotbelow-bold-p0")],
                        anchors=[_anchor("_bottom", 180, -20, "dotbelow-bold-anc-bot")],
                    ),
                ],
            },
            # Base: A
            {
                "name": "A",
                "production_name": None,
                "category": "Base",
                "codepoints": [0x0041],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "A-reg",
                        m_reg,
                        600,
                        [_rect_path(40, 0, 560, 700, "A-reg-p0")],
                        anchors=[_anchor("top", 300, 720, "A-reg-anc-top")],
                    ),
                    _layer(
                        "A-bold",
                        m_bold,
                        640,
                        [_rect_path(30, 0, 610, 700, "A-bold-p0")],
                        anchors=[_anchor("top", 320, 720, "A-bold-anc-top")],
                    ),
                ],
            },
            # Base: V
            {
                "name": "V",
                "production_name": None,
                "category": "Base",
                "codepoints": [0x0056],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "V-reg",
                        m_reg,
                        600,
                        [_rect_path(30, 0, 570, 700, "V-reg-p0")],
                    ),
                    _layer(
                        "V-bold",
                        m_bold,
                        640,
                        [_rect_path(25, 0, 615, 700, "V-bold-p0")],
                    ),
                ],
            },
            # AUTOMATIC composite: adieresis (a + dieresiscomb)
            # Initial placements: a at (0,0), dieresiscomb at top(250,520)-_top(180,520) = (70,0) in Regular
            # Bold: top(280,540)-_top(180,540) = (100,0)
            {
                "name": "adieresis",
                "production_name": None,
                "category": "Base",
                "codepoints": [0x00E4],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "adieresis-reg",
                        m_reg,
                        500,
                        [
                            _component("a", "adieresis-reg-c0", 0, 0, automatic=True),
                            _component("dieresiscomb", "adieresis-reg-c1", 70, 0, automatic=True),
                        ],
                    ),
                    _layer(
                        "adieresis-bold",
                        m_bold,
                        560,
                        [
                            _component("a", "adieresis-bold-c0", 0, 0, automatic=True),
                            _component("dieresiscomb", "adieresis-bold-c1", 100, 0, automatic=True),
                        ],
                    ),
                ],
            },
            # AUTOMATIC transitive composite: adieresis.dotbelow (adieresis + dotbelowcomb)
            {
                "name": "adieresis.dotbelow",
                "production_name": None,
                "category": "Base",
                "codepoints": [],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "adot-reg",
                        m_reg,
                        500,
                        [
                            _component("adieresis", "adot-reg-c0", 0, 0, automatic=True),
                            _component("dotbelowcomb", "adot-reg-c1", 70, 0, automatic=True),
                        ],
                    ),
                    _layer(
                        "adot-bold",
                        m_bold,
                        560,
                        [
                            _component("adieresis", "adot-bold-c0", 0, 0, automatic=True),
                            _component("dotbelowcomb", "adot-bold-c1", 100, 0, automatic=True),
                        ],
                    ),
                ],
            },
            # AUTOMATIC ligature: A_V (A + V, Regular width = 600 + (-40) + 600 = 1160)
            {
                "name": "A_V",
                "production_name": None,
                "category": "Ligature",
                "codepoints": [],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "AV-reg",
                        m_reg,
                        1160,
                        [
                            _component("A", "AV-reg-c0", 0, 0, automatic=True),
                            _component("V", "AV-reg-c1", 560, 0, automatic=True),
                        ],
                    ),
                    _layer(
                        "AV-bold",
                        m_bold,
                        1220,
                        [
                            _component("A", "AV-bold-c0", 0, 0, automatic=True),
                            _component("V", "AV-bold-c1", 580, 0, automatic=True),
                        ],
                    ),
                ],
            },
            # AUTOMATIC standalone single component: A.dup (A)
            {
                "name": "A.dup",
                "production_name": None,
                "category": "Base",
                "codepoints": [],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "Adup-reg",
                        m_reg,
                        600,
                        [_component("A", "Adup-reg-c0", 0, 0, automatic=True)],
                    ),
                    _layer(
                        "Adup-bold",
                        m_bold,
                        640,
                        [_component("A", "Adup-bold-c0", 0, 0, automatic=True)],
                    ),
                ],
            },
            # AUTOMATIC composite with relative =+/-= metrics keys
            {
                "name": "adieresis.offset",
                "production_name": None,
                "category": "Base",
                "codepoints": [],
                "exported": True,
                "direction": None,
                "format_specific": {
                    METRIC_LEFT_KEY: "=+25",
                    METRIC_RIGHT_KEY: "=-15",
                },
                "layers": [
                    _layer(
                        "aoff-reg",
                        m_reg,
                        500,
                        [
                            _component("a", "aoff-reg-c0", 0, 0, automatic=True),
                            _component("dieresiscomb", "aoff-reg-c1", 70, 0, automatic=True),
                        ],
                    ),
                    _layer(
                        "aoff-bold",
                        m_bold,
                        560,
                        [
                            _component("a", "aoff-bold-c0", 0, 0, automatic=True),
                            _component("dieresiscomb", "aoff-bold-c1", 100, 0, automatic=True),
                        ],
                    ),
                ],
            },
            # MANUAL composite negative control (alignment=-1 on both components)
            {
                "name": "adieresis.manual",
                "production_name": None,
                "category": "Base",
                "codepoints": [],
                "exported": True,
                "direction": None,
                "format_specific": {},
                "layers": [
                    _layer(
                        "aman-reg",
                        m_reg,
                        500,
                        [
                            _component("a", "aman-reg-c0", 0, 0, automatic=False),
                            _component("dieresiscomb", "aman-reg-c1", 70, 0, automatic=False),
                        ],
                    ),
                    _layer(
                        "aman-bold",
                        m_bold,
                        560,
                        [
                            _component("a", "aman-bold-c0", 0, 0, automatic=False),
                            _component("dieresiscomb", "aman-bold-c1", 100, 0, automatic=False),
                        ],
                    ),
                ],
            },
            # Metrics-key dependent on `a`: n (metric_left="=a", metric_right="=a+20")
            {
                "name": "n",
                "production_name": None,
                "category": "Base",
                "codepoints": [0x006E],
                "exported": True,
                "direction": None,
                "format_specific": {
                    METRIC_LEFT_KEY: "=a",
                    METRIC_RIGHT_KEY: "=a+20",
                },
                "layers": [
                    _layer(
                        "n-reg",
                        m_reg,
                        500,
                        [_rect_path(50, 0, 430, 500, "n-reg-p0")],
                    ),
                    _layer(
                        "n-bold",
                        m_bold,
                        560,
                        [_rect_path(40, 0, 500, 520, "n-bold-p0")],
                    ),
                ],
            },
            # Transitive metrics-key dependent on automatic composite `adieresis`: m
            {
                "name": "m",
                "production_name": None,
                "category": "Base",
                "codepoints": [0x006D],
                "exported": True,
                "direction": None,
                "format_specific": {
                    METRIC_LEFT_KEY: "=adieresis",
                    METRIC_RIGHT_KEY: "=adieresis",
                },
                "layers": [
                    _layer(
                        "m-reg",
                        m_reg,
                        780,
                        [_rect_path(50, 0, 730, 500, "m-reg-p0")],
                    ),
                    _layer(
                        "m-bold",
                        m_bold,
                        840,
                        [_rect_path(40, 0, 800, 520, "m-bold-p0")],
                    ),
                ],
            },
        ],
    }
    return deepcopy(data)
