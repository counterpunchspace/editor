"""Geometric single-line skeleton path primitives and Glyphs 3 serializer.

All skeleton coordinates live in 1000 UPM with a uniform monoline stroke of
`STROKE = 96` (radius `R = 48`), matching approximately CSS font-weight 600
(SemiBold), with round caps (`lineCapStart = 1`, `lineCapEnd = 1`) and round
joins (`lineJoin = 1`).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable

UPM = 1000
STROKE = 96
R = STROKE / 2.0  # 48.0

# Visual metrics: baseline=0, xHeight=500, capHeight=700, ascender=800, descender=-200
# Skeleton coordinates account for the round cap radius R=48:
B = 48.0        # baseline skeleton
XH = 452.0      # x-height skeleton
CAP = 652.0     # cap-height skeleton
ASC = 752.0     # ascender skeleton
DESC = -152.0   # descender skeleton
MID_CAP = (B + CAP) / 2.0   # 350.0
MID_XH = (B + XH) / 2.0     # 250.0
OV = 12.0       # optical overshoot for circular tops/bottoms
SB = 56.0       # default visual sidebearing

# Node tuple: (x, y, type) where type in ('l', 'o', 'c', 'cs', 'ls')
Node = tuple[float, float, str]


@dataclass
class SPath:
    nodes: list[Node]
    closed: bool = False
    stroke_width: float = STROKE
    cap_start: int = 1
    cap_end: int = 1
    line_join: int = 1


@dataclass
class SComp:
    ref: str
    dx: float = 0.0
    dy: float = 0.0
    sx: float = 1.0
    sy: float = 1.0


@dataclass
class SAnchor:
    name: str
    x: float
    y: float


@dataclass
class SGlyph:
    name: str
    codepoint: int | None = None
    width: float = 600.0
    paths: list[SPath] = field(default_factory=list)
    components: list[SComp] = field(default_factory=list)
    anchors: list[SAnchor] = field(default_factory=list)
    category: str | None = None  # "Mark" or None


def line(x1: float, y1: float, x2: float, y2: float, **kw) -> SPath:
    return SPath([(x1, y1, "l"), (x2, y2, "l")], closed=False, **kw)


def poly(pts: Iterable[tuple[float, float]], closed: bool = False, **kw) -> SPath:
    return SPath([(x, y, "l") for x, y in pts], closed=closed, **kw)


def dot(cx: float, cy: float, width: float | None = None) -> SPath:
    return SPath([(cx, cy, "l")], closed=False, stroke_width=width or STROKE)


def arc(
    cx: float,
    cy: float,
    rx: float,
    ry: float,
    a0_deg: float,
    a1_deg: float,
    closed: bool = False,
    **kw,
) -> SPath:
    """Exact cubic Bezier elliptical arc from a0_deg to a1_deg (CCW positive)."""
    a0 = math.radians(a0_deg)
    a1 = math.radians(a1_deg)
    total = a1 - a0
    n_segs = max(1, int(math.ceil(abs(total) / (math.pi / 2.0 - 1e-6))))
    da = total / n_segs
    k = (4.0 / 3.0) * math.tan(da / 4.0)

    nodes: list[Node] = []
    if not closed:
        p0x = cx + rx * math.cos(a0)
        p0y = cy + ry * math.sin(a0)
        nodes.append((p0x, p0y, "l"))

    for i in range(n_segs):
        t0 = a0 + i * da
        t1 = t0 + da
        c0, s0 = math.cos(t0), math.sin(t0)
        c1, s1 = math.cos(t1), math.sin(t1)
        x0, y0 = cx + rx * c0, cy + ry * s0
        x3, y3 = cx + rx * c1, cy + ry * s1
        x1 = x0 - k * rx * s0
        y1 = y0 + k * ry * c0
        x2 = x3 + k * rx * s1
        y2 = y3 - k * ry * c1
        nodes.append((x1, y1, "o"))
        nodes.append((x2, y2, "o"))
        nodes.append((x3, y3, "cs"))

    return SPath(nodes, closed=closed, **kw)


def oval(cx: float, cy: float, rx: float, ry: float, **kw) -> SPath:
    return arc(cx, cy, rx, ry, 0.0, 360.0, closed=True, **kw)


def cubic(
    p0: tuple[float, float],
    c1: tuple[float, float],
    c2: tuple[float, float],
    p1: tuple[float, float],
    **kw,
) -> SPath:
    return SPath(
        [(p0[0], p0[1], "l"), (c1[0], c1[1], "o"), (c2[0], c2[1], "o"), (p1[0], p1[1], "c")],
        closed=False,
        **kw,
    )


def chain(*paths: SPath, closed: bool = False, **kw) -> SPath:
    """Concatenate contiguous open SPaths into a single SPath."""
    nodes: list[Node] = []
    for idx, p in enumerate(paths):
        if not p.nodes:
            continue
        if idx == 0:
            nodes.extend(p.nodes)
        else:
            # Skip duplicate start node if it coincides with previous end node
            px, py, _ = nodes[-1]
            nx, ny, _ = p.nodes[0]
            if math.hypot(px - nx, py - ny) < 1e-2:
                nodes.extend(p.nodes[1:])
            else:
                nodes.extend(p.nodes)
    return SPath(nodes, closed=closed, **kw)


def shift(paths: list[SPath], dx: float, dy: float) -> list[SPath]:
    return [
        SPath(
            [(x + dx, y + dy, t) for x, y, t in p.nodes],
            closed=p.closed,
            stroke_width=p.stroke_width,
            cap_start=p.cap_start,
            cap_end=p.cap_end,
            line_join=p.line_join,
        )
        for p in paths
    ]


def scale(
    paths: list[SPath],
    sx: float,
    sy: float,
    cx: float = 0.0,
    cy: float = 0.0,
    stroke_width: float | None = None,
) -> list[SPath]:
    return [
        SPath(
            [(cx + (x - cx) * sx, cy + (y - cy) * sy, t) for x, y, t in p.nodes],
            closed=p.closed,
            stroke_width=stroke_width if stroke_width is not None else p.stroke_width,
            cap_start=p.cap_start,
            cap_end=p.cap_end,
            line_join=p.line_join,
        )
        for p in paths
    ]


def flip_x(paths: list[SPath], cx: float) -> list[SPath]:
    return scale(paths, -1.0, 1.0, cx=cx, cy=0.0)


def flip_y(paths: list[SPath], cy: float) -> list[SPath]:
    return scale(paths, 1.0, -1.0, cx=0.0, cy=cy)


def rotate(paths: list[SPath], deg: float, cx: float = 0.0, cy: float = 0.0) -> list[SPath]:
    rad = math.radians(deg)
    c, s = math.cos(rad), math.sin(rad)
    out = []
    for p in paths:
        nodes = []
        for x, y, t in p.nodes:
            dx, dy = x - cx, y - cy
            nodes.append((cx + dx * c - dy * s, cy + dx * s + dy * c, t))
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


def bbox(paths: list[SPath]) -> tuple[float, float, float, float]:
    xs = [x for p in paths for x, _, _ in p.nodes]
    ys = [y for p in paths for _, y, _ in p.nodes]
    if not xs:
        return (0.0, 0.0, 0.0, 0.0)
    return (min(xs), min(ys), max(xs), max(ys))


def fit_paths(
    paths: list[SPath],
    sb_left: float = SB,
    sb_right: float | None = None,
    min_width: float = 0.0,
) -> tuple[float, list[SPath]]:
    """Shift paths horizontally so visual left edge sits at `sb_left`."""
    if sb_right is None:
        sb_right = sb_left
    if not paths:
        return (max(min_width, 300.0), [])
    x0, _, x1, _ = bbox(paths)
    # Visual bounds extend by R on each side
    target_x0 = sb_left + R
    dx = target_x0 - x0
    shifted = shift(paths, dx, 0.0)
    width = round((x1 - x0) + 2 * R + sb_left + sb_right)
    if width < min_width:
        extra = (min_width - width) / 2.0
        shifted = shift(shifted, extra, 0.0)
        width = round(min_width)
    return (float(width), shifted)


def _fmt_num(v: float) -> str:
    rv = round(v, 2)
    if abs(rv - round(rv)) < 1e-6:
        return str(int(round(rv)))
    return f"{rv:.2f}".rstrip("0").rstrip(".")


def _quote(s: str) -> str:
    if not s:
        return '""'
    safe = all(c.isalnum() or c in "._-" for c in s) and not s[0].isdigit()
    if safe:
        return s
    escaped = s.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def write_glyphs3(
    output_path: Path,
    family_name: str,
    glyphs: list[SGlyph],
    master_id: str = "Regular",
) -> None:
    """Serialize SGlyph records as a clean Glyphs 3 `.glyphs` file."""
    lines: list[str] = [
        "{",
        ".appVersion = \"3434\";",
        ".formatVersion = 3;",
        f"familyName = {_quote(family_name)};",
        "fontMaster = (",
        "{",
        f"id = {_quote(master_id)};",
        "metricValues = (",
        "{",
        "pos = 800;",
        "},",
        "{",
        "pos = 700;",
        "},",
        "{",
        "pos = 500;",
        "},",
        "{",
        "pos = 0;",
        "},",
        "{",
        "pos = -200;",
        "}",
        ");",
        "name = Regular;",
        "}",
        ");",
        "glyphs = (",
    ]

    for gi, g in enumerate(glyphs):
        lines.append("{")
        if g.category == "Mark":
            lines.append("category = Mark;")
            lines.append("subCategory = Nonspacing;")
        lines.append(f"glyphname = {_quote(g.name)};")
        lines.append("layers = (")
        lines.append("{")
        if g.anchors:
            lines.append("anchors = (")
            for ai, a in enumerate(g.anchors):
                lines.append("{")
                lines.append(f"name = {_quote(a.name)};")
                lines.append(f"pos = ({_fmt_num(a.x)},{_fmt_num(a.y)});")
                lines.append("}" + ("," if ai + 1 < len(g.anchors) else ""))
            lines.append(");")
        lines.append(f"layerId = {_quote(master_id)};")
        if g.paths or g.components:
            lines.append("shapes = (")
            total_shapes = len(g.paths) + len(g.components)
            sidx = 0
            for p in g.paths:
                sidx += 1
                lines.append("{")
                lines.append("attr = {")
                lines.append(f"lineCapEnd = {p.cap_end};")
                lines.append(f"lineCapStart = {p.cap_start};")
                lines.append(f"lineJoin = {p.line_join};")
                lines.append(f"strokeWidth = {_fmt_num(p.stroke_width)};")
                lines.append("};")
                lines.append(f"closed = {1 if p.closed else 0};")
                lines.append("nodes = (")
                for ni, (x, y, t) in enumerate(p.nodes):
                    comma = "," if ni + 1 < len(p.nodes) else ""
                    lines.append(f"({_fmt_num(x)},{_fmt_num(y)},{t}){comma}")
                lines.append(");")
                lines.append("}" + ("," if sidx < total_shapes else ""))
            for c in g.components:
                sidx += 1
                lines.append("{")
                if abs(c.dx) > 1e-3 or abs(c.dy) > 1e-3:
                    lines.append(f"pos = ({_fmt_num(c.dx)},{_fmt_num(c.dy)});")
                lines.append(f"ref = {_quote(c.ref)};")
                if abs(c.sx - 1.0) > 1e-4 or abs(c.sy - 1.0) > 1e-4:
                    lines.append(f"scale = ({_fmt_num(c.sx)},{_fmt_num(c.sy)});")
                lines.append("}" + ("," if sidx < total_shapes else ""))
            lines.append(");")
        lines.append(f"width = {_fmt_num(g.width)};")
        lines.append("}")
        lines.append(");")
        if g.codepoint is not None:
            lines.append(f"unicode = {g.codepoint};")
        lines.append("}" + ("," if gi + 1 < len(glyphs) else ""))

    lines.extend([
        ");",
        "metrics = (",
        "{",
        "type = ascender;",
        "},",
        "{",
        "type = \"cap height\";",
        "},",
        "{",
        "type = \"x-height\";",
        "},",
        "{",
        "type = baseline;",
        "},",
        "{",
        "type = descender;",
        "}",
        ");",
        "unitsPerEm = 1000;",
        "}",
        "",
    ])
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text("\n".join(lines), encoding="utf-8")
