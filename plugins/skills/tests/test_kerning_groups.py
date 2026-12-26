"""Tests for `.babelfont`-backed kerning groups provided by writing-script skills."""

from __future__ import annotations

import sys
from pathlib import Path

SKILLS = Path(__file__).resolve().parents[1]
for pkg in ("latin", "cyrillic", "greek", "arabic"):
    p = str(SKILLS / pkg)
    if p not in sys.path:
        sys.path.insert(0, p)

from counterpunch_arabic.composition import ArabicCompositionProvider
from counterpunch_cyrillic.composition import CyrillicCompositionProvider
from counterpunch_greek.composition import GreekCompositionProvider
from counterpunch_latin.composition import LatinCompositionProvider


def test_latin_kerning_groups_from_babelfont_with_nfd_smallcaps_and_suffix_inference():
    provider = LatinCompositionProvider()
    groups = provider.kerning_groups(
        [
            {"name": "A-lat", "codepoints": [0x0041], "category": "Base"},
            {"name": "O-lat", "codepoints": [0x004F], "category": "Base"},
            {"name": "C-lat", "codepoints": [0x0043], "category": "Base"},
            {"name": "H-lat", "codepoints": [0x0048], "category": "Base"},
            {"name": "B-lat", "codepoints": [0x0042], "category": "Base"},
            {"name": "Eth", "codepoints": [0x00D0], "category": "Base"},
            {"name": "Aacute", "codepoints": [0x00C1], "category": "Base"},
            {"name": "Ograve", "codepoints": [0x00D2], "category": "Base"},
            {"name": "b", "codepoints": [0x0062], "category": "Base"},
            {"name": "i", "codepoints": [0x0069], "category": "Base"},
            {"name": "dotlessi", "codepoints": [0x0131], "category": "Base"},
            {"name": "n", "codepoints": [0x006E], "category": "Base"},
            {"name": "quotesingle", "codepoints": [0x0027], "category": "Base"},
            {"name": "quotedbl", "codepoints": [0x0022], "category": "Base"},
            {"name": "o.sc", "codepoints": [], "category": "Base"},
            {"name": "c-lat.sc", "codepoints": [], "category": "Base"},
            {"name": "A.ss01", "codepoints": [], "category": "Base"},
            {"name": "Ograve.alt", "codepoints": [], "category": "Base"},
            {"name": "acutecomb", "codepoints": [0x0301], "category": "Mark"},
        ]
    )
    assert groups["A-lat"] == {"left": "A", "right": "A"}
    assert groups["O-lat"] == {"left": "O", "right": "O"}
    assert groups["C-lat"] == {"left": "O", "right": "C"}
    assert groups["H-lat"] == {"left": "H", "right": "H"}
    assert groups["B-lat"] == {"left": "H", "right": "B"}
    # Corpus-verified: Eth left is H, right is O
    assert groups["Eth"] == {"left": "H", "right": "O"}
    # Precomposed accented letters inherit base via .babelfont / NFD
    assert groups["Aacute"] == {"left": "A", "right": "A"}
    # Corpus-verified: i/dotlessi split from n
    assert groups["b"]["left"] == "l"
    assert groups["i"] == {"left": "i", "right": "i"}
    assert groups["dotlessi"] == {"left": "i", "right": "i"}
    assert groups["n"]["left"] == "n"
    # Corpus-verified: straight quotes share quotesingle
    assert groups["quotesingle"] == {"left": "quotesingle", "right": "quotesingle"}
    assert groups["quotedbl"] == {"left": "quotesingle", "right": "quotesingle"}
    # Small caps get separate `.sc` groups derived from uppercase base
    assert groups["o.sc"] == {"left": "O.sc", "right": "O.sc"}
    assert groups["c-lat.sc"] == {"left": "O.sc", "right": "C.sc"}
    # Option A: unknown stylistic suffixes infer from base glyph
    assert groups["A.ss01"] == {"left": "A", "right": "A"}
    assert groups["Ograve.alt"] == {"left": "O", "right": "O"}
    # Marks are skipped
    assert "acutecomb" not in groups


