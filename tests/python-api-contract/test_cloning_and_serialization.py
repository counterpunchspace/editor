"""Contract tests for JSON serialization, compile-facing baking, and CoW cloning."""

from __future__ import annotations

import json
from typing import Any

from conftest import ContractBackend
from runner import SkipTest


def test_json_roundtrip_preserves_automatic_composites(font: Any, backend: ContractBackend) -> None:
    raw_str = font.toJSONString()
    parsed = json.loads(raw_str)
    reloaded = backend.make_font(parsed)

    ad_reg = reloaded.findGlyph("adieresis").findDrawingByStationId("m-reg")
    assert ad_reg.isAutomaticAlignedDrawing() is True
    assert ad_reg.width == 500

    man_reg = reloaded.findGlyph("adieresis.manual").findDrawingByStationId("m-reg")
    assert man_reg.isAutomaticAlignedDrawing() is False


def test_resting_to_json_vs_compile_json_for_relative_offset_composite(font: Any) -> None:
    """Automatic composites with =+/-= metrics keys keep logical resting JSON and bake on compile."""
    aoff_reg = font.findGlyph("adieresis.offset").findDrawingByStationId("m-reg")
    assert aoff_reg.isAutomaticAlignedDrawing() is True

    resting = aoff_reg.toJSON()
    compiled = aoff_reg.toCompileJSON()

    # Resting width stays logical (500); compiled width bakes +25 (left) and -15 (right) -> 510
    assert abs(float(resting["width"]) - 500.0) <= 0.05
    assert abs(float(compiled["width"]) - 510.0) <= 0.05


def test_speculative_cow_font_copy_isolation(font: Any, backend: ContractBackend) -> None:
    if not backend.supports("cow_copy"):
        raise SkipTest("Backend does not yet implement O(1) Font.copy() (Phase 1/2)")

    trial = font.copy()
    trial_a = trial.findGlyph("a").findDrawingByStationId("m-reg")
    trial_ad = trial.findGlyph("adieresis").findDrawingByStationId("m-reg")
    trial_a.width = 620
    assert abs(float(trial_ad.width) - 620.0) <= 0.05

    # Original live font must remain completely untouched
    live_a = font.findGlyph("a").findDrawingByStationId("m-reg")
    live_ad = font.findGlyph("adieresis").findDrawingByStationId("m-reg")
    assert abs(float(live_a.width) - 500.0) <= 0.05
    assert abs(float(live_ad.width) - 500.0) <= 0.05
