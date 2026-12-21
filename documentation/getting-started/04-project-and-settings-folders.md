# Settings Folder and fonts on disk

You do not need a special project folder for your fonts — Counterpunch opens font files from anywhere on your computer using your system’s normal file picker (see [Fonts on this computer](../files/02-local-disk-access.md)).

Counterpunch only asks for one local folder: your **Settings Folder**. This folder stores your reusable app files (Python scripts, custom glyph filters, and installed plugins) on disk.

> **Settings Folder vs. Browser storage:** Your Settings Folder is a real folder on your computer. **Browser storage** is separate — it lives inside your browser for quick throwaway experiments and is not a folder on disk.

## Setting up your Settings Folder

You set one Settings Folder for the whole app, not one per font:

1. Open Preferences (`Cmd/Ctrl+,`) and click **Choose Folder** (or **Change Folder**). You will also be prompted if you open the Plugin Manager without one.
2. Pick or create a dedicated empty folder — for example, a folder named `Counterpunch` in your Documents directory. Avoid pointing it at a folder full of font sources.

Counterpunch creates three subfolders inside it:

- `Scripts` — your reusable Python scripts
- `Filters` — your custom Glyph Overview filters
- `Plugins` — installed plugin `.whl` files

Everything in those folders stays on your disk and reloads automatically next time you open Counterpunch.

## If browser access expires

Browsers forget disk permissions after a restart unless you install Counterpunch as a desktop app. If your scripts or plugins stop appearing after a restart, open **Preferences → Change Folder** (or **Plugin Manager → Connect Folder**), pick the same folder, and confirm write access.

Firefox does not support local folder access, so use Chrome or Edge if you want a Settings Folder.

Related: [Installing plugins and packages](../python/07-installing-plugins-and-packages.md), [Code-driven user filters](../overview/02-code-driven-filters.md), and [Your first session](02-first-session.md).
