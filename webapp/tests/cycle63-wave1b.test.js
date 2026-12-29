/**
 * Cycle 63 Wave 1B unit & regression tests:
 * 1. Cycle 62 Wave 1b: `preservedCompileWorkingIds` newest-first trimming
 *    under `SPARSE_RESIDENT_GLYPH_BUDGET` (keeps active editor glyph and
 *    most recently requested UI glyphs while trimming oldest working glyphs).
 * 2. Cycle 62 Wave 2: `Component.transform` omitted-`translation` & `toJSON()`
 *    with non-zero `drawing.offset` (including `plain(component.transform)`
 *    round-trip on automatically aligned components).
 * 3. Cycle 63 Wave 1b: `cloud-open-prefetch.ts` waits for `structuralPackPromise`
 *    to resolve before launching glyph `/pack` (zero `font-core` DO contention).
 * 4. Cycle 63 Wave 1b: `cloud-adapter-shard-io.ts` & `cloud-plugin-save-as.ts`
 *    `seedGrant` reuse, in-flight deduplication, and overlap with pack framing.
 */

const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');
const { Font } = require('../js/babelfont-model');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    cloudPluginSaveAsMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-save-as');
const {
    consumeSpeculativeCloudOpenPrefetch,
    startSpeculativeCloudOpenPrefetch
} = require('../js/filesystem-plugins/plugins/cloud-open-prefetch');
const {
    FONT_CORE_DOCUMENT_ID,
    glyphDocumentId
} = require('../js/filesystem-plugins/cloud-document-set');
const {
    SPARSE_RESIDENT_GLYPH_BUDGET
} = require('../js/filesystem-plugins/cloud-shard-limits');
const {
    PACK_MAGIC,
    PACK_FRAME_TYPE,
    encodePackFrame,
    encodePackEndFrame
} = require('../js/filesystem-plugins/cloud-shard-pack');
const { CloudAdapter } = require('../js/cloud-adapter');
const cloudAdapterSupport = require('../js/cloud-adapter-support');

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

function plain(value) {
    if (value === null || value === undefined) return value;
    const valueType = typeof value;
    if (valueType === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (valueType !== 'object') {
        return value;
    }
    if (typeof value.toJSON === 'function') {
        return plain(value.toJSON());
    }
    if (Array.isArray(value)) {
        return value.map((item) => (item === undefined ? null : plain(item)));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) {
            out[k] = plain(v);
        }
    }
    return out;
}

