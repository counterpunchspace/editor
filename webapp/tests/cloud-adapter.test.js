const { webcrypto } = require('crypto');
const { TextDecoder, TextEncoder } = require('util');
Object.defineProperty(global, 'crypto', {
    value: webcrypto,
    configurable: true,
    writable: true
});
global.TextDecoder = TextDecoder;
global.TextEncoder = TextEncoder;

const {
    CloudAdapter,
    normalizeCloudRoomWebSocketUrl,
    normalizeCloudRoomHttpUrl,
    normalizeCloudShardHttpUrl,
    normalizeCloudShardLiveHttpUrl,
    normalizeCloudShardStatusHttpUrl,
    normalizeCloudShardWebSocketUrl,
    publishCloudDocumentUpdate
} = require('../js/cloud-adapter.ts');
const { MetadataFreeRemoteUpdateError } = require('../js/patch-sync-engine.ts');
const Y = require('yjs');

/** One single-chunk tail row frame payload, as the room pages it. */
function tailRowPayload(blob, transactionId = '') {
    const txn = new TextEncoder().encode(transactionId);
    const payload = new Uint8Array(12 + txn.length + blob.length);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 0, false);
    view.setUint32(4, 1, false);
    view.setUint32(8, txn.length, false);
    payload.set(txn, 12);
    payload.set(blob, 12 + txn.length);
    return payload;
}

/** A complete Yjs state; linked windows and seeds refuse anything else. */
function wholeDocState(tag = 'state') {
    const doc = new Y.Doc();
    doc.getMap('test').set('tag', tag);
    const bytes = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return bytes;
}
const { CloudDurableWal } = require('../js/cloud-durable-wal.ts');
const {
    createPackParser,
    encodePackErrorFrame,
    encodePackEndFrame,
    encodePackBody,
    PACK_FRAME_TYPE,
    SEED_PACK_MAX_SHARDS
} = require('../js/filesystem-plugins/cloud-shard-pack.ts');
const { encodePackFrame } = require('../js/generated/collab-protocol-pack.ts');

function encodeTestReceiptFrame(receipt) {
    const json = JSON.stringify(receipt);
    return encodePackFrame({
        type: PACK_FRAME_TYPE.RECEIPT,
        shardId: receipt.shardId,
        payload: Uint8Array.from(json, (ch) => ch.charCodeAt(0)),
        digest: receipt.checkpointSha256
    });
}
const { createLogEntry } = require('../js/change-log');
const {
    createLinkedWindowCatchUpEnvelope,
    createCollaborationMessageEnvelopeFromChangeLogEntries,
    createCollaborationMessageEnvelope,
    collaborationMessageKey
} = require('../js/collaboration-message.ts');

function packBytesResponse(bytes, status = 200) {
    const chunk = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(),
        body: {
            getReader() {
                let sent = false;
                return {
                    async read() {
                        if (sent) {
                            return { done: true, value: undefined };
                        }
                        sent = true;
                        return { done: false, value: chunk };
                    },
                    releaseLock() {}
                };
            }
        },
        text: async () => ''
    };
}

const TEST_YDOC_SCHEMA_VERSION = 7;
const TEST_REQUIRED_CAPABILITIES = {
    durableWal: 1,
    certifiedGeneration: 1,
    packetEnvelope: 1,
    glyphTombstones: 1,
    glyphQuotaReservation: 1,
    writeReceipts: 1,
    dualDigests: 1,
    writeReceipts: 1,
    dualDigests: 1
};

function createIndexedDbMock(seedRecords = []) {
    const records = new Map(
        seedRecords.map((record) => [
            `${record.assetId}:${record.documentId || 'font-core'}:${record.clientTransactionId}`,
            {
                key: `${record.assetId}:${record.documentId || 'font-core'}:${record.clientTransactionId}`,
                attempts: 0,
                ...record
            }
        ])
    );

    const store = {
        indexNames: {
            contains: jest.fn(() => true)
        },
        createIndex: jest.fn(),
        index: jest.fn(() => ({
            getAll: jest.fn((assetId) => {
                const request = {
                    result: Array.from(records.values()).filter(
                        (record) => record.assetId === assetId
                    ),
                    onerror: null
                };
                Object.defineProperty(request, 'onsuccess', {
                    configurable: true,
                    set(fn) {
                        this._onsuccess = fn;
                        if (typeof fn === 'function') {
                            fn();
                        }
                    },
                    get() {
                        return this._onsuccess;
                    }
                });
                return request;
            })
        })),
        put: jest.fn((value) => {
            records.set(value.key, value);
        }),
        get: jest.fn((key) => {
            const request = {
                result: records.get(key),
                onerror: null
            };
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                set(fn) {
                    this._onsuccess = fn;
                    if (typeof fn === 'function') {
                        fn();
                    }
                },
                get() {
                    return this._onsuccess;
                }
            });
            return request;
        }),
        delete: jest.fn((key) => {
            records.delete(key);
        }),
        getAll: jest.fn(() => {
            const request = {
                result: Array.from(records.values()),
                onerror: null
            };
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                set(fn) {
                    this._onsuccess = fn;
                    if (typeof fn === 'function') {
                        fn();
                    }
                },
                get() {
                    return this._onsuccess;
                }
            });
            return request;
        })
    };

    const db = {
        objectStoreNames: {
            contains: jest.fn((name) => name === 'pending-transactions')
        },
        createObjectStore: jest.fn(() => store),
        deleteObjectStore: jest.fn(),
        transaction: jest.fn(() => {
            const transaction = {
                objectStore: jest.fn(() => store),
                onerror: null,
                onabort: null,
                error: null
            };
            Object.defineProperty(transaction, 'oncomplete', {
                configurable: true,
                set(fn) {
                    this._oncomplete = fn;
                    if (typeof fn === 'function') {
                        fn();
                    }
                },
                get() {
                    return this._oncomplete;
                }
            });
            return transaction;
        }),
        close: jest.fn()
    };

    return {
        records,
        open: jest.fn(() => {
            const request = {
                result: db,
                transaction: {
                    objectStore: jest.fn(() => store)
                },
                onerror: null,
                error: null
            };
            // Skip upgrade path — the mock already has the store.
            Object.defineProperty(request, 'onupgradeneeded', {
                configurable: true,
                set() {},
                get() {
                    return null;
                }
            });
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                set(fn) {
                    this._onsuccess = fn;
                    if (typeof fn === 'function') {
                        fn();
                    }
                },
                get() {
                    return this._onsuccess;
                }
            });
            return request;
        })
    };
}

async function flushCloudIo(adapter) {
    if (!global.indexedDB) {
        global.indexedDB = createIndexedDbMock();
    }
    if (adapter?._outboundPersistChain) {
        await adapter._outboundPersistChain.catch(() => {});
    }
    for (let i = 0; i < 12; i += 1) {
        await Promise.resolve();
    }
}

const { decodeLiveUpdatePayload } = require('../js/cloud-adapter-frames.ts');
const LIVE_UPDATE_FRAME_TYPE = 4;
/** Outbound updates are room frames: [type][logId hi][logId lo][len][payload]. */
function decodeSentLiveUpdateFrame(frame) {
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    expect(view.getUint32(0, false)).toBe(LIVE_UPDATE_FRAME_TYPE);
    expect(view.getUint32(12, false)).toBe(frame.byteLength - 16);
    return decodeLiveUpdatePayload(frame.subarray(16));
}

function ensureTestWebSocketOpen() {
    // jsdom's WebSocket.OPEN is read-only; replace the constructor when needed.
    if (
        global.WebSocket?.OPEN === 1 &&
        global.WebSocket?.name === 'FakeWebSocket'
    ) {
        return;
    }
    function FakeWebSocket() {}
    FakeWebSocket.CONNECTING = 0;
    FakeWebSocket.OPEN = 1;
    FakeWebSocket.CLOSING = 2;
    FakeWebSocket.CLOSED = 3;
    global.WebSocket = FakeWebSocket;
}

function makeLiveCollabMessage(overrides = {}) {
    const changeLogEntries = [
        createLogEntry({
            timestamp: 1,
            windowId: 'client-1',
            windowRoleLabel: 'main',
            transactionLabel: overrides.transactionLabel || 'Live edit',
            transactionId: overrides.transactionId || 1,
            op: 'set',
            undoScope: 'layer',
            path: overrides.path || 'glyphs.A:layers.L0:width',
            oldValue: overrides.oldValue ?? 600,
            newValue: overrides.newValue ?? 700,
            workerReplayTargets: []
        })
    ];
    return createCollaborationMessageEnvelopeFromChangeLogEntries(
        changeLogEntries,
        {
            localSequence:
                overrides.localSequence || overrides.transactionId || 1,
            source: 'cloud-adapter.test',
            windowId: 'client-1'
        }
    );
}

async function seedAdapterWal(adapter, update, collaborationMessage) {
    global.indexedDB = createIndexedDbMock();
    const clientTransactionId = collaborationMessageKey(collaborationMessage);
    await adapter._wal.append({
        assetId: adapter._assetId,
        documentId: adapter._documentId,
        clientTransactionId,
        updateBytes: update,
        collaborationMessage,
        state: 'applied',
        createdAt: Date.now(),
        attempts: 0
    });
    return clientTransactionId;
}

describe('CloudAdapter room worker defaults', () => {
    it('holds a glyph-revision packet until the glyph rows it announces are acked', async () => {
        let pending = true;
        let onWalChange = null;
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._wal = {
            transactionIdsFor: () => new Set(['core-1']),
            isHeldStaged: () => false,
            hasPendingDependencies: () => pending,
            pendingCountFor: () => 0,
            onChange: (listener) => {
                onWalChange = listener;
                return () => {};
            }
        };
        const send = jest.fn();
        adapter._ws = { readyState: WebSocket.OPEN, send };
        adapter._bridge = {};
        adapter._clientId = 'client-1';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._pendingOutboundPackets = [
            {
                update: new Uint8Array([1, 2, 3]),
                collaborationMessage: makeLiveCollabMessage({
                    transactionId: 1,
                    path: 'glyphs.A:name'
                }),
                clientTransactionId: 'core-1'
            }
        ];
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).not.toHaveBeenCalled();
        expect(adapter._pendingOutboundPackets).toHaveLength(1);
        // The glyph row is acked: the stamp goes out.
        pending = false;
        onWalChange();
        await Promise.resolve();
        expect(send).toHaveBeenCalledTimes(1);
        expect(adapter._pendingOutboundPackets).toHaveLength(0);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('relays font-core server state to linked windows', () => {
        const relay = jest.fn();
        const originalRole = window.windowRole;
        const originalSync = window.windowSync;
        window.windowRole = { isMainWindow: () => true };
        window.windowSync = { broadcastCloudRelayUpdate: relay };
        try {
            const adapter = new CloudAdapter({
                assetId: 'asset-123',
                documentId: 'font-core'
            });
            const coreState = wholeDocState('core');
            adapter._bridge = {
                applyFullState: jest.fn(),
                mergeRemoteUpdates: jest.fn(),
                encodeDocumentState: jest.fn(() => coreState)
            };
            adapter._applyServerStateToBridge(new Uint8Array([1, 2]));
            expect(relay).toHaveBeenCalledWith(
                coreState,
                expect.anything(),
                'font-core'
            );
        } finally {
            window.windowRole = originalRole;
            window.windowSync = originalSync;
        }
    });

    it('relays a live update to linked windows even when main already had it', () => {
        const relay = jest.fn();
        const originalRole = window.windowRole;
        const originalSync = window.windowSync;
        window.windowRole = { isMainWindow: () => true };
        window.windowSync = { broadcastCloudRelayUpdate: relay };
        try {
            const adapter = new CloudAdapter({
                assetId: 'asset-123',
                documentId: 'glyph:g1'
            });
            // Main’s document did not change (it had the bytes); a linked
            // window may still lack them. The bytes are integrated: true.
            adapter._bridge = { applyRemoteUpdate: jest.fn(() => false) };
            const envelope = { source: 'cloud', messageId: 'm1' };
            const update = new Uint8Array([1, 2, 3]);
            expect(adapter._applyRemoteUpdate(update, [envelope])).toBe(true);
            expect(relay).toHaveBeenCalledWith(update, envelope, 'glyph:g1');
        } finally {
            window.windowRole = originalRole;
            window.windowSync = originalSync;
        }
    });

    it('an ack after the socket is connected reports nothing and fetches no status', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status) => statuses.push(status)
        });
        adapter._applyStatusToLifecycle('connected');
        adapter._refreshCompactStatus = jest.fn();
        await adapter._maybeMarkInitialSyncConnected();
        expect(statuses).toEqual([]);
        expect(adapter._refreshCompactStatus).not.toHaveBeenCalled();
    });
});

describe('normalizeCloudRoomWebSocketUrl', () => {
    it('converts https room urls to wss', () => {
        expect(
            normalizeCloudRoomWebSocketUrl(
                'https://rooms.example.com/room/asset-123',
                'https://editor.counterpunch.space'
            )
        ).toBe('wss://rooms.example.com/room/asset-123');
    });

    it('resolves relative room urls against the website base url', () => {
        expect(
            normalizeCloudRoomWebSocketUrl(
                '/api/cloud/room/asset-123',
                'https://editor.counterpunch.space'
            )
        ).toBe('wss://editor.counterpunch.space/api/cloud/room/asset-123');
    });

    it('does not rewrite localhost room urls to a production hostname', () => {
        expect(
            normalizeCloudRoomWebSocketUrl(
                'ws://localhost:8787/room/asset-123',
                'https://editor.counterpunch.space'
            )
        ).toBe('ws://localhost:8787/room/asset-123');
    });
});

