const Y = require('yjs');
const {
    applyDrawingDelta,
    deleteYPath,
    diffYArray,
    fromYDrawing,
    getYPath,
    jsonToYDoc,
    setYPath,
    yDocToJson
} = require('../js/change-bridge-ydoc');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    buildCascadingRecompositionOperations
} = require('../js/change-bridge-init');
const { Font, withSuppressedModelRecording } = require('../js/babelfont-model');
const {
    FONT_FEATURES_DOCUMENT_ID
} = require('../js/filesystem-plugins/cloud-room-layout');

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
                kerning: { 'A,V': -40 },
                kerning_rtl: {}
            }
        ],
        instances: [],
        first_kern_groups: {},
        second_kern_groups: {},
        features: {
            classes: {},
            prefixes: {},
            features: [['kern', 'pos A V -40;']]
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
                        anchors: [
                            { id: 'anc-1', name: 'top', x: 300, y: 700 },
                            { id: 'anc-2', name: 'bottom', x: 300, y: 0 }
                        ],
                        guides: [
                            { id: 'g-1', pos: [0, 500, 0], name: 'mid' },
                            { id: 'g-2', pos: [0, 200, 0], name: 'low' }
                        ]
                    }
                ]
            },
            {
                name: 'gravecomb',
                category: 'Mark',
                codepoints: [768],
                layers: [
                    {
                        id: 'LG1',
                        width: 0,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                id: 'pg1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'ng1',
                                        x: -50,
                                        y: 720,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'ng2',
                                        x: 50,
                                        y: 720,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'ng3',
                                        x: 0,
                                        y: 820,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [{ id: 'anc-g1', name: '_top', x: 0, y: 700 }],
                        guides: []
                    }
                ]
            },
            {
                name: 'Agrave',
                category: 'Base',
                codepoints: [192],
                layers: [
                    {
                        id: 'LAG1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                id: 'c1',
                                reference: 'A',
                                transform: {
                                    translation: [0, 0],
                                    rotation: 0,
                                    scale: [1, 1],
                                    skew: [0, 0]
                                }
                            },
                            {
                                id: 'c2',
                                reference: 'gravecomb',
                                transform: {
                                    translation: [300, 0],
                                    rotation: 0,
                                    scale: [1, 1],
                                    skew: [0, 0]
                                }
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                name: 'AgraveCopy',
                category: 'Base',
                codepoints: [],
                format_specific: {
                    metric_left: '=Agrave',
                    metric_right: '=Agrave'
                },
                layers: [
                    {
                        id: 'LAGC1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                id: 'pc1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'nc1',
                                        x: 50,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'nc2',
                                        x: 550,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'nc3',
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
            }
        ]
    };
}

describe('Mega-Round 6 sync, undo/redo, and Y.Doc audit fixes', () => {
    afterEach(() => {
        delete window.fontManager;
    });

    test('Item 1: applyDrawingDelta and PatchSyncEngine._applyDrawingDelta never delete YMAP_INFRASTRUCTURE_KEYS', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeFontJson(), fontMap);

        // Passing null for infrastructure keys must not delete anchorsById / guidesById / geometry
        applyDrawingDelta(fontMap, 'A', 'L1', {
            id: 'L1',
            width: 620,
            anchorsById: null,
            anchorOrder: null,
            guidesById: null,
            guideOrder: null,
            geometryTopology: null,
            nodePositionsById: null,
            shapeDataById: null
        });

        const json = yDocToJson(fontMap);
        const drawing = json.glyphs[0].layers[0];
        expect(drawing.width).toBe(620);
        expect(drawing.anchors).toHaveLength(2);
        expect(drawing.guides).toHaveLength(2);
        expect(drawing.shapes).toHaveLength(1);

        // Same invariant on PatchSyncEngine._applyDrawingDelta
        const engine = new PatchSyncEngine('main');
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);
        engine._applyDrawingDelta('A', 'L1', {
            id: 'L1',
            width: 640,
            anchorsById: null,
            anchorOrder: null,
            guidesById: null,
            guideOrder: null,
            geometryTopology: null,
            nodePositionsById: null,
            shapeDataById: null
        });
        const yDrawing = engine.getYValue(['glyphs', 'A', 'layers', 'L1']);
        const afterEngine = fromYDrawing(yDrawing);
        expect(afterEngine.width).toBe(640);
        expect(afterEngine.anchors).toHaveLength(2);
        expect(afterEngine.guides).toHaveLength(2);
        expect(afterEngine.shapes).toHaveLength(1);
        engine.destroy();
    });

    test('Item 1: buildCascadingRecompositionOperations does not emit null for YMAP_INFRASTRUCTURE_KEYS', () => {
        const engine = new PatchSyncEngine('main');
        const fontJson = makeFontJson();
        const fontModel = Font.fromData(fontJson);
        window.fontManager = {
            currentFont: {
                fontModel,
                babelfontData: fontJson,
                markDirty: () => {}
            }
        };
        engine.initFromJson(fontJson);

        // Simulate a direct op addressing anchorsById.<id>.x alongside a width edit on A/L1
        fontJson.glyphs[0].layers[0].width = 650;
        const ops = buildCascadingRecompositionOperations(engine, [
            {
                op: 'set',
                path: ['glyphs', 'A', 'layers', 'L1', 'width'],
                oldValue: 600,
                newValue: 650
            },
            {
                op: 'set',
                path: [
                    'glyphs',
                    'A',
                    'layers',
                    'L1',
                    'anchorsById',
                    'anc-1',
                    'x'
                ],
                oldValue: 300,
                newValue: 325
            }
        ]);

        for (const op of ops) {
            const payload = op.applyNewValue || op.newValue;
            if (payload && typeof payload === 'object') {
                expect('anchorsById' in payload).toBe(false);
                expect('anchorOrder' in payload).toBe(false);
                expect('guidesById' in payload).toBe(false);
                expect('guideOrder' in payload).toBe(false);
                expect('geometryTopology' in payload).toBe(false);
                expect('nodePositionsById' in payload).toBe(false);
                expect('shapeDataById' in payload).toBe(false);
            }
        }
        engine.destroy();
    });

    test('Item 2: metadata-free duplicate remote update for a layout-2 room returns false instead of throwing', () => {
        const engine = new PatchSyncEngine('main');
        engine.initFromJson(makeFontJson());
        engine.adoptRoomLayout({
            version: 2,
            catalogBuckets: 2,
            kerningBuckets: 2
        });
        engine.publishAdoptedRoomLayout();

        const featuresDoc = engine.getDocumentInstance(
            FONT_FEATURES_DOCUMENT_ID
        );
        expect(featuresDoc).not.toBeNull();
        const duplicateBytes = Y.encodeStateAsUpdate(featuresDoc);

        // Metadata-free duplicate for layout doc must be treated as no-op (false), not throw MetadataFreeRemoteUpdateError
        expect(
            engine.applyRemoteUpdate(
                duplicateBytes,
                [],
                [],
                FONT_FEATURES_DOCUMENT_ID
            )
        ).toBe(false);
        engine.destroy();
    });

    test('Item 3: _historyItemOverlapsLaterActiveOwnItem blocks cross-surface undo over later own rename or indexed-array remove', () => {
        const engine = new PatchSyncEngine('main');
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        // 1. Edit A/L1 width on canvas
        engine.recordChange(['glyphs', 'A', 'layers', 'L1'], 'width', 600, 650);
        // 2. Rename A -> A.renamed on overview
        engine.renameGlyphs(
            [
                {
                    oldName: 'A',
                    newName: 'A.renamed',
                    glyph: fontJson.glyphs[0]
                }
            ],
            'Rename glyph'
        );

        // Undoing the canvas width edit on A across the later own rename must be blocked
        const undoAcrossRename = engine.undo('A', 'L1', null, 'canvas');
        expect(undoAcrossRename).toBeNull();

        // 3. Canvas-affinity kerning edit on masters.1, followed by Font-surface removal of masters.0
        engine.beginTransaction('Kerning edit', null, {
            compileChangeSource: 'kerning',
            compileEditType: null
        });
        engine.recordChange(['masters', 1, 'kerning'], 'A,V', -40, -60);
        engine.endTransaction();

        engine.beginTransaction('Remove station', null, {
            compileChangeSource: 'font-info',
            compileEditType: null
        });
        engine.recordRemove(['masters', 0], fontJson.masters[0]);
        engine.endTransaction();

        // Undoing the canvas-affinity kerning edit across the later masters.0 removal must be blocked
        const undoAcrossStationRemove = engine.undo(null, null, null, 'canvas');
        expect(undoAcrossStationRemove).toBeNull();

        engine.destroy();
    });

    test('Item 4: _applyHistoryItem recomposes stale automatic origin drawing before resettling dependents', () => {
        const ALIGNMENT_KEY = 'com.schriftgestalt.Glyphs.alignment';
        const engine = new PatchSyncEngine('main');
        const fontJson = makeFontJson();
        // Start with Agrave automatic-aligned (alignment: 1)
        for (const shape of fontJson.glyphs[2].layers[0].shapes) {
            shape.format_specific = { [ALIGNMENT_KEY]: 1 };
        }
        const fontModel = Font.fromData(fontJson);
        window.fontManager = {
            currentFont: {
                fontModel,
                babelfontData: fontJson,
                markDirty: () => {}
            }
        };
        engine.initFromJson(fontJson);

        // Disable automatic alignment on Agrave (recorded via shapes update),
        // then widen A so Agrave becomes stale while manual.
        const manualShapes = fontJson.glyphs[2].layers[0].shapes.map((s) => ({
            ...s,
            format_specific: { [ALIGNMENT_KEY]: -1 }
        }));
        const autoShapes = JSON.parse(
            JSON.stringify(fontJson.glyphs[2].layers[0].shapes)
        );
        fontJson.glyphs[2].layers[0].shapes = manualShapes;
        engine.recordChange(
            ['glyphs', 'Agrave', 'layers', 'LAG1'],
            'shapes',
            autoShapes,
            manualShapes
        );

        // Now widen A from 600 -> 700 (changing A's RSB from 50 -> 150; Agrave
        // is manual so it stays at 600 / RSB 50, and AgraveCopy =Agrave stays 600).
        withSuppressedModelRecording(() => {
            fontJson.glyphs[0].layers[0].width = 700;
        });
        engine.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'L1',
                    drawingJson: fontJson.glyphs[0].layers[0]
                }
            ],
            'Widen A',
            undefined,
            undefined,
            null,
            [{ glyphName: 'A', layerId: 'L1' }],
            'outline-editor',
            'outline-editor',
            'outline'
        );

        // Sanity check: Agrave is still 600 (manual) and AgraveCopy is still 600
        expect(
            fontModel.findGlyph('Agrave').findDrawingById('LAG1').width
        ).toBe(600);
        expect(
            fontModel.findGlyph('AgraveCopy').findDrawingById('LAGC1').width
        ).toBe(600);

        // Undo disabling automatic alignment on Agrave/LAG1:
        // Step 1: Agrave/LAG1 becomes automatic again and recomposes to width 700 (matching A)
        // Step 2: Dependent AgraveCopy (=Agrave) must settle against the recomposed Agrave (width 700)
        const undoResult = engine.undo('Agrave', 'LAG1', null, 'canvas');
        expect(undoResult).not.toBeNull();

        const agraveY = fromYDrawing(
            engine.getYValue(['glyphs', 'Agrave', 'layers', 'LAG1'])
        );
        const agraveCopyY = fromYDrawing(
            engine.getYValue(['glyphs', 'AgraveCopy', 'layers', 'LAGC1'])
        );
        expect(agraveY.width).toBe(700);
        expect(agraveCopyY.width).toBe(700);

        engine.destroy();
    });

    test('Item 5: _applySettledDrawingFromFontJson skips RESTING_DRAWING_RUNTIME_KEYS without writing Y.Doc', () => {
        const engine = new PatchSyncEngine('main');
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        // Stamp runtime-only keys onto _fontJson drawing without changing any resting fields
        fontJson.glyphs[0].layers[0]._geometryCoherent = true;
        fontJson.glyphs[0].layers[0]._geometryPreviewStale = false;

        const glyphDocId = engine.documentIdForPath(['glyphs', 'A']);
        const doc = engine.getDocumentInstance(glyphDocId);
        let updateCount = 0;
        const onUpdate = () => {
            updateCount += 1;
        };
        doc.on('update', onUpdate);

        const changed = engine._applySettledDrawingFromFontJson('A', 'L1');
        doc.off('update', onUpdate);

        expect(changed).toBe(false);
        expect(updateCount).toBe(0);
        engine.destroy();
    });

    test('Item 6: syncDrawingSnapshotsFromJson avoids duplicate read-back on successful commit', () => {
        const engine = new PatchSyncEngine('main');
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        const spy = jest.spyOn(engine, '_syncPatchedDrawingTargetsFromYDoc');
        const updatedDrawing = {
            ...fontJson.glyphs[0].layers[0],
            width: 680
        };
        engine.syncDrawingSnapshotsFromJson(
            [{ glyphName: 'A', layerId: 'L1', drawingJson: updatedDrawing }],
            'Widen A',
            undefined,
            undefined,
            null,
            [{ glyphName: 'A', layerId: 'L1' }],
            'outline-editor',
            'outline-editor',
            'sidebearing'
        );

        // Successful commit already reads back inside _commitOperationsInner
        expect(spy).not.toHaveBeenCalled();
        expect(engine.getDocView().glyphs[0].layers[0].width).toBe(680);
        spy.mockRestore();
        engine.destroy();
    });

    test('Item 8: deduplicated diffYArray / diffYArrayOrder and deleteYPath keyed-pair deletion work identically', () => {
        const doc = new Y.Doc();
        const arr = doc.getArray('items');
        arr.insert(0, ['a', 'b', 'c']);
        diffYArray(arr, ['b', 'd', 'c']);
        expect(arr.toArray()).toEqual(['b', 'd', 'c']);
        diffYArray(arr, []);
        expect(arr.toArray()).toEqual([]);
        diffYArray(arr, ['x', 'y']);
        expect(arr.toArray()).toEqual(['x', 'y']);

        // Order reorder via diffYArrayOrder + keyed-pair deletes via both list path and *ById/*Order paths
        const fontDoc = new Y.Doc();
        const fontMap = fontDoc.getMap('font');
        jsonToYDoc(makeFontJson(), fontMap);

        setYPath(
            fontMap,
            ['glyphs', 'A', 'layers', 'L1', 'anchorOrder'],
            ['anc-2', 'anc-1']
        );
        expect(
            getYPath(fontMap, ['glyphs', 'A', 'layers', 'L1', 'anchors']).map(
                (a) => a.id
            )
        ).toEqual(['anc-2', 'anc-1']);

        // Delete via list path by index
        deleteYPath(fontMap, ['glyphs', 'A', 'layers', 'L1', 'anchors', 0]);
        expect(
            getYPath(fontMap, ['glyphs', 'A', 'layers', 'L1', 'anchors']).map(
                (a) => a.id
            )
        ).toEqual(['anc-1']);

        // Delete via *ById path
        deleteYPath(fontMap, [
            'glyphs',
            'A',
            'layers',
            'L1',
            'anchorsById',
            'anc-1'
        ]);
        expect(
            getYPath(fontMap, ['glyphs', 'A', 'layers', 'L1', 'anchors'])
        ).toEqual([]);

        // Delete via *Order path by index
        deleteYPath(fontMap, ['glyphs', 'A', 'layers', 'L1', 'guideOrder', 0]);
        expect(
            getYPath(fontMap, ['glyphs', 'A', 'layers', 'L1', 'guides']).map(
                (g) => g.id
            )
        ).toEqual(['g-2']);
    });

    test('Seed 8003 step 314: kerning delete -> undo recomposes automatic ligature in the same replay transaction', () => {
        const ALIGNMENT_KEY = 'com.schriftgestalt.Glyphs.alignment';
        const engine = new PatchSyncEngine('main');
        const fontJson = makeFontJson();
        // Add a second base glyph `o` and a multi-base automatic ligature `q` = `A` + `o`
        fontJson.masters[0].kerning = { 'A:o': -120 };
        fontJson.glyphs.push(
            {
                name: 'o',
                category: 'Base',
                codepoints: [111],
                layers: [
                    {
                        id: 'LO1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                id: 'po1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'no1',
                                        x: 50,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'no2',
                                        x: 450,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'no3',
                                        x: 250,
                                        y: 500,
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
                name: 'q',
                category: 'Base',
                codepoints: [113],
                layers: [
                    {
                        id: 'LQ1',
                        width: 1100, // 600 + 500 (no kerning -> 980 once A,o = -120 is restored)
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                id: 'cq1',
                                reference: 'A',
                                transform: {
                                    translation: [0, 0],
                                    rotation: 0,
                                    scale: [1, 1],
                                    skew: [0, 0]
                                },
                                format_specific: { [ALIGNMENT_KEY]: 1 }
                            },
                            {
                                id: 'cq2',
                                reference: 'o',
                                transform: {
                                    translation: [600, 0],
                                    rotation: 0,
                                    scale: [1, 1],
                                    skew: [0, 0]
                                },
                                format_specific: { [ALIGNMENT_KEY]: 1 }
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        );

        const fontModel = Font.fromData(fontJson);
        window.fontManager = {
            currentFont: {
                fontModel,
                babelfontData: fontJson,
                markDirty: () => {}
            }
        };
        engine.initFromJson(fontJson);

        // Delete the kerning pair A:o = -120 on M1 (masters.0.kerning)
        engine.beginTransaction('Delete kerning pair', null, {
            compileChangeSource: 'kerning',
            compileEditType: null
        });
        fontJson.masters[0].kerning = {};
        engine.recordChange(['masters', 0], 'kerning', { 'A:o': -120 }, {});
        engine.endTransaction();

        expect(
            fromYDrawing(engine.getYValue(['glyphs', 'q', 'layers', 'LQ1']))
                .width
        ).toBe(1100);

        const emittedDocs = [];
        const onLocalUpdate = (_u, _env, _entries, docId) => {
            emittedDocs.push(docId);
        };
        engine.onLocalUpdate(onLocalUpdate);

        // Undo deleting the kerning pair: restores A,o = -120 AND recomposes q/LQ1 to 980
        const undoResult = engine.undo();
        engine.offLocalUpdate(onLocalUpdate);
        expect(undoResult).not.toBeNull();

        const qAfterUndo = fromYDrawing(
            engine.getYValue(['glyphs', 'q', 'layers', 'LQ1'])
        );
        expect(qAfterUndo.width).toBe(980);
        expect(qAfterUndo.shapes[1].transform.translation[0]).toBe(480);
        expect(emittedDocs).toContain(
            engine.documentIdForPath(['glyphs', 'q'])
        );

        // Redo deleting the kerning pair: removes A,o = -120 AND recomposes q/LQ1 back to 1100
        const redoResult = engine.redo();
        expect(redoResult).not.toBeNull();
        const qAfterRedo = fromYDrawing(
            engine.getYValue(['glyphs', 'q', 'layers', 'LQ1'])
        );
        expect(qAfterRedo.width).toBe(1100);
        expect(qAfterRedo.shapes[1].transform.translation[0]).toBe(600);

        engine.destroy();
    });
});
