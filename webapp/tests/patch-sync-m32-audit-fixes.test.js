/**
 * Mega-Round 32 audit regression tests for PatchSyncEngine:
 * - .1: Roll back freshly created layout Y.Doc on failed checkpoint / failed or
 *       no-op remote update.
 * - .2: Roll back freshly created glyph Y.Doc when `_applyGlyphSnapshot` throws
 *       during validation.
 * - .3 / .4: Single-pass glyph/drawing normalization preserves caller
 *       immutability and merges existing Y.Doc drawing state accurately.
 * - .5: Zero-allocation `_transactionDidChange` helper detects map/array edits,
 *       deletions, and clock advances while returning false on no-op transactions.
 */

const Y = require('yjs');
const { PatchSyncEngine } = require('../js/patch-sync-engine');

function drawing(id, extra = {}) {
    return {
        id,
        width: 500,
        master: { type: 'DefaultForMaster', master: 'm1' },
        shapes: [
            {
                id: 'p1',
                closed: true,
                nodes: [
                    { id: 'n1', x: 0, y: 0, nodetype: 'line', smooth: false },
                    { id: 'n2', x: 100, y: 0, nodetype: 'line', smooth: false },
                    {
                        id: 'n3',
                        x: 100,
                        y: 100,
                        nodetype: 'line',
                        smooth: false
                    }
                ]
            }
        ],
        anchors: [{ id: 'a1', name: 'top', x: 50, y: 700 }],
        ...extra
    };
}

function makeFont() {
    return {
        upm: 1000,
        version: [1, 0],
        names: { familyName: 'M32Audit' },
        axes: [],
        masters: [{ id: 'm1', name: { dflt: 'm1' }, location: {} }],
        glyphs: [
            {
                id: 'g-a',
                name: 'A',
                production_name: null,
                category: 'Base',
                codepoints: [65],
                exported: true,
                layers: [drawing('m1')]
            }
        ]
    };
}

function setup(label = 'm32-test') {
    const engine = new PatchSyncEngine(label);
    engine.initFromJson(makeFont());
    window.changeBridge = engine;
    return engine;
}

afterEach(() => {
    delete window.changeBridge;
});

describe('M32 .1: layout Y.Doc rollback on failed checkpoint / failed or no-op remote update', () => {
    test('rolls back newly created layout doc when applyDocumentCheckpoint throws', () => {
        const engine = setup('m32-layout-cp-fail');
        const layoutDocId = 'features';
        expect(engine._layoutDocs.has(layoutDocId)).toBe(false);

        // Truncated/corrupt bytes fail inside applyUpdateWithIntegrity.
        const corruptBytes = new Uint8Array([255, 255, 255, 255]);
        expect(() =>
            engine.applyDocumentCheckpoint(layoutDocId, corruptBytes)
        ).toThrow();

        expect(engine._layoutDocs.has(layoutDocId)).toBe(false);
        expect(engine._docUpdateUnsubById.has(layoutDocId)).toBe(false);
        expect(engine._stateLoadedDocumentIds.has(layoutDocId)).toBe(false);
        expect(engine._documentsLoadedPendingNotice.has(layoutDocId)).toBe(
            false
        );
    });

    test('rolls back newly created layout doc when applyRemoteUpdate throws or is a no-op', () => {
        const engine = setup('m32-layout-remote-fail');
        const layoutDocId = 'features';
        expect(engine._layoutDocs.has(layoutDocId)).toBe(false);

        const remoteEntry = {
            id: 'e1',
            timestamp: Date.now(),
            path: 'features',
            op: 'set',
            oldValue: null,
            newValue: {},
            label: 'Remote features',
            windowId: 'other-window',
            windowRoleLabel: 'Peer',
            historyItemId: 'h1',
            historyAction: 'change',
            undoScope: 'font'
        };

        // 1. Corrupt update throws -> rolls back newly created layout doc.
        const corruptBytes = new Uint8Array([255, 255, 255, 255]);
        expect(() =>
            engine.applyRemoteUpdate(
                corruptBytes,
                [remoteEntry],
                undefined,
                layoutDocId
            )
        ).toThrow();
        expect(engine._layoutDocs.has(layoutDocId)).toBe(false);
        expect(engine._docUpdateUnsubById.has(layoutDocId)).toBe(false);

        // 2. Empty Y.Doc update is a no-op (`!didChange`) -> rolls back newly created layout doc.
        const emptyDoc = new Y.Doc({ gc: false });
        const emptyUpdate = Y.encodeStateAsUpdate(emptyDoc);
        emptyDoc.destroy();
        const changed = engine.applyRemoteUpdate(
            emptyUpdate,
            [remoteEntry],
            undefined,
            layoutDocId
        );
        expect(changed).toBe(false);
        expect(engine._layoutDocs.has(layoutDocId)).toBe(false);
        expect(engine._docUpdateUnsubById.has(layoutDocId)).toBe(false);
        expect(engine._stateLoadedDocumentIds.has(layoutDocId)).toBe(false);
    });
});