def test_cyrillic_and_greek_kerning_groups_from_babelfont():
    cyr = CyrillicCompositionProvider().kerning_groups(
        [
            {"name": "O-cyr", "codepoints": [0x041E], "category": "Base"},
            {"name": "Es-cyr", "codepoints": [0x0421], "category": "Base"},
            {"name": "Io-cyr", "codepoints": [0x0401], "category": "Base"},
            {"name": "Yu-cyr", "codepoints": [0x042E], "category": "Base"},
            {"name": "Tse-cyr", "codepoints": [0x0426], "category": "Base"},
            {"name": "Ereversed-cyr", "codepoints": [0x042D], "category": "Base"},
            {"name": "O-cyr.ss01", "codepoints": [], "category": "Base"},
        ]
    )
    assert cyr["O-cyr"] == {"left": "O-cy", "right": "O-cy"}
    assert cyr["Es-cyr"] == {"left": "O-cy", "right": "Es-cy"}
    assert cyr["Io-cyr"] == {"left": "H-cy", "right": "Ie-cy"}
    # Corpus-verified Cyrillic groupings
    assert cyr["Yu-cyr"] == {"left": "H-cy", "right": "O-cy"}
    assert cyr["Tse-cyr"] == {"left": "H-cy", "right": "Tse-cy"}
    assert cyr["Ereversed-cyr"]["right"] == "O-cy"
    assert cyr["O-cyr.ss01"] == {"left": "O-cy", "right": "O-cy"}

    grk = GreekCompositionProvider().kerning_groups(
        [
            {"name": "Alpha-grek", "codepoints": [0x0391], "category": "Base"},
            {"name": "Delta-grek", "codepoints": [0x0394], "category": "Base"},
            {"name": "AlphaTonos", "codepoints": [0x0386], "category": "Base"},
            {"name": "Omega-grek", "codepoints": [0x03A9], "category": "Base"},
            {"name": "sigmafinal", "codepoints": [0x03C2], "category": "Base"},
            {"name": "Alpha-grek.alt", "codepoints": [], "category": "Base"},
        ]
    )
    assert grk["Alpha-grek"] == {"left": "A-gr", "right": "A-gr"}
    assert grk["Delta-grek"] == {"left": "A-gr", "right": "A-gr"}
    assert grk["AlphaTonos"] == {"left": "A-gr", "right": "A-gr"}
    assert grk["Omega-grek"]["left"] != "O-gr"
    assert grk["sigmafinal"]["left"] == "omicron-gr"
    assert grk["Alpha-grek.alt"] == {"left": "A-gr", "right": "A-gr"}