describe('CloudAdapter outbound updates', () => {
    afterEach(() => {
        delete global.indexedDB;
    });

    it('treats transient websocket transport errors as reconnecting', async () => {
        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                socket = this;
            }

            close() {}
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            socket.onerror();

            expect(statuses).toContainEqual({
                status: 'connecting',
                detail: 'WebSocket error (wss://rooms.example.com/room/asset-123)'
            });
        } finally {
            global.WebSocket = originalWebSocket;
        }
    });

    it('marks access revoked when refreshCredentials fails with 403 on reconnect', async () => {
        const openWebSocket = jest.fn().mockResolvedValue(undefined);
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            refreshCredentials: async () => {
                throw new Error(
                    'room-token request failed: 403 {"error":"Forbidden"}'
                );
            }
        });
        adapter._openWebSocket = openWebSocket;
        adapter._directConnection = {
            token: 'stale-token',
            roomUrl: 'wss://rooms.example.com/room/asset-123'
        };

        await adapter._reconnectDirectConnection();

        const snapshot = adapter.getAccessSnapshot();
        expect(snapshot.reconnectForbidden).toBe(true);
        expect(snapshot.accessRevoked).toBe(true);
        expect(openWebSocket).not.toHaveBeenCalled();
    });

    it('imports persisted mutation history from sync-response bootstrap as collaborator items, not undo history', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const historyEntry = createLogEntry({
            timestamp: 1,
            windowId: 'client-1',
            windowRoleLabel: 'main',
            transactionLabel: 'Bootstrap',
            transactionId: 1,
            op: 'set',
            undoScope: 'glyph',
            path: 'glyphs.A:name',
            oldValue: 'A',
            newValue: 'A.alt',
            editSource: 'mouse-drag-sidebearing',
            workerReplayTargets: []
        });
        const collaborationMessageHistory = [
            createCollaborationMessageEnvelopeFromChangeLogEntries(
                [historyEntry],
                {
                    localSequence: 1,
                    source: 'cloud-adapter.test',
                    windowId: 'client-1'
                }
            )
        ];
        const pendingEntry = createLogEntry({
            timestamp: 2,
            windowId: 'client-1',
            windowRoleLabel: 'main',
            transactionLabel: 'Pending Local',
            transactionId: 2,
            op: 'set',
            undoScope: 'glyph',
            path: 'glyphs.B:name',
            oldValue: 'B',
            newValue: 'B.alt',
            workerReplayTargets: []
        });
        adapter._pendingDurabilityMessages = [
            createCollaborationMessageEnvelopeFromChangeLogEntries(
                [pendingEntry],
                {
                    localSequence: 2,
                    source: 'cloud-adapter.test',
                    windowId: 'client-1'
                }
            )
        ];
        const bridge = {
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn(),
            applyFullState: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        adapter._bridge = bridge;
        adapter._registerOutboundHook = jest.fn();
        adapter._finishInitialSyncAfterPages = jest.fn();

        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                update: Buffer.from([1, 2, 3]).toString('base64'),
                serverStateVector: Buffer.from([4, 5, 6]).toString('base64'),
                collaborationMessageHistory
            })
        );

        // The room’s history is not undo history: undo is author-only.
        expect(bridge.mergeImportedChangeLog).not.toHaveBeenCalled();
        expect(bridge.mergeImportedCollaborationMessages).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({
                    historyItemId:
                        collaborationMessageHistory[0].metadata.historyItemId,
                    editSource: 'mouse-drag-sidebearing'
                }),
                expect.objectContaining({
                    historyItemId:
                        adapter._pendingDurabilityMessages[0].metadata
                            .historyItemId,
                    editSource: null
                })
            ])
        );
        expect(bridge.applyFullState).toHaveBeenCalledWith(
            new Uint8Array([1, 2, 3])
        );
        expect(adapter._finishInitialSyncAfterPages).toHaveBeenCalledWith(
            new Uint8Array([4, 5, 6])
        );
    });

    it('reapplies unsent local updates after a checkpoint rebaseline', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const unsent = new Uint8Array([9, 9, 9]);
        adapter._pendingOutboundPackets = [{ update: unsent }];
        const bridge = {
            applyFullState: jest.fn(),
            mergeRemoteUpdates: jest.fn()
        };
        adapter._bridge = bridge;
        adapter._applyServerStateToBridge(new Uint8Array([1, 2, 3]));
        expect(bridge.applyFullState).toHaveBeenCalledWith(
            new Uint8Array([1, 2, 3])
        );
        expect(bridge.mergeRemoteUpdates).toHaveBeenCalledWith([unsent]);
        expect(adapter._pendingOutboundPackets).toEqual([{ update: unsent }]);
    });

    it('requests additional sync pages until hasMore is false', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const sent = [];
        adapter._ws = {
            readyState: 1,
            send: (payload) => {
                sent.push(JSON.parse(payload));
            }
        };
        adapter._bridge = {
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn(),
            applyFullState: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._applyServerState = jest.fn().mockReturnValue(true);
        const finishSpy = jest.spyOn(adapter, '_finishInitialSyncAfterPages');

        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                update: Buffer.from([1]).toString('base64'),
                hasMore: true,
                throughLogId: 50,
                collaborationMessageHistory: []
            })
        );

        expect(adapter._appliedLogId).toBe(50);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
            type: 'sync-request',
            appliedLogId: 50
        });

        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                update: Buffer.from([2]).toString('base64'),
                hasMore: false,
                throughLogId: 100,
                collaborationMessageHistory: []
            })
        );

        expect(finishSpy).toHaveBeenCalledTimes(1);
        expect(adapter.initialSyncState.kind === 'synced').toBe(true);
        finishSpy.mockRestore();
    });

    it('sets appliedLogId to the R2 checkpoint after bootstrap', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._bridge = {
            applyFullState: jest.fn(),
            applyDocumentCheckpoint: jest.fn(),
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn()
        };
        const originalFetch = global.fetch;
        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ 'X-Checkpoint-Log-Id': '12' }),
            arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
        }));
        try {
            await adapter._bootstrapFromR2(
                'token',
                'wss://rooms.example.com/room/asset-123/shards/font-core'
            );
            expect(adapter._checkpointLogId).toBe(12);
            expect(adapter._appliedLogId).toBe(12);
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('keeps appliedLogId across reconnect when bootstrap is skipped', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 44;
        adapter._checkpointLogId = 40;
        adapter._canSkipBootstrapOnReconnect = true;
        adapter._resetBootstrapStateForReconnect();
        expect(adapter._appliedLogId).toBe(44);
        expect(adapter._checkpointLogId).toBe(40);
    });

    it('a synced socket that drops (or whose token expires) resumes from its cursor without a checkpoint download', async () => {
        const originalWebSocket = global.WebSocket;
        const sockets = [];
        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                sockets.push(this);
            }
        }
        global.WebSocket = FakeWebSocket;
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            documentId: 'kerning:0'
        });
        jest.spyOn(adapter, '_scheduleReconnect').mockImplementation(() => {});
        const bootstrap = jest
            .spyOn(adapter, '_bootstrapFromR2')
            .mockResolvedValue(undefined);
        try {
            await adapter.connectWithCredentials(
                { onLocalUpdate: jest.fn(), offLocalUpdate: jest.fn() },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );
            // It synced through log id 44, then the room closed it.
            adapter._canSkipBootstrapOnReconnect = true;
            adapter._appliedLogId = 44;
            sockets[0].onclose?.({ code: 4008, reason: 'token-expired' });
            expect(adapter._canSkipBootstrapOnReconnect).toBe(true);
            expect(adapter._appliedLogId).toBe(44);

            await adapter._reconnectDirectConnection();
            expect(bootstrap).not.toHaveBeenCalled();
            sockets[1].onopen?.();
            adapter._transitionInitialSync({ kind: 'idle' });
            adapter._sendInitialSyncRequest(sockets[1]);
            const syncRequest = sockets[1].send.mock.calls
                .map(([frame]) => JSON.parse(frame))
                .find((frame) => frame.type === 'sync-request');
            expect(syncRequest.appliedLogId).toBe(44);
        } finally {
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('a socket that never synced still downloads the checkpoint when it reconnects', async () => {
        const originalWebSocket = global.WebSocket;
        const sockets = [];
        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn();
                sockets.push(this);
            }
        }
        global.WebSocket = FakeWebSocket;
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            documentId: 'kerning:0'
        });
        jest.spyOn(adapter, '_scheduleReconnect').mockImplementation(() => {});
        const bootstrap = jest
            .spyOn(adapter, '_bootstrapFromR2')
            .mockResolvedValue(undefined);
        try {
            await adapter.connectWithCredentials(
                { onLocalUpdate: jest.fn(), offLocalUpdate: jest.fn() },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );
            sockets[0].onclose?.({ code: 1006, reason: '' });
            expect(adapter._canSkipBootstrapOnReconnect).toBe(false);
            await adapter._reconnectDirectConnection();
            expect(bootstrap).toHaveBeenCalled();
        } finally {
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('forces a checkpoint bootstrap after rebaseline is required', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._canSkipBootstrapOnReconnect = true;
        adapter._checkpointLogId = 40;
        adapter._appliedLogId = 44;
        adapter._ws = { close: jest.fn() };

        adapter._handleMessage(
            JSON.stringify({
                type: 'rebaseline-required',
                currentCheckpointLogId: 50
            })
        );

        expect(adapter._canSkipBootstrapOnReconnect).toBe(false);
        expect(adapter._checkpointLogId).toBeNull();
        expect(adapter._appliedLogId).toBeNull();
    });

    it('does not advance appliedLogId when applying a sync page fails', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 10;
        adapter._bridge = {
            applyFullState: jest.fn(),
            applyDocumentCheckpoint: jest.fn(),
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn()
        };
        adapter._applyServerStateToBridge = jest.fn(() => {
            throw new Error('apply failed');
        });
        adapter._ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                update: Buffer.from([1]).toString('base64'),
                hasMore: true,
                throughLogId: 50,
                collaborationMessageHistory: []
            })
        );
        expect(adapter._appliedLogId).toBe(10);
        expect(adapter._ws.send).not.toHaveBeenCalled();
    });

    it('stops the document at once when the room’s state does not apply', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._bridge = { markDocumentBroken: jest.fn() };
        adapter._applyServerStateToBridge = jest.fn(() => {
            throw new Error('apply failed');
        });
        const close = jest.fn();
        adapter._ws = { readyState: 1, send: jest.fn(), close };
        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                update: Buffer.from([1]).toString('base64'),
                collaborationMessageHistory: []
            })
        );
        expect(close).toHaveBeenCalledWith(4000, 'server-state-rejected');
        expect(adapter._pendingTerminalCloseDetail).toBe('apply failed');
        expect(adapter._bridge.markDocumentBroken).toHaveBeenCalledWith(
            'font-core',
            expect.objectContaining({ message: 'apply failed' })
        );
        expect(adapter.status).toBe('error');
        adapter.disconnect?.();
    });

    it('a framed sync page that fails to apply is fatal and keeps the cursor', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 4;
        adapter._bridge = { markDocumentBroken: jest.fn() };
        adapter._applyServerStateToBridge = jest.fn(() => {
            throw new Error('page did not apply');
        });
        const close = jest.fn();
        adapter._ws = { readyState: 1, send: jest.fn(), close };
        adapter._transitionInitialSync({
            kind: 'receiving-page',
            timer: null,
            meta: {
                hasMore: true,
                throughLogId: 5,
                serverStateVector: new Uint8Array()
            },
            tailFrames: [
                {
                    type: 2,
                    logId: 5,
                    payload: tailRowPayload(new Uint8Array([7]))
                }
            ],
            checkpointLogId: 0,
            serverStateApplied: false
        });
        adapter._finishFramedSyncPage(5);
        expect(adapter._appliedLogId).toBe(4);
        expect(adapter._ws.send).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledWith(4000, 'sync-page-failed');
        expect(adapter.status).toBe('error');
    });

    it('a sync page with a hole in its rows is a protocol error', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 4;
        adapter._bridge = { markDocumentBroken: jest.fn() };
        adapter._applyServerStateToBridge = jest.fn();
        const close = jest.fn();
        adapter._ws = { readyState: 1, send: jest.fn(), close };
        adapter._transitionInitialSync({
            kind: 'receiving-page',
            timer: null,
            meta: {
                hasMore: false,
                throughLogId: 7,
                serverStateVector: new Uint8Array()
            },
            tailFrames: [
                {
                    type: 2,
                    logId: 5,
                    payload: tailRowPayload(new Uint8Array([7]))
                },
                {
                    type: 2,
                    logId: 7,
                    payload: tailRowPayload(new Uint8Array([8]))
                }
            ],
            checkpointLogId: 0,
            serverStateApplied: false
        });
        adapter._finishFramedSyncPage(7);
        expect(adapter._applyServerStateToBridge).not.toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(4);
        expect(adapter._pendingTerminalCloseDetail).toMatch(
            /does not follow 5/
        );
    });

    it('slows reconnects in a hidden tab with nothing to send', () => {
        const {
            cloudReconnectDelayMs,
            CLOUD_RECONNECT_IDLE_AFTER_ATTEMPTS,
            CLOUD_RECONNECT_IDLE_MAX_MS,
            CLOUD_RECONNECT_MAX_MS
        } = require('../js/cloud-adapter-support.ts');
        const late = CLOUD_RECONNECT_IDLE_AFTER_ATTEMPTS;
        // A visible tab, or one with unsent edits, keeps the 30 s ceiling.
        expect(cloudReconnectDelayMs(late)).toBeLessThanOrEqual(
            CLOUD_RECONNECT_MAX_MS * 1.2
        );
        // The first attempts stay quick even when hidden.
        expect(cloudReconnectDelayMs(late - 1, true)).toBeLessThanOrEqual(
            CLOUD_RECONNECT_MAX_MS * 1.2
        );
        expect(cloudReconnectDelayMs(late, true)).toBeGreaterThanOrEqual(
            CLOUD_RECONNECT_IDLE_MAX_MS * 0.8
        );
    });

    const liveUpdate = (logId, clientId = 'peer') =>
        JSON.stringify({
            type: 'update',
            clientId,
            seq: 1,
            logId,
            update: Buffer.from([1, 2, 3]).toString('base64')
        });

    it('advances appliedLogId for live updates only after the Yjs apply', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 3;
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._bridge = {
            applyRemoteUpdate: jest.fn().mockReturnValue(true)
        };
        adapter._handleMessage(liveUpdate(4));
        expect(adapter._appliedLogId).toBe(3);
        await Promise.resolve();
        expect(adapter._bridge.applyRemoteUpdate).toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(4);
    });

    it('buffers live rows during the first sync and applies only those after the pages', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 3;
        adapter._bridge = {
            applyRemoteUpdate: jest.fn().mockReturnValue(true),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._wal = {
            replayableRecords: () => [],
            transactionIdsFor: () => new Set(),
            pendingCountFor: () => 0,
            onChange: () => () => {}
        };
        adapter._handleMessage(liveUpdate(5));
        adapter._handleMessage(liveUpdate(6));
        await Promise.resolve();
        // The pages have not reached them: nothing applies, no cursor move.
        expect(adapter._bridge.applyRemoteUpdate).not.toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(3);
        // The last page ends at 5: row 5 is skipped, row 6 applies.
        adapter._appliedLogId = 5;
        adapter._finishInitialSyncAfterPages();
        await Promise.resolve();
        expect(adapter._bridge.applyRemoteUpdate).toHaveBeenCalledTimes(1);
        expect(adapter._appliedLogId).toBe(6);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('a live row after a hole is a protocol error and applies nothing', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 3;
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._bridge = {
            applyRemoteUpdate: jest.fn().mockReturnValue(true),
            markDocumentBroken: jest.fn()
        };
        const close = jest.fn();
        adapter._ws = { readyState: 1, send: jest.fn(), close };
        adapter._handleMessage(liveUpdate(5));
        await Promise.resolve();
        expect(adapter._bridge.applyRemoteUpdate).not.toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(3);
        expect(close).toHaveBeenCalledWith(4000, 'protocol-error');
        expect(adapter._pendingTerminalCloseDetail).toMatch(
            /rows between are missing/
        );
        expect(adapter.status).toBe('error');
    });

    it('an ack steps the cursor over this window’s own rows after the peer rows before them', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 3;
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._bridge = {
            applyRemoteUpdate: jest.fn().mockReturnValue(true)
        };
        adapter._ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
        adapter._wal = {
            acknowledgeMany: jest.fn(async () => {}),
            pendingCountFor: () => 0,
            onChange: () => () => {}
        };
        // Peer row 4, then our own rows 5–6 (acked), then peer row 7.
        adapter._handleMessage(liveUpdate(4));
        adapter._handleMessage(
            JSON.stringify({
                type: 'ack',
                seq: 1,
                durable: true,
                clientTransactionId: 'own-1',
                lastLogId: 6
            })
        );
        expect(adapter._appliedLogId).toBe(6);
        adapter._handleMessage(liveUpdate(7));
        await Promise.resolve();
        expect(adapter._bridge.applyRemoteUpdate).toHaveBeenCalledTimes(2);
        expect(adapter._appliedLogId).toBe(7);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('an ack whose own rows start past a missing peer row is a protocol error', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 3;
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._bridge = {
            applyRemoteUpdate: jest.fn().mockReturnValue(true),
            markDocumentBroken: jest.fn()
        };
        const close = jest.fn();
        adapter._ws = { readyState: 1, send: jest.fn(), close };
        adapter._wal = {
            acknowledgeMany: jest.fn(async () => {}),
            pendingCountFor: () => 0,
            onChange: () => () => {}
        };
        // Peer row 4 never reached this socket; our rows are 5–6.
        adapter._handleMessage(
            JSON.stringify({
                type: 'ack',
                seq: 1,
                durable: true,
                clientTransactionId: 'own-1',
                firstLogId: 5,
                lastLogId: 6
            })
        );
        expect(adapter._appliedLogId).toBe(3);
        expect(close).toHaveBeenCalledWith(4000, 'protocol-error');
        expect(adapter._bridge.markDocumentBroken).toHaveBeenCalled();
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('an ack that is not durable never moves the cursor', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 3;
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._bridge = { applyRemoteUpdate: jest.fn() };
        adapter._ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
        adapter._handleMessage(
            JSON.stringify({
                type: 'ack',
                seq: 1,
                durable: false,
                clientTransactionId: 'own-1',
                lastLogId: 6
            })
        );
        expect(adapter._appliedLogId).toBe(3);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('the last JSON sync page sets the cursor to its end', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 2;
        adapter._applyServerState = jest.fn(() => true);
        adapter._finishInitialSyncAfterPages = jest.fn();
        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                updates: [Buffer.from([1]).toString('base64')],
                throughLogId: 9,
                collaborationMessageHistory: []
            })
        );
        expect(adapter._finishInitialSyncAfterPages).toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(9);
    });

    it('a glyph’s sync page never marks writes as applied that its history only names', () => {
        // A deployed room can name writes of later pages there (CT-75).
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            documentId: 'glyph:abc'
        });
        const applyDocumentCatchUp = jest.fn(() => true);
        adapter._bridge = {
            applyDocumentCatchUp,
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn()
        };
        adapter._applySyncCollaborationHistory([
            {
                ...createLinkedWindowCatchUpEnvelope('glyph:abc', 'writer'),
                glyphRevision: 'writer:9'
            }
        ]);
        const row = new Uint8Array([1, 2, 3]);
        expect(adapter._applyServerStateToBridge(row)).toBe(true);
        expect(applyDocumentCatchUp).toHaveBeenCalledTimes(1);
        expect(applyDocumentCatchUp).toHaveBeenCalledWith('glyph:abc', row);
    });

    it('a sync page missing a chunk of a transaction applies nothing', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._appliedLogId = 3;
        adapter._bridge = {
            applyDocumentCatchUp: jest.fn(),
            applyFullState: jest.fn(),
            markDocumentBroken: jest.fn()
        };
        const close = jest.fn();
        adapter._ws = { readyState: 1, send: jest.fn(), close };
        const chunk = (index, total) => {
            const txn = Buffer.from('tx-1');
            const payload = new Uint8Array(12 + txn.length + 1);
            const view = new DataView(payload.buffer);
            view.setUint32(0, index, false);
            view.setUint32(4, total, false);
            view.setUint32(8, txn.length, false);
            payload.set(txn, 12);
            return payload;
        };
        adapter._transitionInitialSync({
            kind: 'receiving-page',
            timer: null,
            meta: {
                hasMore: true,
                throughLogId: 4,
                serverStateVector: new Uint8Array()
            },
            tailFrames: [{ type: 2, logId: 4, payload: chunk(0, 2) }],
            checkpointLogId: 0,
            serverStateApplied: false
        });
        adapter._finishFramedSyncPage(4);
        expect(adapter._bridge.applyFullState).not.toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(3);
        expect(adapter._pendingTerminalCloseDetail).toMatch(/1 of 2 chunks/);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('applies glyph-room sync-response to that shard without rewriting font-core', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            documentId: 'glyph:abc'
        });
        const originalFontCompilation = window.fontCompilation;
        window.fontCompilation = {
            isInitialized: true,
            seedWorkerYDocFromState: jest.fn(() => Promise.resolve()),
            seedWorkerDocumentSet: jest.fn(() => Promise.resolve()),
            setWorkerCacheDocumentReady: jest.fn()
        };
        const bridge = {
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn(),
            applyFullState: jest.fn(),
            applyDocumentCheckpoint: jest.fn(),
            encodeBridgeState: jest.fn(() => new Uint8Array([9])),
            encodeDocumentSet: jest.fn(() => [
                { documentId: 'font-core', bytes: new Uint8Array([1]) }
            ]),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        try {
            adapter._bridge = bridge;
            adapter._registerOutboundHook = jest.fn();
            adapter._finishInitialSyncAfterPages = jest.fn();
            adapter._handleMessage(
                JSON.stringify({
                    type: 'sync-response',
                    update: Buffer.from([1, 2, 3]).toString('base64'),
                    serverStateVector: Buffer.from([4, 5, 6]).toString(
                        'base64'
                    ),
                    collaborationMessageHistory: []
                })
            );

            expect(bridge.applyDocumentCheckpoint).toHaveBeenCalledWith(
                'glyph:abc',
                new Uint8Array([1, 2, 3])
            );
            expect(bridge.applyFullState).not.toHaveBeenCalled();
            expect(
                window.fontCompilation.seedWorkerDocumentSet
            ).not.toHaveBeenCalled();
            expect(
                window.fontCompilation.seedWorkerYDocFromState
            ).not.toHaveBeenCalled();
        } finally {
            window.fontCompilation = originalFontCompilation;
        }
    });

    it('retains pending outbound packets when the websocket is unavailable', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const packet = {
            update: new Uint8Array([1, 2, 3]),
            collaborationMessage: null
        };

        adapter._bridge = {
            advanceBroadcastLogCursor: jest.fn()
        };
        adapter._pendingOutboundPackets = [packet];
        adapter._outboundFlushScheduled = true;

        adapter._flushPendingOutboundUpdates();

        expect(adapter._pendingOutboundPackets).toEqual([packet]);
        expect(adapter._outboundFlushScheduled).toBe(false);
    });

    it('rebuilds the Rust worker bridge state before reporting sync-response connected', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const serverUpdate = new Uint8Array([1, 2, 3]);
        const serverStateVector = new Uint8Array([4, 5, 6]);
        const workerSeedState = new Uint8Array([7, 8, 9]);
        let resolveWorkerSeed;
        const workerSeedPromise = new Promise((resolve) => {
            resolveWorkerSeed = resolve;
        });
        const originalFontCompilation = window.fontCompilation;
        const originalFontManager = window.fontManager;

        try {
            window.fontCompilation = {
                isInitialized: true,
                seedWorkerYDocFromState: jest.fn(() => workerSeedPromise),
                setWorkerCacheDocumentReady: jest.fn(),
                hasWorkerCacheDocument: jest.fn(() => false)
            };
            window.fontManager = {
                recordFullFontCrossing: jest.fn(),
                acknowledgeWorkerBridgeReseed: jest.fn()
            };

            adapter._bridge = {
                mergeImportedChangeLog: jest.fn(),
                mergeImportedCollaborationMessages: jest.fn(),
                applyFullState: jest.fn(),
                encodeBridgeState: jest.fn(() => workerSeedState),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };

            adapter._handleMessage(
                JSON.stringify({
                    type: 'sync-response',
                    update: Buffer.from(serverUpdate).toString('base64'),
                    serverStateVector:
                        Buffer.from(serverStateVector).toString('base64'),
                    collaborationMessageHistory: []
                })
            );

            expect(adapter._bridge.applyFullState).toHaveBeenCalledWith(
                serverUpdate
            );
            expect(adapter._bridge.encodeBridgeState).toHaveBeenCalled();
            expect(
                window.fontCompilation.seedWorkerYDocFromState
            ).toHaveBeenCalledWith(workerSeedState);
            expect(statuses).not.toContainEqual({
                status: 'connected',
                detail: undefined
            });

            resolveWorkerSeed();
            await workerSeedPromise;
            await flushCloudIo(adapter);

            expect(
                window.fontManager.acknowledgeWorkerBridgeReseed
            ).toHaveBeenCalled();
            expect(statuses).toContainEqual({
                status: 'connected',
                detail: undefined
            });
        } finally {
            window.fontCompilation = originalFontCompilation;
            window.fontManager = originalFontManager;
            adapter.disconnect();
        }
    });

    it('seeds a still-starting worker with the bridge after the sync-response row, not the bridge-init copy', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-late-worker',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const preSyncSet = [
            { documentId: 'font-core', bytes: new Uint8Array([1]) }
        ];
        const postSyncSet = [
            { documentId: 'font-core', bytes: new Uint8Array([1, 2]) }
        ];
        let currentSet = preSyncSet;
        let resolveInitialize;
        let resolveInitialSeed;
        const initialSeed = new Promise((resolve) => {
            resolveInitialSeed = resolve;
        });
        const originalFontCompilation = window.fontCompilation;
        const originalFontManager = window.fontManager;

        try {
            window.fontCompilation = {
                isInitialized: false,
                initialize: jest.fn(
                    () =>
                        new Promise((resolve) => {
                            resolveInitialize = resolve;
                        })
                ),
                // The bridge-init seed is still in flight with its copy.
                awaitWorkerDocumentSync: jest.fn(() => initialSeed),
                seedWorkerDocumentSet: jest.fn(() => Promise.resolve()),
                setWorkerCacheDocumentReady: jest.fn(),
                hasWorkerCacheDocument: jest.fn(() => false)
            };
            window.fontManager = {
                recordFullFontCrossing: jest.fn(),
                acknowledgeWorkerBridgeReseed: jest.fn()
            };
            adapter._bridge = {
                mergeImportedChangeLog: jest.fn(),
                mergeImportedCollaborationMessages: jest.fn(),
                applyFullState: jest.fn(() => {
                    currentSet = postSyncSet;
                }),
                encodeDocumentSet: jest.fn(() => currentSet),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };

            adapter._handleMessage(
                JSON.stringify({
                    type: 'sync-response',
                    update: Buffer.from([9, 9]).toString('base64'),
                    serverStateVector: Buffer.from([4]).toString('base64'),
                    collaborationMessageHistory: []
                })
            );
            await flushCloudIo(adapter);

            expect(adapter._bridge.applyFullState).toHaveBeenCalled();
            expect(window.fontCompilation.initialize).toHaveBeenCalled();
            expect(
                window.fontCompilation.seedWorkerDocumentSet
            ).not.toHaveBeenCalled();
            expect(statuses).not.toContainEqual({
                status: 'connected',
                detail: undefined
            });

            window.fontCompilation.isInitialized = true;
            resolveInitialize(true);
            await flushCloudIo(adapter);
            expect(
                window.fontCompilation.seedWorkerDocumentSet
            ).not.toHaveBeenCalled();

            resolveInitialSeed();
            await flushCloudIo(adapter);

            expect(
                window.fontCompilation.seedWorkerDocumentSet
            ).toHaveBeenCalledTimes(1);
            expect(
                window.fontCompilation.seedWorkerDocumentSet
            ).toHaveBeenCalledWith(postSyncSet);
            expect(
                window.fontManager.acknowledgeWorkerBridgeReseed
            ).toHaveBeenCalled();
            expect(statuses).toContainEqual({
                status: 'connected',
                detail: undefined
            });
        } finally {
            window.fontCompilation = originalFontCompilation;
            window.fontManager = originalFontManager;
            adapter.disconnect();
        }
    });

    it('connects without a worker reseed when the worker cannot start', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-no-worker',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const originalFontCompilation = window.fontCompilation;

        try {
            window.fontCompilation = {
                isInitialized: false,
                initialize: jest.fn(() => Promise.resolve(false)),
                awaitWorkerDocumentSync: jest.fn(() => Promise.resolve()),
                seedWorkerDocumentSet: jest.fn(() => Promise.resolve()),
                setWorkerCacheDocumentReady: jest.fn()
            };
            adapter._bridge = {
                mergeImportedChangeLog: jest.fn(),
                mergeImportedCollaborationMessages: jest.fn(),
                applyFullState: jest.fn(),
                encodeDocumentSet: jest.fn(() => [
                    { documentId: 'font-core', bytes: new Uint8Array([1]) }
                ]),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };

            adapter._handleMessage(
                JSON.stringify({
                    type: 'sync-response',
                    update: Buffer.from([9]).toString('base64'),
                    serverStateVector: Buffer.from([4]).toString('base64'),
                    collaborationMessageHistory: []
                })
            );
            await flushCloudIo(adapter);

            expect(
                window.fontCompilation.seedWorkerDocumentSet
            ).not.toHaveBeenCalled();
            expect(statuses.map((entry) => entry.status)).not.toContain(
                'error'
            );
            expect(statuses).toContainEqual({
                status: 'connected',
                detail: undefined
            });
        } finally {
            window.fontCompilation = originalFontCompilation;
            adapter.disconnect();
        }
    });

    it('rebuilds the Rust worker bridge state for no-diff sync-response before connected', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const serverStateVector = new Uint8Array([4, 5, 6]);
        const workerSeedState = new Uint8Array([7, 8, 9]);
        let resolveWorkerSeed;
        const workerSeedPromise = new Promise((resolve) => {
            resolveWorkerSeed = resolve;
        });
        const originalFontCompilation = window.fontCompilation;
        const originalFontManager = window.fontManager;

        try {
            window.fontCompilation = {
                isInitialized: true,
                seedWorkerYDocFromState: jest.fn(() => workerSeedPromise),
                setWorkerCacheDocumentReady: jest.fn(),
                hasWorkerCacheDocument: jest.fn(() => false)
            };
            window.fontManager = {
                recordFullFontCrossing: jest.fn(),
                acknowledgeWorkerBridgeReseed: jest.fn()
            };

            adapter._bridge = {
                mergeImportedChangeLog: jest.fn(),
                mergeImportedCollaborationMessages: jest.fn(),
                applyFullState: jest.fn(),
                encodeBridgeState: jest.fn(() => workerSeedState),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };

            adapter._handleMessage(
                JSON.stringify({
                    type: 'sync-response',
                    serverStateVector:
                        Buffer.from(serverStateVector).toString('base64'),
                    collaborationMessageHistory: []
                })
            );

            expect(adapter._bridge.applyFullState).not.toHaveBeenCalled();
            expect(adapter._bridge.encodeBridgeState).toHaveBeenCalled();
            expect(
                window.fontCompilation.seedWorkerYDocFromState
            ).toHaveBeenCalledWith(workerSeedState);
            expect(statuses).not.toContainEqual({
                status: 'connected',
                detail: undefined
            });

            resolveWorkerSeed();
            await workerSeedPromise;
            await flushCloudIo(adapter);

            expect(
                window.fontManager.acknowledgeWorkerBridgeReseed
            ).toHaveBeenCalled();
            expect(statuses).toContainEqual({
                status: 'connected',
                detail: undefined
            });
        } finally {
            window.fontCompilation = originalFontCompilation;
            window.fontManager = originalFontManager;
            adapter.disconnect();
        }
    });

    it('sends incremental updates as binary LIVE_UPDATE without re-encoding full state', async () => {
        ensureTestWebSocketOpen();
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const sentFrames = [];
        const getFullState = jest.fn(() => new Uint8Array([9, 9, 9]));
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 1,
            transactionLabel: 'Drag'
        });

        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn(),
            getFullState
        };
        adapter._ws = {
            readyState: 1,
            send: (payload) => sentFrames.push(payload),
            close: jest.fn()
        };
        adapter._clientId = 'client-1';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._applyStatusToLifecycle('connected');

        const txId = await seedAdapterWal(
            adapter,
            localUpdate,
            collaborationMessage
        );
        adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
        await flushCloudIo(adapter);

        expect(getFullState).not.toHaveBeenCalled();
        expect(sentFrames).toHaveLength(1);
        expect(sentFrames[0]).toBeInstanceOf(Uint8Array);
        const decoded = decodeSentLiveUpdateFrame(sentFrames[0]);
        expect(decoded.clientId).toBe('client-1');
        expect(decoded.seq).toBe(1);
        expect(decoded.clientTransactionId).toBe(txId);
        expect(Array.from(decoded.update)).toEqual(Array.from(localUpdate));
        expect(decoded.collaborationMessages).toHaveLength(1);
        expect(decoded.collaborationMessages[0]).toEqual(
            expect.objectContaining({
                transactionId: collaborationMessage.transactionId,
                label: collaborationMessage.label
            })
        );
        adapter.disconnect();
    });

    it('retains pending outbound packets while the browser reports offline', async () => {
        ensureTestWebSocketOpen();
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 2,
            path: 'glyphs.B:name',
            oldValue: 'B',
            newValue: 'B.alt'
        });
        const update = new Uint8Array([1, 2, 3]);
        const send = jest.fn();

        adapter._bridge = {
            advanceBroadcastLogCursor: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._ws = { readyState: 1, send, close: jest.fn() };
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        await seedAdapterWal(adapter, update, collaborationMessage);
        adapter._pendingOutboundPackets = [
            {
                update,
                clientTransactionId:
                    collaborationMessageKey(collaborationMessage),
                collaborationMessage
            }
        ];
        adapter._outboundFlushScheduled = true;
        jest.spyOn(adapter, '_isBrowserOffline').mockReturnValue(true);

        adapter._flushPendingOutboundUpdates();

        expect(send).not.toHaveBeenCalled();
        expect(adapter._pendingOutboundPackets).toHaveLength(1);
        adapter.disconnect();
    });

    it('requeues WAL outbox packets after a zombie send is forgotten on reconnect', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 3,
            path: 'glyphs.C:name',
            oldValue: 'C',
            newValue: 'C.alt'
        });
        const update = new Uint8Array([9, 8, 7]);
        const txId = await seedAdapterWal(
            adapter,
            update,
            collaborationMessage
        );

        adapter._pendingOutboundPackets = [];
        adapter._outboundInFlightAcks.clear();
        adapter._requeueUnackedOutboxPackets();

        expect(adapter._pendingOutboundPackets).toHaveLength(1);
        expect(adapter._pendingOutboundPackets[0].clientTransactionId).toBe(
            txId
        );
        expect(Array.from(adapter._pendingOutboundPackets[0].update)).toEqual([
            9, 8, 7
        ]);

        adapter._requeueUnackedOutboxPackets();
        expect(adapter._pendingOutboundPackets).toHaveLength(1);
        adapter.disconnect();
    });

    it('clears pending durability state when an incremental update is durably acked', async () => {
        ensureTestWebSocketOpen();
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 4,
            transactionLabel: 'Drag',
            path: 'glyphs.A:layers.L0:width'
        });

        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            getFullState: jest.fn()
        };
        adapter._ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
        adapter._clientId = 'client-1';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._applyStatusToLifecycle('connected');

        const txId = await seedAdapterWal(
            adapter,
            localUpdate,
            collaborationMessage
        );
        adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
        await flushCloudIo(adapter);

        adapter._handleMessage(
            JSON.stringify({
                type: 'ack',
                seq: 1,
                durable: true,
                clientTransactionId: txId
            })
        );
        await flushCloudIo(adapter);

        expect(adapter._pendingDurabilityMessages).toEqual([]);
        expect(adapter.pendingSyncCount).toBe(0);
        adapter.disconnect();
    });

    it('retains the WAL when an incremental ACK is missing durable identity', async () => {
        ensureTestWebSocketOpen();
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 5
        });
        const close = jest.fn();

        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn(),
            getFullState: jest.fn()
        };
        adapter._ws = { readyState: 1, close, send: jest.fn() };
        adapter._clientId = 'client-1';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._applyStatusToLifecycle('connected');

        await seedAdapterWal(adapter, localUpdate, collaborationMessage);
        adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
        await flushCloudIo(adapter);

        expect(adapter.pendingSyncCount).toBe(1);
        adapter._handleMessage(JSON.stringify({ type: 'ack', seq: 1 }));
        await flushCloudIo(adapter);

        expect(close).toHaveBeenCalledWith(4000, 'undurable-update');
        expect(adapter.pendingSyncCount).toBeGreaterThan(0);
        adapter.disconnect();
    });

    it('resolves waitUntilDurable only after the live ACK drops the outbox', async () => {
        ensureTestWebSocketOpen();
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 6
        });

        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn(),
            getFullState: jest.fn()
        };
        adapter._ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
        adapter._clientId = 'client-1';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._applyStatusToLifecycle('connected');

        const txId = await seedAdapterWal(
            adapter,
            localUpdate,
            collaborationMessage
        );
        adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
        await flushCloudIo(adapter);

        expect(adapter.pendingSyncCount).toBe(1);
        let durable = false;
        const wait = adapter.waitUntilDurable().then(() => {
            durable = true;
        });
        await Promise.resolve();
        expect(durable).toBe(false);

        adapter._handleMessage(
            JSON.stringify({
                type: 'ack',
                seq: 1,
                durable: true,
                clientTransactionId: txId
            })
        );
        await flushCloudIo(adapter);
        await wait;
        expect(durable).toBe(true);
        expect(adapter.pendingSyncCount).toBe(0);
        adapter.disconnect();
    });

    it('does not wait on another document that shares the WAL', async () => {
        global.indexedDB = createIndexedDbMock();
        const wal = new CloudDurableWal();
        await wal.load('asset-123');
        await wal.append({
            assetId: 'asset-123',
            documentId: 'glyph:a',
            clientTransactionId: 'glyph-txn',
            updateBytes: new Uint8Array([1, 2, 3, 4]),
            collaborationMessage: makeLiveCollabMessage({
                transactionId: 61
            }),
            state: 'applied',
            createdAt: Date.now(),
            attempts: 0
        });
        const deps = new CloudAdapter({
            assetId: 'asset-123',
            documentId: 'font-deps',
            wal
        });
        const glyph = new CloudAdapter({
            assetId: 'asset-123',
            documentId: 'glyph:a',
            wal
        });
        expect(deps.pendingSyncCount).toBe(1);
        await expect(deps.waitUntilDurable()).resolves.toBeUndefined();

        let glyphDurable = false;
        const waiting = glyph.waitUntilDurable().then(() => {
            glyphDurable = true;
        });
        await Promise.resolve();
        expect(glyphDurable).toBe(false);
        await wal.acknowledgeMany('asset-123', 'glyph:a', ['glyph-txn']);
        await waiting;
        expect(glyphDurable).toBe(true);
        deps.disconnect();
        glyph.disconnect();
    });

    it('resolves waitUntilDurable when the socket disconnects', async () => {
        global.indexedDB = createIndexedDbMock();
        const wal = new CloudDurableWal();
        await wal.load('asset-123');
        const glyph = new CloudAdapter({
            assetId: 'asset-123',
            documentId: 'glyph:a',
            wal
        });
        await wal.append({
            assetId: 'asset-123',
            documentId: 'glyph:a',
            clientTransactionId: 'glyph-pending',
            updateBytes: new Uint8Array([9]),
            collaborationMessage: makeLiveCollabMessage({
                transactionId: 62
            }),
            state: 'applied',
            createdAt: Date.now(),
            attempts: 0
        });
        let durable = false;
        const waiting = glyph.waitUntilDurable().then(() => {
            durable = true;
        });
        await Promise.resolve();
        expect(durable).toBe(false);
        glyph.disconnect();
        await waiting;
        expect(durable).toBe(true);
    });

    it('preserves and retries an unacked live update across reconnect bootstrap', async () => {
        ensureTestWebSocketOpen();
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const sentFrames = [];
        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 7,
            transactionLabel: 'Live edit',
            path: 'glyphs.C:name',
            oldValue: 'C',
            newValue: 'C.alt'
        });

        adapter._bridge = {
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn(),
            applyFullState: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn(),
            encodeBridgeState: jest.fn(() => new Uint8Array([1]))
        };
        adapter._ws = {
            readyState: 1,
            send: (payload) => sentFrames.push(payload),
            close: jest.fn()
        };
        adapter._clientId = 'client-1';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._applyStatusToLifecycle('connected');

        const txId = await seedAdapterWal(
            adapter,
            localUpdate,
            collaborationMessage
        );
        adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
        await flushCloudIo(adapter);
        expect(sentFrames).toHaveLength(1);

        // Simulate reconnect: forget in-flight seq tracking, requeue from WAL.
        adapter._resetLiveAckTracking();
        adapter._pendingOutboundPackets = [];
        adapter._requeueUnackedOutboxPackets();
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        await flushCloudIo(adapter);

        expect(sentFrames).toHaveLength(2);
        const resent = decodeSentLiveUpdateFrame(sentFrames[1]);
        expect(resent.clientTransactionId).toBe(txId);
        expect(Array.from(resent.update)).toEqual(Array.from(localUpdate));
        expect(adapter.pendingSyncCount).toBe(1);

        adapter._handleMessage(
            JSON.stringify({
                type: 'ack',
                seq: resent.seq,
                durable: true,
                clientTransactionId: txId
            })
        );
        await flushCloudIo(adapter);
        expect(adapter.pendingSyncCount).toBe(0);
        expect(adapter._pendingDurabilityMessages).toEqual([]);
        adapter.disconnect();
    });

    it('clears a timed-out pending transaction when reconnect history already contains it', async () => {
        ensureTestWebSocketOpen();
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 8,
            path: 'glyphs.C:name',
            oldValue: 'C',
            newValue: 'C.alt'
        });

        adapter._bridge = {
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn(),
            applyFullState: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn(),
            encodeBridgeState: jest.fn(() => new Uint8Array([1]))
        };
        adapter._ws = {
            readyState: 1,
            send: jest.fn(),
            close: jest.fn()
        };
        adapter._clientId = 'client-1';
        adapter._applyStatusToLifecycle('connected');
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });

        await seedAdapterWal(adapter, localUpdate, collaborationMessage);
        adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
        await flushCloudIo(adapter);
        expect(adapter.pendingSyncCount).toBe(1);

        adapter._resetLiveAckTracking();
        adapter._resetBootstrapStateForReconnect();
        adapter._applyStatusToLifecycle('syncing');

        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                update: '',
                serverStateVector: Buffer.from([8, 9, 10]).toString('base64'),
                collaborationMessageHistory: [collaborationMessage]
            })
        );
        await flushCloudIo(adapter);

        expect(adapter.pendingSyncCount).toBe(0);
        expect(adapter._pendingDurabilityMessages).toEqual([]);
        expect(adapter._pendingOutboundPackets).toEqual([]);
        adapter.disconnect();
    });

    it('rehydrates persisted durable outbox entries into the bridge before reconnect sync', async () => {
        const originalIndexedDb = global.indexedDB;
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 9,
            transactionLabel: 'Recovered edit',
            path: 'glyphs.A:name',
            oldValue: 'A',
            newValue: 'A.alt'
        });
        const durableUpdate = new Uint8Array([7, 8, 9]);
        const indexedDb = createIndexedDbMock([
            {
                assetId: 'asset-123',
                documentId: 'font-core',
                clientTransactionId:
                    collaborationMessageKey(collaborationMessage),
                updateBytes: durableUpdate,
                schemaVersion: 2,
                collaborationMessage,
                createdAt: 123,
                state: 'applied',
                attempts: 0
            }
        ]);
        global.indexedDB = indexedDb;

        const pendingCounts = [];
        const applyRemoteUpdate = jest.fn();
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onPendingSyncCountChange: (count) => pendingCounts.push(count)
        });
        adapter._bridge = {
            getCollaborationLog: jest.fn(() => []),
            applyRemoteUpdate,
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        try {
            await adapter._restorePersistentOutboxIntoBridge();

            expect(applyRemoteUpdate).toHaveBeenCalledWith(
                durableUpdate,
                undefined,
                [collaborationMessage],
                'font-core',
                { captureInUndo: false }
            );
            expect(adapter.pendingSyncCount).toBe(1);
            expect(pendingCounts[pendingCounts.length - 1]).toBe(1);
            expect(adapter._pendingDurabilityMessages).toEqual([
                collaborationMessage
            ]);
            expect(adapter._pendingOutboundPackets).toEqual([
                expect.objectContaining({
                    clientTransactionId:
                        collaborationMessageKey(collaborationMessage),
                    collaborationMessage
                })
            ]);
            expect(
                Array.from(adapter._pendingOutboundPackets[0].update)
            ).toEqual(Array.from(durableUpdate));

            const wrongDocumentApplyRemoteUpdate = jest.fn();
            const wrongDocumentAdapter = new CloudAdapter({
                assetId: 'asset-123',
                documentId: 'font-deps'
            });
            wrongDocumentAdapter._bridge = {
                getCollaborationLog: jest.fn(() => []),
                applyRemoteUpdate: wrongDocumentApplyRemoteUpdate,
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };

            await wrongDocumentAdapter._restorePersistentOutboxIntoBridge();

            expect(wrongDocumentApplyRemoteUpdate).not.toHaveBeenCalled();
            expect(wrongDocumentAdapter._pendingOutboundPackets).toEqual([]);
            expect(wrongDocumentAdapter._pendingDurabilityMessages).toEqual([]);
            // load() is asset-scoped; other-document rows may still sit in WAL
            // memory, but this adapter must not requeue them for font-deps.
            expect(
                wrongDocumentAdapter._wal.recordsFor('font-deps')
            ).toHaveLength(0);
            wrongDocumentAdapter.disconnect();
        } finally {
            global.indexedDB = originalIndexedDb;
            adapter.disconnect();
        }
    });

    it('reconnects when a live update stays unacked on a connected socket', async () => {
        jest.useFakeTimers();
        ensureTestWebSocketOpen();

        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 10
        });
        const socket = {
            readyState: 1,
            send: jest.fn(),
            close: jest.fn()
        };

        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn(),
            getFullState: jest.fn()
        };
        adapter._ws = socket;
        adapter._clientId = 'client-1';
        adapter._applyStatusToLifecycle('connected');
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await seedAdapterWal(adapter, localUpdate, collaborationMessage);
            adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
            await flushCloudIo(adapter);
            expect(adapter.pendingSyncCount).toBe(1);

            jest.advanceTimersByTime(10000);

            expect(statuses).toContainEqual({
                status: 'connecting',
                detail: 'Cloud update acknowledgement timed out'
            });
            expect(socket.close).toHaveBeenCalledWith(4000, 'ack-timeout');
            expect(scheduleReconnect).toHaveBeenCalledTimes(1);
            expect(adapter._outboundInFlightAcks.size).toBe(0);
            expect(adapter.outboundInFlightAckCount).toBe(0);
            expect(adapter._ws).toBeNull();
            expect(adapter.initialSyncState.kind === 'synced').toBe(false);
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            jest.useRealTimers();
        }
    });

    it('keeps a socket alive while inbound traffic proves the connection is still active', async () => {
        jest.useFakeTimers();
        ensureTestWebSocketOpen();

        const statuses = [];
        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 11,
            path: 'glyphs.D:name',
            oldValue: 'D',
            newValue: 'D.alt'
        });
        const socket = {
            readyState: 1,
            send: jest.fn(),
            close: jest.fn()
        };
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn(),
            getFullState: jest.fn()
        };
        adapter._ws = socket;
        adapter._clientId = 'client-1';
        adapter._applyStatusToLifecycle('connected');
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await seedAdapterWal(adapter, localUpdate, collaborationMessage);
            adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
            await flushCloudIo(adapter);

            jest.advanceTimersByTime(5000);
            adapter._lastInboundMessageAt = Date.now();

            jest.advanceTimersByTime(4999);
            expect(scheduleReconnect).not.toHaveBeenCalled();
            expect(socket.close).not.toHaveBeenCalled();

            jest.advanceTimersByTime(1);
            expect(scheduleReconnect).not.toHaveBeenCalled();
            expect(socket.close).not.toHaveBeenCalled();

            jest.advanceTimersByTime(4999);
            expect(scheduleReconnect).not.toHaveBeenCalled();
            expect(socket.close).not.toHaveBeenCalled();

            jest.advanceTimersByTime(1);
            expect(statuses).toContainEqual({
                status: 'connecting',
                detail: 'Cloud update acknowledgement timed out'
            });
            expect(socket.close).toHaveBeenCalledWith(4000, 'ack-timeout');
            expect(scheduleReconnect).toHaveBeenCalledTimes(1);
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            jest.useRealTimers();
        }
    });

    it('still forces reconnect when an unacked live update exceeds the hard wait cap', async () => {
        jest.useFakeTimers();
        ensureTestWebSocketOpen();

        const localUpdate = new Uint8Array([1, 2, 3, 4]);
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 12,
            path: 'glyphs.E:name',
            oldValue: 'E',
            newValue: 'E.alt'
        });
        const socket = {
            readyState: 1,
            send: jest.fn(),
            close: jest.fn()
        };
        const adapter = new CloudAdapter({ assetId: 'asset-123' });

        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn(),
            getFullState: jest.fn()
        };
        adapter._ws = socket;
        adapter._clientId = 'client-1';
        adapter._applyStatusToLifecycle('connected');
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await seedAdapterWal(adapter, localUpdate, collaborationMessage);
            adapter._enqueueOutboundPacket(localUpdate, collaborationMessage);
            await flushCloudIo(adapter);

            jest.advanceTimersByTime(9000);
            adapter._lastInboundMessageAt = Date.now();

            jest.advanceTimersByTime(9000);
            adapter._lastInboundMessageAt = Date.now();

            jest.advanceTimersByTime(9000);
            adapter._lastInboundMessageAt = Date.now();

            jest.advanceTimersByTime(2999);
            expect(scheduleReconnect).not.toHaveBeenCalled();

            jest.advanceTimersByTime(1);
            expect(socket.close).toHaveBeenCalledWith(4000, 'ack-timeout');
            expect(scheduleReconnect).toHaveBeenCalledTimes(1);
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            jest.useRealTimers();
        }
    });

    it('ignores echoed live updates from the same cloud client', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const applyRemoteUpdate = jest.fn();

        adapter._bridge = {
            applyRemoteUpdate,
            encodeBridgeState: jest.fn(() => new Uint8Array([1]))
        };
        adapter._clientId = 'client-1';

        adapter._handleMessage(
            JSON.stringify({
                type: 'update',
                clientId: 'client-1',
                seq: 1,
                update: Buffer.from([1, 2, 3]).toString('base64')
            })
        );

        expect(applyRemoteUpdate).not.toHaveBeenCalled();
    });

    it('reports sending and receiving transfer activity for live updates', async () => {
        jest.useFakeTimers();
        const activities = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onTransferActivityChange: (activity) => activities.push(activity)
        });
        adapter._bridge = {
            applyRemoteUpdate: jest.fn(() => true),
            advanceBroadcastLogCursor: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._ws = {
            readyState: 1,
            send: jest.fn(),
            close: jest.fn()
        };
        adapter._clientId = 'client-1';
        adapter._applyStatusToLifecycle('connected');
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        // Every packet's WAL row exists, so the queue sends it.
        adapter._wal = {
            transactionIdsFor: () => ({ has: () => true }),
            isHeldStaged: () => false,
            hasPendingDependencies: () => false,
            acknowledgeMany: jest.fn(async () => {}),
            pendingCountFor: () => 0,
            pendingCount: 0,
            onChange: () => () => {}
        };

        try {
            adapter._enqueueOutboundPacket(
                new Uint8Array([1, 2, 3]),
                makeLiveCollabMessage({
                    transactionId: 2,
                    path: 'glyphs.A:name'
                })
            );
            await Promise.resolve();

            expect(adapter.transferActivity).toBe('sending');
            expect(activities[activities.length - 1]).toBe('sending');
            // The room acknowledges it.
            jest.runAllTicks();
            expect(adapter._ws.send).toHaveBeenCalledTimes(1);
            adapter._recordDurableAck(adapter._seq);

            jest.advanceTimersByTime(500);
            expect(adapter.transferActivity).toBe('idle');

            adapter._queueInboundUpdate({
                update: new Uint8Array([9, 8, 7])
            });
            expect(adapter.transferActivity).toBe('receiving');
            expect(activities[activities.length - 1]).toBe('receiving');

            jest.advanceTimersByTime(500);
            expect(adapter.transferActivity).toBe('idle');
            expect(activities[activities.length - 1]).toBe('idle');
        } finally {
            adapter.disconnect();
            jest.useRealTimers();
        }
    });

    it('retires only the matching pending envelope identity during bootstrap reconciliation', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const durableEnvelope = createCollaborationMessageEnvelope({
            transactionId: '1',
            localSequence: 1,
            roomSequence: null,
            baseRevision: null,
            changes: [
                {
                    op: 'set',
                    path: 'glyphs.A:name'
                }
            ],
            metadata: {
                editType: 'font',
                changedGlyphNames: ['A'],
                changedLayerIds: [],
                workerReplayTargets: [],
                historyItemId: 'history-1',
                historyAction: 'change',
                undoScope: 'font'
            },
            source: 'cloud-adapter.test',
            label: 'Older durable envelope',
            summary: 'Older durable envelope',
            windowId: 'client-1',
            timestamp: 100
        });
        const pendingEnvelope = createCollaborationMessageEnvelope({
            transactionId: '1',
            localSequence: 2,
            roomSequence: null,
            baseRevision: null,
            changes: [
                {
                    op: 'set',
                    path: 'glyphs.B:name'
                }
            ],
            metadata: {
                editType: 'font',
                changedGlyphNames: ['B'],
                changedLayerIds: [],
                workerReplayTargets: [],
                historyItemId: 'history-2',
                historyAction: 'change',
                undoScope: 'font'
            },
            source: 'cloud-adapter.test',
            label: 'Pending envelope',
            summary: 'Pending envelope',
            windowId: 'client-1',
            timestamp: 200
        });
        adapter._pendingDurabilityMessages = [pendingEnvelope];
        adapter._bridge = {
            mergeImportedChangeLog: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn(),
            applyFullState: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._registerOutboundHook = jest.fn();
        adapter._finishInitialSyncAfterPages = jest.fn();

        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                update: Buffer.from([1, 2, 3]).toString('base64'),
                serverStateVector: Buffer.from([4, 5, 6]).toString('base64'),
                collaborationMessageHistory: [durableEnvelope]
            })
        );

        expect(adapter._pendingDurabilityMessages).toEqual([pendingEnvelope]);
    });
});

