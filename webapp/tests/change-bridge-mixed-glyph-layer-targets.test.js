/**
 * Regression test for mixed glyph-level + drawing-level transactions.
 *
 * Rust `apply_yjs_update` skips whole-glyph snapshot replacement for any
 * already-known glyph listed in `layerTargets`, patching only the listed
 * drawings. When the same transaction also mutates a glyph-level property or
 * the glyph root (`glyphName && !drawingId`), that glyph must be excluded from
 * `layerTargets` so Rust replaces its whole glyph snapshot instead of dropping
 * the glyph-level edit, while sibling glyphs with drawing-only edits keep the
 * fast sparse-layer patch path.
 */

const {
    collectWorkerDrawingTargetsFromChangeLogEntries
} = require('../js/change-bridge-init');

function makeEntry(path) {
    return { path };
}

describe('collectWorkerDrawingTargetsFromChangeLogEntries', () => {
    test('keeps drawing targets for pure drawing-only edits', () => {
        const targets = collectWorkerDrawingTargetsFromChangeLogEntries([
            makeEntry('glyphs.a:layers.M1:width'),
            makeEntry('glyphs.a.layers.M1.shapes.0.nodes')
        ]);

        expect(targets).toEqual([{ glyphName: 'a', layerId: 'M1' }]);
    });

    test('excludes a glyph when a transaction mixes glyph-level and drawing-level edits (colon path)', () => {
        const targets = collectWorkerDrawingTargetsFromChangeLogEntries([
            makeEntry('glyphs.a:layers.M1:width'),
            makeEntry('glyphs.a:exported')
        ]);

        expect(targets).toEqual([]);
    });

    test('excludes a glyph when a transaction mixes glyph-level and drawing-level edits (dot path)', () => {
        const targets = collectWorkerDrawingTargetsFromChangeLogEntries([
            makeEntry('glyphs.a.codepoints'),
            makeEntry('glyphs.a:layers.M1:width')
        ]);

        expect(targets).toEqual([]);
    });

    test('excludes a glyph when a transaction touches the glyph root or layerOrder alongside a drawing', () => {
        expect(
            collectWorkerDrawingTargetsFromChangeLogEntries([
                makeEntry('glyphs.a:layers.M1:width'),
                makeEntry('glyphs.a')
            ])
        ).toEqual([]);

        expect(
            collectWorkerDrawingTargetsFromChangeLogEntries([
                makeEntry('glyphs.a:layerOrder'),
                makeEntry('glyphs.a:layers.M1:width')
            ])
        ).toEqual([]);
    });

    test('preserves sibling drawing-only targets when another glyph has a mixed edit', () => {
        const targets = collectWorkerDrawingTargetsFromChangeLogEntries([
            makeEntry('glyphs.a:layers.M1:width'),
            makeEntry('glyphs.a:exported'),
            makeEntry('glyphs.b:layers.M1:width')
        ]);

        expect(targets).toEqual([{ glyphName: 'b', layerId: 'M1' }]);
    });

    test('handles dotted glyph names in mixed and sibling edits', () => {
        const targets = collectWorkerDrawingTargetsFromChangeLogEntries([
            makeEntry('glyphs.a.sc:layers.M1:width'),
            makeEntry('glyphs.a.sc:exported'),
            makeEntry('glyphs.b.sc:layers.M1:width')
        ]);

        expect(targets).toEqual([{ glyphName: 'b.sc', layerId: 'M1' }]);
    });
});
