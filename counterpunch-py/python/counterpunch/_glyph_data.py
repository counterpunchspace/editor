"""Lazy-loaded offline Unicode glyph-data index bundled with `counterpunch`.

Loads `counterpunch/data/glyph-data.json.gz` (615 KB) on first access only,
paying zero import-time or memory cost when `glyph.glyphData` is not used.
"""

from __future__ import annotations

import gzip
import json
from pathlib import Path
from typing import Any

_BY_CODEPOINT: dict[int, dict[str, Any]] | None = None
_BY_NAME: dict[str, dict[str, Any]] | None = None
_CODEPOINT_NAMES: dict[int, str] | None = None

_DATA_FILE = Path(__file__).resolve().parent / "data" / "glyph-data.json.gz"


def _ensure_loaded() -> None:
    global _BY_CODEPOINT, _BY_NAME, _CODEPOINT_NAMES
    if _BY_CODEPOINT is not None:
        return
    if not _DATA_FILE.is_file():
        _BY_CODEPOINT = {}
        _BY_NAME = {}
        _CODEPOINT_NAMES = {}
        return
    raw = gzip.decompress(_DATA_FILE.read_bytes())
    records: list[dict[str, Any]] = json.loads(raw)
    by_cp: dict[int, dict[str, Any]] = {}
    by_name: dict[str, dict[str, Any]] = {}
    cp_names: dict[int, str] = {}
    for rec in records:
        cp = rec.get("codepoint")
        if isinstance(cp, int):
            if "character" not in rec:
                try:
                    rec["character"] = chr(cp)
                except ValueError:
                    pass
            by_cp[cp] = rec
            gname = rec.get("glyph_name")
            if isinstance(gname, str) and gname:
                cp_names[cp] = gname
                by_name.setdefault(gname, rec)
    _BY_CODEPOINT = by_cp
    _BY_NAME = by_name
    _CODEPOINT_NAMES = cp_names


def is_loaded() -> bool:
    """Return True if the bundled glyph-data index has been loaded into memory."""
    return _BY_CODEPOINT is not None


def get_glyph_data_for_codepoint(codepoint: int) -> dict[str, Any] | None:
    """Look up a Unicode glyph-data record by integer codepoint."""
    _ensure_loaded()
    assert _BY_CODEPOINT is not None
    rec = _BY_CODEPOINT.get(int(codepoint))
    return dict(rec) if rec is not None else None


def get_glyph_data_for_name(name: str) -> dict[str, Any] | None:
    """Look up a Unicode glyph-data record by canonical Counterpunch glyph name."""
    _ensure_loaded()
    assert _BY_NAME is not None
    rec = _BY_NAME.get(name)
    return dict(rec) if rec is not None else None


def codepoint_name_map() -> dict[int, str]:
    """Return a `{codepoint: glyph_name}` mapping for all bundled Unicode records."""
    _ensure_loaded()
    assert _CODEPOINT_NAMES is not None
    return _CODEPOINT_NAMES


def resolve_glyph_data(font: Any, glyph_name: str, codepoints: list[int]) -> dict[str, Any] | None:
    """Mirror `babelfont-model.ts` `Glyph.glyphData` resolution."""
    base_name = glyph_name.split(".", 1)[0] or glyph_name
    base_glyph = font.findGlyph(base_name) if (font is not None and base_name != glyph_name) else None
    target_name = base_glyph.name if base_glyph is not None else glyph_name
    target_cps = list(base_glyph.codepoints) if base_glyph is not None else codepoints

    if target_cps:
        rec = get_glyph_data_for_codepoint(target_cps[0])
        if rec is not None:
            return rec
    rec = get_glyph_data_for_name(target_name)
    if rec is not None:
        return rec
    if base_glyph is None and base_name != target_name:
        return get_glyph_data_for_name(base_name)
    return None
