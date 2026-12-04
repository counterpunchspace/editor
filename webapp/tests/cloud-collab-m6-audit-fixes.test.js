const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { CloudReadOnlyError } = require('../js/cloud-adapter-outbox');
const { WindowSync } = require('../js/window-sync');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');
const {
    captureCloudSaveSeedState
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');

function makeViewerToken() {
    const payload = Buffer.from(
        JSON.stringify({ role: 'viewer', exp: Date.now() + 60_000 })
    ).toString('base64url');
    return `hdr.${payload}.sig`;
}

describe('Mega-Round 6 cloud collab audit fixes', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        delete window.patchSyncEngine;
        delete window.windowSync;
        delete window.windowRole;
        delete window.fontCompilation;
        delete window.fontManager;
    });

    test('Item 1: CloudDurableWal._markPersisted preserves recovery timer while _pendingDeletes is non-empty', () => {
        jest.useFakeTimers();
        const wal = new CloudDurableWal();
        wal._unavailableState();
        wal._pendingDeletes.add('asset-1:font-core:tx-old');
        const recoverySpy = jest.fn();
        wal._unavailableState().recoveryTimer = setTimeout(recoverySpy, 1000);
        wal._unavailableState().recoveryAttempts = 2;

        wal._markPersisted(['asset-1:font-core:tx-new']);

        expect(
            wal.lifecycleState.kind === 'unavailable'
                ? wal.lifecycleState.recoveryTimer
                : null
        ).not.toBeNull();
        expect(
            wal.lifecycleState.kind === 'unavailable'
                ? wal.lifecycleState.recoveryAttempts
                : 0
        ).toBe(2);
        expect(wal.health).toBe('unavailable');

        wal._pendingDeletes.clear();
        wal._markPersisted();
        expect(
            wal.lifecycleState.kind === 'unavailable'
                ? wal.lifecycleState.recoveryTimer
                : null
        ).toBeNull();
        expect(
            wal.lifecycleState.kind === 'unavailable'
                ? wal.lifecycleState.recoveryAttempts
                : 0
        ).toBe(0);
        expect(wal.health).toBe('ready');
        wal.close();
    });

    test('Item 2: CloudDurableWal._resetDb closes open IDB handle and _probe rejects on tx.onabort', async () => {
        const wal = new CloudDurableWal();
        const close = jest.fn();
        wal._dbState = {
            kind: 'open',
            generation: wal._dbState.generation,
            db: { close }
        };

        wal._resetDb();
        expect(close).toHaveBeenCalledTimes(1);
        expect(wal.dbState.kind === 'open' ? wal.dbState.db : null).toBeNull();
        expect(
            wal.dbState.kind === 'opening' ? wal.dbState.promise : null
        ).toBeNull();

        wal._putRowsWithRetry = jest.fn().mockResolvedValue(undefined);
        const abortError = new Error('tx aborted');
        wal._ensureDb = jest.fn().mockResolvedValue({
            transaction: () => {
                const tx = {
                    error: abortError,
                    objectStore: () => ({ delete: jest.fn() }),
                    oncomplete: null,
                    onerror: null,
                    onabort: null
                };
                queueMicrotask(() => tx.onabort?.());
                return tx;
            }
        });

        await expect(wal._probe()).rejects.toThrow('tx aborted');
        wal.close();
    });

    test('Item 3: CloudAdapter._handleBrowserOnline clears liveness, auth, and initial-sync timers', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        adapter._bridge = { windowId: 'w1' };
        adapter._directConnection = {
            token: 'tok',
            roomUrl: 'wss://rooms.example.test'
        };
        adapter._reconnectDirectConnection = jest
            .fn()
            .mockResolvedValue(undefined);
        const ws = { readyState: 1, close: jest.fn() };
        adapter._ws = ws;

        const stopLiveness = jest.spyOn(adapter, '_stopLiveness');
        const clearAuth = jest.spyOn(adapter, '_clearAuthenticationTimeout');
        const clearInitial = jest.spyOn(adapter, '_clearInitialSyncTimeout');

        adapter._handleBrowserOnline();

        expect(stopLiveness).toHaveBeenCalledTimes(1);
        expect(clearAuth).toHaveBeenCalledTimes(1);
        expect(clearInitial).toHaveBeenCalledTimes(1);
        expect(ws.close).toHaveBeenCalledTimes(1);
        adapter.disconnect();
    });

    test('Item 4: CloudAdapter._scheduleReconnect clears _reconnectTimer on callback entry', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        adapter._directConnection = {
            token: 'tok',
            roomUrl: 'wss://rooms.example.test'
        };
        let timerInsideReconnect = 'unset';
        adapter._reconnectDirectConnection = jest.fn(() => {
            timerInsideReconnect =
                adapter.connectionLifecycleState.kind === 'reconnecting'
                    ? adapter.connectionLifecycleState.timer
                    : null;
            return Promise.resolve();
        });

        adapter._scheduleReconnect();
        expect(
            adapter.connectionLifecycleState.kind === 'reconnecting'
                ? adapter.connectionLifecycleState.timer
                : null
        ).not.toBeNull();
        jest.runOnlyPendingTimers();

        expect(adapter._reconnectDirectConnection).toHaveBeenCalledTimes(1);
        expect(timerInsideReconnect).toBeNull();
        expect(
            adapter.connectionLifecycleState.kind === 'reconnecting'
                ? adapter.connectionLifecycleState.timer
                : null
        ).toBeNull();
        adapter.disconnect();
    });

    test('Item 5: CloudPlugin._attachLiveSession aborts if disconnected during post-attach awaits', async () => {
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://example.test'
        });
        const onRoomLayoutChange = jest.fn(() => jest.fn());
        const bridge = {
            hasSparseWorkingSet: () => false,
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            onCommittedChange: jest.fn(),
            offCommittedChange: jest.fn(),
            onRoomLayoutChange
        };
        jest.spyOn(
            CloudLiveSession.prototype,
            'syncLiveDocumentIds'
        ).mockResolvedValue(undefined);
        jest.spyOn(plugin, '_upgradeRoomLayoutOnOpen').mockImplementation(
            async () => {
                plugin._disconnectCurrent();
            }
        );

        await plugin._attachLiveSession({
            assetId: 'asset-1',
            token: 'tok',
            roomUrl: 'wss://rooms.example.test',
            bridge
        });

        expect(onRoomLayoutChange).not.toHaveBeenCalled();
        expect(plugin._roomLayoutUnsubscribe).toBeNull();
    });

    test('Item 6: WindowSync fails full-state transfer immediately if _applySnapshotDocuments throws', async () => {
        const bridge = {
            windowId: 'linked-1',
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            importChangeLog: jest.fn(),
            importCollaborationMessages: jest.fn(),
            applySnapshotBytes: jest.fn(() => {
                throw new Error('ClockGapError: missing update');
            })
        };
        let trackedPromise = null;
        window.fontCompilation = {
            setWorkerCacheDocumentReady: jest.fn(),
            trackWorkerDocumentSync: jest.fn((p) => {
                trackedPromise = p;
            })
        };
        const sync = new WindowSync(bridge, 'test-channel-m6');
        sync.requestFullState();

        sync._handleMessage({
            type: 'full-state-begin',
            transferId: 't-1',
            documents: [
                { documentId: 'font-core', state: new Uint8Array([1]) }
            ],
            changeLog: [],
            collaborationLog: [],
            residency: {
                sparse: false,
                workingGlyphIds: [],
                residentGlyphIds: [],
                previewOnly: false
            },
            windowId: 'main-1',
            sessionId: 'main'
        });

        await expect(trackedPromise).rejects.toThrow(
            'ClockGapError: missing update'
        );
        expect(sync.fullStateBootstrapState.kind).toBe('failed');
        sync.destroy();
    });

    test('Item 7: catch-up and _stopTrackingActiveAssetSize mutate bound bridge instead of window.patchSyncEngine', () => {
        const globalEngine = {
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn(),
            clearGlyphCatchUps: jest.fn()
        };
        window.patchSyncEngine = globalEngine;

        const boundBridge = {
            listGlyphRevisionTokens: () => [{ glyphId: 'g1', revision: 'r1' }],
            hasResidentGlyphDocument: () => true,
            glyphHasCatchUpRevision: () => false,
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn(),
            clearGlyphCatchUps: jest.fn(),
            offCommittedChange: jest.fn()
        };

        const host = {
            _activeAssetId: 'asset-1',
            _activeAssetSizeBridge: boundBridge,
            _liveSession: {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments: jest.fn(() => new Promise(() => {}))
            },
            _glyphCatchUpForceBody: new Set(),
            _glyphCatchUpStates: new Map(),
            _glyphCatchUpInFlight: new Set(),
            _glyphCatchUpAgain: new Set(),
            _editingSubsetGlyphIdsForCatchUp: () => ['g1'],
            _glyphIdEligibleForCatchUp: () => true
        };

        cloudPluginCatchUpMethods._enqueueGlyphCatchUp.call(host, ['g1']);
        expect(boundBridge.noteGlyphCatchUpInFlight).toHaveBeenCalledWith(
            'glyph:g1',
            true
        );
        expect(globalEngine.noteGlyphCatchUpInFlight).not.toHaveBeenCalled();

        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://example.test'
        });
        plugin._activeAssetSizeBridge = boundBridge;
        plugin._activeAssetSizeListener = jest.fn();
        plugin._stopTrackingActiveAssetSize();

        expect(boundBridge.clearGlyphCatchUps).toHaveBeenCalledTimes(1);
        expect(globalEngine.clearGlyphCatchUps).not.toHaveBeenCalled();
    });

    test('Item 8: CloudLiveSession blocks HTTP outbox queueing for viewer-role tokens', () => {
        const bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeViewerToken(),
            roomUrl: 'wss://rooms.example.test',
            bridge
        });

        expect(session.readOnly).toBe(true);
        expect(() =>
            session._queueHttpPacket(
                'glyph:g1',
                new Uint8Array([1, 2]),
                {
                    id: 'tx-1',
                    source: 'test',
                    changes: []
                },
                null
            )
        ).toThrow(CloudReadOnlyError);
        session.disconnect();
    });

    test('Item 9: CloudAdapter._reseedEditingWorkerFromBridgeAfterCheckpoint delegates to shared helpers', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        adapter._bridge = {};
        window.fontCompilation = {
            isInitialized: true,
            setWorkerCacheDocumentReady: jest.fn()
        };
        const seed = {
            documentSet: [
                { documentId: 'font-core', bytes: new Uint8Array([1, 2]) }
            ],
            seedState: null
        };
        const encodeSpy = jest
            .spyOn(adapter, '_encodeWorkerBridgeSeed')
            .mockReturnValue(seed);
        const sendSpy = jest
            .spyOn(adapter, '_sendWorkerBridgeSeed')
            .mockResolvedValue(undefined);

        await adapter._reseedEditingWorkerFromBridgeAfterCheckpoint('test');

        expect(encodeSpy).toHaveBeenCalledTimes(1);
        expect(sendSpy).toHaveBeenCalledWith(seed);
        adapter.disconnect();
    });

    test('Item 10: CloudDurableWal.acknowledge delegates to acknowledgeMany and preserves CT-03 semantics', async () => {
        const wal = new CloudDurableWal();
        const record = {
            assetId: 'asset-1',
            documentId: 'font-core',
            clientTransactionId: 'tx-1',
            updateBytes: new Uint8Array([1]),
            createdAt: Date.now(),
            attempts: 0
        };
        const key = 'asset-1:font-core:tx-1';
        wal._records.set(key, record);
        wal._deleteKeysWithRetry = jest
            .fn()
            .mockRejectedValue(new Error('idb fail'));

        await expect(wal.acknowledge(record)).rejects.toThrow('idb fail');

        expect(wal.isAcknowledged(record)).toBe(true);
        expect(wal._pendingDeletes.has(key)).toBe(true);
        expect(wal._records.has(key)).toBe(false);
        wal.close();
    });

    test('Item 11: CloudPlugin._emitConnectionStatus and getRelayConnectionState share payload including offlineLevel', () => {
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://example.test'
        });
        const broadcastCloudConnectionStatus = jest.fn();
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        window.windowSync = { broadcastCloudConnectionStatus };
        plugin._activeAssetId = 'asset-1';
        plugin._getOrCreateAssetConnectionRecord('asset-1').status =
            'connected';
        plugin._offlineEditLimit._level = 'offline';

        plugin._emitConnectionStatus('asset-1');

        const emitted = broadcastCloudConnectionStatus.mock.calls[0][0];
        const direct = plugin.getRelayConnectionState();
        expect(emitted).toEqual(direct);
        expect(emitted.offlineLevel).toBe('offline');
    });

    test('Item 14: captureCloudSaveSeedState snapshots once and still rejects uncanonicalized transforms', async () => {
        const badFontJson = {
            glyphs: [
                {
                    id: 'g1',
                    name: 'A',
                    layers: [
                        {
                            shapes: [
                                {
                                    reference: 'B',
                                    transform: { translation: [10, 0] }
                                }
                            ]
                        }
                    ]
                }
            ]
        };
        const getFontJsonSnapshot = jest.fn(() => badFontJson);
        const bridge = {
            getFontJsonSnapshot,
            encodeDocumentSetForSeed: jest.fn(() => [
                { documentId: 'font-core', bytes: new Uint8Array([1]) }
            ])
        };
        window.patchSyncEngine = bridge;

        await expect(captureCloudSaveSeedState(bridge)).rejects.toThrow(
            'Cloud-exported component shapes must carry canonical transform objects.'
        );
        expect(getFontJsonSnapshot).toHaveBeenCalledTimes(1);
    });
});
