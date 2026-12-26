# Migrating from Glyphs.app

Counterpunch opens `.glyphs` and `.glyphspackage` files directly (both Glyphs 3 and Glyphs 4) and saves back in the same format. Because Glyphs handles a few things implicitly — especially component alignment — Counterpunch includes a helper to make the transition smooth.

## Font → Convert to Counterpunch

After opening a Glyphs file, run **Font → Convert to Counterpunch**. It shows a preview of every change before applying and offers four optional steps:

1. **Rename glyphs**: Updates legacy glyph names to Counterpunch’s standard names (such as `fathatan-ar` → `fathaTanween-ar`) and updates variants and ligatures to match.
2. **Automatic components**: Turns **Auto Align** on for composites where Counterpunch’s composition engine reproduces the exact same component positions **and** advance width on every drawing. Any glyph that would shift — such as a tabular figure widened by hand or a custom manual placement — is left untouched as manual.
3. **Automatic kerning groups**: Assigns kerning groups from writing-script skills and automatic composites, and turns on Counterpunch-managed kerning groups. Choose **Fill missing groups only** to keep every existing kerning group untouched, or **Replace existing groups** to adopt Counterpunch’s groups while migrating matching kerning pairs.
4. **Automatic OpenType features**: Replaces Glyphs-marked automatic feature blocks with Counterpunch’s generated features and turns on **Counterpunch manages automatic features**.

## Terminology differences

Your `.glyphs` files keep their original format and names; only the labels inside Counterpunch differ:

| Glyphs.app | Counterpunch |
| --- | --- |
| Master | **Station** |
| Master layer | **Drawing** |
| Brace layer | **Free drawing** |
| Bracket layer | **Variation** |
| Instance | **Instance** |

Related: [Automatic composition](../editor/07-automatic-composition.md), [Designspace, stations and drawings](../type-design/01-designspace.md), and [Open, save, and file formats](../files/03-open-save-formats.md).
