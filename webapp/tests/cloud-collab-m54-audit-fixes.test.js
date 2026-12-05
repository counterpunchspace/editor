/**
 * Cycle 54 cloud/collab audit regression tests (CO-1..CO-5, FG-1, FG-2).
 */
const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter');
const { cloudAdapterTimeoutMethods } = require('../js/cloud-adapter-timeouts');
const { applyUnsentRowsWithTrace } = require('../js/cloud-adapter-wal-restore');
const { readRoomErrorBodyWithRaw } = require('../js/cloud-adapter-support');
const { enqueueOutboundPacket } = require('../js/cloud-adapter-outbox');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const {
    CloudPlugin,
    OFFLINE_PAUSED_READ_ONLY_REASON
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');
const { WindowSync } = require('../js/window-sync');

function makeEnvelope(transactionId) {
    return {
        transactionId,
        clientId: 'client-1',
        windowId: 'win-1',
        timestamp: Date.now(),
        source: 'test',
        changes: [],
        metadata: { kind: 'edit' }
    };
}

describe('Cycle 54 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.__collabTrace;
        delete window.windowRole;
        delete window.windowSync;
        delete window.patchSyncEngine;
    });

    test('CO-1: _disconnectCurrent releases bootstrap gate unless preserveOpeningState is true', () => {
        const notifyCloudBootstrapPending = jest.fn();
        const notifyCloudBootstrapReady = jest.fn();
        window.windowSync = {
            notifyCloudBootstrapPending,
            notifyCloudBootstrapReady
        };
        const plugin = new CloudPlugin();

        plugin._disconnectCurrent({ preserveOpeningState: true });
        expect(notifyCloudBootstrapPending).toHaveBeenCalledTimes(1);
        expect(notifyCloudBootstrapReady).not.toHaveBeenCalled();

        notifyCloudBootstrapPending.mockClear();
        plugin._disconnectCurrent();
        expect(notifyCloudBootstrapReady).toHaveBeenCalledTimes(1);
        expect(notifyCloudBootstrapPending).not.toHaveBeenCalled();
    });

    test('CO-1: failed _attachLiveSession releases WindowSync bootstrap gate', async () => {
        const notifyCloudBootstrapPending = jest.fn();
        const notifyCloudBootstrapReady = jest.fn();
        window.windowSync = {
            notifyCloudBootstrapPending,
            notifyCloudBootstrapReady
        };
        jest.spyOn(
            CloudLiveSession.prototype,
            'syncLiveDocumentIds'
        ).mockRejectedValue(new Error('attach failed'));
        jest.spyOn(CloudLiveSession.prototype, 'disconnect').mockImplementation(
            () => {}
        );

        const plugin = new CloudPlugin();
        const bridge = {
            onLocalUpdate: jest.fn(() => () => {}),
            onDocumentLoaded: jest.fn(() => () => {}),
            setReadOnly: jest.fn(),
            getDocumentInstance: jest.fn(() => null)
        };

        await expect(
            plugin._attachLiveSession({
                assetId: 'asset-co1',
                token: 'tok-1',
                roomUrl: 'wss://rooms.example.test/r/asset-co1',
                bridge
            })
        ).rejects.toThrow('attach failed');

        expect(notifyCloudBootstrapPending).toHaveBeenCalledTimes(1);
        expect(notifyCloudBootstrapReady).toHaveBeenCalledTimes(1);
    });

    test('CO-2: CatalogProjectionState blocks re-entrant flushDeferredCatalogProjection while flushing', () => {
        const plugin = new CloudPlugin();
        const syncCloudOwnedProjection = jest.fn();
        window.patchSyncEngine = { syncCloudOwnedProjection };
        plugin._currentFontJson = () => ({ glyphs: [] });
        plugin._catalogProjection = {
            kind: 'flushing',
            pending: {
                catalogDirty: true,
                catalogFullRebuild: false,
                deletedGlyphIds: new Set(),
                catalogGlyphs: new Set(['A']),
                addedGlyphIds: {},
                addedGlyphRecords: {},
                depsGlyphs: new Set()
            }
        };

        plugin.flushDeferredCatalogProjection();
        expect(syncCloudOwnedProjection).not.toHaveBeenCalled();
        expect(plugin.catalogProjectionState.kind).toBe('flushing');
    });

    test('CO-2: CloudAdapter tracks outbound/inbound flush queues with plain fields and resets on disconnect', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-co2',
            websiteBaseUrl: 'https://site.example.test'
        });

        expect(adapter._pendingOutboundPackets).toEqual([]);
        expect(adapter._outboundFlushScheduled).toBe(false);
        expect(adapter._pendingInboundUpdates).toEqual([]);
        expect(adapter._inboundFlushScheduled).toBe(false);

        adapter._outboundFlushScheduled = true;
        adapter._inboundFlushScheduled = true;
        expect(adapter._outboundFlushScheduled).toBe(true);
        expect(adapter._inboundFlushScheduled).toBe(true);

        adapter.disconnect();
        expect(adapter._pendingOutboundPackets).toEqual([]);
        expect(adapter._outboundFlushScheduled).toBe(false);
        expect(adapter._pendingInboundUpdates).toEqual([]);
        expect(adapter._inboundFlushScheduled).toBe(false);
    });

    test('CO-3: liveness methods are folded into cloudAdapterTimeoutMethods', () => {
        expect(typeof cloudAdapterTimeoutMethods._startLiveness).toBe(
            'function'
        );
        expect(typeof cloudAdapterTimeoutMethods._stopLiveness).toBe(
            'function'
        );
        expect(typeof cloudAdapterTimeoutMethods._sendPing).toBe('function');
        expect(typeof cloudAdapterTimeoutMethods._checkLiveness).toBe(
            'function'
        );
    });

    test('CO-3: applyUnsentRowsWithTrace records trace and triggers final-gap refusal', () => {
        window.__collabTrace = { enabled: true, entries: [] };
        const doc = new Y.Doc();
        const other = new Y.Doc();
        other.getMap('m').set('a', 1);
        const firstUpdate = Y.encodeStateAsUpdate(other);
        other.getMap('m').set('b', 2);
        const secondUpdate = Y.encodeStateAsUpdate(
            other,
            Y.encodeStateVectorFromUpdate(firstUpdate)
        );
        const applied = [];
        let waitingRef = [];

        applyUnsentRowsWithTrace([{ update: secondUpdate }], {
            documentId: 'glyph:g1',
            doc: () => doc,
            inspectable: true,
            update: (row) => row.update,
            apply: (row) => applied.push(row),
            stage: 'catch-up',
            final: true,
            traceIf: true,
            onWaiting: (waiting) => {
                waitingRef = waiting;
            }
        });

        expect(waitingRef).toHaveLength(1);
        // Final gap calls `apply(first)` so the engine gate can mark broken/throw.
        expect(applied).toHaveLength(1);
        const traces = window.__collabTrace.entries.filter(
            (e) => e.kind === 'unsent-rows-await-room-state'
        );
        expect(traces).toHaveLength(1);
        expect(traces[0].detail.waiting).toBe(1);
        expect(traces[0].detail.final).toBe(true);
    });

    test('CO-3: readRoomErrorBodyWithRaw handles both text() and json()-only responses', async () => {
        const textResp = {
            text: async () => '  {"code":"tail_full"}  '
        };
        expect(await readRoomErrorBodyWithRaw(textResp)).toEqual({
            body: { code: 'tail_full' },
            rawText: '{"code":"tail_full"}'
        });

        const jsonOnlyResp = {
            json: async () => ({ code: 'spool_busy' })
        };
        expect(await readRoomErrorBodyWithRaw(jsonOnlyResp)).toEqual({
            body: { code: 'spool_busy' },
            rawText: ''
        });
    });

    test('CO-4: _handleCatchUpDocumentError boundedly retries DrawingGeometryIntegrityError', () => {
        const plugin = new CloudPlugin();
        const bridge = {
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn(),
            markDocumentBroken: jest.fn()
        };
        const retryIds = [];
        const err = new Error('incomplete geometry');
        err.name = 'DrawingGeometryIntegrityError';

        cloudPluginCatchUpMethods._handleCatchUpDocumentError.call(
            plugin,
            bridge,
            'glyph:g1',
            err,
            retryIds
        );
        expect(retryIds).toEqual(['g1']);
        expect(plugin.getGlyphCatchUpState('glyph:g1')).toEqual({
            kind: 'pending-retry',
            attempts: 1,
            forceBody: true,
            queuedForRetry: false
        });
        expect(bridge.markDocumentBroken).not.toHaveBeenCalled();
    });

    test('CO-5: CloudDurableWal _recordsByDoc index stays consistent across append and acknowledge', async () => {
        const wal = new CloudDurableWal();
        wal._lifecycle = { kind: 'ready', loaded: true };
        wal._putRowsWithRetry = jest.fn().mockResolvedValue(undefined);
        wal._deleteKeysWithRetry = jest.fn().mockResolvedValue(undefined);

        const recA1 = {
            assetId: 'asset-1',
            documentId: 'glyph:a',
            clientTransactionId: 'tx-a1',
            updateBytes: new Uint8Array([1, 2]),
            createdAt: 10,
            attempts: 0,
            state: 'applied'
        };
        const recB1 = {
            assetId: 'asset-1',
            documentId: 'glyph:b',
            clientTransactionId: 'tx-b1',
            updateBytes: new Uint8Array([3, 4]),
            createdAt: 20,
            attempts: 0,
            state: 'applied'
        };
        await wal.append(recA1);
        await wal.append(recB1);

        expect(
            wal.recordsFor('glyph:a').map((r) => r.clientTransactionId)
        ).toEqual(['tx-a1']);
        expect([...wal.transactionIdsFor('glyph:b')]).toEqual(['tx-b1']);

        await wal.acknowledge(recA1);
        expect(wal.recordsFor('glyph:a')).toEqual([]);
        expect([...wal.transactionIdsFor('glyph:b')]).toEqual(['tx-b1']);
        wal.close();
    });

    test('CO-5: enqueueOutboundPacket uses O(1) isQueued fast path when provided', () => {
        const pending = [];
        const isQueued = jest.fn(() => true);
        const someSpy = jest.spyOn(pending, 'some');
        enqueueOutboundPacket(
            {
                documentId: 'font-core',
                assetId: 'asset-1',
                getPendingPackets: () => pending,
                setPendingPackets: () => {},
                noteTransferActivity: () => {},
                emitPendingSyncCountChange: () => {},
                noteServerError: () => {},
                getCachedAssetRole: () => 'owner',
                accessRevoked: false,
                enqueuePendingDurabilityMessages: () => {},
                isQueued,
                haltOutbound: () => {}
            },
            new Uint8Array([1]),
            makeEnvelope('tx-dup')
        );

        expect(isQueued).toHaveBeenCalledWith(
            expect.stringContaining('tx-dup')
        );
        expect(someSpy).not.toHaveBeenCalled();
        expect(pending).toHaveLength(0);
    });

    test('FG-1: _engineReadOnlyReason and _onOfflineLevelChange lock/unlock engine on offline pause', () => {
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        const broadcastCloudConnectionStatus = jest.fn();
        window.windowSync = { broadcastCloudConnectionStatus };
        const setReadOnly = jest.fn();

        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-fg1';
        plugin._readOnlyEngine = { setReadOnly };

        // Simulate offline pause
        jest.spyOn(plugin._offlineEditLimit, 'paused', 'get').mockReturnValue(
            true
        );
        expect(plugin._engineReadOnlyReason()).toBe(
            OFFLINE_PAUSED_READ_ONLY_REASON
        );
        plugin._onOfflineLevelChange('paused');
        expect(setReadOnly).toHaveBeenCalledWith(
            OFFLINE_PAUSED_READ_ONLY_REASON
        );
        expect(broadcastCloudConnectionStatus).toHaveBeenCalled();
        expect(
            broadcastCloudConnectionStatus.mock.calls[0][0].readOnlyReason
        ).toBe(OFFLINE_PAUSED_READ_ONLY_REASON);

        // Simulate reconnect / unpause
        setReadOnly.mockClear();
        broadcastCloudConnectionStatus.mockClear();
        jest.spyOn(plugin._offlineEditLimit, 'paused', 'get').mockReturnValue(
            false
        );
        plugin._onOfflineLevelChange('none');
        expect(setReadOnly).toHaveBeenCalledWith(null);
        expect(
            broadcastCloudConnectionStatus.mock.calls[0][0].readOnlyReason
        ).toBeNull();
    });

    test('FG-2: keepUnsentEditsAfterWriteAccessLost is idempotent once writeAccess is read-only', async () => {
        const onReadOnly = jest.fn();
        const onWriteAccessLost = jest.fn();
        const bridge = {
            onLocalUpdate: jest.fn(() => () => {}),
            onDocumentLoaded: jest.fn(() => () => {}),
            getDocumentInstance: jest.fn(() => null)
        };
        const session = new CloudLiveSession({
            assetId: 'asset-fg2',
            websiteBaseUrl: 'https://site.example.test',
            token: 'tok-1',
            roomUrl: 'wss://rooms.example.test/r/asset-fg2',
            bridge,
            onReadOnly,
            onWriteAccessLost
        });
        session._ensureWalLoaded = jest.fn().mockResolvedValue(undefined);

        await session.keepUnsentEditsAfterWriteAccessLost();
        expect(onReadOnly).toHaveBeenCalledTimes(1);
        expect(onWriteAccessLost).toHaveBeenCalledTimes(1);
        expect(session.sessionLifecycleState).toEqual({
            kind: 'active',
            writeAccess: 'read-only'
        });

        // Second call after already read-only must be a no-op.
        await session.keepUnsentEditsAfterWriteAccessLost();
        expect(onReadOnly).toHaveBeenCalledTimes(1);
        expect(onWriteAccessLost).toHaveBeenCalledTimes(1);
        session.destroy();
    });
});
