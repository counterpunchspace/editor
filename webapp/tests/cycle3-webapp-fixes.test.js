const fontManager = require('../js/font-manager.ts').default;
const {
    createRustDocRootView,
    getRustDocBackend,
    getRustDocHandle,
    openRustDoc,
    closeRustDoc
} = require('../js/rust-doc-store.ts');

function makeFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: {}
            }
        ],
        instances: [],
        glyphOrder: ['A', 'B', 'C', 'D'],
        glyphCatalog: {
            'g-a': {
                glyphId: 'g-a',
                name: 'A',
                codepoints: [65],
                generation: 1
            },
            'g-b': {
                glyphId: 'g-b',
                name: 'B',
                codepoints: [66],
                generation: 1
            },
            'g-c': {
                glyphId: 'g-c',
                name: 'C',
                codepoints: [67],
                generation: 1
            },
            'g-d': {
                glyphId: 'g-d',
                name: 'D',
                codepoints: [68],
                generation: 1
            }
        },
        glyphs: [
            {
                id: 'g-a',
                name: 'A',
                codepoints: [65],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-A',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'B',
                codepoints: [66],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-B',
                        width: 620,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                id: 'g-c',
                name: 'C',
                codepoints: [67],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-C',
                        width: 640,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Cycle 3 Webapp Fixes', () => {
    describe('PM-17: dirtyCodepointGlyphs keyed by glyph name', () => {
        test('preserves dirty codepoint bypass across glyphs.splice delete (index shift)', () => {
            const handle = openRustDoc(makeFontData());
            const backend = getRustDocBackend();
            try {
                const doc = createRustDocRootView(handle);
                // Warm catalog shortcut
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([65]);
                expect(Array.from(doc.glyphs[1].codepoints)).toEqual([66]);
                expect(Array.from(doc.glyphs[2].codepoints)).toEqual([67]);

                // Edit glyph 'B' (index 1) codepoints
                doc.glyphs[1].codepoints = [999];
                expect(Array.from(doc.glyphs[1].codepoints)).toEqual([999]);

                // Delete glyph 'A' (index 0) via splice — 'B' shifts from index 1 -> 0
                doc.glyphs.splice(0, 1);
                expect(doc.glyphs[0].name).toBe('B');
                expect(doc.glyphs[1].name).toBe('C');

                // Force a read-window reset so catalogCodepointsByName would be consulted
                backend.doc_set_f64(handle, '["upm"]', 1024);

                // 'B' at new index 0 must still bypass stale glyphCatalog ([66]) and read [999]
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([999]);
                // Unmodified 'C' at index 1 still reads [67]
                expect(Array.from(doc.glyphs[1].codepoints)).toEqual([67]);
            } finally {
                closeRustDoc(handle);
            }
        });

        test('marks renamed glyph dirty so stale glyphCatalog codepoints for target name are bypassed', () => {
            const handle = openRustDoc(makeFontData());
            const backend = getRustDocBackend();
            try {
                const doc = createRustDocRootView(handle);
                // Warm catalog shortcut
                expect(Array.from(doc.glyphs[2].codepoints)).toEqual([67]);

                // Rename glyph 'C' (codepoints [67]) to 'D' (stale glyphCatalog has D -> [68])
                doc.glyphs[2].name = 'D';
                expect(Array.from(doc.glyphs[2].codepoints)).toEqual([67]);

                // Force a read-window reset
                backend.doc_set_f64(handle, '["upm"]', 2048);

                // Must read Rust value [67], NOT stale glyphCatalog value [68] for 'D'
                expect(Array.from(doc.glyphs[2].codepoints)).toEqual([67]);
            } finally {
                closeRustDoc(handle);
            }
        });

        test('marks glyphs inserted by push and splice dirty against stale glyphCatalog', () => {
            const handle = openRustDoc(makeFontData());
            const backend = getRustDocBackend();
            try {
                const doc = createRustDocRootView(handle);
                // Warm catalog shortcut
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([65]);

                // Push glyph 'D' with codepoints [1234] while glyphCatalog has D -> [68]
                doc.glyphs.push({
                    id: 'g-d',
                    name: 'D',
                    codepoints: [1234],
                    category: 'Base',
                    exported: true,
                    layers: []
                });

                // Force read-window reset
                backend.doc_set_f64(handle, '["upm"]', 1100);
                expect(Array.from(doc.glyphs[3].codepoints)).toEqual([1234]);

                // Splice-replace index 0 with a new 'A' having codepoints [4321] while glyphCatalog has A -> [65]
                doc.glyphs.splice(0, 1, {
                    id: 'g-a-new',
                    name: 'A',
                    codepoints: [4321],
                    category: 'Base',
                    exported: true,
                    layers: []
                });

                backend.doc_set_f64(handle, '["upm"]', 1200);
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([4321]);
                // Previously pushed 'D' must STILL remain dirty after splice
                expect(Array.from(doc.glyphs[3].codepoints)).toEqual([1234]);
            } finally {
                closeRustDoc(handle);
            }
        });

        test('marks overwritten glyph dirty and clears dirty set when glyphCatalog is updated', () => {
            const handle = openRustDoc(makeFontData());
            const backend = getRustDocBackend();
            try {
                const doc = createRustDocRootView(handle);
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([65]);

                // Direct index overwrite
                doc.glyphs[0] = {
                    id: 'g-a-over',
                    name: 'A',
                    codepoints: [555],
                    category: 'Base',
                    exported: true,
                    layers: []
                };
                backend.doc_set_f64(handle, '["upm"]', 1300);
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([555]);

                // Updating glyphCatalog clears dirtyCodepointGlyphs so fresh catalog is used
                doc.glyphCatalog = {
                    'g-a-over': {
                        glyphId: 'g-a-over',
                        name: 'A',
                        codepoints: [555],
                        generation: 2
                    }
                };
                const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');
                try {
                    expect(Array.from(doc.glyphs[0].codepoints)).toEqual([555]);
                    const codepointPathCalls = getPathSpy.mock.calls.filter(
                        ([, p]) => p === '["glyphs",0,"codepoints"]'
                    );
                    expect(codepointPathCalls).toHaveLength(0);
                } finally {
                    getPathSpy.mockRestore();
                }
            } finally {
                closeRustDoc(handle);
            }
        });
    });

    describe('PM-18: O(1) FontManager.getGlyph on RustDoc without full-array scan', () => {
        test('resolves glyphs via doc_glyph_index_by_name without scanning or building _glyphByNameCache', () => {
            const handle = openRustDoc(makeFontData());
            const backend = getRustDocBackend();
            const prevCache = fontManager._glyphByNameCache;
            const doc = createRustDocRootView(handle);
            const currentFontSpy = jest
                .spyOn(fontManager, 'currentFont', 'get')
                .mockReturnValue({ babelfontData: doc });
            const indexSpy = jest.spyOn(backend, 'doc_glyph_index_by_name');
            const namesJsonSpy = jest.spyOn(backend, 'doc_glyph_names_json');
            try {
                expect(getRustDocHandle(doc.glyphs)).toBe(handle);
                fontManager._glyphByNameCache = null;

                const glyphB = fontManager.getGlyph('B');
                expect(glyphB).not.toBeNull();
                expect(indexSpy).toHaveBeenCalledWith(handle, 'B');
                expect(namesJsonSpy).not.toHaveBeenCalled();
                expect(fontManager._glyphByNameCache).toBeNull();
                expect(glyphB.name).toBe('B');

                // O(1) miss
                expect(fontManager.getGlyph('DoesNotExist')).toBeNull();
                expect(indexSpy).toHaveBeenCalledWith(handle, 'DoesNotExist');
                expect(fontManager._glyphByNameCache).toBeNull();

                // Guard empty / non-string inputs without calling Rust
                indexSpy.mockClear();
                expect(fontManager.getGlyph('')).toBeNull();
                expect(fontManager.getGlyph(null)).toBeNull();
                expect(fontManager.getGlyph(undefined)).toBeNull();
                expect(indexSpy).not.toHaveBeenCalled();
            } finally {
                indexSpy.mockRestore();
                namesJsonSpy.mockRestore();
                currentFontSpy.mockRestore();
                fontManager._glyphByNameCache = prevCache;
                closeRustDoc(handle);
            }
        });

        test('preserves plain JS array fallback in FontManager.getGlyph', () => {
            const prevCache = fontManager._glyphByNameCache;
            const plainData = makeFontData();
            const currentFontSpy = jest
                .spyOn(fontManager, 'currentFont', 'get')
                .mockReturnValue({ babelfontData: plainData });
            try {
                fontManager._glyphByNameCache = null;

                expect(fontManager.getGlyph('C')?.id).toBe('g-c');
                expect(fontManager.getGlyph('Missing')).toBeNull();
                // In-place rename still resolves cleanly
                plainData.glyphs[2].name = 'C_renamed';
                expect(fontManager.getGlyph('C_renamed')?.id).toBe('g-c');
                expect(fontManager.getGlyph('C')).toBeNull();
            } finally {
                currentFontSpy.mockRestore();
                fontManager._glyphByNameCache = prevCache;
            }
        });
    });
});
