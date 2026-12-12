# counterpunch

The official Python API and CLI for [Counterpunch](https://counterpunch.space), powered directly by Counterpunch’s pure-Rust kernel (`counterpunch-core`), [`babelfont-rs`](https://github.com/simoncozens/babelfont-rs) font source model, [`fontc`](https://github.com/googlefonts/fontc) compiler, and [`harfrust`](https://github.com/harfbuzz/harfrust) OpenType shaper—with zero JavaScript runtime required.

## Documentation

- **Production:** [Python API Reference](https://counterpunch.space/documentation/python/06-python-api) · [Standalone Python API & CLI Guide](https://counterpunch.space/documentation/python/08-standalone-python-and-cli)
- **Preview:** [Python API Reference (Preview)](https://preview.counterpunch.space/documentation/python/06-python-api) · [Standalone Python API & CLI Guide (Preview)](https://preview.counterpunch.space/documentation/python/08-standalone-python-and-cli)

## Installation

```bash
pip install counterpunch
```

To install the latest preview release (matching [preview.editor.counterpunch.space](https://preview.editor.counterpunch.space)):

```bash
pip install --pre --upgrade counterpunch
```

## Quickstart

### Opening a local font

Local files require an explicit `automatics` flag (no default) so you consciously choose between Counterpunch’s full cascading recomposition (`automatics=True`) and raw data access (`automatics=False`):

```python
from counterpunch import Font

# Full cascading recomposition (automatic composites, metrics keys, automatic ligatures)
font = Font.open("MyFont.glyphspackage", automatics=True)

a_reg = font.findGlyph("a").findDrawingByStationId(font.stations[0].id)
a_reg.width += 40  # automatically cascades to `adieresis` and metrics-key dependents

# Sparse in-place save: writes only changed glyph/metadata files
font.save()
```

### Speculative O(1) branching, compilation & shaping

```python
with font.copy() as trial:
    trial.findGlyph("a").findDrawingByStationId(trial.stations[0].id).width += 80
    ttf_bytes = trial.compile(subset=["a", "adieresis"])
    shaped = trial.shape("aä", location={"wght": 400})
    print([(g.glyph_name, g.x_advance) for g in shaped])
# `font` is untouched
```

### Cloud hydration, pulling & pushing

Create a Personal API Token in your Counterpunch account settings and set `COUNTERPUNCH_TOKEN` in your shell (or pass `token=...`). Tokens are scoped to `cloud:read`, `cloud:write`, and `plugins:download`. Automatics are always mandatory on cloud fonts.

```python
import os
from counterpunch import Font

# Read-only cloud open (requires `cloud:read` scope)
with Font.open_cloud(room_id="your-asset-id", read_only=True) as cloud_font:
    ttf = cloud_font.compile()
    # Even on a read-only cloud font, `copy()` gives an editable in-memory trial:
    with cloud_font.copy() as trial:
        trial.findGlyph("A").drawings[0].width += 20
        trial_ttf = trial.compile()
```

To edit a cloud font and push changes back—or receive incremental updates from collaborators in long-lived scripts—open with `read_only=False` using a token with `cloud:read` + `cloud:write`:

```python
font = Font.open_cloud(room_id="your-asset-id", read_only=False)

# Long-lived handle reference pointing into the Rust session arena
a_draw = font.findGlyph("A").findDrawingByStationId("m-regular")
a_draw.width = 640
a_draw.addAnchor(320, 0, "bottom")

# Pulls latest remote updates on dirty shards, CRDT-merges via yrs,
# re-settles automatics, and pushes minimal incremental updates to the room.
result = font.push()
print("Pushed shards:", result["pushed_shards"])

# Later, pull concurrent collaborator edits into the same live session.
# Existing Python references like `a_draw` immediately reflect the merged state.
font.pull()
print("Current width after pull:", a_draw.width)

font.close()
```

### Command-line interface

```bash
counterpunch info MyFont.glyphs
counterpunch compile MyFont.glyphs -o MyFont.ttf
counterpunch compile MyFont.babelfont -o subset.ttf --subset A,V,A_V
counterpunch shape MyFont.ttf "aä" --location wght=400
```

## License

GNU General Public License v3.0 or later (`GPL-3.0-or-later`), with the Counterpunch plugin exception (`GPL-PLUGIN-EXCEPTION`).
