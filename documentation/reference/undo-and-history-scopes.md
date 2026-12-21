# Undo and history

Counterpunch separates undo by **where you are working**, so tweaking a font name in Font Info never blocks you from undoing a curve edit in the Editor.

![How focusing Editor, Overview, or Font Info filters History to that area’s own undo stack](images/undo-surfaces.webp)

## Each area has its own undo stack

Pressing `Cmd/Ctrl+Z` (undo) or `Cmd/Ctrl+Shift+Z` (redo) always applies to the **focused view**:

| Focused view | What `Cmd/Ctrl+Z` undoes |
| --- | --- |
| **Editor** *(outline or text mode)* | Edits to the active glyph’s drawing (plus text-mode kerning, kerning groups, and canvas guides). |
| **Overview** | Glyph-level actions: adding, duplicating, renaming, deleting, cutting, pasting, reordering, or changing Unicode values. |
| **Font Info** *(non-Features tabs)* | Font-wide settings such as names, UPM, axes, and stations. |
| **Font Info → Features** | Edits to the currently selected feature, class, or prefix. |
| **Scripts, Konsole, or Assistant** | Font changes made by Python scripts or the AI assistant. |

> **Tip for code editors:** Inside the Script Editor and Features code editor, `Cmd/Ctrl+Z` undoes **font** changes; use **`Cmd/Ctrl+Alt/Option+Z`** to undo **text** edits inside the code buffer.

## How cascading edits undo

If moving an anchor on `a` automatically updates accented glyphs like `ä` and `á`, that undo step lives on **`a`** (where you made the edit). Undoing on `a` restores both `a` and its automatic composites together.

## Reading the History panel

Open **History** (`Cmd/Ctrl+Shift+H`) to see your recent edits. Opening History never changes which undo stack is active — it always shows the stack of the main view you were just using.

- **Visible rows**: Items that `Cmd/Ctrl+Z` / `Cmd/Ctrl+Shift+Z` can reach right now.
- **Hidden items**: Edits from other areas are collapsed into a compact label (such as `3 hidden · other undo surface`). Click the **eye icon** in the History title bar (or click the label) to reveal them faded out.
- **Row badges**: Each row shows a short title, an action tag (`edit`, `undo`, `redo`), where the edit happened, and a tree icon when it automatically updated dependent glyphs.

## Quick troubleshooting

- **Can’t undo a script or AI edit?** Click into **Scripts**, **Konsole**, or **Assistant** first, then press `Cmd/Ctrl+Z`.
- **Can’t undo a glyph edit?** Switch back to that glyph and drawing in the **Editor** first.

Related: [Glyph editor](../editor/01-glyph-editor.md), [Keyboard shortcuts](keyboard-shortcuts.md), and [Common problems](../troubleshooting/common-problems.md).
