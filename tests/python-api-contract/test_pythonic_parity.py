"""Contract tests enforcing 100% Pythonic parity across both browser Pyodide
(`fonteditor.py` / `babelfont-model.ts`) and standalone CPython (`counterpunch-py`).
"""

from __future__ import annotations


def test_object_equality_and_hashing(font) -> None:
    g1 = font.findGlyph("a")
    g2 = font.findGlyph("a")
    g_other = font.findGlyph("A")
    assert g1 == g2
    assert g1 != g_other
    assert len({g1, g2, g_other}) == 2
    assert {g1: "alpha"}[g2] == "alpha"

    d1 = g1.findDrawingByStationId("m-reg")
    d2 = g1.findDrawingByStationId("m-reg")
    d_bold = g1.findDrawingByStationId("m-bold")
    assert d1 == d2
    assert d1 != d_bold
    assert len({d1, d2, d_bold}) == 2

    st1 = font.findStation("m-reg")
    st2 = font.findStation("m-reg")
    assert st1 == st2 and hash(st1) == hash(st2)

    ax1 = font.findAxisByTag("wght")
    ax2 = font.findAxisByTag("wght")
    assert ax1 == ax2 and hash(ax1) == hash(ax2)

    p1 = d1.shapes[0].asPath()
    p2 = d1.shapes[0].asPath()
    assert p1 == p2
    assert p1.nodes[0] == p2.nodes[0]
    assert p1.nodes[0] in p1.nodes
    assert d1.anchors[0] == d2.anchors[0]


def test_glyph_collection_lookup_and_membership(font) -> None:
    assert "a" in font.glyphs
    assert "nonexistent_glyph_xyz" not in font.glyphs
    g_a = font.glyphs["a"]
    assert g_a == font.findGlyph("a")
    assert g_a in font.glyphs
    assert font.glyphs.get("a") == g_a
    assert font.glyphs.get("nonexistent_glyph_xyz") is None
    assert font.glyphs.get("nonexistent_glyph_xyz", "fallback") == "fallback"

    try:
        _ = font.glyphs["nonexistent_glyph_xyz"]
        raise AssertionError("Expected KeyError for missing glyph")
    except KeyError:
        pass


def test_live_sequence_mutations(font) -> None:
    # 1. Live codepoints MutableSequence
    g_a = font.findGlyph("a")
    assert 97 in g_a.codepoints
    g_a.codepoints.append(0xE001)
    assert 0xE001 in g_a.codepoints
    g_a.codepoints.remove(0xE001)
    assert 0xE001 not in g_a.codepoints

    # 2. Deletable path.nodes (`del` and `pop`)
    d_reg = g_a.findDrawingByStationId("m-reg")
    p0 = d_reg.shapes[0].asPath()
    orig_nodes = len(p0.nodes)
    p0.insertNode(1, 123, 456, "Line", False)
    assert len(p0.nodes) == orig_nodes + 1
    del p0.nodes[1]
    assert len(p0.nodes) == orig_nodes
    p0.insertNode(orig_nodes, 200, 300, "Line", False)
    popped = p0.nodes.pop()
    assert popped is not None
    assert len(p0.nodes) == orig_nodes

    # 3. Deletable drawing.anchors (`del` and `pop`)
    orig_anchors = len(d_reg.anchors)
    d_reg.addAnchor(10, 20, "tmp1")
    d_reg.addAnchor(30, 40, "tmp2")
    assert len(d_reg.anchors) == orig_anchors + 2
    del d_reg.anchors[orig_anchors]
    assert len(d_reg.anchors) == orig_anchors + 1
    d_reg.anchors.pop()
    assert len(d_reg.anchors) == orig_anchors

    # 4. Deletable drawing.shapes (`del` and `pop`)
    orig_shapes = len(d_reg.shapes)
    d_reg.addPath(True)
    assert len(d_reg.shapes) == orig_shapes + 1
    del d_reg.shapes[orig_shapes]
    assert len(d_reg.shapes) == orig_shapes


def test_path_container_protocol_and_is_subtraction(font) -> None:
    d_reg = font.findGlyph("a").findDrawingByStationId("m-reg")
    p0 = d_reg.shapes[0].asPath()
    assert len(p0) == len(p0.nodes) == 4
    assert p0[0] == p0.nodes[0]
    assert p0[0] in p0
    assert [n.x for n in p0] == [n.x for n in p0.nodes]

    assert p0.boolean.isSubtraction is False
    p0.boolean.isSubtraction = True
    assert p0.boolean.isSubtraction is True
    p0.boolean.isSubtraction = False
    assert p0.boolean.isSubtraction is False


def test_kerning_tuple_keys_and_dict_union(font) -> None:
    st = font.findStation("m-reg")
    st.kerning[("A", "V")] = -55
    assert ("A", "V") in st.kerning
    assert "A:V" in st.kerning
    assert st.kerning[("A", "V")] == -55
    assert st.kerning["A:V"] == -55

    merged = st.kerning | {"A:W": -20}
    assert merged["A:V"] == -55
    assert merged["A:W"] == -20

    del st.kerning[("A", "V")]
    assert ("A", "V") not in st.kerning
    assert "A:V" not in st.kerning


def test_glyph_anchors_and_proxy_reprs(font) -> None:
    g_a = font.findGlyph("a")
    all_ancs = g_a.anchors
    assert len(all_ancs) >= 2
    assert any(a.name == "top" for a in all_ancs)

    # Proxies must render as clean dicts, never `<... object at 0x...>`
    assert "object at 0x" not in repr(font.names)
    assert "ContractSans" in repr(font.names)
    assert "object at 0x" not in repr(font.features)

    # Component transform repr + live translation mutation (on a manual component)
    d_comp = font.findGlyph("adieresis").findDrawingByStationId("m-reg")
    comp = d_comp.shapes[0].asComponent()
    assert "object at 0x" not in repr(comp.transform)
    comp.automaticAlignment = False
    comp.transform.translation = [15, 25]
    assert comp.transform.translation[0] == 15
    assert comp.transform.translation[1] == 25