describe('M32 .2: _applyGlyphSnapshot rolls back ghost glyph doc on validation failure', () => {
    test('rolls back newly created glyph doc when category is missing', () => {
        const engine = setup('m32-glyph-no-cat');
        const invalidGlyph = {
            id: 'g-bad-cat',
            name: 'BadCat',
            codepoints: [],
            exported: true,
            layers: [drawing('m1')]
        };
        expect(() =>
            engine._applyGlyphSnapshot('BadCat', invalidGlyph)
        ).toThrow(/no category/);

        expect(engine.getGlyphShardState('g-bad-cat')?.kind).not.toBe('live');
        expect(engine._glyphIdByName.has('BadCat')).toBe(false);
        expect(engine._glyphNameById.has('g-bad-cat')).toBe(false);
        expect(engine._docUpdateUnsubById.has('glyph:g-bad-cat')).toBe(false);
    });

    test('rolls back newly created glyph doc when a drawing has no id', () => {
        const engine = setup('m32-glyph-no-drawing-id');
        const badDrawing = drawing('m1');
        delete badDrawing.id;
        const invalidGlyph = {
            id: 'g-bad-layer',
            name: 'BadLayer',
            category: 'Base',
            codepoints: [],
            exported: true,
            layers: [badDrawing]
        };
        expect(() =>
            engine._applyGlyphSnapshot('BadLayer', invalidGlyph)
        ).toThrow(/has no id/);

        expect(engine.getGlyphShardState('g-bad-layer')?.kind).not.toBe('live');
        expect(engine._glyphIdByName.has('BadLayer')).toBe(false);
        expect(engine._glyphNameById.has('g-bad-layer')).toBe(false);
        expect(engine._docUpdateUnsubById.has('glyph:g-bad-layer')).toBe(false);
    });
});

describe('M32 .3 & .4: single-pass normalization preserves immutability and Y.Doc fidelity', () => {
    test('_applyGlyphSnapshot merges existing Y.Doc drawing keys without mutating caller snapshot', () => {
        const engine = setup('m32-single-pass');
        const incoming = {
            id: 'g-a',
            name: 'A',
            category: 'Base',
            codepoints: [65],
            exported: true,
            layers: [
                {
                    id: 'm1',
                    width: 620,
                    master: { type: 'DefaultForMaster', master: 'm1' },
                    shapes: [
                        {
                            id: 'p1',
                            closed: true,
                            nodes: [
                                {
                                    id: 'n1',
                                    x: 10,
                                    y: 0,
                                    nodetype: 'line',
                                    smooth: false
                                },
                                {
                                    id: 'n2',
                                    x: 110,
                                    y: 0,
                                    nodetype: 'line',
                                    smooth: false
                                },
                                {
                                    id: 'n3',
                                    x: 110,
                                    y: 100,
                                    nodetype: 'line',
                                    smooth: false
                                }
                            ]
                        }
                    ]
                    // Omit `anchors` intentionally: existing Y.Doc anchors must be preserved.
                }
            ]
        };
        const incomingCopy = JSON.parse(JSON.stringify(incoming));

        engine._applyGlyphSnapshot('A', incoming);
        // Caller input must remain untouched.
        expect(incoming).toEqual(incomingCopy);

        const roundTripped = engine._readNormalizedGlyphSnapshotFromYDoc('A');
        expect(roundTripped.layers).toHaveLength(1);
        expect(roundTripped.layers[0].width).toBe(620);
        expect(roundTripped.layers[0].anchors).toEqual([
            { id: 'a1', name: 'top', x: 50, y: 700 }
        ]);
        expect(roundTripped.layers[0].shapes[0].nodes[0].x).toBe(10);
    });
});

describe('M32 .5: PatchSyncEngine._transactionDidChange', () => {
    test('returns false for empty transactions and true for writes/deletions', () => {
        const doc = new Y.Doc({ gc: false });
        const map = doc.getMap('m');
        const results = [];
        doc.on('afterTransaction', (tx) => {
            results.push(PatchSyncEngine._transactionDidChange(tx));
        });

        // Empty transaction -> false
        doc.transact(() => {});
        // Write -> true
        doc.transact(() => {
            map.set('k', 1);
        });
        // Delete -> true
        doc.transact(() => {
            map.delete('k');
        });
        doc.destroy();

        expect(results).toEqual([false, true, true]);
    });
});
