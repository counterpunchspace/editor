# Pen paths

A **pen path** lets you draw a letter as a single centerline skeleton and shape its stroke width, calligraphic angle, and curve fullness live — without manually drawing and synchronizing two parallel outlines. The skeleton stays a regular editable path, while Counterpunch builds the filled outline on the fly for the canvas, bounding boxes, sidebearings, preview, and exported fonts.

![Anatomy of a pen path showing skeleton nodes, outer diamond pen handles, tension rails, and optional bare interior nodes](images/pen-anatomy.svg)

## Enable or revert

1. Open a glyph in outline editing and select any open or closed path.
2. In the property panel, check **Pen**.
   - Counterpunch infers a starting stroke thickness from the drawing’s `wght` value (when available) and places a **pen point** on every skeleton node.
   - **Pen** and **Stroke** are mutually exclusive on a path.
3. Uncheck **Pen** at any time to return to the plain skeleton path.

## How the outline follows your skeleton

You never edit the expanded outline directly; you shape the skeleton and its pen points, and Counterpunch keeps the outline faithful to both:

- **Your skeleton edits work as usual.** Move nodes, drag Bézier handles, insert nodes (`I`), convert lines to curves (`C`), or slide smooth nodes — the outline updates live while you drag.
- **Outline curves mirror your skeleton curves.** For each segment between two skeleton nodes, Counterpunch stretches that skeleton curve cleanly into the box formed by its left and right pen handles. Horizontal skeleton handles stay horizontal, vertical handles stay vertical, and every curve keeps the proportions you drew.
- **Smooth joins stay smooth.** Where two skeleton curves meet smoothly, Counterpunch balances the outline’s join so its curvature transition mirrors the skeleton’s, and rounds the final outline coordinates carefully to avoid integer-grid kinks.

## Editing pen points

Hold **`Shift+Cmd`** on macOS (**`Shift+Ctrl`** on Windows/Linux) to work with pen points without interfering with normal skeleton editing. A compact live HUD pill follows the pointer while you drag and disappears as soon as you release.

![Four pen path editing gestures: outer diamond drag with angle fence, center balance drag with 50/50 detent, tension rail drag, and canvas-wide X/Y weight adjustment](images/pen-gestures.svg)

| Gesture | What it does |
| --- | --- |
| **`Shift+Cmd/Ctrl` + click** pen point or handle | Select the pen point independently of the skeleton node beneath it. |
| **`Shift+Cmd/Ctrl` + drag** outer diamond | Scale width and rotate the tilt angle around the pinned opposite handle. The skeleton node moves with it using proportional curve nudge so adjacent curves keep their fullness. |
| **`Shift+Cmd/Ctrl+Alt` + drag** outer diamond | Lock the current tilt angle and scale along the bar only (also overrides the soft inner-fold fence). |
| **`Shift+Cmd/Ctrl` + drag** center dot | Shift the skeleton node along the bar while both outer edges stay fixed. Snaps softly with a green ring at the 50/50 midpoint. |
| **`Shift+Cmd/Ctrl` + drag** purple tension knob | Sculpt how full (`> 1.00`) or lean (`< 1.00`) the stroke is entering or leaving that node (`0.20`–`2.50`). Hold **`Alt`** to adjust `In` and `Out` together; double-click a knob to reset it to `1.00`. |
| **`Shift+Cmd/Ctrl` + drag** empty canvas | Adjust X and Y stroke weight across every pen point in the glyph (or only the selected pen points). Drag right/up to thicken and left/down to thin; open terminal angles stay locked. |
| **`Delete` / `Backspace`** (with pen point selected) | Remove only the selected pen point, leaving its skeleton node intact. |
| **`Shift+Cmd/Ctrl` + click** bare skeleton node | Restore an explicit pen point on a skeleton node that doesn’t have one. |

When a pen point is selected, you can also type exact **`In`** and **`Out`** tension values in the property panel.

## Fences and detents

Gentle guardrails keep strokes clean while you drag without getting in the way:

- **±60° tilt limit:** Pen points stop at ±60° from perpendicular (shown with an amber fan cue) so handles cannot cross neighboring nodes and create bow-tie kinks.
- **Soft inner-fold fence:** On tight curves, the inner half-width pauses before folding past the skeleton’s local curvature radius (shown with an amber ring). Hold **`Alt`** to push past it when you want a deliberate sharp corner.
- **Magnetic detents:** Tension knobs snap cleanly at **`1.00`** along a visible rail, and center-balance drags snap cleanly at **`50/50`** (green ring).

## Optional on interior nodes

Pen points live only on skeleton nodes — never mid-segment. If you want less visual clutter on a multi-node curve, select an interior pen point and press `Delete`: the skeleton node stays in place and smoothly inherits its width and angle from its neighbors. Hold `Shift+Cmd/Ctrl` and hover that bare node at any time to preview and click-restore an explicit pen point.

If you need a localized swell or pinch partway along a curve, insert a skeleton node there (`I` or `Cmd/Ctrl+Click`) so the curve gets full outline accuracy and smooth curvature control.

## Variable fonts

Pen paths are built to interpolate reliably across stations. Because the compiled outline’s node count depends **only on the skeleton** — never on how many pen points are present — your compiled variable font stays compatible as long as the skeletons are compatible across stations. You can even omit an interior pen point on one station and keep it on another without breaking interpolation.

See also: [Outline drawing](02-outline-drawing.md) and [Designspace, stations and drawings](../type-design/01-designspace.md).
