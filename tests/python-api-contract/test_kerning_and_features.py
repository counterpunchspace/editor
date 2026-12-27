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


def test_kerning_group_management_and_cleanup(font: Any) -> None:
    assert font.counterpunchManagesKerningGroups is False
    font.setCounterpunchManagesKerningGroups(True)
    assert font.counterpunchManagesKerningGroups is True

    # Rename kerning group updates groups and station kerning pairs
    res = font.renameKerningGroup("first", "kern1_A", "A_right")
    assert res["changed"] is True
    assert res["updatedPairCount"] >= 1
    assert "A_right" in font.first_kern_groups
    assert "kern1_A" not in font.first_kern_groups
    reg = font.findStation("m-reg")
    assert reg.kerning["@A_right:@kern2_V"] == -20

    # Merge a second group into A_right
    groups = dict(font.first_kern_groups)
    groups["ExtraA"] = ["V"]
    font.first_kern_groups = groups
    reg.kerning["@ExtraA:@kern2_V"] = -15
    merged = font.mergeKerningGroups("first", "ExtraA", "A_right")
    assert merged["changed"] is True
    assert merged["movedMemberCount"] >= 1
    assert "ExtraA" not in font.first_kern_groups
    assert "V" in font.first_kern_groups["A_right"]

    # Redundant exception matches group pair and is cleaned up
    reg.kerning["A:V"] = -20
    plan = font.planKerningPairCleanup()
    assert plan["removedRedundantCount"] >= 1
    cleaned = font.cleanUpKerningPairs()
    assert cleaned["removedRedundantCount"] >= 1
    assert "A:V" not in reg.kerning


def test_contextual_positioning_rules(font: Any) -> None:
    assert font.positioningRules()["rules"] == []
    station = font.findStation("m-reg")
    rule_id = font.editPositioningRule(
        {
            "op": "create",
            "kind": "kerning",
            "lookup": "a_v_a",
            "slots": [{"code": "A", "moves": True}, {"code": "V"}, {"code": "A"}],
            "lookPastMarks": True,
            "example": {"text": "AVA", "features": []},
            "value": {
                "slot": 0,
                "stationId": station.id,
                "amounts": [None, None, -30, None],
            },
        }
    )
    listed = font.positioningRules()
    assert [rule["id"] for rule in listed["rules"]] == [rule_id]
    assert listed["rules"][0]["example"]["text"] == "AVA"
    assert font.matchPositioningRules([["V", "A", "V", "A"], ["A", "V"]]) == [
        {"ruleId": rule_id, "run": 0, "glyphs": [1, 2, 3]}
    ]
    kern = next(entry for entry in font.features.features if entry[0] == "kern")
    code = kern[1]["code"]
    assert code.index("lookup a_v_a") < code.index("# Automatic Code")

    assert font.editPositioningRule({"op": "delete", "ruleId": rule_id}) is None
    assert font.positioningRules()["rules"] == []

    assert ("UPPER", 2) in [tuple(entry) for entry in font.featureClassesWith("A")]
