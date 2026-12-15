# Glyph overview

Overview is the high-level inspection surface: many glyphs at once, rather than one outline. Alternate between micro-editing in the Editor and macro-inspection here when you are checking consistency, finding outliers, or planning a pass.

![Glyph Overview grid with search](images/overview.png)

Search by name (`Cmd/Ctrl+F` focuses the search field), change tile size to balance scanning and detail, and select one or more glyphs. Tiles punch subtraction cutters the same way the Editor does, so holes in outlines stay visible at a glance. The bottom property panel shows LKG, LSB, Name, Unicode, RSB, and RKG. Multi-select can show several kerning-group chips per side; `+` appears while any selected glyph still lacks a group on that side, and only those empty sides are filled. Double-click a glyph tile to edit that glyph in the Editor. `Cmd/Ctrl+D` duplicates the glyph selection. `Cmd/Ctrl+Shift+F` renames it. Delete or Backspace deletes it after confirm.

Use **Font → Manage Languages…** to pick the languages, regional letter shapes, and shared extras (figures, fractions, small caps, Arabic joining styles) your font supports. Your ticked languages are saved in the font; whenever a chosen language has missing characters (for example after a language definition update), a notification dot appears on the **Font** menu, **Manage Languages…**, and the affected writing script in the sidebar so you can add them in one click. Use **Font → Manage Character Sets…** (`Cmd/Ctrl+Shift+G`) to browse character sets and add individual glyphs. Both dialogs share the per-font **How new composite letters are built** preference (**On-the-fly Composition (ccmp)** vs **Components**), which applies only to newly added composite letters and leaves existing glyphs untouched.

Narrowing the list with scripts is in [Code-driven filters](02-code-driven-filters.md). Drawing is in [Glyph editor](../editor/01-glyph-editor.md).
