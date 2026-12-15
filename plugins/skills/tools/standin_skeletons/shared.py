"""Shared geometric skeleton glyphs: numerals, punctuation, symbols, and marks."""

from __future__ import annotations

import math
from typing import Callable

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

# Each builder returns (paths, anchors, width_override_or_None)
GlyphSpec = tuple[list[SPath], list[SAnchor], float | None]


def _regular(paths: list[SPath], sb: float = SB, min_w: float = 0.0) -> GlyphSpec:
    w, p = fit_paths(paths, sb_left=sb, sb_right=sb, min_width=min_w)
    return (p, [], w)


def _mark(
    paths: list[SPath],
    anchors: list[SAnchor],
) -> GlyphSpec:
    return (paths, anchors, 0.0)


def build_shared() -> dict[int, GlyphSpec]:
    g: dict[int, GlyphSpec] = {}

    # ── ASCII Digits 0–9 ─────────────────────────────────────────────────────
    # Uniform geometric proportions, cap height, tabular-ish feel (~560 advance)
    g[0x0030] = _regular([oval(220, MID_CAP, 195, (CAP - B) / 2 + OV)], sb=52)  # 0
    g[0x0031] = _regular([poly([(100, CAP - 110), (220, CAP), (220, B)]), line(100, B, 340, B)], sb=64)  # 1
    g[0x0032] = _regular([
        chain(
            arc(210, CAP - 155, 165, 155 + OV, 170, -35),
            poly([(345, CAP - 245), (50, B), (380, B)]),
        )
    ], sb=52)  # 2
    g[0x0033] = _regular([
        arc(200, CAP - 145, 160, 145 + OV, 155, -90),
        arc(205, B + 160, 175, 160 + OV, 90, -160),
    ], sb=52)  # 3
    g[0x0034] = _regular([
        poly([(310, B), (310, CAP), (50, B + 185), (390, B + 185)])
    ], sb=48)  # 4
    g[0x0035] = _regular([
        poly([(355, CAP), (90, CAP), (75, MID_CAP + 35)]),
        arc(210, B + 185, 170, 185 + OV, 115, -155),
    ], sb=52)  # 5
    g[0x0036] = _regular([
        arc(215, B + 185, 175, 185 + OV, 0, 360, closed=True),
        cubic((40, B + 185), (40, CAP - 40), (160, CAP + OV), (335, CAP - 30)),
    ], sb=52)  # 6
    g[0x0037] = _regular([poly([(50, CAP), (370, CAP), (145, B)])], sb=52)  # 7
    g[0x0038] = _regular([
        oval(210, CAP - 145, 145, 145 + OV),
        oval(210, B + 160, 168, 160 + OV),
    ], sb=52)  # 8
    g[0x0039] = _regular([
        oval(215, CAP - 185, 175, 185 + OV),
        cubic((390, CAP - 185), (390, B + 40), (270, B - OV), (95, B + 30)),
    ], sb=52)  # 9

    # ── Arabic-Indic Digits (0x0660–0x0669) & Extended (0x06F0–0x06F9) ──────
    g[0x0660] = _regular([dot(160, MID_CAP, width=STROKE * 1.2)], sb=90)
    g[0x0661] = _regular([line(160, CAP, 160, B)], sb=90)
    g[0x0662] = _regular([
        chain(arc(225, CAP - 90, 125, 90, 0, -180), line(100, CAP - 90, 100, B))
    ], sb=60)
    g[0x0663] = _regular([
        arc(300, CAP - 85, 80, 85, 0, -180),
        arc(140, CAP - 85, 80, 85, 0, -180),
        line(60, CAP - 85, 60, B),
    ], sb=56)
    g[0x0664] = _regular([
        arc(210, CAP - 135, 145, 135, 35, 250),
        arc(210, B + 150, 155, 150, 120, 325),
    ], sb=56)
    g[0x0665] = _regular([oval(210, MID_CAP, 170, 210)], sb=56)
    g[0x0666] = _regular([poly([(70, CAP), (320, CAP), (320, B)])], sb=60)
    g[0x0667] = _regular([poly([(60, CAP), (210, B), (360, CAP)])], sb=56)
    g[0x0668] = _regular([poly([(60, B), (210, CAP), (360, B)])], sb=56)
    g[0x0669] = _regular([
        oval(195, CAP - 150, 140, 145),
        line(335, CAP - 150, 335, B),
    ], sb=56)
    # Extended Arabic-Indic (Persian/Urdu): 0,1,2,3,7,8,9 share shapes; 4,5,6 differ
    for off in (0, 1, 2, 3, 7, 8, 9):
        g[0x06F0 + off] = g[0x0660 + off]
    g[0x06F4] = _regular([
        cubic((320, CAP), (160, CAP - 80), (70, MID_CAP + 40), (70, MID_CAP - 30)),
        cubic((70, MID_CAP - 30), (70, B + 120), (200, B + 140), (330, B + 160)),
        line(240, B + 145, 240, B),
    ], sb=56)
    g[0x06F5] = _regular([
        cubic((210, CAP - 40), (60, MID_CAP + 40), (45, B + 60), (140, B)),
        cubic((140, B), (210, B - 10), (210, B + 90), (210, B + 120)),
        cubic((210, B + 120), (210, B + 90), (210, B - 10), (280, B)),
        cubic((280, B), (375, B + 60), (360, MID_CAP + 40), (210, CAP - 40)),
    ], sb=52)
    g[0x06F6] = _regular([
        cubic((320, CAP), (160, CAP - 50), (70, MID_CAP + 60), (70, B + 170)),
        cubic((70, B + 170), (70, B + 30), (200, B), (310, B + 110)),
        cubic((310, B + 110), (340, B + 200), (220, B + 250), (140, B + 200)),
    ], sb=56)

    # ── Punctuation ──────────────────────────────────────────────────────────
    g[0x0021] = _regular([line(120, CAP, 120, B + 200), dot(120, B)], sb=72)  # !
    g[0x00A1] = _regular([dot(120, XH), line(120, XH - 200, 120, DESC)], sb=72)  # ¡
    g[0x0022] = _regular([line(100, CAP, 100, CAP - 170), line(260, CAP, 260, CAP - 170)], sb=64)  # "
    g[0x0027] = _regular([line(100, CAP, 100, CAP - 170)], sb=72)  # '
    g[0x0023] = _regular([
        line(150, B, 210, CAP), line(360, B, 420, CAP),
        line(70, MID_CAP + 100, 480, MID_CAP + 100),
        line(50, MID_CAP - 100, 460, MID_CAP - 100),
    ], sb=44)  # #
    g[0x0025] = _regular([
        line(90, B, 470, CAP),
        oval(140, CAP - 105, 85, 95),
        oval(420, B + 105, 85, 95),
    ], sb=48)  # %
    g[0x2030] = _regular([
        line(90, B, 470, CAP),
        oval(135, CAP - 105, 80, 90),
        oval(380, B + 100, 75, 85),
        oval(610, B + 100, 75, 85),
    ], sb=44)  # ‰
    g[0x0026] = _regular([
        arc(200, CAP - 125, 115, 120, -45, 225),
        cubic((115, CAP - 210), (350, B + 200), (390, B + 90), (440, B)),
        arc(205, B + 170, 165, 165, 130, 355),
    ], sb=48)  # &
    g[0x0028] = _regular([arc(240, MID_CAP, 160, 420, 125, 235)], sb=56)  # (
    g[0x0029] = _regular([arc(80, MID_CAP, 160, 420, -55, 55)], sb=56)  # )
    g[0x002A] = _regular([
        line(200, CAP + 20, 200, CAP - 240),
        line(88, CAP - 45, 312, CAP - 175),
        line(88, CAP - 175, 312, CAP - 45),
    ], sb=56)  # *
    g[0x002C] = _regular([poly([(140, B + 20), (140, B - 20), (95, B - 125)])], sb=68)  # ,
    g[0x002D] = _regular([line(80, MID_XH + 40, 320, MID_XH + 40)], sb=56)  # -
    g[0x2010] = g[0x002D]  # ‐
    g[0x00AD] = g[0x002D]  # soft hyphen
    g[0x2013] = _regular([line(80, MID_XH + 40, 460, MID_XH + 40)], sb=52)  # –
    g[0x2014] = _regular([line(80, MID_XH + 40, 740, MID_XH + 40)], sb=48)  # —
    g[0x002E] = _regular([dot(120, B)], sb=72)  # .
    g[0x00B7] = _regular([dot(120, MID_XH + 40)], sb=72)  # ·
    g[0x2022] = _regular([dot(160, MID_CAP, width=STROKE * 1.6)], sb=72)  # •
    g[0x2026] = _regular([dot(100, B), dot(310, B), dot(520, B)], sb=64)  # …
    g[0x002F] = _regular([line(80, B - 40, 320, CAP + 40)], sb=48)  # /
    g[0x005C] = _regular([line(80, CAP + 40, 320, B - 40)], sb=48)  # \
    g[0x003A] = _regular([dot(120, B), dot(120, XH - 50)], sb=72)  # :
    g[0x003B] = _regular([dot(140, XH - 50), poly([(140, B + 20), (140, B - 20), (95, B - 125)])], sb=68)  # ;
    g[0x003F] = _regular([
        chain(arc(200, CAP - 140, 145, 140 + OV, 165, -45), cubic((305, CAP - 240), (200, CAP - 320), (200, B + 260), (200, B + 200))),
        dot(200, B),
    ], sb=52)  # ?
    g[0x00BF] = _regular([
        dot(200, XH),
        chain(arc(200, DESC + 140, 145, 140 + OV, -15, -225), cubic((95, DESC + 240), (200, DESC + 320), (200, XH - 260), (200, XH - 200))),
    ], sb=52)  # ¿
    g[0x0040] = _regular([
        oval(330, MID_CAP - 10, 120, 130),
        line(450, MID_CAP + 120, 450, MID_CAP - 140),
        arc(330, MID_CAP, 275, 290, -40, 290),
    ], sb=48)  # @
    g[0x005B] = _regular([poly([(210, CAP + 60), (90, CAP + 60), (90, DESC), (210, DESC)])], sb=56)  # [
    g[0x005D] = _regular([poly([(90, CAP + 60), (210, CAP + 60), (210, DESC), (90, DESC)])], sb=56)  # ]
    g[0x005F] = _regular([line(60, DESC + 40, 480, DESC + 40)], sb=40)  # _
    g[0x007B] = _regular([
        cubic((220, CAP + 60), (140, CAP + 60), (140, MID_CAP + 60), (140, MID_CAP + 30)),
        cubic((140, MID_CAP + 30), (140, MID_CAP), (90, MID_CAP), (70, MID_CAP)),
        cubic((70, MID_CAP), (90, MID_CAP), (140, MID_CAP), (140, MID_CAP - 30)),
        cubic((140, MID_CAP - 30), (140, MID_CAP - 60), (140, DESC), (220, DESC)),
    ], sb=52)  # {
    g[0x007D] = _regular(flip_x(g[0x007B][0], 150), sb=52)  # }
    g[0x00A7] = _regular([
        arc(205, CAP - 110, 130, 110, 35, 240),
        cubic((140, CAP - 205), (345, MID_CAP + 30), (345, MID_CAP - 80), (205, B + 185)),
        arc(205, B + 110, 130, 110, 215, 420),
        cubic((270, B + 205), (65, MID_CAP - 30), (65, MID_CAP + 80), (205, CAP - 185)),
    ], sb=52)  # §
    g[0x00B6] = _regular([
        line(260, B, 260, CAP),
        line(380, B, 380, CAP),
        line(380, CAP, 200, CAP),
        arc(200, CAP - 150, 145, 150, 90, 270),
        line(200, CAP - 300, 260, CAP - 300),
    ], sb=52)  # ¶
    g[0x2039] = _regular([poly([(230, XH - 30), (90, MID_XH), (230, B + 30)])], sb=60)  # ‹
    g[0x203A] = _regular([poly([(90, XH - 30), (230, MID_XH), (90, B + 30)])], sb=60)  # ›
    g[0x00AB] = _regular([
        poly([(210, XH - 30), (80, MID_XH), (210, B + 30)]),
        poly([(370, XH - 30), (240, MID_XH), (370, B + 30)]),
    ], sb=52)  # «
    g[0x00BB] = _regular([
        poly([(80, XH - 30), (210, MID_XH), (80, B + 30)]),
        poly([(240, XH - 30), (370, MID_XH), (240, B + 30)]),
    ], sb=52)  # »
    g[0x2018] = _regular([poly([(135, CAP), (90, CAP - 110), (90, CAP - 145)])], sb=68)  # ‘
    g[0x2019] = _regular([poly([(135, CAP), (135, CAP - 35), (90, CAP - 145)])], sb=68)  # ’
    g[0x201A] = _regular([poly([(135, B + 20), (135, B - 15), (90, B - 125)])], sb=68)  # ‚
    g[0x201C] = _regular([
        poly([(135, CAP), (90, CAP - 110), (90, CAP - 145)]),
        poly([(295, CAP), (250, CAP - 110), (250, CAP - 145)]),
    ], sb=60)  # “
    g[0x201D] = _regular([
        poly([(135, CAP), (135, CAP - 35), (90, CAP - 145)]),
        poly([(295, CAP), (295, CAP - 35), (250, CAP - 145)]),
    ], sb=60)  # ”
    g[0x201E] = _regular([
        poly([(135, B + 20), (135, B - 15), (90, B - 125)]),
        poly([(295, B + 20), (295, B - 15), (250, B - 125)]),
    ], sb=60)  # „
    g[0x2032] = _regular([line(160, CAP + 20, 100, CAP - 170)], sb=64)  # ′
    g[0x2033] = _regular([line(160, CAP + 20, 100, CAP - 170), line(320, CAP + 20, 260, CAP - 170)], sb=56)  # ″

    # Arabic punctuation
    g[0x060C] = _regular([poly([(100, B + 125), (145, B + 20), (145, B - 20)])], sb=68)  # ،
    g[0x061B] = _regular([poly([(100, XH), (145, XH - 105), (145, XH - 140)]), dot(125, B)], sb=68)  # ؛
    g[0x061F] = _regular(flip_x(g[0x003F][0], 200), sb=52)  # ؟
    g[0x066A] = _regular([
        line(470, B, 90, CAP),
        dot(140, B + 100, width=STROKE * 1.1),
        dot(420, CAP - 100, width=STROKE * 1.1),
    ], sb=48)  # ٪
    g[0x066B] = _regular([line(150, B + 110, 90, B - 60)], sb=68)  # ٫
    g[0x066C] = _regular([poly([(100, B + 125), (145, B + 20)])], sb=68)  # ٬
    # Arabic five-pointed star ٭
    star_pts = []
    for i in range(5):
        a = math.radians(90 + i * 72)
        star_pts.append(line(200, MID_CAP, 200 + 130 * math.cos(a), MID_CAP + 130 * math.sin(a)))
    g[0x066D] = _regular(star_pts, sb=56)
    g[0xFD3E] = _regular([arc(250, MID_CAP, 150, 390, 120, 240), arc(210, MID_CAP, 100, 280, 130, 230)], sb=52)  # ﴾
    g[0xFD3F] = _regular(flip_x(g[0xFD3E][0], 200), sb=52)  # ﴿

    # ── Symbols & Currency ───────────────────────────────────────────────────
    g[0x002B] = _regular([line(60, MID_XH + 40, 420, MID_XH + 40), line(240, MID_XH + 220, 240, MID_XH - 140)], sb=52)  # +
    g[0x2212] = _regular([line(60, MID_XH + 40, 420, MID_XH + 40)], sb=52)  # −
    g[0x003D] = _regular([line(60, MID_XH + 120, 420, MID_XH + 120), line(60, MID_XH - 40, 420, MID_XH - 40)], sb=52)  # =
    g[0x00B1] = _regular([
        line(60, MID_XH + 100, 420, MID_XH + 100),
        line(240, MID_XH + 270, 240, MID_XH - 70),
        line(60, B + 30, 420, B + 30),
    ], sb=52)  # ±
    g[0x00D7] = _regular([line(90, B + 110, 370, B + 390), line(90, B + 390, 370, B + 110)], sb=56)  # ×
    g[0x00F7] = _regular([
        line(60, MID_XH + 40, 420, MID_XH + 40),
        dot(240, MID_XH + 210),
        dot(240, MID_XH - 130),
    ], sb=52)  # ÷
    g[0x2248] = _regular([
        cubic((60, MID_XH + 110), (160, MID_XH + 210), (320, MID_XH + 10), (420, MID_XH + 110)),
        cubic((60, MID_XH - 50), (160, MID_XH + 50), (320, MID_XH - 150), (420, MID_XH - 50)),
    ], sb=52)  # ≈
    g[0x005E] = _regular([poly([(80, CAP - 190), (220, CAP), (360, CAP - 190)])], sb=56)  # ^
    g[0x007C] = _regular([line(120, ASC, 120, DESC)], sb=72)  # |
    g[0x00A6] = _regular([line(120, ASC, 120, MID_CAP + 70), line(120, MID_CAP - 70, 120, DESC)], sb=72)  # ¦
    g[0x007E] = _regular([cubic((60, MID_XH + 40), (160, MID_XH + 160), (320, MID_XH - 80), (420, MID_XH + 40))], sb=52)  # ~
    g[0x00B0] = _regular([oval(170, CAP - 105, 95, 95)], sb=56)  # °
    g[0x00A9] = _regular([
        oval(340, MID_CAP, 280, 290),
        arc(350, MID_CAP, 130, 135, 45, 315),
    ], sb=48)  # ©
    g[0x00AE] = _regular([
        oval(340, MID_CAP, 280, 290),
        line(265, MID_CAP - 125, 265, MID_CAP + 125),
        chain(line(265, MID_CAP + 125, 355, MID_CAP + 125), arc(355, MID_CAP + 60, 65, 65, 90, -90), line(355, MID_CAP - 5, 265, MID_CAP - 5)),
        line(345, MID_CAP - 5, 425, MID_CAP - 125),
    ], sb=48)  # ®
    g[0x2122] = _regular([
        line(60, CAP, 250, CAP), line(155, CAP, 155, CAP - 270),
        poly([(340, CAP - 270), (340, CAP), (465, CAP - 180), (590, CAP), (590, CAP - 270)]),
    ], sb=48)  # ™
    g[0x2116] = _regular([
        poly([(60, B), (60, CAP), (380, B), (380, CAP)]),
        oval(560, CAP - 115, 95, 105),
        line(465, CAP - 290, 655, CAP - 290),
    ], sb=48)  # №

    # Currency symbols
    s_curve = [
        arc(220, CAP - 145, 155, 145 + OV, 35, 260),
        arc(220, B + 155, 165, 155 + OV, 80, -150),
    ]
    g[0x0024] = _regular(s_curve + [line(220, CAP + 65, 220, B - 65)], sb=52)  # $
    g[0x00A2] = _regular([arc(220, MID_XH, 175, 200, 45, 315), line(220, XH + 95, 220, B - 95)], sb=52)  # ¢
    g[0x00A3] = _regular([
        chain(arc(245, CAP - 140, 140, 140 + OV, 25, 180), line(105, CAP - 140, 105, B), line(105, B, 395, B)),
        line(55, MID_CAP + 20, 320, MID_CAP + 20),
    ], sb=48)  # £
    g[0x00A4] = _regular([
        oval(240, MID_CAP, 155, 155),
        line(80, MID_CAP + 160, 130, MID_CAP + 110),
        line(400, MID_CAP + 160, 350, MID_CAP + 110),
        line(80, MID_CAP - 160, 130, MID_CAP - 110),
        line(400, MID_CAP - 160, 350, MID_CAP - 110),
    ], sb=52)  # ¤
    g[0x20AC] = _regular([
        arc(310, MID_CAP, 240, (CAP - B) / 2 + OV, 42, 318),
        line(40, MID_CAP + 80, 380, MID_CAP + 80),
        line(40, MID_CAP - 80, 350, MID_CAP - 80),
    ], sb=48)  # €
    g[0x20BD] = _regular([
        line(150, B, 150, CAP),
        chain(line(150, CAP, 300, CAP), arc(300, CAP - 165, 165, 165, 90, -90), line(300, CAP - 330, 80, CAP - 330)),
        line(80, B + 145, 360, B + 145),
    ], sb=48)  # ₽
    g[0x20B4] = _regular(s_curve + [line(40, MID_CAP + 65, 400, MID_CAP + 65), line(40, MID_CAP - 65, 400, MID_CAP - 65)], sb=48)  # ₴
    g[0x20B8] = _regular([
        line(60, CAP, 440, CAP),
        line(60, CAP - 145, 440, CAP - 145),
        line(250, CAP - 145, 250, B),
    ], sb=48)  # ₸
    g[0x20BA] = _regular([
        line(150, CAP, 150, B),
        arc(150, B + 260, 260, 260, -90, 0),
        line(60, MID_CAP + 100, 340, MID_CAP + 170),
        line(60, MID_CAP - 20, 340, MID_CAP + 50),
    ], sb=48)  # ₺
    g[0x20BC] = _regular([
        arc(260, B + 280, 220, 280, 0, 180),
        line(40, B + 280, 40, B),
        line(480, B + 280, 480, B),
        line(260, CAP + 30, 260, B),
    ], sb=48)  # ₼
    g[0x20AE] = _regular([
        line(60, CAP, 440, CAP),
        line(250, CAP, 250, B),
        line(120, MID_CAP + 40, 380, MID_CAP + 120),
        line(120, MID_CAP - 100, 380, MID_CAP - 20),
    ], sb=48)  # ₮
    g[0x20B1] = _regular([
        line(140, B, 140, CAP),
        chain(line(140, CAP, 290, CAP), arc(290, CAP - 165, 165, 165, 90, -90), line(290, CAP - 330, 140, CAP - 330)),
        line(60, CAP - 100, 480, CAP - 100),
        line(60, CAP - 230, 480, CAP - 230),
    ], sb=48)  # ₱
    g[0x20AB] = _regular([
        oval(210, MID_XH, 165, (XH - B) / 2 + OV),
        line(375, ASC, 375, B),
        line(265, CAP - 30, 475, CAP - 30),
        line(60, DESC + 50, 440, DESC + 50),
    ], sb=48)  # ₫
    g[0x20A8] = _regular([
        line(80, B, 80, CAP),
        chain(line(80, CAP, 200, CAP), arc(200, CAP - 150, 140, 150, 90, -90), line(200, CAP - 300, 80, CAP - 300)),
        line(210, CAP - 300, 330, B),
        arc(520, XH - 95, 110, 95, 35, 255),
        arc(520, B + 100, 115, 100, 75, -155),
    ], sb=48)  # ₨
    g[0x060B] = _regular([
        oval(240, MID_CAP, 150, 150),
        line(390, CAP, 390, B),
        line(90, B, 390, B),
    ], sb=52)  # ؋ Afghani
    g[0xFDFC] = _regular([
        cubic((430, CAP - 80), (430, B + 100), (350, B), (260, B)),
        line(260, B, 260, CAP - 100),
        line(110, CAP - 100, 110, B + 80),
        arc(185, B + 80, 75, 110, 180, 360),
    ], sb=52)  # ﷼ Rial

    # ── Combining Marks (zero-width, centered at x=0, with anchors) ──────────
    TOP_Y = XH + 140.0  # 592 (visual bottom ~544, cleanly above xHeight=500)
    BOT_Y = B - 155.0   # -107 (visual top ~-59, cleanly below baseline=0)
    top_anc = [SAnchor("_top", 0, 500), SAnchor("top", 0, 740)]
    bot_anc = [SAnchor("_bottom", 0, 0), SAnchor("bottom", 0, -220)]

    g[0x0300] = _mark([line(-75, TOP_Y + 115, 45, TOP_Y)], top_anc)  # grave
    g[0x0301] = _mark([line(75, TOP_Y + 115, -45, TOP_Y)], top_anc)  # acute
    g[0x0302] = _mark([poly([(-130, TOP_Y), (0, TOP_Y + 115), (130, TOP_Y)])], top_anc)  # circumflex
    g[0x0303] = _mark([cubic((-145, TOP_Y + 25), (-65, TOP_Y + 130), (65, TOP_Y - 50), (145, TOP_Y + 60))], top_anc)  # tilde
    g[0x0304] = _mark([line(-135, TOP_Y + 45, 135, TOP_Y + 45)], top_anc)  # macron
    g[0x0306] = _mark([arc(0, TOP_Y + 110, 125, 105, 195, 345)], top_anc)  # breve
    g[0x0307] = _mark([dot(0, TOP_Y + 35)], top_anc)  # dotabove
    g[0x0308] = _mark([dot(-105, TOP_Y + 35), dot(105, TOP_Y + 35)], top_anc)  # dieresis
    g[0x0309] = _mark([chain(arc(0, TOP_Y + 125, 65, 65, 180, -90), line(0, TOP_Y + 60, 0, TOP_Y - 10))], top_anc)  # hookabove
    g[0x030A] = _mark([oval(0, TOP_Y + 75, 75, 75, stroke_width=STROKE * 0.78)], top_anc)  # ring
    g[0x030B] = _mark([line(-15, TOP_Y + 115, -105, TOP_Y), line(125, TOP_Y + 115, 35, TOP_Y)], top_anc)  # hungarumlaut
    g[0x030C] = _mark([poly([(-130, TOP_Y + 115), (0, TOP_Y), (130, TOP_Y + 115)])], top_anc)  # caron
    g[0x030F] = _mark([line(-125, TOP_Y + 115, -35, TOP_Y), line(15, TOP_Y + 115, 105, TOP_Y)], top_anc)  # doublegrave
    g[0x0313] = _mark([poly([(25, TOP_Y + 110), (25, TOP_Y + 70), (-25, TOP_Y - 10)])], top_anc)  # commaabove / psili
    g[0x0314] = _mark([poly([(-25, TOP_Y + 110), (-25, TOP_Y + 70), (25, TOP_Y - 10)])], top_anc)  # revcommaabove / dasia
    g[0x031B] = _mark([arc(0, XH - 30, 80, 95, -60, 110)], [SAnchor("_top", 0, 500)])  # horn
    g[0x0320] = _mark([line(-125, BOT_Y, 125, BOT_Y)], bot_anc)  # minusbelow
    g[0x0323] = _mark([dot(0, BOT_Y)], bot_anc)  # dotbelow
    g[0x0326] = _mark([poly([(20, BOT_Y + 40), (20, BOT_Y), (-25, BOT_Y - 85)])], bot_anc)  # commabelow
    g[0x0327] = _mark([
        line(0, B - 48, 0, BOT_Y + 20),
        arc(0, BOT_Y - 30, 65, 55, 90, -140),
    ], bot_anc)  # cedilla
    g[0x0328] = _mark([
        arc(20, BOT_Y + 10, 75, 75, 145, 310),
    ], [SAnchor("_ogonek", 0, 0), SAnchor("_bottom", 0, 0)])  # ogonek
    g[0x032D] = _mark([poly([(-120, BOT_Y - 70), (0, BOT_Y + 35), (120, BOT_Y - 70)])], bot_anc)  # circumflexbelow
    g[0x032F] = _mark([arc(0, BOT_Y - 75, 120, 95, 15, 165)], bot_anc)  # invertedbrevebelow
    g[0x0330] = _mark([cubic((-135, BOT_Y - 15), (-55, BOT_Y + 70), (55, BOT_Y - 90), (135, BOT_Y + 15))], bot_anc)  # tildebelow
    g[0x0331] = _mark([line(-135, BOT_Y, 135, BOT_Y)], bot_anc)  # macronbelow
    g[0x0335] = _mark([line(-150, MID_XH, 150, MID_XH)], [SAnchor("_center", 0, 250)])  # shortstrokeoverlay
    g[0x0338] = _mark([line(-170, B - 20, 170, CAP + 20)], [SAnchor("_center", 0, 350)])  # longsolidusoverlay
    g[0x0342] = _mark([arc(0, TOP_Y - 20, 135, 110, 20, 160)], top_anc)  # greek perispomeni
    g[0x0345] = _mark([line(0, BOT_Y + 45, 0, BOT_Y - 90)], bot_anc)  # greek ypogegrammeni
    g[0x0361] = _mark([arc(0, TOP_Y - 40, 220, 130, 15, 165)], top_anc)  # doubleinvertedbreve
    g[0x1DC6] = _mark([line(-160, TOP_Y + 55, -20, TOP_Y + 55), line(30, TOP_Y + 115, 135, TOP_Y)], top_anc)  # macrongrave
    g[0x1DC7] = _mark([line(-135, TOP_Y, -30, TOP_Y + 115), line(20, TOP_Y + 55, 160, TOP_Y + 55)], top_anc)  # acutemacron

    return g
