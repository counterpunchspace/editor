/**
 * Unit tests for CloudAdapter explicit state machines:
 * - OutboundQueueState
 * - ConnectionLifecycleState
 * - Unified reconnect bootstrap reset
 */

import { CloudAdapter } from '../js/cloud-adapter';
import { COLLAB_PROTOCOL_VERSION } from '../js/generated/collab-protocol-limits';
import { REQUIRED_CLOUD_COLLAB_CAPABILITIES } from '../js/filesystem-plugins/cloud-collab-capabilities';

function makeEnvelope(id) {
    return {
        id,
        clientId: 'client-1',
        timestamp: 1_700_000_000_000,
        changes: [
            {
                type: 'glyph',
                path: 'glyphs:A',
                description: 'Edit A'
            }
        ]
    };
}

function makeReadyWal(txIds = []) {
    const idSet = new Set(txIds);
    return {
        health: 'ready',
        pendingCount: idSet.size,
        pendingCountFor: () => idSet.size,
        isReadyToSend: () => true,
        isHeldStaged: () => false,
        hasPendingDependencies: () => false,
        replayableRecords: () => [],
        transactionIdsFor: () => new Set(idSet),
        onChange: () => () => {},
        acknowledgeMany: jest.fn(async (_assetId, _docId, ids) => {
            for (const id of ids) {
                idSet.delete(id);
            }
        }),
        close: jest.fn()
    };
}

