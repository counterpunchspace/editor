/**
 * Regression tests for Mega-Round 50 cloud/collab audit fixes:
 * - CO-2: CloudPlugin.markGlyphCatchUpForceBody contract & direct GlyphCatchUpState
 * - CO-4: Closing/draining-timeout glyph socket while CloudDurableWal.append() is in flight
 * - CO-5: Explicit state machine fields (recoverPromise, hydration abortController, isStaleAccessPending)
 * - CO-6: catchUpCloudDocument avoids back-to-back /state -> /live double-fetch on 200 OK stale /state
 * - FG-1: CloudAdapter.markSignedOut closes & detaches WebSocket and clears transient/parted state
 * - FG-2: CloudPlugin propagates storageFull on quotaExceeded, exposes getAssetWalHealth, relays walHealth
 */
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    CloudDurableWal,
    CloudWalPersistError
} = require('../js/cloud-durable-wal');
const { catchUpCloudDocument } = require('../js/cloud-adapter-support');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');

function makeJwt(role = 'editor', expOffsetMs = 600_000) {
    const payload = Buffer.from(
        JSON.stringify({
            role,
            exp: Math.floor((Date.now() + expOffsetMs) / 1000)
        })
    ).toString('base64url');
    return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
}

function makeEnvelope(id) {
    return {
        transactionId: id,
        timestamp: 1000,
        localSequence: 1,
        source: 'local',
        metadata: { historyAction: 'edit', historyItemId: id },
        changes: []
    };
}

