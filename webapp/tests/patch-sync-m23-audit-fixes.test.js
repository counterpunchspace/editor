const fs = require('fs');
const path = require('path');
const Y = require('yjs');
const {
    DRAWING_NODE_POSITIONS_KEY,
    DRAWING_SHAPE_DATA_KEY,
    DrawingGeometryIntegrityError,
    readDrawingGeometry,
    writeDrawingGeometry
} = require('../js/drawing-geometry-ydoc');
const { toYType } = require('../js/change-bridge-ydoc');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { WindowSync } = require('../js/window-sync');

function makeTwoStationFontJson() {
    return {
        upm: 1000,
        axes: [
            {
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {}
            },
            {
                id: 'm2',
                name: { dflt: 'Bold' },
                location: { wght: 700 },
                metrics: {}
            }
        ],
        glyphs: [
            {
                name: 'a',
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'L1',
                        name: 'Regular',
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        width: 500,
                        shapes: [
                            {
                                id: 'p1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n1',
                                        x: 0,
                                        y: 0,
                                        nodetype: 'Line',
                                        smooth: false
                                    },
                                    {
                                        id: 'n2',
                                        x: 100,
                                        y: 0,
                                        nodetype: 'Line',
                                        smooth: false
                                    },
                                    {
                                        id: 'n3',
                                        x: 100,
                                        y: 100,
                                        nodetype: 'Line',
                                        smooth: false
                                    }
                                ]
                            }
                        ],
                        anchors: [],
                        guides: []
                    },
                    {
                        id: 'L2',
                        name: 'Bold',
                        master: { type: 'DefaultForMaster', master: 'm2' },
                        width: 550,
                        shapes: [
                            {
                                id: 'p2',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n4',
                                        x: 0,
                                        y: 0,
                                        nodetype: 'Line',
                                        smooth: false
                                    },
                                    {
                                        id: 'n5',
                                        x: 120,
                                        y: 0,
                                        nodetype: 'Line',
                                        smooth: false
                                    },
                                    {
                                        id: 'n6',
                                        x: 120,
                                        y: 120,
                                        nodetype: 'Line',
                                        smooth: false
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

describe('Mega-Round 23 sync / Y.Doc / fuzz audit fixes', () => {
    describe('Item 1: cross-surface own undo/redo interpolation-structure vs drawing-set guard', () => {
        test('blocks out-of-order canvas structural undo when a later font-surface edit added an interpolating drawing', () => {
            const engine = new PatchSyncEngine('win-m23-1');
            engine.initFromJson(makeTwoStationFontJson());

            // 1. Structural edit on L1 (adds a 4th node) on canvas surface
            engine.beginTransaction(
                'Add point',
                {
                    undoScope: 'layer',
                    originatingGlyphName: 'a',
                    originatingLayerId: 'L1',
                    undoSurfaceAffinity: 'canvas'
                },
                {
                    compileChangeSource: 'outline-editor',
                    compileEditType: 'outline'
                }
            );
            engine.recordChange(
                ['glyphs', 'a', 'layers', 'L1'],
                'shapes',
                [
                    {
                        id: 'p1',
                        closed: true,
                        nodes: [
                            {
                                id: 'n1',
                                x: 0,
                                y: 0,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n2',
                                x: 100,
                                y: 0,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n3',
                                x: 100,
                                y: 100,
                                nodetype: 'Line',
                                smooth: false
                            }
                        ]
                    }
                ],
                [
                    {
                        id: 'p1',
                        closed: true,
                        nodes: [
                            {
                                id: 'n1',
                                x: 0,
                                y: 0,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n2',
                                x: 100,
                                y: 0,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n3',
                                x: 100,
                                y: 100,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n7',
                                x: 0,
                                y: 100,
                                nodetype: 'Line',
                                smooth: false
                            }
                        ]
                    }
                ]
            );
            engine.endTransaction();

            // 2. Font-surface edit adds a new interpolating drawing L3 on glyph 'a'
            engine.beginTransaction(
                'Add station',
                { undoScope: 'font', undoSurfaceAffinity: 'font' },
                {
                    compileChangeSource: 'font-info',
                    compileEditType: 'station-topology'
                }
            );
            engine.recordAdd(['masters', 2], {
                id: 'm3',
                name: { dflt: 'ExtraBold' },
                location: { wght: 800 },
                metrics: {}
            });
            engine.recordAdd(['glyphs', 'a', 'layers', 'L3'], {
                id: 'L3',
                name: 'ExtraBold',
                master: { type: 'DefaultForMaster', master: 'm3' },
                width: 600,
                shapes: [
                    {
                        id: 'p3',
                        closed: true,
                        nodes: [
                            {
                                id: 'n8',
                                x: 0,
                                y: 0,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n9',
                                x: 140,
                                y: 0,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n10',
                                x: 140,
                                y: 140,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n11',
                                x: 0,
                                y: 140,
                                nodetype: 'Line',
                                smooth: false
                            }
                        ]
                    }
                ],
                anchors: [],
                guides: []
            });
            engine.endTransaction();

            // Out-of-order canvas undo must be blocked because L3 was created after the structural edit
            expect(engine.canUndo('a', 'L1', null, 'canvas')).toBe(false);
            expect(engine.undo('a', 'L1', null, 'canvas')).toBeNull();

            // Normal LIFO: undo the font-surface station addition first, then canvas structural undo succeeds
            expect(engine.canUndo(undefined, null, null, 'font')).toBe(true);
            expect(engine.undo(undefined, null, null, 'font')).not.toBeNull();
            expect(engine.canUndo('a', 'L1', null, 'canvas')).toBe(true);
            expect(engine.undo('a', 'L1', null, 'canvas')).not.toBeNull();

            // Normal LIFO redo: redo canvas structural edit, then font-surface station addition
            expect(engine.canRedo('a', 'L1', null, 'canvas')).toBe(true);
            expect(engine.redo('a', 'L1', null, 'canvas')).not.toBeNull();
            expect(engine.canRedo(undefined, null, null, 'font')).toBe(true);
            expect(engine.redo(undefined, null, null, 'font')).not.toBeNull();

            engine.destroy();
        });

        test('blocks symmetric font-surface drawing-set undo when a later canvas edit modified an interpolating drawing, but excludes background drawings', () => {
            const engine = new PatchSyncEngine('win-m23-2');
            engine.initFromJson(makeTwoStationFontJson());

            // 1. Font-surface edit adds an interpolating drawing L3
            engine.beginTransaction(
                'Add station',
                { undoScope: 'font', undoSurfaceAffinity: 'font' },
                {
                    compileChangeSource: 'font-info',
                    compileEditType: 'station-topology'
                }
            );
            engine.recordAdd(['masters', 2], {
                id: 'm3',
                name: { dflt: 'ExtraBold' },
                location: { wght: 800 },
                metrics: {}
            });
            engine.recordAdd(['glyphs', 'a', 'layers', 'L3'], {
                id: 'L3',
                name: 'ExtraBold',
                master: { type: 'DefaultForMaster', master: 'm3' },
                width: 600,
                shapes: [],
                anchors: [],
                guides: []
            });
            engine.endTransaction();

            // 2. Adding a background drawing does NOT block undoing L3 (PM-48 / PM-104)
            engine.beginTransaction(
                'Add background',
                {
                    undoScope: 'layer',
                    originatingGlyphName: 'a',
                    originatingLayerId: 'BG1',
                    undoSurfaceAffinity: 'canvas'
                },
                {
                    compileChangeSource: 'outline-editor',
                    compileEditType: 'outline'
                }
            );
            engine.recordAdd(['glyphs', 'a', 'layers', 'BG1'], {
                id: 'BG1',
                name: 'Background',
                is_background: true,
                master: { type: 'FreeFloating' },
                width: 500,
                shapes: [],
                anchors: [],
                guides: []
            });
            engine.endTransaction();

            expect(engine.canUndo(undefined, null, null, 'font')).toBe(true);

            // 3. Now an edit to an interpolating drawing L1 DOES block out-of-order font undo of L3
            engine.beginTransaction(
                'Edit L1 width',
                {
                    undoScope: 'layer',
                    originatingGlyphName: 'a',
                    originatingLayerId: 'L1',
                    undoSurfaceAffinity: 'canvas'
                },
                {
                    compileChangeSource: 'outline-editor',
                    compileEditType: 'sidebearing'
                }
            );
            engine.recordChange(
                ['glyphs', 'a', 'layers', 'L1'],
                'width',
                500,
                520
            );
            engine.endTransaction();

            expect(engine.canUndo(undefined, null, null, 'font')).toBe(false);
            expect(engine.undo(undefined, null, null, 'font')).toBeNull();

            engine.destroy();
        });
    });

    describe('Item 2 & Item 3: drawing-geometry-ydoc O(|current_topology|) read & order-independent shapeData write', () => {
        test('readDrawingGeometry only reads active topology entries and ignores dead tombstones while preserving integrity checks', () => {
            const doc = new Y.Doc();
            const drawingMap = doc.getMap('drawing');
            writeDrawingGeometry(
                drawingMap,
                [
                    {
                        id: 'p1',
                        closed: true,
                        nodes: [
                            {
                                id: 'n1',
                                x: 10,
                                y: 20,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n2',
                                x: 30,
                                y: 40,
                                nodetype: 'Line',
                                smooth: true
                            }
                        ]
                    }
                ],
                toYType
            );

            // Inject dead tombstones (never deleted in CRDT rooms) into both maps
            const posMap = drawingMap.get(DRAWING_NODE_POSITIONS_KEY);
            const shapeDataMap = drawingMap.get(DRAWING_SHAPE_DATA_KEY);
            doc.transact(() => {
                for (let i = 0; i < 50; i += 1) {
                    posMap.set(`dead-node-${i}`, 'not-even-used');
                    shapeDataMap.set(
                        `dead-shape-${i}`,
                        toYType({ reference: 'dead' })
                    );
                }
            });

            // Spy on forEach to prove readDrawingGeometry never scans the full maps
            const posForEachSpy = jest.spyOn(posMap, 'forEach');
            const shapeForEachSpy = jest.spyOn(shapeDataMap, 'forEach');

            const shapes = readDrawingGeometry(drawingMap);
            expect(posForEachSpy).not.toHaveBeenCalled();
            expect(shapeForEachSpy).not.toHaveBeenCalled();
            expect(shapes).toEqual([
                {
                    id: 'p1',
                    closed: true,
                    nodes: [
                        {
                            id: 'n1',
                            x: 10,
                            y: 20,
                            nodetype: 'Line',
                            smooth: false
                        },
                        {
                            id: 'n2',
                            x: 30,
                            y: 40,
                            nodetype: 'Line',
                            smooth: true
                        }
                    ]
                }
            ]);

            // Integrity check: deleting an active shape's data still throws DrawingGeometryIntegrityError
            doc.transact(() => {
                shapeDataMap.delete('p1');
            });
            expect(() => readDrawingGeometry(drawingMap)).toThrow(
                DrawingGeometryIntegrityError
            );

            doc.destroy();
        });

        test('writeDrawingGeometry skips spurious CRDT rewrites when shapeData keys differ only in insertion order', () => {
            const doc = new Y.Doc();
            const drawingMap = doc.getMap('drawing');
            const componentShape = {
                id: 'c1',
                reference: 'a',
                transform: {
                    translation: [10, 20],
                    scale: [1, 1],
                    rotation: 0,
                    skew: [0, 0]
                },
                format_specific: { alpha: 1, beta: 2 }
            };
            writeDrawingGeometry(drawingMap, [componentShape], toYType);
            const stored = readDrawingGeometry(drawingMap)[0];

            // Re-write with reversed object key order — should produce zero Y.Doc updates
            let updateCount = 0;
            const onUpdate = () => {
                updateCount += 1;
            };
            doc.on('update', onUpdate);
            writeDrawingGeometry(
                drawingMap,
                [
                    {
                        format_specific: { beta: 2, alpha: 1 },
                        transform: Object.fromEntries(
                            Object.entries(stored.transform).reverse()
                        ),
                        reference: stored.reference,
                        id: stored.id
                    }
                ],
                toYType
            );
            expect(updateCount).toBe(0);

            // A real value change still produces an update
            writeDrawingGeometry(
                drawingMap,
                [
                    {
                        format_specific: { beta: 3, alpha: 1 },
                        transform: stored.transform,
                        reference: stored.reference,
                        id: stored.id
                    }
                ],
                toYType
            );
            expect(updateCount).toBe(1);
            expect(readDrawingGeometry(drawingMap)[0].format_specific).toEqual({
                alpha: 1,
                beta: 3
            });

            doc.off('update', onUpdate);
            doc.destroy();
        });
    });

    describe('Item 4: single fromYDrawing decode per drawing commit', () => {
        test('syncDrawingSnapshotsFromJson commits accurate delta with predecoded Y.Doc drawing', () => {
            const engine = new PatchSyncEngine('win-m23-4');
            engine.initFromJson(makeTwoStationFontJson());

            const updatedDrawing = {
                id: 'L1',
                name: 'Regular',
                master: { type: 'DefaultForMaster', master: 'm1' },
                width: 625,
                shapes: [
                    {
                        id: 'p1',
                        closed: true,
                        nodes: [
                            {
                                id: 'n1',
                                x: 5,
                                y: 0,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n2',
                                x: 100,
                                y: 0,
                                nodetype: 'Line',
                                smooth: false
                            },
                            {
                                id: 'n3',
                                x: 100,
                                y: 100,
                                nodetype: 'Line',
                                smooth: false
                            }
                        ]
                    }
                ],
                anchors: [],
                guides: []
            };

            engine.syncDrawingSnapshotsFromJson(
                [
                    {
                        glyphName: 'a',
                        layerId: 'L1',
                        drawingJson: updatedDrawing
                    }
                ],
                'Move point',
                undefined,
                undefined,
                null,
                [{ glyphName: 'a', layerId: 'L1' }],
                'outline-editor',
                'outline-editor',
                'outline'
            );

            const snap = engine.getFontJsonSnapshot();
            const l1 = snap.glyphs
                .find((g) => g.name === 'a')
                .layers.find((l) => l.id === 'L1');
            expect(l1.width).toBe(625);
            expect(l1.shapes[0].nodes[0].x).toBe(5);

            engine.destroy();
        });
    });

    describe('Item 5: WindowSync._serveHydrationRequest lazy snapshot inventory', () => {
        test('skips getFontJsonSnapshot when all requested glyphs are hydrated or resident', async () => {
            const getFontJsonSnapshot = jest.fn(() => makeTwoStationFontJson());
            const fakeBridge = {
                windowId: 'main-win',
                onLocalUpdate: jest.fn(() => () => {}),
                onRemoteUpdate: jest.fn(() => () => {}),
                onChangeLog: jest.fn(() => () => {}),
                onCollaborationLog: jest.fn(() => () => {}),
                onHistoryTakeBack: jest.fn(() => () => {}),
                getChangeLog: () => [],
                getCollaborationLog: () => [],
                refreshOwnedCatalogFromYDoc: jest.fn(),
                getFontJsonSnapshot,
                glyphDocumentIdForName: (name) =>
                    name === 'a' ? 'glyph:g-a' : null,
                hasResidentGlyphDocument: (docId) => docId === 'glyph:g-a',
                encodeDocumentState: () => new Uint8Array([1, 2, 3]),
                listLiveGlyphDocumentIds: () => ['glyph:g-a']
            };
            const sync = new WindowSync(
                fakeBridge,
                'test-m23-hydration-channel'
            );
            sync._ensureSparseHydration = jest.fn(async () => ['a']);
            sync._relayFontCoreCatalog = jest.fn();
            sync._relayResidentGlyphs = jest.fn();
            sync._send = jest.fn(() => true);

            sync._serveHydrationRequest({
                type: 'hydration-request',
                requestId: 'req-1',
                glyphNames: ['a'],
                purpose: 'overview',
                windowId: 'linked-win',
                sessionId: 'sess-1'
            });
            await sync._hydrationServeChain;

            expect(getFontJsonSnapshot).not.toHaveBeenCalled();
            expect(sync._send).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'hydration-result',
                    requestId: 'req-1',
                    glyphNames: ['a']
                })
            );

            // When a requested glyph is absent/deleted, it falls back lazily to getFontJsonSnapshot once
            sync._ensureSparseHydration = jest.fn(async () => []);
            sync._serveHydrationRequest({
                type: 'hydration-request',
                requestId: 'req-2',
                glyphNames: ['deleted_glyph'],
                purpose: 'overview',
                windowId: 'linked-win',
                sessionId: 'sess-1'
            });
            await sync._hydrationServeChain;

            expect(getFontJsonSnapshot).toHaveBeenCalled();
            sync.destroy();
        });
    });

    describe('Item 6: HarfBuzz sharedBuffer.clearContents() parity across alternating LTR Latin and RTL Arabic', () => {
        test('reusing one HarfBuzz buffer via clearContents() produces bit-identical output to fresh createBuffer/destroy', async () => {
            const hbPkgDir = path.dirname(
                require.resolve('harfbuzzjs/package.json')
            );
            const hb = await require('harfbuzzjs');

            const notoDir = path.join(hbPkgDir, 'test/fonts/noto');
            const latinBytes = fs.readFileSync(
                path.join(notoDir, 'NotoSans-Regular.ttf')
            );
            const arabicBytes = fs.readFileSync(
                path.join(notoDir, 'NotoSansArabic-Variable.ttf')
            );

            const latinBlob = hb.createBlob(new Uint8Array(latinBytes));
            const latinFace = hb.createFace(latinBlob, 0);
            const latinFont = hb.createFont(latinFace);

            const arabicBlob = hb.createBlob(new Uint8Array(arabicBytes));
            const arabicFace = hb.createFace(arabicBlob, 0);
            const arabicFont = hb.createFont(arabicFace);

            const sharedBuffer = hb.createBuffer();
            expect(typeof sharedBuffer.clearContents).toBe('function');

            const sequence = [
                { font: latinFont, text: 'AV' },
                { font: arabicFont, text: '\u0628\u0627' }, // با (RTL Arabic)
                { font: latinFont, text: 'To' },
                { font: arabicFont, text: '\u0644\u0627' }, // لا (RTL Arabic ligature)
                { font: latinFont, text: 'fi' },
                { font: arabicFont, text: '\u0633\u0644\u0627\u0645' } // سلام
            ];

            try {
                for (const { font, text } of sequence) {
                    const freshBuf = hb.createBuffer();
                    freshBuf.addText(text);
                    freshBuf.guessSegmentProperties();
                    hb.shape(font, freshBuf);
                    const expected = freshBuf.json();
                    freshBuf.destroy();

                    sharedBuffer.clearContents();
                    sharedBuffer.addText(text);
                    sharedBuffer.guessSegmentProperties();
                    hb.shape(font, sharedBuffer);
                    const actual = sharedBuffer.json();

                    expect(actual).toEqual(expected);
                }
            } finally {
                sharedBuffer.destroy();
                latinFont.destroy();
                latinFace.destroy();
                latinBlob.destroy();
                arabicFont.destroy();
                arabicFace.destroy();
                arabicBlob.destroy();
            }
        });
    });
});
