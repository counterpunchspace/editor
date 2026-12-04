/**
 * Mega-Round 9 sync & model hardening regression tests:
 *  1. Symmetric sparse drawing deltas (forward deletions & undo of added optional keys)
 *  2. RemoteCascadePreview destroyed when bridge re-initializes (no timer leak across fonts)
 *  3. _rebuildGlyphNameIndexFromDocs reads live Y.Doc catalog before full JSON rehydration
 *  4. Shared drawing fingerprint normalizes open-path 'Move' -> 'Line' consistently
 *  5. Single-pass GLYPH_SYNC_REVISION_KEY stamping in _commitOperationsInner
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    buildDrawingDiffDeltaWithOldValues,
    fromYDrawing
} from '../js/change-bridge-ydoc';
import { computeDrawingFingerprintFromJson, Font } from '../js/babelfont-model';
import { CORE_GLYPH_CATALOG_KEY } from '../js/filesystem-plugins/cloud-glyph-catalog';
import {
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY
} from '../js/filesystem-plugins/cloud-document-set';

function makeMinimalFont(overrides = {}) {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'master-regular',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'A',
                id: 'glyph-A',
                category: 'Base',
                codepoints: [65],
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 9 sync hardening', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('Item 1a: buildDrawingDiffDeltaWithOldValues produces symmetric tombstones for added and removed optional fields', () => {
        const clone = (v) =>
            v === undefined ? undefined : JSON.parse(JSON.stringify(v));
        const base = {
            id: 'layer-1',
            width: 600,
            master: { type: 'DefaultForMaster', master: 'master-regular' },
            shapes: [],
            anchors: [{ id: 'a1', name: 'top', x: 100, y: 700 }],
            background_layer_id: 'bg-1'
        };
        const next = {
            id: 'layer-1',
            width: 600,
            master: { type: 'DefaultForMaster', master: 'master-regular' },
            shapes: [],
            format_specific: { 'com.example.flag': true }
        };

        const diff = buildDrawingDiffDeltaWithOldValues(
            next,
            base,
            'layer-1',
            clone
        );
        expect(diff).not.toBeNull();
        // Forward delta adds format_specific, empties anchors, deletes background_layer_id
        expect(diff.delta).toEqual({
            id: 'layer-1',
            format_specific: { 'com.example.flag': true },
            anchors: [],
            background_layer_id: null
        });
        // Reverse oldValues deletes added format_specific, restores anchors and background_layer_id
        expect(diff.oldValues).toEqual({
            format_specific: null,
            anchors: [{ id: 'a1', name: 'top', x: 100, y: 700 }],
            background_layer_id: 'bg-1'
        });
    });

    test('Item 1b: syncDrawingSnapshotsFromJson deletes removed optional fields and undo removes added optional fields', () => {
        const fontData = makeMinimalFont({
            glyphs: [
                {
                    name: 'A',
                    id: 'glyph-A',
                    category: 'Base',
                    codepoints: [65],
                    layers: [
                        {
                            id: 'layer-1',
                            width: 600,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-regular'
                            },
                            shapes: [],
                            anchors: [],
                            format_specific: { 'com.example.old': 1 }
                        }
                    ]
                }
            ]
        });
        const engine = new PatchSyncEngine('win-m9-1');
        engine.initFromJson(fontData);

        // Remove format_specific via snapshot sync (and also change width + add background_layer_id
        // so the sparse drawing-snapshot path is exercised alongside optional-key removal)
        engine.syncDrawingSnapshotsFromJson(
            [
                {
                    glyphName: 'A',
                    layerId: 'layer-1',
                    drawingJson: {
                        id: 'layer-1',
                        width: 650,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: [],
                        anchors: [],
                        background_layer_id: 'bg-new'
                    },
                    authoritativeOptionalDrawingFields: ['format_specific']
                }
            ],
            'Update drawing',
            undefined,
            undefined,
            null,
            [{ glyphName: 'A', layerId: 'layer-1' }],
            'model-edit',
            'model-edit',
            'outline'
        );

        const readStored = () => engine.readStoredDrawing('A', 'layer-1');
        expect(readStored().width).toBe(650);
        expect(readStored().background_layer_id).toBe('bg-new');
        expect(readStored().format_specific).toBeUndefined();

        // Undo must restore format_specific AND remove background_layer_id
        const undone = engine.undo('A', 'layer-1');
        expect(undone).not.toBeNull();
        expect(readStored().width).toBe(600);
        expect(readStored().background_layer_id).toBeUndefined();
        expect(readStored().format_specific).toEqual({ 'com.example.old': 1 });

        engine.destroy();
    });

    test('Item 2: destroyExisting destroys active window.remoteCascadePreview on font reload', () => {
        const destroySpy = jest.fn();
        window.remoteCascadePreview = { destroy: destroySpy };

        // Requiring change-bridge-init registers the fontModelReady listener
        jest.isolateModules(() => {
            require('../js/change-bridge-init');
        });

        // Dispatching fontModelReady triggers initializeBridge -> destroyExisting()
        window.dispatchEvent(
            new CustomEvent('fontModelReady', {
                detail: {
                    path: 'test.babelfont',
                    babelfontData: makeMinimalFont()
                }
            })
        );

        expect(destroySpy).toHaveBeenCalledTimes(1);
        expect(window.remoteCascadePreview).toBeDefined();
        expect(window.remoteCascadePreview.destroy).not.toBe(destroySpy);

        // Clean up initialized bridge/sync/cascade preview
        window.remoteCascadePreview?.destroy?.();
        delete window.remoteCascadePreview;
        window.windowSync?.destroy?.();
        window.windowSync = undefined;
        window.patchSyncEngine?.destroy?.();
        window.patchSyncEngine = undefined;
        window.changeBridge = undefined;
    });

    test('Item 3: applyDocumentSetState uses live Y.Doc catalog so tombstoned shard cannot hijack re-added glyph name', () => {
        // Build a document set with:
        //  - font-core whose catalog tombstones glyph-old ('A') and lists glyph-new ('A') as live
        //  - glyph:glyph-old (still named 'A', width 111)
        //  - glyph:glyph-new (named 'A', width 777)
        const source = new PatchSyncEngine('win-m9-src');
        source.initFromJson(
            makeMinimalFont({
                glyphs: [
                    {
                        name: 'A',
                        id: 'glyph-old',
                        category: 'Base',
                        codepoints: [65],
                        layers: [
                            {
                                id: 'layer-old',
                                width: 111,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'master-regular'
                                },
                                shapes: [],
                                anchors: []
                            }
                        ]
                    },
                    {
                        name: 'B',
                        id: 'glyph-new',
                        category: 'Base',
                        codepoints: [66],
                        layers: [
                            {
                                id: 'layer-new',
                                width: 777,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'master-regular'
                                },
                                shapes: [],
                                anchors: []
                            }
                        ]
                    }
                ]
            })
        );

        // Mutate the raw shard docs to simulate a tombstoned glyph-old and live glyph-new both named 'A'
        const shards = source.encodeDocumentSet();
        const coreShard = shards.find((s) => s.documentId === 'font-core');
        const newGlyphShard = shards.find(
            (s) => s.documentId === 'glyph:glyph-new'
        );
        const oldGlyphShard = shards.find(
            (s) => s.documentId === 'glyph:glyph-old'
        );

        const newDoc = new Y.Doc();
        Y.applyUpdate(newDoc, newGlyphShard.bytes);
        newDoc.getMap('glyph').set('name', 'A');
        const patchedNewBytes = Y.encodeStateAsUpdate(newDoc);
        newDoc.destroy();

        const coreDoc = new Y.Doc();
        Y.applyUpdate(coreDoc, coreShard.bytes);
        const fontMap = coreDoc.getMap('font');
        const order = fontMap.get('glyphOrder');
        order.delete(0, order.length);
        order.insert(0, ['A']);
        const catalogMap = new Y.Map();
        const oldEntry = new Y.Map();
        oldEntry.set('glyphId', 'glyph-old');
        oldEntry.set('name', 'A');
        oldEntry.set('deletedAt', 123456789);
        oldEntry.set('generation', 1);
        catalogMap.set('glyph-old', oldEntry);
        const newEntry = new Y.Map();
        newEntry.set('glyphId', 'glyph-new');
        newEntry.set('name', 'A');
        newEntry.set('generation', 2);
        catalogMap.set('glyph-new', newEntry);
        fontMap.set(CORE_GLYPH_CATALOG_KEY, catalogMap);
        const patchedCoreBytes = Y.encodeStateAsUpdate(coreDoc);
        coreDoc.destroy();

        // Load into a fresh receiver with empty _fontJson (tombstoned shard listed first!)
        const receiver = new PatchSyncEngine('win-m9-dst');
        receiver.setFontJson({});
        receiver.applyDocumentSetState([
            { documentId: 'font-core', bytes: patchedCoreBytes },
            { documentId: 'glyph:glyph-old', bytes: oldGlyphShard.bytes },
            { documentId: 'glyph:glyph-new', bytes: patchedNewBytes }
        ]);

        expect(receiver.glyphDocumentIdForName('A')).toBe('glyph:glyph-new');
        const storedA = receiver.readStoredDrawing('A', 'layer-new');
        expect(storedA?.width).toBe(777);
        const snapshot = receiver.getFontJsonSnapshot();
        const glyphA = snapshot.glyphs.find((g) => g.name === 'A');
        expect(glyphA?.id).toBe('glyph-new');
        expect(glyphA?.layers?.[0]?.width).toBe(777);

        source.destroy();
        receiver.destroy();
    });

    test('Item 4: Drawing.fingerprint and computeDrawingFingerprintFromJson normalize open-path Move to Line identically', () => {
        const moveDrawing = {
            id: 'layer-1',
            width: 500,
            master: { type: 'DefaultForMaster', master: 'master-regular' },
            shapes: [
                {
                    closed: false,
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move' },
                        { x: 100, y: 100, nodetype: 'Line' }
                    ]
                }
            ],
            anchors: [{ name: 'top', x: 50, y: 200 }]
        };
        const lineDrawing = {
            ...moveDrawing,
            shapes: [
                {
                    closed: false,
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Line' },
                        { x: 100, y: 100, nodetype: 'Line' }
                    ]
                }
            ]
        };

        const fpMove = computeDrawingFingerprintFromJson(moveDrawing);
        const fpLine = computeDrawingFingerprintFromJson(lineDrawing);
        expect(fpMove).toBe(fpLine);
        expect(fpMove).toBe(
            'components[];paths[P:0:2:Line,Line];anchors[A:top]'
        );

        const font = Font.fromData(
            makeMinimalFont({
                glyphs: [
                    {
                        name: 'A',
                        id: 'glyph-A',
                        category: 'Base',
                        codepoints: [65],
                        layers: [moveDrawing]
                    }
                ]
            })
        );
        expect(font.findGlyph('A').drawings[0].fingerprint).toBe(fpMove);
    });

    test('Item 5: single-glyph commit stamps GLYPH_SYNC_REVISION_KEY once without double-allocating revision clock', () => {
        const engine = new PatchSyncEngine('win-m9-rev');
        engine.initFromJson(makeMinimalFont());

        const emittedRevisions = [];
        engine.onLocalUpdate((_update, envelope, _entries, documentId) => {
            if (documentId.startsWith('glyph:') && envelope?.glyphRevision) {
                emittedRevisions.push(envelope.glyphRevision);
            }
        });

        const clockBefore = engine._glyphRevisionClock;
        engine.beginTransaction('Widen A', null, {
            compileChangeSource: 'model-edit',
            compileEditType: 'sidebearing'
        });
        engine.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            640
        );
        engine.endTransaction();

        expect(engine._glyphRevisionClock).toBe(clockBefore + 1);
        expect(emittedRevisions).toHaveLength(1);
        expect(emittedRevisions[0]).toBe(`win-m9-rev:${clockBefore + 1}`);

        // Verify the revision stored in the glyph doc matches the emitted envelope revision
        const glyphDoc = engine.getGlyphShardState('glyph-A')?.doc;
        expect(
            glyphDoc.getMap(GLYPH_SYNC_MAP_KEY).get(GLYPH_SYNC_REVISION_KEY)
        ).toBe(emittedRevisions[0]);

        // Undo still allocates and stamps a fresh revision token lazily
        engine.undo('A', 'layer-1');
        expect(engine._glyphRevisionClock).toBe(clockBefore + 2);
        expect(emittedRevisions).toHaveLength(2);
        expect(emittedRevisions[1]).toBe(`win-m9-rev:${clockBefore + 2}`);

        engine.destroy();
    });

    test('Seed 11003 (#860): applyDocumentCatchUp with empty described diff does not poison collaborator touches or block redo', () => {
        const engine = new PatchSyncEngine('win-m9-catchup');
        engine.initFromJson(makeMinimalFont());

        engine.beginTransaction('Set width', null, {
            compileChangeSource: 'keyboard-sidebearing',
            compileEditType: 'sidebearing'
        });
        engine.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1'],
            'width',
            600,
            625
        );
        engine.endTransaction();

        expect(engine.undo('A', 'layer-1')).not.toBeNull();
        expect(engine.readStoredDrawing('A', 'layer-1')?.width).toBe(600);

        // Simulate a rebaseline/compaction checkpoint that advances the glyph
        // Y.Doc state vector (e.g. another client’s sync metadata) without
        // changing any glyph JSON field.
        const docId = engine.glyphDocumentIdForName('A');
        const otherDoc = new Y.Doc();
        Y.applyUpdate(otherDoc, engine.encodeDocumentState(docId));
        otherDoc
            .getMap(GLYPH_SYNC_MAP_KEY)
            .set(GLYPH_SYNC_REVISION_KEY, 'remote-peer:99');
        const checkpoint = Y.encodeStateAsUpdate(otherDoc);
        otherDoc.destroy();

        const touchesBefore = engine._collaboratorTouches.length;
        expect(engine.applyDocumentCatchUp(docId, checkpoint)).toBe(true);
        expect(engine._collaboratorTouches.length).toBe(touchesBefore);

        // Redo must succeed because no glyph data changed during catch-up.
        expect(engine.redo('A', 'layer-1')).not.toBeNull();
        expect(engine.readStoredDrawing('A', 'layer-1')?.width).toBe(625);

        // When _readCatchUpDescription returns null (change could not be
        // described) and the state vector advances, the whole-glyph fallback
        // must still fire.
        const descSpy = jest
            .spyOn(engine, '_readCatchUpDescription')
            .mockReturnValue(null);
        const otherDoc2 = new Y.Doc();
        Y.applyUpdate(otherDoc2, engine.encodeDocumentState(docId));
        otherDoc2
            .getMap(GLYPH_SYNC_MAP_KEY)
            .set(GLYPH_SYNC_REVISION_KEY, 'remote-peer:100');
        const checkpoint2 = Y.encodeStateAsUpdate(otherDoc2);
        otherDoc2.destroy();
        try {
            expect(engine.applyDocumentCatchUp(docId, checkpoint2)).toBe(true);
        } finally {
            descSpy.mockRestore();
        }
        expect(
            engine._collaboratorTouches.some((t) => t.path === 'glyphs.A:')
        ).toBe(true);

        engine.destroy();
    });

    test('Seed 11001/11002 (#863): sparse drawing delta on M1 does not trigger drawing-set undo refusal when collaborator edits M2', () => {
        const twoStationFont = makeMinimalFont({
            masters: [
                {
                    id: 'master-regular',
                    name: { dflt: 'Regular' },
                    location: { wght: 400 },
                    metrics: {},
                    guides: [],
                    kerning: {}
                },
                {
                    id: 'master-bold',
                    name: { dflt: 'Bold' },
                    location: { wght: 700 },
                    metrics: {},
                    guides: [],
                    kerning: {}
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    id: 'glyph-A',
                    category: 'Base',
                    codepoints: [65],
                    layers: [
                        {
                            id: 'M1',
                            width: 600,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-regular'
                            },
                            shapes: [],
                            anchors: []
                        },
                        {
                            id: 'M2',
                            width: 650,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-bold'
                            },
                            shapes: [],
                            anchors: []
                        }
                    ]
                }
            ]
        });

        const engine = new PatchSyncEngine('win-m9-sparse');
        engine.initFromJson(twoStationFont);

        // Local history item with a 4-segment sparse drawing delta on M1
        // (same shape as recomposition-closure.ts emits for linked glyphs).
        const oldM1 = engine.readStoredDrawing('A', 'M1');
        engine.beginTransaction('Set width', null, {
            compileChangeSource: 'keyboard-sidebearing',
            compileEditType: 'sidebearing'
        });
        engine.recordChange(['glyphs', 'A', 'layers'], 'M1', oldM1, {
            id: 'M1',
            width: 615
        });
        engine.endTransaction();
        expect(engine.readStoredDrawing('A', 'M1')?.width).toBe(615);

        // Collaborator edits disjoint station M2 of the same glyph.
        engine._noteCollaboratorTouches(['glyphs.A:layers.M2:width']);

        // Undo of M1 must NOT be blocked by the drawing-set guard.
        expect(engine.undo('A', 'M1')).not.toBeNull();
        expect(engine.readStoredDrawing('A', 'M1')?.width).toBe(600);

        // Contrast: actually adding an interpolating free drawing DOES change
        // the glyph’s drawing set, so a later collaborator edit to M2 must
        // still block undo.
        engine.beginTransaction('Add free drawing', null, {
            compileChangeSource: 'model-edit',
            compileEditType: null
        });
        engine.recordChange(
            ['glyphs', 'A', 'layers'],
            'free-1',
            undefined,
            {
                id: 'free-1',
                width: 620,
                master: {
                    type: 'AssociatedWithMaster',
                    master: 'master-regular'
                },
                location: { wght: 550 },
                shapes: [],
                anchors: []
            },
            'add'
        );
        engine.endTransaction();

        engine._noteCollaboratorTouches(['glyphs.A:layers.M2:shapes']);
        expect(engine.undo('A', 'free-1')).toBeNull();

        engine.destroy();
    });

    test('Seed 11003 step 219 (#875): Station.kerning and Font.*_kern_groups setters rebuild automatic ligatures in the same transaction', () => {
        const ALIGNMENT_KEY = 'com.schriftgestalt.Glyphs.alignment';
        const fontData = makeMinimalFont({
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: { wght: 400 },
                    metrics: {},
                    guides: [],
                    kerning: { '@L:o': -40 }
                }
            ],
            first_kern_groups: {},
            second_kern_groups: {},
            glyphs: [
                {
                    name: 'A',
                    id: 'glyph-A',
                    category: 'Base',
                    codepoints: [65],
                    layers: [
                        {
                            id: 'M1',
                            width: 600,
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            shapes: [
                                {
                                    id: 'pa',
                                    closed: true,
                                    nodes: [
                                        {
                                            id: 'na1',
                                            x: 50,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'na2',
                                            x: 550,
                                            y: 0,
                                            nodetype: 'Line'
                                        },
                                        {
                                            id: 'na3',
                                            x: 300,
                                            y: 700,
                                            nodetype: 'Line'
                                        }
                                    ]
                                }
                            ],
                            anchors: []
                        }
                    ]
                },
                {
                    name: 'o',
                    id: 'glyph-o',
                    category: 'Base',
                    codepoints: [111],
                    layers: [
                        {
                            id: 'M1',
                            width: 500,
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            shapes: [
                                {
                                    id: 'po',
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
                            anchors: []
                        }
                    ]
                },
                {
                    name: 'q',
                    id: 'glyph-q',
                    category: 'Base',
                    codepoints: [113],
                    layers: [
                        {
                            id: 'M1',
                            width: 1100,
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
                            anchors: []
                        }
                    ]
                }
            ]
        });

        const engine = new PatchSyncEngine('win-m9-kern');
        engine.initFromJson(fontData);
        const font = Font.fromData(fontData);
        const prevBridge = global.window.patchSyncEngine;
        global.window.patchSyncEngine = engine;
        try {
            const emittedDocs = [];
            const listener = (_u, _env, _entries, docId) => {
                emittedDocs.push(docId);
            };
            engine.onLocalUpdate(listener);

            // 1. Direct Station.kerning setter must recompose automatic ligature q in the same tx.
            const station = font.stations[0];
            engine.beginTransaction('Edit kerning pair', null, {
                compileChangeSource: 'keyboard-kerning-value',
                compileEditType: 'kerning-value'
            });
            station.kerning = { ...station.kerning, 'A:o': 80 };
            engine.endTransaction();

            expect(font.findGlyph('q').findDrawingById('M1').width).toBe(1180);
            expect(engine.readStoredDrawing('q', 'M1')?.width).toBe(1180);
            expect(emittedDocs).toContain(engine.glyphDocumentIdForName('q'));

            // 2. Deleting A:o via Station.kerning setter restores 1100.
            emittedDocs.length = 0;
            const station2 = font.stations[0];
            engine.beginTransaction('Delete kerning pair', null, {
                compileChangeSource: 'keyboard-kerning-value',
                compileEditType: 'kerning-value'
            });
            const nextKern = { ...station2.kerning };
            delete nextKern['A:o'];
            station2.kerning = nextKern;
            engine.endTransaction();

            expect(font.findGlyph('q').findDrawingById('M1').width).toBe(1100);
            expect(engine.readStoredDrawing('q', 'M1')?.width).toBe(1100);
            expect(emittedDocs).toContain(engine.glyphDocumentIdForName('q'));

            // 3. Direct Font.first_kern_groups setter activates @L:o = -40 on q in the same tx.
            emittedDocs.length = 0;
            engine.beginTransaction('Add kern group membership', null, {
                compileChangeSource: 'keyboard-kerning-groups',
                compileEditType: 'kerning-groups'
            });
            font.first_kern_groups = { L: ['A'] };
            engine.endTransaction();

            expect(font.findGlyph('q').findDrawingById('M1').width).toBe(1060);
            expect(engine.readStoredDrawing('q', 'M1')?.width).toBe(1060);
            expect(emittedDocs).toContain(engine.glyphDocumentIdForName('q'));

            engine.offLocalUpdate(listener);
        } finally {
            global.window.patchSyncEngine = prevBridge;
            engine.destroy();
        }
    });
});
