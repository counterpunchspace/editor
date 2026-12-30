import * as Y from 'yjs';
import { fromYType, jsonToYDoc, setYPath } from '../js/change-bridge-ydoc';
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
                metrics: {},
                kerning: { 'a:o': -20, 'o:a': -10 },
                kerning_rtl: { 'beh-ar:alef-ar': -15 }
            },
            {
                id: 'm2',
                name: { dflt: 'Bold' },
                location: { wght: 900 },
                metrics: {},
                kerning: { 'a:o': -40 },
                kerning_rtl: {}
            }
        ],
        first_kern_groups: { A: ['a'] },
        second_kern_groups: { O: ['o'] },
        features: {
            classes: {},
            prefixes: {},
            features: [
                ['ss01', { code: 'sub a by o;' }],
                ['ss02', { code: 'sub o by a;' }]
            ]
        },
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
                        shapes: [],
                        anchors: [
                            { id: 'anc1', name: 'top', x: 50, y: 500 },
                            { id: 'anc2', name: 'bottom', x: 50, y: 0 }
                        ],
                        guides: []
                    },
                    {
                        id: 'm2',
                        width: 550,
                        master: { type: 'DefaultForMaster', master: 'm2' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

describe('Mega-Round 27 sync / bridge / model audit fixes', () => {
    test('#1338.1: setYPath with { insert: true } inserts into features.features instead of overwriting index 0', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFontJson(), fontMap);

        doc.transact(() => {
            setYPath(
                fontMap,
                ['features', 'features', 0],
                ['ss00', { code: 'sub a by a;' }],
                { insert: true }
            );
        });

        const featuresMap = fontMap.get('features');
        const featuresJson = fromYType(featuresMap);
        expect(featuresJson.features).toHaveLength(3);
        expect(featuresJson.features[0][0]).toBe('ss00');
        expect(featuresJson.features[1][0]).toBe('ss01');
        expect(featuresJson.features[2][0]).toBe('ss02');
    });

    test('#1338.1: setYPath with { insert: true } inserts an anchor before an existing index', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToYDoc(makeMinimalFontJson(), fontMap);

        doc.transact(() => {
            setYPath(
                fontMap,
                ['glyphs', 'a', 'layers', 'm1', 'anchors', 0],
                { id: 'anc0', name: 'center', x: 250, y: 250 },
                { insert: true }
            );
        });

        const drawingMap = fontMap
            .get('glyphs')
            .get('a')
            .get('layers')
            .get('m1');
        const anchorOrder = drawingMap.get('anchorOrder').toArray();
        expect(anchorOrder).toEqual(['anc0', 'anc1', 'anc2']);
    });

    test('#1338.2 / #1763: collaborator layerOrder edit blocks whole-layers, numeric-indexed, and layerOrder undo, but not keyed-by-ID drawing edits', () => {
        const engine = new PatchSyncEngine('win-a');
        engine.initFromJson(makeMinimalFontJson());
        engine._changeLog.push({
            id: 1,
            timestamp: Date.now(),
            windowId: 'collab',
            windowRoleLabel: 'Collab',
            historyItemId: 'collab-1',
            historyAction: 'change',
            transactionLabel: 'Reorder drawings',
            op: 'replace',
            path: 'glyphs.a:layerOrder',
            oldValue: ['m1', 'm2'],
            newValue: ['m2', 'm1']
        });
        engine._collaboratorTouches.push({
            seq: engine._changeLog.length,
            path: 'glyphs.a:layerOrder'
        });

        const makeItem = (path) => ({
            id: `local-${path}`,
            transitionSeq: 0,
            entrySeqs: [0],
            replays: new Map(),
            createdSeq: 0,
            isActive: true,
            replayable: true,
            originatingGlyphName: 'a',
            originatingLayerId: 'm1',
            entries: [
                {
                    op: 'replace',
                    path,
                    oldValue: 500,
                    newValue: 520
                }
            ]
        });

        expect(
            engine._historyItemOverlapsLaterCollaboratorEdit(
                makeItem('glyphs.a:layerOrder')
            )
        ).toBe(true);
        expect(
            engine._historyItemOverlapsLaterCollaboratorEdit(
                makeItem('glyphs.a:layers')
            )
        ).toBe(true);
        expect(
            engine._historyItemOverlapsLaterCollaboratorEdit(
                makeItem('glyphs.a:layers.0.width')
            )
        ).toBe(true);
        // Keyed-by-ID drawing paths live in a Y.Map keyed by stable drawingId
        // and are not shifted by layerOrder changes.
        expect(
            engine._historyItemOverlapsLaterCollaboratorEdit(
                makeItem('glyphs.a:layers.m1.width')
            )
        ).toBe(false);
    });

    test('#1338.2: single-entry glyph rename guards the new glyph name via entry.newValue', () => {
        const engine = new PatchSyncEngine('win-a');
        engine.initFromJson(makeMinimalFontJson());
        engine._changeLog.push({
            id: 1,
            timestamp: Date.now(),
            windowId: 'collab',
            windowRoleLabel: 'Collab',
            historyItemId: 'collab-1',
            historyAction: 'change',
            transactionLabel: 'Edit renamed glyph',
            op: 'replace',
            path: 'glyphs.a.alt:layers.m1.width',
            oldValue: 500,
            newValue: 510
        });
        engine._collaboratorTouches.push({
            seq: engine._changeLog.length,
            path: 'glyphs.a.alt:layers.m1.width'
        });

        // Local rename entry with path glyphs.a:name and newValue 'a.alt' (without glyphRenames array)
        const item = {
            id: 'local-1',
            transitionSeq: 0,
            entrySeqs: [0],
            replays: new Map(),
            createdSeq: 0,
            isActive: true,
            replayable: true,
            originatingGlyphName: 'a',
            originatingLayerId: null,
            entries: [
                {
                    op: 'replace',
                    path: 'glyphs.a:name',
                    oldValue: 'a',
                    newValue: 'a.alt'
                }
            ]
        };

        expect(engine._historyItemOverlapsLaterCollaboratorEdit(item)).toBe(
            true
        );
    });

    test('#1338.3 & #1338.4: layout-2 single-pair kerning no-op emits zero updates, and single-pass masters read & delete preserve kerning', () => {
        const engine = new PatchSyncEngine('win-a');
        engine.initFromJson(makeMinimalFontJson());
        engine.adoptRoomLayout({
            version: 2,
            catalogBuckets: 2,
            kerningBuckets: 2
        });
        engine.publishAdoptedRoomLayout();

        // Single-pass _readTopLevelJsonFromY('masters') assembles both stations' LTR & RTL kerning
        const masters = engine._readTopLevelJsonFromY('masters');
        expect(masters).toHaveLength(2);
        expect(masters[0].kerning).toEqual({ 'a:o': -20, 'o:a': -10 });
        expect(masters[0].kerning_rtl).toEqual({ 'beh-ar:alef-ar': -15 });
        expect(masters[1].kerning).toEqual({ 'a:o': -40 });
        expect(masters[1].kerning_rtl).toEqual({});

        // Re-writing the exact same kerning value emits zero Y.Doc updates on kerning rooms
        const kerningUpdates = [];
        const kerningDocs = engine
            .layoutDocumentIds()
            .filter((id) => id.startsWith('kerning:'))
            .map((id) => engine.getDocumentInstance(id));
        const listeners = kerningDocs.map((doc) => {
            const onUpdate = (update) => kerningUpdates.push(update);
            doc.on('update', onUpdate);
            return [doc, onUpdate];
        });
        engine._layoutSetPath(['masters', 0, 'kerning', 'a:o'], -20);
        expect(kerningUpdates).toEqual([]);
        // Writing a different value emits 1 update
        engine._layoutSetPath(['masters', 0, 'kerning', 'a:o'], -25);
        expect(kerningUpdates).toHaveLength(1);
        for (const [doc, onUpdate] of listeners) {
            doc.off('update', onUpdate);
        }

        // Single-pass _deleteStationKerning removes only station m1's pairs, leaving m2 intact
        engine._deleteStationKerning('m1');
        const mastersAfterDelete = engine._readTopLevelJsonFromY('masters');
        expect(mastersAfterDelete[0].kerning).toEqual({});
        expect(mastersAfterDelete[0].kerning_rtl).toEqual({});
        expect(mastersAfterDelete[1].kerning).toEqual({ 'a:o': -40 });
    });

    test('#1338.5: _collectDrawingFingerprintSnapshot computes targeted drawing fingerprint without scanning all glyphs', () => {
        const engine = new PatchSyncEngine('win-a');
        engine.initFromJson(makeMinimalFontJson());

        const snap = engine._collectDrawingFingerprintSnapshot([
            { glyphName: 'a', layerId: 'm1' }
        ]);
        expect(snap.size).toBe(1);
        const [entry] = snap.values();
        expect(entry.glyphName).toBe('a');
        expect(entry.layerId).toBe('m1');
        expect(typeof entry.fingerprint).toBe('string');
    });
});
