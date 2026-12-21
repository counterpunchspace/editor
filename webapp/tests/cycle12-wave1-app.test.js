const { handleCommittedChangeRefresh } = require('../js/change-bridge-init');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { GlyphOverviewView } = require('../js/glyph-overview-view');
const { computeDrawingFingerprintFromJson } = require('../js/babelfont-model');
const rustDocStore = require('../js/rust-doc-store');

describe('Cycle 12 Wave 1 App Fixes', () => {
    describe('PM-82: canPipelineCompile activates when canPipelineBehindPostedSyncSharedFont is true during mutating state', () => {
        test('pipelines requestCompile while hasWorkerCacheDocument is false and syncSharedFont is in flight', async () => {
            const prevFc = window.fontCompilation;
            const prevFm = window.fontManager;
            const prevGc = window.glyphCanvas;
            const prevOverview = window.glyphOverview;
            let resolveWorkerSync;
            const workerSyncPromise = new Promise((r) => {
                resolveWorkerSync = r;
            });
            const events = [];
            try {
                window.fontCompilation = {
                    hasWorkerCacheDocument: () => false,
                    canPipelineBehindPostedSyncSharedFont: () => true,
                    isSharedMemoryUnifiedMode: () => true
                };
                window.fontManager = {
                    currentFont: { fontModel: null },
                    workerCacheUpdatePromise: workerSyncPromise,
                    canPipelineBehindSyncSharedFont: () => true,
                    expandComponentDependents: () => []
                };
                window.glyphOverview = {
                    isVisible: () => false,
                    refreshTiles: jest.fn()
                };
                window.glyphCanvas = {
                    currentGlyphName: 'a',
                    captureIdleViewLock: () => false,
                    reapplyIdleViewLock: jest.fn(),
                    render: jest.fn(),
                    textRunEditor: {
                        getGlyphNames: () => ['a'],
                        shapedGlyphs: []
                    },
                    outlineEditor: {
                        active: true,
                        selectedDrawingId: 'M1',
                        parseGlyphStack: () => [
                            { glyphName: 'a', layerId: 'M1' }
                        ],
                        reconcileSelectionAfterModelSync: jest.fn(
                            async () => false
                        ),
                        canRefreshSelectedDrawingFromModelExactly: () => true,
                        refreshSelectedDrawingFromModel: () => true
                    }
                };

                const runPromise = handleCommittedChangeRefresh(
                    [
                        {
                            path: 'glyphs.a.layers.M1.shapes.0.nodes.0.x',
                            compileChangeSource: 'keyboard-outline',
                            compileEditType: 'outline'
                        }
                    ],
                    'local',
                    {
                        awaitWorkerSync: () => workerSyncPromise,
                        canPipelineWorkerSync: true,
                        requestCompile: async () => {
                            events.push('compile-started');
                        }
                    }
                );

                // Flush microtasks — requestCompile must start BEFORE workerSyncPromise resolves!
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();
                expect(events).toEqual(['compile-started']);

                resolveWorkerSync();
                await runPromise;
            } finally {
                window.fontCompilation = prevFc;
                window.fontManager = prevFm;
                window.glyphCanvas = prevGc;
                window.glyphOverview = prevOverview;
            }
        });
    });

    describe('PM-83: _syncCurrentGlyphToYDoc unwraps synthetic Variation names (*.feaVar.N)', () => {
        test('resolves base glyph name via getAuthoringGlyphName before syncing to patchSyncEngine', () => {
            const prevBridge = window.patchSyncEngine;
            const syncGlyphFromJson = jest.fn();
            const findGlyph = jest.fn((name) =>
                name === 'a' ? { findDrawingById: () => ({ id: 'M1' }) } : null
            );
            const prevFontManager = window.fontManager;
            try {
                window.patchSyncEngine = { syncGlyphFromJson };
                const fontManagerModule = require('../js/font-manager');
                const fm = fontManagerModule.default || window.fontManager;
                const currentFontSpy = jest
                    .spyOn(fm, 'currentFont', 'get')
                    .mockReturnValue({ fontModel: { findGlyph } });
                try {
                    const oe = Object.create(OutlineEditor.prototype);
                    oe.parseGlyphStack = () => [
                        { glyphName: 'a.feaVar.0', layerId: 'M1' }
                    ];
                    oe.getCurrentDrawingId = () => 'M1';
                    oe.selectedDrawingId = 'M1';
                    oe.glyphCanvas = {
                        getCurrentGlyphName: () => 'a.feaVar.0'
                    };
                    oe.getAuthoringGlyphName = (name) =>
                        name === 'a.feaVar.0' ? 'a' : name;
                    oe.getCurrentSelectionEditKinds = () =>
                        new Set(['outline']);
                    oe.getAuthoritativeOptionalDrawingFields = () => [];

                    oe._syncCurrentGlyphToYDoc('Edit variation');

                    expect(findGlyph).toHaveBeenCalledWith('a');
                    expect(syncGlyphFromJson).toHaveBeenCalledTimes(1);
                    expect(syncGlyphFromJson.mock.calls[0][0]).toBe('a');
                    expect(syncGlyphFromJson.mock.calls[0][1]).toBe(
                        'Edit variation'
                    );
                    expect(syncGlyphFromJson.mock.calls[0][4]).toBe('M1');
                } finally {
                    currentFontSpy.mockRestore();
                }
            } finally {
                window.patchSyncEngine = prevBridge;
                window.fontManager = prevFontManager;
            }
        });
    });

    describe('PM-84: change-bridge-init unwraps synthetic Variation names for active/root glyph matching', () => {
        test('does not misclassify a commit on base glyph as unrelated when editing a.feaVar.0', async () => {
            const prevGc = window.glyphCanvas;
            const prevFm = window.fontManager;
            const prevOverview = window.glyphOverview;
            const fetchDrawingData = jest.fn(async () => {});
            try {
                window.glyphOverview = {
                    isVisible: () => false,
                    refreshTiles: jest.fn()
                };
                window.fontManager = {
                    currentFont: {
                        fontModel: {
                            findGlyph: (name) =>
                                name === 'a'
                                    ? {
                                          findDrawingById: () => ({
                                              id: 'M1',
                                              is_background: false,
                                              isAutomaticAlignedDrawing: () =>
                                                  false
                                          })
                                      }
                                    : null
                        }
                    },
                    expandComponentDependents: () => []
                };
                window.glyphCanvas = {
                    currentGlyphName: 'a.feaVar.0',
                    getCurrentGlyphName: () => 'a.feaVar.0',
                    captureIdleViewLock: () => false,
                    reapplyIdleViewLock: jest.fn(),
                    render: jest.fn(),
                    textRunEditor: {
                        getGlyphNames: () => ['a'],
                        shapedGlyphs: []
                    },
                    outlineEditor: {
                        active: true,
                        selectedDrawingId: 'M1',
                        parseGlyphStack: () => [
                            { glyphName: 'a.feaVar.0', layerId: 'M1' }
                        ],
                        reconcileSelectionAfterModelSync: jest.fn(
                            async () => false
                        ),
                        canRefreshSelectedDrawingFromModelExactly: () => false,
                        fetchDrawingData
                    }
                };

                await handleCommittedChangeRefresh(
                    [
                        {
                            path: 'glyphs.a.layers.M1.shapes.0.nodes.0.x',
                            compileChangeSource: 'remote',
                            compileEditType: null
                        }
                    ],
                    'remote',
                    {
                        requestCompile: jest.fn(async () => {}),
                        awaitWorkerSync: async () => {}
                    }
                );

                // Must NOT skip fetchDrawingData, and must pass the unwrapped authoring glyph name 'a' (PM-91).
                expect(fetchDrawingData).toHaveBeenCalledWith(true, 'a');
            } finally {
                window.glyphCanvas = prevGc;
                window.fontManager = prevFm;
                window.glyphOverview = prevOverview;
            }
        });
    });

    describe('PM-85: refreshChangedGlyphTiles re-resolves live tile after await', () => {
        test('renders into the newly replaced live tile instead of stale pre-await tile', async () => {
            const prevFc = window.fontCompilation;
            const prevFm = window.fontManager;
            const staleTile = { glyphName: 'a', version: 'stale' };
            const freshTile = { glyphName: 'a', version: 'fresh' };
            let currentTile = staleTile;
            try {
                const view = Object.create(GlyphOverviewView.prototype);
                view.tileCacheReleaseGeneration = 1;
                view.outlineRenderGeneration = 1;
                view.tileRefreshGeneration = 0;
                view.latestGlyphRefreshGeneration = new Map();
                view.currentLocation = { wght: 400 };
                view.overviewFontIdentityKey = () => 'font-key-pm85';
                view.getTileByGlyphName = (name) =>
                    name === 'a' ? currentTile : null;
                view.getTileDimensions = () => ({ width: 100, height: 100 });
                view.renderTile = jest.fn();

                window.fontManager = {
                    awaitWorkerCacheUpdate: async () => {}
                };
                window.fontCompilation = {
                    awaitWorkerDocumentReadyForCompile: async () => {},
                    sendMessage: jest.fn(async () => {
                        // Tile is replaced while outline request is in flight.
                        currentTile = freshTile;
                        return {
                            outlinesJson: JSON.stringify([
                                { name: 'a', width: 500, shapes: [] }
                            ])
                        };
                    })
                };

                await view.refreshChangedGlyphTiles(['a']);
                expect(view.renderTile).toHaveBeenCalledTimes(1);
                expect(view.renderTile.mock.calls[0][0]).toBe(freshTile);
            } finally {
                window.fontCompilation = prevFc;
                window.fontManager = prevFm;
            }
        });
    });

    describe('CW-88 JS fallback: computeDrawingFingerprintFromJson strips format_specific', () => {
        test('serializes only shapes and anchors to core_compute_drawing_fingerprint', () => {
            const fpSpy = jest.fn(() => 'fp-123');
            const backendSpy = jest
                .spyOn(rustDocStore, 'getRustDocBackend')
                .mockReturnValue({
                    core_compute_drawing_fingerprint: fpSpy
                });
            try {
                const result = computeDrawingFingerprintFromJson({
                    id: 'M1',
                    width: 600,
                    shapes: [{ nodes: [], closed: true }],
                    anchors: [{ name: 'top', x: 100, y: 500 }],
                    format_specific: { 'com.huge.payload': 'x'.repeat(1000) }
                });
                expect(result).toBe('fp-123');
                expect(fpSpy).toHaveBeenCalledTimes(1);
                const payload = JSON.parse(fpSpy.mock.calls[0][0]);
                expect(Object.keys(payload).sort()).toEqual([
                    'anchors',
                    'shapes'
                ]);
                expect(payload.format_specific).toBeUndefined();
            } finally {
                backendSpy.mockRestore();
            }
        });
    });
});
