"""Geometric single-line skeleton glyphs for Greek (all 57 letters)."""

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


def build_greek() -> dict[int, GlyphSpec]:
    lat = build_latin()
    g: dict[int, GlyphSpec] = {}
    RX = 188.0
    RY = (XH - B) / 2.0 + OV

    # Shared Latin-form uppercase & Arvanitika Latin letters
    for gcp, lcp in [
        (0x0391, 0x0041),  # Α -> A
        (0x0392, 0x0042),  # Β -> B
        (0x0395, 0x0045),  # Ε -> E
        (0x0396, 0x005A),  # Ζ -> Z
        (0x0397, 0x0048),  # Η -> H
        (0x0399, 0x0049),  # Ι -> I
        (0x039A, 0x004B),  # Κ -> K
        (0x039C, 0x004D),  # Μ -> M
        (0x039D, 0x004E),  # Ν -> N
        (0x039F, 0x004F),  # Ο -> O
        (0x03A1, 0x0050),  # Ρ -> P
        (0x03A4, 0x0054),  # Τ -> T
        (0x03A5, 0x0059),  # Υ -> Y
        (0x03A7, 0x0058),  # Χ -> X
        (0x037F, 0x004A),  # Ϳ -> J
        (0x03F3, 0x006A),  # ϳ -> j
        (0x0042, 0x0042),  # B (Arvanitika)
        (0x0044, 0x0044),  # D
        (0x0062, 0x0062),  # b
        (0x0064, 0x0064),  # d
    ]:
        g[gcp] = lat[lcp]

    # Distinct Greek Uppercase
    g[0x0393] = _glyph([poly([(80, B), (80, CAP), (380, CAP)])], upper=True)  # Γ
    g[0x0394] = _glyph([poly([(40, B), (260, CAP), (480, B)], closed=True)], sb=40, upper=True)  # Δ
    g[0x0398] = _glyph([oval(305, MID_CAP, 265, (CAP - B) / 2 + OV), line(120, MID_CAP, 490, MID_CAP)], sb=48, upper=True)  # Θ
    g[0x039B] = _glyph([poly([(40, B), (255, CAP), (470, B)])], sb=40, upper=True)  # Λ
    g[0x039E] = _glyph([line(60, CAP, 420, CAP), line(100, MID_CAP + 10, 380, MID_CAP + 10), line(60, B, 420, B)], sb=48, upper=True)  # Ξ
    g[0x03A0] = _glyph([poly([(80, B), (80, CAP), (440, CAP), (440, B)])], upper=True)  # Π
    g[0x03A3] = _glyph([poly([(430, CAP), (60, CAP), (265, MID_CAP), (60, B), (430, B)])], sb=48, upper=True)  # Σ
    g[0x03A6] = _glyph([line(280, CAP, 280, B), oval(280, MID_CAP, 215, 195)], sb=48, upper=True)  # Φ
    g[0x03A8] = _glyph([
        line(270, CAP, 270, B),
        chain(line(70, CAP, 70, MID_CAP + 10), arc(270, MID_CAP + 10, 200, 175, 180, 360), line(470, MID_CAP + 10, 470, CAP)),
    ], sb=48, upper=True)  # Ψ
    g[0x03A9] = _glyph([
        line(50, B, 175, B),
        arc(290, MID_CAP + 30, 240, 275, -120, 300),
        line(405, B, 530, B),
    ], sb=44, upper=True)  # Ω

    # Greek Lowercase α–ω + ς + Ϗ + ϗ
    g[0x03B1] = _glyph([
        oval(220, MID_XH, 175, RY),
        cubic((395, XH), (395, B + 120), (415, B), (455, B)),
    ])  # α
    g[0x03B2] = _glyph([
        line(80, DESC, 80, CAP - 135),
        arc(220, CAP - 135, 140, 135 + OV, 180, -85),
        arc(235, B + 160, 155, 160 + OV, 90, -145),
    ])  # β
    g[0x03B3] = _glyph([
        cubic((60, XH), (140, B + 120), (225, B + 30), (225, DESC)),
        cubic((390, XH), (310, B + 120), (225, B + 30), (225, DESC)),
    ], sb=44)  # γ
    g[0x03B4] = _glyph([
        oval(225, MID_XH, RX, RY),
        cubic((225, XH), (105, XH + 100), (140, ASC), (335, ASC - 30)),
    ], sb=48)  # δ
    g[0x03B5] = _glyph([
        arc(215, XH - 95, 135, 95 + OV, 35, 270),
        arc(215, B + 105, 145, 105 + OV, 90, 325),
    ], sb=48)  # ε
    g[0x03B6] = _glyph([
        poly([(80, ASC - 40), (350, ASC - 40), (80, B + 170)]),
        arc(215, B + 170, 135, 170 + OV, 180, 270),
        chain(line(215, B, 260, B), arc(260, DESC + 76, 76, 76, 90, -120)),
    ], sb=48)  # ζ
    g[0x03B7] = _glyph([
        line(80, XH, 80, B),
        chain(arc(245, XH - 155, 165, 155 + OV, 180, 0), line(410, XH - 155, 410, DESC)),
    ])  # η
    g[0x03B8] = _glyph([oval(230, MID_CAP, 185, (CAP - B) / 2 + OV), line(80, MID_CAP, 380, MID_CAP)], sb=48)  # θ
    g[0x03B9] = _glyph([chain(line(100, XH, 100, B + 85), arc(185, B + 85, 85, 85 + OV, 180, 270))], sb=64)  # ι
    g[0x03BA] = _glyph([line(80, XH, 80, B), line(360, XH, 80, MID_XH - 15), line(175, MID_XH + 45, 380, B)])  # κ
    g[0x03BB] = _glyph([line(60, B, 260, ASC), line(390, B, 195, XH)], sb=48)  # λ
    g[0x03BC] = _glyph([
        line(80, XH, 80, DESC),
        chain(line(80, B + 155, 80, B + 155), arc(245, B + 155, 165, 155 + OV, 180, 360), line(410, B + 155, 410, XH)),
        line(410, XH, 410, B),
    ])  # μ
    g[0x03BD] = _glyph([poly([(50, XH), (225, B), (400, XH)])], sb=44)  # ν
    g[0x03BE] = _glyph([
        line(90, ASC - 30, 350, ASC - 30),
        arc(220, XH - 70, 125, 105, 90, 270),
        arc(220, B + 135, 145, 135 + OV, 90, 270),
        chain(line(220, B, 265, B), arc(265, DESC + 76, 76, 76, 90, -120)),
    ], sb=48)  # ξ
    g[0x03BF] = lat[0x006F]  # ο
    g[0x03C0] = _glyph([line(40, XH, 460, XH), line(140, XH, 140, B), line(360, XH, 360, B)], sb=44)  # π
    g[0x03C1] = _glyph([line(80, MID_XH, 80, DESC), oval(80 + RX, MID_XH, RX, RY)])  # ρ
    g[0x03C3] = _glyph([oval(225, MID_XH, RX, RY), line(225, XH + OV, 455, XH + OV)], sb=48)  # σ
    g[0x03C2] = _glyph([
        arc(225, MID_XH, 165, RY, 45, 270),
        chain(line(225, B, 260, B), arc(260, DESC + 76, 76, 76, 90, -125)),
    ], sb=48)  # ς final sigma
    g[0x03C4] = _glyph([line(40, XH, 380, XH), line(210, XH, 210, B)], sb=44)  # τ
    g[0x03C5] = _glyph([chain(line(80, XH, 80, B + 155), arc(235, B + 155, 155, 155 + OV, 180, 360), line(390, B + 155, 390, XH))], sb=48)  # υ
    g[0x03C6] = _glyph([oval(255, MID_XH, 195, RY), line(255, XH + 60, 255, DESC)], sb=48)  # φ
    g[0x03C7] = _glyph([line(50, XH, 380, DESC), line(380, XH, 50, DESC)], sb=44)  # χ
    g[0x03C8] = _glyph([
        line(255, XH + 40, 255, DESC),
        chain(line(75, XH, 75, B + 155), arc(255, B + 155, 180, 155 + OV, 180, 360), line(435, B + 155, 435, XH)),
    ], sb=48)  # ψ
    g[0x03C9] = _glyph([
        chain(line(60, XH, 60, B + 145), arc(185, B + 145, 125, 145 + OV, 180, 360), line(310, B + 145, 310, XH - 70)),
        chain(line(310, XH - 70, 310, B + 145), arc(435, B + 145, 125, 145 + OV, 180, 360), line(560, B + 145, 560, XH)),
    ], sb=44)  # ω
    g[0x03CF] = _glyph([line(80, B, 80, CAP), line(380, CAP, 80, MID_CAP), line(175, MID_CAP + 40, 365, B), arc(415, B, 55, 70, 180, 320)], upper=True)  # Ϗ Kai
    g[0x03D7] = _glyph([line(80, XH, 80, B), line(340, XH, 80, MID_XH), line(165, MID_XH + 30, 330, B), arc(380, B, 50, 65, 180, 320)])  # ϗ kai

    return g
