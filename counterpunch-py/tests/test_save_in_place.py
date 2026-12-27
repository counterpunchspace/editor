"""Opening local sources."""

import json
import sys
import tempfile
from pathlib import Path

from counterpunch import Font

EXAMPLES = Path(__file__).parents[2] / "webapp" / "examples"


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


if __name__ == "__main__":
    tests = [
        test_cw14_drawings_without_ids_are_visible,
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