function concatBytes(chunks) {
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

describe('Cycle 62 Wave 1b regression: preservedCompileWorkingIds newest-first trimming', () => {
    const originalPatchSyncEngine = window.patchSyncEngine;
    const originalCurrentFontModel = window.currentFontModel;
    const originalGlyphCanvas = window.glyphCanvas;

    afterEach(() => {
        window.patchSyncEngine = originalPatchSyncEngine;
        window.currentFontModel = originalCurrentFontModel;
        window.glyphCanvas = originalGlyphCanvas;
        jest.restoreAllMocks();
    });

    test('trailing compile pass keeps newest protected UI glyphs and active editor glyph while trimming oldest under budget', async () => {
        const totalProtected = SPARSE_RESIDENT_GLYPH_BUDGET + 10;
        const catalog = {};
        const protectedIds = [];
        for (let i = 0; i < totalProtected; i += 1) {
            const id = `g-${String(i).padStart(4, '0')}`;
            protectedIds.push(id);
            catalog[id] = {
                glyphId: id,
                name: `glyph_${i}`,
                deleted: false
            };
        }
        const compileRequiredIds = ['g-compile-1', 'g-compile-2'];
        for (const id of compileRequiredIds) {
            catalog[id] = {
                glyphId: id,
                name: id,
                deleted: false
            };
        }

        const activeEditorId = protectedIds[0]; // Oldest glyph, but active in outline editor!
        let workingIds = [...protectedIds, ...compileRequiredIds];
        const unloadedDocs = [];

        const bridge = {
            depsDoc: new Y.Doc(),
            getFontJsonSnapshot: () => ({
                glyphCatalog: catalog,
                glyphs: Object.values(catalog).map((entry) => ({
                    id: entry.glyphId,
                    name: entry.name
                }))
            }),
            hasSparseWorkingSet: () => true,
            isSparseResidencyEnabled: () => true,
            listLiveGlyphDocumentIds: () => workingIds.map(glyphDocumentId),
            listSparseWorkingGlyphIds: () => [...workingIds],
            replaceSparseWorkingGlyphIds: jest.fn((nextIds) => {
                workingIds = [...nextIds];
            }),
            hasDirtyGlyphDocument: () => false,
            isDocumentDeletedOrEmptied: () => false,
            unloadCleanGlyphDocuments: jest.fn((docIds) => {
                unloadedDocs.push(...docIds);
                return docIds.length;
            }),
            getDocumentInstance: () => null
        };

        window.patchSyncEngine = bridge;
        window.currentFontModel = {
            glyphs: Object.values(catalog).map((entry) => ({
                id: entry.glyphId,
                name: entry.name
            }))
        };
        window.glyphCanvas = {
            outlineEditor: {
                active: true,
                currentGlyphName: 'glyph_0'
            }
        };

        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-trim-test';
        plugin._liveSession = {
            activeDocumentIds: () => [],
            getActiveSession: () => null
        };
        plugin._getHydrationAbortSignal = () => new AbortController().signal;
        plugin._glyphIdsWithCatchUpInFlight = () => [];
        plugin._scheduleResidentClosure = jest.fn();

        await plugin._hydrateOverviewGlyphs({
            glyphNames: compileRequiredIds,
            purpose: 'compile',
            protectedCompileIds: new Set(protectedIds)
        });

        expect(bridge.replaceSparseWorkingGlyphIds).toHaveBeenCalledTimes(1);
        const kept = new Set(workingIds);

        // Compile-required glyphs are always kept.
        for (const id of compileRequiredIds) {
            expect(kept.has(id)).toBe(true);
        }
        // Active outline editor glyph is always preserved even though it was oldest.
        expect(kept.has(activeEditorId)).toBe(true);

        // Remaining budget after compileRequired (2) + activeEditor (1) is filled
        // from the NEWEST tail of `protectedIds`.
        const remainingBudget =
            SPARSE_RESIDENT_GLYPH_BUDGET - (compileRequiredIds.length + 1);
        const newestKept = protectedIds.slice(
            protectedIds.length - remainingBudget
        );
        const oldestTrimmed = protectedIds.slice(
            1,
            protectedIds.length - remainingBudget
        );

        expect(oldestTrimmed.length).toBeGreaterThan(0);
        for (const id of newestKept) {
            expect(kept.has(id)).toBe(true);
        }
        for (const id of oldestTrimmed) {
            expect(kept.has(id)).toBe(false);
        }
        expect(workingIds.length).toBe(SPARSE_RESIDENT_GLYPH_BUDGET);
    });
});

describe('Cycle 62 Wave 2 regression: Component.transform omitted translation & toJSON with non-zero drawing.offset', () => {
    function makeCompositeFontWithOffset(offset, automaticAlignment) {
        return Font.fromData({
            upm: 1000,
            masters: [
                {
                    id: 'm1',
                    name: { en: 'Regular' },
                    location: {}
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 600,
                            shapes: []
                        }
                    ]
                },
                {
                    name: 'Aacute',
                    layers: [
                        {
                            id: 'm1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 600,
                            offset,
                            shapes: [
                                {
                                    reference: 'A',
                                    // Omitted `translation` (implicit [0, 0])
                                    transform: {
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0],
                                        order: 'Glyphs'
                                    },
                                    ...(automaticAlignment
                                        ? {
                                              format_specific: {
                                                  'com.glyphsapp.component.automaticAlignment': true
                                              }
                                          }
                                        : {})
                                }
                            ]
                        }
                    ]
                }
            ]
        });
    }

    test('plain(component.transform) and JSON.stringify round-trip with omitted translation and non-zero drawing.offset without throwing', () => {
        const font = makeCompositeFontWithOffset(125, false);
        const glyph = font.glyphs.find((g) => g.name === 'Aacute');
        const drawing = glyph.drawings[0];
        const comp = drawing.components[0];
        comp.automaticAlignment = true;
        // Ensure raw translation stays omitted after enabling automaticAlignment.
        delete comp.data.transform.translation;

        expect(drawing.offset).toBe(125);
        expect(comp.automaticAlignment).toBe(true);

        // Accessing translation synthesizes [offset, 0] even when omitted on raw data.
        expect([...comp.transform.translation]).toEqual([125, 0]);

        // plain(comp.transform) invokes toJSON() and includes shifted translation.
        const plainTransform = plain(comp.transform);
        expect(plainTransform).toEqual({
            scale: [1, 1],
            rotation: 0,
            skew: [0, 0],
            order: 'Glyphs',
            translation: [125, 0]
        });

        // JSON.stringify also uses toJSON() cleanly without throwing.
        expect(JSON.parse(JSON.stringify(comp.transform))).toEqual(
            plainTransform
        );

        // Mutating translation on an automatically aligned component still throws.
        expect(() => {
            comp.transform.translation[0] = 200;
        }).toThrow(/automatically aligned/i);
    });

    test('mutating omitted translation[0] on a non-automatically-aligned component stores unshifted X', () => {
        const font = makeCompositeFontWithOffset(125, false);
        const glyph = font.glyphs.find((g) => g.name === 'Aacute');
        const comp = glyph.drawings[0].components[0];

        expect(comp.automaticAlignment).toBe(false);
        expect([...comp.transform.translation]).toEqual([125, 0]);

        comp.transform.translation[0] = 200;
        expect([...comp.transform.translation]).toEqual([200, 0]);
        // Underlying stored translation is displayX - offset = 75.
        expect(comp.data.transform.translation).toEqual([75, 0]);
        expect(plain(comp.transform).translation).toEqual([200, 0]);
    });
});

