/**
 * Cycle 48 cloud-collab audit regression tests (CO-1..CO-6, FG-1, FG-2).
 */
import { CloudAdapter } from '../js/cloud-adapter';
import {
    CLOUD_ASSET_DELETED_MESSAGE,
    CLOUD_SUBSCRIPTION_LAPSED_CODE,
    CloudRoomTokenError,
    collectStaleResidentGlyphIds,
    fetchCloudRoomToken,
    isDeletedCloudCredentialError,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import { CloudDurableWal } from '../js/cloud-durable-wal';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';

function makeJwt(expSecondsFromNow = 300, role = 'editor', salt = '') {
    const header = Buffer.from(
        JSON.stringify({ alg: 'HS256', typ: 'JWT' })
    ).toString('base64url');
    const payload = Buffer.from(
        JSON.stringify({
            exp: Math.floor(Date.now() / 1000) + expSecondsFromNow,
            role,
            ...(salt ? { jti: salt } : {})
        })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

describe('Cycle 48 cloud-collab audit fixes', () => {
    const originalFetch = global.fetch;
    const originalWebSocket = global.WebSocket;
    const originalIndexedDB = global.indexedDB;

    afterEach(() => {
        delete window.__collabTrace;
        delete window.patchSyncEngine;
        delete window.fontManager;
        delete window.windowRole;
        resetGlyphLogCursors();
        global.fetch = originalFetch;
        global.WebSocket = originalWebSocket;
        global.indexedDB = originalIndexedDB;
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('CO-1: forced staleToken refresh joining an in-flight refresh that returns staleToken runs 1 bounded follow-up fetch', async () => {
        const token1 = makeJwt(300, 'editor', 't1');
        const token2 = makeJwt(300, 'editor', 't2');
        let resolveFirst;
        let calls = 0;
        const refreshCredentials = jest.fn(() => {
            calls += 1;
            if (calls === 1) {
                return new Promise((resolve) => {
                    resolveFirst = () =>
                        resolve({
                            token: token1,
                            roomUrl: 'wss://rooms.test/asset-1'
                        });
                });
            }
            return Promise.resolve({
                token: token2,
                roomUrl: 'wss://rooms.test/asset-1'
            });
        });

        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.test',
            token: token1,
            roomUrl: 'wss://rooms.test/asset-1',
            bridge: {},
            refreshCredentials
        });
        expect(session.credentialRefreshState.kind).toBe('idle');

        // Start a non-forced refresh that will return the stale token1.
        const firstRefresh = session._refreshCredentialsOnce();
        expect(session.credentialRefreshState.kind).toBe('refreshing');

        // Two forced callers with staleToken=token1 join while firstRefresh is in flight.
        const forcedA = session._refreshCredentialsOnce({
            force: true,
            staleToken: token1
        });
        const forcedB = session._refreshCredentialsOnce({
            force: true,
            staleToken: token1
        });
        expect(session.credentialRefreshState.staleTokens.has(token1)).toBe(
            true
        );

        resolveFirst();
        const [r1, rA, rB] = await Promise.all([
            firstRefresh,
            forcedA,
            forcedB
        ]);
        expect(r1).toBe(true);
        expect(rA).toBe(true);
        expect(rB).toBe(true);
        // Exactly 1 bounded follow-up fetch (2 total), shared by forcedA and forcedB.
        expect(refreshCredentials).toHaveBeenCalledTimes(2);
        expect(session._token).toBe(token2);
        expect(session.credentialRefreshState.kind).toBe('idle');
        expect(session.credentialRefreshState.fetchedAt).toBeGreaterThan(0);

        session.disconnect();
    });

    test('CO-1: CloudAdapter._reconnectDirectConnection keeps _staleAccessPending when forced refresh returns identical token', async () => {
        const staleToken = makeJwt(300, 'editor', 'same');
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.test',
            roomWorkerBaseUrl: 'wss://rooms.test',
            documentId: 'font-core',
            refreshCredentials: async () => ({
                token: staleToken,
                roomUrl: 'wss://rooms.test/asset-1'
            })
        });
        adapter._directConnection = {
            token: staleToken,
            roomUrl: 'wss://rooms.test/asset-1'
        };
        adapter._bridge = {};
        adapter._setStaleAccessPending(true);
        adapter._connectWithCredentials = jest
            .fn()
            .mockResolvedValue(undefined);

        await adapter._reconnectDirectConnection();
        expect(adapter.isStaleAccessPending).toBe(true);
        adapter.disconnect();
    });

    test('FG-2: resumeAfterSignIn stays signed-out on transient refresh failure, schedules bounded retry, and clears timer on disconnect', async () => {
        jest.useFakeTimers();
        const oldToken = makeJwt(300, 'editor', 'old');
        const freshToken = makeJwt(300, 'viewer', 'fresh');
        let attempt = 0;
        const refreshCredentials = jest.fn(async () => {
            attempt += 1;
            if (attempt === 1) {
                throw new Error('room-token request failed: 503 unavailable');
            }
            return {
                token: freshToken,
                roomUrl: 'wss://rooms.test/asset-1'
            };
        });
        const onReadOnly = jest.fn();
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.test',
            token: oldToken,
            roomUrl: 'wss://rooms.test/asset-1',
            bridge: {},
            refreshCredentials,
            onReadOnly
        });
        session._sessionLifecycle = { kind: 'signed-out' };
        const pumpSpy = jest.spyOn(session, '_pumpHttpPublishQueue');

        await session.resumeAfterSignIn();
        // Must NOT transition to active/writable or pump HTTP outbox with stale token.
        expect(session.sessionLifecycleState.kind).toBe('signed-out');
        expect(pumpSpy).not.toHaveBeenCalled();
        expect(
            session.sessionLifecycleState.kind === 'signed-out'
                ? (session.sessionLifecycleState.retryTimer ?? null)
                : null
        ).not.toBeNull();

        // Advance timers to trigger the scheduled retry, which now returns a viewer token.
        await jest.advanceTimersByTimeAsync(5000);
        expect(refreshCredentials).toHaveBeenCalledTimes(2);
        expect(session.sessionLifecycleState.kind).toBe('active');
        expect(onReadOnly).toHaveBeenCalled();

        // Also verify disconnect clears any pending retry timer cleanly.
        const session2 = new CloudLiveSession({
            assetId: 'asset-2',
            websiteBaseUrl: 'https://site.test',
            token: oldToken,
            roomUrl: 'wss://rooms.test/asset-2',
            bridge: {},
            refreshCredentials: jest
                .fn()
                .mockRejectedValue(
                    new Error('room-token request failed: 503 unavailable')
                )
        });
        session2._sessionLifecycle = { kind: 'signed-out' };
        await session2.resumeAfterSignIn();
        expect(
            session2.sessionLifecycleState.kind === 'signed-out'
                ? (session2.sessionLifecycleState.retryTimer ?? null)
                : null
        ).not.toBeNull();
        session2.disconnect();
        expect(
            session2.sessionLifecycleState.kind === 'signed-out'
                ? (session2.sessionLifecycleState.retryTimer ?? null)
                : null
        ).toBeNull();
        session.disconnect();
    });

    test('CO-2: CloudDurableWal.dbState promotes allowWhenClosed when append piggybacks on load open across close()', async () => {
        let openReq;
        const stored = new Map();
        let closeCalls = 0;
        const fakeDb = {
            close: () => {
                closeCalls += 1;
            },
            objectStoreNames: { contains: () => true },
            transaction: (_store, mode) => {
                const tx = {
                    oncomplete: null,
                    onerror: null,
                    onabort: null,
                    objectStore: () => ({
                        getAll: () => {
                            const req = {
                                result: [],
                                onsuccess: null,
                                onerror: null
                            };
                            queueMicrotask(() => req.onsuccess?.());
                            return req;
                        },
                        put: (row) => {
                            stored.set(row.key, row);
                        }
                    })
                };
                if (mode === 'readwrite') {
                    queueMicrotask(() => tx.oncomplete?.());
                }
                return tx;
            }
        };
        global.indexedDB = {
            open: () => {
                openReq = {
                    result: fakeDb,
                    onsuccess: null,
                    onerror: null,
                    onblocked: null,
                    onupgradeneeded: null
                };
                return openReq;
            }
        };

        const wal = new CloudDurableWal();
        expect(wal.dbState.kind).toBe('closed');

        // 1. load() initiates indexedDB.open with allowWhenClosed=false.
        const loadPromise = wal.load('asset-1');
        expect(wal.dbState.kind).toBe('opening');
        expect(wal.dbState.allowWhenClosed).toBe(false);

        // 2. append() piggybacks on the in-flight open and promotes allowWhenClosed=true.
        const appendPromise = wal.append({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-1',
            updateBytes: new Uint8Array([1, 2, 3]),
            attempts: 0,
            createdAt: Date.now()
        });
        expect(wal.dbState.kind).toBe('opening');
        expect(wal.dbState.allowWhenClosed).toBe(true);

        // 3. close() fires before indexedDB.open completes.
        wal.close();
        expect(wal.lifecycleState.kind).toBe('closed');
        expect(closeCalls).toBe(0);

        // 4. indexedDB.open completes: append() must still persist durably and close handle afterward.
        openReq.onsuccess();
        await Promise.all([loadPromise, appendPromise]);
        expect(stored.has('asset-1:glyph:g1:tx-1')).toBe(true);
        expect(closeCalls).toBe(1);
        expect(wal.dbState.kind).toBe('closed');
    });

    test('CO-3: CloudPlugin.catalogSyncState transitions idle -> draining -> idle and atomically aborts+bumps epoch on disconnect', async () => {
        const plugin = new CloudPlugin();
        expect(plugin.catalogSyncState.kind).toBe('idle');
        const initialEpoch = plugin.catalogSyncState.epoch;

        let resolveDrain;
        jest.spyOn(plugin, '_drainCatalogGlyphCount').mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveDrain = resolve;
                })
        );

        plugin._postCatalogGlyphCount('asset-1');
        expect(plugin.catalogSyncState.kind).toBe('draining');
        expect(plugin.catalogSyncState.assetId).toBe('asset-1');
        const drainController = plugin.catalogSyncState.controller;
        expect(drainController.signal.aborted).toBe(false);

        // Disconnect atomically aborts the controller, bumps epoch, and resets to idle.
        plugin._disconnectCurrent();
        expect(drainController.signal.aborted).toBe(true);
        expect(plugin.catalogSyncState.kind).toBe('idle');
        expect(plugin.catalogSyncState.epoch).toBe(initialEpoch + 1);
        expect(plugin.catalogSyncState.orphanState).toBeNull();
        expect(plugin.catalogSyncState.queuedTarget).toBeNull();

        resolveDrain();
        await Promise.resolve();
        expect(plugin.catalogSyncState.kind).toBe('idle');
    });

    test('CO-4: fetchCloudRoomToken parses grace/402 lapsed responses and forwards AbortSignal', async () => {
        const graceToken = makeJwt(300, 'owner', 'grace');
        let capturedSignal = null;
        global.fetch = jest.fn(async (_url, init) => {
            capturedSignal = init?.signal ?? null;
            return {
                ok: true,
                status: 200,
                text: async () =>
                    JSON.stringify({
                        token: graceToken,
                        roomUrl: 'wss://rooms.test/asset-1',
                        subscriptionLapse: {
                            state: 'grace',
                            message: 'Grace period ends soon.'
                        }
                    })
            };
        });

        const controller = new AbortController();
        const result = await fetchCloudRoomToken({
            websiteBaseUrl: 'https://site.test',
            assetId: 'asset-1',
            signal: controller.signal
        });
        expect(result.token).toBe(graceToken);
        expect(result.subscriptionLapse?.state).toBe('grace');
        expect(capturedSignal).not.toBeNull();

        // 402 subscription_lapsed throws CloudRoomTokenError with code and status.
        global.fetch = jest.fn(async () => ({
            ok: false,
            status: 402,
            text: async () =>
                JSON.stringify({
                    code: CLOUD_SUBSCRIPTION_LAPSED_CODE,
                    subscriptionLapse: {
                        state: 'lapsed',
                        message: 'Subscription ended.'
                    }
                })
        }));

        await expect(
            fetchCloudRoomToken({
                websiteBaseUrl: 'https://site.test',
                assetId: 'asset-1'
            })
        ).rejects.toMatchObject({
            name: 'CloudRoomTokenError',
            status: 402,
            code: CLOUD_SUBSCRIPTION_LAPSED_CODE,
            message: 'Subscription ended.'
        });
    });

    test('CO-5: collectStaleResidentGlyphIds skips listGlyphRevisionTokens when prefetchedTokenMap is passed and _enqueueGlyphCatchUp caches per microtask', () => {
        const listGlyphRevisionTokens = jest.fn(() => [
            { glyphId: 'g1', revision: 'rev-1' },
            { glyphId: 'g2', revision: 'rev-2' }
        ]);
        const bridge = {
            listGlyphRevisionTokens,
            listLiveGlyphDocumentIds: () => ['glyph:g1'],
            hasResidentGlyphDocument: (docId) => docId === 'glyph:g1',
            glyphHasCatchUpRevision: (_docId, rev) => rev === 'rev-2'
        };
        const prefetchedTokenMap = new Map([
            ['g1', 'rev-1'],
            ['g2', 'rev-2']
        ]);

        const stale = collectStaleResidentGlyphIds(bridge, {
            prefetchedTokenMap,
            residentOnly: true
        });
        expect(stale).toEqual(['g1']);
        expect(listGlyphRevisionTokens).not.toHaveBeenCalled();

        // _enqueueGlyphCatchUp reuses lookupGlyphRevisionToken across calls in the same microtask.
        const plugin = new CloudPlugin();
        plugin._activeAssetSizeBridge = {
            ...bridge,
            hasResidentGlyphDocument: () => true,
            glyphHasCatchUpRevision: () => false
        };
        plugin._liveSession = {
            hasSyncedLiveDocument: () => false,
            catchUpDocuments: jest.fn().mockResolvedValue([])
        };
        plugin._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
        plugin._enqueueGlyphCatchUp(['g2'], { includeUnloaded: true });
        expect(listGlyphRevisionTokens).toHaveBeenCalledTimes(1);
    });

    test('FG-1: deleted-asset 404 /room-token halts CloudLiveSession and CloudAdapter as terminal access-revoked', async () => {
        const err404 = new CloudRoomTokenError(
            'room-token request failed: 404 {"error":"Not found"}',
            { status: 404, body: '{"error":"Not found"}' }
        );
        expect(isDeletedCloudCredentialError(err404)).toBe(true);
        expect(
            isDeletedCloudCredentialError(
                new Error(CLOUD_ASSET_DELETED_MESSAGE)
            )
        ).toBe(true);
        expect(
            isDeletedCloudCredentialError(
                new Error('room-token request failed: 503 busy')
            )
        ).toBe(false);

        const session = new CloudLiveSession({
            assetId: 'asset-del',
            websiteBaseUrl: 'https://site.test',
            token: makeJwt(300, 'editor', 'del'),
            roomUrl: 'wss://rooms.test/asset-del',
            bridge: {},
            refreshCredentials: jest.fn().mockRejectedValue(err404)
        });
        await expect(
            session._refreshCredentialsOnce({ force: true })
        ).rejects.toThrow(err404);
        expect(session.sessionLifecycleState).toEqual({
            kind: 'access-revoked',
            detail: CLOUD_ASSET_DELETED_MESSAGE
        });
        session.disconnect();

        const adapter = new CloudAdapter({
            assetId: 'asset-del',
            websiteBaseUrl: 'https://site.test',
            documentId: 'font-core',
            refreshCredentials: async () => {
                throw new Error('room-token request failed: 404 Not found');
            }
        });
        adapter._directConnection = {
            token: 't',
            roomUrl: 'wss://rooms.test/room/asset-del'
        };
        adapter._bridge = {
            encodeBridgeState: jest.fn(),
            applyYDocUpdateSilent: jest.fn()
        };
        await adapter._reconnectDirectConnection();
        expect(adapter.connectionLifecycleState).toEqual({
            kind: 'stopped',
            reason: 'access-revoked',
            detail: CLOUD_ASSET_DELETED_MESSAGE
        });
        adapter.disconnect();
    });

    test('deleted+empty glyph skip clears awaited revision pin via noteGlyphRevisionFetched', () => {
        const noteGlyphRevisionFetched = jest.fn();
        const catchUpDocuments = jest.fn().mockResolvedValue([]);
        const plugin = new CloudPlugin();
        plugin._activeAssetSizeBridge = {
            isDeletedGlyphDocument: (docId) => docId === 'glyph:g-del',
            hasResidentGlyphDocument: (docId) => docId === 'glyph:g-del',
            isEmptyGlyphDocument: (docId) => docId === 'glyph:g-del',
            noteGlyphRevisionFetched,
            listGlyphRevisionTokens: () => [
                { glyphId: 'g-del', revision: 'rev-pre-tombstone' }
            ]
        };
        plugin._liveSession = {
            hasSyncedLiveDocument: () => false,
            catchUpDocuments
        };

        plugin._enqueueGlyphCatchUp(['g-del'], { includeUnloaded: true });
        expect(catchUpDocuments).not.toHaveBeenCalled();
        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith(
            'g-del',
            'rev-pre-tombstone',
            { applied: false }
        );
    });
});
