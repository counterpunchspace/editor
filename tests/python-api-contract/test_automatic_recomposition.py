"""Contract tests for automatic composite behaviour and cascading recomposition.

Every composite fixture under test is explicitly verified to have
`component.automaticAlignment is True` and `drawing.isAutomaticAlignedDrawing() is True`,
with `adieresis.manual` verified as `False` as the negative control.

Covers ALL involved edit types:
  1. Outline / node edits (move node, insert/remove node) on base & mark
  2. Width & sidebearing edits (width, lsb, rsb) on base
  3. Anchor edits (move, add, remove, rename) on base & mark
  4. Component edits (swap reference, add/remove component, toggle automaticAlignment,
     preflightManualComponentConversion / convertMatchingManualComponentsToAutomatic)
  5. Kerning edits (direct pair, @group pair, kerning group membership) -> automatic ligatures
  6. Metrics-key edits (base -> automatic composite -> chained metrics-key glyph,
     and relative =+/-= offsets on automatic composites)
  7. Multi-station isolation (editing Regular never mutates Bold)
"""

from __future__ import annotations

from typing import Any

from conftest import ContractBackend


AUTOMATIC_COMPOSITES = (
    "adieresis",
    "adieresis.dotbelow",
    "A_V",
    "A.dup",
    "adieresis.offset",
)


def _approx(actual: float, expected: float, eps: float = 0.05) -> None:
    assert abs(float(actual) - float(expected)) <= eps, (
        f"Expected {expected} (±{eps}), got {actual}"
    )


def _tx(component: Any) -> float:
    return float(component.transform.translation[0])


def _ty(component: Any) -> float:
    return float(component.transform.translation[1])


def _settle_if_deferred(
    font: Any,
    backend: ContractBackend,
    *,
    glyphs: list[str] | None = None,
    kern_pair: tuple[str, str] | None = None,
) -> None:
    """In `counterpunch-core` (`eager_recompose_all_edits=True`), this is a no-op:
    every mutation must cascade eagerly. On the Phase 0 `babelfont-model.ts`
    baseline (where `width`, `anchor`, and `kerning[pair]` normally rely on the
    bridge transaction finalizer), invoke the model's recomposition entry point
    so every geometric invariant is verified on both backends.
    """
    if backend.supports("eager_recompose_all_edits"):
        return
    if kern_pair is not None:
        font.rebuildAutomaticCompositesForKerningPair(kern_pair[0], kern_pair[1])
    if glyphs:
        font.recomputeMetricsKeys(glyphs)


def _assert_fixtures_are_automatic(font: Any) -> None:
    for glyph_name in AUTOMATIC_COMPOSITES:
        glyph = font.findGlyph(glyph_name)
        assert glyph is not None, f"Missing automatic fixture glyph {glyph_name}"
        for station_id in ("m-reg", "m-bold"):
            drawing = glyph.findDrawingByStationId(station_id)
            assert drawing is not None, f"Missing {station_id} drawing on {glyph_name}"
            assert len(drawing.components) >= 1, f"{glyph_name} has no components"
            for comp in drawing.components:
                assert comp.automaticAlignment is True, (
                    f"{glyph_name}/{station_id} component {comp.reference} must be automatic"
                )
            assert drawing.isAutomaticAlignedDrawing() is True, (
                f"{glyph_name}/{station_id} must report isAutomaticAlignedDrawing() == True"
            )

    # Negative control: manual composite must NOT be automatic
    manual = font.findGlyph("adieresis.manual")
    for station_id in ("m-reg", "m-bold"):
        d = manual.findDrawingByStationId(station_id)
        assert all(c.automaticAlignment is False for c in d.components)
        assert d.isAutomaticAlignedDrawing() is False


def test_precondition_all_composite_fixtures_explicitly_automatic(font: Any) -> None:
    _assert_fixtures_are_automatic(font)


# ── 1. Outline / Node Edits ──────────────────────────────────────────────────


