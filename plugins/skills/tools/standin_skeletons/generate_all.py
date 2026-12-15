#!/usr/bin/env python3
"""Generate geometric single-line skeleton `.glyphs` assets for the four writing script skills.

Run from the editor repo:
    python3 plugins/skills/tools/standin_skeletons/generate_all.py

Produces:
    plugins/skills/latin/assets/latin.glyphs
    plugins/skills/cyrillic/assets/cyrillic.glyphs
    plugins/skills/greek/assets/greek.glyphs
    plugins/skills/arabic/assets/arabic.glyphs
"""

from __future__ import annotations

import gzip
import json
import sys
import unicodedata
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent.parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from standin_skeletons.arabic import build_arabic_named  # noqa: E402
from standin_skeletons.cyrillic import build_cyrillic  # noqa: E402
from standin_skeletons.geom import SAnchor, SComp, SGlyph, write_glyphs3  # noqa: E402
from standin_skeletons.greek import build_greek  # noqa: E402
from standin_skeletons.latin import build_latin  # noqa: E402
from standin_skeletons.shared import build_shared  # noqa: E402

EDITOR = Path(__file__).resolve().parents[4]
SKILLS = EDITOR / "plugins" / "skills"
GLYPH_DATA = EDITOR / "webapp" / "data" / "glyph-data.json.gz"
CATALOG = EDITOR / "webapp" / "data" / "languages-catalog.json"
ARABIC_BABELFONT = SKILLS / "arabic" / "counterpunch_arabic" / "data" / "arabic.babelfont"


def load_glyph_names() -> dict[int, str]:
    records = json.loads(gzip.open(GLYPH_DATA, "rt", encoding="utf-8").read())
    return {int(r["codepoint"]): str(r["glyph_name"]) for r in records}


def canonical_parts(cp: int) -> list[int] | None:
    d = unicodedata.decomposition(chr(cp))
    if not d or d.startswith("<"):
        return None
    parts = [int(x, 16) for x in d.split()]
    out: list[int] = []
    for p in parts:
        sub = canonical_parts(p)
        if sub:
            out.extend(sub)
        else:
            out.append(p)
    return out


def catalog_codepoints(cat: dict, script: str) -> tuple[list[int], dict[int, list[int]]]:
    chars: set[int] = set()
    for lang in cat["langs"][script]:
        for key in ("base", "m", "a"):
            for tok in (lang.get(key) or "").split():
                for ch in tok:
                    chars.add(ord(ch))
        for key in ("n", "p", "d", "c"):
            idx = lang.get(key)
            if isinstance(idx, int) and idx < len(cat["str"]):
                for tok in cat["str"][idx].split():
                    for ch in tok:
                        chars.add(ord(ch))
    all_needed = set(chars)
    composites: dict[int, list[int]] = {}
    for cp in list(chars):
        parts = canonical_parts(cp)
        if parts:
            composites[cp] = parts
            all_needed.update(parts)
    drawn = sorted(cp for cp in all_needed if cp not in composites)
    return drawn, composites


def _place_composite(
    base_glyph: SGlyph,
    mark_glyphs: list[SGlyph],
    name: str,
    cp: int,
) -> SGlyph:
    comps: list[SComp] = [SComp(ref=base_glyph.name, dx=0.0, dy=0.0)]
    avail = {a.name: (a.x, a.y) for a in base_glyph.anchors}
    for mg in mark_glyphs:
        m_ancs = {a.name: (a.x, a.y) for a in mg.anchors}
        dx, dy = 0.0, 0.0
        for aname, (mx, my) in m_ancs.items():
            if aname.startswith("_"):
                target = avail.get(aname[1:])
                if target is not None:
                    dx, dy = target[0] - mx, target[1] - my
                    break
        comps.append(SComp(ref=mg.name, dx=dx, dy=dy))
        for aname, (mx, my) in m_ancs.items():
            if not aname.startswith("_"):
                avail[aname] = (mx + dx, my + dy)
    return SGlyph(name=name, codepoint=cp, width=base_glyph.width, components=comps)


