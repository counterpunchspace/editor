"""Geometric single-line skeleton glyphs for Cyrillic (all 231 letters)."""

from __future__ import annotations

from .geom import (
    ASC,
    B,
    CAP,
    DESC,
    MID_CAP,
    MID_XH,
    OV,
    SB,
    STROKE,
    XH,
    SAnchor,
    SPath,
    arc,
    bbox,
    chain,
    cubic,
    fit_paths,
    flip_x,
    line,
    oval,
    poly,
    scale,
    shift,
)
from .latin import build_latin

GlyphSpec = tuple[list[SPath], list[SAnchor], float | None]


def _glyph(paths: list[SPath], sb: float = SB, upper: bool = False) -> GlyphSpec:
    w, p = fit_paths(paths, sb_left=sb, sb_right=sb)
    x0, _, x1, _ = bbox(p)
    cx = round((x0 + x1) / 2.0)
    top_y = 700.0 if upper else 500.0
    return (p, [SAnchor("top", cx, top_y), SAnchor("bottom", cx, 0.0)], w)


def _with_descender_right(paths: list[SPath], upper: bool = False) -> list[SPath]:
    _, _, x1, _ = bbox(paths)
    return paths + [poly([(x1 - 30, B), (x1 + 55, B), (x1 + 55, DESC + 50)])]


def _with_tail_right(paths: list[SPath]) -> list[SPath]:
    _, _, x1, _ = bbox(paths)
    return paths + [arc(x1 + 45, B - 20, 60, 80, 120, 320)]


def _with_hook_right(paths: list[SPath], upper: bool = False) -> list[SPath]:
    _, _, x1, _ = bbox(paths)
    return paths + [arc(x1 + 65, B + 55, 65, 55, 180, 360), line(x1 + 130, B + 55, x1 + 130, B + 115)]


def _with_bar(paths: list[SPath], y: float, pad: float = 40.0) -> list[SPath]:
    x0, _, x1, _ = bbox(paths)
    return paths + [line(x0 - pad, y, x1 + pad, y)]


def _with_vbar(paths: list[SPath], top: float, bot: float = B) -> list[SPath]:
    x0, _, x1, _ = bbox(paths)
    cx = (x0 + x1) / 2.0
    return paths + [line(cx, top, cx, bot)]


def _with_right_hook_mid(paths: list[SPath], y: float) -> list[SPath]:
    _, _, x1, _ = bbox(paths)
    return paths + [arc(x1 + 60, y, 65, 70, 160, -70)]


def _pair(p1: list[SPath], p2: list[SPath], gap: float = 95.0) -> list[SPath]:
    _, _, x1, _ = bbox(p1)
    x0_2, _, _, _ = bbox(p2)
    return p1 + shift(p2, (x1 + gap) - x0_2, 0.0)