describe('Cycle 63/64 Wave 1B: cloud-open-prefetch 25ms structural head-start stagger', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.useRealTimers();
        jest.restoreAllMocks();
        consumeSpeculativeCloudOpenPrefetch('__cleanup__');
    });

    test('gives structuralPackPromise a 25ms head start, then overlaps glyph /pack while structural is still in flight', async () => {
        jest.useFakeTimers();
        const structuralGate = createDeferred();
        const hydrateCalls = [];

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                token: 'tok-stagger',
                roomUrl: 'https://rooms.test/asset-stagger',
                glyphShardIds: ['glyph:g1', 'glyph:g2']
            })
        }));

        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds) => {
            hydrateCalls.push([...documentIds]);
            if (documentIds.includes(FONT_CORE_DOCUMENT_ID)) {
                return await structuralGate.promise;
            }
            return hydratedShards([
                ['glyph:g1', new Uint8Array([1])],
                ['glyph:g2', new Uint8Array([2])]
            ]);
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-stagger');
        await entry.roomTokenPromise;
        await flushMicrotasks();

        // Structural pack started, glyph pack has NOT started yet.
        expect(hydrateCalls).toHaveLength(1);
        expect(hydrateCalls[0]).toContain(FONT_CORE_DOCUMENT_ID);

        // Just before the 25ms head start elapses, glyph pack still waits.
        jest.advanceTimersByTime(24);
        await flushMicrotasks();
        expect(hydrateCalls).toHaveLength(1);

        // At 25ms, glyph pack launches in parallel while structuralPackPromise
        // is still pending.
        jest.advanceTimersByTime(1);
        const glyphResult = await entry.glyphPackPromise;
        expect(hydrateCalls).toHaveLength(2);
        expect(hydrateCalls[1]).toEqual(['glyph:g1', 'glyph:g2']);
        expect(glyphResult?.shards.size).toBe(2);

        structuralGate.resolve(
            new Map([[FONT_CORE_DOCUMENT_ID, new Uint8Array([9])]])
        );
        await entry.structuralPackPromise;
    });

    test('resolves glyphPackPromise to null without fetching glyphs when structuralPackPromise rejects', async () => {
        const hydrateCalls = [];

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                token: 'tok-fail',
                roomUrl: 'https://rooms.test/asset-fail',
                glyphShardIds: ['glyph:g1']
            })
        }));

        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds) => {
            hydrateCalls.push([...documentIds]);
            throw new Error('structural pack failed');
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-fail');
        const glyphResult = await entry.glyphPackPromise;

        expect(glyphResult).toBeNull();
        expect(hydrateCalls).toHaveLength(1);
        expect(hydrateCalls[0]).toContain(FONT_CORE_DOCUMENT_ID);
    });
});

