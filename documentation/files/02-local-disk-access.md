# Fonts on this computer

Counterpunch opens fonts straight from your computer and saves back to the exact same file, just like a native desktop app. This requires **Chrome**, **Edge**, or another Chromium browser (other browsers can still use Cloud and Browser storage).

## Opening a local font

- **Single-file fonts** (`.glyphs`, `.babelfont`, `.designspace`, `.vfj`, `.sfd`, `.ttf`): Click **Open…** in the launcher and pick the file, or drag and drop it onto the launcher.
- **Folder-based fonts** (`.ufo` and `.glyphspackage`): On Windows, Linux, and Macs without Glyphs installed, click **Choose its folder…** under **Open…** and pick the `.ufo` or `.glyphspackage` folder itself (or a parent folder containing your fonts).

If you install Counterpunch as a desktop app (PWA), you can also open font files directly from Finder or File Explorer.

## Why Counterpunch sometimes asks for the parent folder

For security, browsers only let an app read files you explicitly approve. Two cases require access to the folder containing your font:

- On macOS with Glyphs installed, `.ufo` and `.glyphspackage` appear as single files in the picker, which hides the files inside them from the browser.
- A `.designspace` file references neighboring `.ufo` folders next to it.

When that happens, Counterpunch asks you to click **Choose folder** — the picker opens in the right folder already, so just confirm it once.

## Permissions after restarting your browser

Browsers forget disk permissions when you quit them (installing Counterpunch as a desktop app avoids this). When you reopen a recent font after a restart, click **Allow access** in the font window to reconnect it.

## Saving and hot-reload

- **`Cmd/Ctrl+S`** saves back to the file or folder you opened.
- **File → Save As…** (`Cmd/Ctrl+Shift+S`) lets you save a new copy to **This computer** (for folder formats like `.ufo`, `.glyphspackage`, or `.designspace`, pick the parent folder where Counterpunch should create it).
- In **Chrome**, if another app or Git edits your font on disk, Counterpunch detects the change and reloads it automatically. If you have unsaved changes to the same glyph or font, it asks which version to keep.
- If a file changed on disk and Counterpunch hasn’t loaded that change yet, saving asks before it overwrites the file.
- You can keep editing while a save runs. What you change in the meantime stays unsaved until you save again.

Related: [Settings Folder and fonts on disk](../getting-started/04-project-and-settings-folders.md) and [Common problems](../troubleshooting/common-problems.md).
