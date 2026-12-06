/**
 * Cycle 74 (`CL-1`) regression tests:
 * `CloudLiveSession` must retire peer-tab WAL-acknowledged transactions from
 * `HttpDocumentOutbox` (without disturbing an in-flight `sending` head at
 * index 0) and emit `onPendingSyncCountChange` whenever `wal.pendingCount`
 * changes, even if `wal.health` stays `'ready'`.
 */

jest.mock('../js/cloud-adapter', () => {
    const actual = jest.requireActual('../js/cloud-adapter');
    const MockCloudAdapter = jest.fn().mockImplementation((options = {}) => {
        const adapter = {
            documentId: options.documentId,
            status: 'connected',
            transferActivity: 'idle',
            accessRevoked: false,
            reconnectForbidden: false,
            needsVisibleRebaseline: false,
            connectWithCredentials: jest.fn(async () => {
                adapter.status = 'connected';
                options.onConnectionStatus?.('connected');
            }),
            disconnect: jest.fn(() => {
                adapter.status = 'disconnected';
            }),
            isTransportSynced: jest.fn(() => true),
            unacknowledgedOutboundPackets: jest.fn(() => []),
            sendForwardedUpdate: jest.fn(),
            noteOutboundWalReady: jest.fn(),
            retireExternallyAcknowledgedTransactions: jest.fn(),
            clearVisibleRebaselineNeeded: jest.fn(),
            markSignedOut: jest.fn(),
            markAccessRevoked: jest.fn(),
            resumeAfterSignIn: jest.fn(),
            keepUnsentEditsWhileReadOnly: jest.fn(),
            getAccessSnapshot: jest.fn(() => ({
                documentId: options.documentId,
                status: adapter.status,
                wsReadyState: WebSocket.OPEN,
                accessRevoked: false,
                reconnectForbidden: false,
                lastClose: null,
                lastServerError: null,
                roomToken: 'token',
                roomUrl: 'wss://rooms.example.test/room/asset-m74'
            })),
            getConnectionHealth: jest.fn(() => ({
                wsReadyState: WebSocket.OPEN
            })),
            captureIntegritySnapshot: jest.fn(() => ({
                documentId: options.documentId
            }))
        };
        return adapter;
    });
    return {
        ...actual,
        CloudAdapter: MockCloudAdapter,
        catchUpCloudDocument: jest.fn(async () => true),
        publishCloudDocumentUpdate: jest.fn(async () => true),
        runCloudVisibleReconnectRebaseline: jest.fn(async () => undefined)
    };
});

const { CloudLiveSession } = require('../js/cloud-live-session');
const { recordKey } = require('../js/cloud-durable-wal');
const { collaborationMessageKey } = require('../js/collaboration-message');
const { publishCloudDocumentUpdate } = require('../js/cloud-adapter');

class FakeBroadcastChannel {
    static channels = new Map();

    constructor(name) {
        this.name = name;
        this.onmessage = null;
        this.closed = false;
        let peers = FakeBroadcastChannel.channels.get(name);
        if (!peers) {
            peers = new Set();
            FakeBroadcastChannel.channels.set(name, peers);
        }
        peers.add(this);
    }

    postMessage(data) {
        if (this.closed) {
            return;
        }
        const peers = FakeBroadcastChannel.channels.get(this.name);
        if (!peers) {
            return;
        }
        for (const peer of peers) {
            if (peer !== this && !peer.closed) {
                peer.onmessage?.({ data });
            }
        }
    }

    close() {
        this.closed = true;
        FakeBroadcastChannel.channels.get(this.name)?.delete(this);
    }
}

function makeEnvelope(id) {
    return {
        transactionId: id,
        source: 'local',
        timestamp: Date.now(),
        label: 'Edit',
        changes: [],
        metadata: { action: 'edit' }
    };
}

function makeBridge() {
    const localListeners = new Set();
    return {
        onLocalUpdate: jest.fn((fn) => {
            localListeners.add(fn);
        }),
        offLocalUpdate: jest.fn((fn) => {
            localListeners.delete(fn);
        }),
        emitLocalUpdate(update, envelope, documentId) {
            for (const fn of localListeners) {
                fn(update, envelope, [], documentId);
            }
        }
    };
}

async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
        await Promise.resolve();
    }
}

