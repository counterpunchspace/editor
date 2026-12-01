/**
 * Targeted regression tests for Mega-Round 35 cloud-collab audit items
 * (#1544.1–.3, #1544.5–.7) and #1539.1 (drawing-level metrics keys in font-deps).
 */

const { webcrypto } = require('crypto');
const { TextDecoder, TextEncoder } = require('util');
global.TextDecoder = TextDecoder;
global.TextEncoder = TextEncoder;

const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    CloudRefusalError,
    CloudRoomHttpError
} = require('../js/cloud-adapter-support');
const {
    PACK_FRAME_TYPE,
    concatBytes,
    encodePackErrorFrame,
    encodePackFrame,
    PACK_MAGIC
} = require('../js/filesystem-plugins/cloud-shard-pack');
const {
    buildFontDepsIndex,
    depsNeedUpdate,
    planSparseHydration,
    readFontDepsIndex
} = require('../js/filesystem-plugins/cloud-font-deps');
const {
    applyCloudOwnedData
} = require('../js/filesystem-plugins/cloud-glyph-catalog');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    GitHubPlugin
} = require('../js/filesystem-plugins/plugins/github-plugin');
const {
    bytesToBase64: githubBytesToBase64
} = require('../js/github/github-client');
const { bytesToBase64: walBytesToBase64 } = require('../js/cloud-durable-wal');

function makeYUpdate() {
    const doc = new Y.Doc();
    doc.getMap('m').set('k', 'v');
    return Y.encodeStateAsUpdate(doc);
}

function encodePackReceiptFrame(shardId, receipt) {
    const json = JSON.stringify(receipt);
    const payload = Uint8Array.from(Array.from(json, (ch) => ch.charCodeAt(0)));
    return encodePackFrame({
        type: PACK_FRAME_TYPE.RECEIPT,
        shardId,
        payload
    });
}

function makeStreamResponse(chunks, { status = 200 } = {}) {
    let idx = 0;
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => 'application/octet-stream' },
        body: {
            getReader() {
                return {
                    async read() {
                        if (idx >= chunks.length) {
                            return { done: true, value: undefined };
                        }
                        return { done: false, value: chunks[idx++] };
                    },
                    async cancel() {},
                    releaseLock() {}
                };
            }
        }
    };
}

function makeErrorResponse(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        ok: false,
        status,
        headers: { get: () => 'application/json' },
        async text() {
            return text;
        },
        async json() {
            return JSON.parse(text);
        }
    };
}

