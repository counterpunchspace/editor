import * as Y from 'yjs';
import { fromYType, setYPath } from '../js/change-bridge-ydoc';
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
                kerning_rtl: { 'beh-ar:alef-ar': -25 }
            }
        ],
        first_kern_groups: { A: ['a'] },
        second_kern_groups: { O: ['o'] },
        features: {
            classes: {},
            prefixes: {},
            features: []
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
                        anchors: [],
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

function makeLayout2Engine() {
    const fontJson = makeMinimalFontJson();
    const engine = new PatchSyncEngine('win-a');
    engine.initFromJson(fontJson);
    engine.adoptRoomLayout({
        version: 2,
        catalogBuckets: 2,
        kerningBuckets: 2
    });
    engine.publishAdoptedRoomLayout();
    return { engine, fontJson };
}

function buildCoreMastersUpdate(engine, nextCoreMasters) {
    const clone = new Y.Doc();
    Y.applyUpdate(clone, engine.encodeDocumentState('font-core'));
    const svBefore = Y.encodeStateVector(clone);
    clone.transact(() => {
        setYPath(clone.getMap('font'), ['masters'], nextCoreMasters);
    });
    return Y.encodeStateAsUpdate(clone, svBefore);
}

describe('Room Layout 2 station-topology kerning sync (CC-1)', () => {
    test('applyLocalGeneratedYjsUpdate writes copied station kerning to kerning:* shards and preserves Undo/Redo', () => {
        const { engine } = makeLayout2Engine();
        const emittedDocs = [];
        engine.onLocalUpdate((_update, _collabMsg, _entries, documentId) => {
            emittedDocs.push(documentId);
        });

        const coreMastersBefore = fromYType(engine.fontMap.get('masters'));
        const logicalMastersBefore = engine._readTopLevelJsonFromY('masters');
        const copiedStationLogical = {
            id: 'm1_copy',
            name: { dflt: 'Regular Slanted' },
            location: { wght: 400, slnt: -12 },
            metrics: {},
            kerning: { 'a:o': -20, 'o:a': -10 },
            kerning_rtl: { 'beh-ar:alef-ar': -15 }
        };
        const {
            kerning: _k,
            kerning_rtl: _kr,
            ...copiedStationCore
        } = copiedStationLogical;
        const coreUpdate = buildCoreMastersUpdate(engine, [
            ...coreMastersBefore,
            copiedStationCore
        ]);

        engine.applyLocalGeneratedYjsUpdate(
            coreUpdate,
            [
                {
                    op: 'set',
                    path: ['masters'],
                    oldValue: logicalMastersBefore,
                    newValue: [...logicalMastersBefore, copiedStationLogical],
                    compileChangeSource: 'station-topology',
                    compileEditType: 'station-topology'
                }
            ],
            'Add Slant axis with 1 station',
            null,
            [{ documentId: 'font-core', update: coreUpdate }]
        );

        // 1. Copied station immediately has its LTR & RTL kerning in Layout 2 shards.
        const mastersAfterAdd = engine._readTopLevelJsonFromY('masters');
        const added = mastersAfterAdd.find((m) => m.id === 'm1_copy');
        expect(added).toBeDefined();
        expect(added.kerning).toEqual({ 'a:o': -20, 'o:a': -10 });
        expect(added.kerning_rtl).toEqual({ 'beh-ar:alef-ar': -15 });

        // 2. Non-empty kerning:* shard update(s) were emitted alongside font-core.
        expect(emittedDocs).toContain('font-core');
        expect(emittedDocs.some((id) => id.startsWith('kerning:'))).toBe(true);

        // 3. font-core masters stay free of kerning/kerning_rtl maps.
        const rawCoreMasters = fromYType(engine.fontMap.get('masters'));
        const rawAdded = rawCoreMasters.find((m) => m.id === 'm1_copy');
        expect(rawAdded.kerning).toBeUndefined();
        expect(rawAdded.kerning_rtl).toBeUndefined();

        // 4. Undo removes m1_copy and its kerning from kerning:* shards.
        expect(engine.undo(null, null, null, 'font')).toBeTruthy();
        const mastersAfterUndo = engine._readTopLevelJsonFromY('masters');
        expect(
            mastersAfterUndo.find((m) => m.id === 'm1_copy')
        ).toBeUndefined();
        expect(engine._readKerningPairs('m1_copy', 'l')).toEqual({});
        expect(engine._readKerningPairs('m1_copy', 'r')).toEqual({});

        // 5. Redo restores m1_copy and its LTR & RTL kerning identically.
        expect(engine.redo(null, null, null, 'font')).toBeTruthy();
        const mastersAfterRedo = engine._readTopLevelJsonFromY('masters');
        const redone = mastersAfterRedo.find((m) => m.id === 'm1_copy');
        expect(redone.kerning).toEqual({ 'a:o': -20, 'o:a': -10 });
        expect(redone.kerning_rtl).toEqual({ 'beh-ar:alef-ar': -15 });
    });

    test('applyLocalGeneratedYjsUpdate deletes removed station kerning from kerning:* shards and restores it on Undo', () => {
        const { engine } = makeLayout2Engine();
        const emittedDocs = [];
        engine.onLocalUpdate((_update, _collabMsg, _entries, documentId) => {
            emittedDocs.push(documentId);
        });

        // Simulate remove_masters_yjs: oldValue read from font-core has NO kerning fields.
        const coreMastersBefore = fromYType(engine.fontMap.get('masters'));
        const nextCoreMasters = coreMastersBefore.filter((m) => m.id !== 'm2');
        const coreUpdate = buildCoreMastersUpdate(engine, nextCoreMasters);

        engine.applyLocalGeneratedYjsUpdate(
            coreUpdate,
            [
                {
                    op: 'set',
                    path: ['masters'],
                    oldValue: coreMastersBefore,
                    newValue: nextCoreMasters,
                    compileChangeSource: 'station-topology',
                    compileEditType: 'station-topology'
                }
            ],
            'Remove station',
            null,
            [{ documentId: 'font-core', update: coreUpdate }]
        );

        // 1. Removed station's kerning is deleted from kerning:* shards (no orphan pairs).
        expect(engine._readKerningPairs('m2', 'l')).toEqual({});
        expect(engine._readKerningPairs('m2', 'r')).toEqual({});
        expect(emittedDocs).toContain('font-core');
        expect(emittedDocs.some((id) => id.startsWith('kerning:'))).toBe(true);

        // 2. Remaining station m1 keeps its kerning intact.
        expect(engine._readKerningPairs('m1', 'l')).toEqual({
            'a:o': -20,
            'o:a': -10
        });
        expect(engine._readKerningPairs('m1', 'r')).toEqual({
            'beh-ar:alef-ar': -15
        });

        // 3. Undo restores m2 AND its LTR & RTL kerning pairs in kerning:* shards.
        expect(engine.undo(null, null, null, 'font')).toBeTruthy();
        const mastersAfterUndo = engine._readTopLevelJsonFromY('masters');
        const restored = mastersAfterUndo.find((m) => m.id === 'm2');
        expect(restored).toBeDefined();
        expect(restored.kerning).toEqual({ 'a:o': -40 });
        expect(restored.kerning_rtl).toEqual({ 'beh-ar:alef-ar': -25 });

        // 4. Redo deletes m2 and its kerning pairs again.
        expect(engine.redo(null, null, null, 'font')).toBeTruthy();
        expect(engine._readKerningPairs('m2', 'l')).toEqual({});
        expect(engine._readKerningPairs('m2', 'r')).toEqual({});
    });
});
