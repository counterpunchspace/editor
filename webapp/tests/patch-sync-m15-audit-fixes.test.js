/**
 * Mega-Round 15 sync, model & Y.Doc hardening/efficiency regression tests:
 *  1. #1030.1: CRDT order dedup in getOrderedMapEntries (layerOrder/glyphOrder)
 *     and _captureYDocFontJson (glyphOrder)
 *  2. #1030.2: _glyphIdByName ownership guard in unloadGlyphDocuments and
 *     _flushDestroyedGlyphDocs
 *  3. #1030.3: single-pass stableCloudOwnedJson in syncCloudOwnedProjection
 *  4. #1030.5: recomposeStaleComposites skips untouched drawings;
 *     _syncPatchedDrawingsIntoObjectModel patches multiple drawings accurately
 *  5. #1030.6: RemoteCascadePreview.noteStoredChange O(1) drawing-level lookup
 *     vs glyph-root clearing
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { fromYType, jsonToYDoc, yDocToJson } from '../js/change-bridge-ydoc';
import { recomposeStaleComposites } from '../js/change-bridge-init';
import { RemoteCascadePreview } from '../js/remote-cascade-preview';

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
        features: {
            prefixes: {},
            classes: {},
            features: []
        },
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
                        shapes: []
                    },
                    {
                        id: 'layer-2',
                        width: 650,
                        master: {
                            type: 'FreeFloating'
                        },
                        shapes: []
                    }
                ]
            },
            {
                name: 'B',
                id: 'glyph-B',
                category: 'Base',
                codepoints: [66],
                layers: [
                    {
                        id: 'layer-1',
                        width: 550,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: []
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 15 sync & model audit fixes', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.changeBridge;
        delete window.fontManager;
    });

    describe('#1030.1 CRDT order deduplication', () => {
        test('fromYType and yDocToJson deduplicate repeated IDs in layerOrder and glyphOrder', () => {
            const doc = new Y.Doc();
            const fontMap = doc.getMap('font');
            jsonToYDoc(makeMinimalFont(), fontMap);

            // Simulate concurrent CRDT inserts duplicating layer-1 and glyph A
            const glyphMap = fontMap.get('glyphs').get('A');
            const layerOrder = glyphMap.get('layerOrder');
            layerOrder.push(['layer-1']);

            const glyphOrder = fontMap.get('glyphOrder');
            glyphOrder.push(['A']);

            const readGlyph = fromYType(glyphMap);
            expect(readGlyph.layers.map((l) => l.id)).toEqual([
                'layer-1',
                'layer-2'
            ]);

            const readFont = yDocToJson(fontMap);
            expect(readFont.glyphs.map((g) => g.name)).toEqual(['A', 'B']);
        });

        test('_captureYDocFontJson deduplicates repeated glyph names in glyphOrder', () => {
            const engine = new PatchSyncEngine('win-m15-dedup');
            engine.initFromJson(makeMinimalFont());

            const glyphOrder = engine.fontMap.get('glyphOrder');
            glyphOrder.push(['A']);

            const captured = engine._captureYDocFontJson();
            expect(captured.glyphs.map((g) => g.name)).toEqual(['A', 'B']);
            engine.destroy();
        });
    });

    describe('#1030.2 _glyphIdByName ownership guard', () => {
        test('unloadCleanGlyphDocuments does not delete _glyphIdByName entry owned by another glyphId', () => {
            const engine = new PatchSyncEngine('win-m15-unload');
            engine.initFromJson(makeMinimalFont());

            // Simulate a retired/stale shard that still has _glyphNameById -> 'A'
            // while live _glyphIdByName maps 'A' -> 'glyph-A-new'
            const oldGlyphId = engine._glyphIdByName.get('A');
            expect(oldGlyphId).toBeTruthy();
            engine._glyphIdByName.set('A', 'glyph-A-new');

            const unloaded = engine.unloadCleanGlyphDocuments(new Set());
            expect(unloaded).toContain(oldGlyphId);
            expect(engine._glyphIdByName.get('A')).toBe('glyph-A-new');
            engine.destroy();
        });

        test('_flushDestroyedGlyphDocs does not delete _glyphIdByName entry owned by another glyphId', () => {
            const engine = new PatchSyncEngine('win-m15-flush');
            engine.initFromJson(makeMinimalFont());

            const oldGlyphId = engine._glyphIdByName.get('A');
            expect(oldGlyphId).toBeTruthy();
            engine._pendingDestroyedGlyphIds.add(oldGlyphId);
            engine._glyphIdByName.set('A', 'glyph-A-replacement');

            engine._flushDestroyedGlyphDocs();
            expect(engine._glyphIdByName.get('A')).toBe('glyph-A-replacement');
            engine.destroy();
        });
    });

    describe('#1030.3 stableCloudOwnedJson single-pass projection compare', () => {
        test('syncCloudOwnedProjection ignores key-order and undefined differences, detects real changes', () => {
            const engine = new PatchSyncEngine('win-m15-catalog');
            engine.initFromJson(makeMinimalFont());

            const glyphId = engine._glyphIdByName.get('A');
            engine.syncCloudOwnedProjection({
                glyphCatalog: {
                    [glyphId]: {
                        glyphId,
                        name: 'A',
                        codepoints: [65],
                        deleted: undefined
                    }
                },
                codepointIndex: { 65: [glyphId] }
            });

            const emittedUpdates = [];
            engine.onLocalUpdate((u) => emittedUpdates.push(u));

            // Re-sync with reordered keys and omitted undefined: must be a no-op
            engine.syncCloudOwnedProjection({
                glyphCatalog: {
                    [glyphId]: {
                        codepoints: [65],
                        name: 'A',
                        glyphId
                    }
                },
                codepointIndex: { 65: [glyphId] }
            });
            expect(emittedUpdates.length).toBe(0);

            // Real change: new codepoint triggers an update
            engine.syncCloudOwnedProjection({
                glyphCatalog: {
                    [glyphId]: {
                        glyphId,
                        name: 'A',
                        codepoints: [65, 97]
                    }
                },
                codepointIndex: { 65: [glyphId], 97: [glyphId] }
            });
            expect(emittedUpdates.length).toBeGreaterThan(0);
            engine.destroy();
        });
    });

    describe('#1030.5 recomposeStaleComposites skips untouched drawings', () => {
        test('does not call livePreviewDrawingDiffers or revertLivePreviewDrawings when rebuildAutomaticComposition returns false', () => {
            const baseDrawing = { id: 'M1', components: [] };
            const compositeDrawing = {
                id: 'M1',
                components: [{ reference: 'a' }],
                isAutomaticAlignedDrawing: () => true,
                getMatchingDrawingOnGlyph: () => baseDrawing,
                invalidateContentCaches: jest.fn(),
                invalidateLayoutCache: jest.fn(),
                rebuildAutomaticComposition: jest.fn(() => false)
            };
            window.fontManager = {
                currentFont: {
                    fontModel: {
                        collectComponentDependentGlyphs: () =>
                            new Set(['aacute']),
                        findGlyph: (name) =>
                            name === 'aacute'
                                ? { drawings: [compositeDrawing] }
                                : name === 'a'
                                  ? { drawings: [baseDrawing] }
                                  : null
                    }
                }
            };

            const bridge = {
                glyphDocumentIdForName: (name) => `glyph:${name}`,
                hasResidentGlyphDocument: () => true,
                livePreviewDrawingDiffers: jest.fn(() => false),
                revertLivePreviewDrawings: jest.fn()
            };

            const stale = recomposeStaleComposites(bridge, ['a']);
            expect(stale).toEqual([]);
            expect(
                compositeDrawing.rebuildAutomaticComposition
            ).toHaveBeenCalledTimes(1);
            expect(bridge.livePreviewDrawingDiffers).not.toHaveBeenCalled();
            expect(bridge.revertLivePreviewDrawings).not.toHaveBeenCalled();
        });
    });

    describe('#1030.6 RemoteCascadePreview.noteStoredChange O(1) drawing lookup', () => {
        test('clears only the matching drawing on drawing-level paths and all drawings on glyph-root paths', () => {
            const queued = [];
            let now = 0;
            const clock = {
                now: () => now,
                setTimer: () => 1,
                clearTimer: () => {},
                queue: (fn) => queued.push(fn)
            };
            const host = {
                isBusyLocally: () => false,
                recompose: () => [
                    { glyphName: 'aacute', layerId: 'M1' },
                    { glyphName: 'aacute', layerId: 'M2' }
                ],
                stageOverlay: () => Promise.resolve(true),
                requestCompile: () => {},
                repaint: () => {},
                settle: () => [],
                repairComposites: () => []
            };
            const preview = new RemoteCascadePreview(host, clock);

            preview.noteCollaboratorEdit([
                {
                    path: 'glyphs.a:layers.M1:width',
                    oldValue: 500,
                    newValue: 550
                }
            ]);
            while (queued.length) queued.shift()();
            expect(preview.pendingTargets).toEqual([
                { glyphName: 'aacute', layerId: 'M1' },
                { glyphName: 'aacute', layerId: 'M2' }
            ]);

            // Drawing-level path clears only M1 via direct key lookup
            preview.noteStoredChange([
                { path: 'glyphs.aacute:layers.M1:width' }
            ]);
            expect(preview.pendingTargets).toEqual([
                { glyphName: 'aacute', layerId: 'M2' }
            ]);

            // Glyph-root path clears remaining drawings of aacute
            preview.noteStoredChange([{ path: 'glyphs.aacute' }]);
            expect(preview.pendingTargets).toEqual([]);

            preview.destroy();
        });
    });

    describe('#1067 _renewGlyphOrderEntry emits scoped glyphOrder packet without stranding font-core', () => {
        test('re-adding a glyph whose name is still in font-core glyphOrder drains font-core with path glyphOrder and applies cleanly on peers', () => {
            const o2 = new PatchSyncEngine('win-m15-o2');
            const peer = new PatchSyncEngine('win-m15-peer');

            const baseFont = makeMinimalFont({
                glyphs: [
                    ...makeMinimalFont().glyphs,
                    {
                        name: 'fuzz.renamed',
                        id: 'glyph-old-renamed',
                        category: 'Base',
                        codepoints: [],
                        layers: [
                            {
                                id: 'layer-1',
                                width: 500,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'master-regular'
                                },
                                shapes: []
                            }
                        ]
                    }
                ]
            });

            o2.initFromJson(JSON.parse(JSON.stringify(baseFont)));
            // Sync peer from o2's exact Yjs state so both share the same CRDT history
            peer.initFromJson(JSON.parse(JSON.stringify(baseFont)));
            peer.yDoc = new Y.Doc({ gc: true });
            peer.fontMap = peer.yDoc.getMap('font');
            Y.applyUpdate(peer.yDoc, Y.encodeStateAsUpdate(o2.yDoc));

            // Simulate remote delete on peer removing fuzz.renamed from glyphOrder
            // BEFORE o2 receives that font-core update.
            let remoteDeleteCoreUpdate = null;
            peer.yDoc.on('update', (update) => {
                remoteDeleteCoreUpdate = update;
            });
            peer.yDoc.transact(() => {
                const order = peer.fontMap.get('glyphOrder');
                const idx = order.toArray().indexOf('fuzz.renamed');
                if (idx >= 0) {
                    order.delete(idx, 1);
                }
            }, 'peer-delete');
            expect(remoteDeleteCoreUpdate).toBeTruthy();

            // On O2, glyph:glyph-old-renamed was already removed from _fontJson
            // (e.g. via catch-up), while font-core glyphOrder still lists fuzz.renamed.
            const o2Font = o2.getDocView();
            o2Font.glyphs = o2Font.glyphs.filter(
                (g) => g.name !== 'fuzz.renamed'
            );

            const emitted = [];
            o2.onLocalUpdate((update, _msg, entries, documentId) => {
                emitted.push({ update, entries, documentId });
            });

            // O2 adds fuzz.renamed again via glyph-snapshot op='add'
            const newGlyph = {
                name: 'fuzz.renamed',
                id: 'glyph-new-renamed',
                category: 'Base',
                codepoints: [],
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: []
                    }
                ]
            };
            o2Font.glyphs.push(newGlyph);

            o2.beginTransaction('Add glyph fuzz.renamed', null, {
                compileChangeSource: 'font-overview',
                compileEditType: null
            });
            o2.recordAdd(['glyphs', 'fuzz.renamed'], newGlyph);
            o2.endTransaction();

            // 1. font-core must NOT be left stranded in O2's outbox
            expect(o2.hasUnsentLocalUpdates('font-core')).toBe(false);

            // 2. O2 must have emitted a font-core packet with scoped path 'glyphOrder' (never 'font')
            const corePackets = emitted.filter(
                (p) => p.documentId === 'font-core'
            );
            expect(corePackets.length).toBe(1);
            expect(corePackets[0].entries.map((e) => e.path)).toEqual([
                'glyphOrder'
            ]);

            // 3. Peer applies O2's font-core packet cleanly (no "scoped change metadata" rejection)
            //    and retains fuzz.renamed in glyphOrder despite the concurrent older delete!
            expect(() =>
                peer.applyRemoteUpdate(
                    corePackets[0].update,
                    corePackets[0].entries,
                    undefined,
                    'font-core'
                )
            ).not.toThrow();
            expect(peer.fontMap.get('glyphOrder').toArray()).toContain(
                'fuzz.renamed'
            );

            // 4. O2 applies peer's older delete cleanly without emitting any poison 'font' packet
            emitted.length = 0;
            expect(() =>
                o2.applyRemoteUpdate(
                    remoteDeleteCoreUpdate,
                    [
                        {
                            op: 'set',
                            path: 'glyphOrder',
                            timestamp: Date.now(),
                            windowId: 'win-m15-peer'
                        }
                    ],
                    undefined,
                    'font-core'
                )
            ).not.toThrow();
            expect(emitted).toEqual([]);
            expect(o2.fontMap.get('glyphOrder').toArray()).toContain(
                'fuzz.renamed'
            );

            o2.destroy();
            peer.destroy();
        });
    });
});
