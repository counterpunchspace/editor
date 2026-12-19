/**
 * Targeted regression tests for Mega-Round 17 cloud-collab audit items
 * (#1091.1–#1091.7, #1091.8b, #1091.9).
 */

const { webcrypto } = require('crypto');
const Y = require('yjs');
const { collaborationMessageKey } = require('../js/collaboration-message');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    assertAndAssembleContiguousTailFrames,
    CloudProtocolError,
    publishCloudDocumentUpdate
} = require('../js/cloud-adapter-support');
const { parseTailChunkHeader } = require('../js/cloud-adapter-frames');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { WindowSync } = require('../js/window-sync');
const {
    PACK_FRAME_TYPE,
    encodePackBody,
    encodePackErrorFrame,
    encodePackFrame,
    encodePackShardFrame
} = require('../js/filesystem-plugins/cloud-shard-pack');

function encodePackReceiptFrame(shardId, receipt) {
    const json = JSON.stringify(receipt);
    const payload = Uint8Array.from(Array.from(json, (ch) => ch.charCodeAt(0)));
    return encodePackFrame({
        type: PACK_FRAME_TYPE.RECEIPT,
        shardId,
        payload
    });
}
const { BrokenDocumentError } = require('../js/yjs-update-integrity');

function makeYUpdate() {
    const doc = new Y.Doc();
    doc.getMap('m').set('k', 'v');
    return Y.encodeStateAsUpdate(doc);
}

function makeStreamResponse(chunks, { status = 200 } = {}) {
    let idx = 0;
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => null },
        body: {
            getReader() {
                return {
                    async read() {
                        if (idx >= chunks.length) {
                            return { done: true, value: undefined };
                        }
                        const item = chunks[idx++];
                        if (item instanceof Error) {
                            throw item;
                        }
                        return { done: false, value: item };
                    },
                    async cancel() {},
                    releaseLock() {}
                };
            }
        }
    };
}

