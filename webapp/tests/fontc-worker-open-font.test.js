jest.mock('../wasm-dist/babelfont_fontc_web.js', () => {
    const base = require('./__mocks__/babelfontWasmMock');
    base.reset_ydoc_set = base.reset_ydoc_set || jest.fn();
    base.open_font_file_sparse =
        base.open_font_file_sparse ||
        jest.fn(() =>
            JSON.stringify({
                coreFontJson: '{}',
                glyphOrder: [],
                glyphCatalog: []
            })
        );
    return base;
});

const { prepareOpenFontWasmInput } = require('../js/fontc-worker');
const wasmMock = require('../wasm-dist/babelfont_fontc_web');
const { store_font, open_font_file } = wasmMock;
const fs = require('fs');
const path = require('path');

describe('fontc-worker openFont conversion', () => {
    test('passes .glyphs bytes through without a Latin-1 Array.from join', () => {
        const bytes = new Uint8Array([
            0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x00
        ]);
        const payload = prepareOpenFontWasmInput(bytes);

        expect(payload).toBe(bytes);
        expect(payload).toBeInstanceOf(Uint8Array);
    });

    test('openFont conversion helper does not store_font', () => {
        store_font.mockClear();
        prepareOpenFontWasmInput(
            new Uint8Array([123, 34, 97, 34, 58, 49, 125])
        );
        expect(store_font).not.toHaveBeenCalled();
    });

    test('.glyphs bytes and utf-8 string round-trip to the same babelfont JSON', () => {
        const glyphsPath = path.join(__dirname, '../examples/Fustat.glyphs');
        const fileBytes = fs.readFileSync(glyphsPath);
        const fromBytes = JSON.parse(
            open_font_file('Fustat.glyphs', new Uint8Array(fileBytes))
        );
        const fromString = JSON.parse(
            open_font_file('Fustat.glyphs', fileBytes.toString('utf8'))
        );

        expect(fromBytes.glyphs.map((glyph) => glyph.name)).toEqual(
            fromString.glyphs.map((glyph) => glyph.name)
        );
        expect(fromBytes.glyphs.length).toBeGreaterThan(0);
    });

    test('openFont with preserveWorkerCache keeps Y.Doc and primed closure warm; normal openFont and openFontSparse still reset', async () => {
        const posted = [];
        const originalPostMessage = global.self.postMessage;
        global.self.postMessage = (message) => posted.push(message);

        const glyphsPath = path.join(__dirname, '../examples/Fustat.glyphs');
        const fileBytes = new Uint8Array(fs.readFileSync(glyphsPath));

        wasmMock.prime_layout_closure_cache.mockClear();
        wasmMock.prime_layout_closure_cache.mockReturnValue(2);
        wasmMock.compile_cached_font_from_last_layout_closure.mockClear();
        wasmMock.compile_cached_font_from_last_layout_closure.mockReturnValue(
            new Uint8Array([0, 1, 0, 0])
        );
        wasmMock.reset_ydoc_set.mockClear();

        try {
            await global.self.onmessage({ data: { type: 'init', id: 100 } });

            // Prime layout closure for subset ['A'].
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 101,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['A'],
                    subsetKey: 'A',
                    layoutClosureKey: 'A\u001e',
                    fontRevisionKey: '1'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );

            // 1. In-place external reload conversion (preserveWorkerCache: true)
            // must not wipe Y.Doc or bump closure sentinels.
            wasmMock.reset_ydoc_set.mockClear();
            wasmMock.prime_layout_closure_cache.mockClear();
            await global.self.onmessage({
                data: {
                    type: 'openFont',
                    id: 102,
                    filename: 'Fustat.glyphs',
                    contents: fileBytes,
                    preserveWorkerCache: true
                }
            });
            expect(wasmMock.reset_ydoc_set).not.toHaveBeenCalled();
            expect(
                posted.find((msg) => msg.id === 102 && msg.type === 'openFont')
            ).toEqual(
                expect.objectContaining({
                    id: 102,
                    type: 'openFont',
                    babelfontJson: expect.any(String)
                })
            );

            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 103,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['A'],
                    subsetKey: 'A',
                    layoutClosureKey: 'A\u001e',
                    fontRevisionKey: '2'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).not.toHaveBeenCalled();

            // 2. Normal openFont resets Y.Doc and bumps closure sentinels.
            wasmMock.reset_ydoc_set.mockClear();
            await global.self.onmessage({
                data: {
                    type: 'openFont',
                    id: 104,
                    filename: 'Fustat.glyphs',
                    contents: fileBytes
                }
            });
            expect(wasmMock.reset_ydoc_set).toHaveBeenCalledTimes(1);

            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 105,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['A'],
                    subsetKey: 'A',
                    layoutClosureKey: 'A\u001e',
                    fontRevisionKey: '3'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );

            // 3. openFontSparse bumps closure sentinels even if preserveWorkerCache is set,
            // without calling reset_ydoc_set() from JS (Rust open_font_file_sparse already
            // atomically resets Y.Doc before installing FONT_CACHE on success).
            wasmMock.reset_ydoc_set.mockClear();
            wasmMock.prime_layout_closure_cache.mockClear();
            await global.self.onmessage({
                data: {
                    type: 'openFontSparse',
                    id: 106,
                    filename: 'Fustat.glyphs',
                    contents: fileBytes,
                    preserveWorkerCache: true
                }
            });
            expect(wasmMock.reset_ydoc_set).not.toHaveBeenCalled();

            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 107,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['A'],
                    subsetKey: 'A',
                    layoutClosureKey: 'A\u001e',
                    fontRevisionKey: '4'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );
        } finally {
            global.self.postMessage = originalPostMessage;
        }
    });

    test('CW-255: failing openFont and openFontSparse do not call reset_ydoc_set or bump closure sentinels', async () => {
        const posted = [];
        const originalPostMessage = global.self.postMessage;
        global.self.postMessage = (message) => posted.push(message);

        wasmMock.prime_layout_closure_cache.mockClear();
        wasmMock.prime_layout_closure_cache.mockReturnValue(2);
        wasmMock.compile_cached_font_from_last_layout_closure.mockClear();
        wasmMock.compile_cached_font_from_last_layout_closure.mockReturnValue(
            new Uint8Array([0, 1, 0, 0])
        );
        wasmMock.reset_ydoc_set.mockClear();

        const originalOpenFontFile = wasmMock.open_font_file;
        const originalOpenFontFileSparse = wasmMock.open_font_file_sparse;

        try {
            await global.self.onmessage({ data: { type: 'init', id: 200 } });

            // Prime layout closure for subset ['B'] (distinct from previous test's ['A']).
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 201,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['B'],
                    subsetKey: 'B',
                    layoutClosureKey: 'B\u001e',
                    fontRevisionKey: '10'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).toHaveBeenCalledTimes(
                1
            );

            // 1. Failing openFont must not call reset_ydoc_set() or bump closure sentinels.
            wasmMock.open_font_file.mockImplementationOnce(() => {
                throw new Error('Failed to parse malformed font');
            });
            wasmMock.reset_ydoc_set.mockClear();
            wasmMock.prime_layout_closure_cache.mockClear();

            await global.self.onmessage({
                data: {
                    type: 'openFont',
                    id: 202,
                    filename: 'broken.babelfont',
                    contents: '{ bad json'
                }
            });
            expect(wasmMock.reset_ydoc_set).not.toHaveBeenCalled();
            expect(
                posted.find((msg) => msg.id === 202 && msg.type === 'openFont')
            ).toEqual(
                expect.objectContaining({
                    id: 202,
                    type: 'openFont',
                    error: expect.stringContaining(
                        'Failed to parse malformed font'
                    )
                })
            );

            // Closure sentinel must still be warm (no re-priming needed).
            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 203,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['B'],
                    subsetKey: 'B',
                    layoutClosureKey: 'B\u001e',
                    fontRevisionKey: '11'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).not.toHaveBeenCalled();

            // 2. Failing openFontSparse must not call reset_ydoc_set() or bump closure sentinels.
            wasmMock.open_font_file_sparse.mockImplementationOnce(() => {
                throw new Error('Failed to parse malformed sparse font');
            });
            wasmMock.reset_ydoc_set.mockClear();
            wasmMock.prime_layout_closure_cache.mockClear();

            await global.self.onmessage({
                data: {
                    type: 'openFontSparse',
                    id: 204,
                    filename: 'broken.glyphs',
                    contents: 'corrupt'
                }
            });
            expect(wasmMock.reset_ydoc_set).not.toHaveBeenCalled();
            expect(
                posted.find(
                    (msg) => msg.id === 204 && msg.type === 'openFontSparse'
                )
            ).toEqual(
                expect.objectContaining({
                    id: 204,
                    type: 'openFontSparse',
                    error: expect.stringContaining(
                        'Failed to parse malformed sparse font'
                    )
                })
            );

            await global.self.onmessage({
                data: {
                    type: 'compileEditingCached',
                    id: 205,
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetGlyphs: ['B'],
                    subsetKey: 'B',
                    layoutClosureKey: 'B\u001e',
                    fontRevisionKey: '12'
                }
            });
            expect(wasmMock.prime_layout_closure_cache).not.toHaveBeenCalled();
        } finally {
            wasmMock.open_font_file = originalOpenFontFile;
            wasmMock.open_font_file_sparse = originalOpenFontFileSparse;
            global.self.postMessage = originalPostMessage;
        }
    });
});
