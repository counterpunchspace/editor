/**
 * Mega-Round 26 compile-pipeline regression tests:
 *  - #1317.2: `compile-filter-host.ts` caches `anchorShifts` alongside
 *             `cachedFeatures` so font-only compile filters do not drop
 *             anchor shifts on cache hit.
 *  - #1317.3: `source-wasm-ops.ts` awaits `fontCompilation.initialize()`
 *             before falling back to main-thread WASM.
 *  - #1317.5: `font-compilation.ts` clears `lastStoredFontJson` after a
 *             non-skipped `applyYjsUpdate`.
 *  - #1317.8: `font-compilation.ts` clears `lastEditingSubsetKey` inside
 *             `resetWorkerDocumentTracking()`.
 */

describe('Mega-Round 26 compile-pipeline regressions', () => {
    describe('#1317.2: prepareCompileFilters preserves anchorShifts on cache hit', () => {
        let origCurrentFontModel;
        let origPyodide;

        beforeEach(() => {
            jest.resetModules();
            origCurrentFontModel = window.currentFontModel;
            origPyodide = window.pyodide;
        });

        afterEach(() => {
            window.currentFontModel = origCurrentFontModel;
            window.pyodide = origPyodide;
        });

        test('returns identical anchorShift drawingUpdates on second cached call', async () => {
            const runPythonMock = jest.fn(async (code) => {
                if (code.includes('_cp_compile_filters_discover')) {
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
                if (code.includes('_cp_compile_filters_run')) {
                    return JSON.stringify({
                        drawings: {},
                        features: 'pos beh-ar <0 0 0 0>;',
                        anchorShifts: [
                            { glyph: 'beh-ar', drawingId: 'L1', dx: 40 }
                        ]
                    });
                }
                return '{}';
            });

            jest.doMock('../js/skills/host-python', () => ({
                runHostPythonAsync: runPythonMock
            }));

            window.pyodide = {
                runPythonAsync: runPythonMock,
                globals: {
                    has: (name) =>
                        name === '_cp_compile_filters_run' ||
                        name === '_cp_compile_filters_discover'
                }
            };

            window.currentFontModel = {
                upm: 1000,
                stations: [{ id: 'm1' }],
                axes: [],
                features: {},
                format_specific: {
                    'com.counterpunch.compile-filters': [
                        { id: 'harakat', active: true }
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
                                id: 'L1',
                                is_background: false,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'm1'
                                },
                                anchors: [{ name: 'top', x: 100, y: 500 }],
                                toJSON: () => ({
                                    id: 'L1',
                                    width: 600,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'm1'
                                    },
                                    shapes: [],
                                    anchors: [{ name: 'top', x: 100, y: 500 }]
                                })
                            }
                        ]
                    }
                ]
            };

            const {
                prepareCompileFilters,
                invalidateCompileFilterCache
            } = require('../js/compile-filter-host');
            invalidateCompileFilterCache();

            const first = await prepareCompileFilters(['beh-ar']);
            const second = await prepareCompileFilters(['beh-ar']);

            expect(first.features).toBe('pos beh-ar <0 0 0 0>;');
            expect(second.features).toBe('pos beh-ar <0 0 0 0>;');
            expect(first.drawingUpdates).toHaveLength(1);
            expect(second.drawingUpdates).toEqual(first.drawingUpdates);
            expect(second.drawingUpdates[0].layerData.anchors[0].x).toBe(140);

            // Second call must hit the cache (only 1 _cp_compile_filters_run call).
            const runCalls = runPythonMock.mock.calls.filter(([code]) =>
                code.includes('_cp_compile_filters_run')
            );
            expect(runCalls).toHaveLength(1);
        });
    });

    describe('#1317.3: callSourceWasmOp awaits fontCompilation.initialize() before main-thread fallback', () => {
        let origFontCompilation;

        beforeEach(() => {
            jest.resetModules();
            origFontCompilation = window.fontCompilation;
        });

        afterEach(() => {
            window.fontCompilation = origFontCompilation;
        });

        test('uses worker after deferred initialize() instead of instantiating main-thread WASM', async () => {
            const ensureWasmInitialized = jest.fn();
            jest.doMock('../js/wasm-init', () => ({ ensureWasmInitialized }));

            const sendMessage = jest.fn(async () => ({
                result: 'cached-glyphs-output'
            }));
            const bridge = {
                worker: null,
                initialize: jest.fn(async () => {
                    bridge.worker = { postMessage: jest.fn() };
                    return true;
                }),
                sendMessage
            };
            window.fontCompilation = bridge;

            const { callSourceWasmOp } = require('../js/source-wasm-ops');
            const out = await callSourceWasmOp(
                'save_cached_font_as_glyphs',
                []
            );

            expect(bridge.initialize).toHaveBeenCalledTimes(1);
            expect(sendMessage).toHaveBeenCalledWith({
                type: 'sourceWasmOp',
                op: 'save_cached_font_as_glyphs',
                args: []
            });
            expect(ensureWasmInitialized).not.toHaveBeenCalled();
            expect(out).toBe('cached-glyphs-output');
        });
    });

    describe('#1317.5 & #1317.8: FontCompilation clears lastStoredFontJson on applyYjsUpdate and resets lastEditingSubsetKey', () => {
        test('storeFontJson after non-skipped applyYjsUpdate posts to worker instead of returning cached', async () => {
            jest.resetModules();
            const { FontCompilation } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });

            const posted = [];
            fc.worker = {
                postMessage(msg) {
                    posted.push(msg);
                    queueMicrotask(() => {
                        fc.handleWorkerMessage({
                            data: {
                                id: msg.id,
                                type: msg.type,
                                success: true
                            }
                        });
                    });
                }
            };
            fc.isInitialized = true;

            const json = '{"upm":1000,"glyphs":[]}';
            const firstStore = await fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: json
            });
            expect(firstStore.skipped).toBeUndefined();
            expect(posted).toHaveLength(1);

            await fc.sendMessage({
                type: 'applyYjsUpdate',
                update: new Uint8Array([0, 0]),
                changedGlyphs: ['a']
            });
            expect(posted).toHaveLength(2);

            const secondStore = await fc.sendMessage({
                type: 'storeFontJson',
                babelfontJson: json
            });
            expect(secondStore.skipped).toBeUndefined();
            expect(posted).toHaveLength(3);
        });

        test('resetWorkerDocumentTracking clears lastEditingSubsetKey', () => {
            jest.resetModules();
            const { FontCompilation } = require('../js/font-compilation');
            const fc = new FontCompilation({ connectInterpolation: false });
            fc.lastEditingSubsetKey = 'a\u001fb';
            fc.resetWorkerDocumentTracking();
            expect(fc.lastEditingSubsetKey).toBeNull();
        });
    });
});
