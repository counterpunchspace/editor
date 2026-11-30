/**
 * Mega-Round 12 compile-pipeline audit regression tests:
 *  - #925.1: previewOverlayAndCompile clears absent overlay lane without cross-leaking
 *            between drawing and kerning overlays
 *  - #925.2: seedYdoc and replaceYdocDocuments call reset_ydoc_set() on mid-batch failure
 *  - #925.3: clearCache and openFont call reset_ydoc_set() to drop stale Rust Y.Doc stores
 *  - #925.5: auto-compile-manager avoids 60fps rAF spin while compiling and drains mid-flight
 *            triggers; compileFromJson skips redundant main-thread JSON.parse
 */

describe('Mega-Round 12 compile-pipeline hardening regressions', () => {
    describe('#925.1, #925.2, #925.3: fontc-worker overlay isolation & reset_ydoc_set teardown', () => {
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
                reset_ydoc_set: jest.fn(),
                reset_ydoc_set_preserving_font_cache: jest.fn(),
                seed_ydoc_document: jest.fn(),
                rebuild_caches_from_ydoc_set: jest.fn(),
                merge_ydoc_set_into_font_cache: jest.fn(),
                patch_seeded_glyph_shards_into_font_cache: jest.fn(),
                apply_preview_layer_overlay: jest.fn(() =>
                    JSON.stringify({ changedGlyphs: [], changedLayerIds: [] })
                ),
                clear_preview_layer_overlay: jest.fn(),
                set_preview_kerning_overlay: jest.fn(() =>
                    JSON.stringify({ count: 1 })
                ),
                clear_preview_kerning_overlay: jest.fn(),
                set_compile_feature_overlay: jest.fn(),
                prime_preview_layout_closure_cache: jest.fn(() => 2),
                adopt_preview_layout_closure_from_last: jest.fn(() => false),
                compile_preview_cached_font_from_last_layout_closure: jest.fn(
                    () => new Uint8Array([0, 1, 0, 0])
                ),
                open_font_file: jest.fn(() => '{"glyphs":[]}'),
                ...wasmOverrides
            };
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => wasmMock);
            require('../js/fontc-worker');
            return wasmMock;
        }

        test('#925.1: drawing-only fused preview clears stale kerning overlay, and kerning-only clears only layer lane', async () => {
            const wasm = setupWorker();
            await self.onmessage({ data: { type: 'init' } });

            // 1. Fresh drawing-only fused preview (no staged kerning overlay):
            //    skips redundant clear_preview_kerning_overlay (#1248.8) and stages layer overlay.
            await self.onmessage({
                data: {
                    type: 'previewOverlayAndCompile',
                    id: 1,
                    overlayLayers: {
                        layerUpdates: [
                            {
                                glyphName: 'A',
                                layerId: 'm1',
                                layerData: { width: 600 }
                            }
                        ],
                        changedGlyphs: ['A']
                    },
                    compileRequest: {
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetKey: 'A',
                        layoutClosureKey: 'A',
                        subsetGlyphs: ['A'],
                        fontRevisionKey: 'rev-1'
                    }
                }
            });

            expect(wasm.clear_preview_kerning_overlay).not.toHaveBeenCalled();
            expect(wasm.set_preview_kerning_overlay).not.toHaveBeenCalled();
            expect(wasm.apply_preview_layer_overlay).toHaveBeenCalledTimes(1);
            expect(wasm.clear_preview_layer_overlay).not.toHaveBeenCalled();

            wasm.clear_preview_kerning_overlay.mockClear();
            wasm.apply_preview_layer_overlay.mockClear();

            // 2. Kerning-only fused preview (empty layerUpdates): must stage kerning
            //    and clear only layer overrides via empty apply_preview_layer_overlay
            //    without calling clear_preview_layer_overlay (which wipes kerning too).
            await self.onmessage({
                data: {
                    type: 'previewOverlayAndCompile',
                    id: 2,
                    kerningOverlay: [
                        {
                            masterId: 'm1',
                            isRtl: false,
                            firstKey: 'A',
                            secondKey: 'V',
                            value: -40
                        }
                    ],
                    overlayLayers: {
                        layerUpdates: [],
                        changedGlyphs: []
                    },
                    compileRequest: {
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetKey: 'A',
                        layoutClosureKey: 'A',
                        subsetGlyphs: ['A'],
                        fontRevisionKey: 'rev-1'
                    }
                }
            });

            expect(wasm.set_preview_kerning_overlay).toHaveBeenCalledTimes(1);
            expect(wasm.clear_preview_kerning_overlay).not.toHaveBeenCalled();
            expect(wasm.clear_preview_layer_overlay).not.toHaveBeenCalled();
            expect(wasm.apply_preview_layer_overlay).toHaveBeenCalledWith(
                '[]',
                expect.any(String)
            );

            wasm.set_preview_kerning_overlay.mockClear();
            wasm.clear_preview_kerning_overlay.mockClear();
            wasm.apply_preview_layer_overlay.mockClear();

            // 3. Drawing-only fused preview after a kerning overlay was staged:
            //    must clear the stale kerning overlay (#925.1).
            await self.onmessage({
                data: {
                    type: 'previewOverlayAndCompile',
                    id: 3,
                    overlayLayers: {
                        layerUpdates: [
                            {
                                glyphName: 'A',
                                layerId: 'm1',
                                layerData: { width: 610 }
                            }
                        ],
                        changedGlyphs: ['A']
                    },
                    compileRequest: {
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetKey: 'A',
                        layoutClosureKey: 'A',
                        subsetGlyphs: ['A'],
                        fontRevisionKey: 'rev-1'
                    }
                }
            });

            expect(wasm.clear_preview_kerning_overlay).toHaveBeenCalledTimes(1);
            expect(wasm.set_preview_kerning_overlay).not.toHaveBeenCalled();
            expect(wasm.apply_preview_layer_overlay).toHaveBeenCalledTimes(1);
            expect(wasm.clear_preview_layer_overlay).not.toHaveBeenCalled();
        });

        test('#925.2: seedYdoc and replaceYdocDocuments call reset_ydoc_set() when a shard fails mid-batch', async () => {
            const wasm = setupWorker({
                seed_ydoc_document: jest
                    .fn()
                    .mockImplementationOnce(() => {})
                    .mockImplementationOnce(() => {
                        throw new Error('corrupt shard 2');
                    })
                    .mockImplementationOnce(() => {
                        throw new Error('corrupt replace shard');
                    })
            });
            await self.onmessage({ data: { type: 'init' } });
            wasm.reset_ydoc_set.mockClear();

            await self.onmessage({
                data: {
                    type: 'seedYdoc',
                    id: 10,
                    documents: [
                        {
                            documentId: 'glyph:a',
                            state: new Uint8Array([1, 2, 3])
                        },
                        {
                            documentId: 'glyph:b',
                            state: new Uint8Array([4, 5, 6])
                        }
                    ]
                }
            });
            // Called once before seeding and once in catch teardown.
            expect(wasm.reset_ydoc_set).toHaveBeenCalledTimes(2);
            expect(self.postMessage).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    id: 10,
                    type: 'seedYdoc',
                    success: false
                })
            );

            wasm.reset_ydoc_set.mockClear();
            await self.onmessage({
                data: {
                    type: 'replaceYdocDocuments',
                    id: 11,
                    documents: [
                        {
                            documentId: 'glyph:b',
                            state: new Uint8Array([7, 8, 9])
                        }
                    ]
                }
            });
            expect(wasm.reset_ydoc_set).toHaveBeenCalledTimes(1);
            expect(self.postMessage).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    id: 11,
                    type: 'replaceYdocDocuments',
                    success: false
                })
            );
        });

        test('#925.3: clearCache and openFont invoke reset_ydoc_set() to clear Rust Y.Doc state', async () => {
            const wasm = setupWorker();
            await self.onmessage({ data: { type: 'init' } });
            wasm.reset_ydoc_set.mockClear();

            await self.onmessage({ data: { type: 'clearCache', id: 20 } });
            expect(wasm.reset_ydoc_set).toHaveBeenCalledTimes(1);

            wasm.reset_ydoc_set.mockClear();
            await self.onmessage({
                data: {
                    type: 'openFont',
                    id: 21,
                    filename: 'test.babelfont',
                    contents: '{"glyphs":[]}'
                }
            });
            expect(wasm.reset_ydoc_set).toHaveBeenCalledTimes(1);
        });
    });

    describe('#925.5: auto-compile-manager rAF spin removal & compileFromJson skip main-thread JSON.parse', () => {
        let origRaf;
        let origCancelRaf;

        beforeEach(() => {
            jest.resetModules();
            jest.useFakeTimers();
            origRaf = global.requestAnimationFrame;
            origCancelRaf = global.cancelAnimationFrame;
            global.requestAnimationFrame = jest.fn(() => 1);
            global.cancelAnimationFrame = jest.fn();
            delete window.autoCompileManager;
        });

        afterEach(() => {
            jest.useRealTimers();
            global.requestAnimationFrame = origRaf;
            global.cancelAnimationFrame = origCancelRaf;
            delete window.autoCompileManager;
            jest.dontMock('../js/font-manager');
        });

        test('auto-compile-manager does not schedule rAF while compiling and drains mid-flight checkAndSchedule', async () => {
            const currentFont = {
                needsRecompile: true,
                compileRequestVersion: 1
            };
            let resolveFirst;
            const recompileEditingFont = jest
                .fn()
                .mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            resolveFirst = resolve;
                        })
                )
                .mockImplementationOnce(async () => {
                    currentFont.needsRecompile = false;
                    return false;
                });

            jest.doMock('../js/font-manager', () => ({
                __esModule: true,
                default: {
                    currentFont,
                    isReady: jest.fn(() => true),
                    recompileEditingFont
                }
            }));

            require('../js/auto-compile-manager');
            jest.runOnlyPendingTimers();
            await Promise.resolve();

            // Compilation started without spinning rAF frames.
            expect(recompileEditingFont).toHaveBeenCalledTimes(1);
            expect(global.requestAnimationFrame).not.toHaveBeenCalled();

            // A new edit arrives while compiling; triggerCompilation records pendingTriggerWhileCompiling.
            currentFont.compileRequestVersion = 2;
            currentFont.needsRecompile = true;
            window.autoCompileManager.checkAndSchedule();
            await jest.advanceTimersByTimeAsync(0);

            // First compile resolves returning false; finally queues the pending trigger.
            resolveFirst(false);
            await jest.advanceTimersByTimeAsync(0);

            expect(recompileEditingFont).toHaveBeenCalledTimes(2);
            expect(global.requestAnimationFrame).not.toHaveBeenCalled();
        });

        test('compileFromJson forwards babelfontJson to worker without synchronous main-thread JSON.parse', async () => {
            const { FontCompilation } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });
            fc.isInitialized = true;
            fc.worker = { postMessage: jest.fn() };
            fc.sendMessage = jest.fn(async () => ({
                result: new Uint8Array([0, 1, 0, 0]),
                filename: 'out.ttf',
                time_taken: 1
            }));

            const parseSpy = jest.spyOn(JSON, 'parse');
            try {
                await fc.compileFromJson('{"glyphs":[]}', 'out.ttf', 'user');
                expect(parseSpy).not.toHaveBeenCalled();
                expect(fc.sendMessage).toHaveBeenCalledWith(
                    expect.objectContaining({
                        type: 'compile',
                        babelfontJson: '{"glyphs":[]}'
                    })
                );
            } finally {
                parseSpy.mockRestore();
            }
        });
    });
});
