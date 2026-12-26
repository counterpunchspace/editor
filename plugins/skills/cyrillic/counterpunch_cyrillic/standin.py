"""Load bundled stand-in outlines and kerning groups from a skill's `.babelfont` data file."""

from __future__ import annotations

import gzip
import json
import unicodedata
from importlib.resources import files
from typing import Any

_TABULAR_SUFFIXES = frozenset({"tf", "tosf", "tnum", "tlf", "tab"})
_MINI_OR_MIRROR_FEATURES = frozenset(
    {"sups", "subs", "sinf", "numr", "dnom", "ordn", "rtlm"}
)
_MINI_OR_MIRROR_SUFFIXES = frozenset(
    {"sups", "sup", "subs", "sub", "sinf", "numr", "num", "dnom", "den", "ordn", "rtlm"}
)
_SC_FEATURES = frozenset({"smcp", "c2sc"})
_SC_SUFFIXES = frozenset({"sc", "smcp", "c2sc"})
_PC_FEATURES = frozenset({"pcap", "c2pc"})
_PC_SUFFIXES = frozenset({"pc", "pcap", "c2pc"})
_CASE_SUFFIXES = frozenset({"case", "cap", "uc"})
_OSF_SUFFIXES = frozenset({"osf", "onum"})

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
        # Prefer the user font's own codepoint for `name` first (e.g. Glyphs `hyphen` = U+002D
        # vs Unicode `hyphen` = U+2010).
        cp = font_cp_by_name.get(name)
        if cp is not None:
            left, right = self._groups_for_codepoint(cp)
            if left is not None or right is not None:
                return left, right
        resolved = self._resolve_name(name)
        if resolved is not None:
            left = self.left_group_by_name.get(resolved)
            right = self.right_group_by_name.get(resolved)
            if left is not None or right is not None:
                return left, right
            cps = self.glyphs.get(resolved, {}).get("codepoints") or []
            if cps:
                return self._groups_for_codepoint(int(cps[0]))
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

        Prefers OpenType feature roles (`tabular`, `features`, `featureSource`)
        extracted from the font's feature code, with glyph-name suffixes as
        fallback. Precedence per glyph:
        1. Marks, tabular glyphs (`tnum` / `.tf` / `.tosf`), and mini-scale or
           mirrored glyphs (`sups`, `subs`, `numr`, `dnom`, `ordn`, `rtlm`)
           stay ungrouped.
        2. Dedicated namespaces (`smcp`/`c2sc` -> `.sc`, `pcap`/`c2pc` -> `.pc`,
           `case` -> `.case`, `onum`/`.osf` -> `.osf`, `titl` -> `.titl`).
        3. Exact glyph name in `.babelfont` (with script-tag alias support).
        4. Unicode codepoint in `.babelfont` (with NFD decomposition fallback).
        5. Option A suffix / `featureSource` base inference (`A.ss01`, `a.alt`,
           `Ograve.locl`, `zero.zero`).
        """
        font_cp_by_name: dict[str, int] = {}
        for glyph in glyphs:
            gname = str(glyph.get("name") or "")
            cps = glyph.get("codepoints") or []
            if gname and cps:
                font_cp_by_name[gname] = int(cps[0])

        result: dict[str, dict[str, Any]] = {}
        for glyph in glyphs:
            name = str(glyph.get("name") or "")
            if not name or str(glyph.get("category") or "") == "Mark":
                continue

            feat_set = {str(t) for t in (glyph.get("features") or []) if t}
            feature_source = str(glyph.get("featureSource") or "")
            codepoints = glyph.get("codepoints") or []
            parts = name.split(".")
            root = parts[0]
            suffixes = parts[1:]
            suffix_set = set(suffixes)

            # 1a. Tabular glyphs must never be kerned (wins over `.zero`, `.case`, etc.).
            # Emit `{"exclude": True}` so `ReplaceAll` explicitly removes any existing group.
            if (
                glyph.get("tabular") is True
                or "tnum" in feat_set
                or bool(suffix_set & _TABULAR_SUFFIXES)
            ):
                result[name] = {"exclude": True}
                continue

            # 1b. Mini-scale & mirrored glyphs must never inherit full-size groups.
            if (
                bool(feat_set & _MINI_OR_MIRROR_FEATURES)
                or bool(suffix_set & _MINI_OR_MIRROR_SUFFIXES)
                or name.endswith("superior")
                or name.endswith("inferior")
            ):
                continue

            base_candidates: list[str] = []
            if feature_source:
                src_root = feature_source.split(".", 1)[0]
                if src_root:
                    base_candidates.append(src_root)
            if root and root not in base_candidates:
                base_candidates.append(root)

            def _resolve_upper_namespace(tag: str) -> tuple[str | None, str | None]:
                for cand in base_candidates:
                    base_cp = self._codepoint_for_root(cand, font_cp_by_name)
                    if base_cp is None:
                        continue
                    upper = chr(base_cp).upper()
                    if len(upper) != 1:
                        continue
                    u_left, u_right = self._groups_for_codepoint(ord(upper))
                    if u_left or u_right:
                        return (
                            f"{u_left}.{tag}" if u_left else None,
                            f"{u_right}.{tag}" if u_right else None,
                        )
                return None, None

            def _resolve_base_namespace(tag: str) -> tuple[str | None, str | None]:
                for cand in base_candidates:
                    b_left, b_right = self._groups_for_name(cand, font_cp_by_name)
                    if b_left or b_right:
                        return (
                            f"{b_left}.{tag}" if b_left else None,
                            f"{b_right}.{tag}" if b_right else None,
                        )
                return None, None

            left: str | None = None
            right: str | None = None

            # 2. Dedicated namespaces (feature code first, suffix fallback).
            if bool(feat_set & _SC_FEATURES) or bool(suffix_set & _SC_SUFFIXES):
                left, right = _resolve_upper_namespace("sc")
            elif bool(feat_set & _PC_FEATURES) or bool(suffix_set & _PC_SUFFIXES):
                left, right = _resolve_upper_namespace("pc")
            elif "case" in feat_set or bool(suffix_set & _CASE_SUFFIXES):
                left, right = _resolve_base_namespace("case")
            elif "onum" in feat_set or bool(suffix_set & _OSF_SUFFIXES):
                left, right = _resolve_base_namespace("osf")
            elif "titl" in feat_set or "titl" in suffix_set:
                left, right = _resolve_base_namespace("titl")
            else:
                # 3. Exact match in `.babelfont` (overrides inference).
                resolved = self._resolve_name(name)
                if resolved is not None:
                    left = self.left_group_by_name.get(resolved)
                    right = self.right_group_by_name.get(resolved)

                # 4. Codepoint lookup (+ NFD fallback).
                if left is None and right is None and codepoints:
                    left, right = self._groups_for_codepoint(int(codepoints[0]))

                # 5. Option A suffix / `featureSource` inference.
                if left is None and right is None and (suffixes or feature_source):
                    for cand in base_candidates:
                        left, right = self._groups_for_name(cand, font_cp_by_name)
                        if left is not None or right is not None:
                            break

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
