# Automatic composition

Many glyphs — such as accented letters (`ä` = `a` + `¨`) or ligatures (`æ`) — are built from **components** referencing other glyphs. With **Automatic composition**, Counterpunch positions those components automatically using anchors and base widths instead of fixed manual coordinates. Whenever you move an anchor on `a` or adjust its spacing, `ä` updates everywhere on its own.

![Automatic composition snapping an accent onto a base letter via top/_top anchors and updating live when the anchor moves](images/auto-composition.webp)

## Automatic vs. manual components

- **Automatic components** fill with **muted blue**. Their X/Y position and width are computed automatically (rotation, scale, and skew remain editable).
- **Manual components** fill with **muted orange** and can be dragged freely anywhere.

Automatic composition only runs on a **component-only** drawing where **every** component has **Auto Align** turned on (in the component property panel). If a drawing also contains drawn paths, or if any component is manual, all components stay manual.

Toggling **Auto Align** applies to all linked drawings of that glyph. Adding a component that makes a drawing eligible turns automatic alignment on right away.

## How components align automatically

Counterpunch’s composition engine supports these alignment patterns:

- **Mark to base** *(most common)*: Put the base glyph first (with an anchor like `top` or `bottom`) and the mark second (with a matching underscore anchor like `_top` or `_bottom`). Counterpunch snaps the two anchors together.
- **Mark stacking**: To stack multiple marks (such as Vietnamese double accents), give the first mark both an incoming anchor (`_top`) and an outgoing anchor (`top`) so the next mark attaches cleanly above it.
- **Anchor families**: Anchors sharing a prefix — such as `top`, `top_alt`, and `top_viet` — form one family. Counterpunch defaults to the plain name (`top`), and you can pick an alternate target from the **Anchor** menu in the property panel.
- **Nested component anchors**: If a base glyph is itself a composite (for example `oslash` built from `o`), Counterpunch walks its components to inherit anchors like `top` automatically so `oslashacute` attaches cleanly. Stored anchors always take priority, and recursion stops at incoming mark anchors (`_top`, `_bottom`).
- **Chained bases (ligatures)**: Consecutive base components with `#exit` and `#entry` anchors join end-to-end (such as `AE`), deriving total width from the first base’s left side to the last base’s right side.
- **Unattached bases (side-by-side ligatures)**: Multiple non-mark bases without `#exit`/`#entry` anchors line up side by side automatically, including any LTR kerning between them (editing that kerning pair updates the ligature immediately).
- **Single non-mark component**: A glyph built from a single non-mark component inherits its base glyph’s width while keeping any stored offset.

## Spacing on automatic composites

Attached marks never widen a composite — width and sidebearings always come from the base glyph(s). If you want to nudge the left or right spacing of an automatic composite, use a signed offset formula such as `=+10` or `=-15` (see [Sidebearing arithmetics](04-sidebearing-arithmetics.md)).

## Converting fonts from Glyphs.app

Glyphs often aligns composites implicitly without saving an explicit automatic flag. After opening a `.glyphs` file, run **Font → Convert to Counterpunch** — it safely enables **Auto Align** only on glyphs where Counterpunch’s placement and width already match every drawing. See [Migrating from Glyphs.app](../migrate/01-glyphs.md).
