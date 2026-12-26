"""Load bundled stand-in outlines and kerning groups from a skill's `.babelfont` data file."""

from __future__ import annotations

import gzip
import json
import unicodedata
from importlib.resources import files
from typing import Any

# Common Glyphs/AGL base-name fallbacks for unencoded `.sc` / `.smcp` and suffixed variants.
_GLYPH_NAME_TO_CHAR: dict[str, str] = {
    "ae": "æ",
    "AE": "Æ",
    "oe": "œ",
    "OE": "Œ",
    "oslash": "ø",
    "Oslash": "Ø",
    "eth": "ð",
    "Eth": "Ð",
    "thorn": "þ",
    "Thorn": "Þ",
    "lslash": "ł",
    "Lslash": "Ł",
    "dcroat": "đ",
    "Dcroat": "Đ",
    "hbar": "ħ",
    "Hbar": "Ħ",
    "eng": "ŋ",
    "Eng": "Ŋ",
    "germandbls": "ß",
    "dotlessi": "ı",
    "dotlessj": "ȷ",
}


def _shift_paths(
    paths: list[dict[str, Any]], dx: float, dy: float
) -> list[dict[str, Any]]:
    if dx == 0.0 and dy == 0.0:
        return paths
    shifted = []
    for path in paths:
        nodes = []
        for node in path.get("nodes") or []:
            copied = dict(node)
            copied["x"] = float(node.get("x") or 0) + dx
            copied["y"] = float(node.get("y") or 0) + dy
            nodes.append(copied)
        shifted.append({"closed": path.get("closed", True), "nodes": nodes})
    return shifted


