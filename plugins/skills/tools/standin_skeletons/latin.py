"""Geometric single-line skeleton glyphs for Latin (all 198 base/extended letters)."""

from __future__ import annotations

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
    flip_y,
    line,
    oval,
    poly,
    rotate,
    scale,
    shift,
)

GlyphSpec = tuple[list[SPath], list[SAnchor], float | None]


def _glyph(
    paths: list[SPath],
    sb: float = SB,
    upper: bool = False,
    min_w: float = 0.0,
) -> GlyphSpec:
    w, p = fit_paths(paths, sb_left=sb, sb_right=sb, min_width=min_w)
    x0, y0, x1, y1 = bbox(p)
    cx = round((x0 + x1) / 2.0)
    top_y = 700.0 if upper else 500.0
    anchors = [SAnchor("top", cx, top_y), SAnchor("bottom", cx, 0.0)]
    return (p, anchors, w)


def _mod(base_paths: list[SPath], sx: float = 0.62, sy: float = 0.62, dy: float = 280.0) -> GlyphSpec:
    x0, y0, x1, y1 = bbox(base_paths)
    p = scale(base_paths, sx, sy, cx=x0, cy=B, stroke_width=STROKE * 0.78)
    p = shift(p, 0.0, dy)
    return _glyph(p, sb=40, upper=True)


def _pair(p1: list[SPath], p2: list[SPath], gap: float = 120.0, upper: bool = False) -> GlyphSpec:
    x0_1, _, x1_1, _ = bbox(p1)
    x0_2, _, _, _ = bbox(p2)
    dx = (x1_1 + gap) - x0_2
    return _glyph(p1 + shift(p2, dx, 0.0), sb=48, upper=upper)


