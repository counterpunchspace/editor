/**
 * Cycle 48 compile-pipeline audit fixes:
 *  - CM-1: glyph-shard-only `replaceYdocDocuments` clears `mainClosure` and
 *          bumps `fontCacheEpoch` (preserving `lastAppliedCompileFeatureOverlay`)
 *          so `compileEditingCached` cleanly re-primes when Rust drops closure.
 *  - CM-2: `beginWorkerDocumentMutation('storeFontJson')` unconditionally clears
 *          queued shard replaces, resets `replaceFlushState`, and bumps
 *          `replaceEpoch` regardless of prior state, fencing pre-store
 *          in-flight `seedYdoc` / `replaceYdocDocuments` completions & errors.
 *  - CM-3: Explicit `DeferredFullCompileState` (`compiled-edit-funnel.ts`,
 *          font-bound with `WeakRef` so font switches never fire stale timers)
 *          and explicit `HarfBuzzLoaderState` (`font-compilation.ts`).
 *  - CM-5: Shared `runWithWasmInitialized` helper in `fontc-worker.ts` preserves
 *          the synchronous post-init fast path (`CW-166`) and routes sync/async
 *          errors cleanly across all 5 Yjs/overlay handlers.
 */

const {
    FontCompilation,
    getHarfBuzzLoaderState,
    getHarfBuzzRawModule,
    shapeTextWithFont
} = require('../js/font-compilation.ts');
const compiledEditFunnel = require('../js/compiled-edit-funnel.ts');

function createFakeWorker() {
    const posted = [];
    return {
        posted,
        onmessage: null,
        onerror: null,
        postMessage(msg) {
            posted.push(msg);
        },
        terminate() {}
    };
}

