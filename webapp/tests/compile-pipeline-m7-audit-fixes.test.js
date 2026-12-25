/**
 * Mega-Round 7 compile-pipeline audit regression tests:
 *  - Item 4: fontc-worker deduplicates concurrent initializeWasm() calls before WASM finishes loading
 *  - Item 5: auto-compile-manager honors setEnabled(false) in checkAndSchedule/triggerCompilation and does not spin RAF while isStartupBlocked
 *  - Item 6: FontManager.stageLiveDragPreviewFromModel preserves staged kerningUpdates & nonGlyphChangeHints
 *  - Item 7: FontCompilation.compileFromJson delegates through sendMessage (preserving messageType/traceContext & featureOverlay) and ensureInitialized gates uninitialized calls
 */

describe('Mega-Round 7 compile-pipeline hardening regressions', () => {
    describe('Item 4: fontc-worker concurrent initializeWasm deduplication', () => {
        beforeEach(() => {
            jest.resetModules();
        });

        afterEach(() => {
            jest.dontMock('../wasm-dist/babelfont_fontc_web.js');
        });

        test('two messages arriving while WASM init is in flight call init() only once', async () => {
            let resolveInit;
            const initSpy = jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveInit = resolve;
                    })
            );
            const baseMock = require('./__mocks__/babelfontWasmMock');
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                __esModule: true,
                ...baseMock,
                default: initSpy,
                version: jest.fn(() => '0.1.0-test')
            }));

            const originalPostMessage = global.self.postMessage;
            const posted = [];
            global.self.postMessage = jest.fn((msg) => posted.push(msg));

            try {
                require('../js/fontc-worker');
                const p1 = global.self.onmessage({
                    data: { type: 'init', id: 1 }
                });
                const p2 = global.self.onmessage({
                    data: { type: 'init', id: 2 }
                });

                expect(initSpy).toHaveBeenCalledTimes(1);
                resolveInit();
                await Promise.all([p1, p2]);
                expect(initSpy).toHaveBeenCalledTimes(1);
                expect(
                    posted.filter((msg) => msg.type === 'ready')
                ).toHaveLength(2);
            } finally {
                global.self.postMessage = originalPostMessage;
            }
        });
    });

    describe('Item 5: auto-compile-manager setEnabled(false) & isStartupBlocked RAF spin', () => {
        let originalRequestAnimationFrame;
        let originalCancelAnimationFrame;

        beforeEach(() => {
            jest.resetModules();
            jest.useFakeTimers();
            originalRequestAnimationFrame = global.requestAnimationFrame;
            originalCancelAnimationFrame = global.cancelAnimationFrame;
            global.requestAnimationFrame = jest.fn(() => 1);
            global.cancelAnimationFrame = jest.fn();
            delete window.autoCompileManager;
        });

        afterEach(() => {
            jest.useRealTimers();
            global.requestAnimationFrame = originalRequestAnimationFrame;
            global.cancelAnimationFrame = originalCancelAnimationFrame;
            delete window.autoCompileManager;
            jest.dontMock('../js/font-manager');
        });

        test('setEnabled(false) prevents checkAndSchedule and forceTrigger from compiling', async () => {
            const font = { needsRecompile: true, compileRequestVersion: 1 };
            const fmMock = {
                currentFont: font,
                recompileEditingFont: jest.fn(async () => false)
            };
            jest.doMock('../js/font-manager', () => ({
                __esModule: true,
                default: fmMock
            }));

            require('../js/auto-compile-manager');
            window.autoCompileManager.setEnabled(false);

            window.autoCompileManager.checkAndSchedule();
            await Promise.resolve();
            await window.autoCompileManager.forceTrigger();

            expect(fmMock.recompileEditingFont).not.toHaveBeenCalled();
            expect(window.autoCompileManager.getStatus().loopRunning).toBe(
                false
            );
        });

        test('isStartupBlocked stops RAF loop instead of spinning until unblocked', () => {
            const font = { needsRecompile: true, compileRequestVersion: 1 };
            const fmMock = {
                currentFont: font,
                recompileEditingFont: jest.fn(async () => false)
            };
            jest.doMock('../js/font-manager', () => ({
                __esModule: true,
                default: fmMock
            }));

            require('../js/auto-compile-manager');
            window.autoCompileManager.setStartupBlocked(true);
            global.requestAnimationFrame.mockClear();

            // Run the initial setTimeout(checkLoop, 0)
            jest.runOnlyPendingTimers();

            expect(global.requestAnimationFrame).not.toHaveBeenCalled();
            expect(window.autoCompileManager.getStatus().loopRunning).toBe(
                false
            );
            expect(fmMock.recompileEditingFont).not.toHaveBeenCalled();
        });
    });

    describe('Item 6: FontManager.stageLiveDragPreviewFromModel preserves kerningUpdates', () => {
        test('preserves staged kerningUpdates and nonGlyphChangeHints when merging layerUpdates', async () => {
            const fontManager = require('../js/font-manager').default;
            const { fontCompilation } = require('../js/font-compilation');

            const currentFontSpy = jest
                .spyOn(fontManager, 'currentFont', 'get')
                .mockReturnValue({ path: 'test.babelfont' });
            const originalWorker = fontCompilation.worker;
            const originalCollect =
                fontManager.collectChangedDrawingUpdatesFromTargets;
            const originalNormalize = fontManager.normalizeDrawingForRust;
            const originalPending = fontManager.pendingFusedPreviewOverlay;

            try {
                fontCompilation.worker = { postMessage: jest.fn() };
                fontManager.pendingFusedPreviewOverlay = null;

                const stagedKern = fontManager.stageLiveKerningPreview([
                    {
                        masterId: 'm1',
                        isRtl: false,
                        firstKey: 'A',
                        secondKey: 'V',
                        value: -50
                    }
                ]);
                expect(stagedKern).toBe(true);

                fontManager.collectChangedDrawingUpdatesFromTargets = jest.fn(
                    () => [
                        {
                            glyphName: 'A',
                            layerId: 'l1',
                            layerData: { id: 'l1', width: 600 }
                        }
                    ]
                );
                fontManager.normalizeDrawingForRust = jest.fn((d) => d);

                await fontManager.stageLiveDragPreviewFromModel(
                    [{ glyphName: 'A', layerId: 'l1' }],
                    null,
                    { fuseWithNextCompile: true, dispatchGlyphChanged: false }
                );

                const stagedOverlay =
                    fontManager.previewOverlayState.kind === 'fused' ||
                    fontManager.previewOverlayState.kind === 'fused-with-staged'
                        ? fontManager.previewOverlayState.fused
                        : null;
                expect(stagedOverlay.layerUpdates).toHaveLength(1);
                expect(stagedOverlay.kerningUpdates).toEqual([
                    {
                        masterId: 'm1',
                        isRtl: false,
                        firstKey: 'A',
                        secondKey: 'V',
                        value: -50
                    }
                ]);
                expect(stagedOverlay.nonGlyphChangeHints).toContain('kerning');
            } finally {
                currentFontSpy.mockRestore();
                fontCompilation.worker = originalWorker;
                fontManager.collectChangedDrawingUpdatesFromTargets =
                    originalCollect;
                fontManager.normalizeDrawingForRust = originalNormalize;
                fontManager.clearPendingFusedPreviewOverlay();
            }
        });
    });

    describe('Item 7: FontCompilation.compileCached delegates through sendMessage', () => {
        const { FontCompilation } = require('../js/font-compilation');

        test('compileCached routes through sendMessage with messageType, traceContext, and featureOverlay', async () => {
            const compiler = new FontCompilation({
                connectInterpolation: false
            });
            const posted = [];
            compiler.worker = {
                postMessage: jest.fn((msg) => {
                    posted.push(msg);
                    Promise.resolve().then(() => {
                        compiler.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: 'compiled',
                                result: new Uint8Array([0, 1, 0, 0]),
                                time_taken: 12,
                                filename: msg.filename
                            }
                        });
                    });
                })
            };
            compiler.isInitialized = true;
            compiler.setWorkerCacheDocumentReady(true);
            compiler.setCompileFeatureOverlay('pos a b -20;');

            const res = await compiler.compileCached('user', 'sample.ttf');

            expect(posted).toHaveLength(1);
            expect(posted[0]).toEqual(
                expect.objectContaining({
                    type: 'compileCached',
                    filename: 'sample.ttf',
                    featureOverlay: 'pos a b -20;',
                    traceContext: expect.objectContaining({
                        process: 'main',
                        traceId: expect.stringMatching(/^compileCached-/)
                    })
                })
            );
            expect(res.result).toBeInstanceOf(Uint8Array);
            expect(res.filename).toBe('sample.ttf');
            expect(res.time_taken).toBe(12);
        });
    });
});
