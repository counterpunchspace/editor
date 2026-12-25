/**
 * Unit tests for `CloudLiveSession`'s explicit per-document transport state
 * machine (`GlyphTransportState`).
 */

jest.mock('../js/cloud-adapter', () => {
    const actual = jest.requireActual('../js/cloud-adapter');
    const mockControl = {
        connectImpl: null
    };
    const MockCloudAdapter = jest.fn().mockImplementation((options = {}) => {
        const adapter = {
            documentId: options.documentId,
            status: 'connected',
            transferActivity: 'idle',
            accessRevoked: false,
            reconnectForbidden: false,
            needsVisibleRebaseline: false,
            _unackedPackets: [],
            _transportSynced: true,
            _onConnectionStatus: options.onConnectionStatus,
            connectWithCredentials: jest.fn(async () => {
                if (typeof mockControl.connectImpl === 'function') {
                    return mockControl.connectImpl(adapter, options);
                }
                adapter.status = 'connected';
                options.onConnectionStatus?.('connected');
            }),
            disconnect: jest.fn(() => {
                adapter.status = 'disconnected';
            }),
            isTransportSynced: jest.fn(() => adapter._transportSynced),
            unacknowledgedOutboundPackets: jest.fn(
                () => adapter._unackedPackets
            ),
            sendForwardedUpdate: jest.fn(),
            noteOutboundWalReady: jest.fn(),
            clearVisibleRebaselineNeeded: jest.fn(),
            markSignedOut: jest.fn(),
            markAccessRevoked: jest.fn(),
            resumeAfterSignIn: jest.fn(),
            keepUnsentEditsWhileReadOnly: jest.fn(),
            getAccessSnapshot: jest.fn(() => ({
                documentId: options.documentId,
                status: adapter.status,
                wsReadyState:
                    adapter.status === 'connected'
                        ? WebSocket.OPEN
                        : WebSocket.CLOSED,
                accessRevoked: adapter.accessRevoked,
                reconnectForbidden: adapter.reconnectForbidden,
                lastClose: null,
                lastServerError: null,
                roomToken: 'token',
                roomUrl: 'wss://rooms.example.test/room/asset-1'
            })),
            getConnectionHealth: jest.fn(() => ({
                wsReadyState:
                    adapter.status === 'connected'
                        ? WebSocket.OPEN
                        : WebSocket.CLOSED
            })),
            captureIntegritySnapshot: jest.fn(() => ({
                documentId: options.documentId
            }))
        };
        return adapter;
    });
    MockCloudAdapter.__control = mockControl;
    return {
        ...actual,
        CloudAdapter: MockCloudAdapter,
        catchUpCloudDocument: jest.fn(async () => true),
        publishCloudDocumentUpdate: jest.fn(async () => true),
        runCloudVisibleReconnectRebaseline: jest.fn(async () => undefined)
    };
});

const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    CloudAdapter,
    publishCloudDocumentUpdate
} = require('../js/cloud-adapter');
const { CloudRefusalError } = require('../js/cloud-adapter-support');

