const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { deleteCloudAssetUntilComplete } = require('../js/cloud-delete-asset');
const { MissingEnvelopeError } = require('../js/cloud-adapter-outbox');
const {
    CloudDocumentSet,
    hydrateSparseGlyphsToFixedPoint
} = require('../js/filesystem-plugins/cloud-document-set');
const {
    keepRowUntilSession,
    keptSessionRowCount,
    writeKeptRowsIntoSession
} = require('../js/filesystem-plugins/plugins/cloud-plugin-session-rows');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

if (typeof AbortSignal.timeout !== 'function') {
    AbortSignal.timeout = () => new AbortController().signal;
}

function makeFakeJwt(role = 'owner', expMs = Date.now() + 600_000) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(JSON.stringify({ role, exp: expMs })).toString(
        'base64url'
    );
    return `${header}.${payload}.sig`;
}

describe('Mega-Round 29 collab/network/WAL/storage audit fixes (#1395)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('#1395.1: CloudLiveSession._applyLiveDocumentIds preserves write-access-lost error across glyph switches', async () => {
        const statuses = [];
        const bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            onDocumentLoaded: jest.fn(() => () => {}),
            layoutDocumentIds: () => [],
            retiredLayoutDocumentIds: () => []
        };
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeFakeJwt('viewer'),
            roomUrl: 'wss://rooms.example.test/room/asset-1',
            bridge,
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        try {
            const fakeAdapter = {
                status: 'connected',
                transferActivity: 'idle',
                disconnect: jest.fn(),
                clearVisibleRebaselineNeeded: jest.fn(),
                isTransportSynced: () => true,
                unacknowledgedOutboundPackets: () => []
            };
            session._transportStates.set('font-core', {
                kind: 'socket',
                adapter: fakeAdapter
            });
            session._transportStates.set('font-deps', {
                kind: 'socket',
                adapter: fakeAdapter
            });
            session._transportStates.set('glyph:g1', {
                kind: 'socket',
                adapter: fakeAdapter
            });
            session._desiredDocumentIds = new Set([
                'font-core',
                'font-deps',
                'glyph:g1'
            ]);
            session._readyOnce = true;
            session._reportedConnected = true;
            session._connectDocument = jest.fn(async (docId) => {
                session._transportStates.set(docId, {
                    kind: 'socket',
                    adapter: {
                        ...fakeAdapter,
                        disconnect: jest.fn()
                    }
                });
            });

            // Report write-access-lost kept edits error.
            session._reportKeptEdits(2);
            expect(session._getErrorEntry('write-access') !== undefined).toBe(
                true
            );
            expect(statuses[statuses.length - 1].status).toBe('error');

            // Navigate to a different glyph: must NOT clear write-access error.
            await session.syncLiveDocumentIds(['glyph:g2']);
            expect(session._getErrorEntry('write-access') !== undefined).toBe(
                true
            );
            expect(statuses[statuses.length - 1].status).toBe('error');
        } finally {
            session.disconnect();
        }
    });

    test('#1395.2: writeKeptRowsIntoSession re-keeps row when session closes mid-write instead of marking broken', async () => {
        const owner = {};
        let current = true;
        const refused = jest.fn();
        let rejectWrite;
        let attempts = 0;

        const rowPromise = keepRowUntilSession(owner, {
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            write: () => {
                attempts += 1;
                if (attempts === 1) {
                    return new Promise((_, reject) => {
                        rejectWrite = reject;
                    });
                }
                return Promise.resolve(true);
            }
        });

        const firstFlush = writeKeptRowsIntoSession(owner, {}, 'asset-1', {
            isCurrent: () => current,
            refused
        });

        // Wait a microtask so `row.write` is in flight, then close the session.
        await Promise.resolve();
        current = false;
        rejectWrite(new Error('Cloud WAL is closed'));
        await firstFlush;

        // Must NOT call refused, and row must remain kept for the next session.
        expect(refused).not.toHaveBeenCalled();
        expect(keptSessionRowCount(owner, 'asset-1')).toBe(1);

        // Next session replays the kept row and settles the promise.
        current = true;
        await writeKeptRowsIntoSession(owner, {}, 'asset-1', {
            isCurrent: () => current,
            refused
        });
        expect(await rowPromise).toBe(true);
        expect(keptSessionRowCount(owner, 'asset-1')).toBe(0);
        expect(refused).not.toHaveBeenCalled();
    });

    test('#1395.2: writeKeptRowsIntoSession still reports terminal refusals even if session closes', async () => {
        const owner = {};
        const refused = jest.fn();
        let current = true;
        let rejectWrite;

        keepRowUntilSession(owner, {
            assetId: 'asset-2',
            documentId: 'glyph:g2',
            write: () =>
                new Promise((_, reject) => {
                    rejectWrite = reject;
                })
        });

        const flush = writeKeptRowsIntoSession(owner, {}, 'asset-2', {
            isCurrent: () => current,
            refused
        });
        await Promise.resolve();
        current = false;
        rejectWrite(new MissingEnvelopeError('glyph:g2'));
        await flush;

        expect(refused).toHaveBeenCalledTimes(1);
        expect(refused.mock.calls[0][0]).toBe('glyph:g2');
        expect(keptSessionRowCount(owner, 'asset-2')).toBe(0);
    });

    test('#1395.3: CloudAdapter.disconnect closes owned WAL and clears buffers, but leaves shared WAL open', () => {
        const ownedAdapter = new CloudAdapter({
            assetId: 'asset-owned',
            websiteBaseUrl: 'https://example.test'
        });
        const ownedCloseSpy = jest.spyOn(ownedAdapter._wal, 'close');
        ownedAdapter._pendingDurabilityMessages = [{ transactionId: 't1' }];
        ownedAdapter._partedOutboundProgress.set('t1', 1);
        ownedAdapter._hydratedLogIds.set('font-core', 5);
        ownedAdapter._lastAppliedServerUpdate = new Uint8Array([1, 2]);
        ownedAdapter._glyphRevisionFeedState.pages = [
            { glyphId: 'g1', revision: 'r1' }
        ];
        ownedAdapter._seqByTransactionId.set('t1', 1);

        ownedAdapter.disconnect();
        expect(ownedCloseSpy).toHaveBeenCalledTimes(1);
        expect(ownedAdapter._pendingDurabilityMessages).toEqual([]);
        expect(ownedAdapter._partedOutboundProgress.size).toBe(0);
        expect(ownedAdapter._hydratedLogIds.size).toBe(0);
        expect(ownedAdapter._lastAppliedServerUpdate).toBeNull();
        expect(ownedAdapter.glyphRevisionFeedState.pages).toEqual([]);
        expect(ownedAdapter._seqByTransactionId.size).toBe(0);

        const sharedWal = new CloudDurableWal();
        const sharedCloseSpy = jest.spyOn(sharedWal, 'close');
        const sharedAdapter = new CloudAdapter({
            assetId: 'asset-shared',
            websiteBaseUrl: 'https://example.test',
            wal: sharedWal
        });
        sharedAdapter.disconnect();
        expect(sharedCloseSpy).not.toHaveBeenCalled();
        sharedWal.close();
    });

    test('#1395.4: _ensureSaveGrant, _refreshCompactStatus, _finalizePendingAsset, _abortPendingAsset, and deleteCloudAssetUntilComplete pass AbortSignals', async () => {
        const seenSignals = [];
        const fetchMock = jest.fn(async (_url, init) => {
            seenSignals.push(init?.signal ?? null);
            return {
                ok: true,
                status: 200,
                json: async () => ({ complete: true, grant: { id: 'g' } }),
                text: async () => ''
            };
        });
        const originalFetch = global.fetch;
        global.fetch = fetchMock;
        try {
            // 1. _ensureSaveGrant respects caller AbortSignal
            const adapter = new CloudAdapter({
                assetId: 'asset-sig',
                websiteBaseUrl: 'https://example.test'
            });
            const ac = new AbortController();
            ac.abort(new Error('cancelled'));
            await expect(
                adapter._ensureSaveGrant(10, ac.signal)
            ).rejects.toThrow('cancelled');

            await adapter._ensureSaveGrant(10, new AbortController().signal);

            // 2. _refreshCompactStatus attaches a signal
            adapter._directConnection = {
                token: makeFakeJwt(),
                roomUrl: 'wss://rooms.example.test/room/asset-sig'
            };
            adapter._applyStatusToLifecycle('connected');
            await adapter._refreshCompactStatus();
            adapter.disconnect();

            // 3. _finalizePendingAsset and _abortPendingAsset attach signals
            const plugin = new CloudPlugin({
                websiteBaseUrl: 'https://example.test'
            });
            await plugin._finalizePendingAsset('asset-sig', {
                shards: [],
                receipts: [
                    {
                        shardId: 'font-core',
                        checkpointObjectKey: 'k1',
                        checkpointSha256: 's1',
                        checkpointByteLength: 10,
                        checkpointLogId: 1
                    },
                    {
                        shardId: 'font-deps',
                        checkpointObjectKey: 'k2',
                        checkpointSha256: 's2',
                        checkpointByteLength: 10,
                        checkpointLogId: 1
                    }
                ],
                glyphCount: 1
            });
            await plugin._abortPendingAsset('asset-sig');

            // 4. deleteCloudAssetUntilComplete attaches a signal
            await deleteCloudAssetUntilComplete({
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-sig',
                fetchImpl: fetchMock
            });

            expect(seenSignals.length).toBe(5);
            for (const signal of seenSignals) {
                expect(signal).toBeTruthy();
                expect(typeof signal.aborted).toBe('boolean');
            }
        } finally {
            global.fetch = originalFetch;
        }
    });

    test('#1395.5: _drainGlyphSocketBeforeClose settles promptly when WAL is already empty or transport drops', () => {
        jest.useFakeTimers();
        const bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            onDocumentLoaded: jest.fn(() => () => {}),
            layoutDocumentIds: () => [],
            retiredLayoutDocumentIds: () => []
        };
        const session = new CloudLiveSession({
            assetId: 'asset-drain',
            websiteBaseUrl: 'https://example.test',
            token: makeFakeJwt(),
            roomUrl: 'wss://rooms.example.test/room/asset-drain',
            bridge
        });
        try {
            session._wal._lifecycle.loaded = true;
            let unacked = [{ clientTransactionId: 'tx1' }];
            let synced = true;
            const adapter = {
                disconnect: jest.fn(),
                isTransportSynced: () => synced,
                unacknowledgedOutboundPackets: () => unacked
            };
            session._transportStates.set('glyph:g1', {
                kind: 'socket',
                adapter: adapter
            });
            session._desiredDocumentIds.delete('glyph:g1');

            // Case A: WAL already has 0 pending rows, unacked clears on next tick.
            const draining = session._drainGlyphSocketBeforeClose(
                'glyph:g1',
                adapter
            );
            expect(draining).toBe(true);
            unacked = [];
            jest.advanceTimersByTime(10);
            expect(adapter.disconnect).toHaveBeenCalledTimes(1);
            expect(session.hasLiveDocument('glyph:g1')).toBe(false);

            // Case B: Transport drops mid-drain -> settles immediately instead of waiting 10s.
            unacked = [{ clientTransactionId: 'tx2' }];
            const adapter2 = {
                disconnect: jest.fn(),
                isTransportSynced: () => synced,
                unacknowledgedOutboundPackets: () => unacked
            };
            session._transportStates.set('glyph:g2', {
                kind: 'socket',
                adapter: adapter2
            });
            expect(
                session._drainGlyphSocketBeforeClose('glyph:g2', adapter2)
            ).toBe(true);
            synced = false;
            jest.advanceTimersByTime(10);
            expect(adapter2.disconnect).toHaveBeenCalledTimes(1);
            expect(session.hasLiveDocument('glyph:g2')).toBe(false);
        } finally {
            session.disconnect();
        }
    });

    test('#1395.6: hydrateSparseGlyphsToFixedPoint reuses prebuilt coreJson without re-running assembleFontJson', async () => {
        const docSet = new CloudDocumentSet();
        try {
            docSet.initFromFontJson({
                upm: 1000,
                masters: [{ id: 'm1', name: { en: 'Regular' } }],
                glyphOrder: ['A'],
                glyphs: [{ id: 'gA', name: 'A', layers: [] }]
            });
            const coreJson = docSet.assembleFontJson();
            const assembleSpy = jest.spyOn(docSet, 'assembleFontJson');

            await hydrateSparseGlyphsToFixedPoint({
                documentSet: docSet,
                coreJson,
                catalogIds: ['gA'],
                seedIds: ['gA'],
                layoutIds: [],
                previousWorkingIds: [],
                catalog: [{ glyphId: 'gA', name: 'A' }],
                fetchGlyphs: async () => new Map()
            });

            expect(assembleSpy).not.toHaveBeenCalled();
        } finally {
            docSet.destroy();
        }
    });

    test('#1395.7a: CloudDurableWal._probe uses fixed probe key and retries delete', async () => {
        const wal = new CloudDurableWal();
        try {
            const putSpy = jest
                .spyOn(wal, '_putRowsWithRetry')
                .mockResolvedValue(undefined);
            const deleteSpy = jest
                .spyOn(wal, '_deleteKeysWithRetry')
                .mockResolvedValue(undefined);

            await wal._probe();

            expect(putSpy).toHaveBeenCalledTimes(1);
            const [rows] = putSpy.mock.calls[0];
            expect(rows).toHaveLength(1);
            expect(rows[0].clientTransactionId).toBe('probe');
            expect(rows[0].key).toBe('__wal_probe__:wal-probe:probe');
            expect(deleteSpy).toHaveBeenCalledWith([
                '__wal_probe__:wal-probe:probe'
            ]);
        } finally {
            wal.close();
        }
    });

    test('#1395.8a: CloudPlugin._stopTrackingActiveAssetSize unsubscribes revision feed even without activeAssetSizeListener', () => {
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://example.test'
        });
        const unsub = jest.fn();
        plugin._glyphRevisionFeedUnsubscribe = unsub;
        plugin._activeAssetSizeListener = null;
        plugin._activeAssetSizeBridge = null;

        plugin._stopTrackingActiveAssetSize();

        expect(unsub).toHaveBeenCalledTimes(1);
        expect(plugin._glyphRevisionFeedUnsubscribe).toBeNull();
    });
});
