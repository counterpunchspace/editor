# Before you begin

Counterpunch is a font studio that runs in the browser. There is no install, download, or local server. Open [editor.counterpunch.space](https://editor.counterpunch.space) (or [preview.editor.counterpunch.space](https://preview.editor.counterpunch.space) for preview versions) and the studio loads in the browser.

**Local fonts stay on your computer.** Opening a disk file, editing, compiling, and running scripts does not upload that font. Nothing is uploaded unless you explicitly save or share a **cloud font**. Cloud storage, invites, offline pending sync, read-only states, and forced migrations are in [Cloud fonts](../files/05-cloud-fonts.md). Help → Privacy Policy in the editor describes what the app stores. The [website privacy policy](https://counterpunch.space/privacy) covers accounts and this site.

That architecture means you can start immediately on macOS, Windows, or Linux, pick up updates without a separate installer, and keep source files private by default.

## Recommended browser: Chrome

**Chrome** (or **Chromium**) is the recommended browser. It has the most complete support for the File System Access API, which Counterpunch needs to read and write files on your disk.

Chrome can watch the fonts you open from your disk and refresh Counterpunch when their files change — for example after an edit in another app, a script, or version control. Other browsers may require a manual refresh.

If you only ever work inside Counterpunch and do not need that hot-reload, **Edge** and **Safari** are the next-best options.

Use **Firefox** only if you don’t need file system access at all. However, plugins, glyph filters, and reusable Python scripts need to be stored on your disk, so Firefox is **not recommended**.

Counterpunch is currently **not optimized for mobile operating systems**. Use a desktop computer.


## Install as a Progressive Web App

A Progressive Web App is a website that can be installed and launched like a regular application in your operating system. Installing Counterpunch from Chrome’s address-bar install icon (or the browser menu’s Install command) gives you:

- a dedicated window without browser tabs and address bar
- a dock or applications-menu icon
- the ability to open supported font files from the desktop

Once installed, you can open and edit fonts on disk, run Python, and compile previews without a network. The AI assistant still needs a connection and a signed-in account.

Even though now locally installed, the editor’s Python environment will not be able to access your computer’s normal Python environment. It’s still separate from that in a browser sandbox.

## First launch and updates

Counterpunch starts with the launcher, where you start a new font or open one; see [The launcher and where fonts live](../files/01-files-view-basics.md). On first visit it also asks for a Settings Folder for your scripts, filters and plugins; see [Settings Folder and fonts on disk](04-project-and-settings-folders.md). Browsers ask again for file access after a restart, unless Counterpunch is installed as an app. This is a result of the editor not being a native OS app.

Counterpunch keeps a local copy so it starts quickly and works offline. **Automatic updates** are turned on by default in Preferences (the gear, or `Cmd/Ctrl+,`):

- **Fresh start or reloading your last window:** When no other Counterpunch window is open, opening Counterpunch — or reloading your last open window — checks for a newer version, shows an update message in the loading screen, and opens straight into the latest version. When you are offline, it starts immediately with the cached copy.
- **While other windows are open:** A new version downloads in the background and waits so your open windows stay on the same version. Newly opened tabs keep that running version until you close all windows, reload the last remaining window, or click **Update** in Preferences or in the launcher. Clicking **Update** moves all open windows to the new version; any window with unsaved changes keeps them and offers a reload once you have saved.
- **Turning automatic updates off:** Switch **Automatic updates** off in Preferences if you never want Counterpunch to update on its own — even after closing all windows or restarting your browser. You can still update any time using **Check for updates** in Preferences.

Open Preferences to see your installed version, read what’s new, or change your update setting. That behaviour is the same in the browser and in the installed app.

Continue with [What is Counterpunch?](01-what-is-counterpunch.md).
