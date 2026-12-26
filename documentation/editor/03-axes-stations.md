# Axes and stations

A variable font isn’t a single fixed drawing — it’s a continuous range of styles (such as Light to Bold) computed smoothly between a few hand-drawn extremes.

## Key concepts

- **Axis**: One design dimension that can vary, such as Weight (`wght`) or Width (`wdth`).
- **Station**: A named location on your axes where you draw outlines (Glyphs and UFO call this a *master*). Stations also store font-wide metrics, alignment zones, and kerning.
- **Default station**: The primary station the compiled font is built from.
- **Interpolation**: The intermediate shapes Counterpunch computes automatically between your stations.

## Working with axes in the Editor

Set up your axes and stations in **Font Info** (`Cmd/Ctrl+Shift+I`) on the **Axes** and **Stations** tabs. When adding a new station, adjust its designspace coordinates and click **Inspect…** to preview the new station, any axis range extensions, and every glyph’s interpolated or promoted drawings before creating it. Then use the axis sliders in the Editor sidebar to move through the designspace.

![Moving the weight slider from the Light station through the gray interpolated view to the Bold station](images/axes-interpolation.webp)

- **Colored nodes = editable drawing**: You are sitting on a stored drawing (at a station or free drawing) and can edit its outlines directly.
- **Gray nodes = interpolated view**: You are between drawings. You can inspect how the shapes blend, but you cannot drag gray points.
- **Snapping to stations**: Small filled dots along the slider track mark where drawings sit. As you drag within 2 px of a dot, the slider snaps onto it and the colored, editable outlines appear immediately.

## Keeping interpolations smooth

For two drawings to interpolate cleanly, they need **compatible outlines** — the same contours, with the same number of points in the same order. If a shape jumps or kinks as you drag a slider, check that both stations have matching point structures.

## Viewing interpolation deltas

Turn on **View → Show Interpolation Deltas** in the Editor (off by default) to see how each axis and region moves a glyph away from its default drawing. Counterpunch draws faint tip-to-tail arrows starting from the default drawing’s positions for all on-curve and off-curve nodes, anchors, component reference points, and the advance width. Each variation-model delta is drawn as its own segment rather than collapsed into a single sum, so you can trace how individual axes and corner regions combine as you move sliders or edit drawings.

Next: [Drawing operations](05-drawing-operations.md) for free drawings and variations, [Designspace, stations and drawings](../type-design/01-designspace.md) for the full visual model, or the [Glossary](../reference/glossary.md).
