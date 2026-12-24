const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    DRAWING_OFFSET_KEY,
    GLYPH_FORMAT_VERSION_KEY,
    GLYPH_FORMAT_VERSION_WITH_OFFSET,
    fromYType
} = require('../js/change-bridge-ydoc');
const {
    bakeFontDrawingOffsetsForExport,
    applyDrawingOffsetToWorkingCopy,
    stripDrawingOffsetFromWorkingCopy
} = require('../js/x-translation-utils');

function makeTestFont() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { family_name: { dflt: 'OffsetTest' } },
        axes: [],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                guides: [],
                kerning: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                exported: true,
                codepoints: [65],
                layers: [
                    {
                        id: 'm1',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'm1' },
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
                        anchors: [{ id: 'a1', name: 'top', x: 300, y: 700 }]
                    }
                ]
            }
        ]
    };
}

describe('drawing offsets in cloud collab', () => {
    test('new glyph shards store formatVersion 2 and explicit offset 0 on drawings', () => {
        const engine = new PatchSyncEngine('offset-seed');
        engine.initFromJson(makeTestFont());
        const glyphShard = engine
            .encodeDocumentSet()
            .find((doc) => doc.documentId.startsWith('glyph:'));
        expect(glyphShard).toBeTruthy();

        const ydoc = new Y.Doc({ gc: false });
        Y.applyUpdate(ydoc, glyphShard.bytes);
        const glyphMap = ydoc.getMap('glyph');
        expect(glyphMap.get(GLYPH_FORMAT_VERSION_KEY)).toBe(
            GLYPH_FORMAT_VERSION_WITH_OFFSET
        );
        const layerMap = glyphMap.get('layers').get('m1');
        expect(layerMap.get(DRAWING_OFFSET_KEY)).toBe(0);
        ydoc.destroy();
    });

    test('concurrent offset update and node move merge cleanly without overwriting either edit', () => {
        const engineA = new PatchSyncEngine('peer-a');
        engineA.initFromJson(makeTestFont());
        const initialSet = engineA.encodeDocumentSet();

        const engineB = new PatchSyncEngine('peer-b');
        engineB.setFontJson(makeTestFont());
        engineB.applyDocumentSetState(initialSet);

        const glyphDocId = initialSet.find((d) =>
            d.documentId.startsWith('glyph:')
        ).documentId;

        // Peer A shifts LSB (+40) by updating only offset and width.
        engineA.beginTransaction('Shift LSB', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engineA.recordChange(['glyphs', 'A', 'layers', 'm1'], 'offset', 0, 40);
        engineA.recordChange(
            ['glyphs', 'A', 'layers', 'm1'],
            'width',
            600,
            640
        );
        engineA.endTransaction();

        // Peer B concurrently moves node n3 from (300, 700) to (320, 710).
        engineB.beginTransaction('Move node', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engineB.recordChange(
            ['glyphs', 'A', 'layers', 'm1', 'nodePositionsById'],
            'n3',
            '300 700',
            '320 710'
        );
        engineB.endTransaction();

        // Exchange updates in both directions.
        const stateA = engineA.encodeDocumentSet();
        const stateB = engineB.encodeDocumentSet();
        engineA.applyDocumentSetState(stateB);
        engineB.applyDocumentSetState(stateA);

        const snapA = engineA.getFontJsonSnapshot().glyphs[0].layers[0];
        const snapB = engineB.getFontJsonSnapshot().glyphs[0].layers[0];
        expect(snapA.offset).toBe(40);
        expect(snapB.offset).toBe(40);
        expect(snapA.width).toBe(640);
        expect(snapB.width).toBe(640);
        expect(snapA.shapes[0].nodes[2].x).toBe(320);
        expect(snapB.shapes[0].nodes[2].x).toBe(320);
        expect(snapA.shapes[0].nodes[2].y).toBe(710);
        expect(snapB.shapes[0].nodes[2].y).toBe(710);

        // Confirm glyph shard stayed valid and carries both edits.
        const mergedShard = engineA
            .encodeDocumentSet()
            .find((d) => d.documentId === glyphDocId);
        const checkDoc = new Y.Doc({ gc: false });
        Y.applyUpdate(checkDoc, mergedShard.bytes);
        expect(
            checkDoc.getMap('glyph').get('layers').get('m1').get('offset')
        ).toBe(40);
        checkDoc.destroy();
    });

    test('v2 glyph missing offset fails closed on read', () => {
        const engine = new PatchSyncEngine('missing-offset');
        engine.initFromJson(makeTestFont());
        const glyphShard = engine
            .encodeDocumentSet()
            .find((doc) => doc.documentId.startsWith('glyph:'));

        const ydoc = new Y.Doc({ gc: false });
        Y.applyUpdate(ydoc, glyphShard.bytes);
        ydoc.transact(() => {
            ydoc.getMap('glyph').get('layers').get('m1').delete('offset');
        });
        const corruptedBytes = Y.encodeStateAsUpdate(ydoc);
        ydoc.destroy();

        const reader = new PatchSyncEngine('reader');
        reader.setFontJson(makeTestFont());
        expect(() =>
            reader.applyDocumentSetState(
                engine
                    .encodeDocumentSet()
                    .map((d) =>
                        d.documentId === glyphShard.documentId
                            ? { ...d, bytes: corruptedBytes }
                            : d
                    )
            )
        ).toThrow(/offset/i);
    });

    test('working copy apply/strip round-trips stored coordinates and export bakes offset', () => {
        const font = makeTestFont();
        font.glyphs[0].layers[0].offset = 35;

        const working = JSON.parse(JSON.stringify(font.glyphs[0].layers[0]));
        applyDrawingOffsetToWorkingCopy(working);
        expect(working.shapes[0].nodes[0].x).toBe(85);
        expect(working.anchors[0].x).toBe(335);

        const stored = stripDrawingOffsetFromWorkingCopy(working);
        expect(stored.offset).toBe(35);
        expect(stored.shapes[0].nodes[0].x).toBe(50);
        expect(stored.anchors[0].x).toBe(300);

        const baked = bakeFontDrawingOffsetsForExport(font);
        expect(baked.glyphs[0].layers[0].offset).toBeUndefined();
        expect(baked.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(85);
        expect(baked.glyphs[0].layers[0].anchors[0].x).toBe(335);
    });

    test('author-only undo of offset + width keeps collaborator point move intact', () => {
        const engineA = new PatchSyncEngine('undo-peer-a');
        engineA.initFromJson(makeTestFont());
        const initialSet = engineA.encodeDocumentSet();

        const engineB = new PatchSyncEngine('undo-peer-b');
        engineB.setFontJson(makeTestFont());
        engineB.applyDocumentSetState(initialSet);

        // Peer A shifts LSB (+30) via offset + width.
        engineA.beginTransaction('Set LSB', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engineA.recordChange(['glyphs', 'A', 'layers', 'm1'], 'offset', 0, 30);
        engineA.recordChange(
            ['glyphs', 'A', 'layers', 'm1'],
            'width',
            600,
            630
        );
        engineA.endTransaction();

        // Peer B moves node n3 concurrently.
        engineB.beginTransaction('Move node', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        engineB.recordChange(
            ['glyphs', 'A', 'layers', 'm1', 'nodePositionsById'],
            'n3',
            '300 700',
            '325 715'
        );
        engineB.endTransaction();

        // Sync both peers.
        const stateA1 = engineA.encodeDocumentSet();
        const stateB1 = engineB.encodeDocumentSet();
        engineA.applyDocumentSetState(stateB1);
        engineB.applyDocumentSetState(stateA1);

        // Peer A undoes their own LSB edit: offset/width revert, Peer B's point move stays.
        expect(engineA.undo()).toBeTruthy();
        engineB.applyDocumentSetState(engineA.encodeDocumentSet());

        const afterA = engineA.getFontJsonSnapshot().glyphs[0].layers[0];
        const afterB = engineB.getFontJsonSnapshot().glyphs[0].layers[0];
        expect(afterA.offset ?? 0).toBe(0);
        expect(afterB.offset ?? 0).toBe(0);
        expect(afterA.width).toBe(600);
        expect(afterB.width).toBe(600);
        expect(afterA.shapes[0].nodes[2].x).toBe(325);
        expect(afterB.shapes[0].nodes[2].x).toBe(325);
        expect(afterA.shapes[0].nodes[2].y).toBe(715);
        expect(afterB.shapes[0].nodes[2].y).toBe(715);
    });
});
