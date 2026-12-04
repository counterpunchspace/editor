/**
 * Mega-Round 12 cloud-collab audit regression tests (#924.1–#924.9).
 */
import * as Y from 'yjs';
import { CloudDurableWal } from '../js/cloud-durable-wal';
import { CloudAdapter } from '../js/cloud-adapter';
import { CloudLiveSession } from '../js/cloud-live-session';
import { WindowSync } from '../js/window-sync';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { applyCloudOwnedData } from '../js/filesystem-plugins/cloud-glyph-catalog';

function flushMicrotasks(ticks = 6) {
    let p = Promise.resolve();
    for (let i = 0; i < ticks; i += 1) {
        p = p.then(() => undefined);
    }
    return p;
}

describe('Mega-Round 12 cloud-collab audit fixes (#924)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('#924.1 CloudDurableWal closes in-flight IDB handle on close() and closes short-lived handle after post-close append', async () => {
        const originalIndexedDB = globalThis.indexedDB;
        try {
            let pendingRequest = null;
            const fakeDb1 = {
                close: jest.fn(),
                objectStoreNames: { contains: () => true }
            };
            const fakeDb2 = {
                close: jest.fn(),
                objectStoreNames: { contains: () => true },
                transaction: jest.fn(() => {
                    const tx = {
                        objectStore: () => ({ put: jest.fn() }),
                        oncomplete: null,
                        onerror: null,
                        onabort: null
                    };
                    queueMicrotask(() => tx.oncomplete?.());
                    return tx;
                })
            };
            let openCount = 0;
            globalThis.indexedDB = {
                open: jest.fn(() => {
                    openCount += 1;
                    if (openCount === 1) {
                        pendingRequest = { result: fakeDb1 };
                        return pendingRequest;
                    }
                    const req = { result: fakeDb2 };
                    queueMicrotask(() => req.onsuccess?.());
                    return req;
                })
            };

            const wal = new CloudDurableWal();
            const openPromise = wal._ensureDb();
            expect(pendingRequest).not.toBeNull();

            // Close while indexedDB.open is still pending: handle must close and not leak into (wal.dbState.kind === "open" ? wal.dbState.db : null).
            wal.close();
            pendingRequest.onsuccess();

            await expect(openPromise).rejects.toThrow('Cloud WAL is closed');
            expect(fakeDb1.close).toHaveBeenCalledTimes(1);
            expect(
                wal.dbState.kind === 'open' ? wal.dbState.db : null
            ).toBeNull();

            // A late append after close() still persists the edit and closes its temporary IDB handle.
            await wal.append({
                assetId: 'asset-m12-1',
                documentId: 'font-core',
                clientTransactionId: 'late-tx',
                updateBytes: new Uint8Array([1, 2]),
                createdAt: Date.now(),
                attempts: 0
            });
            expect(fakeDb2.close).toHaveBeenCalledTimes(1);
            expect(
                wal.dbState.kind === 'open' ? wal.dbState.db : null
            ).toBeNull();
        } finally {
            globalThis.indexedDB = originalIndexedDB;
        }
    });

    test('#924.2 CloudLiveSession._connectDocument does not cause unhandled rejection if connectWithCredentials emits error before throwing', async () => {
        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            jest.spyOn(
                CloudAdapter.prototype,
                'connectWithCredentials'
            ).mockImplementation(async function () {
                this._setStatus('error', 'early bootstrap failure');
                throw new Error('early bootstrap failure');
            });

            const session = new CloudLiveSession({
                assetId: 'asset-m12-2',
                websiteBaseUrl: 'https://example.test',
                token: 'header.eyJyb2xlIjoiZWRpdG9yIn0.sig',
                roomUrl: 'wss://rooms.example.test/room/asset-m12-2',
                bridge: {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                }
            });

            await expect(session.syncLiveDocumentIds([])).rejects.toThrow(
                'early bootstrap failure'
            );
            await flushMicrotasks(10);
            expect(unhandled).toEqual([]);
            session.disconnect();
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    test('#924.3 CloudAdapter._runPackSlots stops launching after fatal error, aborts immediately, and avoids mutating batch arrays', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-m12-3',
            websiteBaseUrl: 'https://example.test'
        });

        // 1. Fatal error stops launching remaining batches (beyond initial slots).
        const launched = [];
        const batches = Array.from({ length: 12 }, (_, i) => [i]);
        await expect(
            adapter._runPackSlots(
                batches,
                () => 1024,
                async (batch) => {
                    launched.push(batch[0]);
                    if (batch[0] === 0) {
                        throw new Error('403 forbidden');
                    }
                    await new Promise((r) => setTimeout(r, 20));
                    return batch[0];
                }
            )
        ).rejects.toThrow('403 forbidden');
        // Initial concurrency is 6; batches 6..11 must never launch after batch 0 fails fatally.
        expect(launched.length).toBeLessThanOrEqual(6);
        expect(launched).not.toContain(11);

        // 2. AbortSignal rejects immediately without waiting for hanging packs and prevents retries.
        const controller = new AbortController();
        const retryBatch = ['r0'];
        let retryCalls = 0;
        const abortPromise = adapter._runPackSlots(
            [retryBatch],
            () => 1024,
            async () => {
                retryCalls += 1;
                return new Promise((_resolve, reject) => {
                    controller.signal.addEventListener('abort', () => {
                        reject(new Error('503 service unavailable'));
                    });
                });
            },
            { signal: controller.signal }
        );
        controller.abort(new Error('user-cancelled'));
        await expect(abortPromise).rejects.toThrow('user-cancelled');
        await flushMicrotasks(6);
        expect(retryCalls).toBe(1);
        expect('packAttempts' in retryBatch).toBe(false);

        adapter.disconnect();
    });

    test('#924.4 CloudLiveSession._applyLiveDocumentIds exits cleanly when disconnected before/during connect', async () => {
        const onSocketsReady = jest.fn();
        const onConnectionStatus = jest.fn();
        let resolveDepsConnect;
        const connectSpy = jest
            .spyOn(CloudAdapter.prototype, 'connectWithCredentials')
            .mockImplementation(function () {
                if (this.documentId === 'font-core') {
                    this._setStatus('connected');
                    return Promise.resolve();
                }
                return new Promise((resolve) => {
                    resolveDepsConnect = resolve;
                });
            });

        const session = new CloudLiveSession({
            assetId: 'asset-m12-4',
            websiteBaseUrl: 'https://example.test',
            token: 'header.eyJyb2xlIjoiZWRpdG9yIn0.sig',
            roomUrl: 'wss://rooms.example.test/room/asset-m12-4',
            bridge: {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            },
            onSocketsReady,
            onConnectionStatus
        });

        // 1. Disconnecting while non-core shards are connecting must not fire onSocketsReady or ready barrier.
        const syncPromise = session.syncLiveDocumentIds([]);
        await flushMicrotasks(6);
        session.disconnect();
        resolveDepsConnect?.();
        await syncPromise;

        expect(onSocketsReady).not.toHaveBeenCalled();
        expect(onConnectionStatus).not.toHaveBeenCalledWith(
            'syncing',
            'Live catch-up after HTTP hydrate'
        );

        // 2. Subsequent syncLiveDocumentIds after disconnect is a no-op.
        const callsBefore = connectSpy.mock.calls.length;
        await session.syncLiveDocumentIds(['glyph:a']);
        expect(connectSpy.mock.calls.length).toBe(callsBefore);
        expect(onSocketsReady).not.toHaveBeenCalled();
    });

    test('#924.5 & #924.6 WindowSync clears inbound transfer buffers on timeout/destroy and guards _seedLinkedWorker after destroy', async () => {
        jest.useFakeTimers();
        const prevFontCompilation = window.fontCompilation;
        const prevWindowRole = window.windowRole;
        try {
            let resolveInit;
            const setReadySpy = jest.fn();
            const seedSpy = jest.fn();
            window.fontCompilation = {
                isInitialized: false,
                initialize: jest.fn(
                    () =>
                        new Promise((resolve) => {
                            resolveInit = resolve;
                        })
                ),
                setWorkerCacheDocumentReady: setReadySpy,
                trackWorkerDocumentSync: jest.fn((p) => {
                    p.catch(() => undefined);
                }),
                seedWorkerDocumentSet: seedSpy
            };
            window.windowRole = {
                sessionId: 'sess-m12',
                isMainWindow: () => false,
                isLinkedWindow: () => true
            };

            const bridge = {
                windowId: 'win-linked-1',
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };

            // 1. Timeout clears receiving seedDocuments, glyphCount, residency by transitioning to failed.
            const ws1 = new WindowSync(bridge, 'test-m12-timeout');
            ws1.requestFullState();
            ws1._acceptInboundTransfer('transfer-m12-1');
            ws1._rememberSnapshotDocuments([
                { documentId: 'glyph:a', state: new Uint8Array([1, 2, 3]) }
            ]);
            ws1._fullStateBootstrap.residency = {
                sparse: true,
                workingGlyphIds: ['a'],
                residentGlyphIds: ['a'],
                previewOnly: false
            };
            expect(ws1.fullStateBootstrapState.kind).toBe('receiving');
            expect(ws1.fullStateBootstrapState.seedDocuments).toHaveLength(1);
            expect(ws1.fullStateBootstrapState.glyphCount).toBe(1);
            jest.advanceTimersByTime(60_000);
            expect(ws1.fullStateBootstrapState.kind).toBe('failed');
            ws1.destroy();

            // 2. destroy() mid-_seedLinkedWorker prevents stale seed or setWorkerCacheDocumentReady(false).
            setReadySpy.mockClear();
            const ws2 = new WindowSync(bridge, 'test-m12-seed-destroy');
            ws2._fullStateBootstrap = {
                kind: 'receiving',
                transferId: 'transfer-m12-2',
                residency: null,
                seedDocuments: [
                    { documentId: 'font-core', bytes: new Uint8Array([4, 5]) }
                ],
                glyphCount: 0,
                resolve: null,
                reject: null,
                timer: null
            };
            ws2._seedLinkedWorker();
            ws2.destroy();
            expect(ws2.fullStateBootstrapState.kind).toBe('failed');
            resolveInit(false); // would have thrown and called setWorkerCacheDocumentReady(false)
            await flushMicrotasks(10);
            expect(seedSpy).not.toHaveBeenCalled();
            expect(setReadySpy).not.toHaveBeenCalled();
        } finally {
            window.fontCompilation = prevFontCompilation;
            window.windowRole = prevWindowRole;
        }
    });

    test('#924.7 CloudPlugin.connectToRoom does not attach a stale session if disconnected while fetching room token', async () => {
        const prevEngine = window.patchSyncEngine;
        try {
            const bridge = {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };
            window.patchSyncEngine = bridge;

            const plugin = new CloudPlugin();
            let resolveToken;
            jest.spyOn(plugin, '_fetchRoomToken').mockImplementation(
                () =>
                    new Promise((resolve) => {
                        resolveToken = resolve;
                    })
            );
            jest.spyOn(plugin, '_fetchAssetLimits').mockResolvedValue(null);
            const attachSpy = jest
                .spyOn(plugin, '_attachLiveSession')
                .mockResolvedValue(undefined);

            const connectPromise = plugin.connectToRoom('asset-m12-7');
            await flushMicrotasks(2);
            plugin.disconnectFromRoom();
            resolveToken({
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/room/asset-m12-7'
            });
            await connectPromise;

            expect(attachSpy).not.toHaveBeenCalled();
        } finally {
            window.patchSyncEngine = prevEngine;
        }
    });

    test('#924.8 WindowSync._serveHydrationRequest uses this._bridge instead of global window.patchSyncEngine', async () => {
        const prevEngine = window.patchSyncEngine;
        const prevWindowRole = window.windowRole;
        const prevFontManager = window.fontManager;
        try {
            window.windowRole = {
                sessionId: 'sess-m12-8',
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };
            const globalBridge = {
                refreshOwnedCatalogFromYDoc: jest.fn(),
                glyphDocumentIdForName: jest.fn(),
                hasResidentGlyphDocument: jest.fn()
            };
            window.patchSyncEngine = globalBridge;
            window.fontManager = {
                ensureSparseHydration: jest.fn(async () => ['A'])
            };

            const boundBridge = {
                windowId: 'win-main-8',
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                refreshOwnedCatalogFromYDoc: jest.fn(),
                glyphDocumentIdForName: jest.fn(() => 'glyph:id-a'),
                hasResidentGlyphDocument: jest.fn(() => true),
                getFontJsonSnapshot: jest.fn(() => ({
                    glyphs: [{ id: 'id-a', name: 'A' }]
                })),
                encodeDocumentState: jest.fn(() => new Uint8Array([1, 2]))
            };

            const ws = new WindowSync(boundBridge, 'test-m12-8');
            ws._serveHydrationRequest({
                type: 'hydration-request',
                requestId: 'req-1',
                glyphNames: ['A'],
                purpose: 'ui',
                windowId: 'win-linked-8',
                sessionId: 'sess-m12-8'
            });
            await ws._hydrationServeChain;

            expect(boundBridge.refreshOwnedCatalogFromYDoc).toHaveBeenCalled();
            expect(
                globalBridge.refreshOwnedCatalogFromYDoc
            ).not.toHaveBeenCalled();
            expect(globalBridge.glyphDocumentIdForName).not.toHaveBeenCalled();
            expect(
                globalBridge.hasResidentGlyphDocument
            ).not.toHaveBeenCalled();
            ws.destroy();
        } finally {
            window.patchSyncEngine = prevEngine;
            window.windowRole = prevWindowRole;
            window.fontManager = prevFontManager;
        }
    });

    test('#924.9c CloudLiveSession._scheduleReadyBarrierRetry deduplicates retry timer and clears on disconnect', () => {
        jest.useFakeTimers();
        const session = new CloudLiveSession({
            assetId: 'asset-m12-9',
            websiteBaseUrl: 'https://example.test',
            token: 'header.eyJyb2xlIjoiZWRpdG9yIn0.sig',
            roomUrl: 'wss://rooms.example.test/room/asset-m12-9',
            bridge: {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            }
        });
        const barrierSpy = jest
            .spyOn(session, '_runSessionReadyBarrier')
            .mockResolvedValue(undefined);

        session._scheduleReadyBarrierRetry('degraded', 0);
        const firstTimer =
            session.readyBarrierState.kind === 'retry-scheduled' &&
            session.readyBarrierState.mode === 'degraded'
                ? session.readyBarrierState.timer
                : null;
        expect(firstTimer).not.toBeNull();

        session._scheduleReadyBarrierRetry('degraded', 1);
        const secondTimer =
            session.readyBarrierState.kind === 'retry-scheduled' &&
            session.readyBarrierState.mode === 'degraded'
                ? session.readyBarrierState.timer
                : null;
        expect(secondTimer).not.toBeNull();
        expect(secondTimer).not.toBe(firstTimer);
        expect(session._timers.has(firstTimer)).toBe(false);
        expect(session._timers.has(secondTimer)).toBe(true);

        session.disconnect();
        expect(
            session.readyBarrierState.kind === 'retry-scheduled' &&
                session.readyBarrierState.mode === 'degraded'
                ? session.readyBarrierState.timer
                : null
        ).toBeNull();
        jest.advanceTimersByTime(120_000);
        expect(barrierSpy).not.toHaveBeenCalled();
    });

    test('Seed 14003 (#974): in-flight catch-up of deleted old shard before catalog tombstone does not clobber newly re-added same-name glyph', () => {
        const oldId = '4f6b08a0-9935-404d-8b9b-b302049ed7cf';
        const newId = '5f32fb29-2ea0-4968-9649-c2c258132e0b';
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'M1', name: 'Regular', location: { wght: 400 } }],
            glyphOrder: ['a', 'fuzz.renamed'],
            glyphs: [
                {
                    id: 'id-a',
                    name: 'a',
                    codepoints: [97],
                    layers: [
                        {
                            id: 'L1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                },
                {
                    id: oldId,
                    name: 'fuzz.renamed',
                    codepoints: [],
                    layers: [
                        {
                            id: 'L2',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 400,
                            shapes: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);

        const engine = new PatchSyncEngine('seed-14003');
        engine.initFromJson(fontJson);

        // Simulate peer editing oldId (width 436) then deleting oldId on a separate doc.
        const peerOldDoc = new Y.Doc();
        Y.applyUpdate(peerOldDoc, engine.encodeDocumentState(`glyph:${oldId}`));
        const svBeforeEdit = Y.encodeStateVector(peerOldDoc);
        peerOldDoc.transact(() => {
            const layers = peerOldDoc.getMap('glyph').get('layers');
            layers.get('L2').set('width', 436);
        });
        const widthUpdate = Y.encodeStateAsUpdate(peerOldDoc, svBeforeEdit);
        const svBeforeDelete = Y.encodeStateVector(peerOldDoc);
        peerOldDoc.transact(() => {
            const gmap = peerOldDoc.getMap('glyph');
            for (const key of [...gmap.keys()]) {
                gmap.delete(key);
            }
        });
        const deleteUpdate = Y.encodeStateAsUpdate(peerOldDoc, svBeforeDelete);
        peerOldDoc.destroy();

        // Park oldId as a dormant shard (as happens after 64+ live glyph docs)
        // so waking it during catch-up inserts it AFTER newId in _glyphShards.
        const oldBytes = engine.encodeDocumentState(`glyph:${oldId}`);
        const oldShard = engine._glyphShards.get(oldId);
        if (oldShard?.kind === 'live') {
            oldShard.doc.destroy();
        }
        engine._glyphShards.set(oldId, { kind: 'dormant', bytes: oldBytes });

        // Now simulate O2 locally re-adding fuzz.renamed under newId BEFORE oldId's
        // catalog tombstone arrives (so both oldId and newId are non-tombstoned in
        // glyphCatalog with name 'fuzz.renamed', while newId is live in _fontJson.glyphs).
        const newGlyph = {
            id: newId,
            name: 'fuzz.renamed',
            codepoints: [],
            layers: [
                {
                    id: 'L3',
                    master: { type: 'DefaultForMaster', master: 'M1' },
                    width: 600,
                    shapes: []
                }
            ]
        };
        const snap = engine.getFontJsonSnapshot();
        snap.glyphs = snap.glyphs.filter((g) => g.id !== oldId);
        snap.glyphs.push(newGlyph);
        snap.glyphCatalog[newId] = {
            glyphId: newId,
            name: 'fuzz.renamed',
            codepoints: [],
            latestGlyphRevision: '0',
            exported: true,
            deleted: false,
            generation: 0
        };
        const newDoc = new Y.Doc();
        newDoc.transact(() => {
            const gmap = newDoc.getMap('glyph');
            gmap.set('id', newId);
            gmap.set('name', 'fuzz.renamed');
            const layers = new Y.Map();
            const lmap = new Y.Map();
            lmap.set('id', 'L3');
            lmap.set('width', 600);
            layers.set('L3', lmap);
            gmap.set('layers', layers);
        });
        engine._glyphShards.set(newId, {
            kind: 'live',
            doc: newDoc,
            lastAccess: Date.now()
        });
        engine._glyphIdByName.set('fuzz.renamed', newId);
        engine._glyphNameById.set(newId, 'fuzz.renamed');
        engine._rebuildGlyphNameIndexFromDocs();
        expect(engine.glyphDocumentIdForName('fuzz.renamed')).toBe(
            `glyph:${newId}`
        );

        // In-flight catch-up for oldId delivers pre-delete width update, then delete update.
        engine.applyDocumentCatchUp(`glyph:${oldId}`, widthUpdate);
        engine.applyDocumentCatchUp(`glyph:${oldId}`, deleteUpdate);

        // Surviving newly re-added glyph must still be present in _fontJson.glyphs and indexed!
        const liveGlyphs = engine.getFontJsonSnapshot().glyphs;
        const found = liveGlyphs.find((g) => g.name === 'fuzz.renamed');
        expect(found).toBeDefined();
        expect(found.id).toBe(newId);
        expect(engine.glyphDocumentIdForName('fuzz.renamed')).toBe(
            `glyph:${newId}`
        );
        engine.destroy();
    });
});
