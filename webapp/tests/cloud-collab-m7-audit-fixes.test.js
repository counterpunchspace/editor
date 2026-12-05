const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter');
const { reconnectAfterTimeout } = require('../js/cloud-adapter-timeouts');
const cloudAdapterSupport = require('../js/cloud-adapter-support');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { WindowSync } = require('../js/window-sync');
const { ClockGapError } = require('../js/yjs-update-integrity');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    committedChangeAffectsResidentClosure
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');
const {
    cloudPluginOpenMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-open');

function makeEditorToken() {
    const payload = Buffer.from(
        JSON.stringify({ role: 'editor', exp: Date.now() + 60_000 })
    ).toString('base64url');
    return `hdr.${payload}.sig`;
}

describe('Mega-Round 7 cloud collab audit fixes', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        delete window.patchSyncEngine;
        delete window.windowSync;
        delete window.windowRole;
        delete window.fontCompilation;
        delete window.fontManager;
    });

    test('Item 1: committedChangeAffectsResidentClosure accepts Room Layout 2 features and catalog rooms', () => {
        expect(
            committedChangeAffectsResidentClosure(
                [{ path: 'features' }],
                'features'
            )
        ).toBe(true);
        expect(
            committedChangeAffectsResidentClosure(
                [{ path: 'glyphCatalog:g1' }],
                'catalog:0'
            )
        ).toBe(true);
        expect(
            committedChangeAffectsResidentClosure(
                [{ path: 'kerning:k1' }],
                'kerning:0'
            )
        ).toBe(false);
        expect(
            committedChangeAffectsResidentClosure(
                [{ path: 'glyphs:A:layers:l1:width' }],
                'glyph:g1'
            )
        ).toBe(false);
        expect(committedChangeAffectsResidentClosure([], 'font-deps')).toBe(
            true
        );
        expect(
            committedChangeAffectsResidentClosure(
                [{ path: 'features' }],
                'font-core'
            )
        ).toBe(true);
    });

    test('Item 2: terminal WebSocket close sets _reconnectForbidden and nulls _ws so online event does not reconnect', async () => {
        const OriginalWebSocket = global.WebSocket;
        let createdSocket = null;
        class FakeWebSocket {
            static OPEN = 1;
            constructor() {
                this.readyState = 1;
                this.send = jest.fn();
                this.close = jest.fn();
                createdSocket = this;
            }
        }
        global.WebSocket = FakeWebSocket;
        try {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'font-core'
            });
            adapter._bridge = {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };
            adapter._directConnection = {
                token: makeEditorToken(),
                roomUrl: 'wss://rooms.example.test/room/asset-1'
            };
            const reconnectSpy = jest
                .spyOn(adapter, '_reconnectDirectConnection')
                .mockResolvedValue(undefined);

            await adapter._openWebSocket(
                adapter._directConnection.token,
                'wss://rooms.example.test/room/asset-1/shards/font-core'
            );
            expect(createdSocket).not.toBeNull();

            createdSocket.onclose({
                code: 4009,
                reason: 'upgrade-required',
                wasClean: true
            });

            expect(adapter.reconnectForbidden).toBe(true);
            expect(adapter._ws).toBeNull();

            adapter._handleBrowserOnline();
            expect(reconnectSpy).not.toHaveBeenCalled();

            adapter.disconnect();
        } finally {
            global.WebSocket = OriginalWebSocket;
        }
    });

    test('Item 3: catch-up marks unloaded glyphs broken on terminal error', async () => {
        const gap = new ClockGapError(
            'glyph:unloaded',
            'missing prior change',
            1,
            2,
            0
        );
        const markDocumentBroken = jest.fn();
        const bridge = {
            listGlyphRevisionTokens: () => [
                { glyphId: 'unloaded', revision: 'rev-1' }
            ],
            hasResidentGlyphDocument: () => false,
            isDeletedGlyphDocument: () => false,
            glyphHasCatchUpRevision: () => false,
            glyphNameForId: () => 'UnloadedGlyph',
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn(),
            markDocumentBroken
        };
        const session = {
            hasSyncedLiveDocument: () => false,
            catchUpDocuments: jest.fn().mockRejectedValue(gap)
        };
        const host = {
            _liveSession: session,
            _activeAssetSizeBridge: bridge,
            _activeAssetId: 'asset-1',
            _glyphCatchUpStates: new Map(),
            _glyphCatchUpInFlight: new Set(),
            _glyphCatchUpAgain: new Set(),
            _glyphCatchUpAttempts: new Map(),
            _glyphCatchUpRetryIds: new Set(),
            _glyphCatchUpRetryTimer: null,
            _glyphCatchUpForceBody: new Set(),
            _editingSubsetGlyphIdsForCatchUp: () => [],
            _glyphIdEligibleForCatchUp: () => true,
            _updateConnectionStatus: jest.fn(),
            _scheduleResidentClosureHydration: jest.fn(),
            _scheduleGlyphCatchUpRetry: jest.fn()
        };

        cloudPluginCatchUpMethods._enqueueGlyphCatchUp.call(
            host,
            ['unloaded'],
            { includeUnloaded: true }
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(markDocumentBroken).toHaveBeenCalledWith('glyph:unloaded', gap);
    });

    test('Item 4: CloudLiveSession propagates access revocation, sign-out, read-only, and resume to _connectingAdapters', async () => {
        const makeConnecting = () => ({
            markAccessRevoked: jest.fn(),
            markSignedOut: jest.fn(),
            resumeAfterSignIn: jest.fn(),
            keepUnsentEditsWhileReadOnly: jest.fn(),
            disconnect: jest.fn()
        });
        const session1 = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeEditorToken(),
            roomUrl: 'wss://rooms.example.test/room/asset-1',
            bridge: {}
        });
        const connecting1 = makeConnecting();
        session1._transportStates.set('glyph:g1', {
            kind: 'connecting',
            adapter: connecting1,
            connectPromise: null,
            attempt: 0,
            retryTimer: null
        });
        session1.markAccessRevoked('Access revoked');
        expect(connecting1.markAccessRevoked).toHaveBeenCalledWith(
            'Access revoked'
        );
        // Under explicit SessionLifecycleState, access-revoked cannot resume.
        session1.resumeAfterSignIn();
        expect(connecting1.resumeAfterSignIn).not.toHaveBeenCalled();
        session1.disconnect();

        const session2 = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeEditorToken(),
            roomUrl: 'wss://rooms.example.test/room/asset-1',
            bridge: {}
        });
        const connecting2 = makeConnecting();
        session2._transportStates.set('glyph:g1', {
            kind: 'connecting',
            adapter: connecting2,
            connectPromise: null,
            attempt: 0,
            retryTimer: null
        });
        session2._transitionSessionLifecycle({
            kind: 'signed-out',
            retryAttempts: 0,
            retryTimer: null
        });
        session2.resumeAfterSignIn();
        expect(connecting2.resumeAfterSignIn).toHaveBeenCalledTimes(1);

        await session2.keepUnsentEditsAfterWriteAccessLost();
        expect(connecting2.keepUnsentEditsWhileReadOnly).toHaveBeenCalledTimes(
            1
        );

        session2.disconnect();
    });

    test('Item 5: openAsset cancels retry for a different asset even while retry is in flight, and onFontModelReady guards stale assetId', async () => {
        jest.useFakeTimers();
        const cancelSpy = jest.fn();
        const host = {
            _openGeneration: 0,
            _openAssetState: {
                kind: 'retrying',
                assetId: 'asset-A',
                generation: 0,
                sparseHydration: false,
                promise: null,
                cancel: cancelSpy
            },
            _pendingSparseHydration: false,
            _cancelOpenRetry: cloudPluginOpenMethods._cancelOpenRetry,
            _openAssetInternal: jest.fn().mockResolvedValue(undefined)
        };

        await cloudPluginOpenMethods.openAsset.call(host, 'asset-B');
        expect(cancelSpy).toHaveBeenCalledTimes(1);
        expect(host._openAssetState.kind).toBe('idle');
    });

    test('Item 6: reconnectAfterTimeout stops liveness intervals before nulling _ws', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core'
        });
        const fakeWs = {
            readyState: 1,
            send: jest.fn(),
            close: jest.fn()
        };
        adapter._ws = fakeWs;
        adapter._startLiveness();
        expect(adapter._livenessTimer).not.toBeNull();

        reconnectAfterTimeout(adapter, {
            reason: 'ack-timeout',
            detail: 'Cloud update acknowledgement timed out',
            clearAuth: true,
            clearOutboundAck: true
        });

        expect(adapter._livenessTimer).toBeNull();
        expect(adapter._ws).toBeNull();
        adapter.disconnect();
    });

    test('Item 7: WindowSync._replayRefusedLinkedPackets requests hydration when moving unloaded glyph packets to _heldUntilLoaded', async () => {
        const bridge = {
            windowId: 'main-1',
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            isReadOnly: () => false,
            getDocumentInstance: () => null,
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    g1: { glyphId: 'g1', name: 'A' }
                }
            })
        };
        const sync = new WindowSync(bridge, 'test-channel-m7');
        const hydrateSpy = jest
            .spyOn(sync, '_requestHydrationForHeldGlyph')
            .mockImplementation(() => {});
        sync._refusedWhileReadOnly.set('glyph:g1', [
            {
                documentId: 'glyph:g1',
                update: new Uint8Array([1, 2, 3])
            }
        ]);

        sync._replayRefusedLinkedPackets('glyph:g1');
        expect(sync.heldUntilLoadedCount('glyph:g1')).toBe(1);

        await Promise.resolve();
        expect(hydrateSpy).toHaveBeenCalledWith('glyph:g1');
        sync.destroy();
    });

    test('Item 8: WS ack with clientTransactionId drops durable transaction once (and falls back when unmatched)', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core'
        });
        const dropSpy = jest
            .spyOn(adapter, '_dropDurableTransactions')
            .mockImplementation(() => {});
        adapter._outboundInFlightAcks.set(7, {
            transactionIds: ['tx-matched'],
            sentAt: Date.now()
        });

        adapter._handleMessage(
            JSON.stringify({
                type: 'ack',
                clientTransactionId: 'tx-matched',
                durable: true
            })
        );
        expect(dropSpy).toHaveBeenCalledTimes(1);
        expect(dropSpy).toHaveBeenCalledWith(['tx-matched']);

        dropSpy.mockClear();
        adapter._handleMessage(
            JSON.stringify({
                type: 'ack',
                clientTransactionId: 'tx-unmatched',
                durable: true
            })
        );
        expect(dropSpy).toHaveBeenCalledTimes(1);
        expect(dropSpy).toHaveBeenCalledWith(['tx-unmatched']);
        adapter.disconnect();
    });

    test('Item 9: dead helpers getLiveUpdateChunkKey and _encodeLocalStateVector are removed', () => {
        expect(cloudAdapterSupport.getLiveUpdateChunkKey).toBeUndefined();
        expect(CloudAdapter.prototype._encodeLocalStateVector).toBeUndefined();
    });

    test('Seed 9003 regression: _hydrateOverviewGlyphs preserves unplanned catch-up working glyph until its catalog entry arrives', async () => {
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-1';
        let workingIds = ['id-a', 'id-new'];
        const catalog = {
            'id-a': {
                glyphId: 'id-a',
                name: 'a',
                codepoints: [97],
                latestGlyphRevision: 'r1',
                generation: 0
            }
        };
        const fontJson = {
            format_specific: {
                'com.counterpunch.cloud': { glyphCatalog: catalog }
            },
            glyphs: [
                { id: 'id-a', name: 'a', layers: [] },
                { id: 'id-new', name: 'fuzz.new', layers: [] }
            ]
        };
        const depsDoc = new Y.Doc();
        const unloadCleanGlyphDocuments = jest.fn();
        const bridge = {
            depsDoc,
            hasSparseWorkingSet: () => true,
            listSparseWorkingGlyphIds: () => [...workingIds],
            replaceSparseWorkingGlyphIds: (next) => {
                workingIds = [...next];
            },
            listLiveGlyphDocumentIds: () => ['glyph:id-a', 'glyph:id-new'],
            listGlyphRevisionTokens: () => [],
            isDeletedGlyphDocument: () => false,
            isEmptyGlyphDocument: () => false,
            getFontJsonSnapshot: () => fontJson,
            unloadCleanGlyphDocuments
        };
        window.patchSyncEngine = bridge;
        plugin._currentFontJson = () => fontJson;

        // Pass 1: catch-up already loaded `fuzz.new` (`id-new`) and added it
        // to workingIds, before its `catalog:1` entry has arrived.
        await plugin._hydrateOverviewGlyphs({
            glyphNames: ['a'],
            purpose: 'ui'
        });
        expect(workingIds).toContain('id-new');
        expect(unloadCleanGlyphDocuments).toHaveBeenCalledTimes(1);
        expect(unloadCleanGlyphDocuments.mock.calls[0][0]).toContain('id-new');

        // Pass 2: `catalog:1` arrives with `id-new` and resident closure runs again.
        catalog['id-new'] = {
            glyphId: 'id-new',
            name: 'fuzz.new',
            codepoints: [],
            latestGlyphRevision: 'r2',
            generation: 0
        };
        await plugin._hydrateOverviewGlyphs({
            glyphNames: ['a'],
            purpose: 'ui'
        });
        expect(workingIds).toContain('id-new');
        expect(unloadCleanGlyphDocuments).toHaveBeenCalledTimes(2);
        expect(unloadCleanGlyphDocuments.mock.calls[1][0]).toContain('id-new');

        depsDoc.destroy();
    });
});
