#!/usr/bin/env python3
"""Build `webapp/data/languages-previews.json` using the geometric stroked stand-in font.

Opens a temporary `.glyphs` skeleton file containing all 95 Language Manager
preview variants via `counterpunch-py`, expands strokes with
`font.expand_strokes(remove_overlaps=True)`, converts the baked contours to SVG
path strings, regenerates the Arabic connection SVGs (`conn-high1.svg`,
`conn-hah.svg`), and writes `webapp/data/languages-previews.json`.
"""

from __future__ import annotations

import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
EDITOR = TOOLS_DIR.parents[2]
SKILLS = EDITOR / "plugins" / "skills"
OUT_JSON = EDITOR / "webapp" / "data" / "languages-previews.json"
ARABIC_DATA = SKILLS / "arabic" / "counterpunch_arabic" / "data"

if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

CP_PY = EDITOR / "counterpunch-py" / "python"
if CP_PY.is_dir() and str(CP_PY) not in sys.path:
    sys.path.insert(0, str(CP_PY))

from counterpunch import Font  # noqa: E402
from standin_skeletons.cyrillic import build_cyrillic  # noqa: E402
from standin_skeletons.geom import (  # noqa: E402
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
    SGlyph,
    SPath,
    arc,
    bbox,
    chain,
    cubic,
    dot,
    fit_paths,
    line,
    oval,
    poly,
    scale,
    shift,
    write_glyphs3,
)
from standin_skeletons.greek import build_greek  # noqa: E402
from standin_skeletons.latin import build_latin  # noqa: E402
from standin_skeletons.shared import build_shared  # noqa: E402


def _shear_x(paths: list[SPath], slope: float = 0.20) -> list[SPath]:
    """Apply geometric italic slant (x' = x + slope * (y - B))."""
    out = []
    for p in paths:
        nodes = [(x + slope * (y - B), y, t) for x, y, t in p.nodes]
        out.append(
            SPath(
                nodes,
                closed=p.closed,
                stroke_width=p.stroke_width,
                cap_start=p.cap_start,
                cap_end=p.cap_end,
                line_join=p.line_join,
            )
        )
    return out


def _make(name: str, paths: list[SPath], sb: float = SB, fixed_width: float | None = None) -> SGlyph:
    w, p = fit_paths(paths, sb_left=sb, sb_right=sb)
    if fixed_width is not None:
        dx = (fixed_width - w) / 2.0
        p = shift(p, dx, 0.0)
        w = fixed_width
    return SGlyph(name=name, width=w, paths=p)


def _scale_y_to(paths: list[SPath], y_bot: float, y_top: float) -> list[SPath]:
    x0, cur_bot, x1, cur_top = bbox(paths)
    if cur_top <= cur_bot + 1e-3:
        return paths
    sy = (y_top - y_bot) / (cur_top - cur_bot)
    sx = 0.78 + 0.22 * sy
    p = scale(paths, sx, sy, cx=(x0 + x1) / 2.0, cy=cur_bot, stroke_width=STROKE * 0.92)
    return shift(p, 0.0, y_bot - cur_bot)


