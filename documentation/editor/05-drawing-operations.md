# Drawing operations

The **Drawings** panel in the Editor sidebar lists all stored outlines for the current glyph. From here you can switch between stations, add a **free drawing** to fix an in-between weight, reinterpolate a drawing, or create a **variation** that swaps the glyph’s design inside part of an axis.

## Quick glossary

- **Drawing**: A glyph’s outline at a station (such as Light or Bold).
- **Free drawing**: An extra outline for this one glyph at an in-between location (not a font-wide station). Useful when one letter pinches or fills in halfway between Light and Bold.
- **Interpolated view**: A temporary preview shown with gray nodes when the sliders sit between stored drawings.
- **Reinterpolate**: Rebuilds a drawing from its surrounding stations after those stations have changed.
- **Variation**: An alternate set of drawings that replaces the **base glyph** inside a specific axis range (for example, switching a dollar sign’s full bar to a split bar in heavy weights).

## Adding, deleting, and reinterpolating drawings

1. **Add a free drawing**: Drag the axis sliders to an in-between location (off any existing drawing). The **`+`** button in the Drawings panel lights up — click it to save the current interpolated shape as a new editable **free drawing**.
2. **Delete a free drawing**: Right-click a free drawing and choose **Delete**. (Station drawings cannot be deleted individually; manage stations in **Font Info → Stations**.)
3. **Reinterpolate**: Right-click any drawing and choose **Reinterpolate** to regenerate its outlines from the surrounding stations.

## Creating and editing variations

A **variation** compiles as an OpenType feature variation (called *bracket layers* in Glyphs).

1. Click **Add** in the Variations area to open **Add Variation**.
2. Enter optional **Min** and **Max** bounds per axis (in **designspace** coordinates; leave a bound blank for no limit).
3. Counterpunch copies one drawing per station from the base glyph so you have a compatible starting point.

Once a variation exists, the list shows **Base glyph** alongside each variation (labeled by its range, such as `400 < wght < 700`).

- Click a row in the Variations list to edit that variation’s drawings (axis sliders alone do not switch which variation you are editing).
- Any free drawing you add while a variation is selected belongs only to that variation.
- Right-click a variation to **Edit** its axis range or **Remove** the entire variation (including all of its drawings).

Related: [Axes and stations](03-axes-stations.md), [Designspace, stations and drawings](../type-design/01-designspace.md), and [Glyph Python API](../python/06-python-api.md#glyph).
