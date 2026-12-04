/**
 * Cycle 47 compile-pipeline audit fixes:
 *  - CM-1: `trackWorkerDocumentSync` attaches `WorkerDocSyncChainState`
 *          completion transitions to `nextTail` (strict FIFO) and gates
 *          `remaining === 0` on `cur.tail === nextTail`, so out-of-order
 *          settlement (slow-resolve P1 + fast-reject P2) never erases tail failure.
 *  - CM-3: `fontc-worker.ts` skips `resetPreviewOverlaySentinels()` on
 *          `applyYjsUpdate` ONLY when `workerCacheStatus.cacheNeutral === true`.
 *  - CM-5: `compile-filter-host.ts` models plugin discovery with explicit
 *          `CompileFilterDiscoveryState` (`idle` | `discovering` | `ready`)
 *          and `ensureCompileFiltersDiscovered()`, joining concurrent calls
 *          and avoiding repeated Python discovery when zero plugins are installed.
 */

const { FontCompilation } = require('../js/font-compilation.ts');

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('Cycle 47 compile-pipeline audit fixes', () => {
    describe('CM-1: trackWorkerDocumentSync FIFO chain settlement', () => {
        test('slow-resolve P1 + fast-reject P2 preserves failed tail state and rejects awaitWorkerDocumentSync', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const p1 = deferred();
            const p2 = deferred();

            fc.trackWorkerDocumentSync(p1.promise);
            fc.trackWorkerDocumentSync(p2.promise);

            expect(fc.docSyncChainState.kind).toBe('syncing');
            expect(
                fc.docSyncChainState.kind === 'syncing'
                    ? fc.docSyncChainState.pendingCount
                    : 0
            ).toBe(2);

            // P2 rejects BEFORE P1 resolves.
            const boom = new Error('P2 sync failed');
            p2.reject(boom);
            // Swallow direct rejection of p2.promise in test.
            await p2.promise.catch(() => undefined);
            // Flush microtasks so P2's settledNext runs while P1 is still pending.
            await Promise.resolve();
            await Promise.resolve();

            // Chain is still syncing because P1 hasn't settled yet.
            expect(fc.docSyncChainState.kind).toBe('syncing');

            // Now P1 resolves; awaiting the sync chain must surface P2's rejection
            // and leave docSyncChainState latched in 'failed' (never erased to 'idle').
            p1.resolve(undefined);
            await expect(fc.awaitWorkerDocumentSync()).rejects.toThrow(
                'P2 sync failed'
            );
            expect(fc.docSyncChainState.kind).toBe('failed');
            await expect(fc.awaitWorkerDocumentSync()).rejects.toThrow(
                'P2 sync failed'
            );
        });

        test('slow-reject P1 + fast-resolve P2 settles to idle when newer tail succeeds', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const p1 = deferred();
            const p2 = deferred();

            fc.trackWorkerDocumentSync(p1.promise);
            fc.trackWorkerDocumentSync(p2.promise);

            // P2 resolves BEFORE P1 rejects.
            p2.resolve(undefined);
            await Promise.resolve();
            await Promise.resolve();

            expect(fc.docSyncChainState.kind).toBe('syncing');

            p1.reject(new Error('P1 transient failure'));
            await p1.promise.catch(() => undefined);
            await expect(fc.awaitWorkerDocumentSync()).resolves.toBeUndefined();
            expect(fc.docSyncChainState.kind).toBe('idle');
        });
    });

    describe('CM-3: fontc-worker preserves preview sentinels on cacheNeutral applyYjsUpdate only', () => {
        test('preserves previewClosure and staged drawing overlay on cacheNeutral=true, clears on cacheNeutral=false', async () => {
            const posted = [];
            const origPostMessage = global.self?.postMessage;
            const origOnMessage = global.self?.onmessage;
            const origSAB = global.SharedArrayBuffer;

            if (typeof global.SharedArrayBuffer === 'undefined') {
                global.SharedArrayBuffer = ArrayBuffer;
            }
            global.self.postMessage = (msg) => {
                posted.push(msg);
            };

            const mockApplyYjsUpdate = jest.fn();
            const mockApplyPreviewLayerOverlay = jest.fn(() =>
                JSON.stringify({
                    changedGlyphs: ['a'],
                    changedLayerIds: ['l0']
                })
            );
            const mockPrimePreview = jest.fn(() => 2);
            const mockCompilePreview = jest.fn(
                () => new Uint8Array([0, 1, 0, 0])
            );
            const mockSetCompileFeatureOverlay = jest.fn();

            try {
                jest.isolateModules(() => {
                    jest.doMock('../wasm-dist/babelfont_fontc_web.js', () => ({
                        __esModule: true,
                        default: jest.fn(async () => undefined),
                        version: jest.fn(() => 'test-1.0'),
                        apply_yjs_update: mockApplyYjsUpdate,
                        apply_preview_layer_overlay:
                            mockApplyPreviewLayerOverlay,
                        clear_preview_layer_overlay: jest.fn(),
                        set_preview_kerning_overlay: jest.fn(() =>
                            JSON.stringify({ count: 0 })
                        ),
                        clear_preview_kerning_overlay: jest.fn(),
                        prime_preview_layout_closure_cache: mockPrimePreview,
                        adopt_preview_layout_closure_from_last: jest.fn(
                            () => false
                        ),
                        compile_preview_cached_font_from_last_layout_closure:
                            mockCompilePreview,
                        set_compile_feature_overlay:
                            mockSetCompileFeatureOverlay,
                        reset_ydoc_set: jest.fn()
                    }));

                    require('../js/fontc-worker.ts');
                });

                // 1. Initialize worker.
                await global.self.onmessage({ data: { type: 'init', id: 1 } });

                // 2. Stage a preview drawing overlay and prime preview closure.
                await global.self.onmessage({
                    data: {
                        type: 'previewOverlayAndCompile',
                        id: 2,
                        overlayLayers: {
                            layerUpdates: [
                                { glyphName: 'a', layerId: 'l0', layerData: {} }
                            ],
                            changedGlyphs: ['a'],
                            layerTargets: [{ glyphName: 'a', layerId: 'l0' }],
                            invalidateLayoutClosure: false
                        },
                        compileRequest: {
                            babelfontJson: '__incremental_drawing__',
                            options: {},
                            subsetKey: 'a',
                            layoutClosureKey: 'a\u001e',
                            subsetGlyphs: ['a'],
                            fontRevisionKey: 'rev-1',
                            _compileSource: 'mouse-drag'
                        }
                    }
                });
                expect(mockPrimePreview).toHaveBeenCalledTimes(1);

                // 3. Apply a cache-neutral Yjs update: previewClosure must NOT be cleared.
                mockApplyYjsUpdate.mockReturnValueOnce(
                    JSON.stringify({
                        changedGlyphs: [],
                        changedLayerIds: [],
                        workerCacheStatus: {
                            coherent: true,
                            layoutClosureCleared: false,
                            cacheNeutral: true
                        }
                    })
                );
                await global.self.onmessage({
                    data: {
                        type: 'applyYjsUpdate',
                        id: 3,
                        update: new Uint8Array([0, 0]),
                        changedGlyphs: [],
                        nonGlyphChangeHints: ['cache-neutral'],
                        invalidateLayoutClosure: false
                    }
                });

                // Next preview compile with same subsetKey reuses previewClosure (no re-prime).
                await global.self.onmessage({
                    data: {
                        type: 'previewOverlayAndCompile',
                        id: 4,
                        overlayLayers: {
                            layerUpdates: [
                                { glyphName: 'a', layerId: 'l0', layerData: {} }
                            ],
                            changedGlyphs: ['a'],
                            layerTargets: [{ glyphName: 'a', layerId: 'l0' }],
                            invalidateLayoutClosure: false
                        },
                        compileRequest: {
                            babelfontJson: '__incremental_drawing__',
                            options: {},
                            subsetKey: 'a',
                            layoutClosureKey: 'a\u001e',
                            subsetGlyphs: ['a'],
                            fontRevisionKey: 'rev-1',
                            _compileSource: 'mouse-drag'
                        }
                    }
                });
                expect(mockPrimePreview).toHaveBeenCalledTimes(1);

                // 4. Apply a non-cache-neutral Yjs update: previewClosure MUST be cleared.
                mockApplyYjsUpdate.mockReturnValueOnce(
                    JSON.stringify({
                        changedGlyphs: ['a'],
                        changedLayerIds: ['l0'],
                        workerCacheStatus: {
                            coherent: true,
                            layoutClosureCleared: false,
                            cacheNeutral: false
                        }
                    })
                );
                await global.self.onmessage({
                    data: {
                        type: 'applyYjsUpdate',
                        id: 5,
                        update: new Uint8Array([0, 0]),
                        changedGlyphs: ['a'],
                        layerTargets: [{ glyphName: 'a', layerId: 'l0' }],
                        invalidateLayoutClosure: false
                    }
                });

                // Next preview compile must re-prime previewClosure because it was cleared.
                await global.self.onmessage({
                    data: {
                        type: 'previewOverlayAndCompile',
                        id: 6,
                        overlayLayers: {
                            layerUpdates: [
                                { glyphName: 'a', layerId: 'l0', layerData: {} }
                            ],
                            changedGlyphs: ['a'],
                            layerTargets: [{ glyphName: 'a', layerId: 'l0' }],
                            invalidateLayoutClosure: false
                        },
                        compileRequest: {
                            babelfontJson: '__incremental_drawing__',
                            options: {},
                            subsetKey: 'a',
                            layoutClosureKey: 'a\u001e',
                            subsetGlyphs: ['a'],
                            fontRevisionKey: 'rev-2',
                            _compileSource: 'mouse-drag'
                        }
                    }
                });
                expect(mockPrimePreview).toHaveBeenCalledTimes(2);
            } finally {
                global.self.postMessage = origPostMessage;
                global.self.onmessage = origOnMessage;
                global.SharedArrayBuffer = origSAB;
            }
        });
    });

    describe('CM-5: CompileFilterDiscoveryState explicit state machine', () => {
        test('concurrent discovery calls join a single Python call and zero-plugin result stays ready without repeating', async () => {
            let discoverCalls = 0;
            let registeredEvents = 0;
            const onRegistered = () => {
                registeredEvents += 1;
            };
            window.addEventListener('compilefiltersregistered', onRegistered);

            const gate = deferred();
            window.pyodide = {
                globals: {
                    has: (name) =>
                        name === '_cp_compile_filters_discover' ||
                        name === '_cp_compile_filters_run'
                },
                runPythonAsync: jest.fn(async (code) => {
                    if (code.startsWith('_cp_compile_filters_discover')) {
                        discoverCalls += 1;
                        return await gate.promise;
                    }
                    return JSON.stringify({ drawings: {}, features: '' });
                })
            };

            try {
                let host;
                jest.isolateModules(() => {
                    host = require('../js/compile-filter-host.ts');
                });

                expect(host.getCompileFilterDiscoveryState().kind).toBe('idle');

                // Fire two concurrent ensureCompileFiltersDiscovered calls before ready.
                const first = host.ensureCompileFiltersDiscovered();
                const second = host.ensureCompileFiltersDiscovered();
                expect(host.getCompileFilterDiscoveryState().kind).toBe(
                    'discovering'
                );

                // Resolve with zero plugins installed.
                gate.resolve(JSON.stringify([]));
                const [r1, r2] = await Promise.all([first, second]);
                expect(r1).toEqual([]);
                expect(r2).toEqual([]);
                expect(discoverCalls).toBe(1);
                expect(registeredEvents).toBe(1);
                expect(host.getCompileFilterDiscoveryState()).toEqual({
                    kind: 'ready',
                    filters: []
                });

                // Subsequent ensureCompileFiltersDiscovered and prepareCompileFilters must NOT re-run Python discovery.
                const third = await host.ensureCompileFiltersDiscovered();
                expect(third).toEqual([]);
                expect(discoverCalls).toBe(1);

                window.currentFontModel = {
                    format_specific: {
                        'com.counterpunch.compile-filters': [
                            { id: 'de.yanone.harakat', active: true }
                        ]
                    },
                    glyphs: []
                };
                const prep = await host.prepareCompileFilters(['a']);
                expect(prep).toEqual({ drawingUpdates: [], features: '' });
                expect(discoverCalls).toBe(1);

                // Explicit discoverCompileFilters() still refreshes from ready state.
                window.pyodide.runPythonAsync.mockImplementationOnce(
                    async () => {
                        discoverCalls += 1;
                        return JSON.stringify([
                            {
                                id: 'de.yanone.harakat',
                                name: 'Harakat',
                                description: '',
                                hasDrawing: false,
                                hasPropagated: false,
                                hasFont: true,
                                hasSetup: false,
                                hasTakedown: false,
                                hasGuide: false
                            }
                        ]);
                    }
                );
                const refreshed = await host.discoverCompileFilters();
                expect(discoverCalls).toBe(2);
                expect(refreshed).toHaveLength(1);
                expect(refreshed[0].id).toBe('de.yanone.harakat');
                expect(registeredEvents).toBe(2);
            } finally {
                window.removeEventListener(
                    'compilefiltersregistered',
                    onRegistered
                );
                delete window.pyodide;
                delete window.currentFontModel;
            }
        });
    });
});
