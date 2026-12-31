/**
 * A character the font lacks is looked up in the stored catalog without
 * reading every entry again, and still follows every change of the catalog.
 */
const { Font } = require('../js/babelfont-model');
const { getRustDocHandle } = require('../js/rust-doc-store');
const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default ?? fontManagerModule.fontManager;

const entry = (name, codepoints, more = {}) => ({
    glyphId: `id-${name}`,
    name,
    codepoints,
    exported: true,
    ...more
});

describe('findCatalogGlyphByCodepoint', () => {
    let font;
    let spy;
    const originalBridge = window.patchSyncEngine;
    const originalHydrator = fontManager.localSparseHydrator;
    const find = (codepoint) =>
        fontManager.findCatalogGlyphByCodepoint(codepoint)?.name ?? null;

    beforeEach(() => {
        fontManager.localSparseHydrator = null;
        window.patchSyncEngine = {};
        font = Font.fromData({
            upm: 1000,
            axes: [],
            masters: [],
            glyphs: [],
            features: { classes: {}, prefixes: {}, features: [] },
            glyphCatalog: {
                'id-b': entry('b', [98]),
                'id-c': entry('c', [99, 67]),
                'id-gone': entry('gone', [100], { deleted: true })
            }
        });
        spy = jest.spyOn(fontManager, 'currentFont', 'get').mockReturnValue({
            fontModel: font,
            babelfontData: font.toJSON()
        });
    });
    afterEach(() => {
        spy.mockRestore();
        window.patchSyncEngine = originalBridge;
        fontManager.localSparseHydrator = originalHydrator;
    });

    test('follows added, changed and deleted entries', () => {
        const data = font.toJSON();
        expect(getRustDocHandle(data)).toBeGreaterThan(0);
        expect([98, 99, 67, 100, 101].map(find)).toEqual([
            'b',
            'c',
            'c',
            null,
            null
        ]);
        data.glyphCatalog['id-e'] = entry('e', [101]);
        expect(find(101)).toBe('e');
        data.glyphCatalog['id-b'].codepoints = [66];
        expect([98, 66].map(find)).toEqual([null, 'b']);
        data.glyphCatalog['id-c'].deleted = true;
        expect([99, 67].map(find)).toEqual([null, null]);
        delete data.glyphCatalog['id-e'];
        expect(find(101)).toBeNull();
    });

    test('asks each time whether the glyph’s document is loaded or deleted', () => {
        expect(find(98)).toBe('b');
        window.patchSyncEngine = {
            isTombstonedGlyphDocument: (id) => id === 'glyph:id-b'
        };
        expect(find(98)).toBeNull();
        window.patchSyncEngine = {};
        expect(find(98)).toBe('b');
    });

    test('reads the catalog once for any number of missing characters', () => {
        const read = jest.spyOn(Object, 'entries');
        const catalogReads = () =>
            read.mock.calls.filter(([value]) => value?.['id-b']).length;
        try {
            for (let codepoint = 200; codepoint < 300; codepoint++)
                find(codepoint);
            expect(catalogReads()).toBe(1);
        } finally {
            read.mockRestore();
        }
    });

    test('another font does not see the first one’s catalog', () => {
        expect(find(98)).toBe('b');
        const other = Font.fromData({
            upm: 1000,
            axes: [],
            masters: [],
            glyphs: [],
            features: { classes: {}, prefixes: {}, features: [] },
            glyphCatalog: { 'id-x': entry('x', [98]) }
        });
        spy.mockReturnValue({
            fontModel: other,
            babelfontData: other.toJSON()
        });
        expect(find(98)).toBe('x');
    });
});
