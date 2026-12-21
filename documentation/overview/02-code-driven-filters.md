# Code-driven user filters

As a font grows to hundreds or thousands of glyphs, scrolling through the entire grid slows you down. **Filters** let Overview show only the glyphs you care about right now — such as only Arabic letters, only figures, or only glyphs with QA warnings.

## Built-in filters

Start with the built-in filter groups in the Overview sidebar:

- **Categories**: Groups glyphs by Unicode category — Letters, Modifiers (spacing accents such as `ˆ`), Marks, Figures, Punctuation, Symbols, and Spaces & Controls. Only categories present in your font appear. Variants such as `a.sc` stay with their base glyph `a`. Unknown glyphs appear under **No Category**.
- **Writing Scripts**: Lists every writing script used in the font (such as Latin, Arabic, or Devanagari), including digits, marks, and punctuation used with that writing script. Shared characters such as space and `0–9` appear under **Common**. Glyphs without standard Unicode data are sorted by name suffix (for example, `lam_alef-ar` goes into Arabic).
- **Debugging**: Includes **Auto QA Issues**, which collects every glyph with a warning such as reversed contour direction.

## Combining filters

Click any filter to show only its glyphs. Hold `Shift` or `Cmd/Ctrl` and click additional filters to combine them (click again to remove):

![How combining Overview filters adds within a section and narrows across sections](images/filter-combining.png)

- **Within Categories** or **within Writing Scripts**, selections **add together**: clicking **Letters** + **Marks** shows both.
- **Across different sections**, selections **narrow down**: clicking **Arabic** + **Figures** shows only Arabic digits. Clicking **Letters** + **Auto QA Issues** shows only letters that have warnings.

The last filter you clicked controls tile colors and the group legend at the top.

## Custom Python filters

You can write your own filters as Python files in your Settings Folder under `Counterpunch/Filters`. A filter only inspects and classifies glyphs — it never modifies the font. If a custom filter shows an error, read the first line of the message, fix the syntax or property name, and reload it.

See [Writing glyph overview filters](../python/05-writing-glyph-overview-filters.md) to build your own, or [Python in Counterpunch](../python/01-python-in-counterpunch.md) for Python basics.
