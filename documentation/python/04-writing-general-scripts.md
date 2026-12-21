# Writing general scripts

Save reusable Python scripts in `Counterpunch/Scripts` inside your Settings Folder. General scripts can inspect or edit your font (unlike Overview filters, which are read-only).

## Your first script

Start with `Font()` — no import needed:

```python
# Report glyph and station counts
#
# Prints the font’s glyphs and stations
#
# Keywords: glyphs, stations

font = Font()
print(f'Glyphs: {len(font.glyphs)}')
print(f'Stations: {len(font.stations)}')
```

In outline editing, `Glyph()` and `Drawing()` give you the active glyph and drawing. `Station()` gives you the active station (or `None` in an interpolated view). See the [Python API](06-python-api.md) for all available properties and methods.

## Script header format

The top comment block appears in **Tools → Run Python Script** (`Cmd/Ctrl+R`):

- **Line 1**: Short title (also used as the default `.py` filename)
- **Following lines**: Brief description
- **`Keywords:` line**: Comma-separated tags (choose from: `glyphs`, `drawings`, `paths`, `nodes`, `anchors`, `components`, `metrics`, `names`, `stations`, `unicode`, `kerning`, `groups`, `features`, `guidelines`)

## Working across multiple open fonts

Use `OtherFonts()` to read or edit fonts open in other Counterpunch windows:

```python
# Compare glyph sets with other open fonts
#
# Lists glyphs present in other open fonts but missing here
#
# Keywords: glyphs

font = Font()
names = {glyph.name for glyph in font.glyphs}
for other in OtherFonts():
    missing = [g.name for g in other.glyphs if g.name not in names]
    print(f'{other.info.familyName}: {len(missing)} extra glyphs')
```

Edits made to another open font are recorded in that font’s own undo history and trigger its own recompile and save indicator.

## Tips for clean scripts

- **Print a summary**: Use `print()` to report counts, skipped items, or missing glyphs so you always know what happened.
- **Let errors show**: Avoid wrapping everything in `try/except` that hides tracebacks while developing — the error message tells you which line needs fixing.
- **Optional notifications**: For a long-running script, call `Notification('Report finished', 'Checked 420 glyphs')` to post an OS notification when it completes.
- **Undo**: Press `Cmd/Ctrl+Z` while Scripts, Konsole, or Assistant is focused to undo a script’s changes in one step.

```python
# List glyphs without Unicode values
#
# Prints every glyph in the font that has no Unicode codepoint
#
# Keywords: glyphs, unicode

font = Font()
missing = [g.name for g in font.glyphs if not g.codepoints]
print(f'{len(missing)} unencoded glyphs:')
for name in missing:
    print(' ', name)
```

With **Assistant editing** turned on, the AI assistant can draft scripts straight into the Script Editor for you to review, save, and run.
