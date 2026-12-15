"""Load bundled stand-in outlines from a skill's `.babelfont` data file."""

from __future__ import annotations

import gzip
import json
from importlib.resources import files
from typing import Any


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

    def _resolve_name(self, name: str) -> str | None:
        if name in self.glyphs:
            return name
        if name in self.aliases:
            return self.aliases[name]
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
        return None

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