describe('CloudAdapter durability failures', () => {
    afterEach(() => {
        delete global.indexedDB;
    });

    it('does not repair true noop remote updates', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });

        adapter._bridge = {
            applyRemoteUpdate: jest.fn(() => false)
        };

        adapter._applyRemoteUpdate(new Uint8Array([9, 9, 9]));

        expect(adapter._bridge.applyRemoteUpdate).toHaveBeenCalledTimes(1);
    });

    it('quarantines metadata-free remote updates without requesting a resync', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const sentFrames = [];
        const close = jest.fn();
        const statuses = [];
        adapter._onConnectionStatus = (status, detail) => {
            statuses.push({ status, detail });
        };

        adapter._bridge = {
            applyRemoteUpdate: jest.fn(() => {
                throw new MetadataFreeRemoteUpdateError();
            })
        };
        adapter._ws = {
            readyState: 1,
            send: (payload) => sentFrames.push(JSON.parse(payload)),
            close
        };

        adapter._applyRemoteUpdate(new Uint8Array([9, 9, 9]));

        expect(sentFrames).toEqual([]);
        expect(close).toHaveBeenCalledWith(4000, 'remote-update-rejected');
        expect(statuses).toContainEqual({
            status: 'error',
            detail: 'Cloud collaboration protocol error: remote update is missing semantic metadata'
        });
    });

    it('names the sender and written keys of a refused remote update', () => {
        const {
            describeRefusedRemoteUpdate
        } = require('../js/cloud-adapter.ts');
        const Y = require('yjs');
        const doc = new Y.Doc();
        doc.clientID = 4242;
        let update = null;
        doc.on('update', (bytes) => {
            update = bytes;
        });
        doc.getMap('font').set('glyphCatalog', 'x');

        const summary = describeRefusedRemoteUpdate(update, {
            documentId: 'font-core',
            logId: 17,
            senderClientId: 'owner-client'
        });

        expect(summary).toMatchObject({
            documentId: 'font-core',
            logId: 17,
            senderClientId: 'owner-client',
            yjsClients: [4242]
        });
        expect(summary.keys).toContain('glyphCatalog');
        expect(
            describeRefusedRemoteUpdate(new Uint8Array([255, 1]), {
                documentId: 'font-core'
            }).decodeError
        ).toBeTruthy();
    });

    it('stops a queued inbound batch after a terminal remote update rejection', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const close = jest.fn();
        const applyRemoteUpdate = jest.fn().mockImplementationOnce(() => {
            throw new MetadataFreeRemoteUpdateError();
        });

        adapter._bridge = { applyRemoteUpdate, markDocumentBroken: jest.fn() };
        adapter._ws = { readyState: 1, close };
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 0;
        adapter._queueInboundUpdate({ update: new Uint8Array([1]), logId: 1 });
        adapter._queueInboundUpdate({ update: new Uint8Array([2]), logId: 2 });

        adapter._flushPendingInboundUpdates();

        expect(applyRemoteUpdate).toHaveBeenCalledTimes(1);
        expect(adapter._pendingInboundUpdates).toEqual([]);
        expect(adapter._appliedLogId).toBe(0);
        expect(close).toHaveBeenCalledWith(4000, 'remote-update-rejected');
    });

    it('any refused remote update stops the document for good, without a resync', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const close = jest.fn();
        const statuses = [];
        adapter._onConnectionStatus = (status) => statuses.push(status);
        const applyRemoteUpdate = jest.fn(() => {
            throw new Error('layer is missing');
        });
        const markDocumentBroken = jest.fn();
        adapter._bridge = { applyRemoteUpdate, markDocumentBroken };
        adapter._ws = { readyState: 1, close };
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 0;

        adapter._queueInboundUpdate({ update: new Uint8Array([1]), logId: 1 });
        adapter._queueInboundUpdate({ update: new Uint8Array([2]), logId: 2 });
        adapter._flushPendingInboundUpdates();

        // Nothing after the refused row applies, the cursor stays before it,
        // and the room is never asked for its state to cover the hole.
        expect(applyRemoteUpdate).toHaveBeenCalledTimes(1);
        expect(adapter._appliedLogId).toBe(0);
        expect(close).toHaveBeenCalledWith(4000, 'remote-update-rejected');
        expect(adapter._pendingTerminalCloseDetail).toBe(
            'Cloud collaboration update rejected: layer is missing'
        );
        expect(markDocumentBroken).toHaveBeenCalledWith(
            'font-core',
            expect.any(Error)
        );
        expect(statuses[statuses.length - 1]).toBe('error');

        // Later rows are refused too.
        adapter._queueInboundUpdate({ update: new Uint8Array([3]), logId: 1 });
        adapter._flushPendingInboundUpdates();
        expect(applyRemoteUpdate).toHaveBeenCalledTimes(1);
    });

    it('marks the connection errored and closes on undurable ack', () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const close = jest.fn();
        adapter._ws = {
            readyState: 1,
            close
        };

        adapter._handleMessage(
            JSON.stringify({ type: 'ack', seq: 4, durable: false })
        );

        expect(statuses).toContainEqual({
            status: 'error',
            detail: 'Cloud update seq 4 was not durable'
        });
        expect(close).toHaveBeenCalledWith(4000, 'undurable-update');
    });

    it('marks the connection errored and closes on generic room errors', () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const close = jest.fn();
        adapter._ws = {
            readyState: 1,
            close
        };

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                message: 'Sync upload exceeds byte limit'
            })
        );

        expect(statuses).toContainEqual({
            status: 'error',
            detail: 'Sync upload exceeds byte limit'
        });
        expect(close).toHaveBeenCalledWith(4000, 'server-error');
    });

    it('an expired website session pauses sync without revoking access and resumes on sign-in', () => {
        jest.useFakeTimers();
        try {
            const statuses = [];
            const adapter = new CloudAdapter({
                assetId: 'asset-123',
                onConnectionStatus: (status, detail) => {
                    statuses.push({ status, detail });
                }
            });
            adapter.cacheAssetRole('asset-123', 'editor');
            const reconnect = jest
                .spyOn(adapter, '_reconnectDirectConnection')
                .mockResolvedValue();

            adapter.markSignedOut();
            expect(adapter.getAccessSnapshot().accessRevoked).toBe(false);
            expect(adapter.getCachedAssetRole('asset-123')).toBe('editor');
            expect(statuses[statuses.length - 1].status).toBe('error');
            expect(statuses[statuses.length - 1].detail).toContain(
                'signed out'
            );
            adapter._scheduleReconnect();
            jest.advanceTimersByTime(60_000);
            expect(reconnect).not.toHaveBeenCalled();

            adapter.resumeAfterSignIn();
            jest.advanceTimersByTime(60_000);
            expect(reconnect).toHaveBeenCalledTimes(1);
            adapter.disconnect();
        } finally {
            jest.useRealTimers();
        }
    });

    it('a write refused after a downgrade to viewer hands the unsent edits to the session', () => {
        const onWriteAccessLost = jest.fn();
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onWriteAccessLost
        });
        adapter.cacheAssetRole('asset-123', 'editor');
        adapter._pendingOutboundPackets = [{ update: new Uint8Array([1]) }];
        adapter._ws = { readyState: 1, close: jest.fn() };

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                message: 'Write access requires owner or editor role'
            })
        );

        expect(onWriteAccessLost).toHaveBeenCalledTimes(1);
        expect(adapter.getCachedAssetRole('asset-123')).toBe('viewer');
        expect(adapter._pendingTerminalCloseDetail).toBeNull();
    });

    it('without a session, a refused write keeps this room’s unsent edits and sends nothing', () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        const drop = jest.spyOn(adapter, '_dropDurableTransactions');
        const acknowledge = jest.spyOn(adapter._wal, 'acknowledgeMany');
        jest.spyOn(adapter._wal, 'transactionIdsFor').mockReturnValue(
            new Set(['tx-1', 'tx-2'])
        );
        const markDocumentBroken = jest.fn();
        adapter._bridge = { markDocumentBroken };
        adapter._pendingOutboundPackets = [{ update: new Uint8Array([1]) }];
        const send = jest.fn();
        adapter._ws = { readyState: 1, close: jest.fn(), send };
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                message: 'Write access requires owner or editor role'
            })
        );

        expect(drop).not.toHaveBeenCalled();
        expect(acknowledge).not.toHaveBeenCalled();
        expect(adapter._pendingOutboundPackets).toEqual([]);
        // Kept edits never mark the document broken: peer rows still apply.
        expect(markDocumentBroken).not.toHaveBeenCalled();
        expect(statuses.at(-1)).toEqual({
            status: 'error',
            detail: '2 unsent edits are kept because write access was removed.'
        });
        // A requeue from the WAL does not send them while read-only.
        adapter._pendingOutboundPackets = [
            {
                update: new Uint8Array([1]),
                clientTransactionId: 'tx-1',
                collaborationMessage: {}
            }
        ];
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).not.toHaveBeenCalled();
    });

    it('a busy room reconnects later each time instead of reporting an error', () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const close = jest.fn();
        adapter._ws = { readyState: 1, close };

        for (const code of [
            'validator_unavailable',
            'incomplete_limit',
            'spool_busy'
        ]) {
            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    code,
                    message: code,
                    retryable: true,
                    seq: 1
                })
            );
        }

        expect(close).toHaveBeenLastCalledWith(4000, 'server-busy');
        expect(statuses.some(({ status }) => status === 'error')).toBe(false);
        expect(adapter._pendingTerminalCloseDetail).toBeNull();
        expect(adapter._reconnectAttemptCount).toBe(3);

        adapter._handleMessage(JSON.stringify({ type: 'ack', seq: 1 }));
        expect(adapter._serverBusyCount).toBe(0);
    });

    it('a packet the room refuses for its content stops the queue at once', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const close = jest.fn();
        const markDocumentBroken = jest.fn();
        adapter._bridge = { markDocumentBroken };
        adapter._ws = { readyState: 1, close, send: jest.fn() };
        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'packet_too_large',
                message: 'packet_too_large',
                seq: 4
            })
        );
        expect(adapter._pendingTerminalCloseDetail).toContain(
            'packet_too_large'
        );
        expect(adapter._pendingTerminalCloseDetail).toContain('update 4');
        expect(close).toHaveBeenLastCalledWith(4000, 'update-rejected');
        expect(
            adapter.outboundQueueState.kind === 'halted'
                ? adapter.outboundQueueState.error
                : null
        ).toBeTruthy();
        expect(markDocumentBroken).toHaveBeenCalledTimes(1);
    });

    it('a clock_gap refusal stops the queue, keeps the rows and sends nothing more', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const close = jest.fn();
        const send = jest.fn();
        const markDocumentBroken = jest.fn();
        adapter._bridge = { markDocumentBroken };
        adapter._ws = { readyState: 1, close, send };
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        const packet = {
            update: new Uint8Array([1]),
            collaborationMessage: makeLiveCollabMessage({
                transactionId: 9,
                path: 'glyphs.A:name'
            }),
            clientTransactionId: 'later-row'
        };
        adapter._pendingOutboundPackets = [packet];
        adapter._wal = {
            transactionIdsFor: () => new Set(['later-row']),
            isHeldStaged: () => false,
            replayableRecords: () => [],
            pendingCountFor: () => 1,
            onChange: () => () => {}
        };
        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'clock_gap',
                message: 'clock_gap',
                seq: 3,
                client: 77,
                need: 12,
                have: 10
            })
        );
        expect(
            (adapter.outboundQueueState.kind === 'halted'
                ? adapter.outboundQueueState.error
                : null
            ).name
        ).toBe('CloudRefusalError');
        expect(
            (adapter.outboundQueueState.kind === 'halted'
                ? adapter.outboundQueueState.error
                : null
            ).seq
        ).toBe(3);
        expect(adapter._pendingTerminalCloseDetail).toContain(
            'client 77 needs clock 12'
        );
        expect(markDocumentBroken).toHaveBeenCalledWith(
            'font-core',
            adapter.outboundQueueState.kind === 'halted'
                ? adapter.outboundQueueState.error
                : null
        );
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).not.toHaveBeenCalled();
        expect(adapter._pendingOutboundPackets).toEqual([packet]);
    });

    it('reconnects without surfacing an error when the room reports stale access', () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const close = jest.fn();
        adapter._ws = {
            readyState: 1,
            close
        };

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                message: 'Access epoch is stale'
            })
        );

        expect(statuses).toContainEqual({
            status: 'connecting',
            detail: 'Access epoch is stale'
        });
        expect(close).toHaveBeenCalledWith(4000, 'server-access-change');
    });

    it('reconnects when authentication stalls after the socket opens', async () => {
        jest.useFakeTimers();

        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            socket.onopen();
            jest.advanceTimersByTime(10000);

            expect(statuses).not.toContainEqual({
                status: 'connecting',
                detail: 'Cloud room authentication timed out'
            });
            expect(socket.close).not.toHaveBeenCalled();
            expect(scheduleReconnect).not.toHaveBeenCalled();

            jest.advanceTimersByTime(20000);

            expect(socket.send).toHaveBeenCalledWith(
                JSON.stringify({
                    type: 'auth',
                    token: 'room-token',
                    ydocSchemaVersion: TEST_YDOC_SCHEMA_VERSION
                })
            );
            expect(statuses).toContainEqual({
                status: 'connecting',
                detail: 'Cloud room authentication timed out'
            });
            expect(socket.close).toHaveBeenCalledWith(4000, 'auth-timeout');
            expect(scheduleReconnect).toHaveBeenCalled();
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
            jest.useRealTimers();
        }
    });

    it('reconnects promptly even if auth-timeout close is delayed', async () => {
        jest.useFakeTimers();

        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn(() => {
                    this.readyState = 2;
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            socket.onopen();
            jest.advanceTimersByTime(10000);

            expect(statuses).not.toContainEqual({
                status: 'connecting',
                detail: 'Cloud room authentication timed out'
            });
            expect(socket.close).not.toHaveBeenCalled();
            expect(scheduleReconnect).not.toHaveBeenCalled();

            jest.advanceTimersByTime(20000);

            expect(statuses).toContainEqual({
                status: 'connecting',
                detail: 'Cloud room authentication timed out'
            });
            expect(socket.close).toHaveBeenCalledWith(4000, 'auth-timeout');
            expect(scheduleReconnect).toHaveBeenCalledTimes(1);
            expect(adapter._ws).toBeNull();

            socket.onclose?.({ code: 4000, reason: 'auth-timeout' });
            expect(scheduleReconnect).toHaveBeenCalledTimes(1);
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
            jest.useRealTimers();
        }
    });

    it('reads the glyph revision feed on font-core: snapshot first, then changes', async () => {
        const originalWebSocket = global.WebSocket;
        let socket;
        class FakeWebSocket {
            static OPEN = 1;
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn();
                socket = this;
            }
        }
        global.WebSocket = FakeWebSocket;
        const applyGlyphRevisionFeed = jest.fn();
        const adapter = new CloudAdapter({
            assetId: 'asset-feed',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        const requests = () =>
            socket.send.mock.calls
                .map(([raw]) => {
                    try {
                        return JSON.parse(raw);
                    } catch {
                        return null;
                    }
                })
                .filter((msg) => msg?.type === 'glyph-revisions-request')
                .map((msg) => msg.afterSeq);
        const feed = (fields) =>
            adapter._handleMessage(
                JSON.stringify({ type: 'glyph-revisions', ...fields })
            );
        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn(),
                    encodeBridgeStateVector: () => new Uint8Array(0),
                    applyGlyphRevisionFeed
                },
                'room-token',
                'wss://rooms.example.com/room/asset-feed',
                { bootstrapMode: 'skip' }
            );
            socket.onopen();
            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'client-1',
                    roomSchemaVersion: TEST_YDOC_SCHEMA_VERSION,
                    capabilities: TEST_YDOC_SCHEMA_VERSION,
                    seedRequired: false
                })
            );
            expect(requests()).toEqual([0]);

            // A push ahead of the answer waits for the answer.
            feed({
                seq: 9,
                afterSeq: 8,
                revisions: [{ glyphId: 'z', revision: 'w:9' }]
            });
            expect(requests()).toEqual([0]);

            const a = { glyphId: 'a', revision: 'w:1' };
            const b = { glyphId: 'b', revision: 'w:2' };
            feed({
                reply: true,
                seq: 2,
                afterSeq: 0,
                hasMore: true,
                revisions: [a]
            });
            expect(requests()).toEqual([0, 2]);
            expect(applyGlyphRevisionFeed).not.toHaveBeenCalled();
            feed({
                reply: true,
                seq: 9,
                afterSeq: 2,
                hasMore: false,
                revisions: [b]
            });
            expect(applyGlyphRevisionFeed).toHaveBeenLastCalledWith([a, b], {
                initial: true
            });

            const c = { glyphId: 'c', revision: 'w:3' };
            feed({ seq: 10, afterSeq: 9, revisions: [c] });
            expect(applyGlyphRevisionFeed).toHaveBeenLastCalledWith([c]);

            // A gap asks for what was missed.
            feed({ seq: 13, afterSeq: 12, revisions: [] });
            expect(requests()).toEqual([0, 2, 10]);
            expect(applyGlyphRevisionFeed).toHaveBeenCalledTimes(2);
        } finally {
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('accepts auth-ok that arrives after the warning threshold but before the hard cap', async () => {
        jest.useFakeTimers();

        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn(),
                    encodeBridgeStateVector: () => new Uint8Array(0)
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            socket.onopen();
            jest.advanceTimersByTime(10000);

            expect(socket.close).not.toHaveBeenCalled();
            expect(scheduleReconnect).not.toHaveBeenCalled();

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'client-1',
                    roomSchemaVersion: TEST_YDOC_SCHEMA_VERSION,
                    capabilities: TEST_YDOC_SCHEMA_VERSION,
                    seedRequired: false
                })
            );

            expect(adapter._clientId).toBe('client-1');
            expect(statuses).toContainEqual({
                status: 'syncing',
                detail: undefined
            });

            jest.advanceTimersByTime(20000);

            expect(socket.close).not.toHaveBeenCalled();
            expect(scheduleReconnect).not.toHaveBeenCalled();
            expect(statuses).not.toContainEqual({
                status: 'connecting',
                detail: 'Cloud room authentication timed out'
            });
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
            jest.useRealTimers();
        }
    });

    it('resets bootstrap state when authentication timeout bypasses the close event', async () => {
        jest.useFakeTimers();

        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn(() => {
                    this.readyState = 2;
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            socket.onopen();
            jest.advanceTimersByTime(10000);

            expect(adapter._ws).toBe(socket);
            expect(adapter.initialSyncState.kind === 'synced').toBe(true);
            expect(scheduleReconnect).not.toHaveBeenCalled();

            jest.advanceTimersByTime(20000);

            expect(adapter._ws).toBeNull();
            expect(adapter.initialSyncState.kind === 'synced').toBe(false);
            expect(scheduleReconnect).toHaveBeenCalledTimes(1);
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
            jest.useRealTimers();
        }
    });

    it('marks the active room offline and reconnects on browser network events', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const socket = {
            readyState: 1,
            close: jest.fn()
        };
        const openWebSocket = jest
            .spyOn(adapter, '_openWebSocket')
            .mockResolvedValue();

        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._directConnection = {
            token: 'room-token',
            roomUrl: 'wss://rooms.example.com/room/asset-123'
        };
        adapter._ws = socket;
        adapter._applyStatusToLifecycle('connected');
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        const originalFetch = global.fetch;
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 404,
            headers: new Headers()
        });

        try {
            adapter._subscribeBrowserNetworkEvents();
            window.dispatchEvent(new Event('offline'));

            expect(statuses).toContainEqual({
                status: 'disconnected',
                detail: 'Browser is offline'
            });
            expect(socket.close).toHaveBeenCalledWith(4000, 'browser-offline');
            expect(adapter._ws).toBeNull();
            expect(adapter.initialSyncState.kind === 'synced').toBe(false);

            window.dispatchEvent(new Event('online'));
            await flushCloudIo(adapter);

            expect(statuses).toContainEqual({
                status: 'connecting',
                detail: 'Browser is online; reconnecting'
            });
            expect(openWebSocket).toHaveBeenCalledWith(
                'room-token',
                'wss://rooms.example.com/room/asset-123'
            );
        } finally {
            global.fetch = originalFetch;
            openWebSocket.mockRestore();
            adapter.disconnect();
        }
    });

    it('runs reconnect visible rebaseline before reporting connected', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const originalFontManager = window.fontManager;
        const originalRefreshCanvas = window.syncRustCacheAndRefreshCanvas;
        const originalGlyphOverview = window.glyphOverviewInstance;
        const originalFontInfoManager = window.fontInfoManager;
        const callOrder = [];

        window.fontManager = {
            recompileEditingFont: jest.fn(async () => {
                callOrder.push('compile');
                return false;
            })
        };
        window.syncRustCacheAndRefreshCanvas = jest.fn(async () => {
            callOrder.push('sync-cache');
        });
        window.glyphOverviewInstance = {
            currentLocation: { wght: 400 },
            renderGlyphOutlines: jest.fn().mockResolvedValue(),
            syncActiveGlyphFocus: jest.fn()
        };
        window.fontInfoManager = {
            refreshVisibleContentForExternalSync: jest.fn()
        };

        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._markInitialServerStateApplied();
        adapter._initialSyncDurable = true;
        adapter._setNeedsVisibleRebaseline(true);

        try {
            await adapter._maybeMarkInitialSyncConnected();

            expect(statuses).toEqual([
                {
                    status: 'syncing',
                    detail: 'Rebuilding visible state after reconnect'
                },
                {
                    status: 'connected',
                    detail: undefined
                }
            ]);
            expect(window.fontManager.recompileEditingFont).toHaveBeenCalled();
            expect(window.syncRustCacheAndRefreshCanvas).toHaveBeenCalledWith(
                undefined,
                undefined,
                {
                    allowSelectedDrawingFallback: true
                }
            );
            expect(callOrder.slice(0, 2)).toEqual(['sync-cache', 'compile']);
            expect(
                window.glyphOverviewInstance.renderGlyphOutlines
            ).toHaveBeenCalledWith(
                { wght: 400 },
                { invalidateSharedOutlines: true }
            );
            expect(
                window.glyphOverviewInstance.syncActiveGlyphFocus
            ).toHaveBeenCalled();
            expect(
                window.fontInfoManager.refreshVisibleContentForExternalSync
            ).toHaveBeenCalled();
            expect(adapter.needsVisibleRebaseline).toBe(false);
        } finally {
            window.fontManager = originalFontManager;
            window.syncRustCacheAndRefreshCanvas = originalRefreshCanvas;
            window.glyphOverviewInstance = originalGlyphOverview;
            window.fontInfoManager = originalFontInfoManager;
        }
    });

    it('defers visible rebaseline when the live session owns it', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            deferVisibleRebaseline: true,
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const originalRefresh = window.syncRustCacheAndRefreshCanvas;
        const refresh = jest.fn();
        window.syncRustCacheAndRefreshCanvas = refresh;
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._markInitialServerStateApplied();
        adapter._initialSyncDurable = true;
        adapter._setNeedsVisibleRebaseline(true);

        try {
            await adapter._maybeMarkInitialSyncConnected();

            expect(refresh).not.toHaveBeenCalled();
            expect(adapter.needsVisibleRebaseline).toBe(true);
            expect(statuses).toEqual([
                { status: 'connected', detail: undefined }
            ]);
            expect(adapter.isTransportSynced()).toBe(true);
        } finally {
            window.syncRustCacheAndRefreshCanvas = originalRefresh;
        }
    });

    it('pings the room and reconnects when inbound traffic goes stale', async () => {
        jest.useFakeTimers();
        const originalWebSocket = global.WebSocket;
        let socket;
        class FakeWebSocket {
            constructor() {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn(() => {
                    this.readyState = 2;
                });
                socket = this;
            }
        }
        global.WebSocket = FakeWebSocket;
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );
            socket.onopen();
            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'c1',
                    roomSchemaVersion: TEST_YDOC_SCHEMA_VERSION,
                    capabilities: TEST_YDOC_SCHEMA_VERSION
                })
            );
            jest.advanceTimersByTime(10000);
            // The room answers only this exact text without waking up.
            expect(socket.send).toHaveBeenCalledWith('{"type":"ping"}');

            adapter._lastInboundMessageAt = Date.now() - 26000;
            jest.advanceTimersByTime(10000);
            expect(scheduleReconnect).toHaveBeenCalled();
            expect(adapter.getConnectionHealth().livenessTimeoutCount).toBe(1);
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
            jest.useRealTimers();
        }
    });

    describe('liveness after the page was blocked', () => {
        const connect = () => {
            jest.useFakeTimers();
            const adapter = new CloudAdapter({ assetId: 'asset-123' });
            const reconnect = jest
                .spyOn(adapter, '_scheduleReconnect')
                .mockImplementation(() => {});
            adapter._ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
            adapter._lastInboundMessageAt = Date.now();
            adapter._startLiveness();
            return { adapter, ws: adapter._ws, reconnect };
        };
        // Timers that were due during the pause run late, before any message.
        const blockPageFor = (ms) => {
            jest.setSystemTime(Date.now() + ms);
            jest.advanceTimersByTime(10_000);
        };
        afterEach(() => jest.useRealTimers());

        it('keeps a connection whose room answers after the pause', () => {
            const { adapter, ws, reconnect } = connect();
            blockPageFor(40_000);
            expect(ws.send).toHaveBeenCalledWith('{"type":"ping"}');
            adapter._lastInboundMessageAt = Date.now() + 1;
            jest.advanceTimersByTime(9_000);
            expect(reconnect).not.toHaveBeenCalled();
            expect(adapter._ws).toBe(ws);
            expect(adapter.getConnectionHealth().livenessTimeoutCount).toBe(0);
            adapter.disconnect();
        });

        it('gives up a connection whose room stays silent after the pause', () => {
            const { adapter, reconnect } = connect();
            blockPageFor(40_000);
            expect(reconnect).not.toHaveBeenCalled();
            jest.advanceTimersByTime(6_000);
            expect(reconnect).toHaveBeenCalledTimes(1);
            expect(adapter.getConnectionHealth().livenessTimeoutCount).toBe(1);
            adapter.disconnect();
        });
    });

    it('keeps the live socket when the room rejects a read-only write', () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });
        const close = jest.fn();
        adapter._ws = {
            readyState: 1,
            close
        };
        adapter._applyStatusToLifecycle('connected');

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                message: 'Write access requires owner or editor role'
            })
        );

        expect(adapter.getAccessSnapshot().lastServerError).toEqual(
            expect.objectContaining({
                message: 'Write access requires owner or editor role'
            })
        );
        expect(statuses).not.toContainEqual({
            status: 'error',
            detail: 'Write access requires owner or editor role'
        });
        expect(close).not.toHaveBeenCalled();
    });

    it('surfaces asset deletion from the room close reason without reconnecting', async () => {
        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            socket.onclose?.({ code: 4008, reason: 'asset-deleted' });

            expect(statuses).toContainEqual({
                status: 'error',
                detail: 'Cloud asset was deleted'
            });
            expect(scheduleReconnect).not.toHaveBeenCalled();
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('reconnects immediately after a stale access epoch close', async () => {
        const originalWebSocket = global.WebSocket;
        let socket;
        class FakeWebSocket {
            constructor() {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn();
                socket = this;
            }
        }
        global.WebSocket = FakeWebSocket;
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );
            adapter._reconnectAttemptCount = 8;
            socket.onclose?.({ code: 4008, reason: 'stale-access' });
            expect(adapter._reconnectAttemptCount).toBe(0);
            expect(scheduleReconnect).toHaveBeenCalled();
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('stops reconnecting when the room requires a client reload', async () => {
        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-error',
                    code: 'upgrade-required',
                    message:
                        'Please reload the editor to continue collaborating.'
                })
            );

            expect(statuses).toContainEqual({
                status: 'error',
                detail: 'Please reload the editor to continue collaborating.'
            });
            expect(socket.close).toHaveBeenCalledWith(4000, 'upgrade-required');
            expect(scheduleReconnect).not.toHaveBeenCalled();
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('stops reconnecting when the collaboration service is updating', async () => {
        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-error',
                    code: 'server-upgrade-required',
                    message:
                        'The collaboration service is updating. Please try again in a moment.'
                })
            );

            expect(statuses).toContainEqual({
                status: 'error',
                detail: 'The collaboration service is updating. Please try again in a moment.'
            });
            expect(socket.close).toHaveBeenCalledWith(
                4000,
                'server-upgrade-required'
            );
            expect(scheduleReconnect).not.toHaveBeenCalled();
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('stops reconnecting when the room closes for a schema upgrade', async () => {
        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            adapter._handleMessage(
                JSON.stringify({
                    type: 'room-closing',
                    code: 'schema-upgrade-required',
                    message:
                        'The collaboration format changed. Please reload the editor to continue collaborating.'
                })
            );

            expect(statuses).toContainEqual({
                status: 'error',
                detail: 'The collaboration format changed. Please reload the editor to continue collaborating.'
            });
            expect(socket.close).toHaveBeenCalledWith(
                4000,
                'schema-upgrade-required'
            );
            expect(scheduleReconnect).not.toHaveBeenCalled();
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('rejects auth-ok responses that do not advertise the current room schema', async () => {
        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            adapter._handleMessage(
                JSON.stringify({ type: 'auth-ok', clientId: 'client-1' })
            );

            expect(statuses).toContainEqual({
                status: 'error',
                detail: 'The collaboration service is updating. Please try again in a moment.'
            });
            expect(socket.close).toHaveBeenCalledWith(
                4000,
                'server-upgrade-required'
            );
            expect(scheduleReconnect).not.toHaveBeenCalled();
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    it('rejects auth-ok responses that omit required collab capabilities', async () => {
        const statuses = [];
        const originalWebSocket = global.WebSocket;
        let socket;

        class FakeWebSocket {
            constructor(_url) {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn((code, reason) => {
                    this.readyState = 3;
                    this.onclose?.({ code, reason });
                });
                socket = this;
            }
        }

        global.WebSocket = FakeWebSocket;

        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'client-1',
                    roomSchemaVersion: TEST_YDOC_SCHEMA_VERSION
                })
            );

            expect(statuses).toContainEqual({
                status: 'error',
                detail: 'The collaboration service is updating. Please try again in a moment.'
            });
            expect(socket.close).toHaveBeenCalledWith(
                4000,
                'capability-mismatch'
            );
            expect(scheduleReconnect).not.toHaveBeenCalled();
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });
});

