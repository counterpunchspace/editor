import { FontCompilation } from '../js/font-compilation';
import {
    getCompileFilterCacheState,
    invalidateCompileFilterCache,
    prepareCompileFilters
} from '../js/compile-filter-host';

describe('Cycle 43 compile pipeline audit fixes', () => {
    describe('CM-2: Epoch-fenced ReplaceFlushState in FontCompilation', () => {
        test('stale pre-seed replace flush failure does not reject post-seed compile or block new-epoch flushes', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const posted = [];
            let rejectFirstReplace = null;

            const mockWorker = {
                postMessage: jest.fn((message) => {
                    posted.push(message);
                    if (
                        message.type === 'replaceYdocDocuments' &&
                        rejectFirstReplace === null
                    ) {
                        rejectFirstReplace = () => {
                            fc.handleWorkerMessage({
                                data: {
                                    id: message.id,
                                    type: 'replaceYdocDocuments',
                                    error: 'stale pre-seed shard error'
                                }
                            });
                        };
                        return;
                    }
                    if (
                        message.type === 'seedYdoc' ||
                        message.type === 'replaceYdocDocuments'
                    ) {
                        queueMicrotask(() => {
                            fc.handleWorkerMessage({
                                data: {
                                    id: message.id,
                                    type: message.type,
                                    success: true
                                }
                            });
                        });
                    }
                }),
                terminate: jest.fn(),
                onmessage: null,
                onerror: null
            };

            fc.worker = mockWorker;
            fc.isInitialized = true;

            // Seed initial document set so worker is ready.
            await fc.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) }
            ]);
            expect(fc.replaceFlushState.kind).toBe('idle');

            // Schedule a replace in epoch 1 and let its microtask chain post to worker.
            fc.scheduleReplaceWorkerDocument(
                'glyph:stale',
                new Uint8Array([4, 5, 6])
            );
            for (let i = 0; i < 10 && rejectFirstReplace === null; i += 1) {
                await Promise.resolve();
            }
            expect(fc.replaceFlushState.kind).toBe('flushing');
            expect(rejectFirstReplace).not.toBeNull();

            // Re-seed in a new replaceEpoch while the old flush is still in flight.
            await fc.seedWorkerDocumentSet([
                { documentId: 'font-core', bytes: new Uint8Array([7, 8, 9]) }
            ]);
            expect(fc.replaceFlushState.kind).toBe('idle');

            // Schedule a new-epoch replace while the old flush is STILL unresolved.
            fc.scheduleReplaceWorkerDocument(
                'glyph:fresh',
                new Uint8Array([10, 11, 12])
            );
            expect(fc.replaceFlushState.kind).toBe('flushing');
            const freshFlushPromise =
                fc.replaceFlushState.kind === 'flushing'
                    ? fc.replaceFlushState.promise
                    : null;

            // Fail the stale pre-seed replace now; it must NOT poison the new epoch
            // or clobber the fresh flush state.
            rejectFirstReplace();
            await Promise.resolve();
            await Promise.resolve();

            // New-epoch compile readiness must succeed cleanly.
            await expect(
                fc.awaitWorkerDocumentReadyForCompile()
            ).resolves.toBeUndefined();
            await freshFlushPromise;
            expect(fc.workerDocCacheState.kind).toBe('ready');
            expect(fc.workerHoldsDocument('glyph:fresh')).toBe(true);
            expect(fc.workerHoldsDocument('glyph:stale')).toBe(false);
        });
    });

    describe('CM-3: WorkerRuntimeState recovery after handleWorkerError', () => {
        test('handleWorkerError terminates dead worker, transitions to failed, and allows re-initialization', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            const terminate = jest.fn();
            const crashedWorker = {
                postMessage: jest.fn(),
                terminate,
                onmessage: jest.fn(),
                onerror: jest.fn()
            };

            fc.worker = crashedWorker;
            fc.isInitialized = true;
            expect(fc.workerRuntimeState.kind).toBe('ready');

            const pendingPromise = fc.sendMessage({ type: 'compileCached' });
            fc.handleWorkerError({ message: 'WASM trap' });

            await expect(pendingPromise).rejects.toThrow(
                /Font compilation worker error: WASM trap/
            );
            expect(terminate).toHaveBeenCalledTimes(1);
            expect(crashedWorker.onmessage).toBeNull();
            expect(crashedWorker.onerror).toBeNull();
            expect(fc.workerRuntimeState.kind).toBe('failed');
            expect(fc.isInitialized).toBe(false);
            expect(fc.worker).toBeNull();

            // Next initialize() must attempt to spawn a fresh worker instead of
            // returning early on stale isInitialized === true.
            const originalWorker = globalThis.Worker;
            const originalSab = globalThis.SharedArrayBuffer;
            const spawnedWorkers = [];
            try {
                globalThis.SharedArrayBuffer = function MockSAB() {};
                globalThis.Worker = class MockWorker {
                    constructor() {
                        this.listeners = new Map();
                        this.onmessage = null;
                        this.onerror = null;
                        spawnedWorkers.push(this);
                    }
                    addEventListener(type, fn) {
                        const list = this.listeners.get(type) || [];
                        list.push(fn);
                        this.listeners.set(type, list);
                    }
                    removeEventListener(type, fn) {
                        const list = this.listeners.get(type) || [];
                        this.listeners.set(
                            type,
                            list.filter((item) => item !== fn)
                        );
                    }
                    postMessage() {
                        queueMicrotask(() => {
                            for (const fn of this.listeners.get('message') ||
                                []) {
                                fn({ data: { ready: true } });
                            }
                        });
                    }
                    terminate() {}
                };

                const reinitOk = await fc.initialize();
                expect(reinitOk).toBe(true);
                expect(spawnedWorkers).toHaveLength(1);
                expect(fc.workerRuntimeState.kind).toBe('ready');
                expect(fc.isInitialized).toBe(true);
                expect(fc.worker).toBe(spawnedWorkers[0]);
            } finally {
                globalThis.Worker = originalWorker;
                globalThis.SharedArrayBuffer = originalSab;
            }
        });
    });

    describe('CM-4: Epoch-versioned CompileFilterCacheState in compile-filter-host', () => {
        test('invalidation during in-flight Python filter run prevents stale cache write', async () => {
            const prevFontModel = window.currentFontModel;
            const prevPyodide = window.pyodide;
            const prevRuntime = window.pyodideRuntime;

            let resolveFirstRun = null;
            let runCount = 0;

            try {
                invalidateCompileFilterCache();
                window.currentFontModel = {
                    upm: 1000,
                    stations: [{ id: 'm01', name: 'Regular', location: {} }],
                    axes: [],
                    features: {},
                    format_specific: {
                        'com.counterpunch.compile-filters': [
                            { id: 'test.font-only', active: true }
                        ]
                    },
                    glyphs: [
                        {
                            name: 'a',
                            exported: true,
                            codepoints: [97],
                            drawings: [
                                {
                                    id: 'l1',
                                    station: {
                                        type: 'DefaultForMaster',
                                        master: 'm01'
                                    },
                                    anchors: []
                                }
                            ]
                        }
                    ]
                };

                const mockPython = {
                    globals: {
                        has: (name) =>
                            name === '_cp_compile_filters_discover' ||
                            name === '_cp_compile_filters_run'
                    },
                    runPythonAsync: jest.fn(async (code) => {
                        if (code.includes('_cp_compile_filters_discover')) {
                            return JSON.stringify([
                                {
                                    id: 'test.font-only',
                                    name: 'Test Font Filter',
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
                        runCount += 1;
                        if (runCount === 1) {
                            return await new Promise((resolve) => {
                                resolveFirstRun = () =>
                                    resolve(
                                        JSON.stringify({
                                            drawings: {},
                                            features: 'feature stale {}'
                                        })
                                    );
                            });
                        }
                        return JSON.stringify({
                            drawings: {},
                            features: 'feature fresh {}'
                        });
                    })
                };
                window.pyodide = mockPython;
                window.pyodideRuntime = null;

                const firstPromise = prepareCompileFilters(['a']);
                // Wait until _cp_compile_filters_run #1 is suspended.
                for (let i = 0; i < 10 && !resolveFirstRun; i += 1) {
                    await Promise.resolve();
                }
                expect(resolveFirstRun).not.toBeNull();

                // Invalidate while the first run is still in flight.
                invalidateCompileFilterCache();
                const epochAfterInvalidate = getCompileFilterCacheState().epoch;
                expect(getCompileFilterCacheState().kind).toBe('empty');

                // Resolve the stale first run — it must NOT repopulate the cache.
                resolveFirstRun();
                const firstResult = await firstPromise;
                expect(firstResult.features).toBe('feature stale {}');
                expect(getCompileFilterCacheState().kind).toBe('empty');
                expect(getCompileFilterCacheState().epoch).toBe(
                    epochAfterInvalidate
                );

                // Second call must re-run Python and cache the fresh result.
                const secondResult = await prepareCompileFilters(['a']);
                expect(secondResult.features).toBe('feature fresh {}');
                expect(runCount).toBe(2);
                expect(getCompileFilterCacheState().kind).toBe('warm');

                // Third call with identical input hits the warm cache.
                const thirdResult = await prepareCompileFilters(['a']);
                expect(thirdResult.features).toBe('feature fresh {}');
                expect(runCount).toBe(2);
            } finally {
                invalidateCompileFilterCache();
                window.currentFontModel = prevFontModel;
                window.pyodide = prevPyodide;
                window.pyodideRuntime = prevRuntime;
            }
        });
    });
});
