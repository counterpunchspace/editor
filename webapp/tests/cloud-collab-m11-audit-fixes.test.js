/**
 * Regression tests for Mega-Round 11 cloud collab audit fixes (#899.1–#899.9).
 */
const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const {
    cloudAdapterTimeoutMethods,
    reconnectAfterTimeout
} = require('../js/cloud-adapter-timeouts.ts');
const {
    cloudAdapterShardIoMethods
} = require('../js/cloud-adapter-shard-io.ts');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { CloudDurableWal } = require('../js/cloud-durable-wal.ts');
const {
    captureCloudSaveSeedState
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support.ts');
const {
    cloudPluginOpenMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-open.ts');

function makeJwt(payload) {
    const b64url = (obj) =>
        Buffer.from(JSON.stringify(obj))
            .toString('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
    return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

describe('Mega-Round 11 cloud collab audit fixes', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    describe('#899.1 HTTP publish 403 -> viewer demotion calls keepUnsentEditsAfterWriteAccessLost', () => {
        test('triggers keepUnsentEditsAfterWriteAccessLost when refresh returns a viewer token', async () => {
            const editorToken = makeJwt({
                role: 'editor',
                exp: Date.now() + 600_000
            });
            const viewerToken = makeJwt({
                role: 'viewer',
                exp: Date.now() + 600_000
            });
            global.fetch = jest.fn().mockResolvedValue({
                ok: false,
                status: 403,
                json: async () => ({ error: 'Forbidden' }),
                text: async () => 'Forbidden'
            });

            const session = new CloudLiveSession({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test',
                token: editorToken,
                roomUrl: 'wss://rooms.example.test/room/asset-1',
                bridge: {},
                refreshCredentials: async () => ({
                    token: viewerToken,
                    roomUrl: 'wss://rooms.example.test/room/asset-1'
                })
            });
            const keepSpy = jest
                .spyOn(session, 'keepUnsentEditsAfterWriteAccessLost')
                .mockResolvedValue();

            const outbox = {
                packets: [
                    {
                        update: new Uint8Array([1, 2, 3]),
                        collaborationMessage: {
                            version: 1,
                            transactionId: 'tx-1',
                            changes: [],
                            metadata: { source: 'test' }
                        },
                        clientTransactionId: 'tx-1',
                        seq: 1,
                        written: true
                    }
                ],
                phase: {
                    kind: 'sending',
                    attempts: 0,
                    refreshed: false,
                    lastRefreshedToken: null
                }
            };

            await session._publishHttpHead('glyph:g1', outbox);
            expect(keepSpy).toHaveBeenCalledTimes(1);
            expect(
                outbox.phase.kind === 'retry-waiting'
                    ? outbox.phase.timer
                    : null
            ).toBeNull();
            session.destroy();
        });
    });

    describe('#899.2 _handleOutboundAckTimeout guards destroyed and non-connected states', () => {
        test('does not re-arm timer when adapter is destroyed or disconnected', () => {
            const makeAdapter = (overrides) => ({
                status: overrides._status ?? 'disconnected',
                _isStopped: () => overrides._destroyed === true,
                _outboundInFlightAcks: new Map(),
                _outboundAckSentAtBySeq: new Map([[1, Date.now() - 60_000]]),
                _armOutboundAckTimeout: jest.fn(),
                ...overrides
            });

            const destroyed = makeAdapter({
                _destroyed: true,
                _status: 'connected'
            });
            cloudAdapterTimeoutMethods._handleOutboundAckTimeout.call(
                destroyed,
                1
            );
            expect(destroyed._armOutboundAckTimeout).not.toHaveBeenCalled();

            const disconnected = makeAdapter({ _status: 'connecting' });
            cloudAdapterTimeoutMethods._handleOutboundAckTimeout.call(
                disconnected,
                1
            );
            expect(disconnected._armOutboundAckTimeout).not.toHaveBeenCalled();

            const staleSeqConnected = makeAdapter({ _status: 'connected' });
            cloudAdapterTimeoutMethods._handleOutboundAckTimeout.call(
                staleSeqConnected,
                99
            );
            expect(
                staleSeqConnected._armOutboundAckTimeout
            ).toHaveBeenCalledTimes(1);
        });
    });

    describe('#899.3 reconnectAfterTimeout clears all three socket timers unconditionally', () => {
        test('clears auth, initial-sync, and outbound-ack timers without boolean flags', () => {
            const adapter = {
                _lastReconnectReason: null,
                _ws: null,
                _clientId: 'c1',
                _stopLiveness: jest.fn(),
                _clearAuthenticationTimeout: jest.fn(),
                _clearInitialSyncTimeout: jest.fn(),
                _clearOutboundAckTimeout: jest.fn(),
                _setStatus: jest.fn(),
                _markVisibleRebaselineNeeded: jest.fn(),
                _resetBootstrapStateForReconnect: jest.fn(),
                _abandonSocketState: jest.fn(),
                _requestSocketClose: jest.fn(),
                _scheduleReconnect: jest.fn()
            };

            reconnectAfterTimeout(adapter, {
                reason: 'auth-timeout',
                detail: 'Cloud room authentication timed out'
            });

            expect(adapter._stopLiveness).toHaveBeenCalledTimes(1);
            expect(adapter._clearAuthenticationTimeout).toHaveBeenCalledTimes(
                1
            );
            expect(adapter._clearInitialSyncTimeout).toHaveBeenCalledTimes(1);
            expect(adapter._clearOutboundAckTimeout).toHaveBeenCalledTimes(1);
            expect(adapter._scheduleReconnect).toHaveBeenCalledTimes(1);
        });
    });

    describe('#899.4 & #899.5 _seedOneShard error propagation and shared retry/timeout', () => {
        test('propagates onShardLanded/abort errors instead of swallowing them', async () => {
            global.fetch = jest.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({
                    checkpointLogId: 7,
                    checkpointObjectKey: 'k',
                    snapshotSha256: 'abc',
                    snapshotBytes: 12
                })
            });

            const host = {
                _assetId: 'asset-1',
                _websiteBaseUrl: 'https://example.test',
                _noteTransferActivity: jest.fn()
            };
            const abortErr = new Error('user aborted');
            const cursor = {
                completed: 0,
                total: 1,
                bytesCompleted: 0,
                bytesTotal: 12
            };

            await expect(
                cloudAdapterShardIoMethods._seedOneShard.call(
                    host,
                    'tok',
                    'wss://rooms.example.test/room/asset-1',
                    { documentId: 'font-core', bytes: new Uint8Array([1, 2]) },
                    1,
                    {
                        onShardLanded: async () => {
                            throw abortErr;
                        }
                    },
                    cursor
                )
            ).rejects.toThrow('user aborted');
        });

        test('still returns null attestation when response.json() fails', async () => {
            global.fetch = jest.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => {
                    throw new SyntaxError('bad json');
                }
            });
            const host = {
                _assetId: 'asset-1',
                _websiteBaseUrl: 'https://example.test',
                _noteTransferActivity: jest.fn()
            };
            const cursor = {
                completed: 0,
                total: 1,
                bytesCompleted: 0,
                bytesTotal: 2
            };

            const res = await cloudAdapterShardIoMethods._seedOneShard.call(
                host,
                'tok',
                'wss://rooms.example.test/room/asset-1',
                { documentId: 'font-core', bytes: new Uint8Array([1, 2]) },
                1,
                undefined,
                cursor
            );
            expect(res).toEqual({
                coreCheckpointLogId: null,
                attestation: null
            });
        });
    });

    describe('#899.6 onFontModelReady guards stale asset before mutating bridge or fetching token', () => {
        test('ignores fontModelReady when _activeAssetId already switched to another asset', async () => {
            const { webcrypto } = require('crypto');
            const prevCrypto = globalThis.crypto;
            Object.defineProperty(globalThis, 'crypto', {
                value: webcrypto,
                configurable: true
            });
            const coreDoc = new Y.Doc();
            const root = coreDoc.getMap('font');
            root.set('upm', 1000);
            root.set('glyphs', new Y.Array());
            const coreBytes = Y.encodeStateAsUpdate(coreDoc);
            coreDoc.destroy();

            const fetchRoomToken = jest.fn().mockResolvedValue({
                token: makeJwt({ role: 'editor', exp: Date.now() + 600_000 }),
                roomUrl: 'wss://rooms.example.test/room/asset-old'
            });
            const attachLiveSession = jest.fn().mockResolvedValue();
            const syncEngineReadOnly = jest.fn();

            const plugin = {
                _websiteBaseUrl: 'https://example.test',
                _activeAssetId: null,
                _readOnlyEngine: null,
                _ensureCloudUser: jest.fn().mockResolvedValue({ id: 'u1' }),
                _ensureCloudSizePolicy: jest.fn().mockResolvedValue(null),
                _disconnectCurrent: jest.fn(),
                _fetchAssetLimits: jest.fn().mockResolvedValue(null),
                _fetchRoomToken: fetchRoomToken,
                _hydrateCoreDepsConsistent: jest
                    .fn()
                    .mockResolvedValue(
                        hydratedShards([['font-core', coreBytes]])
                    ),
                _syncEngineReadOnly: syncEngineReadOnly,
                _attachLiveSession: attachLiveSession,
                syncCatalogGlyphCount: jest.fn()
            };

            const onFontLoaded = () => {
                // Simulate another openAsset switching _activeAssetId before fontModelReady fires
                plugin._activeAssetId = 'asset-new';
                window.dispatchEvent(new CustomEvent('fontModelReady'));
            };
            window.addEventListener('fontLoaded', onFontLoaded, { once: true });
            try {
                await cloudPluginOpenMethods._openAssetInternal.call(
                    plugin,
                    'asset-old',
                    { awaitLiveBridge: true }
                );
            } finally {
                window.removeEventListener('fontLoaded', onFontLoaded);
                Object.defineProperty(globalThis, 'crypto', {
                    value: prevCrypto,
                    configurable: true
                });
            }

            // Only the initial open token fetch happened — no second fetch for stale asset-old
            expect(fetchRoomToken).toHaveBeenCalledTimes(1);
            expect(syncEngineReadOnly).not.toHaveBeenCalled();
            expect(attachLiveSession).not.toHaveBeenCalled();
            expect(plugin._readOnlyEngine).toBeNull();
        });
    });

    describe('#899.7 CloudDurableWal.close() prevents recovery timer resurrection', () => {
        test('does not re-arm _recoveryTimer or invoke listeners after close()', async () => {
            jest.useFakeTimers();
            const wal = new CloudDurableWal();
            const listener = jest.fn();
            wal.onChange(listener);

            let rejectWrite;
            jest.spyOn(wal, '_putRowsWithRetry').mockImplementation(
                () =>
                    new Promise((_, rej) => {
                        rejectWrite = rej;
                    })
            );

            const recoverPromise = wal.recover();
            wal.close();
            rejectWrite(new Error('idb failed'));
            const ok = await recoverPromise;

            expect(ok).toBe(false);
            expect(
                wal.lifecycleState.kind === 'unavailable'
                    ? wal.lifecycleState.recoveryTimer
                    : null
            ).toBeNull();
            expect(listener).not.toHaveBeenCalled();

            wal._scheduleRecovery();
            expect(
                wal.lifecycleState.kind === 'unavailable'
                    ? wal.lifecycleState.recoveryTimer
                    : null
            ).toBeNull();
            expect(await wal.recover()).toBe(false);
        });
    });

    describe('#899.8 CloudAdapter._failDocument clears timers & _scheduleReconnect guards _destroyed', () => {
        test('_failDocument clears liveness/auth/sync/ack timers and _scheduleReconnect skips when destroyed', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test'
            });
            const stopLiveness = jest.spyOn(adapter, '_stopLiveness');
            const clearAuth = jest.spyOn(
                adapter,
                '_clearAuthenticationTimeout'
            );
            const clearInit = jest.spyOn(adapter, '_clearInitialSyncTimeout');
            const clearAck = jest.spyOn(adapter, '_clearOutboundAckTimeout');

            adapter._failDocument(new Error('broken doc'), 'doc-broken');

            expect(stopLiveness).toHaveBeenCalledTimes(1);
            expect(clearAuth).toHaveBeenCalledTimes(1);
            expect(adapter.initialSyncState).toEqual({ kind: 'halted' });
            expect(adapter._currentInitialSyncTimer()).toBeNull();
            expect(clearAck).toHaveBeenCalledTimes(1);

            adapter.disconnect();
            adapter._reconnectForbidden = false;
            adapter._accessRevoked = false;
            adapter._scheduleReconnect();
            expect(
                adapter.connectionLifecycleState.kind === 'reconnecting'
                    ? adapter.connectionLifecycleState.timer
                    : null
            ).toBeNull();
        });
    });

    describe('#899.9 captureCloudSaveSeedState clones without redundant canonicalize & removes dead setter', () => {
        test('CloudLiveSession no longer defines unused setKeepRequestedGlyphSockets', () => {
            expect(
                CloudLiveSession.prototype.setKeepRequestedGlyphSockets
            ).toBeUndefined();
        });

        test('captureCloudSaveSeedState passes snapshot through without redundant JSON clone (CT-130)', async () => {
            const snapshot = {
                glyphs: [{ id: 'g1', name: 'A', layers: [{ shapes: [] }] }]
            };
            const doc = new Y.Doc();
            doc.getMap('font').set('upm', 1000);
            const validBytes = Y.encodeStateAsUpdate(doc);
            doc.destroy();
            const bridge = {
                getFontJsonSnapshot: () => snapshot,
                encodeDocumentSetForSeed: () => [
                    { documentId: 'font-core', bytes: validBytes }
                ]
            };
            const prevBridge = window.patchSyncEngine;
            window.patchSyncEngine = bridge;
            try {
                const seed = await captureCloudSaveSeedState(bridge);
                expect(seed.fontJson).toBe(snapshot);
                expect(seed.shards).toHaveLength(1);
            } finally {
                window.patchSyncEngine = prevBridge;
            }
        });
    });
});
