/**
 * Mega-Round 38 Collab / Network / Storage / WAL / Live-Session audit tests
 * (#1753.1, .2, .3, .4, .5, .6, .7, .8).
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import {
    catchUpCloudDocument,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import { CloudDurableWal } from '../js/cloud-durable-wal';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { cloudPluginCatchUpMethods } from '../js/filesystem-plugins/plugins/cloud-plugin-catch-up';
import {
    keepRowUntilSession,
    keptSessionRowCount,
    writeKeptRowsIntoSession
} from '../js/filesystem-plugins/plugins/cloud-plugin-session-rows';
import { collaborationMessageKey } from '../js/collaboration-message';
import { REQUIRED_CLOUD_COLLAB_CAPABILITIES } from '../js/filesystem-plugins/cloud-collab-capabilities';
import { COLLAB_PROTOCOL_VERSION } from '../js/generated/collab-protocol-limits';

function makeEnvelope(transactionId) {
    return {
        version: 1,
        transactionId,
        timestamp: Date.now(),
        source: 'local',
        windowId: 'win-1',
        label: 'Edit',
        summary: 'Edit',
        metadata: {
            historyItemId: transactionId,
            historyAction: 'commit',
            undoScope: 'glyph',
            changedGlyphNames: ['A'],
            changedLayerIds: [],
            workerReplayTargets: []
        },
        changes: []
    };
}

function makeBinaryFrame(type, logId, payload) {
    const out = new Uint8Array(16 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, type, false);
    view.setUint32(4, Math.floor(logId / 0x100000000), false);
    view.setUint32(8, logId >>> 0, false);
    view.setUint32(12, payload.byteLength, false);
    out.set(payload, 16);
    return out;
}

function makeTailRowPayload(chunkIndex, totalChunks, txId, blob) {
    const txBytes = new TextEncoder().encode(txId);
    const out = new Uint8Array(12 + txBytes.byteLength + blob.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, chunkIndex, false);
    view.setUint32(4, totalChunks, false);
    view.setUint32(8, txBytes.byteLength, false);
    out.set(txBytes, 12);
    out.set(blob, 12 + txBytes.byteLength);
    return out;
}

function wholeDocBytes(value = 'v1') {
    const doc = new Y.Doc();
    doc.getMap('m').set('k', value);
    return Y.encodeStateAsUpdate(doc);
}

describe('Mega-Round 38 collab audit fixes (#1753)', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = originalFetch;
        resetGlyphLogCursors();
        jest.restoreAllMocks();
    });

    describe('#1753.1 CloudLiveSession.disconnect() keeps _lifetimeAbort aborted and stops queued catchUpDocuments fetches', () => {
        test('targets queued beyond concurrency limit do not fire fetch after disconnect()', async () => {
            const fetchedUrls = [];
            globalThis.fetch = jest.fn(
                (url, init) =>
                    new Promise((resolve, reject) => {
                        fetchedUrls.push(String(url));
                        const onAbort = () =>
                            reject(
                                Object.assign(new Error('aborted'), {
                                    name: 'AbortError'
                                })
                            );
                        if (init?.signal?.aborted) {
                            onAbort();
                            return;
                        }
                        init?.signal?.addEventListener('abort', onAbort, {
                            once: true
                        });
                    })
            );

            const bridge = {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                beginDeferredAfterSync: jest.fn(),
                endDeferredAfterSync: jest.fn(),
                listGlyphRevisionTokens: () => [],
                hasResidentGlyphDocument: () => false,
                applyDocumentCatchUp: jest.fn(() => true)
            };
            const session = new CloudLiveSession({
                assetId: 'asset-m38-1',
                websiteBaseUrl: 'https://site.test',
                token: 'tok',
                roomUrl: 'wss://rooms.test/room/asset-m38-1',
                bridge
            });

            const targets = Array.from({ length: 10 }, (_, i) => `glyph:g${i}`);
            const catchUpPromise = session.catchUpDocuments(targets);

            // Wait for the first 4 concurrent fetches to start.
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(fetchedUrls.length).toBe(4);

            session.disconnect();
            expect(session._abortSignal.aborted).toBe(true);

            const result = await catchUpPromise;
            expect(result).toEqual([]);
            expect(fetchedUrls.length).toBe(4);
        });
    });

    describe('#1753.2 CloudAdapter resets _pendingPageCheckpointLogId across sync pages and reconnects', () => {
        test('stale binary type-1 checkpoint logId does not cause CloudProtocolError on later JSON-framed page', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-m38-2',
                websiteBaseUrl: 'https://site.test'
            });
            const applied = [];
            adapter._bridge = {
                applyFullState: jest.fn((bytes) => applied.push(bytes)),
                mergeRemoteUpdates: jest.fn(),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                advanceBroadcastLogCursor: jest.fn()
            };
            adapter._ws = {
                readyState: 1,
                send: jest.fn(),
                close: jest.fn()
            };
            adapter._appliedLogId = 50;

            // First binary page carries checkpoint logId = 500 and ends cleanly.
            const metaBytes = new TextEncoder().encode(
                JSON.stringify({
                    hasMore: false,
                    throughLogId: 500,
                    lastLogId: 500,
                    collaborationMessageHistory: []
                })
            );
            const f1 = makeBinaryFrame(1, 500, metaBytes);
            const f3 = makeBinaryFrame(3, 500, new Uint8Array(0));
            const combined = new Uint8Array(f1.length + f3.length);
            combined.set(f1, 0);
            combined.set(f3, f1.length);
            adapter._handleBinaryFrames(combined);
            expect(
                adapter.initialSyncState.kind === 'receiving-page'
                    ? adapter.initialSyncState.checkpointLogId
                    : 0
            ).toBe(0);

            // Simulate a reconnect where _appliedLogId was reset to 10, followed
            // by a JSON-framed sync-response (no binary type-1 frame) with row 11.
            adapter._abandonSocketState();
            adapter._appliedLogId = 10;
            adapter._pendingPageCheckpointLogId = 500;
            adapter._handleMessage(
                JSON.stringify({
                    type: 'sync-response',
                    framed: true,
                    hasMore: false,
                    throughLogId: 11,
                    collaborationMessageHistory: []
                })
            );
            expect(
                adapter.initialSyncState.kind === 'receiving-page'
                    ? adapter.initialSyncState.checkpointLogId
                    : 0
            ).toBe(0);

            const rowPayload = makeTailRowPayload(
                0,
                1,
                'tx-11',
                wholeDocBytes('row11')
            );
            const f2 = makeBinaryFrame(2, 11, rowPayload);
            const f3b = makeBinaryFrame(3, 11, new Uint8Array(0));
            const page2 = new Uint8Array(f2.length + f3b.length);
            page2.set(f2, 0);
            page2.set(f3b, f2.length);
            adapter._handleBinaryFrames(page2);

            expect(adapter.reconnectForbidden).toBe(false);
            expect(adapter._appliedLogId).toBe(11);
            expect(applied.length).toBe(1);
            adapter.disconnect();
        });
    });

    describe('#1753.3 CloudAdapter auth-ok seedRequired classifies transient vs terminal seed errors', () => {
        function setupAdapterForSeed(fetchImpl) {
            globalThis.fetch = fetchImpl;
            const statuses = [];
            const adapter = new CloudAdapter({
                assetId: 'asset-m38-3',
                websiteBaseUrl: 'https://site.test',
                onConnectionStatus: (status, detail) =>
                    statuses.push({ status, detail })
            });
            const socket = {
                readyState: 1,
                send: jest.fn(),
                close: jest.fn()
            };
            adapter._ws = socket;
            adapter._directConnection = {
                token: 'tok',
                roomUrl: 'wss://rooms.test/room/asset-m38-3'
            };
            adapter._bridge = {
                encodeBridgeState: () => wholeDocBytes('seed'),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };
            return { adapter, socket, statuses };
        }

        test('transient 503 during seedRequired closes without setting _terminalCloseDetail', async () => {
            const { adapter, socket } = setupAdapterForSeed(
                jest.fn(async () => ({
                    ok: false,
                    status: 503,
                    text: async () => 'Service Unavailable'
                }))
            );

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'c1',
                    roomSchemaVersion: COLLAB_PROTOCOL_VERSION,
                    capabilities: REQUIRED_CLOUD_COLLAB_CAPABILITIES,
                    seedRequired: true
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 25));

            expect(socket.close).toHaveBeenCalledWith(4000, 'http-seed-failed');
            expect(adapter._pendingTerminalCloseDetail).toBeNull();
            expect(adapter.status).toBe('connecting');
            expect(adapter.reconnectForbidden).toBe(false);
            adapter.disconnect();
        });

        test('size mismatch during seedRequired remains terminal (fail-closed)', async () => {
            const { adapter, socket } = setupAdapterForSeed(
                jest.fn(async () => ({
                    ok: true,
                    status: 200,
                    headers: new Headers({
                        'X-Snapshot-Bytes': '999999'
                    }),
                    json: async () => ({ checkpointLogId: 1 })
                }))
            );

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'c1',
                    roomSchemaVersion: COLLAB_PROTOCOL_VERSION,
                    capabilities: REQUIRED_CLOUD_COLLAB_CAPABILITIES,
                    seedRequired: true
                })
            );
            await new Promise((resolve) => setTimeout(resolve, 25));

            expect(socket.close).toHaveBeenCalledWith(4000, 'http-seed-failed');
            expect(adapter._pendingTerminalCloseDetail).toMatch(
                /size mismatch/
            );
            expect(adapter.status).toBe('error');
            adapter.disconnect();
        });
    });

    describe('#1753.4 stale-session catch-up completion drains _glyphCatchUpAgain on same bridge', () => {
        test('clears noteGlyphCatchUpPending and re-enqueues on replacement session', async () => {
            let resolveFirstBatch;
            const firstSession = {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments: jest.fn(
                    () =>
                        new Promise((resolve) => {
                            resolveFirstBatch = resolve;
                        })
                )
            };
            const secondSession = {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments: jest.fn(async () => ['glyph:g1'])
            };

            const pendingCalls = [];
            const bridge = {
                isDeletedGlyphDocument: () => false,
                hasResidentGlyphDocument: () => false,
                glyphHasCatchUpRevision: () => false,
                listGlyphRevisionTokens: () => [
                    { glyphId: 'g1', revision: 'rev-2' }
                ],
                noteGlyphCatchUpInFlight: jest.fn(),
                noteGlyphCatchUpPending: jest.fn((docId, pending) =>
                    pendingCalls.push([docId, pending])
                ),
                noteGlyphRevisionFetched: jest.fn(),
                glyphNameForId: () => 'A'
            };

            const host = {
                _liveSession: firstSession,
                _activeAssetId: 'asset-m38-4',
                _activeAssetSizeBridge: bridge,
                _seenGlyphRevisions: new Map(),
                _glyphRevisionSnapshotReady: true,
                _glyphCatchUpStates: new Map(),
                _glyphCatchUpInFlight: new Set(),
                _glyphCatchUpAgain: new Set(),
                _glyphCatchUpForceBody: new Set(),
                _glyphCatchUpAttempts: new Map(),
                _glyphCatchUpRetryIds: new Set(),
                _glyphCatchUpRetryTimer: null,
                _editingSubsetGlyphIdsForCatchUp: () => ['g1'],
                _glyphIdEligibleForCatchUp: () => true,
                _scheduleResidentClosureHydration: jest.fn(),
                _scheduleGlyphCatchUpRetry: jest.fn(),
                _enqueueGlyphCatchUp(ids, options, prefetched) {
                    return cloudPluginCatchUpMethods._enqueueGlyphCatchUp.call(
                        this,
                        ids,
                        options,
                        prefetched
                    );
                }
            };

            // Start first catch-up batch.
            host._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
            expect(firstSession.catchUpDocuments).toHaveBeenCalledTimes(1);

            // Second revision arrives while first batch is in flight -> marks again + pending.
            host._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
            expect(host._glyphCatchUpStates.get('glyph:g1')).toMatchObject({
                kind: 'in-flight',
                rerunAfter: true
            });
            expect(pendingCalls).toContainEqual(['glyph:g1', true]);

            // Session is replaced on the same bridge & assetId before first batch settles.
            host._liveSession = secondSession;
            resolveFirstBatch(['glyph:g1']);
            await new Promise((resolve) => setTimeout(resolve, 10));

            expect(
                host._glyphCatchUpStates.get('glyph:g1')?.rerunAfter
            ).toBeFalsy();
            expect(pendingCalls).toContainEqual(['glyph:g1', false]);
            expect(secondSession.catchUpDocuments).toHaveBeenCalledTimes(1);
        });
    });

    describe('#1753.5 CloudPlugin invalidates cached _eligibility on authStateChanged', () => {
        test('dispatching authStateChanged clears cached eligibility so next checkEligibility re-fetches', async () => {
            const plugin = new CloudPlugin({
                websiteBaseUrl: 'https://site.test'
            });
            plugin._ensureCloudUser = jest.fn(async () => ({ id: 'u1' }));

            let fetchCalls = 0;
            globalThis.fetch = jest.fn(async () => {
                fetchCalls += 1;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        cloudHostingEnabled: true,
                        maxFontsOwned: fetchCalls * 10,
                        snapshotRetentionDays: 30,
                        fontsOwnedCount: 0
                    })
                };
            });

            const first = await plugin.checkEligibility();
            expect(first.maxFontsOwned).toBe(10);
            expect(fetchCalls).toBe(1);

            // Cached before auth change.
            const cached = await plugin.checkEligibility();
            expect(cached.maxFontsOwned).toBe(10);
            expect(fetchCalls).toBe(1);

            // Auth state changes -> cached eligibility invalidated.
            window.dispatchEvent(
                new CustomEvent('authStateChanged', {
                    detail: { isAuthenticated: false }
                })
            );
            const refreshed = await plugin.checkEligibility();
            expect(refreshed.maxFontsOwned).toBe(20);
            expect(fetchCalls).toBe(2);
        });
    });

    describe('#1753.6 CloudDurableWal caches pendingCount and pendingCountFor accurately', () => {
        test('counts stay exact across append, acknowledgeMany, and peer drop', async () => {
            const wal = new CloudDurableWal();
            jest.spyOn(wal, '_putRowsWithRetry').mockResolvedValue(undefined);
            jest.spyOn(wal, '_deleteKeysWithRetry').mockResolvedValue(
                undefined
            );
            wal._lifecycle.loaded = true;

            expect(wal.pendingCount).toBe(0);
            expect(wal.pendingCountFor('font-core')).toBe(0);

            await wal.append({
                assetId: 'a1',
                documentId: 'font-core',
                clientTransactionId: 'tx-1',
                updateBytes: new Uint8Array([1, 2]),
                createdAt: 1,
                attempts: 0
            });
            await wal.append({
                assetId: 'a1',
                documentId: 'glyph:g1',
                clientTransactionId: 'tx-2',
                updateBytes: new Uint8Array([3, 4]),
                createdAt: 2,
                attempts: 0
            });
            await wal.append({
                assetId: 'a1',
                documentId: 'glyph:g1',
                clientTransactionId: 'tx-3',
                updateBytes: new Uint8Array([5, 6]),
                createdAt: 3,
                attempts: 0
            });

            expect(wal.pendingCount).toBe(3);
            expect(wal.pendingCountFor('font-core')).toBe(1);
            expect(wal.pendingCountFor('glyph:g1')).toBe(2);
            expect(wal.pendingCountFor('glyph:missing')).toBe(0);

            await wal.acknowledgeMany('a1', 'glyph:g1', ['tx-2']);
            expect(wal.pendingCount).toBe(2);
            expect(wal.pendingCountFor('font-core')).toBe(1);
            expect(wal.pendingCountFor('glyph:g1')).toBe(1);

            wal.close();
        });
    });

    describe('#1753.7 incremental dedupe in CloudAdapter & linear kept-row flush in cloud-plugin-session-rows', () => {
        test('CloudAdapter._enqueuePendingDurabilityMessages deduplicates and prunes keys cleanly', async () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-m38-7',
                websiteBaseUrl: 'https://site.test'
            });
            const e1 = makeEnvelope('tx-1');
            const e2 = makeEnvelope('tx-2');
            adapter._enqueuePendingDurabilityMessages([e1, e2, e1]);
            expect(adapter._pendingDurabilityMessages.length).toBe(2);

            adapter._enqueuePendingDurabilityMessages([e2]);
            expect(adapter._pendingDurabilityMessages.length).toBe(2);

            await adapter._commitDurableTransactionDrop([
                collaborationMessageKey(e1)
            ]);
            expect(adapter._pendingDurabilityMessages.length).toBe(1);
            expect(adapter._pendingDurabilityMessages[0].transactionId).toBe(
                'tx-2'
            );

            // Re-enqueueing tx-1 after drop succeeds because key set was pruned.
            adapter._enqueuePendingDurabilityMessages([e1]);
            expect(adapter._pendingDurabilityMessages.length).toBe(2);
            adapter.disconnect();
            expect(adapter._pendingDurabilityMessageKeys.size).toBe(0);
        });

        test('writeKeptRowsIntoSession preserves order and counts when flushing multiple rows', async () => {
            const owner = {};
            const order = [];
            const p1 = keepRowUntilSession(owner, {
                assetId: 'a1',
                documentId: 'font-core',
                write: async () => {
                    order.push('r1');
                    return true;
                }
            });
            const p2 = keepRowUntilSession(owner, {
                assetId: 'a2',
                documentId: 'font-core',
                write: async () => {
                    order.push('other');
                    return true;
                }
            });
            const p3 = keepRowUntilSession(owner, {
                assetId: 'a1',
                documentId: 'glyph:g1',
                write: async () => {
                    order.push('r3');
                    return true;
                }
            });

            expect(keptSessionRowCount(owner, 'a1')).toBe(2);
            await writeKeptRowsIntoSession(owner, {}, 'a1', {
                isCurrent: () => true,
                refused: jest.fn()
            });
            expect(await p1).toBe(true);
            expect(await p3).toBe(true);
            expect(order).toEqual(['r1', 'r3']);
            expect(keptSessionRowCount(owner, 'a1')).toBe(0);
            expect(keptSessionRowCount(owner, 'a2')).toBe(1);
            void p2;
        });
    });

    describe('#1753.8 auth error helper & single revision token scan on initial non-sparse snapshot', () => {
        test('catchUpCloudDocument throws 401 status error via shared throwIfRoomAuthError helper', async () => {
            globalThis.fetch = jest.fn(async () => ({
                ok: false,
                status: 401,
                headers: new Headers()
            }));
            await expect(
                catchUpCloudDocument({
                    bridge: { hasResidentGlyphDocument: () => false },
                    token: 'tok',
                    roomUrl: 'wss://rooms.test/room/asset-m38-8',
                    websiteBaseUrl: 'https://site.test',
                    assetId: 'asset-m38-8',
                    documentId: 'glyph:g1'
                })
            ).rejects.toMatchObject({
                status: 401,
                message: 'Live glyph catch-up failed (401) for glyph:g1'
            });
        });

        test('initial non-sparse glyph revision feed snapshot calls listGlyphRevisionTokens() once', () => {
            const plugin = new CloudPlugin({
                websiteBaseUrl: 'https://site.test'
            });
            let feedCallback = null;
            const listTokens = jest.fn(() => [
                { glyphId: 'g1', revision: 'rev-1' }
            ]);
            const bridge = {
                onCommittedChange: jest.fn(),
                offCommittedChange: jest.fn(),
                onCoreHydrated: jest.fn(),
                offCoreHydrated: jest.fn(),
                onGlyphRevisionFeed: jest.fn((cb) => {
                    feedCallback = cb;
                    return () => {};
                }),
                hasSparseWorkingSet: () => false,
                listGlyphRevisionTokens: listTokens,
                listLiveCatalogGlyphIds: () => [],
                hasResidentGlyphDocument: () => true,
                glyphHasCatchUpRevision: () => true,
                getEstimatedLiveEncodedBytes: () => 0
            };

            plugin._startTrackingActiveAssetSize('asset-m38-8', bridge);
            listTokens.mockClear();
            feedCallback(['g1'], { initial: true });

            expect(listTokens).toHaveBeenCalledTimes(1);
            plugin._stopTrackingActiveAssetSize();
        });
    });
});
