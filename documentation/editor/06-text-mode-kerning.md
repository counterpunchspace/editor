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

To avoid kerning every similar or accented letter separately (`O`, `C`, `G`, `Q`, or `A`, `Á`, `Ä`, `À`), put glyphs with matching side shapes into a **kerning group**:

- **Automatic kerning groups:** New Counterpunch fonts turn automatic kerning groups on by default. Writing-script skills assign canonical groups to base letters (and infer groups for small caps, Arabic connections, and suffixed variants), and automatic composites inherit groups from their base glyphs. Automatic group chips show a **`sync`** icon and dashed border so you can tell them apart from manual edits. See [Kerning and kerning groups](../type-design/02-kerning.md) for the full guide.
- **Inspecting and editing from the property panel:** Click **`+`** (or click a group chip in outline edit view or Overview, or right-click any group chip in text mode) to open the inline kerning-group popover. From there you can filter and switch to an existing group, create a new group, see all members, select them in Overview, rename the group across all pairs, remove the glyph from the group, or choose **Reset to automatic** after a manual override.
- **Exceptions in text mode:** Counterpunch automatically picks an existing glyph-to-glyph or glyph-to-group exception if one exists, otherwise the group-to-group pair. Click any chip in text mode to switch between kerning the whole group or making a single-glyph exception.
- **Existing fonts:** Imported `.glyphs`, `.ufo`, and `.designspace` fonts keep automatic kerning groups off so your existing groups are never changed on open. Turn them on via **Font → Convert to Counterpunch** (filling missing groups or replacing existing ones while migrating pairs) or via the **Automatic groups** switch in **Font → Kerning Editor…**.

## Adjusting values and shortcuts

You can type a number directly into the center field, or keep your eyes on the letters and nudge from the keyboard:

| Shortcut | Change |
| --- | --- |
| `Alt/Option + Left` / `Right` | ±1 unit |
| `Alt/Option + Shift + Left` / `Right` | ±10 units |
| `Alt/Option + Shift + Cmd/Ctrl + Left` / `Right` | ±100 units |

Changes update live as you tap and commit automatically after a brief pause. Every other occurrence of that pair in your text updates right after compile.

## Viewing and managing pairs and groups

Open **Font → Kerning Editor…** to inspect and edit both **Pairs** and **Groups**:

- **Pairs view:** A spreadsheet table with columns for each station. Opening it from text mode jumps straight to the pair under your cursor. Edit values directly or delete a pair across all stations, with full undo support.
- **Groups view:** Browse all left (**LKG**) and right (**RKG**) kerning groups, inspect ungrouped glyphs, remove members, select a group’s members in Overview, rename groups (updating all LTR and RTL pairs), merge one group into another, or delete a group.
- **Automatic groups & Clean up pairs:** Toggle **Automatic groups** on or off for the whole font, or click **Clean up pairs** to promote unambiguous direct glyph pairs into group pairs and remove redundant exceptions that already match their group value.

To kern a pair only next to a certain third letter, see [Contextual positioning](09-contextual-positioning.md).

Related: [Kerning and kerning groups](../type-design/02-kerning.md), [Glyph editor](01-glyph-editor.md), [Sidebearing arithmetics](04-sidebearing-arithmetics.md), and [Keyboard shortcuts](../reference/keyboard-shortcuts.md).