describe('Mega-Round 35 cloud-collab audit fixes (#1544 & #1539.1)', () => {
    const originalFetch = global.fetch;
    const originalCrypto = global.crypto;
    const originalFontManager = window.fontManager;
    const originalPatchSyncEngine = window.patchSyncEngine;

    beforeEach(() => {
        if (!global.crypto?.subtle) {
            Object.defineProperty(global, 'crypto', {
                value: webcrypto,
                configurable: true
            });
        }
    });

    afterEach(() => {
        global.fetch = originalFetch;
        window.fontManager = originalFontManager;
        window.patchSyncEngine = originalPatchSyncEngine;
        if (originalCrypto !== global.crypto) {
            Object.defineProperty(global, 'crypto', {
                value: originalCrypto,
                configurable: true
            });
        }
        jest.restoreAllMocks();
    });

    test('#1539.1: drawing-level Glyphs metricLeft/metricRight keys update font-deps via recordChange → CloudPlugin listener → sparse partition', () => {
        expect(
            depsNeedUpdate([
                'glyphs',
                'P',
                'layers',
                'L1',
                'format_specific',
                'com.schriftgestalt.Glyphs.metricLeft'
            ])
        ).toBe(true);
        expect(
            depsNeedUpdate([
                'glyphs',
                'P',
                'layers',
                'L1',
                'format_specific',
                'com.schriftgestalt.Glyphs.metricRight'
            ])
        ).toBe(true);

        const fontJson = {
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: 'Regular', location: {} }],
            glyphOrder: ['O', 'H', 'P'],
            glyphs: [
                {
                    id: 'gid-O',
                    name: 'O',
                    codepoints: [79],
                    layers: [
                        {
                            id: 'L-O',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 600,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'gid-H',
                    name: 'H',
                    codepoints: [72],
                    layers: [
                        {
                            id: 'L-H',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 650,
                            shapes: []
                        }
                    ]
                },
                {
                    id: 'gid-P',
                    name: 'P',
                    codepoints: [80],
                    layers: [
                        {
                            id: 'L-P',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 550,
                            shapes: [],
                            format_specific: {
                                'com.schriftgestalt.Glyphs.metricLeft': '=H'
                            }
                        }
                    ]
                }
            ]
        };

        // 1) Cloud seed: buildFontDepsIndex captures drawing-level metricLeft.
        const seedDeps = buildFontDepsIndex(fontJson);
        expect(seedDeps.edges['gid-P']).toEqual({ 'gid-H': 'metrics-key' });

        // 2) Live commit: recordChange → CloudPlugin listener → font-deps → sparse partition.
        const bridge = new PatchSyncEngine('main');
        bridge.initFromJson(fontJson);
        const snapshot = bridge.getFontJsonSnapshot();
        bridge.syncCloudOwnedProjection(applyCloudOwnedData(snapshot));
        const plugin = new CloudPlugin();
        window.patchSyncEngine = bridge;
        window.fontManager = { currentFont: { babelfontData: snapshot } };
        plugin._activeAssetId = 'asset-m35-deps';
        plugin._startTrackingActiveAssetSize('asset-m35-deps', bridge);

        try {
            snapshot.glyphs[2].layers[0].format_specific[
                'com.schriftgestalt.Glyphs.metricRight'
            ] = '=O';
            bridge.recordChange(
                ['glyphs', 'P', 'layers', 'L-P', 'format_specific'],
                'com.schriftgestalt.Glyphs.metricRight',
                undefined,
                '=O'
            );
            plugin.flushDeferredCatalogProjection();

            const liveDeps = readFontDepsIndex(bridge.depsDoc.getMap('deps'));
            expect(liveDeps.edges['gid-P']).toEqual({
                'gid-H': 'metrics-key',
                'gid-O': 'metrics-key'
            });

            const partition = planSparseHydration({
                catalogIds: ['gid-O', 'gid-H', 'gid-P'],
                seedIds: ['gid-P'],
                edges: liveDeps.edges,
                catalog: [
                    { glyphId: 'gid-O', name: 'O' },
                    { glyphId: 'gid-H', name: 'H' },
                    { glyphId: 'gid-P', name: 'P' }
                ]
            });
            expect(partition.workingIds).toContain('gid-P');
            expect(partition.hiddenIds).toEqual(
                expect.arrayContaining(['gid-H', 'gid-O'])
            );
        } finally {
            plugin._stopTrackingActiveAssetSize();
            bridge.destroy();
        }
    });

    test('#1544.1a: _seedPack throws CloudRefusalError immediately on terminal PACK_FRAME_TYPE.ERROR without retrying', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-m35-pack-refusal',
            websiteBaseUrl: 'https://example.test'
        });
        const errorBody = concatBytes([
            PACK_MAGIC,
            encodePackErrorFrame({
                error: 'journal unavailable',
                code: 'broken_journal',
                shardId: 'glyph:g1',
                status: 500
            })
        ]);
        const fetchMock = jest
            .fn()
            .mockResolvedValue(makeStreamResponse([errorBody]));
        global.fetch = fetchMock;

        const cursor = {
            completed: 0,
            total: 1,
            bytesCompleted: 0,
            bytesTotal: 10
        };
        await expect(
            adapter._seedPack(
                'tok',
                'https://rooms.example.test',
                [{ documentId: 'glyph:g1', bytes: makeYUpdate() }],
                1,
                undefined,
                cursor,
                undefined,
                4
            )
        ).rejects.toBeInstanceOf(CloudRefusalError);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('#1544.1b: _seedPack retries structured retryable PACK_FRAME_TYPE.ERROR even without regex keywords', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-m35-pack-retry',
            websiteBaseUrl: 'https://example.test'
        });
        const transientErrorBody = concatBytes([
            PACK_MAGIC,
            encodePackErrorFrame({
                error: 'room busy',
                code: 'spool_busy',
                retryable: true,
                status: 503,
                shardId: 'glyph:g1'
            })
        ]);
        const successBody = concatBytes([
            PACK_MAGIC,
            encodePackReceiptFrame('glyph:g1', {
                shardId: 'glyph:g1',
                checkpointObjectKey: 'k1',
                checkpointSha256: 'abc',
                checkpointByteLength: 10,
                checkpointLogId: 1
            }),
            encodePackFrame({
                type: PACK_FRAME_TYPE.END,
                shardId: '',
                count: 1
            })
        ]);
        const fetchMock = jest
            .fn()
            .mockResolvedValueOnce(makeStreamResponse([transientErrorBody]))
            .mockResolvedValueOnce(makeStreamResponse([successBody]));
        global.fetch = fetchMock;

        const cursor = {
            completed: 0,
            total: 1,
            bytesCompleted: 0,
            bytesTotal: 10
        };
        const rows = await adapter._seedPack(
            'tok',
            'https://rooms.example.test',
            [{ documentId: 'glyph:g1', bytes: makeYUpdate() }],
            1,
            undefined,
            cursor,
            undefined,
            2
        );
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(rows).toHaveLength(1);
    });

    test('#1544.1c: _seedOneShard preserves CloudRoomHttpError on final attempt', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-m35-seed-one',
            websiteBaseUrl: 'https://example.test'
        });
        const fetchMock = jest.fn().mockImplementation(() =>
            Promise.resolve(
                makeErrorResponse(503, {
                    code: 'state_unavailable',
                    retryable: true
                })
            )
        );
        global.fetch = fetchMock;

        const cursor = {
            completed: 0,
            total: 1,
            bytesCompleted: 0,
            bytesTotal: 10
        };
        await expect(
            adapter._seedOneShard(
                'tok',
                'https://rooms.example.test',
                { documentId: 'glyph:g1', bytes: makeYUpdate() },
                1,
                undefined,
                cursor
            )
        ).rejects.toBeInstanceOf(CloudRoomHttpError);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    test('#1544.2: _fetchRoomToken forwards connect abort signal and ignores 401/403 after disconnect()', async () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-m35-abort',
            websiteBaseUrl: 'https://example.test',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        let capturedSignal = null;
        let resolveFetch;
        global.fetch = jest.fn().mockImplementation((_url, init) => {
            capturedSignal = init.signal;
            return new Promise((resolve) => {
                resolveFetch = resolve;
            });
        });

        adapter._bumpConnectGeneration('test');
        const tokenPromise = adapter._fetchRoomToken();
        expect(capturedSignal).toBeTruthy();
        expect(capturedSignal.aborted).toBe(false);

        adapter.disconnect();
        expect(capturedSignal.aborted).toBe(true);

        const statusesAfterDisconnect = statuses.length;
        resolveFetch(makeErrorResponse(401, { error: 'unauthorized' }));
        await expect(tokenPromise).rejects.toThrow(/room-token request failed/);
        expect(adapter.getAccessSnapshot().accessRevoked).toBe(false);
        expect(statuses.length).toBe(statusesAfterDisconnect);
    });

    test('#1544.3: GitHubPlugin.load() clears rejected promise so subsequent calls retry and succeed', async () => {
        const plugin = new GitHubPlugin();
        let calls = 0;
        jest.spyOn(plugin, 'refresh').mockImplementation(async () => {
            calls += 1;
            if (calls === 1) {
                throw new Error('transient idb error');
            }
        });

        await expect(plugin.load()).rejects.toThrow('transient idb error');
        await expect(plugin.load()).resolves.toBeUndefined();
        expect(calls).toBe(2);
    });

    test('#1544.6: live glyph commits share a microtask-cached revision lookup', () => {
        const plugin = new CloudPlugin();
        const listGlyphRevisionTokens = jest.fn(() => [
            { glyphId: 'g1', revision: 'rev-1' },
            { glyphId: 'g2', revision: 'rev-2' }
        ]);
        const noteGlyphRevisionFetched = jest.fn();
        const bridge = {
            listGlyphRevisionTokens,
            noteGlyphRevisionFetched,
            glyphHasCatchUpRevision: jest.fn(() => true),
            getDocumentInstance: jest.fn(() => null)
        };
        plugin._activeAssetSizeBridge = bridge;
        plugin._liveSession = { hasSyncedLiveDocument: () => true };

        plugin._syncGlyphCatchUpFromCommittedChange([], {
            origin: 'remote',
            documentId: 'glyph:g1'
        });
        plugin._syncGlyphCatchUpFromCommittedChange([], {
            origin: 'remote',
            documentId: 'glyph:g2'
        });

        expect(listGlyphRevisionTokens).toHaveBeenCalledTimes(1);
        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith('g1', 'rev-1');
        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith('g2', 'rev-2');
    });

    test('#1544.7: github-client re-exports cloud-durable-wal bytesToBase64', () => {
        expect(githubBytesToBase64).toBe(walBytesToBase64);
    });
});
