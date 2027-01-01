jest.mock('../js/logger', () => ({
    Logger: class {
        log() {}
        warn() {}
        error() {}
    }
}));

import { Font } from '../js/babelfont-model';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { entriesTouchOnlyBackgroundDrawings } from '../js/committed-change-policy';
import {
    handleCommittedChangeRefresh,
    refreshGlyphOverviewFromGlyphNames
} from '../js/change-bridge-init';
import * as rustDocStore from '../js/rust-doc-store';
import * as ydocBridge from '../js/change-bridge-ydoc';

function makeEntry(overrides = {}) {
    return {
        id: 1,
        timestamp: 1000,
        transactionDurationMs: null,
        windowId: 'w1',
        windowRoleLabel: 'Main',
        historyItemId: 'h1',
        historyAction: 'change',
        targetHistoryItemId: null,
        transactionLabel: null,
        transactionId: 1,
        op: 'set',
        undoScope: 'layer',
        undoSurfaceAffinity: null,
        path: 'glyphs.A.layers.L1.shapes.0.nodes.0.x',
        oldValue: 0,
        newValue: 10,
        historyTargetType: null,
        historyTargetKey: null,
        historyTargetLabel: null,
        originatingGlyphName: 'A',
        originatingLayerId: 'L1',
        workerReplayTargets: [],
        glyphRenames: [],
        ...overrides
    };
}