// ── R2 Direct Transfer tests ──────────────────────────────────────

describe('normalizeCloudRoomHttpUrl', () => {
    it('converts wss room urls to https /state', () => {
        expect(
            normalizeCloudRoomHttpUrl(
                'wss://rooms.example.com/room/asset-123',
                'https://editor.counterpunch.space'
            )
        ).toBe('https://rooms.example.com/room/asset-123/state');
    });

    it('converts ws localhost urls to http /state', () => {
        expect(
            normalizeCloudRoomHttpUrl(
                'ws://localhost:8787/room/asset-123',
                'https://editor.counterpunch.space'
            )
        ).toBe('http://localhost:8787/room/asset-123/state');
    });

    it('resolves relative room urls against the website base url', () => {
        expect(
            normalizeCloudRoomHttpUrl(
                '/api/cloud/room/asset-123',
                'https://editor.counterpunch.space'
            )
        ).toBe(
            'https://editor.counterpunch.space/api/cloud/room/asset-123/state'
        );
    });
});

describe('normalizeCloudShardHttpUrl / WebSocketUrl', () => {
    it('builds per-document shard HTTP and WS URLs', () => {
        expect(
            normalizeCloudShardHttpUrl(
                'wss://rooms.example.com/room/asset-123',
                'https://editor.counterpunch.space',
                'asset-123',
                'font-core'
            )
        ).toBe(
            'https://rooms.example.com/room/asset-123/shards/font-core/state'
        );
        expect(
            normalizeCloudShardHttpUrl(
                'wss://rooms.example.com/room/asset-123',
                'https://editor.counterpunch.space',
                'asset-123',
                'glyph:abc-def'
            )
        ).toBe(
            'https://rooms.example.com/room/asset-123/shards/glyph/abc-def/state'
        );
        expect(
            normalizeCloudShardLiveHttpUrl(
                'wss://rooms.example.com/room/asset-123',
                'https://editor.counterpunch.space',
                'asset-123',
                'glyph:abc-def'
            )
        ).toBe(
            'https://rooms.example.com/room/asset-123/shards/glyph/abc-def/live'
        );
        expect(
            normalizeCloudShardStatusHttpUrl(
                'wss://rooms.example.com/room/asset-123',
                'https://editor.counterpunch.space',
                'asset-123',
                'glyph:abc-def'
            )
        ).toBe(
            'https://rooms.example.com/room/asset-123/shards/glyph/abc-def/status'
        );
        expect(
            normalizeCloudShardWebSocketUrl(
                'wss://rooms.example.com/room/asset-123',
                'https://editor.counterpunch.space',
                'asset-123',
                'glyph:abc-def'
            )
        ).toBe('wss://rooms.example.com/room/asset-123/shards/glyph/abc-def');
    });
});

