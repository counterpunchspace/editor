const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { CloudDurableWal, recordKey } = require('../js/cloud-durable-wal.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const { isWebSocketOpen } = require('../js/cloud-adapter-support.ts');
const { splitYjsUpdate } = require('../js/cloud-update-split.ts');
const {
    CloudDocumentSet,
    FONT_CORE_DOCUMENT_ID,
    hydrateSparseGlyphsToFixedPoint
} = require('../js/filesystem-plugins/cloud-document-set.ts');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin.ts');

function makeJwt(role = 'editor') {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(
        JSON.stringify({ role, exp: Date.now() + 3600_000 })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

function makeEnvelope(transactionId = 'tx-1') {
    return {
        schemaVersion: 1,
        transactionId,
        localSequence: 1,
        roomSequence: null,
        baseRevision: null,
        changes: [],
        metadata: {
            editType: 'glyph',
            changedGlyphNames: ['A'],
            changedLayerIds: [],
            workerReplayTargets: [],
            historyItemId: 'h1',
            historyAction: 'change',
            undoScope: 'glyph'
        },
        source: 'test',
        label: null,
        summary: ''
    };
}

describe('Mega-Round 27 collab audit fixes (#1339)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('#1339.1: waitUntilDurable wakes on keepUnsentEditsWhileReadOnly, markAccessRevoked, markSignedOut, and _failDocument', async () => {
        const wal = new CloudDurableWal();
        const record = {
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-1',
            updateBytes: new Uint8Array([1, 2, 3]),
            collaborationMessage: {
                transactionId: 'tx-1',
                source: 'local',
                changes: []
            },
            createdAt: Date.now(),
            attempts: 0,
            state: 'applied'
        };
        wal._records.set(recordKey(record), record);

        // 1) keepUnsentEditsWhileReadOnly wakes in-flight waiter
        const a1 = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            wal
        });
        let resolved1 = false;
        const p1 = a1.waitUntilDurable().then(() => {
            resolved1 = true;
        });
        a1.keepUnsentEditsWhileReadOnly();
        await p1;
        expect(resolved1).toBe(true);
        a1.disconnect();

        // 2) markAccessRevoked wakes in-flight waiter
        const a2 = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            wal
        });
        let resolved2 = false;
        const p2 = a2.waitUntilDurable().then(() => {
            resolved2 = true;
        });
        a2.markAccessRevoked('revoked');
        await p2;
        expect(resolved2).toBe(true);
        a2.disconnect();

        // 3) markSignedOut wakes in-flight waiter
        const a3 = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            wal
        });
        let resolved3 = false;
        const p3 = a3.waitUntilDurable().then(() => {
            resolved3 = true;
        });
        a3.markSignedOut();
        await p3;
        expect(resolved3).toBe(true);
        a3.disconnect();

        // 4) _failDocument wakes in-flight waiter and unsubscribes local hook even when _ws is null
        const a4 = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            wal
        });
        const unsub = jest.fn();
        a4._localUpdateUnsubscribe = unsub;
        let resolved4 = false;
        const p4 = a4.waitUntilDurable().then(() => {
            resolved4 = true;
        });
        a4._failDocument(new Error('clock_gap'), 'update-rejected');
        await p4;
        expect(resolved4).toBe(true);
        expect(unsub).toHaveBeenCalledTimes(1);
        expect(a4._localUpdateUnsubscribe).toBeNull();
        a4.disconnect();
        wal.close();
    });

    test('#1339.2a: CloudDurableWal.recover() returns false when cleanup of acked written keys fails', async () => {
        const wal = new CloudDurableWal();
        const record = {
            assetId: 'asset-2',
            documentId: FONT_CORE_DOCUMENT_ID,
            clientTransactionId: 'tx-rec',
            updateBytes: new Uint8Array([1, 2]),
            createdAt: Date.now(),
            attempts: 0,
            state: 'applied'
        };
        const key = recordKey(record);
        wal._records.set(key, record);
        wal._unpersisted.add(key);
        wal._health = 'unavailable';

        jest.spyOn(wal, '_putRowsWithRetry').mockImplementation(async () => {
            // Simulate ack arriving while the recovery put was in flight.
            wal._ackedKeys.add(key);
        });
        jest.spyOn(wal, '_deleteKeysWithRetry').mockRejectedValue(
            new Error('idb delete failed')
        );

        const ok = await wal.recover();
        expect(ok).toBe(false);
        expect(wal.health).toBe('unavailable');
        expect(wal._pendingDeletes.has(key)).toBe(true);
        await expect(wal.recover()).resolves.toBe(false);
        expect(wal.health).toBe('unavailable');
        wal.close();
    });

    test('#1339.3: hydrateSparseGlyphsToFixedPoint uses incremental getGlyphRecord without re-assembling full font JSON per pass', async () => {
        const source = new CloudDocumentSet();
        source.initFromFontJson({
            upm: 1000,
            axes: [],
            masters: [{ id: 'm1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    id: 'g-a',
                    name: 'a',
                    layers: [
                        {
                            id: 'l-a',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'g-acute',
                    name: 'acutecomb',
                    layers: [
                        {
                            id: 'l-ac',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 0,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'g-aacute',
                    name: 'aacute',
                    layers: [
                        {
                            id: 'l-aa',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: [
                                { reference: 'a' },
                                { reference: 'acutecomb' }
                            ]
                        }
                    ]
                }
            ]
        });
        const coreBytes = source.encodeDocument(FONT_CORE_DOCUMENT_ID);
        const glyphShards = new Map([
            ['glyph:g-a', source.encodeDocument('glyph:g-a')],
            ['glyph:g-acute', source.encodeDocument('glyph:g-acute')],
            ['glyph:g-aacute', source.encodeDocument('glyph:g-aacute')]
        ]);
        source.destroy();

        const target = new CloudDocumentSet();
        target.applyRemoteUpdate(FONT_CORE_DOCUMENT_ID, coreBytes);
        // Intentionally leave font-deps empty so loaded glyph body edges must drive pass 2.
        const assembleSpy = jest.spyOn(target, 'assembleFontJson');
        const result = await hydrateSparseGlyphsToFixedPoint({
            documentSet: target,
            catalogIds: ['g-a', 'g-acute', 'g-aacute'],
            seedIds: ['g-aacute'],
            catalog: [
                { glyphId: 'g-a', name: 'a' },
                { glyphId: 'g-acute', name: 'acutecomb' },
                { glyphId: 'g-aacute', name: 'aacute' }
            ],
            requireFetchedGlyphs: true,
            fetchGlyphs: async (docIds) =>
                hydratedShards(
                    docIds
                        .filter((id) => glyphShards.has(id))
                        .map((id) => [id, glyphShards.get(id)])
                )
        });
        expect(result.loadedIds.sort()).toEqual(['g-a', 'g-aacute', 'g-acute']);
        // Only called once at start to read glyphCatalog, never inside planFromLiveEdges passes.
        expect(assembleSpy).toHaveBeenCalledTimes(1);
        target.destroy();
    });

    test('#1339.4: CloudPlugin._disconnectCurrent cancels stale open retry unless a retry is actively in flight', () => {
        jest.useFakeTimers();
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://example.test'
        });
        const openSpy = jest
            .spyOn(plugin, 'openAsset')
            .mockResolvedValue(undefined);

        plugin._scheduleOpenRetry('asset-old');
        expect(plugin.openAssetState.kind).toBe('retry-scheduled');

        // Explicit disconnect (e.g. switching to a local font) cancels retry and listener.
        plugin.disconnectFromRoom();
        expect(plugin.openAssetState.kind).toBe('idle');
        window.dispatchEvent(new Event('online'));
        jest.advanceTimersByTime(60_000);
        expect(openSpy).not.toHaveBeenCalled();
    });

    test('#1339.5: CloudLiveSession.transferActivity goes idle on sign-out/revocation and CloudPlugin._disconnectCurrent resets transfer activity', () => {
        const activities = [];
        const session = new CloudLiveSession({
            assetId: 'asset-5',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.example.test/room/asset-5',
            bridge: {},
            onTransferActivityChange: (activity) => activities.push(activity)
        });
        session._transportStates.set('glyph:g1', {
            kind: 'http',
            outbox: {
                packets: [
                    {
                        clientTransactionId: 'tx-1',
                        update: new Uint8Array([1]),
                        collaborationMessage: makeEnvelope('tx-1'),
                        seq: 1,
                        partSeqs: null,
                        walRecord: null,
                        written: true
                    }
                ],
                phase: {
                    kind: 'retry-waiting',
                    attempts: 1,
                    refreshed: false,
                    lastRefreshedToken: null,
                    timer: setTimeout(() => {}, 10_000)
                }
            }
        });
        session._emitTransferActivity();
        expect(session.transferActivity).toBe('sending');
        expect(activities).toEqual(['sending']);

        session.markAccessRevoked('Access revoked');
        expect(session.transferActivity).toBe('idle');
        expect(
            session._outboxOfState(session._transportStates.get('glyph:g1'))
                ?.phase.kind
        ).not.toBe('retry-waiting');
        expect(activities).toEqual(['sending', 'idle']);
        session.disconnect();

        // CloudPlugin._disconnectCurrent resets cached transfer activity to idle
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://example.test'
        });
        plugin._activeAssetId = 'asset-5';
        plugin._updateTransferActivity('asset-5', 'sending');
        expect(plugin.getAssetTransferActivity('asset-5')).toBe('sending');
        plugin._disconnectCurrent();
        expect(plugin.getAssetTransferActivity('asset-5')).toBe('idle');
    });

    test('#1339.6: CloudAdapter._reconnectDirectConnection skips credential refresh when browser is offline', async () => {
        const refreshCredentials = jest.fn(async () => ({
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.example.test/room/asset-6'
        }));
        const adapter = new CloudAdapter({
            assetId: 'asset-6',
            documentId: FONT_CORE_DOCUMENT_ID,
            refreshCredentials
        });
        adapter._directConnection = {
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.example.test/room/asset-6'
        };
        jest.spyOn(adapter, '_isBrowserOffline').mockReturnValue(true);

        await adapter._reconnectDirectConnection();
        expect(refreshCredentials).not.toHaveBeenCalled();
        adapter.disconnect();
    });

    test('#1339.7: splitYjsUpdate produces valid re-assemblable parts when splitting large updates across multiple parts', () => {
        const doc = new Y.Doc();
        const map = doc.getMap('m');
        doc.transact(() => {
            for (let i = 0; i < 40; i += 1) {
                map.set(`k${i}`, 'x'.repeat(200));
            }
        });
        const update = Y.encodeStateAsUpdate(doc);
        const parts = splitYjsUpdate(update, {
            targetBytes: 1200,
            maxBytes: 2000
        });
        expect(parts).not.toBeNull();
        expect(parts.length).toBeGreaterThan(2);
        for (const part of parts) {
            expect(part.byteLength).toBeLessThanOrEqual(2000);
        }
        const rebuilt = new Y.Doc();
        for (const part of parts) {
            Y.applyUpdate(rebuilt, part);
        }
        expect(rebuilt.getMap('m').toJSON()).toEqual(map.toJSON());
        doc.destroy();
        rebuilt.destroy();
    });

    test('#1339.8: _commitDurableTransactionDrop prunes in-memory queues synchronously and suppresses emit after disconnect; isWebSocketOpen works safely', async () => {
        let resolveAck;
        const wal = new CloudDurableWal();
        jest.spyOn(wal, 'acknowledgeMany').mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveAck = resolve;
                })
        );
        const onPending = jest.fn();
        const adapter = new CloudAdapter({
            assetId: 'asset-8',
            documentId: FONT_CORE_DOCUMENT_ID,
            wal,
            onPendingSyncCountChange: onPending
        });
        const packet = {
            update: new Uint8Array([1, 2]),
            collaborationMessage: makeEnvelope('tx-8'),
            clientTransactionId: 'tx-8'
        };
        adapter._transitionOutboundQueue({
            kind: 'sending',
            inFlight: [packet]
        });
        adapter._pendingOutboundPackets = [packet];
        adapter._seqByTransactionId.set('tx-8', 1);

        const dropPromise = adapter._commitDurableTransactionDrop(['tx-8']);
        // Synchronously pruned before IDB await completes:
        expect(adapter._currentInFlightPackets()).toHaveLength(0);
        expect(adapter._pendingOutboundPackets).toHaveLength(0);
        expect(adapter._seqByTransactionId.has('tx-8')).toBe(false);

        adapter.disconnect();
        onPending.mockClear();
        resolveAck();
        await dropPromise;
        // Must not emit pending count after disconnect:
        expect(onPending).not.toHaveBeenCalled();

        // isWebSocketOpen helper:
        expect(isWebSocketOpen(null)).toBe(false);
        expect(isWebSocketOpen({ readyState: 0 })).toBe(false);
        expect(isWebSocketOpen({ readyState: 1 })).toBe(true);
        expect(isWebSocketOpen({ readyState: 3 })).toBe(false);
        wal.close();
    });
});
