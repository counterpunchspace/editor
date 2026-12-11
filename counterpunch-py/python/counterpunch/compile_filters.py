"""CompileFilter Contract 3 runner over O(1) `Font.copy()` models.

Works identically in native CPython (`counterpunch-py`) and the browser editor:
  - `filter_drawing(drawing, font, ctx)` runs on drawings in `ctx.subset` (or all glyphs)
    while giving the plugin full read/write access to `font`.
  - `filter_font(font, ctx)` runs once per compile with `ctx.subset`.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Sequence


@dataclass(frozen=True)
class CompileFilterContext:
    """Context passed to CompileFilter Contract 3 hooks."""

    subset: frozenset[str] | None = None
    station_id: str | None = None


def run_compile_filters(
    compile_font: Any,
    filters: Sequence[Any],
    *,
    subset: Iterable[str] | None = None,
) -> None:
    """Run CompileFilter Contract 3 plugins sequentially against `compile_font`."""
    subset_set = frozenset(subset) if subset is not None else None
    target_names = (
        [name for name in [g.name for g in compile_font.glyphs] if name in subset_set]
        if subset_set is not None
        else [g.name for g in compile_font.glyphs]
    )

    for flt in filters:
        if callable(getattr(flt, "filter_drawing", None)):
            for glyph_name in target_names:
                glyph = compile_font.findGlyph(glyph_name)
                if glyph is None:
                    continue
                for drawing in glyph.drawings:
                    if drawing.is_background:
                        continue
                    station_id = drawing.station.as_dict().get("master")
                    ctx = CompileFilterContext(subset=subset_set, station_id=station_id)
                    flt.filter_drawing(drawing, compile_font, ctx)
        if callable(getattr(flt, "filter_font", None)):
            ctx = CompileFilterContext(subset=subset_set, station_id=None)
            flt.filter_font(compile_font, ctx)
