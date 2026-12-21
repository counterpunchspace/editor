# Script editor

Use **Scripts** (`Cmd/Ctrl+Shift+Y`) to write, save, and re-run Python scripts stored in your Settings Folder (`Counterpunch/Scripts`).

## A safe workflow

1. **Start read-only**: Print what your script finds (`print()` output appears in Konsole) before changing any outlines or metrics.
2. **Run your script**: Press `Cmd/Ctrl+Alt/Option+R` (or click **Run**).
3. **Save before big edits**: Press `Cmd/Ctrl+S` on your font before running a script that modifies many glyphs.
4. **Undo cleanly**: While Scripts, Konsole, or Assistant is focused, `Cmd/Ctrl+Z` undoes the script’s font changes in one step.

Adding a short comment header (title, description, and `Keywords:`) at the top of a script makes it searchable in **Tools → Run Python Script** (`Cmd/Ctrl+R`).

With **Assistant editing** turned on, the AI assistant can draft or update code inside an unsaved Script Editor buffer — it never runs or saves the file until you review it yourself.

Next: [Writing general scripts](04-writing-general-scripts.md), [Konsole](03-konsole-quick-tasks.md), and [Safety and review](../ai/02-ai-safety-and-review.md).
