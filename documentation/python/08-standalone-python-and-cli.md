# Standalone Python API & CLI

Counterpunch’s object model, production `fontc` compiler, and `harfrust` OpenType shaper are available as a standalone Python package (`counterpunch`) that runs natively in CPython with no browser or JavaScript runtime required.

Use it for CI builds, server-side font generation, batch QA scripts, or automating edits against Counterpunch Cloud rooms—using the same [Python API](06-python-api.md) you already know from the browser editor.

## Installation

```bash
pip install counterpunch
```

To install the latest preview release (matching [preview.editor.counterpunch.space](https://preview.editor.counterpunch.space)):

```bash
pip install --pre --upgrade counterpunch
```

Pre-built native wheels are published for Linux (`x86_64`, `aarch64`), macOS (`arm64`, `x86_64`), and Windows (`x64`) on Python 3.9 and later.

## Opening and saving local fonts

### The explicit `automatics` flag

When opening a local file or package, `Font.open()` **requires** an explicit `automatics` keyword argument (with no default value):

- `automatics=True` — enables Counterpunch’s full cascading recomposition on every edit (automatic composites, metrics keys, automatic ligatures, and kerning-driven realignment).
- `automatics=False` — pure raw data access with zero automatic side effects, useful for inspection, lossless conversions, or custom low-level scripts.

```python
from counterpunch import Font

with Font.open("MyFont.glyphspackage", automatics=True) as font:
    a_reg = font.findGlyph("a").findDrawingByStationId(font.stations[0].id)
    a_reg.width += 40  # cascades immediately to automatic composites and metrics keys

    # Sparse in-place save: writes only changed files
    font.save()
```

Supported local formats: `.babelfont`, `.glyphs`, `.glyphspackage`, `.ufo`, `.designspace`, `.vfj`, and `.ttf`/`.otf`.

### Sparse package saves

Calling `font.save()` without a path performs an **in-place sparse save** for package formats (`.ufo`, `.designspace`, `.glyphspackage`). Only modified or deleted glyph and metadata files are written—untouched `.glif`/`.glyph` files keep their exact bytes and modification timestamps, keeping version control diffs clean and GUI reloads fast. Files that Counterpunch doesn’t use, such as a UFO’s `data/` and `images/` folders, always stay.

Calling `font.save("OtherPath.ufo")` performs a full save to the new path. If a source is already there, it’s replaced, but files in it that Counterpunch doesn’t use stay too.

Every changed file is complete on disk before it replaces the old one, so a save that fails leaves your source as it was.

### Formats that need a path

Writing back to `.ttf`, `.otf`, `.sfd` or `.vfj` would lose data such as hinting, so `font.save()` without a path raises a `ValueError` for a font opened from one of them. Pass a path instead: `font.save("MyFont.babelfont")`.

## Speculative O(1) branching

Every `Font` supports cheap copy-on-write branching with `font.copy()`. A copy shares unchanged data with the parent in Rust memory and stores only your edits:

```python
with font.copy() as trial:
    trial.findGlyph("A").drawings[0].width += 60
    preview_ttf = trial.compile(subset=["A", "V"])
    shaped = trial.shape("AV", location={"wght": 400})
    print([(g.glyph_name, g.x_advance) for g in shaped])
# The original `font` is completely untouched
```

To promote a branch’s changes back onto the parent atomically, call `font.apply_delta(trial)`. To inspect what changed in a session or branch, call `font.dirty_report()`.

## Compiling and shaping in Python

`font.compile()` runs Counterpunch’s exact production `fontc` pipeline (producing byte-identical output to the browser editor, including Counterpunch-specific features such as FIP001 boolean subtractions). `font.shape()` shapes text at any designspace location using pure-Rust `harfrust`.

```python
# Compile with Counterpunch defaults
ttf_bytes = font.compile()

# Compile a glyph subset with custom options
subset_ttf = font.compile(
    subset=["A", "V", "a", "adieresis"],
    skip_features=False,
    produce_varc_table=False,
)

# Shape text at a specific location and OpenType feature set
shaped = font.shape("AV", location={"wght": 700}, features=["kern", "liga"])
for glyph in shaped:
    print(glyph.glyph_name, glyph.x_advance, glyph.x_offset, glyph.y_offset)
```

### Compile filters (Contract 3)

You can pass compile-filter plugins directly to `font.compile(compile_filters=[...])`. Each filter receives an isolated `font.copy()` model so it can inspect the entire font and make non-destructive compile-time adjustments without mutating your source font:

```python
class WidenFilter:
    def filter_drawing(self, drawing, font, ctx):
        if ctx.station_id == "m-regular":
            drawing.width += 20

ttf = font.compile(compile_filters=[WidenFilter()])
```

## Working with Counterpunch Cloud rooms

Standalone Python speaks Counterpunch’s native sharded Yjs (`yrs`) room protocol directly—supporting both **read-only hydration** and **live bidirectional sync (`push()` and `pull()`)**.

### API tokens

Create a Personal API Token in your Counterpunch account settings and export it in your shell:

```bash
export COUNTERPUNCH_TOKEN="cp_tok_..."
```

You can also pass `token="cp_tok_..."` directly to `Font.open_cloud()`. Tokens carry fine-grained scopes:

- `cloud:read` — open and hydrate cloud fonts, pull updates, compile, and shape.
- `cloud:write` — push edits back to cloud rooms where your account has owner or editor access.
- `plugins:download` — reserved for downloading licensed Counterpunch plugins in headless environments.

### Opening a cloud font read-only

Automatics are always enabled on cloud fonts to keep room invariants consistent. Opening with `read_only=True` (or with a `cloud:read`-only token) prevents direct writes while still allowing local `font.copy()` trials:

```python
with Font.open_cloud("your-asset-id", read_only=True) as font:
    ttf = font.compile()
    with open("Output.ttf", "wb") as fh:
        fh.write(ttf)
```

### Editing, pushing, and pulling

Open with `read_only=False` using a token that includes `cloud:write`:

```python
font = Font.open_cloud("your-asset-id", read_only=False)

# Hold a handle to a drawing in the Rust session
a_draw = font.findGlyph("A").findDrawingByStationId("m-regular")
a_draw.width = 640
a_draw.shapes[0].asPath().nodes[1].x = 640
a_draw.addAnchor(320, 0, "bottom")

# Push local changes to the live cloud room:
# 1. Pulls remote updates on dirty shards and CRDT-merges them via yrs
# 2. Re-settles automatics
# 3. Sends minimal incremental Yjs updates to every touched shard
result = font.push()
print("Pushed shards:", result["pushed_shards"])

# Pull concurrent changes made by collaborators in the browser editor:
font.pull()
# Long-lived Python handles (`a_draw`) immediately reflect the merged cloud state
print("Live width:", a_draw.width)

font.close()
```

Changes pushed from Python appear immediately in any browser editor window connected to the same room.

## Command-line interface (`counterpunch`)

Installing the package provides the `counterpunch` command.

### `counterpunch compile`

Compile a local font source or a Counterpunch Cloud room to a `.ttf` binary using Counterpunch’s default compiler pipeline:

```bash
counterpunch compile MyFont.glyphs -o MyFont.ttf
counterpunch compile MyFont.babelfont -o subset.ttf --subset A,V,A_V
counterpunch compile --cloud-room your-asset-id -o CloudFont.ttf
```

Options:

| Option | Description |
| :--- | :--- |
| `-o`, `--output PATH` | Output `.ttf` file path (required). |
| `--subset GLYPHS` | Comma-separated list of glyph names to compile. |
| `--skip-features` | Skip compiling OpenType feature code. |
| `--varc` | Emit variable composite (`VARC`) tables for smart components. |
| `--feature-overlay TEXT` | Extra OpenType feature text appended for this compile only. |
| `--filter MODULE:CLASS` | Run a CompileFilter Contract 3 plugin (may be passed multiple times). |
| `--no-automatics` | Open a local source with `automatics=False`. |
| `--cloud-room ID` | Hydrate and compile directly from a Counterpunch Cloud room ID. |
| `--token TOKEN` | Counterpunch API token (defaults to `COUNTERPUNCH_TOKEN`). |
| `--api-url URL` | Override the Counterpunch API base URL. |

### `counterpunch shape`

Shape a string with `harfrust` against a compiled `.ttf`/`.otf` binary and print glyph positions as JSON:

```bash
counterpunch shape MyFont.ttf "AV aä" --location wght=700 --features kern,liga
```

### `counterpunch info`

Inspect font metadata, axes, stations, and glyph count as JSON:

```bash
counterpunch info MyFont.glyphspackage
```

## See also

- [Python in Counterpunch](01-python-in-counterpunch.md) — embedded Pyodide environment inside the browser editor.
- [Python API](06-python-api.md) — complete reference for `Font`, `Glyph`, `Drawing`, `Station`, `Path`, `Node`, `Component`, and `Anchor`.