describe('publishCloudDocumentUpdate', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
    });

    test('POSTs framed glyph updates to the shard live URL', async () => {
        const requests = [];
        global.fetch = jest.fn(async (url, opts) => {
            requests.push({ url: String(url), opts });
            return {
                ok: true,
                status: 200,
                json: async () => {
                    const body = JSON.parse(opts.body);
                    return {
                        ok: true,
                        durable: true,
                        seq: body.seq,
                        clientTransactionId: body.clientTransactionId
                    };
                }
            };
        });
        const published = await publishCloudDocumentUpdate({
            token: 'room-token',
            roomUrl: 'wss://rooms.example.com/room/asset-123',
            websiteBaseUrl: 'https://editor.counterpunch.space',
            assetId: 'asset-123',
            documentId: 'glyph:abc-def',
            update: new Uint8Array([1, 2, 3]),
            seq: 9,
            clientId: 'http:asset-123',
            collaborationMessage: { transactionId: 'tx-1' }
        });
        expect(published).toBe(true);
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe(
            'https://rooms.example.com/room/asset-123/shards/glyph/abc-def/live'
        );
        expect(requests[0].opts.method).toBe('POST');
        expect(requests[0].opts.headers.Authorization).toBe(
            'Bearer room-token'
        );
        const body = JSON.parse(requests[0].opts.body);
        expect(body.type).toBe('update');
        expect(body.seq).toBe(9);
        expect(body.clientId).toBe('http:asset-123');
        expect(body.collaborationMessages).toEqual([{ transactionId: 'tx-1' }]);
        expect(Buffer.from(body.update, 'base64')).toEqual(
            Buffer.from([1, 2, 3])
        );
    });

    test('refuses core and deps publishes', async () => {
        global.fetch = jest.fn();
        await expect(
            publishCloudDocumentUpdate({
                token: 'room-token',
                roomUrl: 'wss://rooms.example.com/room/asset-123',
                websiteBaseUrl: 'https://editor.counterpunch.space',
                assetId: 'asset-123',
                documentId: 'font-core',
                update: new Uint8Array([1]),
                clientId: 'http:test-session',
                seq: 1
            })
        ).resolves.toBe(false);
        await expect(
            publishCloudDocumentUpdate({
                token: 'room-token',
                roomUrl: 'wss://rooms.example.com/room/asset-123',
                websiteBaseUrl: 'https://editor.counterpunch.space',
                assetId: 'asset-123',
                documentId: 'font-deps',
                update: new Uint8Array([1]),
                clientId: 'http:test-session',
                seq: 1
            })
        ).resolves.toBe(false);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test('throws on 401 and 403 so callers can drop access', async () => {
        global.fetch = jest.fn(async () => ({
            ok: false,
            status: 403,
            json: async () => ({ error: 'Forbidden' })
        }));
        await expect(
            publishCloudDocumentUpdate({
                token: 'room-token',
                roomUrl: 'wss://rooms.example.com/room/asset-123',
                websiteBaseUrl: 'https://editor.counterpunch.space',
                assetId: 'asset-123',
                documentId: 'glyph:abc-def',
                update: new Uint8Array([1, 2, 3]),
                clientId: 'http:test-session',
                seq: 1
            })
        ).rejects.toThrow('Live glyph publish failed (403)');
    });

    test('does not treat ok without durable as a durable publish', async () => {
        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({ ok: true, durable: false })
        }));
        await expect(
            publishCloudDocumentUpdate({
                token: 'room-token',
                roomUrl: 'wss://rooms.example.com/room/asset-123',
                websiteBaseUrl: 'https://editor.counterpunch.space',
                assetId: 'asset-123',
                documentId: 'glyph:abc-def',
                update: new Uint8Array([1, 2, 3]),
                clientId: 'http:test-session',
                seq: 1
            })
        ).resolves.toBe(false);
    });

    test.each([401, 429, 503])(
        'throws on %s so callers can refresh, back off, or fail closed',
        async (status) => {
            global.fetch = jest.fn(async () => ({
                ok: false,
                status,
                json: async () => ({ error: 'unavailable' })
            }));
            await expect(
                publishCloudDocumentUpdate({
                    token: 'room-token',
                    roomUrl: 'wss://rooms.example.com/room/asset-123',
                    websiteBaseUrl: 'https://editor.counterpunch.space',
                    assetId: 'asset-123',
                    documentId: 'glyph:abc-def',
                    update: new Uint8Array([1, 2, 3]),
                    clientId: 'http:test-session',
                    seq: 1
                })
            ).rejects.toThrow(`Live glyph publish failed (${status})`);
        }
    );
});

describe('R2 bootstrap (GET /state before WebSocket)', () => {
    const originalFetch = global.fetch;
    const originalWebSocket = global.WebSocket;

    afterEach(() => {
        global.fetch = originalFetch;
        global.WebSocket = originalWebSocket;
    });

    function makeAdapter() {
        return new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space'
        });
    }

    function mockFetchWithStateEndpoint(opts) {
        const {
            status = 200,
            checkpointBytes = new Uint8Array([1, 2, 3]),
            checkpointLogId = '42',
            stateRequests = [],
            snapshotSha256 = '',
            snapshotBytes = null
        } = opts || {};

        global.fetch = jest.fn(function (url, opts) {
            if (typeof url === 'string' && url.endsWith('/state')) {
                stateRequests.push({ url, opts });
                if (status === 404) {
                    return Promise.resolve({
                        ok: false,
                        status: 404,
                        headers: new Headers(),
                        arrayBuffer: function () {
                            return Promise.resolve(new ArrayBuffer(0));
                        },
                        json: function () {
                            return Promise.resolve({ error: 'No checkpoint' });
                        }
                    });
                }
                if (status === 503) {
                    return Promise.resolve({
                        ok: false,
                        status: 503,
                        headers: new Headers(),
                        arrayBuffer: function () {
                            return Promise.resolve(new ArrayBuffer(0));
                        },
                        json: function () {
                            return Promise.resolve({ error: 'R2 unavailable' });
                        }
                    });
                }
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    headers: new Headers({
                        'content-type': 'application/octet-stream',
                        'x-checkpoint-log-id': checkpointLogId,
                        ...(snapshotSha256
                            ? { 'x-snapshot-sha256': snapshotSha256 }
                            : {}),
                        ...(snapshotBytes !== null
                            ? { 'x-snapshot-bytes': String(snapshotBytes) }
                            : {})
                    }),
                    arrayBuffer: function () {
                        return Promise.resolve(checkpointBytes.buffer.slice(0));
                    }
                });
            }
            return Promise.resolve({
                ok: true,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: function () {
                    return Promise.resolve({
                        token: 'room-token',
                        roomUrl: 'https://rooms.example.com/room/asset-123'
                    });
                },
                text: function () {
                    return Promise.resolve('');
                }
            });
        });
    }

    it('applies R2 checkpoint as full bridge state and sends checkpointLogId in sync-request', async () => {
        const adapter = makeAdapter();
        const appliedFullStates = [];
        var sentMessages = [];
        const stateRequests = [];
        const originalFontCompilation = window.fontCompilation;
        const originalFontManager = window.fontManager;
        const workerSeedState = new Uint8Array([9, 9, 9]);

        try {
            window.fontCompilation = {
                isInitialized: true,
                seedWorkerYDocFromState: jest.fn(() => Promise.resolve()),
                setWorkerCacheDocumentReady: jest.fn(),
                hasWorkerCacheDocument: jest.fn(() => true)
            };
            window.fontManager = {
                recordFullFontCrossing: jest.fn(),
                acknowledgeWorkerBridgeReseed: jest.fn()
            };

            adapter._bridge = {
                encodeBridgeStateVector: function () {
                    return new Uint8Array(0);
                },
                encodeBridgeState: function () {
                    return workerSeedState;
                },
                applyFullState: function (bytes) {
                    appliedFullStates.push(bytes);
                },
                applyYDocUpdateSilent: jest.fn(),
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };

            var socket;
            global.WebSocket = function FakeWebSocket() {
                this.readyState = 1;
                this.send = function (data) {
                    sentMessages.push(JSON.parse(data));
                };
                this.close = function () {};
            };

            mockFetchWithStateEndpoint({
                checkpointBytes: new Uint8Array([10, 20, 30, 40]),
                checkpointLogId: '77',
                stateRequests
            });

            await adapter.connectWithCredentials(
                adapter._bridge,
                'room-token',
                'wss://rooms.example.com/room/asset-123'
            );

            await new Promise(function (r) {
                setTimeout(r, 50);
            });

            expect(appliedFullStates).toHaveLength(1);
            expect(Array.from(appliedFullStates[0])).toEqual([10, 20, 30, 40]);
            expect(
                adapter._bridge.applyYDocUpdateSilent
            ).not.toHaveBeenCalled();
            expect(
                window.fontCompilation.seedWorkerYDocFromState
            ).toHaveBeenCalledWith(workerSeedState);
            expect(
                window.fontManager.acknowledgeWorkerBridgeReseed
            ).toHaveBeenCalledTimes(1);
            expect(stateRequests).toHaveLength(1);
            expect(stateRequests[0].url).toBe(
                'https://rooms.example.com/room/asset-123/shards/font-core/state'
            );
            expect(stateRequests[0].opts.cache).toBe('no-store');
            expect(stateRequests[0].opts.headers).toEqual({
                Authorization: 'Bearer room-token'
            });
            expect(stateRequests[0].opts.signal).toBeDefined();

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'client-1',
                    roomSchemaVersion: TEST_YDOC_SCHEMA_VERSION,
                    capabilities: TEST_YDOC_SCHEMA_VERSION
                })
            );

            var syncRequest = sentMessages.find(function (m) {
                return m.type === 'sync-request';
            });
            expect(syncRequest).toBeDefined();
            expect(syncRequest.checkpointLogId).toBe(77);
            expect(syncRequest.fullState).toBeUndefined();
            expect(syncRequest.update).toBeUndefined();
        } finally {
            window.fontCompilation = originalFontCompilation;
            window.fontManager = originalFontManager;
        }
    });

    it('sends an inherited checkpointLogId in sync-request when reconnect skips HTTP bootstrap', async () => {
        const adapter = makeAdapter();
        var sentMessages = [];

        adapter._bridge = {
            encodeBridgeStateVector: function () {
                return new Uint8Array([1, 2, 3]);
            },
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        global.WebSocket = function FakeWebSocket() {
            this.readyState = 1;
            this.send = function (data) {
                sentMessages.push(JSON.parse(data));
            };
            this.close = function () {};
        };

        await adapter.connectWithCredentials(
            adapter._bridge,
            'room-token',
            'wss://rooms.example.com/room/asset-123',
            {
                bootstrapMode: 'skip',
                checkpointLogId: 77
            }
        );

        await new Promise(function (r) {
            setTimeout(r, 50);
        });

        adapter._handleMessage(
            JSON.stringify({
                type: 'auth-ok',
                clientId: 'client-1',
                roomSchemaVersion: TEST_YDOC_SCHEMA_VERSION,
                capabilities: TEST_YDOC_SCHEMA_VERSION
            })
        );

        var syncRequest = sentMessages.find(function (message) {
            return message.type === 'sync-request';
        });
        expect(syncRequest).toBeDefined();
        expect(syncRequest.checkpointLogId).toBe(77);
    });

    it('fails closed when the R2 checkpoint digest does not match', async () => {
        const adapter = makeAdapter();
        adapter._bridge = {
            encodeBridgeStateVector: function () {
                return new Uint8Array(0);
            },
            applyFullState: jest.fn(),
            applyYDocUpdateSilent: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        mockFetchWithStateEndpoint({
            checkpointBytes: new Uint8Array([10, 20, 30, 40]),
            snapshotSha256: 'deadbeef'
        });
        await expect(
            adapter.connectWithCredentials(
                adapter._bridge,
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'required' }
            )
        ).rejects.toThrow(/digest mismatch/);
        expect(adapter._bridge.applyFullState).not.toHaveBeenCalled();
    });

    it('fails closed on 404 (no checkpoint) when bootstrap is required', async () => {
        const adapter = makeAdapter();
        var appliedUpdates = [];
        var webSocketOpened = false;

        adapter._bridge = {
            encodeBridgeStateVector: function () {
                return new Uint8Array(0);
            },
            applyFullState: function (bytes) {
                appliedUpdates.push(bytes);
            },
            applyYDocUpdateSilent: function (bytes) {
                appliedUpdates.push(bytes);
            },
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        global.WebSocket = function FakeWebSocket() {
            webSocketOpened = true;
            this.readyState = 1;
            this.close = function () {};
        };

        mockFetchWithStateEndpoint({ status: 404 });

        await expect(
            adapter.connectWithCredentials(
                adapter._bridge,
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'required' }
            )
        ).rejects.toThrow('no checkpoint available');

        expect(appliedUpdates).toHaveLength(0);
        expect(webSocketOpened).toBe(false);
    });

    it('opens the socket without a checkpoint when bootstrap is if-present', async () => {
        const adapter = makeAdapter();
        var appliedUpdates = [];
        var webSocketOpened = false;

        adapter._bridge = {
            encodeBridgeStateVector: function () {
                return new Uint8Array(0);
            },
            applyFullState: function (bytes) {
                appliedUpdates.push(bytes);
            },
            applyYDocUpdateSilent: function (bytes) {
                appliedUpdates.push(bytes);
            },
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        global.WebSocket = function FakeWebSocket() {
            webSocketOpened = true;
            this.readyState = 1;
            this.close = function () {};
        };

        mockFetchWithStateEndpoint({ status: 404 });

        await adapter.connectWithCredentials(
            adapter._bridge,
            'room-token',
            'wss://rooms.example.com/room/asset-123',
            { bootstrapMode: 'if-present' }
        );

        expect(appliedUpdates).toHaveLength(0);
        expect(webSocketOpened).toBe(true);
    });

    it('fails closed on 503 (R2 failure) when bootstrap is required', async () => {
        const adapter = makeAdapter();
        var appliedUpdates = [];
        var webSocketOpened = false;

        adapter._bridge = {
            encodeBridgeStateVector: function () {
                return new Uint8Array(0);
            },
            applyFullState: function (bytes) {
                appliedUpdates.push(bytes);
            },
            applyYDocUpdateSilent: function (bytes) {
                appliedUpdates.push(bytes);
            },
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        global.WebSocket = function FakeWebSocket() {
            webSocketOpened = true;
            this.readyState = 1;
            this.close = function () {};
        };

        mockFetchWithStateEndpoint({ status: 503 });

        await expect(
            adapter.connectWithCredentials(
                adapter._bridge,
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'required' }
            )
        ).rejects.toThrow('R2 bootstrap failed: 503');

        expect(appliedUpdates).toHaveLength(0);
        expect(webSocketOpened).toBe(false);
    });
});

