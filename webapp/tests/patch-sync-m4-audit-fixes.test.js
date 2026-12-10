/**
 * Regression tests for Mega-Round 4 Y.Doc ↔ model sync, undo/redo, and
 * change-bridge-init fixes.
 */

const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    deleteYPath,
    fromYType,
    jsonToCoreFontMap,
    jsonToYDoc
} = require('../js/change-bridge-ydoc');
const { runBridgeUndoRedo } = require('../js/change-bridge-init');

function makeTestFont() {
    return {
        upm: 1000,
        version: [1, 0],
        axes: [],
        masters: [
            {
                name: { dflt: 'Regular' },
                id: 'm1',
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        first_kern_groups: { grpA: ['A'] },
        second_kern_groups: { grpB: ['A'] },
        format_specific: {
            'com.example.plugin': { enabled: true }
        },
        glyphs: [
            {
                name: 'A',
                id: 'gid-A',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'm1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                id: 'p1',
                                closed: true,
                                format_specific: {
                                    'com.example.flag': true,
                                    'keep': 1
                                },
                                nodes: [
                                    {
                                        id: 'n1',
                                        x: 0,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 500,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 250,
                                        y: 700,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [
                            { id: 'a1', name: 'top', x: 250, y: 720 },
                            { id: 'a2', name: 'bottom', x: 250, y: -20 }
                        ]
                    }
                ]
            }
        ],
        names: {},
        features: {
            classes: {},
            prefixes: {},
            features: [
                ['liga', { code: 'sub f i by f_i;' }],
                ['kern', { code: 'pos A V -50;' }]
            ]
        }
    };
}

function applyCollaboratorTouch(engine, path, op = 'set') {
    const documentId = engine.glyphDocumentIdForName('A');
    const remoteDoc = new Y.Doc();
    Y.applyUpdate(remoteDoc, engine.encodeDocumentState(documentId));
    const before = Y.encodeStateVector(remoteDoc);
    remoteDoc.transact(() => {
        // Minimal non-noop write on the glyph doc so applyRemoteUpdate runs
        // through the real collaborator-touch recording path.
        remoteDoc.getMap('glyph').set('_collabPing', Math.random());
    });
    const update = Y.encodeStateAsUpdate(remoteDoc, before);
    remoteDoc.destroy();
    engine.applyRemoteUpdate(
        update,
        [
            {
                id: 9999,
                timestamp: Date.now(),
                windowId: 'collab-win',
                windowRoleLabel: 'Collab',
                historyItemId: 'collab-item',
                historyAction: 'change',
                targetHistoryItemId: null,
                transactionLabel: 'Collab edit',
                transactionId: null,
                op,
                undoScope: 'layer',
                path,
                oldValue: 0,
                newValue: 1,
                workerReplayTargets: [{ glyphName: 'A', layerId: 'm1' }],
                glyphRenames: []
            }
        ],
        undefined,
        documentId,
        { captureInUndo: false, fromCollaborator: true }
    );
}

describe('Mega-Round 4 sync & model audit fixes', () => {
    test('Item 1a: _buildGranularIndexedArraySyncOperations emits id-keyed anchor paths', () => {
        const engine = new PatchSyncEngine('m4-anchor-id');
        engine.initFromJson(makeTestFont());

        const drawing = JSON.parse(
            JSON.stringify(engine.readStoredDrawing('A', 'm1'))
        );
        drawing.anchors[0].x = 300;
        engine.syncDrawingSnapshotsFromJson(
            [{ glyphName: 'A', layerId: 'm1', drawingJson: drawing }],
            'Drag anchor',
            undefined,
            undefined,
            null,
            [{ glyphName: 'A', layerId: 'm1' }],
            'canvas',
            'mouse-drag-outline',
            'anchor'
        );

        const log = engine.getChangeLog();
        expect(
            log.some((e) => e.path === 'glyphs.A:layers.m1:anchors.a1.x')
        ).toBe(true);
        expect(
            log.some((e) => e.path === 'glyphs.A:layers.m1:anchors.0.x')
        ).toBe(false);

        const undone = engine.undo('A', 'm1', null, 'canvas');
        expect(undone).not.toBeNull();
        expect(engine.readStoredDrawing('A', 'm1').anchors[0].x).toBe(250);

        const redone = engine.redo('A', 'm1', null, 'canvas');
        expect(redone).not.toBeNull();
        expect(engine.readStoredDrawing('A', 'm1').anchors[0].x).toBe(300);
    });

    test('Item 1b: collaborator undo-guard blocks cross-representation overlaps while keeping disjoint same-representation edits allowed', () => {
        // Cross-representation anchor: id-keyed local edit vs numeric collaborator edit -> BLOCKED
        {
            const engine = new PatchSyncEngine('m4-collab-anchor-cross');
            engine.initFromJson(makeTestFont());
            engine.beginTransaction('Move anchor a1', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'anchor'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'm1', 'anchors', 0],
                'x',
                250,
                280
            );
            engine.endTransaction();

            applyCollaboratorTouch(engine, 'glyphs.A:layers.m1:anchors.0.x');
            expect(engine.undo('A', 'm1', null, 'canvas')).toBeNull();
        }

        // Same-representation disjoint anchors: a1 vs a2 -> ALLOWED (PM-04)
        {
            const engine = new PatchSyncEngine('m4-collab-anchor-disjoint');
            engine.initFromJson(makeTestFont());
            engine.beginTransaction('Move anchor a1', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'anchor'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'm1', 'anchors', 0],
                'x',
                250,
                280
            );
            engine.endTransaction();

            applyCollaboratorTouch(engine, 'glyphs.A:layers.m1:anchors.a2.x');
            expect(engine.undo('A', 'm1', null, 'canvas')).not.toBeNull();
        }

        // Cross-representation node/shapes: nodePositionsById.n1 vs shapes.0.nodes.0.x -> BLOCKED
        {
            const engine = new PatchSyncEngine('m4-collab-node-cross');
            engine.initFromJson(makeTestFont());
            engine.beginTransaction('Move node n1', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'outline'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'm1', 'nodePositionsById'],
                'n1',
                '0 0',
                '10 20'
            );
            engine.endTransaction();

            applyCollaboratorTouch(
                engine,
                'glyphs.A:layers.m1:shapes.0.nodes.0.x'
            );
            expect(engine.undo('A', 'm1', null, 'canvas')).toBeNull();
        }

        // Same-representation disjoint nodes: nodePositionsById.n1 vs nodePositionsById.n2 -> ALLOWED (PM-04)
        {
            const engine = new PatchSyncEngine('m4-collab-node-disjoint');
            engine.initFromJson(makeTestFont());
            engine.beginTransaction('Move node n1', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'outline'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'm1', 'nodePositionsById'],
                'n1',
                '0 0',
                '10 20'
            );
            engine.endTransaction();

            applyCollaboratorTouch(
                engine,
                'glyphs.A:layers.m1:nodePositionsById.n2'
            );
            expect(engine.undo('A', 'm1', null, 'canvas')).not.toBeNull();
        }

        // geometryTopology vs nodePositionsById.n1 -> BLOCKED
        {
            const engine = new PatchSyncEngine('m4-collab-topology-node');
            engine.initFromJson(makeTestFont());
            engine.beginTransaction('Move node n1', null, {
                compileChangeSource: 'model-edit',
                compileEditType: 'outline'
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'm1', 'nodePositionsById'],
                'n1',
                '0 0',
                '10 20'
            );
            engine.endTransaction();

            applyCollaboratorTouch(
                engine,
                'glyphs.A:layers.m1:geometryTopology'
            );
            expect(engine.undo('A', 'm1', null, 'canvas')).toBeNull();
        }

        // geometryTopology vs width -> ALLOWED
        {
            const engine = new PatchSyncEngine('m4-collab-topology-width');
            engine.initFromJson(makeTestFont());
            engine.beginTransaction('Change width', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'm1'],
                'width',
                600,
                650
            );
            engine.endTransaction();

            applyCollaboratorTouch(
                engine,
                'glyphs.A:layers.m1:geometryTopology'
            );
            expect(engine.undo('A', 'm1', null, 'canvas')).not.toBeNull();
        }
    });

    test('Item 2: deleteYPath removes shape sub-properties in normalized-geometry drawings and supports undo/redo', () => {
        const engine = new PatchSyncEngine('m4-delete-shape-subprop');
        engine.initFromJson(makeTestFont());

        engine.beginTransaction('Remove shape flag', null, {
            compileChangeSource: 'model-edit',
            compileEditType: null
        });
        engine.recordRemove(
            [
                'glyphs',
                'A',
                'layers',
                'm1',
                'shapes',
                0,
                'format_specific',
                'com.example.flag'
            ],
            true
        );
        engine.endTransaction();

        const afterRemove = engine.readStoredDrawing('A', 'm1').shapes[0]
            .format_specific;
        expect(afterRemove).toEqual({ keep: 1 });
        expect('com.example.flag' in afterRemove).toBe(false);

        const undone = engine.undo('A', 'm1', null, 'canvas');
        expect(undone).not.toBeNull();
        expect(
            engine.readStoredDrawing('A', 'm1').shapes[0].format_specific
        ).toEqual({ 'com.example.flag': true, 'keep': 1 });

        const redone = engine.redo('A', 'm1', null, 'canvas');
        expect(redone).not.toBeNull();
        expect(
            engine.readStoredDrawing('A', 'm1').shapes[0].format_specific
        ).toEqual({ keep: 1 });
    });

    test('Item 3: deleteYPath removes indexed-map entries addressed by string id', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeTestFont(), fontMap);

        deleteYPath(fontMap, ['glyphs', 'A', 'layers', 'm1', 'anchors', 'a1']);
        const drawing = fromYType(
            fontMap.get('glyphs').get('A').get('layers').get('m1')
        );
        expect(drawing.anchors.map((a) => a.id)).toEqual(['a2']);

        const featuresMap = fontMap.get('features');
        const firstFeatureId = featuresMap.get('featureOrder').get(0);
        deleteYPath(fontMap, ['features', 'features', firstFeatureId]);
        const features = fromYType(featuresMap);
        expect(features.features).toHaveLength(1);
        expect(features.features[0][0]).toBe('kern');
        doc.destroy();
    });

    test('Item 4: runBridgeUndoRedo clears in-flight state and does not leak pendingLocalUndoRedoContext on throw', async () => {
        const prevBridge = window.patchSyncEngine;
        const prevFm = window.fontManager;
        try {
            let calls = 0;
            window.fontManager = {};
            window.patchSyncEngine = {
                undo: () => {
                    calls += 1;
                    if (calls === 1) {
                        throw new Error('simulated read-only undo failure');
                    }
                    return null;
                },
                redo: () => null
            };

            // runBridgeUndoRedo catches and reports refused edits rather than
            // rejecting, while still clearing in-flight state cleanly.
            await expect(
                runBridgeUndoRedo('undo', 'A', 'A', 'm1')
            ).resolves.toBeUndefined();

            // Subsequent call is not blocked by a leaked in-flight flag.
            await expect(
                runBridgeUndoRedo('undo', 'A', 'A', 'm1')
            ).resolves.toBeUndefined();
            expect(calls).toBe(2);
        } finally {
            window.patchSyncEngine = prevBridge;
            window.fontManager = prevFm;
        }
    });

    test('Item 5: fromYType preserves nested boolean-true maps while still decoding kern groups', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToCoreFontMap(makeTestFont(), fontMap);

        expect(fromYType(fontMap.get('format_specific'))).toEqual({
            'com.example.plugin': { enabled: true }
        });
        expect(fromYType(fontMap.get('first_kern_groups'))).toEqual({
            grpA: ['A']
        });
        expect(fromYType(fontMap.get('second_kern_groups'))).toEqual({
            grpB: ['A']
        });
        doc.destroy();
    });

    test('Seed 518127380 step 95: multi-drawing glyph edit touching M2 discards an earlier undone redo branch on M2', () => {
        const font = makeTestFont();
        font.masters.push({
            name: { dflt: 'Bold' },
            id: 'm2',
            location: {},
            metrics: {},
            kerning: {}
        });
        font.glyphs[0].layers.push(
            {
                id: 'm2',
                width: 620,
                master: { type: 'DefaultForMaster', master: 'm2' },
                shapes: [],
                anchors: [{ id: 'a1-m2', name: 'top', x: 250, y: 720 }]
            },
            {
                id: 'bg-m2',
                width: 620,
                is_background: true,
                master: { type: 'AssociatedWithMaster', master: 'm2' },
                shapes: []
            }
        );

        const engine = new PatchSyncEngine('m4-seed-518127380-step95');
        engine.initFromJson(font);

        // Step 82: background edit initiated from canvas A/m2.
        engine.beginTransaction('Add background contour', null, {
            compileChangeSource: 'model-edit',
            compileEditType: null
        });
        engine.recordChange(
            ['glyphs', 'A', 'layers', 'bg-m2'],
            'width',
            620,
            640
        );
        // Tag originating drawing as A/m2, matching canvas context on M2.
        engine._txBufferedOperations.forEach((op) => {
            op.originatingGlyphName = 'A';
            op.originatingLayerId = 'm2';
        });
        engine.endTransaction();

        // Step 84: undo on A/m2.
        expect(engine.undo('A', 'm2', null, 'canvas')).not.toBeNull();
        expect(engine.readStoredDrawing('A', 'bg-m2').width).toBe(620);

        // Step 92: anchor rename initiated on A/m1 that also touches A/m2.
        engine.beginTransaction('Rename anchor', null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: 'anchor'
        });
        engine.recordChange(
            ['glyphs', 'A', 'layers', 'm1', 'anchors', 0],
            'name',
            'top',
            'ogonek'
        );
        engine.recordChange(
            ['glyphs', 'A', 'layers', 'm2', 'anchors', 0],
            'name',
            'top',
            'ogonek'
        );
        engine.endTransaction();

        // Step 95: redo on A/m2 is legitimately discarded because step 92
        // landed a newer edit on A/m2.
        expect(engine.redo('A', 'm2', null, 'canvas')).toBeNull();
        engine.destroy();
    });
});
