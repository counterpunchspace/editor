# Feature code editor

OpenType feature code controls how letters substitute and position themselves — for example ligatures (`fi`), small caps (`smcp`), or contextual alternates. You edit it in **Font Info** (`Cmd/Ctrl+Shift+I`) on the **Features** tab.

Unlike a plain text box, the Features editor gives you syntax highlighting, live glyph search, tag validation, and a feature-order viewer so you can see exactly how text engines apply your rules.

## Managing prefixes, classes, and features

The sidebar groups your code into **Prefixes**, **Classes**, and **Features**:

- Click **`+`** next to a heading to add a new item, or **`−`** to delete the selected one.
- Right-click any item to **Rename…**, **Duplicate**, or **Delete…** (or double-click / press `Enter` to rename). Every action is a single undo step.
- **Search by glyph name**: Type a glyph name in the search field to highlight every rule and class that mentions it — the fastest way to trace why a letter behaves the way it does.

### Naming rules

- **Prefixes and classes** must start with a letter, `_`, or `.`, and use only letters, digits, `_`, `.`, and `-`. Names must be unique. When you rename a class, Counterpunch offers to update every `@class` reference across your code automatically (leaving comments untouched).
- **Feature tags** are 1–4 characters (such as `liga` or `ss01`). Type a tag or pick from the registered OpenType list. Counterpunch checks your tag as you type and warns about typos or deprecated tags while still allowing custom uppercase tags (such as `ABCD`). Multiple blocks can share the same tag.

## Automatic vs. manual code

Code is editable only when an item is selected and is **not** marked automatic:

- **Counterpunch-generated features** (such as `ccmp` or `smcp` built by a writing script skill) show an **Automatically Generated** switch. Turn it off if you want to take over and edit the code by hand. If you try to delete a generated block while automatic management is on, Counterpunch warns you and offers to turn off automatic generation instead.
- **Glyphs.app automatic features** show a note explaining that Glyphs rebuilds that code on open, while Counterpunch leaves it alone. Click **Keep my code** to remove the automatic flag and edit it freely. To re-enable the flag for Glyphs, right-click the item and choose **Mark as automatic for Glyphs**.

## Testing and debugging

Use the sidebar **shaper** control to inspect the order in which a text engine (such as HarfBuzz) applies your features. Different shapers can run features in slightly different orders.

A reliable debugging loop:

1. Search for the glyph that is misbehaving.
2. Check its classes and the active feature order.
3. If a compile error appears, fix the line named in the error message and check the live preview again.
