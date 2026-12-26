"""Arabic composition recipes read from the bundled composition font."""

from __future__ import annotations

from typing import Any

from counterpunch_arabic.font_source import get_arabic_font_source, _split
from counterpunch_arabic.renames import ArabicRenames


class ArabicCompositionProvider:
    provider_id = "space.counterpunch.arabic"
    capability = "composition:arabic:default"
    claims = {"writing_scripts": ["Arabic"]}
    version = "1.0.0"

    def __init__(self) -> None:
        pass

    @property
    def _font(self) -> Any:
        return get_arabic_font_source()

    def recipe(self, codepoint: int, lookup: Any = None) -> dict[str, Any] | None:
        record = lookup(int(codepoint)) if lookup is not None else None
        if record is not None and record.get("script") not in ("Arabic", None, ""):
            return None
        if record is not None and record.get("script") != "Arabic":
            return None
        stored = self._font.characters.get(_identity(int(codepoint)))
        if stored is None:
            return None
        recipe: dict[str, Any] = {"source": "arabic", "positions": stored["positions"]}
        if stored.get("decompose"):
            recipe["decompose"] = stored["decompose"]
        return recipe

    def recipe_for_name(self, name: str) -> dict[str, Any] | None:
        entry = self._font.unencoded.get(name)
        if entry is None:
            return self._form_recipe(name)
        recipe: dict[str, Any] = {
            "source": "arabic",
            "positions": entry.get("positions") or {},
            "category": entry.get("category") or "Mark",
        }
        if entry.get("components"):
            recipe["components"] = list(entry["components"])
        return recipe

    def _form_recipe(self, name: str) -> dict[str, Any] | None:
        # A positional form of an unencoded glyph, such as lam_alef-ar.fina,
        # needs its own category. Without one the host makes it a mark.
        root, suffix = _split(name)
        if not suffix or root not in self._font.unencoded:
            return None
        if name not in self._font.glyphs:
            return None
        recipe: dict[str, Any] = {
            "source": "arabic",
            "positions": {},
            "category": self._font.category(name),
        }
        components = self._font.components(name)
        if components:
            recipe["components"] = [self._font.token_for(part) for part in components]
        return recipe

    def anchors(self, identity_or_name: int | str) -> list[str]:
        if isinstance(identity_or_name, int):
            key = _identity(identity_or_name)
        else:
            key = str(identity_or_name)
        name = self._font.name_for_token(key)
        if name is None:
            return []
        return self._font.anchor_names(name)

    def drawings(self, names: list[str]) -> dict[str, Any]:
        return self._font.drawings(names)

    def anchor_positions(self, requests: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return self._font.anchor_positions(requests)

    def rename_suggestions(
        self, glyphs: list[dict[str, Any]], renames: dict[str, str] | None = None
    ) -> dict[str, str]:
        return ArabicRenames().rename_suggestions(glyphs, renames)

    def kerning_groups(self, glyphs: list[dict[str, Any]]) -> dict[str, dict[str, str]]:
        return self._font.kerning_groups(glyphs)


def _identity(codepoint: int) -> str:
    if codepoint <= 0xFFFF:
        return f"uni{codepoint:04X}"
    return f"uni{codepoint:X}"
