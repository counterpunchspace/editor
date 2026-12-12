/**
 * Mega-Round 21 Y.Doc sync & model efficiency regression tests:
 *  1. #1195.1: Delete-only Yjs catch-up updates (which mutate `DeleteSet`
 *     without advancing `stateVector`) still trigger worker document replace,
 *     committed-change refresh, and undo collaborator-touch guards, while true
 *     no-op catch-ups remain skipped.
 *  2. #1195.2: Symmetric drawing-set undo guard excludes collaborator edits on
 *     non-interpolating background drawings (PM-48) while still blocking on
 *     interpolating drawing edits.
 *  3. #1195.3: `_collectRemoteFingerprintTargets` deduplicates targets in O(N)
 *     using a single shared `seen` set.
 *  4. #1195.4: `listSparseWriteBlockers` caches parsed `font-deps` edges and
 *     per-source closures per `_depsVersion` without thrashing across glyphs.
 *  5. #1195.5: `_collapseTransactionOperations` distinguishes numeric vs string
 *     path segments without `JSON.stringify` and collapses values cleanly.
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';

function makeFontJson(overrides = {}) {
    return {
        upm: 1000,
        axes: [
            {
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 100,
                default: 400,
                max: 900
            }
        ],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Light' },
                location: { wght: 100 },
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        features: {
            prefixes: {},
            classes: {},
            features: []
        },
        first_kern_groups: {},
        second_kern_groups: {},
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        id: 'L1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: [
                            {
                                id: 's1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'n1',
                                        x: 10,
                                        y: 20,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n2',
                                        x: 100,
                                        y: 20,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 100,
                                        y: 200,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [
                            {
                                id: 'anc-top',
                                name: 'top',
                                x: 250,
                                y: 500
                            }
                        ],
                        guides: []
                    },
                    {
                        id: 'bg-L1',
                        master: { type: 'AssociatedWithMaster', master: 'M1' },
                        is_background: true,
                        width: 500,
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                id: 'g-adieresis',
                name: 'adieresis',
                category: 'Base',
                codepoints: [228],
                layers: [
                    {
                        id: 'L1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: [
                            {
                                id: 'c1',
                                reference: 'a',
                                transform: {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0],
                                    tcenter: [0, 0]
                                }
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 21 sync & model audit fixes', () => {
    test('#1195.1: delete-only Yjs catch-up still replaces worker doc, emits committed change, and records collaborator touch', () => {
        const engine = new PatchSyncEngine({ windowId: 'win-local' });
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        const docId = engine.glyphDocumentIdForName('a');
        expect(docId).toBe('glyph:g-a');

        // Clone the glyph Y.Doc to simulate a remote peer performing a pure
        // delete (deleting an anchor from `anchorsById` + `anchorOrder`), which
        // modifies only the Yjs `DeleteSet` and leaves the `stateVector`
        // completely unchanged.
        const peerDoc = new Y.Doc({ gc: true });
        Y.applyUpdate(peerDoc, engine.encodeDocumentState(docId));
        const svBefore = engine.encodeDocumentStateVector(docId);

        let deleteOnlyUpdate = null;
        peerDoc.on('update', (u) => {
            deleteOnlyUpdate = u;
        });
        peerDoc.transact(() => {
            const layer = peerDoc.getMap('glyph').get('layers').get('L1');
            layer.get('anchorsById').delete('anc-top');
            const order = layer.get('anchorOrder');
            if (order && order.length > 0) {
                order.delete(0, order.length);
            }
        });
        expect(deleteOnlyUpdate).not.toBeNull();
        // Confirm the delete-only update did NOT advance the peer's state vector.
        expect(Array.from(Y.encodeStateVector(peerDoc))).toEqual(
            Array.from(svBefore)
        );

        const workerReplaces = [];
        const committedPackets = [];
        engine.setWorkerDocumentReplaceCallback((id, bytes) => {
            workerReplaces.push({ id, byteLength: bytes.byteLength });
        });
        engine.onCommittedChange((entries, context) => {
            committedPackets.push({ entries, context });
        });

        engine.applyDocumentCatchUp(docId, deleteOnlyUpdate);

        // State vector is still identical, yet all three catch-up effects must fire.
        expect(Array.from(engine.encodeDocumentStateVector(docId))).toEqual(
            Array.from(svBefore)
        );
        expect(workerReplaces).toHaveLength(1);
        expect(workerReplaces[0].id).toBe(docId);
        expect(committedPackets).toHaveLength(1);
        expect(committedPackets[0].entries.length).toBeGreaterThan(0);
        expect(engine._collaboratorTouches.length).toBeGreaterThan(0);
        expect(engine.getDocView().glyphs[0].layers[0].anchors).toEqual([]);

        // Re-applying the already-merged delete-only update is a true no-op:
        // worker replace and committed-change emission must be skipped.
        workerReplaces.length = 0;
        committedPackets.length = 0;
        engine.applyDocumentCatchUp(docId, deleteOnlyUpdate);
        expect(workerReplaces).toHaveLength(0);
        expect(committedPackets).toHaveLength(0);

        peerDoc.destroy();
    });

    test('#1195.2: symmetric drawing-set undo guard ignores collaborator edits on background drawings', () => {
        const engine = new PatchSyncEngine({ windowId: 'win-author' });
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        const freeDrawing = {
            id: 'free-1',
            master: { type: 'FreeFloating' },
            location: { wght: 450 },
            width: 500,
            shapes: [],
            anchors: [],
            guides: []
        };
        engine.beginTransaction('Add free drawing', null, {
            compileChangeSource: 'test-add-free-drawing',
            compileEditType: null
        });
        engine.recordAdd(['glyphs', 'a', 'layers', 'free-1'], freeDrawing);
        engine.endTransaction();
        const item = engine._resolveUndoHistoryItem('a', 'free-1', 'undo');
        expect(item).not.toBeNull();
        expect(engine._getReplayEligibility(item, 'undo')).toBe('ok');

        // Collaborator edits glyph `a`'s background drawing: must NOT block
        // undoing the author's interpolating free drawing.
        engine._noteCollaboratorTouches(['glyphs.a:layers.bg-L1.shapes.0']);
        expect(engine._getReplayEligibility(item, 'undo')).toBe('ok');

        // Collaborator edits glyph `a`'s interpolating station drawing `L1`:
        // MUST block undoing the free drawing.
        engine._noteCollaboratorTouches(['glyphs.a:layers.L1.shapes.0']);
        expect(engine._getReplayEligibility(item, 'undo')).toBe(
            'collaborator-edit'
        );
        expect(engine.undo('a', 'free-1')).toBeNull();
    });

    test('#1195.3: _collectRemoteFingerprintTargets deduplicates without repeated Set rebuilds', () => {
        const engine = new PatchSyncEngine({ windowId: 'win-fp' });
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        const targets = engine._collectRemoteFingerprintTargets(
            new Set(['a', 'adieresis']),
            [{ glyphName: 'a', layerId: 'L1' }]
        );
        const keys = targets.map((t) => `${t.glyphName}/${t.layerId}`);
        expect(new Set(keys).size).toBe(keys.length);
        expect(keys).toEqual(
            expect.arrayContaining(['a/L1', 'a/bg-L1', 'adieresis/L1'])
        );
    });

    test('#1195.4: listSparseWriteBlockers caches font-deps edges & closures per _depsVersion', () => {
        const engine = new PatchSyncEngine({ windowId: 'win-sparse' });
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);
        engine.syncFontDepsFromFontJson(fontJson);
        engine.beginSparseWorkingSet(['g-a', 'g-adieresis']);

        // Query alternating glyphs under the same `_depsVersion`.
        expect(engine.listSparseWriteBlockers(['a'])).toEqual([]);
        const cacheAfterFirst = engine._sparseWriteDepsCache;
        expect(cacheAfterFirst).not.toBeNull();
        expect(cacheAfterFirst.closures.size).toBe(1);

        expect(engine.listSparseWriteBlockers(['adieresis'])).toEqual([]);
        // Same cache object reused (no thrashing / no full depsDoc re-read).
        expect(engine._sparseWriteDepsCache).toBe(cacheAfterFirst);
        expect(cacheAfterFirst.closures.size).toBe(2);

        // Advancing `_depsVersion` refreshes the cache.
        engine._depsVersion += 1;
        expect(engine.listSparseWriteBlockers(['a'])).toEqual([]);
        expect(engine._sparseWriteDepsCache).not.toBe(cacheAfterFirst);
        expect(engine._sparseWriteDepsCache.version).toBe(engine._depsVersion);
    });

    test('#1195.5: _collapseTransactionOperations collapses repeated sets and separates numeric vs string segments', () => {
        const engine = new PatchSyncEngine({ windowId: 'win-collapse' });
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        const collapsed = engine._reduceToNetChangingOperations([
            {
                op: 'set',
                path: ['masters', 0, 'kerning', 'a/a'],
                oldValue: 0,
                newValue: 10
            },
            {
                op: 'set',
                path: ['masters', 0, 'kerning', 'a/b'],
                oldValue: 0,
                newValue: 20
            },
            {
                op: 'set',
                path: ['masters', 0, 'kerning', 'a/a'],
                oldValue: 10,
                newValue: 30
            },
            {
                op: 'set',
                path: ['masters', '0', 'kerning', 'a/a'],
                oldValue: 0,
                newValue: 40
            }
        ]);

        // Disjoint `a/a` sets collapse (`0 -> 30`), `a/b` stays (`20`), and
        // string `'0'` stays distinct from numeric `0`.
        expect(collapsed).toHaveLength(3);
        expect(collapsed[0].oldValue).toBe(0);
        expect(collapsed[0].newValue).toBe(30);
        expect(collapsed[0].applyOldValue).toBe(0);
        expect(collapsed[0].applyNewValue).toBe(30);
        expect(collapsed[1].newValue).toBe(20);
        expect(collapsed[2].newValue).toBe(40);
    });
});
