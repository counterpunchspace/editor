# Glyph overview

While the Editor focuses on one word or glyph at a time, **Overview** (`Cmd/Ctrl+Shift+O`) shows your entire font as a grid of glyph tiles. Use it to scan for consistency, find missing characters, check spacing groups, or organize your glyph set.

![Glyph Overview grid with search](images/overview.png)

## Searching, selecting, and editing

- **Search**: Press `Cmd/Ctrl+F` to filter by glyph name.
- **Resize tiles**: Adjust the tile size slider to switch between a wide bird’s-eye view and larger detail.
- **Open a glyph**: Double-click any tile to open it in the Editor.
- **Batch actions**: Select one or more tiles to duplicate (`Cmd/Ctrl+D`), rename (`Cmd/Ctrl+Shift+F`), cut (`Cmd/Ctrl+X`), or delete (`Delete` / `Backspace`, with a confirmation dialog).

Tiles render subtracting cutter paths the same way the Editor does, so holes in outlines look accurate at a glance. Contiguous glyphs based on the same character (such as `reh-ar` and `reh-ar.fina`) are drawn slightly smaller inside a single shared highlight so variant clusters stand out clearly—even when a group wraps onto the next row.

## Spacing and kerning groups in the property panel

At the bottom of Overview, the property panel shows the selected glyph’s key spacing fields:

- **LSB** and **RSB** — left and right sidebearings (the space on each side of the glyph)
- **LKG** and **RKG** — left and right kerning groups
- **Name** and **Unicode** — the glyph name and assigned character code

When you select multiple glyphs at once, the panel shows all kerning groups used across the selection. Automatic group chips display a **`sync`** icon when automatic kerning groups are enabled. Click **`+`** (or click a group chip when all selected glyphs are grouped, or right-click any chip) to open the inline kerning-group popover where you can assign, switch, inspect members, rename, remove, or reset to automatic.

## Adding languages and characters

Counterpunch gives you two tools in the **Font** menu for growing your character set:

- **Font → Manage Languages…**: Pick the languages, regional letter shapes, and extras (figures, fractions, small caps, Arabic joining styles) you want your font to support. Counterpunch saves your chosen languages with the font and shows a notification dot whenever a required character is missing, so you can add it in one click.
- **Font → Manage Character Sets…** (`Cmd/Ctrl+Shift+G`): Browse character sets and add individual glyphs by name, character, or Unicode codepoint.

Both dialogs share the per-font **How new composite letters are built** setting — choose **On-the-fly Composition (`ccmp`)** or **Components** for newly added accented letters. Changing this setting never alters glyphs you have already drawn.

Next: [Code-driven user filters](02-code-driven-filters.md) to narrow the grid, or [Glyph editor](../editor/01-glyph-editor.md) to start drawing.