function makeTestFontData() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { family_name: { dflt: 'PM10PM12Test' } },
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'base',
                id: 'id-base',
                category: 'Base',
                codepoints: [97],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [
                            {
                                id: 'p-1',
                                closed: true,
                                nodes: [
                                    { id: 'n0', x: 10, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n1',
                                        x: 110,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 110,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            },
                            {
                                id: 'p-2',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n3',
                                        x: 200,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n4',
                                        x: 300,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n5',
                                        x: 300,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            },
                            {
                                id: 'p-3',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n6',
                                        x: 400,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n7',
                                        x: 500,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n8',
                                        x: 500,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    },
                    {
                        id: 'bg-M1',
                        is_background: true,
                        master: { type: 'FreeFloating', location: {} },
                        width: 600,
                        shapes: [
                            {
                                id: 'bg-p-1',
                                closed: true,
                                nodes: [
                                    { id: 'bn0', x: 0, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'bn1',
                                        x: 50,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'bn2',
                                        x: 50,
                                        y: 50,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                name: 'comp',
                id: 'id-comp',
                category: 'Base',
                codepoints: [98],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [
                            {
                                id: 'c-1',
                                reference: 'base',
                                transform: {
                                    translation: [50, 25],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                }
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('PM-10: skip font compilation on background-drawing-only edits', () => {
    test('entriesTouchOnlyBackgroundDrawings classifies background vs foreground/mixed packets accurately', () => {
        const fontModel = new Font(makeTestFontData());

        expect(entriesTouchOnlyBackgroundDrawings([], fontModel)).toBe(false);

        // Background drawing node/shape edit (resolved via fontModel)
        expect(
            entriesTouchOnlyBackgroundDrawings(
                [
                    makeEntry({
                        path: 'glyphs.base.layers.bg-M1.shapes.0.nodes.0.x'
                    })
                ],
                fontModel
            )
        ).toBe(true);

        // Whole background drawing add/remove when already deleted from fontModel
        expect(
            entriesTouchOnlyBackgroundDrawings(
                [
                    makeEntry({
                        op: 'remove',
                        path: 'glyphs.base.layers.bg-deleted',
                        oldValue: { id: 'bg-deleted', is_background: true },
                        newValue: undefined
                    }),
                    makeEntry({
                        op: 'set',
                        path: 'glyphs.base.layerOrder',
                        oldValue: ['M1', 'bg-M1', 'bg-deleted'],
                        newValue: ['M1', 'bg-M1']
                    })
                ],
                fontModel
            )
        ).toBe(true);

        // Foreground drawing background_layer_id link
        expect(
            entriesTouchOnlyBackgroundDrawings(
                [
                    makeEntry({
                        path: 'glyphs.base.layers.M1.background_layer_id',
                        oldValue: null,
                        newValue: 'bg-M1'
                    })
                ],
                fontModel
            )
        ).toBe(true);

        // Standalone layerOrder without a background drawing add/remove -> false
        expect(
            entriesTouchOnlyBackgroundDrawings(
                [
                    makeEntry({
                        path: 'glyphs.base.layerOrder',
                        oldValue: ['M1', 'bg-M1'],
                        newValue: ['bg-M1', 'M1']
                    })
                ],
                fontModel
            )
        ).toBe(false);

        // Foreground drawing edit -> false
        expect(
            entriesTouchOnlyBackgroundDrawings(
                [
                    makeEntry({
                        path: 'glyphs.base.layers.M1.shapes.0.nodes.0.x'
                    })
                ],
                fontModel
            )
        ).toBe(false);

        // Mixed foreground + background packet -> false
        expect(
            entriesTouchOnlyBackgroundDrawings(
                [
                    makeEntry({
                        path: 'glyphs.base.layers.bg-M1.shapes.0.nodes.0.x'
                    }),
                    makeEntry({
                        path: 'glyphs.base.layers.M1.width',
                        oldValue: 600,
                        newValue: 650
                    })
                ],
                fontModel
            )
        ).toBe(false);
    });

    test('handleCommittedChangeRefresh skips requestCompile and overview refresh while repainting canvas', async () => {
        const fontModel = new Font(makeTestFontData());
        const prevFontManager = window.fontManager;
        const prevGlyphCanvas = window.glyphCanvas;
        const prevFontCompilation = window.fontCompilation;
        const prevOverview = window.glyphOverviewInstance;

        const renderCalls = [];
        const refreshLayerDataCalls = [];
        const overviewRenderSpy = jest.fn();
        const glyphChangedSpy = jest.fn();
        window.addEventListener('glyphChanged', glyphChangedSpy);

        window.fontManager = {
            currentFont: { fontModel },
            workerCacheUpdatePromise: null
        };
        window.fontCompilation = {
            hasWorkerCacheDocument: () => true,
            canPipelineBehindPostedSyncSharedFont: () => true,
            isSharedMemoryUnifiedMode: () => true
        };
        window.glyphCanvas = {
            render: () => renderCalls.push('render'),
            clearIdleViewLock: jest.fn(),
            reapplyIdleViewLock: jest.fn(),
            outlineEditor: {
                active: true,
                glyphName: 'base',
                selectedDrawingId: 'M1',
                clearIdleLiveSidebearingPreview: jest.fn(),
                parseGlyphStack: () => [{ glyphName: 'base' }],
                refreshLayerData: jest.fn(async (opts) => {
                    refreshLayerDataCalls.push(opts);
                }),
                canRefreshSelectedDrawingFromModelExactly: () => true
            }
        };
        window.glyphOverviewInstance = {
            renderGlyphOutlines: overviewRenderSpy
        };

        const requestCompile = jest.fn(async () => {});
        const awaitWorkerSync = jest.fn(async () => {});

        try {
            await handleCommittedChangeRefresh(
                [
                    makeEntry({
                        path: 'glyphs.base.layers.bg-M1.shapes.0.nodes.0.x',
                        compileChangeSource: 'mouse-drag-outline',
                        originatingGlyphName: 'base',
                        originatingLayerId: 'bg-M1'
                    })
                ],
                'local',
                {
                    requestCompile,
                    awaitWorkerSync,
                    canPipelineWorkerSync: true
                }
            );

            expect(requestCompile).not.toHaveBeenCalled();
            expect(overviewRenderSpy).not.toHaveBeenCalled();
            expect(glyphChangedSpy).not.toHaveBeenCalled();
            // Canvas still repaints & fetches layer data for active glyph so
            // background overlay updates even while viewing foreground M1.
            expect(
                refreshLayerDataCalls.length > 0 || renderCalls.length > 0
            ).toBe(true);
        } finally {
            window.removeEventListener('glyphChanged', glyphChangedSpy);
            window.fontManager = prevFontManager;
            window.glyphCanvas = prevGlyphCanvas;
            window.fontCompilation = prevFontCompilation;
            window.glyphOverviewInstance = prevOverview;
        }
    });
});

describe('PM-11a: single-splice Component.decompose()', () => {
    test('emits a single shapes change per drawing and produces identical flattened outlines', () => {
        const fontData = makeTestFontData();
        const bridge = new PatchSyncEngine('pm11a-decompose');
        bridge.initFromJson(fontData);
        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = bridge;

        const recordedCalls = [];
        const origRecordChange = bridge.recordChange.bind(bridge);
        const recordChangeSpy = jest
            .spyOn(bridge, 'recordChange')
            .mockImplementation((...args) => {
                recordedCalls.push(args);
                return origRecordChange(...args);
            });
        const recordAddSpy = jest.spyOn(bridge, 'recordAdd');
        const recordRemoveSpy = jest.spyOn(bridge, 'recordRemove');

        try {
            const font = new Font(fontData);
            const compGlyph = font.findGlyph('comp');
            const drawing = compGlyph.drawings[0];
            const comp = drawing.shapes[0].asComponent();
            const expectedPaths = comp.getTransformedPaths();

            const insertedCount = comp.decompose();
            expect(insertedCount).toBe(3);

            // Single shapes replacement instead of 1 remove + 3 adds
            expect(recordRemoveSpy).not.toHaveBeenCalled();
            expect(recordAddSpy).not.toHaveBeenCalled();
            expect(recordedCalls.length).toBe(1);
            expect(recordedCalls[0][1]).toBe('shapes');

            // Outlines match expected transformed paths
            const resultingShapes = drawing.shapes;
            expect(resultingShapes.length).toBe(3);
            for (let i = 0; i < 3; i += 1) {
                expect(resultingShapes[i].isPath()).toBe(true);
                const nodes = resultingShapes[i].asPath().nodes;
                expect(nodes.length).toBe(expectedPaths[i].nodes.length);
                for (let j = 0; j < nodes.length; j += 1) {
                    expect(nodes[j].x).toBe(expectedPaths[i].nodes[j].x);
                    expect(nodes[j].y).toBe(expectedPaths[i].nodes[j].y);
                }
            }
        } finally {
            recordChangeSpy.mockRestore();
            recordAddSpy.mockRestore();
            recordRemoveSpy.mockRestore();
            window.patchSyncEngine = prevBridge;
        }
    });
});

describe('PM-11b: batch consecutive nodePositionsById ops per drawing in _transactOrMarkBroken', () => {
    test('batches consecutive nodePositionsById ops and preserves ordering around non-position ops', () => {
        const fontData = makeTestFontData();
        const bridge = new PatchSyncEngine('pm11b-batch');
        bridge.initFromJson(fontData);

        const backend = rustDocStore.getRustDocBackend();
        const batchCalls = [];
        const origBatchFn = backend.yrs_drawing_set_node_positions;
        const origSetPath = backend.yrs_map_set_path;
        const callOrder = [];

        backend.yrs_drawing_set_node_positions = jest.fn(
            (yrsHandle, mapRefId, drawingId, entriesJson) => {
                const entries = JSON.parse(entriesJson);
                batchCalls.push({ drawingId, entries });
                callOrder.push(
                    `batch:${drawingId}:${entries.map(([id]) => id).join(',')}`
                );
                // Apply via yrs_map_set_path so the Y.Doc remains valid
                for (const [nodeId, val] of entries) {
                    origSetPath.call(
                        backend,
                        yrsHandle,
                        mapRefId,
                        JSON.stringify([
                            'layers',
                            drawingId,
                            'nodePositionsById',
                            nodeId
                        ]),
                        JSON.stringify(val),
                        true,
                        false
                    );
                }
                return '[]';
            }
        );

        const setPathSpy = jest
            .spyOn(backend, 'yrs_map_set_path')
            .mockImplementation((h, r, pathJson, valJson, has, insert) => {
                const segs = JSON.parse(pathJson);
                callOrder.push(`set:${segs.join('.')}`);
                return origSetPath.call(
                    backend,
                    h,
                    r,
                    pathJson,
                    valJson,
                    has,
                    insert
                );
            });

        try {
            bridge.beginTransaction('batch node move', null, {
                compileChangeSource: 'mouse-drag-outline',
                compileEditType: 'outline'
            });
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n0',
                '10 0',
                '15 5'
            );
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n1',
                '110 0',
                '115 5'
            );
            // Intervening non-position op on the same glyph
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1'],
                'width',
                600,
                620
            );
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n2',
                '110 200',
                '115 205'
            );
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n3',
                '200 0',
                '205 5'
            );
            bridge.endTransaction();

            expect(batchCalls.length).toBe(2);
            expect(batchCalls[0]).toEqual({
                drawingId: 'M1',
                entries: [
                    ['n0', '15 5'],
                    ['n1', '115 5']
                ]
            });
            expect(batchCalls[1]).toEqual({
                drawingId: 'M1',
                entries: [
                    ['n2', '115 205'],
                    ['n3', '205 5']
                ]
            });

            // Verify exact ordering: batch 1 -> width -> batch 2
            const batch1Idx = callOrder.indexOf('batch:M1:n0,n1');
            const widthIdx = callOrder.indexOf('set:layers.M1.width');
            const batch2Idx = callOrder.indexOf('batch:M1:n2,n3');
            expect(batch1Idx).toBeGreaterThanOrEqual(0);
            expect(widthIdx).toBeGreaterThan(batch1Idx);
            expect(batch2Idx).toBeGreaterThan(widthIdx);
        } finally {
            setPathSpy.mockRestore();
            if (origBatchFn === undefined) {
                delete backend.yrs_drawing_set_node_positions;
            } else {
                backend.yrs_drawing_set_node_positions = origBatchFn;
            }
        }
    });

    test('falls back cleanly to per-op setYPath when yrs_drawing_set_node_positions is unavailable or throws', () => {
        const fontData = makeTestFontData();
        const bridge = new PatchSyncEngine('pm11b-fallback');
        bridge.initFromJson(fontData);

        const backend = rustDocStore.getRustDocBackend();
        const origBatchFn = backend.yrs_drawing_set_node_positions;

        // 1. Unavailable
        delete backend.yrs_drawing_set_node_positions;
        try {
            bridge.beginTransaction('fallback unavailable', null, {
                compileChangeSource: 'mouse-drag-outline',
                compileEditType: 'outline'
            });
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n0',
                '10 0',
                '20 10'
            );
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n1',
                '110 0',
                '120 10'
            );
            bridge.endTransaction();

            expect(
                bridge.getYValue([
                    'glyphs',
                    'base',
                    'layers',
                    'M1',
                    'nodePositionsById',
                    'n0'
                ])
            ).toBe('20 10');
            expect(
                bridge.getYValue([
                    'glyphs',
                    'base',
                    'layers',
                    'M1',
                    'nodePositionsById',
                    'n1'
                ])
            ).toBe('120 10');

            // 2. Throws
            backend.yrs_drawing_set_node_positions = jest.fn(() => {
                throw new Error('simulated wasm batch failure');
            });
            bridge.beginTransaction('fallback throws', null, {
                compileChangeSource: 'mouse-drag-outline',
                compileEditType: 'outline'
            });
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n0',
                '20 10',
                '30 20'
            );
            bridge.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n1',
                '120 10',
                '130 20'
            );
            bridge.endTransaction();

            expect(
                backend.yrs_drawing_set_node_positions
            ).toHaveBeenCalledTimes(1);
            expect(
                bridge.getYValue([
                    'glyphs',
                    'base',
                    'layers',
                    'M1',
                    'nodePositionsById',
                    'n0'
                ])
            ).toBe('30 20');
            expect(
                bridge.getYValue([
                    'glyphs',
                    'base',
                    'layers',
                    'M1',
                    'nodePositionsById',
                    'n1'
                ])
            ).toBe('130 20');
        } finally {
            if (origBatchFn === undefined) {
                delete backend.yrs_drawing_set_node_positions;
            } else {
                backend.yrs_drawing_set_node_positions = origBatchFn;
            }
        }
    });
});

describe('PM-12: do not block committedChangeRefreshQueue on slow workerSettledPromise or full overview repaint', () => {
    test('local pipelined refresh resolves without waiting on a slow workerSettledPromise and still dispatches glyphChanged after requestCompile', async () => {
        const fontModel = new Font(makeTestFontData());
        const prevFontManager = window.fontManager;
        const prevGlyphCanvas = window.glyphCanvas;
        const prevFontCompilation = window.fontCompilation;
        const prevOverview = window.glyphOverviewInstance;

        const events = [];
        const glyphChangedListener = (e) => {
            events.push(`glyphChanged:${e.detail.glyphNames.join(',')}`);
        };
        window.addEventListener('glyphChanged', glyphChangedListener);

        window.fontManager = {
            currentFont: { fontModel },
            workerCacheUpdatePromise: null
        };
        window.fontCompilation = {
            hasWorkerCacheDocument: () => true,
            canPipelineBehindPostedSyncSharedFont: () => true,
            isSharedMemoryUnifiedMode: () => true
        };
        window.glyphCanvas = {
            render: jest.fn(),
            clearIdleViewLock: jest.fn(),
            reapplyIdleViewLock: jest.fn(),
            outlineEditor: {
                active: true,
                glyphName: 'base',
                selectedDrawingId: 'M1',
                clearIdleLiveSidebearingPreview: jest.fn(),
                parseGlyphStack: () => [{ glyphName: 'base' }],
                canRefreshSelectedDrawingFromModelExactly: () => true
            }
        };
        window.glyphOverviewInstance = {
            renderGlyphOutlines: jest.fn(() => new Promise(() => {}))
        };

        let resolveWorkerSync;
        const slowWorkerSyncPromise = new Promise((resolve) => {
            resolveWorkerSync = resolve;
        });
        const requestCompile = jest.fn(async () => {
            events.push('requestCompile');
        });

        try {
            await handleCommittedChangeRefresh(
                [
                    makeEntry({
                        path: 'glyphs.base.layers.M1.shapes.0.nodes.0.x',
                        compileChangeSource: 'mouse-drag-outline',
                        originatingGlyphName: 'base',
                        originatingLayerId: 'M1'
                    })
                ],
                'local',
                {
                    requestCompile,
                    awaitWorkerSync: () => slowWorkerSyncPromise,
                    canPipelineWorkerSync: true
                }
            );

            // Resolved before slowWorkerSyncPromise settled!
            expect(requestCompile).toHaveBeenCalledTimes(1);
            expect(events).toEqual([
                'requestCompile',
                'glyphChanged:base,comp'
            ]);
        } finally {
            resolveWorkerSync();
            window.removeEventListener('glyphChanged', glyphChangedListener);
            window.fontManager = prevFontManager;
            window.glyphCanvas = prevGlyphCanvas;
            window.fontCompilation = prevFontCompilation;
            window.glyphOverviewInstance = prevOverview;
        }
    });

    test('refreshGlyphOverviewFromGlyphNames detaches slow renderGlyphOutlines fallback while dispatching glyphChanged synchronously', async () => {
        const prevOverview = window.glyphOverviewInstance;
        let resolveRender;
        const renderSpy = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveRender = resolve;
                })
        );
        window.glyphOverviewInstance = {
            currentLocation: {},
            renderGlyphOutlines: renderSpy
        };

        const glyphChangedSpy = jest.fn();
        window.addEventListener('glyphChanged', glyphChangedSpy);

        try {
            await refreshGlyphOverviewFromGlyphNames(['base'], {
                forceFullRender: true,
                skipComponentDependentExpansion: true
            });
            // Resolved immediately without awaiting renderSpy
            expect(glyphChangedSpy).toHaveBeenCalledTimes(1);
            expect(renderSpy).toHaveBeenCalledTimes(1);
        } finally {
            if (resolveRender) resolveRender();
            window.removeEventListener('glyphChanged', glyphChangedSpy);
            window.glyphOverviewInstance = prevOverview;
        }
    });
});
