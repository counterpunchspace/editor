# Open, save, and file formats

Counterpunch edits fonts internally using the Babelfont model and converts seamlessly when opening or saving. Pressing `Cmd/Ctrl+S` always saves back to where the font came from (**This computer**, **Cloud**, **GitHub**, or **Browser storage**). Pressing `Cmd/Ctrl+Shift+S` (**File → Save As…**) lets you pick a new name, format, or location.

## Supported file formats

| Format | Open for editing | Save back in place | Notes |
| --- | --- | --- | --- |
| **`.babelfont`** | Yes | Yes | Counterpunch’s native JSON format. |
| **`.glyphs`** | Yes | Yes | Opens and saves Glyphs 3 and Glyphs 4 in the version it came from (**Save As** lets you pick either). |
| **`.glyphspackage`** | Yes | Yes | Folder format; saves sparsely (only changed glyph files are rewritten). |
| **`.ufo`** | Yes | Yes (single station) | Folder format; saves sparsely file by file. |
| **`.designspace` + `.ufo`** | Yes | Yes | Variable font project; saves only modified glyph files. |
| **`.vfj`**, **`.sfd`** | Yes | Via **Save As** | Opens for editing; saving prompts you to pick one of the writable formats above. |
| **`.ttf`** *(TrueType outlines)* | Yes | Via **Save As** | Opens TrueType outlines for inspection/editing (CFF `.otf` binaries cannot be opened). Use **File → Export binary font** to export a compiled font. |

> **Tip for Glyphs users:** Choose **Glyphs 3** in **Save As** if you share files with people still on Glyphs 3 — Glyphs 4 opens Glyphs 3 files cleanly too. After opening a `.glyphs` file, you can also run **Font → Convert to Counterpunch** to adopt automatic component alignment (see [Migrating from Glyphs.app](../migrate/01-glyphs.md)).

Folder formats (`.ufo`, `.glyphspackage`, `.designspace`) may ask once for access to their parent folder — see [Fonts on this computer](02-local-disk-access.md).

Next: [Glyph editor](../editor/01-glyph-editor.md) or [Cloud fonts](05-cloud-fonts.md).
