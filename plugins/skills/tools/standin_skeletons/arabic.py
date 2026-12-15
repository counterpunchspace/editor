"""Geometric single-line skeleton glyphs for Arabic.

Covers all 128 drawn glyphs of the Arabic skill (dotless letterforms in isol,
init, medi, fina, connection variants, dot groups, and vowel marks) with clean
monoline geometric skeletons and baseline-aligned cursive connections (`y = B`).
"""

from __future__ import annotations

import json
from pathlib import Path

from .geom import (
    ASC,
    B,
    CAP,
    DESC,
    MID_CAP,
    MID_XH,
    OV,
    R,
    SB,
    STROKE,
    XH,
    SAnchor,
    SPath,
    arc,
    bbox,
    chain,
    cubic,
    dot,
    fit_paths,
    flip_x,
    line,
    oval,
    poly,
    shift,
)

GlyphSpec = tuple[list[SPath], list[SAnchor], float]


def _base(
    paths: list[SPath],
    w: float,
    anc_names: list[str],
    top_x: float | None = None,
    top_y: float = 420.0,
    bot_x: float | None = None,
    bot_y: float = -96.0,
    center_xy: tuple[float, float] | None = None,
    ring_xy: tuple[float, float] | None = None,
    tail_xy: tuple[float, float] | None = None,
) -> GlyphSpec:
    x0, y0, x1, y1 = bbox(paths)
    cx = round((x0 + x1) / 2.0)
    tx = cx if top_x is None else top_x
    bx = cx if bot_x is None else bot_x
    ancs: list[SAnchor] = []
    for name in anc_names:
        if name == "top":
            ancs.append(SAnchor("top", tx, top_y))
        elif name == "bottom":
            ancs.append(SAnchor("bottom", bx, bot_y))
        elif name == "center":
            cx_c, cy_c = center_xy if center_xy else (cx, round((y0 + y1) / 2.0))
            ancs.append(SAnchor("center", cx_c, cy_c))
        elif name == "ring":
            rx, ry = ring_xy if ring_xy else (cx, B)
            ancs.append(SAnchor("ring", rx, ry))
        elif name == "tail":
            tlx, tly = tail_xy if tail_xy else (x0, B - 60)
            ancs.append(SAnchor("tail", tlx, tly))
        elif name == "sarkash":
            ancs.append(SAnchor("sarkash", tx, top_y))
        else:
            ancs.append(SAnchor(name, cx, round((y0 + y1) / 2.0)))
    return (paths, ancs, w)


def _mark_ar(
    paths: list[SPath],
    ancs: list[SAnchor],
    width: float = 0.0,
) -> GlyphSpec:
    return (paths, ancs, width)


def _dot_group(
    pts: list[tuple[float, float]],
    kind: str,  # "above", "below", "center"
) -> GlyphSpec:
    paths = [dot(x, y, width=STROKE * 0.92) for x, y in pts]
    xs = [x for x, _ in pts]
    ys = [y for _, y in pts]
    cx = (min(xs) + max(xs)) / 2.0
    if kind == "above":
        # Anchor _top below the dot group, top above
        dy = 520.0 - min(ys)
        paths = shift(paths, -cx, dy)
        top_y = max(ys) + dy + 110.0
        return _mark_ar(paths, [SAnchor("_top", 0, 428), SAnchor("top", 0, round(top_y))])
    if kind == "below":
        dy = -96.0 - max(ys)
        paths = shift(paths, -cx, dy)
        bot_y = min(ys) + dy - 110.0
        return _mark_ar(paths, [SAnchor("_bottom", 0, 0), SAnchor("bottom", 0, round(bot_y))])
    cy = (min(ys) + max(ys)) / 2.0
    paths = shift(paths, -cx, -cy)
    return _mark_ar(paths, [SAnchor("_center", 0, 0)])