def build_latin() -> dict[int, GlyphSpec]:
    g: dict[int, GlyphSpec] = {}
    raw: dict[int, list[SPath]] = {}

    def put(cp: int, paths: list[SPath], sb: float = SB, upper: bool = False) -> None:
        raw[cp] = paths
        g[cp] = _glyph(paths, sb=sb, upper=upper)

    # ── Uppercase A–Z ────────────────────────────────────────────────────────
    put(0x0041, [poly([(40, B), (255, CAP), (470, B)]), line(120, B + 190, 390, B + 190)], sb=40, upper=True)  # A
    put(0x0042, [
        line(80, B, 80, CAP),
        chain(line(80, CAP, 240, CAP), arc(240, CAP - 145, 145, 145, 90, -90), line(240, CAP - 290, 80, CAP - 290)),
        chain(line(80, CAP - 290, 265, CAP - 290), arc(265, B + 157, 157, 157, 90, -90), line(265, B, 80, B)),
    ], upper=True)  # B
    put(0x0043, [arc(300, MID_CAP, 250, (CAP - B) / 2 + OV, 45, 315)], sb=48, upper=True)  # C
    put(0x0044, [
        line(80, B, 80, CAP),
        chain(line(80, CAP, 215, CAP), arc(215, MID_CAP, 250, (CAP - B) / 2, 90, -90), line(215, B, 80, B)),
    ], upper=True)  # D
    put(0x0045, [
        poly([(390, CAP), (80, CAP), (80, B), (390, B)]),
        line(80, MID_CAP + 15, 340, MID_CAP + 15),
    ], upper=True)  # E
    put(0x0046, [
        poly([(380, CAP), (80, CAP), (80, B)]),
        line(80, MID_CAP + 15, 330, MID_CAP + 15),
    ], upper=True)  # F
    put(0x0047, [
        arc(305, MID_CAP, 260, (CAP - B) / 2 + OV, 42, 345),
        poly([(320, MID_CAP - 10), (555, MID_CAP - 10), (555, B)]),
    ], sb=48, upper=True)  # G
    put(0x0048, [line(80, B, 80, CAP), line(440, B, 440, CAP), line(80, MID_CAP + 10, 440, MID_CAP + 10)], upper=True)  # H
    put(0x0049, [line(80, B, 80, CAP)], sb=72, upper=True)  # I
    put(0x004A, [chain(line(320, CAP, 320, B + 155), arc(190, B + 155, 130, 155 + OV, 0, -165))], upper=True)  # J
    put(0x004B, [line(80, B, 80, CAP), line(420, CAP, 80, MID_CAP - 20), line(185, MID_CAP + 65, 435, B)], upper=True)  # K
    put(0x004C, [poly([(80, CAP), (80, B), (370, B)])], upper=True)  # L
    put(0x004D, [poly([(80, B), (80, CAP), (310, B + 140), (540, CAP), (540, B)])], upper=True)  # M
    put(0x004E, [poly([(80, B), (80, CAP), (440, B), (440, CAP)])], upper=True)  # N
    put(0x004F, [oval(305, MID_CAP, 265, (CAP - B) / 2 + OV)], sb=48, upper=True)  # O
    put(0x0050, [
        line(80, B, 80, CAP),
        chain(line(80, CAP, 250, CAP), arc(250, CAP - 170, 165, 170, 90, -90), line(250, CAP - 340, 80, CAP - 340)),
    ], upper=True)  # P
    put(0x0051, [oval(305, MID_CAP, 265, (CAP - B) / 2 + OV), line(360, B + 140, 560, B - 50)], sb=48, upper=True)  # Q
    put(0x0052, [
        line(80, B, 80, CAP),
        chain(line(80, CAP, 250, CAP), arc(250, CAP - 165, 165, 165, 90, -90), line(250, CAP - 330, 80, CAP - 330)),
        line(265, CAP - 330, 425, B),
    ], upper=True)  # R
    put(0x0053, [
        arc(225, CAP - 145, 155, 145 + OV, 32, 262),
        arc(225, B + 160, 170, 160 + OV, 82, -152),
    ], sb=48, upper=True)  # S
    put(0x0054, [line(40, CAP, 440, CAP), line(240, CAP, 240, B)], sb=40, upper=True)  # T
    put(0x0055, [chain(line(80, CAP, 80, B + 205), arc(260, B + 205, 180, 205 + OV, 180, 360), line(440, B + 205, 440, CAP))], upper=True)  # U
    put(0x0056, [poly([(40, CAP), (255, B), (470, CAP)])], sb=40, upper=True)  # V
    put(0x0057, [poly([(40, CAP), (175, B), (330, CAP - 120), (485, B), (620, CAP)])], sb=40, upper=True)  # W
    put(0x0058, [line(50, CAP, 430, B), line(430, CAP, 50, B)], sb=44, upper=True)  # X
    put(0x0059, [poly([(45, CAP), (245, MID_CAP), (445, CAP)]), line(245, MID_CAP, 245, B)], sb=40, upper=True)  # Y
    put(0x005A, [poly([(60, CAP), (420, CAP), (60, B), (420, B)])], sb=48, upper=True)  # Z

    # ── Lowercase a–z (super-geometric, classical non-futuristic proportions) ─
    RX = 188.0  # circular bowl horizontal radius
    RY = (XH - B) / 2.0 + OV  # 214.0
    put(0x0061, [oval(230, MID_XH, RX, RY), line(230 + RX, XH, 230 + RX, B)])  # a (single-story geometric)
    put(0x0062, [line(80, ASC, 80, B), oval(80 + RX, MID_XH, RX, RY)])  # b
    put(0x0063, [arc(250, MID_XH, RX, RY, 45, 315)], sb=48)  # c
    put(0x0064, [oval(230, MID_XH, RX, RY), line(230 + RX, ASC, 230 + RX, B)])  # d
    put(0x0065, [
        arc(240, MID_XH, RX, RY, 0, 322),
        line(240 - RX, MID_XH, 240 + RX, MID_XH),
    ], sb=48)  # e
    put(0x0066, [
        chain(arc(225, ASC - 115, 105, 115, 70, 180), line(120, ASC - 115, 120, B)),
        line(40, XH, 250, XH),
    ], sb=44)  # f
    put(0x0067, [
        oval(230, MID_XH, RX, RY),
        chain(line(230 + RX, XH, 230 + RX, DESC + 135), arc(230, DESC + 135, RX, 135 + OV, 0, -155)),
    ])  # g
    put(0x0068, [line(80, ASC, 80, B), chain(arc(245, XH - 155, 165, 155 + OV, 180, 0), line(410, XH - 155, 410, B))])  # h
    put(0x0069, [line(80, XH, 80, B), dot(80, CAP + 15)], sb=72)  # i
    put(0x006A, [chain(line(180, XH, 180, DESC + 115), arc(80, DESC + 115, 100, 115 + OV, 0, -145)), dot(180, CAP + 15)], sb=56)  # j
    put(0x006B, [line(80, ASC, 80, B), line(370, XH, 80, MID_XH - 20), line(175, MID_XH + 50, 390, B)])  # k
    put(0x006C, [line(80, ASC, 80, B)], sb=72)  # l
    put(0x006D, [
        line(80, XH, 80, B),
        chain(arc(225, XH - 145, 145, 145 + OV, 180, 0), line(370, XH - 145, 370, B)),
        chain(arc(515, XH - 145, 145, 145 + OV, 180, 0), line(660, XH - 145, 660, B)),
    ])  # m
    put(0x006E, [line(80, XH, 80, B), chain(arc(245, XH - 155, 165, 155 + OV, 180, 0), line(410, XH - 155, 410, B))])  # n
    put(0x006F, [oval(240, MID_XH, RX + 8, RY)], sb=48)  # o
    put(0x0070, [line(80, XH, 80, DESC), oval(80 + RX, MID_XH, RX, RY)])  # p
    put(0x0071, [oval(230, MID_XH, RX, RY), line(230 + RX, XH, 230 + RX, DESC)])  # q
    put(0x0072, [line(80, XH, 80, B), arc(215, XH - 145, 135, 145 + OV, 180, 75)], sb=56)  # r
    put(0x0073, [
        arc(200, XH - 95, 125, 95 + OV, 32, 260),
        arc(200, B + 105, 138, 105 + OV, 80, -155),
    ], sb=48)  # s
    put(0x0074, [
        chain(line(150, CAP + 10, 150, B + 110), arc(255, B + 110, 105, 110 + OV, 180, 285)),
        line(40, XH, 290, XH),
    ], sb=44)  # t
    put(0x0075, [chain(line(80, XH, 80, B + 155), arc(245, B + 155, 165, 155 + OV, 180, 360), line(410, B + 155, 410, XH)), line(410, XH, 410, B)])  # u
    put(0x0076, [poly([(50, XH), (225, B), (400, XH)])], sb=44)  # v
    put(0x0077, [poly([(40, XH), (155, B), (290, XH - 70), (425, B), (540, XH)])], sb=40)  # w
    put(0x0078, [line(60, XH, 380, B), line(380, XH, 60, B)], sb=44)  # x
    put(0x0079, [poly([(50, XH), (225, B + 10), (400, XH)]), line(225, B + 10, 145, DESC)], sb=44)  # y
    put(0x007A, [poly([(60, XH), (370, XH), (60, B), (370, B)])], sb=48)  # z

    # ── Extended Latin (Pan-European, Vietnamese, African, IPA, Modifiers) ───
    put(0x0131, [line(80, XH, 80, B)], sb=72)  # ı dotless i
    put(0x0237, [chain(line(180, XH, 180, DESC + 115), arc(80, DESC + 115, 100, 115 + OV, 0, -145))], sb=56)  # ȷ dotless j
    put(0x00C6, [
        poly([(40, B), (265, CAP), (265, B)]),
        line(110, B + 190, 265, B + 190),
        poly([(545, CAP), (265, CAP), (265, B), (545, B)]),
        line(265, MID_CAP + 15, 505, MID_CAP + 15),
    ], sb=40, upper=True)  # Æ
    put(0x00E6, [
        oval(215, MID_XH, 165, RY),
        arc(530, MID_XH, 165, RY, 0, 322),
        line(365, MID_XH, 695, MID_XH),
    ], sb=44)  # æ
    put(0x0152, [
        arc(290, MID_CAP, 240, (CAP - B) / 2 + OV, 75, 285),
        poly([(610, CAP), (340, CAP), (340, B), (610, B)]),
        line(340, MID_CAP + 15, 570, MID_CAP + 15),
    ], sb=44, upper=True)  # Œ
    put(0x0153, [
        oval(220, MID_XH, 168, RY),
        arc(540, MID_XH, 168, RY, 0, 322),
        line(372, MID_XH, 708, MID_XH),
    ], sb=44)  # œ
    put(0x00D0, raw[0x0044] + [line(10, MID_CAP + 15, 220, MID_CAP + 15)], upper=True)  # Ð
    put(0x0110, raw[0x0044] + [line(10, MID_CAP + 15, 220, MID_CAP + 15)], upper=True)  # Đ
    put(0x0189, raw[0x0044] + [line(10, MID_CAP + 15, 220, MID_CAP + 15)], upper=True)  # Ɖ
    put(0x0111, raw[0x0064] + [line(320, CAP - 40, 520, CAP - 40)])  # đ
    put(0x00F0, [
        oval(240, MID_XH, RX, RY),
        cubic((240 + RX, MID_XH), (240 + RX, CAP - 40), (240, ASC - 20), (105, ASC - 35)),
        line(150, CAP - 10, 340, ASC - 65),
    ])  # ð
    put(0x00D8, raw[0x004F] + [line(90, B - 50, 520, CAP + 50)], sb=48, upper=True)  # Ø
    put(0x00F8, raw[0x006F] + [line(75, B - 50, 405, XH + 50)], sb=48)  # ø
    put(0x00DE, [
        line(80, B, 80, CAP),
        chain(line(80, CAP - 110, 240, CAP - 110), arc(240, MID_CAP, 155, 160, 90, -90), line(240, B + 110, 80, B + 110)),
    ], upper=True)  # Þ
    put(0x00FE, [line(80, ASC, 80, DESC), oval(80 + RX, MID_XH, RX, RY)])  # þ
    put(0x00DF, [
        line(80, B, 80, ASC - 135),
        arc(205, ASC - 135, 125, 135, 180, -35),
        arc(230, B + 165, 160, 165 + OV, 105, -135),
    ])  # ß
    put(0x1E9E, [
        line(80, B, 80, CAP - 150),
        arc(240, CAP - 150, 160, 150 + OV, 180, 0),
        line(400, CAP - 150, 290, MID_CAP + 40),
        arc(285, B + 160, 165, 160 + OV, 70, -110),
        line(285, B, 170, B),
    ], upper=True)  # ẞ
    put(0x0126, raw[0x0048] + [line(20, CAP - 140, 500, CAP - 140)], upper=True)  # Ħ
    put(0x0127, raw[0x0068] + [line(20, CAP - 40, 240, CAP - 40)])  # ħ
    put(0x013F, raw[0x004C] + [dot(260, MID_CAP)], upper=True)  # Ŀ
    put(0x0140, raw[0x006C] + [dot(240, MID_XH)], sb=56)  # ŀ
    put(0x0141, raw[0x004C] + [line(10, MID_CAP - 40, 210, MID_CAP + 100)], upper=True)  # Ł
    put(0x0142, raw[0x006C] + [line(10, MID_XH + 40, 190, MID_XH + 160)], sb=56)  # ł
    put(0x014A, raw[0x004E] + [chain(line(440, B, 440, DESC + 90), arc(350, DESC + 90, 90, 90, 0, -155))], upper=True)  # Ŋ
    put(0x014B, raw[0x006E] + [chain(line(410, B, 410, DESC + 95), arc(315, DESC + 95, 95, 95, 0, -155))])  # ŋ
    put(0x0166, raw[0x0054] + [line(110, MID_CAP, 370, MID_CAP)], sb=40, upper=True)  # Ŧ
    put(0x0167, raw[0x0074] + [line(40, MID_XH, 280, MID_XH)], sb=44)  # ŧ

    # Digraphs Ĳ ĳ Ǆ ǅ ǆ Ǉ ǈ ǉ Ǌ ǋ ǌ
    g[0x0132] = _pair(raw[0x0049], raw[0x004A], gap=130, upper=True)
    g[0x0133] = _pair(raw[0x0069], raw[0x006A], gap=120)
    g[0x01C4] = _pair(raw[0x0044], raw[0x005A] + [poly([(140, CAP + 190), (240, CAP + 100), (340, CAP + 190)])], gap=130, upper=True)
    g[0x01C5] = _pair(raw[0x0044], raw[0x007A] + [poly([(120, XH + 190), (215, XH + 100), (310, XH + 190)])], gap=130, upper=True)
    g[0x01C6] = _pair(raw[0x0064], raw[0x007A] + [poly([(120, XH + 190), (215, XH + 100), (310, XH + 190)])], gap=130)
    g[0x01C7] = _pair(raw[0x004C], raw[0x004A], gap=110, upper=True)
    g[0x01C8] = _pair(raw[0x004C], raw[0x006A], gap=110, upper=True)
    g[0x01C9] = _pair(raw[0x006C], raw[0x006A], gap=110)
    g[0x01CA] = _pair(raw[0x004E], raw[0x004A], gap=120, upper=True)
    g[0x01CB] = _pair(raw[0x004E], raw[0x006A], gap=120, upper=True)
    g[0x01CC] = _pair(raw[0x006E], raw[0x006A], gap=120)

    # African, IPA & Pan-Latin extensions
    put(0x0181, raw[0x0042] + [arc(80 - 95, CAP, 95, 90, 0, 180)], upper=True)  # Ɓ
    put(0x0253, raw[0x0062] + [arc(80 + 95, ASC, 95, 85, 180, 0)])  # ɓ
    put(0x0186, flip_x(raw[0x0043], 300), sb=48, upper=True)  # Ɔ
    put(0x0254, flip_x(raw[0x0063], 250), sb=48)  # ɔ
    put(0x0187, raw[0x0043] + [arc(480, CAP - 70, 75, 75, 130, -30)], sb=48, upper=True)  # Ƈ
    put(0x0188, raw[0x0063] + [arc(390, XH - 55, 65, 65, 130, -30)], sb=48)  # ƈ
    put(0x018A, raw[0x0044] + [arc(80 - 95, CAP, 95, 90, 0, 180)], upper=True)  # Ɗ
    put(0x0256, raw[0x0064] + [arc(230 + RX + 90, B, 90, 110, 180, 325)])  # ɖ
    put(0x0257, raw[0x0064] + [arc(230 + RX + 95, ASC, 95, 85, 180, 0)])  # ɗ
    put(0x018E, flip_x(raw[0x0045], 235), upper=True)  # Ǝ
    put(0x01DD, rotate(raw[0x0065], 180, 240, MID_XH), sb=48)  # ǝ
    put(0x018F, [
        arc(290, MID_CAP, 245, (CAP - B) / 2 + OV, 180, 502),
        line(290 - 245, MID_CAP, 290 + 245, MID_CAP),
    ], sb=48, upper=True)  # Ə
    put(0x0259, rotate(raw[0x0065], 180, 240, MID_XH), sb=48)  # ə
    put(0x0190, [arc(225, CAP - 145, 155, 145 + OV, 35, 270), arc(225, B + 160, 168, 160 + OV, 90, 325)], sb=48, upper=True)  # Ɛ
    put(0x025B, [arc(200, XH - 95, 130, 95 + OV, 35, 270), arc(200, B + 105, 140, 105 + OV, 90, 325)], sb=48)  # ɛ
    put(0x0191, raw[0x0046] + [arc(80 - 80, B, 80, 110, 0, -155)], upper=True)  # Ƒ
    put(0x0192, [
        chain(arc(285, ASC - 105, 100, 105, 45, 180), line(185, ASC - 105, 155, DESC + 105), arc(55, DESC + 105, 100, 105, 0, -135)),
        line(65, XH, 305, XH),
    ], sb=44)  # ƒ
    put(0x0193, raw[0x0047] + [arc(555 + 75, CAP - 85, 75, 75, 180, 0)], sb=48, upper=True)  # Ɠ
    put(0x0260, raw[0x0067] + [arc(230 + RX + 85, XH + 45, 85, 80, 180, 0)])  # ɠ
    put(0x0194, [poly([(45, CAP), (245, B + 140), (445, CAP)]), line(245, B + 140, 245, DESC)], sb=40, upper=True)  # Ɣ
    put(0x0263, [poly([(45, XH), (220, B + 60), (395, XH)]), line(220, B + 60, 220, DESC)], sb=44)  # ɣ
    put(0x0196, [chain(line(180, CAP, 180, B + 140), arc(290, B + 140, 110, 140 + OV, 180, 315))], sb=60, upper=True)  # Ɩ
    put(0x0269, [chain(line(150, XH, 150, B + 105), arc(245, B + 105, 95, 105 + OV, 180, 315))], sb=60)  # ɩ
    put(0x0197, raw[0x0049] + [line(-20, MID_CAP, 180, MID_CAP)], sb=56, upper=True)  # Ɨ
    put(0x0268, raw[0x0069] + [line(-10, MID_XH, 170, MID_XH)], sb=56)  # ɨ
    put(0x0198, raw[0x004B] + [arc(420 + 70, CAP - 55, 70, 70, 180, 0)], upper=True)  # Ƙ
    put(0x0199, raw[0x006B] + [arc(370 + 65, XH - 45, 65, 65, 180, 0)])  # ƙ
    put(0x019A, raw[0x006C] + [line(-10, MID_XH, 170, MID_XH)], sb=56)  # ƚ
    put(0x019B, [line(60, B, 260, ASC), line(390, B, 195, XH), line(120, CAP - 30, 320, CAP - 30)], sb=48)  # ƛ
    put(0x019D, raw[0x004E] + [chain(line(80, B, 80, DESC + 90), arc(-10, DESC + 90, 90, 90, 0, -155))], upper=True)  # Ɲ
    put(0x0272, raw[0x006E] + [chain(line(80, B, 80, DESC + 95), arc(-15, DESC + 95, 95, 95, 0, -155))])  # ɲ
    put(0x01A4, raw[0x0050] + [arc(80 - 85, CAP, 85, 85, 0, 180)], upper=True)  # Ƥ
    put(0x01A5, raw[0x0070] + [arc(80 - 80, XH, 80, 80, 0, 180)])  # ƥ
    put(0x01A9, [poly([(420, CAP), (60, CAP), (260, MID_CAP), (60, B), (420, B)])], sb=48, upper=True)  # Ʃ
    put(0x0283, [
        chain(arc(265, ASC - 105, 95, 105, 45, 180), line(170, ASC - 105, 170, DESC + 105), arc(75, DESC + 105, 95, 105, 0, -135)),
    ], sb=52)  # ʃ
    put(0x01AC, raw[0x0054] + [arc(40 - 70, CAP, 70, 85, 0, 180)], sb=40, upper=True)  # Ƭ
    put(0x01AD, raw[0x0074] + [arc(150 + 80, CAP + 10, 80, 80, 180, 0)], sb=44)  # ƭ
    put(0x01B1, [
        chain(arc(115, CAP - 100, 90, 100, 120, 0), line(205, CAP - 100, 205, B + 170), arc(340, B + 170, 135, 170 + OV, 180, 360), line(475, B + 170, 475, CAP - 100), arc(565, CAP - 100, 90, 100, 180, 60)),
    ], sb=44, upper=True)  # Ʊ
    put(0x028A, [
        chain(arc(105, XH - 70, 70, 70, 120, 0), line(175, XH - 70, 175, B + 135), arc(285, B + 135, 110, 135 + OV, 180, 360), line(395, B + 135, 395, XH - 70), arc(465, XH - 70, 70, 70, 180, 60)),
    ], sb=44)  # ʊ
    put(0x01B2, [
        chain(arc(110, CAP - 120, 90, 120, 150, 0), line(200, CAP - 120, 200, B + 190), arc(330, B + 190, 130, 190 + OV, 180, 360), line(460, B + 190, 460, CAP)),
    ], sb=44, upper=True)  # Ʋ
    put(0x028B, [
        chain(arc(105, XH - 80, 70, 80, 150, 0), line(175, XH - 80, 175, B + 140), arc(285, B + 140, 110, 140 + OV, 180, 360), line(395, B + 140, 395, XH)),
    ], sb=44)  # ʋ
    put(0x01B3, raw[0x0059] + [arc(445 + 75, CAP - 45, 75, 75, 180, 0)], sb=40, upper=True)  # Ƴ
    put(0x01B4, raw[0x0079] + [arc(400 + 65, XH - 40, 65, 65, 180, 0)], sb=44)  # ƴ
    put(0x01B7, [
        poly([(70, CAP), (390, CAP), (195, MID_CAP + 40)]),
        arc(225, B + 165, 165, 165 + OV, 90, -155),
    ], sb=48, upper=True)  # Ʒ
    put(0x0292, [
        poly([(65, XH), (350, XH), (175, MID_XH + 25)]),
        arc(210, DESC + 180, 160, 180 + OV, 90, -155),
    ], sb=48)  # ʒ
    put(0x01C0, [line(120, CAP + 30, 120, DESC + 30)], sb=72, upper=True)  # ǀ
    put(0x01C1, [line(100, CAP + 30, 100, DESC + 30), line(280, CAP + 30, 280, DESC + 30)], sb=64, upper=True)  # ǁ
    put(0x01C2, [
        line(200, CAP + 30, 200, DESC + 30),
        line(60, MID_CAP + 80, 340, MID_CAP + 80),
        line(60, MID_CAP - 80, 340, MID_CAP - 80),
    ], sb=52, upper=True)  # ǂ
    put(0x01C3, [line(120, CAP, 120, B + 200), dot(120, B)], sb=72, upper=True)  # ǃ
    put(0x01E4, raw[0x0047] + [line(380, B + 150, 620, B + 150)], sb=48, upper=True)  # Ǥ
    put(0x01E5, raw[0x0067] + [line(270, DESC + 150, 510, DESC + 150)])  # ǥ
    put(0x0222, [oval(230, B + 170, 180, 170 + OV), poly([(90, CAP), (230, B + 340), (370, CAP)])], sb=48, upper=True)  # Ȣ
    put(0x0223, [oval(210, B + 130, 145, 130 + OV), poly([(100, XH), (210, B + 260), (320, XH)])], sb=48)  # ȣ
    put(0x023A, raw[0x0041] + [line(60, B - 40, 450, CAP + 40)], sb=40, upper=True)  # Ⱥ
    put(0x2C65, raw[0x0061] + [line(60, B - 40, 420, XH + 40)])  # ⱥ
    put(0x023D, raw[0x004C] + [line(20, MID_CAP, 250, MID_CAP)], upper=True)  # Ƚ
    put(0x0244, raw[0x0055] + [line(10, MID_CAP, 510, MID_CAP)], upper=True)  # Ʉ
    put(0x0289, raw[0x0075] + [line(10, MID_XH, 480, MID_XH)])  # ʉ
    put(0x0245, [poly([(40, B), (255, CAP), (470, B)])], sb=40, upper=True)  # Ʌ
    put(0x028C, [poly([(50, B), (225, XH), (400, B)])], sb=44)  # ʌ
    put(0x0246, raw[0x0045] + [line(90, B - 40, 390, CAP + 40)], upper=True)  # Ɇ
    put(0x0247, raw[0x0065] + [line(80, B - 40, 390, XH + 40)], sb=48)  # ɇ
    put(0x0248, raw[0x004A] + [line(210, MID_CAP, 430, MID_CAP)], upper=True)  # Ɉ
    put(0x0249, raw[0x006A] + [line(80, MID_XH, 280, MID_XH)], sb=56)  # ɉ
    put(0x024C, raw[0x0052] + [line(10, CAP - 170, 210, CAP - 170)], upper=True)  # Ɍ
    put(0x024D, raw[0x0072] + [line(10, MID_XH, 220, MID_XH)], sb=56)  # ɍ
    put(0x0251, raw[0x0061])  # ɑ
    put(0x2C6D, [oval(255, MID_CAP, 210, (CAP - B) / 2 + OV), line(465, CAP, 465, B)], sb=48, upper=True)  # Ɑ
    put(0x0266, raw[0x0068] + [arc(80 + 85, ASC, 85, 85, 180, 0)])  # ɦ
    put(0x026A, [line(160, B, 160, XH), line(75, XH, 245, XH), line(75, B, 245, B)], sb=56)  # ɪ
    put(0x026C, raw[0x006C] + [arc(80 + 95, MID_XH, 95, 95, 180, -45)], sb=56)  # ɬ
    put(0x0280, [
        line(80, B, 80, XH),
        chain(line(80, XH, 220, XH), arc(220, XH - 110, 115, 110, 90, -90), line(220, XH - 220, 80, XH - 220)),
        line(230, XH - 220, 355, B),
    ])  # ʀ
    put(0x0294, [
        chain(arc(195, CAP - 135, 135, 135 + OV, 165, -45), cubic((295, CAP - 230), (195, CAP - 310), (195, B + 160), (195, B))),
    ], sb=52, upper=True)  # ʔ
    put(0x0295, flip_x(raw[0x0294], 195), sb=52, upper=True)  # ʕ
    put(0x2C72, raw[0x0057] + [arc(620 + 70, CAP - 45, 70, 70, 180, 0)], sb=40, upper=True)  # Ⱳ
    put(0x2C73, raw[0x0077] + [arc(540 + 65, XH - 40, 65, 65, 180, 0)], sb=40)  # ⱳ
    put(0xA78B, [line(120, B, 120, CAP)], sb=72, upper=True)  # Ꞌ saltillo
    put(0xA78C, [line(120, XH - 50, 120, CAP)], sb=72)  # ꞌ
    put(0xA7AA, raw[0x0048] + [arc(80 + 85, CAP, 85, 85, 180, 0)], upper=True)  # Ɦ
    put(0xA7AD, raw[0x004C] + [line(10, MID_CAP, 240, MID_CAP)], upper=True)  # Ɬ
    put(0xA7AE, [line(180, B, 180, CAP), line(80, CAP, 280, CAP), line(80, B, 280, B)], sb=56, upper=True)  # Ɪ
    put(0xA7B3, raw[0x0058], sb=44, upper=True)  # Ꭓ Chi
    put(0xAB53, [line(50, XH, 380, DESC), line(380, XH, 50, DESC)], sb=44)  # ꭓ chi

    # Greek letters referenced in Latin catalog (Θ Λ Χ θ λ χ)
    put(0x0398, [oval(305, MID_CAP, 265, (CAP - B) / 2 + OV), line(120, MID_CAP, 490, MID_CAP)], sb=48, upper=True)
    put(0x039B, [poly([(40, B), (255, CAP), (470, B)])], sb=40, upper=True)
    put(0x03A7, raw[0x0058], sb=44, upper=True)
    put(0x03B8, [oval(230, MID_CAP, 180, (CAP - B) / 2 + OV), line(80, MID_CAP, 380, MID_CAP)], sb=48)
    put(0x03BB, [line(60, B, 260, ASC), line(390, B, 195, XH)], sb=48)
    put(0x03C7, [line(50, XH, 380, DESC), line(380, XH, 50, DESC)], sb=44)

    # Modifier / superscript letters
    g[0x02B0] = _mod(raw[0x0068])  # ʰ
    g[0x02B7] = _mod(raw[0x0077])  # ʷ
    g[0x02B8] = _mod(raw[0x0079])  # ʸ
    g[0x02B9] = _glyph([line(150, CAP + 10, 95, CAP - 155)], sb=64, upper=True)  # ʹ
    g[0x02BB] = _glyph([poly([(135, CAP), (90, CAP - 110), (90, CAP - 145)])], sb=68, upper=True)  # ʻ
    g[0x02BC] = _glyph([poly([(135, CAP), (135, CAP - 35), (90, CAP - 145)])], sb=68, upper=True)  # ʼ
    g[0x02C6] = _glyph([poly([(80, CAP - 170), (210, CAP), (340, CAP - 170)])], sb=56, upper=True)  # ˆ
    g[0x1D43] = _mod(raw[0x0061])  # ᵃ
    g[0x1D49] = _mod(raw[0x0065])  # ᵉ
    g[0x1D4B] = _mod(raw[0x025B])  # ᵋ
    g[0x1D52] = _mod(raw[0x006F])  # ᵒ
    g[0x1D53] = _mod(raw[0x0254])  # ᵓ
    g[0x1D58] = _mod(raw[0x0075])  # ᵘ
    g[0x1DA4] = _mod(raw[0x0268])  # ᶤ
    g[0x1DB6] = _mod(raw[0x0289])  # ᶶ
    g[0x1DBB] = _mod(raw[0x007A])  # ᶻ
    g[0x1DBF] = _mod(raw[0x03B8])  # ᶿ
    g[0x2071] = _mod(raw[0x0069])  # ⁱ
    g[0x207F] = _mod(raw[0x006E])  # ⁿ

    return g