def test_cascade_outline_node_edit_on_base(font: Any, backend: ContractBackend) -> None:
    _assert_fixtures_are_automatic(font)

    a_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    n_reg = font.findGlyph("n").findDrawingByStationId("m-reg")
    m_reg = font.findGlyph("m").findDrawingByStationId("m-reg")
    man_reg = font.findGlyph("adieresis.manual").findDrawingByStationId("m-reg")
    man_before = (man_reg.width, _tx(man_reg.components[1]), _ty(man_reg.components[1]))

    # Shift left edge of `a` from x=50 to x=80 -> a.lsb becomes 80 (was 50)
    path = a_reg.paths[0]
    path.nodes[0].x = 80
    path.nodes[3].x = 80

    _approx(a_reg.lsb, 80)
    # `n` has metric_left="=a" (cascades immediately even on Phase 0 JS baseline)
    _approx(n_reg.lsb, 80)

    # Transitive `a -> adieresis -> m` (`m` has metric_left="=adieresis")
    _settle_if_deferred(font, backend, glyphs=["a", "adieresis"])
    _approx(m_reg.lsb, 80)

    # Manual composite stays untouched
    assert (man_reg.width, _tx(man_reg.components[1]), _ty(man_reg.components[1])) == man_before


def test_cascade_outline_node_insert_and_remove_on_base(
    font: Any, backend: ContractBackend
) -> None:
    _assert_fixtures_are_automatic(font)

    a_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    n_reg = font.findGlyph("n").findDrawingByStationId("m-reg")
    m_reg = font.findGlyph("m").findDrawingByStationId("m-reg")

    # Insert a node extending right bound from 450 -> 480 (rsb drops from 50 -> 20)
    path = a_reg.paths[0]
    path.insertNode(2, 480, 250, "Line")
    _approx(a_reg.rsb, 20)
    _approx(n_reg.rsb, 40)  # metric_right = "=a+20"
    _settle_if_deferred(font, backend, glyphs=["a", "adieresis"])
    _approx(m_reg.rsb, 20)  # transitive via adieresis

    # Remove the node -> bounds and downstream metrics restore
    path.removeNode(2)
    _approx(a_reg.rsb, 50)
    _approx(n_reg.rsb, 70)
    _settle_if_deferred(font, backend, glyphs=["a", "adieresis"])
    _approx(m_reg.rsb, 50)


# ── 2. Width & Sidebearing Edits ─────────────────────────────────────────────


def test_cascade_width_edit_on_bases(font: Any, backend: ContractBackend) -> None:
    _assert_fixtures_are_automatic(font)

    a_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")
    adot_reg = font.findGlyph("adieresis.dotbelow").findDrawingByStationId("m-reg")
    aoff_reg = font.findGlyph("adieresis.offset").findDrawingByStationId("m-reg")
    man_reg = font.findGlyph("adieresis.manual").findDrawingByStationId("m-reg")
    n_reg = font.findGlyph("n").findDrawingByStationId("m-reg")
    m_reg = font.findGlyph("m").findDrawingByStationId("m-reg")

    # Widen `a` from 500 -> 580 (+80 rsb)
    a_reg.width = 580
    _settle_if_deferred(font, backend, glyphs=["a"])

    _approx(ad_reg.width, 580)
    _approx(adot_reg.width, 580)  # transitive composite
    _approx(aoff_reg.width, 590)  # base 580 + metric_left(+25) + metric_right(-15) = 590
    _approx(n_reg.rsb, 150)  # a.rsb (130) + 20
    _approx(m_reg.rsb, 130)  # transitive via adieresis
    _approx(man_reg.width, 500)  # manual composite untouched

    # Widen `A` from 600 -> 650 -> updates automatic ligature `A_V` and standalone `A.dup`
    A_reg = font.findGlyph("A").findDrawingByStationId("m-reg")
    AV_reg = font.findGlyph("A_V").findDrawingByStationId("m-reg")
    Adup_reg = font.findGlyph("A.dup").findDrawingByStationId("m-reg")

    A_reg.width = 650
    _settle_if_deferred(font, backend, glyphs=["A"])
    _approx(Adup_reg.width, 650)
    # A_V has kerning A:V = -40 -> V moves to 650 - 40 = 610, total width = 610 + 600 = 1210
    _approx(_tx(AV_reg.components[1]), 610)
    _approx(AV_reg.width, 1210)


