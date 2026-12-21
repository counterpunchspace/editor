# Before you begin

Counterpunch is a font studio that runs right in your browser. There is nothing to download, install, or configure. Open [editor.counterpunch.space](https://editor.counterpunch.space) (or [preview.editor.counterpunch.space](https://preview.editor.counterpunch.space) to try upcoming builds) and start working immediately.

**Your local fonts stay on your computer.** Opening a file from disk, editing outlines, compiling previews, and running Python scripts all happen locally in your browser. Nothing is uploaded unless you explicitly save or share a **cloud font** (see [Cloud fonts](../files/05-cloud-fonts.md)). For privacy details, open **Help → Privacy Policy** in the editor or read the [website privacy policy](https://counterpunch.space/privacy).

## Recommended browser: Chrome

**Chrome** (or any Chromium browser such as **Edge**) gives you the best experience because it supports the File System Access API, which lets Counterpunch read and save files directly on your computer.

- **Chrome / Chromium** *(recommended)*: Full local file access plus automatic reload when another app or Git changes your font files on disk.
- **Edge and Safari**: Good alternatives if you work entirely inside Counterpunch and do not need automatic reload from disk.
- **Firefox**: Not recommended. Firefox cannot access local folders, which you need for saving fonts to disk and for storing scripts, filters, and plugins.

Counterpunch is built for **desktop computers** (macOS, Windows, or Linux) and is not optimized for phones or tablets.

## Install as a desktop app (optional)

You can install Counterpunch as a **Progressive Web App (PWA)** using Chrome’s address-bar install icon (or the browser’s **Install** menu item). Installing it gives you:

- a dedicated window without browser tabs or an address bar
- an app icon in your dock or applications menu
- the ability to open font files straight from your file manager
- persistent disk permissions across restarts (browsers otherwise ask you to confirm access again)

Once installed, you can open and edit local fonts, run Python, and compile previews completely offline. Only cloud fonts, GitHub saves, and the AI assistant need an internet connection.

> The editor’s built-in Python runs in a browser sandbox, separate from any Python installed on your computer. For local command-line scripting, see [Standalone Python API & CLI](../python/08-standalone-python-and-cli.md).

## First launch and automatic updates

When you open Counterpunch, you start in the **launcher**, where you can create a new font or open an existing one (see [The launcher and where fonts live](../files/01-files-view-basics.md)). On your first visit, Counterpunch also asks you to pick a **Settings Folder** for your scripts, filters, and plugins (see [Settings Folder and fonts on disk](04-project-and-settings-folders.md)).

Counterpunch caches a local copy of itself so it opens fast and works offline. **Automatic updates** are on by default in Preferences (`Cmd/Ctrl+,`):

- **When starting fresh:** Opening Counterpunch with no other windows open (or reloading your last open window) checks for an update and loads the latest version automatically. Offline, it opens your cached copy right away.
- **While you are working:** Updates download quietly in the background so your open windows stay on the same version. Click **Update** in Preferences or the launcher whenever you are ready; windows with unsaved changes wait until you save.
- **Manual updates only:** Turn **Automatic updates** off in Preferences if you prefer to update only when you click **Check for updates**.

Continue with [What is Counterpunch?](01-what-is-counterpunch.md).
