/**
 * Cycle 55 compile-pipeline audit tests:
 *  - Gate B: collapsed plain fields in FontManager, dead-code removal,
 *    WeakSet retirement in compile-filter-host.ts, deduped document-mutation
 *    transitions in font-compilation.ts.
 *  - Gate C: single-pass partition & allocation-free componentDepth in
 *    compile-filter-host.ts.
 */

jest.mock('../wasm-dist/babelfont_fontc_web.js', () => ({
    __esModule: true,
    default: jest.fn()
}));

const {
    prepareCompileFilters,
    retireLegacyCompileFilterGuides,
    invalidateCompileFilterCache
} = require('../js/compile-filter-host');
const { FontCompilation } = require('../js/font-compilation');
const fontManager = require('../js/font-manager').default;

describe('Cycle 55 compile-pipeline fixes (Gate B & Gate C)', () => {
    describe('FontManager collapsed plain fields & dead-code removal', () => {
        afterEach(() => {
            fontManager._newFontInProgress = false;
            fontManager._stagedLinkedPreview = null;
            fontManager.workerCacheUpdatePromise = null;
            fontManager.resetExternalReloadState();
            fontManager.clearPendingCloudBadgeDelayTimer?.();
        });

        test('dead wrappers, write-only fields, and @internal mirror projections are removed', () => {
            expect('lastFullCompiledDataVersion' in fontManager).toBe(false);
            expect('workerDrawingFingerprintCache' in fontManager).toBe(false);
            expect('getConstrainedEditingSubsetGlyphs' in fontManager).toBe(
                false
            );
            expect('updateWorkerFontCache' in fontManager).toBe(false);
            expect('lastWorkerDocumentEpoch' in fontManager).toBe(false);
            expect('lastWorkerFilterEpoch' in fontManager).toBe(false);
            expect('lastWorkerFontCacheEpoch' in fontManager).toBe(false);
            expect('workerMirrorQuarantined' in fontManager).toBe(false);
            expect('workerBrokenDocumentErrors' in fontManager).toBe(false);
            expect('newFontCreationState' in fontManager).toBe(false);
            expect('stagedLinkedPreviewState' in fontManager).toBe(false);
            expect('workerCacheSyncState' in fontManager).toBe(false);
            expect('cloudBadgeDelayState' in fontManager).toBe(false);
        });

        test('awaitWorkerCacheUpdate preserves FG-3 drain loop over plain workerCacheUpdatePromise', async () => {
            let resolveFirst;
            let resolveSecond;
            const p1 = new Promise((r) => {
                resolveFirst = r;
            });
            const p2 = new Promise((r) => {
                resolveSecond = r;
            });

            fontManager.trackWorkerCacheUpdate(p1);
            expect(fontManager.workerCacheUpdatePromise).not.toBeNull();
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

        test('_consumeStagedLinkedPreviewEntry returns fresh updates once and drops expired ones', () => {
            const updates = [
                {
                    glyphName: 'a',
                    layerId: 'l0',
                    layerData: { width: 500, shapes: [] }
                }
            ];
            fontManager._stagedLinkedPreview = {
                updates,
                stagedAt: performance.now()
            };
            expect(
                fontManager._consumeStagedLinkedPreviewEntry(5000)?.updates
            ).toEqual(updates);
            expect(fontManager._stagedLinkedPreview).toBeNull();
            expect(
                fontManager._consumeStagedLinkedPreviewEntry(5000)
            ).toBeNull();

            fontManager._stagedLinkedPreview = {
                updates,
                stagedAt: performance.now() - 10_000
            };
            expect(
                fontManager._consumeStagedLinkedPreviewEntry(5000)
            ).toBeNull();
            expect(fontManager._stagedLinkedPreview).toBeNull();
        });

        test('externalReloadState drives isExternalReloading', () => {
            expect(fontManager.isExternalReloading).toBe(false);
            expect(fontManager.externalReloadState.kind).toBe('idle');
            fontManager._externalReloadState = {
                kind: 'reloading-whole-source',
                generation: fontManager.externalReloadState.generation,
                queueTail: Promise.resolve(),
                pendingPaths: new Set(),
                retryTimer: null
            };
            expect(fontManager.isExternalReloading).toBe(true);
            fontManager.resetExternalReloadState();
            expect(fontManager.isExternalReloading).toBe(false);
            expect(fontManager.externalReloadState.kind).toBe('idle');
        });
    });

    describe('compile-filter-host WeakSet retirement & single-pass partition', () => {
        const originalFontModel = window.currentFontModel;
        const originalPyodide = window.pyodide;
        const originalPatchSyncEngine = window.patchSyncEngine;

        afterEach(() => {
            window.currentFontModel = originalFontModel;
            window.pyodide = originalPyodide;
            window.patchSyncEngine = originalPatchSyncEngine;
            invalidateCompileFilterCache();
        });

        test('retireLegacyCompileFilterGuides retires each font model at most once via WeakSet', async () => {
            const removeGuideA = jest.fn();
            const removeGuideB = jest.fn();
            const fontA = {
                stations: [
                    {
                        guides: [{ name: 'min_top_harakat' }],
                        removeGuide: removeGuideA
                    }
                ]
            };
            const fontB = {
                stations: [
                    {
                        guides: [{ name: 'min_top_harakat' }],
                        removeGuide: removeGuideB
                    }
                ]
            };
            window.patchSyncEngine = undefined;

            window.currentFontModel = fontA;
            await retireLegacyCompileFilterGuides();
            await retireLegacyCompileFilterGuides();
            expect(removeGuideA).toHaveBeenCalledTimes(1);

            window.currentFontModel = fontB;
            await retireLegacyCompileFilterGuides();
            expect(removeGuideB).toHaveBeenCalledTimes(1);

            // Switching back to fontA does not re-run retirement because WeakSet remembers it.
            window.currentFontModel = fontA;
            await retireLegacyCompileFilterGuides();
            expect(removeGuideA).toHaveBeenCalledTimes(1);
        });

        test('prepareCompileFilters orders nested components by depth without spread allocations', async () => {
            let receivedJobOrder = [];
            const fontModel = {
                upm: 1000,
                stations: [{ id: 'm0', name: 'Regular', location: {} }],
                axes: [],
                features: { features: [] },
                format_specific: {
                    'com.counterpunch.compile-filters': [
                        { id: 'test.depth', active: true }
                    ]
                },
                glyphs: [
                    {
                        name: 'comp2',
                        exported: true,
                        category: 'Base',
                        codepoints: [0x43],
                        drawings: [
                            {
                                id: 'l-comp2',
                                station: {
                                    type: 'DefaultForMaster',
                                    master: 'm0'
                                },
                                width: 600,
                                anchors: [],
                                shapes: [],
                                components: [{ reference: 'comp1' }],
                                toJSON() {
                                    return {
                                        id: 'l-comp2',
                                        width: 600,
                                        anchors: [],
                                        shapes: []
                                    };
                                }
                            }
                        ]
                    },
                    {
                        name: 'comp1',
                        exported: true,
                        category: 'Base',
                        codepoints: [0x42],
                        drawings: [
                            {
                                id: 'l-comp1',
                                station: {
                                    type: 'DefaultForMaster',
                                    master: 'm0'
                                },
                                width: 600,
                                anchors: [],
                                shapes: [{ reference: 'base' }],
                                toJSON() {
                                    return {
                                        id: 'l-comp1',
                                        width: 600,
                                        anchors: [],
                                        shapes: []
                                    };
                                }
                            }
                        ]
                    },
                    {
                        name: 'base',
                        exported: true,
                        category: 'Base',
                        codepoints: [0x41],
                        drawings: [
                            {
                                id: 'l-base',
                                station: {
                                    type: 'DefaultForMaster',
                                    master: 'm0'
                                },
                                width: 600,
                                anchors: [],
                                shapes: [],
                                toJSON() {
                                    return {
                                        id: 'l-base',
                                        width: 600,
                                        anchors: [],
                                        shapes: []
                                    };
                                }
                            }
                        ]
                    }
                ]
            };

            window.currentFontModel = fontModel;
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
                                id: 'test.depth',
                                name: 'Depth Test',
                                description: 'Depth test',
                                hasDrawing: true,
                                hasPropagated: false,
                                hasFont: false,
                                hasSetup: false,
                                hasTakedown: false,
                                hasGuide: false
                            }
                        ]);
                    }
                    const match = code.match(
                        /_cp_compile_filters_run\(([\s\S]*)\)$/
                    );
                    if (match) {
                        const rawArg = JSON.parse(match[1]);
                        const payload = JSON.parse(rawArg);
                        receivedJobOrder = payload.subset;
                    }
                    return JSON.stringify({ drawings: {}, features: '' });
                })
            };

            await prepareCompileFilters(['comp2', 'comp1', 'base'], {
                bypassChangeVersionCache: true
            });
            expect(receivedJobOrder).toEqual(['comp2', 'comp1', 'base']);
        });
    });

    describe('FontCompilation deduplicated document-mutation transitions', () => {
        test('transitions unseeded -> mutating -> ready and poisons on ydoc_not_initialized or failure', () => {
            const fc = new FontCompilation();
            expect(fc.workerDocCacheState.kind).toBe('unseeded');

            fc.beginWorkerDocumentMutation('applyYjsUpdate');
            expect(fc.workerDocCacheState).toMatchObject({
                kind: 'mutating',
                seeded: false,
                inFlight: 1
            });

            const { epoch, replaceEpoch } = fc.workerDocCacheState;
            fc.completeWorkerDocumentMutation(
                'applyYjsUpdate',
                epoch,
                replaceEpoch,
                {},
                {}
            );
            expect(fc.workerDocCacheState).toMatchObject({
                kind: 'ready',
                seeded: false
            });

            fc.beginWorkerDocumentMutation('applyYjsUpdate');
            fc.completeWorkerDocumentMutation(
                'applyYjsUpdate',
                epoch,
                replaceEpoch,
                {},
                { skipped: 'ydoc_not_initialized' }
            );
            expect(fc.workerDocCacheState).toMatchObject({
                kind: 'poisoned',
                reason: 'ydoc_not_initialized'
            });

            fc.resetWorkerDocumentTracking();
            fc.beginWorkerDocumentMutation('seedYdoc');
            const seedEpoch = fc.workerDocCacheState.epoch;
            const seedReplace = fc.workerDocCacheState.replaceEpoch;
            fc.failWorkerDocumentMutation(
                seedEpoch,
                seedReplace,
                new Error('boom')
            );
            expect(fc.workerDocCacheState.kind).toBe('poisoned');
        });
    });
});