class StandInFontSource:
    def __init__(self, package: str, filename: str) -> None:
        pkg = files(package)
        gz_path = pkg.joinpath(f"data/{filename}.gz")
        if gz_path.is_file():
            raw = gzip.decompress(gz_path.read_bytes()).decode("utf-8")
        else:
            raw = pkg.joinpath(f"data/{filename}").read_text(encoding="utf-8")
        font = json.loads(raw)
        self.upm = int(font.get("upm") or 1000)
        self.glyphs = {g["name"]: g for g in font.get("glyphs") or []}
        self.by_codepoint: dict[int, str] = {}
        self.aliases: dict[str, str] = {}
        for g in font.get("glyphs") or []:
            gname = g["name"]
            cps = g.get("codepoints") or []
            if len(cps) == 1:
                self.by_codepoint[int(cps[0])] = gname
            for suf in ("-lat", "-cyr", "-gr"):
                if gname.endswith(suf):
                    base = gname[: -len(suf)]
                    self.aliases.setdefault(base, gname)
                    if suf == "-cyr":
                        self.aliases.setdefault(f"{base}-cy", gname)
                    elif suf == "-gr":
                        self.aliases.setdefault(f"{base}-grek", gname)

        # Kerning group reverse lookups directly from the `.babelfont` file:
        # `second_kern_groups` = left side (LKG), `first_kern_groups` = right side (RKG).
        self.left_group_by_name: dict[str, str] = {}
        self.right_group_by_name: dict[str, str] = {}
        for group_name, members in (font.get("second_kern_groups") or {}).items():
            for member in members or []:
                self.left_group_by_name[str(member)] = str(group_name)
        for group_name, members in (font.get("first_kern_groups") or {}).items():
            for member in members or []:
                self.right_group_by_name[str(member)] = str(group_name)

        self.left_group_by_cp: dict[int, str] = {}
        self.right_group_by_cp: dict[int, str] = {}
        for cp, gname in self.by_codepoint.items():
            left = self.left_group_by_name.get(gname)
            right = self.right_group_by_name.get(gname)
            if left:
                self.left_group_by_cp[cp] = left
            if right:
                self.right_group_by_cp[cp] = right

    def _resolve_name(self, name: str) -> str | None:
        if name in self.glyphs:
            return name
        if name in self.aliases:
            return self.aliases[name]
        for suf in ("-lat", "-cyr", "-cy", "-gr", "-grek"):
            if name.endswith(suf):
                stripped = name[: -len(suf)]
                if stripped in self.glyphs:
                    return stripped
                if stripped in self.aliases:
                    return self.aliases[stripped]
        if name.startswith("uni") and len(name) >= 7:
            try:
                cp = int(name[3:], 16)
                return self.by_codepoint.get(cp)
            except ValueError:
                pass
        if name.startswith("u") and len(name) >= 5 and name[1:].isalnum():
            try:
                cp = int(name[1:], 16)
                return self.by_codepoint.get(cp)
            except ValueError:
                pass
        ch = _GLYPH_NAME_TO_CHAR.get(name)
        if ch:
            return self.by_codepoint.get(ord(ch))
        return None

    def _groups_for_codepoint(self, cp: int) -> tuple[str | None, str | None]:
        left = self.left_group_by_cp.get(cp)
        right = self.right_group_by_cp.get(cp)
        if left is not None or right is not None:
            return left, right
        # NFD canonical decomposition fallback for precomposed accented letters
        # not explicitly listed in the stand-in `.babelfont`.
        decomposed = unicodedata.normalize("NFD", chr(cp))
        if len(decomposed) > 1:
            base_cp = ord(decomposed[0])
            return self.left_group_by_cp.get(base_cp), self.right_group_by_cp.get(base_cp)
        return None, None

    def _groups_for_name(
        self, name: str, font_cp_by_name: dict[str, int]
    ) -> tuple[str | None, str | None]:
        resolved = self._resolve_name(name)
        if resolved is not None:
            left = self.left_group_by_name.get(resolved)
            right = self.right_group_by_name.get(resolved)
            if left is not None or right is not None:
                return left, right
            cps = self.glyphs.get(resolved, {}).get("codepoints") or []
            if cps:
                return self._groups_for_codepoint(int(cps[0]))
        cp = font_cp_by_name.get(name)
        if cp is not None:
            return self._groups_for_codepoint(cp)
        return None, None

    def _codepoint_for_root(
        self, root: str, font_cp_by_name: dict[str, int]
    ) -> int | None:
        cp = font_cp_by_name.get(root)
        if cp is not None:
            return cp
        resolved = self._resolve_name(root)
        if resolved is not None:
            cps = self.glyphs.get(resolved, {}).get("codepoints") or []
            if cps:
                return int(cps[0])
        base = root
        for suf in ("-lat", "-cyr", "-cy", "-gr", "-grek"):
            if base.endswith(suf):
                base = base[: -len(suf)]
                break
        if len(base) == 1:
            return ord(base)
        ch = _GLYPH_NAME_TO_CHAR.get(base)
        if ch:
            return ord(ch)
        return None

    def kerning_groups(
        self, glyphs: list[dict[str, Any]]
    ) -> dict[str, dict[str, str]]:
        """Return canonical kerning groups read from the skill's `.babelfont`.

        Resolution order per glyph:
        1. Small caps (`.sc` / `.smcp`): uppercase base groups with `.sc` suffix.
        2. Exact glyph name in `.babelfont` (with script-tag alias support).
        3. Unicode codepoint in `.babelfont` (with NFD decomposition fallback).
        4. Suffix-stripped base inference (Option A: e.g. `A.ss01`, `a.alt`, `Ograve.locl`).
        """
        font_cp_by_name: dict[str, int] = {}
        for glyph in glyphs:
            gname = str(glyph.get("name") or "")
            cps = glyph.get("codepoints") or []
            if gname and cps:
                font_cp_by_name[gname] = int(cps[0])

        result: dict[str, dict[str, str]] = {}
        for glyph in glyphs:
            name = str(glyph.get("name") or "")
            if not name or str(glyph.get("category") or "") == "Mark":
                continue
            codepoints = glyph.get("codepoints") or []
            parts = name.split(".")
            root = parts[0]
            suffixes = parts[1:]

            left: str | None = None
            right: str | None = None

            # 1. Small caps (`.sc` / `.smcp`) get dedicated `.sc` groups from uppercase base.
            if any(s in ("sc", "smcp") for s in suffixes):
                base_cp = self._codepoint_for_root(root, font_cp_by_name)
                if base_cp is not None:
                    upper = chr(base_cp).upper()
                    if len(upper) == 1:
                        u_left, u_right = self._groups_for_codepoint(ord(upper))
                        left = f"{u_left}.sc" if u_left else None
                        right = f"{u_right}.sc" if u_right else None
            else:
                # 2. Exact match in `.babelfont` (overrides inference).
                resolved = self._resolve_name(name)
                if resolved is not None:
                    left = self.left_group_by_name.get(resolved)
                    right = self.right_group_by_name.get(resolved)

                # 3. Codepoint lookup (+ NFD fallback).
                if left is None and right is None and codepoints:
                    left, right = self._groups_for_codepoint(int(codepoints[0]))

                # 4. Option A suffix inference (e.g. `A.ss01`, `a.alt`, `O.locl`).
                if left is None and right is None and suffixes:
                    left, right = self._groups_for_name(root, font_cp_by_name)

            entry: dict[str, str] = {}
            if left:
                entry["left"] = left
            if right:
                entry["right"] = right
            if entry:
                result[name] = entry
        return result

    def drawing(
        self, name: str, _depth: int = 0, _stack: frozenset[str] | None = None
    ) -> dict[str, Any] | None:
        resolved = self._resolve_name(name)
        if resolved is None or _depth > 5 or resolved in (_stack or frozenset()):
            return None
        glyph = self.glyphs.get(resolved)
        if glyph is None:
            return None
        layer = (glyph.get("layers") or [None])[0]
        if not isinstance(layer, dict):
            return None
        paths: list[dict[str, Any]] = []
        for shape in layer.get("shapes") or []:
            nodes = shape.get("nodes")
            if isinstance(nodes, list) and nodes:
                paths.append(
                    {"closed": bool(shape.get("closed", True)), "nodes": nodes}
                )
        anchors = [
            {
                "name": a.get("name"),
                "x": float(a.get("x") or 0),
                "y": float(a.get("y") or 0),
            }
            for a in layer.get("anchors") or []
            if a.get("name")
        ]
        if not paths:
            next_stack = (_stack or frozenset()) | {name}
            for shape in layer.get("shapes") or []:
                ref = shape.get("reference")
                if not isinstance(ref, str) or not ref:
                    continue
                child = self.drawing(ref, _depth + 1, next_stack)
                if child is None:
                    continue
                tr = shape.get("transform") or {}
                trans = tr.get("translation") if isinstance(tr, dict) else None
                dx = float(trans[0]) if isinstance(trans, list) and len(trans) >= 2 else 0.0
                dy = float(trans[1]) if isinstance(trans, list) and len(trans) >= 2 else 0.0
                paths.extend(_shift_paths(child.get("paths") or [], dx, dy))
        if not paths and not anchors:
            return None
        return {
            "upm": self.upm,
            "width": float(layer.get("width") or 0),
            "paths": paths,
            "anchors": anchors,
        }

    def drawings(self, names: list[str]) -> dict[str, Any]:
        found: dict[str, Any] = {}
        for name in names:
            d = self.drawing(str(name))
            if d is not None:
                found[str(name)] = d
        return found
