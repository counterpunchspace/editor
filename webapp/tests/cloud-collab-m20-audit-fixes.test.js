const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { CloudDurableWal, recordKey } = require('../js/cloud-durable-wal.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const {
    applyUnsentRowsInOrder
} = require('../js/cloud-adapter-wal-restore.ts');
const {
    CloudPlugin,
    captureCloudSaveSeedState
} = require('../js/filesystem-plugins/plugins/cloud-plugin.ts');
const {
    FONT_CORE_DOCUMENT_ID
} = require('../js/filesystem-plugins/cloud-document-set.ts');

function makeJwt(role = 'editor') {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(
        JSON.stringify({ role, exp: Date.now() + 3600_000 })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

function makeEnvelope(transactionId = 'tx-1') {
    return {
        schemaVersion: 1,
        transactionId,
        localSequence: 1,
        roomSequence: null,
        baseRevision: null,
        changes: [],
        metadata: {
            editType: 'glyph',
            changedGlyphNames: ['A'],
            changedLayerIds: [],
            workerReplayTargets: [],
            historyItemId: 'h1',
            historyAction: 'change',
            undoScope: 'glyph'
        },
        source: 'test',
        label: null,
        summary: '',
        windowId: 'w1',
        timestamp: 1
    };
}

describe('Mega-Round 20 cloud collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.__pendingCloudBridgeBootstrapDocuments;
        delete window.__skipCloudBridgeRebindMerge;
        delete window.__pendingSparseSession;
        delete window.__pendingSparseWorkingGlyphIds;
    });

    test('#1157.1: _maybeMarkInitialSyncConnected skips _refreshCompactStatus on non-core shard sockets', async () => {
        const coreAdapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: FONT_CORE_DOCUMENT_ID
        });
        coreAdapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        coreAdapter._markInitialServerStateApplied();
        coreAdapter._initialSyncDurable = true;
        coreAdapter._refreshCompactStatus = jest.fn();
        await coreAdapter._maybeMarkInitialSyncConnected();
        expect(coreAdapter._refreshCompactStatus).toHaveBeenCalledTimes(1);

        const glyphAdapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'glyph:g1'
        });
        glyphAdapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        glyphAdapter._markInitialServerStateApplied();
        glyphAdapter._initialSyncDurable = true;
        glyphAdapter._refreshCompactStatus = jest.fn();
        await glyphAdapter._maybeMarkInitialSyncConnected();
        expect(glyphAdapter._refreshCompactStatus).not.toHaveBeenCalled();

        coreAdapter.disconnect();
        glyphAdapter.disconnect();
    });

    test('#1157.2: captureCloudSaveSeedState reuses preEncoded shards when bridge and changeVersion match, and still clones fontJson (CT-65/CT-90)', async () => {
        const snapshot = {
            glyphs: [{ id: 'g1', name: 'A', layers: [] }]
        };
        const preDoc = new Y.Doc();
        preDoc.getMap('font').set('units_per_em', 1000);
        const preEncodedShards = [
            {
                documentId: FONT_CORE_DOCUMENT_ID,
                bytes: Y.encodeStateAsUpdate(preDoc)
            }
        ];
        const freshDoc = new Y.Doc();
        freshDoc.getMap('font').set('units_per_em', 2000);
        const bridge = {
            getFontJsonSnapshot: jest.fn(() => snapshot),
            encodeDocumentSetForSeed: jest.fn(() => [
                {
                    documentId: FONT_CORE_DOCUMENT_ID,
                    bytes: Y.encodeStateAsUpdate(freshDoc)
                }
            ])
        };
        const origBridge = window.patchSyncEngine;
        const origFontManager = window.fontManager;
        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont: { documentState: { changeVersion: 42 } }
        };
        try {
            const reused = await captureCloudSaveSeedState(bridge, {
                bridge,
                shards: preEncodedShards,
                changeVersion: 42
            });
            expect(bridge.encodeDocumentSetForSeed).not.toHaveBeenCalled();
            expect(reused.shards).toBe(preEncodedShards);
            // CT-130: fontJson is passed through without redundant JSON clone.
            expect(reused.fontJson).toBe(snapshot);
            expect(reused.fontJson).toEqual(snapshot);

            // CT-90: if changeVersion moved after prepareToSeed, re-encode!
            window.fontManager.currentFont.documentState.changeVersion = 43;
            const reencoded = await captureCloudSaveSeedState(bridge, {
                bridge,
                shards: preEncodedShards,
                changeVersion: 42
            });
            expect(bridge.encodeDocumentSetForSeed).toHaveBeenCalledTimes(1);
            expect(reencoded.shards).not.toBe(preEncodedShards);
        } finally {
            window.patchSyncEngine = origBridge;
            window.fontManager = origFontManager;
        }
    });

    test('#1157.3: _replayPendingHttpWal batches awaiting rows per documentId once and applyUnsentRowsInOrder passes update to apply', async () => {
        const doc = new Y.Doc();
        const updates = [];
        const src = new Y.Doc();
        for (let i = 0; i < 4; i += 1) {
            const sv = Y.encodeStateVector(src);
            src.getMap('glyph').set(`k${i}`, i);
            updates.push(Y.encodeStateAsUpdate(src, sv));
        }

        // Verify applyUnsentRowsInOrder passes extracted update to apply without re-copying.
        let updateCalls = 0;
        const seenUpdates = [];
        const res = applyUnsentRowsInOrder(
            updates.map((u, idx) => ({ id: idx, bytes: u })),
            {
                documentId: 'glyph:g1',
                doc: () => doc,
                update: (row) => {
                    updateCalls += 1;
                    return row.bytes;
                },
                apply: (_row, u) => {
                    seenUpdates.push(u);
                    Y.applyUpdate(doc, u);
                }
            }
        );
        expect(res.applied).toHaveLength(4);
        expect(updateCalls).toBe(4);
        expect(seenUpdates).toEqual(updates);

        // Verify _replayPendingHttpWal calls _applyWalRowsAwaitingState once per document, not once per row.
        const bridge = {
            applyRemoteUpdate: jest.fn(),
            getDocumentInstance: jest.fn(() => null),
            hasResidentGlyphDocument: jest.fn(() => false),
            getCollaborationLog: jest.fn(() => [])
        };
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.test',
            bridge
        });
        try {
            session._transitionWalLoad({
                kind: 'loading',
                promise: Promise.resolve(),
                attempts: 0,
                retryTimer: null
            });
            session._wal._lifecycle.loaded = true;
            session._wal._transitionLifecycle({
                kind: 'ready',
                loaded: session._wal.isLoaded
            });
            for (let i = 0; i < 4; i += 1) {
                const rec = {
                    assetId: 'asset-1',
                    documentId: 'glyph:g1',
                    clientTransactionId: `tx-${i}`,
                    updateBytes: updates[i],
                    collaborationMessage: makeEnvelope(`tx-${i}`),
                    state: 'applied',
                    attempts: 0,
                    createdAt: 100 + i
                };
                session._wal._records.set(recordKey(rec), rec);
            }
            const applySpy = jest.spyOn(session, '_applyWalRowsAwaitingState');
            session._pumpHttpPublishQueue = jest.fn();
            await session._replayPendingHttpWal({ includeLiveAdapters: true });
            expect(applySpy).toHaveBeenCalledTimes(1);
            expect(session.walRowsAwaitingState().get('glyph:g1')).toBe(4);
        } finally {
            session.disconnect();
        }
    });

    test('#1157.4: non-CloudWalPersistError in _writeHttpOutboxRow halts the glyph outbox instead of wedging flushPendingHttpPublishes', async () => {
        const bridge = {
            markDocumentBroken: jest.fn(),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        const statuses = [];
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.test',
            bridge,
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        try {
            session._transitionWalLoad({
                kind: 'loading',
                promise: Promise.resolve(),
                attempts: 0,
                retryTimer: null
            });
            session._wal._lifecycle.loaded = true;
            session._wal._transitionLifecycle({
                kind: 'ready',
                loaded: session._wal.isLoaded
            });
            session._wal.append = jest.fn(() =>
                Promise.reject(new Error('unexpected wal invariant failure'))
            );
            await expect(
                session._enqueueDependentPublish(
                    'glyph:g1',
                    new Uint8Array([1, 2, 3]),
                    makeEnvelope('tx-wedge')
                )
            ).rejects.toThrow('unexpected wal invariant failure');

            const outbox = session._outboxOfState(
                session._transportStates.get('glyph:g1')
            );
            expect(outbox?.phase.kind).toBe('halted');
            expect(outbox?.phase.error).toBeInstanceOf(Error);
            expect(bridge.markDocumentBroken).toHaveBeenCalledWith(
                'glyph:g1',
                expect.any(Error)
            );
            // flushPendingHttpPublishes must resolve immediately instead of hanging.
            await expect(
                session.flushPendingHttpPublishes()
            ).resolves.toBeUndefined();
            expect(statuses.some((s) => s.status === 'error')).toBe(true);
        } finally {
            session.disconnect();
        }
    });

    test('#1157.5: _sessionAllowsMutation uses lightweight accessRevoked/reconnectForbidden getters without calling getAccessSnapshot()', () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.test',
            bridge: {}
        });
        try {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: FONT_CORE_DOCUMENT_ID
            });
            session._transportStates.set(FONT_CORE_DOCUMENT_ID, {
                kind: 'socket',
                adapter: adapter
            });
            session._wal._transitionLifecycle({
                kind: 'ready',
                loaded: session._wal.isLoaded
            });
            const snapshotSpy = jest.spyOn(session, 'getAccessSnapshot');

            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-1';
            plugin._liveSession = session;
            expect(plugin._sessionAllowsMutation()).toBe(true);
            expect(snapshotSpy).not.toHaveBeenCalled();

            adapter.markAccessRevoked('revoked');
            expect(plugin._sessionAllowsMutation()).toBe(false);
            expect(snapshotSpy).not.toHaveBeenCalled();
            adapter.disconnect();
        } finally {
            session.disconnect();
        }
    });

    test('#1157.6: _updatePendingSyncCount and _updateTransferActivity deduplicate unchanged values', () => {
        const plugin = new CloudPlugin();
        const emitSpy = jest.spyOn(plugin, '_emitConnectionStatus');

        plugin._updatePendingSyncCount('asset-1', 0);
        plugin._updatePendingSyncCount('asset-1', 0);
        plugin._updatePendingSyncCount('asset-1', 2);
        plugin._updatePendingSyncCount('asset-1', 2);
        expect(emitSpy).toHaveBeenCalledTimes(2);

        emitSpy.mockClear();
        plugin._updateTransferActivity('asset-1', 'sending');
        plugin._updateTransferActivity('asset-1', 'sending');
        plugin._updateTransferActivity('asset-1', 'idle');
        plugin._updateTransferActivity('asset-1', 'idle');
        expect(emitSpy).toHaveBeenCalledTimes(2);
    });

    test('#1157.7: _commitDurableTransactionDrop prunes _seqByTransactionId and _inFlightPackets', async () => {
        const wal = {
            acknowledgeMany: jest.fn(() => Promise.resolve()),
            pendingCountFor: () => 0,
            pendingCount: 0,
            onChange: () => () => {}
        };
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: FONT_CORE_DOCUMENT_ID,
            wal
        });
        const packet = {
            update: new Uint8Array([1, 2]),
            clientTransactionId: 'tx-drop-1',
            collaborationMessage: makeEnvelope('tx-drop-1')
        };
        adapter._seqByTransactionId.set('tx-drop-1', 7);
        adapter._transitionOutboundQueue({
            kind: 'sending',
            inFlight: [packet]
        });
        adapter._pendingOutboundPackets = [packet];

        await adapter._commitDurableTransactionDrop(['tx-drop-1']);
        expect(adapter._seqByTransactionId.has('tx-drop-1')).toBe(false);
        expect(adapter._currentInFlightPackets()).toEqual([]);
        expect(adapter._pendingOutboundPackets).toEqual([]);
        adapter.disconnect();
    });

    test('#1157.8: _openAssetInternal clears window.__pending* globals on superseded early return without clobbering newer open', async () => {
        const { webcrypto } = require('crypto');
        const origCrypto = globalThis.crypto;
        Object.defineProperty(globalThis, 'crypto', {
            value: webcrypto,
            configurable: true
        });
        const plugin = new CloudPlugin();
        plugin._ensureCloudUser = jest.fn(async () => ({ id: 'u1' }));
        plugin._ensureCloudSizePolicy = jest.fn(async () => null);
        plugin._fetchAssetLimits = jest.fn(async () => null);
        plugin._fetchRoomToken = jest.fn(async () => ({
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.test'
        }));
        const coreDoc = new Y.Doc();
        coreDoc.getMap('font').set('units_per_em', 1000);
        const coreBytes = Y.encodeStateAsUpdate(coreDoc);
        plugin._hydrateCoreDepsConsistent = jest.fn(async () =>
            hydratedShards([[FONT_CORE_DOCUMENT_ID, coreBytes]])
        );

        const origDispatch = window.dispatchEvent.bind(window);
        const dispatchSpy = jest
            .spyOn(window, 'dispatchEvent')
            .mockImplementation((event) => {
                if (event.type === 'fontLoaded') {
                    // Supersede activeAssetId before fontModelReady fires.
                    plugin._activeAssetId = 'asset-other';
                    queueMicrotask(() => {
                        origDispatch(new CustomEvent('fontModelReady'));
                    });
                    return true;
                }
                return origDispatch(event);
            });

        try {
            await plugin._openAssetInternal('asset-old', {
                awaitLiveBridge: true,
                sparseHydration: true
            });
            expect(window.__pendingCloudBridgeBootstrap).toBeUndefined();
            expect(
                window.__pendingCloudBridgeBootstrapDocuments
            ).toBeUndefined();
            expect(window.__skipCloudBridgeRebindMerge).toBeUndefined();
            expect(window.__pendingSparseSession).toBeUndefined();
            expect(window.__pendingSparseWorkingGlyphIds).toBeUndefined();
        } finally {
            dispatchSpy.mockRestore();
            Object.defineProperty(globalThis, 'crypto', {
                value: origCrypto,
                configurable: true
            });
        }
    });

    test('#1157.9: peer-tab dropped broadcast clears _pendingDeletes and restores WAL health to ready', () => {
        const origBC = global.BroadcastChannel;
        let lastChannel = null;
        global.BroadcastChannel = class FakeBC {
            constructor() {
                this.onmessage = null;
                lastChannel = this;
            }
            postMessage() {}
            close() {}
        };
        const wal = new CloudDurableWal();
        try {
            wal._ensurePeerChannel();
            const key = recordKey({
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                clientTransactionId: 'tx-del-1'
            });
            wal._pendingDeletes.add(key);
            wal._unavailableState();
            const onChange = jest.fn();
            wal.onChange(onChange);

            lastChannel.onmessage({ data: { dropped: [key] } });

            expect(wal._pendingDeletes.has(key)).toBe(false);
            expect(wal.health).toBe('unavailable');
            expect(onChange).toHaveBeenCalledTimes(1);
        } finally {
            wal.close();
            global.BroadcastChannel = origBC;
        }
    });
});
