# Glyph editor

The **Editor** (`Cmd/Ctrl+Shift+E`) is your main drawing and proofing canvas. You start in **text mode**, where you type words and paragraphs, and double-click any letter (or press `Cmd/Ctrl+Enter`) to enter **outline editing** and adjust its points.

![A selected point and its handles on the glyph canvas](images/glyph-canvas.png)

## Your first edit on the canvas

1. Type a few letters such as **HOno** in text mode.
2. Double-click **H** or **O** to open its outline.
3. Click a point, drag it slightly, and watch the live compiled letter update right inside the word.
4. Press `Cmd/Ctrl+Z` to undo, or `Esc` to return to text mode.

Hold **`Tab`** at any time to measure distances without leaving the canvas: in text mode it displays sidebearings (it does not type a tab character); in outline mode, hold **`Tab`** and drag to measure any custom distance.

## Typing, paragraphs, and tabs

In text mode, the Editor works like a live typesetting canvas:

- **Lines and navigation**: Press **`Enter`** for a line break. Use **Arrow Up/Down** to move by visual line, **Home/End** for line edges, and `Cmd/Ctrl+Home` / `Cmd/Ctrl+End` for the start or end of the text.
- **Paragraph width handles**: Two small circular handles sit just above the left and right edges of every paragraph. Drag either handle to resize the column and watch the text reflow live. If you scroll past the top of a paragraph, the handles slide down inside the viewport margin so you can keep adjusting. Double-click either handle to remove the width limit.
- **Smart paste**: Pasting a long passage into an unconstrained paragraph automatically wraps it to a comfortable 15-em column and centers the caret on screen so your text never scrolls out of view.
- **Saved tabs**: Click the **Tabs** dropdown in the Editor title bar (left of line height) to switch, create, duplicate, or close text tabs. Each tab remembers its text, paragraph width, zoom, pan, preview panels, line height, and alignment inside the font (and syncs plain tab text to Glyphs’s `DisplayStrings`).

## Text size, preview splits, and zoom

Next to the Tabs dropdown sit **line height** (`100%` = one em / `upm`), **point size**, and **left/center/right alignment**.

![Resizing a paragraph column, opening a multi-size preview split, and holding Space for clean preview](images/editor-preview-splits.webp)

- **Point size and calibration**: Type a printer point size to zoom the canvas directly. Click the ruler icon next to it if you want to calibrate your monitor’s physical size (optional; defaults to 96 CSS px = 1 in).
- **Multi-size preview splits**: Click **`+`** next to the ruler to split the canvas vertically and open a smaller live preview underneath (up to three stacked sizes; click **`×`** to close one). Each lower panel shows a dashed frame of the panel above it, pans in sync with the main canvas, and lets you zoom or resize paragraph width while your pointer is over its text.
- **Clean preview (`Space`)**: Hold **`Space`** to hide nodes and chrome and see filled outlines immediately (choose Small, Medium, or Full in **Editing View → View → Preview Area**). Open preview panels expand cleanly alongside the main canvas, and you can drag to pan while holding `Space`.
- **Two-stage zoom-to-fit (`Cmd/Ctrl+0`)**:
  - In **outline mode**: press once to frame the active glyph, press again to zoom out to a 25% line overview.
  - In **text mode**: press once for the line overview, press again to fit the entire text run.

## OpenType features and language picker

The right sidebar lists your font’s variable axes and discretionary **OpenType Features**. Click any feature tag to toggle it on or off on the live canvas, or click **Reset** to return all feature toggles to their defaults.

When your font defines more than one writing script or any language-specific lookups (such as localized forms in `locl`), a **language picker** appears at the top of the OpenType Features section. It groups languages under their writing script alongside **Default (Auto)**:

- Choose **Default (Auto)** to let the shaper detect each run’s writing script automatically.
- Choose **Default (`dflt`)** under a writing script to force that writing script (for example, to test `DFLT` fallback or neutral characters).
- Choose a **language** (such as **Turkish (`TRK`)** or **Urdu (`URD`)**) to preview its localized shaping without breaking runs of another writing script in mixed text. Features that are not registered for the selected writing script and language are dimmed.

Non-default feature overrides (`?features=ss01,-liga`) and the selected language (`?lang=latn:ROM`) are stored in the URL so reloads and linked windows keep your exact proofing setup.

Next: [Outline drawing](02-outline-drawing.md), [Automatic composition](07-automatic-composition.md), [Axes and stations](03-axes-stations.md), or [Keyboard shortcuts](../reference/keyboard-shortcuts.md#editor).