function makeSession(overrides = {}) {
    const bridge = overrides.bridge ?? makeBridge();
    const onPendingSyncCountChange =
        overrides.onPendingSyncCountChange ?? jest.fn();
    const session = new CloudLiveSession({
        assetId: 'asset-m74',
        websiteBaseUrl: 'https://editor.example.test',
        token: 'token-m74',
        roomUrl: 'wss://rooms.example.test/room/asset-m74',
        bridge,
        onPendingSyncCountChange,
        ...overrides
    });
    // Stub WAL IDB methods so WAL operates cleanly in-memory with health='ready'.
    const wal = session._wal;
    wal._ensureDb = jest.fn(async () => ({}));
    wal._putRowsWithRetry = jest.fn(async () => undefined);
    wal._deleteKeysWithRetry = jest.fn(async () => undefined);
    wal._transitionLifecycle({ kind: 'ready', loaded: true });
    wal._ensurePeerChannel();
    session._walLoadState = { kind: 'loaded' };
    session._lastWalHealth = wal.health;
    return { session, bridge, wal, onPendingSyncCountChange };
}

function peerDropKeys(keys) {
    const sender = new FakeBroadcastChannel('counterpunch-cloud-wal');
    sender.postMessage({ dropped: keys });
    sender.close();
}

describe('Cycle 74 CL-1: CloudLiveSession peer-tab WAL drop HTTP outbox retirement', () => {
    const originalBroadcastChannel = global.BroadcastChannel;

    beforeEach(() => {
        jest.clearAllMocks();
        publishCloudDocumentUpdate.mockReset();
        publishCloudDocumentUpdate.mockResolvedValue(true);
        FakeBroadcastChannel.channels.clear();
        global.BroadcastChannel = FakeBroadcastChannel;
    });

    afterEach(() => {
        global.BroadcastChannel = originalBroadcastChannel;
        FakeBroadcastChannel.channels.clear();
    });

    test('peer-tab WAL drop retires retry-waiting HTTP outbox, emits onPendingSyncCountChange(0), and unblocks flushPendingHttpPublishes', async () => {
        const transient503 = Object.assign(new Error('503 busy'), {
            status: 503
        });
        publishCloudDocumentUpdate.mockRejectedValueOnce(transient503);

        const { session, bridge, onPendingSyncCountChange } = makeSession();
        try {
            const env1 = makeEnvelope('tx-1');
            const txId1 = collaborationMessageKey(env1);
            bridge.emitLocalUpdate(new Uint8Array([1, 2, 3]), env1, 'glyph:g1');
            await flushMicrotasks(12);

            const stateBefore = session.getGlyphTransportState('glyph:g1');
            expect(stateBefore?.kind).toBe('http');
            expect(stateBefore?.outbox.phase.kind).toBe('retry-waiting');
            expect(session.transferActivity).toBe('sending');
            expect(session.routesOutboundOverHttp('glyph:g1')).toBe(true);
            expect(publishCloudDocumentUpdate).toHaveBeenCalledTimes(1);

            let flushResolved = false;
            const flushPromise = session
                .flushPendingHttpPublishes()
                .then(() => {
                    flushResolved = true;
                });
            await flushMicrotasks();
            expect(flushResolved).toBe(false);

            onPendingSyncCountChange.mockClear();

            // Peer tab publishes tx-1 and broadcasts the WAL drop.
            peerDropKeys([
                recordKey({
                    assetId: 'asset-m74',
                    documentId: 'glyph:g1',
                    clientTransactionId: txId1
                })
            ]);

            await flushMicrotasks();
            expect(flushResolved).toBe(true);
            await flushPromise;
            expect(session.getGlyphTransportState('glyph:g1')).toBeUndefined();
            expect(session.transferActivity).toBe('idle');
            expect(session.routesOutboundOverHttp('glyph:g1')).toBe(false);
            expect(session.pendingSyncCount).toBe(0);
            expect(onPendingSyncCountChange).toHaveBeenCalledWith(0);
            expect(publishCloudDocumentUpdate).toHaveBeenCalledTimes(1);
        } finally {
            session.disconnect();
        }
    });

    test('peer-tab WAL drop on retry-waiting head resets retry-waiting and pumps the next queued packet immediately', async () => {
        const transient503 = Object.assign(new Error('503 busy'), {
            status: 503
        });
        publishCloudDocumentUpdate
            .mockRejectedValueOnce(transient503)
            .mockResolvedValueOnce(true);

        const { session, bridge } = makeSession();
        try {
            const env1 = makeEnvelope('tx-1');
            const env2 = makeEnvelope('tx-2');
            const txId1 = collaborationMessageKey(env1);
            const txId2 = collaborationMessageKey(env2);
            bridge.emitLocalUpdate(new Uint8Array([1, 2, 3]), env1, 'glyph:g1');
            await flushMicrotasks(12);

            bridge.emitLocalUpdate(new Uint8Array([4, 5, 6]), env2, 'glyph:g1');
            await flushMicrotasks(12);

            const stateBefore = session.getGlyphTransportState('glyph:g1');
            expect(stateBefore?.kind).toBe('http');
            expect(stateBefore?.outbox.phase.kind).toBe('retry-waiting');
            expect(
                stateBefore?.outbox.packets.map((p) => p.clientTransactionId)
            ).toEqual([txId1, txId2]);

            // Peer tab drops tx-1; tx-2 should immediately pump and succeed.
            peerDropKeys([
                recordKey({
                    assetId: 'asset-m74',
                    documentId: 'glyph:g1',
                    clientTransactionId: txId1
                })
            ]);

            await flushMicrotasks(12);
            expect(publishCloudDocumentUpdate).toHaveBeenCalledTimes(2);
            expect(
                publishCloudDocumentUpdate.mock.calls[1][0].clientTransactionId
            ).toBe(txId2);
            await session.flushPendingHttpPublishes();
            expect(session.getGlyphTransportState('glyph:g1')).toBeUndefined();
            expect(session.pendingSyncCount).toBe(0);
        } finally {
            session.disconnect();
        }
    });

    test('peer-tab WAL drop preserves an in-flight sending head at index 0 while pruning peer-acked followers', async () => {
        let resolveFirstPublish;
        const firstPublishPromise = new Promise((resolve) => {
            resolveFirstPublish = resolve;
        });
        publishCloudDocumentUpdate
            .mockImplementationOnce(() => firstPublishPromise)
            .mockResolvedValueOnce(true);

        const { session, bridge } = makeSession();
        try {
            const env1 = makeEnvelope('tx-1');
            const env2 = makeEnvelope('tx-2');
            const env3 = makeEnvelope('tx-3');
            const txId1 = collaborationMessageKey(env1);
            const txId2 = collaborationMessageKey(env2);
            const txId3 = collaborationMessageKey(env3);
            bridge.emitLocalUpdate(new Uint8Array([1, 2, 3]), env1, 'glyph:g1');
            await flushMicrotasks(8);

            bridge.emitLocalUpdate(new Uint8Array([4, 5, 6]), env2, 'glyph:g1');
            bridge.emitLocalUpdate(new Uint8Array([7, 8, 9]), env3, 'glyph:g1');
            await flushMicrotasks(12);

            const stateMid = session.getGlyphTransportState('glyph:g1');
            expect(stateMid?.kind).toBe('http');
            expect(stateMid?.outbox.phase.kind).toBe('sending');
            expect(
                stateMid?.outbox.packets.map((p) => p.clientTransactionId)
            ).toEqual([txId1, txId2, txId3]);

            // Peer tab drops both tx-1 (in-flight) and tx-2 (queued follower).
            peerDropKeys([
                recordKey({
                    assetId: 'asset-m74',
                    documentId: 'glyph:g1',
                    clientTransactionId: txId1
                }),
                recordKey({
                    assetId: 'asset-m74',
                    documentId: 'glyph:g1',
                    clientTransactionId: txId2
                })
            ]);

            // Index 0 (tx-1) must stay until _publishHttpHead shifts it; tx-2 is pruned.
            expect(
                stateMid.outbox.packets.map((p) => p.clientTransactionId)
            ).toEqual([txId1, txId3]);

            resolveFirstPublish(true);
            await session.flushPendingHttpPublishes();

            expect(publishCloudDocumentUpdate).toHaveBeenCalledTimes(2);
            expect(
                publishCloudDocumentUpdate.mock.calls[0][0].clientTransactionId
            ).toBe(txId1);
            expect(
                publishCloudDocumentUpdate.mock.calls[1][0].clientTransactionId
            ).toBe(txId3);
            expect(session.getGlyphTransportState('glyph:g1')).toBeUndefined();
            expect(session.pendingSyncCount).toBe(0);
        } finally {
            session.disconnect();
        }
    });

    test('peer-tab WAL drop emits onPendingSyncCountChange even when wal.health remains ready and no HTTP outbox holds the row', async () => {
        const { session, wal, onPendingSyncCountChange } = makeSession();
        try {
            await wal.append({
                assetId: 'asset-m74',
                documentId: 'font-core',
                clientTransactionId: 'tx-core-1',
                updateBytes: new Uint8Array([1, 2, 3]),
                collaborationMessage: makeEnvelope('tx-core-1'),
                createdAt: Date.now(),
                attempts: 0,
                state: 'applied'
            });
            expect(session.pendingSyncCount).toBe(1);
            expect(wal.health).toBe('ready');

            onPendingSyncCountChange.mockClear();

            peerDropKeys([
                recordKey({
                    assetId: 'asset-m74',
                    documentId: 'font-core',
                    clientTransactionId: 'tx-core-1'
                })
            ]);

            expect(session.pendingSyncCount).toBe(0);
            expect(onPendingSyncCountChange).toHaveBeenCalledWith(0);
        } finally {
            session.disconnect();
        }
    });
});
