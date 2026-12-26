#!/usr/bin/env python3
"""Bake stroked stand-in `.babelfont` files from `.glyphs` skeleton assets via counterpunch-py.

Run from the editor repo:
    python3 plugins/skills/tools/bake_standin_fonts.py

For each of the four writing script skills (latin, cyrillic, greek, arabic):
1. Opens `plugins/skills/<script>/assets/<script>.glyphs` with `counterpunch.Font.open`.
2. Expands Glyphs 3 stroked skeleton paths via `font.expand_strokes(remove_overlaps=True)`.
3. Saves the compact baked `.babelfont` into
   `plugins/skills/<script>/counterpunch_<script>/data/<script>.babelfont`.
   For Arabic, merges the baked outlines and anchors into the existing
   `arabic.babelfont` so all `ccmp`/`init`/`medi`/`fina` rules, component
   recipes, and `format_specific.positions` stay intact.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

EDITOR = Path(__file__).resolve().parents[3]
SKILLS = EDITOR / "plugins" / "skills"

# Ensure local editable counterpunch-py is importable
CP_PY = EDITOR / "counterpunch-py" / "python"
if CP_PY.is_dir() and str(CP_PY) not in sys.path:
    sys.path.insert(0, str(CP_PY))

from counterpunch import Font  # noqa: E402


def _strip_compact_node(node: dict) -> dict:
    out = {
        "x": round(float(node["x"]), 1),
        "y": round(float(node["y"]), 1),
        "nodetype": node["nodetype"],
    }
    if node.get("smooth"):
        out["smooth"] = True
    return out


def _compact_shape(shape: dict) -> dict | None:
    if "nodes" in shape and shape["nodes"]:
        nodes = shape["nodes"]
        if isinstance(nodes, list):
            nodes = [_strip_compact_node(n) for n in nodes]
        return {"nodes": nodes, "closed": bool(shape.get("closed", True))}
    if shape.get("reference"):
        comp: dict = {"reference": shape["reference"]}
        if shape.get("transform"):
            comp["transform"] = shape["transform"]
        return comp
    return None


def _compact_layer(layer: dict, glyph_name: str) -> dict:
    shapes = []
    for s in layer.get("shapes") or []:
        cs = _compact_shape(s)
        if cs is not None:
            shapes.append(cs)
    anchors = [
        {
            "name": a["name"],
            "x": round(float(a.get("x") or 0), 1),
            "y": round(float(a.get("y") or 0), 1),
        }
        for a in layer.get("anchors") or []
        if a.get("name")
    ]
    return {
        "width": round(float(layer.get("width") or 0), 1),
        "id": f"{glyph_name}-Regular",
        "master": {"type": "DefaultForMaster", "master": "Regular"},
        "shapes": shapes,
        "anchors": anchors,
        "guides": [],
        "format_specific": {},
    }


def _compact_babelfont(raw: dict, family_name: str) -> dict:
    glyphs = []
    for g in raw.get("glyphs") or []:
        name = g["name"]
        layers = g.get("layers") or []
        layer = layers[0] if layers else {}
        cat = g.get("category") or "Base"
        if isinstance(cat, dict):
            cat = next(iter(cat.values()), "Base")
        glyphs.append(
            {
                "name": name,
                "category": cat,
                "codepoints": list(g.get("codepoints") or []),
                "exported": True,
                "layers": [_compact_layer(layer, name)],
                "format_specific": {},
            }
        )
    return {
        "upm": int(raw.get("upm") or 1000),
        "version": [1, 0],
        "axes": [],
        "instances": [],
        "masters": [
            {
                "name": {"dflt": "Regular"},
                "id": "Regular",
                "location": {},
                "guides": [],
                "metrics": {
                    "Ascender": 800,
                    "CapHeight": 700,
                    "XHeight": 500,
                    "Descender": -200,
                },
                "kerning": {},
                "custom_ot_values": {},
                "format_specific": {},
            }
        ],
        "glyphs": glyphs,
        "names": {"family_name": {"dflt": family_name}},
        "features": {"classes": {}, "prefixes": {}, "features": []},
        "first_kern_groups": {},
        "second_kern_groups": {},
        "format_specific": {},
    }


def bake_glyphs_file(glyphs_path: Path) -> dict:
    with Font.open(str(glyphs_path), automatics=False, read_only=False) as font:
        font.expand_strokes(remove_overlaps=True)
        return json.loads(font.toJSONString())


def _preserve_kern_groups(target: dict, existing: dict) -> None:
    glyph_names = {g["name"] for g in target.get("glyphs") or []}
    for key in ("first_kern_groups", "second_kern_groups"):
        if target.get(key):
            continue
        prev = existing.get(key) or {}
        if not prev:
            continue
        kept: dict[str, list[str]] = {}
        for gname, members in prev.items():
            filtered = [m for m in members if m in glyph_names]
            if filtered:
                kept[gname] = filtered
        target[key] = kept


def bake_lcg(script: str, pkg_name: str, family_name: str) -> None:
    src = SKILLS / script / "assets" / f"{script}.glyphs"
    dst = SKILLS / script / pkg_name / "data" / f"{script}.babelfont"
    dst.parent.mkdir(parents=True, exist_ok=True)

    existing = (
        json.loads(dst.read_text(encoding="utf-8")) if dst.is_file() else {}
    )
    baked = bake_glyphs_file(src)
    compact = _compact_babelfont(baked, family_name)
    _preserve_kern_groups(compact, existing)
    dst.write_text(
        json.dumps(compact, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    drawn_count = sum(
        1
        for g in compact["glyphs"]
        if any(s.get("nodes") for s in g["layers"][0]["shapes"])
    )
    print(
        f"Baked {dst.relative_to(EDITOR)} "
        f"({len(compact['glyphs'])} glyphs, {drawn_count} stroked outlines)"
    )


def bake_arabic() -> None:
    src = SKILLS / "arabic" / "assets" / "arabic.glyphs"
    dst = SKILLS / "arabic" / "counterpunch_arabic" / "data" / "arabic.babelfont"

    existing = json.loads(dst.read_text(encoding="utf-8"))
    baked = bake_glyphs_file(src)
    baked_by_name = {g["name"]: g for g in baked.get("glyphs") or []}

    replaced = 0
    existing_names = set()
    for glyph in existing.get("glyphs") or []:
        name = glyph["name"]
        existing_names.add(name)
        bg = baked_by_name.get(name)
        if bg is None:
            continue
        blayer = (bg.get("layers") or [None])[0]
        if not blayer:
            continue
        clayer = _compact_layer(blayer, name)
        # Only replace outlines on glyphs that are drawn (not component-only shells)
        has_components = any(
            s.get("reference")
            for l in glyph.get("layers") or []
            for s in l.get("shapes") or []
        )
        if has_components:
            continue
        if clayer["shapes"]:
            glyph["layers"] = [clayer]
            replaced += 1

    # Add extra punctuation / numeral glyphs from arabic.glyphs that aren't in arabic.babelfont
    # (skipping Arabic Presentation Forms U+FB50..U+FEFF which arabic.babelfont intentionally excludes)
    added = 0
    for name, bg in sorted(baked_by_name.items()):
        if name in existing_names:
            continue
        cps = list(bg.get("codepoints") or [])
        if any(0xFB50 <= int(cp) <= 0xFEFF for cp in cps):
            continue
        blayer = (bg.get("layers") or [None])[0]
        if not blayer:
            continue
        clayer = _compact_layer(blayer, name)
        cat = bg.get("category") or "Base"
        if isinstance(cat, dict):
            cat = next(iter(cat.values()), "Base")
        existing["glyphs"].append(
            {
                "name": name,
                "category": cat,
                "codepoints": cps,
                "exported": True,
                "layers": [clayer],
                "format_specific": {},
            }
        )
        added += 1

    dst.write_text(
        json.dumps(existing, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(
        f"Baked {dst.relative_to(EDITOR)} "
        f"(updated {replaced} Arabic stroked outlines, added {added} punctuation/numeral glyphs, total {len(existing['glyphs'])})"
    )


def main() -> None:
    bake_lcg("latin", "counterpunch_latin", "Counterpunch Latin Stand-in")
    bake_lcg("cyrillic", "counterpunch_cyrillic", "Counterpunch Cyrillic Stand-in")
    bake_lcg("greek", "counterpunch_greek", "Counterpunch Greek Stand-in")
    bake_arabic()
    tools_dir = str(Path(__file__).resolve().parent)
    if tools_dir not in sys.path:
        sys.path.insert(0, tools_dir)
    import build_language_previews

    build_language_previews.main()


if __name__ == "__main__":
    main()
