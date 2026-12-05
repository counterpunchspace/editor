/**
 * Cycle 53 cloud/collab audit regression tests (CO-1..CO-5).
 */
const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { OFFLINE_LEVEL_EVENT } = require('../js/offline-strip');
const { WindowSync } = require('../js/window-sync');

function makeEnvelope(transactionId) {
    return {
        transactionId,
        clientId: 'client-1',
        windowId: 'win-1',
        timestamp: Date.now(),
        source: 'test',
        metadata: { kind: 'edit' }
    };
}

describe('Cycle 53 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowRole;
    });

    test('CO-1: _connectDocument disconnects superseded CloudAdapter after connectWithCredentials resolves', async () => {
        const bridge = {
            onLocalUpdate: jest.fn(() => () => {}),
            onDocumentLoaded: jest.fn(() => () => {}),
            getDocumentInstance: jest.fn(() => null)
        };
        const session = new CloudLiveSession({
            assetId: 'asset-c53',
            websiteBaseUrl: 'https://site.example.test',
            token: 'tok-1',
            roomUrl: 'wss://rooms.example.test/r/asset-c53',
            bridge
        });

        let resolveConnect;
        const connectSpy = jest
            .spyOn(CloudAdapter.prototype, 'connectWithCredentials')
            .mockImplementation(
                () =>
                    new Promise((resolve) => {
                        resolveConnect = resolve;
                    })
            );
        const disconnectSpy = jest
            .spyOn(CloudAdapter.prototype, 'disconnect')
            .mockImplementation(() => {});

        const promise = session._connectDocument('glyph:g1');
        // Supersede the connecting state in _transportStates without disconnecting the adapter
        session._transportStates.set('glyph:g1', {
            kind: 'errored',
            detail: 'superseded'
        });

        resolveConnect();
        await promise;

        expect(connectSpy).toHaveBeenCalledTimes(1);
        expect(disconnectSpy).toHaveBeenCalledTimes(1);
        session.disconnect();
    });

    test('CO-1 & CO-2: CloudPlugin.applyRelayedConnectionState resets stale walHealth/offlineLevel on disconnect and asset switch via RelayedCloudState', () => {
        window.windowRole = {
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const plugin = new CloudPlugin();
        const offlineEvents = [];
        const onOffline = (event) => offlineEvents.push(event.detail);
        window.addEventListener(OFFLINE_LEVEL_EVENT, onOffline);

        try {
            expect(plugin.relayedCloudState).toEqual({ kind: 'none' });

            plugin.applyRelayedConnectionState({
                assetId: 'asset-A',
                status: 'disconnected',
                walHealth: 'unavailable',
                offlineLevel: 'paused',
                canMutate: false,
                pendingSyncCount: 3,
                transferActivity: 'sending'
            });
            expect(plugin.relayedCloudState).toEqual({
                kind: 'active',
                assetId: 'asset-A',
                status: 'disconnected',
                pendingSyncCount: 3,
                transferActivity: 'sending',
                walHealth: 'unavailable',
                canMutate: false,
                offlineLevel: 'paused'
            });
            expect(plugin.getAssetWalHealth('asset-A')).toBe('unavailable');
            expect(plugin.getOfflineLevel()).toBe('paused');
            expect(offlineEvents).toEqual([
                { assetId: 'asset-A', level: 'paused' }
            ]);

            // Disconnect (assetId: null) omits walHealth/offlineLevel: must clear both and emit offline level 'none'.
            plugin.applyRelayedConnectionState({
                assetId: null,
                status: 'disconnected'
            });
            expect(plugin.relayedCloudState).toEqual({ kind: 'none' });
            expect(plugin.activeAssetId).toBeNull();
            expect(plugin.connectionStatus).toBe('disconnected');
            expect(plugin.getOfflineLevel()).toBe('none');
            expect(offlineEvents).toEqual([
                { assetId: 'asset-A', level: 'paused' },
                { assetId: null, level: 'none' }
            ]);

            // Switch from asset-A (unavailable WAL) to asset-B without walHealth: must not leak asset-A walHealth.
            plugin.applyRelayedConnectionState({
                assetId: 'asset-A',
                status: 'disconnected',
                walHealth: 'unavailable',
                offlineLevel: 'offline'
            });
            plugin.applyRelayedConnectionState({
                assetId: 'asset-B',
                status: 'connected'
            });
            expect(plugin.relayedCloudState).toEqual({
                kind: 'active',
                assetId: 'asset-B',
                status: 'connected',
                pendingSyncCount: 0,
                transferActivity: 'idle',
                walHealth: null,
                canMutate: null,
                offlineLevel: 'offline'
            });
            expect(plugin.getAssetWalHealth('asset-B')).toBeNull();
            expect(plugin.getOfflineLevel()).toBe('offline');
        } finally {
            window.removeEventListener(OFFLINE_LEVEL_EVENT, onOffline);
        }
    });

    test('CO-2: CloudAdapter exposes heldUntilLoadedState and outboundInFlightAckCount cleanly across transitions', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-c53',
            documentId: 'glyph:g1'
        });
        expect(adapter.heldUntilLoadedState).toEqual({ kind: 'idle' });
        expect(adapter.outboundInFlightAckCount).toBe(0);

        adapter._outboundInFlightAcks.set(4, {
            transactionIds: ['tx-4'],
            sentAt: Date.now()
        });
        expect(adapter.outboundInFlightAckCount).toBe(1);

        adapter._holdUntilLoaded([
            {
                update: new Uint8Array([1, 2, 3]),
                logId: 9
            }
        ]);
        expect(adapter.heldUntilLoadedState).toEqual(
            expect.objectContaining({
                kind: 'holding',
                fullLoadRequested: true
            })
        );
        expect(adapter.heldUntilLoadedCount).toBe(1);

        adapter._abandonSocketState();
        expect(adapter.heldUntilLoadedState).toEqual(
            expect.objectContaining({
                kind: 'holding',
                fullLoadRequested: false
            })
        );

        adapter.disconnect();
        expect(adapter.heldUntilLoadedState).toEqual({ kind: 'idle' });
        expect(adapter.outboundInFlightAckCount).toBe(0);
    });

    test('CO-3 & CO-5: CloudDurableWal unified write runner & O(1) pendingDocumentIds/unacknowledgedCount without recordsFor/replayableRecords', async () => {
        const wal = new CloudDurableWal();
        const putSpy = jest.spyOn(wal, '_putRows').mockResolvedValue(undefined);
        const delSpy = jest
            .spyOn(wal, '_deleteKeys')
            .mockResolvedValue(undefined);

        await wal.append({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-1',
            updateBytes: new Uint8Array([1, 2]),
            collaborationMessage: makeEnvelope('tx-1'),
            state: 'applied',
            createdAt: 100,
            attempts: 0
        });
        await wal.append({
            assetId: 'asset-1',
            documentId: 'glyph:g2',
            clientTransactionId: 'tx-2',
            updateBytes: new Uint8Array([3, 4]),
            collaborationMessage: makeEnvelope('tx-2'),
            state: 'applied',
            createdAt: 200,
            attempts: 0
        });
        expect(putSpy).toHaveBeenCalledTimes(2);
        expect([...wal.pendingDocumentIds()]).toEqual(['glyph:g1', 'glyph:g2']);
        expect(wal.unacknowledgedCount).toBe(2);

        const bridge = {
            onLocalUpdate: jest.fn(() => () => {}),
            onDocumentLoaded: jest.fn(() => () => {})
        };
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://site.example.test',
            token: 'tok-1',
            roomUrl: 'wss://rooms.example.test/r/asset-1',
            bridge
        });
        session._wal = wal;
        const recordsForSpy = jest.spyOn(wal, 'recordsFor');
        const replayableSpy = jest.spyOn(wal, 'replayableRecords');

        expect(session.getRetainedGlyphIds().sort()).toEqual(['g1', 'g2']);
        expect(session._keptEditCount()).toBe(2);
        expect(recordsForSpy).not.toHaveBeenCalled();
        expect(replayableSpy).not.toHaveBeenCalled();

        await wal.acknowledgeMany('asset-1', 'glyph:g1', ['tx-1']);
        expect(delSpy).toHaveBeenCalledTimes(1);
        expect([...wal.pendingDocumentIds()]).toEqual(['glyph:g2']);
        expect(wal.unacknowledgedCount).toBe(1);

        session.disconnect();
        wal.close();
    });

    test('CO-4: WindowSync._enterLinkedAlive restores linked-alive from linked-missing and claiming-main', () => {
        window.windowRole = {
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const doc = new Y.Doc();
        const bridge = {
            windowId: 'win-linked',
            doc,
            onLocalUpdate: jest.fn(() => () => {}),
            onGlyphRevisionFeed: jest.fn(() => () => {}),
            onDocumentLoaded: jest.fn(() => () => {}),
            onReadOnlyChanged: jest.fn(() => () => {}),
            getDocumentInstance: jest.fn(() => doc)
        };
        const sync = new WindowSync(bridge, 'test-c53-channel');
        sync._latchMainMissing();
        expect(sync.mainLivenessState.kind).toBe('linked-missing');

        sync._noteMainAlive();
        expect(sync.mainLivenessState.kind).toBe('linked-alive');
        sync.destroy();
    });
});
