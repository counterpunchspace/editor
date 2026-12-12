const Y = require('yjs');
const {
    applyDrawingDelta,
    buildDrawingDiffDelta,
    DRAWING_FORMAT_SPECIFIC_KEY,
    fromYDrawing,
    jsonToYDoc,
    mergeDrawingDeltaIntoYMap,
    setYPath
} = require('../js/change-bridge-ydoc');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    computeDrawingRecompositionClosure
} = require('../js/recomposition-closure');
const { invalidateHistoryStateCache } = require('../js/change-log');
const { RESTING_DRAWING_RUNTIME_KEYS } = require('../js/resting-drawing-json');
const { Font } = require('../js/babelfont-model');

function makeFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: {},
                kerning_rtl: {}
            },
            {
                id: 'M2',
                name: { dflt: 'Bold' },
                location: {},
                kerning: {},
                kerning_rtl: {}
            }
        ],
        instances: [],
        first_kern_groups: {},
        second_kern_groups: {},
        features: {
            classes: {},
            prefixes: {},
            features: []
        },
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                codepoints: [65],
                layers: [
                    {
                        id: 'L1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                id: 'p1',
                                closed: true,
                                nodes: [
                                    { id: 'n1', x: 50, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n2',
                                        x: 550,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 300,
                                        y: 700,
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
                name: 'B',
                category: 'Base',
                codepoints: [66],
                layers: [
                    {
                        id: 'LB1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 7 sync/model audit fixes', () => {
    afterEach(() => {
        delete window.fontManager;
    });

    describe('Item 1: symmetric conflict-path expansion in undo/redo guards', () => {
        test('blocks undoing a glyph rename after a collaborator edits the renamed glyph', () => {
            const engine = new PatchSyncEngine('win-1');
            const fontJson = makeFontJson();
            engine.initFromJson(fontJson);

            engine.renameGlyphs(
                [
                    {
                        oldName: 'A',
                        newName: 'A.renamed',
                        glyph: fontJson.glyphs[0]
                    }
                ],
                'Rename A'
            );

            // Simulate a collaborator editing the renamed glyph's width.
            engine._noteCollaboratorTouches([
                'glyphs.A.renamed:layers.L1:width'
            ]);

            const problems = [];
            engine.onHistoryReplayProblem((problem) => problems.push(problem));
            const result = engine.undo(undefined, null, null, 'overview');

            expect(result).toBeNull();
            expect(problems).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        kind: 'blocked',
                        reason: 'collaborator-edit',
                        historyAction: 'undo'
                    })
                ])
            );
        });

        test('blocks undoing an indexed-array add after a collaborator sets a later index', () => {
            const engine = new PatchSyncEngine('win-1');
            engine.initFromJson(makeFontJson());

            engine.recordAdd(['masters', 1], {
                id: 'M_NEW',
                name: { dflt: 'Medium' },
                location: {},
                kerning: {},
                kerning_rtl: {}
            });

            // Collaborator edits index 2 (shifted by the add at index 1).
            engine._noteCollaboratorTouches(['masters.2.name']);

            const result = engine.undo(undefined, null, null, 'font');
            expect(result).toBeNull();
        });

        test('blocks undoing an indexed-array add when a later active own edit on another surface sets a higher index', () => {
            const engine = new PatchSyncEngine('win-1');
            engine.initFromJson(makeFontJson());

            engine.recordAdd(['masters', 1], {
                id: 'M_NEW',
                name: { dflt: 'Medium' },
                location: {},
                kerning: {},
                kerning_rtl: {}
            });

            // Own edit on a different surface (canvas affinity) sets masters.2.kerning.
            engine.beginTransaction('Kerning edit', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.recordChange(['masters', 2], 'kerning', {}, { 'A,B': -20 });
            engine.endTransaction();
            engine.getChangeLog().at(-1).undoSurfaceAffinity = 'canvas';
            invalidateHistoryStateCache(engine.getChangeLog());

            // Undoing the font-surface masters.1 add must be blocked by masters.2.kerning.
            const result = engine.undo(undefined, null, null, 'font');
            expect(result).toBeNull();
        });
    });

    describe('Item 2: historyEntryChangesInterpolationStructure reads replay values', () => {
        test('allows undoing a pure point-move shapes edit with undefined oldValue/newValue (replay values set) after collaborator adds a drawing', () => {
            const engine = new PatchSyncEngine('win-1');
            engine.initFromJson(makeFontJson());

            const beforeShapes = [
                {
                    id: 'p1',
                    closed: true,
                    nodes: [
                        { id: 'n1', x: 50, y: 0, nodetype: 'Line' },
                        { id: 'n2', x: 550, y: 0, nodetype: 'Line' },
                        { id: 'n3', x: 300, y: 700, nodetype: 'Line' }
                    ]
                }
            ];
            const afterShapes = [
                {
                    id: 'p1',
                    closed: true,
                    nodes: [
                        { id: 'n1', x: 60, y: 0, nodetype: 'Line' },
                        { id: 'n2', x: 550, y: 0, nodetype: 'Line' },
                        { id: 'n3', x: 300, y: 700, nodetype: 'Line' }
                    ]
                }
            ];

            engine.beginTransaction('Move point', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'outline'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'L1'],
                'shapes',
                beforeShapes,
                afterShapes
            );
            engine.endTransaction();

            // Simulate linked-window / label-bearing entry where oldValue/newValue are omitted
            // and authoritative snapshots live in replayOldValue/replayNewValue.
            const lastEntry = engine.getChangeLog().at(-1);
            lastEntry.oldValue = undefined;
            lastEntry.newValue = undefined;
            lastEntry.replayOldValue = beforeShapes;
            lastEntry.replayNewValue = afterShapes;

            // Collaborator adds a different drawing to glyph A.
            engine._noteCollaboratorTouches(['glyphs.A:layers.L_COLLAB']);

            // Topology did not change -> undo must be allowed!
            const result = engine.undo('A', 'L1', null, 'canvas');
            expect(result).not.toBeNull();
        });

        test('still blocks undoing a topology-changing drawing-snapshot when snapshots live in replayOldValue/replayNewValue', () => {
            const engine = new PatchSyncEngine('win-1');
            engine.initFromJson(makeFontJson());

            const beforeSnap = {
                id: 'L1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: [
                    {
                        id: 'p1',
                        closed: true,
                        nodes: [
                            { id: 'n1', x: 50, y: 0, nodetype: 'Line' },
                            { id: 'n2', x: 550, y: 0, nodetype: 'Line' },
                            { id: 'n3', x: 300, y: 700, nodetype: 'Line' }
                        ]
                    }
                ]
            };
            const afterSnap = {
                ...beforeSnap,
                shapes: [
                    {
                        id: 'p1',
                        closed: true,
                        nodes: [
                            { id: 'n1', x: 50, y: 0, nodetype: 'Line' },
                            { id: 'n2', x: 550, y: 0, nodetype: 'Line' }
                        ]
                    }
                ]
            };

            engine.beginTransaction('Delete node', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine._txBufferedOperations.push({
                op: 'set',
                path: ['glyphs', 'A', 'layers', 'L1'],
                oldValue: undefined,
                newValue: undefined,
                applyPath: ['glyphs', 'A', 'layers', 'L1'],
                applyOldValue: beforeSnap,
                applyNewValue: afterSnap,
                applyMode: 'drawing-snapshot',
                originatingGlyphName: 'A',
                originatingLayerId: 'L1'
            });
            engine.endTransaction();

            const lastEntry = engine.getChangeLog().at(-1);
            lastEntry.oldValue = undefined;
            lastEntry.newValue = undefined;
            lastEntry.replayOldValue = beforeSnap;
            lastEntry.replayNewValue = afterSnap;

            engine._noteCollaboratorTouches(['glyphs.A:layers.L_COLLAB']);

            const result = engine.undo('A', 'L1', null, 'canvas');
            expect(result).toBeNull();
        });
    });

    describe('Item 3: _buildSparseDrawingDelta records null tombstones in oldValues', () => {
        test('undoing a sparse drawing delta removes newly-added optional keys from Y.Doc', () => {
            const engine = new PatchSyncEngine('win-1');
            engine.initFromJson(makeFontJson());

            const prev = {
                id: 'L1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: []
            };
            const next = {
                id: 'L1',
                background_layer_id: 'BG1',
                format_specific: { metric_left: '=B' }
            };

            const sparse = engine._buildSparseDrawingDelta(prev, next, 'L1');
            expect(sparse).not.toBeNull();
            expect(sparse.delta).toEqual({
                id: 'L1',
                background_layer_id: 'BG1',
                format_specific: { metric_left: '=B' }
            });
            expect(sparse.oldValues).toEqual({
                background_layer_id: null,
                format_specific: null
            });

            // Apply forward delta, then undo delta via _applyDrawingDelta.
            engine._applyDrawingDelta('A', 'L1', sparse.delta);
            let stored = fromYDrawing(
                engine.getYValue(['glyphs', 'A', 'layers', 'L1'])
            );
            expect(stored.background_layer_id).toBe('BG1');
            expect(stored.format_specific).toEqual({ metric_left: '=B' });

            engine._applyDrawingDelta('A', 'L1', sparse.oldValues);
            stored = fromYDrawing(
                engine.getYValue(['glyphs', 'A', 'layers', 'L1'])
            );
            expect(stored.background_layer_id).toBeUndefined();
            expect(stored.format_specific).toBeUndefined();
        });
    });

    describe('Item 4: _syncRemoteJsonFromYDoc syncs glyph-level keys even when undoScope is layer', () => {
        test('patches glyph-level format_specific change when entry.undoScope is layer', () => {
            const engine = new PatchSyncEngine('win-1');
            const fontJson = makeFontJson();
            engine.initFromJson(fontJson);

            // Mutate Y.Doc directly to simulate an incoming remote glyph-level write.
            const glyphDocId = engine.glyphDocumentIdForName('A');
            const glyphDoc = engine.getDocumentInstance(glyphDocId);
            glyphDoc.transact(() => {
                setYPath(
                    glyphDoc.getMap('glyph'),
                    ['format_specific', 'metric_left'],
                    '=B'
                );
            });

            engine._syncRemoteJsonFromYDoc([
                {
                    id: 1,
                    timestamp: Date.now(),
                    transactionDurationMs: null,
                    windowId: 'win-2',
                    windowRoleLabel: 'Peer',
                    historyItemId: 'h-1',
                    historyAction: 'change',
                    targetHistoryItemId: null,
                    transactionLabel: 'Metrics key',
                    transactionId: null,
                    op: 'set',
                    undoScope: 'layer',
                    undoSurfaceAffinity: null,
                    path: 'glyphs.A:format_specific.metric_left',
                    oldValue: undefined,
                    newValue: '=B',
                    historyTargetType: null,
                    historyTargetKey: null,
                    historyTargetLabel: null,
                    originatingGlyphName: 'A',
                    originatingLayerId: 'L1',
                    workerReplayTargets: [{ glyphName: 'A', layerId: 'L1' }],
                    glyphRenames: []
                }
            ]);

            expect(engine.getDocView().glyphs[0].format_specific).toEqual({
                metric_left: '=B'
            });
        });
    });

    describe('Item 5: buildDrawingDiffDelta avoids spurious empty-list diffs and protects identity keys', () => {
        test('returns null when base has empty anchors/guides and drawingJson omits them', () => {
            const base = {
                id: 'L1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: [],
                anchors: [],
                guides: []
            };
            const modelJson = {
                id: 'L1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: []
            };
            const delta = buildDrawingDiffDelta(modelJson, base, 'L1', (v) =>
                structuredClone(v)
            );
            expect(delta).toBeNull();
        });

        test('emits empty array when non-empty anchors are cleared and omitted from drawingJson', () => {
            const base = {
                id: 'L1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: [],
                anchors: [{ id: 'a1', name: 'top', x: 100, y: 200 }],
                guides: []
            };
            const modelJson = {
                id: 'L1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: []
            };
            const delta = buildDrawingDiffDelta(modelJson, base, 'L1', (v) =>
                structuredClone(v)
            );
            expect(delta).toEqual({ id: 'L1', anchors: [] });
        });

        test('never emits null for identity, runtime, or infrastructure keys', () => {
            const runtimeKey = RESTING_DRAWING_RUNTIME_KEYS[0];
            const base = {
                id: 'L1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: [],
                anchorsById: {},
                [runtimeKey]: true
            };
            const modelJson = {
                id: 'L1',
                shapes: []
            };
            const delta = buildDrawingDiffDelta(modelJson, base, 'L1', (v) =>
                structuredClone(v)
            );
            expect(delta).toBeNull();
        });
    });

    describe('Item 6: recomposition-closure includes manual composites of metrics-key dependents in invalidateTargets', () => {
        test('includes manual composite nacute in invalidateTargets and allTargets when l -> n (keyed) -> nacute (manual)', () => {
            const fontData = {
                upm: 1000,
                axes: [],
                masters: [
                    {
                        id: 'M1',
                        name: { dflt: 'Regular' },
                        location: {},
                        kerning: {},
                        kerning_rtl: {}
                    }
                ],
                instances: [],
                glyphs: [
                    {
                        name: 'l',
                        category: 'Base',
                        layers: [
                            {
                                id: 'L_l',
                                width: 300,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                shapes: [
                                    {
                                        id: 'pl',
                                        closed: true,
                                        nodes: [
                                            {
                                                id: 'nl1',
                                                x: 80,
                                                y: 0,
                                                nodetype: 'Line'
                                            },
                                            {
                                                id: 'nl2',
                                                x: 220,
                                                y: 0,
                                                nodetype: 'Line'
                                            },
                                            {
                                                id: 'nl3',
                                                x: 150,
                                                y: 700,
                                                nodetype: 'Line'
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    },
                    {
                        name: 'n',
                        category: 'Base',
                        format_specific: { metric_left: '=l' },
                        layers: [
                            {
                                id: 'L_n',
                                width: 600,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                shapes: [
                                    {
                                        id: 'pn',
                                        closed: true,
                                        nodes: [
                                            {
                                                id: 'nn1',
                                                x: 50,
                                                y: 0,
                                                nodetype: 'Line'
                                            },
                                            {
                                                id: 'nn2',
                                                x: 550,
                                                y: 0,
                                                nodetype: 'Line'
                                            },
                                            {
                                                id: 'nn3',
                                                x: 300,
                                                y: 500,
                                                nodetype: 'Line'
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    },
                    {
                        name: 'nacute',
                        category: 'Base',
                        layers: [
                            {
                                id: 'L_nacute',
                                width: 600,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                shapes: [
                                    {
                                        id: 'cn',
                                        reference: 'n',
                                        transform: {
                                            translation: [0, 0],
                                            scale: [1, 1],
                                            rotation: 0,
                                            skew: [0, 0]
                                        }
                                    }
                                ]
                            }
                        ]
                    }
                ]
            };

            const fontModel = new Font(fontData);
            const closure = computeDrawingRecompositionClosure({
                sourceTargets: [{ glyphName: 'l', layerId: 'L_l' }],
                editKinds: new Set(['sidebearing']),
                scope: 'all',
                fontModel,
                activeDrawingId: 'L_l',
                sourceGlyphName: 'l'
            });

            expect(closure.recomposeTargets.map((t) => t.glyphName)).toContain(
                'n'
            );
            expect(
                closure.recomposeTargets.map((t) => t.glyphName)
            ).not.toContain('nacute');
            expect(closure.invalidateTargets.map((t) => t.glyphName)).toContain(
                'nacute'
            );
            expect(closure.allTargets.map((t) => t.glyphName)).toContain(
                'nacute'
            );
        });
    });

    describe('Item 7: setYPath does not eagerly call toYType before in-place map/array/equal-leaf branches', () => {
        test('updating an existing drawing map with a partial object containing shapes does not throw via toYType', () => {
            const doc = new Y.Doc();
            const fontMap = doc.getMap('font');
            jsonToYDoc(makeFontJson(), fontMap);
            const glyphMap = fontMap.get('glyphs').get('A');

            // Partial drawing object has `shapes` without `width`/`master`.
            // Eager toYType(value) would invoke drawingToYMap(value) and throw RestingDrawingWriteError.
            expect(() => {
                setYPath(glyphMap, ['layers', 'L1'], {
                    id: 'L1',
                    width: 620,
                    shapes: []
                });
            }).not.toThrow();

            const updated = fromYDrawing(glyphMap.get('layers').get('L1'));
            expect(updated.width).toBe(620);
            expect(updated.shapes).toEqual([]);
        });
    });

    describe('Item 8: mergeDrawingDeltaIntoYMap preserves PM-37 and PM-12 invariants', () => {
        test('empties format_specific in place without deleting the Y.Map and strips runtime keys', () => {
            const doc = new Y.Doc();
            const fontMap = doc.getMap('font');
            jsonToYDoc(makeFontJson(), fontMap);
            const drawingMap = fontMap
                .get('glyphs')
                .get('A')
                .get('layers')
                .get('L1');

            applyDrawingDelta(fontMap, 'A', 'L1', {
                format_specific: { foo: 'bar' }
            });
            const fsMapBefore = drawingMap.get(DRAWING_FORMAT_SPECIFIC_KEY);
            expect(fsMapBefore).toBeInstanceOf(Y.Map);
            expect(fsMapBefore.get('foo')).toBe('bar');

            // Nulling format_specific must empty the SAME Y.Map instance (PM-12).
            mergeDrawingDeltaIntoYMap(drawingMap, {
                format_specific: null,
                width: null
            });
            expect(drawingMap.get(DRAWING_FORMAT_SPECIFIC_KEY)).toBe(
                fsMapBefore
            );
            expect(fsMapBefore.size).toBe(0);
            // Identity key `width` is protected from null deletion (PM-37).
            expect(drawingMap.get('width')).toBe(600);
        });
    });
});
