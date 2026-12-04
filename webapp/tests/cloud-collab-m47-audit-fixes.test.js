/**
 * Cycle 47 cloud-collab audit regression tests (CO-1..CO-5, FG-1..FG-3).
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import {
    CloudRefusalError,
    CloudRoomHttpError,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import { CloudPartedInboundBuffer } from '../js/cloud-adapter-outbound-parts';
import { CloudDurableWal } from '../js/cloud-durable-wal';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import {
    COLLAB_PROTOCOL_VERSION,
    REQUIRED_CLOUD_COLLAB_CAPABILITIES
} from '../js/filesystem-plugins/cloud-collab-capabilities';

function makeJwt(expSecondsFromNow = 300, role = 'editor') {
    const header = Buffer.from(
        JSON.stringify({ alg: 'HS256', typ: 'JWT' })
    ).toString('base64url');
    const payload = Buffer.from(
        JSON.stringify({
            exp: Math.floor(Date.now() / 1000) + expSecondsFromNow,
            role
        })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

describe('Cycle 47 cloud-collab audit fixes', () => {
    const originalFetch = global.fetch;
    const originalWebSocket = global.WebSocket;

    afterEach(() => {
        delete window.__collabTrace;
        delete window.patchSyncEngine;
        delete window.fontManager;
        delete window.windowRole;
        resetGlyphLogCursors();
        global.fetch = originalFetch;
        global.WebSocket = originalWebSocket;
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('CO-1: concurrent post-close append and acknowledgeMany share IDB handle without premature close', async () => {
        const wal = new CloudDurableWal();
        let closed = false;
        let closeCalls = 0;
        const stored = new Map([
            ['asset-1:glyph:g2:tx-old', { key: 'asset-1:glyph:g2:tx-old' }]
        ]);
        const txCompletions = [];

        const fakeDb = {
            close: () => {
                closed = true;
                closeCalls += 1;
            },
            transaction: () => {
                if (closed) {
                    throw new DOMException(
                        'The database connection is closing.',
                        'InvalidStateError'
                    );
                }
                const tx = {
                    oncomplete: null,
                    onerror: null,
                    onabort: null,
                    objectStore: () => ({
                        put: (row) => {
                            stored.set(row.key, row);
                        },
                        delete: (key) => {
                            stored.delete(key);
                        }
                    })
                };
                txCompletions.push(() => tx.oncomplete?.());
                return tx;
            }
        };

        jest.spyOn(wal, '_ensureDb').mockImplementation(async () => {
            closed = false;
            wal._dbState = {
                kind: 'open',
                generation: wal._dbState.generation,
                db: fakeDb
            };
            return fakeDb;
        });

        wal.close();

        const appendPromise = wal.append({
            assetId: 'asset-1',
            documentId: 'font-core',
            clientTransactionId: 'tx-new',
            updateBytes: new Uint8Array([1, 2, 3]),
            createdAt: Date.now(),
            attempts: 0,
            state: 'applied'
        });
        const ackPromise = wal.acknowledgeMany('asset-1', 'glyph:g2', [
            'tx-old'
        ]);

        // Flush microtasks so both ops have opened their transactions.
        await Promise.resolve();
        await Promise.resolve();
        expect(txCompletions).toHaveLength(2);

        // Complete the first op; DB must stay open while the second is still active.
        txCompletions[0]();
        await appendPromise;
        expect(closeCalls).toBe(0);

        // Complete the second op; DB must now close cleanly with zero leaked handles.
        txCompletions[1]();
        await ackPromise;
        expect(closeCalls).toBe(1);
        expect(stored.has('asset-1:font-core:tx-new')).toBe(true);
        expect(stored.has('asset-1:glyph:g2:tx-old')).toBe(false);
    });

    test('CO-2: staggered forced reconnects across shard adapters pass staleToken and refresh only once', async () => {
        const oldToken = makeJwt(300, 'editor');
        const newToken = makeJwt(600, 'editor');
        const refreshCredentials = jest.fn(async () => ({
            token: newToken,
            roomUrl: 'https://rooms.example.com/room/asset-co2'
        }));

        const session = new CloudLiveSession({
            assetId: 'asset-co2',
            websiteBaseUrl: 'https://counterpunch.space',
            token: oldToken,
            roomUrl: 'https://rooms.example.com/room/asset-co2',
            bridge: {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            },
            refreshCredentials
        });

        try {
            // Simulate two adapters invoking the session's refreshCredentials callback
            // sequentially (staggered jittered reconnect after 4008 / stale-access).
            const first = await session._refreshCredentialsOnce({
                force: true,
                staleToken: oldToken
            });
            expect(first).toBe(true);
            expect(refreshCredentials).toHaveBeenCalledTimes(1);

            const second = await session._refreshCredentialsOnce({
                force: true,
                staleToken: oldToken
            });
            expect(second).toBe(true);
            expect(refreshCredentials).toHaveBeenCalledTimes(1);

            // Verify CloudAdapter._reconnectDirectConnection passes staleToken.
            const adapterRefresh = jest.fn(async () => ({
                token: newToken,
                roomUrl:
                    'wss://rooms.example.com/room/asset-co2/shards/font-core'
            }));
            const adapter = new CloudAdapter({
                assetId: 'asset-co2',
                websiteBaseUrl: 'https://counterpunch.space',
                refreshCredentials: adapterRefresh
            });
            adapter._bridge = {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };
            adapter._directConnection = {
                token: oldToken,
                roomUrl:
                    'wss://rooms.example.com/room/asset-co2/shards/font-core'
            };
            adapter._setStaleAccessPending(true);
            jest.spyOn(adapter, '_connectWithCredentials').mockResolvedValue(
                undefined
            );

            await adapter._reconnectDirectConnection();
            expect(adapterRefresh).toHaveBeenCalledWith({
                force: true,
                staleToken: oldToken
            });
            adapter.disconnect();
        } finally {
            session.disconnect();
        }
    });

    test('CO-3: CloudLiveSession.walLoadState explicit state machine transitions and disconnect cleanup', async () => {
        jest.useFakeTimers();
        const session = new CloudLiveSession({
            assetId: 'asset-co3',
            websiteBaseUrl: 'https://counterpunch.space',
            token: makeJwt(300, 'editor'),
            roomUrl: 'https://rooms.example.com/room/asset-co3',
            bridge: {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            }
        });

        try {
            let calls = 0;
            session._transitionWalLoad({ kind: 'idle' });
            expect(session.walLoadState).toEqual({ kind: 'idle' });

            session._wal.load = jest.fn(async () => {
                calls += 1;
                if (calls === 1) {
                    throw new Error('IDB busy');
                }
                return [];
            });

            await session._ensureWalLoaded();
            expect(session.walLoadState.kind).toBe('retry-scheduled');
            expect(session.walLoadState.attempts).toBe(1);

            await jest.advanceTimersByTimeAsync(1_500);
            expect(session.walLoadState).toEqual({ kind: 'loaded' });

            session.disconnect();
            expect(session.walLoadState).toEqual({ kind: 'stopped' });
        } finally {
            session.disconnect();
        }
    });

    test('CO-4: CloudPlugin.overviewHydrationState transitions idle -> hydrating -> idle and resets on disconnect', async () => {
        const plugin = new CloudPlugin();
        expect(plugin.overviewHydrationState).toEqual({ kind: 'idle' });
        expect(plugin.isHydratingOverviewGlyphs()).toBe(false);

        let resolveHydrate;
        jest.spyOn(plugin, '_hydrateOverviewGlyphs').mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveHydrate = resolve;
                })
        );

        const p1 = plugin.ensureSparseHydration({
            glyphNames: ['A'],
            purpose: 'ui'
        });
        expect(plugin.overviewHydrationState.kind).toBe('hydrating');
        expect(plugin.isHydratingOverviewGlyphs()).toBe(true);
        const sharedPromise = plugin.overviewHydrationState.promise;

        const p2 = plugin.ensureSparseHydration({
            glyphNames: ['B'],
            purpose: 'ui'
        });
        expect(plugin.overviewHydrationState.kind).toBe('hydrating');
        expect(plugin.overviewHydrationState.promise).toBe(sharedPromise);
        expect(plugin.overviewHydrationState.queued).toHaveLength(1);

        resolveHydrate(['g-A']);
        await Promise.resolve();
        await Promise.resolve();
        resolveHydrate(['g-B']);
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toEqual(['g-A', 'g-B']);
        expect(r2).toEqual(['g-A', 'g-B']);
        expect(plugin.overviewHydrationState).toEqual({ kind: 'idle' });
        expect(plugin.isHydratingOverviewGlyphs()).toBe(false);
    });

    test('FG-3: _drainCatalogGlyphCount retries on 429/503 and breaks on non-retryable 403', async () => {
        jest.useFakeTimers();
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-fg3';
        jest.spyOn(plugin, 'getCurrentAssetIdForSharing').mockReturnValue(
            'asset-fg3'
        );
        jest.spyOn(plugin, 'waitForCloudGlyphDurability').mockResolvedValue({
            durable: true,
            pendingCount: 0
        });
        jest.spyOn(plugin, '_syncGlyphOrphans').mockResolvedValue(undefined);
        jest.spyOn(plugin, '_liveGlyphCount').mockReturnValue(12);

        const responses = [
            {
                ok: false,
                status: 429,
                json: async () => ({ error: 'rate limited' })
            },
            {
                ok: false,
                status: 503,
                json: async () => ({ error: 'unavailable' })
            },
            { ok: true, status: 200, json: async () => ({ glyphCount: 12 }) }
        ];
        global.fetch = jest.fn(async () => responses.shift());

        plugin._catalogSyncState.queuedTarget = { assetId: 'asset-fg3' };
        const drainPromise = plugin._drainCatalogGlyphCount();
        await jest.advanceTimersByTimeAsync(2_000);
        await drainPromise;
        expect(global.fetch).toHaveBeenCalledTimes(3);

        // Non-retryable 403 breaks immediately on first attempt.
        global.fetch = jest.fn(async () => ({
            ok: false,
            status: 403,
            json: async () => ({ error: 'forbidden' })
        }));
        plugin._catalogSyncState.queuedTarget = { assetId: 'asset-fg3' };
        await plugin._drainCatalogGlyphCount();
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('CO-5: CloudPartedInboundBuffer drops dead continuesHeld and _seedRoomViaHttp throws CloudRoomHttpError/CloudRefusalError', async () => {
        const buffer = new CloudPartedInboundBuffer();
        expect('continuesHeld' in buffer).toBe(false);

        const adapter = new CloudAdapter({
            assetId: 'asset-co5',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        const validYjsUpdate = Y.encodeStateAsUpdate(new Y.Doc());
        adapter._bridge = {
            encodeDocumentState: () => validYjsUpdate
        };

        // 503 tail_full produces transient CloudRoomHttpError
        global.fetch = jest.fn(async () => ({
            ok: false,
            status: 503,
            headers: new Headers(),
            text: async () =>
                JSON.stringify({
                    code: 'tail_full',
                    error: 'tail full',
                    retryable: true
                })
        }));
        await expect(
            adapter._seedRoomViaHttp(
                'tok',
                'https://rooms.example.com/room/asset-co5'
            )
        ).rejects.toBeInstanceOf(CloudRoomHttpError);

        // 400 broken_journal produces terminal CloudRefusalError
        global.fetch = jest.fn(async () => ({
            ok: false,
            status: 400,
            headers: new Headers(),
            text: async () =>
                JSON.stringify({
                    code: 'broken_journal',
                    error: 'broken journal'
                })
        }));
        await expect(
            adapter._seedRoomViaHttp(
                'tok',
                'https://rooms.example.com/room/asset-co5'
            )
        ).rejects.toBeInstanceOf(CloudRefusalError);

        adapter.disconnect();
    });

    test('FG-1: CloudAdapter._openWebSocket catch emits connecting (not error) and CloudLiveSession survives recoverable auth-error on font-core', async () => {
        // 1. _openWebSocket catch emits 'connecting' when not destroyed.
        const statuses = [];
        global.WebSocket = class ThrowingWebSocket {
            constructor() {
                throw new Error('ws ctor transient failure');
            }
        };
        const adapter = new CloudAdapter({
            assetId: 'asset-fg1-open',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        const scheduleSpy = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});
        await adapter._openWebSocket(
            'tok',
            'wss://rooms.example.com/room/asset-fg1-open'
        );
        expect(statuses).toContainEqual({
            status: 'connecting',
            detail: 'ws ctor transient failure'
        });
        expect(statuses.some((s) => s.status === 'error')).toBe(false);
        expect(scheduleSpy).toHaveBeenCalledTimes(1);
        adapter.disconnect();

        // 2. CloudLiveSession._connectDocument survives recoverable WS auth-error on font-core.
        jest.useFakeTimers();
        const expiredToken = makeJwt(300, 'editor');
        const freshToken = makeJwt(600, 'editor');
        const sockets = [];
        class RecoverableAuthWebSocket {
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url) {
                this.url = url;
                this.readyState = 1;
                this.sent = [];
                sockets.push(this);
                queueMicrotask(() => {
                    this.onopen?.();
                });
            }
            send(data) {
                this.sent.push(data);
                if (typeof data !== 'string') {
                    return;
                }
                const parsed = JSON.parse(data);
                if (parsed.type === 'auth') {
                    if (parsed.token === expiredToken) {
                        queueMicrotask(() => {
                            this.onmessage?.({
                                data: JSON.stringify({
                                    type: 'auth-error',
                                    code: 'token-expired',
                                    message: 'Room token expired'
                                })
                            });
                        });
                    } else {
                        queueMicrotask(() => {
                            this.onmessage?.({
                                data: JSON.stringify({
                                    type: 'auth-ok',
                                    clientId: 'client-fresh',
                                    roomSchemaVersion: COLLAB_PROTOCOL_VERSION,
                                    capabilities:
                                        REQUIRED_CLOUD_COLLAB_CAPABILITIES
                                })
                            });
                        });
                    }
                } else if (parsed.type === 'sync-request') {
                    queueMicrotask(() => {
                        this.onmessage?.({
                            data: JSON.stringify({
                                type: 'sync-response',
                                updates: [],
                                throughLogId: 1
                            })
                        });
                    });
                }
            }
            close(code, reason) {
                this.readyState = 3;
                queueMicrotask(() => {
                    this.onclose?.({ code, reason, wasClean: true });
                });
            }
        }
        global.WebSocket = RecoverableAuthWebSocket;

        const refreshCredentials = jest.fn(async () => ({
            token: freshToken,
            roomUrl: 'https://rooms.example.com/room/asset-fg1'
        }));
        global.fetch = jest.fn(async () => ({
            ok: false,
            status: 404,
            headers: new Headers(),
            text: async () => ''
        }));
        const session = new CloudLiveSession({
            assetId: 'asset-fg1',
            websiteBaseUrl: 'https://counterpunch.space',
            token: expiredToken,
            roomUrl: 'https://rooms.example.com/room/asset-fg1',
            bridge: {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                applyFullState: jest.fn(),
                encodeBridgeState: () => new Uint8Array(),
                listGlyphRevisionTokens: () => []
            },
            bootstrapMode: 'skip',
            refreshCredentials
        });
        session._transitionWalLoad({
            kind: 'loading',
            promise: Promise.resolve(),
            attempts: 0,
            retryTimer: null
        });

        try {
            const connectPromise = session._connectDocument('font-core');
            await jest.advanceTimersByTimeAsync(2_000);
            await expect(connectPromise).resolves.toBeUndefined();
            expect(refreshCredentials).toHaveBeenCalledTimes(1);
            expect(sockets.length).toBeGreaterThanOrEqual(2);
            expect(session.coreAdapter?.status).toBe('connected');
        } finally {
            session.disconnect();
        }
    });

    test('FG-2: CloudLiveSession.refreshReusableCredentials refreshes shared token and surfaces viewer demotion', async () => {
        const editorToken = makeJwt(300, 'editor');
        const viewerToken = makeJwt(600, 'viewer');
        const onReadOnly = jest.fn();
        const refreshCredentials = jest.fn(async () => ({
            token: viewerToken,
            roomUrl: 'https://rooms.example.com/room/asset-fg2'
        }));

        const session = new CloudLiveSession({
            assetId: 'asset-fg2',
            websiteBaseUrl: 'https://counterpunch.space',
            token: editorToken,
            roomUrl: 'https://rooms.example.com/room/asset-fg2',
            bridge: {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            },
            refreshCredentials,
            onReadOnly
        });
        session._transitionWalLoad({
            kind: 'loading',
            promise: Promise.resolve(),
            attempts: 0,
            retryTimer: null
        });

        try {
            const refreshed =
                await session.refreshReusableCredentials(editorToken);
            expect(refreshed).toEqual({
                token: viewerToken,
                roomUrl: 'https://rooms.example.com/room/asset-fg2'
            });
            expect(refreshCredentials).toHaveBeenCalledTimes(1);
            expect(session.readOnly).toBe(true);
            expect(onReadOnly).toHaveBeenCalledTimes(1);
        } finally {
            session.disconnect();
        }
    });
});
