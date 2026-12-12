/**
 * Regression tests for Mega-Round 2 Y.Doc ↔ model sync, undo/redo, and
 * Babelfont model mutation fixes.
 */

const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    fromYType,
    replaceYMapContents,
    setYPath
} = require('../js/change-bridge-ydoc');
const { Font } = require('../js/babelfont-model');
const fontManager = require('../js/font-manager').default;

function makeTwoStationFont() {
    return {
        upm: 1000,
        version: [1, 0],
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                id: 'axis-wght',
                min: 100,
                default: 400,
                max: 900
            }
        ],
        masters: [
            {
                name: { dflt: 'Regular' },
                id: 'm1',
                location: { wght: 400 },
                metrics: {},
                kerning: { 'A:B': -20 }
            },
            {
                name: { dflt: 'Bold' },
                id: 'm2',
                location: { wght: 700 },
                metrics: {},
                kerning: { 'A:B': -40 }
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'A',
                id: 'gid-A',
                category: 'Base',
                exported: true,
                production_name: 'A.prod',
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: []
                    },
                    {
                        id: 'm2',
                        width: 550,
                        master: { type: 'DefaultForMaster', master: 'm2' },
                        shapes: []
                    }
                ]
            },
            {
                name: 'B',
                id: 'gid-B',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: []
                    },
                    {
                        id: 'm2',
                        width: 550,
                        master: { type: 'DefaultForMaster', master: 'm2' },
                        shapes: []
                    }
                ]
            }
        ],
        note: 'initial note',
        names: {},
        features: { classes: {}, prefixes: {}, features: [] }
    };
}

