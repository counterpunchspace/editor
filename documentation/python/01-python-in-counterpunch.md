# Python in Counterpunch

Counterpunch includes a built-in Python runtime (Pyodide) right inside the browser, so you can inspect your font, automate repetitive edits, or build custom QA checks without leaving the editor.

- **Konsole** (`Cmd/Ctrl+Shift+K`) is best for quick one-line checks and experiments.
- **Scripts** (`Cmd/Ctrl+Shift+Y`) is for saving and running reusable scripts from your Settings Folder.
- **Overview filters** are small Python files that group and highlight glyphs in Glyph Overview.

![Scripts view next to Konsole](images/python-views.png)

## Built-in shortcuts (no import needed)

These helpers are always ready to use:

```python
font = Font()        # the open font in this window
others = OtherFonts() # list of fonts open in other Counterpunch windows
glyph = Glyph()      # active glyph (while in outline editing)
drawing = Drawing()  # active drawing (while in outline editing)
station = Station()  # active station (in edit or text mode)
Notification('Done', 'Updated 12 glyphs')  # post an OS notification
```

> `Glyph()` and `Drawing()` only work while you are in outline editing. `Notification()` may ask your browser for permission the first time you call it.

Next: [Script editor](02-script-editor-workflow.md), [Konsole](03-konsole-quick-tasks.md), [Python API](06-python-api.md), [Installing plugins and packages](07-installing-plugins-and-packages.md), or [Standalone Python API & CLI](08-standalone-python-and-cli.md) for running the same API outside the browser.