def build_preview_glyphs() -> list[SGlyph]:
    lat = build_latin()
    cyr = build_cyrillic()
    grk = build_greek()
    shr = build_shared()

    glyphs: list[SGlyph] = []

    def add(name: str, paths: list[SPath], sb: float = SB, fixed_width: float | None = None) -> None:
        glyphs.append(_make(name, paths, sb=sb, fixed_width=fixed_width))

    # ── Latin shape variants ─────────────────────────────────────────────────
    # Eng African (tall n with descender hook) vs Sami (N with descender hook)
    add(
        "eng_african",
        [
            line(80, CAP, 80, B),
            chain(
                arc(265, CAP - 175, 185, 175 + OV, 180, 0),
                line(450, CAP - 175, 450, DESC + 95),
                arc(355, DESC + 95, 95, 95, 0, -155),
            ),
        ],
    )
    add("eng_sami", lat[0x014A][0])

    # Aogonek European (right leg) vs Navajo (centered)
    a_cap = lat[0x0041][0]
    x0, _, x1, _ = bbox(a_cap)
    cx = (x0 + x1) / 2.0
    ogonek_paths = [arc(0, B - 115, 75, 75, 145, 315)]
    add("aogonek_euro", a_cap + shift(ogonek_paths, x1 - 15, 0), sb=40)
    add("aogonek_navajo", a_cap + shift(ogonek_paths, cx, 0), sb=40)

    # Lcomma Latvian (comma below) vs Marshallese (cedilla below)
    l_cap = lat[0x004C][0]
    lx0, _, lx1, _ = bbox(l_cap)
    lcx = (lx0 + lx1) / 2.0
    add("lcomma_latvian", l_cap + [poly([(lcx + 15, B - 100), (lcx + 15, B - 135), (lcx - 30, B - 220)])])
    add(
        "lcomma_marshallese",
        l_cap + [line(lcx, B - 30, lcx, B - 105), arc(lcx, B - 155, 65, 55, 90, -140)],
    )

    # Cacute International (wider slant) vs Polish (steeper kreska)
    c_cap = lat[0x0043][0]
    cx0, _, cx1, _ = bbox(c_cap)
    ccx = (cx0 + cx1) / 2.0
    add("cacute_intl", c_cap + [line(ccx + 100, CAP + 215, ccx - 50, CAP + 110)], sb=48)
    add("cacute_polish", c_cap + [line(ccx + 40, CAP + 235, ccx - 15, CAP + 105)], sb=48)

    # Small caps a_sc, h_sc
    add("a_sc", _scale_y_to(lat[0x0041][0], B, XH + 30), sb=44)
    add("h_sc", _scale_y_to(lat[0x0048][0], B, XH + 30), sb=52)

    # ── Cyrillic upright regional variants ───────────────────────────────────
    add("cy_up_ru_be", cyr[0x0431][0])
    add("cy_up_ru_ge", cyr[0x0433][0])
    add("cy_up_ru_de", cyr[0x0434][0], sb=40)
    add("cy_up_ru_pe", cyr[0x043F][0])
    add("cy_up_ru_te", cyr[0x0442][0], sb=44)

    # Bulgarian upright: de (delta-like), ge (curved), pe (n-like), te (m-like)
    add("cy_up_bg_de", [poly([(50, B), (235, XH + 40), (420, B)], closed=True)], sb=44)
    add("cy_up_bg_ge", [chain(line(80, B, 80, XH - 130), arc(210, XH - 130, 130, 130 + OV, 180, 45))])
    add("cy_up_bg_pe", lat[0x006E][0])
    add("cy_up_bg_te", lat[0x006D][0])
    # Serbian upright be (vertical stem + curved hook)
    add(
        "cy_up_sr_be",
        [
            oval(225, MID_XH, 175, (XH - B) / 2 + OV),
            chain(line(50, MID_XH, 50, ASC - 90), arc(150, ASC - 90, 100, 90, 180, 40)),
        ],
    )

    # ── Cyrillic italic regional variants ────────────────────────────────────
    add("cy_it_ru_be", _shear_x(cyr[0x0431][0]))
    it_ge_ru = _shear_x([
        arc(200, XH - 95, 125, 95 + OV, 15, 250),
        arc(195, B + 105, 135, 105 + OV, 80, -155),
    ])
    add("cy_it_ru_ge", it_ge_ru, sb=48)
    gx0, _, gx1, _ = bbox(it_ge_ru)
    add("cy_it_ru_gje", it_ge_ru + [line((gx0 + gx1) / 2 + 85, XH + 225, (gx0 + gx1) / 2 - 25, XH + 115)], sb=48)
    add("cy_it_ru_de", _shear_x(lat[0x0067][0]))
    add("cy_it_ru_pe", _shear_x(lat[0x006E][0]))
    add("cy_it_ru_te", _shear_x(lat[0x006D][0]))

    # Bulgarian italic
    add("cy_it_bg_de", _shear_x([oval(225, MID_XH, 175, (XH - B) / 2 + OV), line(400, ASC, 400, B)]))
    add("cy_it_bg_ge", _shear_x([chain(line(80, B, 80, XH - 130), arc(210, XH - 130, 130, 130 + OV, 180, 45))]))
    add("cy_it_bg_pe", _shear_x(lat[0x006E][0]))
    add("cy_it_bg_te", _shear_x(lat[0x006D][0]))

    # Serbian / Macedonian italic (be, de, ge with macron, pe with macron, te with macron over sh, gje)
    add(
        "cy_it_sr_be",
        _shear_x([
            oval(225, MID_XH, 175, (XH - B) / 2 + OV),
            chain(line(50, MID_XH, 50, ASC - 80), arc(160, ASC - 80, 110, 80, 180, 30)),
        ]),
    )
    add("cy_it_sr_de", _shear_x(lat[0x0067][0]))
    sr_ge = _shear_x([chain(line(80, XH, 80, B + 120), arc(190, B + 120, 110, 120 + OV, 180, 320)), line(60, XH + 135, 320, XH + 135)])
    add("cy_it_sr_ge", sr_ge)
    add("cy_it_mk_gje", _shear_x([chain(line(80, XH, 80, B + 120), arc(190, B + 120, 110, 120 + OV, 180, 320)), line(260, XH + 225, 140, XH + 115)]))
    add("cy_it_sr_pe", _shear_x(lat[0x0075][0] + [line(90, XH + 135, 400, XH + 135)]))
    add("cy_it_sr_te", _shear_x(cyr[0x0448][0] + [line(100, XH + 135, 500, XH + 135)]), sb=44)

    # ── Greek small-cap / uppercase accent variants ──────────────────────────
    alpha_sc = _scale_y_to(grk[0x0391][0], B, XH + 30)
    iota_sc = _scale_y_to(grk[0x0399][0], B, XH + 30)
    add("gr_sc_alpha_drop", alpha_sc, sb=44)
    add("gr_sc_alpha_keep", [line(10, XH + 30, -35, XH - 110)] + shift(alpha_sc, 85, 0), sb=44)
    ix0, _, ix1, _ = bbox(iota_sc)
    icx = (ix0 + ix1) / 2.0
    add("gr_sc_iota_dier", iota_sc + [dot(icx - 95, XH + 150), dot(icx + 95, XH + 150)], sb=64)
    add(
        "gr_sc_iota_dier_tonos",
        iota_sc + [dot(icx - 105, XH + 150), dot(icx + 105, XH + 150), line(icx + 20, XH + 250, icx - 10, XH + 140)],
        sb=64,
    )

    # ── Figures: LF, TF, OSF, TOSF, slashed zero ─────────────────────────────
    digit_words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
    osf_ranges = {
        0: (B, XH),
        1: (B, XH),
        2: (B, XH),
        3: (DESC, XH),
        4: (DESC, XH),
        5: (DESC, XH),
        6: (B, CAP),
        7: (DESC, XH),
        8: (B, CAP),
        9: (DESC, XH),
    }
    for i, word in enumerate(digit_words):
        lf_paths = shr[0x0030 + i][0]
        osf_paths = _scale_y_to(lf_paths, osf_ranges[i][0], osf_ranges[i][1])
        add(f"fig_{word}_lf", lf_paths, sb=48)
        add(f"fig_{word}_tf", lf_paths, sb=48, fixed_width=600.0)
        add(f"fig_{word}_osf", osf_paths, sb=48)
        add(f"fig_{word}_tosf", osf_paths, sb=48, fixed_width=600.0)
        if i <= 3:
            add(f"fig_{i}_lf", lf_paths, sb=48)
            add(f"fig_{i}_osf", osf_paths, sb=48)

    # Slashed zero
    z_paths = shr[0x0030][0]
    zx0, zy0, zx1, zy1 = bbox(z_paths)
    add("fig_0_slash", z_paths + [line(zx0 + 40, zy0 + 80, zx1 - 40, zy1 - 80)], sb=52)

    # ── Persian vs Urdu digits 4, 6, 7 ───────────────────────────────────────
    add("fa_four", shr[0x06F4][0], sb=52)
    add("fa_six", shr[0x06F6][0], sb=52)
    add("fa_seven", shr[0x06F7][0], sb=52)
    # Urdu 4 (looped top), 6 (sharper diagonal), 7 (tall curved hook)
    add(
        "ur_four",
        [
            cubic((330, CAP), (160, CAP - 40), (70, MID_CAP + 80), (150, MID_CAP - 10)),
            cubic((150, MID_CAP - 10), (220, MID_CAP - 80), (120, B + 120), (260, B + 100)),
            line(260, B + 100, 260, B),
        ],
        sb=52,
    )
    add("ur_six", [poly([(310, CAP), (100, MID_CAP + 40), (320, B + 180), (110, B)])], sb=52)
    add(
        "ur_seven",
        [
            cubic((90, CAP), (150, MID_CAP + 40), (220, B + 120), (220, B)),
            cubic((220, B), (220, B + 120), (290, MID_CAP + 40), (350, CAP)),
            line(220, B, 220, DESC + 90),
        ],
        sb=52,
    )

    return glyphs


