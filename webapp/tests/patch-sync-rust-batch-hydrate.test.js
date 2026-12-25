import * as Y from 'yjs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    getRustDocBackend,
    openRustDoc,
    closeRustDoc,
    createRustDocRootView,
    hydrateCloudGlyphsBatchInRust
} from '../js/rust-doc-store';

function makeFontJson(glyphCount) {
    const glyphs = Array.from({ length: glyphCount }, (_, index) => ({
        name: `g${index}`,
        id: `id-g${index}`,
        category: 'Base',
        codepoints: [0x0041 + index],
        layers: [
            {
                id: `layer-${index}`,
                width: 500 + index,
                master: {
                    type: 'DefaultForMaster',
                    master: 'master-regular'
                },
                shapes: [],
                anchors: [],
                guides: []
            }
        ]
    }));

    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'master-regular', name: { dflt: 'Regular' } }],
        instances: [],
        glyphs,
        glyphOrder: glyphs.map((g) => g.name)
    };
}

function decodePackedGlyphIds(packed) {
    const view = new DataView(
        packed.buffer,
        packed.byteOffset,
        packed.byteLength
    );
    const decoder = new TextDecoder();
    const count = view.getUint32(0, true);
    let offset = 4;
    const ids = [];
    for (let i = 0; i < count; i++) {
        const idLen = view.getUint32(offset, true);
        offset += 4;
        const id = decoder.decode(packed.subarray(offset, offset + idLen));
        offset += idLen;
        const bytesLen = view.getUint32(offset, true);
        offset += 4 + bytesLen;
        ids.push(id);
    }
    return ids;
}

