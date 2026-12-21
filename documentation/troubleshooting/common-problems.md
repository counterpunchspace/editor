# Common problems

Quick fixes for the most common snags.

## The app won’t load

Refresh once and make sure you are using a current version of **Chrome** or **Edge** (Counterpunch needs WebAssembly and `SharedArrayBuffer`). If a very large font runs low on memory, close unused tabs and try again.

## A font on disk asks for access again

Browsers forget disk permissions when you quit them unless Counterpunch is installed as a desktop app (PWA). Click **Allow access** in the font window and confirm. If a `.ufo`, `.glyphspackage`, or `.designspace` asks for its parent folder, click **Choose folder** and confirm once. See [Fonts on this computer](../files/02-local-disk-access.md).

## A Python script or Overview filter fails

Common causes are a syntax typo, a misspelled property name, or calling `Glyph()` / `Drawing()` when you are in text mode instead of outline editing. Read the first line of the error message and test a smaller snippet in [Konsole](../python/03-konsole-quick-tasks.md). Remember that Overview filters must be read-only and never edit the font.

## The AI assistant is unavailable

Check that you are signed in and have remaining credits in Preferences (`Cmd/Ctrl+,`). See [Subscription and usage](../ai/03-subscription-trial-and-usage.md).

## A cloud font is read-only or won’t sync

Check the status badge in the title bar. Common reasons include:

- you are a **viewer** (or your invite expired)
- you were offline for more than 5 minutes
- your browser storage is full and cannot save unsent edits
- Counterpunch needs a reload to finish an update

Sign in again if your session expired, or reload if prompted. Unsent edits stay safely in your browser until you reconnect. See [Cloud fonts](../files/05-cloud-fonts.md).
