/**
 * Cycle 54 compile-pipeline audit tests:
 *  - CM-1: prepareCompileFilters bypasses changeVersion shortcut during live preview
 *  - CM-2: WorkerPreviewOverlayState explicit discriminated union transitions
 *  - FG-3: awaitWorkerDocumentSync / awaitWorkerCacheUpdate drain chained tails
 */

jest.mock('../wasm-dist/babelfont_fontc_web.js', () => ({
    __esModule: true,
    default: jest.fn()
}));

const {
    prepareCompileFilters,
    invalidateCompileFilterCache
} = require('../js/compile-filter-host');
const { transitionWorkerPreviewOverlayState } = require('../js/fontc-worker');
const { FontCompilation } = require('../js/font-compilation');
const fontManager = require('../js/font-manager').default;

describe('Cycle 54 compile-pipeline fixes (CM-1, CM-2, FG-3)', () => {
    describe('CM-1: prepareCompileFilters live preview bypasses changeVersion shortcut', () => {
        const originalFontModel = window.currentFontModel;
        const originalFontManager = window.fontManager;
        const originalPyodide = window.pyodide;
        const originalGlyphCanvas = window.glyphCanvas;

        afterEach(() => {
            window.currentFontModel = originalFontModel;
            window.fontManager = originalFontManager;
            window.pyodide = originalPyodide;
            window.glyphCanvas = originalGlyphCanvas;
            invalidateCompileFilterCache();
        });

        test('recomputes via featureKeyHash when live anchor moves without incrementing changeVersion', async () => {
            let pyRunCount = 0;
            const anchor = { name: 'top', x: 250, y: 700 };
            const fontModel = {
                upm: 1000,
                stations: [{ id: 'm0', name: 'Regular', location: {} }],
                axes: [],
                features: { features: [] },
                format_specific: {
                    'com.counterpunch.compile-filters': [
                        { id: 'de.yanone.harakat', active: true }
                    ]
                },
                glyphs: [
                    {
                        name: 'beh-ar',
                        exported: true,
                        category: 'Base',
                        codepoints: [0x0628],
                        drawings: [
                            {
                                id: 'm0',
                                is_background: false,
                                station: {
                                    type: 'DefaultForMaster',
                                    master: 'm0'
                                },
                                anchors: [anchor]
                            }
                        ]
                    }
                ]
            };

            window.currentFontModel = fontModel;
            window.fontManager = {
                currentFont: {
                    fontModel,
                    documentState: { changeVersion: 7 }
                }
            };
            window.glyphCanvas = undefined;
            window.pyodide = {
                globals: {
                    has: (name) =>
                        name === '_cp_compile_filters_run' ||
                        name === '_cp_compile_filters_discover'
                },
                runPythonAsync: jest.fn(async (code) => {
                    if (code.includes('_cp_compile_filters_discover')) {
                        return JSON.stringify([
                            {
                                id: 'de.yanone.harakat',
                                name: 'Harakat',
                                description: 'Arabic mark positioning',
                                hasDrawing: false,
                                hasPropagated: false,
                                hasFont: true,
                                hasSetup: false,
                                hasTakedown: false,
                                hasGuide: false
                            }
                        ]);
                    }
                    pyRunCount += 1;
                    return JSON.stringify({
                        drawings: {},
                        features: `# y=${anchor.y}`
                    });
                })
            };

            // 1. Committed compile populates changeVersion + featureKeyHash cache.
            const first = await prepareCompileFilters(['beh-ar']);
            expect(first.features).toBe('# y=700');
            expect(pyRunCount).toBe(1);

            // 2. Repeated committed compile at same changeVersion hits O(1) fast path.
            const second = await prepareCompileFilters(['beh-ar']);
            expect(second.features).toBe('# y=700');
            expect(pyRunCount).toBe(1);

            // 3. Live drag mutates anchor in-memory while changeVersion stays 7.
            //    With bypassChangeVersionCache, featureKeyHash detects the live change.
            anchor.y = 740;
            const liveMoved = await prepareCompileFilters(['beh-ar'], {
                bypassChangeVersionCache: true
            });
            expect(liveMoved.features).toBe('# y=740');
            expect(pyRunCount).toBe(2);

            // 4. Live preview bypasses cache so Contract 3 runs against live model state.
            const liveSame = await prepareCompileFilters(['beh-ar'], {
                bypassChangeVersionCache: true
            });
            expect(liveSame.features).toBe('# y=740');
            expect(pyRunCount).toBe(3);
        });
    });

    describe('CM-2: WorkerPreviewOverlayState transitions', () => {
        test('tracks drawing, kerning, both, and idle lanes cleanly', () => {
            let state = { kind: 'idle', closure: null };

            state = transitionWorkerPreviewOverlayState(state, {
                type: 'stage',
                lane: 'drawing'
            });
            expect(state).toEqual({
                kind: 'staged',
                lanes: 'drawing',
                closure: null
            });

            const closure = { baseSubsetKey: '1:A', closureGlyphCount: 2 };
            state = transitionWorkerPreviewOverlayState(state, {
                type: 'set-closure',
                closure
            });
            expect(state).toEqual({
                kind: 'staged',
                lanes: 'drawing',
                closure
            });

            state = transitionWorkerPreviewOverlayState(state, {
                type: 'stage',
                lane: 'kerning'
            });
            expect(state).toEqual({
                kind: 'staged',
                lanes: 'both',
                closure
            });

            state = transitionWorkerPreviewOverlayState(state, {
                type: 'clear-lane',
                lane: 'drawing'
            });
            expect(state).toEqual({
                kind: 'staged',
                lanes: 'kerning',
                closure
            });

            state = transitionWorkerPreviewOverlayState(state, {
                type: 'clear-lane',
                lane: 'kerning'
            });
            expect(state).toEqual({ kind: 'idle', closure });

            state = transitionWorkerPreviewOverlayState(state, {
                type: 'reset'
            });
            expect(state).toEqual({ kind: 'idle', closure: null });
        });
    });

    describe('FG-3: awaitWorkerDocumentSync & awaitWorkerCacheUpdate drain chained tails', () => {
        test('awaitWorkerDocumentSync drains a second sync chained while awaiting the first', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            let resolveFirst;
            let resolveSecond;
            const p1 = new Promise((r) => {
                resolveFirst = r;
            });
            const p2 = new Promise((r) => {
                resolveSecond = r;
            });

            fc.trackWorkerDocumentSync(p1);
            let done = false;
            const waiter = fc.awaitWorkerDocumentSync().then(() => {
                done = true;
            });

            // Chain a second sync before the first settles.
            fc.trackWorkerDocumentSync(p2);
            resolveFirst();
            await Promise.resolve();
            await Promise.resolve();
            expect(done).toBe(false);

            resolveSecond();
            await waiter;
            expect(done).toBe(true);
            expect(fc.hasPendingWorkerDocumentSync()).toBe(false);
            expect(fc._docSyncTail).toBeNull();
        });

        test('awaitWorkerCacheUpdate drains a second cache update chained while awaiting the first', async () => {
            let resolveFirst;
            let resolveSecond;
            const p1 = new Promise((r) => {
                resolveFirst = r;
            });
            const p2 = new Promise((r) => {
                resolveSecond = r;
            });

            fontManager.trackWorkerCacheUpdate(p1);
            let done = false;
            const waiter = fontManager.awaitWorkerCacheUpdate().then(() => {
                done = true;
            });

            fontManager.trackWorkerCacheUpdate(p2);
            resolveFirst();
            await Promise.resolve();
            await Promise.resolve();
            expect(done).toBe(false);

            resolveSecond();
            await waiter;
            expect(done).toBe(true);
            expect(fontManager.workerCacheUpdatePromise).toBeNull();
        });
    });
});
