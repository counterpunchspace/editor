"""Greek composition recipes from Unicode canonical decomposition."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from counterpunch_greek.standin import StandInFontSource

Lookup = Callable[[int], dict[str, Any] | None]

_ABOVE_MARKS = {
    0x0300, 0x0301, 0x0304, 0x0306, 0x0308, 0x0313, 0x0314,
    0x0342, 0x0343, 0x0344,
}
_BELOW_MARKS = {0x0345}


class GreekCompositionProvider:
    provider_id = "space.counterpunch.greek"
    capability = "composition:greek:default"
    claims = {"writing_scripts": ["Greek"]}
    inherits = ["space.counterpunch.lcg"]
    version = "1.0.0"

    def __init__(self) -> None:
        self._standin: StandInFontSource | None = None

    def _get_standin(self) -> StandInFontSource:
        if self._standin is None:
            self._standin = StandInFontSource("counterpunch_greek", "greek.babelfont")
        return self._standin

    def drawings(self, names: list[str]) -> dict[str, Any]:
        return self._get_standin().drawings(names)

    def recipe(self, codepoint: int, lookup: Lookup) -> dict[str, Any] | None:
        cp = int(codepoint)
        requested = lookup(cp)
        if requested is None or requested.get("script") != "Greek":
            return None
        flat = _flatten(cp, lookup, set())
        if flat is None:
            return None
        components = [
            {
                "codepoint": part,
                "role": "mark" if _is_mark(lookup(part)) else "base",
            }
            for part in flat
        ]
        if not components or components[0]["role"] == "mark":
            return None
        if any(component["role"] != "mark" for component in components[1:]):
            return None
        return {"components": components, "source": "unicode"}

    def anchors(self, codepoint: int) -> list[str]:
        cp = int(codepoint)
        if cp in _ABOVE_MARKS:
            return ["_top", "top"]
        if cp in _BELOW_MARKS:
            return ["_bottom", "bottom"]
        if 0x0370 <= cp <= 0x03FF or 0x1F00 <= cp <= 0x1FFF:
            return ["top", "bottom"]
        return []

    def anchor_positions(self, requests: list[dict[str, Any]]) -> list[dict[str, Any]]:
        positioned = []
        for request in requests:
            positions: dict[str, list[float]] = {}
            metrics = request.get("metrics") or {}
            width = float(request.get("width") or 0)
            bbox = _bbox(request.get("bbox"))
            role = str(request.get("role") or "lower")
            x_center = (bbox[0] + bbox[2]) / 2 if bbox else width / 2
            top_y = (
                bbox[3]
                if bbox
                else float(metrics.get("capheight" if role == "upper" else "xheight") or 500)
            )
            bottom_y = bbox[1] if bbox else 0.0
            for name in request.get("names") or []:
                if name == "top":
                    positions[name] = [round(x_center), round(top_y)]
                elif name == "_top":
                    positions[name] = [
                        round(x_center),
                        round(bbox[1] if bbox else float(metrics.get("xheight") or 500)),
                    ]
                elif name == "bottom":
                    positions[name] = [round(x_center), round(bottom_y)]
                elif name == "_bottom":
                    positions[name] = [round(x_center), round(bbox[3] if bbox else 0.0)]
            positioned.append(
                {
                    "glyph_name": request.get("glyph_name"),
                    "station_id": request.get("station_id"),
                    "positions": positions,
                }
            )
        return positioned

    def kerning_groups(self, glyphs: list[dict[str, Any]]) -> dict[str, dict[str, str]]:
        return self._get_standin().kerning_groups(glyphs)


def _bbox(value: Any) -> tuple[float, float, float, float] | None:
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        return None
    return tuple(float(item) for item in value)  # type: ignore[return-value]


def _flatten(codepoint: int, lookup: Lookup, seen: set[int]) -> list[int] | None:
    if codepoint in seen:
        return None
    record = lookup(codepoint)
    if record is None:
        return None
    decomposition = str(record.get("decomposition") or "").strip()
    if not decomposition or decomposition.startswith("<"):
        return None
    seen.add(codepoint)
    parts: list[int] = []
    for token in decomposition.split():
        if token.startswith("<"):
            return None
        parts.append(int(token, 16))
    flat: list[int] = []
    for part in parts:
        nested = lookup(part)
        nested_decomposition = str((nested or {}).get("decomposition") or "").strip()
        if nested_decomposition and not nested_decomposition.startswith("<"):
            expanded = _flatten(part, lookup, seen)
            if expanded is None:
                return None
            flat.extend(expanded)
        else:
            flat.append(part)
    return flat


def _is_mark(record: dict[str, Any] | None) -> bool:
    if record is None:
        return False
    category = str(record.get("general_category") or record.get("category") or "")
    return category.startswith("M")
