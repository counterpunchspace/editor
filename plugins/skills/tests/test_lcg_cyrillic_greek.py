import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "lcg"))
sys.path.insert(0, str(ROOT / "cyrillic"))
sys.path.insert(0, str(ROOT / "greek"))

from counterpunch_cyrillic.composition import CyrillicCompositionProvider
from counterpunch_greek.composition import GreekCompositionProvider
from counterpunch_lcg.generator import (
    LCGCaseGenerator,
    LCGFiguresGenerator,
    LCGFractionsGenerator,
    LCGLoclGenerator,
    LCGScriptsGenerator,
    LCGZeroGenerator,
)


def _font(names):
    return {"glyphs": [{"name": name, "codepoints": []} for name in names]}


def test_cyrillic_recipe_decomposes_canonical():
    lookup = {
        0x0419: {"script": "Cyrillic", "general_category": "Lu", "decomposition": "0418 0306"},
        0x0418: {"script": "Cyrillic", "general_category": "Lu", "decomposition": ""},
        0x0306: {"script": "Inherited", "general_category": "Mn", "decomposition": ""},
    }
    recipe = CyrillicCompositionProvider().recipe(0x0419, lookup.get)
    assert recipe is not None
    assert [c["codepoint"] for c in recipe["components"]] == [0x0418, 0x0306]
    assert [c["role"] for c in recipe["components"]] == ["base", "mark"]


def test_greek_recipe_decomposes_polytonic():
    lookup = {
        0x1F04: {"script": "Greek", "general_category": "Ll", "decomposition": "1F00 0301"},
        0x1F00: {"script": "Greek", "general_category": "Ll", "decomposition": "03B1 0313"},
        0x03B1: {"script": "Greek", "general_category": "Ll", "decomposition": ""},
        0x0313: {"script": "Inherited", "general_category": "Mn", "decomposition": ""},
        0x0301: {"script": "Inherited", "general_category": "Mn", "decomposition": ""},
    }
    recipe = GreekCompositionProvider().recipe(0x1F04, lookup.get)
    assert recipe is not None
    assert [c["codepoint"] for c in recipe["components"]] == [0x03B1, 0x0313, 0x0301]
    assert [c["role"] for c in recipe["components"]] == ["base", "mark", "mark"]


def test_lcg_figures_zero_fractions_scripts_case_locl():
    digits = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
    names = (
        digits
        + [f"{d}.osf" for d in digits]
        + [f"{d}.numr" for d in digits]
        + [f"{d}.dnom" for d in digits]
        + [f"{d}.sups" for d in digits]
        + [f"{d}.subs" for d in digits]
        + ["zero.zero", "slash", "fraction", "hyphen", "hyphen.case", "Eng", "Eng.loclEWE", "be-cy", "be-cy.loclBGR"]
    )
    font = _font(names)

    figs = {b["tag"]: b["code"] for b in LCGFiguresGenerator().generate({}, font, {})["blocks"]}
    assert "sub zero by zero.osf;" in figs["onum"]

    zero = LCGZeroGenerator().generate({}, font, {})["blocks"][0]["code"]
    assert "sub zero by zero.zero;" in zero

    frac = {b["tag"]: b["code"] for b in LCGFractionsGenerator().generate({}, font, {})["blocks"]}
    assert "sub zero by zero.numr;" in frac["numr"]
    assert "lookup frac_slash" in frac["frac"]

    scripts = {b["tag"]: b["code"] for b in LCGScriptsGenerator().generate({}, font, {})["blocks"]}
    assert "sub one by one.sups;" in scripts["sups"]
    assert "sub one by one.subs;" in scripts["sinf"]

    case_code = LCGCaseGenerator().generate({}, font, {})["blocks"][0]["code"]
    assert "sub hyphen by hyphen.case;" in case_code

    locl_code = LCGLoclGenerator().generate({}, font, {})["blocks"][0]["code"]
    assert "script cyrl;" in locl_code
    assert "language BGR ;" in locl_code
    assert "sub be-cy by be-cy.loclBGR;" in locl_code
    assert "script latn;" in locl_code
    assert "language EWE ;" in locl_code
    assert "sub Eng by Eng.loclEWE;" in locl_code