describe('Mega-Round 2 sync & model audit fixes', () => {
    test('Item 1: Room Layout 2 undo of removeStation(0) inserts instead of overwriting masters[0]', () => {
        const fontJson = makeTwoStationFont();
        const engine = new PatchSyncEngine('layout2-station-undo');
        engine.initFromJson(fontJson);
        engine.adoptRoomLayout({
            version: 2,
            catalogBuckets: 2,
            kerningBuckets: 2
        });
        engine.publishAdoptedRoomLayout();
        expect(engine.roomLayout).not.toBeNull();

        const removedStation = JSON.parse(JSON.stringify(fontJson.masters[0]));
        fontJson.masters.splice(0, 1);
        engine.beginTransaction('Remove station', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordRemove(['masters', 0], removedStation);
        engine.endTransaction();

        expect(engine.fontMap.get('masters').length).toBe(1);
        expect(engine.fontMap.get('masters').get(0).get('id')).toBe('m2');

        const undone = engine.undo(undefined, null, null, 'font');
        expect(undone).not.toBeNull();
        expect(engine.fontMap.get('masters').length).toBe(2);
        expect(engine.fontMap.get('masters').get(0).get('id')).toBe('m1');
        expect(engine.fontMap.get('masters').get(1).get('id')).toBe('m2');

        engine.destroy();
    });

    test('Item 2: Master.guides stays a flat Y.Array across addGuide, terminal set, and replaceYMapContents', () => {
        const fontJson = makeTwoStationFont();
        const engine = new PatchSyncEngine('master-guides');
        engine.initFromJson(fontJson);

        // 1. Add first guide when station had no guides key at all.
        engine.beginTransaction('Add station guide', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordAdd(['masters', 0, 'guides', 0], {
            id: 'sg-1',
            pos: { x: 0, y: 700, angle: 0 }
        });
        engine.endTransaction();

        let masterMap = engine.fontMap.get('masters').get(0);
        expect(masterMap.has('guidesById')).toBe(false);
        expect(masterMap.get('guides')).toBeInstanceOf(Y.Array);
        expect(fromYType(masterMap).shapes).toBeUndefined();
        expect(fromYType(masterMap).master).toBeUndefined();

        // 2. Terminal whole-guides array write on Master.
        engine.yDoc.transact(() => {
            setYPath(
                engine.fontMap,
                ['masters', 0, 'guides'],
                [{ id: 'sg-1', pos: { x: 0, y: 720, angle: 0 } }]
            );
        });
        masterMap = engine.fontMap.get('masters').get(0);
        expect(masterMap.has('guidesById')).toBe(false);
        expect(fromYType(masterMap).shapes).toBeUndefined();

        // 3. replaceYMapContents on Master.
        engine.yDoc.transact(() => {
            replaceYMapContents(masterMap, {
                ...fromYType(masterMap),
                guides: [{ id: 'sg-2', pos: { x: 0, y: 750, angle: 0 } }]
            });
        });
        expect(masterMap.has('guidesById')).toBe(false);
        expect(fromYType(masterMap).shapes).toBeUndefined();
        expect(fromYType(masterMap).guides).toEqual([
            { id: 'sg-2', pos: { x: 0, y: 750, angle: 0 } }
        ]);

        engine.destroy();
    });

    test('Item 3: _replaceDrawingRecord (remove + add same drawing id) keeps drawing in _fontJson', () => {
        const fontJson = makeTwoStationFont();
        const engine = new PatchSyncEngine('replace-drawing-record');
        engine.initFromJson(fontJson);
        const font = Font.fromData(fontJson);

        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = engine;
        try {
            engine.beginTransaction('Replace drawing', null, {
                compileChangeSource: 'test-sync',
                compileEditType: null
            });
            font.findGlyph('A')._replaceDrawingRecord('m1', {
                id: 'm1',
                width: 612,
                master: { type: 'DefaultForMaster', master: 'm1' },
                shapes: []
            });
            engine.endTransaction();

            const glyphA = engine
                .getDocView()
                .glyphs.find((g) => g.name === 'A');
            const m1 = glyphA.layers.find((l) => l.id === 'm1');
            expect(m1).toBeDefined();
            expect(m1.width).toBe(612);
        } finally {
            window.patchSyncEngine = prevBridge;
            engine.destroy();
        }
    });

    test('Item 4: clearing optional property to undefined deletes Y.Map key and supports undo + redo', () => {
        let fontJson = makeTwoStationFont();
        const engine = new PatchSyncEngine('clear-optional-prop');
        engine.initFromJson(fontJson);
        fontJson = engine.getDocView();

        engine.beginTransaction('Clear production name', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange(
            ['glyphs', 'A'],
            'production_name',
            'A.prod',
            undefined
        );
        engine.endTransaction();

        const glyphMap = engine._glyphMapForName('A');
        expect(glyphMap.has('production_name')).toBe(false);
        expect(fontJson.glyphs[0].production_name).toBeUndefined();

        expect(engine.undo('A', null, null, 'overview')).not.toBeNull();
        expect(glyphMap.get('production_name')).toBe('A.prod');
        expect(fontJson.glyphs[0].production_name).toBe('A.prod');

        expect(engine.redo('A', null, null, 'overview')).not.toBeNull();
        expect(glyphMap.has('production_name')).toBe(false);
        expect(fontJson.glyphs[0].production_name).toBeUndefined();

        engine.destroy();
    });

    test('Item 5: Font.addStation promotes & removes free drawing in one atomic Font-scoped history item', async () => {
        const fontJson = {
            upm: 1000,
            version: [1, 0],
            axes: [
                {
                    name: { dflt: 'Weight' },
                    tag: 'wght',
                    min: 100,
                    default: 400,
                    max: 900
                }
            ],
            masters: [
                {
                    name: { dflt: 'Regular' },
                    id: 'm1',
                    location: { wght: 400 },
                    guides: [],
                    metrics: {},
                    kerning: {}
                }
            ],
            instances: [],
            glyphs: [
                {
                    name: 'B',
                    id: 'gid-B',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'm1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            shapes: []
                        },
                        {
                            id: 'brace-1',
                            width: 540,
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'm1'
                            },
                            location: { wght: 650 },
                            shapes: []
                        }
                    ]
                }
            ],
            names: {},
            features: { classes: {}, prefixes: {}, features: [] }
        };

        const engine = new PatchSyncEngine('add-station-atomic');
        engine.initFromJson(fontJson);
        const font = Font.fromData(fontJson);

        // Build real Yjs updates matching what the worker produces for m2.
        const coreClone = new Y.Doc({ gc: false });
        Y.applyUpdate(coreClone, engine.encodeDocumentState('font-core'));
        const coreBefore = Y.encodeStateVector(coreClone);
        coreClone.transact(() => {
            setYPath(
                coreClone.getMap('font'),
                ['masters', 1],
                {
                    id: 'm2',
                    name: { dflt: 'Semibold' },
                    location: { wght: 650 },
                    guides: [],
                    metrics: {},
                    kerning: {}
                },
                { insert: true }
            );
        });
        const coreUpdate = Y.encodeStateAsUpdate(coreClone, coreBefore);

        const glyphClone = new Y.Doc({ gc: false });
        Y.applyUpdate(glyphClone, engine.encodeDocumentState('glyph:gid-B'));
        const glyphBefore = Y.encodeStateVector(glyphClone);
        glyphClone.transact(() => {
            setYPath(glyphClone.getMap('glyph'), ['layers', 'm2'], {
                id: 'm2',
                width: 540,
                master: { type: 'DefaultForMaster', master: 'm2' },
                shapes: []
            });
        });
        const glyphUpdate = Y.encodeStateAsUpdate(glyphClone, glyphBefore);

        const batchSpy = jest
            .spyOn(
                fontManager,
                'buildWorkerAddStationWithInterpolatedDrawingsBatch'
            )
            .mockResolvedValue({
                update: coreUpdate,
                updates: [
                    { documentId: 'font-core', update: coreUpdate },
                    { documentId: 'glyph:gid-B', update: glyphUpdate }
                ],
                metadata: {
                    changedGlyphs: ['B'],
                    layerTargets: [],
                    layerOperations: [
                        {
                            glyphName: 'B',
                            layerId: 'm2',
                            newValue: {
                                id: 'm2',
                                width: 540,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'm2'
                                },
                                shapes: []
                            }
                        }
                    ],
                    mastersOperation: {
                        oldValue: JSON.parse(JSON.stringify(fontJson.masters)),
                        newValue: [
                            ...JSON.parse(JSON.stringify(fontJson.masters)),
                            {
                                id: 'm2',
                                name: { dflt: 'Semibold' },
                                location: { wght: 650 },
                                guides: [],
                                metrics: {},
                                kerning: {}
                            }
                        ]
                    }
                }
            });
        const refineSpy = jest
            .spyOn(fontManager, 'buildWorkerRefineDrawingSnapshotsBatch')
            .mockResolvedValue({
                update: coreUpdate,
                updates: [
                    { documentId: 'font-core', update: coreUpdate },
                    { documentId: 'glyph:gid-B', update: glyphUpdate }
                ]
            });

        const prevFont = window.currentFontModel;
        const prevBridge = window.patchSyncEngine;
        const prevManager = window.fontManager;
        window.currentFontModel = font;
        window.patchSyncEngine = engine;
        window.fontManager = fontManager;

        try {
            await font.addStation({
                id: 'm2',
                name: { dflt: 'Semibold' },
                location: { wght: 650 },
                guides: [],
                metrics: {},
                kerning: {}
            });

            // All entries share ONE historyItemId (no split Canvas item).
            const itemIds = new Set(
                engine.getChangeLog().map((entry) => entry.historyItemId)
            );
            expect(itemIds.size).toBe(1);
            expect(
                engine
                    .getDocView()
                    .glyphs[0].layers.map((l) => l.id)
                    .sort()
            ).toEqual(['m1', 'm2']);

            // One Undo in Font surface removes m2 AND restores brace-1.
            expect(engine.undo(undefined, null, null, 'font')).not.toBeNull();
            expect(
                engine
                    .getDocView()
                    .glyphs[0].layers.map((l) => l.id)
                    .sort()
            ).toEqual(['brace-1', 'm1']);
            expect(engine.getDocView().masters.map((m) => m.id)).toEqual([
                'm1'
            ]);

            // One Redo in Font surface restores m2 AND removes brace-1 again.
            expect(engine.redo(undefined, null, null, 'font')).not.toBeNull();
            expect(
                engine
                    .getDocView()
                    .glyphs[0].layers.map((l) => l.id)
                    .sort()
            ).toEqual(['m1', 'm2']);
        } finally {
            window.currentFontModel = prevFont;
            window.patchSyncEngine = prevBridge;
            window.fontManager = prevManager;
            batchSpy.mockRestore();
            refineSpy.mockRestore();
            coreClone.destroy();
            glyphClone.destroy();
            engine.destroy();
        }
    });

    test('Item 6: mid-commit write failure does not leave phantom entries in _changeLog', () => {
        const fontJson = makeTwoStationFont();
        const engine = new PatchSyncEngine('commit-throw-clean-log');
        engine.initFromJson(fontJson);

        expect(engine.getChangeLog()).toHaveLength(0);
        expect(() => {
            engine.beginTransaction('Bad write', null, {
                compileChangeSource: 'test-sync',
                compileEditType: null
            });
            // Non-finite width throws RestingDrawingWriteError during Y.Doc write.
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'm1'],
                'width',
                500,
                Number.NaN
            );
            engine.endTransaction();
        }).toThrow();

        expect(engine.getChangeLog()).toHaveLength(0);
        engine.destroy();
    });

    test('Item 7: _abandonHistoryReplay rolls back already-written dependent drawings', () => {
        const fontJson = makeTwoStationFont();
        const engine = new PatchSyncEngine('abandon-dependent-rollback');
        engine.initFromJson(fontJson);

        // Edit A/m1 width 500 -> 600.
        engine.beginTransaction('Edit A width', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engine.recordChange(['glyphs', 'A', 'layers', 'm1'], 'width', 500, 600);
        engine.endTransaction();

        // Simulate resettling dependent B/m1 to width 777 and then throwing.
        const origResettle = engine._reflowDependentsAfterReplay.bind(engine);
        engine._reflowDependentsAfterReplay = () => {
            fontJson.glyphs[1].layers[0].width = 777;
            engine._applySettledDrawingFromFontJson('B', 'm1');
            throw new Error('simulated failure on second dependent');
        };

        expect(() => engine.undo('A', 'm1', null, 'canvas')).toThrow(
            'simulated failure on second dependent'
        );
        engine._reflowDependentsAfterReplay = origResettle;

        // Both A/m1 (600) AND dependent B/m1 (500) must be rolled back.
        expect(
            fromYType(engine.getYValue(['glyphs', 'A', 'layers', 'm1'])).width
        ).toBe(600);
        expect(
            fromYType(engine.getYValue(['glyphs', 'B', 'layers', 'm1'])).width
        ).toBe(500);

        engine.destroy();
    });

    test('Item 8: collaborator rename + edit blocks local undo of pre-rename edit', () => {
        const senderJson = makeTwoStationFont();
        const receiverJson = JSON.parse(JSON.stringify(senderJson));
        const user1 = new PatchSyncEngine('user-1');
        const collab = new PatchSyncEngine('collab-2');
        user1.initFromJson(senderJson);
        collab.setFontJson(receiverJson);
        collab.applyDocumentSetState(user1.encodeDocumentSet());

        const user1Packets = [];
        user1.onLocalUpdate((update, message, _entries, documentId) => {
            user1Packets.push({ update, message, documentId });
        });
        const collabPackets = [];
        collab.onLocalUpdate((update, message, _entries, documentId) => {
            collabPackets.push({ update, message, documentId });
        });

        // User 1 edits A/m1 width.
        user1.beginTransaction('Edit A width', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        user1.recordChange(['glyphs', 'A', 'layers', 'm1'], 'width', 500, 520);
        user1.endTransaction();

        for (const p of user1Packets.splice(0)) {
            collab.applyRemoteUpdate(
                p.update,
                undefined,
                p.message ? [p.message] : undefined,
                p.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );
        }

        // Collaborator renames A -> A_alt.
        const glyphACopy = JSON.parse(JSON.stringify(receiverJson.glyphs[0]));
        glyphACopy.name = 'A_alt';
        collab.beginTransaction('Rename A', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        collab.renameGlyphs(
            [{ oldName: 'A', newName: 'A_alt', glyph: glyphACopy }],
            'Rename A'
        );
        collab.endTransaction();

        for (const p of collabPackets.splice(0)) {
            user1.applyRemoteUpdate(
                p.update,
                undefined,
                p.message ? [p.message] : undefined,
                p.documentId,
                { captureInUndo: false, fromCollaborator: true }
            );
        }

        // User 1 tries to undo their pre-rename edit to A — must be blocked.
        const problems = [];
        user1.onHistoryReplayProblem((problem) => problems.push(problem));
        expect(user1.undo('A', 'm1', null, 'canvas')).toBeNull();
        expect(problems).toContainEqual(
            expect.objectContaining({
                kind: 'blocked',
                reason: 'collaborator-edit'
            })
        );

        user1.destroy();
        collab.destroy();
    });

    test('Seed 4001/4002: canvas-affinity glyph-property edits stay scoped to their own glyph on undo & redo', () => {
        const fontJson = makeTwoStationFont();
        const engine = new PatchSyncEngine('canvas-glyph-prop-scope');
        engine.initFromJson(fontJson);

        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.classList.add('focused');
        document.body.appendChild(editorView);

        try {
            // Edit glyph-level properties on B while #view-editor (canvas) is focused.
            engine.beginTransaction('Set glyph property', null, {
                compileChangeSource: 'font-info',
                compileEditType: null
            });
            engine.recordChange(['glyphs', 'B'], 'exported', true, false);
            engine.endTransaction();

            engine.beginTransaction('Set glyph property', null, {
                compileChangeSource: 'font-info',
                compileEditType: null
            });
            engine.recordChange(
                ['glyphs', 'B'],
                'production_name',
                undefined,
                'B.prod'
            );
            engine.endTransaction();

            // Confirm the entries actually received canvas surface affinity.
            expect(
                engine
                    .getChangeLog()
                    .every((entry) => entry.undoSurfaceAffinity === 'canvas')
            ).toBe(true);

            // Undoing from glyph A (canvas surface) must NOT undo B's glyph properties.
            const liveDoc = engine.getDocView();
            expect(engine.undo('A', 'm1', null, 'canvas')).toBeNull();
            expect(liveDoc.glyphs[1].exported).toBe(false);
            expect(liveDoc.glyphs[1].production_name).toBe('B.prod');

            // Undoing from glyph B MUST undo B's glyph properties in LIFO order.
            expect(engine.undo('B', 'm1', null, 'canvas')).not.toBeNull();
            expect(liveDoc.glyphs[1].production_name).toBeUndefined();
            expect(liveDoc.glyphs[1].exported).toBe(false);

            expect(engine.undo('B', 'm1', null, 'canvas')).not.toBeNull();
            expect(liveDoc.glyphs[1].exported).toBe(true);

            // Redoing from glyph A (canvas surface) must NOT redo B's glyph properties.
            expect(engine.redo('A', 'm1', null, 'canvas')).toBeNull();
            expect(fontJson.glyphs[1].exported).toBe(true);
            expect(fontJson.glyphs[1].production_name).toBeUndefined();

            // Redoing from glyph B MUST redo B's glyph properties.
            expect(engine.redo('B', 'm1', null, 'canvas')).not.toBeNull();
            expect(liveDoc.glyphs[1].exported).toBe(false);
            expect(engine.redo('B', 'm1', null, 'canvas')).not.toBeNull();
            expect(liveDoc.glyphs[1].production_name).toBe('B.prod');
        } finally {
            editorView.remove();
            engine.destroy();
        }
    });

    test('Seed 4002: Room Layout 2 whole-kerning edit hashing to kerning:1 relays real history entry to linked window', () => {
        const {
            kerningRoomFor
        } = require('../js/filesystem-plugins/cloud-room-layout');
        const { withFullReplayValues } = require('../js/collaboration-message');
        const layout = { version: 2, catalogBuckets: 3, kerningBuckets: 3 };
        // Pick a pair that hashes to a non-zero kerning bucket (kerning:1 or kerning:2).
        const candidates = ['A:B', 'A:V', 'B:A', '@L:a', 'V:A', 'T:o', 'o:v'];
        const nonZeroPair = candidates.find(
            (pair) => kerningRoomFor(layout, pair) !== 'kerning:0'
        );
        expect(nonZeroPair).toBeDefined();
        const targetBucket = kerningRoomFor(layout, nonZeroPair);

        const mainJson = makeTwoStationFont();
        mainJson.masters[1].kerning = { [nonZeroPair]: -50 };
        const linkedJson = JSON.parse(JSON.stringify(mainJson));

        const mainEngine = new PatchSyncEngine('main-kern-bucket');
        const linkedEngine = new PatchSyncEngine('linked-kern-bucket');
        mainEngine.initFromJson(mainJson);
        mainEngine.adoptRoomLayout(layout);
        mainEngine.publishAdoptedRoomLayout();
        linkedEngine.setFontJson(linkedJson);
        linkedEngine.applyDocumentSetState(mainEngine.encodeDocumentSet());

        const relayed = [];
        mainEngine.onLocalUpdate((update, message, entries, documentId) => {
            relayed.push({ update, message, entries, documentId });
        });

        const editorView = document.createElement('div');
        editorView.id = 'view-editor';
        editorView.classList.add('focused');
        document.body.appendChild(editorView);

        try {
            // Linked window makes a drawing edit on A/m2, then undoes it.
            linkedEngine.beginTransaction('Edit A width', null, {
                compileChangeSource: 'test-sync',
                compileEditType: null
            });
            linkedEngine.recordChange(
                ['glyphs', 'A', 'layers', 'm2'],
                'width',
                550,
                580
            );
            linkedEngine.endTransaction();
            expect(linkedEngine.undo('A', 'm2', null, 'canvas')).not.toBeNull();

            // Main window deletes the kerning pair via whole-map masters.1.kerning write.
            relayed.length = 0;
            const prevKerning = { ...mainJson.masters[1].kerning };
            mainJson.masters[1].kerning = {};
            mainEngine.beginTransaction('Delete kerning pair', null, {
                compileChangeSource: 'keyboard-kerning-value',
                compileEditType: 'kerning-value'
            });
            mainEngine.recordChange(['masters', 1], 'kerning', prevKerning, {});
            mainEngine.endTransaction();

            const kernPacket = relayed.find(
                (packet) => packet.documentId === targetBucket
            );
            expect(kernPacket).toBeDefined();
            expect(kernPacket.message.metadata.undoSurfaceAffinity).toBe(
                'canvas'
            );
            expect(kernPacket.message.changes[0].path).toBe(
                'masters.1.kerning'
            );

            for (const packet of relayed.splice(0)) {
                linkedEngine.applyRemoteUpdate(
                    packet.update,
                    undefined,
                    packet.message
                        ? [withFullReplayValues(packet.message, packet.entries)]
                        : undefined,
                    packet.documentId,
                    { captureInUndo: true, fromCollaborator: false }
                );
            }

            // Main undoes the kerning delete; relay undo to linked window.
            expect(mainEngine.undo('B', 'm2', null, 'canvas')).not.toBeNull();
            for (const packet of relayed.splice(0)) {
                linkedEngine.applyRemoteUpdate(
                    packet.update,
                    undefined,
                    packet.message
                        ? [withFullReplayValues(packet.message, packet.entries)]
                        : undefined,
                    packet.documentId,
                    { captureInUndo: true, fromCollaborator: false }
                );
            }

            // Linked window redoes on A/m2 — must redo the kerning delete (NOT the discarded A/m2 width edit).
            const redone = linkedEngine.redo('A', 'm2', null, 'canvas');
            expect(redone).not.toBeNull();
            expect(linkedEngine.getDocView().masters[1].kerning).toEqual({});
            expect(linkedEngine.getDocView().glyphs[0].layers[1].width).toBe(
                550
            );
        } finally {
            editorView.remove();
            mainEngine.destroy();
            linkedEngine.destroy();
        }
    });
});