describe('HTTP seed (POST /state for new rooms)', () => {
    const originalFetch = global.fetch;
    const originalWebSocket = global.WebSocket;

    afterEach(() => {
        global.fetch = originalFetch;
        global.WebSocket = originalWebSocket;
        jest.useRealTimers();
    });

    it('POSTs bridge state when seedRequired is true', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space'
        });

        var sentMessages = [];
        var postUrls = [];
        var postOptions = [];
        const bridgeState = wholeDocState('seed');

        adapter._bridge = {
            encodeBridgeStateVector: function () {
                return new Uint8Array(0);
            },
            encodeBridgeState: function () {
                return bridgeState;
            },
            applyYDocUpdateSilent: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        global.WebSocket = function FakeWebSocket() {
            this.readyState = 1;
            this.send = function (data) {
                sentMessages.push(JSON.parse(data));
            };
            this.close = function () {};
        };

        var seedCallCount = 0;
        global.fetch = jest.fn(function (url, opts) {
            if (
                typeof url === 'string' &&
                url.endsWith('/state') &&
                opts &&
                opts.method === 'POST'
            ) {
                postUrls.push(url);
                postOptions.push(opts);
                seedCallCount++;
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    headers: new Headers({
                        'content-type': 'application/json'
                    }),
                    json: function () {
                        return Promise.resolve({
                            ok: true,
                            checkpointLogId: 5
                        });
                    }
                });
            }
            return Promise.resolve({
                ok: true,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: function () {
                    return Promise.resolve({
                        token: 'room-token',
                        roomUrl: 'https://rooms.example.com/room/asset-123'
                    });
                },
                text: function () {
                    return Promise.resolve('');
                }
            });
        });

        await adapter.connectWithCredentials(
            adapter._bridge,
            'room-token',
            'wss://rooms.example.com/room/asset-123',
            { bootstrapMode: 'skip' }
        );

        await new Promise(function (r) {
            setTimeout(r, 50);
        });

        adapter._handleMessage(
            JSON.stringify({
                type: 'auth-ok',
                clientId: 'client-1',
                roomSchemaVersion: TEST_YDOC_SCHEMA_VERSION,
                capabilities: TEST_YDOC_SCHEMA_VERSION,
                seedRequired: true
            })
        );

        await new Promise(function (r) {
            setTimeout(r, 150);
        });

        expect(seedCallCount).toBe(1);
        expect(postUrls[0]).toBe(
            'https://rooms.example.com/room/asset-123/shards/font-core/state'
        );
        expect(postOptions[0]).toEqual(
            expect.objectContaining({
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer room-token',
                    'Content-Type': 'application/octet-stream'
                },
                body: bridgeState
            })
        );

        await new Promise(function (r) {
            setTimeout(r, 50);
        });
        var syncRequest = sentMessages.find(function (m) {
            return m.type === 'sync-request';
        });
        expect(syncRequest).toBeDefined();
        expect(syncRequest.checkpointLogId).toBe(5);
        expect(syncRequest.fullState).toBeUndefined();
        expect(syncRequest.update).toBeUndefined();
    });

    it('does not time out initial sync while HTTP seeding is still in flight', async () => {
        jest.useFakeTimers();

        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) => {
                statuses.push({ status, detail });
            }
        });

        const sentMessages = [];
        const socket = {
            readyState: 1,
            send: jest.fn(function (data) {
                sentMessages.push(JSON.parse(data));
            }),
            close: jest.fn()
        };

        adapter._bridge = {
            encodeBridgeStateVector: function () {
                return new Uint8Array(0);
            },
            encodeBridgeState: function () {
                return wholeDocState('seed');
            },
            applyYDocUpdateSilent: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };

        function FakeWebSocket() {
            return socket;
        }
        FakeWebSocket.OPEN = 1;
        global.WebSocket = FakeWebSocket;

        let resolveSeedRequest;
        global.fetch = jest.fn(function (url, opts) {
            if (
                typeof url === 'string' &&
                url.endsWith('/state') &&
                opts &&
                opts.method === 'POST'
            ) {
                return new Promise(function (resolve) {
                    resolveSeedRequest = function () {
                        resolve({
                            ok: true,
                            status: 200,
                            headers: new Headers({
                                'content-type': 'application/json'
                            }),
                            json: function () {
                                return Promise.resolve({
                                    ok: true,
                                    checkpointLogId: 5
                                });
                            }
                        });
                    };
                });
            }
            return Promise.resolve({
                ok: true,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: function () {
                    return Promise.resolve({
                        token: 'room-token',
                        roomUrl: 'https://rooms.example.com/room/asset-123'
                    });
                },
                text: function () {
                    return Promise.resolve('');
                }
            });
        });

        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        try {
            await adapter.connectWithCredentials(
                adapter._bridge,
                'room-token',
                'wss://rooms.example.com/room/asset-123',
                { bootstrapMode: 'skip' }
            );

            await Promise.resolve();
            jest.advanceTimersByTime(50);

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'client-1',
                    roomSchemaVersion: TEST_YDOC_SCHEMA_VERSION,
                    capabilities: TEST_YDOC_SCHEMA_VERSION,
                    seedRequired: true
                })
            );

            await Promise.resolve();
            jest.advanceTimersByTime(10000);

            expect(scheduleReconnect).not.toHaveBeenCalled();
            expect(socket.close).not.toHaveBeenCalled();
            expect(statuses).not.toContainEqual({
                status: 'connecting',
                detail: 'Cloud initial sync timed out'
            });
            expect(
                sentMessages.some((message) => message.type === 'sync-request')
            ).toBe(false);

            resolveSeedRequest();
            for (let i = 0; i < 10; i++) {
                await Promise.resolve();
            }
            jest.advanceTimersByTime(50);

            expect(sentMessages).toContainEqual(
                expect.objectContaining({
                    type: 'sync-request',
                    checkpointLogId: 5
                })
            );
        } finally {
            scheduleReconnect.mockRestore();
            adapter.disconnect();
            jest.useRealTimers();
        }
    });

    it('refuses to seed a room from a state that holds changes it could not place', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        // The second of two updates from one client, without the first:
        // a document that holds it keeps it pending.
        const source = new Y.Doc();
        source.getMap('m').set('a', 1);
        const before = Y.encodeStateVector(source);
        source.getMap('m').set('b', 2);
        const second = Y.encodeStateAsUpdate(source, before);
        const holder = new Y.Doc();
        Y.applyUpdate(holder, second);
        adapter._bridge = {
            encodeBridgeState: () => Y.encodeStateAsUpdate(holder)
        };
        global.fetch = jest.fn();
        await expect(
            adapter._seedRoomViaHttp(
                'token',
                'https://rooms.example.com/room/asset-123'
            )
        ).rejects.toThrow(/could not place|ClockGapError/i);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('rejects HTTP seed when the snapshot digest mismatches', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        // One state for both: a fresh doc's random client id can change the
        // encoded length, which would fail the size check first.
        const seedState = wholeDocState('seed');
        adapter._bridge = {
            encodeBridgeState: function () {
                return seedState;
            }
        };
        global.fetch = jest.fn(async function () {
            return {
                ok: true,
                status: 200,
                headers: new Headers({
                    'X-Snapshot-Sha256': 'deadbeef',
                    'X-Snapshot-Bytes': String(seedState.length)
                }),
                json: async function () {
                    return { ok: true, checkpointLogId: 1 };
                }
            };
        });
        await expect(
            adapter._seedRoomViaHttp(
                'room-token',
                'https://rooms.example.com/room/asset-123'
            )
        ).rejects.toThrow(/digest mismatch/);
    });

    it('applies a binary checkpoint page without a JSON sync-response', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        const applied = [];
        adapter._bridge = {
            applyFullState: function (bytes) {
                applied.push(Array.from(bytes));
            },
            applyYDocUpdateSilent: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        const meta = new Uint8Array(
            Buffer.from(
                JSON.stringify({
                    hasMore: false,
                    throughLogId: 8,
                    lastLogId: 8,
                    collaborationMessageHistory: []
                })
            )
        );
        const blob = new Uint8Array([9, 8, 7]);
        const tailPayload = new Uint8Array(12 + blob.length);
        const tailView = new DataView(tailPayload.buffer);
        tailView.setUint32(0, 0, false);
        tailView.setUint32(4, 1, false);
        tailView.setUint32(8, 0, false);
        tailPayload.set(blob, 12);
        function encodeFrame(type, logId, payload) {
            const out = new Uint8Array(16 + payload.length);
            const view = new DataView(out.buffer);
            view.setUint32(0, type, false);
            view.setUint32(4, 0, false);
            view.setUint32(8, logId, false);
            view.setUint32(12, payload.length, false);
            out.set(payload, 16);
            return out;
        }
        const frames = [
            encodeFrame(1, 0, meta),
            encodeFrame(2, 8, tailPayload),
            encodeFrame(3, 8, new Uint8Array())
        ];
        const total = frames.reduce((sum, frame) => sum + frame.length, 0);
        const body = new Uint8Array(total);
        let offset = 0;
        frames.forEach(function (frame) {
            body.set(frame, offset);
            offset += frame.length;
        });
        adapter._handleBinaryFanout(body);
        expect(applied).toEqual([[9, 8, 7]]);
        expect(
            adapter.initialSyncState.kind === 'receiving-page'
                ? adapter.initialSyncState.meta
                : null
        ).toBeNull();
    });

    it('marks connected after an empty framed sync page without reseeding the worker', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-empty-sync',
            websiteBaseUrl: 'https://counterpunch.space',
            documentId: 'font-core',
            onConnectionStatus: (status) => {
                statuses.push(status);
            }
        });
        adapter._bridge = {
            applyFullState: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            encodeDocumentSet: jest.fn(() => [])
        };
        const scheduleSpy = jest.spyOn(
            adapter,
            '_scheduleWorkerBridgeSyncAfterServerState'
        );
        const meta = new Uint8Array(
            Buffer.from(
                JSON.stringify({
                    hasMore: false,
                    throughLogId: 0,
                    lastLogId: 0,
                    collaborationMessageHistory: []
                })
            )
        );
        function encodeFrame(type, logId, payload) {
            const out = new Uint8Array(16 + payload.length);
            const view = new DataView(out.buffer);
            view.setUint32(0, type, false);
            view.setUint32(4, 0, false);
            view.setUint32(8, logId, false);
            view.setUint32(12, payload.length, false);
            out.set(payload, 16);
            return out;
        }
        const frames = [
            encodeFrame(1, 0, meta),
            encodeFrame(3, 0, new Uint8Array())
        ];
        const total = frames.reduce((sum, frame) => sum + frame.length, 0);
        const body = new Uint8Array(total);
        let offset = 0;
        frames.forEach(function (frame) {
            body.set(frame, offset);
            offset += frame.length;
        });
        adapter._handleBinaryFanout(body);
        await Promise.resolve();
        await Promise.resolve();
        expect(adapter._bridge.applyFullState).not.toHaveBeenCalled();
        expect(scheduleSpy).not.toHaveBeenCalled();
        expect(adapter.initialSyncState.kind === 'synced').toBe(true);
        expect(adapter._isInitialServerStateApplied()).toBe(true);
        expect(adapter.initialSyncState.kind === 'synced').toBe(true);
        expect(statuses).toContain('connected');
        scheduleSpy.mockRestore();
    });

    it('fails hydrate when pack fetch fails instead of falling back to per-shard', async () => {
        const originalFetch = global.fetch;
        const adapter = new CloudAdapter({
            assetId: 'asset-pack-hydrate-fail',
            websiteBaseUrl: 'https://editor.example'
        });
        let packPosts = 0;
        let shardGets = 0;
        global.fetch = jest.fn(async (input, init) => {
            const url = String(input);
            if (url.includes('/asset-pack-hydrate-fail/pack')) {
                packPosts += 1;
                throw new Error('Failed to fetch');
            }
            if (
                url.includes('/asset-pack-hydrate-fail/') &&
                url.includes('/state')
            ) {
                shardGets += 1;
            }
            return originalFetch(input, init);
        });
        try {
            await expect(
                adapter.hydrateDocumentSet(
                    'token',
                    'wss://rooms.example/room/asset-pack-hydrate-fail',
                    ['glyph:id-a']
                )
            ).rejects.toThrow('Failed to fetch');
            expect(packPosts).toBe(4);
            expect(shardGets).toBe(0);
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fails hydrate on pack abort without retrying the hang or falling back to per-shard', async () => {
        const originalFetch = global.fetch;
        const adapter = new CloudAdapter({
            assetId: 'asset-pack-hydrate-abort',
            websiteBaseUrl: 'https://editor.example'
        });
        let packPosts = 0;
        let shardGets = 0;
        global.fetch = jest.fn(async (input, init) => {
            const url = String(input);
            if (url.includes('/asset-pack-hydrate-abort/pack')) {
                packPosts += 1;
                const abort = new Error('The operation was aborted');
                abort.name = 'AbortError';
                throw abort;
            }
            if (
                url.includes('/asset-pack-hydrate-abort/') &&
                url.includes('/state')
            ) {
                shardGets += 1;
            }
            return originalFetch(input, init);
        });
        try {
            await expect(
                adapter.hydrateDocumentSet(
                    'token',
                    'wss://rooms.example/room/asset-pack-hydrate-abort',
                    ['glyph:id-a']
                )
            ).rejects.toMatchObject({ name: 'AbortError' });
            expect(packPosts).toBe(1);
            expect(shardGets).toBe(0);
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('asks again for the shards a pack hydrate deferred', async () => {
        const {
            encodePackShardFrame
        } = require('../js/generated/collab-protocol-pack.ts');
        // Built by hand, like encodeTestReceiptFrame: under Jest the
        // generated encoder's payload bytes come from another realm.
        const encodePackDeferredFrame = (shardIds) =>
            encodePackFrame({
                type: PACK_FRAME_TYPE.DEFERRED,
                payload: Uint8Array.from(JSON.stringify({ shardIds }), (ch) =>
                    ch.charCodeAt(0)
                )
            });
        const originalFetch = global.fetch;
        const adapter = new CloudAdapter({
            assetId: 'asset-pack-deferred',
            websiteBaseUrl: 'https://editor.example'
        });
        const requests = [];
        global.fetch = jest.fn(async (input, init) => {
            const url = String(input);
            if (url.includes('/asset-pack-deferred/pack')) {
                const ids = JSON.parse(init.body).ids;
                requests.push(ids);
                const [first, ...rest] = ids;
                const frames = [
                    encodePackShardFrame(first, new Uint8Array([ids.length]))
                ];
                if (rest.length) frames.push(encodePackDeferredFrame(rest));
                frames.push(encodePackEndFrame(1));
                return packBytesResponse(encodePackBody(frames));
            }
            return originalFetch(input, init);
        });
        try {
            const result = await adapter.hydrateDocumentSet(
                'token',
                'wss://rooms.example/room/asset-pack-deferred',
                ['glyph:id-a', 'glyph:id-b', 'glyph:id-c']
            );
            expect(requests).toEqual([
                ['glyph:id-a', 'glyph:id-b', 'glyph:id-c'],
                ['glyph:id-b', 'glyph:id-c'],
                ['glyph:id-c']
            ]);
            expect([...result.keys()].sort()).toEqual([
                'glyph:id-a',
                'glyph:id-b',
                'glyph:id-c'
            ]);
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('fails seed when pack is unsupported instead of falling back to per-shard', async () => {
        const originalFetch = global.fetch;
        const adapter = new CloudAdapter({
            assetId: 'asset-pack-seed',
            websiteBaseUrl: 'https://editor.example'
        });
        let packPosts = 0;
        let shardPosts = 0;
        global.fetch = jest.fn(async (input, init) => {
            const url = String(input);
            if (
                init?.method === 'POST' &&
                url.includes('/asset-pack-seed/pack')
            ) {
                packPosts += 1;
                return {
                    ok: false,
                    status: 404,
                    headers: new Headers(),
                    text: async () => 'not found'
                };
            }
            if (
                init?.method === 'POST' &&
                url.includes('/asset-pack-seed/') &&
                url.includes('/state')
            ) {
                shardPosts += 1;
            }
            return originalFetch(input, init);
        });
        try {
            await expect(
                adapter.seedDocumentSet(
                    'token',
                    'wss://rooms.example/room/asset-pack-seed',
                    [
                        {
                            documentId: 'glyph:id-a',
                            bytes: new Uint8Array([1, 2, 3])
                        }
                    ],
                    1
                )
            ).rejects.toThrow('pack unsupported');
            expect(packPosts).toBe(1);
            expect(shardPosts).toBe(0);
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('seeds a small font in one pack under the paid caps', async () => {
        const originalFetch = global.fetch;
        const adapter = new CloudAdapter({
            assetId: 'asset-seed-budget',
            websiteBaseUrl: 'https://editor.example'
        });
        const frameCounts = [];
        global.fetch = jest.fn(async (input, init) => {
            const url = String(input);
            if (
                init?.method === 'POST' &&
                url.includes('/asset-seed-budget/pack')
            ) {
                const bodyBytes =
                    init.body instanceof Uint8Array
                        ? init.body
                        : new Uint8Array(init.body);
                const parser = createPackParser();
                const frames = parser.push(bodyBytes);
                parser.finish();
                const shards = frames.filter(
                    (frame) => frame.type === PACK_FRAME_TYPE.SHARD
                );
                if (!shards.length || !shards[0].shardId) {
                    throw new Error(
                        `pack body was not readable (${bodyBytes.byteLength} bytes, ${frames.length} frames)`
                    );
                }
                frameCounts.push(shards.length);
                const receipts = shards.map((frame) =>
                    encodeTestReceiptFrame({
                        shardId: frame.shardId,
                        checkpointObjectKey: `objects/${frame.shardId}`,
                        checkpointSha256: frame.digestHex,
                        checkpointByteLength: frame.payload.byteLength
                    })
                );
                receipts.push(encodePackEndFrame(shards.length));
                return packBytesResponse(encodePackBody(receipts));
            }
            return originalFetch(input, init);
        });
        const shards = Array.from({ length: 20 }, (_, index) => ({
            documentId: `glyph:id-${index}`,
            bytes: new Uint8Array([index])
        }));
        try {
            await adapter.seedDocumentSet(
                'token',
                'wss://rooms.example/room/asset-seed-budget',
                shards,
                shards.length
            );
            expect(frameCounts).toHaveLength(3);
            expect(frameCounts.reduce((sum, count) => sum + count, 0)).toBe(20);
            expect(Math.max(...frameCounts)).toBeLessThanOrEqual(7);
            expect(SEED_PACK_MAX_SHARDS).toBe(8000);
        } finally {
            global.fetch = originalFetch;
        }
    });

    it('logs the room error frame to the browser console and throws only the short message', async () => {
        const originalFetch = global.fetch;
        const originalLog = console.log;
        const logs = [];
        console.log = (...args) => {
            logs.push(args);
        };
        const adapter = new CloudAdapter({
            assetId: 'asset-seed-debug',
            websiteBaseUrl: 'https://editor.example'
        });
        global.fetch = jest.fn(async (input, init) => {
            const url = String(input);
            if (
                init?.method === 'POST' &&
                url.includes('/asset-seed-debug/pack')
            ) {
                return packBytesResponse(
                    encodePackBody([
                        encodePackErrorFrame({
                            error: 'Checkpoint object missing',
                            code: 'checkpoint_missing',
                            status: 503,
                            phase: 'attest',
                            debug: {
                                httpStatus: 409,
                                body: 'Checkpoint object missing'
                            }
                        }),
                        encodePackEndFrame(0)
                    ])
                );
            }
            return originalFetch(input, init);
        });
        try {
            await expect(
                adapter.seedDocumentSet(
                    'token',
                    'wss://rooms.example/room/asset-seed-debug',
                    [
                        {
                            documentId: 'glyph:id-a',
                            bytes: new Uint8Array([1])
                        }
                    ],
                    1
                )
            ).rejects.toThrow('Checkpoint object missing');
            const detail = logs.find(
                (entry) => entry[0] === '[CloudAdapter] pack seed failed'
            );
            expect(detail?.[1]).toMatchObject({
                phase: 'attest',
                status: 503,
                code: 'checkpoint_missing',
                message: 'Checkpoint object missing',
                debug: {
                    httpStatus: 409,
                    body: 'Checkpoint object missing'
                }
            });
        } finally {
            console.log = originalLog;
            global.fetch = originalFetch;
        }
    });

    test('keeps at most six packs and 48 MiB in flight and isolates a large shard', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const eightMiB = 8 * 1024 * 1024;
        const oneMiB = 1024 * 1024;
        const pack = (total, count) =>
            Array.from({ length: count }, () => ({
                byteLength: Math.floor(total / count)
            }));
        const batches = [
            ...Array.from({ length: 7 }, () => pack(eightMiB, 8)),
            [{ byteLength: oneMiB }]
        ];
        let inFlight = 0;
        let peak = 0;
        let inFlightBytes = 0;
        let peakBytes = 0;
        let overlappedLarge = false;
        await adapter._runPackSlots(
            batches,
            (batch) => batch.reduce((sum, item) => sum + item.byteLength, 0),
            async (batch) => {
                const bytes = batch.reduce(
                    (sum, item) => sum + item.byteLength,
                    0
                );
                if (batch.length === 1 && bytes >= oneMiB && inFlight > 0) {
                    overlappedLarge = true;
                }
                inFlight += 1;
                inFlightBytes += bytes;
                peak = Math.max(peak, inFlight);
                peakBytes = Math.max(peakBytes, inFlightBytes);
                await new Promise((resolve) => setTimeout(resolve, 15));
                inFlight -= 1;
                inFlightBytes -= bytes;
            }
        );
        expect(peak).toBeLessThanOrEqual(6);
        expect(peakBytes).toBeLessThanOrEqual(48 * 1024 * 1024);
        expect(overlappedLarge).toBe(false);
    });

    test('a 503 halves the pack slot count', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const logs = [];
        const originalLog = console.log;
        console.log = (...args) => {
            logs.push(args);
        };
        let calls = 0;
        try {
            await adapter._runPackSlots(
                [[{ byteLength: 10 }, { byteLength: 10 }]],
                (batch) =>
                    batch.reduce((sum, item) => sum + item.byteLength, 0),
                async () => {
                    calls += 1;
                    if (calls === 1) {
                        throw new Error('503');
                    }
                }
            );
        } finally {
            console.log = originalLog;
        }
        expect(calls).toBe(2);
        const reduced = logs.find(
            (entry) => entry[0] === '[CloudAdapter] pack slots reduced'
        );
        expect(reduced?.[1]).toMatchObject({ slots: 1 });
    });

    test('retries a pack hydrate once when the deadline reports signal timed out', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        let calls = 0;
        adapter._hydratePackOnce = async () => {
            calls += 1;
            if (calls === 1) {
                const error = new Error('signal timed out');
                error.name = 'TimeoutError';
                throw error;
            }
            return new Map([['font-core', new Uint8Array([1])]]);
        };
        const result = await adapter._hydratePack(
            'token',
            'https://rooms.example/room/asset-123',
            ['font-core'],
            undefined,
            {
                completed: 0,
                total: 1,
                bytesCompleted: 0,
                bytesTotal: 1
            }
        );
        expect(calls).toBe(2);
        expect(result.get('font-core')).toEqual(new Uint8Array([1]));
    });

    test('does not retry a caller abort of a pack hydrate', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        let calls = 0;
        adapter._hydratePackOnce = async () => {
            calls += 1;
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            throw error;
        };
        await expect(
            adapter._hydratePack(
                'token',
                'https://rooms.example/room/asset-123',
                ['font-core'],
                undefined,
                {
                    completed: 0,
                    total: 1,
                    bytesCompleted: 0,
                    bytesTotal: 1
                }
            )
        ).rejects.toThrow('aborted');
        expect(calls).toBe(1);
    });
});

describe('large updates sent as several room transactions', () => {
    const Ylib = require('yjs');
    const {
        MAX_YJS_PACKET_BYTES
    } = require('../js/generated/collab-protocol-limits.ts');
    const {
        HTTP_PART_RETRY_DELAYS_MS
    } = require('../js/cloud-adapter-support.ts');
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.useRealTimers();
    });

    function largeEdit() {
        const doc = new Ylib.Doc({ gc: false });
        doc.getText('features').insert(0, 'feature liga {} liga;');
        const base = Ylib.encodeStateAsUpdate(doc);
        const before = Ylib.encodeStateVector(doc);
        let text = '';
        for (let i = 0; i < MAX_YJS_PACKET_BYTES + 100_000; i += 1) {
            text += String.fromCharCode(97 + ((i * 7919) % 26));
        }
        doc.getText('features').insert(5, text);
        const update = Ylib.encodeStateAsUpdate(doc, before);
        expect(update.byteLength).toBeGreaterThan(MAX_YJS_PACKET_BYTES);
        return { doc, base, update };
    }

    function rebuild(base, updates) {
        const doc = new Ylib.Doc({ gc: false });
        Ylib.applyUpdate(doc, base);
        for (const update of updates) {
            Ylib.applyUpdate(doc, update);
        }
        return doc.getText('features').toString();
    }

    async function adapterWithLargePacket() {
        ensureTestWebSocketOpen();
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const { doc, base, update } = largeEdit();
        const collaborationMessage = makeLiveCollabMessage({
            transactionId: 41,
            path: 'features'
        });
        const later = makeLiveCollabMessage({
            transactionId: 42,
            path: 'glyphs.B:name'
        });
        const send = jest.fn();
        adapter._bridge = {
            advanceBroadcastLogCursor: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._ws = { readyState: 1, send, close: jest.fn() };
        adapter._clientId = 'client-1';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        const txId = await seedAdapterWal(
            adapter,
            update,
            collaborationMessage
        );
        const laterTxId = collaborationMessageKey(later);
        await adapter._wal.append({
            assetId: adapter._assetId,
            documentId: adapter._documentId,
            clientTransactionId: laterTxId,
            updateBytes: new Uint8Array([1, 2, 3]),
            collaborationMessage: later,
            state: 'applied',
            createdAt: Date.now(),
            attempts: 0
        });
        adapter._pendingOutboundPackets = [
            { update, clientTransactionId: txId, collaborationMessage },
            {
                update: new Uint8Array([1, 2, 3]),
                clientTransactionId: laterTxId,
                collaborationMessage: later
            }
        ];
        return { adapter, send, doc, base, txId, laterTxId };
    }

    it('sends the parts one at a time, the edit’s own id last, and then what waited', async () => {
        const { adapter, send, doc, base, txId, laterTxId } =
            await adapterWithLargePacket();
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();

        const decoded = () =>
            send.mock.calls.map(([frame]) => decodeSentLiveUpdateFrame(frame));
        expect(send).toHaveBeenCalledTimes(1);
        // The later packet waits for the large edit.
        expect(adapter._pendingOutboundPackets).toHaveLength(1);
        const total = (
            adapter.outboundQueueState.kind === 'sending-parted'
                ? adapter.outboundQueueState.parted
                : null
        ).parts.length;
        expect(total).toBeGreaterThan(1);

        for (let i = 0; i < total; i += 1) {
            const frame = decoded()[i];
            expect(frame.update.byteLength).toBeLessThan(MAX_YJS_PACKET_BYTES);
            expect(frame.collaborationMessages).toHaveLength(1);
            if (i < total - 1) {
                expect(frame.collaborationMessages[0].part).toEqual({
                    of: txId,
                    index: i,
                    total
                });
                expect(frame.clientTransactionId).not.toBe(txId);
            } else {
                expect(frame.collaborationMessages[0].part).toBeUndefined();
                expect(frame.clientTransactionId).toBe(txId);
            }
            adapter._recordDurableAck(frame.seq);
            await flushCloudIo(adapter);
        }

        const frames = decoded();
        expect(frames).toHaveLength(total + 1);
        expect(frames[total].clientTransactionId).toBe(laterTxId);
        expect(
            rebuild(
                base,
                frames.slice(0, total).map((f) => f.update)
            )
        ).toBe(doc.getText('features').toString());
        expect(
            adapter.outboundQueueState.kind === 'sending-parted'
                ? adapter.outboundQueueState.parted
                : null
        ).toBeNull();
        adapter.disconnect();
    });

    it('sends a part refused for a full tail again after a pause', async () => {
        jest.useFakeTimers();
        const { adapter, send } = await adapterWithLargePacket();
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        const first = decodeSentLiveUpdateFrame(send.mock.calls[0][0]);

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'tail_full',
                message: 'tail_full',
                retryable: true,
                seq: first.seq
            })
        );
        expect(adapter._outboundInFlightAcks.has(first.seq)).toBe(false);
        expect(send).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1_000);
        expect(send).toHaveBeenCalledTimes(2);
        const again = decodeSentLiveUpdateFrame(send.mock.calls[1][0]);
        // A resent row keeps its seq: the room lifts a block only for it.
        expect(again.seq).toBe(first.seq);
        expect(again.clientTransactionId).toBe(first.clientTransactionId);
        expect(Array.from(again.update)).toEqual(Array.from(first.update));
        adapter.disconnect();
    });

    it('resumes after a reconnect from the first unacknowledged part', async () => {
        const { adapter, send, txId } = await adapterWithLargePacket();
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        const first = decodeSentLiveUpdateFrame(send.mock.calls[0][0]);
        adapter._recordDurableAck(first.seq);
        await flushCloudIo(adapter);
        expect(send).toHaveBeenCalledTimes(2);

        // The socket drops; the edit is still in the outbox.
        const nextSend = jest.fn();
        adapter._ws = { readyState: 1, send: nextSend, close: jest.fn() };
        adapter._resetLiveAckTracking();
        adapter._pendingOutboundPackets = [];
        adapter._requeueUnackedOutboxPackets();
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toContain(txId);
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        const resumed = decodeSentLiveUpdateFrame(nextSend.mock.calls[0][0]);
        expect(
            (adapter.outboundQueueState.kind === 'sending-parted'
                ? adapter.outboundQueueState.parted
                : null
            ).parts.length
        ).toBeGreaterThan(2);
        expect(resumed.collaborationMessages[0].part.index).toBe(1);
        adapter.disconnect();
    });

    it('holds a peer’s leading parts and applies the edit once with its own envelope', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const { doc, base, update } = largeEdit();
        const envelope = makeLiveCollabMessage({
            transactionId: 51,
            path: 'features'
        });
        const {
            planOutboundParts
        } = require('../js/cloud-adapter-outbound-parts.ts');
        const parts = planOutboundParts({
            update,
            collaborationMessage: envelope
        });
        expect(parts.length).toBeGreaterThan(1);
        const applied = [];
        adapter._applyRemoteUpdate = jest.fn((bytes, envelopes) => {
            applied.push({ bytes, envelopes });
            return true;
        });
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 9;
        parts.forEach((part, index) => {
            adapter._queueInboundUpdate({
                update: part.update,
                collaborationMessages: part.collaborationMessage
                    ? [part.collaborationMessage]
                    : undefined,
                logId: 10 + index,
                clientId: 'peer'
            });
            adapter._flushPendingInboundUpdates();
        });
        expect(applied).toHaveLength(1);
        expect(applied[0].envelopes).toEqual([envelope]);
        expect(Array.isArray(applied[0].bytes)).toBe(true);
        expect(applied[0].bytes).toHaveLength(parts.length);
        expect(rebuild(base, applied[0].bytes)).toBe(
            doc.getText('features').toString()
        );
        expect(adapter._appliedLogId).toBe(10 + parts.length - 1);
        adapter.disconnect();
    });

    function partedPeerEdit(transactionId) {
        const { doc, base, update } = largeEdit();
        const envelope = makeLiveCollabMessage({
            transactionId,
            path: 'features'
        });
        const {
            planOutboundParts
        } = require('../js/cloud-adapter-outbound-parts.ts');
        const parts = planOutboundParts({
            update,
            collaborationMessage: envelope
        });
        expect(parts.length).toBeGreaterThan(1);
        return { doc, base, envelope, parts };
    }

    function queuePart(adapter, part, logId) {
        adapter._queueInboundUpdate({
            update: part.update,
            collaborationMessages: part.collaborationMessage
                ? [part.collaborationMessage]
                : undefined,
            logId,
            clientId: 'peer'
        });
        adapter._flushPendingInboundUpdates();
    }

    it('a socket that goes between parts steps the cursor back so the room replays the held parts', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const { parts } = partedPeerEdit(61);
        adapter._applyRemoteUpdate = jest.fn(() => true);
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 9;
        queuePart(adapter, parts[0], 10);
        expect(adapter._applyRemoteUpdate).not.toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(10);
        expect(adapter._partedInbound.size).toBe(1);

        adapter._abandonSocketState();

        // Row 10 is not in the document: the next sync asks from row 9.
        expect(adapter._appliedLogId).toBe(9);
        expect(adapter._partedInbound.size).toBe(0);
        expect(adapter._partedInbound.earliestHeldLogId()).toBeNull();
        adapter.disconnect();
    });

    it('CT-354: clamps glyphLogCursors below held multipart leading parts until applied', () => {
        const {
            glyphLogCursorFor,
            rememberGlyphLogCursor
        } = require('../js/cloud-adapter-support.ts');
        const docToken = {};
        const bridge = {
            getDocumentResidencyToken: (docId) =>
                docId === 'glyph:g-parted' ? docToken : null
        };
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            documentId: 'glyph:g-parted'
        });
        adapter._bridge = bridge;
        const { parts } = partedPeerEdit(610);
        adapter._applyRemoteUpdate = jest.fn(() => true);
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 9;
        rememberGlyphLogCursor(bridge, 'glyph:g-parted', 9);

        // Leading part at logId 10 is held, not applied to the Y.Doc:
        // _appliedLogId tracks wire order (10) while glyphLogCursors stays at 9.
        queuePart(adapter, parts[0], 10);
        expect(adapter._applyRemoteUpdate).not.toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(10);
        expect(adapter._partedInbound.earliestHeldLogId()).toBe(10);
        expect(glyphLogCursorFor(bridge, 'glyph:g-parted')).toBe(9);

        // Socket drop before part 2 rewinds _appliedLogId and leaves glyphLogCursors unpoisoned.
        adapter._abandonSocketState();
        expect(adapter._appliedLogId).toBe(9);
        expect(glyphLogCursorFor(bridge, 'glyph:g-parted')).toBe(9);

        // Replaying all parts keeps glyphLogCursors clamped at 9 until the final part applies.
        parts.forEach((part, index) => {
            queuePart(adapter, part, 10 + index);
            if (index < parts.length - 1) {
                expect(adapter._applyRemoteUpdate).not.toHaveBeenCalled();
                expect(glyphLogCursorFor(bridge, 'glyph:g-parted')).toBe(9);
            }
        });
        const finalLogId = 10 + parts.length - 1;
        expect(adapter._applyRemoteUpdate).toHaveBeenCalledTimes(1);
        expect(adapter._partedInbound.earliestHeldLogId()).toBeNull();
        expect(adapter._appliedLogId).toBe(finalLogId);
        expect(glyphLogCursorFor(bridge, 'glyph:g-parted')).toBe(finalLogId);
        adapter.disconnect();

        // When the leading part is at logId 1, clamped cursor is 0 so nothing is recorded.
        const zeroDocToken = {};
        const zeroBridge = {
            getDocumentResidencyToken: (docId) =>
                docId === 'glyph:g-parted-zero' ? zeroDocToken : null
        };
        const zeroAdapter = new CloudAdapter({
            assetId: 'asset-123',
            documentId: 'glyph:g-parted-zero'
        });
        zeroAdapter._bridge = zeroBridge;
        zeroAdapter._applyRemoteUpdate = jest.fn(() => true);
        zeroAdapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        zeroAdapter._appliedLogId = 0;
        queuePart(zeroAdapter, parts[0], 1);
        expect(zeroAdapter._appliedLogId).toBe(1);
        expect(glyphLogCursorFor(zeroBridge, 'glyph:g-parted-zero')).toBe(0);
        zeroAdapter.disconnect();
    });

    it('a peer row between parts applies the held parts first, in log order', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const { parts } = partedPeerEdit(62);
        const order = [];
        adapter._applyServerStateToBridge = jest.fn((bytes) => {
            order.push({ kind: 'held', bytes });
        });
        adapter._applyRemoteUpdate = jest.fn((bytes) => {
            order.push({ kind: 'row', bytes });
            return true;
        });
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 9;
        queuePart(adapter, parts[0], 10);
        const peerRow = new Uint8Array([7, 7, 7]);
        adapter._queueInboundUpdate({
            update: peerRow,
            collaborationMessages: [
                makeLiveCollabMessage({ transactionId: 63, path: 'features' })
            ],
            logId: 11,
            clientId: 'other-peer'
        });
        adapter._flushPendingInboundUpdates();

        expect(order.map((entry) => entry.kind)).toEqual(['row']);
        expect(Array.from(order[0].bytes)).toEqual(Array.from(peerRow));
        expect(adapter._partedInbound.size).toBe(1);
        expect(adapter._partedInbound.earliestHeldLogId()).toBe(10);
        expect(adapter._appliedLogId).toBe(11);
        // Socket drop rewinds before the earliest held leading part.
        adapter._abandonSocketState();
        expect(adapter._appliedLogId).toBe(9);
        adapter.disconnect();
    });

    it('our own acked rows after held parts keep those parts held and rewind on drop', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const { parts } = partedPeerEdit(64);
        adapter._applyServerStateToBridge = jest.fn();
        adapter._applyRemoteUpdate = jest.fn(() => true);
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 9;
        queuePart(adapter, parts[0], 10);
        adapter._noteOwnRowsAcked({ lastLogId: 12, firstLogId: 11 });
        expect(adapter._applyServerStateToBridge).not.toHaveBeenCalled();
        expect(adapter._partedInbound.size).toBe(1);
        expect(adapter._partedInbound.earliestHeldLogId()).toBe(10);
        expect(adapter._appliedLogId).toBe(12);
        adapter._abandonSocketState();
        expect(adapter._appliedLogId).toBe(9);
        adapter.disconnect();
    });

    it('a held part that does not integrate fails the document instead of moving on', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const { parts } = partedPeerEdit(65);
        const markDocumentBroken = jest.fn();
        adapter._bridge = { markDocumentBroken };
        adapter._ws = { readyState: 1, close: jest.fn() };
        adapter._applyServerStateToBridge = jest.fn(() => {
            throw new Error('gap');
        });
        adapter._applyRemoteUpdate = jest.fn(() => true);
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 9;
        queuePart(adapter, parts[0], 10);
        expect(adapter._flushHeldParts()).toBe(false);
        expect(markDocumentBroken).toHaveBeenCalled();
        expect(adapter._applyRemoteUpdate).not.toHaveBeenCalled();
        expect(adapter._appliedLogId).toBe(10);
        adapter.disconnect();
    });

    it('a cleared cursor (rebaseline) stays cleared when the socket goes with held parts', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const { parts } = partedPeerEdit(66);
        adapter._applyRemoteUpdate = jest.fn(() => true);
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 9;
        queuePart(adapter, parts[0], 10);
        // rebaseline-required clears the cursor before the socket closes.
        adapter._appliedLogId = null;
        adapter._abandonSocketState();
        expect(adapter._appliedLogId).toBeNull();
        expect(adapter._partedInbound.size).toBe(0);
        expect(adapter._partedInbound.earliestHeldLogId()).toBeNull();
        adapter.disconnect();
    });

    it('a JSON sync page applies held parts before its own rows', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const { parts } = partedPeerEdit(67);
        const appliedBatches = [];
        adapter._applyRemoteUpdate = jest.fn(() => true);
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 9;
        queuePart(adapter, parts[0], 10);
        adapter._applyServerState = jest.fn((update) => {
            appliedBatches.push(Array.isArray(update) ? update : [update]);
            return true;
        });
        adapter._finishInitialSyncAfterPages = jest.fn();
        adapter._armInitialSyncTimeout = jest.fn();
        const pageBytes = Uint8Array.from([1, 2, 3]);
        adapter._handleMessage(
            JSON.stringify({
                type: 'sync-response',
                updates: [Buffer.from(pageBytes).toString('base64')],
                throughLogId: 12
            })
        );
        expect(appliedBatches).toHaveLength(1);
        expect(appliedBatches[0]).toEqual([parts[0].update, pageBytes]);
        expect(adapter._partedInbound.size).toBe(0);
        expect(adapter._partedInbound.earliestHeldLogId()).toBeNull();
        expect(adapter._appliedLogId).toBe(12);
        adapter.disconnect();
    });

    it('publishes a large glyph update over HTTP part by part and waits out a full tail', async () => {
        const savedDelays = [...HTTP_PART_RETRY_DELAYS_MS];
        HTTP_PART_RETRY_DELAYS_MS.fill(0);
        const { doc, base, update } = largeEdit();
        const bodies = [];
        const refusedSeqs = [];
        const partSeqCalls = [];
        let refusedOnce = false;
        global.fetch = jest.fn(async (url, opts) => {
            // Only this edit's live posts: a timer left by another test can
            // fetch too while the mock is in place.
            if (!String(url).includes('/live') || !opts?.body) {
                return { ok: true, status: 200, json: async () => ({}) };
            }
            const body = JSON.parse(opts.body);
            if (body.clientTransactionId == null && !body.update) {
                return { ok: true, status: 200, json: async () => ({}) };
            }
            if (bodies.length === 1 && !refusedOnce) {
                refusedOnce = true;
                refusedSeqs.push(body.seq);
                return {
                    ok: false,
                    status: 409,
                    json: async () => ({
                        error: 'tail_full',
                        code: 'tail_full'
                    })
                };
            }
            bodies.push(body);
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    durable: true,
                    seq: body.seq,
                    clientTransactionId: body.clientTransactionId
                })
            };
        });
        try {
            const envelope = makeLiveCollabMessage({
                transactionId: 61,
                path: 'glyphs.A:layers.L0'
            });
            const published = await publishCloudDocumentUpdate({
                token: 'room-token',
                roomUrl: 'wss://rooms.example.com/room/asset-123',
                websiteBaseUrl: 'https://editor.counterpunch.space',
                assetId: 'asset-123',
                documentId: 'glyph:abc-def',
                update,
                clientId: 'http:test-session',
                seq: 3,
                partSeqs: (count) => {
                    partSeqCalls.push(count);
                    return Array.from({ length: count }, (_, i) => 3 + i * 2);
                },
                collaborationMessage: envelope,
                clientTransactionId: 'tx-http-large'
            });
            expect(published).toBe(true);
            expect(refusedOnce).toBe(true);
            expect(bodies.length).toBeGreaterThan(1);
            // One increasing seq per part, asked for once; the part sent
            // again after the full tail keeps its seq.
            expect(partSeqCalls).toEqual([bodies.length]);
            expect(bodies.map((body) => body.seq)).toEqual(
                bodies.map((_, i) => 3 + i * 2)
            );
            expect(refusedSeqs).toEqual([5]);
            expect(new Set(bodies.map((body) => body.clientId))).toEqual(
                new Set(['http:test-session'])
            );
            const last = bodies[bodies.length - 1];
            expect(last.clientTransactionId).toBe('tx-http-large');
            expect(last.collaborationMessages[0].part).toBeUndefined();
            for (const body of bodies.slice(0, -1)) {
                expect(body.clientTransactionId).not.toBe('tx-http-large');
                expect(body.collaborationMessages[0].part.of).toBe(
                    collaborationMessageKey(envelope)
                );
            }
            const updates = bodies.map((body) =>
                Uint8Array.from(Buffer.from(body.update, 'base64'))
            );
            for (const part of updates) {
                expect(part.byteLength).toBeLessThan(MAX_YJS_PACKET_BYTES);
            }
            expect(rebuild(base, updates)).toBe(
                doc.getText('features').toString()
            );
        } finally {
            HTTP_PART_RETRY_DELAYS_MS.splice(
                0,
                savedDelays.length,
                ...savedDelays
            );
        }
    });
});