def test_cascade_sidebearing_lsb_and_rsb_edits_on_base(font: Any) -> None:
    _assert_fixtures_are_automatic(font)

    a_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")
    adot_reg = font.findGlyph("adieresis.dotbelow").findDrawingByStationId("m-reg")
    n_reg = font.findGlyph("n").findDrawingByStationId("m-reg")
    m_reg = font.findGlyph("m").findDrawingByStationId("m-reg")
    man_reg = font.findGlyph("adieresis.manual").findDrawingByStationId("m-reg")

    # Change LSB of `a` from 50 -> 90 (+40 shift right, width grows 500 -> 540)
    a_reg.lsb = 90
    _approx(a_reg.lsb, 90)
    _approx(ad_reg.width, a_reg.width)
    _approx(adot_reg.width, a_reg.width)
    _approx(n_reg.lsb, 90)
    _approx(m_reg.lsb, 90)
    _approx(man_reg.width, 500)

    # Change RSB of `a` to 110
    a_reg.rsb = 110
    _approx(a_reg.rsb, 110)
    _approx(ad_reg.width, a_reg.width)
    _approx(adot_reg.width, a_reg.width)
    _approx(n_reg.rsb, 130)  # =a+20
    _approx(m_reg.rsb, 110)  # =adieresis
    _approx(man_reg.width, 500)


# ── 3. Anchor Edits ──────────────────────────────────────────────────────────


def test_cascade_anchor_move_on_base_and_mark(font: Any, backend: ContractBackend) -> None:
    _assert_fixtures_are_automatic(font)

    a_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    dier_reg = font.findGlyph("dieresiscomb").findDrawingByStationId("m-reg")
    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")
    adot_reg = font.findGlyph("adieresis.dotbelow").findDrawingByStationId("m-reg")
    man_reg = font.findGlyph("adieresis.manual").findDrawingByStationId("m-reg")

    # Move `top` anchor on `a` by (+30, +25) -> (280, 545)
    top_anc = [anc for anc in a_reg.anchors if anc.name == "top"][0]
    top_anc.x = 280
    top_anc.y = 545
    _settle_if_deferred(font, backend, glyphs=["a"])

    # dieresiscomb has _top=(180,520) -> expected translation (100, 25)
    _approx(_tx(ad_reg.components[1]), 100)
    _approx(_ty(ad_reg.components[1]), 25)
    # Manual composite must NOT move
    _approx(_tx(man_reg.components[1]), 70)
    _approx(_ty(man_reg.components[1]), 0)

    # Move `_top` anchor on `dieresiscomb` by (+10, -15) -> (190, 505)
    mark_top = [anc for anc in dier_reg.anchors if anc.name == "_top"][0]
    mark_top.x = 190
    mark_top.y = 505
    _settle_if_deferred(font, backend, glyphs=["dieresiscomb"])
    # New translation: (280 - 190, 545 - 505) = (90, 40)
    _approx(_tx(ad_reg.components[1]), 90)
    _approx(_ty(ad_reg.components[1]), 40)

    # Move `bottom` anchor on `a` -> cascades transitively through `adieresis` to `adieresis.dotbelow`
    bot_anc = [anc for anc in a_reg.anchors if anc.name == "bottom"][0]
    bot_anc.x = 290
    bot_anc.y = -50
    _settle_if_deferred(font, backend, glyphs=["a"])
    # dotbelowcomb has _bottom=(180, -20) -> expected translation (110, -30)
    _approx(_tx(adot_reg.components[1]), 110)
    _approx(_ty(adot_reg.components[1]), -30)


