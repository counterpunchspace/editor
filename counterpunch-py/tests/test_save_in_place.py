"""Opening local sources and saving them in place."""

import json
import shutil
import sys
import tempfile
from pathlib import Path

from counterpunch import Font

EXAMPLES = Path(__file__).parents[2] / "webapp" / "examples"
UFOS = ["YanoneKaffeesatz-ExtraLight.ufo", "YanoneKaffeesatz-Bold.ufo"]


def _files(root: Path) -> dict[str, bytes]:
    return {
        str(path.relative_to(root)): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
    }


def _changed(root: Path, before: dict[str, bytes]) -> set[str]:
    now = _files(root)
    return {name for name in before.keys() | now.keys() if before.get(name) != now.get(name)}


def _widen(font, name: str) -> None:
    for drawing in font.findGlyph(name).drawings:
        drawing.width += 10


def test_cw11_a_ufo_keeps_what_was_not_edited(tmp_path):
    _save_in_place(tmp_path, UFOS[1], UFOS[1:])


def test_cw11_a_designspace_keeps_what_was_not_edited(tmp_path):
    _save_in_place(tmp_path, "YanoneKaffeesatz.designspace", UFOS)


def _save_in_place(tmp_path: Path, name: str, names: list[str]) -> None:
    for ufo in UFOS:
        shutil.copytree(EXAMPLES / ufo, tmp_path / ufo)
        (tmp_path / ufo / "data" / "com.example").mkdir(parents=True)
        (tmp_path / ufo / "data" / "com.example" / "state.bin").write_bytes(b"\x00mine")
        (tmp_path / ufo / "images").mkdir()
        (tmp_path / ufo / "images" / "sketch.png").write_bytes(b"\x89PNG")
        (tmp_path / ufo / "glyphs" / "layerinfo.plist").write_text(
            '<?xml version="1.0"?><plist version="1.0"><dict/></plist>'
        )
    shutil.copy(EXAMPLES / "YanoneKaffeesatz.designspace", tmp_path)
    path = tmp_path / name

    before = _files(tmp_path)
    font = Font.open(path, automatics=False)
    font.save()
    assert _changed(tmp_path, before) == set()
    _widen(font, "A")
    font.save()
    assert _changed(tmp_path, before) == {f"{ufo}/glyphs/A_.glif" for ufo in names}

    # An explicit path to the same source is the same save.
    before = _files(tmp_path)
    _widen(font, "B")
    font.save(path)
    assert _changed(tmp_path, before) == {f"{ufo}/glyphs/B_.glif" for ufo in names}
    before = _files(tmp_path)
    for drawing in font.findGlyph("B").drawings:
        drawing.width -= 10
    font.save()
    assert _changed(tmp_path, before) == {f"{ufo}/glyphs/B_.glif" for ufo in names}

    # Over a source the font was not opened from, its own files stay too.
    before = _files(tmp_path)
    Font.open(path, automatics=False).save(path)
    assert not {name for name in _changed(tmp_path, before) if name not in _files(tmp_path)}
    for ufo in UFOS:
        assert (tmp_path / ufo / "data" / "com.example" / "state.bin").read_bytes() == b"\x00mine"


def test_cw11_glyphspackage_keeps_foreign_files(tmp_path):
    path = tmp_path / "Font.glyphspackage"
    shutil.copytree(EXAMPLES / "FustatG4.glyphspackage", path)
    (path / "README.md").write_text("mine")
    before = _files(path)
    font = Font.open(path, automatics=False)
    _widen(font, "A")
    font.save()
    assert _changed(path, before) == {"glyphs/A_.glyph"}


def test_cw14_drawings_without_ids_are_visible(tmp_path):
    source = json.loads((EXAMPLES / "ManufacturedKink.babelfont").read_text())
    for glyph in source["glyphs"]:
        for drawing in glyph["layers"]:
            drawing.pop("id", None)
    path = tmp_path / "NoIds.babelfont"
    path.write_text(json.dumps(source))
    font = Font.open(path, automatics=False)
    assert all(len(glyph.drawings) > 0 for glyph in font.glyphs)

    ttf = tmp_path / "Font.ttf"
    ttf.write_bytes(font.compile())
    opened = Font.open(ttf, automatics=False)
    assert all(len(glyph.drawings) > 0 for glyph in opened.glyphs)


def test_cw15_a_format_that_loses_data_needs_a_path(tmp_path):
    binary = Font.open(EXAMPLES / "ManufacturedKink.babelfont", automatics=False).compile()
    for name, content in {
        "Font.ttf": binary,
        "Font.sfd": (EXAMPLES / "Mikhak-Thin.sfd").read_bytes(),
    }.items():
        path = tmp_path / name
        path.write_bytes(content)
        font = Font.open(path, automatics=False)
        try:
            font.save()
        except ValueError as error:
            assert "path" in str(error)
        else:
            raise AssertionError(f"{name} was overwritten")
        assert path.read_bytes() == content
        font.save(tmp_path / "Copy.babelfont")
        assert (tmp_path / "Copy.babelfont").exists()
        font.save(path)


if __name__ == "__main__":
    tests = [
        test_cw11_a_ufo_keeps_what_was_not_edited,
        test_cw11_a_designspace_keeps_what_was_not_edited,
        test_cw11_glyphspackage_keeps_foreign_files,
        test_cw14_drawings_without_ids_are_visible,
        test_cw15_a_format_that_loses_data_needs_a_path,
    ]
    failed = 0
    for fn in tests:
        with tempfile.TemporaryDirectory() as folder:
            try:
                fn(Path(folder))
                print(f"  [PASS] {fn.__name__}")
            except Exception as error:
                failed += 1
                print(f"  [FAIL] {fn.__name__}: {type(error).__name__} {error}")
    print(f"\n{len(tests) - failed} of {len(tests)} tests passed.")
    sys.exit(bool(failed))