describe('one ordered outbound queue per document', () => {
    const envelopes = new Map();
    // One envelope per transaction number, made once (ids are generated).
    const envelope = (n) => {
        if (!envelopes.has(n)) {
            envelopes.set(
                n,
                makeLiveCollabMessage({
                    transactionId: n,
                    path: 'glyphs.A:name'
                })
            );
        }
        return envelopes.get(n);
    };
    const {
        collaborationMessageKey
    } = require('../js/collaboration-message.ts');

    beforeEach(() => envelopes.clear());

    function queuedAdapter(walIds) {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const send = jest.fn();
        adapter._ws = { readyState: 1, send, close: jest.fn() };
        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn()
        };
        adapter._clientId = 'client-1';
        adapter._wal = {
            transactionIdsFor: () => walIds,
            isHeldStaged: () => false,
            hasPendingDependencies: () => false,
            replayableRecords: () => [],
            acknowledgeMany: jest.fn(async () => {}),
            pendingCountFor: () => 0,
            pendingCount: 0,
            onChange: () => () => {}
        };
        return { adapter, send };
    }

    it('refuses a packet without an envelope', () => {
        const { adapter } = queuedAdapter(new Set());
        expect(() =>
            adapter._enqueueOutboundPacket(new Uint8Array([1]))
        ).toThrow(/without a collaboration envelope/);
        expect(adapter._pendingOutboundPackets).toEqual([]);
    });

    it('sends only a prefix: a packet without its WAL row holds back later ones', () => {
        const ids = [1, 2, 3].map((n) => collaborationMessageKey(envelope(n)));
        // Rows 1 and 3 are written; row 2 is not yet.
        const { adapter, send } = queuedAdapter(new Set([ids[0], ids[2]]));
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        for (const n of [1, 2, 3]) {
            adapter._enqueueOutboundPacket(new Uint8Array([n]), envelope(n));
        }
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).toHaveBeenCalledTimes(1);
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual([ids[1], ids[2]]);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('sends nothing before the first sync completes', () => {
        const id = collaborationMessageKey(envelope(1));
        const { adapter, send } = queuedAdapter(new Set([id]));
        adapter._enqueueOutboundPacket(new Uint8Array([1]), envelope(1));
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).not.toHaveBeenCalled();
        expect(adapter._pendingOutboundPackets).toHaveLength(1);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('a close puts unacknowledged packets back in send order, ahead of the queue', () => {
        const ids = [1, 2, 3].map((n) => collaborationMessageKey(envelope(n)));
        const { adapter, send } = queuedAdapter(new Set([ids[0], ids[1]]));
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        for (const n of [1, 2, 3]) {
            adapter._enqueueOutboundPacket(new Uint8Array([n]), envelope(n));
        }
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).toHaveBeenCalledTimes(2);
        expect(adapter._currentInFlightPackets()).toHaveLength(2);
        // The socket times out before any ack.
        adapter._abandonSocketState();
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual(ids);
        expect(adapter._currentInFlightPackets()).toEqual([]);
        expect(adapter._outboundInFlightAcks.size).toBe(0);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    function sentFrames(send) {
        return send.mock.calls.map((call) =>
            decodeSentLiveUpdateFrame(call[0])
        );
    }

    it.each(['tail_full', 'rate_limit', 'journal_failed'])(
        'a transient %s holds the queue at its seq and resends from it in order with the same seqs',
        (code) => {
            jest.useFakeTimers();
            try {
                const ids = [1, 2, 3].map((n) =>
                    collaborationMessageKey(envelope(n))
                );
                const { adapter, send } = queuedAdapter(new Set(ids));
                const markDocumentBroken = jest.fn();
                adapter._bridge.markDocumentBroken = markDocumentBroken;
                adapter._transitionInitialSync({
                    kind: 'synced',
                    serverStateApplied: true
                });
                for (const n of [1, 2, 3]) {
                    adapter._enqueueOutboundPacket(
                        new Uint8Array([n]),
                        envelope(n)
                    );
                }
                adapter._outboundFlushScheduled = true;
                adapter._flushPendingOutboundUpdates();
                const first = sentFrames(send);
                expect(first.map((f) => f.clientTransactionId)).toEqual(ids);
                adapter._recordDurableAck(first[0].seq);

                adapter._handleMessage(
                    JSON.stringify({
                        type: 'error',
                        code,
                        message: code,
                        retryable: true,
                        seq: first[1].seq
                    })
                );
                // A later row the room held behind it: same code, own seq.
                adapter._handleMessage(
                    JSON.stringify({
                        type: 'error',
                        code,
                        message: code,
                        retryable: true,
                        seq: first[2].seq,
                        refusedSeq: first[1].seq
                    })
                );
                expect(markDocumentBroken).not.toHaveBeenCalled();
                expect(
                    adapter.outboundQueueState.kind === 'halted'
                        ? adapter.outboundQueueState.error
                        : null
                ).toBeNull();
                expect(adapter._pendingTerminalCloseDetail).toBeNull();
                expect(adapter._ws.close).not.toHaveBeenCalled();
                expect(
                    adapter._pendingOutboundPackets.map(
                        (p) => p.clientTransactionId
                    )
                ).toEqual([ids[1], ids[2]]);
                // Nothing goes out during the backoff, even on a flush.
                adapter._outboundFlushScheduled = true;
                adapter._flushPendingOutboundUpdates();
                expect(send).toHaveBeenCalledTimes(3);

                jest.advanceTimersByTime(1_000);
                const resent = sentFrames(send).slice(3);
                expect(resent.map((f) => f.clientTransactionId)).toEqual([
                    ids[1],
                    ids[2]
                ]);
                expect(resent.map((f) => f.seq)).toEqual([
                    first[1].seq,
                    first[2].seq
                ]);
                adapter._transitionLifecycle({
                    kind: 'stopped',
                    reason: 'destroyed',
                    detail: null
                });
            } finally {
                jest.useRealTimers();
            }
        }
    );

    it('prior_refused after a transient refusal reconnects and resends instead of breaking the document', () => {
        jest.useFakeTimers();
        try {
            const ids = [1, 2].map((n) => collaborationMessageKey(envelope(n)));
            const { adapter, send } = queuedAdapter(new Set(ids));
            const markDocumentBroken = jest.fn();
            adapter._bridge.markDocumentBroken = markDocumentBroken;
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            for (const n of [1, 2]) {
                adapter._enqueueOutboundPacket(
                    new Uint8Array([n]),
                    envelope(n)
                );
            }
            adapter._outboundFlushScheduled = true;
            adapter._flushPendingOutboundUpdates();
            const [a, b] = sentFrames(send);
            // An older room: no seq on tail_full, and the later row gets
            // prior_refused naming the transient one.
            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    code: 'tail_full',
                    message: 'tail_full',
                    seq: a.seq
                })
            );
            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    code: 'prior_refused',
                    message: 'prior_refused',
                    seq: b.seq,
                    refusedSeq: a.seq
                })
            );
            expect(markDocumentBroken).not.toHaveBeenCalled();
            expect(
                adapter.outboundQueueState.kind === 'halted'
                    ? adapter.outboundQueueState.error
                    : null
            ).toBeNull();
            expect(adapter._ws.close).toHaveBeenCalledWith(
                4000,
                'resend-after-transient-refusal'
            );
            adapter._abandonSocketState();
            expect(
                adapter.outboundQueueState.kind === 'transient-hold'
                    ? adapter.outboundQueueState
                    : null
            ).toBeNull();
            expect(
                adapter._pendingOutboundPackets.map(
                    (p) => p.clientTransactionId
                )
            ).toEqual(ids);
            expect(adapter._seqFor(ids[0])).toBe(a.seq);
            expect(adapter._seqFor(ids[1])).toBe(b.seq);
            adapter._transitionLifecycle({
                kind: 'stopped',
                reason: 'destroyed',
                detail: null
            });
        } finally {
            jest.useRealTimers();
        }
    });

    it('prior_refused after a permanent refusal stays terminal', () => {
        const ids = [1, 2].map((n) => collaborationMessageKey(envelope(n)));
        const { adapter, send } = queuedAdapter(new Set(ids));
        const markDocumentBroken = jest.fn();
        adapter._bridge.markDocumentBroken = markDocumentBroken;
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        for (const n of [1, 2]) {
            adapter._enqueueOutboundPacket(new Uint8Array([n]), envelope(n));
        }
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        const [a, b] = sentFrames(send);
        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'clock_gap',
                message: 'clock_gap',
                seq: a.seq
            })
        );
        expect(
            (adapter.outboundQueueState.kind === 'halted'
                ? adapter.outboundQueueState.error
                : null
            ).code
        ).toBe('clock_gap');
        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'prior_refused',
                message: 'prior_refused',
                seq: b.seq,
                refusedSeq: a.seq
            })
        );
        expect(markDocumentBroken).toHaveBeenCalled();
        expect(
            (adapter.outboundQueueState.kind === 'halted'
                ? adapter.outboundQueueState.error
                : null
            ).code
        ).toBe('clock_gap');
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('a row held behind a viewer refusal is kept, never resent or broken', () => {
        jest.useFakeTimers();
        try {
            const ids = [1, 2].map((n) => collaborationMessageKey(envelope(n)));
            const { adapter, send } = queuedAdapter(new Set(ids));
            const markDocumentBroken = jest.fn();
            adapter._bridge.markDocumentBroken = markDocumentBroken;
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            for (const n of [1, 2]) {
                adapter._enqueueOutboundPacket(
                    new Uint8Array([n]),
                    envelope(n)
                );
            }
            adapter._outboundFlushScheduled = true;
            adapter._flushPendingOutboundUpdates();
            const [a, b] = sentFrames(send);
            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    message: 'Write access requires owner or editor role',
                    seq: a.seq
                })
            );
            const status = adapter._lastStatusDetail;
            // The room holds the later row behind the refusal.
            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    code: 'Forbidden',
                    message: 'Forbidden',
                    retryable: true,
                    seq: b.seq,
                    refusedSeq: a.seq
                })
            );
            expect(markDocumentBroken).not.toHaveBeenCalled();
            expect(
                adapter.outboundQueueState.kind === 'transient-hold'
                    ? adapter.outboundQueueState
                    : null
            ).toBeNull();
            expect(adapter._pendingOutboundPackets).toEqual([]);
            expect(adapter._lastStatusDetail).toBe(status);
            jest.advanceTimersByTime(20_000);
            expect(send).toHaveBeenCalledTimes(2);
            adapter._transitionLifecycle({
                kind: 'stopped',
                reason: 'destroyed',
                detail: null
            });
        } finally {
            jest.useRealTimers();
        }
    });

    it('an acked packet is not put back after a close', () => {
        const ids = [1, 2].map((n) => collaborationMessageKey(envelope(n)));
        const { adapter } = queuedAdapter(new Set(ids));
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        for (const n of [1, 2]) {
            adapter._enqueueOutboundPacket(new Uint8Array([n]), envelope(n));
        }
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        adapter._recordDurableAck(1);
        adapter._abandonSocketState();
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual([ids[1]]);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('a viewer’s edit is refused loudly, never dropped silently', () => {
        const { adapter } = queuedAdapter(new Set());
        adapter.cacheAssetRole('asset-123', 'viewer');
        expect(() =>
            adapter._enqueueOutboundPacket(new Uint8Array([1]), envelope(1))
        ).toThrow(/read-only/);
    });

    const { EnvelopeTooLargeError } = require('../js/cloud-envelope-budget.ts');
    const {
        MAX_METADATA_BYTES
    } = require('../js/generated/collab-protocol-limits.ts');
    // No lossless step shortens a label, so this never fits.
    const oversized = (n) => ({
        ...envelope(n),
        label: 'x'.repeat(MAX_METADATA_BYTES + 16)
    });

    it('an envelope too large to fit keeps its packet queued, halts and marks the document broken', () => {
        const message = oversized(1);
        const id = collaborationMessageKey(message);
        const { adapter, send } = queuedAdapter(new Set([id]));
        adapter._bridge.markDocumentBroken = jest.fn();
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        expect(() =>
            adapter._enqueueOutboundPacket(new Uint8Array([1]), message)
        ).toThrow(EnvelopeTooLargeError);
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual([id]);
        expect(adapter._bridge.markDocumentBroken).toHaveBeenCalledWith(
            adapter._documentId,
            expect.any(EnvelopeTooLargeError)
        );
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).not.toHaveBeenCalled();
        expect(adapter._pendingOutboundPackets).toHaveLength(1);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('a queued packet whose envelope no longer fits stops the flush at it', () => {
        const ids = [1, 2].map((n) => collaborationMessageKey(envelope(n)));
        const { adapter, send } = queuedAdapter(new Set(ids));
        adapter._bridge.markDocumentBroken = jest.fn();
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._enqueueOutboundPacket(new Uint8Array([1]), envelope(1));
        // As a WAL restore of an oversized row would queue it.
        adapter._pendingOutboundPackets.push({
            update: new Uint8Array([2]),
            collaborationMessage: oversized(2),
            clientTransactionId: ids[1]
        });
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).toHaveBeenCalledTimes(1);
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual([ids[1]]);
        expect(
            adapter.outboundQueueState.kind === 'halted'
                ? adapter.outboundQueueState.error
                : null
        ).toBeInstanceOf(EnvelopeTooLargeError);
        expect(adapter._bridge.markDocumentBroken).toHaveBeenCalledTimes(1);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });

    it('drains held rows when the engine reports this document loaded', () => {
        const { adapter } = queuedAdapter(new Set());
        let loaded = null;
        const unsubscribe = jest.fn();
        adapter._bridge.onDocumentLoaded = jest.fn((listener) => {
            loaded = listener;
            return unsubscribe;
        });
        const drain = jest
            .spyOn(adapter, 'drainDeltasHeldUntilLoaded')
            .mockImplementation(() => {});
        adapter._registerOutboundHook();
        loaded('glyph:other');
        expect(drain).not.toHaveBeenCalled();
        loaded(adapter._documentId);
        expect(drain).toHaveBeenCalledTimes(1);
        adapter._localUpdateUnsubscribe();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });
    });
});