def test_arabic_kerning_groups_from_babelfont_with_connection_and_suffix_inference():
    ar = ArabicCompositionProvider().kerning_groups(
        [
            {"name": "beh-ar", "codepoints": [0x0628], "category": "Base"},
            {"name": "teh-ar", "codepoints": [0x062A], "category": "Base"},
            {"name": "beh-ar.init", "codepoints": [], "category": "Base"},
            {"name": "teh-ar.init", "codepoints": [], "category": "Base"},
            {"name": "noon-ar.init", "codepoints": [], "category": "Base"},
            {"name": "beh-ar.medi", "codepoints": [], "category": "Base"},
            {"name": "beh-ar.fina", "codepoints": [], "category": "Base"},
            {"name": "teh-ar.fina", "codepoints": [], "category": "Base"},
            {"name": "alefHamzaAbove-ar", "codepoints": [0x0623], "category": "Base"},
            {"name": "alef-ar.fina", "codepoints": [], "category": "Base"},
            {"name": "reh-ar", "codepoints": [0x0631], "category": "Base"},
            {"name": "reh-ar.fina", "codepoints": [], "category": "Base"},
            # Contextual connection variants (NOT explicitly listed in arabic.babelfont)
            {"name": "reh-ar.fina.conn-high1-2", "codepoints": [], "category": "Base"},
            {"name": "behDotless-ar.medi.conn-high1-1", "codepoints": [], "category": "Base"},
            {"name": "lam-ar.init.conn-hah-1", "codepoints": [], "category": "Base"},
            # Unknown user suffixes (Option A)
            {"name": "reh-ar.fina.swash", "codepoints": [], "category": "Base"},
            {"name": "zain-ar.fina.alt", "codepoints": [], "category": "Base"},
            {"name": "reh-ar.ss01", "codepoints": [], "category": "Base"},
            # Corpus-verified: tah-ar shares right group with sad-ar
            {"name": "sad-ar", "codepoints": [0x0635], "category": "Base"},
            {"name": "tah-ar", "codepoints": [0x0637], "category": "Base"},
            {"name": "fatha-ar", "codepoints": [0x064E], "category": "Mark"},
        ]
    )
    assert ar["beh-ar"] == {"left": "beh-ar", "right": "beh-ar"}
    assert ar["teh-ar"] == {"left": "beh-ar", "right": "beh-ar"}
    assert ar["beh-ar.init"] == {"right": "beh-ar.init"}
    assert ar["teh-ar.init"] == {"right": "beh-ar.init"}
    assert ar["noon-ar.init"] == {"right": "beh-ar.init"}
    assert "beh-ar.medi" not in ar
    # Corpus-verified: isol and fina share the same left group
    assert ar["beh-ar.fina"] == {"left": "beh-ar"}
    assert ar["teh-ar.fina"] == {"left": "beh-ar"}
    assert ar["alefHamzaAbove-ar"] == {"left": "alef-ar", "right": "alef-ar"}
    assert ar["alef-ar.fina"] == {"left": "alef-ar"}
    assert ar["reh-ar"] == {"left": "reh-ar", "right": "reh-ar"}
    assert ar["reh-ar.fina"] == {"left": "reh-ar"}
    # Contextual connection variants inferred from (base, connection type)
    assert ar["reh-ar.fina.conn-high1-2"] == {"left": "reh-ar"}
    assert "behDotless-ar.medi.conn-high1-1" not in ar
    assert ar["lam-ar.init.conn-hah-1"] == {"right": "lam-ar.init"}
    # Unknown user suffixes inferred via Option A
    assert ar["reh-ar.fina.swash"] == {"left": "reh-ar"}
    assert ar["zain-ar.fina.alt"] == {"left": "reh-ar"}
    assert ar["reh-ar.ss01"] == {"left": "reh-ar", "right": "reh-ar"}
    # Corpus-verified sad/tah shared right group
    assert ar["sad-ar"]["right"] == "sad-ar"
    assert ar["tah-ar"]["right"] == "sad-ar"
    assert "fatha-ar" not in ar


