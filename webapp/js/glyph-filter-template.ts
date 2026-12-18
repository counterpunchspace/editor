/** Build the shared starter source for a simple glyph filter. */
export function createGlyphFilterTemplate(name: string = 'New Filter'): string {
    // The module docstring is the filter's description; it starts empty.
    return `"""
"""

# "${name}" Filter
#
# A filter handles one glyph at a time.
#
# classify_glyph(glyph) is the mandatory method called once
# per glyph. It should return one of the following:
# Return False to not show a glyph at all.
# Return True to show a glyph without a group.
# Return a groups mapping to show and categorize a glyph.

# Example:
# Re-run this filter only when Unicode assignments change.
# See the full list at
# https://github.com/counterpunchspace/editor/blob/main/developer-docs/GLYPH_FILTER_EVENTS.md
EVENT_TYPES = ["glyph.unicode.changed"]

def classify_glyph(glyph):
    """Return False, True, or a mapping with complete group definitions."""
    # Example: show glyphs without Unicode assignments.
    if not glyph.codepoints:
        return True

    # Example: show an encoded glyph in a colored group instead.
    # return {
    #     "groups": [
    #         {"name": "Encoded", "color": "blue"}
    #     ]
    # }

    return False
`;
}
