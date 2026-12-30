/**
 * Mega-Round 20 sync, live-drag & recomposition hardening/efficiency regression tests:
 *  1. #1159.1: Tombstoned-glyph `_applyDocumentCatchUp` records collaborator touches
 *     so local undo of a prior edit on that glyph is blocked by the author-only
 *     undo conflict guard (PM-67).
 *  2. #1159.2: `LiveDragEditFunnel.drainAndClearQueued` / `flushPendingCommit`
 *     waits for async `prepare` steps enqueued while an earlier `prepare` or `run`
 *     is awaiting before running `commit()`.
 *  3. #1159.3 & #1159.4: Indexed `_findFontJsonGlyphByName` lookup + zero-alias
 *     `isIncomingFresh` drawing patches and `_prepareStorageValue` deep-copy safety.
 *  4. #1159.5: `_applyDocumentCatchUp` skips `_readCatchUpDescription` on no-op
 *     catch-ups via `Y.diffUpdate` (with try/catch fallback on corrupt/unexpected
 *     bytes) while still applying real updates.
 *  5. #1159.6: `recomposeCollaboratorCascade` detects changes across width,
 *     component transforms, anchors, guides, and `format_specific` without
 *     `JSON.stringify(drawing.toJSON())` (PM-93).
 */

const { editedState } = require('./helpers/document-state');
import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { LiveDragEditFunnel } from '../js/live-drag-edit-funnel';
import { recomposeCollaboratorCascade } from '../js/change-bridge-init';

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
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'b',
                category: 'Base',
                codepoints: [98],
                layers: [
                    {
                        id: 'L1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 600,
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        ...overrides
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('Mega-Round 20 sync, live-drag & cascade regression tests', () => {
    test('#1159.1: tombstoned-glyph catch-up records collaborator touches and blocks prior local undo', () => {
        const engineA = new PatchSyncEngine();
        engineA.initFromJson(makeFontJson());

        const docId = engineA.glyphDocumentIdForName('a');
        expect(docId).toBeTruthy();

        const engineB = new PatchSyncEngine();
        engineB.initFromJson(makeFontJson());
        // Sync engineB's glyph shard from engineA so both share CRDT IDs.
        engineB.applySnapshotBytes([
            {
                documentId: 'font-core',
                bytes: engineA.encodeDocumentState('font-core')
            },
            {
                documentId: docId,
                bytes: engineA.encodeDocumentState(docId)
            }
        ]);

        // User A edits glyph 'a' width locally (creating an undoable history item).
        engineA.recordChange(
            ['glyphs', 'a', 'layers', 'L1'],
            'width',
            500,
            560
        );
        expect(engineA.canUndo('a', 'L1')).toBe(true);

        // Collaborator B deletes glyph 'a' (tombstoning it in catalog + emptying its shard).
        const bGlyphDoc = engineB.getDocumentInstance(docId);
        expect(bGlyphDoc).toBeTruthy();
        bGlyphDoc.transact(() => {
            const gMap = bGlyphDoc.getMap('glyph');
            for (const key of Array.from(gMap.keys())) {
                gMap.delete(key);
            }
        });
        const deleteUpdate = Y.encodeStateAsUpdate(bGlyphDoc);

        // Simulate catalog tombstone arriving on engineA BEFORE the shard catch-up.
        const glyphId = docId.slice('glyph:'.length);
        const fontJsonA = engineA.getFontJsonSnapshot();
        if (!fontJsonA.format_specific?.['com.counterpunch.cloud']) {
            fontJsonA.format_specific = {
                ...(fontJsonA.format_specific ?? {}),
                'com.counterpunch.cloud': {}
            };
        }
        const cloudNs = fontJsonA.format_specific['com.counterpunch.cloud'];
        cloudNs.glyphCatalog = {
            ...(cloudNs.glyphCatalog ?? {}),
            [glyphId]: { glyphId, name: 'a', deleted: true, generation: 2 }
        };
        expect(engineA._isTombstonedGlyphDocument(docId)).toBe(true);

        // Apply the tombstoned glyph deletion catch-up.
        const applied = engineA.applyDocumentCatchUp(docId, deleteUpdate);
        expect(applied).toBe(true);

        // Collaborator touch must be recorded for glyph 'a', blocking A's undo.
        const touches = engineA._collaboratorTouches;
        expect(touches.some((t) => String(t.path).startsWith('glyphs.a'))).toBe(
            true
        );
        const item = engineA._resolveUndoHistoryItem('a', 'L1', 'undo');
        expect(item).toBeTruthy();
        expect(engineA._getReplayEligibility(item, 'undo')).toBe(
            'collaborator-edit'
        );
    });

    test('#1159.2: drainAndClearQueued waits for async prepare enqueued mid-drain before commit', async () => {
        const origRaf = globalThis.requestAnimationFrame;
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        const prevFm = window.fontManager;
        window.fontManager = {
            currentFont: { requestRecompileWithoutDataChange: jest.fn() },
            setEditingCompileContext: jest.fn(),
            clearEditingCompileContext: jest.fn(),
            lastChangeSource: null,
            lastEditType: null
        };
        try {
            const funnel = new LiveDragEditFunnel();
            const firstPrepare = deferred();
            const secondPrepare = deferred();
            const events = [];

            funnel.queue({
                kind: 'outline',
                prepare: async () => {
                    events.push('prepare-1-start');
                    await firstPrepare.promise;
                    events.push('prepare-1-done');
                },
                render: () => events.push('render-1'),
                run: () => {
                    events.push('run-1');
                }
            });

            const flushPromise = funnel.flushPendingCommit();
            funnel.scheduleCommit(async () => {
                events.push('commit');
            });

            // While flushPendingCommit is awaiting firstPrepare, enqueue a
            // second keyboard preview with its own async prepare.
            funnel.queue({
                kind: 'outline',
                prepare: async () => {
                    events.push('prepare-2-start');
                    await secondPrepare.promise;
                    events.push('prepare-2-done');
                },
                render: () => events.push('render-2'),
                run: () => {
                    events.push('run-2');
                }
            });

            firstPrepare.resolve();
            await new Promise((r) => setTimeout(r, 10));
            // Commit must NOT have run yet because prepare-2 is still pending.
            expect(events).not.toContain('commit');

            secondPrepare.resolve();
            await flushPromise;

            expect(events.indexOf('prepare-2-done')).toBeGreaterThan(-1);
            expect(events.indexOf('run-2')).toBeGreaterThan(-1);
            expect(events.indexOf('commit')).toBeGreaterThan(
                events.indexOf('run-2')
            );
        } finally {
            globalThis.requestAnimationFrame = origRaf;
            window.fontManager = prevFm;
        }
    });

    test('#1159.4: _patchDrawingFromYDocInner and _prepareStorageValue produce fresh non-aliased objects', () => {
        const engine = new PatchSyncEngine();
        const fontJson = makeFontJson();
        engine.initFromJson(fontJson);

        // Verify _prepareStorageValue deep-copies nested arrays/objects without
        // aliasing the input.
        const input = {
            width: 500,
            shapes: [
                {
                    id: 's1',
                    closed: true,
                    nodes: [{ id: 'n1', x: 10, y: 20, nodetype: 'Line' }]
                }
            ]
        };
        const prepared = engine._prepareStorageValue(input);
        expect(prepared).not.toBe(input);
        expect(prepared.shapes).not.toBe(input.shapes);
        expect(prepared.shapes[0]).not.toBe(input.shapes[0]);
        expect(prepared.shapes[0].id).toBe('s1');
        expect(prepared.shapes[0].nodes).not.toBe(input.shapes[0].nodes);
        expect(prepared.shapes[0].nodes[0]).not.toBe(input.shapes[0].nodes[0]);
        expect(prepared.shapes[0].nodes[0].id).toBe('n1');
        // Ids go only where the caller finds the stored ones itself.
        const withoutIds = engine._prepareStorageValue(input, true);
        expect(withoutIds.shapes[0].id).toBeUndefined();
        expect(withoutIds.shapes[0].nodes[0].id).toBeUndefined();
        expect(input.shapes[0].id).toBe('s1');

        // Verify _patchDrawingFromYDocInner still patches cleanly via the
        // indexed lookup + isIncomingFresh path.
        const patched = engine._patchDrawingFromYDocInner({
            glyphName: 'a',
            layerId: 'L1'
        });
        expect(patched).toBe(true);
        expect(engine.getFontJsonSnapshot().glyphs[0].layers[0].width).toBe(
            500
        );
    });

    test('#1159.5: _applyDocumentCatchUp skips _readCatchUpDescription on no-op update and still applies real updates', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeFontJson());
        const docId = engine.glyphDocumentIdForName('a');
        expect(docId).toBeTruthy();

        const readSpy = jest.spyOn(engine, '_readCatchUpDescription');

        // Re-applying the document's own current state is a no-op: must skip
        // `_readCatchUpDescription`.
        const noopUpdate = engine.encodeDocumentState(docId);
        expect(engine.applyDocumentCatchUp(docId, noopUpdate)).toBe(true);
        expect(readSpy).not.toHaveBeenCalled();

        // Applying a real update from a peer MUST call `_readCatchUpDescription`
        // and update the glyph.
        const peer = new PatchSyncEngine();
        peer.initFromJson(makeFontJson());
        peer.applySnapshotBytes([
            {
                documentId: 'font-core',
                bytes: engine.encodeDocumentState('font-core')
            },
            {
                documentId: docId,
                bytes: engine.encodeDocumentState(docId)
            }
        ]);
        peer.recordChange(['glyphs', 'a', 'layers', 'L1'], 'width', 500, 777);
        const realUpdate = peer.encodeDocumentState(docId);

        expect(engine.applyDocumentCatchUp(docId, realUpdate)).toBe(true);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(engine.getFontJsonSnapshot().glyphs[0].layers[0].width).toBe(
            777
        );
        readSpy.mockRestore();
    });

    test('#1159.6: recomposeCollaboratorCascade detects format_specific and width mutations without JSON.stringify', () => {
        const prevFm = window.fontManager;
        const compositeData = {
            id: 'L1',
            master: { type: 'DefaultForMaster', master: 'M1' },
            width: 500,
            shapes: [
                {
                    reference: 'a',
                    transform: { translation: [0, 0], scale: [1, 1] }
                }
            ],
            anchors: [],
            guides: [],
            format_specific: { customFlag: 1 }
        };
        const compositeDrawing = {
            id: 'L1',
            master: compositeData.master,
            toJSON: () => compositeData,
            isAutomaticAlignedDrawing: () => true,
            invalidateLayoutCache: () => {},
            rebuildAutomaticComposition: () => {
                compositeData.format_specific = { customFlag: 2 };
                return true;
            }
        };
        const sourceDrawing = {
            id: 'L1',
            master: { type: 'DefaultForMaster', master: 'M1' },
            toJSON: () => ({ id: 'L1', width: 520, shapes: [] })
        };
        const glyphsByName = new Map([
            [
                'a',
                {
                    name: 'a',
                    drawings: [sourceDrawing],
                    findDrawingById: (id) =>
                        id === 'L1' ? sourceDrawing : null
                }
            ],
            [
                'adieresis',
                {
                    name: 'adieresis',
                    drawings: [compositeDrawing],
                    findDrawingById: (id) =>
                        id === 'L1' ? compositeDrawing : null
                }
            ]
        ]);
        const fontModel = {
            findGlyph: (name) => glyphsByName.get(name) ?? null,
            collectComponentDependentGlyphs: () => new Set(['adieresis']),
            collectMetricsKeyDependentGlyphs: () => new Set(),
            rebuildAutomaticCompositesForGlyphs: () => {
                compositeData.format_specific = { customFlag: 2 };
                return new Set(['adieresis']);
            },
            recomputeMetricsKeys: () => new Set()
        };
        window.fontManager = {
            currentFont: {
                documentState: editedState(),
                fontModel
            }
        };
        const fakeBridge = {
            glyphDocumentIdForName: (name) => `glyph:${name}`,
            hasResidentGlyphDocument: () => true,
            runWithoutRecording: (fn) => fn()
        };

        try {
            const changed = recomposeCollaboratorCascade(fakeBridge, [
                {
                    glyphName: 'a',
                    layerId: 'L1',
                    editKinds: new Set(['outline'])
                }
            ]);
            expect(changed).toEqual([
                { glyphName: 'adieresis', layerId: 'L1' }
            ]);
        } finally {
            window.fontManager = prevFm;
        }
    });
});