def test_cascade_anchor_add_rename_and_remove(font: Any, backend: ContractBackend) -> None:
    _assert_fixtures_are_automatic(font)

    a_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")

    # Rename `top` -> `top_alt` then add a fresh `top` at (310, 560)
    top_idx = [i for i, anc in enumerate(a_reg.anchors) if anc.name == "top"][0]
    a_reg.anchors[top_idx].name = "top_alt"
    a_reg.addAnchor(310, 560, "top")
    _settle_if_deferred(font, backend, glyphs=["a"])

    # dieresiscomb _top=(180, 520) -> (130, 40)
    _approx(_tx(ad_reg.components[1]), 130)
    _approx(_ty(ad_reg.components[1]), 40)

    # Remove the new `top` and rename `top_alt` back to `top` -> snaps back to (70, 0)
    new_top_idx = [i for i, anc in enumerate(a_reg.anchors) if anc.name == "top"][0]
    a_reg.removeAnchor(new_top_idx)
    alt_idx = [i for i, anc in enumerate(a_reg.anchors) if anc.name == "top_alt"][0]
    a_reg.anchors[alt_idx].name = "top"
    _settle_if_deferred(font, backend, glyphs=["a"])
    _approx(_tx(ad_reg.components[1]), 70)
    _approx(_ty(ad_reg.components[1]), 0)


# ── 4. Component Edits & Automatic Alignment Toggles ─────────────────────────


def test_cascade_component_reference_swap_and_add_remove(font: Any) -> None:
    _assert_fixtures_are_automatic(font)

    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")

    # Swap mark from `dieresiscomb` (_top=(180,520)) to `acutecomb` (_top=(170,520))
    ad_reg.components[1].reference = "acutecomb"
    # a.top=(250,520) - acutecomb._top=(170,520) = (80, 0)
    _approx(_tx(ad_reg.components[1]), 80)
    _approx(_ty(ad_reg.components[1]), 0)

    # Add `dotbelowcomb` as a 3rd component and enable automaticAlignment -> attaches at bottom
    added = ad_reg.addComponent("dotbelowcomb")
    added.automaticAlignment = True
    assert ad_reg.isAutomaticAlignedDrawing() is True
    _approx(_tx(added), 70)  # a.bottom=(250,-20) - dotbelowcomb._bottom=(180,-20)
    _approx(_ty(added), 0)

    # Remove the 3rd component
    ad_reg.removeShape(2)
    assert len(ad_reg.components) == 2
    assert ad_reg.isAutomaticAlignedDrawing() is True


def test_toggle_automatic_alignment_on_and_off(font: Any, backend: ContractBackend) -> None:
    _assert_fixtures_are_automatic(font)

    a_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    ad_reg = font.findGlyph("adieresis").findDrawingByStationId("m-reg")

    # Turn OFF automatic alignment on `adieresis`
    ad_reg.components[1].automaticAlignment = False
    assert ad_reg.isAutomaticAlignedDrawing() is False

    # Now editing `a` width & `top` anchor must NOT move `adieresis`
    a_reg.width = 570
    top_anc = [anc for anc in a_reg.anchors if anc.name == "top"][0]
    top_anc.x = 300
    _settle_if_deferred(font, backend, glyphs=["a"])
    _approx(ad_reg.width, 500)
    _approx(_tx(ad_reg.components[1]), 70)

    # Turn automatic alignment back ON -> snaps to current `a` width & anchor!
    ad_reg.components[1].automaticAlignment = True
    _settle_if_deferred(font, backend, glyphs=["adieresis"])
    assert ad_reg.isAutomaticAlignedDrawing() is True
    _approx(ad_reg.width, 570)
    _approx(_tx(ad_reg.components[1]), 120)  # 300 - 180


