/**
 * Regression tests for CloudPlugin._attachLiveSession reconciling Room Layout 2
 * rooms that arrived in font-core during initial sync or sparse hydration,
 * before onRoomLayoutChange is subscribed.
 */

jest.mock('../js/cloud-website-api', () => ({
    isCloudSessionSignedOutError: () => false,
    fetchCloudJson: jest.fn(),
    fetchCloudAccount: jest.fn(),
    fetchCloudAssets: jest.fn(),
    fetchCloudRoomToken: jest.fn(),
    reportCloudAssetLayoutRooms: jest.fn()
}));

const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { CloudLiveSession } = require('../js/cloud-live-session');

function createMockBridge(overrides = {}) {
    return {
        onLocalUpdate: jest.fn(),
        offLocalUpdate: jest.fn(),
        setReadOnly: jest.fn(),
        onCommittedChange: jest.fn(),
        offCommittedChange: jest.fn(),
        onCoreHydrated: jest.fn(),
        offCoreHydrated: jest.fn(),
        onGlyphRevisionFeed: jest.fn(() => () => {}),
        onRoomLayoutChange: jest.fn(() => () => {}),
        getEstimatedLiveEncodedBytes: () => 0,
        listLiveCatalogGlyphIds: () => [],
        hasResidentGlyphDocument: () => true,
        layoutDocumentIds: jest.fn(() => []),
        retiredLayoutDocumentIds: jest.fn(() => []),
        forwardRetiredLayoutEdits: jest.fn(),
        dropRetiredLayoutDocs: jest.fn(),
        ...overrides
    };
}

async function flushMicrotasks(count = 6) {
    for (let i = 0; i < count; i += 1) {
        await Promise.resolve();
    }
}