describe('CloudAdapter explicit state machines', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    describe('OutboundQueueState transitions and timer cleanup', () => {
        test('transitions idle -> sending -> transient-hold -> idle and cancels transient timer on state exit', () => {
            jest.useFakeTimers();
            const wal = makeReadyWal(['tx-1']);
            const adapter = new CloudAdapter({
                assetId: 'asset-sm',
                documentId: 'font-core',
                wal
            });
            const ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
            adapter._ws = ws;
            adapter._bridge = { advanceBroadcastLogCursor: jest.fn() };
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._applyStatusToLifecycle('connected');

            expect(adapter.outboundQueueState).toEqual({ kind: 'idle' });

            // idle -> sending
            const packet = {
                update: new Uint8Array([1, 2, 3]),
                collaborationMessage: makeEnvelope('tx-1'),
                clientTransactionId: 'tx-1',
                envelopeFitted: true
            };
            adapter._pendingOutboundPackets = [packet];
            adapter._outboundFlushScheduled = true;
            adapter._flushPendingOutboundUpdates();

            expect(adapter.outboundQueueState.kind).toBe('sending');
            expect(adapter.outboundQueueState.inFlight).toEqual([packet]);
            expect(ws.send).toHaveBeenCalledTimes(1);

            // sending -> transient-hold
            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    code: 'tail_full',
                    message: 'tail_full',
                    retryable: true,
                    seq: 1
                })
            );
            expect(adapter.outboundQueueState.kind).toBe('transient-hold');
            expect(adapter.outboundQueueState.code).toBe('tail_full');
            expect(adapter.outboundQueueState.seq).toBe(1);
            expect(adapter.outboundQueueState.retries).toBe(1);
            expect(adapter.outboundQueueState.timer).not.toBeNull();

            // Cancel transient-hold via state exit -> idle; advancing timers must NOT re-send
            ws.send.mockClear();
            adapter._clearTransientHold();
            expect(adapter.outboundQueueState).toEqual({ kind: 'idle' });

            jest.advanceTimersByTime(30_000);
            expect(ws.send).not.toHaveBeenCalled();

            // Re-enter transient-hold and let its timer fire cleanly -> sending -> ack -> idle
            adapter._outboundFlushScheduled = true;
            adapter._flushPendingOutboundUpdates();
            expect(adapter.outboundQueueState.kind).toBe('sending');

            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    code: 'rate_limit',
                    message: 'rate_limit',
                    retryable: true,
                    seq: 1
                })
            );
            expect(adapter.outboundQueueState.kind).toBe('transient-hold');
            expect(adapter.outboundQueueState.retries).toBe(2);

            ws.send.mockClear();
            jest.advanceTimersByTime(2_000);
            expect(ws.send).toHaveBeenCalledTimes(1);
            expect(adapter.outboundQueueState.kind).toBe('sending');

            adapter._handleMessage(
                JSON.stringify({
                    type: 'ack',
                    seq: 1,
                    clientTransactionId: 'tx-1',
                    durable: true
                })
            );
            expect(adapter.outboundQueueState).toEqual({ kind: 'idle' });

            adapter.disconnect();
        });

        test('transitions idle -> sending-parted -> idle and cancels parted retry timer on exit', () => {
            jest.useFakeTimers();
            const wal = makeReadyWal(['tx-parted']);
            const adapter = new CloudAdapter({
                assetId: 'asset-sm',
                documentId: 'font-core',
                wal
            });
            const ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
            adapter._ws = ws;
            adapter._bridge = { advanceBroadcastLogCursor: jest.fn() };
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._applyStatusToLifecycle('connected');

            const packet = {
                update: new Uint8Array([1, 2, 3, 4]),
                collaborationMessage: makeEnvelope('tx-parted'),
                clientTransactionId: 'tx-parted'
            };
            const parts = [
                {
                    update: new Uint8Array([1, 2]),
                    collaborationMessage: null,
                    clientTransactionId: 'tx-parted#part-1/2',
                    index: 0,
                    total: 2
                },
                {
                    update: new Uint8Array([3, 4]),
                    collaborationMessage: makeEnvelope('tx-parted'),
                    clientTransactionId: 'tx-parted',
                    index: 1,
                    total: 2
                }
            ];

            expect(adapter.outboundQueueState).toEqual({ kind: 'idle' });

            adapter._startPartedOutbound(packet, parts);
            expect(adapter.outboundQueueState.kind).toBe('sending-parted');
            expect(adapter.outboundQueueState.parted.next).toBe(0);
            expect(ws.send).toHaveBeenCalledTimes(1);

            // Trigger tail_full retry timer on part 0, then exit sending-parted
            const inFlightSeq = adapter.outboundQueueState.parted.inFlightSeq;
            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    code: 'tail_full',
                    message: 'tail_full',
                    retryable: true,
                    seq: inFlightSeq
                })
            );
            expect(adapter.outboundQueueState.kind).toBe('sending-parted');
            expect(adapter.outboundQueueState.parted.retryTimer).not.toBeNull();

            ws.send.mockClear();
            adapter._clearPartedOutbound();
            expect(adapter.outboundQueueState).toEqual({ kind: 'idle' });
            jest.advanceTimersByTime(30_000);
            expect(ws.send).not.toHaveBeenCalled();

            adapter.disconnect();
        });

        test('transitions idle -> read-only-kept and cancels active transient-hold timer', () => {
            jest.useFakeTimers();
            const adapter = new CloudAdapter({
                assetId: 'asset-sm',
                documentId: 'font-core'
            });
            const timerSpy = jest.fn();
            adapter._transitionOutboundQueue({
                kind: 'transient-hold',
                retries: 0,
                ...{
                    seq: 1,
                    code: 'tail_full',
                    timer: setTimeout(timerSpy, 1_000)
                }
            });
            expect(adapter.outboundQueueState.kind).toBe('transient-hold');

            adapter.keepUnsentEditsWhileReadOnly();
            expect(adapter.outboundQueueState).toEqual({
                kind: 'read-only-kept'
            });

            jest.advanceTimersByTime(10_000);
            expect(timerSpy).not.toHaveBeenCalled();

            adapter.disconnect();
        });

        test('transitions idle -> halted on permanent refusal and cancels active transient-hold timer', () => {
            jest.useFakeTimers();
            const adapter = new CloudAdapter({
                assetId: 'asset-sm',
                documentId: 'font-core'
            });
            adapter._bridge = { markDocumentBroken: jest.fn() };
            adapter._ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
            const timerSpy = jest.fn();
            adapter._transitionOutboundQueue({
                kind: 'transient-hold',
                retries: 0,
                ...{
                    seq: 1,
                    code: 'tail_full',
                    timer: setTimeout(timerSpy, 1_000)
                }
            });

            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    code: 'packet_too_large',
                    message: 'packet_too_large',
                    seq: 2
                })
            );

            expect(adapter.outboundQueueState.kind).toBe('halted');
            expect(adapter.outboundQueueState.error).toBeInstanceOf(Error);
            expect(adapter.connectionLifecycleState).toMatchObject({
                kind: 'stopped',
                reason: 'reconnect-forbidden'
            });

            jest.advanceTimersByTime(10_000);
            expect(timerSpy).not.toHaveBeenCalled();

            adapter.disconnect();
        });
    });

    describe('ConnectionLifecycleState transitions and terminal guards', () => {
        test('walks disconnected -> connecting -> authenticating -> syncing -> live -> reconnecting -> stopped and cancels reconnect timer', async () => {
            jest.useFakeTimers();
            const OriginalWebSocket = globalThis.WebSocket;
            const originalFontCompilation = window.fontCompilation;
            window.fontCompilation = undefined;
            const sockets = [];
            class MockWebSocket {
                static OPEN = 1;
                static CLOSED = 3;
                constructor(url) {
                    this.url = url;
                    this.readyState = 1;
                    this.sent = [];
                    this.send = jest.fn((msg) => this.sent.push(msg));
                    this.close = jest.fn();
                    sockets.push(this);
                }
            }
            globalThis.WebSocket = MockWebSocket;
            try {
                const adapter = new CloudAdapter({
                    assetId: 'asset-sm',
                    documentId: 'font-core'
                });
                const bridge = {
                    applyFullState: jest.fn(),
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn(),
                    encodeDocumentSet: jest.fn(() => []),
                    encodeBridgeState: jest.fn(() => new Uint8Array([1]))
                };

                expect(adapter.connectionLifecycleState).toEqual({
                    kind: 'disconnected',
                    generation: 0
                });

                await adapter.connectWithCredentials(
                    bridge,
                    'tok',
                    'wss://rooms.example.test/room',
                    { bootstrapMode: 'skip' }
                );
                expect(adapter.connectionLifecycleState.kind).toBe(
                    'connecting'
                );
                expect(
                    adapter.connectionLifecycleState.generation
                ).toBeGreaterThan(0);

                const ws = sockets[0];
                ws.onopen();
                expect(adapter.connectionLifecycleState.kind).toBe(
                    'authenticating'
                );

                adapter._handleMessage(
                    JSON.stringify({
                        type: 'auth-ok',
                        clientId: 'client-1',
                        roomSchemaVersion: COLLAB_PROTOCOL_VERSION,
                        capabilities: REQUIRED_CLOUD_COLLAB_CAPABILITIES
                    })
                );
                expect(adapter.connectionLifecycleState.kind).toBe('syncing');

                adapter._handleMessage(
                    JSON.stringify({
                        type: 'sync-response',
                        updates: [],
                        hasMore: false
                    })
                );
                await Promise.resolve();
                await Promise.resolve();
                expect(adapter.connectionLifecycleState.kind).toBe('live');
                expect(adapter.status).toBe('connected');

                // Drop socket -> reconnecting with armed timer
                ws.onclose({
                    code: 1006,
                    reason: 'network-drop',
                    wasClean: false
                });
                expect(adapter.connectionLifecycleState.kind).toBe(
                    'reconnecting'
                );
                expect(adapter.connectionLifecycleState.attempt).toBe(1);
                expect(adapter.connectionLifecycleState.timer).not.toBeNull();

                const reconnectSpy = jest.spyOn(
                    adapter,
                    '_reconnectDirectConnection'
                );
                adapter.disconnect();
                expect(adapter.connectionLifecycleState).toEqual({
                    kind: 'stopped',
                    reason: 'destroyed',
                    detail: null
                });
                expect(adapter.status).toBe('disconnected');

                // Advancing timers after stopped must NOT trigger reconnect
                jest.advanceTimersByTime(60_000);
                expect(reconnectSpy).not.toHaveBeenCalled();
            } finally {
                window.fontCompilation = originalFontCompilation;
                globalThis.WebSocket = OriginalWebSocket;
            }
        });

        test.each([
            ['destroyed', (adapter) => adapter.disconnect(), 'destroyed'],
            [
                'access-revoked',
                (adapter) => adapter.markAccessRevoked('Access revoked'),
                'access-revoked'
            ],
            [
                'reconnect-forbidden',
                (adapter) =>
                    adapter._failDocument(new Error('fatal'), 'protocol-error'),
                'reconnect-forbidden'
            ],
            ['signed-out', (adapter) => adapter.markSignedOut(), 'signed-out']
        ])(
            'stopped (%s) cancels reconnect timer and blocks _handleBrowserOnline and _handleBrowserOffline',
            (_label, stopAdapter, expectedReason) => {
                jest.useFakeTimers();
                const statuses = [];
                const adapter = new CloudAdapter({
                    assetId: 'asset-sm',
                    documentId: 'font-core',
                    onConnectionStatus: (status, detail) =>
                        statuses.push({ status, detail })
                });
                adapter._bridge = { markDocumentBroken: jest.fn() };
                adapter._directConnection = {
                    token: 'tok',
                    roomUrl: 'wss://rooms.example.test/room'
                };

                const reconnectSpy = jest
                    .spyOn(adapter, '_reconnectDirectConnection')
                    .mockResolvedValue(undefined);

                // Arm a pending reconnect timer before stopping
                adapter._scheduleReconnect();
                expect(adapter.connectionLifecycleState.kind).toBe(
                    'reconnecting'
                );
                expect(adapter.connectionLifecycleState.timer).not.toBeNull();

                stopAdapter(adapter);
                expect(adapter.connectionLifecycleState.kind).toBe('stopped');
                expect(adapter.connectionLifecycleState.reason).toBe(
                    expectedReason
                );
                expect(
                    adapter.connectionLifecycleState.kind === 'reconnecting'
                        ? adapter.connectionLifecycleState.timer
                        : null
                ).toBeNull();

                // Timer must have been cancelled
                jest.advanceTimersByTime(60_000);
                expect(reconnectSpy).not.toHaveBeenCalled();

                // Browser offline / online must be no-ops once stopped
                statuses.length = 0;
                adapter._handleBrowserOffline();
                adapter._handleBrowserOnline();
                expect(statuses).toEqual([]);
                expect(reconnectSpy).not.toHaveBeenCalled();
                expect(adapter.connectionLifecycleState.kind).toBe('stopped');
                expect(adapter.connectionLifecycleState.reason).toBe(
                    expectedReason
                );

                // Only signed-out may resume via resumeAfterSignIn()
                adapter.resumeAfterSignIn();
                if (expectedReason === 'signed-out') {
                    expect(adapter.connectionLifecycleState.kind).toBe(
                        'reconnecting'
                    );
                } else {
                    expect(adapter.connectionLifecycleState.kind).toBe(
                        'stopped'
                    );
                    expect(adapter.connectionLifecycleState.reason).toBe(
                        expectedReason
                    );
                }

                adapter.disconnect();
            }
        );
    });

    describe('Unified reconnect bootstrap reset', () => {
        test('_resetBootstrapStateForReconnect clears paging, inbound halt, and transient hold in one shot', () => {
            jest.useFakeTimers();
            const adapter = new CloudAdapter({
                assetId: 'asset-sm',
                documentId: 'font-core'
            });
            const timerSpy = jest.fn();
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._bootstrappedRoomState = true;
            adapter._markInitialServerStateApplied();
            adapter._initialSyncDurable = true;
            adapter._lastInboundMessageAt = 12345;
            adapter._pendingSyncPageMeta = {
                hasMore: true,
                throughLogId: 42,
                serverStateVector: new Uint8Array([1])
            };
            adapter._pendingTailFrames = [
                { type: 2, logId: 41, payload: new Uint8Array([9]) }
            ];
            adapter._pendingPageCheckpointLogId = 40;
            adapter._inboundHaltedUntilReconnect = true;
            adapter._transitionOutboundQueue({
                kind: 'transient-hold',
                retries: 0,
                ...{
                    seq: 3,
                    code: 'tail_full',
                    timer: setTimeout(timerSpy, 1_000)
                }
            });

            adapter._resetBootstrapStateForReconnect();

            expect(adapter.initialSyncState.kind === 'synced').toBe(false);
            expect(adapter._bootstrappedRoomState).toBe(false);
            expect(adapter._isInitialServerStateApplied()).toBe(false);
            expect(adapter.initialSyncState.kind === 'synced').toBe(false);
            expect(adapter._lastInboundMessageAt).toBe(0);
            expect(
                adapter.initialSyncState.kind === 'receiving-page'
                    ? adapter.initialSyncState.meta
                    : null
            ).toBeNull();
            expect(
                adapter.initialSyncState.kind === 'receiving-page'
                    ? adapter.initialSyncState.tailFrames
                    : null
            ).toBeNull();
            expect(
                adapter.initialSyncState.kind === 'receiving-page'
                    ? adapter.initialSyncState.checkpointLogId
                    : 0
            ).toBe(0);
            expect(adapter.initialSyncState.kind === 'halted').toBe(false);
            expect(adapter.outboundQueueState).toEqual({ kind: 'idle' });
            expect(
                adapter.outboundQueueState.kind === 'transient-hold'
                    ? adapter.outboundQueueState
                    : null
            ).toBeNull();

            jest.advanceTimersByTime(10_000);
            expect(timerSpy).not.toHaveBeenCalled();

            adapter.disconnect();
        });
    });

    describe('Cycle 49: stopped-adapter guards, transfer/rebaseline unions, and multi-page worker reseed coalescing', () => {
        test('CO-1: _failDocument aborts in-flight connect and never opens a zombie WebSocket', async () => {
            const statuses = [];
            const adapter = new CloudAdapter({
                assetId: 'asset-co1',
                documentId: 'font-core',
                onConnectionStatus: (status, detail) =>
                    statuses.push({ status, detail })
            });
            const openWsSpy = jest.spyOn(adapter, '_openWebSocket');
            let resolveRestore;
            adapter._restorePersistentOutboxIntoBridge = jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveRestore = resolve;
                    })
            );
            const connectPromise = adapter.connectWithCredentials(
                { onLocalUpdate: jest.fn(), offLocalUpdate: jest.fn() },
                'tok-1',
                'wss://rooms.example/room/asset-co1/shards/font-core',
                { bootstrapMode: 'skip' }
            );
            const abortSignal = adapter._connectAbortSignal();
            expect(abortSignal?.aborted).toBe(false);

            adapter._failDocument(new Error('fatal gap'), 'protocol-error');
            expect(abortSignal?.aborted).toBe(true);
            expect(adapter.connectionLifecycleState.kind).toBe('stopped');

            resolveRestore();
            await connectPromise;
            expect(openWsSpy).not.toHaveBeenCalled();
            expect(
                statuses.some(
                    (s) => s.status === 'connected' || s.status === 'connecting'
                )
            ).toBe(false);
            adapter.disconnect();
        });

        test('CO-1/CO-3: markSignedOut suppresses ws.onopen auth, outbound flush, and clears transfer idle timer', () => {
            jest.useFakeTimers();
            const statuses = [];
            const adapter = new CloudAdapter({
                assetId: 'asset-co1-so',
                documentId: 'font-core',
                onConnectionStatus: (status) => statuses.push(status)
            });
            const sent = [];
            const fakeWs = {
                readyState: 1,
                send: jest.fn((payload) => sent.push(payload)),
                close: jest.fn()
            };
            adapter._ws = fakeWs;
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._bridge = {};
            adapter._noteTransferActivity('sending');
            expect(adapter.transferActivityState.kind).toBe('active');
            expect(
                adapter.transferActivityState.kind === 'active'
                    ? adapter.transferActivityState.timer
                    : null
            ).not.toBeNull();

            adapter.markSignedOut();
            expect(adapter.transferActivityState).toEqual({ kind: 'idle' });
            expect(
                adapter.transferActivityState.kind === 'active'
                    ? adapter.transferActivityState.timer
                    : null
            ).toBeNull();

            adapter._pendingOutboundPackets.push({
                update: new Uint8Array([1, 2, 3]),
                clientTransactionId: 'tx-1',
                collaborationMessage: {
                    transactionId: 'tx-1',
                    changes: []
                }
            });
            adapter._outboundFlushScheduled = true;
            adapter._flushPendingOutboundUpdates();
            expect(sent).toHaveLength(0);

            // Stopped adapter cannot emit non-stopped statuses.
            const before = statuses.length;
            adapter._setStatus('connected');
            adapter._setStatus('syncing');
            expect(statuses).toHaveLength(before);
            adapter.disconnect();
        });

        test('CO-4: multi-page font-core sync resets fullFontCompilation synchronously and coalesces Rust worker reseed to once', () => {
            const resetTracking = jest.fn();
            const seedWorker = jest.fn().mockResolvedValue(undefined);
            const prevFull = window.fullFontCompilation;
            const prevComp = window.fontCompilation;
            window.fullFontCompilation = {
                resetWorkerDocumentTracking: resetTracking
            };
            window.fontCompilation = {
                isInitialized: true,
                setWorkerCacheDocumentReady: jest.fn()
            };
            const adapter = new CloudAdapter({
                assetId: 'asset-co4',
                documentId: 'font-core'
            });
            try {
                adapter._bridge = {
                    applyFullState: jest.fn(),
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                };
                adapter._ws = {
                    readyState: 1,
                    send: jest.fn(),
                    close: jest.fn()
                };
                adapter._applyServerStateToBridge = jest.fn();
                adapter._encodeWorkerBridgeSeed = jest.fn(() => ({
                    fontBytes: new Uint8Array([1])
                }));
                adapter._sendWorkerBridgeSeed = seedWorker;

                // Page 1: hasMore = true -> resets tracking synchronously, defers worker reseed.
                adapter._handleMessage(
                    JSON.stringify({
                        type: 'sync-response',
                        updates: ['AQID'],
                        hasMore: true,
                        throughLogId: 1
                    })
                );
                expect(resetTracking).toHaveBeenCalledTimes(1);
                expect(seedWorker).toHaveBeenCalledTimes(0);

                // Page 2: hasMore = false -> reseeds worker exactly once.
                adapter._handleMessage(
                    JSON.stringify({
                        type: 'sync-response',
                        updates: ['BAUG'],
                        hasMore: false,
                        throughLogId: 2
                    })
                );
                expect(seedWorker).toHaveBeenCalledTimes(1);
                expect(adapter.workerRebaselineState.kind).toBe(
                    'seeding-worker'
                );
            } finally {
                adapter.disconnect();
                window.fullFontCompilation = prevFull;
                window.fontCompilation = prevComp;
            }
        });

        test('FG-2: failed visible reconnect rebaseline preserves needsVisibleRebaseline: true', async () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-fg2',
                documentId: 'font-core'
            });
            adapter._ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._applyStatusToLifecycle('syncing');
            adapter._markVisibleRebaselineNeeded();
            expect(adapter.needsVisibleRebaseline).toBe(true);

            jest.spyOn(
                adapter,
                '_runVisibleReconnectRebaseline'
            ).mockRejectedValueOnce(new Error('visible refresh boom'));

            await expect(
                adapter._maybeMarkInitialSyncConnected()
            ).rejects.toThrow('visible refresh boom');

            expect(adapter.workerRebaselineState.kind).toBe('idle');
            expect(adapter.needsVisibleRebaseline).toBe(true);
            expect(adapter.status).not.toBe('connected');
            adapter.disconnect();
        });

        test('CL-1: _prepareBridgeForConnect registers outbound hook before awaiting WAL restore', async () => {
            let resolveWalLoad;
            const wal = {
                health: 'initializing',
                isLoaded: false,
                pendingCountFor: () => 0,
                recordsFor: () => [],
                replayableRecords: () => [],
                onChange: () => () => {},
                load: jest.fn(
                    () =>
                        new Promise((resolve) => {
                            resolveWalLoad = () => {
                                wal.health = 'ready';
                                wal.isLoaded = true;
                                resolve([]);
                            };
                        })
                )
            };
            const localListeners = new Set();
            const bridge = {
                onLocalUpdate: jest.fn((fn) => localListeners.add(fn)),
                offLocalUpdate: jest.fn((fn) => localListeners.delete(fn))
            };
            const adapter = new CloudAdapter({
                assetId: 'asset-cl1',
                documentId: 'glyph:g1',
                wal
            });
            jest.spyOn(adapter, '_openWebSocket').mockResolvedValue(undefined);
            try {
                const connectPromise = adapter.connectWithCredentials(
                    bridge,
                    'tok',
                    'wss://rooms.example.test/room/asset-cl1/shards/glyph/g1',
                    { bootstrapMode: 'skip' }
                );
                // While `_restorePersistentOutboxIntoBridge()` is still awaiting
                // `_wal.load()`, a local edit arrives on `bridge`.
                const envelope = {
                    transactionId: 'tx-mid-connect',
                    clientId: 'c1',
                    timestamp: Date.now(),
                    localSequence: 1,
                    source: 'local',
                    label: 'Edit',
                    changes: [],
                    metadata: { historyAction: 'commit', historyItemId: 'h1' }
                };
                for (const fn of localListeners) {
                    fn(new Uint8Array([1, 2, 3]), envelope, [], 'glyph:g1');
                }
                expect(
                    adapter
                        .unacknowledgedOutboundPackets()
                        .map((p) => p.collaborationMessage?.transactionId)
                ).toEqual(['tx-mid-connect']);

                resolveWalLoad();
                await connectPromise;
                expect(
                    adapter
                        .unacknowledgedOutboundPackets()
                        .map((p) => p.collaborationMessage?.transactionId)
                ).toEqual(['tx-mid-connect']);
            } finally {
                adapter.disconnect();
            }
        });
    });
});
