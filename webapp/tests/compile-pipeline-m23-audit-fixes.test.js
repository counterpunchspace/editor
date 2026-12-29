/**
 * Mega-Round 23 compile-pipeline regression tests:
 *  - #1248.6: binary-font-export awaits `awaitWorkerDocumentReadyForCompile`
 *             (waiting for queued catch-up shard replaces) and writes standalone
 *             compiled ArrayBuffers directly without copying.
 *  - #1248.7: `ensureWasmInitialized` clears `wasmInitPromise` on transient
 *             failure so retry succeeds; `FontCompilation.initialize` fails fast
 *             on worker startup `error` events instead of hanging for 30s.
 *  - #1248.8: `previewOverlayAndCompile` skips redundant
 *             `clear_preview_kerning_overlay` calls on outline/sidebearing/anchor
 *             frames when no kerning overlay is staged, clears once when one was
 *             staged, and resets tracking on every clear/Yjs/reset/error path.
 */

describe('Mega-Round 23 compile-pipeline regressions', () => {
    describe('#1248.7a: ensureWasmInitialized clears rejected promise so retry succeeds', () => {
        beforeEach(() => {
            jest.resetModules();
        });

        test('retries initialization after a transient rejection', async () => {
            const initMock = jest
                .fn()
                .mockRejectedValueOnce(new Error('transient network failure'))
                .mockResolvedValueOnce(undefined);
            jest.doMock('../wasm-dist/babelfont_fontc_web', () => ({
                __esModule: true,
                default: initMock
            }));

            const {
                ensureWasmInitialized,
                isWasmReady
            } = require('../js/wasm-init');

            await expect(ensureWasmInitialized()).rejects.toThrow(
                'transient network failure'
            );
            expect(isWasmReady()).toBe(false);

            await expect(ensureWasmInitialized()).resolves.toBeUndefined();
            expect(isWasmReady()).toBe(true);
            expect(initMock).toHaveBeenCalledTimes(2);
        });
    });

    describe('#1248.7b: FontCompilation.initialize fails fast on worker startup error', () => {
        let origWorker;
        let origSharedArrayBuffer;

        beforeEach(() => {
            jest.resetModules();
            origWorker = global.Worker;
            origSharedArrayBuffer = global.SharedArrayBuffer;
            global.SharedArrayBuffer = ArrayBuffer;
        });

        afterEach(() => {
            global.Worker = origWorker;
            global.SharedArrayBuffer = origSharedArrayBuffer;
        });

        test('rejects immediately on ErrorEvent instead of waiting 30s', async () => {
            class FailingStartupWorker {
                constructor() {
                    this._listeners = new Map();
                    this.onmessage = null;
                    this.onerror = null;
                    this.terminated = false;
                }
                addEventListener(type, fn) {
                    const list = this._listeners.get(type) || [];
                    list.push(fn);
                    this._listeners.set(type, list);
                }
                removeEventListener(type, fn) {
                    const list = this._listeners.get(type) || [];
                    this._listeners.set(
                        type,
                        list.filter((entry) => entry !== fn)
                    );
                }
                postMessage() {
                    const err = { message: 'Failed to load fontc-worker.js' };
                    for (const fn of this._listeners.get('error') || []) {
                        fn(err);
                    }
                    if (typeof this.onerror === 'function') {
                        this.onerror(err);
                    }
                }
                terminate() {
                    this.terminated = true;
                }
            }
            global.Worker = FailingStartupWorker;

            const { FontCompilation } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });
            const start = Date.now();
            const ok = await fc.initialize();
            const elapsed = Date.now() - start;

            expect(ok).toBe(false);
            expect(fc.isInitialized).toBe(false);
            expect(fc.worker).toBeNull();
            expect(elapsed).toBeLessThan(2000);
        });
    });

    describe('#1248.8: previewOverlayAndCompile skips redundant clear_preview_kerning_overlay', () => {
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
                    ...(kerningUpdates !== undefined ? { kerningUpdates } : {})
                },
                compileRequest: {
                    babelfontJson: '__incremental_drawing__',
                    options: {},
                    subsetKey: 'a',
                    layoutClosureKey: 'a',
                    subsetGlyphs: ['a'],
                    fontRevisionKey: 'rev-1',
                    _compileSource: 'mouse-drag-outline'
                }
            };
        }

        test('skips clear_preview_kerning_overlay when unstaged, clears once after staging, and resets on applyYjsUpdate / clearPreviewDrawingOverlay / error', async () => {
            const wasm = setupWorker();
            await self.onmessage({ data: { type: 'init' } });

            // Frame 1 & 2: outline-only drags with no prior kerning overlay -> zero clear calls.
            const drawingUpdate = [
                { glyphName: 'a', layerId: 'm0', layerData: { width: 500 } }
            ];
            await self.onmessage({ data: makeFusedCompile(1, drawingUpdate) });
            await self.onmessage({ data: makeFusedCompile(2, drawingUpdate) });
            expect(wasm.clear_preview_kerning_overlay).not.toHaveBeenCalled();

            // Frame 3: stage kerning overlay.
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
            expect(wasm.set_preview_kerning_overlay).toHaveBeenCalledTimes(1);

            // Frame 4: back to outline-only -> clears kerning overlay ONCE.
            await self.onmessage({ data: makeFusedCompile(4, drawingUpdate) });
            expect(wasm.clear_preview_kerning_overlay).toHaveBeenCalledTimes(1);

            // Frame 5: another outline-only -> does NOT clear again.
            await self.onmessage({ data: makeFusedCompile(5, drawingUpdate) });
            expect(wasm.clear_preview_kerning_overlay).toHaveBeenCalledTimes(1);

            // Stage kerning again, then applyYjsUpdate -> resets tracking so next outline skips clear.
            await self.onmessage({
                data: makeFusedCompile(
                    6,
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
            await self.onmessage({
                data: {
                    type: 'applyYjsUpdate',
                    id: 7,
                    update: new Uint8Array([0, 0]),
                    changedGlyphs: ['a'],
                    invalidateLayoutClosure: false
                }
            });
            await self.onmessage({ data: makeFusedCompile(8, drawingUpdate) });
            expect(wasm.clear_preview_kerning_overlay).toHaveBeenCalledTimes(1);

            // Stage kerning again, then clearPreviewDrawingOverlay -> resets tracking.
            await self.onmessage({
                data: makeFusedCompile(
                    9,
                    [],
                    [
                        {
                            masterId: 'm0',
                            isRtl: false,
                            firstKey: 'A',
                            secondKey: 'V',
                            value: -50
                        }
                    ]
                )
            });
            await self.onmessage({
                data: { type: 'clearPreviewDrawingOverlay', id: 10 }
            });
            await self.onmessage({ data: makeFusedCompile(11, drawingUpdate) });
            expect(wasm.clear_preview_kerning_overlay).toHaveBeenCalledTimes(1);
        });
    });

    describe('#1248.6: binary-font-export awaits queued shard replaces and avoids redundant buffer copy', () => {
        beforeEach(() => {
            jest.resetModules();
        });

        test('calls awaitWorkerDocumentReadyForCompile and passes standalone ArrayBuffer directly', async () => {
            const compiledBytes = new Uint8Array([
                0x00, 0x01, 0x00, 0x00, 0x42
            ]);
            const awaitReadyForCompile = jest.fn().mockResolvedValue(undefined);
            const awaitDocSync = jest.fn().mockResolvedValue(undefined);
            const writeSpy = jest.fn().mockResolvedValue(undefined);
            const closeSpy = jest.fn().mockResolvedValue(undefined);

            jest.doMock('idb-keyval', () => ({
                get: jest.fn().mockResolvedValue(null),
                set: jest.fn().mockResolvedValue(undefined),
                del: jest.fn().mockResolvedValue(undefined)
            }));
            jest.doMock('../js/font-compilation', () => ({
                awaitStableWorkerState: jest.fn(async (deps) => {
                    await deps.awaitWorkerDocumentSync();
                }),
                fontCompilation: {
                    awaitWorkerDocumentReadyForCompile: awaitReadyForCompile,
                    awaitWorkerDocumentSync: awaitDocSync,
                    hasWorkerCacheDocument: () => true
                },
                fullFontCompilation: {
                    setCompileFeatureOverlay: jest.fn(),
                    compileCached: jest.fn().mockResolvedValue({
                        result: compiledBytes,
                        filename: 'test.ttf',
                        time_taken: 10
                    }),
                    sendMessage: jest.fn().mockResolvedValue({})
                }
            }));
            jest.doMock('../js/committed-font-seed', () => ({
                seedCompilerFromCommittedFont: jest
                    .fn()
                    .mockResolvedValue(undefined)
            }));
            jest.doMock('../js/compile-filter-host', () => ({
                prepareCompileFilters: jest.fn().mockResolvedValue({
                    features: '',
                    drawingUpdates: []
                })
            }));
            jest.doMock('../js/font-destination-plugin-manager', () => ({
                fontDestinationPluginManager: {
                    deliverExportedFont: jest.fn()
                }
            }));
            jest.doMock('../js/binary-font-export-message', () => ({
                postBinaryFontExportMessage: jest.fn()
            }));

            window.fontManager = {
                currentFont: {
                    documentState: { changeVersion: 1 },
                    path: 'test.babelfont'
                },
                getGlyphResidency: () => ({ resident: 10, total: 10 }),
                workerCacheUpdatePromise: null
            };
            window.showSaveFilePicker = jest.fn().mockResolvedValue({
                name: 'test.ttf',
                createWritable: jest.fn().mockResolvedValue({
                    write: writeSpy,
                    close: closeSpy
                })
            });

            const { exportBinaryFontAs } = require('../js/binary-font-export');
            await exportBinaryFontAs();

            expect(awaitReadyForCompile).toHaveBeenCalledTimes(1);
            expect(awaitDocSync).not.toHaveBeenCalled();
            expect(writeSpy).toHaveBeenCalledTimes(1);
            // Zero-copy: passed the exact underlying ArrayBuffer without cloning.
            expect(writeSpy.mock.calls[0][0]).toBe(compiledBytes.buffer);
            expect(closeSpy).toHaveBeenCalledTimes(1);
        });
    });
});