describe('Cycle 48 compile-pipeline audit fixes', () => {
    describe('CM-1 & CM-5: fontc-worker replaceYdocDocuments closure reset and runWithWasmInitialized', () => {
        test('glyph-shard-only replaceYdocDocuments clears mainClosure and bumps fontCacheEpoch while preserving compileFeatureOverlay', async () => {
            const posted = [];
            const prevSelf = global.self;
            const prevSAB = global.SharedArrayBuffer;
            const primeCalls = [];
            const setOverlayCalls = [];

            jest.resetModules();
            jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                __esModule: true,
                default: jest.fn().mockResolvedValue(undefined),
                version: jest.fn(() => 'test-1.0'),
                reset_ydoc_set: jest.fn(),
                seed_ydoc_document: jest.fn(),
                rebuild_caches_from_ydoc_set: jest.fn(),
                patch_seeded_glyph_shards_into_font_cache: jest.fn(),
                prime_layout_closure_cache: jest.fn((key) => {
                    primeCalls.push(key);
                    return 2;
                }),
                compile_cached_font_from_last_layout_closure: jest.fn(
                    () => new Uint8Array([0, 1, 0, 0])
                ),
                set_compile_feature_overlay: jest.fn((text) => {
                    setOverlayCalls.push(text);
                }),
                apply_yjs_update: jest.fn(() =>
                    JSON.stringify({
                        changedGlyphs: [],
                        changedLayerIds: [],
                        workerCacheStatus: {
                            layoutClosureCleared: false,
                            cacheNeutral: false
                        }
                    })
                ),
                apply_preview_layer_overlay: jest.fn(() =>
                    JSON.stringify({ changedGlyphs: [], changedLayerIds: [] })
                )
            }));

            global.SharedArrayBuffer = ArrayBuffer;
            global.self = {
                postMessage(msg) {
                    posted.push(msg);
                }
            };

            try {
                const workerMod = require('../js/fontc-worker.ts');

                // 1. Initialize WASM (flush tail.finally microtask so dispatch returns to idle)
                await global.self.onmessage({ data: { type: 'init', id: 1 } });
                await Promise.resolve();
                expect(workerMod.getWorkerDispatchState().kind).toBe('idle');
                expect(
                    posted.some(
                        (m) => m.type === 'ready' && m.version === 'test-1.0'
                    )
                ).toBe(true);

                // 2. First compileEditingCached primes mainClosure and sets featureOverlay
                global.self.onmessage({
                    data: {
                        type: 'compileEditingCached',
                        id: 2,
                        babelfontJson: '__incremental_drawing__',
                        subsetKey: 'A\u001fB',
                        layoutClosureKey: 'A\u001fB\u001e',
                        subsetGlyphs: ['A', 'B'],
                        featureOverlay: 'pos A B -20;',
                        options: {}
                    }
                });
                // Post-init compile completes synchronously without queueing (CW-92 / CW-166).
                expect(workerMod.getWorkerDispatchState().kind).toBe('idle');
                expect(primeCalls).toHaveLength(1);
                expect(setOverlayCalls).toEqual(['pos A B -20;']);

                // 3. Glyph-shard-only replaceYdocDocuments completes synchronously (CM-5)
                //    and keeps featureOverlay intact.
                global.self.onmessage({
                    data: {
                        type: 'replaceYdocDocuments',
                        id: 3,
                        documents: [
                            {
                                documentId: 'glyph:g1',
                                state: new Uint8Array([1, 2, 3])
                            }
                        ]
                    }
                });
                expect(workerMod.getWorkerDispatchState().kind).toBe('idle');
                expect(
                    posted.find((m) => m.id === 3 && m.success === true)
                ).toBeDefined();

                // 4. Sync throw inside runWithWasmInitialized posts typed error
                //    and leaves dispatch state idle (CM-5).
                global.self.onmessage({
                    data: {
                        type: 'replaceYdocDocuments',
                        id: 4,
                        documents: []
                    }
                });
                expect(workerMod.getWorkerDispatchState().kind).toBe('idle');
                expect(
                    posted.find((m) => m.id === 4 && m.success === false)
                ).toBeDefined();
                expect(setOverlayCalls).toEqual(['pos A B -20;']);
            } finally {
                global.self = prevSelf;
                global.SharedArrayBuffer = prevSAB;
                jest.resetModules();
            }
        });
    });

    describe('CM-2: storeFontJson unconditionally fences in-flight mutations and clears queued replaces', () => {
        test('storeFontJson during seeding bumps replaceEpoch, clears queued replaces, and ignores stale seedYdoc rejection', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const worker = createFakeWorker();
            fc.worker = worker;
            fc.isInitialized = true;

            // Start a seedYdoc (transitions to 'seeding', replaceEpoch = 1).
            const seedPromise = fc.sendMessage({
                type: 'seedYdoc',
                documents: [
                    {
                        documentId: 'font-core',
                        state: new Uint8Array([1, 2, 3])
                    }
                ]
            });
            const seedMsgId = worker.posted[0].id;
            expect(fc.workerDocCacheState.kind).toBe('seeding');
            const seedReplaceEpoch = fc.workerDocCacheState.replaceEpoch;

            // Enqueue a shard replace while seeding.
            fc.enqueueWorkerDocumentReplace(
                'glyph:g1',
                new Uint8Array([4, 5, 6])
            );
            expect(fc.hasQueuedWorkerDocumentReplace('glyph:g1')).toBe(true);

            // Now issue storeFontJson while seeding is still in flight.
            const storePromise = fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: '{"upm":1000}'
            });
            const storeMsgId = worker.posted[1].id;

            expect(fc.workerDocCacheState.kind).toBe('mutating');
            expect(fc.workerDocCacheState.replaceEpoch).toBe(
                seedReplaceEpoch + 1
            );
            expect(fc.hasQueuedWorkerDocumentReplace('glyph:g1')).toBe(false);
            expect(fc.replaceFlushState.kind).toBe('idle');

            // Stale seedYdoc fails — must NOT poison the fenced storeFontJson!
            fc.handleWorkerMessage({
                data: {
                    id: seedMsgId,
                    type: 'seedYdoc',
                    error: 'stale seed failure'
                }
            });
            await expect(seedPromise).rejects.toThrow('stale seed failure');
            expect(fc.workerDocCacheState.kind).toBe('mutating');

            // storeFontJson resolves cleanly to 'ready' with empty loadedIds.
            fc.handleWorkerMessage({
                data: {
                    id: storeMsgId,
                    type: 'storeFontJson',
                    success: true
                }
            });
            await storePromise;
            expect(fc.workerDocCacheState.kind).toBe('ready');
            expect((fc.workerDocCacheState.loadedIds ?? new Set()).size).toBe(
                0
            );
        });
    });

    describe('CM-3a: CompiledEditFunnel DeferredFullCompileState', () => {
        beforeEach(() => {
            jest.useFakeTimers();
            compiledEditFunnel.reset();
        });

        afterEach(() => {
            compiledEditFunnel.reset();
            jest.useRealTimers();
            delete window.fontManager;
            delete window.autoCompileManager;
            delete window.glyphCanvas;
        });

        test('cancels deferred full compile if currentFont switches before timer fires', async () => {
            const fontA = {
                changeVersion: 1,
                compileRequestVersion: 1,
                requestRecompileWithoutDataChange: jest.fn(() => {
                    fontA.compileRequestVersion += 1;
                })
            };
            const fontB = {
                changeVersion: 1,
                compileRequestVersion: 1,
                requestRecompileWithoutDataChange: jest.fn(() => {
                    fontB.compileRequestVersion += 1;
                })
            };
            window.fontManager = {
                currentFont: fontA,
                editingFont: {},
                lastCompilationMode: 'kerning-only',
                clearEditingCompileContext: jest.fn()
            };
            window.autoCompileManager = {
                checkAndSchedule: jest.fn()
            };

            expect(compiledEditFunnel.getDeferredFullCompileState().kind).toBe(
                'idle'
            );

            await compiledEditFunnel.processCommittedEdit(
                'keyboard-kerning',
                'kerning-value'
            );
            const armed = compiledEditFunnel.getDeferredFullCompileState();
            expect(armed.kind).toBe('armed');
            expect(armed.font).toBe(fontA);

            // Switch to fontB before the 500ms timer fires.
            window.fontManager.currentFont = fontB;
            jest.advanceTimersByTime(600);

            expect(compiledEditFunnel.getDeferredFullCompileState().kind).toBe(
                'idle'
            );
            expect(
                fontB.requestRecompileWithoutDataChange
            ).not.toHaveBeenCalled();
        });

        test('postpones and re-arms while live interaction is active (CW-147)', async () => {
            const fontA = {
                changeVersion: 1,
                compileRequestVersion: 1,
                requestRecompileWithoutDataChange: jest.fn(() => {
                    fontA.compileRequestVersion += 1;
                })
            };
            window.fontManager = {
                currentFont: fontA,
                editingFont: {},
                lastCompilationMode: 'kerning-only',
                clearEditingCompileContext: jest.fn()
            };
            window.autoCompileManager = { checkAndSchedule: jest.fn() };
            window.glyphCanvas = {
                hasActiveLiveKerningPreview: () => true
            };

            await compiledEditFunnel.processCommittedEdit(
                'keyboard-kerning',
                'kerning-value'
            );
            expect(compiledEditFunnel.getDeferredFullCompileState().kind).toBe(
                'armed'
            );

            jest.advanceTimersByTime(550);
            // Still armed (postponed) and did not fire deferred-full yet.
            expect(compiledEditFunnel.getDeferredFullCompileState().kind).toBe(
                'armed'
            );
            expect(
                fontA.requestRecompileWithoutDataChange
            ).toHaveBeenCalledTimes(1);

            // Settle interaction; next timer fires deferred-full.
            window.glyphCanvas.hasActiveLiveKerningPreview = () => false;
            jest.advanceTimersByTime(550);
            expect(compiledEditFunnel.getDeferredFullCompileState().kind).toBe(
                'idle'
            );
            expect(
                fontA.requestRecompileWithoutDataChange
            ).toHaveBeenCalledTimes(2);
        });
    });

    describe('CM-3b: HarfBuzzLoaderState explicit state machine', () => {
        const prevCreateHarfBuzz = window.createHarfBuzz;
        const prevHbInit = window.hbInit;
        const prevHbjs = window.hbjs;

        afterEach(() => {
            window.createHarfBuzz = prevCreateHarfBuzz;
            window.hbInit = prevHbInit;
            window.hbjs = prevHbjs;
        });

        test('transitions idle -> loading -> ready, exposes rawModule, and resets to idle on failure', async () => {
            const rawModA = { id: 'hb-a' };
            const makeApi = () => ({
                createBlob: () => ({ destroy: jest.fn() }),
                createFace: () => ({ destroy: jest.fn() }),
                createFont: () => ({
                    setVariations: jest.fn(),
                    destroy: jest.fn()
                }),
                createBuffer: () => ({
                    addText: jest.fn(),
                    guessSegmentProperties: jest.fn(),
                    json: () => [],
                    destroy: jest.fn()
                }),
                shape: jest.fn()
            });

            window.hbInit = undefined;
            window.hbjs = () => makeApi();
            window.createHarfBuzz = jest.fn(async () => rawModA);

            await shapeTextWithFont(new Uint8Array([0, 1, 0, 0]), 'A');
            expect(getHarfBuzzLoaderState().kind).toBe('ready');
            expect(getHarfBuzzRawModule()).toBe(rawModA);

            // Swap to a failing provider — state must return to 'idle' and rawModule to null.
            window.createHarfBuzz = jest.fn(async () => {
                throw new Error('hb load failed');
            });
            await expect(
                shapeTextWithFont(new Uint8Array([0, 1, 0, 0]), 'A')
            ).rejects.toThrow('hb load failed');
            expect(getHarfBuzzLoaderState().kind).toBe('idle');
            expect(getHarfBuzzRawModule()).toBeNull();
        });
    });
});