def test_feature_roles_and_suffix_rules_for_case_tabular_and_mini_scale():
    latin = LatinCompositionProvider().kerning_groups(
        [
            {"name": "hyphen", "codepoints": [0x002D], "category": "Base"},
            {"name": "hyphen.case", "codepoints": [], "category": "Base"},
            # Non-standard name identified via OpenType `case` feature code
            {
                "name": "capHyphen",
                "codepoints": [],
                "category": "Base",
                "features": ["case"],
                "featureSource": "hyphen",
            },
            # Non-standard small cap identified via `smcp` feature code
            {
                "name": "cSmall",
                "codepoints": [],
                "category": "Base",
                "features": ["smcp"],
                "featureSource": "c",
            },
            {"name": "c", "codepoints": [0x0063], "category": "Base"},
            # Tabular glyphs MUST stay ungrouped (even when combined with `.zero` or `.case`)
            {"name": "hyphen.tf", "codepoints": [], "category": "Base"},
            {"name": "hyphen.tosf", "codepoints": [], "category": "Base"},
            {"name": "hyphen.tf.case", "codepoints": [], "category": "Base"},
            {"name": "A.tab", "codepoints": [], "category": "Base"},
            {"name": "A", "codepoints": [0x0041], "category": "Base", "tabular": True},
            # Mini-scale & mirrored glyphs MUST stay ungrouped
            {"name": "A.sups", "codepoints": [], "category": "Base"},
            {"name": "A.subs", "codepoints": [], "category": "Base"},
            {"name": "A.numr", "codepoints": [], "category": "Base"},
            {"name": "A.dnom", "codepoints": [], "category": "Base"},
            {"name": "A.ordn", "codepoints": [], "category": "Base"},
            {"name": "Asuperior", "codepoints": [], "category": "Base"},
            {"name": "parenleft.rtlm", "codepoints": [], "category": "Base"},
            {
                "name": "customSupA",
                "codepoints": [],
                "category": "Base",
                "features": ["sups"],
                "featureSource": "A",
            },
            # Petite caps & titling get dedicated namespaces
            {"name": "o.pcap", "codepoints": [], "category": "Base"},
            {"name": "O.titl", "codepoints": [], "category": "Base"},
            {"name": "O", "codepoints": [0x004F], "category": "Base"},
        ]
    )
    assert latin["hyphen"] == {"left": "hyphen", "right": "hyphen"}
    assert latin["hyphen.case"] == {"left": "hyphen.case", "right": "hyphen.case"}
    assert latin["capHyphen"] == {"left": "hyphen.case", "right": "hyphen.case"}
    assert latin["cSmall"] == {"left": "O.sc", "right": "C.sc"}
    assert latin["o.pcap"] == {"left": "O.pc", "right": "O.pc"}
    assert latin["O.titl"] == {"left": "O.titl", "right": "O.titl"}
    for tabular_name in (
        "hyphen.tf",
        "hyphen.tosf",
        "hyphen.tf.case",
        "A.tab",
        "A",
    ):
        assert latin[tabular_name] == {"exclude": True}, (
            f"{tabular_name} must be explicitly excluded from kerning groups"
        )
    for mini_name in (
        "A.sups",
        "A.subs",
        "A.numr",
        "A.dnom",
        "A.ordn",
        "Asuperior",
        "parenleft.rtlm",
        "customSupA",
    ):
        assert mini_name not in latin, f"{mini_name} must stay ungrouped"

    # Arabic tabular digits stay ungrouped even though proportional Arabic digits are grouped!
    ar = ArabicCompositionProvider().kerning_groups(
        [
            {"name": "zero-ar", "codepoints": [0x0660], "category": "Base"},
            {"name": "zero-ar.tf", "codepoints": [], "category": "Base"},
            {"name": "zero-ar.tosf", "codepoints": [], "category": "Base"},
            {
                "name": "zero-ar.tnum",
                "codepoints": [],
                "category": "Base",
                "tabular": True,
            },
            # Legacy pre-rename Arabic glyph identified via `fina` feature code
            {
                "name": "rehFinalLegacy",
                "codepoints": [],
                "category": "Base",
                "features": ["fina"],
                "featureSource": "reh-ar",
            },
            {
                "name": "behMedialLegacy",
                "codepoints": [],
                "category": "Base",
                "features": ["medi"],
                "featureSource": "beh-ar",
            },
        ]
    )
    assert ar["zero-ar"] == {"left": "zero-ar", "right": "zero-ar"}
    assert ar["zero-ar.tf"] == {"exclude": True}
    assert ar["zero-ar.tosf"] == {"exclude": True}
    assert ar["zero-ar.tnum"] == {"exclude": True}
    assert ar["rehFinalLegacy"] == {"left": "reh-ar"}
    assert "behMedialLegacy" not in ar
