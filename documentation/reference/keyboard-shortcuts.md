# Keyboard shortcuts

Learn a small core set first — most shortcuts are also shown right in view title bars and menus. On macOS use **Cmd** and **Option**; on Windows and Linux use **Ctrl** and **Alt**.

## Views

| Shortcut | View / Action |
| --- | --- |
| `Cmd/Ctrl+Shift+E` | Editor |
| `Cmd/Ctrl+Shift+O` | Overview |
| `Cmd/Ctrl+Shift+I` | Font Info |
| `Cmd/Ctrl+Shift+A` | Assistant |
| `Cmd/Ctrl+Shift+Y` | Scripts |
| `Cmd/Ctrl+Shift+K` | Konsole |
| `Cmd/Ctrl+Shift+H` | History |
| `Cmd/Ctrl+Shift+D` | Docs |
| `Cmd/Ctrl+Escape` | Close the focused panel |

## Files and glyphs

| Shortcut | Action |
| --- | --- |
| `Cmd/Ctrl+O` | Open a font (bring launcher forward) |
| `Cmd/Ctrl+S` | Save |
| `Cmd/Ctrl+Shift+S` | Save As |
| `Cmd/Ctrl+Shift+G` | Manage Character Sets |
| `Cmd/Ctrl+F` | Focus Overview search *(Overview focused)* |
| `Cmd/Ctrl+D` | Duplicate selected glyphs *(Overview focused)* |
| `Cmd/Ctrl+Shift+F` | Rename selected glyphs *(Overview focused)* |
| `Cmd/Ctrl+X` | Cut selected glyphs *(Overview focused)* |
| `Delete` / `Backspace` | Delete selected glyphs *(after confirm)* |

## Scripts, Konsole, and Assistant

| Shortcut | Action |
| --- | --- |
| `Cmd/Ctrl+Alt/Option+R` | Run the current script |
| `Cmd/Ctrl+K` | Clear Konsole |
| `Cmd/Ctrl+Enter` | Send prompt *(Assistant focused)* |
| `Cmd/Ctrl+Z` / `Cmd/Ctrl+Shift+Z` | Undo / redo font edits made by Python or Assistant |
| `Cmd/Ctrl+Alt/Option+Z` / `Cmd/Ctrl+Alt/Option+Shift+Z` | Undo / redo text inside the Script Editor or Features code editor |

## Editor

### Text mode

| Shortcut | Action |
| --- | --- |
| `Cmd/Ctrl+Enter` or double-click glyph | Enter outline editing |
| `Enter` | Insert a line break |
| `Arrow Up` / `Down` | Move caret by visual line |
| `Home` / `End` | Start / end of line (`Cmd/Ctrl+Home` / `End` for whole text) |
| `Tab` *(hold)* | Show sidebearing measurements (does not type a tab) |
| `Alt/Option+Left` / `Right` | Adjust kerning by 1 (`Shift` = 10, `Shift+Cmd/Ctrl` = 100) |
| Arrow keys with a [positioning rule](../editor/09-contextual-positioning.md) selected | Move the rule’s glyph by 1 unit (`Shift` = 10) |
| `Cmd/Ctrl+Up` / `Down` | Cycle stations |

### Outline editing — tools and navigation

| Shortcut | Action |
| --- | --- |
| `T` / `Esc` | Return to Text mode *(or `Esc` finishes active Pen drawing / exits nested component / exits interpolation)* |
| `V` / `P` / `I` / `C` | Select / Pen / Insert / Convert tool *(Cut is toolbar-only)* |
| `Cmd/Ctrl+Left` / `Right` | Jump to previous / next glyph in the text |
| `Cmd/Ctrl+Up` / `Down` | Cycle drawings |
| `Cmd/Ctrl+Alt/Option+Up` / `Down` | Cycle variations |
| Double-click component | Enter nested component editing in place |
| `Cmd/Ctrl+A` / `Cmd/Ctrl+X` | Select all / Cut selection |
| `Cmd/Ctrl+B` | Copy selection to background drawing |
| `Cmd/Ctrl+Shift+B` | Toggle editing the background drawing |
| `Cmd/Ctrl+Alt/Option+B` | Show or hide the background drawing |
| `Cmd/Ctrl+Alt/Option+S` / `G` / `L` | Toggle Stack preview / Guidelines / Link drawings |
| `Space` *(hold)* | Clean outline fill preview (drag to pan while held) |
| `Tab` *(hold + drag)* | Custom distance measurement tool |

### Outline editing — nudging, curves, and modifiers

| Shortcut | Action |
| --- | --- |
| `Arrow keys` | Nudge selected objects (`Shift` = 10×, `Shift+Cmd/Ctrl` = 100×) |
| `Alt/Option+Arrow` | Nudge selected nodes while their handles stay put |
| `Enter` or double-click on-curve node | Toggle smooth ↔ corner |
| `Shift+Click` | Add or remove node, segment, anchor, or component from selection |
| `Shift+Drag` | Lock selection drag to H/V; snap single handle to anchor’s H/V axis; or lock Pen drawing to 90° axes |
| `Alt/Option+Drag` handle | Lock handle to its original angle from the anchor |
| `Alt/Option+Drag` smooth / corner node | Slide smooth node along handle axis, or move corner node without its handles |
| `Alt/Option+Shift+Drag` smooth node | Slide smooth node along the two neighboring curves as one |
| `Cmd/Ctrl+Alt/Option+Drag` node(s) | Proportional curve nudge (scales adjacent handles proportionally) |
| `Alt/Option+Drag` contour(s) / component(s) | Duplicate while dragging (places copies at same offset in linked drawings) |
| `Shift` / `Alt/Option` on resize handle | Scale proportionally / scale from center |
| `Cmd/Ctrl` *(hold)* | Temporary Pen in empty space; `Cmd/Ctrl+Click` segment to Insert (`+Shift` on curve snaps to extremum); `Cmd/Ctrl+Click` node to Cut *(on macOS, `Ctrl+Click` opens context menu)* |
| `Alt/Option+Click` straight segment | Convert straight segment to a curve |
| `Cmd/Ctrl+Z` *(while drawing with Pen)* | Undo last placed point locally without touching global history |

### Panning and zooming

| Shortcut | Action |
| --- | --- |
| `Cmd/Ctrl++` / `Cmd/Ctrl+-` | Zoom in / out |
| `Cmd/Ctrl+0` | Two-stage zoom-to-fit (Edit: frame glyph → 25% line overview; Text: line overview → whole text) |
| `Space + drag` | Pan |
| `Alt/Option + wheel / trackpad` | Zoom |
| `Wheel` / `Shift + wheel` | Pan vertically / horizontally |

Related: [Outline drawing](../editor/02-outline-drawing.md) and [Undo and history](undo-and-history-scopes.md).