describe('Mega-Round 17 cloud-collab audit fixes (#1091)', () => {
    const originalFetch = global.fetch;
    const originalIDB = global.indexedDB;
    const originalIDBKeyRange = global.IDBKeyRange;
    const originalBroadcastChannel = global.BroadcastChannel;

    afterEach(() => {
        global.fetch = originalFetch;
        global.indexedDB = originalIDB;
        global.IDBKeyRange = originalIDBKeyRange;
        global.BroadcastChannel = originalBroadcastChannel;
        jest.restoreAllMocks();
        jest.useRealTimers();
        delete window.patchSyncEngine;
        delete window.windowRole;
        delete window.windowSync;
        delete window.fontManager;
    });

    test('#1091.1: _syncCatalogFromCommittedChange skips model.toJSON() on non-catalog/non-deps local edits', () => {
        const plugin = new CloudPlugin();
        const toJSON = jest.fn(() => ({
            glyphs: [{ id: 'g1', name: 'A', layers: [] }],
            glyphCatalog: {
                g1: {
                    glyphId: 'g1',
                    name: 'A',
                    codepoints: [65],
                    latestGlyphRevision: '0',
                    exported: true,
                    deleted: false,
                    generation: 0
                }
            },
            codepointIndex: { 65: ['g1'] }
        }));
        window.fontManager = {
            currentFont: { fontModel: { toJSON } }
        };
        window.patchSyncEngine = {
            syncCloudOwnedProjection: jest.fn(),
            syncFontDepsFromFontJson: jest.fn()
        };

        // Outline node edit: neither catalogDirty nor depsDirty.
        plugin._syncCatalogFromCommittedChange(
            [
                {
                    op: 'replace',
                    path: ['glyphs', 'A', 'layers', 0, 'shapes', 0, 'nodes', 0],
                    oldValue: { x: 0, y: 0 },
                    newValue: { x: 10, y: 20 }
                }
            ],
            { origin: 'local', documentId: 'glyph:g1' }
        );
        expect(toJSON).not.toHaveBeenCalled();

        // Codepoint edit: catalogDirty -> must read model JSON and sync.
        plugin._syncCatalogFromCommittedChange(
            [
                {
                    op: 'replace',
                    path: ['glyphs', 'A', 'codepoints'],
                    oldValue: [65],
                    newValue: [65, 66]
                }
            ],
            { origin: 'local', documentId: 'glyph:g1' }
        );
        expect(toJSON).toHaveBeenCalled();
        expect(
            window.patchSyncEngine.syncCloudOwnedProjection
        ).toHaveBeenCalledTimes(1);
    });

    test('#1091.2: publishCloudDocumentUpdate aborts hung POST /live via per-request fetchTimeoutMs', async () => {
        global.fetch = jest.fn(
            (_url, init) =>
                new Promise((_resolve, reject) => {
                    expect(init.signal).toBeInstanceOf(AbortSignal);
                    if (init.signal.aborted) {
                        reject(init.signal.reason || new Error('aborted'));
                        return;
                    }
                    init.signal.addEventListener(
                        'abort',
                        () =>
                            reject(
                                init.signal.reason || new Error('timed out')
                            ),
                        { once: true }
                    );
                })
        );

        await expect(
            publishCloudDocumentUpdate({
                token: 'tok',
                roomUrl: 'wss://rooms.example/room/asset-1',
                websiteBaseUrl: 'https://editor.example',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                update: makeYUpdate(),
                clientId: 'http:asset-1:1',
                seq: 1,
                clientTransactionId: 'tx-timeout-1',
                fetchTimeoutMs: 25
            })
        ).rejects.toThrow(/timed out|abort/i);
    });

    test('#1091.3a: _seedPack preserves landed shards across mid-stream error so retry only uploads remaining shards', async () => {
        const originalCrypto = globalThis.crypto;
        Object.defineProperty(globalThis, 'crypto', {
            value: webcrypto,
            configurable: true
        });
        try {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://editor.example'
            });
            const shards = [
                { documentId: 'glyph:g1', bytes: new Uint8Array([1, 2, 3]) },
                { documentId: 'glyph:g2', bytes: new Uint8Array([4, 5, 6]) }
            ];
            const uploadedBodySizes = [];
            let callCount = 0;

            global.fetch = jest.fn(async (_url, init) => {
                callCount += 1;
                uploadedBodySizes.push(init.body.byteLength);
                if (callCount === 1) {
                    const receipt1 = encodePackReceiptFrame('glyph:g1', {
                        shardId: 'glyph:g1',
                        checkpointObjectKey: 'k1',
                        checkpointSha256: 'sha1',
                        checkpointByteLength: 3,
                        checkpointLogId: 1
                    });
                    const errFrame = encodePackErrorFrame({
                        error: '503 unavailable',
                        shardId: 'glyph:g2'
                    });
                    return makeStreamResponse([
                        encodePackBody([receipt1, errFrame])
                    ]);
                }
                const receipt2 = encodePackReceiptFrame('glyph:g2', {
                    shardId: 'glyph:g2',
                    checkpointObjectKey: 'k2',
                    checkpointSha256: 'sha2',
                    checkpointByteLength: 3,
                    checkpointLogId: 2
                });
                return makeStreamResponse([encodePackBody([receipt2])]);
            });

            const cursor = {
                completed: 0,
                total: 2,
                bytesCompleted: 0,
                bytesTotal: 6
            };
            const rows = await adapter._seedPack(
                'tok',
                'wss://rooms.example/room/asset-1',
                shards,
                2,
                undefined,
                cursor,
                undefined,
                2
            );
            expect(callCount).toBe(2);
            // Second upload only carried g2 (strictly smaller than g1 + g2).
            expect(uploadedBodySizes[1]).toBeLessThan(uploadedBodySizes[0]);
            expect(rows.map((r) => r.attestation.shardId).sort()).toEqual([
                'glyph:g1',
                'glyph:g2'
            ]);
            expect(cursor.completed).toBe(2);
        } finally {
            Object.defineProperty(globalThis, 'crypto', {
                value: originalCrypto,
                configurable: true
            });
        }
    });

    test('#1091.3b: hydrateDocumentSet preserves received shards across mid-stream error and never double-counts progress', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example'
        });
        const requestedIdLists = [];
        let callCount = 0;

        global.fetch = jest.fn(async (_url, init) => {
            callCount += 1;
            const parsed = JSON.parse(init.body);
            requestedIdLists.push(parsed.ids);
            if (callCount === 1) {
                const shard1 = encodePackShardFrame(
                    'glyph:g1',
                    new Uint8Array([10, 11, 12]),
                    new Uint8Array(32)
                );
                const receipt1 = encodePackReceiptFrame('glyph:g1', {
                    shardId: 'glyph:g1',
                    throughLogId: 1
                });
                return makeStreamResponse([
                    encodePackBody([shard1, receipt1]),
                    new Error('503 stream dropped')
                ]);
            }
            const shard2 = encodePackShardFrame(
                'glyph:g2',
                new Uint8Array([20, 21, 22]),
                new Uint8Array(32)
            );
            return makeStreamResponse([encodePackBody([shard2])]);
        });

        const progressEvents = [];
        const result = await adapter.hydrateDocumentSet(
            'tok',
            'wss://rooms.example/room/asset-1',
            ['glyph:g1', 'glyph:g2'],
            {
                onProgress: (p) => progressEvents.push({ ...p })
            }
        );

        expect(callCount).toBe(2);
        expect(requestedIdLists[0]).toEqual(['glyph:g1', 'glyph:g2']);
        expect(requestedIdLists[1]).toEqual(['glyph:g2']);
        expect(Array.from(result.keys()).sort()).toEqual([
            'glyph:g1',
            'glyph:g2'
        ]);
        expect(progressEvents[progressEvents.length - 1].completed).toBe(2);
    });

    test('#1091.4: _reconcileDurableCollaborationMessageHistory drops only transactions pending locally or in WAL', () => {
        const makeEnv = (txId) => ({
            transactionId: txId,
            windowId: 'w1',
            timestamp: 1,
            label: 'Edit',
            summary: 'Edit',
            source: 'test',
            changes: [],
            metadata: {
                historyItemId: txId,
                historyAction: 'commit',
                undoScope: 'font',
                changedGlyphNames: [],
                changedLayerIds: [],
                workerReplayTargets: []
            }
        });
        const localEnv = makeEnv('tx-local');
        const walEnv = makeEnv('tx-wal');
        const localKey = collaborationMessageKey(localEnv);
        const walKey = collaborationMessageKey(walEnv);

        const wal = new CloudDurableWal();
        wal._records.set(`asset-1:font-core:${walKey}`, {
            assetId: 'asset-1',
            documentId: 'font-core',
            clientTransactionId: walKey,
            updateBytes: new Uint8Array([1]),
            attempts: 0,
            createdAt: 1,
            state: 'applied'
        });
        const ackSpy = jest
            .spyOn(wal, 'acknowledgeMany')
            .mockResolvedValue(undefined);

        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            documentId: 'font-core',
            wal
        });
        adapter._pendingDurabilityMessages = [localEnv];

        // Foreign-only history must not touch WAL at all.
        adapter._reconcileDurableCollaborationMessageHistory([
            makeEnv('tx-foreign-1'),
            makeEnv('tx-foreign-2')
        ]);
        expect(ackSpy).not.toHaveBeenCalled();

        // Mixed history drops only the intersection (tx-local + tx-wal).
        adapter._reconcileDurableCollaborationMessageHistory([
            makeEnv('tx-foreign-1'),
            localEnv,
            walEnv,
            makeEnv('tx-foreign-2')
        ]);
        expect(ackSpy).toHaveBeenCalledTimes(1);
        expect(ackSpy.mock.calls[0][2].sort()).toEqual(
            [localKey, walKey].sort()
        );
    });

    test('#1091.5: mid-session layout room join bootstraps once via _connectDocument and surfaces terminal errors', async () => {
        const fetchMock = jest.fn();
        global.fetch = fetchMock;

        let layoutIds = [];
        const connectCalls = [];
        jest.spyOn(
            CloudAdapter.prototype,
            'connectWithCredentials'
        ).mockImplementation(async function (_bridge, _tok, _url, opts) {
            connectCalls.push({
                documentId: this._documentId,
                bootstrapMode: opts?.bootstrapMode
            });
            if (this._documentId === 'catalog:broken') {
                throw new BrokenDocumentError('catalog:broken', 'corrupt');
            }
            this._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            this._bootstrappedRoomState = opts?.bootstrapMode === 'if-present';
            this._markInitialServerStateApplied();
            this._initialSyncDurable = true;
            this._setStatus('connected');
        });
        jest.spyOn(CloudAdapter.prototype, 'disconnect').mockImplementation(
            () => {}
        );

        const statuses = [];
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            token: 'tok',
            roomUrl: 'wss://rooms.example/room/asset-1',
            bridge: {
                layoutDocumentIds: () => layoutIds,
                retiredLayoutDocumentIds: () => [],
                onLocalUpdate: () => {},
                offLocalUpdate: () => {},
                listGlyphRevisionTokens: () => [],
                getCollaborationLog: () => []
            },
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });

        await session.syncLiveDocumentIds([]);
        expect(fetchMock).not.toHaveBeenCalled();

        // Peer upgrades font to layout 2 -> catalog:0 joins mid-session.
        layoutIds = ['catalog:0'];
        await session.syncLiveDocumentIds([]);
        expect(connectCalls.find((c) => c.documentId === 'catalog:0')).toEqual({
            documentId: 'catalog:0',
            bootstrapMode: 'if-present'
        });
        // No redundant extra HTTP /state fetch after _connectDocument.
        expect(fetchMock).not.toHaveBeenCalled();

        // Terminal error during layout room bootstrap is surfaced, not silently retried.
        layoutIds = ['catalog:0', 'catalog:broken'];
        await session.syncLiveDocumentIds([]);
        expect(
            statuses.some(
                (s) =>
                    s.status === 'error' &&
                    String(s.detail || '').includes('catalog:broken')
            )
        ).toBe(true);
        session.disconnect();
    });

    test('#1091.6: WindowSync.broadcastDocumentCatchUpBatch and _relayResidentGlyphs batch relays into one postMessage', () => {
        const posted = [];
        global.BroadcastChannel = class MockBroadcastChannel {
            constructor() {
                this.onmessage = null;
            }
            postMessage(msg) {
                posted.push(msg);
            }
            close() {}
        };
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };

        const bridge = {
            windowId: 'main-1',
            onLocalUpdate: () => {},
            offLocalUpdate: () => {},
            onGlyphRevisionFeed: () => () => {},
            onDocumentLoaded: () => () => {},
            onReadOnlyChanged: () => () => {},
            glyphDocumentIdForName: (name) => `glyph:${name}`,
            hasResidentGlyphDocument: () => true,
            encodeDocumentState: () => makeYUpdate()
        };
        const sync = new WindowSync(bridge, 'chan-1');
        posted.length = 0;

        sync._relayResidentGlyphs(['A', 'B', 'C']);

        const yjsMessages = posted.filter((m) => m.type === 'yjs-update');
        expect(yjsMessages).toHaveLength(1);
        expect(yjsMessages[0].updates.map((u) => u.documentId)).toEqual([
            'glyph:A',
            'glyph:B',
            'glyph:C'
        ]);
        sync.destroy();
    });

    test('#1091.7: _flushCatalogProjection patches multi-glyph batches incrementally and full-rebuilds only on root/glyphOrder changes', () => {
        const plugin = new CloudPlugin();
        const fontJson = {
            glyphOrder: ['A', 'B', 'C'],
            glyphs: [
                { id: 'gA', name: 'A', codepoints: [65], layers: [] },
                { id: 'gB', name: 'B', codepoints: [66], layers: [] },
                // gC is sparse/unloaded in body, present only in catalog.
                { id: 'gC', name: 'C', codepoints: [67], layers: [] }
            ],
            glyphCatalog: {
                gA: {
                    glyphId: 'gA',
                    name: 'A',
                    codepoints: [65],
                    latestGlyphRevision: '0',
                    exported: true,
                    deleted: false,
                    generation: 0
                },
                gB: {
                    glyphId: 'gB',
                    name: 'B',
                    codepoints: [66],
                    latestGlyphRevision: '0',
                    exported: true,
                    deleted: false,
                    generation: 0
                },
                gC: {
                    glyphId: 'gC',
                    name: 'C',
                    codepoints: [67],
                    latestGlyphRevision: '0',
                    exported: true,
                    deleted: false,
                    generation: 0
                }
            },
            codepointIndex: { 65: ['gA'], 66: ['gB'], 67: ['gC'] }
        };
        window.fontManager = {
            currentFont: { babelfontData: fontJson }
        };
        const syncProjection = jest.fn();
        window.patchSyncEngine = {
            syncCloudOwnedProjection: syncProjection,
            syncFontDepsFromFontJson: jest.fn()
        };

        // Update 2 named glyphs in one commit -> incremental patchCloudOwnedGlyphs,
        // NOT full rebuild (existing gC entry object reference is preserved).
        const prevC = fontJson.glyphCatalog.gC;
        fontJson.glyphs[0].codepoints = [65, 97];
        fontJson.glyphs[1].codepoints = [66, 98];
        plugin._syncCatalogFromCommittedChange(
            [
                {
                    op: 'replace',
                    path: ['glyphs', 'A', 'codepoints'],
                    oldValue: [65],
                    newValue: [65, 97]
                },
                {
                    op: 'replace',
                    path: ['glyphs', 'B', 'codepoints'],
                    oldValue: [66],
                    newValue: [66, 98]
                }
            ],
            { origin: 'local', documentId: 'font-core' }
        );
        expect(syncProjection).toHaveBeenCalledTimes(1);
        const ownedAfterPatch = syncProjection.mock.calls[0][0];
        expect(ownedAfterPatch.glyphCatalog.gA.codepoints).toEqual([65, 97]);
        expect(ownedAfterPatch.glyphCatalog.gB.codepoints).toEqual([66, 98]);
        expect(ownedAfterPatch.glyphCatalog.gC).toEqual(prevC);
        expect(ownedAfterPatch.codepointIndex['97']).toEqual(['gA']);
        expect(ownedAfterPatch.codepointIndex['98']).toEqual(['gB']);

        // Root glyphOrder change has no glyph name -> sets catalogFullRebuild = true.
        plugin._syncCatalogFromCommittedChange(
            [
                {
                    op: 'replace',
                    path: ['glyphOrder'],
                    oldValue: ['A', 'B', 'C'],
                    newValue: ['B', 'A', 'C']
                }
            ],
            { origin: 'local', documentId: 'font-core' }
        );
        expect(syncProjection).toHaveBeenCalledTimes(2);
    });

    test('#1091.8b: CloudDurableWal.load uses IDBKeyRange.bound when available and falls back safely', async () => {
        const getAllCalls = [];
        const boundSpy = jest.fn((lower, upper) => ({ lower, upper }));
        global.IDBKeyRange = { bound: boundSpy };

        const wal = new CloudDurableWal();
        wal._dbState = {
            kind: 'open',
            generation: wal._dbState.generation,
            db: {
                close: () => {},
                transaction: () => ({
                    objectStore: () => ({
                        getAll: (range) => {
                            getAllCalls.push(range);
                            const req = {
                                result: [
                                    {
                                        key: 'asset-A:font-core:tx-1',
                                        assetId: 'asset-A',
                                        documentId: 'font-core',
                                        clientTransactionId: 'tx-1',
                                        updateBytes: new Uint8Array([1, 2]),
                                        attempts: 0,
                                        createdAt: 10
                                    },
                                    {
                                        key: 'asset-B:font-core:tx-2',
                                        assetId: 'asset-B',
                                        documentId: 'font-core',
                                        clientTransactionId: 'tx-2',
                                        updateBytes: new Uint8Array([3, 4]),
                                        attempts: 0,
                                        createdAt: 20
                                    }
                                ]
                            };
                            queueMicrotask(() => req.onsuccess?.());
                            return req;
                        }
                    })
                })
            }
        };
        global.indexedDB = { open: jest.fn() };

        const loaded = await wal.load('asset-A');
        expect(boundSpy).toHaveBeenCalledWith('asset-A:', 'asset-A:\uffff');
        expect(getAllCalls[0]).toEqual({
            lower: 'asset-A:',
            upper: 'asset-A:\uffff'
        });
        expect(loaded.map((r) => r.clientTransactionId)).toEqual(['tx-1']);

        // Fallback when IDBKeyRange is undefined.
        global.IDBKeyRange = undefined;
        const loadedFallback = await wal.load('asset-A');
        expect(getAllCalls[1]).toBeUndefined();
        expect(loadedFallback.map((r) => r.clientTransactionId)).toEqual([
            'tx-1'
        ]);
        wal.close();
    });

    test('#1091.9: assertAndAssembleContiguousTailFrames uses parseTailChunkHeader and rejects out-of-bounds txnLen', () => {
        // 12-byte header claiming txnLen = 999 with 0 trailing bytes.
        const payload = new Uint8Array(12);
        const view = new DataView(payload.buffer);
        view.setUint32(0, 0, false); // chunkIndex
        view.setUint32(4, 2, false); // totalChunks
        view.setUint32(8, 999, false); // txnLen (past end)

        expect(() => parseTailChunkHeader({ logId: 5, payload })).toThrow(
            /past its end/
        );
        expect(() =>
            assertAndAssembleContiguousTailFrames(
                'font-core',
                [{ type: 2, logId: 5, payload }],
                4,
                5
            )
        ).toThrow(CloudProtocolError);
    });
});