def build_cyrillic() -> dict[int, GlyphSpec]:
    lat = build_latin()
    g: dict[int, GlyphSpec] = {}
    raw: dict[int, list[SPath]] = {}

    def put(cp: int, paths: list[SPath], sb: float = SB, upper: bool = False) -> None:
        raw[cp] = paths
        g[cp] = _glyph(paths, sb=sb, upper=upper)

    def copy_lat(ccp: int, lcp: int, upper: bool = False) -> None:
        p, anc, w = lat[lcp]
        raw[ccp] = p
        g[ccp] = (p, anc, w)

    # Latin letters used in some Cyrillic catalogs (A D E L O Q T a d e l o q t ʼ)
    for cp in (0x0041, 0x0044, 0x0045, 0x004C, 0x004F, 0x0051, 0x0054,
               0x0061, 0x0064, 0x0065, 0x006C, 0x006F, 0x0071, 0x0074, 0x02BC):
        copy_lat(cp, cp, upper=(cp < 0x0060))

    # ── Core Cyrillic Uppercase А–Я (0x0410–0x042F) ─────────────────────────
    copy_lat(0x0410, 0x0041, upper=True)  # А
    put(0x0411, [
        poly([(390, CAP), (80, CAP), (80, B)]),
        chain(line(80, MID_CAP + 40, 260, MID_CAP + 40), arc(260, B + 171, 171, 171, 90, -90), line(260, B, 80, B)),
    ], upper=True)  # Б
    copy_lat(0x0412, 0x0042, upper=True)  # В
    put(0x0413, [poly([(80, B), (80, CAP), (380, CAP)])], upper=True)  # Г
    put(0x0414, [
        line(40, B, 480, B),
        line(40, B, 40, DESC + 40),
        line(480, B, 480, DESC + 40),
        cubic((95, B), (150, B + 180), (155, CAP - 160), (155, CAP)),
        poly([(155, CAP), (425, CAP), (425, B)]),
    ], sb=40, upper=True)  # Д
    copy_lat(0x0415, 0x0045, upper=True)  # Е
    put(0x0416, [
        line(310, B, 310, CAP),
        line(60, CAP, 310, MID_CAP),
        line(60, B, 310, MID_CAP),
        line(560, CAP, 310, MID_CAP),
        line(560, B, 310, MID_CAP),
    ], sb=44, upper=True)  # Ж
    put(0x0417, [
        arc(205, CAP - 145, 155, 145 + OV, 150, -90),
        arc(215, B + 160, 175, 160 + OV, 90, -155),
    ], sb=48, upper=True)  # З
    put(0x0418, [poly([(80, CAP), (80, B), (440, CAP), (440, B)])], upper=True)  # И
    copy_lat(0x041A, 0x004B, upper=True)  # К
    put(0x041B, [
        cubic((60, B), (140, B + 80), (165, CAP - 160), (165, CAP)),
        poly([(165, CAP), (435, CAP), (435, B)]),
    ], sb=44, upper=True)  # Л
    copy_lat(0x041C, 0x004D, upper=True)  # М
    copy_lat(0x041D, 0x0048, upper=True)  # Н
    copy_lat(0x041E, 0x004F, upper=True)  # О
    put(0x041F, [poly([(80, B), (80, CAP), (440, CAP), (440, B)])], upper=True)  # П
    copy_lat(0x0420, 0x0050, upper=True)  # Р
    copy_lat(0x0421, 0x0043, upper=True)  # С
    copy_lat(0x0422, 0x0054, upper=True)  # Т
    put(0x0423, [line(60, CAP, 250, B + 170), line(440, CAP, 130, B - 20)], sb=40, upper=True)  # У
    put(0x0424, [line(280, CAP, 280, B), oval(280, MID_CAP, 215, 195)], sb=48, upper=True)  # Ф
    copy_lat(0x0425, 0x0058, upper=True)  # Х
    put(0x0426, [poly([(80, CAP), (80, B), (440, B), (440, CAP)]), poly([(440, B), (510, B), (510, DESC + 40)])], sb=48, upper=True)  # Ц
    put(0x0427, [chain(line(80, CAP, 80, MID_CAP + 40), arc(245, MID_CAP + 40, 165, 110, 180, 270), line(245, MID_CAP - 70, 410, MID_CAP - 70)), line(410, CAP, 410, B)], upper=True)  # Ч
    put(0x0428, [poly([(80, CAP), (80, B), (600, B), (600, CAP)]), line(340, CAP, 340, B)], sb=48, upper=True)  # Ш
    put(0x0429, raw[0x0428] + [poly([(600, B), (665, B), (665, DESC + 40)])], sb=44, upper=True)  # Щ
    put(0x042A, [
        poly([(40, CAP), (165, CAP), (165, B)]),
        chain(line(165, MID_CAP + 30, 325, MID_CAP + 30), arc(325, B + 166, 166, 166, 90, -90), line(325, B, 165, B)),
    ], sb=44, upper=True)  # Ъ
    put(0x042B, [
        line(80, CAP, 80, B),
        chain(line(80, MID_CAP + 30, 240, MID_CAP + 30), arc(240, B + 166, 166, 166, 90, -90), line(240, B, 80, B)),
        line(530, CAP, 530, B),
    ], sb=48, upper=True)  # Ы
    put(0x042C, [
        line(80, CAP, 80, B),
        chain(line(80, MID_CAP + 30, 245, MID_CAP + 30), arc(245, B + 166, 166, 166, 90, -90), line(245, B, 80, B)),
    ], upper=True)  # Ь
    put(0x042D, [arc(200, MID_CAP, 245, (CAP - B) / 2 + OV, -135, 135), line(140, MID_CAP, 445, MID_CAP)], sb=48, upper=True)  # Э
    put(0x042E, [line(80, CAP, 80, B), line(80, MID_CAP, 215, MID_CAP), oval(415, MID_CAP, 200, (CAP - B) / 2 + OV)], sb=48, upper=True)  # Ю
    put(0x042F, [
        line(410, B, 410, CAP),
        chain(line(410, CAP, 240, CAP), arc(240, CAP - 165, 165, 165, 90, 270), line(240, CAP - 330, 410, CAP - 330)),
        line(225, CAP - 330, 65, B),
    ], upper=True)  # Я

    # ── Core Cyrillic Lowercase а–я (0x0430–0x044F) ─────────────────────────
    RX = 175.0
    RY = (XH - B) / 2.0 + OV
    copy_lat(0x0430, 0x0061)  # а
    put(0x0431, [oval(225, MID_XH, RX, RY), cubic((50, MID_XH), (50, ASC - 50), (190, ASC), (380, ASC - 10))])  # б
    put(0x0432, [
        line(80, B, 80, XH),
        chain(line(80, XH, 210, XH), arc(210, XH - 95, 105, 95, 90, -90), line(210, XH - 190, 80, XH - 190)),
        chain(line(80, XH - 190, 230, XH - 190), arc(230, B + 107, 115, 107, 90, -90), line(230, B, 80, B)),
    ])  # в
    put(0x0433, [poly([(80, B), (80, XH), (315, XH)])])  # г
    put(0x0434, [
        line(40, B, 420, B),
        line(40, B, 40, DESC + 60),
        line(420, B, 420, DESC + 60),
        cubic((90, B), (135, B + 130), (140, XH - 110), (140, XH)),
        poly([(140, XH), (370, XH), (370, B)]),
    ], sb=40)  # д
    copy_lat(0x0435, 0x0065)  # е
    put(0x0436, [
        line(270, B, 270, XH),
        line(60, XH, 270, MID_XH),
        line(60, B, 270, MID_XH),
        line(480, XH, 270, MID_XH),
        line(480, B, 270, MID_XH),
    ], sb=44)  # ж
    put(0x0437, [arc(190, XH - 95, 125, 95 + OV, 150, -90), arc(200, B + 107, 140, 107 + OV, 90, -155)], sb=48)  # з
    put(0x0438, [poly([(80, XH), (80, B), (380, XH), (380, B)])])  # и
    put(0x043A, [line(80, XH, 80, B), line(360, XH, 80, MID_XH - 15), line(175, MID_XH + 45, 380, B)])  # к
    put(0x043B, [cubic((60, B), (130, B + 60), (150, XH - 110), (150, XH)), poly([(150, XH), (385, XH), (385, B)])], sb=44)  # л
    put(0x043C, [poly([(80, B), (80, XH), (280, B + 110), (480, XH), (480, B)])])  # м
    put(0x043D, [line(80, B, 80, XH), line(380, B, 380, XH), line(80, MID_XH, 380, MID_XH)])  # н
    copy_lat(0x043E, 0x006F)  # о
    put(0x043F, [poly([(80, B), (80, XH), (380, XH), (380, B)])])  # п
    copy_lat(0x0440, 0x0070)  # р
    copy_lat(0x0441, 0x0063)  # с
    put(0x0442, [line(40, XH, 380, XH), line(210, XH, 210, B)], sb=44)  # т
    copy_lat(0x0443, 0x0079)  # у
    put(0x0444, [oval(255, MID_XH, 195, RY), line(255, CAP + 20, 255, DESC)], sb=48)  # ф
    copy_lat(0x0445, 0x0078)  # х
    put(0x0446, [poly([(80, XH), (80, B), (380, B), (380, XH)]), poly([(380, B), (445, B), (445, DESC + 55)])], sb=48)  # ц
    put(0x0447, [chain(line(80, XH, 80, MID_XH + 30), arc(220, MID_XH + 30, 140, 95, 180, 270), line(220, MID_XH - 65, 360, MID_XH - 65)), line(360, XH, 360, B)])  # ч
    put(0x0448, [poly([(80, XH), (80, B), (520, B), (520, XH)]), line(300, XH, 300, B)], sb=48)  # ш
    put(0x0449, raw[0x0448] + [poly([(520, B), (585, B), (585, DESC + 55)])], sb=44)  # щ
    put(0x044A, [
        poly([(40, XH), (145, XH), (145, B)]),
        chain(line(145, MID_XH + 30, 265, MID_XH + 30), arc(265, B + 116, 116, 116, 90, -90), line(265, B, 145, B)),
    ], sb=44)  # ъ
    put(0x044B, [
        line(80, XH, 80, B),
        chain(line(80, MID_XH + 30, 210, MID_XH + 30), arc(210, B + 116, 116, 116, 90, -90), line(210, B, 80, B)),
        line(445, XH, 445, B),
    ], sb=48)  # ы
    put(0x044C, [
        line(80, XH, 80, B),
        chain(line(80, MID_XH + 30, 215, MID_XH + 30), arc(215, B + 116, 116, 116, 90, -90), line(215, B, 80, B)),
    ])  # ь
    put(0x044D, [arc(175, MID_XH, 175, RY, -135, 135), line(125, MID_XH, 350, MID_XH)], sb=48)  # э
    put(0x044E, [line(80, XH, 80, B), line(80, MID_XH, 190, MID_XH), oval(355, MID_XH, 165, RY)], sb=48)  # ю
    put(0x044F, [
        line(360, B, 360, XH),
        chain(line(360, XH, 215, XH), arc(215, XH - 110, 115, 110, 90, 270), line(215, XH - 220, 360, XH - 220)),
        line(205, XH - 220, 65, B),
    ])  # я

    # ── Serbian / Macedonian / Ukrainian / Belarusian (0x0402–0x045F) ───────
    put(0x0402, [line(40, CAP, 380, CAP), line(160, CAP, 160, B), chain(arc(290, MID_CAP - 30, 130, 130, 180, 0), line(420, MID_CAP - 30, 420, DESC + 80), arc(340, DESC + 80, 80, 80, 0, -140))], upper=True)  # Ђ
    put(0x0452, [line(120, ASC, 120, B), line(40, CAP - 50, 270, CAP - 50), chain(arc(255, XH - 140, 135, 140, 180, 0), line(390, XH - 140, 390, DESC + 80), arc(310, DESC + 80, 80, 80, 0, -140))])  # ђ
    put(0x0404, [arc(300, MID_CAP, 250, (CAP - B) / 2 + OV, 45, 315), line(50, MID_CAP, 355, MID_CAP)], sb=48, upper=True)  # Є
    put(0x0454, [arc(240, MID_XH, 185, RY, 45, 315), line(55, MID_XH, 295, MID_XH)], sb=48)  # є
    copy_lat(0x0405, 0x0053, upper=True)  # Ѕ
    copy_lat(0x0455, 0x0073)  # ѕ
    copy_lat(0x0406, 0x0049, upper=True)  # І
    copy_lat(0x0456, 0x0069)  # і
    copy_lat(0x0408, 0x004A, upper=True)  # Ј
    copy_lat(0x0458, 0x006A)  # ј
    put(0x0409, _pair(raw[0x041B], raw[0x042C], gap=0.0), sb=44, upper=True)  # Љ
    put(0x0459, _pair(raw[0x043B], raw[0x044C], gap=0.0), sb=44)  # љ
    put(0x040A, _pair(raw[0x041D], raw[0x042C], gap=0.0), sb=44, upper=True)  # Њ
    put(0x045A, _pair(raw[0x043D], raw[0x044C], gap=0.0), sb=44)  # њ
    put(0x040B, [line(40, CAP, 380, CAP), line(160, CAP, 160, B), chain(arc(290, MID_CAP - 30, 130, 130, 180, 0), line(420, MID_CAP - 30, 420, B))], upper=True)  # Ћ
    put(0x045B, [line(120, ASC, 120, B), line(40, CAP - 50, 270, CAP - 50), chain(arc(255, XH - 140, 135, 140, 180, 0), line(390, XH - 140, 390, B))])  # ћ
    put(0x040F, [poly([(80, CAP), (80, B), (440, B), (440, CAP)]), line(260, B, 260, DESC + 40)], upper=True)  # Џ
    put(0x045F, [poly([(80, XH), (80, B), (380, B), (380, XH)]), line(230, B, 230, DESC + 55)])  # џ

    # ── Extended Cyrillic (0x0460–0x052F, 0xA640–0xA69F) ────────────────────
    # Historical Slavonic (Ѡ–ҁ)
    put(0x0460, [chain(line(60, CAP, 60, B + 185), arc(190, B + 185, 130, 185 + OV, 180, 360), line(320, B + 185, 320, CAP - 100)), chain(line(320, CAP - 100, 320, B + 185), arc(450, B + 185, 130, 185 + OV, 180, 360), line(580, B + 185, 580, CAP))], sb=44, upper=True)  # Ѡ
    put(0x0461, [chain(line(60, XH, 60, B + 145), arc(175, B + 145, 115, 145 + OV, 180, 360), line(290, B + 145, 290, XH - 70)), chain(line(290, XH - 70, 290, B + 145), arc(405, B + 145, 115, 145 + OV, 180, 360), line(520, B + 145, 520, XH))], sb=44)  # ѡ
    put(0x0462, [line(60, CAP, 300, CAP), line(180, CAP, 180, B), chain(line(180, MID_CAP + 20, 320, MID_CAP + 20), arc(320, B + 160, 160, 160, 90, -90), line(320, B, 180, B))], upper=True)  # Ѣ
    put(0x0463, [line(50, CAP, 260, CAP), line(155, CAP, 155, B), chain(line(155, MID_XH + 20, 275, MID_XH + 20), arc(275, B + 110, 110, 110, 90, -90), line(275, B, 155, B))])  # ѣ
    put(0x0464, [line(80, CAP, 80, B), line(80, MID_CAP, 215, MID_CAP)] + shift(raw[0x0404], 160, 0), sb=44, upper=True)  # Ѥ
    put(0x0465, [line(80, XH, 80, B), line(80, MID_XH, 190, MID_XH)] + shift(raw[0x0454], 140, 0), sb=44)  # ѥ
    put(0x0466, [poly([(60, B), (260, CAP), (460, B)]), line(130, B + 190, 390, B + 190), line(260, B + 190, 260, B)], sb=40, upper=True)  # Ѧ
    put(0x0467, [poly([(60, B), (235, XH), (410, B)]), line(120, B + 140, 350, B + 140), line(235, B + 140, 235, B)], sb=44)  # ѧ
    put(0x0468, [line(80, CAP, 80, B), line(80, MID_CAP, 200, MID_CAP)] + shift(raw[0x0466], 180, 0), sb=40, upper=True)  # Ѩ
    put(0x0469, [line(80, XH, 80, B), line(80, MID_XH, 180, MID_XH)] + shift(raw[0x0467], 160, 0), sb=40)  # ѩ
    put(0x046A, [poly([(80, B), (260, MID_CAP), (440, B)]), line(260, MID_CAP, 260, B), poly([(120, CAP), (260, MID_CAP), (400, CAP)]), line(120, CAP, 400, CAP)], sb=44, upper=True)  # Ѫ
    put(0x046B, [poly([(80, B), (235, MID_XH), (390, B)]), line(235, MID_XH, 235, B), poly([(110, XH), (235, MID_XH), (360, XH)]), line(110, XH, 360, XH)], sb=44)  # ѫ
    put(0x046C, [line(80, CAP, 80, B), line(80, MID_CAP, 200, MID_CAP)] + shift(raw[0x046A], 180, 0), sb=40, upper=True)  # Ѭ
    put(0x046D, [line(80, XH, 80, B), line(80, MID_XH, 180, MID_XH)] + shift(raw[0x046B], 160, 0), sb=40)  # ѭ
    put(0x046E, [line(90, CAP, 370, CAP), arc(230, MID_CAP + 75, 130, 100, 90, 270), arc(230, B + 140, 150, 140, 90, 270), chain(line(230, B, 275, B), arc(275, DESC + 75, 75, 75, 90, -120))], sb=48, upper=True)  # Ѯ
    put(0x046F, [line(80, XH + 60, 330, XH + 60), arc(205, MID_XH + 60, 115, 85, 90, 270), arc(205, B + 115, 130, 115, 90, 270), chain(line(205, B, 245, B), arc(245, DESC + 65, 65, 65, 90, -120))], sb=48)  # ѯ
    put(0x0470, [line(270, CAP, 270, B), chain(line(70, CAP, 70, MID_CAP + 10), arc(270, MID_CAP + 10, 200, 175, 180, 360), line(470, MID_CAP + 10, 470, CAP))], sb=48, upper=True)  # Ѱ
    put(0x0471, [line(250, XH + 40, 250, DESC), chain(line(70, XH, 70, B + 150), arc(250, B + 150, 180, 150, 180, 360), line(430, B + 150, 430, XH))], sb=48)  # ѱ
    put(0x0472, [oval(305, MID_CAP, 265, (CAP - B) / 2 + OV), line(40, MID_CAP, 570, MID_CAP)], sb=48, upper=True)  # Ѳ
    put(0x0473, [oval(240, MID_XH, 195, RY), line(45, MID_XH, 435, MID_XH)], sb=48)  # ѳ
    put(0x0474, [poly([(60, CAP), (250, B), (440, CAP)])], sb=44, upper=True)  # Ѵ
    put(0x0475, [poly([(60, XH), (225, B), (390, XH)])], sb=44)  # ѵ
    put(0x047A, [oval(310, MID_CAP, 275, (CAP - B) / 2 + OV)], sb=48, upper=True)  # Ѻ
    put(0x047B, [oval(255, MID_XH, 215, RY)], sb=48)  # ѻ
    put(0x047C, raw[0x0460] + [arc(320, CAP + 115, 220, 75, 15, 165)], sb=44, upper=True)  # Ѽ
    put(0x047D, raw[0x0461] + [arc(290, XH + 110, 195, 65, 15, 165)], sb=44)  # ѽ
    put(0x047E, raw[0x0460] + [line(200, CAP + 130, 440, CAP + 130), line(320, CAP + 130, 320, CAP - 10)], sb=44, upper=True)  # Ѿ
    put(0x047F, raw[0x0461] + [line(180, XH + 125, 400, XH + 125), line(290, XH + 125, 290, XH - 10)], sb=44)  # ѿ
    put(0x0480, [oval(230, CAP - 165, 155, 165 + OV), line(230, CAP - 330, 230, B)], sb=48, upper=True)  # Ҁ
    put(0x0481, [oval(205, XH - 115, 130, 115 + OV), line(205, XH - 230, 205, DESC)], sb=48)  # ҁ

    # Extended Cyrillic derived systematically from core bases + authentic strokes
    put(0x048A, _with_tail_right(raw[0x0418]), upper=True)  # Ҋ
    put(0x048B, _with_tail_right(raw[0x0438]))  # ҋ
    put(0x048C, _with_bar(raw[0x042C], CAP - 80), upper=True)  # Ҍ
    put(0x048D, _with_bar(raw[0x044C], XH - 60))  # ҍ
    put(0x048E, raw[0x0420] + [line(320, CAP - 280, 450, B + 120)], upper=True)  # Ҏ
    put(0x048F, raw[0x0440] + [line(320, B + 120, 440, DESC + 80)])  # ҏ
    put(0x0490, raw[0x0413] + [line(380, CAP, 380, CAP + 90)], upper=True)  # Ґ
    put(0x0491, raw[0x0433] + [line(315, XH, 315, XH + 80)])  # ґ
    put(0x0492, _with_bar(raw[0x0413], MID_CAP + 20), upper=True)  # Ғ
    put(0x0493, _with_bar(raw[0x0433], MID_XH + 15))  # ғ
    put(0x0494, [line(80, B, 80, CAP), line(80, CAP, 320, CAP), arc(320, MID_CAP + 60, 145, 145, 90, -140)], upper=True)  # Ҕ
    put(0x0495, [line(80, B, 80, XH), line(80, XH, 270, XH), arc(270, MID_XH + 40, 115, 115, 90, -140)])  # ҕ
    put(0x0496, _with_descender_right(raw[0x0416], upper=True), sb=44, upper=True)  # Җ
    put(0x0497, _with_descender_right(raw[0x0436]), sb=44)  # җ
    put(0x0498, raw[0x0417] + [arc(215, B - 55, 65, 65, 120, -110)], sb=48, upper=True)  # Ҙ
    put(0x0499, raw[0x0437] + [arc(200, B - 55, 55, 55, 120, -110)], sb=48)  # ҙ
    put(0x049A, _with_descender_right(raw[0x041A], upper=True), upper=True)  # Қ
    put(0x049B, _with_descender_right(raw[0x043A]))  # қ
    put(0x049C, raw[0x041A] + [line(270, CAP, 270, B)], upper=True)  # Ҝ
    put(0x049D, raw[0x043A] + [line(240, XH, 240, B)])  # ҝ
    put(0x049E, _with_bar(raw[0x041A], CAP - 110), upper=True)  # Ҟ
    put(0x049F, _with_bar(raw[0x043A], XH - 85))  # ҟ
    put(0x04A0, raw[0x041A] + [arc(80 - 70, CAP, 70, 75, 0, 180)], upper=True)  # Ҡ
    put(0x04A1, raw[0x043A] + [arc(80 - 65, XH, 65, 65, 0, 180)])  # ҡ
    put(0x04A2, _with_descender_right(raw[0x041D], upper=True), upper=True)  # Ң
    put(0x04A3, _with_descender_right(raw[0x043D]))  # ң
    put(0x04A4, raw[0x041D] + [line(440, CAP, 610, CAP)], sb=44, upper=True)  # Ҥ
    put(0x04A5, raw[0x043D] + [line(380, XH, 530, XH)], sb=44)  # ҥ
    put(0x04A8, [oval(290, MID_CAP, 230, (CAP - B) / 2 + OV), arc(290, MID_CAP + 40, 110, 100, 180, 40)], sb=48, upper=True)  # Ҩ
    put(0x04A9, [oval(235, MID_XH, 175, RY), arc(235, MID_XH + 25, 85, 75, 180, 40)], sb=48)  # ҩ
    put(0x04AA, raw[0x0421] + [arc(300, B - 55, 65, 65, 120, -110)], sb=48, upper=True)  # Ҫ
    put(0x04AB, raw[0x0441] + [arc(250, B - 55, 55, 55, 120, -110)], sb=48)  # ҫ
    put(0x04AC, raw[0x0422] + [poly([(240, B), (320, B), (320, DESC + 40)])], sb=40, upper=True)  # Ҭ
    put(0x04AD, raw[0x0442] + [poly([(210, B), (285, B), (285, DESC + 55)])], sb=44)  # ҭ
    copy_lat(0x04AE, 0x0059, upper=True)  # Ү
    put(0x04AF, [poly([(50, XH), (225, B + 40), (400, XH)]), line(225, B + 40, 225, DESC)], sb=44)  # ү
    put(0x04B0, _with_bar(raw[0x04AE], B + 170), sb=40, upper=True)  # Ұ
    put(0x04B1, _with_bar(raw[0x04AF], B - 20), sb=44)  # ұ
    put(0x04B2, _with_descender_right(raw[0x0425], upper=True), sb=44, upper=True)  # Ҳ
    put(0x04B3, _with_descender_right(raw[0x0445]), sb=44)  # ҳ
    put(0x04B4, _pair(raw[0x0422], raw[0x0426], gap=20.0), sb=40, upper=True)  # Ҵ
    put(0x04B5, _pair(raw[0x0442], raw[0x0446], gap=20.0), sb=40)  # ҵ
    put(0x04B6, _with_descender_right(raw[0x0427], upper=True), upper=True)  # Ҷ
    put(0x04B7, _with_descender_right(raw[0x0447]))  # ҷ
    put(0x04B8, raw[0x0427] + [line(410, B, 410, DESC + 40)], upper=True)  # Ҹ
    put(0x04B9, raw[0x0447] + [line(360, B, 360, DESC + 55)])  # ҹ
    copy_lat(0x04BA, 0x0068, upper=True)  # Һ (cap-height h)
    put(0x04BA, [line(80, CAP, 80, B), chain(arc(245, MID_CAP, 165, 155, 180, 0), line(410, MID_CAP, 410, B))], upper=True)  # Һ
    copy_lat(0x04BB, 0x0068)  # һ
    put(0x04BC, [arc(240, MID_CAP, 195, (CAP - B) / 2 + OV, 90, 270), line(240, CAP, 430, CAP), line(240, MID_CAP, 390, MID_CAP), arc(260, B + 150, 170, 150, -90, 90)], sb=48, upper=True)  # Ҽ
    put(0x04BD, [arc(210, MID_XH, 155, RY, 90, 270), line(210, XH, 365, XH), line(210, MID_XH, 330, MID_XH), arc(220, B + 100, 130, 100, -90, 90)], sb=48)  # ҽ
    put(0x04BE, _with_descender_right(raw[0x04BC], upper=True), sb=48, upper=True)  # Ҿ
    put(0x04BF, _with_descender_right(raw[0x04BD]), sb=48)  # ҿ
    copy_lat(0x04C0, 0x0049, upper=True)  # Ӏ palochka
    put(0x04CF, [line(80, XH, 80, B)], sb=72)  # ӏ
    put(0x04C3, _with_hook_right(raw[0x041A], upper=True), upper=True)  # Ӄ
    put(0x04C4, _with_hook_right(raw[0x043A]))  # ӄ
    put(0x04C5, _with_tail_right(raw[0x041B]), sb=44, upper=True)  # Ӆ
    put(0x04C6, _with_tail_right(raw[0x043B]), sb=44)  # ӆ
    put(0x04C7, _with_hook_right(raw[0x041D], upper=True), upper=True)  # Ӈ
    put(0x04C8, _with_hook_right(raw[0x043D]))  # ӈ
    put(0x04C9, _with_tail_right(raw[0x041D]), upper=True)  # Ӊ
    put(0x04CA, _with_tail_right(raw[0x043D]))  # ӊ
    put(0x04CB, [line(80, CAP, 80, MID_CAP), arc(240, MID_CAP, 160, 120, 180, 270), line(240, MID_CAP - 120, 400, MID_CAP - 120), line(400, CAP, 400, B), line(80, B, 80, MID_CAP - 160)], upper=True)  # Ӌ
    put(0x04CC, [line(80, XH, 80, MID_XH), arc(215, MID_XH, 135, 95, 180, 270), line(215, MID_XH - 95, 350, MID_XH - 95), line(350, XH, 350, B), line(80, B, 80, MID_XH - 125)])  # ӌ
    put(0x04CD, _with_tail_right(raw[0x041C]), upper=True)  # Ӎ
    put(0x04CE, _with_tail_right(raw[0x043C]))  # ӎ
    copy_lat(0x04D4, 0x00C6, upper=True)  # Ӕ
    copy_lat(0x04D5, 0x00E6)  # ӕ
    copy_lat(0x04D8, 0x018F, upper=True)  # Ә
    copy_lat(0x04D9, 0x0259)  # ә
    copy_lat(0x04E0, 0x01B7, upper=True)  # Ӡ
    copy_lat(0x04E1, 0x0292)  # ӡ
    put(0x04E8, [oval(305, MID_CAP, 265, (CAP - B) / 2 + OV), line(100, MID_CAP, 510, MID_CAP)], sb=48, upper=True)  # Ө
    put(0x04E9, [oval(240, MID_XH, 195, RY), line(85, MID_XH, 395, MID_XH)], sb=48)  # ө
    put(0x04F6, _with_descender_right(raw[0x0413], upper=True), upper=True)  # Ӷ
    put(0x04F7, _with_descender_right(raw[0x0433]))  # ӷ
    put(0x04FA, raw[0x0413] + [line(10, MID_CAP + 40, 240, MID_CAP + 40)] + [arc(380, CAP - 80, 70, 70, 90, -90)], upper=True)  # Ӻ
    put(0x04FB, raw[0x0433] + [line(10, MID_XH + 30, 200, MID_XH + 30)] + [arc(315, XH - 60, 60, 60, 90, -90)])  # ӻ
    put(0x04FC, _with_hook_right(raw[0x0425], upper=True), sb=44, upper=True)  # Ӽ
    put(0x04FD, _with_hook_right(raw[0x0445]), sb=44)  # ӽ
    put(0x04FE, _with_bar(raw[0x0425], MID_CAP), sb=44, upper=True)  # Ӿ
    put(0x04FF, _with_bar(raw[0x0445], MID_XH), sb=44)  # ӿ
    copy_lat(0x0500, 0x0044, upper=True)  # Ԁ
    copy_lat(0x0501, 0x0064)  # ԁ
    copy_lat(0x0510, 0x0190, upper=True)  # Ԑ
    copy_lat(0x0511, 0x025B)  # ԑ
    put(0x0512, _with_hook_right(raw[0x041B], upper=True), sb=44, upper=True)  # Ԓ
    put(0x0513, _with_hook_right(raw[0x043B]), sb=44)  # ԓ
    copy_lat(0x051A, 0x0051, upper=True)  # Ԛ
    copy_lat(0x051B, 0x0071)  # ԛ
    copy_lat(0x051C, 0x0057, upper=True)  # Ԝ
    copy_lat(0x051D, 0x0077)  # ԝ
    put(0x0524, _with_descender_right(raw[0x041F], upper=True), upper=True)  # Ԥ
    put(0x0525, _with_descender_right(raw[0x043F]))  # ԥ
    put(0x0528, _with_right_hook_mid(raw[0x041D], MID_CAP - 100), upper=True)  # Ԩ
    put(0x0529, _with_right_hook_mid(raw[0x043D], MID_XH - 70))  # ԩ

    # Cyrillic Extended-B (Ꙁ ꙁ Ꙃ ꙃ Ꙋ ꙋ Ꙍ ꙍ Ꙗ ꙗ)
    copy_lat(0xA640, 0x005A, upper=True)  # Ꙁ
    copy_lat(0xA641, 0x007A)  # ꙁ
    put(0xA642, [poly([(80, CAP), (380, CAP), (140, MID_CAP)]), arc(240, B + 165, 165, 165, 90, -150)], sb=48, upper=True)  # Ꙃ
    put(0xA643, [poly([(70, XH), (330, XH), (125, MID_XH)]), arc(210, B + 115, 130, 115, 90, -150)], sb=48)  # ꙃ
    put(0xA64A, [oval(255, B + 175, 180, 175 + OV), poly([(100, CAP), (255, B + 350), (410, CAP)])], sb=48, upper=True)  # Ꙋ
    put(0xA64B, [oval(220, B + 125, 145, 125 + OV), poly([(95, XH), (220, B + 250), (345, XH)])], sb=48)  # ꙋ
    put(0xA64C, raw[0x0460], sb=44, upper=True)  # Ꙍ
    put(0xA64D, raw[0x0461], sb=44)  # ꙍ
    put(0xA656, [line(80, CAP, 80, B), line(80, MID_CAP, 200, MID_CAP)] + shift(raw[0x0410], 180, 0), sb=40, upper=True)  # Ꙗ
    put(0xA657, [line(80, XH, 80, B), line(80, MID_XH, 180, MID_XH)] + shift(raw[0x0430], 160, 0), sb=40)  # ꙗ

    return g
