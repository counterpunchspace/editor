# Text-mode kerning

**Kerning** adjusts the space between specific pairs of letters — such as tucking `V` closer to `A` in `AV`. In Counterpunch, you kern directly in **text mode** by placing the text cursor between two letters so you can judge spacing inside real words.

Kerning is stored per **station**, so make sure your axis sliders are sitting on a station (not an interpolated view) before editing.

![Kerning the AV pair in text mode using Alt/Option+Arrow keys with live kerning-group chips](images/text-kerning.webp)

## Reading the kerning panel

Switch to **text mode** (`T` or `Esc`) and click between two glyphs. The bottom property panel shows:

- **First** (left side of the panel): the first glyph in reading order and its kerning group. In left-to-right (LTR) text this uses the glyph’s right kerning group (**RKG**, blue). In right-to-left (RTL) text this uses its left kerning group (**LKG**, orange).
- **Kerning value** (center): the active adjustment in font units. Negative numbers tighten the pair; positive numbers open it; clearing the field deletes the pair.
- **Second** (right side of the panel): the second glyph in reading order and its kerning group (**LKG** in LTR; **RKG** in RTL).

> **LTR vs. RTL:** Even in right-to-left text (such as Arabic or Hebrew), the panel always displays **First** on the left and **Second** on the right — matching how OpenType stores kerning in logical reading order.

## Glyph pairs vs. kerning groups

To avoid kerning every accented letter separately (`A`, `Á`, `Ä`, `À`), put glyphs with matching side shapes into a **kerning group**:

- Click the **`+`** chip on either side to add the glyph to a kerning group (each glyph can belong to one group per side; click **`×`** to remove it).
- Counterpunch automatically picks an existing glyph-to-glyph or glyph-to-group exception if one exists, otherwise the group-to-group pair. Click any chip to switch between kerning the whole group or making a single-glyph exception.

## Adjusting values and shortcuts

You can type a number directly into the center field, or keep your eyes on the letters and nudge from the keyboard:

| Shortcut | Change |
| --- | --- |
| `Alt/Option + Left` / `Right` | ±1 unit |
| `Alt/Option + Shift + Left` / `Right` | ±10 units |
| `Alt/Option + Shift + Cmd/Ctrl + Left` / `Right` | ±100 units |

Changes update live as you tap and commit automatically after a brief pause. Every other occurrence of that pair in your text updates right after compile.

## Viewing all kerning pairs

Open **Font → Kerning Editor…** to see every kerning pair in a spreadsheet table with columns for each station. If you open it from text mode, it automatically jumps to the pair under your cursor. You can edit values directly or delete a pair across all stations, with full undo support.

Related: [Glyph editor](01-glyph-editor.md), [Sidebearing arithmetics](04-sidebearing-arithmetics.md), and [Keyboard shortcuts](../reference/keyboard-shortcuts.md).