let envelopeSeq = 0;
function makeEnvelope(id = 'tx-1') {
    envelopeSeq += 1;
    return {
        id,
        clientTransactionId: id,
        source: 'local',
        timestamp: Date.now() + envelopeSeq,
        label: `Edit ${id}`,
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

function makeSession(overrides = {}) {
    const bridge = overrides.bridge ?? makeBridge();
    const session = new CloudLiveSession({
        assetId: 'asset-sm',
        websiteBaseUrl: 'https://editor.example.test',
        token: 'token-sm',
        roomUrl: 'wss://rooms.example.test/room/asset-sm',
        bridge,
        bootstrapMode: 'skip',
        ...overrides
    });
    session._wal._lifecycle.loaded = true;
    session._wal._load = Promise.resolve();
    session._wal.append = jest.fn(async (record) => {
        const key = `${record.assetId}:${record.documentId}:${record.clientTransactionId}`;
        session._wal._records.set(key, record);
        session._wal._emitChange?.();
    });
    session._wal.acknowledge = jest.fn(async (record) => {
        const key = `${record.assetId}:${record.documentId}:${record.clientTransactionId}`;
        session._wal._records.delete(key);
        session._wal._emitChange?.();
    });
    return { session, bridge };
}

describe('CloudLiveSession GlyphTransportState state machine', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        CloudAdapter.__control.connectImpl = null;
        publishCloudDocumentUpdate.mockReset();
        publishCloudDocumentUpdate.mockResolvedValue(true);
    });

    test('enforces single-map exclusivity across http -> connecting -> socket -> draining -> http', async () => {
        const { session, bridge } = makeSession();
        let releasePublish;
        publishCloudDocumentUpdate.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    releasePublish = resolve;
                })
        );

        try {
            await session.syncLiveDocumentIds([]);
            expect(session.getGlyphTransportState('font-core')?.kind).toBe(
                'socket'
            );
            expect(session.getGlyphTransportState('font-deps')?.kind).toBe(
                'socket'
            );

            // 1. http: local edit on a glyph without a socket enters `http`.
            bridge.emitLocalUpdate(
                new Uint8Array([1, 2, 3]),
                makeEnvelope('tx-http-1'),
                'glyph:g1'
            );
            await Promise.resolve();
            await Promise.resolve();

            const httpState = session.getGlyphTransportState('glyph:g1');
            expect(httpState?.kind).toBe('http');
            expect(
                session._outboxOfState(
                    session._transportStates.get('glyph:g1')
                ) !== undefined
            ).toBe(true);
            expect(session.hasLiveDocument('glyph:g1')).toBe(false);
            expect(
                session.getGlyphTransportState('glyph:g1')?.kind ===
                    'connecting' &&
                    session.getGlyphTransportState('glyph:g1').adapter !== null
            ).toBe(false);
            expect(
                session.getGlyphTransportState('glyph:g1')?.kind === 'draining'
            ).toBe(false);

            // 2. http -> connecting: selecting glyph:g1 transitions to `connecting`
            //    while carrying `pendingOutbox`.
            let releaseConnect;
            CloudAdapter.__control.connectImpl = (adapter, options) =>
                new Promise((resolve) => {
                    releaseConnect = () => {
                        adapter.status = 'connected';
                        options.onConnectionStatus?.('connected');
                        resolve();
                    };
                });

            const syncToG1 = session.syncLiveDocumentIds(['glyph:g1']);
            await new Promise((r) => setTimeout(r, 0));

            const connectingState = session.getGlyphTransportState('glyph:g1');
            expect(connectingState?.kind).toBe('connecting');
            expect(connectingState?.adapter).toBeTruthy();
            expect(connectingState?.connectPromise).toBeInstanceOf(Promise);
            expect(connectingState?.pendingOutbox).toBe(httpState.outbox);
            expect(
                session.getGlyphTransportState('glyph:g1')?.kind ===
                    'connecting'
                    ? session.getGlyphTransportState('glyph:g1').adapter
                    : undefined
            ).toBe(connectingState.adapter);
            expect(session.hasLiveDocument('glyph:g1')).toBe(false);
            expect(
                session._outboxOfState(session._transportStates.get('glyph:g1'))
            ).toBe(httpState.outbox);

            // Finish HTTP publish while still connecting so pendingOutbox empties.
            releasePublish(true);
            await session.flushPendingHttpPublishes();
            expect(
                session.getGlyphTransportState('glyph:g1')?.pendingOutbox
            ).toBeUndefined();
            expect(
                session._outboxOfState(
                    session._transportStates.get('glyph:g1')
                ) !== undefined
            ).toBe(false);

            // 3. connecting -> socket: resolving connect promotes to `socket`.
            releaseConnect();
            await syncToG1;

            const socketState = session.getGlyphTransportState('glyph:g1');
            expect(socketState?.kind).toBe('socket');
            expect(socketState?.pendingOutbox).toBeUndefined();
            expect(session._liveAdapter('glyph:g1')).toBe(socketState.adapter);
            expect(
                session.getGlyphTransportState('glyph:g1')?.kind ===
                    'connecting' &&
                    session.getGlyphTransportState('glyph:g1').adapter !== null
            ).toBe(false);
            expect(
                session.getGlyphTransportState('glyph:g1')?.kind === 'draining'
            ).toBe(false);

            // 4. socket -> draining: switching away with an unacked socket edit
            //    enters `draining`.
            session._glyphSocketDrainMs = 25;
            await session.persistOutgoingUpdate(
                new Uint8Array([4, 5]),
                makeEnvelope('tx-sock-1'),
                'glyph:g1'
            );
            socketState.adapter._unackedPackets = [
                { clientTransactionId: 'tx-sock-1' }
            ];

            await session.syncLiveDocumentIds([]);
            const drainingState = session.getGlyphTransportState('glyph:g1');
            expect(drainingState?.kind).toBe('draining');
            expect(drainingState?.adapter).toBe(socketState.adapter);
            expect(drainingState?.timer).not.toBeNull();
            expect(
                session.getGlyphTransportState('glyph:g1')?.kind === 'draining'
                    ? session.getGlyphTransportState('glyph:g1')
                    : undefined
            ).toBe(drainingState);
            expect(session._liveAdapter('glyph:g1')).toBe(socketState.adapter);

            // 5. draining -> http: drain times out and hands unacked WAL row to HTTP.
            let holdHandoffPublish;
            publishCloudDocumentUpdate.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        holdHandoffPublish = resolve;
                    })
            );
            await new Promise((r) => setTimeout(r, 60));

            const handoffHttpState = session.getGlyphTransportState('glyph:g1');
            expect(handoffHttpState?.kind).toBe('http');
            expect(handoffHttpState?.outbox.packets).toHaveLength(1);
            expect(session.hasLiveDocument('glyph:g1')).toBe(false);
            expect(
                session.getGlyphTransportState('glyph:g1')?.kind === 'draining'
            ).toBe(false);
            expect(
                session._outboxOfState(session._transportStates.get('glyph:g1'))
            ).toBe(handoffHttpState.outbox);

            holdHandoffPublish(true);
            await session.flushPendingHttpPublishes();
            expect(session.getGlyphTransportState('glyph:g1')).toBeUndefined();
            expect(
                [...session._transportStates.values()].filter((s) =>
                    session._outboxOfState(s)
                ).length
            ).toBe(0);
        } finally {
            session.disconnect();
        }
    });

    test('carries pendingOutbox safely through connecting without HTTP double-send and retires it on socket', async () => {
        const { session, bridge } = makeSession();
        try {
            await session.syncLiveDocumentIds([]);

            // (a) No prior HTTP backlog while connecting: local edits must NOT
            //     double-send over HTTP (the connecting adapter owns them).
            let releaseConnectA;
            CloudAdapter.__control.connectImpl = (adapter, options) =>
                new Promise((resolve) => {
                    releaseConnectA = () => {
                        adapter.status = 'connected';
                        options.onConnectionStatus?.('connected');
                        resolve();
                    };
                });

            const connectA = session.syncLiveDocumentIds(['glyph:no-backlog']);
            await new Promise((r) => setTimeout(r, 0));
            expect(
                session.getGlyphTransportState('glyph:no-backlog')?.kind
            ).toBe('connecting');

            bridge.emitLocalUpdate(
                new Uint8Array([10, 11]),
                makeEnvelope('tx-conn-only'),
                'glyph:no-backlog'
            );
            await new Promise((r) => setTimeout(r, 10));

            expect(publishCloudDocumentUpdate).not.toHaveBeenCalled();
            expect(
                session._outboxOfState(
                    session._transportStates.get('glyph:no-backlog')
                ) !== undefined
            ).toBe(false);
            expect(
                session.getGlyphTransportState('glyph:no-backlog')
                    ?.pendingOutbox
            ).toBeUndefined();

            releaseConnectA();
            await connectA;
            expect(
                session.getGlyphTransportState('glyph:no-backlog')?.kind
            ).toBe('socket');
            expect(publishCloudDocumentUpdate).not.toHaveBeenCalled();

            // (b) Existing HTTP backlog while connecting -> promoted to `socket`
            //     still carrying `pendingOutbox`, then retired cleanly when HTTP
            //     publishes it.
            let releasePublishB;
            publishCloudDocumentUpdate.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        releasePublishB = resolve;
                    })
            );
            bridge.emitLocalUpdate(
                new Uint8Array([20, 21]),
                makeEnvelope('tx-backlog-1'),
                'glyph:with-backlog'
            );
            await Promise.resolve();
            await Promise.resolve();
            expect(
                session.getGlyphTransportState('glyph:with-backlog')?.kind
            ).toBe('http');

            let releaseConnectB;
            CloudAdapter.__control.connectImpl = (adapter, options) =>
                new Promise((resolve) => {
                    releaseConnectB = () => {
                        adapter.status = 'connected';
                        options.onConnectionStatus?.('connected');
                        resolve();
                    };
                });

            const connectB = session.syncLiveDocumentIds([
                'glyph:with-backlog'
            ]);
            await new Promise((r) => setTimeout(r, 0));
            expect(
                session.getGlyphTransportState('glyph:with-backlog')?.kind
            ).toBe('connecting');
            expect(session.routesOutboundOverHttp('glyph:with-backlog')).toBe(
                true
            );

            // Socket connects while HTTP publish is still in flight.
            releaseConnectB();
            await connectB;

            const socketWithBacklog =
                session.getGlyphTransportState('glyph:with-backlog');
            expect(socketWithBacklog?.kind).toBe('socket');
            expect(socketWithBacklog?.pendingOutbox?.packets).toHaveLength(1);
            expect(session.routesOutboundOverHttp('glyph:with-backlog')).toBe(
                true
            );

            // Once HTTP finishes publishing, pendingOutbox is retired cleanly.
            releasePublishB(true);
            await session.flushPendingHttpPublishes();

            const retiredState =
                session.getGlyphTransportState('glyph:with-backlog');
            expect(retiredState?.kind).toBe('socket');
            expect(retiredState?.pendingOutbox).toBeUndefined();
            expect(
                session._outboxOfState(
                    session._transportStates.get('glyph:with-backlog')
                ) !== undefined
            ).toBe(false);
            expect(session.routesOutboundOverHttp('glyph:with-backlog')).toBe(
                false
            );
            expect(publishCloudDocumentUpdate).toHaveBeenCalledTimes(1);
        } finally {
            session.disconnect();
        }
    });

    test('leaving draining or connecting clears timer, pendingCheckTimer, retryTimer, and calls unsubscribe()', async () => {
        const { session } = makeSession();
        try {
            await session.syncLiveDocumentIds(['glyph:d1']);
            const adapter = session._liveAdapter('glyph:d1');
            await session.persistOutgoingUpdate(
                new Uint8Array([1, 2]),
                makeEnvelope('tx-d1'),
                'glyph:d1'
            );
            adapter._unackedPackets = [{ clientTransactionId: 'tx-d1' }];

            const unsubscribeSpy = jest.fn();
            const listeners = new Set();
            jest.spyOn(session._wal, 'onChange').mockImplementation((fn) => {
                listeners.add(fn);
                return () => {
                    unsubscribeSpy();
                    listeners.delete(fn);
                };
            });

            // Enter `draining`.
            session._glyphSocketDrainMs = 10_000;
            await session.syncLiveDocumentIds([]);
            const draining = session.getGlyphTransportState('glyph:d1');
            expect(draining?.kind).toBe('draining');
            expect(draining?.timer).not.toBeNull();

            // Trigger WAL change so `pendingCheckTimer` is also armed.
            for (const fn of listeners) {
                fn();
            }
            expect(draining?.pendingCheckTimer).not.toBeNull();
            const timersWhileDraining = session._timers.size;
            expect(timersWhileDraining).toBeGreaterThanOrEqual(2);

            // Re-selecting glyph:d1 leaves `draining` -> `socket` and cleans up
            // both timers and the WAL subscription.
            await session.syncLiveDocumentIds(['glyph:d1']);
            expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
            expect(draining.timer).toBeNull();
            expect(draining.pendingCheckTimer).toBeNull();
            expect(session._timers.size).toBe(timersWhileDraining - 2);
            expect(session.getGlyphTransportState('glyph:d1')?.kind).toBe(
                'socket'
            );
            expect(
                [...session._transportStates.values()].filter(
                    (s) => s.kind === 'draining'
                ).length
            ).toBe(0);

            // Clear glyph:d1's unacked edit so switching to glyph:retry-me
            // closes glyph:d1 immediately instead of re-entering draining.
            adapter._unackedPackets = [];
            session._wal._records.clear();

            // Transient connect failure enters `connecting` with a `retryTimer`.
            CloudAdapter.__control.connectImpl = async () => {
                throw new Error('temporary network outage');
            };
            await session.syncLiveDocumentIds(['glyph:retry-me']);
            const retrying = session.getGlyphTransportState('glyph:retry-me');
            const retryTimer = retrying?.retryTimer;
            expect(retrying?.kind).toBe('connecting');
            expect(retrying?.adapter).toBeNull();
            expect(retrying?.attempt).toBe(1);
            expect(retryTimer).not.toBeNull();
            expect(
                session.getGlyphTransportState('glyph:retry-me')?.kind ===
                    'connecting' &&
                    session.getGlyphTransportState('glyph:retry-me')
                        .retryTimer !== null
            ).toBe(true);
            expect(session._timers.has(retryTimer)).toBe(true);

            // Dropping glyph:retry-me clears `retryTimer` and exits `connecting`.
            await session.syncLiveDocumentIds([]);
            expect(retrying.retryTimer).toBeNull();
            expect(
                session.getGlyphTransportState('glyph:retry-me')?.kind ===
                    'connecting' &&
                    session.getGlyphTransportState('glyph:retry-me')
                        .retryTimer !== null
            ).toBe(false);
            expect(
                session.getGlyphTransportState('glyph:retry-me')
            ).toBeUndefined();
            expect(session._timers.has(retryTimer)).toBe(false);
        } finally {
            session.disconnect();
        }
    });

    test('terminal connect error transitions to errored and compatibility projections stay accurate', async () => {
        const { session } = makeSession();
        try {
            await session.syncLiveDocumentIds([]);
            CloudAdapter.__control.connectImpl = async () => {
                throw new CloudRefusalError('glyph:bad', {
                    code: 'invalid_update',
                    message: 'corrupt shard'
                });
            };

            await session.syncLiveDocumentIds(['glyph:bad']);
            const errored = session.getGlyphTransportState('glyph:bad');
            expect(errored?.kind).toBe('errored');
            expect(errored?.detail).toContain('corrupt shard');
            expect(session._getErrorEntry('glyph:bad') !== undefined).toBe(
                true
            );
            expect(session.hasLiveDocument('glyph:bad')).toBe(false);
            expect(
                session.getGlyphTransportState('glyph:bad')?.kind ===
                    'connecting' &&
                    session.getGlyphTransportState('glyph:bad').adapter !== null
            ).toBe(false);

            // Projection iteration matches `_transportStates` exactly.
            expect([...session.liveDocumentIds()].sort()).toEqual([
                'font-core',
                'font-deps'
            ]);
            expect(session.liveDocumentIds().length).toBe(2);
            expect(
                [...session._transportStates.values()].filter((s) =>
                    session._outboxOfState(s)
                ).length
            ).toBe(0);

            // Dropping the errored glyph clears its state and error projection.
            await session.syncLiveDocumentIds([]);
            expect(session.getGlyphTransportState('glyph:bad')).toBeUndefined();
            expect(session._getErrorEntry('glyph:bad') !== undefined).toBe(
                false
            );
        } finally {
            session.disconnect();
        }
    });

    test('CO-2: overlapping resumeAfterSignIn coalesces without clobbering viewer demotion or leaking retry timers', async () => {
        const makeRoleToken = (role) => {
            const payload = Buffer.from(
                JSON.stringify({
                    role,
                    exp: Math.floor(Date.now() / 1000) + 3600
                })
            ).toString('base64url');
            return `hdr.${payload}.sig`;
        };
        let resolveRefresh;
        const refreshCredentials = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveRefresh = resolve;
                })
        );
        const onReadOnly = jest.fn();
        const { session } = makeSession({
            token: makeRoleToken('editor'),
            refreshCredentials,
            onReadOnly
        });
        try {
            session._transitionSessionLifecycle({
                kind: 'signed-out',
                retryAttempts: 0,
                retryTimer: null
            });
            expect(session.sessionLifecycleState.kind).toBe('signed-out');

            const p1 = session.resumeAfterSignIn();
            expect(session.sessionLifecycleState.kind).toBe('resuming-sign-in');
            const p2 = session.resumeAfterSignIn();
            expect(p2).toBe(p1);
            expect(refreshCredentials).toHaveBeenCalledTimes(1);

            resolveRefresh({
                token: makeRoleToken('viewer'),
                roomUrl: 'wss://rooms.example/room/asset-sm'
            });
            await Promise.all([p1, p2]);
            await new Promise((r) => setTimeout(r, 0));

            expect(session.sessionLifecycleState.kind).toBe('active');
            expect(session.sessionLifecycleState.writeAccess).toBe('read-only');
            expect(onReadOnly).toHaveBeenCalledTimes(1);
        } finally {
            session.disconnect();
        }
    });

    test('CO-2: exhausted sign-in resume retries recover when browser online event fires', async () => {
        const refreshCredentials = jest
            .fn()
            .mockRejectedValue(new Error('network offline'));
        const { session } = makeSession({ refreshCredentials });
        try {
            session._transitionSessionLifecycle({
                kind: 'signed-out',
                retryAttempts: 6,
                retryTimer: null
            });
            await session.resumeAfterSignIn();
            expect(session.sessionLifecycleState).toEqual({
                kind: 'signed-out',
                retryAttempts: 6,
                retryTimer: null,
                retryExhausted: true
            });

            refreshCredentials.mockResolvedValueOnce({
                token: 'fresh-tok',
                roomUrl: 'wss://rooms.example/room/asset-sm'
            });
            window.dispatchEvent(new Event('online'));
            await new Promise((r) => setTimeout(r, 0));
            expect(session.sessionLifecycleState.kind).toBe('active');
        } finally {
            session.disconnect();
        }
    });

    test('FG-2: waitForLayoutRoomsStored only latches lastRefreshedToken after a successful refresh', async () => {
        const refreshCredentials = jest
            .fn()
            .mockRejectedValueOnce(new Error('503 temporary'))
            .mockResolvedValueOnce({
                token: 'tok-fresh',
                roomUrl: 'wss://rooms.example/room/asset-sm'
            });
        const bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            listLiveGlyphDocumentIds: () => [],
            layoutDocumentIds: () => ['features:0'],
            encodeDocumentState: () => new Uint8Array([1, 2, 3, 4])
        };
        const { session } = makeSession({
            bridge,
            token: 'tok-stale',
            refreshCredentials
        });
        const prevFetch = globalThis.fetch;
        let fetchCount = 0;
        globalThis.fetch = jest.fn(async (_url, init) => {
            fetchCount += 1;
            const auth = init?.headers?.Authorization;
            if (auth === 'Bearer tok-stale') {
                return { status: 401, ok: false };
            }
            return {
                status: 200,
                ok: true,
                arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
            };
        });
        try {
            session._sleep = jest.fn(async () => true);
            await session.waitForLayoutRoomsStored(5_000);
            expect(refreshCredentials).toHaveBeenCalledTimes(2);
            expect(fetchCount).toBe(3);
        } finally {
            globalThis.fetch = prevFetch;
            session.disconnect();
        }
    });

    test('CL-1: non-promoted or failed connecting glyph hands unacknowledged adapter packets to HTTP before disconnect', async () => {
        const { session } = makeSession();
        try {
            await session.syncLiveDocumentIds([]);
            await session._wal.load('asset-sm');

            // (a) Deselected before connectWithCredentials resolves (else branch).
            let releaseDeselectedConnect;
            let deselectedAdapter;
            CloudAdapter.__control.connectImpl = (adapter) => {
                deselectedAdapter = adapter;
                const origDisconnect = adapter.disconnect;
                adapter.disconnect = jest.fn(() => {
                    adapter._unackedPackets = [];
                    origDisconnect();
                });
                return new Promise((resolve) => {
                    releaseDeselectedConnect = resolve;
                });
            };

            const connectA = session.syncLiveDocumentIds(['glyph:g-deselect']);
            await new Promise((r) => setTimeout(r, 0));
            expect(
                session.getGlyphTransportState('glyph:g-deselect')?.kind
            ).toBe('connecting');

            // Local edit captured by connecting adapter before WAL row is written.
            const envA = {
                ...makeEnvelope('tx-conn-deselect'),
                transactionId: 'tx-conn-deselect'
            };
            deselectedAdapter._unackedPackets = [
                {
                    update: new Uint8Array([7, 8, 9]),
                    collaborationMessage: envA,
                    clientTransactionId: 'tx-conn-deselect'
                }
            ];

            // Deselect the glyph while connecting (so `_desiredDocumentIds` no
            // longer contains it when `connectWithCredentials` resolves).
            session._desiredDocumentIds.delete('glyph:g-deselect');
            releaseDeselectedConnect();
            await connectA;
            await session.flushPendingHttpPublishes();

            expect(publishCloudDocumentUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    documentId: 'glyph:g-deselect',
                    clientTransactionId:
                        expect.stringContaining('tx-conn-deselect')
                })
            );

            // (b) connectWithCredentials fails without retry (catch branch).
            publishCloudDocumentUpdate.mockClear();
            let rejectFailedConnect;
            let failedAdapter;
            CloudAdapter.__control.connectImpl = (adapter) => {
                failedAdapter = adapter;
                const origDisconnect = adapter.disconnect;
                adapter.disconnect = jest.fn(() => {
                    adapter._unackedPackets = [];
                    origDisconnect();
                });
                return new Promise((_, reject) => {
                    rejectFailedConnect = reject;
                });
            };

            const connectB = session.syncLiveDocumentIds(['glyph:g-fail']);
            await new Promise((r) => setTimeout(r, 0));
            expect(session.getGlyphTransportState('glyph:g-fail')?.kind).toBe(
                'connecting'
            );

            const envB = {
                ...makeEnvelope('tx-conn-fail'),
                transactionId: 'tx-conn-fail'
            };
            failedAdapter._unackedPackets = [
                {
                    update: new Uint8Array([4, 5, 6]),
                    collaborationMessage: envB,
                    clientTransactionId: 'tx-conn-fail'
                }
            ];

            rejectFailedConnect(new Error('transient connect failure'));
            await connectB;
            await session.flushPendingHttpPublishes();

            expect(publishCloudDocumentUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    documentId: 'glyph:g-fail',
                    clientTransactionId: expect.stringContaining('tx-conn-fail')
                })
            );
        } finally {
            session.disconnect();
        }
    });

    test('CT-352: HTTP glyph publish triggers catch-up when ack lastLogId jumps ahead of local cursor', async () => {
        const {
            glyphLogCursorFor,
            rememberGlyphLogCursor
        } = require('../js/cloud-adapter-support');
        const docToken = {};
        const bridge = {
            ...makeBridge(),
            getDocumentResidencyToken: (docId) =>
                docId === 'glyph:g-race' ? docToken : null
        };
        const session = new CloudLiveSession({
            bridge,
            assetId: 'asset-race',
            token: 'tok-race',
            roomUrl: 'https://rooms.example/room',
            websiteBaseUrl: 'https://example.test'
        });
        const catchUpSpy = jest
            .spyOn(session, 'catchUpDocuments')
            .mockResolvedValue(undefined);
        try {
            await session.syncLiveDocumentIds([]);
            catchUpSpy.mockClear();

            // Case 0: fresh glyph (cursor 0) with first publish lastLogId 1 advances cursor to 1 without catch-up.
            publishCloudDocumentUpdate.mockImplementationOnce(async (opts) => {
                opts.onAck?.({ lastLogId: 1, partCount: 1 });
                return true;
            });
            bridge.emitLocalUpdate(
                new Uint8Array([0, 1, 2]),
                makeEnvelope('tx-0'),
                'glyph:g-race'
            );
            await session.flushPendingHttpPublishes();
            expect(glyphLogCursorFor(bridge, 'glyph:g-race')).toBe(1);
            expect(catchUpSpy).not.toHaveBeenCalled();

            // Case 1: consecutive lastLogId (cursor 1 + 1 = 2) advances cursor without catch-up.
            publishCloudDocumentUpdate.mockImplementationOnce(async (opts) => {
                opts.onAck?.({ lastLogId: 2, partCount: 1 });
                return true;
            });
            bridge.emitLocalUpdate(
                new Uint8Array([1, 2, 3]),
                makeEnvelope('tx-1'),
                'glyph:g-race'
            );
            await session.flushPendingHttpPublishes();
            expect(glyphLogCursorFor(bridge, 'glyph:g-race')).toBe(2);
            expect(catchUpSpy).not.toHaveBeenCalled();

            // Case 2: gap in lastLogId (cursor 2, ack lastLogId 4 > 3) proves a concurrent
            // collaborator row landed before our publish and triggers HTTP catch-up.
            publishCloudDocumentUpdate.mockImplementationOnce(async (opts) => {
                opts.onAck?.({ lastLogId: 4, partCount: 1 });
                return true;
            });
            bridge.emitLocalUpdate(
                new Uint8Array([4, 5, 6]),
                makeEnvelope('tx-2'),
                'glyph:g-race'
            );
            await session.flushPendingHttpPublishes();
            await new Promise((r) => setTimeout(r, 0));
            expect(catchUpSpy).toHaveBeenCalledWith(
                [{ documentId: 'glyph:g-race' }],
                { includeLiveDocuments: false, matchCoreRevision: false }
            );
        } finally {
            catchUpSpy.mockRestore();
            session.disconnect();
        }
    });

    test('CT-355: keeps glyph in _httpPublishedGlyphIdsNeedingCatchUp when catchUpDocuments skips it', async () => {
        const docToken = {};
        const bridge = {
            ...makeBridge(),
            getDocumentResidencyToken: (docId) =>
                docId === 'glyph:g-ct355' ? docToken : null
        };
        const session = new CloudLiveSession({
            bridge,
            assetId: 'asset-ct355',
            token: 'tok-ct355',
            roomUrl: 'https://rooms.example/room',
            websiteBaseUrl: 'https://example.test'
        });
        const catchUpSpy = jest.spyOn(session, 'catchUpDocuments');
        try {
            await session.syncLiveDocumentIds([]);
            catchUpSpy.mockClear();

            // When catchUpDocuments skips the document (e.g. connecting live adapter) and returns [],
            // the glyph must remain queued in _httpPublishedGlyphIdsNeedingCatchUp.
            catchUpSpy.mockResolvedValueOnce([]);
            publishCloudDocumentUpdate.mockImplementationOnce(async (opts) => {
                opts.onAck?.({ lastLogId: 3, partCount: 1 });
                return true;
            });
            bridge.emitLocalUpdate(
                new Uint8Array([1, 2, 3]),
                makeEnvelope('tx-ct355-skip'),
                'glyph:g-ct355'
            );
            await session.flushPendingHttpPublishes();
            await new Promise((r) => setTimeout(r, 0));
            expect(catchUpSpy).toHaveBeenCalledWith(
                [{ documentId: 'glyph:g-ct355' }],
                { includeLiveDocuments: false, matchCoreRevision: false }
            );
            expect(
                session._httpPublishedGlyphIdsNeedingCatchUp.has(
                    'glyph:g-ct355'
                )
            ).toBe(true);

            // Once catchUpDocuments actually catches up the document, remove it from the set.
            catchUpSpy.mockResolvedValueOnce(['glyph:g-ct355']);
            publishCloudDocumentUpdate.mockImplementationOnce(async (opts) => {
                opts.onAck?.({ lastLogId: 5, partCount: 1 });
                return true;
            });
            bridge.emitLocalUpdate(
                new Uint8Array([4, 5, 6]),
                makeEnvelope('tx-ct355-ok'),
                'glyph:g-ct355'
            );
            await session.flushPendingHttpPublishes();
            await new Promise((r) => setTimeout(r, 0));
            expect(
                session._httpPublishedGlyphIdsNeedingCatchUp.has(
                    'glyph:g-ct355'
                )
            ).toBe(false);
        } finally {
            catchUpSpy.mockRestore();
            session.disconnect();
        }
    });

    test('CT-357: markSignedOut transitions to signed-out, halts adapters, and allows resumeAfterSignIn', async () => {
        const bridge = makeBridge();
        const refreshCredentials = jest.fn().mockResolvedValue({
            token: 'fresh-tok',
            roomUrl: 'https://rooms.example/room'
        });
        const onConnectionStatus = jest.fn();
        const session = new CloudLiveSession({
            bridge,
            assetId: 'asset-ct357',
            token: 'tok-ct357',
            roomUrl: 'https://rooms.example/room',
            websiteBaseUrl: 'https://example.test',
            refreshCredentials,
            onConnectionStatus
        });
        try {
            await session.syncLiveDocumentIds([]);
            const coreAdapter = session.coreAdapter;
            expect(coreAdapter).toBeTruthy();
            coreAdapter.markSignedOut = jest.fn();

            session.markSignedOut();

            expect(session.sessionLifecycleState.kind).toBe('signed-out');
            expect(coreAdapter.markSignedOut).toHaveBeenCalledTimes(1);

            await session.resumeAfterSignIn();
            expect(refreshCredentials).toHaveBeenCalledTimes(1);
            expect(session.sessionLifecycleState.kind).toBe('active');
        } finally {
            session.disconnect();
        }
    });
});