def build_lcg_glyphs(
    script_key: str,
    family_name: str,
    script_specs: dict[int, tuple],
    shared_specs: dict[int, tuple],
    cp_to_name: dict[int, str],
    cat: dict,
    out_path: Path,
) -> None:
    drawn_cps, composites = catalog_codepoints(cat, script_key)
    combined = {**shared_specs, **script_specs}
    by_cp: dict[int, SGlyph] = {}
    glyphs: list[SGlyph] = []
    missing: list[tuple[int, str]] = []

    for cp in drawn_cps:
        name = cp_to_name.get(cp, f"uni{cp:04X}")
        spec = combined.get(cp)
        if spec is None:
            missing.append((cp, name))
            continue
        paths, anchors, width = spec
        is_mark = unicodedata.category(chr(cp)).startswith("M")
        g = SGlyph(
            name=name,
            codepoint=cp,
            width=0.0 if is_mark else float(width or 500.0),
            paths=paths,
            anchors=anchors,
            category="Mark" if is_mark else None,
        )
        by_cp[cp] = g
        glyphs.append(g)

    for cp, parts in sorted(composites.items()):
        name = cp_to_name.get(cp, f"uni{cp:04X}")
        if all(p in by_cp for p in parts):
            base = by_cp[parts[0]]
            marks = [by_cp[p] for p in parts[1:]]
            g = _place_composite(base, marks, name, cp)
            by_cp[cp] = g
            glyphs.append(g)

    if missing:
        raise RuntimeError(
            f"{script_key}: missing {len(missing)} drawn glyphs: "
            + ", ".join(f"U+{cp:04X} ({n})" for cp, n in missing[:20])
        )

    write_glyphs3(out_path, family_name, glyphs)
    print(f"Wrote {out_path.relative_to(EDITOR)} ({len(glyphs)} glyphs: {len(drawn_cps)} drawn, {len(composites)} composites)")


def build_arabic_glyphs(
    shared_specs: dict[int, tuple],
    cp_to_name: dict[int, str],
    cat: dict,
    out_path: Path,
) -> None:
    named = build_arabic_named(ARABIC_BABELFONT)
    existing = json.loads(ARABIC_BABELFONT.read_text(encoding="utf-8"))
    existing_cp_by_name = {
        g["name"]: (g.get("codepoints") or [None])[0]
        for g in existing.get("glyphs") or []
    }
    existing_cat_by_name = {
        g["name"]: g.get("category")
        for g in existing.get("glyphs") or []
    }

    glyphs: list[SGlyph] = []
    seen_names: set[str] = set()
    seen_cps: set[int] = set()

    # 1. All named Arabic drawn glyphs (skeletons, dots, marks, connections)
    name_to_cp = {n: cp for cp, n in cp_to_name.items()}
    for name in sorted(named):
        paths, anchors, width = named[name]
        cp = existing_cp_by_name.get(name)
        if cp is None and name in name_to_cp:
            cp = name_to_cp[name]
        is_mark = existing_cat_by_name.get(name) == "Mark" or (
            cp is not None and unicodedata.category(chr(cp)).startswith("M")
        )
        g = SGlyph(
            name=name,
            codepoint=cp,
            width=0.0 if is_mark else float(width),
            paths=paths,
            anchors=anchors,
            category="Mark" if is_mark else None,
        )
        glyphs.append(g)
        seen_names.add(name)
        if cp is not None:
            seen_cps.add(int(cp))

    # 2. All shared punctuation, numerals, symbols from Arabic catalog not already present
    drawn_cps, _ = catalog_codepoints(cat, "Arab")
    for cp in drawn_cps:
        if cp in seen_cps:
            continue
        name = cp_to_name.get(cp, f"uni{cp:04X}")
        if name in seen_names:
            continue
        spec = shared_specs.get(cp)
        if spec is None:
            continue
        paths, anchors, width = spec
        is_mark = unicodedata.category(chr(cp)).startswith("M")
        glyphs.append(
            SGlyph(
                name=name,
                codepoint=cp,
                width=0.0 if is_mark else float(width or 500.0),
                paths=paths,
                anchors=anchors,
                category="Mark" if is_mark else None,
            )
        )
        seen_names.add(name)
        seen_cps.add(cp)

    write_glyphs3(out_path, "Counterpunch Arabic Stand-in", glyphs)
    print(f"Wrote {out_path.relative_to(EDITOR)} ({len(glyphs)} drawn glyphs)")


def main() -> None:
    cp_to_name = load_glyph_names()
    cat = json.loads(CATALOG.read_text(encoding="utf-8"))
    shared = build_shared()

    build_lcg_glyphs(
        "Latn",
        "Counterpunch Latin Stand-in",
        build_latin(),
        shared,
        cp_to_name,
        cat,
        SKILLS / "latin" / "assets" / "latin.glyphs",
    )
    build_lcg_glyphs(
        "Cyrl",
        "Counterpunch Cyrillic Stand-in",
        build_cyrillic(),
        shared,
        cp_to_name,
        cat,
        SKILLS / "cyrillic" / "assets" / "cyrillic.glyphs",
    )
    build_lcg_glyphs(
        "Grek",
        "Counterpunch Greek Stand-in",
        build_greek(),
        shared,
        cp_to_name,
        cat,
        SKILLS / "greek" / "assets" / "greek.glyphs",
    )
    build_arabic_glyphs(
        shared,
        cp_to_name,
        cat,
        SKILLS / "arabic" / "assets" / "arabic.glyphs",
    )


if __name__ == "__main__":
    main()