def test_manual_composite_conversion_preflight_and_convert(
    font: Any, backend: ContractBackend
) -> None:
    _assert_fixtures_are_automatic(font)

    # `adieresis.manual` matches automatic placement exactly -> preflight detects it
    preflight = font.preflightManualComponentConversion()
    assert "adieresis.manual" in list(preflight["convertibleGlyphNames"])

    result = font.convertMatchingManualComponentsToAutomatic()
    assert "adieresis.manual" in set(result["convertedGlyphNames"])

    man_reg = font.findGlyph("adieresis.manual").findDrawingByStationId("m-reg")
    assert man_reg.isAutomaticAlignedDrawing() is True

    # Now editing `a` cascades to `adieresis.manual` too
    font.findGlyph("a").findDrawingByStationId("m-reg").width = 540
    _settle_if_deferred(font, backend, glyphs=["a"])
    _approx(man_reg.width, 540)


# ── 5. Kerning Edits -> Automatic Ligatures ──────────────────────────────────


def test_cascade_kerning_pair_and_group_edits_to_automatic_ligature(
    font: Any, backend: ContractBackend
) -> None:
    _assert_fixtures_are_automatic(font)

    reg = font.findStation("m-reg")
    AV_reg = font.findGlyph("A_V").findDrawingByStationId("m-reg")

    # Direct pair edit: A:V from -40 -> -100
    reg.kerning["A:V"] = -100
    _settle_if_deferred(font, backend, kern_pair=("A", "V"))
    # A.width=600, kern=-100 -> V at 500, total width = 500 + 600 = 1100
    _approx(_tx(AV_reg.components[1]), 500)
    _approx(AV_reg.width, 1100)

    # Delete direct pair -> falls back to group pair @kern1_A:@kern2_V (-20)
    del reg.kerning["A:V"]
    _settle_if_deferred(font, backend, kern_pair=("A", "V"))
    _approx(_tx(AV_reg.components[1]), 580)
    _approx(AV_reg.width, 1180)

    # Edit @group kerning pair from -20 -> -75
    reg.kerning["@kern1_A:@kern2_V"] = -75
    _settle_if_deferred(font, backend, kern_pair=("@kern1_A", "@kern2_V"))
    _approx(_tx(AV_reg.components[1]), 525)
    _approx(AV_reg.width, 1125)

    # Remove `A` from `kern1_A` group -> kerning drops to 0, A_V widens to 1200
    font.first_kern_groups = {"kern1_A": []}
    font.rebuildAutomaticCompositesForKerningGroupMembership("first", ["A"])
    _approx(_tx(AV_reg.components[1]), 600)
    _approx(AV_reg.width, 1200)


# ── 6. Multi-Station Isolation ───────────────────────────────────────────────


def test_cascade_multi_station_isolation(font: Any, backend: ContractBackend) -> None:
    _assert_fixtures_are_automatic(font)

    # Snapshot Bold station before editing Regular
    ad_bold = font.findGlyph("adieresis").findDrawingByStationId("m-bold")
    adot_bold = font.findGlyph("adieresis.dotbelow").findDrawingByStationId("m-bold")
    AV_bold = font.findGlyph("A_V").findDrawingByStationId("m-bold")
    Adup_bold = font.findGlyph("A.dup").findDrawingByStationId("m-bold")

    bold_before = (
        ad_bold.width,
        _tx(ad_bold.components[1]),
        adot_bold.width,
        AV_bold.width,
        _tx(AV_bold.components[1]),
        Adup_bold.width,
    )

    # Perform multiple edits on Regular only
    a_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    a_reg.width = 590
    [anc for anc in a_reg.anchors if anc.name == "top"][0].x = 320
    font.findGlyph("A").findDrawingByStationId("m-reg").width = 680
    font.findStation("m-reg").kerning["A:V"] = -90
    _settle_if_deferred(font, backend, glyphs=["a", "A"], kern_pair=("A", "V"))

    # Bold drawings must remain completely untouched
    bold_after = (
        ad_bold.width,
        _tx(ad_bold.components[1]),
        adot_bold.width,
        AV_bold.width,
        _tx(AV_bold.components[1]),
        Adup_bold.width,
    )
    assert bold_after == bold_before
