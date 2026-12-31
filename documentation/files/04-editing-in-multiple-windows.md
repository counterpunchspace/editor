# Editing in multiple windows

Every font opens in its own browser window, and you can also open the **same font** in multiple windows at once — for example, keeping the Editor on one monitor, Font Info or Features on another, and Glyph Overview in a third.

## Opening extra windows for the same font

Choose **Window → Open In New Window** to open another window on the same live font:

- Your first window is **Main**. Extra windows are labeled **Linked 1**, **Linked 2**, and so on (closing one frees its number for the next window).
- **One live session**: All windows share the exact same font and undo history. An edit in a linked window is a real edit — it appears immediately in Main and every other linked window.
- **Independent layouts**: Each window remembers its own pan, zoom, panel sizes, Overview mode (Normal or Matrix), active filter, and Docs panel state. Theme, snapping, and Python script buffers stay global across windows.
- **Keep Main open**: Linked windows run through Main’s session (including cloud sync for cloud fonts). Closing Main closes its linked windows too.
- **Save from any window**: Save always writes the font as it is in all its windows, including text you are still typing in one of them. Closing Main asks first if a linked window holds something that isn’t saved. If Main doesn’t have an edit yet, for example because its glyph isn’t loaded, Save tells you once instead of leaving it out silently. Save again to go on without it.
- **If Main is gone**: If Main crashes, its linked windows become read-only and offer **Make this the main window**. Click it in one of them. That window reloads as Main and keeps every change, also those of the other linked windows. A font on your disk still has its unsaved changes and its undo history, so save it afterwards. If the file on disk changed in the meantime, Counterpunch asks before it replaces it. If another linked window doesn’t answer, you’re asked whether to go on without the changes made only there. A cloud font sends what is missing to the cloud, but its undo history starts empty.

## Working with several different fonts

Opening a second font from the launcher opens it in its own window. Clicking a font that is already open simply brings its window forward. Python scripts can even compare or copy across open font windows using `OtherFonts()` (see [Writing general scripts](../python/04-writing-general-scripts.md)).

> **After a browser restart:** Windows restored automatically by your browser are not linked back to the launcher yet. Click the font in the launcher to reconnect it into a linked window.

Related: [Cloud fonts](05-cloud-fonts.md) and [Undo and history](../reference/undo-and-history-scopes.md).
