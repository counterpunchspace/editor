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

            const logBefore = engine.getChangeLog().length;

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
            expect(engine.getChangeLog().length).toBe(logBefore);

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
            expect(engine.getChangeLog().length).toBeGreaterThan(logBefore);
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
});
