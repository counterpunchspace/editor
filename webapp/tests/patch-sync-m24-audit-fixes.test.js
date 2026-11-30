const Y = require('yjs');
const {
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    DRAWING_NODE_POSITIONS_KEY,
    decodeGeometryTopology,
    readDrawingGeometry,
    writeDrawingGeometry
} = require('../js/drawing-geometry-ydoc');
const {
    MissingDrawingError,
    setYPath,
    toYType
} = require('../js/change-bridge-ydoc');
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

describe('Mega-Round 24 sync/ydoc/window-sync audit fixes', () => {
    test('#1275.1: _noteCollaboratorTouches ignores background drawings and in-place replaces for _collaboratorDrawingSetTouches', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeTwoStationFontJson());

        // Collaborator adds a background drawing: must NOT record a drawing-set touch
        engine._noteCollaboratorTouches(
            ['glyphs.a:layers.bg-1'],
            [
                {
                    op: 'add',
                    path: 'glyphs.a:layers.bg-1',
                    newValue: {
                        id: 'bg-1',
                        is_background: true,
                        width: 500,
                        shapes: []
                    }
                }
            ]
        );
        expect(engine._collaboratorDrawingSetTouches).toEqual([]);
        expect(engine._collaboratorTouches).toHaveLength(1);

        // Collaborator replaces an existing drawing in place (both oldValue and newValue present):
        // must NOT record a drawing-set touch
        engine._noteCollaboratorTouches(
            ['glyphs.a:layers.L1'],
            [
                {
                    op: 'replace',
                    path: 'glyphs.a:layers.L1',
                    oldValue: { id: 'L1', width: 500 },
                    newValue: { id: 'L1', width: 520 }
                }
            ]
        );
        expect(engine._collaboratorDrawingSetTouches).toEqual([]);

        // Collaborator adds a non-background free drawing: MUST record a drawing-set touch
        engine._noteCollaboratorTouches(
            ['glyphs.a:layers.free-1'],
            [
                {
                    op: 'add',
                    path: 'glyphs.a:layers.free-1',
                    newValue: {
                        id: 'free-1',
                        master: { type: 'FreeFloating' },
                        location: { wght: 550 },
                        width: 525,
                        shapes: []
                    }
                }
            ]
        );
        expect(engine._collaboratorDrawingSetTouches).toEqual([
            { seq: engine._changeLog.length, glyphName: 'a' }
        ]);
    });

    test('#1275.2: _syncSingleGlyphNameIndexFromDoc keeps _glyphIdByName and _glyphNameById consistent on holder conflict', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeTwoStationFontJson());

        const existingId = engine._glyphIdByName.get('a');
        expect(existingId).toBeTruthy();

        const conflictingId = 'glyph-conflict-id';
        const conflictDoc = new Y.Doc();
        conflictDoc.getMap('glyph').set('name', 'a');

        // Seed previous mapping for conflictingId -> 'old_name'
        engine._glyphIdByName.set('old_name', conflictingId);
        engine._glyphNameById.set(conflictingId, 'old_name');

        // Syncing conflictDoc whose name collides with existingId ('a') hits
        // the holder conflict early return; must clear BOTH directions of 'old_name'.
        engine._syncSingleGlyphNameIndexFromDoc(conflictingId, conflictDoc);

        expect(engine._glyphIdByName.get('a')).toBe(existingId);
        expect(engine._glyphIdByName.has('old_name')).toBe(false);
        expect(engine._glyphNameById.has(conflictingId)).toBe(false);

        conflictDoc.destroy();
    });

    test('#1274.7: WindowSync.requestHydration rejects immediately after destroy() without leaking timers', async () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeTwoStationFontJson());
        const sync = new WindowSync(engine, 'test-m24-hydration-destroy');
        sync.destroy();

        await expect(
            sync.requestHydration({ glyphNames: ['a'], purpose: 'ui' })
        ).rejects.toThrow('WindowSync destroyed');
        expect(sync._hydrationRequests.size).toBe(0);
        expect(sync._inFlightHydrationByKey.size).toBe(0);
    });

    test('#1275.3: Main window re-triggers held-glyph hydration on non-catch-up catalog/core update', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeTwoStationFontJson());
        const prevRole = window.windowRole;
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        const sync = new WindowSync(engine, 'test-m24-main-held-hydrate');
        try {
            // Hold a glyph delta for an unloaded glyph id
            sync._heldUntilLoaded.hold('glyph:restored-id', {
                documentId: 'glyph:restored-id',
                update: new Uint8Array([0, 0])
            });
            const requestSpy = jest
                .spyOn(sync, '_requestHydrationForHeldGlyph')
                .mockImplementation(() => undefined);
            jest.spyOn(engine, 'applyRemoteUpdate').mockImplementation(
                () => true
            );

            // Non-catch-up font-core update arrives on Main
            sync._applyInboundYjsMessages(
                [
                    {
                        type: 'yjs-update',
                        windowId: 'linked-1',
                        sessionId: 'sess-1',
                        updates: [
                            {
                                documentId: 'font-core',
                                update: new Uint8Array([0, 0])
                            }
                        ]
                    }
                ],
                { updateBytes: 0, collaborationMessageCount: 0 }
            );

            expect(requestSpy).toHaveBeenCalledWith('glyph:restored-id');
        } finally {
            sync.destroy();
            window.windowRole = prevRole;
        }
    });

    test('#1275.4: writeNormalizedShapePath fast paths (rest.length === 1, 5-segment x/y, PM-66 deep path)', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        const glyphsMap = new Y.Map();
        const glyphMap = new Y.Map();
        const layersMap = new Y.Map();
        const drawingMap = new Y.Map();

        doc.transact(() => {
            fontMap.set('glyphs', glyphsMap);
            glyphsMap.set('a', glyphMap);
            glyphMap.set('name', 'a');
            glyphMap.set('layers', layersMap);
            layersMap.set('L1', drawingMap);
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
                                x: 110,
                                y: 20,
                                nodetype: 'Line',
                                smooth: false
                            }
                        ]
                    },
                    {
                        id: 'c1',
                        reference: 'b',
                        transform: {
                            translation: [0, 0],
                            scale: [1, 1],
                            rotation: 0,
                            skew: [0, 0]
                        }
                    }
                ],
                toYType
            );
        });

        // 5-segment single-axis x/y fast path
        doc.transact(() => {
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'L1', 'shapes', 0, 'nodes', 1, 'x'],
                250
            );
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'L1', 'shapes', 0, 'nodes', 1, 'y'],
                75
            );
        });
        expect(drawingMap.get(DRAWING_NODE_POSITIONS_KEY).get('n2')).toBe(
            '250 75'
        );

        // Error parity on out-of-range shape, component, and out-of-range node
        expect(() =>
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'L1', 'shapes', 5, 'nodes', 0, 'x'],
                1
            )
        ).toThrow(MissingDrawingError);
        expect(() =>
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'L1', 'shapes', 1, 'nodes', 0, 'x'],
                1
            )
        ).toThrow(MissingDrawingError);
        expect(() =>
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'L1', 'shapes', 0, 'nodes', 9, 'x'],
                1
            )
        ).toThrow(MissingDrawingError);

        // PM-66: 6-segment deep path ending in 'x' must NOT hit the 5-segment coordinate fast path
        doc.transact(() => {
            setYPath(
                fontMap,
                [
                    'glyphs',
                    'a',
                    'layers',
                    'L1',
                    'shapes',
                    0,
                    'nodes',
                    0,
                    'format_specific',
                    'x'
                ],
                999
            );
        });
        expect(drawingMap.get(DRAWING_NODE_POSITIONS_KEY).get('n1')).toBe(
            '10 20'
        );

        // rest.length === 1 whole-shapes write fast path + non-array TypeError
        expect(() =>
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'L1', 'shapes'],
                'not-an-array'
            )
        ).toThrow(TypeError);
        doc.transact(() => {
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'L1', 'shapes'],
                [
                    {
                        id: 'p1',
                        closed: false,
                        nodes: [
                            {
                                id: 'n1',
                                x: 5,
                                y: 6,
                                nodetype: 'Move',
                                smooth: false
                            }
                        ]
                    }
                ]
            );
        });
        const rebuilt = readDrawingGeometry(drawingMap);
        expect(rebuilt).toHaveLength(1);
        expect(rebuilt[0].closed).toBe(false);
        expect(rebuilt[0].nodes[0]).toMatchObject({ id: 'n1', x: 5, y: 6 });

        doc.destroy();
    });

    test('#1275.5: writeDrawingGeometry skips topology rewrite when only node positions change and bumps generation when topology changes', () => {
        const doc = new Y.Doc();
        const drawingMap = doc.getMap('drawing');
        const initialShapes = [
            {
                id: 'p1',
                closed: true,
                nodes: [
                    { id: 'n1', x: 0, y: 0, nodetype: 'Line', smooth: false },
                    { id: 'n2', x: 100, y: 0, nodetype: 'Line', smooth: false }
                ]
            }
        ];
        writeDrawingGeometry(drawingMap, initialShapes, toYType);
        const topoBefore = decodeGeometryTopology(
            drawingMap.get(DRAWING_GEOMETRY_TOPOLOGY_KEY)
        );
        expect(topoBefore.g).toBe(1);

        let topologyWrites = 0;
        drawingMap.observe((event) => {
            if (event.keysChanged.has(DRAWING_GEOMETRY_TOPOLOGY_KEY)) {
                topologyWrites += 1;
            }
        });

        // Position-only change: topology must NOT be rewritten and g stays 1
        writeDrawingGeometry(
            drawingMap,
            [
                {
                    id: 'p1',
                    closed: true,
                    nodes: [
                        {
                            id: 'n1',
                            x: 25,
                            y: 35,
                            nodetype: 'Line',
                            smooth: false
                        },
                        {
                            id: 'n2',
                            x: 125,
                            y: 35,
                            nodetype: 'Line',
                            smooth: false
                        }
                    ]
                }
            ],
            toYType
        );
        expect(topologyWrites).toBe(0);
        expect(
            decodeGeometryTopology(
                drawingMap.get(DRAWING_GEOMETRY_TOPOLOGY_KEY)
            ).g
        ).toBe(1);
        expect(drawingMap.get(DRAWING_NODE_POSITIONS_KEY).get('n1')).toBe(
            '25 35'
        );

        // Topology change (smooth flag flipped): must rewrite topology and bump g to 2
        writeDrawingGeometry(
            drawingMap,
            [
                {
                    id: 'p1',
                    closed: true,
                    nodes: [
                        {
                            id: 'n1',
                            x: 25,
                            y: 35,
                            nodetype: 'Line',
                            smooth: true
                        },
                        {
                            id: 'n2',
                            x: 125,
                            y: 35,
                            nodetype: 'Line',
                            smooth: false
                        }
                    ]
                }
            ],
            toYType
        );
        expect(topologyWrites).toBe(1);
        expect(
            decodeGeometryTopology(
                drawingMap.get(DRAWING_GEOMETRY_TOPOLOGY_KEY)
            ).g
        ).toBe(2);

        doc.destroy();
    });
});
