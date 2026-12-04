/**
 * Targeted regression tests for Mega-Round 18 cloud-collab audit items
 * (#1113.1, #1113.2, #1113.3b, #1113.4–#1113.7, #1113.9).
 */

const { webcrypto } = require('crypto');
const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { WindowSync } = require('../js/window-sync');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    captureCloudSaveSeedState,
    deletedGlyphIdsFromCommittedEntries
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');
const {
    PACK_FRAME_TYPE,
    encodePackBody,
    encodePackFrame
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

describe('Mega-Round 18 cloud-collab audit fixes', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test('#1113.1: _armTransferIdleTimer does not spin 0ms timers when outbound queue stays non-empty, and keepUnsentEditsWhileReadOnly emits idle', () => {
        jest.useFakeTimers();
        const activities = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-spin',
            documentId: 'font-core',
            onTransferActivityChange: (activity) => activities.push(activity)
        });
        try {
            // Queue an outbound packet and note sending activity.
            adapter._pendingOutboundPackets = [
                {
                    update: new Uint8Array([1, 2, 3]),
                    clientTransactionId: 'tx-1'
                }
            ];
            adapter._noteTransferActivity('sending');
            expect(activities).toEqual(['sending']);
            expect(
                adapter.transferActivityState.kind === 'active'
                    ? adapter.transferActivityState.timer
                    : null
            ).not.toBeNull();

            // Advance past the 450ms hold window: timer fires once and MUST NOT
            // re-arm a 0ms spin loop while the packet remains queued.
            jest.advanceTimersByTime(500);
            expect(
                adapter.transferActivityState.kind === 'active'
                    ? adapter.transferActivityState.timer
                    : null
            ).toBeNull();
            expect(adapter.transferActivity).toBe('sending');

            // Clearing the queue via keepUnsentEditsWhileReadOnly transitions to idle.
            adapter.keepUnsentEditsWhileReadOnly();
            expect(adapter.transferActivity).toBe('idle');
            expect(activities).toEqual(['sending', 'idle']);
        } finally {
            adapter.disconnect();
        }
    });

    test('#1113.2: _syncCatalogFromCommittedChange skips model.toJSON() on non-delete commits and deletedGlyphIdsFromCommittedEntries resolves via maps', () => {
        const toJsonSpy = jest.fn(() => ({
            glyphs: [{ id: 'g1', name: 'A' }],
            glyphCatalog: {
                g1: {
                    glyphId: 'g1',
                    name: 'A',
                    codepoints: [65],
                    generation: 0
                }
            }
        }));
        const prevFontManager = window.fontManager;
        const prevBridge = window.patchSyncEngine;
        window.fontManager = {
            currentFont: {
                fontModel: { toJSON: toJsonSpy }
            }
        };
        window.patchSyncEngine = {
            deferCatalogProjection: true,
            noteDeferredCatalogOwner: jest.fn()
        };
        const plugin = new CloudPlugin();
        try {
            plugin._syncCatalogFromCommittedChange(
                [
                    {
                        op: 'replace',
                        path: ['glyphs', 'A', 'codepoints'],
                        oldValue: [65],
                        newValue: [66]
                    }
                ],
                { origin: 'local', documentId: 'glyph:g1' }
            );
            expect(toJsonSpy).not.toHaveBeenCalled();

            // Delete commits still resolve deletedGlyphIds from catalog and body fallback.
            const resolved = deletedGlyphIdsFromCommittedEntries(
                [
                    { op: 'remove', path: ['glyphs', 'A'] },
                    { op: 'remove', path: ['glyphs', 'B'] }
                ],
                {
                    glyphCatalog: {
                        g1: {
                            glyphId: 'g1',
                            name: 'A',
                            codepoints: [],
                            generation: 0
                        }
                    },
                    glyphs: [{ id: 'g2', name: 'B' }]
                }
            );
            expect(resolved).toEqual(['g1', 'g2']);
            expect(
                deletedGlyphIdsFromCommittedEntries(
                    [{ op: 'add', path: ['glyphs', 'C'] }],
                    {}
                )
            ).toEqual([]);
        } finally {
            window.fontManager = prevFontManager;
            window.patchSyncEngine = prevBridge;
        }
    });

    test('#1113.3b: captureCloudSaveSeedState avoids copying encodeDocumentSetForSeed buffers, clones encodeDocumentSet fallback, and preserves cloneCloudFontJson (CT-65)', async () => {
        const prevBridge = window.patchSyncEngine;
        const seedBytes = makeYUpdate();
        const fallbackBytes = makeYUpdate();
        const liveFontJson = { glyphs: [{ id: 'g1', name: 'A', layers: [] }] };
        try {
            const seedBridge = {
                getFontJsonSnapshot: () => liveFontJson,
                encodeDocumentSetForSeed: () => [
                    { documentId: 'font-core', bytes: seedBytes }
                ]
            };
            window.patchSyncEngine = seedBridge;
            const seedCapture = await captureCloudSaveSeedState(seedBridge);
            // CT-65: fontJson must remain a deep clone.
            expect(seedCapture.fontJson).not.toBe(liveFontJson);
            expect(seedCapture.fontJson.glyphs[0]).not.toBe(
                liveFontJson.glyphs[0]
            );
            // #1113.3b: encodeDocumentSetForSeed buffers are reused without slicing.
            expect(seedCapture.shards[0].bytes).toBe(seedBytes);

            const fallbackBridge = {
                getFontJsonSnapshot: () => liveFontJson,
                encodeDocumentSet: () => [
                    { documentId: 'font-core', bytes: fallbackBytes }
                ]
            };
            window.patchSyncEngine = fallbackBridge;
            const fallbackCapture =
                await captureCloudSaveSeedState(fallbackBridge);
            expect(fallbackCapture.shards[0].bytes).not.toBe(fallbackBytes);
            expect(Array.from(fallbackCapture.shards[0].bytes)).toEqual(
                Array.from(fallbackBytes)
            );
        } finally {
            window.patchSyncEngine = prevBridge;
        }
    });

    test('#1113.4: _seedPack evicts landed shards from encodedFramesById', async () => {
        const prevCrypto = globalThis.crypto;
        const prevFetch = globalThis.fetch;
        Object.defineProperty(globalThis, 'crypto', {
            value: webcrypto,
            configurable: true
        });
        const adapter = new CloudAdapter({
            assetId: 'asset-seed-evict',
            websiteBaseUrl: 'https://example.test'
        });
        try {
            const shards = [
                { documentId: 'font-core', bytes: makeYUpdate() },
                { documentId: 'font-deps', bytes: makeYUpdate() }
            ];
            const receiptBody = encodePackBody([
                encodePackReceiptFrame('font-core', {
                    shardId: 'font-core',
                    checkpointObjectKey: 'k1',
                    checkpointSha256: 's1',
                    checkpointByteLength: shards[0].bytes.byteLength,
                    checkpointLogId: 1
                }),
                encodePackReceiptFrame('font-deps', {
                    shardId: 'font-deps',
                    checkpointObjectKey: 'k2',
                    checkpointSha256: 's2',
                    checkpointByteLength: shards[1].bytes.byteLength,
                    checkpointLogId: 1
                })
            ]);
            globalThis.fetch = jest.fn(async () =>
                makeStreamResponse([receiptBody])
            );
            const sharedState = {
                countedShards: new Set(),
                encodedFramesById: new Map(),
                remaining: shards.slice(),
                allRows: []
            };
            const rows = await adapter._seedPack(
                'tok',
                'https://rooms.example.test/room/asset-seed-evict',
                shards,
                1,
                undefined,
                { completed: 0, total: 2, bytesCompleted: 0, bytesTotal: 0 },
                sharedState,
                1
            );
            expect(rows).toHaveLength(2);
            expect(sharedState.encodedFramesById.size).toBe(0);
        } finally {
            adapter.disconnect();
            globalThis.fetch = prevFetch;
            Object.defineProperty(globalThis, 'crypto', {
                value: prevCrypto,
                configurable: true
            });
        }
    });

    test('#1113.5: waitForLayoutRoomsStored refreshes token on 401 and retries transient arrayBuffer errors', async () => {
        const prevFetch = globalThis.fetch;
        const refreshCredentials = jest.fn(async () => ({
            token: 'fresh-token',
            roomUrl: 'https://rooms.example.test/room/a1'
        }));
        const authHeaders = [];
        let call = 0;
        globalThis.fetch = jest.fn(async (_url, init) => {
            authHeaders.push(init?.headers?.Authorization);
            call += 1;
            if (call === 1) {
                return { ok: false, status: 401 };
            }
            if (call === 2) {
                return {
                    ok: true,
                    status: 200,
                    arrayBuffer: async () => {
                        throw new Error('stream reset');
                    }
                };
            }
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
            };
        });
        const session = new CloudLiveSession({
            assetId: 'a1',
            websiteBaseUrl: 'https://example.test',
            token: 'expired-token',
            roomUrl: 'https://rooms.example.test/room/a1',
            bridge: {
                layoutDocumentIds: () => ['features:0'],
                encodeDocumentState: () => new Uint8Array([1, 2, 3, 4])
            },
            refreshCredentials
        });
        try {
            await session.waitForLayoutRoomsStored(5_000);
            expect(refreshCredentials).toHaveBeenCalledTimes(1);
            expect(authHeaders).toEqual([
                'Bearer expired-token',
                'Bearer fresh-token',
                'Bearer fresh-token'
            ]);
        } finally {
            session.disconnect();
            globalThis.fetch = prevFetch;
        }
    });

    test('#1113.6: CloudDurableWal.recover coalesces concurrent calls and append avoids 3x retries while unavailable', async () => {
        const wal = new CloudDurableWal();
        try {
            let resolveProbe;
            const probeSpy = jest.spyOn(wal, '_probe').mockImplementation(
                () =>
                    new Promise((resolve) => {
                        resolveProbe = resolve;
                    })
            );
            const p1 = wal.recover();
            const p2 = wal.recover();
            expect(probeSpy).toHaveBeenCalledTimes(1);
            resolveProbe();
            await expect(Promise.all([p1, p2])).resolves.toEqual([true, true]);
            expect(probeSpy).toHaveBeenCalledTimes(1);

            // When already unavailable, append tries once instead of 3x retries.
            wal._unavailableState();
            const putSpy = jest
                .spyOn(wal, '_putRows')
                .mockRejectedValue(new Error('idb locked'));
            await expect(
                wal.append({
                    assetId: 'a1',
                    documentId: 'font-core',
                    clientTransactionId: 'tx-unavail',
                    updateBytes: new Uint8Array([1, 2, 3]),
                    attempts: 0,
                    createdAt: Date.now()
                })
            ).rejects.toThrow(/unavailable/);
            expect(putSpy).toHaveBeenCalledTimes(1);
        } finally {
            wal.close();
        }
    });

    test('#1113.7 & #1113.9: WindowSync avoids redundant snapshot slice, uses map lookup in _serveHydrationRequest, and skips timing stats when disabled', () => {
        const bridge = {
            windowId: 'w-main',
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            getFontJsonSnapshot: jest.fn(() => ({
                glyphCatalog: {
                    g1: { glyphId: 'g1', name: 'A', deleted: false }
                }
            }))
        };
        const sync = new WindowSync(bridge, 'test-m18-ws');
        try {
            const payload = new Uint8Array([9, 8, 7]);
            sync.requestFullState();
            sync._acceptInboundTransfer('transfer-m18');
            sync._rememberSnapshotDocuments([
                { documentId: 'glyph:g1', state: payload }
            ]);
            expect(sync.fullStateBootstrapState.kind).toBe('receiving');
            expect(sync.fullStateBootstrapState.seedDocuments[0].bytes).toBe(
                payload
            );

            // #1113.9: timing disabled skips _logTiming stats computation.
            const logTimingSpy = jest.spyOn(sync, '_logTiming');
            WindowSync.disableTimingLogging();
            sync._pendingOutboundPackets = [
                { update: new Uint8Array([1, 2]), documentId: 'font-core' }
            ];
            sync._outboundFlushScheduled = true;
            sync._flushOutboundBroadcast();
            expect(logTimingSpy).not.toHaveBeenCalled();
        } finally {
            sync.destroy();
        }
    });
});