def build_arabic_named(existing_babelfont_path: Path) -> dict[str, GlyphSpec]:
    """Build geometric skeletons for every drawn glyph in arabic.babelfont."""
    existing = json.loads(existing_babelfont_path.read_text(encoding="utf-8"))
    anc_by_name: dict[str, list[str]] = {}
    for glyph in existing.get("glyphs") or []:
        layer = (glyph.get("layers") or [{}])[0]
        anc_by_name[glyph["name"]] = [a["name"] for a in layer.get("anchors") or [] if a.get("name")]

    def an(name: str) -> list[str]:
        return anc_by_name.get(name, [])

    g: dict[str, GlyphSpec] = {}
    # Baseline for connected Arabic strokes is y = B (48).
    # Left connection extends to x = 0; right connection extends to x = width.

    # ── Alef ─────────────────────────────────────────────────────────────────
    g["alef-ar"] = _base([line(120, B, 120, CAP)], 240, an("alef-ar"), top_x=120, top_y=760, bot_x=120, bot_y=-48)
    g["alef-ar.fina"] = _base(
        [chain(line(120, CAP, 120, B + 80), arc(200, B + 80, 80, 80, 180, 270), line(200, B, 260, B))],
        260, an("alef-ar.fina"), top_x=120, top_y=760, bot_x=120, bot_y=-48,
    )

    # ── Beh dotless ──────────────────────────────────────────────────────────
    g["behDotless-ar"] = _base(
        [chain(line(90, B + 200, 90, B + 110), arc(200, B + 110, 110, 110, 180, 270), line(200, B, 560, B), arc(560, B + 110, 110, 110, 270, 360), line(670, B + 110, 670, B + 200))],
        760, an("behDotless-ar"), top_x=380, top_y=360, bot_x=380, bot_y=-96,
    )
    g["behDotless-ar.fina"] = _base(
        [chain(line(90, B + 200, 90, B + 110), arc(200, B + 110, 110, 110, 180, 270), line(200, B, 760, B)), line(640, B + 190, 640, B)],
        760, an("behDotless-ar.fina"), top_x=380, top_y=360, bot_x=380, bot_y=-96,
    )
    g["behDotless-ar.init"] = _base(
        [chain(line(200, B + 210, 200, B + 90), arc(110, B + 90, 90, 90, 0, -90), line(110, B, 0, B))],
        290, an("behDotless-ar.init"), top_x=180, top_y=390, bot_x=180, bot_y=-96,
    )
    g["behDotless-ar.medi"] = _base(
        [line(0, B, 280, B), line(140, B, 140, B + 200)],
        280, an("behDotless-ar.medi"), top_x=140, top_y=390, bot_x=140, bot_y=-96,
    )
    g["behDotless-ar.init.conn-hah-1"] = _base(
        [chain(line(200, B + 280, 200, B + 160), arc(110, B + 160, 90, 90, 0, -90), line(110, B + 70, 0, B + 70))],
        290, an("behDotless-ar.init.conn-hah-1"), top_x=180, top_y=450, bot_x=180, bot_y=-96,
    )
    g["behDotless-ar.medi.conn-high1-1"] = _base(
        [line(280, B, 140, B), line(140, B, 140, B + 210), line(140, B + 110, 0, B + 110)],
        280, an("behDotless-ar.medi.conn-high1-1"), top_x=140, top_y=390, bot_x=140, bot_y=-96,
    )

    # ── Hah ──────────────────────────────────────────────────────────────────
    g["hah-ar"] = _base(
        [poly([(120, B + 310), (470, B + 310), (260, B + 180)]), arc(285, B - 15, 200, 195, 95, 290)],
        570, an("hah-ar"), top_x=290, top_y=470, bot_x=285, bot_y=-270, center_xy=(295, 50),
    )
    g["hah-ar.fina"] = _base(
        [poly([(120, B + 310), (470, B + 310), (260, B + 180)]), arc(285, B - 15, 200, 195, 95, 290), line(470, B + 310, 580, B)],
        580, an("hah-ar.fina"), top_x=290, top_y=470, bot_x=285, bot_y=-270, center_xy=(295, 50),
    )
    g["hah-ar.init"] = _base(
        [poly([(140, B + 280), (440, B + 280), (240, B), (0, B)])],
        520, an("hah-ar.init"), top_x=290, top_y=450, bot_x=260, bot_y=-96,
    )
    g["hah-ar.medi"] = _base(
        [poly([(140, B + 280), (430, B + 280), (230, B)]), line(0, B, 540, B)],
        540, an("hah-ar.medi"), top_x=285, top_y=450, bot_x=270, bot_y=-96,
    )
    g["hah-ar.medi.conn-hah-2"] = g["hah-ar.medi"]

    # ── Dal ──────────────────────────────────────────────────────────────────
    g["dal-ar"] = _base(
        [chain(arc(140, B + 165, 260, 165, 65, -90), line(140, B, 90, B))],
        490, an("dal-ar"), top_x=260, top_y=410, bot_x=245, bot_y=-96,
    )
    g["dal-ar.fina"] = _base(
        [chain(arc(140, B + 165, 260, 165, 65, -90), line(140, B, 90, B)), line(390, B + 75, 500, B)],
        500, an("dal-ar.fina"), top_x=260, top_y=410, bot_x=245, bot_y=-96,
    )

    # ── Reh ──────────────────────────────────────────────────────────────────
    g["reh-ar"] = _base(
        [chain(line(330, B + 210, 330, B + 10), arc(115, B + 10, 215, 200, 0, -105))],
        430, an("reh-ar"), top_x=250, top_y=360, bot_x=220, bot_y=-240,
    )
    g["reh-ar.fina"] = _base(
        [chain(line(330, B + 210, 330, B + 10), arc(115, B + 10, 215, 200, 0, -105)), line(330, B, 440, B)],
        440, an("reh-ar.fina"), top_x=250, top_y=360, bot_x=220, bot_y=-240,
    )
    g["reh-ar.fina.conn-high1-2"] = g["reh-ar.fina"]

    # ── Seen ─────────────────────────────────────────────────────────────────
    g["seen-ar"] = _base(
        [
            chain(line(100, B + 200, 100, B + 30), arc(255, B + 30, 155, 175, 180, 360), line(410, B + 30, 410, B + 200)),
            chain(line(410, B + 90, 410, B + 90), arc(510, B + 90, 100, 90, 180, 360), line(610, B + 90, 610, B + 200)),
            chain(line(610, B + 90, 610, B + 90), arc(710, B + 90, 100, 90, 180, 360), line(810, B + 90, 810, B + 200)),
        ],
        910, an("seen-ar"), top_x=610, top_y=380, bot_x=610, bot_y=-96,
    )
    g["seen-ar.fina"] = _base(
        g["seen-ar"][0] + [line(810, B, 920, B)],
        920, an("seen-ar.fina"), top_x=610, top_y=380, bot_x=610, bot_y=-96,
    )
    g["seen-ar.init"] = _base(
        [line(0, B, 560, B), line(160, B, 160, B + 200), line(360, B, 360, B + 200), line(560, B, 560, B + 200)],
        660, an("seen-ar.init"), top_x=360, top_y=380, bot_x=360, bot_y=-96,
    )
    g["seen-ar.medi"] = _base(
        [line(0, B, 660, B), line(160, B, 160, B + 200), line(360, B, 360, B + 200), line(560, B, 560, B + 200)],
        660, an("seen-ar.medi"), top_x=360, top_y=380, bot_x=360, bot_y=-96,
    )

    # ── Sad ──────────────────────────────────────────────────────────────────
    sad_loop = [chain(line(420, B, 780, B), arc(600, B, 180, 215, 0, 180))]
    g["sad-ar"] = _base(
        [chain(line(100, B + 200, 100, B + 30), arc(260, B + 30, 160, 175, 180, 360), line(420, B + 30, 420, B + 190))] + sad_loop,
        880, an("sad-ar"), top_x=600, top_y=390, bot_x=600, bot_y=-96,
    )
    g["sad-ar.fina"] = _base(
        g["sad-ar"][0] + [line(780, B, 890, B)],
        890, an("sad-ar.fina"), top_x=600, top_y=390, bot_x=600, bot_y=-96,
    )
    g["sad-ar.init"] = _base(
        [line(0, B, 540, B), line(160, B, 160, B + 185), arc(350, B, 190, 215, 0, 180)],
        640, an("sad-ar.init"), top_x=350, top_y=390, bot_x=350, bot_y=-96,
    )
    g["sad-ar.medi"] = _base(
        [line(0, B, 640, B), line(160, B, 160, B + 185), arc(350, B, 190, 215, 0, 180)],
        640, an("sad-ar.medi"), top_x=350, top_y=390, bot_x=350, bot_y=-96,
    )

    # ── Tah ──────────────────────────────────────────────────────────────────
    g["tah-ar"] = _base(
        [line(100, B, 490, B), arc(295, B, 195, 215, 0, 180), line(150, B + 150, 150, CAP)],
        590, an("tah-ar"), top_x=320, top_y=410, bot_x=295, bot_y=-96,
    )
    g["tah-ar.fina"] = _base(
        [line(100, B, 600, B), arc(295, B, 195, 215, 0, 180), line(150, B + 150, 150, CAP)],
        600, an("tah-ar.fina"), top_x=320, top_y=410, bot_x=295, bot_y=-96,
    )
    g["tah-ar.init"] = _base(
        [line(0, B, 490, B), arc(295, B, 195, 215, 0, 180), line(150, B + 150, 150, CAP)],
        590, an("tah-ar.init"), top_x=320, top_y=410, bot_x=295, bot_y=-96,
    )
    g["tah-ar.medi"] = _base(
        [line(0, B, 600, B), arc(295, B, 195, 215, 0, 180), line(150, B + 150, 150, CAP)],
        600, an("tah-ar.medi"), top_x=320, top_y=410, bot_x=295, bot_y=-96,
    )

    # ── Ain ──────────────────────────────────────────────────────────────────
    g["ain-ar"] = _base(
        [arc(290, B + 275, 130, 120, 40, 290), arc(285, B - 15, 200, 195, 95, 295)],
        540, an("ain-ar"), top_x=270, top_y=480, bot_x=285, bot_y=-270,
    )
    g["ain-ar.fina"] = _base(
        [oval(310, B + 210, 125, 110), arc(285, B - 15, 200, 195, 95, 295), line(435, B + 150, 560, B)],
        560, an("ain-ar.fina"), top_x=310, top_y=450, bot_x=285, bot_y=-270,
    )
    g["ain-ar.init"] = _base(
        [arc(255, B + 245, 135, 125, 35, 270), chain(line(255, B + 120, 410, B + 120), line(410, B + 120, 255, B), line(255, B, 0, B))],
        480, an("ain-ar.init"), top_x=250, top_y=460, bot_x=240, bot_y=-96,
    )
    g["ain-ar.medi"] = _base(
        [line(0, B, 520, B), oval(260, B + 165, 125, 115)],
        520, an("ain-ar.medi"), top_x=260, top_y=420, bot_x=260, bot_y=-96,
    )

    # ── Feh / Qaf dotless ────────────────────────────────────────────────────
    g["fehDotless-ar"] = _base(
        [
            chain(line(90, B + 200, 90, B + 110), arc(200, B + 110, 110, 110, 180, 270), line(200, B, 670, B), line(670, B, 670, B + 250)),
            oval(555, B + 250, 115, 115),
        ],
        780, an("fehDotless-ar"), top_x=555, top_y=470, bot_x=555, bot_y=-96,
    )
    g["fehDotless-ar.fina"] = _base(
        g["fehDotless-ar"][0] + [line(670, B, 790, B)],
        790, an("fehDotless-ar.fina"), top_x=555, top_y=470, bot_x=555, bot_y=-96,
    )
    g["fehDotless-ar.init"] = _base(
        [line(0, B, 350, B), line(350, B, 350, B + 240), oval(235, B + 240, 115, 115)],
        460, an("fehDotless-ar.init"), top_x=235, top_y=460, bot_x=235, bot_y=-96,
    )
    g["fehDotless-ar.medi"] = _base(
        [line(0, B, 480, B), oval(240, B + 175, 115, 115)],
        480, an("fehDotless-ar.medi"), top_x=240, top_y=420, bot_x=240, bot_y=-96,
    )
    g["fehAfrican-ar"] = g["fehDotless-ar"]
    g["qafDotless-ar"] = _base(
        [
            chain(line(100, B + 200, 100, B + 30), arc(285, B + 30, 185, 180, 180, 360), line(470, B + 30, 470, B + 250)),
            oval(355, B + 250, 115, 115),
        ],
        580, an("qafDotless-ar"), top_x=355, top_y=470, bot_x=285, bot_y=-240,
    )
    g["qafDotless-ar.fina"] = _base(
        g["qafDotless-ar"][0] + [line(470, B, 590, B)],
        590, an("qafDotless-ar.fina"), top_x=355, top_y=470, bot_x=285, bot_y=-240,
    )

    # ── Kaf / Keheh / KafSwash ───────────────────────────────────────────────
    g["kafDotless-ar"] = _base(
        [chain(line(100, B + 210, 100, B + 110), arc(210, B + 110, 110, 110, 180, 270), line(210, B, 580, B), line(580, B, 580, CAP))],
        680, an("kafDotless-ar"), top_x=340, top_y=520, bot_x=340, bot_y=-96,
    )
    g["kafDotless-ar.fina"] = _base(
        g["kafDotless-ar"][0] + [line(580, B, 690, B)],
        690, an("kafDotless-ar.fina"), top_x=340, top_y=520, bot_x=340, bot_y=-96,
    )
    g["keheh-ar"] = _base(
        g["kafDotless-ar"][0] + [line(410, CAP + 20, 620, CAP + 110)],
        680, an("keheh-ar"), top_x=340, top_y=520, bot_x=340, bot_y=-96,
    )
    g["keheh-ar.fina"] = _base(
        g["kafDotless-ar.fina"][0] + [line(410, CAP + 20, 620, CAP + 110)],
        690, an("keheh-ar.fina"), top_x=340, top_y=520, bot_x=340, bot_y=-96,
    )
    g["keheh-ar.init"] = _base(
        [poly([(0, B), (380, B), (190, B + 260), (430, CAP)]), line(250, CAP - 70, 470, CAP + 30)],
        520, an("keheh-ar.init"), top_x=270, top_y=550, bot_x=240, bot_y=-96,
    )
    g["keheh-ar.medi"] = _base(
        [line(0, B, 520, B), poly([(380, B), (190, B + 260), (430, CAP)]), line(250, CAP - 70, 470, CAP + 30)],
        520, an("keheh-ar.medi"), top_x=270, top_y=550, bot_x=240, bot_y=-96,
    )
    g["kafSwash-ar"] = _base(
        [poly([(90, B), (660, B), (660, B + 230), (140, B + 310), (680, B + 470)])],
        780, an("kafSwash-ar"), top_x=390, top_y=560, bot_x=390, bot_y=-96,
    )
    g["kafSwash-ar.fina"] = _base(
        g["kafSwash-ar"][0] + [line(660, B, 790, B)],
        790, an("kafSwash-ar.fina"), top_x=390, top_y=560, bot_x=390, bot_y=-96,
    )
    g["kafSwash-ar.init"] = _base(
        [poly([(0, B), (580, B), (580, B + 210), (100, B + 300), (600, B + 450)])],
        680, an("kafSwash-ar.init"), top_x=340, top_y=560, bot_x=340, bot_y=-96,
    )
    g["kafSwash-ar.medi"] = _base(
        [line(0, B, 690, B), poly([(580, B), (580, B + 210), (100, B + 300), (600, B + 450)])],
        690, an("kafSwash-ar.medi"), top_x=340, top_y=560, bot_x=340, bot_y=-96,
    )

    # ── Lam & Lam-Alef ───────────────────────────────────────────────────────
    g["lam-ar"] = _base(
        [chain(line(100, B + 200, 100, B + 30), arc(265, B + 30, 165, 180, 180, 360), line(430, B + 30, 430, CAP))],
        530, an("lam-ar"), top_x=265, top_y=450, bot_x=265, bot_y=-240,
    )
    g["lam-ar.fina"] = _base(
        g["lam-ar"][0] + [line(430, B, 540, B)],
        540, an("lam-ar.fina"), top_x=265, top_y=450, bot_x=265, bot_y=-240,
    )
    g["lam-ar.init"] = _base(
        [chain(line(200, CAP, 200, B + 90), arc(110, B + 90, 90, 90, 0, -90), line(110, B, 0, B))],
        290, an("lam-ar.init"), top_x=180, top_y=760, bot_x=180, bot_y=-96,
    )
    g["lam-ar.medi"] = _base(
        [line(0, B, 280, B), line(140, B, 140, CAP)],
        280, an("lam-ar.medi"), top_x=140, top_y=760, bot_x=140, bot_y=-96,
    )
    g["lam-ar.init.conn-hah-1"] = _base(
        [chain(line(200, CAP, 200, B + 160), arc(110, B + 160, 90, 90, 0, -90), line(110, B + 70, 0, B + 70))],
        290, an("lam-ar.init.conn-hah-1"), top_x=180, top_y=760, bot_x=180, bot_y=-96,
    )
    g["lam_alef-ar"] = _base(
        [poly([(480, CAP), (100, B), (480, B)]), line(120, CAP, 420, B)],
        580, an("lam_alef-ar"), top_x=290, top_y=760, bot_x=290, bot_y=-96,
    )
    g["lam_alef-ar.fina"] = _base(
        g["lam_alef-ar"][0] + [line(480, B, 590, B)],
        590, an("lam_alef-ar.fina"), top_x=290, top_y=760, bot_x=290, bot_y=-96,
    )

    # ── Meem ─────────────────────────────────────────────────────────────────
    g["meem-ar"] = _base(
        [oval(285, B + 130, 120, 120), line(165, B + 130, 165, DESC)],
        500, an("meem-ar"), top_x=285, top_y=390, bot_x=285, bot_y=-220,
    )
    g["meem-ar.fina"] = _base(
        [oval(285, B + 130, 120, 120), line(165, B + 130, 165, DESC), line(405, B + 80, 510, B)],
        510, an("meem-ar.fina"), top_x=285, top_y=390, bot_x=285, bot_y=-220,
    )
    g["meem-ar.init"] = _base(
        [line(0, B, 270, B), oval(270, B + 120, 120, 120)],
        480, an("meem-ar.init"), top_x=270, top_y=390, bot_x=270, bot_y=-96,
    )
    g["meem-ar.medi"] = _base(
        [line(0, B, 480, B), oval(240, B + 120, 120, 120)],
        480, an("meem-ar.medi"), top_x=240, top_y=390, bot_x=240, bot_y=-96,
    )

    # ── Noon Ghunna ──────────────────────────────────────────────────────────
    g["noonGhunna-ar"] = _base(
        [chain(line(100, B + 210, 100, B + 30), arc(285, B + 30, 185, 180, 180, 360), line(470, B + 30, 470, B + 210))],
        570, an("noonGhunna-ar"), top_x=285, top_y=360, bot_x=285, bot_y=-240,
    )
    g["noonGhunna-ar.fina"] = _base(
        g["noonGhunna-ar"][0] + [line(470, B, 580, B)],
        580, an("noonGhunna-ar.fina"), top_x=285, top_y=360, bot_x=285, bot_y=-240,
    )

    # ── Heh / HehGoal / HehDoachashmee / Ae ──────────────────────────────────
    g["heh-ar"] = _base([oval(240, B + 170, 145, 170)], 480, an("heh-ar"), top_x=240, top_y=470, bot_x=240, bot_y=-96)
    g["ae-ar"] = g["heh-ar"]
    g["heh-ar.fina"] = _base(
        [line(390, B, 500, B), line(390, B, 390, B + 260), oval(255, B + 150, 135, 120)],
        500, an("heh-ar.fina"), top_x=255, top_y=440, bot_x=255, bot_y=-96,
    )
    g["heh-ar.init"] = _base(
        [line(0, B, 260, B), oval(260, B + 165, 155, 165), oval(260, B + 125, 65, 65)],
        510, an("heh-ar.init"), top_x=260, top_y=450, bot_x=260, bot_y=-96,
    )
    g["heh-ar.medi"] = _base(
        [line(0, B, 480, B), oval(240, B + 120, 110, 115), oval(240, B - 115, 110, 115)],
        480, an("heh-ar.medi"), top_x=240, top_y=390, bot_x=240, bot_y=-260,
    )
    g["hehGoal-ar"] = _base(
        [arc(250, B + 165, 155, 165, -75, 255)],
        500, an("hehGoal-ar"), top_x=250, top_y=450, bot_x=250, bot_y=-96,
    )
    g["hehGoal-ar.fina"] = _base(
        [arc(250, B + 165, 155, 165, -75, 255), line(395, B + 90, 510, B)],
        510, an("hehGoal-ar.fina"), top_x=250, top_y=450, bot_x=250, bot_y=-96,
    )
    g["hehGoal-ar.medi"] = _base(
        [line(0, B, 440, B), poly([(220, B), (150, B - 140), (290, B - 140)])],
        440, an("hehGoal-ar.medi"), top_x=220, top_y=340, bot_x=220, bot_y=-240,
    )
    g["hehDoachashmee-ar"] = _base(
        [oval(240, B + 120, 110, 115), oval(240, B - 115, 110, 115)],
        480, an("hehDoachashmee-ar"), top_x=240, top_y=390, bot_x=240, bot_y=-260,
    )
    g["hehDoachashmee-ar.fina"] = g["heh-ar.medi"]
    g["hehDoachashmee-ar.medi"] = g["heh-ar.medi"]

    # ── Waw ──────────────────────────────────────────────────────────────────
    g["waw-ar"] = _base(
        [oval(305, B + 160, 120, 120), chain(line(425, B + 160, 425, B + 10), arc(210, B + 10, 215, 200, 0, -105))],
        520, an("waw-ar"), top_x=305, top_y=420, bot_x=270, bot_y=-240,
    )
    g["waw-ar.fina"] = _base(
        g["waw-ar"][0] + [line(425, B, 530, B)],
        530, an("waw-ar.fina"), top_x=305, top_y=420, bot_x=270, bot_y=-240,
    )

    # ── Alef Maksura / Yeh Barree ────────────────────────────────────────────
    g["alefMaksura-ar"] = _base(
        [
            chain(line(95, B + 140, 95, B + 30), arc(275, B + 30, 180, 180, 180, 360), line(455, B + 30, 455, B + 120)),
            arc(455, B + 215, 130, 95, -90, 150),
        ],
        650, an("alefMaksura-ar"), top_x=320, top_y=420, bot_x=275, bot_y=-240, tail_xy=(95, -80),
    )
    g["alefMaksura-ar.fina"] = _base(
        g["alefMaksura-ar"][0] + [line(540, B + 120, 660, B)],
        660, an("alefMaksura-ar.fina"), top_x=320, top_y=420, bot_x=275, bot_y=-240, tail_xy=(95, -80),
    )
    g["yehBarree-ar"] = _base(
        [poly([(620, B + 200), (470, B + 110), (620, B), (100, B)])],
        720, an("yehBarree-ar"), top_x=360, top_y=360, bot_x=360, bot_y=-96,
    )
    g["yehBarree-ar.fina"] = _base(
        g["yehBarree-ar"][0] + [line(620, B, 730, B)],
        730, an("yehBarree-ar.fina"), top_x=360, top_y=360, bot_x=360, bot_y=-96,
    )

    # ── Hamza (spacing) ──────────────────────────────────────────────────────
    hamza_paths = [arc(200, B + 195, 95, 85, 35, 250), line(120, B + 115, 320, B + 90)]
    g["hamza-ar"] = _base(hamza_paths, 420, an("hamza-ar"), top_x=210, top_y=390, bot_x=210, bot_y=-48)

    # ── Dot Groups (Above, Below, Center) ────────────────────────────────────
    D = 130.0
    for kind, suf in (("above", "Above-ar"), ("below", "Below-ar"), ("center", "Center-ar")):
        g[f"dot{suf}"] = _dot_group([(0, 0)], kind)
        g[f"twoDotsHorizontal{suf}"] = _dot_group([(-D / 2, 0), (D / 2, 0)], kind)
        g[f"twoDotsVertical{suf}"] = _dot_group([(0, -D / 2), (0, D / 2)], kind)
        g[f"threeDotsUp{suf}"] = _dot_group([(-D / 2, 0), (D / 2, 0), (0, D * 0.85)], kind)
        g[f"threeDotsDown{suf}"] = _dot_group([(-D / 2, D * 0.85), (D / 2, D * 0.85), (0, 0)], kind)
        g[f"fourDots{suf}"] = _dot_group([(-D * 0.65, 0), (D * 0.65, 0), (0, D * 0.65), (0, -D * 0.65)], kind)

    # ── Arabic Marks & Attachments ───────────────────────────────────────────
    top_m = [SAnchor("_top", 0, 428), SAnchor("top", 0, 680)]
    bot_m = [SAnchor("_bottom", 0, 0), SAnchor("bottom", 0, -240)]
    ctr_m = [SAnchor("_center", 0, 0)]

    g["fatha-ar"] = _mark_ar([line(-95, 510, 95, 610)], top_m)
    g["fathaTanween-ar"] = _mark_ar([line(-95, 500, 95, 600), line(-95, 610, 95, 710)], [SAnchor("_top", 0, 428), SAnchor("top", 0, 770)])
    g["kasra-ar"] = _mark_ar([line(-95, -170, 95, -70)], bot_m)
    g["kasraTanween-ar"] = _mark_ar([line(-95, -150, 95, -50), line(-95, -260, 95, -160)], [SAnchor("_bottom", 0, 0), SAnchor("bottom", 0, -320)])
    g["damma-ar"] = _mark_ar([oval(10, 625, 60, 60, stroke_width=STROKE * 0.78), arc(-15, 565, 85, 75, 0, -110, stroke_width=STROKE * 0.78)], top_m)
    g["dammaTanween-ar"] = _mark_ar([oval(-45, 625, 55, 55, stroke_width=STROKE * 0.75), oval(65, 625, 55, 55, stroke_width=STROKE * 0.75), arc(0, 560, 105, 75, 0, -110, stroke_width=STROKE * 0.75)], top_m)
    g["shadda-ar"] = _mark_ar([
        arc(-55, 575, 55, 65, 180, 360, stroke_width=STROKE * 0.78),
        arc(55, 575, 55, 65, 180, 360, stroke_width=STROKE * 0.78),
    ], top_m)
    g["sukun-ar"] = _mark_ar([oval(0, 575, 65, 65, stroke_width=STROKE * 0.78)], top_m)
    g["maddahAbove-ar"] = _mark_ar([cubic((-135, 540), (-55, 640), (55, 480), (135, 580))], top_m)
    g["hamzaAbove-ar"] = _mark_ar([arc(0, 610, 65, 55, 35, 250, stroke_width=STROKE * 0.78), line(-55, 555, 80, 535, stroke_width=STROKE * 0.78)], top_m)
    g["hamzaBelow-ar"] = _mark_ar([arc(0, -110, 65, 55, 35, 250, stroke_width=STROKE * 0.78), line(-55, -165, 80, -185, stroke_width=STROKE * 0.78)], bot_m)
    g["wasla-ar"] = _mark_ar([oval(0, 610, 65, 50, stroke_width=STROKE * 0.78), line(-85, 560, 85, 560, stroke_width=STROKE * 0.78)], top_m)
    g["superscriptAlef-ar"] = _mark_ar([line(0, 500, 0, 710, stroke_width=STROKE * 0.8)], top_m)
    g["commaAbove-ar"] = _mark_ar([poly([(20, 620), (20, 580), (-25, 500)], stroke_width=STROKE * 0.8)], top_m)
    g["gafSarkash-ar"] = _mark_ar([line(-105, 530, 105, 620, stroke_width=STROKE * 0.82)], top_m)
    g["gafSarkashCenter-ar"] = _mark_ar([line(-105, -45, 105, 45, stroke_width=STROKE * 0.82)], ctr_m)
    g["miniKeheh-ar"] = _mark_ar([poly([(70, 650), (-60, 580), (70, 510)], stroke_width=STROKE * 0.75)], top_m)
    g["hehGoalMark-ar"] = _mark_ar([poly([(0, -60), (-45, -170), (45, -170)], stroke_width=STROKE * 0.75)], bot_m)
    g["ringBelow-ar"] = _mark_ar([oval(0, -130, 65, 65, stroke_width=STROKE * 0.75)], bot_m)
    g["ringCenter-ar"] = _mark_ar([oval(0, 0, 65, 65, stroke_width=STROKE * 0.75)], ctr_m)
    g["tail-ar"] = _mark_ar([arc(0, -80, 70, 70, 90, 270, stroke_width=STROKE * 0.8)], [SAnchor("_tail", 0, 0)])
    g["tahAbove-ar"] = _mark_ar([line(-75, 520, 75, 520, stroke_width=STROKE * 0.72), arc(0, 520, 75, 80, 0, 180, stroke_width=STROKE * 0.72), line(-50, 570, -50, 690, stroke_width=STROKE * 0.72)], top_m)
    g["tahBelow-ar"] = _mark_ar([line(-75, -180, 75, -180, stroke_width=STROKE * 0.72), arc(0, -180, 75, 80, 0, 180, stroke_width=STROKE * 0.72), line(-50, -130, -50, -30, stroke_width=STROKE * 0.72)], bot_m)
    g["tahCenter-ar"] = _mark_ar([line(-75, -40, 75, -40, stroke_width=STROKE * 0.72), arc(0, -40, 75, 80, 0, 180, stroke_width=STROKE * 0.72), line(-50, 10, -50, 120, stroke_width=STROKE * 0.72)], ctr_m)
    g["vBelow-ar"] = _mark_ar([poly([(-75, -75), (0, -185), (75, -75)], stroke_width=STROKE * 0.78)], bot_m)
    g["vInvertedBelow-ar"] = _mark_ar([poly([(-75, -185), (0, -75), (75, -185)], stroke_width=STROKE * 0.78)], bot_m)
    g["vInvertedCenter-ar"] = _mark_ar([poly([(-75, -55), (0, 55), (75, -55)], stroke_width=STROKE * 0.78)], ctr_m)
    g["vowelSignSmallVAbove-ar"] = _mark_ar([poly([(-75, 635), (0, 525), (75, 635)], stroke_width=STROKE * 0.78)], top_m)
    g["vowelSignInvertedSmallVAbove-ar"] = _mark_ar([poly([(-75, 525), (0, 635), (75, 525)], stroke_width=STROKE * 0.78)], top_m)
    g["smallHighTah-ar"] = g["tahAbove-ar"]
    g["kashida-ar"] = _base([line(0, B, 360, B)], 360, [])

    return g