describe('CloudPlugin._attachLiveSession layout room reconciliation', () => {
    let prevRole;
    let prevSync;

    beforeEach(() => {
        prevRole = window.windowRole;
        prevSync = window.windowSync;
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        window.windowSync = {
            broadcastCloudConnectionStatus: jest.fn(),
            notifyCloudBootstrapPending: jest.fn(),
            notifyCloudBootstrapReady: jest.fn()
        };
    });

    afterEach(() => {
        jest.restoreAllMocks();
        window.windowRole = prevRole;
        window.windowSync = prevSync;
    });

    test('immediately joins active layout rooms missing from session when subscribing onRoomLayoutChange', async () => {
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-layout';
        plugin._cacheAssetRole('asset-layout', 'editor');

        const activeLayoutIds = [
            'font-features',
            'font-catalog:0',
            'font-kerning:0'
        ];
        const liveDocs = new Set(['font-core', 'font-deps']);
        let subscribed = false;
        let syncCallsBeforeSubscribe = 0;

        const syncSpy = jest
            .spyOn(CloudLiveSession.prototype, 'syncLiveDocumentIds')
            .mockImplementation(async () => {
                if (subscribed) {
                    for (const id of activeLayoutIds) {
                        liveDocs.add(id);
                    }
                }
            });
        const bridge = createMockBridge({
            layoutDocumentIds: jest.fn(() => activeLayoutIds),
            onRoomLayoutChange: jest.fn(() => {
                subscribed = true;
                syncCallsBeforeSubscribe = syncSpy.mock.calls.length;
                return () => {};
            })
        });
        const hasLiveSpy = jest
            .spyOn(CloudLiveSession.prototype, 'hasLiveDocument')
            .mockImplementation((docId) => liveDocs.has(docId));
        const waitSyncedSpy = jest
            .spyOn(CloudLiveSession.prototype, 'waitForLiveRoomsSynced')
            .mockResolvedValue(undefined);

        await plugin._attachLiveSession({
            assetId: 'asset-layout',
            token: 'tok',
            roomUrl: 'wss://rooms.example/room/asset-layout',
            bridge
        });
        await flushMicrotasks();

        expect(bridge.onRoomLayoutChange).toHaveBeenCalledTimes(1);
        expect(syncSpy.mock.calls.length).toBe(syncCallsBeforeSubscribe + 1);
        expect(waitSyncedSpy).toHaveBeenCalledWith(60_000);
        for (const id of activeLayoutIds) {
            expect(liveDocs.has(id)).toBe(true);
        }

        plugin._disconnectCurrent();
        expect(hasLiveSpy).toHaveBeenCalled();
    });

    test('immediately reconciles and forwards when retired layout rooms are missing from session', async () => {
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-rebase';
        plugin._cacheAssetRole('asset-rebase', 'viewer');

        const activeLayoutIds = ['font-features', 'font-catalog:1'];
        const retiredLayoutIds = ['font-catalog:0'];
        const liveDocs = new Set([
            'font-core',
            'font-deps',
            ...activeLayoutIds
        ]);
        let syncCallsBeforeSubscribe = 0;

        const syncSpy = jest
            .spyOn(CloudLiveSession.prototype, 'syncLiveDocumentIds')
            .mockResolvedValue(undefined);
        const bridge = createMockBridge({
            layoutDocumentIds: jest.fn(() => activeLayoutIds),
            retiredLayoutDocumentIds: jest.fn(() => retiredLayoutIds),
            onRoomLayoutChange: jest.fn(() => {
                syncCallsBeforeSubscribe = syncSpy.mock.calls.length;
                return () => {};
            })
        });
        jest.spyOn(
            CloudLiveSession.prototype,
            'hasLiveDocument'
        ).mockImplementation((docId) => liveDocs.has(docId));
        const waitSyncedSpy = jest
            .spyOn(CloudLiveSession.prototype, 'waitForLiveRoomsSynced')
            .mockResolvedValue(undefined);
        const catchUpRetiredSpy = jest
            .spyOn(CloudLiveSession.prototype, 'catchUpRetiredLayoutRooms')
            .mockResolvedValue(undefined);

        await plugin._attachLiveSession({
            assetId: 'asset-rebase',
            token: 'tok',
            roomUrl: 'wss://rooms.example/room/asset-rebase',
            bridge
        });
        await flushMicrotasks();

        expect(syncSpy.mock.calls.length).toBe(syncCallsBeforeSubscribe + 1);
        expect(waitSyncedSpy).toHaveBeenCalledWith(60_000);
        expect(catchUpRetiredSpy).toHaveBeenCalledTimes(1);
        expect(bridge.forwardRetiredLayoutEdits).toHaveBeenCalledTimes(1);

        plugin._disconnectCurrent();
    });

    test('does not trigger redundant reconciliation when all layout rooms are already live', async () => {
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-synced';
        plugin._cacheAssetRole('asset-synced', 'editor');

        const activeLayoutIds = ['font-features', 'font-catalog:0'];
        const liveDocs = new Set([
            'font-core',
            'font-deps',
            ...activeLayoutIds
        ]);
        let syncCallsBeforeSubscribe = 0;

        const syncSpy = jest
            .spyOn(CloudLiveSession.prototype, 'syncLiveDocumentIds')
            .mockResolvedValue(undefined);
        const bridge = createMockBridge({
            layoutDocumentIds: jest.fn(() => activeLayoutIds),
            retiredLayoutDocumentIds: jest.fn(() => []),
            onRoomLayoutChange: jest.fn(() => {
                syncCallsBeforeSubscribe = syncSpy.mock.calls.length;
                return () => {};
            })
        });
        jest.spyOn(
            CloudLiveSession.prototype,
            'hasLiveDocument'
        ).mockImplementation((docId) => liveDocs.has(docId));
        const waitSyncedSpy = jest
            .spyOn(CloudLiveSession.prototype, 'waitForLiveRoomsSynced')
            .mockResolvedValue(undefined);

        await plugin._attachLiveSession({
            assetId: 'asset-synced',
            token: 'tok',
            roomUrl: 'wss://rooms.example/room/asset-synced',
            bridge
        });
        await flushMicrotasks();

        expect(bridge.onRoomLayoutChange).toHaveBeenCalledTimes(1);
        expect(syncSpy.mock.calls.length).toBe(syncCallsBeforeSubscribe);
        expect(waitSyncedSpy).not.toHaveBeenCalled();

        plugin._disconnectCurrent();
    });
});
