# Installing plugins and packages

You can extend Counterpunch’s built-in Python in two ways:

- **Plugin Manager** *(permanent)*: Installs plugins into your Settings Folder so they load automatically every time you open Counterpunch.
- **`micropip.install()`** *(this session only)*: Installs any pure-Python or Pyodide-compatible package temporarily until you reload.

> Counterpunch runs Python inside the browser (Pyodide), separate from any Python installed on your computer.

## Installing plugins with Plugin Manager

1. Open **Tools → Plugin Manager**. (If you haven’t picked a Settings Folder yet, Counterpunch prompts you to choose one.)
2. Browse available plugins (such as Font Destinations) and click **Install**.
3. Counterpunch verifies the release wheel (`.whl`) and saves it into `Plugins` inside your Settings Folder. Installed destinations appear under **Tools → Font Destinations**.

Click **Uninstall** anytime to remove a plugin wheel. Every wheel in your `Plugins` folder reloads automatically on startup.

## Temporary packages with `micropip`

In [Konsole](03-konsole-quick-tasks.md) or a script, install a package for the current session:

```python
import micropip
await micropip.install("fonttools")
```

Note that `await` is required. These installs disappear when you reload the browser.

> **`numpy`, `matplotlib`, and `pandas`** are built in — simply `import` them without calling `micropip`.

Related: [Settings Folder and fonts on disk](../getting-started/04-project-and-settings-folders.md) and [Python in Counterpunch](01-python-in-counterpunch.md).