describe('nothing from the room is skipped or retried past a refusal', () => {
    const {
        createTailChunkAssembler,
        decodeCollabLiveFrames,
        CollabFrameError
    } = require('../js/cloud-adapter-frames.ts');
    const {
        isTerminalDocumentError
    } = require('../js/cloud-adapter-support.ts');

    function rowPayload({ chunk = 0, total = 1, txn = 'tx', blob = [1] }) {
        const txnBytes = new TextEncoder().encode(txn);
        const out = new Uint8Array(12 + txnBytes.length + blob.length);
        const view = new DataView(out.buffer);
        view.setUint32(0, chunk, false);
        view.setUint32(4, total, false);
        view.setUint32(8, txnBytes.length, false);
        out.set(txnBytes, 12);
        out.set(blob, 12 + txnBytes.length);
        return out;
    }

    it('a row payload under its header throws instead of being skipped', () => {
        const assemble = (frames) => {
            const assembler = createTailChunkAssembler({ assemble: true });
            const out = [];
            for (const f of frames) {
                const u = assembler.push(f);
                if (u) out.push(u);
            }
            assembler.assertComplete();
            return out;
        };
        expect(() =>
            assemble([
                { type: 2, logId: 1, payload: new Uint8Array([0, 0, 1]) }
            ])
        ).toThrow(CollabFrameError);
    });

    it('a chunked transaction still incomplete at the end throws', () => {
        const assemble = (frames) => {
            const assembler = createTailChunkAssembler({ assemble: true });
            const out = [];
            for (const f of frames) {
                const u = assembler.push(f);
                if (u) out.push(u);
            }
            assembler.assertComplete();
            return out;
        };
        expect(() =>
            assemble([
                {
                    type: 2,
                    logId: 1,
                    payload: rowPayload({ chunk: 0, total: 2, blob: [1] })
                }
            ])
        ).toThrow('ended with 1 of 2 chunks');
        expect(
            assemble([
                {
                    type: 2,
                    logId: 1,
                    payload: rowPayload({ chunk: 0, total: 2, blob: [1] })
                },
                {
                    type: 2,
                    logId: 2,
                    payload: rowPayload({ chunk: 1, total: 2, blob: [2] })
                }
            ]).map((u) => Array.from(u))
        ).toEqual([[1, 2]]);
    });

    it('a truncated binary frame throws and is a terminal document error', () => {
        const bytes = new Uint8Array(16 + 2);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, 2, false);
        view.setUint32(12, 10, false);
        let error = null;
        try {
            decodeCollabLiveFrames(bytes);
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(CollabFrameError);
        expect(isTerminalDocumentError(error)).toBe(true);
    });

    it('a malformed binary message stops the document', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const markDocumentBroken = jest.fn();
        adapter._bridge = { markDocumentBroken };
        const close = jest.fn();
        adapter._ws = { readyState: 1, close };
        const bytes = new Uint8Array(20);
        new DataView(bytes.buffer).setUint32(12, 99, false);
        adapter._handleBinaryFanout(bytes);
        expect(markDocumentBroken).toHaveBeenCalled();
        expect(close).toHaveBeenCalledWith(4000, 'protocol-error');
    });

    it.each([
        [{ code: 'clock_gap', seq: 3, client: 7, need: 4, have: 2 }],
        [{ code: 'prior_refused', seq: 4, refusedSeq: 3 }],
        [{ code: 'metadata_too_large', seq: 5 }]
    ])(
        'the socket refusal %j halts the queue and marks the document broken',
        (refusal) => {
            const adapter = new CloudAdapter({ assetId: 'asset-123' });
            const send = jest.fn();
            const close = jest.fn();
            const markDocumentBroken = jest.fn();
            adapter._bridge = { markDocumentBroken };
            adapter._ws = { readyState: 1, close, send };
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._handleMessage(
                JSON.stringify({
                    type: 'error',
                    message: refusal.code,
                    ...refusal
                })
            );
            expect(
                (adapter.outboundQueueState.kind === 'halted'
                    ? adapter.outboundQueueState.error
                    : null
                ).name
            ).toBe('CloudRefusalError');
            expect(
                (adapter.outboundQueueState.kind === 'halted'
                    ? adapter.outboundQueueState.error
                    : null
                ).code
            ).toBe(refusal.code);
            expect(
                (adapter.outboundQueueState.kind === 'halted'
                    ? adapter.outboundQueueState.error
                    : null
                ).seq
            ).toBe(refusal.seq);
            expect(markDocumentBroken).toHaveBeenCalledWith(
                'font-core',
                adapter.outboundQueueState.kind === 'halted'
                    ? adapter.outboundQueueState.error
                    : null
            );
            expect(close).toHaveBeenCalledWith(4000, 'update-rejected');
            expect(send).not.toHaveBeenCalled();
        }
    );

    it('unreadable JSON from the room stops the document', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const markDocumentBroken = jest.fn();
        adapter._bridge = { markDocumentBroken };
        adapter._ws = { readyState: 1, close: jest.fn() };
        adapter._handleMessage('{not json');
        expect(markDocumentBroken).toHaveBeenCalled();
        expect(adapter._pendingTerminalCloseDetail).toContain(
            'unreadable message'
        );
    });

    it.each(['clock_gap', 'prior_refused'])(
        'an HTTP 409 %s is a refusal, never retried like tail_full',
        async (code) => {
            const originalFetch = global.fetch;
            global.fetch = jest.fn(async () => ({
                ok: false,
                status: 409,
                json: async () => ({ code, seq: 4, refusedSeq: 3 })
            }));
            try {
                let error = null;
                try {
                    await publishCloudDocumentUpdate({
                        token: 't',
                        roomUrl: 'wss://rooms.example.com/room/asset-123',
                        websiteBaseUrl: 'https://editor.counterpunch.space',
                        assetId: 'asset-123',
                        documentId: 'glyph:abc',
                        update: new Uint8Array([1, 2, 3]),
                        clientId: 'http:test-session',
                        seq: 4,
                        collaborationMessage: { transactionId: 'tx-1' }
                    });
                } catch (caught) {
                    error = caught;
                }
                expect(error?.name).toBe('CloudRefusalError');
                expect(error.code).toBe(code);
                expect(error.status).toBe(409);
                expect(isTerminalDocumentError(error)).toBe(true);
                expect(global.fetch).toHaveBeenCalledTimes(1);
            } finally {
                global.fetch = originalFetch;
            }
        }
    );

    it('a requeued row is resent with its original seq', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._bridge = { advanceBroadcastLogCursor: jest.fn() };
        const send = jest.fn();
        adapter._ws = { readyState: 1, send, close: jest.fn() };
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        const packet = {
            update: new Uint8Array([1, 2]),
            collaborationMessage: makeLiveCollabMessage({
                transactionId: 21,
                path: 'glyphs.A:name'
            }),
            clientTransactionId: 'row-1'
        };
        adapter._wal = {
            transactionIdsFor: () => new Set(['row-1']),
            isHeldStaged: () => false,
            replayableRecords: () => [],
            pendingCountFor: () => 1,
            hasPendingDependencies: () => false,
            onChange: () => () => {},
            recordsFor: () => [{ clientTransactionId: 'row-1' }],
            acknowledgeMany: async () => {},
            isLoaded: true
        };
        adapter._pendingOutboundPackets = [packet];
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).toHaveBeenCalledTimes(1);
        const first = decodeSentLiveUpdateFrame(send.mock.calls[0][0]);

        // The socket closes before the ack; a later packet took a seq.
        adapter._seq += 5;
        adapter._requeueUnackedOutboxPackets();
        adapter._outboundFlushScheduled = true;
        adapter._flushPendingOutboundUpdates();
        expect(send).toHaveBeenCalledTimes(2);
        const again = decodeSentLiveUpdateFrame(send.mock.calls[1][0]);
        expect(again.clientTransactionId).toBe('row-1');
        expect(again.seq).toBe(first.seq);

        // Acked: a new row gets a new seq.
        adapter._recordDurableAck(first.seq);
        expect(adapter._seqByTransactionId.has('row-1')).toBe(false);
    });
});

describe('deltas for a document this window has not loaded', () => {
    function glyphAdapter() {
        const adapter = new CloudAdapter({
            assetId: 'asset-123',
            documentId: 'glyph:A'
        });
        let loaded = false;
        const applied = [];
        adapter._bridge = {
            getDocumentInstance: () => (loaded ? {} : null),
            applyRemoteUpdate: jest.fn((update) => applied.push(update[0])),
            markDocumentBroken: jest.fn()
        };
        const close = jest.fn();
        adapter._ws = { readyState: 1, close, send: jest.fn() };
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 4;
        return {
            adapter,
            applied,
            close,
            load: () => {
                loaded = true;
            }
        };
    }

    it('are held in order, never applied early, and apply after the load', () => {
        const { adapter, applied, close, load } = glyphAdapter();
        adapter._queueInboundUpdate({ update: new Uint8Array([5]), logId: 5 });
        adapter._queueInboundUpdate({ update: new Uint8Array([6]), logId: 6 });
        adapter._flushPendingInboundUpdates();

        expect(applied).toEqual([]);
        expect(adapter.heldUntilLoadedCount).toBe(2);
        expect(adapter._appliedLogId).toBe(4);
        // The document loads in full through a fresh sync.
        expect(close).toHaveBeenCalledWith(4000, 'document-not-loaded');
        adapter._abandonSocketState();
        expect(adapter.heldUntilLoadedCount).toBe(2);

        load();
        adapter._queueInboundUpdate({ update: new Uint8Array([7]), logId: 7 });
        adapter._flushPendingInboundUpdates();
        expect(applied).toEqual([5, 6, 7]);
        expect(adapter._appliedLogId).toBe(7);
        expect(adapter.heldUntilLoadedCount).toBe(0);
    });

    it('a sync for a document not loaded asks for the full document', () => {
        const { adapter } = glyphAdapter();
        adapter._transitionInitialSync({ kind: 'idle' });
        adapter._checkpointLogId = 3;
        adapter._sendInitialSyncRequest(adapter._ws);
        const request = JSON.parse(adapter._ws.send.mock.calls[0][0]);
        expect(request.appliedLogId).toBe(0);
        expect(request.checkpointLogId).toBe(0);
    });

    it('rows the full load already carried are not applied twice', () => {
        const { adapter, applied, load } = glyphAdapter();
        adapter._queueInboundUpdate({ update: new Uint8Array([5]), logId: 5 });
        adapter._queueInboundUpdate({ update: new Uint8Array([6]), logId: 6 });
        adapter._flushPendingInboundUpdates();
        // The full load reached row 5.
        load();
        adapter._appliedLogId = 5;
        adapter.drainDeltasHeldUntilLoaded();
        adapter._flushPendingInboundUpdates();
        expect(applied).toEqual([6]);
        expect(adapter._appliedLogId).toBe(6);
    });
});

describe('CloudAdapter reconnect & rebind hardening', () => {
    it('does not open WebSocket with stale checkpointLogId when R2 bootstrap fails after rebaseline-required', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        const openWebSocket = jest
            .spyOn(adapter, '_openWebSocket')
            .mockResolvedValue();
        const scheduleReconnect = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});
        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._directConnection = {
            token: 'room-token',
            roomUrl: 'wss://rooms.example.com/room/asset-123'
        };
        adapter._ws = { readyState: 1, close: jest.fn() };
        adapter._canSkipBootstrapOnReconnect = true;
        adapter._checkpointLogId = 40;
        adapter._appliedLogId = 44;

        adapter._handleMessage(
            JSON.stringify({
                type: 'rebaseline-required',
                currentCheckpointLogId: 50
            })
        );
        expect(adapter._checkpointLogId).toBeNull();
        expect(adapter._appliedLogId).toBeNull();

        const originalFetch = global.fetch;
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 503,
            headers: new Headers()
        });
        try {
            await adapter._reconnectDirectConnection();
            expect(openWebSocket).not.toHaveBeenCalled();
            expect(scheduleReconnect).toHaveBeenCalledTimes(1);
            expect(adapter._checkpointLogId).toBeNull();
        } finally {
            global.fetch = originalFetch;
            openWebSocket.mockRestore();
            scheduleReconnect.mockRestore();
            adapter.disconnect();
        }
    });

    it('stops pending reconnects when _failDocument runs without an open socket', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-123' });
        adapter._bridge = { markDocumentBroken: jest.fn() };
        adapter._ws = null;
        adapter._transitionLifecycle({
            kind: 'reconnecting',
            generation: adapter._connectGenerationCounter,
            attempt: adapter._reconnectAttemptCount,
            timer: setTimeout(() => {}, 60_000)
        });

        adapter._failDocument(new Error('gap'), 'unsent-row-gap');

        expect(adapter.reconnectForbidden).toBe(true);
        expect(
            adapter.connectionLifecycleState.kind === 'reconnecting'
                ? adapter.connectionLifecycleState.timer
                : null
        ).toBeNull();
        adapter.disconnect();
    });

    it('honors __skipCloudBridgeRebindMerge across multiple shard adapters', async () => {
        const oldBridge = {
            encodeDocumentState: jest.fn(() => new Uint8Array([1, 2, 3]))
        };
        const newBridge = {
            applyYDocUpdateSilent: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        const a1 = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core'
        });
        const a2 = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-deps'
        });
        a1._bridge = oldBridge;
        a2._bridge = oldBridge;
        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = newBridge;
        window.__skipCloudBridgeRebindMerge = true;
        try {
            expect(a1.rebindToCurrentBridge()).toBe(true);
            expect(a2.rebindToCurrentBridge()).toBe(true);
            expect(newBridge.applyYDocUpdateSilent).not.toHaveBeenCalled();
            await Promise.resolve();
            expect(window.__skipCloudBridgeRebindMerge).toBeUndefined();
        } finally {
            window.patchSyncEngine = prevBridge;
            delete window.__skipCloudBridgeRebindMerge;
            a1.disconnect();
            a2.disconnect();
        }
    });

    it('browser online/offline handlers do not clobber terminal error or reconnect when forbidden/revoked/signed-out', () => {
        for (const setup of [
            (a) => a._failDocument(new Error('gap'), 'unsent-row-gap'),
            (a) => a.markAccessRevoked('Access revoked'),
            (a) => a.markSignedOut()
        ]) {
            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            adapter._bridge = { markDocumentBroken: jest.fn() };
            const reconnectDirect = jest.spyOn(
                adapter,
                '_reconnectDirectConnection'
            );
            setup(adapter);
            expect(adapter.status).toBe('error');

            adapter._handleBrowserOffline();
            expect(adapter.status).toBe('error');

            adapter._handleBrowserOnline();
            expect(adapter.status).toBe('error');
            expect(reconnectDirect).not.toHaveBeenCalled();
            adapter.disconnect();
        }
    });

    it('connectWithCredentials aborts without leaking listeners or opening socket if disconnect() runs during WAL restore', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-1' });
        let releaseRestore;
        jest.spyOn(
            adapter,
            '_restorePersistentOutboxIntoBridge'
        ).mockImplementation(
            () =>
                new Promise((resolve) => {
                    releaseRestore = resolve;
                })
        );
        const openWs = jest
            .spyOn(adapter, '_openWebSocket')
            .mockResolvedValue();
        const addWinListener = jest.spyOn(window, 'addEventListener');
        try {
            const connectPromise = adapter.connectWithCredentials(
                {},
                'tok',
                'wss://rooms.example/room/asset-1',
                { bootstrapMode: 'skip' }
            );
            adapter.disconnect();
            releaseRestore();
            await connectPromise;
            expect(openWs).not.toHaveBeenCalled();
            expect(addWinListener).not.toHaveBeenCalled();
        } finally {
            addWinListener.mockRestore();
            openWs.mockRestore();
            adapter.disconnect();
        }
    });

    it('CT-48: _pendingWorkerReseed survives reconnect/abandon/reset and clears only on worker reseed or disconnect', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-ct48',
            documentId: 'font-core'
        });
        adapter._pendingWorkerReseed = true;
        adapter._resetBootstrapStateForReconnect(true);
        expect(adapter._pendingWorkerReseed).toBe(true);
        adapter._abandonSocketState();
        expect(adapter._pendingWorkerReseed).toBe(true);
        adapter._resetInitialSyncToAwaitingPages();
        expect(adapter._pendingWorkerReseed).toBe(true);

        // Clearing via _scheduleWorkerBridgeSyncAfterServerState
        adapter._scheduleWorkerBridgeSyncAfterServerState();
        expect(adapter._pendingWorkerReseed).toBe(false);

        // Clearing via disconnect()
        adapter._pendingWorkerReseed = true;
        adapter.disconnect();
        expect(adapter._pendingWorkerReseed).toBe(false);
    });

    it('CT-49: updateDirectToken caches token role and resumeAfterSignIn clears read-only-kept when writable', () => {
        const adapter = new CloudAdapter({ assetId: 'asset-ct49' });
        const payload = Buffer.from(JSON.stringify({ role: 'editor' }))
            .toString('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');
        const editorToken = `hdr.${payload}.sig`;

        adapter.cacheAssetRole('asset-ct49', 'viewer');
        adapter._transitionOutboundQueue({
            kind: 'read-only-kept',
            kept: 2
        });
        adapter.updateDirectToken(editorToken);
        expect(adapter.getCachedAssetRole('asset-ct49')).toBe('editor');

        adapter.resumeAfterSignIn();
        expect(adapter._outboundQueueState.kind).toBe('idle');
        adapter.disconnect();
    });

    it('CT-51: close code 4001 refreshes credentials when refreshCredentials is set and stays terminal otherwise', async () => {
        const noRefresh = new CloudAdapter({ assetId: 'asset-ct51-no' });
        expect(noRefresh._getTerminalCloseDetail(4001, 'auth-failed')).toBe(
            'Authentication failed'
        );
        noRefresh.disconnect();

        const refreshCredentials = jest.fn(async () => ({
            token: 'fresh-tok',
            roomUrl: 'wss://rooms.example.com/room/asset-ct51'
        }));
        const adapter = new CloudAdapter({
            assetId: 'asset-ct51',
            refreshCredentials
        });
        adapter._directConnection = {
            token: 'old-tok',
            roomUrl: 'wss://rooms.example.com/room/asset-ct51'
        };
        expect(adapter._getTerminalCloseDetail(4001, 'auth-failed')).toBeNull();
        adapter._lastClose = {
            code: 4001,
            reason: 'auth-failed',
            at: Date.now()
        };
        jest.spyOn(adapter, '_connectWithCredentials').mockResolvedValue(
            undefined
        );
        await adapter._reconnectDirectConnection();
        expect(refreshCredentials).toHaveBeenCalledWith({
            force: true,
            staleToken: 'old-tok'
        });
        adapter.disconnect();
    });

    it('CT-52: publishCloudDocumentUpdate scopes httpPartProgress by assetId and documentId', async () => {
        const {
            MAX_YJS_PACKET_BYTES
        } = require('../js/generated/collab-protocol-limits');
        const doc = new Y.Doc({ gc: false });
        let text = '';
        for (let i = 0; i < MAX_YJS_PACKET_BYTES + 100_000; i += 1) {
            text += String.fromCharCode(97 + ((i * 7919) % 26));
        }
        doc.getText('features').insert(0, text);
        const update = Y.encodeStateAsUpdate(doc);
        const envelope = makeLiveCollabMessage({
            transactionId: 77,
            path: 'features'
        });
        const {
            planOutboundParts
        } = require('../js/cloud-adapter-outbound-parts.ts');
        const parts = planOutboundParts({
            update,
            collaborationMessage: envelope
        });
        expect(parts.length).toBeGreaterThan(1);

        const prevFetch = global.fetch;
        const assetCalls = { A: 0, B: 0 };
        global.fetch = jest.fn(async (url, init) => {
            const isA = String(url).includes('asset-A');
            const key = isA ? 'A' : 'B';
            assetCalls[key] += 1;
            const reqBody = JSON.parse(init.body);
            // Fail part 1 (2nd call) of asset-A so asset-A leaves progress at index 1.
            if (isA && assetCalls.A === 2) {
                return {
                    ok: false,
                    status: 400,
                    headers: new Headers(),
                    text: async () =>
                        JSON.stringify({
                            code: 'broken_journal',
                            error: 'stop'
                        })
                };
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    ok: true,
                    durable: true,
                    seq: reqBody.seq,
                    clientTransactionId: reqBody.clientTransactionId,
                    lastLogId: assetCalls[key]
                }),
                text: async () => JSON.stringify({ ok: true, durable: true })
            };
        });
        try {
            const sharedTxId = 'shared-tx-ct52';
            const seqs = parts.map((_, i) => i + 1);
            await expect(
                publishCloudDocumentUpdate({
                    assetId: 'asset-A',
                    documentId: 'glyph:g1',
                    roomUrl: 'wss://rooms.example.com/room/asset-A',
                    websiteBaseUrl: 'https://counterpunch.space',
                    token: 'tok',
                    update,
                    collaborationMessage: envelope,
                    seq: 1,
                    partSeqs: () => seqs,
                    clientId: 'c1',
                    clientTransactionId: sharedTxId
                })
            ).rejects.toThrow();
            expect(assetCalls.A).toBe(2);

            // A different asset with the exact same clientTransactionId must send ALL parts (not skip part 0).
            const ok = await publishCloudDocumentUpdate({
                assetId: 'asset-B',
                documentId: 'glyph:g1',
                roomUrl: 'wss://rooms.example.com/room/asset-B',
                websiteBaseUrl: 'https://counterpunch.space',
                token: 'tok',
                update,
                collaborationMessage: envelope,
                seq: 1,
                partSeqs: () => seqs,
                clientId: 'c1',
                clientTransactionId: sharedTxId
            });
            expect(ok).toBe(true);
            expect(assetCalls.B).toBe(parts.length);
        } finally {
            global.fetch = prevFetch;
            doc.destroy();
        }
    });

    it('CT-53: CloudLiveSession._fetchFreshCredentials restores write access when upgraded from viewer to editor', async () => {
        const { CloudLiveSession } = require('../js/cloud-live-session.ts');
        const makeJwt = (role) => {
            const payload = Buffer.from(JSON.stringify({ role }))
                .toString('base64')
                .replace(/\+/g, '-')
                .replace(/\//g, '_')
                .replace(/=+$/g, '');
            return `hdr.${payload}.sig`;
        };
        const onWriteAccessRestored = jest.fn();
        const session = new CloudLiveSession({
            assetId: 'asset-ct53',
            websiteBaseUrl: 'https://counterpunch.space',
            token: makeJwt('viewer'),
            roomUrl: 'wss://rooms.example.com/room/asset-ct53',
            bridge: {},
            refreshCredentials: async () => ({
                token: makeJwt('editor'),
                roomUrl: 'wss://rooms.example.com/room/asset-ct53'
            }),
            onWriteAccessRestored
        });
        session._transitionSessionLifecycle({
            kind: 'active',
            writeAccess: 'read-only'
        });
        session._reportedKeptEdits = 3;
        const adapter = new CloudAdapter({ assetId: 'asset-ct53' });
        adapter.cacheAssetRole('asset-ct53', 'viewer');
        adapter._transitionOutboundQueue({ kind: 'read-only-kept', kept: 3 });
        session._transportStates.set('font-core', {
            kind: 'socket',
            adapter,
            pendingOutbox: null
        });
        const pumpSpy = jest
            .spyOn(session, '_pumpHttpPublishQueue')
            .mockImplementation(() => undefined);
        const replaySpy = jest
            .spyOn(session, '_replayPendingHttpWal')
            .mockResolvedValue(undefined);

        const refreshed = await session._fetchFreshCredentials();
        expect(refreshed).toBe(true);
        expect(session._sessionLifecycle).toEqual({
            kind: 'active',
            writeAccess: 'writable'
        });
        expect(session._reportedKeptEdits).toBe(0);
        expect(adapter._outboundQueueState.kind).toBe('idle');
        expect(onWriteAccessRestored).toHaveBeenCalledTimes(1);
        expect(pumpSpy).toHaveBeenCalledTimes(1);
        expect(replaySpy).toHaveBeenCalledTimes(1);
        session.disconnect();
    });

    it('CT-63: CloudLiveSession._fetchFreshCredentials restores write access on initial viewer -> editor promotion even when _isWriteAccessLost is false', async () => {
        const { CloudLiveSession } = require('../js/cloud-live-session.ts');
        const makeJwt = (role) => {
            const payload = Buffer.from(JSON.stringify({ role }))
                .toString('base64')
                .replace(/\+/g, '-')
                .replace(/\//g, '_')
                .replace(/=+$/g, '');
            return `hdr.${payload}.sig`;
        };
        const onWriteAccessRestored = jest.fn();
        const session = new CloudLiveSession({
            assetId: 'asset-ct63',
            websiteBaseUrl: 'https://counterpunch.space',
            token: makeJwt('viewer'),
            roomUrl: 'wss://rooms.example.com/room/asset-ct63',
            bridge: {},
            refreshCredentials: async () => ({
                token: makeJwt('editor'),
                roomUrl: 'wss://rooms.example.com/room/asset-ct63'
            }),
            onWriteAccessRestored
        });
        // Session starts active/writable lifecycle (initial viewer never tripped keepUnsentEditsAfterWriteAccessLost)
        session._transitionSessionLifecycle({
            kind: 'active',
            writeAccess: 'writable'
        });
        const pumpSpy = jest
            .spyOn(session, '_pumpHttpPublishQueue')
            .mockImplementation(() => undefined);
        const replaySpy = jest
            .spyOn(session, '_replayPendingHttpWal')
            .mockResolvedValue(undefined);

        const refreshed = await session._fetchFreshCredentials();
        expect(refreshed).toBe(true);
        expect(onWriteAccessRestored).toHaveBeenCalledTimes(1);
        expect(pumpSpy).toHaveBeenCalledTimes(1);
        expect(replaySpy).toHaveBeenCalledTimes(1);
        session.disconnect();
    });

    it('FH-12: cloud room metrics track ackP95Ms, ackPeakLabel, ackSamples, and context label prefix', () => {
        const {
            recordCloudRoomAckMs,
            readCloudRoomMetrics,
            resetCloudRoomMetrics,
            setCloudRoomMetricsLabel
        } = require('../js/cloud-adapter-support.ts');

        resetCloudRoomMetrics();
        try {
            setCloudRoomMetricsLabel('step 12: outline-edit a');
            for (let i = 1; i <= 19; i += 1) {
                recordCloudRoomAckMs(i * 10, `ws:glyph:a (Move node ${i})`);
            }
            setCloudRoomMetricsLabel('step 20: kern-edit');
            recordCloudRoomAckMs(420, 'ws:font-core (Edit kerning)');

            const metrics = readCloudRoomMetrics();
            expect(metrics.ackCount).toBe(20);
            expect(metrics.ackPeakMs).toBe(420);
            expect(metrics.ackPeakLabel).toBe(
                'step 20: kern-edit | ws:font-core (Edit kerning)'
            );
            expect(metrics.ackP95Ms).toBe(190);
            expect(metrics.ackSamples).toHaveLength(20);

            resetCloudRoomMetrics();
            const afterReset = readCloudRoomMetrics();
            expect(afterReset.ackCount).toBe(0);
            expect(afterReset.ackP95Ms).toBe(0);
            expect(afterReset.ackPeakMs).toBe(0);
            expect(afterReset.ackPeakLabel).toBe('');
            expect(afterReset.ackSamples).toEqual([]);
        } finally {
            resetCloudRoomMetrics();
        }
    });

    it('FH-12: CloudAdapter._recordDurableAck records ws:<documentId> ackPeakLabel', () => {
        const {
            readCloudRoomMetrics,
            resetCloudRoomMetrics
        } = require('../js/cloud-adapter-support.ts');

        resetCloudRoomMetrics();
        try {
            const adapter = new CloudAdapter({
                assetId: 'asset-fh12',
                documentId: 'glyph:a'
            });
            const sentAt =
                typeof performance !== 'undefined'
                    ? performance.now() - 25
                    : Date.now() - 25;
            adapter._outboundInFlightAcks.set(7, {
                transactionIds: ['tx-7'],
                sentAt: Date.now() - 25,
                sentPerfAt: sentAt,
                ackLabel: 'ws:glyph:a (Edit outline)'
            });
            adapter._recordDurableAck(7);

            const metrics = readCloudRoomMetrics();
            expect(metrics.ackCount).toBe(1);
            expect(metrics.ackPeakMs).toBeGreaterThanOrEqual(0);
            expect(metrics.ackPeakLabel).toBe('ws:glyph:a (Edit outline)');
        } finally {
            resetCloudRoomMetrics();
        }
    });
});
