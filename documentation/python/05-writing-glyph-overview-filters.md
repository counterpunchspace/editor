# Writing glyph overview filters

Custom Overview filters live as `.py` files in `Counterpunch/Filters` inside your Settings Folder. A filter inspects one glyph at a time and tells Overview whether to show it — and optionally which color-coded group it belongs to.

## Minimal filter

Every filter needs two things: `EVENT_TYPES` (which edits should refresh it) and `classify_glyph(glyph)`:

```python
EVENT_TYPES = ["glyph.unicode.changed"]

def classify_glyph(glyph):
    return not glyph.codepoints
```

## Return values and color groups

- Return **`False`** to hide the glyph.
- Return **`True`** to show the glyph with no group color.
- Return **`{"groups": [{"name": "Label", "color": "#e06c75"}]}`** to place the glyph into one or more color-coded groups. Equal group names merge across glyphs.

Groups appear alphabetically in the legend (with natural number sorting, so “2 points” comes before “10 points”). To control the exact order (for example, by severity), add `GROUP_ORDER`:

```python
EVENT_TYPES = ["glyph.paths.changed"]
GROUP_ORDER = ["Error", "Warning", "Note"]
```

## Choosing `EVENT_TYPES`

List only the glyph changes that could change your filter’s result. Counterpunch automatically handles glyph creation, deletion, renaming, and station changes, so if your filter only checks `glyph.name`, use `EVENT_TYPES = []`.

| Event | Fires when… |
| --- | --- |
| `glyph.unicode.changed` | Unicode assignment changes |
| `glyph.category.changed` | Category changes |
| `glyph.export.changed` | Export flag changes |
| `glyph.production-name.changed` | Production name changes |
| `glyph.paths.changed` | Outlines change on any drawing |
| `glyph.components.changed` | Components are added, removed, or replaced |
| `glyph.component.reference.changed` | A component points to a different glyph |
| `glyph.component.transform.changed` | A component’s transform changes |
| `glyph.anchors.changed` | Anchors change on any drawing |
| `glyph.guides.changed` | Guidelines change on any drawing |
| `glyph.drawings.changed` | A drawing is added, removed, or changed structurally |
| `glyph.drawing.location.changed` | A free drawing’s axis location changes |
| `glyph.metrics.changed` | Width or sidebearings change |
| `glyph.metrics-key.changed` | A sidebearing formula changes |
| `glyph.compatibility.changed` | `glyph.isCompatible` changes |

## Rules to keep filters fast

- **Read-only**: Never modify the font inside a filter.
- **Keep `classify_glyph()` lightweight**: Avoid whole-font loops, file I/O, or async code — Counterpunch runs it across every glyph on load and per-glyph after edits.

You can also ask the AI assistant (with **Assistant editing** on) to draft and validate a filter right in the Script Editor.

See also: [Code-driven user filters](../overview/02-code-driven-filters.md).