describe('CT-4: PatchSyncEngine Rust batch hydrate filters tombstones, merges duplicates, and respects claimGlyphName', () => {
    test('filters tombstoned glyphs, routes duplicate shards to Y.Doc merge, and does not overwrite catalog name owner', () => {
        const source = new PatchSyncEngine('src-win');
        const target = new PatchSyncEngine('dst-win');
        const docHandle = openRustDoc(makeFontJson(0));
        const backend = getRustDocBackend();
        const origBatch = backend.ydoc_hydrate_cloud_glyphs_batch;
        const seenBatchIds = [];

        try {
            const fontJson = makeFontJson(36);
            source.initFromJson(fontJson);
            const initialShards = source.encodeDocumentSet();
            const g0StaleShard = initialShards.find(
                (s) => s.documentId === 'glyph:id-g0'
            );

            // Populate source's glyphCatalog with all glyphs, marking id-g0 as tombstoned.
            const yCatalog = new Y.Map();
            source.fontMap.set('glyphCatalog', yCatalog);
            for (let i = 0; i < 36; i++) {
                yCatalog.set(
                    `id-g${i}`,
                    i === 0 ? { name: 'g0', deleted: true } : { name: `g${i}` }
                );
            }

            const baseShards = source.encodeDocumentSet();

            // Create a second delta shard for id-g3 so glyph:id-g3 appears twice
            const g3Base = baseShards.find(
                (s) => s.documentId === 'glyph:id-g3'
            );
            const g3Doc = new Y.Doc({ gc: true });
            Y.applyUpdate(g3Doc, g3Base.bytes);
            g3Doc
                .getMap('glyph')
                .get('layers')
                .get('layer-3')
                .set('width', 777);
            const g3DeltaBytes = Y.encodeStateAsUpdate(g3Doc);
            g3Doc.destroy();

            // Include the stale pre-delete g0 shard alongside the tombstoned catalog,
            // plus a duplicate shard for id-g3.
            const incomingShards = [
                ...baseShards.filter((s) => s.documentId !== 'glyph:id-g0'),
                g0StaleShard,
                {
                    documentId: 'glyph:id-g3',
                    bytes: g3DeltaBytes
                }
            ];

            // Stub ydoc_hydrate_cloud_glyphs_batch to record passed glyphIds and
            // return a colliding storedName ('g1') for id-g2.
            backend.ydoc_hydrate_cloud_glyphs_batch = (_handle, packed) => {
                const ids = decodePackedGlyphIds(packed);
                seenBatchIds.push(...ids);
                return JSON.stringify(
                    ids.map((id) => {
                        const idx = Number(id.replace('id-g', ''));
                        return {
                            ok: true,
                            syncRevision: 'rev-1',
                            storedName: id === 'id-g2' ? 'g1' : `g${idx}`,
                            isEmpty: false
                        };
                    })
                );
            };

            target._docHandle = docHandle;
            target.applyDocumentSetState(incomingShards);

            // 1. Tombstoned id-g0 must NOT be passed to Rust batch hydration or indexed.
            expect(seenBatchIds).not.toContain('id-g0');
            expect(target._glyphNameById.has('id-g0')).toBe(false);
            expect(target._glyphIdByName.get('g0')).toBeUndefined();

            // 2. Duplicate glyph:id-g3 must NOT be passed to Rust batch hydration;
            //    instead it must be merged via normal per-shard Y.Doc path.
            expect(seenBatchIds).not.toContain('id-g3');
            const g3MergedBytes = target.encodeDocumentState('glyph:id-g3');
            const g3VerifyDoc = new Y.Doc({ gc: true });
            Y.applyUpdate(g3VerifyDoc, g3MergedBytes);
            const mergedWidth = g3VerifyDoc
                .getMap('glyph')
                .get('layers')
                .get('layer-3')
                .get('width');
            g3VerifyDoc.destroy();
            expect(mergedWidth).toBe(777);

            // 3. id-g2 reporting colliding storedName 'g1' must NOT steal 'g1' from id-g1.
            expect(seenBatchIds).toContain('id-g1');
            expect(seenBatchIds).toContain('id-g2');
            expect(target._glyphIdByName.get('g1')).toBe('id-g1');
        } finally {
            backend.ydoc_hydrate_cloud_glyphs_batch = origBatch;
            source.destroy();
            target.destroy();
            closeRustDoc(docHandle);
        }
    });

    test('adopts prehydrated RustDoc glyphs without re-calling ydoc_hydrate_cloud_glyphs_batch or wiping glyphs', () => {
        const source = new PatchSyncEngine('src-prehydrate');
        const target = new PatchSyncEngine('dst-prehydrate');
        const coreJson = makeFontJson(0);
        const fontJson = makeFontJson(12);
        source.initFromJson(fontJson);
        const allShards = source.encodeDocumentSet();
        const glyphShards = allShards.filter((s) =>
            s.documentId.startsWith('glyph:')
        );
        coreJson.glyphOrder = fontJson.glyphOrder;

        const prehydratedHandle = openRustDoc(coreJson);
        const backend = getRustDocBackend();
        const batchSpy = jest.spyOn(backend, 'ydoc_hydrate_cloud_glyphs_batch');

        try {
            // Stream two lanes directly into prehydratedHandle (simulating /pack onBatchReady).
            const lane1 = glyphShards.slice(0, 6).map((s) => ({
                glyphId: s.documentId.slice('glyph:'.length),
                bytes: s.bytes
            }));
            const lane2 = glyphShards.slice(6).map((s) => ({
                glyphId: s.documentId.slice('glyph:'.length),
                bytes: s.bytes
            }));
            const results1 = hydrateCloudGlyphsBatchInRust(
                prehydratedHandle,
                lane1
            );
            const results2 = hydrateCloudGlyphsBatchInRust(
                prehydratedHandle,
                lane2
            );
            expect(results1).toHaveLength(6);
            expect(results2).toHaveLength(6);

            const resultsByGlyphId = new Map();
            for (const entry of [...results1, ...results2]) {
                resultsByGlyphId.set(entry.glyphId, entry);
            }

            batchSpy.mockClear();

            // Attach the prehydrated RustDoc root view and adopt it in applyDocumentSetState.
            target.setFontJson(createRustDocRootView(prehydratedHandle));
            target.applyDocumentSetState(allShards, {
                prehydratedGlyphs: {
                    docHandle: prehydratedHandle,
                    resultsByGlyphId
                }
            });

            // Zero redundant Rust batch calls during applyDocumentSetState.
            expect(batchSpy).not.toHaveBeenCalled();

            // All 12 glyphs remain intact in RustDoc with their decoded widths and names.
            const docView = target.getDocView();
            expect(docView.glyphs).toHaveLength(12);
            expect(docView.glyphs[0].name).toBe('g0');
            expect(docView.glyphs[0].layers[0].width).toBe(500);
            expect(docView.glyphs[11].name).toBe('g11');
            expect(docView.glyphs[11].layers[0].width).toBe(511);
            expect(target._glyphIdByName.get('g5')).toBe('id-g5');
        } finally {
            batchSpy.mockRestore();
            source.destroy();
            target.destroy();
            closeRustDoc(prehydratedHandle);
        }
    });
});
