const { CloudAdapter } = require('../js/cloud-adapter.ts');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin.ts');
const {
    FONT_CORE_DOCUMENT_ID
} = require('../js/filesystem-plugins/cloud-document-set.ts');
const {
    concatBytes,
    encodePackBody,
    encodePackFrame,
    PACK_FRAME_TYPE,
    PACK_MAGIC
} = require('../js/filesystem-plugins/cloud-shard-pack.ts');
const { WindowSync } = require('../js/window-sync.ts');

function encodeMissingShardBodyPrefix(shardId) {
    return concatBytes([
        PACK_MAGIC,
        encodePackFrame({
            type: PACK_FRAME_TYPE.SHARD,
            missing: true,
            shardId
        })
    ]);
}

describe('Mega-Round 21 cloud collab audit fixes', () => {
    const origFetch = global.fetch;
    const origBridge = window.patchSyncEngine;
    const origFontManager = window.fontManager;

    afterEach(() => {
        jest.restoreAllMocks();
        global.fetch = origFetch;
        window.patchSyncEngine = origBridge;
        window.fontManager = origFontManager;
    });

    test('#1194.1: _bootstrapFromR2 uses cache:no-store + timeout signal and skips stale generation/destroyed apply', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            documentId: FONT_CORE_DOCUMENT_ID
        });
        const applyFullState = jest.fn();
        adapter._bridge = {
            applyFullState,
            encodeDocumentState: jest.fn(() => new Uint8Array([1, 2, 3]))
        };
        let resolveFetch;
        const fetchMock = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );
        global.fetch = fetchMock;

        const gen = ++adapter._connectGenerationCounter;
        const promise = adapter._bootstrapFromR2(
            'tok-1',
            'wss://rooms.example.test/room/asset-1',
            gen
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [, init] = fetchMock.mock.calls[0];
        expect(init.cache).toBe('no-store');
        expect(init.headers.Authorization).toBe('Bearer tok-1');
        expect(init.signal).toBeDefined();

        // Advance connectGeneration before fetch resolves (simulates offline/superseded connect)
        adapter._connectGenerationCounter += 1;
        resolveFetch({
            ok: true,
            status: 200,
            headers: new Headers({ 'X-Checkpoint-Log-Id': '12' }),
            arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
        });
        await promise;

        expect(applyFullState).not.toHaveBeenCalled();
        expect(adapter._checkpointLogId).toBeNull();
        expect(adapter._appliedLogId).toBeNull();
        adapter.disconnect();
    });

    test('#1194.2a: _runPackSlots re-queues retryable batches instead of bursting past halved slots', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        const batches = [['a'], ['b'], ['c'], ['d'], ['e'], ['f']];
        let activeRetries = 0;
        let maxActiveRetries = 0;
        let activeTotal = 0;
        const retryDeferreds = [];

        const run = jest.fn((batch, isSlotRetry) => {
            activeTotal += 1;
            if (!isSlotRetry) {
                activeTotal -= 1;
                return Promise.reject(new Error('503 exceededMemory'));
            }
            activeRetries += 1;
            maxActiveRetries = Math.max(maxActiveRetries, activeRetries);
            return new Promise((resolve) => {
                retryDeferreds.push(() => {
                    activeRetries -= 1;
                    activeTotal -= 1;
                    resolve(`ok:${batch[0]}`);
                });
            });
        });

        let settled = false;
        const promise = adapter
            ._runPackSlots(batches, () => 1024, run)
            .finally(() => {
                settled = true;
            });
        // Drain microtasks so the initial concurrent attempts fail (reducing slots down to 1)
        for (let i = 0; i < 15; i += 1) {
            await Promise.resolve();
        }
        // With slots reduced to 1, only 1 retry may be in flight at a time
        expect(maxActiveRetries).toBe(1);
        expect(retryDeferreds.length).toBe(1);

        while (!settled) {
            while (retryDeferreds.length > 0) {
                const next = retryDeferreds.shift();
                next();
                for (let i = 0; i < 10; i += 1) {
                    await Promise.resolve();
                }
            }
            if (!settled) {
                await new Promise((r) => setTimeout(r, 10));
            }
        }
        const results = await promise;
        expect(results).toEqual([
            'ok:a',
            'ok:b',
            'ok:c',
            'ok:d',
            'ok:e',
            'ok:f'
        ]);
        expect(maxActiveRetries).toBe(1);
        adapter.disconnect();
    });

    test('#1194.2b: _hydratePack does not re-request shards already reported as frame.missing', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        const requestedBatches = [];
        let callCount = 0;
        global.fetch = jest.fn(async (_url, init) => {
            callCount += 1;
            const parsed = JSON.parse(init.body);
            requestedBatches.push(parsed.ids);
            if (callCount === 1) {
                // First attempt returns glyph:missing as missing, then errors mid-stream
                const chunk = encodeMissingShardBodyPrefix('glyph:missing');
                let step = 0;
                return {
                    ok: true,
                    status: 200,
                    body: {
                        getReader: () => ({
                            read: async () => {
                                step += 1;
                                if (step === 1) {
                                    return { done: false, value: chunk };
                                }
                                throw new Error('503 network error');
                            },
                            cancel: async () => undefined,
                            releaseLock: () => undefined
                        })
                    }
                };
            }
            // Second attempt succeeds with an empty valid pack body
            const endChunk = encodePackBody([]);
            let done = false;
            return {
                ok: true,
                status: 200,
                body: {
                    getReader: () => ({
                        read: async () => {
                            if (!done) {
                                done = true;
                                return { done: false, value: endChunk };
                            }
                            return { done: true, value: undefined };
                        },
                        cancel: async () => undefined,
                        releaseLock: () => undefined
                    })
                }
            };
        });

        await adapter._hydratePack(
            'tok-1',
            'wss://rooms.example.test/room/asset-1',
            ['glyph:missing', 'glyph:present'],
            undefined,
            { completed: 0, total: 2, bytesCompleted: 0, bytesTotal: 0 }
        );
        expect(requestedBatches).toEqual([
            ['glyph:missing', 'glyph:present'],
            ['glyph:present']
        ]);
        adapter.disconnect();
    });

    test('#1194.3: _hydrateResidentClosure does not schedule retries after disconnect or bridge swap', async () => {
        const plugin = new CloudPlugin('https://example.test');
        const bridge = {
            hasSparseWorkingSet: () => true,
            refreshOwnedCatalogFromYDoc: jest.fn(),
            listSparseWorkingGlyphIds: () => ['g1']
        };
        window.patchSyncEngine = bridge;
        plugin._activeAssetId = 'asset-1';
        plugin._currentFontJson = () => ({
            glyphCatalog: { g1: { glyphId: 'g1', name: 'A', codepoints: [] } }
        });
        plugin._scheduleResidentClosureHydration = jest.fn();
        plugin.ensureSparseHydration = jest.fn(async () => {
            // Disconnect while hydration is in flight
            plugin._activeAssetId = null;
            throw new Error('Sparse hydration session changed');
        });

        await plugin._hydrateResidentClosure();
        expect(plugin._scheduleResidentClosureHydration).not.toHaveBeenCalled();
        expect(
            plugin.residentClosureState.kind === 'idle' ||
                plugin.residentClosureState.attempt === 0
        ).toBe(true);
    });

    test('#1194.5: _attachLiveSession skips redundant ensureSparseHydration when hydratedUrlText matches URL text', async () => {
        const plugin = new CloudPlugin('https://example.test');
        const origHref = window.location.href;
        window.history.replaceState({}, '', '?text=Hello');
        try {
            const ensureSparseHydration = jest.fn(async () => []);
            plugin.ensureSparseHydration = ensureSparseHydration;
            plugin._startTrackingActiveAssetSize = jest.fn();
            plugin._startEditingSubsetSync = jest.fn();
            plugin._upgradeRoomLayoutOnOpen = jest.fn(async () => undefined);
            plugin._writeKeptRows = jest.fn();
            const bridge = {
                hasSparseWorkingSet: () => true,
                onRoomLayoutChange: () => () => {}
            };
            // Mock CloudLiveSession.prototype.syncLiveDocumentIds so attach finishes cleanly
            const { CloudLiveSession } = require('../js/cloud-live-session.ts');
            jest.spyOn(
                CloudLiveSession.prototype,
                'syncLiveDocumentIds'
            ).mockResolvedValue(undefined);
            jest.spyOn(
                CloudLiveSession.prototype,
                'disconnect'
            ).mockImplementation(() => {});

            await plugin._attachLiveSession({
                assetId: 'asset-1',
                token: 'tok-1',
                roomUrl: 'wss://rooms.example.test/room/asset-1',
                bridge,
                bootstrapMode: 'skip',
                hydratedUrlText: 'Hello'
            });
            expect(ensureSparseHydration).not.toHaveBeenCalled();

            // When hydratedUrlText differs (or is absent), it still hydrates
            await plugin._attachLiveSession({
                assetId: 'asset-1',
                token: 'tok-1',
                roomUrl: 'wss://rooms.example.test/room/asset-1',
                bridge,
                bootstrapMode: 'skip'
            });
            expect(ensureSparseHydration).toHaveBeenCalledWith({
                text: 'Hello'
            });
        } finally {
            window.history.replaceState({}, '', origHref);
        }
    });

    test('#1194.6: syncCatalogGlyphCount skips viewer/read-only sessions and exits immediately when offline', async () => {
        const plugin = new CloudPlugin('https://example.test');
        const fetchMock = jest.fn();
        global.fetch = fetchMock;
        plugin.getCurrentAssetIdForSharing = () => 'asset-1';
        plugin._activeAssetId = 'asset-1';

        // Viewer role -> no post scheduled
        plugin._cacheAssetRole('asset-1', 'viewer');
        plugin.syncCatalogGlyphCount();
        expect(
            plugin.catalogSyncState.kind === 'draining'
                ? plugin.catalogSyncState.promise
                : null
        ).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();

        // Editor role but offline -> durability returns offline, exits without spinning or fetching
        plugin._cacheAssetRole('asset-1', 'editor');
        const waitDurability = jest.fn(async () => ({
            durable: false,
            reason: 'offline',
            pendingCount: 1
        }));
        plugin.waitForCloudGlyphDurability = waitDurability;
        plugin.syncCatalogGlyphCount();
        await (plugin.catalogSyncState.kind === 'draining'
            ? plugin.catalogSyncState.promise
            : null);
        expect(waitDurability).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('#1194.7: WindowSync._glyphIdForName delegates cleanly via bridge fast-path and _buildGlyphIdByNameMap', () => {
        const bridge = {
            windowId: 'w-main',
            onLocalUpdate: () => {},
            offLocalUpdate: () => {},
            glyphDocumentIdForName: (name) =>
                name === 'A' ? 'glyph:gA' : undefined,
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    gB: { glyphId: 'gB', name: 'B', codepoints: [] }
                }
            })
        };
        const sync = new WindowSync(bridge, 'm21-test-ch');
        try {
            expect(sync._glyphIdForName('A')).toBe('gA');
            expect(sync._glyphIdForName('B')).toBe('gB');
            expect(sync._glyphIdForName('Missing')).toBeNull();
        } finally {
            sync.destroy();
        }
    });
});
