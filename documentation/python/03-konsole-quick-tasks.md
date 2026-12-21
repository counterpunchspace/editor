# Konsole

**Konsole** (`Cmd/Ctrl+Shift+K`) is an interactive Python prompt connected straight to your open font. Use it to check a property, test a one-liner, or read `print()` output from your scripts.

- Type any expression (like `len(Font().glyphs)`) and press `Enter` to see the result immediately.
- Press `Cmd/Ctrl+K` to clear the Konsole output.
- Press `Cmd/Ctrl+Z` while Konsole is focused to undo font edits made by your commands.

Once a snippet works and you want to keep it, move it into the [Script editor](02-script-editor-workflow.md). Need a package just for this session? Run `await micropip.install("package-name")` — see [Installing plugins and packages](07-installing-plugins-and-packages.md).