describe('Mega-Round 50 cloud/collab audit fixes', () => {
    const origFetch = global.fetch;

    afterEach(() => {
        global.fetch = origFetch;
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('CO-4: closing or timing out a glyph socket mid-WAL-append hands off packets and flushes post-WAL to HTTP', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-co4',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.example.test/room/asset-co4',
            bridge: {
                onLocalUpdate: () => () => {},
                layoutDocumentIds: () => []
            }
        });
        session._wal._lifecycle.loaded = true;
        session._transitionWalLoad({ kind: 'loaded' });

        // Simulate a slow WAL write chain for glyph:g1 that finishes AFTER the socket closes.
        let resolveWalChain;
        const walChain = new Promise((resolve) => {
            resolveWalChain = resolve;
        });
        session._walWriteChains.set('glyph:g1', walChain);

        const unackedPacket = {
            update: new Uint8Array([1, 2, 3]),
            collaborationMessage: makeEnvelope('tx-inflight-1')
        };
        const fakeGlyphAdapter = {
            isTransportSynced: () => false,
            unacknowledgedOutboundPackets: () => [unackedPacket],
            disconnect: jest.fn()
        };
        const fakeCore = {
            isTransportSynced: () => true,
            status: 'connected',
            disconnect: jest.fn()
        };
        const fakeDeps = {
            isTransportSynced: () => true,
            status: 'connected',
            disconnect: jest.fn()
        };
        session._transportStates.set('font-core', {
            kind: 'socket',
            adapter: fakeCore
        });
        session._transportStates.set('font-deps', {
            kind: 'socket',
            adapter: fakeDeps
        });
        session._transportStates.set('glyph:g1', {
            kind: 'socket',
            adapter: fakeGlyphAdapter
        });

        const enqueueSpy = jest
            .spyOn(session, '_enqueueDependentPublish')
            .mockResolvedValue(true);
        const queueWalSpy = jest
            .spyOn(session, '_queueWalRowsForHttp')
            .mockImplementation(() => {});

        // Dropping glyph:g1 while its socket is unsynced must hand off unackedPacket AND chain post-WAL flush.
        await session.syncLiveDocumentIds([]);
        expect(fakeGlyphAdapter.disconnect).toHaveBeenCalledTimes(1);
        expect(enqueueSpy).toHaveBeenCalledWith(
            'glyph:g1',
            unackedPacket.update,
            unackedPacket.collaborationMessage
        );

        // Now suppose a second WAL row finishes appending when walChain resolves.
        session._wal._records.set('asset-co4:glyph:g1:tx-late', {
            assetId: 'asset-co4',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-late',
            updateBytes: new Uint8Array([4, 5]),
            collaborationMessage: makeEnvelope('tx-late'),
            state: 'applied',
            createdAt: Date.now(),
            attempts: 0
        });
        session._wal._invalidatePendingCaches();
        queueWalSpy.mockClear();

        resolveWalChain();
        await walChain;
        await new Promise((r) => setTimeout(r, 0));

        expect(queueWalSpy).toHaveBeenCalledWith(new Set(['glyph:g1']));
        session.disconnect();
    });

    test('CO-6: catchUpCloudDocument does not double-fetch /live on 200 OK stale /state, but still falls back to /live on 404 (CT-193)', async () => {
        const urls = [];
        global.fetch = jest.fn(async (url) => {
            const u = String(url);
            urls.push(u);
            if (u.includes('/state')) {
                // 200 OK without X-Checkpoint-Log-Id and revision still not satisfied.
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
                };
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers({
                    'content-type': 'application/octet-stream'
                }),
                arrayBuffer: async () => new Uint8Array(0).buffer
            };
        });

        await expect(
            catchUpCloudDocument({
                bridge: {
                    hasResidentGlyphDocument: () => false,
                    applyDocumentCatchUp: () => true,
                    glyphHasCatchUpRevision: () => false
                },
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/room/a1',
                websiteBaseUrl: 'https://example.test',
                assetId: 'a1',
                documentId: 'glyph:g1',
                expectedRevision: 'rev-missing',
                maxAttempts: 1,
                wait: async () => {}
            })
        ).rejects.toThrow(/revision mismatch/);

        // Only 1 GET (/state) — no same-attempt redundant /live GET.
        expect(urls).toHaveLength(1);
        expect(urls[0]).toContain('/state');

        // On 404 /state (brand-new glyph), CT-193 still falls back to /live on the same attempt.
        urls.length = 0;
        global.fetch = jest.fn(async (url) => {
            const u = String(url);
            urls.push(u);
            if (u.includes('/state')) {
                return {
                    ok: false,
                    status: 404,
                    headers: new Headers(),
                    text: async () => ''
                };
            }
            return {
                ok: false,
                status: 404,
                headers: new Headers(),
                text: async () => ''
            };
        });
        const ok404 = await catchUpCloudDocument({
            bridge: { hasResidentGlyphDocument: () => false },
            token: 'tok',
            roomUrl: 'wss://rooms.example.test/room/a1',
            websiteBaseUrl: 'https://example.test',
            assetId: 'a1',
            documentId: 'glyph:g-new',
            maxAttempts: 1,
            wait: async () => {}
        });
        expect(ok404).toBe(false);
        expect(urls).toHaveLength(2);
        expect(urls[0]).toContain('/state');
        expect(urls[1]).toContain('/live');
    });

    test('FG-1: CloudAdapter.markSignedOut closes & detaches ws and clears transientHold and partedOutbound', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-fg1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        const ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
        adapter._ws = ws;
        adapter._clientId = 'client-1';
        const holdCb = jest.fn();
        adapter._transitionOutboundQueue({
            kind: 'transient-hold',
            seq: 1,
            code: 'tail_full',
            retries: 1,
            timer: setTimeout(holdCb, 5000)
        });

        adapter.markSignedOut();

        expect(adapter._ws).toBeNull();
        expect(adapter._clientId).toBeNull();
        expect(ws.close).toHaveBeenCalledWith(4000, 'signed-out');
        expect(adapter.outboundQueueState.kind).toBe('idle');
        jest.advanceTimersByTime(10_000);
        expect(holdCb).not.toHaveBeenCalled();

        adapter.resumeAfterSignIn();
        expect(adapter.connectionLifecycleState.kind).toBe('reconnecting');
        adapter.disconnect();
    });

    test('FG-2: CloudPlugin propagates storageFull, exposes getAssetWalHealth, relays walHealth, and emits on walHealth change at pendingSyncCount === 0', async () => {
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-fg2';
        let mockWalHealth = 'unavailable';
        plugin._liveSession = {
            pendingSyncCount: 0,
            transferActivity: 'idle',
            get walHealth() {
                return mockWalHealth;
            },
            relayForwardedUpdate: jest.fn(async () => {
                const quotaErr = Object.assign(new Error('quota'), {
                    name: 'QuotaExceededError'
                });
                throw new CloudWalPersistError(quotaErr);
            })
        };

        const statusEvents = [];
        const onStatus = (e) => statusEvents.push(e.detail);
        window.addEventListener('cloudConnectionStatusChanged', onStatus);
        try {
            expect(plugin.getAssetWalHealth('asset-fg2')).toBe('unavailable');
            plugin._updatePendingSyncCount('asset-fg2', 0);
            expect(statusEvents).toHaveLength(1);
            expect(statusEvents[0].walHealth).toBe('unavailable');

            // Transition unavailable -> ready while pendingSyncCount stays 0 must STILL emit!
            mockWalHealth = 'ready';
            plugin._updatePendingSyncCount('asset-fg2', 0);
            expect(statusEvents).toHaveLength(2);
            expect(statusEvents[1].walHealth).toBe('ready');

            // Relay state includes walHealth and linked window applies it.
            const relayed = plugin.getRelayConnectionState();
            expect(relayed.walHealth).toBe('ready');

            const linked = new CloudPlugin();
            const origRole = window.windowRole;
            window.windowRole = {
                isMainWindow: () => false,
                isLinkedWindow: () => true
            };
            try {
                linked.applyRelayedConnectionState({
                    assetId: 'asset-fg2',
                    status: 'connected',
                    pendingSyncCount: 0,
                    transferActivity: 'idle',
                    walHealth: 'unavailable'
                });
                expect(linked.getAssetWalHealth('asset-fg2')).toBe(
                    'unavailable'
                );
            } finally {
                window.windowRole = origRole;
            }
        } finally {
            window.removeEventListener(
                'cloudConnectionStatusChanged',
                onStatus
            );
        }
    });

    test('CO-2 & CO-5: markGlyphCatchUpForceBody respects terminal state; WalLifecycleState holds recoverPromise', async () => {
        const plugin = new CloudPlugin();
        plugin.markGlyphCatchUpForceBody('g1');
        expect(plugin.getGlyphCatchUpState('glyph:g1')).toEqual({
            kind: 'pending-retry',
            attempts: 0,
            forceBody: true,
            queuedForRetry: false
        });
        plugin._glyphCatchUpStates.set('glyph:g1', {
            kind: 'terminal',
            error: new Error('fatal')
        });
        plugin.markGlyphCatchUpForceBody('g1');
        expect(plugin.getGlyphCatchUpState('glyph:g1')?.kind).toBe('terminal');

        const wal = new CloudDurableWal();
        let resolveProbe;
        wal._probe = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveProbe = resolve;
                })
        );
        const p1 = wal.recover();
        expect(wal.lifecycleState.kind).toBe('unavailable');
        expect(wal.lifecycleState.recoverPromise).not.toBeNull();
        const p2 = wal.recover();
        resolveProbe();
        await Promise.all([p1, p2]);
        expect(wal._probe).toHaveBeenCalledTimes(1);
        expect(wal.health).toBe('ready');
        wal.close();
    });

    test('FG-2: CloudLiveSession forwards WAL unavailable -> ready recovery at pendingSyncCount === 0 to CloudPlugin', async () => {
        const plugin = new CloudPlugin();
        const assetId = 'asset-fg2-wal-recovery';
        const counts = [];
        const events = [];
        const onStatus = (e) => events.push(e.detail);
        window.addEventListener('cloudConnectionStatusChanged', onStatus);

        const session = new CloudLiveSession({
            assetId,
            roomUrl: 'https://rooms.example.test',
            token: 'token-1',
            bridge: {
                getDocument: () => null,
                onLocalUpdate: () => () => {},
                onDocumentLoaded: () => () => {}
            },
            onPendingSyncCountChange: (count) => {
                counts.push(count);
                plugin._updatePendingSyncCount(assetId, count);
            }
        });
        plugin._activeAssetId = assetId;
        plugin._liveSession = session;

        try {
            // Simulate WAL becoming unavailable while pendingSyncCount === 0
            session._wal._probe = jest.fn(async () => undefined);
            session._wal._unavailableState();
            session._wal._emitChange();

            expect(session.walHealth).toBe('unavailable');
            expect(session.pendingSyncCount).toBe(0);
            expect(counts).toEqual([0]);
            expect(events.at(-1)).toMatchObject({
                assetId,
                pendingSyncCount: 0,
                walHealth: 'unavailable'
            });

            // Background WAL recovery heals health back to 'ready' with 0 pending
            const recovered = await session._wal.recover();
            expect(recovered).toBe(true);
            expect(session.walHealth).toBe('ready');
            expect(session.pendingSyncCount).toBe(0);
            expect(counts).toEqual([0, 0]);
            expect(events.at(-1)).toMatchObject({
                assetId,
                pendingSyncCount: 0,
                walHealth: 'ready'
            });
        } finally {
            window.removeEventListener(
                'cloudConnectionStatusChanged',
                onStatus
            );
            session.disconnect();
        }
    });
});