describe('Cycle 63 Wave 1B: seedGrant reuse, deduplication, and overlap with pack framing', () => {
    const originalFetch = global.fetch;
    const originalPatchSyncEngine = window.patchSyncEngine;

    afterEach(() => {
        global.fetch = originalFetch;
        window.patchSyncEngine = originalPatchSyncEngine;
        jest.restoreAllMocks();
    });

    function makePackSeedResponse(shardId) {
        const receiptJson = JSON.stringify({
            shardId,
            checkpointObjectKey: `ckpt/${shardId}`,
            checkpointSha256: 'abc123',
            checkpointByteLength: 4,
            checkpointLogId: 7
        });
        const bodyBytes = concatBytes([
            PACK_MAGIC,
            encodePackFrame({
                type: PACK_FRAME_TYPE.RECEIPT,
                shardId,
                payload: Uint8Array.from(
                    Array.from(receiptJson, (ch) => ch.charCodeAt(0))
                )
            }),
            encodePackEndFrame()
        ]);
        let sent = false;
        return {
            ok: true,
            status: 200,
            body: {
                getReader() {
                    return {
                        async read() {
                            if (sent) return { done: true, value: undefined };
                            sent = true;
                            return { done: false, value: bodyBytes };
                        },
                        async cancel() {},
                        releaseLock() {}
                    };
                }
            }
        };
    }

    test('seedDocumentSet overlaps _ensureSaveGrant with SHA-256 pack framing and sends fetched grant header on /pack', async () => {
        const grantGate = createDeferred();
        const events = [];
        const fetchedGrant = {
            assetId: 'asset-overlap',
            glyphCount: 2,
            expiresAt: Date.now() + 60_000,
            signature: 'fresh-sig'
        };
        let packGrantHeader = null;

        jest.spyOn(cloudAdapterSupport, 'sha256Digest').mockImplementation(
            async () => {
                events.push('hash');
                return new Uint8Array(32);
            }
        );

        global.fetch = jest.fn(async (url, init) => {
            const urlStr = String(url);
            if (urlStr.endsWith('/seed-grant')) {
                events.push('seed-grant-start');
                await grantGate.promise;
                events.push('seed-grant-done');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ grant: fetchedGrant })
                };
            }
            if (urlStr.includes('/pack')) {
                events.push('pack-post');
                packGrantHeader =
                    init?.headers?.['X-Collab-Save-Grant'] ?? null;
                return makePackSeedResponse(FONT_CORE_DOCUMENT_ID);
            }
            throw new Error(`Unexpected fetch: ${urlStr}`);
        });

        const adapter = new CloudAdapter({
            assetId: 'asset-overlap',
            websiteBaseUrl: 'https://example.test'
        });

        const seedPromise = adapter.seedDocumentSet(
            'room-tok',
            'wss://rooms.test/room/asset-overlap',
            [
                {
                    documentId: FONT_CORE_DOCUMENT_ID,
                    bytes: new Uint8Array([1, 2, 3, 4])
                }
            ],
            2
        );

        await flushMicrotasks(10);
        await new Promise((resolve) => setTimeout(resolve, 20));

        // Both `/seed-grant` AND SHA-256 pack framing have already started
        // concurrently while `/seed-grant` is still pending, and `/pack` POST
        // has NOT fired yet.
        expect(events).toContain('seed-grant-start');
        expect(events).toContain('hash');
        expect(events).not.toContain('pack-post');

        grantGate.resolve();
        const result = await seedPromise;

        expect(events.indexOf('hash')).toBeLessThan(
            events.indexOf('seed-grant-done')
        );
        expect(events.indexOf('seed-grant-done')).toBeLessThan(
            events.indexOf('pack-post')
        );
        expect(packGrantHeader).toBe(JSON.stringify(fetchedGrant));
        expect(result.coreCheckpointLogId).toBe(7);
        adapter.disconnect();
    });

    test('concurrent _ensureSaveGrant calls deduplicate into a single /seed-grant request', async () => {
        const grantGate = createDeferred();
        let grantFetchCount = 0;
        const grant = {
            assetId: 'asset-dedup',
            glyphCount: 50,
            expiresAt: Date.now() + 60_000,
            signature: 'dedup-sig'
        };

        global.fetch = jest.fn(async (url) => {
            if (String(url).endsWith('/seed-grant')) {
                grantFetchCount += 1;
                await grantGate.promise;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ grant })
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const adapter = new CloudAdapter({
            assetId: 'asset-dedup',
            websiteBaseUrl: 'https://example.test'
        });

        const p1 = adapter._ensureSaveGrant(50);
        const p2 = adapter._ensureSaveGrant(50);
        grantGate.resolve();
        await Promise.all([p1, p2]);

        expect(grantFetchCount).toBe(1);
        expect(adapter._saveGrant).toEqual(grant);
        adapter.disconnect();
    });

    test('saveAs with inline roomToken and no inline seedGrant enters seedDocumentSet immediately without blocking on _ensureSaveGrant', async () => {
        global.fetch = jest.fn(async (url) => {
            if (String(url).endsWith('/api/cloud/assets')) {
                return {
                    ok: true,
                    json: async () => ({
                        asset: {
                            id: 'asset-no-grant',
                            name: 'NoGrant',
                            role: 'owner',
                            ownerUserId: 'u1',
                            createdAt: 1,
                            updatedAt: 1
                        },
                        roomToken: 'opaque-room-token',
                        roomUrl: 'wss://rooms.test/room/asset-no-grant'
                    })
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const ensureSaveGrantSpy = jest
            .spyOn(CloudAdapter.prototype, '_ensureSaveGrant')
            .mockResolvedValue(undefined);
        const seedDocSpy = jest
            .spyOn(CloudAdapter.prototype, 'seedDocumentSet')
            .mockResolvedValue({
                coreCheckpointLogId: 1,
                attestations: []
            });

        window.patchSyncEngine = {
            listLiveGlyphDocumentIds: () => [],
            getDocumentInstance: () => null,
            getFontJsonSnapshot: () => ({ glyphs: [{ name: 'A' }] })
        };

        const coreDoc = new Y.Doc();
        coreDoc.getMap('font').set('units_per_em', 1000);
        const coreBytes = Y.encodeStateAsUpdate(coreDoc);

        const host = Object.assign(Object.create(cloudPluginSaveAsMethods), {
            _websiteBaseUrl: 'https://example.test',
            _eligibility: { cloudHostingEnabled: true },
            _activeAssetId: null,
            _liveSession: null,
            _ensureCloudUser: jest.fn().mockResolvedValue({ id: 'u1' }),
            _ensureCloudSizePolicy: jest.fn().mockResolvedValue(null),
            _warnBeforeNearLimitCloudSave: jest.fn(),
            _fetchRoomToken: jest.fn(),
            _disconnectCurrent: jest.fn(),
            _abortPendingAsset: jest.fn().mockResolvedValue(undefined),
            _attachLiveSession: jest.fn().mockResolvedValue(undefined),
            _finalizePendingAsset: jest.fn().mockResolvedValue(undefined),
            _cacheAssetRole: jest.fn(),
            _fetchAssetLimits: jest.fn().mockResolvedValue(null),
            _finalizeCurrentFontAsSavedCloudAsset: jest.fn(),
            prepareToSeed: jest.fn().mockResolvedValue(undefined),
            _consumePreparedSeed: jest.fn().mockReturnValue({
                shards: [
                    {
                        documentId: FONT_CORE_DOCUMENT_ID,
                        bytes: coreBytes
                    }
                ],
                glyphCount: 1,
                byteLength: coreBytes.byteLength,
                captureEncodeMs: 1,
                bridge: window.patchSyncEngine
            })
        });

        await host.saveAs('NoGrant');

        // saveAs did NOT pre-block on _ensureSaveGrant before seedDocumentSet;
        // seedDocumentSet owns overlapping _ensureSaveGrant with pack framing.
        expect(ensureSaveGrantSpy).not.toHaveBeenCalled();
        expect(seedDocSpy).toHaveBeenCalledTimes(1);
    });
});
