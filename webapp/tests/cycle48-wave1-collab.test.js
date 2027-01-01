jest.mock('../js/logger', () => ({
    Logger: class {
        log() {}
        warn() {}
        error() {}
    }
}));

import * as Y from '../js/rust-yrs';
import { Font } from '../js/babelfont-model';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import * as rustDocStore from '../js/rust-doc-store';
import {
    computeYDrawingFingerprint,
    settleYDrawingFromRustDoc
} from '../js/change-bridge-ydoc';
import { computeSparseHydrationPartition } from '../js/filesystem-plugins/cloud-font-deps';
import {
    applySparseResidencyBudget,
    HYDRATE_BATCH_MAX_BYTES,
    SPARSE_ESTIMATED_BYTES_PER_GLYPH,
    SPARSE_RESIDENT_GLYPH_BUDGET,
    trimPreviousWorkingIds
} from '../js/filesystem-plugins/cloud-shard-limits';

function makeSimpleFontData(glyphCount = 1) {
    const glyphs = [];
    for (let i = 0; i < glyphCount; i++) {
        glyphs.push({
            name: `g${i}`,
            id: `id-g${i}`,
            category: 'Base',
            codepoints: [0x0620 + i],
            exported: true,
            layers: [
                {
                    id: 'M1',
                    master: { type: 'DefaultForMaster', master: 'M1' },
                    width: 600,
                    shapes: [
                        {
                            id: `p-${i}`,
                            closed: true,
                            nodes: [
                                {
                                    id: `n0-${i}`,
                                    x: 10,
                                    y: 0,
                                    nodetype: 'Line'
                                },
                                {
                                    id: `n1-${i}`,
                                    x: 110,
                                    y: 0,
                                    nodetype: 'Line'
                                },
                                {
                                    id: `n2-${i}`,
                                    x: 110,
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
        });
    }
    return {
        upm: 1000,
        version: [1, 0],
        names: { family_name: { dflt: 'Cycle48Wave1Test' } },
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        instances: [],
        glyphs
    };
}

describe('Cycle 48 Wave 1 — Collab, Sparse & Memory-Leak fixes', () => {
    describe('CT-10: computeSparseHydrationPartition MRU-last ordering', () => {
        test('emits surviving previousWorkingIds first (oldest-to-newest) and newly requested working IDs at the tail', () => {
            const partition = computeSparseHydrationPartition({
                seedIds: ['id-new', 'id-mid'],
                previousWorkingIds: ['id-old-1', 'id-mid', 'id-old-2'],
                edges: {},
                catalog: [
                    { glyphId: 'id-old-1', name: 'old1' },
                    { glyphId: 'id-mid', name: 'mid' },
                    { glyphId: 'id-old-2', name: 'old2' },
                    { glyphId: 'id-new', name: 'new' }
                ]
            });

            // Surviving previousWorkingIds (`id-old-1`, `id-old-2`) come first
            // in oldest-to-newest order; newly requested (`id-new`, `id-mid`)
            // are appended at the tail so `id-mid` is promoted to MRU.
            expect(partition.workingIds).toEqual([
                'id-old-1',
                'id-old-2',
                'id-new',
                'id-mid'
            ]);
        });

        test('trimming over >512 glyphs keeps newest requested glyphs and evicts oldest LRU glyphs', () => {
            const total = 560;
            const catalog = [];
            for (let i = 0; i < total; i++) {
                catalog.push({ glyphId: `id-${i}`, name: `g${i}` });
            }

            let workingIds = [];
            for (let i = 0; i < total; i++) {
                const seed = `id-${i}`;
                const keptPrevious = trimPreviousWorkingIds({
                    previousWorkingIds: workingIds,
                    requiredIds: [seed],
                    budget: SPARSE_RESIDENT_GLYPH_BUDGET
                });
                const partition = computeSparseHydrationPartition({
                    seedIds: [seed],
                    previousWorkingIds: keptPrevious,
                    edges: {},
                    catalog
                });
                workingIds = partition.workingIds;
            }

            expect(workingIds).toHaveLength(SPARSE_RESIDENT_GLYPH_BUDGET);
            // Oldest glyphs (id-0 .. id-47) were evicted; newest 512 (id-48 .. id-559) remain.
            expect(workingIds[0]).toBe('id-48');
            expect(workingIds[workingIds.length - 1]).toBe(`id-${total - 1}`);
            expect(workingIds).not.toContain('id-0');
            expect(workingIds).toContain(`id-${total - 1}`);
            expect(workingIds).toContain(`id-${total - 2}`);
        });
    });

    describe('CT-12: SPARSE_ESTIMATED_BYTES_PER_GLYPH aligns 512-glyph budget with 8 MiB byte cap', () => {
        test('SPARSE_ESTIMATED_BYTES_PER_GLYPH is 16 KiB and 512 glyphs does not trip previewOnly', () => {
            expect(SPARSE_ESTIMATED_BYTES_PER_GLYPH).toBe(16 * 1024);
            expect(
                SPARSE_RESIDENT_GLYPH_BUDGET * SPARSE_ESTIMATED_BYTES_PER_GLYPH
            ).toBeLessThanOrEqual(HYDRATE_BATCH_MAX_BYTES);

            const required512 = Array.from(
                { length: SPARSE_RESIDENT_GLYPH_BUDGET },
                (_, i) => `id-${i}`
            );
            const atBudget = applySparseResidencyBudget({
                requiredIds: required512,
                extraIds: ['old-extra']
            });
            expect(atBudget.previewOnly).toBe(false);
            expect(atBudget.keepExtraIds).toEqual([]);

            const overBudget = applySparseResidencyBudget({
                requiredIds: [...required512, 'id-overflow'],
                extraIds: ['old-extra']
            });
            expect(overBudget.previewOnly).toBe(true);
        });
    });

    describe('CT-13: _applyEncodedShards enforces MAX_ENCODED_DOC_CACHE_BYTES without underflow', () => {
        test('caches fresh glyph shards via bounded _setEncodedDocCache and tracks _encodedDocCacheBytes accurately', () => {
            const engine = new PatchSyncEngine('cycle48-wave1-test');
            engine.initFromJson(makeSimpleFontData(1));

            const maxBytes = PatchSyncEngine.MAX_ENCODED_DOC_CACHE_BYTES;
            // Create 4 real glyph shard updates, each padded to ~200 KB via a
            // custom string field so 3+ exceed the 512 KB cache cap.
            const payloadStr = 'x'.repeat(200 * 1024);
            const shards = [];
            for (let i = 0; i < 4; i++) {
                const glyphId = `shard-${i}`;
                const tempDoc = new Y.Doc();
                const gMap = tempDoc.getMap('glyph');
                gMap.set('name', `big_${i}`);
                gMap.set('id', glyphId);
                gMap.set('pad', payloadStr);
                const bytes = Y.encodeStateAsUpdate(tempDoc);
                tempDoc.destroy();
                shards.push({ documentId: `glyph:${glyphId}`, bytes });
            }

            engine._applyEncodedShards(shards, { cacheFreshGlyphBytes: true });

            expect(engine._encodedDocCacheBytes).toBeGreaterThan(0);
            expect(engine._encodedDocCacheBytes).toBeLessThanOrEqual(maxBytes);

            let sumBytes = 0;
            for (const buf of engine._encodedDocCache.values()) {
                sumBytes += buf.byteLength;
            }
            expect(engine._encodedDocCacheBytes).toBe(sumBytes);

            // Clearing / deleting every cached doc leaves _encodedDocCacheBytes at 0 (no underflow).
            for (const doc of [...engine._encodedDocCache.keys()]) {
                engine._deleteEncodedDocCache(doc);
            }
            expect(engine._encodedDocCacheBytes).toBe(0);
            expect(engine._encodedDocCache.size).toBe(0);

            engine.destroy();
        });
    });

    describe('PM-15: getDocReadWindow gates glyphNames/glyphCodepoints on topoRev', () => {
        test('metaRev bump without topoRev bump does not thrash doc_glyph_names_json or codepoints', () => {
            const fontData = makeSimpleFontData(3);
            const handle = rustDocStore.openRustDoc(fontData);
            const rootView = rustDocStore.createRustDocRootView(handle);
            expect(typeof handle).toBe('number');

            const backend = rustDocStore.getRustDocBackend();
            const namesSpy = jest.spyOn(backend, 'doc_glyph_names_json');
            const realMetaRev = backend.doc_meta_revision.bind(backend);
            const realTopoRev = backend.doc_topology_revision.bind(backend);

            let simulatedMetaBump = 0;
            let simulatedTopoBump = 0;
            const metaSpy = jest
                .spyOn(backend, 'doc_meta_revision')
                .mockImplementation((h) => realMetaRev(h) + simulatedMetaBump);
            const topoSpy = jest
                .spyOn(backend, 'doc_topology_revision')
                .mockImplementation((h) => realTopoRev(h) + simulatedTopoBump);

            try {
                // Prime glyphNames cache by reading glyph name through proxy
                expect(rootView.glyphs[0].name).toBe('g0');
                expect(rootView.glyphs[1].name).toBe('g1');
                const callsAfterPrime = namesSpy.mock.calls.length;
                expect(callsAfterPrime).toBeGreaterThanOrEqual(1);

                // Bump metaRev only (e.g. kerning/feature/tab edit)
                simulatedMetaBump += 1;
                expect(rootView.glyphs[2].name).toBe('g2');
                expect(namesSpy.mock.calls.length).toBe(callsAfterPrime);

                // Bump topoRev (e.g. glyph add/delete/rename) — MUST invalidate
                simulatedTopoBump += 1;
                expect(rootView.glyphs[0].name).toBe('g0');
                expect(namesSpy.mock.calls.length).toBe(callsAfterPrime + 1);
            } finally {
                namesSpy.mockRestore();
                metaSpy.mockRestore();
                topoSpy.mockRestore();
                rustDocStore.closeRustDoc(handle);
            }
        });
    });

    describe('CT-14: Rust-direct drawing settle, Y-map fingerprint, and tx collapse', () => {
        test('settleYDrawingFromRustDoc and computeYDrawingFingerprint return null cleanly when backend methods are absent, and forward when present', () => {
            const doc = new Y.Doc();
            const drawingMap = doc.getMap('drawing');
            drawingMap.set('width', 500);

            const backend = rustDocStore.getRustDocBackend();
            const origMerge = backend.rust_doc_drawing_merge_to_yrs;
            const origFp = backend.yrs_map_drawing_fingerprint;

            try {
                // Absent → clean null fallback
                delete backend.rust_doc_drawing_merge_to_yrs;
                delete backend.yrs_map_drawing_fingerprint;
                expect(
                    settleYDrawingFromRustDoc(1, drawingMap, 'g0', 'M1', true)
                ).toBeNull();
                expect(computeYDrawingFingerprint(drawingMap)).toBeNull();

                // Present → forwards arguments and parses JSON envelope
                backend.rust_doc_drawing_merge_to_yrs = jest.fn(() =>
                    JSON.stringify({
                        changed: true,
                        late: [],
                        beforeJson: { id: 'M1', width: 500 }
                    })
                );
                backend.yrs_map_drawing_fingerprint = jest.fn(
                    () => 'fp-rust-abc123'
                );

                const res = settleYDrawingFromRustDoc(
                    42,
                    drawingMap,
                    'g0',
                    'M1',
                    true
                );
                expect(res).toEqual({
                    changed: true,
                    late: [],
                    beforeJson: { id: 'M1', width: 500 }
                });
                expect(
                    backend.rust_doc_drawing_merge_to_yrs
                ).toHaveBeenCalledWith(
                    42,
                    doc.handle,
                    drawingMap.rustRefId,
                    'g0',
                    'M1',
                    true
                );

                expect(computeYDrawingFingerprint(drawingMap)).toBe(
                    'fp-rust-abc123'
                );
                expect(
                    backend.yrs_map_drawing_fingerprint
                ).toHaveBeenCalledWith(doc.handle, drawingMap.rustRefId);
            } finally {
                if (origMerge !== undefined)
                    backend.rust_doc_drawing_merge_to_yrs = origMerge;
                else delete backend.rust_doc_drawing_merge_to_yrs;
                if (origFp !== undefined)
                    backend.yrs_map_drawing_fingerprint = origFp;
                else delete backend.yrs_map_drawing_fingerprint;
                doc.destroy();
            }
        });

        test('_applySettledDrawingsForDocument uses settleYDrawingFromRustDoc fast path when available and falls back when prefetchedDrawingJson is provided', () => {
            const engine = new PatchSyncEngine('cycle48-wave1-test');
            engine.initFromJson(makeSimpleFontData(1));

            const backend = rustDocStore.getRustDocBackend();
            const origMerge = backend.rust_doc_drawing_merge_to_yrs;
            const docId = engine.documentIdForPath(['glyphs', 'g0']);
            const glyphDoc = engine._docForId(docId);
            const encodeSpy = jest.spyOn(glyphDoc, 'encodeSnapshot');

            try {
                const mergeMock = jest.fn(() =>
                    JSON.stringify({
                        changed: true,
                        late: [],
                        beforeJson: { id: 'M1', width: 600 }
                    })
                );
                backend.rust_doc_drawing_merge_to_yrs = mergeMock;

                const changed = engine._applySettledDrawingsForDocument(docId, [
                    { glyphName: 'g0', drawingId: 'M1' }
                ]);
                expect(changed).toEqual([{ glyphName: 'g0', layerId: 'M1' }]);
                expect(mergeMock).toHaveBeenCalledTimes(1);
                // Fast path skips the 2x encodeSnapshot diff!
                expect(encodeSpy).not.toHaveBeenCalled();

                // When prefetchedDrawingJson is explicitly provided, uses fallback path
                mergeMock.mockClear();
                const changedWithPrefetch =
                    engine._applySettledDrawingsForDocument(docId, [
                        {
                            glyphName: 'g0',
                            drawingId: 'M1',
                            prefetchedDrawingJson: {
                                id: 'M1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'M1'
                                },
                                width: 750,
                                shapes: [],
                                anchors: [],
                                guides: []
                            }
                        }
                    ]);
                expect(changedWithPrefetch).toEqual([
                    { glyphName: 'g0', layerId: 'M1' }
                ]);
                expect(mergeMock).not.toHaveBeenCalled();
                expect(encodeSpy).toHaveBeenCalled();
            } finally {
                encodeSpy.mockRestore();
                if (origMerge !== undefined)
                    backend.rust_doc_drawing_merge_to_yrs = origMerge;
                else delete backend.rust_doc_drawing_merge_to_yrs;
                engine.destroy();
            }
        });

        test('livePreviewDrawingDiffers uses Rust fingerprint fast path without calling modelDrawing.toJSON()', () => {
            const engine = new PatchSyncEngine('ct14-preview-fp-test');
            const fontData = makeSimpleFontData(1);
            engine.initFromJson(fontData);
            const font = Font.fromData(engine._docView());
            const drawing = font.findGlyph('g0').findDrawingById('M1');
            const toJsonSpy = jest.spyOn(
                Object.getPrototypeOf(drawing),
                'toJSON'
            );

            const prevFontManager = window.fontManager;
            window.fontManager = { currentFont: { fontModel: font } };

            const backend = rustDocStore.getRustDocBackend();
            const origFp = backend.yrs_map_drawing_fingerprint;
            const origDocFp = backend.doc_compute_drawing_fingerprint;

            try {
                // Topology mismatch short-circuits to true without calling toJSON()
                backend.doc_compute_drawing_fingerprint = jest.fn(
                    () => 'same-fp'
                );
                backend.yrs_map_drawing_fingerprint = jest.fn(() => 'other-fp');
                expect(
                    engine.livePreviewDrawingDiffers({
                        glyphName: 'g0',
                        layerId: 'M1'
                    })
                ).toBe(true);
                expect(toJsonSpy).not.toHaveBeenCalled();

                // Matching topology still checks canonical content (transforms/coords/width)
                backend.yrs_map_drawing_fingerprint = jest.fn(() => 'same-fp');
                expect(
                    engine.livePreviewDrawingDiffers({
                        glyphName: 'g0',
                        layerId: 'M1'
                    })
                ).toBe(false);
                expect(toJsonSpy).toHaveBeenCalledTimes(1);

                // Fallback when yrs_map_drawing_fingerprint is absent
                delete backend.yrs_map_drawing_fingerprint;
                expect(
                    engine.livePreviewDrawingDiffers({
                        glyphName: 'g0',
                        layerId: 'M1'
                    })
                ).toBe(false);
                expect(toJsonSpy).toHaveBeenCalledTimes(2);
            } finally {
                toJsonSpy.mockRestore();
                window.fontManager = prevFontManager;
                if (origFp !== undefined)
                    backend.yrs_map_drawing_fingerprint = origFp;
                else delete backend.yrs_map_drawing_fingerprint;
                if (origDocFp !== undefined)
                    backend.doc_compute_drawing_fingerprint = origDocFp;
                else delete backend.doc_compute_drawing_fingerprint;
                engine.destroy();
            }
        });

        test('_reduceToNetChangingOperations reuses already-cloned values when coalescing set ops', () => {
            const engine = new PatchSyncEngine();
            const initialObj = { x: 1, y: 2 };
            const midObj = { x: 3, y: 4 };
            const finalObj = { x: 5, y: 6 };

            const reduced = engine._reduceToNetChangingOperations([
                {
                    op: 'set',
                    path: ['glyphs', 'g0', 'layers', 'M1', 'width'],
                    oldValue: initialObj,
                    newValue: midObj
                },
                {
                    op: 'set',
                    path: ['glyphs', 'g0', 'layers', 'M1', 'width'],
                    oldValue: midObj,
                    newValue: finalObj
                }
            ]);

            expect(reduced).toHaveLength(1);
            expect(reduced[0].oldValue).toBe(initialObj);
            expect(reduced[0].applyOldValue).toBe(initialObj);
            expect(reduced[0].newValue).toBe(finalObj);
            expect(reduced[0].applyNewValue).toBe(finalObj);

            engine.destroy();
        });
    });
});
