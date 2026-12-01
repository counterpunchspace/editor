/**
 * Mega-Round 19 compile-pipeline regression tests:
 *  - #1134.5: kerning-only previewOverlayAndCompile skips redundant empty
 *             apply_preview_layer_overlay WASM round-trips when no drawing
 *             overlay is staged, while still clearing once when one was staged
 *             and resetting tracking on clear/Yjs/reset/error paths.
 *  - #1134.6: openFontSparse transfers raw envelopeJson across postMessage
 *             without worker-side JSON.parse, and requestOpenFontSparse parses
 *             envelopeJson (with fallback for legacy pre-parsed payloads).
 *  - #1134.7b: shared transferable-bytes helpers deduplicate shared buffers.
 */

const {
    toTransferableArrayBuffer,
    adoptUniqueTransferableBytes
} = require('../js/transferable-bytes');

describe('Mega-Round 19 compile-pipeline regressions', () => {
    describe('#1134.5: kerning-only previewOverlayAndCompile skips redundant empty drawing overlay clear', () => {
        let origPostMessage;
        let origSharedArrayBuffer;

        beforeEach(() => {
            jest.resetModules();
            origPostMessage = self.postMessage;
            origSharedArrayBuffer = global.SharedArrayBuffer;
            global.SharedArrayBuffer = ArrayBuffer;
            self.postMessage = jest.fn();
        });

        afterEach(() => {
            self.postMessage = origPostMessage;
            global.SharedArrayBuffer = origSharedArrayBuffer;
        });

        function setupWorker(wasmOverrides = {}) {
            const wasmMock = {
                __esModule: true,
                default: jest.fn().mockResolvedValue(undefined),
                version: jest.fn(() => 'test-1.0'),
                set_compile_feature_overlay: jest.fn(),
                set_preview_kerning_overlay: jest.fn(() =>
                    JSON.stringify({ count: 1 })
                ),
                clear_preview_kerning_overlay: jest.fn(),
                apply_preview_layer_overlay: jest.fn(() =>
                    JSON.stringify({ changedGlyphs: [], changedLayerIds: [] })
                ),
                clear_preview_layer_overlay: jest.fn(),
                prime_preview_layout_closure_cache: jest.fn(() => 2),
                adopt_preview_layout_closure_from_last: jest.fn(() => false),
                compile_preview_cached_font_from_last_layout_closure: jest.fn(
                    () => new Uint8Array([0, 1, 0, 0])
                ),
                apply_yjs_update: jest.fn(() =>
                    JSON.stringify({
                        changedGlyphs: ['a'],
                        workerCacheStatus: { layoutClosureCleared: false }
                    })
                ),
                reset_ydoc_set: jest.fn(),
                ...wasmOverrides
            };
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => wasmMock);
            require('../js/fontc-worker');
            return wasmMock;
        }

        function makeFusedCompile(id, layerUpdates, kerningUpdates) {
            return {
                type: 'previewOverlayAndCompile',
                id,
                overlayLayers: {
                    layerUpdates,
                    changedGlyphs: layerUpdates.map((u) => u.glyphName),
                    nonGlyphChangeHints: [],
                    layerTargets: [],
                    invalidateLayoutClosure: false,
                    kerningUpdates
                },
                compileRequest: {
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetKey: 'a',
                    layoutClosureKey: 'a',
                    subsetGlyphs: ['a'],
                    fontRevisionKey: 'rev-1',
                    _compileSource: 'keyboard-kerning'
                }
            };
        }

        test('skips apply_preview_layer_overlay on kerning-only frames when no drawing overlay is staged, and clears once after a drawing overlay was staged', async () => {
            const wasm = setupWorker();
            await self.onmessage({ data: { type: 'init' } });

            // Frame 1: kerning-only with no prior drawing overlay -> skip empty drawing clear.
            await self.onmessage({
                data: makeFusedCompile(
                    1,
                    [],
                    [
                        {
                            masterId: 'm0',
                            isRtl: false,
                            firstKey: 'A',
                            secondKey: 'V',
                            value: -20
                        }
                    ]
                )
            });
            expect(wasm.set_preview_kerning_overlay).toHaveBeenCalledTimes(1);
            expect(wasm.apply_preview_layer_overlay).not.toHaveBeenCalled();

            // Frame 2: drawing overlay staged -> apply_preview_layer_overlay called once.
            await self.onmessage({
                data: makeFusedCompile(
                    2,
                    [
                        {
                            glyphName: 'A',
                            layerId: 'm0',
                            layerData: { width: 600 }
                        }
                    ],
                    undefined
                )
            });
            expect(wasm.apply_preview_layer_overlay).toHaveBeenCalledTimes(1);

            // Frame 3: kerning-only right after drawing overlay -> clears drawing lane once.
            await self.onmessage({
                data: makeFusedCompile(
                    3,
                    [],
                    [
                        {
                            masterId: 'm0',
                            isRtl: false,
                            firstKey: 'A',
                            secondKey: 'V',
                            value: -30
                        }
                    ]
                )
            });
            expect(wasm.apply_preview_layer_overlay).toHaveBeenCalledTimes(2);
            expect(wasm.apply_preview_layer_overlay).toHaveBeenLastCalledWith(
                '[]',
                expect.any(String)
            );

            // Frame 4: next kerning-only frame -> already cleared, skips WASM round-trip.
            await self.onmessage({
                data: makeFusedCompile(
                    4,
                    [],
                    [
                        {
                            masterId: 'm0',
                            isRtl: false,
                            firstKey: 'A',
                            secondKey: 'V',
                            value: -40
                        }
                    ]
                )
            });
            expect(wasm.apply_preview_layer_overlay).toHaveBeenCalledTimes(2);
        });

        test('resets drawing overlay tracking after applyYjsUpdate so subsequent kerning-only preview skips empty clear', async () => {
            const wasm = setupWorker();
            await self.onmessage({ data: { type: 'init' } });

            await self.onmessage({
                data: makeFusedCompile(
                    1,
                    [
                        {
                            glyphName: 'A',
                            layerId: 'm0',
                            layerData: { width: 600 }
                        }
                    ],
                    undefined
                )
            });
            expect(wasm.apply_preview_layer_overlay).toHaveBeenCalledTimes(1);

            await self.onmessage({
                data: {
                    type: 'applyYjsUpdate',
                    id: 2,
                    update: new Uint8Array([1, 2, 3]),
                    changedGlyphs: ['A'],
                    invalidateLayoutClosure: false
                }
            });

            await self.onmessage({
                data: makeFusedCompile(
                    3,
                    [],
                    [
                        {
                            masterId: 'm0',
                            isRtl: false,
                            firstKey: 'A',
                            secondKey: 'V',
                            value: -10
                        }
                    ]
                )
            });
            expect(wasm.apply_preview_layer_overlay).toHaveBeenCalledTimes(1);
        });
    });

    describe('#1134.6: openFontSparse transfers raw envelopeJson string without worker JSON.parse', () => {
        let origPostMessage;
        let origSharedArrayBuffer;

        beforeEach(() => {
            jest.resetModules();
            origPostMessage = self.postMessage;
            origSharedArrayBuffer = global.SharedArrayBuffer;
            global.SharedArrayBuffer = ArrayBuffer;
            self.postMessage = jest.fn();
        });

        afterEach(() => {
            self.postMessage = origPostMessage;
            global.SharedArrayBuffer = origSharedArrayBuffer;
        });

        test('worker posts raw envelopeJson from open_font_file_sparse', async () => {
            const rawEnvelope = JSON.stringify({
                coreFontJson: '{"upm":1000}',
                glyphOrder: ['a', 'b'],
                glyphCatalog: [
                    {
                        name: 'a',
                        codepoints: [97],
                        category: 'Base',
                        exported: true,
                        component_deps: [],
                        metrics_deps: []
                    }
                ]
            });
            const wasmMock = {
                __esModule: true,
                default: jest.fn().mockResolvedValue(undefined),
                version: jest.fn(() => 'test-1.0'),
                reset_ydoc_set: jest.fn(),
                open_font_file_sparse: jest.fn(() => rawEnvelope)
            };
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => wasmMock);
            require('../js/fontc-worker');

            await self.onmessage({ data: { type: 'init' } });
            self.postMessage.mockClear();

            await self.onmessage({
                data: {
                    type: 'openFontSparse',
                    id: 7,
                    filename: 'test.glyphs',
                    contents: new Uint8Array([65, 66])
                }
            });

            expect(self.postMessage).toHaveBeenCalledWith({
                id: 7,
                type: 'openFontSparse',
                filename: 'test.glyphs',
                envelopeJson: rawEnvelope
            });
        });
    });

    describe('#1134.7b: shared transferable-bytes helpers', () => {
        test('toTransferableArrayBuffer reuses standalone buffer and slices subarray views', () => {
            const full = new Uint8Array([1, 2, 3, 4]);
            expect(toTransferableArrayBuffer(full)).toBe(full.buffer);

            const view = full.subarray(1, 3);
            const slicedBuf = toTransferableArrayBuffer(view);
            expect(slicedBuf).not.toBe(full.buffer);
            expect(Array.from(new Uint8Array(slicedBuf))).toEqual([2, 3]);
        });

        test('adoptUniqueTransferableBytes deduplicates entries sharing an ArrayBuffer', () => {
            const shared = new Uint8Array([10, 20, 30]);
            const seen = new Set();
            const transferList = [];

            const first = adoptUniqueTransferableBytes(
                shared,
                seen,
                transferList
            );
            const second = adoptUniqueTransferableBytes(
                shared,
                seen,
                transferList
            );

            expect(transferList).toHaveLength(2);
            expect(transferList[0]).not.toBe(transferList[1]);
            expect(Array.from(first)).toEqual([10, 20, 30]);
            expect(Array.from(second)).toEqual([10, 20, 30]);
        });
    });
});
