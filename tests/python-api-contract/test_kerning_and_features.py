"""Contract tests for LTR/RTL kerning maps and OpenType feature structures."""

from __future__ import annotations

from typing import Any


def test_ltr_and_rtl_kerning_live_mappings(font: Any) -> None:
    reg = font.findStation("m-reg")
    assert reg.kerning["A:V"] == -40
    assert reg.kerning["@kern1_A:@kern2_V"] == -20
    assert "A:V" in reg.kerning

    reg.kerning["A:V"] = -55
    assert reg.kerning["A:V"] == -55
    snap = reg.kerning.as_dict()
    assert snap["A:V"] == -55

    del reg.kerning["A:V"]
    assert "A:V" not in reg.kerning

    # RTL kerning
    assert reg.kerning_rtl["reh-ar:alef-ar"] == -60
    reg.kerning_rtl["reh-ar:alef-ar"] = -85
    assert reg.kerning_rtl["reh-ar:alef-ar"] == -85


def test_opentype_features_and_analysis(font: Any) -> None:
    assert "UPPER" in font.features.classes
    assert "languagesystems" in font.features.prefixes
    assert len(font.features.features) == 1
    assert font.features.features[0][0] == "liga"

    analysis = font.analyzeOpenTypeCode("sub A V by A_V;")
    assert analysis["hasGSUB"] is True
    assert analysis["hasGPOS"] is False

    gpos_analysis = font.analyzeOpenTypeCode("pos A V -40;")
    assert gpos_analysis["hasGPOS"] is True
