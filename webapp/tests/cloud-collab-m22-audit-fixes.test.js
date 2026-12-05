const Y = require('yjs');
const { collaborationMessageKey } = require('../js/collaboration-message');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { CloudAdapter } = require('../js/cloud-adapter');
const { applyUnsentRowsInOrder } = require('../js/cloud-adapter-wal-restore');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

function makeEnvelope(id, summary = 'edit') {
    return {
        version: 1,
        transactionId: id,
        source: 'test',
        metadata: { summary, source: 'test' },
        changes: [
            {
                op: 'replace',
                path: ['glyphs', 'A', 'layers', 0, 'width'],
                newValue: 500
            }
        ]
    };
}

describe('Mega-Round 22 cloud collab audit fixes (#1219)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('#1219.1: stageHeldUpdate marks heldStaged before wal.append emits onChange, and releases on non-persist error', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            token: 'tok',
            roomUrl: 'wss://rooms.example/room/asset-1',
            websiteBaseUrl: 'https://example.test',
            bridge: {}
        });
        const wal = session._wal;
        wal._lifecycle.loaded = true;
        wal._transitionLifecycle({ kind: 'ready', loaded: wal.isLoaded });
        let seenHeldDuringOnChange = null;
        let seenReplayableCountDuringOnChange = null;

        const env1 = makeEnvelope('tx-staged-1');
        const txKey1 = collaborationMessageKey(env1);
        wal._putRowsWithRetry = jest.fn(async () => undefined);
        wal.onChange(() => {
            seenHeldDuringOnChange = wal.isHeldStaged({
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: txKey1
            });
            seenReplayableCountDuringOnChange = wal.replayableRecords().length;
        });

        await session.stageHeldUpdate(
            new Uint8Array([1, 2, 3]),
            env1,
            'font-core'
        );

        expect(seenHeldDuringOnChange).toBe(true);
        expect(seenReplayableCountDuringOnChange).toBe(0);

        // Non-CloudWalPersistError releases holdStaged.
        const session2 = new CloudLiveSession({
            assetId: 'asset-1',
            token: 'tok',
            roomUrl: 'wss://rooms.example/room/asset-1',
            websiteBaseUrl: 'https://example.test',
            bridge: {}
        });
        const wal2 = session2._wal;
        wal2._lifecycle.loaded = true;
        wal2._transitionLifecycle({ kind: 'ready', loaded: wal2.isLoaded });
        wal2.append = jest.fn(async () => {
            throw new TypeError('unexpected failure');
        });
        const env2 = makeEnvelope('tx-staged-fail');
        const txKey2 = collaborationMessageKey(env2);

        await expect(
            session2.stageHeldUpdate(new Uint8Array([4, 5]), env2, 'font-core')
        ).rejects.toThrow('unexpected failure');

        expect(
            wal2.isHeldStaged({
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: txKey2
            })
        ).toBe(false);

        session.disconnect();
        session2.disconnect();
    });

    test('#1219.2: superseded _openAssetInternal bails out without mutating _activeAssetId or dispatching fontLoaded', async () => {
        const plugin = new CloudPlugin();
        let resolveToken;
        plugin._ensureCloudUser = jest.fn(async () => ({ id: 'u1' }));
        plugin._ensureCloudSizePolicy = jest.fn(async () => null);
        plugin._fetchAssetLimits = jest.fn(async () => null);
        plugin._fetchRoomToken = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveToken = resolve;
                })
        );
        const fontLoadedSpy = jest.fn();
        window.addEventListener('fontLoaded', fontLoadedSpy);
        try {
            const openPromise = plugin.openAsset('asset-stale');
            // Wait until _fetchRoomToken is awaiting.
            await Promise.resolve();
            await Promise.resolve();
            // Supersede via disconnect (e.g. another open or local font load).
            plugin._disconnectCurrent();
            resolveToken({
                token: 'tok',
                roomUrl: 'wss://rooms.example/room/asset-stale'
            });
            await openPromise;
            expect(plugin._activeAssetId).toBeNull();
            expect(fontLoadedSpy).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('fontLoaded', fontLoadedSpy);
        }
    });

    test('#1219.3: CloudDurableWal.load respects close() mid-read, reflects _pendingDeletes in health, and filters _ackedKeys', async () => {
        const wal = new CloudDurableWal();
        let resolveDb;
        const fakeDb = {
            close: jest.fn(),
            transaction: jest.fn(() => {
                const req = {};
                setTimeout(() => {
                    req.result = [
                        {
                            key: 'a1:font-core:tx-acked',
                            assetId: 'a1',
                            documentId: 'font-core',
                            clientTransactionId: 'tx-acked',
                            updateBytes: new Uint8Array([1, 2]),
                            createdAt: 1,
                            attempts: 0
                        },
                        {
                            key: 'a1:font-core:tx-live',
                            assetId: 'a1',
                            documentId: 'font-core',
                            clientTransactionId: 'tx-live',
                            updateBytes: new Uint8Array([3, 4]),
                            createdAt: 2,
                            attempts: 0
                        }
                    ];
                    req.onsuccess?.();
                }, 0);
                return { objectStore: () => ({ getAll: () => req }) };
            })
        };
        const origIDB = globalThis.indexedDB;
        globalThis.indexedDB = { open: jest.fn() };
        try {
            wal._ensureDb = jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveDb = resolve;
                    })
            );
            const loadPromise = wal.load('a1');
            wal.close();
            resolveDb(fakeDb);
            const loadedClosed = await loadPromise;
            expect(loadedClosed).toEqual([]);
            expect(wal.isLoaded).toBe(false);

            // Now test active WAL with _ackedKeys and _pendingDeletes.
            const wal2 = new CloudDurableWal();
            wal2._ensureDb = jest.fn(async () => fakeDb);
            wal2._ackedKeys.add('a1:font-core:tx-acked');
            wal2._pendingDeletes.add('a1:font-core:tx-acked');
            const loaded = await wal2.load('a1');
            expect(loaded.map((r) => r.clientTransactionId)).toEqual([
                'tx-live'
            ]);
            expect(wal2.health).toBe('unavailable');
            wal2.close();
        } finally {
            globalThis.indexedDB = origIDB;
        }
    });

    test('#1219.4: non-framed sync-response stops applying updates after first _applyServerState failure', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        const applySpy = jest
            .spyOn(adapter, '_applyServerState')
            .mockReturnValue(false);
        jest.spyOn(adapter, '_armInitialSyncTimeout').mockImplementation(
            () => {}
        );
        jest.spyOn(adapter, '_flushHeldParts').mockReturnValue(true);

        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                updates: ['AQID', 'BAUG', 'BwgJ'],
                throughLogId: 3
            })
        );

        expect(applySpy).toHaveBeenCalledTimes(1);
        adapter.disconnect();
    });

    test('#1219.5: _syncGlyphCatchUpFromCommittedChange skips unrelated font-core edits and preserves glyphOrder/glyphCatalog', () => {
        const plugin = new CloudPlugin();
        plugin._glyphRevisionSnapshotReady = true;
        const catchUpSpy = jest
            .spyOn(plugin, '_catchUpFromCoreRevisionMap')
            .mockImplementation(() => {});

        // Unrelated font-core metadata edit -> skipped.
        plugin._syncGlyphCatchUpFromCommittedChange(
            [{ op: 'replace', path: ['names', 'family_name'], newValue: 'X' }],
            { origin: 'remote', documentId: 'font-core' }
        );
        expect(catchUpSpy).not.toHaveBeenCalled();

        // Top-level glyphOrder change -> still runs.
        plugin._syncGlyphCatchUpFromCommittedChange(
            [{ op: 'replace', path: ['glyphOrder'], newValue: ['A', 'B'] }],
            { origin: 'remote', documentId: 'font-core' }
        );
        expect(catchUpSpy).toHaveBeenCalledTimes(1);
    });

    test('#1219.6: replayableRecords({ documentId }) filters per document and applyUnsentRowsInOrder skips integrated rows', () => {
        const wal = new CloudDurableWal();
        wal._records.set('a:font-core:t1', {
            assetId: 'a',
            documentId: 'font-core',
            clientTransactionId: 't1',
            updateBytes: new Uint8Array([1]),
            createdAt: 1,
            attempts: 0,
            state: 'applied'
        });
        wal._records.set('a:glyph:g1:t2', {
            assetId: 'a',
            documentId: 'glyph:g1',
            clientTransactionId: 't2',
            updateBytes: new Uint8Array([2]),
            createdAt: 2,
            attempts: 0,
            state: 'applied'
        });
        const coreOnly = wal.replayableRecords({ documentId: 'font-core' });
        expect(coreOnly.map((r) => r.clientTransactionId)).toEqual(['t1']);

        // applyUnsentRowsInOrder skips already-integrated updates cleanly.
        const doc = new Y.Doc();
        const updates = [];
        doc.on('update', (u) => updates.push(u));
        doc.getMap('m').set('k1', 1);
        doc.getMap('m').set('k2', 2);

        const res = applyUnsentRowsInOrder(updates, {
            documentId: 'glyph:g1',
            doc: () => doc,
            update: (u) => u,
            apply: () => {
                throw new Error('should not apply already integrated row');
            }
        });
        expect(res.skipped).toHaveLength(2);
        expect(res.applied).toHaveLength(0);
        expect(res.waiting).toHaveLength(0);
    });

    test('#1219.7: waitForLayoutRoomsStored polls layout rooms concurrently', async () => {
        const origFetch = globalThis.fetch;
        const inFlightUrls = [];
        let maxConcurrent = 0;
        let currentConcurrent = 0;
        const resolvers = [];
        globalThis.fetch = jest.fn((url) => {
            inFlightUrls.push(String(url));
            currentConcurrent += 1;
            maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
            return new Promise((resolve) => {
                resolvers.push(() => {
                    currentConcurrent -= 1;
                    resolve({
                        ok: true,
                        status: 200,
                        arrayBuffer: async () =>
                            new Uint8Array([1, 2, 3, 4]).buffer
                    });
                });
            });
        });
        try {
            const session = new CloudLiveSession({
                assetId: 'asset-1',
                token: 'tok',
                roomUrl: 'wss://rooms.example/room/asset-1',
                websiteBaseUrl: 'https://example.test',
                bridge: {
                    layoutDocumentIds: () => [
                        'features',
                        'catalog:0',
                        'kerning:0'
                    ],
                    encodeDocumentState: () => new Uint8Array([1, 2, 3, 4])
                }
            });
            const waitPromise = session.waitForLayoutRoomsStored(5000);
            await Promise.resolve();
            await Promise.resolve();
            expect(maxConcurrent).toBe(3);
            for (const r of resolvers) r();
            await waitPromise;
            session.disconnect();
        } finally {
            globalThis.fetch = origFetch;
        }
    });

    test('#1219.8: _enqueueCatalogProjection uses Sets and applies latest-op-wins across deferred batches', () => {
        const plugin = new CloudPlugin();
        plugin._catalogProjection = { kind: 'flushing', pending: null }; // hold flush to inspect queue
        plugin._enqueueCatalogProjection({
            catalogDirty: true,
            catalogFullRebuild: false,
            deletedGlyphIds: ['g1', 'g2'],
            catalogGlyphs: ['A', 'B'],
            addedGlyphIds: { C: 'g3' },
            addedGlyphRecords: { g3: { id: 'g3', name: 'C' } },
            depsGlyphs: new Set(['A'])
        });
        plugin._enqueueCatalogProjection({
            catalogDirty: true,
            catalogFullRebuild: false,
            deletedGlyphIds: ['g2', 'g3'],
            catalogGlyphs: ['B', 'D'],
            addedGlyphIds: { A: 'g1' },
            addedGlyphRecords: { g1: { id: 'g1', name: 'A' } },
            depsGlyphs: new Set(['D'])
        });

        const pending = plugin.catalogProjectionState.pending;
        expect(pending.deletedGlyphIds).toBeInstanceOf(Set);
        expect(pending.catalogGlyphs).toBeInstanceOf(Set);
        expect([...pending.deletedGlyphIds].sort()).toEqual(['g2', 'g3']);
        expect([...pending.catalogGlyphs].sort()).toEqual(['A', 'B', 'D']);
        expect(pending.addedGlyphIds).toEqual({ A: 'g1' });
        expect(pending.addedGlyphRecords).toEqual({
            g1: { id: 'g1', name: 'A' }
        });
    });
});
