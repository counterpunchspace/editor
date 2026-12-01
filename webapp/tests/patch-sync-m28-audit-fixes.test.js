import * as Y from 'yjs';
import {
    deleteYPath,
    drawingToYMap,
    fillGlyphYMap,
    fromYDrawing,
    fromYType,
    jsonToYDoc
} from '../js/change-bridge-ydoc';
import {
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    DRAWING_SHAPE_DATA_KEY,
    DrawingGeometryIntegrityError,
    decodeGeometryTopology
} from '../js/drawing-geometry-ydoc';
import { createLogEntry, resolveHistoryTargetItem } from '../js/change-log';
import { PatchSyncEngine } from '../js/patch-sync-engine';

function makeMinimalFontJson() {
    return {
        upm: 1000,
        axes: [{ tag: 'wght', min: 100, default: 400, max: 900 }],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {}
            }
        ],
        glyphOrder: ['a', 'adieresis'],
        glyphs: [
            {
                name: 'a',
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                id: 'p1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n1',
                                        x: 10,
                                        y: 20,
                                        nodetype: 'line',
                                        smooth: false
                                    },
                                    {
                                        id: 'n2',
                                        x: 110,
                                        y: 20,
                                        nodetype: 'line',
                                        smooth: false
                                    }
                                ]
                            }
                        ],
                        anchors: [{ id: 'a1', name: 'top', x: 50, y: 500 }],
                        guides: [{ id: 'g1', x: 0, y: 0, angle: 0 }],
                        format_specific: { 'com.example.flag': true }
                    }
                ]
            },
            {
                name: 'adieresis',
                category: 'Base',
                codepoints: [228],
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                id: 'c1',
                                reference: 'a',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    order: 'RestOfTheWorld'
                                },
                                format_specific: {
                                    'com.schriftgestalt.Glyphs.alignment': 1,
                                    'com.example.keep': 42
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

describe('Mega-Round 28 sync / Y.Doc / undo audit fixes', () => {
    test('M28.1: fromYDrawing and fromYType read unintegrated (prelim) drawing and glyph maps without data loss', () => {
        const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});
        try {
            const rawDrawing = makeMinimalFontJson().glyphs[0].layers[0];
            const prelimDrawing = drawingToYMap(
                JSON.parse(JSON.stringify(rawDrawing))
            );
            expect(prelimDrawing.doc).toBeNull();

            const roundTripped = fromYDrawing(prelimDrawing);
            expect(roundTripped.id).toBe('m1');
            expect(roundTripped.width).toBe(500);
            expect(roundTripped.master).toEqual({
                type: 'DefaultForMaster',
                master: 'm1'
            });
            expect(roundTripped.format_specific).toEqual({
                'com.example.flag': true
            });
            expect(roundTripped.anchors).toEqual([
                { id: 'a1', name: 'top', x: 50, y: 500 }
            ]);
            expect(roundTripped.guides).toEqual([
                { id: 'g1', x: 0, y: 0, angle: 0 }
            ]);
            expect(roundTripped.shapes).toHaveLength(1);

            const prelimGlyph = new Y.Map();
            fillGlyphYMap(
                JSON.parse(JSON.stringify(makeMinimalFontJson().glyphs[0])),
                prelimGlyph
            );
            expect(prelimGlyph.doc).toBeNull();
            const glyphJson = fromYType(prelimGlyph);
            expect(glyphJson.name).toBe('a');
            expect(glyphJson.codepoints).toEqual([97]);
            expect(glyphJson.layers).toHaveLength(1);
            expect(glyphJson.layers[0].width).toBe(500);
            expect(glyphJson.layers[0].anchors).toEqual([
                { id: 'a1', name: 'top', x: 50, y: 500 }
            ]);
            expect(warnSpy).not.toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('M28.2: deleteYPath on component metadata updates shapeDataById in place without bumping topology generation', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFontJson(), fontMap);

        const drawingMap = fontMap
            .get('glyphs')
            .get('adieresis')
            .get('layers')
            .get('m1');
        const beforeTopo = decodeGeometryTopology(
            drawingMap.get(DRAWING_GEOMETRY_TOPOLOGY_KEY)
        );

        doc.transact(() => {
            deleteYPath(fontMap, [
                'glyphs',
                'adieresis',
                'layers',
                'm1',
                'shapes',
                0,
                'format_specific',
                'com.schriftgestalt.Glyphs.alignment'
            ]);
        });

        const afterTopo = decodeGeometryTopology(
            drawingMap.get(DRAWING_GEOMETRY_TOPOLOGY_KEY)
        );
        expect(afterTopo.g).toBe(beforeTopo.g);

        const roundTripped = fromYDrawing(drawingMap);
        expect(roundTripped.shapes[0].format_specific).toEqual({
            'com.example.keep': 42
        });

        // Deleting component reference must still be rejected.
        expect(() => {
            doc.transact(() => {
                deleteYPath(fontMap, [
                    'glyphs',
                    'adieresis',
                    'layers',
                    'm1',
                    'shapes',
                    0,
                    'reference'
                ]);
            });
        }).toThrow(TypeError);

        // Missing shapeDataById map throws DrawingGeometryIntegrityError.
        doc.transact(() => {
            drawingMap.delete(DRAWING_SHAPE_DATA_KEY);
        });
        expect(() => {
            doc.transact(() => {
                deleteYPath(fontMap, [
                    'glyphs',
                    'adieresis',
                    'layers',
                    'm1',
                    'shapes',
                    0,
                    'format_specific',
                    'com.example.keep'
                ]);
            });
        }).toThrow(DrawingGeometryIntegrityError);
    });

    test('M28.3 & M28.4: undo/redo does not encode dead state vectors and finalizer does not mutate buffered paths', () => {
        const engine = new PatchSyncEngine('win-m28');
        engine.initFromJson(makeMinimalFontJson());

        const seenOpPaths = [];
        engine.setTransactionFinalizer((operations) => {
            seenOpPaths.push(operations.map((op) => [...op.path]));
            return [];
        });

        engine.beginTransaction('Widen a', null, {
            compileChangeSource: 'glyph-edit',
            compileEditType: null
        });
        engine.recordChange(['glyphs', 'a', 'layers', 'm1'], 'width', 500, 620);
        engine.endTransaction();

        expect(seenOpPaths).toEqual([
            [['glyphs', 'a', 'layers', 'm1', 'width']]
        ]);

        const encodeSvSpy = jest.spyOn(Y, 'encodeStateVector');
        try {
            const undone = engine.undo('a', 'm1');
            expect(undone).not.toBeNull();
            expect(encodeSvSpy).not.toHaveBeenCalled();
            expect(engine.getFontJsonSnapshot().glyphs[0].layers[0].width).toBe(
                500
            );

            const redone = engine.redo('a', 'm1');
            expect(redone).not.toBeNull();
            expect(encodeSvSpy).not.toHaveBeenCalled();
            expect(engine.getFontJsonSnapshot().glyphs[0].layers[0].width).toBe(
                620
            );
        } finally {
            encodeSvSpy.mockRestore();
        }
        engine.destroy();
    });

    test('M28.5: resolveHistoryTargetItem selects exact undo/redo winner directly from cached state', () => {
        const entries = [
            createLogEntry({
                timestamp: 1,
                windowId: 'w1',
                historyItemId: 'item-1',
                historyAction: 'change',
                op: 'set',
                undoScope: 'layer',
                undoSurfaceAffinity: 'canvas',
                path: 'glyphs.a:layers.m1.width',
                oldValue: 500,
                newValue: 550,
                replayOldValue: 500,
                replayNewValue: 550
            }),
            createLogEntry({
                timestamp: 2,
                windowId: 'w1',
                historyItemId: 'item-2',
                historyAction: 'change',
                op: 'set',
                undoScope: 'layer',
                undoSurfaceAffinity: 'canvas',
                path: 'glyphs.a:layers.m1.width',
                oldValue: 550,
                newValue: 600,
                replayOldValue: 550,
                replayNewValue: 600
            }),
            createLogEntry({
                timestamp: 3,
                windowId: 'w1',
                historyAction: 'undo',
                targetHistoryItemId: 'item-2',
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.a:layers.m1'
            })
        ];

        const undoTarget = resolveHistoryTargetItem(entries, {
            glyphName: 'a',
            layerId: 'm1',
            historyAction: 'undo',
            surface: 'canvas'
        });
        expect(undoTarget?.id).toBe('item-1');

        const redoTarget = resolveHistoryTargetItem(entries, {
            glyphName: 'a',
            layerId: 'm1',
            historyAction: 'redo',
            surface: 'canvas'
        });
        expect(redoTarget?.id).toBe('item-2');

        // A newer edit on the same surface discards the undone redo branch.
        entries.push(
            createLogEntry({
                timestamp: 4,
                windowId: 'w1',
                historyItemId: 'item-3',
                historyAction: 'change',
                op: 'set',
                undoScope: 'layer',
                undoSurfaceAffinity: 'canvas',
                path: 'glyphs.a:layers.m1.width',
                oldValue: 550,
                newValue: 575,
                replayOldValue: 550,
                replayNewValue: 575
            })
        );
        expect(
            resolveHistoryTargetItem(entries, {
                glyphName: 'a',
                layerId: 'm1',
                historyAction: 'redo',
                surface: 'canvas'
            })
        ).toBeNull();
        expect(
            resolveHistoryTargetItem(entries, {
                glyphName: 'a',
                layerId: 'm1',
                historyAction: 'undo',
                surface: 'canvas'
            })?.id
        ).toBe('item-3');
    });

    test('M28.6: backward collaborator-touch scan blocks later overlaps and ignores earlier touches', () => {
        const engine = new PatchSyncEngine('win-m28-touch');
        engine.initFromJson(makeMinimalFontJson());

        // Earlier collaborator touch on glyph `a` before local edit must NOT block undo.
        engine._noteCollaboratorTouches(['glyphs.a:layers.m1.width']);

        engine.beginTransaction('Widen a', null, {
            compileChangeSource: 'glyph-edit',
            compileEditType: null
        });
        engine.recordChange(['glyphs', 'a', 'layers', 'm1'], 'width', 500, 580);
        engine.endTransaction();

        // Disjoint later collaborator touch on `adieresis` must NOT block undo of `a`.
        engine._noteCollaboratorTouches(['glyphs.adieresis:layers.m1.width']);

        const item = engine._resolveUndoHistoryItem('a', 'm1', 'undo');
        expect(item).not.toBeNull();
        expect(engine._historyItemOverlapsLaterCollaboratorEdit(item)).toBe(
            false
        );

        // Overlapping later collaborator touch on `a` MUST block undo.
        engine._noteCollaboratorTouches(['glyphs.a:layers.m1.width']);
        expect(engine._historyItemOverlapsLaterCollaboratorEdit(item)).toBe(
            true
        );

        engine.destroy();
    });
});
