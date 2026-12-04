/**
 * Mega-Round 39 Collab / Network / Storage / WAL / Live-Session audit tests
 * (#1814.1, .2, .3, .4, .5, .6, .7, .8).
 */
import { CloudAdapter } from '../js/cloud-adapter';
import {
    collectStaleResidentGlyphIds,
    readRoomErrorBodyWithRaw
} from '../js/cloud-adapter-support';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { cloudPluginCatchUpMethods } from '../js/filesystem-plugins/plugins/cloud-plugin-catch-up';
import {
    keepRowUntilSession,
    keptSessionRowCount
} from '../js/filesystem-plugins/plugins/cloud-plugin-session-rows';

function makeEnvelope(transactionId) {
    return {
        version: 1,
        transactionId,
        timestamp: Date.now(),
        source: 'local',
        windowId: 'win-1',
        label: 'Edit',
        summary: 'Edit',
        metadata: {
            historyItemId: transactionId,
            historyAction: 'commit',
            undoScope: 'glyph',
            changedGlyphNames: ['A'],
            changedLayerIds: [],
            workerReplayTargets: []
        },
        changes: []
    };
}

describe('Mega-Round 39 Collab / Network / Storage / WAL / Live-Session fixes (#1814)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.__collabTrace;
    });

    // ── #1814.1: Superseded openAsset retry hijack ──────────────────────────
    test('#1814.1: openAsset does not schedule retry when superseded during unreachable-backend probe', async () => {
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://counterpunch.space'
        });
        const scheduleSpy = jest
            .spyOn(plugin, '_scheduleOpenRetry')
            .mockImplementation(() => {});
        jest.spyOn(plugin, '_openAssetInternal').mockRejectedValueOnce(
            new Error('Authentication required')
        );

        let resolveProbe;
        jest.spyOn(
            plugin,
            '_authFailureIsUnreachableBackend'
        ).mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveProbe = resolve;
                })
        );

        const openPromise = plugin.openAsset('asset-old');
        // Wait for _openAssetInternal rejection to enter _authFailureIsUnreachableBackend
        await Promise.resolve();
        await Promise.resolve();

        // User disconnects / opens another font while the probe is in flight
        plugin._disconnectCurrent();
        resolveProbe(true);

        await expect(openPromise).rejects.toThrow('Authentication required');
        expect(scheduleSpy).not.toHaveBeenCalled();
    });

    // ── #1814.2: Browser-online reconnect resets stale backoff ──────────────
    test('#1814.2: _handleBrowserOnline resets _reconnectAttempt to 0 before reconnecting', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-online',
            websiteBaseUrl: 'https://counterpunch.space'
        });
        adapter._bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        adapter._directConnection = {
            token: 'tok',
            roomUrl: 'wss://rooms.example.com/room/asset-online'
        };
        adapter._reconnectAttemptCount = 12;

        const reconnectSpy = jest
            .spyOn(adapter, '_reconnectDirectConnection')
            .mockResolvedValue(undefined);

        try {
            adapter._handleBrowserOnline();
            expect(adapter._reconnectAttemptCount).toBe(0);
            expect(reconnectSpy).toHaveBeenCalledTimes(1);
        } finally {
            adapter.disconnect();
        }
    });

    // ── #1814.3: Non-upgrade auth-error closes socket ───────────────────────
    test('#1814.3: generic auth-error closes the socket and records socket-close-requested', async () => {
        const originalWebSocket = global.WebSocket;
        let socket;
        class FakeWebSocket {
            constructor() {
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

        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-auth-err',
            websiteBaseUrl: 'https://counterpunch.space',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        const scheduleSpy = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        window.__collabTrace = { enabled: true, entries: [] };

        try {
            await adapter.connectWithCredentials(
                { onLocalUpdate: jest.fn(), offLocalUpdate: jest.fn() },
                'tok',
                'wss://rooms.example.com/room/asset-auth-err',
                { bootstrapMode: 'skip' }
            );

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-error',
                    code: 'token-expired',
                    message: 'Room token expired'
                })
            );

            expect(statuses).toContainEqual({
                status: 'error',
                detail: 'Room token expired'
            });
            expect(socket.close).toHaveBeenCalledWith(4000, 'token-expired');
            expect(
                window.__collabTrace.entries.some(
                    (e) =>
                        e.kind === 'socket-close-requested' &&
                        e.detail?.reason === 'token-expired'
                )
            ).toBe(true);
            expect(scheduleSpy).toHaveBeenCalledTimes(1);
        } finally {
            adapter.disconnect();
            global.WebSocket = originalWebSocket;
        }
    });

    // ── #1814.4a: No post-disconnect pending-count emit in _publishHttpHead ─
    test('#1814.4a: _publishHttpHead does not emit onPendingSyncCountChange after disconnect()', async () => {
        const originalFetch = global.fetch;
        let resolveFetch;
        global.fetch = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );

        const pendingCounts = [];
        const session = new CloudLiveSession({
            assetId: 'asset-http-disc',
            websiteBaseUrl: 'https://counterpunch.space',
            token: 'tok',
            roomUrl: 'https://rooms.example.com/room/asset-http-disc',
            bridge: {},
            onPendingSyncCountChange: (count) => pendingCounts.push(count)
        });

        try {
            const txId = 'tx-http-1';
            const outbox = {
                packets: [
                    {
                        clientTransactionId: txId,
                        update: new Uint8Array([1, 2, 3]),
                        collaborationMessage: makeEnvelope(txId),
                        seq: 1,
                        partSeqs: null,
                        walRecord: null,
                        written: true,
                        envelopeFitted: true
                    }
                ],
                sending: true,
                halted: null,
                attempts: 0,
                refreshed: false,
                retryTimer: null
            };
            const publishPromise = session._publishHttpHead('glyph:g1', outbox);
            await Promise.resolve();
            pendingCounts.length = 0;

            session.disconnect();
            resolveFetch({
                ok: true,
                status: 200,
                json: async () => ({
                    durable: true,
                    clientTransactionId: txId,
                    seq: 1
                })
            });

            await publishPromise;
            expect(pendingCounts).toEqual([]);
        } finally {
            global.fetch = originalFetch;
        }
    });

    // ── #1814.4b: _reportLayoutRooms stops retrying after _disconnectCurrent ─
    test('#1814.4b: _reportLayoutRooms cancels retries when _disconnectCurrent runs', async () => {
        const originalFetch = global.fetch;
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://counterpunch.space'
        });
        plugin._activeAssetId = 'asset-layout';
        plugin._layoutRoomsRetryDelayMs = 10;

        let calls = 0;
        global.fetch = jest.fn(async () => {
            calls += 1;
            // Disconnect while retry sleep is pending
            plugin._disconnectCurrent();
            return { ok: false, status: 503 };
        });

        try {
            await plugin._reportLayoutRooms('asset-layout', {
                roomLayout: {
                    version: 2,
                    catalogBuckets: 1,
                    kerningBuckets: 1
                }
            });
            expect(calls).toBe(1);
        } finally {
            global.fetch = originalFetch;
        }
    });

    // ── #1814.5: Avoid full model.toJSON() in gate & _liveCatalogGlyphIds ───
    test('#1814.5: getStationTopologyGate and _liveCatalogGlyphIds skip model.toJSON when bridge.listLiveCatalogGlyphIds is populated', () => {
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://counterpunch.space'
        });
        const toJsonSpy = jest.fn(() => ({
            glyphs: [{ id: 'g1', name: 'A' }]
        }));
        const prevFontManager = window.fontManager;
        const prevBridge = window.patchSyncEngine;
        window.fontManager = {
            currentFont: { fontModel: { toJSON: toJsonSpy } }
        };
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            refreshOwnedCatalogFromYDoc: jest.fn(),
            listLiveCatalogGlyphIds: () => ['g1', 'g2'],
            listLiveGlyphDocumentIds: () => ['glyph:g1', 'glyph:g2']
        };

        try {
            const gate = plugin.getStationTopologyGate();
            expect(gate).toEqual({ allowed: true });

            const liveIds = plugin._liveCatalogGlyphIds();
            expect(liveIds).toEqual(new Set(['g1', 'g2']));
            expect(toJsonSpy).not.toHaveBeenCalled();

            // Fallback path calls _currentFontJson at most once when no owned catalog exists
            window.patchSyncEngine = {
                hasSparseWorkingSet: () => false,
                refreshOwnedCatalogFromYDoc: jest.fn(),
                listLiveCatalogGlyphIds: () => []
            };
            const fallbackIds = plugin._liveCatalogGlyphIds();
            expect(fallbackIds).toEqual(new Set(['g1']));
            expect(toJsonSpy).toHaveBeenCalledTimes(1);
        } finally {
            window.fontManager = prevFontManager;
            window.patchSyncEngine = prevBridge;
        }
    });

    // ── #1814.6: keptSessionRowCount zero-alloc parity ──────────────────────
    test('#1814.6: keptSessionRowCount returns accurate totals for empty, global, and per-asset queries', () => {
        const owner = {};
        expect(keptSessionRowCount(owner)).toBe(0);
        expect(keptSessionRowCount(owner, 'asset-1')).toBe(0);

        keepRowUntilSession(owner, {
            assetId: 'asset-1',
            documentId: 'font-core',
            write: async () => true
        });
        keepRowUntilSession(owner, {
            assetId: 'asset-2',
            documentId: 'font-core',
            write: async () => true
        });
        keepRowUntilSession(owner, {
            assetId: null,
            documentId: 'glyph:g1',
            write: async () => true
        });

        expect(keptSessionRowCount(owner)).toBe(3);
        expect(keptSessionRowCount(owner, 'asset-1')).toBe(2);
        expect(keptSessionRowCount(owner, 'asset-2')).toBe(2);
        expect(keptSessionRowCount(owner, 'asset-3')).toBe(1);
    });

    // ── #1814.7: Shared collectStaleResidentGlyphIds preserves CT-89 ────────
    test('#1814.7: collectStaleResidentGlyphIds matches both catch-up and reconnect callers', () => {
        const tokens = [
            { glyphId: 'g1', revision: 'r1' },
            { glyphId: 'g2', revision: 'r2' },
            { glyphId: 'g3', revision: 'r3' },
            { glyphId: 'g4', revision: 'r4' }
        ];
        const residentDocs = new Set(['glyph:g1', 'glyph:g2']);
        const upToDate = new Set(['glyph:g1:r1']);
        const bridge = {
            listGlyphRevisionTokens: () => tokens,
            listLiveGlyphDocumentIds: () => [...residentDocs],
            hasResidentGlyphDocument: (docId) => residentDocs.has(docId),
            glyphHasCatchUpRevision: (docId, rev) =>
                upToDate.has(`${docId}:${rev}`)
        };

        // Reconnect caller: residentOnly + excludeDocumentIds
        expect(
            collectStaleResidentGlyphIds(bridge, {
                excludeDocumentIds: new Set(['glyph:g1']),
                residentOnly: true
            })
        ).toEqual(['g2']);

        // Catch-up caller with eligibleSubsetIds includes unloaded subset glyph g3
        expect(
            cloudPluginCatchUpMethods._staleGlyphIdsForCatchUp.call(
                {},
                bridge,
                tokens,
                new Set(['g3'])
            )
        ).toEqual(['g3', 'g2']);

        // Catch-up caller without eligibleSubsetIds checks all tokens
        expect(
            cloudPluginCatchUpMethods._staleGlyphIdsForCatchUp.call(
                {},
                bridge,
                tokens
            )
        ).toEqual(['g2', 'g3', 'g4']);
    });

    // ── #1814.8: readRoomErrorBodyWithRaw handles JSON and plain text ───────
    test('#1814.8: readRoomErrorBodyWithRaw parses JSON and preserves raw text', async () => {
        const jsonResp = {
            text: async () =>
                '  {"code":"tail_full","retryable":true,"message":"busy"}  '
        };
        const r1 = await readRoomErrorBodyWithRaw(jsonResp);
        expect(r1.body).toEqual({
            code: 'tail_full',
            retryable: true,
            message: 'busy'
        });
        expect(r1.rawText).toBe(
            '{"code":"tail_full","retryable":true,"message":"busy"}'
        );

        const plainResp = {
            text: async () => '  upstream timeout  '
        };
        const r2 = await readRoomErrorBodyWithRaw(plainResp);
        expect(r2.body).toBeNull();
        expect(r2.rawText).toBe('upstream timeout');
    });

    // ── #1869: Layout-2 glyph-add premature GET guard in _catchUpFromCoreRevisionMap ─
    test('#1869: steady-state layout-2 font-core glyphOrder update defers unrevised catalog glyph until revision-feed arrives', () => {
        const enqueued = [];
        const bridge = {
            roomLayout: { version: 2, catalogBuckets: 3, kerningBuckets: 3 },
            hasSparseWorkingSet: () => false,
            listGlyphRevisionTokens: () => [],
            listLiveCatalogGlyphIds: () => ['g-existing', 'g-new'],
            hasResidentGlyphDocument: (docId) => docId === 'glyph:g-existing',
            glyphDocumentIdForName: () => null,
            glyphHasCatchUpRevision: () => false
        };
        const host = {
            _activeAssetSizeBridge: bridge,
            _seenGlyphRevisions: new Map(),
            _glyphRevisionSnapshotReady: true,
            _editingSubsetGlyphIdsForCatchUp: () => [],
            _enqueueGlyphCatchUp: (ids) => enqueued.push(...ids)
        };

        // Live font-core glyphOrder arrives after catalog:1 added g-new, before revision-feed
        cloudPluginCatchUpMethods._catchUpFromCoreRevisionMap.call(host, []);
        expect(enqueued).toEqual([]);

        // Once revision-feed has a token for g-new, catch-up enqueues it
        bridge.listGlyphRevisionTokens = () => [
            { glyphId: 'g-new', revision: 'w1:1' }
        ];
        cloudPluginCatchUpMethods._catchUpFromCoreRevisionMap.call(host, []);
        expect(enqueued).toEqual(['g-new']);

        // Initial snapshot (!snapshotReady) still fetches missing catalog glyphs without revisions
        enqueued.length = 0;
        bridge.listGlyphRevisionTokens = () => [];
        host._glyphRevisionSnapshotReady = false;
        host._seenGlyphRevisions = new Map();
        cloudPluginCatchUpMethods._catchUpFromCoreRevisionMap.call(host, []);
        expect(enqueued).toEqual(['g-new']);
    });
});
