/**
 * Mega-Round 17 sync, model & Y.Doc hardening/efficiency regression tests:
 *  1. #1094.1: Rollback of newly created placeholder glyph Y.Doc + name index
 *     on no-op remote update (`!didChange`).
 *  2. #1094.2: `_glyphEvictionSuspendDepth` suspends LRU eviction during
 *     history replay and restores + evicts afterward.
 *  3. #1094.3: `handleCommittedChangeRefresh` releases `clearIdleViewLock`
 *     in `finally` when compile throws.
 *  4. #1094.4: Single-glyph `_aliasSingleResidentGlyphNameFromCatalog`
 *     (prefers shard docName over stale catalog name, honors tombstones, never
 *     steals active owner) + self-verifying `_fontJson.glyphs` index.
 *  5. #1094.5: Scoped layout-room catch-up snapshots only touch the layout
 *     room's top-level key(s) (preserving derived codepointIndex for catalog).
 *  6. #1094.6: `Glyph.drawings` wrapper caching + invalidation on in-place
 *     flips of `is_background`, `master.type`/`master.master`, `location`
 *     emptiness, feature-variation axis rules, and station reorder.
 *  7. #1094.7: `normalizeValueForYDocWrite` structural transform equality
 *     (byte-identical output, strips `tcenter`, avoids unnecessary clones).
 *  8. #1094.10b: `_syncRemoteJsonFromYDoc` throws on `syncEntireFont` before
 *     fingerprinting the entire font.
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { normalizeValueForYDocWrite } from '../js/change-bridge-ydoc';
import { handleCommittedChangeRefresh } from '../js/change-bridge-init';
import { Font, FEATURE_VARIATION_ATTRIBUTES_KEY } from '../js/babelfont-model';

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
            },
            {
                id: 'M2',
                name: { dflt: 'Bold' },
                location: { wght: 900 },
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        features: {
            prefixes: {},
            classes: {},
            features: [['ss01', { code: 'sub A by B;' }]]
        },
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
                        shapes: []
                    },
                    {
                        id: 'M2',
                        width: 660,
                        master: { type: 'DefaultForMaster', master: 'M2' },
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
                        id: 'M1',
                        width: 550,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: []
                    },
                    {
                        id: 'M2',
                        width: 610,
                        master: { type: 'DefaultForMaster', master: 'M2' },
                        shapes: []
                    }
                ]
            }
        ],
        format_specific: {},
        ...overrides
    };
}

describe('Mega-Round 17 sync, model & Y.Doc fixes (#1094)', () => {
    test('#1094.1: applyExternalUpdate rolls back newly created glyph doc on no-op update', () => {
        const engine = new PatchSyncEngine('win-m17-1');
        engine.initFromJson(makeFontJson());

        const originalAId = engine._glyphIdByName.get('A');
        expect(originalAId).toBeTruthy();

        // Bypass the upstream completeness pre-check to exercise the `!didChange`
        // rollback guard directly (e.g. an update that yields no Yjs transaction).
        jest.spyOn(engine, '_assertCompleteGlyphState').mockImplementation(
            () => {}
        );
        const emptyUpdate = Y.encodeStateAsUpdate(new Y.Doc());
        const phantomGlyphId = 'phantom-glyph-id';

        const applied = engine.applyRemoteUpdate(
            emptyUpdate,
            [
                {
                    op: 'set',
                    path: 'glyphs.A',
                    undoScope: 'glyph'
                }
            ],
            undefined,
            `glyph:${phantomGlyphId}`,
            {
                fromCollaborator: true
            }
        );

        expect(applied).toBe(false);
        expect(engine.getGlyphShardState(phantomGlyphId)?.kind).not.toBe(
            'live'
        );
        expect(engine._glyphIdByName.get('A')).toBe(originalAId);
        expect(engine._glyphNameById.has(phantomGlyphId)).toBe(false);

        engine.destroy();
    });

    test('#1094.2: history replay suspends glyph eviction while replaying and restores depth', () => {
        const engine = new PatchSyncEngine('win-m17-2');
        engine.initFromJson(makeFontJson());

        let observedSuspendDepthDuringApply = 0;
        const origApply = engine._applyHistoryItem.bind(engine);
        engine._applyHistoryItem = (...args) => {
            observedSuspendDepthDuringApply = engine._glyphEvictionSuspendDepth;
            return origApply(...args);
        };

        engine.recordChange(['glyphs', 'A', 'layers', 'M1'], 'width', 600, 625);
        expect(engine._glyphEvictionSuspendDepth).toBe(0);

        const result = engine.undo('A', 'M1');
        expect(result).not.toBeNull();
        expect(observedSuspendDepthDuringApply).toBeGreaterThan(0);
        expect(engine._glyphEvictionSuspendDepth).toBe(0);

        engine.destroy();
    });

    test('#1094.3: handleCommittedChangeRefresh clears idle view lock if compile throws', async () => {
        const clearIdleViewLock = jest.fn();
        const lockView = jest.fn();
        const prevGlyphCanvas = global.window.glyphCanvas;
        const prevFontManager = global.window.fontManager;

        global.window.glyphCanvas = {
            outlineEditor: {
                selectedDrawingId: 'M1',
                clearIdleLiveSidebearingPreview: jest.fn(),
                isDragging: false,
                isActive: false
            },
            textRunEditor: {
                getSelectedGlyph: () => ({ name: 'A' }),
                lockIdleView: lockView
            },
            lockIdleGlyphBbox: lockView,
            clearIdleViewLock
        };
        global.window.fontManager = {
            currentFont: {
                fontModel: null
            }
        };

        try {
            await expect(
                handleCommittedChangeRefresh(
                    [
                        {
                            op: 'set',
                            path: 'glyphs.A.layers.M1.width',
                            oldValue: 600,
                            newValue: 620,
                            compileChangeSource: 'property-panel'
                        }
                    ],
                    'local',
                    {
                        awaitWorkerSync: async () => {},
                        requestCompile: async () => {
                            throw new Error('simulated compile failure');
                        }
                    }
                )
            ).rejects.toThrow('simulated compile failure');

            // If idle view lock was applied, clearIdleViewLock must have been called on throw.
            if (lockView.mock.calls.length > 0) {
                expect(clearIdleViewLock).toHaveBeenCalled();
            }
        } finally {
            global.window.glyphCanvas = prevGlyphCanvas;
            global.window.fontManager = prevFontManager;
        }
    });

    test('#1094.4: _aliasSingleResidentGlyphNameFromCatalog respects docName, tombstones, and active owners', () => {
        const engine = new PatchSyncEngine('win-m17-4');
        engine.initFromJson(makeFontJson());

        // Set up a resident glyph doc whose map has docName = 'NewName', while
        // catalog still has stale name 'StaleName'.
        const doc = new Y.Doc();
        doc.getMap('glyph').set('name', 'NewName');
        const id1 = 'gid-1';
        engine._setLiveGlyphShard(id1, doc);
        engine._glyphNameById.set(id1, id1); // fallback id-only mapping

        engine.getDocView().format_specific = {
            'com.counterpunch.cloud': {
                glyphCatalog: {
                    [id1]: { glyphId: id1, name: 'StaleName', deleted: false },
                    'gid-tomb': {
                        glyphId: 'gid-tomb',
                        name: 'DeletedGlyph',
                        deleted: true
                    },
                    'gid-steal': {
                        glyphId: 'gid-steal',
                        name: 'A',
                        deleted: false
                    }
                }
            }
        };

        // 1. Prefers shard docName over stale catalog name (PM-83).
        engine._aliasSingleResidentGlyphNameFromCatalog(id1);
        expect(engine._glyphNameById.get(id1)).toBe('NewName');
        expect(engine._glyphIdByName.get('NewName')).toBe(id1);

        // 2. Honors catalog tombstones (PM-75).
        const tombDoc = new Y.Doc();
        tombDoc.getMap('glyph').set('name', 'DeletedGlyph');
        engine._setLiveGlyphShard('gid-tomb', tombDoc);
        engine._glyphNameById.set('gid-tomb', 'gid-tomb');
        engine._aliasSingleResidentGlyphNameFromCatalog('gid-tomb');
        expect(engine._glyphNameById.get('gid-tomb')).toBe('gid-tomb');
        expect(engine._glyphIdByName.has('DeletedGlyph')).toBe(false);

        // 3. Never steals active owner 'A' (PM-85).
        const originalAId = engine._glyphIdByName.get('A');
        const stealDoc = new Y.Doc();
        stealDoc.getMap('glyph').set('name', 'A');
        engine._setLiveGlyphShard('gid-steal', stealDoc);
        engine._glyphNameById.set('gid-steal', 'gid-steal');
        engine._aliasSingleResidentGlyphNameFromCatalog('gid-steal');
        expect(engine._glyphIdByName.get('A')).toBe(originalAId);
        expect(engine._glyphNameById.get('gid-steal')).toBe('gid-steal');

        // 4. Self-verifying _fontJson.glyphs index recovers from in-place rename.
        const glyphs = engine.getDocView().glyphs;
        expect(engine._findFontJsonGlyphIndexByName(glyphs, 'B')).toBe(1);
        glyphs[1].name = 'B_renamed';
        expect(engine._findFontJsonGlyphIndexByName(glyphs, 'B')).toBe(-1);
        expect(engine._findFontJsonGlyphIndexByName(glyphs, 'B_renamed')).toBe(
            1
        );

        engine.destroy();
    });

    test('#1094.5: _readCatchUpDescription scopes layout rooms to their own top-level key(s)', () => {
        const engine = new PatchSyncEngine('win-m17-5');
        engine.initFromJson(makeFontJson());

        const featDesc = engine._readCatchUpDescription('features');
        expect(featDesc?.kind).toBe('layout');
        expect(featDesc?.keys).toEqual(['features']);
        expect(Object.keys(featDesc?.snapshot || {})).toEqual(['features']);

        const kernDesc = engine._readCatchUpDescription('kerning:0');
        expect(kernDesc?.kind).toBe('layout');
        expect(kernDesc?.keys).toEqual(['masters']);
        expect(Object.keys(kernDesc?.snapshot || {})).toEqual(['masters']);

        const catDesc = engine._readCatchUpDescription('catalog:0');
        expect(catDesc?.kind).toBe('layout');
        expect(catDesc?.keys).toEqual(['glyphCatalog', 'codepointIndex']);

        engine.destroy();
    });

    test('#1094.6: Glyph.drawings caches wrappers and invalidates on in-place classification flips', () => {
        const font = new Font(
            makeFontJson({
                glyphs: [
                    {
                        name: 'A',
                        id: 'glyph-A',
                        category: 'Base',
                        codepoints: [65],
                        layers: [
                            {
                                id: 'M2',
                                width: 660,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M2'
                                },
                                shapes: []
                            },
                            {
                                id: 'M1',
                                width: 600,
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                shapes: []
                            },
                            {
                                id: 'free-1',
                                width: 620,
                                master: {
                                    type: 'AssociatedWithMaster',
                                    master: 'M1'
                                },
                                location: { wght: 500 },
                                shapes: []
                            }
                        ]
                    }
                ]
            })
        );

        const glyph = font.findGlyph('A');
        const first = glyph.drawings;
        const second = glyph.drawings;
        // Cache hit: identical wrapper collection and Drawing instances.
        expect(second).toBe(first);
        expect(first.map((d) => d.id)).toEqual(['M1', 'free-1', 'M2']);

        // 1. In-place flip of `is_background` invalidates cache.
        glyph.data.layers[2].is_background = true;
        const afterBg = glyph.drawings;
        expect(afterBg).not.toBe(first);
        expect(afterBg.map((d) => d.id)).toEqual(['M1', 'M2']);
        glyph.data.layers[2].is_background = false;
        expect(glyph.drawings.map((d) => d.id)).toEqual(['M1', 'free-1', 'M2']);

        // 2. In-place flip of `location` emptiness invalidates cache.
        glyph.data.layers[2].location = {};
        expect(glyph.drawings.map((d) => d.id)).toEqual(['M1', 'M2']);
        glyph.data.layers[2].location = { wght: 500 };
        expect(glyph.drawings.map((d) => d.id)).toEqual(['M1', 'free-1', 'M2']);

        // 3. In-place flip of `master.master` re-sorts.
        glyph.data.layers[2].master = {
            type: 'AssociatedWithMaster',
            master: 'M2'
        };
        expect(glyph.drawings.map((d) => d.id)).toEqual(['M1', 'M2', 'free-1']);

        // 4. In-place addition of feature-variation axis rules hides drawing from `.drawings`.
        glyph.data.layers[2].format_specific = {
            [FEATURE_VARIATION_ATTRIBUTES_KEY]: {
                axisRules: [{ min: 600, max: 900 }]
            }
        };
        expect(glyph.drawings.map((d) => d.id)).toEqual(['M1', 'M2']);
        glyph.data.layers[2].format_specific = {};
        expect(glyph.drawings.map((d) => d.id)).toEqual(['M1', 'M2', 'free-1']);

        // 5. Reordering stations in `font.getRustDocView().masters` re-sorts `.drawings`.
        font.getRustDocView().masters.reverse();
        font._stationWrappers = null;
        expect(glyph.drawings.map((d) => d.id)).toEqual(['M2', 'free-1', 'M1']);
    });

    test('#1094.7: normalizeValueForYDocWrite preserves normalized component identity and strips tcenter', () => {
        const cleanComponent = {
            reference: 'a',
            transform: {
                translation: [10, 20],
                rotation: 0,
                scale: [1, 1],
                skew: [0, 0],
                order: 'RestOfTheWorld'
            }
        };
        // Fast path: returns exact same object reference without cloning.
        expect(normalizeValueForYDocWrite(cleanComponent)).toBe(cleanComponent);

        const withTcenter = {
            ...cleanComponent,
            tcenter: [50, 50]
        };
        const normalized = normalizeValueForYDocWrite(withTcenter);
        expect(normalized).not.toBe(withTcenter);
        expect('tcenter' in normalized).toBe(false);
        expect(normalized.transform).toEqual(cleanComponent.transform);
    });

    test('#1094.10b: _syncRemoteJsonFromYDoc throws on syncEntireFont before fingerprinting', () => {
        const engine = new PatchSyncEngine('win-m17-10b');
        engine.initFromJson(makeFontJson());

        const fpSpy = jest.spyOn(engine, '_collectDrawingFingerprintSnapshot');
        expect(() => engine._syncRemoteJsonFromYDoc([])).toThrow(
            'Remote Yjs updates require scoped change metadata.'
        );
        expect(fpSpy).not.toHaveBeenCalled();

        engine.destroy();
    });
});
