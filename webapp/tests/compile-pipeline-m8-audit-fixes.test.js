/**
 * Mega-Round 8 compile-pipeline audit regression tests:
 *  - Item 1: FontManager.trackWorkerCacheUpdate chains workerCacheUpdatePromise across all 6 sites
 *    so a fast preview stage or batch refresh never overwrites/clears an in-flight forwardWorkerYjsUpdate
 *  - Item 6: fontc-worker removes dead standalone applyPreviewKerningOverlay / clearPreviewKerningOverlay
 *    handlers while preserving fused previewOverlayAndCompile and clearPreviewDrawingOverlay
 */

describe('Mega-Round 8 compile-pipeline hardening regressions', () => {
    describe('Item 1: workerCacheUpdatePromise chaining across all update sites', () => {
        beforeEach(() => {
            jest.resetModules();
            global.window = global.window || {};
            window.fontCompilation = {
                isInitialized: true,
                awaitWorkerDocumentSync: jest.fn().mockResolvedValue(undefined),
                supportsFusedPreviewCompile: jest.fn(() => true),
                sendMessage: jest.fn().mockResolvedValue({ success: true })
            };
        });

        afterEach(() => {
            delete window.fontCompilation;
        });

        test('stageLiveDragPreviewFromModel chains onto an in-flight forwardWorkerYjsUpdate instead of clearing it early', async () => {
            const fontManager = require('../js/font-manager').default;
            let resolveForward;
            const forwardInFlight = new Promise((resolve) => {
                resolveForward = resolve;
            });

            fontManager.fonts = [
                {
                    path: 'memory:///test.babelfont',
                    documentState: { changeVersion: 1 },
                    fontModel: {
                        glyphs: [
                            {
                                name: 'A',
                                drawings: [
                                    {
                                        id: 'layer-1',
                                        width: 500,
                                        master: {
                                            type: 'DefaultForMaster',
                                            master: 'm1'
                                        },
                                        shapes: [],
                                        anchors: [],
                                        guides: [],
                                        toCompileJSON: () => ({
                                            id: 'layer-1',
                                            width: 500,
                                            master: {
                                                type: 'DefaultForMaster',
                                                master: 'm1'
                                            },
                                            shapes: [],
                                            anchors: [],
                                            guides: []
                                        })
                                    }
                                ]
                            }
                        ]
                    }
                }
            ];
            fontManager.currentFontIndex = 0;

            const origForwardInternal =
                fontManager.forwardWorkerYjsUpdateInternal.bind(fontManager);
            fontManager.forwardWorkerYjsUpdateInternal = jest.fn(
                () => forwardInFlight
            );

            try {
                const forwardPromise = fontManager.forwardWorkerYjsUpdate(
                    new Uint8Array([1, 2]),
                    ['A']
                );
                expect(fontManager.workerCacheUpdatePromise).not.toBeNull();

                // Fused preview stage resolves immediately; must NOT overwrite
                // or null out the in-flight forwardWorkerYjsUpdate promise.
                await fontManager.stageLiveDragPreviewFromModel(
                    ['A'],
                    'layer-1',
                    {
                        fuseWithNextCompile: true,
                        dispatchGlyphChanged: false
                    }
                );

                expect(fontManager.workerCacheUpdatePromise).not.toBeNull();

                let awaitSettled = false;
                const waitPromise = fontManager
                    .awaitWorkerCacheUpdate()
                    .then(() => {
                        awaitSettled = true;
                    });

                await Promise.resolve();
                await Promise.resolve();
                expect(awaitSettled).toBe(false);

                resolveForward(true);
                await forwardPromise;
                await waitPromise;
                expect(awaitSettled).toBe(true);
                expect(fontManager.workerCacheUpdatePromise).toBeNull();
            } finally {
                fontManager.forwardWorkerYjsUpdateInternal =
                    origForwardInternal;
            }
        });

        test('refreshGlyphsAfterModelBatch chains onto an in-flight workerCacheUpdatePromise', async () => {
            const fontManager = require('../js/font-manager').default;
            let resolveFirst;
            const firstWork = new Promise((resolve) => {
                resolveFirst = resolve;
            });

            fontManager.fonts = [
                {
                    path: 'memory:///test.babelfont',
                    documentState: { changeVersion: 1 },
                    fontModel: { glyphs: [] }
                }
            ];
            fontManager.currentFontIndex = 0;
            fontManager.workerCacheUpdatePromise = firstWork;

            await fontManager.refreshGlyphsAfterModelBatch(['A'], 'layer-1', {
                dispatchGlyphChanged: false
            });

            // Even after refreshGlyphsAfterModelBatch completes, the tail must
            // remain pending until firstWork resolves.
            expect(fontManager.workerCacheUpdatePromise).not.toBeNull();

            let awaitSettled = false;
            const waitPromise = fontManager
                .awaitWorkerCacheUpdate()
                .then(() => {
                    awaitSettled = true;
                });

            await Promise.resolve();
            await Promise.resolve();
            expect(awaitSettled).toBe(false);

            resolveFirst();
            await waitPromise;
            expect(awaitSettled).toBe(true);
            expect(fontManager.workerCacheUpdatePromise).toBeNull();
        });
    });

    describe('Item 6: dead standalone kerning-overlay worker handlers removed', () => {
        beforeEach(() => {
            jest.resetModules();
        });

        afterEach(() => {
            jest.dontMock('../wasm-dist/babelfont_fontc_web.js');
        });

        test('applyPreviewKerningOverlay and clearPreviewKerningOverlay return unknown message type error', async () => {
            const baseMock = require('./__mocks__/babelfontWasmMock');
            const clearOverlaySpy = jest.fn();
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                __esModule: true,
                ...baseMock,
                default: jest.fn(async () => undefined),
                version: jest.fn(() => '0.1.0-test'),
                clear_preview_layer_overlay: clearOverlaySpy
            }));

            const originalPostMessage = global.self.postMessage;
            const posted = [];
            global.self.postMessage = jest.fn((msg) => posted.push(msg));

            try {
                require('../js/fontc-worker');
                await global.self.onmessage({ data: { type: 'init', id: 1 } });

                await global.self.onmessage({
                    data: {
                        type: 'applyPreviewKerningOverlay',
                        id: 2,
                        kerningOverlay: []
                    }
                });
                await global.self.onmessage({
                    data: { type: 'clearPreviewKerningOverlay', id: 3 }
                });
                await global.self.onmessage({
                    data: { type: 'clearPreviewDrawingOverlay', id: 4 }
                });

                const msg2 = posted.find((m) => m.id === 2);
                const msg3 = posted.find((m) => m.id === 3);
                const msg4 = posted.find((m) => m.id === 4);

                expect(msg2.type).toBe('error');
                expect(msg2.error).toContain('applyPreviewKerningOverlay');
                expect(msg3.type).toBe('error');
                expect(msg3.error).toContain('clearPreviewKerningOverlay');
                expect(msg4.type).toBe('clearPreviewDrawingOverlay');
                expect(msg4.success).toBe(true);
                expect(clearOverlaySpy).toHaveBeenCalledTimes(1);
            } finally {
                global.self.postMessage = originalPostMessage;
            }
        });
    });
});
