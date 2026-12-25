/**
 * Mega-Round 6 compile-pipeline audit regression tests:
 *  - Item 1: FontManager.resetStateForNewFont resets live preview revision high-water marks & staged overlays
 *  - Item 2: auto-compile-manager failure latch is scoped to font identity, not bare compileRequestVersion
 *  - Item 4: FontCompilation clears pendingWorkerDocumentReplaces on seedYdoc/clearCache/worker error and resets tracking on requestOpenFont*
 *  - Item 5: fontc-worker clears JS closure sentinels and bumps epoch on applyYjsUpdate error and before store_font
 *  - Item 6: FontCompilation.sendMessage sync postMessage throw delegates to wrappedReject and does not poison pendingStoreFontJsonPromise
 *  - Item 7: fontc-worker Protocol 2 auto-init guard does not swallow typed messages without replying to data.id
 */

describe('Mega-Round 6 compile-pipeline hardening regressions', () => {
    describe('Item 2: auto-compile-manager font-scoped failure latch', () => {
        let originalRequestAnimationFrame;
        let originalCancelAnimationFrame;
        let originalConsoleError;

        beforeEach(() => {
            jest.resetModules();
            jest.useFakeTimers();
            originalRequestAnimationFrame = global.requestAnimationFrame;
            originalCancelAnimationFrame = global.cancelAnimationFrame;
            originalConsoleError = console.error;
            global.requestAnimationFrame = jest.fn(() => 1);
            global.cancelAnimationFrame = jest.fn();
            console.error = jest.fn();
            delete window.autoCompileManager;
        });

        afterEach(() => {
            jest.useRealTimers();
            global.requestAnimationFrame = originalRequestAnimationFrame;
            global.cancelAnimationFrame = originalCancelAnimationFrame;
            console.error = originalConsoleError;
            delete window.autoCompileManager;
            jest.dontMock('../js/font-manager');
        });

        test('does not latch failure from font A onto newly opened font B with the same compileRequestVersion', async () => {
            const fontA = { needsRecompile: true, compileRequestVersion: 1 };
            const fontB = { needsRecompile: true, compileRequestVersion: 1 };
            const fmMock = {
                currentFont: fontA,
                isReady: jest.fn(() => true),
                recompileEditingFont: jest
                    .fn()
                    .mockRejectedValueOnce(new Error('font A failed'))
                    .mockImplementationOnce(async () => {
                        fontB.needsRecompile = false;
                        return false;
                    })
            };

            jest.doMock('../js/font-manager', () => ({
                __esModule: true,
                default: fmMock
            }));

            require('../js/auto-compile-manager');

            await window.autoCompileManager.forceTrigger();
            expect(fmMock.recompileEditingFont).toHaveBeenCalledTimes(1);
            expect(fontA.needsRecompile).toBe(false);

            // Switch to font B at the same compileRequestVersion === 1.
            fmMock.currentFont = fontB;
            await window.autoCompileManager.forceTrigger();
            expect(fmMock.recompileEditingFont).toHaveBeenCalledTimes(2);
            expect(fontB.needsRecompile).toBe(false);
        });
    });

    describe('Items 4 & 6: FontCompilation document tracking & sync postMessage throw', () => {
        const {
            FontCompilation,
            fontCompilation,
            requestOpenFontConversion
        } = require('../js/font-compilation');

        function createReadyCompiler() {
            const compiler = new FontCompilation({
                connectInterpolation: false
            });
            const posted = [];
            compiler.worker = {
                postMessage: jest.fn((msg) => posted.push(msg))
            };
            compiler.isInitialized = true;
            compiler.setWorkerCacheDocumentReady(true);
            compiler._workerDocCacheState = {
                kind: 'ready',
                epoch: compiler.workerDocCacheState.epoch,
                replaceEpoch: compiler.workerDocCacheState.replaceEpoch,
                seeded: true,
                loadedIds: new Set(['font-core', 'glyph:a'])
            };
            return { compiler, posted };
        }

        test('seedYdoc, clearCache, and handleWorkerError clear queued pendingWorkerDocumentReplaces', () => {
            const { compiler } = createReadyCompiler();
            compiler.enqueueWorkerDocumentReplace(
                'glyph:a',
                new Uint8Array([1, 2, 3]),
                () => new Uint8Array([1, 2, 3])
            );

            const seedPromise = compiler.sendMessage({
                type: 'seedYdoc',
                state: new Uint8Array([1, 2, 3, 4])
            });
            expect(compiler._queuedWorkerDocumentReplaces.size).toBe(0);
            expect(
                Array.from(
                    compiler._queuedWorkerDocumentReplaces.values()
                ).filter((e) => Boolean(e.reader)).length
            ).toBe(0);
            const seedId = compiler.worker.postMessage.mock.calls.at(-1)[0].id;
            compiler.handleWorkerMessage({
                data: { id: seedId, type: 'seedYdoc', success: true }
            });
            return seedPromise.then(() => {
                compiler.enqueueWorkerDocumentReplace(
                    'glyph:b',
                    new Uint8Array([4, 5, 6]),
                    () => new Uint8Array([4, 5, 6])
                );
                const clearPromise = compiler.sendMessage({
                    type: 'clearCache'
                });
                const clearId =
                    compiler.worker.postMessage.mock.calls.at(-1)[0].id;
                compiler.handleWorkerMessage({
                    data: { id: clearId, type: 'clearCache', success: true }
                });
                return clearPromise.then(() => {
                    expect(compiler._queuedWorkerDocumentReplaces.size).toBe(0);
                    expect(
                        Array.from(
                            compiler._queuedWorkerDocumentReplaces.values()
                        ).filter((e) => Boolean(e.reader)).length
                    ).toBe(0);
                    expect(compiler.hasWorkerCacheDocument()).toBe(false);
                    expect(compiler.hasSeededWorkerDocuments()).toBe(false);
                    expect(
                        (compiler.workerDocCacheState.loadedIds ?? new Set())
                            .size
                    ).toBe(0);

                    compiler.enqueueWorkerDocumentReplace(
                        'glyph:c',
                        new Uint8Array([7, 8, 9]),
                        () => new Uint8Array([7, 8, 9])
                    );
                    const errSpy = jest
                        .spyOn(console, 'error')
                        .mockImplementation(() => undefined);
                    try {
                        compiler.handleWorkerError({ message: 'crash' });
                    } finally {
                        errSpy.mockRestore();
                    }
                    expect(compiler._queuedWorkerDocumentReplaces.size).toBe(0);
                    expect(
                        Array.from(
                            compiler._queuedWorkerDocumentReplaces.values()
                        ).filter((e) => Boolean(e.reader)).length
                    ).toBe(0);
                });
            });
        });

        test('requestOpenFontConversion resets fontCompilation worker document tracking on open success (CW-255)', async () => {
            const origWorker = fontCompilation.worker;
            const origInit = fontCompilation.isInitialized;
            const origDocCacheState = fontCompilation._workerDocCacheState;
            const listeners = new Map();
            const fakeWorker = {
                addEventListener: jest.fn((event, fn) => {
                    if (!listeners.has(event)) listeners.set(event, new Set());
                    listeners.get(event).add(fn);
                }),
                removeEventListener: jest.fn((event, fn) => {
                    listeners.get(event)?.delete(fn);
                }),
                postMessage: jest.fn((msg) => {
                    // CW-255: Worker document state stays intact while openFont is in
                    // flight so a failed open never wipes the currently open font's live cache.
                    expect(fontCompilation.workerDocCacheState.kind).toBe(
                        'ready'
                    );
                    expect(fontCompilation.hasSeededWorkerDocuments()).toBe(
                        true
                    );
                    expect(
                        (
                            fontCompilation.workerDocCacheState.loadedIds ??
                            new Set()
                        ).size
                    ).toBe(2);
                    expect(
                        fontCompilation._queuedWorkerDocumentReplaces.size
                    ).toBe(1);
                    for (const fn of listeners.get('message') || []) {
                        fn({
                            data: {
                                id: msg.id,
                                type: 'openFont',
                                babelfontJson: '{"glyphs":[]}'
                            }
                        });
                    }
                })
            };

            fontCompilation.worker = fakeWorker;
            fontCompilation.isInitialized = true;
            fontCompilation.setWorkerCacheDocumentReady(true);
            fontCompilation._workerDocCacheState = {
                kind: 'ready',
                epoch: fontCompilation.workerDocCacheState.epoch,
                replaceEpoch: fontCompilation.workerDocCacheState.replaceEpoch,
                seeded: true,
                loadedIds: new Set(['font-core', 'glyph:old'])
            };
            fontCompilation.enqueueWorkerDocumentReplace(
                'glyph:old',
                new Uint8Array([1, 2])
            );

            try {
                const json = await requestOpenFontConversion({
                    filename: 'test.babelfont',
                    contents: '{"glyphs":[]}'
                });
                expect(json).toBe('{"glyphs":[]}');
                expect(fontCompilation.hasWorkerCacheDocument()).toBe(false);
                expect(fontCompilation.hasSeededWorkerDocuments()).toBe(false);
                expect(
                    (fontCompilation.workerDocCacheState.loadedIds ?? new Set())
                        .size
                ).toBe(0);
                expect(fontCompilation._queuedWorkerDocumentReplaces.size).toBe(
                    0
                );
            } finally {
                fontCompilation.worker = origWorker;
                fontCompilation.isInitialized = origInit;
                fontCompilation._workerDocCacheState = origDocCacheState;
                fontCompilation.clearQueuedWorkerDocumentReplaces();
            }
        });

        test('sync postMessage throw resets workerDocumentsSeeded and does not poison pendingStoreFontJsonPromise', async () => {
            const { compiler } = createReadyCompiler();
            const cloneErr = new Error('DataCloneError');
            compiler.worker.postMessage
                .mockImplementationOnce(() => {
                    throw cloneErr;
                })
                .mockImplementationOnce((msg) => {
                    Promise.resolve().then(() => {
                        compiler.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: 'storeFontJson',
                                success: true
                            }
                        });
                    });
                });

            await expect(
                compiler.sendMessage({
                    type: 'storeFontJson',
                    babelfontJson: '{"glyphs":[]}'
                })
            ).rejects.toThrow('DataCloneError');

            expect(compiler._storeFontJsonInFlight).toBeNull();

            // Retry with the exact same payload must post again rather than joining the failed promise.
            const retryRes = await compiler.sendMessage({
                type: 'storeFontJson',
                babelfontJson: '{"glyphs":[]}'
            });
            expect(retryRes).toEqual(
                expect.objectContaining({ success: true })
            );

            // Sync throw on seedYdoc must also clear workerDocumentsSeeded / workerLoadedDocumentIds.
            compiler._workerDocCacheState = {
                kind:
                    compiler.workerDocCacheState.kind === 'ready'
                        ? 'ready'
                        : 'mutating',
                epoch: compiler.workerDocCacheState.epoch,
                replaceEpoch: compiler.workerDocCacheState.replaceEpoch,
                seeded: true,
                inFlight: 0,
                queuedMirrors: 0,
                loadedIds: compiler.workerDocCacheState.loadedIds ?? new Set()
            };
            if (compiler._workerDocCacheState.loadedIds) {
                compiler._workerDocCacheState = {
                    ...compiler._workerDocCacheState,
                    loadedIds: new Set(['font-core'])
                };
            }
            compiler.worker.postMessage.mockImplementationOnce(() => {
                throw cloneErr;
            });
            await expect(
                compiler.sendMessage({
                    type: 'seedYdoc',
                    state: new Uint8Array([1, 2, 3, 4])
                })
            ).rejects.toThrow('DataCloneError');
            expect(compiler.hasSeededWorkerDocuments()).toBe(false);
            expect(
                (compiler.workerDocCacheState.loadedIds ?? new Set()).size
            ).toBe(0);
        });
    });

    describe('Items 5 & 7: fontc-worker sentinel reset on error & Protocol 2 typed messages', () => {
        beforeEach(() => {
            jest.resetModules();
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () =>
                require('./__mocks__/babelfontWasmMock')
            );
        });

        afterEach(() => {
            jest.dontMock('../wasm-dist/babelfont_fontc_web.js');
        });

        test('applyYjsUpdate error clears JS closure sentinels so next compile re-primes', async () => {
            const primeSpy = jest.fn(() => 2);
            const compileSpy = jest.fn(() => new Uint8Array([0, 1, 0, 0]));
            const applyYjsSpy = jest.fn(() => {
                throw new Error('rejected update');
            });
            const baseMock = require('./__mocks__/babelfontWasmMock');
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                __esModule: true,
                ...baseMock,
                default: baseMock.default || jest.fn(async () => undefined),
                prime_layout_closure_cache: primeSpy,
                compile_cached_font_from_last_layout_closure: compileSpy,
                apply_yjs_update: applyYjsSpy
            }));
            const originalPostMessage = global.self.postMessage;
            const posted = [];
            global.self.postMessage = jest.fn((msg) => posted.push(msg));
            const errorSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined);

            try {
                require('../js/fontc-worker');
                await global.self.onmessage({ data: { type: 'init', id: 1 } });

                // Prime closure on compile #1
                await global.self.onmessage({
                    data: {
                        type: 'compileEditingCached',
                        id: 2,
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetGlyphs: ['a', 'b'],
                        subsetKey: 'a\u001fb',
                        layoutClosureKey: 'a\u001fb\u001e',
                        fontRevisionKey: '1'
                    }
                });
                expect(primeSpy).toHaveBeenCalledTimes(1);

                // apply_yjs_update throws (Rust calls reset_ydoc_set)
                await global.self.onmessage({
                    data: {
                        type: 'applyYjsUpdate',
                        id: 3,
                        update: new Uint8Array([1, 2]),
                        changedGlyphs: ['a'],
                        invalidateLayoutClosure: false
                    }
                });

                // Subsequent compile for the same subsetKey MUST re-prime because
                // JS sentinels were cleared and epoch bumped on the error.
                await global.self.onmessage({
                    data: {
                        type: 'compileEditingCached',
                        id: 4,
                        babelfontJson: '__incremental_drawing__',
                        options: {},
                        subsetGlyphs: ['a', 'b'],
                        subsetKey: 'a\u001fb',
                        layoutClosureKey: 'a\u001fb\u001e',
                        fontRevisionKey: '2'
                    }
                });
                expect(primeSpy).toHaveBeenCalledTimes(2);
            } finally {
                errorSpy.mockRestore();
                global.self.postMessage = originalPostMessage;
            }
        });

        test('typed message arriving before init auto-initializes and replies with its id', async () => {
            const originalPostMessage = global.self.postMessage;
            const posted = [];
            global.self.postMessage = jest.fn((msg) => posted.push(msg));

            try {
                require('../js/fontc-worker');
                // Do NOT send init first — send clearCache directly with an id.
                await global.self.onmessage({
                    data: { type: 'clearCache', id: 42 }
                });
                expect(posted).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({
                            id: 42,
                            type: 'clearCache',
                            success: true
                        })
                    ])
                );
            } finally {
                global.self.postMessage = originalPostMessage;
            }
        });
    });

    describe('Item 1: FontManager.resetStateForNewFont resets preview revisions and staged overlays', () => {
        test('resets lastAppliedLivePreviewRevision, lastAppliedEditingRevision, pendingFusedPreviewOverlay, and _stagedLinkedPreview', () => {
            const fontManager = require('../js/font-manager').default;
            fontManager.lastAppliedLivePreviewRevision = 420;
            fontManager.lastAppliedEditingRevision = 425;
            fontManager._previewOverlayState = {
                kind: 'fused',
                generation: 1,
                fused: {
                    layerUpdates: [],
                    changedGlyphs: ['a'],
                    nonGlyphChangeHints: [],
                    layerTargets: [],
                    invalidateLayoutClosure: false
                }
            };
            fontManager._stagedLinkedPreview = {
                updates: [],
                stagedAt: 12345
            };

            fontManager.resetStateForNewFont();

            expect(fontManager.lastAppliedLivePreviewRevision).toBe(-1);
            expect(fontManager.lastAppliedEditingRevision).toBe(-1);
            expect(fontManager.previewOverlayState.kind).toBe('none');
            expect(fontManager.hasFusedPreviewOverlay).toBe(false);
            expect(fontManager._stagedLinkedPreview).toBeNull();
        });
    });
});
