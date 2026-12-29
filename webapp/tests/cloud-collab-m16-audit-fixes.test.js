/**
 * Targeted regression tests for Mega-Round 16 cloud-collab audit items (#1057.1–#1057.9).
 */

const { webcrypto } = require('crypto');
const { hydratedShards } = require('./helpers/hydrated-shards');
const Y = require('yjs');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    catchUpCloudDocument,
    createMicrotaskRevisionLookup,
    resetGlyphLogCursors
} = require('../js/cloud-adapter-support');
const { CloudDurableWal } = require('../js/cloud-durable-wal');

function makeJwtToken(expSeconds, role = 'editor') {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(
        JSON.stringify({ exp: expSeconds, role })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

function makeYUpdate() {
    const doc = new Y.Doc();
    doc.getMap('m').set('k', 'v');
    return Y.encodeStateAsUpdate(doc);
}

function makeMockResponse({ status = 200, headers = {}, json, bytes } = {}) {
    const headerMap = new Map(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get: (name) => headerMap.get(String(name).toLowerCase()) ?? null
        },
        json: async () => json,
        text: async () => (json !== undefined ? JSON.stringify(json) : ''),
        arrayBuffer: async () =>
            bytes
                ? bytes.buffer.slice(
                      bytes.byteOffset,
                      bytes.byteOffset + bytes.byteLength
                  )
                : new ArrayBuffer(0)
    };
}

describe('Mega-Round 16 cloud-collab audit fixes (#1057)', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
        jest.useRealTimers();
        resetGlyphLogCursors();
        delete window.patchSyncEngine;
        delete window.windowRole;
        delete window.windowSync;
        delete window.fontManager;
    });

    test('#1057.1: catchUpCloudDocument aborts immediately on signal and passes AbortSignal to fetch', async () => {
        const controller = new AbortController();
        controller.abort(new Error('session-disconnected'));
        const fetchMock = jest.fn();
        global.fetch = fetchMock;

        await expect(
            catchUpCloudDocument({
                bridge: { applyDocumentCatchUp: jest.fn() },
                token: 'tok',
                roomUrl: 'wss://rooms.example/room/asset-1',
                websiteBaseUrl: 'https://editor.example',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                signal: controller.signal
            })
        ).rejects.toThrow('session-disconnected');
        expect(fetchMock).not.toHaveBeenCalled();

        // Mid-retry abort cancels waiting and never issues a second fetch.
        const controller2 = new AbortController();
        const applyDocumentCatchUp = jest.fn();
        global.fetch = jest.fn(async (_url, init) => {
            expect(init.signal).toBeInstanceOf(AbortSignal);
            setTimeout(() => controller2.abort(new Error('mid-retry')), 10);
            return makeMockResponse({
                status: 503,
                headers: { 'content-type': 'application/json' },
                json: { error: 'unavailable' }
            });
        });

        await expect(
            catchUpCloudDocument({
                bridge: { applyDocumentCatchUp },
                token: 'tok',
                roomUrl: 'wss://rooms.example/room/asset-1',
                websiteBaseUrl: 'https://editor.example',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                maxAttempts: 5,
                signal: controller2.signal
            })
        ).rejects.toThrow('mid-retry');
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(applyDocumentCatchUp).not.toHaveBeenCalled();
    });

    test('#1057.2: CloudDurableWal.replayableRecords preserves multi-document records sharing clientTransactionId', async () => {
        const wal = new CloudDurableWal();
        jest.spyOn(wal, '_putRowsWithRetry').mockResolvedValue(undefined);
        const bytes = makeYUpdate();

        await wal.append({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'shared-tx-1',
            updateBytes: bytes,
            createdAt: 100,
            attempts: 0,
            state: 'applied'
        });
        await wal.append({
            assetId: 'asset-1',
            documentId: 'font-core',
            clientTransactionId: 'shared-tx-1',
            updateBytes: bytes,
            createdAt: 101,
            attempts: 0,
            state: 'applied'
        });
        await wal.append({
            assetId: 'asset-1',
            documentId: 'font-core',
            clientTransactionId: 'dep-tx-2',
            dependsOn: ['shared-tx-1'],
            updateBytes: bytes,
            createdAt: 90,
            attempts: 0,
            state: 'applied'
        });

        const replayable = wal.replayableRecords();
        expect(
            replayable.map((r) => `${r.documentId}:${r.clientTransactionId}`)
        ).toEqual([
            'glyph:g1:shared-tx-1',
            'font-core:shared-tx-1',
            'font-core:dep-tx-2'
        ]);
        wal.close();
    });

    test('#1057.3: _seedPack cancels stream reader on error and attaches timeout AbortSignal to fetch', async () => {
        const prevSubtle = globalThis.crypto.subtle;
        Object.defineProperty(globalThis.crypto, 'subtle', {
            value: webcrypto.subtle,
            configurable: true
        });
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example'
        });
        const cancelMock = jest.fn().mockResolvedValue(undefined);
        const releaseLockMock = jest.fn();
        const streamErr = new Error('fatal stream failure');

        global.fetch = jest.fn(async (_url, init) => {
            expect(init.signal).toBeInstanceOf(AbortSignal);
            return {
                ok: true,
                status: 200,
                body: {
                    getReader: () => ({
                        read: jest.fn().mockRejectedValue(streamErr),
                        cancel: cancelMock,
                        releaseLock: releaseLockMock
                    })
                }
            };
        });

        try {
            await expect(
                adapter._seedPack(
                    'tok',
                    'wss://rooms.example/room/asset-1',
                    [
                        {
                            documentId: 'font-core',
                            bytes: new Uint8Array([1, 2, 3])
                        }
                    ],
                    1,
                    undefined,
                    {
                        completed: 0,
                        total: 1,
                        bytesCompleted: 0,
                        bytesTotal: 3
                    },
                    undefined,
                    1
                )
            ).rejects.toThrow('fatal stream failure');

            expect(cancelMock).toHaveBeenCalledWith(streamErr);
            expect(releaseLockMock).toHaveBeenCalledTimes(1);
        } finally {
            adapter.disconnect();
            Object.defineProperty(globalThis.crypto, 'subtle', {
                value: prevSubtle,
                configurable: true
            });
        }
    });

    test('#1057.4 & #1057.6: CloudLiveSession.getReusableCredentials validates TTL/state, _hydrateOverviewGlyphs reuses token with 401 fallback and skips encode/broadcast with no linked peers', async () => {
        const futureExp = Math.floor(Date.now() / 1000) + 600;
        const freshToken = makeJwtToken(futureExp);
        const expiredToken = makeJwtToken(Math.floor(Date.now() / 1000) + 10);

        const freshSession = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            token: freshToken,
            roomUrl: 'wss://rooms.example/room/asset-1',
            bridge: {}
        });
        expect(freshSession.getReusableCredentials()).toEqual({
            token: freshToken,
            roomUrl: 'wss://rooms.example/room/asset-1'
        });
        freshSession.disconnect();
        expect(freshSession.getReusableCredentials()).toBeNull();

        const expiringSession = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            token: expiredToken,
            roomUrl: 'wss://rooms.example/room/asset-1',
            bridge: {}
        });
        expect(expiringSession.getReusableCredentials()).toBeNull();
        expiringSession.disconnect();

        // Verify _hydrateOverviewGlyphs reuses live-session token without calling _fetchRoomToken,
        // and falls back once to _fetchRoomToken on 401.
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-1';
        plugin._liveSession = {
            getReusableCredentials: jest.fn(() => ({
                token: freshToken,
                roomUrl: 'wss://rooms.example/room/asset-1'
            }))
        };
        const refreshedToken = makeJwtToken(futureExp + 600);
        const fetchRoomTokenSpy = jest
            .spyOn(plugin, '_fetchRoomToken')
            .mockResolvedValue({
                token: refreshedToken,
                roomUrl: 'wss://rooms.example/room/asset-1'
            });

        const glyphBytes = makeYUpdate();
        let hydrateCalls = 0;
        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (tok, _roomUrl, ids) => {
            hydrateCalls += 1;
            if (hydrateCalls === 1) {
                expect(tok).toBe(freshToken);
                throw new Error('shard pack hydrate failed: 401 expired');
            }
            expect(tok).toBe(refreshedToken);
            return hydratedShards(ids.map((id) => [id, glyphBytes]));
        });

        const bridge = {
            depsDoc: new Y.Doc(),
            listLiveGlyphDocumentIds: () => [],
            listSparseWorkingGlyphIds: () => [],
            replaceSparseWorkingGlyphIds: jest.fn(),
            applyDocumentCatchUp: jest.fn(() => true),
            hasResidentGlyphDocument: jest.fn(() => true),
            isEmptyGlyphDocument: jest.fn(() => false),
            encodeDocumentState: jest.fn(() => glyphBytes),
            listGlyphRevisionTokens: jest.fn(() => []),
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    g1: { glyphId: 'g1', name: 'A', codepoints: [65] }
                },
                codepointIndex: { 65: ['g1'] },
                glyphs: []
            })
        };
        window.patchSyncEngine = bridge;
        window.windowSync = {
            hasLinkedPeers: () => false,
            broadcastDocumentCatchUp: jest.fn(),
            broadcastSparseResidency: jest.fn()
        };

        await plugin._hydrateOverviewGlyphs({ glyphNames: ['A'] });
        expect(hydrateCalls).toBe(2);
        expect(fetchRoomTokenSpy).toHaveBeenCalledTimes(1);
        // #1057.6: with hasLinkedPeers() === false, encodeDocumentState & broadcastDocumentCatchUp are skipped.
        expect(bridge.encodeDocumentState).not.toHaveBeenCalled();
        expect(
            window.windowSync.broadcastDocumentCatchUp
        ).not.toHaveBeenCalled();
    });

    test('#1057.6: _hydrateOverviewGlyphs still encodes/broadcasts when hasLinkedPeers is absent on mock', async () => {
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-1';
        plugin._liveSession = {
            getReusableCredentials: () => ({
                token: makeJwtToken(Math.floor(Date.now() / 1000) + 600),
                roomUrl: 'wss://rooms.example/room/asset-1'
            })
        };
        const glyphBytes = makeYUpdate();
        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_tok, _roomUrl, ids) =>
            hydratedShards(ids.map((id) => [id, glyphBytes]))
        );

        const bridge = {
            depsDoc: new Y.Doc(),
            listLiveGlyphDocumentIds: () => [],
            listSparseWorkingGlyphIds: () => [],
            replaceSparseWorkingGlyphIds: jest.fn(),
            applyDocumentCatchUp: jest.fn(() => true),
            encodeDocumentState: jest.fn(() => glyphBytes),
            listGlyphRevisionTokens: jest.fn(() => []),
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    g1: { glyphId: 'g1', name: 'A', codepoints: [65] }
                },
                codepointIndex: { 65: ['g1'] },
                glyphs: []
            })
        };
        window.patchSyncEngine = bridge;
        // Mock without hasLinkedPeers (CT-77 compat)
        window.windowSync = {
            broadcastDocumentCatchUp: jest.fn(),
            broadcastSparseResidency: jest.fn()
        };

        await plugin._hydrateOverviewGlyphs({ glyphNames: ['A'] });
        expect(bridge.encodeDocumentState).toHaveBeenCalledWith('glyph:g1');
        expect(window.windowSync.broadcastDocumentCatchUp).toHaveBeenCalledWith(
            'glyph:g1',
            glyphBytes
        );
    });

    test('#1057.5: _catchUpLiveSubsetAndDeps fetches font-deps over HTTP when deps socket is not transport-synced', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            token: 'tok',
            roomUrl: 'wss://rooms.example/room/asset-1',
            bridge: {
                applyDocumentCatchUp: jest.fn(() => true),
                listGlyphRevisionTokens: () => []
            }
        });
        session._transportStates.set('font-deps', {
            kind: 'socket',
            adapter: {
                isTransportSynced: () => false,
                disconnect: jest.fn()
            }
        });
        const fetchedUrls = [];
        const updateBase64 = Buffer.from(makeYUpdate()).toString('base64');
        global.fetch = jest.fn(async (url) => {
            fetchedUrls.push(String(url));
            return makeMockResponse({
                status: 200,
                headers: { 'content-type': 'application/json' },
                json: { update: updateBase64 }
            });
        });

        await session._catchUpLiveSubsetAndDeps();
        expect(
            fetchedUrls.some((u) => u.includes('/shards/font-deps/live'))
        ).toBe(true);
        session.disconnect();
    });

    test('#1057.7: _catchUpDocumentsOverHttp fetches multiple layout rooms concurrently and passes AbortSignal', async () => {
        const appliedDocs = [];
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            token: 'tok',
            roomUrl: 'wss://rooms.example/room/asset-1',
            bridge: {
                applyDocumentCatchUp: jest.fn((docId) => {
                    appliedDocs.push(docId);
                    return true;
                })
            }
        });
        let inFlight = 0;
        let maxInFlight = 0;
        const payload = makeYUpdate();
        const capturedSignals = [];
        global.fetch = jest.fn(async (_url, init) => {
            expect(init.signal).toBeDefined();
            expect(init.signal.aborted).toBe(false);
            capturedSignals.push(init.signal);
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 20));
            inFlight -= 1;
            return makeMockResponse({
                status: 200,
                headers: { 'x-checkpoint-log-id': '7' },
                bytes: payload
            });
        });

        await session._catchUpDocumentsOverHttp([
            'features',
            'catalog:0',
            'kerning:0'
        ]);
        expect(maxInFlight).toBeGreaterThan(1);
        expect(appliedDocs).toEqual(['features', 'catalog:0', 'kerning:0']);
        session.disconnect();
        expect(capturedSignals.every((sig) => sig.aborted)).toBe(true);
    });

    test('#1057.8: hasPendingDependencies O(1) lookup invalidates cleanly and _applyUnsentRowToBridge reads collaboration log once per batch', async () => {
        const wal = new CloudDurableWal();
        jest.spyOn(wal, '_putRowsWithRetry').mockResolvedValue(undefined);
        jest.spyOn(wal, '_deleteKeysWithRetry').mockResolvedValue(undefined);
        const bytes = makeYUpdate();

        await wal.append({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'g-tx',
            updateBytes: bytes,
            createdAt: 10,
            attempts: 0,
            state: 'applied'
        });
        await wal.append({
            assetId: 'asset-1',
            documentId: 'font-core',
            clientTransactionId: 'c-tx',
            dependsOn: ['g-tx'],
            updateBytes: bytes,
            createdAt: 20,
            attempts: 0,
            state: 'applied'
        });

        expect(wal.hasPendingDependencies('font-core', 'c-tx', 'asset-1')).toBe(
            true
        );
        await wal.acknowledgeMany('asset-1', 'glyph:g1', ['g-tx']);
        expect(wal.hasPendingDependencies('font-core', 'c-tx', 'asset-1')).toBe(
            false
        );
        wal.close();

        // CloudAdapter.applyUnsentRowsAwaitingRoomState always forwards the
        // row's collaboration envelope (never stripping metadata when txId is
        // already in getCollaborationLog; PatchSyncEngine deduplicates by id).
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            documentId: 'font-core'
        });
        const getCollaborationLog = jest.fn(() => [{ id: 'tx-1' }]);
        const applyRemoteUpdate = jest.fn();
        adapter._bridge = {
            getCollaborationLog,
            applyRemoteUpdate
        };
        adapter._unsentRowsAwaitingRoomState = [
            {
                update: bytes,
                clientTransactionId: 'tx-1',
                collaborationMessage: {
                    transactionId: 'tx-1',
                    changes: []
                }
            },
            {
                update: bytes,
                clientTransactionId: 'tx-2',
                collaborationMessage: {
                    transactionId: 'tx-2',
                    changes: []
                }
            }
        ];

        adapter.applyUnsentRowsAwaitingRoomState({ final: false });
        expect(getCollaborationLog).not.toHaveBeenCalled();
        expect(applyRemoteUpdate).toHaveBeenCalledTimes(2);
        expect(applyRemoteUpdate.mock.calls[0][2]).toEqual([
            { transactionId: 'tx-1', changes: [] }
        ]);
        expect(applyRemoteUpdate.mock.calls[1][2]).toEqual([
            { transactionId: 'tx-2', changes: [] }
        ]);
        adapter.disconnect();
    });

    test('#1057.9: createMicrotaskRevisionLookup caches within a microtask and refreshes on the next turn', async () => {
        let rev = 'rev-1';
        const listGlyphRevisionTokens = jest.fn(() => [
            { glyphId: 'g1', revision: rev },
            { glyphId: 'g2', revision: 'rev-2' }
        ]);
        const lookup = createMicrotaskRevisionLookup({
            listGlyphRevisionTokens
        });

        expect(lookup('g1')).toBe('rev-1');
        expect(lookup('g2')).toBe('rev-2');
        expect(listGlyphRevisionTokens).toHaveBeenCalledTimes(1);

        await Promise.resolve();
        rev = 'rev-3';
        expect(lookup('g1')).toBe('rev-3');
        expect(listGlyphRevisionTokens).toHaveBeenCalledTimes(2);
    });
});
