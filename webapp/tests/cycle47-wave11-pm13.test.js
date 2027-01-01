jest.mock('../js/logger', () => ({
    Logger: class {
        log() {}
        warn() {}
        error() {}
    }
}));

import { Font } from '../js/babelfont-model';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import * as rustDocStore from '../js/rust-doc-store';
import * as ydocBridge from '../js/change-bridge-ydoc';
import {
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY
} from '../js/filesystem-plugins/cloud-document-set';

function makeNodeBatchFontData() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { family_name: { dflt: 'PM13Test' } },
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
                                    },
                                    {
                                        id: 'n3',
                                        x: 10,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [{ name: 'top', x: 60, y: 220 }],
                        guides: []
                    }
                ]
            }
        ]
    };
}

function makeCompositeFontData() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { family_name: { dflt: 'PM13CompositeTest' } },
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
                        width: 500,
                        shapes: [
                            {
                                id: 'p-base',
                                closed: true,
                                nodes: [
                                    { id: 'b0', x: 20, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'b1',
                                        x: 120,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'b2',
                                        x: 120,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [{ name: 'top', x: 70, y: 220 }],
                        guides: []
                    }
                ]
            },
            {
                name: 'mark',
                id: 'id-mark',
                category: 'Mark',
                codepoints: [769],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 0,
                        shapes: [
                            {
                                id: 'p-mark',
                                closed: true,
                                nodes: [
                                    { id: 'm0', x: 0, y: 0, nodetype: 'Line' },
                                    { id: 'm1', x: 40, y: 0, nodetype: 'Line' },
                                    { id: 'm2', x: 20, y: 60, nodetype: 'Line' }
                                ]
                            }
                        ],
                        anchors: [{ name: '_top', x: 20, y: 0 }],
                        guides: []
                    }
                ]
            },
            {
                name: 'comp1',
                id: 'id-comp1',
                category: 'Base',
                codepoints: [225],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        background_layer_id: 'bg-M1',
                        shapes: [
                            {
                                id: 'c1-base',
                                reference: 'base',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                },
                                format_specific: {
                                    'com.counterpunch.automaticAlignment': true
                                }
                            },
                            {
                                id: 'c1-mark',
                                reference: 'mark',
                                transform: {
                                    translation: [50, 220],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                },
                                format_specific: {
                                    'com.counterpunch.automaticAlignment': true
                                }
                            }
                        ],
                        anchors: [],
                        guides: []
                    },
                    {
                        id: 'bg-M1',
                        is_background: true,
                        master: { type: 'FreeFloating', location: {} },
                        width: 500,
                        shapes: [
                            {
                                id: 'bg-c1',
                                closed: true,
                                nodes: [
                                    { id: 'bg0', x: 0, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'bg1',
                                        x: 50,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'bg2',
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
                name: 'comp2',
                id: 'id-comp2',
                category: 'Base',
                codepoints: [224],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: [
                            {
                                id: 'c2-base',
                                reference: 'base',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                },
                                format_specific: {
                                    'com.counterpunch.automaticAlignment': true
                                }
                            },
                            {
                                id: 'c2-mark',
                                reference: 'mark',
                                transform: {
                                    translation: [50, 220],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                },
                                format_specific: {
                                    'com.counterpunch.automaticAlignment': true
                                }
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                name: 'compUnchanged',
                id: 'id-compUnchanged',
                category: 'Base',
                codepoints: [226],
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: [
                            {
                                id: 'cu-base',
                                reference: 'base',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                },
                                format_specific: {
                                    'com.counterpunch.automaticAlignment': false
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

function getBaseNodes(fontData) {
    return fontData.glyphs.find((g) => g.name === 'base').layers[0].shapes[0]
        .nodes;
}

describe('PM-13: undoSync / redoSync hot-path optimizations', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.fontManager;
    });

    describe('1. _replayHistoryEntries batches consecutive nodePositionsById set entries', () => {
        test('uses setYDrawingNodePositionsBatch on undo/redo and preserves ordering around non-node entries', () => {
            const fontData = makeNodeBatchFontData();
            const engine = new PatchSyncEngine('pm13-batch-replay');
            engine.initFromJson(fontData);

            const backend = rustDocStore.getRustDocBackend();
            const origBatchFn = backend.yrs_drawing_set_node_positions;
            const origSetPath = backend.yrs_map_set_path;
            const callOrder = [];

            backend.yrs_drawing_set_node_positions = jest.fn(
                (yrsHandle, mapRefId, drawingId, entriesJson) => {
                    const entries = JSON.parse(entriesJson);
                    callOrder.push(
                        `batch:${drawingId}:${entries.map(([id]) => id).join(',')}`
                    );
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

            const batchSpy = jest.spyOn(
                ydocBridge,
                'setYDrawingNodePositionsBatch'
            );

            try {
                // Commit a transaction with:
                //   run 1: n0, n1
                //   non-node op: width (breaks run)
                //   run 2: n2, n3
                engine.beginTransaction('Move nodes + width', null, {
                    compileChangeSource: 'mouse-drag-outline',
                    compileEditType: 'outline',
                    originatingGlyphName: 'base',
                    originatingLayerId: 'M1'
                });
                engine.recordChange(
                    ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                    'n0',
                    ydocBridge.encodePackedXY(10, 0),
                    ydocBridge.encodePackedXY(30, 5)
                );
                engine.recordChange(
                    ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                    'n1',
                    ydocBridge.encodePackedXY(110, 0),
                    ydocBridge.encodePackedXY(130, 5)
                );
                engine.recordChange(
                    ['glyphs', 'base', 'layers', 'M1'],
                    'width',
                    600,
                    640
                );
                engine.recordChange(
                    ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                    'n2',
                    ydocBridge.encodePackedXY(110, 200),
                    ydocBridge.encodePackedXY(130, 205)
                );
                engine.recordChange(
                    ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                    'n3',
                    ydocBridge.encodePackedXY(10, 200),
                    ydocBridge.encodePackedXY(30, 205)
                );
                engine.endTransaction();

                batchSpy.mockClear();
                callOrder.length = 0;

                const setPathSpy = jest
                    .spyOn(backend, 'yrs_map_set_path')
                    .mockImplementation((h, r, pathJson, valJson, has, ins) => {
                        const segs = JSON.parse(pathJson);
                        if (segs[segs.length - 1] === 'width')
                            callOrder.push(`set:${segs.join('.')}`);
                        return origSetPath.call(
                            backend,
                            h,
                            r,
                            pathJson,
                            valJson,
                            has,
                            ins
                        );
                    });

                const undoResult = engine.undo('base', 'M1');
                expect(undoResult).not.toBeNull();
                // Undo reverses entry order: [n3, n2], then width, then [n1, n0].
                expect(batchSpy).toHaveBeenCalledTimes(2);
                expect(callOrder).toEqual([
                    'batch:M1:n3,n2',
                    'set:layers.M1.width',
                    'batch:M1:n1,n0'
                ]);

                const nodesAfterUndo = getBaseNodes(engine._docView());
                expect(nodesAfterUndo.map((n) => [n.x, n.y])).toEqual([
                    [10, 0],
                    [110, 0],
                    [110, 200],
                    [10, 200]
                ]);
                expect(engine._docView().glyphs[0].layers[0].width).toBe(600);

                batchSpy.mockClear();
                callOrder.length = 0;

                const redoResult = engine.redo('base', 'M1');
                expect(redoResult).not.toBeNull();
                // Redo preserves forward order: [n0, n1], then width, then [n2, n3].
                expect(batchSpy).toHaveBeenCalledTimes(2);
                expect(callOrder).toEqual([
                    'batch:M1:n0,n1',
                    'set:layers.M1.width',
                    'batch:M1:n2,n3'
                ]);

                const nodesAfterRedo = getBaseNodes(engine._docView());
                expect(nodesAfterRedo.map((n) => [n.x, n.y])).toEqual([
                    [30, 5],
                    [130, 5],
                    [130, 205],
                    [30, 205]
                ]);
                expect(engine._docView().glyphs[0].layers[0].width).toBe(640);

                setPathSpy.mockRestore();
            } finally {
                if (origBatchFn === undefined)
                    delete backend.yrs_drawing_set_node_positions;
                else backend.yrs_drawing_set_node_positions = origBatchFn;
                engine.destroy();
            }
        });

        test('falls back cleanly to per-entry replay when setYDrawingNodePositionsBatch returns false or throws', () => {
            const fontData = makeNodeBatchFontData();
            const engine = new PatchSyncEngine('pm13-batch-fallback');
            engine.initFromJson(fontData);

            engine.beginTransaction('Move nodes', null, {
                compileChangeSource: 'mouse-drag-outline',
                compileEditType: 'outline',
                originatingGlyphName: 'base',
                originatingLayerId: 'M1'
            });
            engine.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n0',
                ydocBridge.encodePackedXY(10, 0),
                ydocBridge.encodePackedXY(40, 10)
            );
            engine.recordChange(
                ['glyphs', 'base', 'layers', 'M1', 'nodePositionsById'],
                'n1',
                ydocBridge.encodePackedXY(110, 0),
                ydocBridge.encodePackedXY(140, 10)
            );
            engine.endTransaction();

            // Return false on undo -> fallback must still restore all nodes.
            const batchSpy = jest
                .spyOn(ydocBridge, 'setYDrawingNodePositionsBatch')
                .mockReturnValueOnce(false);
            expect(engine.undo('base', 'M1')).not.toBeNull();
            expect(batchSpy).toHaveBeenCalledTimes(1);
            expect(
                getBaseNodes(engine._docView())
                    .slice(0, 2)
                    .map((n) => [n.x, n.y])
            ).toEqual([
                [10, 0],
                [110, 0]
            ]);

            // Throw on redo -> fallback must still apply all nodes.
            batchSpy.mockImplementationOnce(() => {
                throw new Error('simulated batch failure');
            });
            expect(engine.redo('base', 'M1')).not.toBeNull();
            expect(batchSpy).toHaveBeenCalledTimes(2);
            expect(
                getBaseNodes(engine._docView())
                    .slice(0, 2)
                    .map((n) => [n.x, n.y])
            ).toEqual([
                [40, 10],
                [140, 10]
            ]);

            engine.destroy();
        });
    });

    describe('2 & 3. Derived drawing batching, single-transaction revision stamping, and drawingScoped sync targets', () => {
        test('undo/redo with multiple auto-aligned composite dependents opens <= 1 txn per dependent glyph, keeps glyphRevisions monotonic, and preserves drawingScoped: true', () => {
            const fontData = makeCompositeFontData();
            const engine = new PatchSyncEngine('pm13-composite-resettle');
            const afterSyncEvents = [];
            engine.onAfterSync((info) => afterSyncEvents.push(info));
            engine.initFromJson(fontData);
            const liveDocView = engine._docView();
            const fontModel = new Font(liveDocView);

            // Wire fontModel so _resettleDerivedDrawingsAfterOriginReplay runs
            // recomposition (and also updates comp1's paired background drawing
            // so comp1 has 2 derived drawings on the same glyph document).
            window.fontManager = { currentFont: { fontModel } };
            const origRebuild =
                fontModel.rebuildAutomaticCompositesForGlyphs.bind(fontModel);
            jest.spyOn(
                fontModel,
                'rebuildAutomaticCompositesForGlyphs'
            ).mockImplementation((...args) => {
                const res = origRebuild(...args);
                const docView = engine._docView();
                const baseWidth = docView.glyphs.find((g) => g.name === 'base')
                    .layers[0].width;
                for (const name of ['comp1', 'comp2']) {
                    const g = docView.glyphs.find((gl) => gl.name === name);
                    if (g?.layers?.[0]) {
                        g.layers[0].width = baseWidth;
                        const markComp = g.layers[0].shapes?.[1];
                        if (markComp?.transform) {
                            markComp.transform = {
                                ...markComp.transform,
                                translation: [baseWidth - 450, 220]
                            };
                        }
                    }
                    if (name === 'comp1' && g?.layers?.[1]) {
                        g.layers[1].width = baseWidth;
                    }
                }
                return new Set([...(res ?? []), 'comp1', 'comp2']);
            });

            // Forward commit: edit base width + simulate derived writes to comp1,
            // comp2, AND an unchanged derived path on compUnchanged that will
            // NOT be resettled on undo.
            engine.beginTransaction('Widen base', null, {
                compileChangeSource: 'metrics-edit',
                compileEditType: 'outline',
                originatingGlyphName: 'base',
                originatingLayerId: 'M1'
            });
            engine.recordChange(
                ['glyphs', 'base', 'layers', 'M1'],
                'width',
                500,
                560
            );
            engine.recordChange(
                ['glyphs', 'comp1', 'layers', 'M1'],
                'width',
                500,
                560
            );
            engine.recordChange(
                ['glyphs', 'comp1', 'layers', 'bg-M1'],
                'width',
                500,
                560
            );
            engine.recordChange(
                ['glyphs', 'comp2', 'layers', 'M1'],
                'width',
                500,
                560
            );
            engine.recordChange(
                ['glyphs', 'compUnchanged', 'layers', 'M1'],
                'width',
                500,
                500
            );
            engine.endTransaction();

            const baseDocId = engine.documentIdForPath(['glyphs', 'base']);
            const comp1DocId = engine.documentIdForPath(['glyphs', 'comp1']);
            const comp2DocId = engine.documentIdForPath(['glyphs', 'comp2']);
            const baseDoc = engine._docForId(baseDocId);
            const comp1Doc = engine._docForId(comp1DocId);
            const comp2Doc = engine._docForId(comp2DocId);
            expect(baseDoc).toBeTruthy();
            expect(comp1Doc).toBeTruthy();
            expect(comp2Doc).toBeTruthy();

            const parseClock = (rev) => {
                const m = String(rev || '').match(/:(\d+)/);
                return m ? Number(m[1]) : 0;
            };
            const readRevClock = (doc) =>
                parseClock(
                    doc.getMap(GLYPH_SYNC_MAP_KEY).get(GLYPH_SYNC_REVISION_KEY)
                );
            const revBeforeUndo = {
                base: readRevClock(baseDoc),
                comp1: readRevClock(comp1Doc),
                comp2: readRevClock(comp2Doc)
            };

            let comp1TopLevelTxns = 0;
            let comp2TopLevelTxns = 0;
            const onComp1Update = () => {
                comp1TopLevelTxns += 1;
            };
            const onComp2Update = () => {
                comp2TopLevelTxns += 1;
            };
            comp1Doc.on('update', onComp1Update);
            comp2Doc.on('update', onComp2Update);
            const catchUpStampSpy = jest.spyOn(
                engine,
                '_stampGlyphCatchUpRevisions'
            );
            afterSyncEvents.length = 0;

            const undoResult = engine.undo('base', 'M1');
            expect(undoResult).not.toBeNull();

            // Each dependent glyph Y.Doc emitted only 1 top-level transaction
            // update (even though comp1 resettled BOTH M1 and bg-M1 AND stamped
            // its revision in that same transaction!).
            expect(comp1TopLevelTxns).toBe(1);
            expect(comp2TopLevelTxns).toBe(1);
            // No 2nd catch-up revision transaction was needed!
            expect(catchUpStampSpy).toHaveBeenCalledWith([]);

            // Revisions advanced monotonically on base, comp1, and comp2.
            const revAfterUndo = {
                base: readRevClock(baseDoc),
                comp1: readRevClock(comp1Doc),
                comp2: readRevClock(comp2Doc)
            };
            expect(revAfterUndo.base).toBeGreaterThan(revBeforeUndo.base);
            expect(revAfterUndo.comp1).toBeGreaterThan(revBeforeUndo.comp1);
            expect(revAfterUndo.comp2).toBeGreaterThan(revBeforeUndo.comp2);
            expect(
                new Set([
                    revAfterUndo.base,
                    revAfterUndo.comp1,
                    revAfterUndo.comp2
                ]).size
            ).toBe(3);

            // Unchanged derived path on compUnchanged did NOT force a null
            // fallback -> onAfterSync preserved `drawingScoped: true`.
            expect(afterSyncEvents.length).toBeGreaterThan(0);
            expect(
                afterSyncEvents[afterSyncEvents.length - 1].drawingScoped
            ).toBe(true);

            // Redo should also emit only 1 top-level transaction per dependent
            // glyph, advance revisions monotonically, and preserve drawingScoped: true.
            comp1TopLevelTxns = 0;
            comp2TopLevelTxns = 0;
            catchUpStampSpy.mockClear();
            afterSyncEvents.length = 0;

            const redoResult = engine.redo('base', 'M1');
            expect(redoResult).not.toBeNull();
            expect(comp1TopLevelTxns).toBe(1);
            expect(comp2TopLevelTxns).toBe(1);
            expect(catchUpStampSpy).toHaveBeenCalledWith([]);
            comp1Doc.off('update', onComp1Update);
            comp2Doc.off('update', onComp2Update);

            const revAfterRedo = {
                base: readRevClock(baseDoc),
                comp1: readRevClock(comp1Doc),
                comp2: readRevClock(comp2Doc)
            };
            expect(revAfterRedo.base).toBeGreaterThan(revAfterUndo.base);
            expect(revAfterRedo.comp1).toBeGreaterThan(revAfterUndo.comp1);
            expect(revAfterRedo.comp2).toBeGreaterThan(revAfterUndo.comp2);
            expect(
                afterSyncEvents[afterSyncEvents.length - 1].drawingScoped
            ).toBe(true);

            engine.destroy();
        });

        test('_syncRemoteJsonFromYDoc skips _patchDrawingFromYDoc for targets already in syncedTargets', () => {
            const fontData = makeNodeBatchFontData();
            const engine = new PatchSyncEngine('pm13-skip-synced');
            engine.initFromJson(fontData);

            const patchSpy = jest.spyOn(engine, '_patchDrawingFromYDoc');
            const syncedTargets = new Set(['base\0M1']);
            const res = engine._syncRemoteJsonFromYDoc(
                [
                    {
                        id: 1,
                        timestamp: 1000,
                        windowId: 'w1',
                        windowRoleLabel: 'Main',
                        historyItemId: 'h1',
                        historyAction: 'undo',
                        op: 'set',
                        undoScope: 'layer',
                        path: 'glyphs.base.layers.M1.width',
                        workerReplayTargets: [
                            { glyphName: 'base', layerId: 'M1' }
                        ]
                    }
                ],
                syncedTargets
            );

            expect(patchSpy).not.toHaveBeenCalled();
            expect(res.drawingsByGlyph.get('base')?.has('M1')).toBe(true);

            engine.destroy();
        });
    });
});
