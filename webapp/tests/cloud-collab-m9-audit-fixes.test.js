const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { hydratedShards } = require('./helpers/hydrated-shards');
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    CloudRefusalError,
    catchUpCloudDocument,
    roomTokenExpiresAt
} = require('../js/cloud-adapter-support');
const {
    roomTokenExpiresAt: sessionRoomTokenExpiresAt
} = require('../js/cloud-live-session');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');

function makeToken(payloadObj) {
    const payload = Buffer.from(JSON.stringify(payloadObj)).toString(
        'base64url'
    );
    return `hdr.${payload}.sig`;
}

describe('Mega-Round 9 cloud collab audit fixes', () => {
    const origFetch = global.fetch;

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        global.fetch = origFetch;
        delete window.patchSyncEngine;
        delete window.windowSync;
        delete window.windowRole;
        delete window.fontCompilation;
        delete window.fontManager;
        delete window.__pendingCloudBridgeBootstrapDocuments;
        delete window.__skipCloudBridgeRebindMerge;
        delete window.__pendingSparseSession;
        delete window.__pendingSparseWorkingGlyphIds;
        delete window.__cloudOpenError;
    });

    test('Item 1a: _updateConnectionStatus does not start OfflineEditLimit on non-core errors', () => {
        jest.useFakeTimers();
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-1';
        plugin._liveSession = { pendingSyncCount: 0, transferActivity: 'idle' };
        plugin._offlineEditLimit.noteStatus('connected');

        plugin._updateConnectionStatus(
            'asset-1',
            'error',
            'Glyph catch-up failed'
        );
        jest.advanceTimersByTime(10_000);

        expect(plugin._offlineEditLimit.level).toBe('none');
    });

    test('Item 1b: Save As attach seeds OfflineEditLimit after _startTrackingActiveAssetSize', () => {
        jest.useFakeTimers();
        const plugin = new CloudPlugin();
        // Simulate state after saveAs: _disconnectCurrent reset _activeAssetId and _offlineEditLimit,
        // then _startTrackingActiveAssetSize sets _activeAssetId and resets _offlineEditLimit.
        plugin._disconnectCurrent();
        expect(plugin._activeAssetId).toBeNull();

        const bridge = {
            onCommittedChange: jest.fn(),
            offCommittedChange: jest.fn(),
            onCoreHydrated: jest.fn(),
            offCoreHydrated: jest.fn(),
            onGlyphRevisionFeed: jest.fn(() => () => {}),
            getEstimatedLiveEncodedBytes: () => 0
        };
        plugin._startTrackingActiveAssetSize('asset-saveas', bridge);
        // Simulate what _attachLiveSession now does right after _startTrackingActiveAssetSize
        // when coreAdapter.status === 'connected'.
        plugin._offlineEditLimit.noteStatus('connected');

        // Going offline now must start the offline clock and reach 'offline' after 5s.
        plugin._offlineEditLimit.noteBrowserOffline();
        jest.advanceTimersByTime(5_000);
        expect(plugin._offlineEditLimit.level).toBe('offline');
        plugin._disconnectCurrent();
    });

    test('Item 2: CloudAdapter._restorePersistentOutboxIntoBridge skips held staged burst rows', async () => {
        const wal = new CloudDurableWal();
        wal._transitionLifecycle({ kind: 'ready', loaded: wal.isLoaded });
        wal._lifecycle.loaded = true;
        const envelope = {
            transactionId: 'tx-held-1',
            timestamp: Date.now(),
            windowId: 'win-1',
            source: 'outline',
            label: 'Move',
            summary: 'Move',
            changes: [],
            metadata: {
                historyItemId: 'h-1',
                historyAction: 'edit',
                undoScope: 'glyph',
                changedGlyphNames: ['a'],
                changedLayerIds: [],
                workerReplayTargets: []
            }
        };
        const record = {
            assetId: 'asset-1',
            documentId: 'font-core',
            clientTransactionId: 'tx-held-1',
            updateBytes: new Uint8Array([1, 2, 3]),
            collaborationMessage: envelope,
            state: 'applied',
            attempts: 0,
            createdAt: Date.now()
        };
        wal._records.set('asset-1:font-core:tx-held-1', record);
        wal.holdStaged(record);

        const applyRemoteUpdate = jest.fn();
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core',
            wal
        });
        adapter._bridge = {
            applyRemoteUpdate,
            getCollaborationLog: () => []
        };

        await adapter._restorePersistentOutboxIntoBridge();

        expect(applyRemoteUpdate).not.toHaveBeenCalled();
        expect(adapter._pendingDurabilityMessages).toHaveLength(0);
        wal.close();
    });

    test('Item 3: CloudAdapter._refreshCompactStatus does not flip destroyed or disconnected adapter back to connected', async () => {
        let resolveFetch;
        global.fetch = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        adapter._directConnection = {
            token: 'tok',
            roomUrl: 'wss://rooms.test/room/asset-1'
        };
        adapter._applyStatusToLifecycle('connected');

        const pending = adapter._refreshCompactStatus();
        // Adapter goes offline / disconnects while GET /status is in flight.
        adapter._applyStatusToLifecycle('disconnected');
        adapter._transitionLifecycle({
            kind: 'stopped',
            reason: 'destroyed',
            detail: null
        });

        resolveFetch({
            ok: true,
            json: async () => ({ compactStatus: 'tail_full', tailFull: true })
        });
        await pending;

        expect(adapter.status).toBe('disconnected');
        expect(statuses).toEqual([]);
    });

    test('Item 4: CloudPlugin._upgradeRoomLayoutOnOpen bails when session is replaced mid-await', async () => {
        const plugin = new CloudPlugin();
        const forwardRetiredLayoutEdits = jest.fn();
        const pruneLayoutMoves = jest.fn(() => true);
        const publishAdoptedRoomLayout = jest.fn(() => true);
        const bridge = {
            roomLayout: { version: 2, catalog: 1, kerning: 1 },
            retireMovedLayoutRooms: jest.fn(),
            retiredLayoutDocumentIds: () => ['catalog:0'],
            forwardRetiredLayoutEdits,
            pruneLayoutMoves,
            publishAdoptedRoomLayout
        };
        let resolveCatchUp;
        const session = {
            syncLiveDocumentIds: jest.fn().mockResolvedValue(undefined),
            waitForLiveRoomsSynced: jest.fn().mockResolvedValue(undefined),
            catchUpRetiredLayoutRooms: jest.fn(
                () =>
                    new Promise((resolve) => {
                        resolveCatchUp = resolve;
                    })
            )
        };
        plugin._liveSession = session;
        plugin._activeAssetId = 'asset-1';
        plugin._cacheAssetRole('asset-1', 'owner');
        plugin._sessionAllowsMutation = () => true;
        plugin.getCurrentAssetRole = () => 'owner';

        const upgradePromise = plugin._upgradeRoomLayoutOnOpen(
            bridge,
            session,
            'asset-1'
        );
        // Wait until catchUpRetiredLayoutRooms is in flight.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Session is disconnected/replaced before catchUpRetiredLayoutRooms resolves.
        plugin._liveSession = null;
        resolveCatchUp();
        await upgradePromise;

        expect(forwardRetiredLayoutEdits).not.toHaveBeenCalled();
        expect(pruneLayoutMoves).not.toHaveBeenCalled();
        expect(publishAdoptedRoomLayout).not.toHaveBeenCalled();
        expect(plugin._retiredRoomsTimer).toBeNull();
    });

    test('Item 5: _settleOneGlyphCatchUp clears _glyphCatchUpForceBody when 8 attempts are exhausted', () => {
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-1';
        plugin._updateConnectionStatus = jest.fn();
        plugin._glyphCatchUpStates.set('glyph:g1', {
            kind: 'pending-retry',
            attempts: 7,
            forceBody: true,
            queuedForRetry: false
        });

        const bridge = {
            hasResidentGlyphDocument: () => true,
            materializeResidentCatalogGlyph: jest.fn(),
            catalogGlyphIsInModel: () => false,
            glyphHasCatchUpRevision: () => false,
            glyphNameForId: () => 'A'
        };
        const retryIds = [];
        cloudPluginCatchUpMethods._settleOneGlyphCatchUp.call(
            plugin,
            bridge,
            { documentId: 'glyph:g1', expectedRevision: 'rev-1' },
            new Set(),
            retryIds
        );

        expect(retryIds).toEqual([]);
        expect(plugin.getGlyphCatchUpState('glyph:g1')).toBeUndefined();
    });

    test('Item 6: catchUpCloudDocument throws 401 and terminal CloudRefusalError on /state fallback after 409', async () => {
        const bridge = {
            hasResidentGlyphDocument: () => false
        };
        // Case 1: /live returns 409 rebaseline_required, /state returns 401 -> must throw 401 immediately.
        global.fetch = jest
            .fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 409,
                json: async () => ({
                    code: 'rebaseline_required',
                    lastCheckpointLogId: 5
                })
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 401
            });

        await expect(
            catchUpCloudDocument({
                bridge,
                token: 'expired',
                roomUrl: 'wss://rooms.test/room/asset-1',
                websiteBaseUrl: 'https://site.test',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                maxAttempts: 3,
                wait: async () => {}
            })
        ).rejects.toMatchObject({ status: 401 });
        expect(global.fetch).toHaveBeenCalledTimes(2);

        // Case 2: /live returns 409 rebaseline_required, /state returns 500 broken_journal -> must throw CloudRefusalError.
        global.fetch = jest
            .fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 409,
                json: async () => ({
                    code: 'rebaseline_required',
                    lastCheckpointLogId: 5
                })
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 500,
                text: async () => JSON.stringify({ code: 'broken_journal' })
            });

        await expect(
            catchUpCloudDocument({
                bridge,
                token: 'tok',
                roomUrl: 'wss://rooms.test/room/asset-1',
                websiteBaseUrl: 'https://site.test',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                maxAttempts: 3,
                wait: async () => {}
            })
        ).rejects.toBeInstanceOf(CloudRefusalError);
    });

    test('Item 7: _openAssetInternal cleans up pending globals and _activeAssetId on bootstrap timeout', async () => {
        const { webcrypto } = require('crypto');
        const origCrypto = globalThis.crypto;
        Object.defineProperty(globalThis, 'crypto', {
            value: webcrypto,
            configurable: true
        });
        try {
            jest.useFakeTimers();
            jest.spyOn(
                require('../js/rust-kernel'),
                'ensureRustKernelReady'
            ).mockResolvedValue(null);
            const plugin = new CloudPlugin();
            plugin._ensureCloudUser = jest.fn().mockResolvedValue({ id: 'u1' });
            plugin._ensureCloudSizePolicy = jest.fn().mockResolvedValue(null);
            plugin._fetchAssetLimits = jest.fn().mockResolvedValue(null);
            plugin._fetchRoomToken = jest.fn().mockResolvedValue({
                token: makeToken({ role: 'owner', exp: Date.now() + 60_000 }),
                roomUrl: 'wss://rooms.test/room/asset-1'
            });

            const Y = require('yjs');
            const coreDoc = new Y.Doc();
            const fontMap = coreDoc.getMap('font');
            fontMap.set('upm', 1000);
            fontMap.set('axes', []);
            fontMap.set('masters', []);
            fontMap.set('instances', []);
            fontMap.set('glyphOrder', []);
            const coreBytes = Y.encodeStateAsUpdate(coreDoc);
            coreDoc.destroy();

            plugin._hydrateCoreDepsConsistent = jest
                .fn()
                .mockResolvedValue(hydratedShards([['font-core', coreBytes]]));

            let fontLoadedFired = false;
            const onFontLoaded = () => {
                fontLoadedFired = true;
            };
            window.addEventListener('fontLoaded', onFontLoaded, { once: true });
            const openPromise = plugin._openAssetInternal('asset-1', {
                awaitLiveBridge: true,
                sparseHydration: true
            });
            let earlyError = null;
            openPromise.catch((err) => {
                earlyError = err;
            });

            // Flush async hydrate + webcrypto sha256Hex up to fontLoaded dispatch.
            for (let i = 0; i < 50 && !fontLoadedFired && !earlyError; i++) {
                await Promise.resolve();
                await jest.advanceTimersByTimeAsync(10);
            }
            window.removeEventListener('fontLoaded', onFontLoaded);
            expect(earlyError).toBeNull();
            expect(fontLoadedFired).toBe(true);
            expect(plugin._activeAssetId).toBe('asset-1');
            expect(
                window.__pendingCloudBridgeBootstrap?.documents
            ).toBeDefined();
            expect(window.__pendingCloudBridgeBootstrap?.skipRebindMerge).toBe(
                true
            );
            expect(
                window.__pendingCloudBridgeBootstrap?.sparseSession
            ).toBeDefined();

            // Advance 30s without firing fontModelReady -> timeout must clean up.
            const rejection = expect(openPromise).rejects.toThrow(
                'cloud bridge bootstrap timed out'
            );
            await jest.advanceTimersByTimeAsync(30_000);
            await rejection;
            expect(plugin._activeAssetId).toBeNull();
            expect(window.__pendingCloudBridgeBootstrap).toBeUndefined();
            expect(
                window.__pendingCloudBridgeBootstrapDocuments
            ).toBeUndefined();
            expect(window.__skipCloudBridgeRebindMerge).toBeUndefined();
            expect(window.__pendingSparseSession).toBeUndefined();
            expect(window.__pendingSparseWorkingGlyphIds).toBeUndefined();
        } finally {
            Object.defineProperty(globalThis, 'crypto', {
                value: origCrypto,
                configurable: true
            });
        }
    });

    test('Item 9: roomTokenExpiresAt is shared between cloud-adapter-support and cloud-live-session', () => {
        expect(sessionRoomTokenExpiresAt).toBe(roomTokenExpiresAt);
        const expSec = 1_700_000_000;
        const expMs = 1_700_000_000_000;
        expect(roomTokenExpiresAt(makeToken({ exp: expSec }))).toBe(
            expSec * 1000
        );
        expect(roomTokenExpiresAt(makeToken({ exp: expMs }))).toBe(expMs);
        expect(roomTokenExpiresAt('not-a-jwt')).toBe(0);
    });
});
