const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');
const {
    CloudDocumentSet,
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY
} = require('../js/filesystem-plugins/cloud-document-set');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { WindowSync } = require('../js/window-sync');
const {
    cloudPluginOpenMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-open');

describe('Mega-Round 5 cloud collab hardening fixes', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test('#656.1: live glyph catch-up reads sync map without creating __sync__', () => {
        const doc = new Y.Doc();
        doc.getMap(GLYPH_SYNC_MAP_KEY).set(GLYPH_SYNC_REVISION_KEY, 'rev-42');
        const noteGlyphRevisionFetched = jest.fn();
        const host = {
            _liveSession: {
                hasSyncedLiveDocument: () => true
            },
            _activeAssetSizeBridge: {
                listGlyphRevisionTokens: () => [
                    { glyphId: 'g1', revision: 'rev-42' }
                ],
                getDocumentInstance: () => doc,
                glyphHasCatchUpRevision: () => false,
                noteGlyphRevisionFetched
            }
        };

        cloudPluginCatchUpMethods._syncGlyphCatchUpFromCommittedChange.call(
            host,
            [],
            { origin: 'remote', documentId: 'glyph:g1' }
        );

        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith('g1', 'rev-42');
        expect(doc.share.has('__sync__')).toBe(false);
        doc.destroy();
    });

    test('#656.2: CloudAdapter disconnect and keepUnsentEditsWhileReadOnly clear transient and parted retry timers', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        const ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
        adapter._ws = ws;
        const transientSpy = jest.fn();
        const partedSpy = jest.fn();
        adapter._transitionOutboundQueue({
            kind: 'transient-hold',
            retries: 0,
            ...{
                seq: 1,
                code: 'tail_full',
                timer: setTimeout(transientSpy, 5000)
            }
        });
        adapter._transitionOutboundQueue({
            kind: 'sending-parted',
            parted: {
                ws,
                packet: { update: new Uint8Array([1]) },
                parts: [{ update: new Uint8Array([1]) }],
                baseTransactionId: 'tx-1',
                next: 0,
                inFlightSeq: null,
                tailFullRetries: 1,
                retryTimer: setTimeout(partedSpy, 5000)
            }
        });

        adapter.keepUnsentEditsWhileReadOnly();
        expect(
            adapter.outboundQueueState.kind === 'transient-hold'
                ? adapter.outboundQueueState
                : null
        ).toBeNull();
        expect(
            adapter.outboundQueueState.kind === 'sending-parted'
                ? adapter.outboundQueueState.parted
                : null
        ).toBeNull();
        jest.advanceTimersByTime(10_000);
        expect(transientSpy).not.toHaveBeenCalled();
        expect(partedSpy).not.toHaveBeenCalled();

        // Even if _sendNextOutboundPart is invoked while read-only, nothing sends.
        adapter._sendNextOutboundPart();
        expect(ws.send).not.toHaveBeenCalled();

        // disconnect() also clears both timers.
        const transientSpy2 = jest.fn();
        const partedSpy2 = jest.fn();
        adapter._transitionOutboundQueue({
            kind: 'transient-hold',
            retries: 0,
            ...{
                seq: 2,
                code: 'tail_full',
                timer: setTimeout(transientSpy2, 5000)
            }
        });
        adapter._transitionOutboundQueue({
            kind: 'sending-parted',
            parted: {
                ws,
                packet: { update: new Uint8Array([1]) },
                parts: [{ update: new Uint8Array([1]) }],
                baseTransactionId: 'tx-3',
                next: 0,
                inFlightSeq: null,
                tailFullRetries: 1,
                retryTimer: setTimeout(partedSpy2, 5000)
            }
        });
        adapter.disconnect();
        expect(
            adapter.outboundQueueState.kind === 'transient-hold'
                ? adapter.outboundQueueState
                : null
        ).toBeNull();
        expect(
            adapter.outboundQueueState.kind === 'sending-parted'
                ? adapter.outboundQueueState.parted
                : null
        ).toBeNull();
        expect(adapter._currentInFlightPackets()).toEqual([]);
        jest.advanceTimersByTime(10_000);
        expect(transientSpy2).not.toHaveBeenCalled();
        expect(partedSpy2).not.toHaveBeenCalled();
    });

    test('#656.3: flushPendingHttpPublishes exits promptly on sign-out, revocation, or write-access loss', async () => {
        const makeSession = () => {
            const session = new CloudLiveSession({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test',
                token: 't.e30.s',
                roomUrl: 'wss://rooms.example.test',
                bridge: {}
            });
            session._transportStates.set('glyph:g1', {
                kind: 'http',
                outbox: {
                    packets: [{ clientTransactionId: 'tx-1', written: true }],
                    phase: {
                        kind: 'idle',
                        attempts: 0,
                        refreshed: false,
                        lastRefreshedToken: null
                    }
                }
            });
            return session;
        };

        for (const nextState of [
            { kind: 'signed-out', retryAttempts: 0, retryTimer: null },
            { kind: 'access-revoked', detail: 'Access revoked' },
            { kind: 'active', writeAccess: 'read-only' }
        ]) {
            const session = makeSession();
            session._transitionSessionLifecycle(nextState);
            await expect(
                session.flushPendingHttpPublishes()
            ).resolves.toBeUndefined();
            session.disconnect();
        }
    });

    test('#656.4: CloudDurableWal closes timed-out IDB handle, isolates probe assetId, and prunes stale _unpersisted', async () => {
        const origIndexedDB = global.indexedDB;
        try {
            // (a) Late onsuccess after open timeout closes the leaked IDBDatabase.
            jest.useFakeTimers();
            const closeSpy = jest.fn();
            let lateRequest;
            global.indexedDB = {
                open: jest.fn(() => {
                    lateRequest = {
                        result: { close: closeSpy },
                        onsuccess: null,
                        onerror: null,
                        onblocked: null,
                        onupgradeneeded: null
                    };
                    return lateRequest;
                })
            };
            const walTimeout = new CloudDurableWal();
            const openPromise = walTimeout._ensureDb();
            jest.advanceTimersByTime(1600);
            await expect(openPromise).rejects.toThrow(
                'IndexedDB open timed out'
            );
            lateRequest.onsuccess();
            expect(closeSpy).toHaveBeenCalledTimes(1);
            walTimeout.close();
            jest.useRealTimers();

            // (b) _probe() writes under '__wal_probe__' so an orphaned probe row never appears in load(realAssetId).
            const stored = new Map();
            const makeReq = (result) => {
                const req = { result, onerror: null };
                Object.defineProperty(req, 'onsuccess', {
                    configurable: true,
                    set(fn) {
                        this._fn = fn;
                        if (typeof fn === 'function') fn();
                    },
                    get() {
                        return this._fn;
                    }
                });
                return req;
            };
            const store = {
                put: jest.fn((row) => stored.set(row.key, row)),
                // Simulate crash/failed delete: leave probe row behind in store.
                delete: jest.fn(),
                getAll: jest.fn(() => makeReq(Array.from(stored.values())))
            };
            const db = {
                objectStoreNames: { contains: () => true },
                transaction: jest.fn(() => {
                    const tx = {
                        objectStore: () => store,
                        onerror: null,
                        onabort: null
                    };
                    Object.defineProperty(tx, 'oncomplete', {
                        configurable: true,
                        set(fn) {
                            this._fn = fn;
                            if (typeof fn === 'function') fn();
                        },
                        get() {
                            return this._fn;
                        }
                    });
                    return tx;
                }),
                close: jest.fn()
            };
            global.indexedDB = {
                open: jest.fn(() => makeReq(db))
            };
            const wal = new CloudDurableWal();
            await wal.load('real-asset');
            await wal._probe();
            expect(
                Array.from(stored.values()).every(
                    (row) => row.assetId === '__wal_probe__'
                )
            ).toBe(true);
            const reloaded = await wal.load('real-asset');
            expect(reloaded).toEqual([]);
            expect(wal.pendingCount).toBe(0);

            // (c) Switching assets prunes stale _unpersisted keys from the previous asset.
            wal._unpersisted.add('old-asset:font-core:tx-old');
            await wal.load('new-asset');
            expect(wal._unpersisted.size).toBe(0);
            expect(wal.health).toBe('ready');
            wal.close();
        } finally {
            global.indexedDB = origIndexedDB;
        }
    });

    test('#656.5: CloudAdapter._reconnectDirectConnection preserves subscription-lapsed detail on 403', async () => {
        const statuses = [];
        const lapsedMessage =
            'Your subscription has expired. Renew to keep editing.';
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail }),
            refreshCredentials: jest.fn().mockRejectedValue(
                new Error(
                    `room-token request failed: 402 ${JSON.stringify({
                        subscriptionLapse: { message: lapsedMessage }
                    })}`
                )
            )
        });
        adapter._bridge = {};
        adapter._directConnection = {
            token: 'old',
            roomUrl: 'wss://rooms.example.test'
        };

        await adapter._reconnectDirectConnection();
        expect(statuses[statuses.length - 1]).toEqual({
            status: 'error',
            detail: lapsedMessage
        });
        adapter.disconnect();
    });

    test('#656.6: CloudLiveSession._withAuthRetry refreshes on 401 and stops retrying when 403 revokes access', async () => {
        const refreshCredentials = jest.fn().mockResolvedValueOnce({
            token: 'fresh-token',
            roomUrl: 'wss://rooms.example.test'
        });
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: 'stale-token',
            roomUrl: 'wss://rooms.example.test',
            bridge: {},
            refreshCredentials
        });

        let calls = 0;
        const result = await session._withAuthRetry(async () => {
            calls += 1;
            if (calls === 1) {
                const err = new Error('Unauthorized');
                err.status = 401;
                throw err;
            }
            return 'ok';
        });
        expect(result).toBe('ok');
        expect(calls).toBe(2);
        expect(refreshCredentials).toHaveBeenCalledTimes(1);

        // CT-16: 403 forbidden stops retrying and marks access revoked.
        refreshCredentials.mockRejectedValueOnce(
            new Error('room-token request failed: 403 {"error":"Forbidden"}')
        );
        const forbidden = new Error('Forbidden');
        forbidden.status = 403;
        const runForbidden = jest.fn().mockRejectedValue(forbidden);
        await expect(session._withAuthRetry(runForbidden)).rejects.toBe(
            forbidden
        );
        expect(runForbidden).toHaveBeenCalledTimes(1);
        expect(session.accessRevoked).toBe(true);
        session.disconnect();
    });

    test('#656.7: WindowSync.destroy unsubscribes bridge listeners and cancels claim probe timer', () => {
        jest.useFakeTimers();
        const offLocalUpdate = jest.fn();
        const unsubRevisionFeed = jest.fn();
        const bridge = {
            windowId: 'w-1',
            onLocalUpdate: jest.fn(),
            offLocalUpdate,
            onGlyphRevisionFeed: jest.fn(() => unsubRevisionFeed)
        };
        const origRole = window.windowRole;
        const origBC = global.BroadcastChannel;
        window.windowRole = {
            sessionId: 's-1',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        global.BroadcastChannel = class {
            postMessage() {}
            close() {}
        };
        try {
            const sync = new WindowSync(bridge, 'test-chan');
            const becomeMainSpy = jest
                .spyOn(sync, '_becomeMainWindow')
                .mockImplementation(() => {});
            // Trigger fallback probe timer when Web Locks is absent.
            sync.claimMainWindow();
            sync.destroy();
            expect(offLocalUpdate).toHaveBeenCalledTimes(1);
            expect(unsubRevisionFeed).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(5000);
            expect(becomeMainSpy).not.toHaveBeenCalled();
        } finally {
            window.windowRole = origRole;
            global.BroadcastChannel = origBC;
        }
    });

    test('#656.8: _openAssetInternal destroys CloudDocumentSet when hydration throws', async () => {
        const destroySpy = jest.spyOn(CloudDocumentSet.prototype, 'destroy');
        const coreDoc = new Y.Doc();
        coreDoc.getMap('font').set('format_specific', {
            'com.counterpunch.cloud': {
                glyphCatalog: {
                    g1: {
                        glyphId: 'g1',
                        name: 'A',
                        codepoints: [65],
                        latestGlyphRevision: '1',
                        generation: 0
                    }
                }
            }
        });
        const coreBytes = Y.encodeStateAsUpdate(coreDoc);
        coreDoc.destroy();

        const host = {
            _websiteBaseUrl: 'https://example.test',
            _ensureCloudUser: jest.fn().mockResolvedValue({ id: 'u1' }),
            _ensureCloudSizePolicy: jest.fn().mockResolvedValue(null),
            _disconnectCurrent: jest.fn(),
            _fetchAssetLimits: jest.fn().mockResolvedValue(null),
            _fetchRoomToken: jest.fn().mockResolvedValue({
                token: 't.e30.s',
                roomUrl: 'wss://rooms.example.test'
            }),
            _hydrateCoreDepsConsistent: jest
                .fn()
                .mockResolvedValue(hydratedShards([['font-core', coreBytes]]))
        };
        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockRejectedValueOnce(new Error('glyph hydrate network error'));

        await expect(
            cloudPluginOpenMethods._openAssetInternal.call(host, 'asset-1')
        ).rejects.toThrow('glyph hydrate network error');
        expect(destroySpy).toHaveBeenCalledTimes(1);
    });

    test('#656.9: CloudLiveSession.transferActivity stays idle when a halted HTTP outbox receives new packets', () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: 't.e30.s',
            roomUrl: 'wss://rooms.example.test',
            bridge: {}
        });
        const envelope = {
            id: 'tx-1',
            timestamp: Date.now(),
            source: 'test',
            metadata: {},
            changes: []
        };
        session._queueHttpPacket(
            'glyph:g1',
            new Uint8Array([1]),
            envelope,
            null
        );
        expect(session.transferActivity).toBe('sending');

        const outbox = session._outboxOfState(
            session._transportStates.get('glyph:g1')
        );
        session._haltHttpOutbox('glyph:g1', outbox, new Error('refused'));
        expect(session.transferActivity).toBe('idle');

        // Another edit arrives for the halted glyph: must not stick on 'sending'.
        session._queueHttpPacket(
            'glyph:g1',
            new Uint8Array([2]),
            { ...envelope, id: 'tx-2' },
            null
        );
        expect(session.transferActivity).toBe('idle');
        session.disconnect();
    });
});
