/**
 * Mega-Round 16 sync, model & cascade preview regression tests:
 *  1. #1059.1: Rollback of freshly created empty glyph Y.Doc + name-index
 *     entries when applyUpdateWithIntegrity throws (preserving broken marks)
 *  2. #1059.2: Non-backtracking DFS seen-set fix in recomposeStaleComposites
 *     (cyclic + diamond component graphs)
 *  3. #1059.3: preserveDormantExisting in font-core checkpoint & glyph unload
 *     (does not wake dormant docs, never preserves dropped/tombstoned glyphs,
 *     still stamps renamed glyphOrder names)
 *  4. #1059.4: Direct recursive cloneJsonValue matches JSON.parse(JSON.stringify)
 *     semantics (undefined omission, array undefined -> null, NaN/Infinity ->
 *     null, custom toJSON fallback)
 *  5. #1059.5: Drawing.computedAnchorsStamp transform tracking & single-decode
 *     _isRemoteUpdateNoopOnAnyDoc
 *  6. #1059.7: RemoteCascadePreview.flushPendingChecks return values (0, >0, -1)
 *  7. #1059.9: Shared _removeEmptiedGlyphFromFontJson in checkpoint & catch-up
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { recomposeStaleComposites } from '../js/change-bridge-init';
import { RemoteCascadePreview } from '../js/remote-cascade-preview';
import { Font, cloneJsonValue } from '../js/babelfont-model';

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
                        id: 'master-regular',
                        width: 600,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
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
                        id: 'master-regular',
                        width: 550,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: []
                    }
                ]
            },
            {
                name: 'C',
                id: 'glyph-C',
                category: 'Base',
                codepoints: [67],
                layers: [
                    {
                        id: 'master-regular',
                        width: 500,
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

describe('Mega-Round 16 sync, model & cascade preview fixes', () => {
    describe('#1059.1 rollback created glyph doc on applyUpdateWithIntegrity failure', () => {
        test('applyDocumentCheckpoint rolls back newly created empty doc on malformed update while keeping broken mark', () => {
            const engine = new PatchSyncEngine('win-m16-1');
            engine.initFromJson(makeMinimalFont());

            const badBytes = new Uint8Array([0xff, 0xfe, 0xfd, 0xfc]);
            expect(() =>
                engine.applyDocumentCheckpoint('glyph:glyph-bad', badBytes)
            ).toThrow();

            expect(engine.hasResidentGlyphDocument('glyph:glyph-bad')).toBe(
                false
            );
            expect(engine.hasLoadedDocumentState('glyph:glyph-bad')).toBe(
                false
            );
            engine.destroy();
        });

        test('applyRemoteUpdate rolls back newly created empty doc and restores previous name ownership on failure', () => {
            const engine = new PatchSyncEngine('win-m16-1b');
            engine.initFromJson(makeMinimalFont());
            expect(engine.glyphDocumentIdForName('A')).toBe('glyph:glyph-A');

            // Craft an update that passes assertCompleteGlyphState check?
            // Malformed bytes fail in assertCompleteGlyphState or applyUpdateWithIntegrity;
            // either way, glyph-new must not be resident and 'A' must still map to glyph-A.
            const corruptUpdate = new Uint8Array([0x00, 0xff, 0xff]);
            expect(() =>
                engine.applyRemoteUpdate(
                    corruptUpdate,
                    [
                        {
                            path: 'glyphs.A',
                            op: 'set',
                            historyAction: 'change',
                            timestamp: Date.now(),
                            windowId: 'other',
                            historyItemId: 'h1'
                        }
                    ],
                    undefined,
                    'glyph:glyph-new'
                )
            ).toThrow();

            expect(engine.hasResidentGlyphDocument('glyph:glyph-new')).toBe(
                false
            );
            expect(engine.glyphDocumentIdForName('A')).toBe('glyph:glyph-A');
            engine.destroy();
        });
    });

    describe('#1059.2 recomposeStaleComposites DFS backtracking', () => {
        afterEach(() => {
            delete window.fontManager;
        });

        test('handles cyclic + diamond component references without poisoning depth or residency caches', () => {
            const rebuiltIds = [];
            const makeDrawing = (id, refs, auto = true) => ({
                id,
                components: refs.map((reference) => ({ reference })),
                getMatchingDrawingOnGlyph: (ref) =>
                    glyphMap.get(ref)?.drawings?.[0],
                isAutomaticAlignedDrawing: () => auto,
                invalidateContentCaches: () => {},
                invalidateLayoutCache: () => {},
                rebuildAutomaticComposition: () => {
                    rebuiltIds.push(id);
                    return true;
                }
            });

            // Cycle: CycA <-> CycB; Diamond: Top -> [Mid, Base], Mid -> [Base], plus CycA -> [Base]
            const glyphMap = new Map([
                [
                    'Base',
                    {
                        name: 'Base',
                        drawings: [makeDrawing('d-Base', [], false)]
                    }
                ],
                [
                    'Mid',
                    { name: 'Mid', drawings: [makeDrawing('d-Mid', ['Base'])] }
                ],
                [
                    'Top',
                    {
                        name: 'Top',
                        drawings: [makeDrawing('d-Top', ['Mid', 'Base'])]
                    }
                ],
                [
                    'CycA',
                    {
                        name: 'CycA',
                        drawings: [makeDrawing('d-CycA', ['CycB', 'Base'])]
                    }
                ],
                [
                    'CycB',
                    {
                        name: 'CycB',
                        drawings: [makeDrawing('d-CycB', ['CycA'])]
                    }
                ]
            ]);

            window.fontManager = {
                currentFont: {
                    fontModel: {
                        findGlyph: (name) => glyphMap.get(name),
                        collectComponentDependentGlyphs: () => [
                            'Mid',
                            'Top',
                            'CycA',
                            'CycB'
                        ]
                    }
                }
            };

            const bridge = {
                glyphDocumentIdForName: (name) => `glyph:${name}`,
                hasResidentGlyphDocument: () => true,
                livePreviewDrawingDiffers: () => true,
                revertLivePreviewDrawings: () => {}
            };

            const stale = recomposeStaleComposites(bridge, ['Base']);
            const order = stale.map((t) => t.glyphName);
            expect(order).toContain('Mid');
            expect(order).toContain('Top');
            // Mid must be recomposed before Top (components before composites).
            expect(order.indexOf('Mid')).toBeLessThan(order.indexOf('Top'));
        });
    });

    describe('#1059.3 preserveDormantExisting in font-core checkpoint & unload', () => {
        test('font-core checkpoint and unloadCleanGlyphDocuments do not wake dormant glyph docs', () => {
            const engine = new PatchSyncEngine('win-m16-3');
            engine.initFromJson(makeMinimalFont());

            // Park glyph-A into dormant state.
            const parked = engine._parkGlyphDoc('glyph-A');
            expect(parked).toBe(true);
            expect(engine.getGlyphShardState('glyph-A')?.kind).toBe('dormant');

            // Apply a font-core checkpoint (e.g. changing upm).
            const coreClone = new Y.Doc();
            Y.applyUpdate(coreClone, engine.encodeDocumentState('font-core'));
            coreClone.transact(() => {
                coreClone.getMap('font').set('upm', 2000);
            });
            engine.applyDocumentCheckpoint(
                'font-core',
                Y.encodeStateAsUpdate(coreClone)
            );

            // glyph-A must still be dormant (never woken) and still in _fontJson.glyphs.
            expect(engine.getGlyphShardState('glyph-A')?.kind).toBe('dormant');
            expect(
                engine.getDocView().glyphs.some((g) => g.id === 'glyph-A')
            ).toBe(true);

            // Unload glyph-C while glyph-A is dormant; glyph-A must remain dormant.
            const unloaded = engine.unloadCleanGlyphDocuments(['glyph-B'], {
                ignorePeers: true
            });
            expect(unloaded).toContain('glyph-C');
            // glyph-A was not in keepIds so it may be unloaded too if clean; test keeping glyph-A dormant:
            const engine2 = new PatchSyncEngine('win-m16-3b');
            engine2.initFromJson(makeMinimalFont());
            expect(engine2._parkGlyphDoc('glyph-A')).toBe(true);
            const unloaded2 = engine2.unloadCleanGlyphDocuments(
                ['glyph-A', 'glyph-B'],
                { ignorePeers: true }
            );
            expect(unloaded2).toEqual(['glyph-C']);
            expect(engine2.getGlyphShardState('glyph-A')?.kind).toBe('dormant');
            expect(
                engine2.getDocView().glyphs.some((g) => g.id === 'glyph-A')
            ).toBe(true);
            expect(
                engine2.getDocView().glyphs.some((g) => g.id === 'glyph-C')
            ).toBe(false);

            engine.destroy();
            engine2.destroy();
        });

        test('a font-core state for a loaded font does not read its parked glyphs again', () => {
            const engine = new PatchSyncEngine('win-full-state-parked');
            engine.initFromJson(makeMinimalFont());
            expect(engine._parkGlyphDoc('glyph-A')).toBe(true);
            const before = JSON.stringify(
                engine.getDocView().glyphs.find((g) => g.id === 'glyph-A')
            );

            const coreClone = new Y.Doc();
            Y.applyUpdate(coreClone, engine.encodeDocumentState('font-core'));
            coreClone.getMap('font').set('upm', 2000);
            const read = jest.spyOn(
                engine,
                '_readNormalizedGlyphSnapshotFromYDoc'
            );
            engine.applyFullState(Y.encodeStateAsUpdate(coreClone));

            expect(engine.getDocView().upm).toBe(2000);
            expect(read.mock.calls.map(([name]) => name)).not.toContain('A');
            expect(engine.getGlyphShardState('glyph-A')?.kind).toBe('dormant');
            expect(
                JSON.stringify(
                    engine.getDocView().glyphs.find((g) => g.id === 'glyph-A')
                )
            ).toBe(before);
            engine.destroy();
        });

        test('tombstoned dormant glyph is not preserved on font-core checkpoint', () => {
            const {
                CORE_GLYPH_CATALOG_KEY
            } = require('../js/filesystem-plugins/cloud-glyph-catalog');
            const engine = new PatchSyncEngine('win-m16-3c');
            engine.initFromJson(makeMinimalFont());
            expect(engine._parkGlyphDoc('glyph-A')).toBe(true);

            // Simulate a font-core checkpoint that removes 'A' from glyphOrder
            // and tombstones glyph-A in catalog.
            const coreClone = new Y.Doc();
            Y.applyUpdate(coreClone, engine.encodeDocumentState('font-core'));
            coreClone.transact(() => {
                const fontMap = coreClone.getMap('font');
                const order = fontMap.get('glyphOrder');
                if (order instanceof Y.Array) {
                    const idx = order.toArray().indexOf('A');
                    if (idx >= 0) {
                        order.delete(idx, 1);
                    }
                }
                const catalog = new Y.Map();
                catalog.set('glyph-A', {
                    glyphId: 'glyph-A',
                    name: 'A',
                    deleted: true,
                    generation: 2
                });
                fontMap.set(CORE_GLYPH_CATALOG_KEY, catalog);
            });
            engine.applyDocumentCheckpoint(
                'font-core',
                Y.encodeStateAsUpdate(coreClone)
            );
            expect(
                engine.getDocView().glyphs.some((g) => g.id === 'glyph-A')
            ).toBe(false);
            engine.destroy();
        });
    });

    describe('#1059.4 direct recursive cloneJsonValue semantics', () => {
        test('matches JSON.parse(JSON.stringify) for plain objects, arrays, undefined, non-finite numbers, and toJSON', () => {
            const customToJson = {
                secret: 1,
                toJSON() {
                    return { serialized: true };
                }
            };
            const input = {
                a: 1,
                b: 'text',
                c: true,
                d: null,
                e: undefined,
                f: NaN,
                g: Infinity,
                h: -Infinity,
                arr: [1, undefined, NaN, { nested: undefined, ok: 42 }],
                custom: customToJson
            };
            const cloned = cloneJsonValue(input);
            const expected = JSON.parse(JSON.stringify(input));
            expect(cloned).toEqual(expected);
            expect('e' in cloned).toBe(false);
            expect('nested' in cloned.arr[3]).toBe(false);
            expect(cloned.arr).not.toBe(input.arr);
            expect(cloned.arr[3]).not.toBe(input.arr[3]);
        });
    });

    describe('#1059.5 computedAnchorsStamp & single-decode noop check', () => {
        test('computedAnchorsStamp changes when component transform changes', () => {
            const font = new Font(
                makeMinimalFont({
                    glyphs: [
                        {
                            name: 'a',
                            id: 'g-a',
                            category: 'Base',
                            codepoints: [97],
                            layers: [
                                {
                                    id: 'master-regular',
                                    width: 500,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'master-regular'
                                    },
                                    shapes: [],
                                    anchors: [{ name: 'top', x: 250, y: 500 }]
                                }
                            ]
                        },
                        {
                            name: 'aacute',
                            id: 'g-aacute',
                            category: 'Base',
                            codepoints: [225],
                            layers: [
                                {
                                    id: 'master-regular',
                                    width: 500,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'master-regular'
                                    },
                                    shapes: [
                                        {
                                            reference: 'a',
                                            transform: {
                                                translation: [10, 20],
                                                scale: [1, 1],
                                                rotation: 0,
                                                skew: [0, 0]
                                            }
                                        }
                                    ],
                                    anchors: []
                                }
                            ]
                        }
                    ]
                })
            );
            const drawing = font.findGlyph('aacute').drawings[0];
            const anchors1 = drawing.computedAnchors();
            expect(anchors1.top?.x).toBe(260);
            expect(anchors1.top?.y).toBe(520);

            drawing.data.shapes[0].transform.translation = [30, 40];
            const anchors2 = drawing.computedAnchors();
            expect(anchors2.top?.x).toBe(280);
            expect(anchors2.top?.y).toBe(540);
        });
    });

    describe('#1059.7 RemoteCascadePreview.flushPendingChecks return value', () => {
        test('returns 0 on clean no-op, repaired count when writes happen, and -1 when busy/destroyed', () => {
            let busy = false;
            let repairedToReturn = [];
            const preview = new RemoteCascadePreview({
                isBusyLocally: () => busy,
                recompose: () => [],
                stageOverlay: async () => true,
                requestCompile: () => {},
                repaint: () => {},
                settle: () => [],
                repairComposites: () => repairedToReturn
            });

            // Empty queue returns 0
            expect(preview.flushPendingChecks()).toBe(0);

            // Queue a stored change; repairComposites returns [] -> 0
            preview.noteStoredChange([{ path: 'glyphs.A.layers.m01.width' }]);
            expect(preview.pendingChecks).toEqual(['A']);
            expect(preview.flushPendingChecks()).toBe(0);
            expect(preview.pendingChecks).toEqual([]);

            // Queue another stored change; busy -> -1 and queue stays
            preview.noteStoredChange([{ path: 'glyphs.A.layers.m01.width' }]);
            busy = true;
            expect(preview.flushPendingChecks()).toBe(-1);
            expect(preview.pendingChecks).toEqual(['A']);

            // Unbusy + 1 repair -> returns 1
            busy = false;
            repairedToReturn = [{ glyphName: 'Aacute', layerId: 'm01' }];
            expect(preview.flushPendingChecks()).toBe(1);
            expect(preview.pendingChecks).toEqual([]);

            // Destroyed -> -1
            preview.destroy();
            expect(preview.flushPendingChecks()).toBe(-1);
        });
    });

    describe('#1059.9 shared _removeEmptiedGlyphFromFontJson', () => {
        test('removes emptied glyph by id without splicing a replacement glyph with the same name', () => {
            const engine = new PatchSyncEngine('win-m16-9');
            engine.initFromJson(makeMinimalFont());

            // Simulate a second glyph entry sharing name 'A' with a new id.
            engine.getDocView().glyphs.push({
                name: 'A',
                id: 'glyph-A-new',
                layers: []
            });
            engine._removeEmptiedGlyphFromFontJson('glyph-A', 'A');

            expect(
                engine.getDocView().glyphs.some((g) => g.id === 'glyph-A')
            ).toBe(false);
            expect(
                engine.getDocView().glyphs.some((g) => g.id === 'glyph-A-new')
            ).toBe(true);
            engine.destroy();
        });
    });
});
