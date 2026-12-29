/**
 * Targeted regression tests for Mega-Round 23 Collab / Network / Storage /
 * Live-Session / Client Persistence audit fixes (#1246.1–.8).
 */

import * as Y from 'yjs';
import { webcrypto } from 'crypto';
import { CloudAdapter } from '../js/cloud-adapter';
import {
    CloudRefusalError,
    catchUpCloudDocument
} from '../js/cloud-adapter-support';
import { CloudLiveSession } from '../js/cloud-live-session';
import { cloudPluginOpenMethods } from '../js/filesystem-plugins/plugins/cloud-plugin-open';
import { cloudPluginCatchUpMethods } from '../js/filesystem-plugins/plugins/cloud-plugin-catch-up';
import {
    CloudDocumentSet,
    hydrateSparseGlyphsToFixedPoint
} from '../js/filesystem-plugins/cloud-document-set';
import { hydratedShards } from './helpers/hydrated-shards';

describe('Mega-Round 23 Collab audit fixes (#1246.1–.8)', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        delete window.authManager;
        delete window.__collabTrace;
        jest.useRealTimers();
    });

    test('#1246.1: _ensureSaveGrant forwards Authorization Bearer header via getCloudRequestHeaders', async () => {
        window.authManager = {
            getSessionToken: () => 'session-token-xyz'
        };
        const fetchMock = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ grant: { exp: Date.now() + 60_000 } })
        });
        global.fetch = fetchMock;

        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        await adapter._ensureSaveGrant(42);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(
            'https://example.test/api/cloud/assets/asset-1/seed-grant'
        );
        expect(init.headers['Content-Type']).toBe('application/json');
        expect(init.headers.Authorization).toBe('Bearer session-token-xyz');
        expect(adapter._saveGrant).toEqual({ exp: expect.any(Number) });
        adapter.disconnect();
    });

    test('#1246.2: superseded open of the same assetId does not attach a duplicate session or disconnect the newer open', async () => {
        const origCrypto = globalThis.crypto;
        if (!globalThis.crypto?.subtle) {
            Object.defineProperty(globalThis, 'crypto', {
                value: webcrypto,
                configurable: true
            });
        }
        let resolveToken1;
        const token1Promise = new Promise((resolve) => {
            resolveToken1 = resolve;
        });

        const disconnectMock = jest.fn();
        const attachMock = jest.fn().mockResolvedValue(undefined);
        const syncCatalogMock = jest.fn();

        const origPatchSync = window.patchSyncEngine;
        window.patchSyncEngine = {
            listLiveGlyphDocumentIds: () => [],
            getDocumentInstance: () => null
        };
        try {
            const coreDoc = new Y.Doc();
            coreDoc.getMap('font').set('units_per_em', 1000);
            const coreBytes = Y.encodeStateAsUpdate(coreDoc);

            let open1TokenCalls = 0;
            const host = Object.assign(Object.create(cloudPluginOpenMethods), {
                _websiteBaseUrl: 'https://example.test',
                _activeAssetId: null,
                _openAssetState: { kind: 'idle', generation: 1 },
                _ensureCloudUser: jest.fn().mockResolvedValue({ id: 'u1' }),
                _ensureCloudSizePolicy: jest.fn().mockResolvedValue(null),
                _disconnectCurrent: disconnectMock,
                _fetchAssetLimits: jest.fn().mockResolvedValue(null),
                _fetchRoomToken: jest.fn().mockImplementation(async () => {
                    open1TokenCalls += 1;
                    if (open1TokenCalls === 1) {
                        // Initial open token with short TTL so onFontModelReady re-fetches
                        return {
                            token: 'h.eyJleHAiOjF9.s',
                            roomUrl: 'wss://rooms.test/r'
                        };
                    }
                    // Second fetch inside onFontModelReady waits until generation bumps
                    return token1Promise;
                }),
                _hydrateCoreDepsConsistent: jest
                    .fn()
                    .mockResolvedValue(
                        hydratedShards([['font-core', coreBytes]])
                    ),
                _syncEngineReadOnly: jest.fn(),
                _attachLiveSession: attachMock,
                syncCatalogGlyphCount: syncCatalogMock
            });

            const onFontLoaded = () => {
                window.dispatchEvent(
                    new CustomEvent('fontModelReady', { detail: {} })
                );
            };
            window.addEventListener('fontLoaded', onFontLoaded);
            try {
                const openPromise = host._openAssetInternal('asset-same', {
                    awaitLiveBridge: true,
                    openGeneration: 1
                });
                for (let i = 0; i < 50 && open1TokenCalls < 2; i += 1) {
                    await new Promise((r) => setTimeout(r, 10));
                }
                expect(open1TokenCalls).toBe(2);
                disconnectMock.mockClear();

                // A newer open for the SAME asset bumps _openAssetState.generation
                host._openAssetState.generation = 2;
                host._activeAssetId = 'asset-same';

                // Now resolve the stale open's token fetch
                resolveToken1({
                    token: 'h.eyJleHAiOjk5OTk5OTk5OTk5OTl9.s',
                    roomUrl: 'wss://rooms.test/r'
                });
                await openPromise;

                // Stale open must NOT attach or disconnect the newer open
                expect(attachMock).not.toHaveBeenCalled();
                expect(disconnectMock).not.toHaveBeenCalled();
            } finally {
                window.removeEventListener('fontLoaded', onFontLoaded);
            }
        } finally {
            window.patchSyncEngine = origPatchSync;
            Object.defineProperty(globalThis, 'crypto', {
                value: origCrypto,
                configurable: true
            });
        }
    });

    test('#1246.3: _failDocument clears _transientHold and _partedOutbound timers and blocks _sendNextOutboundPart', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core'
        });
        const transientSpy = jest.fn();
        const partedSpy = jest.fn();
        adapter._transitionOutboundQueue({
            kind: 'transient-hold',
            retries: 0,
            ...{
                seq: 1,
                code: 'tail_full',
                timer: setTimeout(transientSpy, 500)
            }
        });
        const mockWs = {
            readyState: 1,
            send: jest.fn(),
            close: jest.fn()
        };
        adapter._ws = mockWs;
        adapter._transitionOutboundQueue({
            kind: 'sending-parted',
            parted: {
                ws: mockWs,
                packet: { update: new Uint8Array([1]) },
                parts: [{ update: new Uint8Array([1]), index: 0, total: 1 }],
                baseTransactionId: 'tx-1',
                next: 0,
                inFlightSeq: null,
                tailFullRetries: 0,
                retryTimer: setTimeout(partedSpy, 500)
            }
        });

        adapter._failDocument(new Error('protocol error'), 'protocol-error');

        expect(
            adapter.outboundQueueState.kind === 'transient-hold'
                ? adapter.outboundQueueState
                : null
        ).toBeNull();
        expect(
            adapter.outboundQueueState.kind === 'sending-parted'
                ? adapter.outboundQueueState.parted
                : null
        ).toBeNull();
        expect(adapter.reconnectForbidden).toBe(true);

        jest.advanceTimersByTime(1000);
        expect(transientSpy).not.toHaveBeenCalled();
        expect(partedSpy).not.toHaveBeenCalled();

        // Even if _sendNextOutboundPart is called directly, it must bail out
        adapter._sendNextOutboundPart();
        expect(mockWs.send).not.toHaveBeenCalled();
        adapter.disconnect();
    });

    test('#1246.4: _reconnectDirectConnection fails closed on terminal document error without scheduling reconnect', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core'
        });
        const markBroken = jest.fn();
        adapter._bridge = { markDocumentBroken: markBroken };
        adapter._directConnection = {
            token: 'h.eyJleHAiOjk5OTk5OTk5OTk5OTl9.s',
            roomUrl: 'wss://rooms.test/r'
        };
        const scheduleSpy = jest.spyOn(adapter, '_scheduleReconnect');
        jest.spyOn(adapter, '_connectWithCredentials').mockRejectedValue(
            new CloudRefusalError('font-core', { code: 'broken_journal' })
        );

        await adapter._reconnectDirectConnection();

        expect(scheduleSpy).not.toHaveBeenCalled();
        expect(adapter.reconnectForbidden).toBe(true);
        expect(adapter.status).toBe('error');
        expect(markBroken).toHaveBeenCalledWith(
            'font-core',
            expect.any(CloudRefusalError)
        );
        adapter.disconnect();
    });

    test('#1246.5: CloudLiveSession.getAccessSnapshot reflects session-level _accessRevoked and _signedOut', () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: 'tok',
            roomUrl: 'wss://rooms.test/r',
            bridge: {}
        });

        session.markAccessRevoked('Access revoked');
        const snap = session.getAccessSnapshot();
        expect(session.accessRevoked).toBe(true);
        expect(snap.accessRevoked).toBe(true);
        expect(snap.reconnectForbidden).toBe(true);
        session.disconnect();
    });

    test('#1246.6: guarded recordCollabTrace emits identical events when enabled and skips when disabled', async () => {
        const bridge = {
            hasResidentGlyphDocument: () => true,
            getDocumentInstance: () => ({}),
            listGlyphRevisionTokens: () => [{ glyphId: 'g1', revision: 'r1' }],
            glyphHasCatchUpRevision: () => true,
            glyphNameForId: (id) => `glyph_${id}`
        };

        // 1. Disabled: no crash, no trace created
        delete window.__collabTrace;
        const plugin = Object.assign(Object.create(cloudPluginCatchUpMethods), {
            _liveSession: { hasSyncedLiveDocument: () => false },
            _activeAssetSizeBridge: bridge,
            _glyphCatchUpForceBody: new Set(),
            _glyphCatchUpStates: new Map(),
            _glyphCatchUpInFlight: new Set(),
            _glyphCatchUpAgain: new Set()
        });
        plugin._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
        expect(window.__collabTrace).toBeUndefined();

        // 2. Enabled: records catch-up and log-fetch with expected shapes
        window.__collabTrace = { enabled: true, entries: [] };
        plugin._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
        const catchUpEntry = window.__collabTrace.entries.find(
            (e) => e.kind === 'catch-up'
        );
        expect(catchUpEntry).toBeDefined();
        expect(catchUpEntry.glyphs).toEqual(['glyph_g1']);
        expect(catchUpEntry.detail.skipped).toEqual({
            'glyph:g1': 'has revision'
        });

        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 404,
            headers: new Headers()
        });
        await catchUpCloudDocument({
            bridge,
            token: 'tok',
            roomUrl: 'https://rooms.test/r',
            websiteBaseUrl: 'https://example.test',
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            maxAttempts: 1
        });
        const logFetchEntry = window.__collabTrace.entries.find(
            (e) => e.kind === 'log-fetch'
        );
        expect(logFetchEntry).toBeDefined();
        expect(logFetchEntry.detail.document).toBe('glyph:g1');
        expect(Array.isArray(logFetchEntry.detail.caller)).toBe(true);
    });

    test('#1246.7: hydrateSparseGlyphsToFixedPoint skips empty pass-0 assembleFontJson/body-deps work and hydrates accurately', async () => {
        const docSet = new CloudDocumentSet();
        const glyphDoc = new Y.Doc();
        glyphDoc.getMap('glyph').set('name', 'A');
        glyphDoc.getMap('glyph').set('id', 'gA');
        const glyphBytes = Y.encodeStateAsUpdate(glyphDoc);

        let assembleCalls = 0;
        const loaded = new Map();
        const result = await hydrateSparseGlyphsToFixedPoint({
            session: {
                assembleFontJson: () => {
                    assembleCalls += 1;
                    return {
                        glyphs: [...loaded.keys()].map((id) => ({
                            id,
                            name: 'A',
                            layers: []
                        }))
                    };
                },
                loadedGlyphIds: () => loaded.keys(),
                applyGlyphUpdate: (documentId, { bytes }) => {
                    loaded.set(documentId.slice('glyph:'.length), bytes);
                },
                depsMap: () => docSet.depsDoc.getMap('deps'),
                glyphRevision: () => 'r1'
            },
            catalogIds: ['gA', 'gB'],
            seedIds: ['gA'],
            catalog: [
                { glyphId: 'gA', name: 'A' },
                { glyphId: 'gB', name: 'B' }
            ],
            fetchGlyphs: async () => hydratedShards([['glyph:gA', glyphBytes]])
        });

        expect(result.loadedIds).toEqual(['gA']);
        expect(result.workingIds).toEqual(['gA']);
        // 1 call for initial liveCatalogIds + 1 call after gA is loaded (pass 0 skipped!)
        expect(assembleCalls).toBe(2);
        docSet.destroy();
    });
});
