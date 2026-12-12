/**
 * Mega-Round 14 sync, model & Y.Doc hardening/efficiency regression tests:
 *  1. #996.2: _applyDocumentCheckpoint uses glyphNameBefore on emptied glyph shard
 *  2. #996.3 & #996.10: isDeepEqual & buildDrawingDiffDelta are key-order independent
 *  3. #996.4: live-mutable array Proxy element & length writes record exact old/new values
 *  4. #996.5: transaction op coalescing (O(M) pathKey index) preserves overlap & no-op semantics
 *  5. #996.6: _applyDocumentCatchUp skips worker replace & diff on no-op catch-ups of
 *     already-resident modeled docs, while preserving expectedRevision & unmodeled glyph handling
 */

import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { buildDrawingDiffDelta } from '../js/change-bridge-ydoc';
import { Font, isDeepEqual } from '../js/babelfont-model';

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
            features: [['liga', { code: 'sub f i by fi;' }]]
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
                        shapes: [
                            {
                                id: 'path-1',
                                closed: true,
                                nodes: [
                                    { id: 'n1', x: 0, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n2',
                                        x: 100,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 100,
                                        y: 100,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        ],
        ...overrides
    };
}

describe('Mega-Round 14 sync & model audit fixes', () => {
    afterEach(() => {
        delete window.patchSyncEngine;
        delete window.changeBridge;
    });

    describe('#996.2 _applyDocumentCheckpoint emptied glyph shard uses glyphNameBefore', () => {
        test('notifies glyph model rebuild with glyphNameBefore and drops legacy id-less entry', () => {
            const engine = new PatchSyncEngine('win-m14-checkpoint');
            const fontJson = makeMinimalFont();
            engine.initFromJson(fontJson);

            // Simulate a legacy id-less entry in _fontJson.glyphs
            delete engine.getDocView().glyphs[0].id;

            const docId = engine.glyphDocumentIdForName('A');
            expect(docId).toBe('glyph:glyph-A');

            // Create a remote deletion update that empties the glyph Y.Map.
            const peerDoc = new Y.Doc();
            Y.applyUpdate(peerDoc, engine.encodeDocumentState(docId));
            peerDoc.transact(() => {
                const glyphMap = peerDoc.getMap('glyph');
                for (const key of Array.from(glyphMap.keys())) {
                    glyphMap.delete(key);
                }
            });
            const deleteUpdate = Y.encodeStateAsUpdate(peerDoc);

            const rebuiltGlyphNames = [];
            const origNote = engine._noteGlyphModelRebuilt.bind(engine);
            engine._noteGlyphModelRebuilt = (names) => {
                if (Array.isArray(names)) {
                    rebuiltGlyphNames.push(...names);
                }
                return origNote(names);
            };

            engine.applyDocumentCheckpoint(docId, deleteUpdate);

            expect(engine.getDocView().glyphs).toHaveLength(0);
            expect(rebuiltGlyphNames).toContain('A');
            expect(rebuiltGlyphNames).not.toContain('glyph-A');
        });
    });

    describe('#996.3 & #996.10 isDeepEqual and buildDrawingDiffDelta key-order independence', () => {
        test('isDeepEqual compares objects regardless of key order and handles edge cases', () => {
            expect(
                isDeepEqual(
                    { a: 1, b: { x: 2, y: 3 } },
                    { b: { y: 3, x: 2 }, a: 1 }
                )
            ).toBe(true);
            expect(isDeepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
            expect(isDeepEqual({ a: undefined }, {})).toBe(false);
            expect(isDeepEqual([1, { a: 2, b: 3 }], [1, { b: 3, a: 2 }])).toBe(
                true
            );
            expect(isDeepEqual([1, 2], { 0: 1, 1: 2 })).toBe(false);
            expect(isDeepEqual(null, {})).toBe(false);
            expect(isDeepEqual(NaN, NaN)).toBe(false);
        });

        test('buildDrawingDiffDelta returns null when only object key order differs', () => {
            const drawingJson = {
                id: 'layer-1',
                width: 600,
                master: { type: 'DefaultForMaster', master: 'master-regular' },
                format_specific: { b: 2, a: 1 },
                shapes: [
                    {
                        reference: 'a',
                        transform: {
                            scale: [1, 1],
                            translation: [10, 20],
                            rotation: 0,
                            skew: [0, 0],
                            order: 'RestOfTheWorld'
                        }
                    }
                ]
            };
            const baseDrawingJson = {
                id: 'layer-1',
                width: 600,
                master: { master: 'master-regular', type: 'DefaultForMaster' },
                format_specific: { a: 1, b: 2 },
                shapes: [
                    {
                        reference: 'a',
                        transform: {
                            translation: [10, 20],
                            scale: [1, 1],
                            rotation: 0,
                            skew: [0, 0],
                            order: 'RestOfTheWorld'
                        }
                    }
                ]
            };

            const delta = buildDrawingDiffDelta(
                drawingJson,
                baseDrawingJson,
                'layer-1',
                (v) => JSON.parse(JSON.stringify(v))
            );
            expect(delta).toBeNull();
        });
    });

    describe('#996.4 live-mutable array Proxy element and length writes', () => {
        test('setting a single array element records only that index with exact old/new values', () => {
            const engine = new PatchSyncEngine('win-m14-proxy');
            const fontJson = makeMinimalFont({
                format_specific: { arr: [10, 20, 30] }
            });
            engine.initFromJson(fontJson);
            window.patchSyncEngine = engine;
            window.changeBridge = engine;

            const font = new Font(fontJson);
            const recorded = [];
            engine.onCommittedChange((entries) => {
                recorded.push(...entries);
            });

            engine.beginTransaction('Edit array element', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            font.format_specific.arr[1] = 25;
            engine.endTransaction();

            expect(engine.getDocView().format_specific.arr).toEqual([
                10, 25, 30
            ]);
            const entry = recorded.find((e) =>
                String(e.path).endsWith('arr.1')
            );
            expect(entry).toBeDefined();
            expect(entry.oldValue).toBe(20);
            expect(entry.newValue).toBe(25);

            recorded.length = 0;
            engine.beginTransaction('Truncate array', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            font.format_specific.arr.length = 1;
            engine.endTransaction();

            expect(engine.getDocView().format_specific.arr).toEqual([10]);
            const lenEntry = recorded.find((e) =>
                String(e.path).endsWith('arr')
            );
            expect(lenEntry).toBeDefined();
            expect(lenEntry.oldValue).toEqual([10, 25, 30]);
            expect(lenEntry.newValue).toEqual([10]);
        });
    });

    describe('#996.5 transaction operation coalescing', () => {
        test('coalesces repeated set ops on the same path, drops net no-ops, and respects overlaps', () => {
            const engine = new PatchSyncEngine('win-m14-coalesce');
            const fontJson = makeMinimalFont();
            engine.initFromJson(fontJson);

            const committed = [];
            engine.onCommittedChange((entries) => {
                committed.push(...entries);
            });

            engine.beginTransaction('Multi-set', null, {
                compileChangeSource: 'model-edit',
                compileEditType: null
            });
            // Repeated set on upm: 1000 -> 1200 -> 1500 should coalesce to 1000 -> 1500
            engine.recordChange([], 'upm', 1000, 1200);
            engine.recordChange([], 'upm', 1200, 1500);
            // Net no-op on glyphs.A.layers.layer-1.width: 600 -> 700 -> 600 should drop
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'layer-1'],
                'width',
                600,
                700
            );
            engine.recordChange(
                ['glyphs', 'A', 'layers', 'layer-1'],
                'width',
                700,
                600
            );
            engine.endTransaction();

            const upmEntries = committed.filter((e) => e.path === 'upm');
            expect(upmEntries).toHaveLength(1);
            expect(upmEntries[0].oldValue).toBe(1000);
            expect(upmEntries[0].newValue).toBe(1500);

            const widthEntries = committed.filter((e) =>
                String(e.path).includes('width')
            );
            expect(widthEntries).toHaveLength(0);
        });
    });

    describe('#996.6 _applyDocumentCatchUp no-op state-vector skip', () => {
        test('skips worker replace and catch-up emit on duplicate no-op catch-up while checking expectedRevision', () => {
            const engine = new PatchSyncEngine('win-m14-catchup');
            const fontJson = makeMinimalFont();
            engine.initFromJson(fontJson);

            const docId = engine.glyphDocumentIdForName('A');
            const currentState = engine.encodeDocumentState(docId);

            const workerReplaces = [];
            engine.setWorkerDocumentReplaceCallback((id, state) => {
                workerReplaces.push({ id, bytes: state.length });
            });
            const committed = [];
            engine.onCommittedChange((entries) => {
                committed.push(...entries);
            });

            // Applying the exact same state again is a no-op: should skip worker replace & emit
            const ok = engine.applyDocumentCatchUp(docId, currentState);
            expect(ok).toBe(true);
            expect(workerReplaces).toHaveLength(0);
            expect(committed).toHaveLength(0);

            // Still honors expectedRevision check (returns false for an unmet revision)
            const unmet = engine.applyDocumentCatchUp(
                docId,
                currentState,
                undefined,
                undefined,
                '999999:999999'
            );
            expect(unmet).toBe(false);
            expect(workerReplaces).toHaveLength(0);

            // If the glyph is NOT yet modeled in _fontJson.glyphs, do NOT skip!
            engine.getDocView().glyphs.length = 0;
            const okUnmodeled = engine.applyDocumentCatchUp(
                docId,
                currentState
            );
            expect(okUnmodeled).toBe(true);
            expect(workerReplaces).toHaveLength(1);
            expect(engine.getDocView().glyphs).toHaveLength(1);
        });
    });
});