def contour_to_svg_d(nodes: list[dict]) -> str:
    def pt(n: dict) -> str:
        x = round(float(n["x"]), 1)
        y = round(-float(n["y"]), 1)
        xs = str(int(x)) if abs(x - round(x)) < 1e-6 else f"{x:.1f}"
        ys = str(int(y)) if abs(y - round(y)) < 1e-6 else f"{y:.1f}"
        return f"{xs},{ys}"

    start = next(i for i, n in enumerate(nodes) if n["nodetype"] != "OffCurve")
    seq = nodes[start + 1 :] + nodes[: start + 1]
    parts = [f"M{pt(nodes[start])}"]
    off: list[dict] = []
    for n in seq:
        t = n["nodetype"]
        if t == "OffCurve":
            off.append(n)
            continue
        if t == "Line" or not off:
            parts.append(f"L{pt(n)}")
        elif len(off) == 2:
            parts.append(f"C{pt(off[0])} {pt(off[1])} {pt(n)}")
        elif len(off) == 1:
            parts.append(f"Q{pt(off[0])} {pt(n)}")
        off = []
    return " ".join(parts) + " Z"


def main() -> None:
    preview_glyphs = build_preview_glyphs()

    with tempfile.TemporaryDirectory() as tmp:
        src_glyphs = Path(tmp) / "previews.glyphs"
        write_glyphs3(src_glyphs, "Counterpunch Language Previews", preview_glyphs)
        with Font.open(str(src_glyphs), automatics=False, read_only=False) as font:
            font.expand_strokes(remove_overlaps=True)
            baked = json.loads(font.toJSONString())

    out_glyphs: dict[str, dict] = {}
    for g in baked.get("glyphs") or []:
        name = g["name"]
        layer = (g.get("layers") or [{}])[0]
        d_parts = [
            contour_to_svg_d(s["nodes"])
            for s in layer.get("shapes") or []
            if s.get("nodes")
        ]
        out_glyphs[name] = {
            "w": round(float(layer.get("width") or 600)),
            "d": " ".join(d_parts),
        }

    # Regenerate Arabic connection SVGs from the new geometric arabic.babelfont
    subprocess.run(
        [sys.executable, str(SKILLS / "arabic" / "tools" / "build_connection_images.py")],
        check=True,
    )
    conn_svg = {
        "high1": (ARABIC_DATA / "conn-high1.svg").read_text(encoding="utf-8"),
        "hah": (ARABIC_DATA / "conn-hah.svg").read_text(encoding="utf-8"),
    }

    payload = {"glyphs": out_glyphs, "connSvg": conn_svg}
    OUT_JSON.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(f"Wrote {OUT_JSON.relative_to(EDITOR)} ({len(out_glyphs)} preview glyphs + {len(conn_svg)} Arabic connection SVGs)")


if __name__ == "__main__":
    main()
