const { fontCompilation } = require('../js/font-compilation.ts');
const changeBridgeInit = require('../js/change-bridge-init.ts');

describe('Cycle 7 Wave 1 fixes (PM-59)', () => {
    test('PM-59: canPipelineWorkerSync pipelines requestCompile behind posted syncSharedFont without waiting for awaitWorkerSync', async () => {
        const prevFc = window.fontCompilation;
        const prevFm = window.fontManager;
        const prevGc = window.glyphCanvas;
        const prevOverview = window.glyphOverview;
        const prevFilter = window.glyphOverviewFilterManager;

        let resolveWorkerSync;
        const workerSyncPromise = new Promise((r) => {
            resolveWorkerSync = r;
        });

        try {
            window.glyphOverview = null;
            window.glyphOverviewFilterManager = null;
            window.glyphCanvas = {
                outlineEditor: {
                    active: true,
                    selectedDrawingId: 'M1',
                    currentGlyphName: 'A',
                    parseGlyphStack: () => [{ glyphName: 'A' }],
                    canRefreshSelectedDrawingFromModelExactly: () => true,
                    refreshFromCommittedModel: jest.fn(() => true),
                    syncCommittedGlyphDrawingsFromModel: jest.fn(),
                    refreshVisualStateAfterCommittedModelSync: jest.fn()
                },
                render: jest.fn(),
                updatePropertyPanel: jest.fn(),
                hasPendingIdleViewLock: () => false
            };
            window.fontCompilation = {
                isSharedMemoryUnifiedMode: () => true,
                hasWorkerCacheDocument: () => true
            };
            window.fontManager = {
                currentFont: {
                    fontModel: {
                        findGlyph: () => ({
                            findDrawingById: () => ({
                                id: 'M1',
                                is_background: false,
                                isAutomaticAlignedDrawing: () => false
                            })
                        })
                    }
                },
                workerCacheUpdatePromise: workerSyncPromise,
                canPipelineBehindSyncSharedFont: () => true
            };

            const events = [];
            const requestCompile = jest.fn(async () => {
                events.push('compile');
            });

            // 1. With canPipelineWorkerSync: true (exact visual refresh path)
            const p1 = changeBridgeInit.handleCommittedChangeRefresh(
                [
                    {
                        path: 'glyphs.A.layers.M1.shapes.0.nodes',
                        glyphName: 'A',
                        layerId: 'M1',
                        type: 'modify',
                        compileChangeSource: 'outline-edit',
                        compileEditType: 'outline',
                        glyphRenames: []
                    }
                ],
                'local',
                {
                    awaitWorkerSync: () => workerSyncPromise,
                    canPipelineWorkerSync: true,
                    requestCompile
                }
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(requestCompile).toHaveBeenCalledTimes(1);
            expect(events).toEqual(['compile']);
            resolveWorkerSync();
            await p1;

            // 2. With canPipelineWorkerSync: true (non-exact else-if path)
            events.length = 0;
            requestCompile.mockClear();
            window.glyphCanvas.outlineEditor.canRefreshSelectedDrawingFromModelExactly =
                () => false;
            let resolveWorkerSync2;
            const workerSyncPromise2 = new Promise((r) => {
                resolveWorkerSync2 = r;
            });
            window.fontManager.workerCacheUpdatePromise = workerSyncPromise2;
            const p2 = changeBridgeInit.handleCommittedChangeRefresh(
                [
                    {
                        path: 'glyphs.A.layers.M1.shapes.0.nodes',
                        glyphName: 'A',
                        layerId: 'M1',
                        type: 'modify',
                        compileChangeSource: 'outline-edit',
                        compileEditType: 'outline',
                        glyphRenames: []
                    }
                ],
                'local',
                {
                    awaitWorkerSync: () => workerSyncPromise2,
                    canPipelineWorkerSync: true,
                    requestCompile
                }
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(requestCompile).toHaveBeenCalledTimes(1);
            expect(events).toEqual(['compile']);
            resolveWorkerSync2();
            await p2;
        } finally {
            window.fontCompilation = prevFc;
            window.fontManager = prevFm;
            window.glyphCanvas = prevGc;
            window.glyphOverview = prevOverview;
            window.glyphOverviewFilterManager = prevFilter;
        }
    });
});
