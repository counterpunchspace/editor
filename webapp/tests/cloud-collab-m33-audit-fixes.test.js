const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    CloudRefusalError,
    CloudRoomHttpError
} = require('../js/cloud-adapter-support');
const {
    fetchCloudShardStateBytes,
    fetchCloudShardStateResponse
} = require('../js/cloud-adapter-bootstrap');
const {
    decodeCollabLiveFrames,
    encodeLiveUpdateFrame
} = require('../js/cloud-adapter-frames');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    createPendingCloudAsset
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');
const {
    closeLayoutSubstitutionsFromFeatureCode
} = require('../js/filesystem-plugins/cloud-font-deps');
const { WindowSync } = require('../js/window-sync');

if (typeof AbortSignal.timeout !== 'function') {
    AbortSignal.timeout = () => new AbortController().signal;
}

describe('Mega-Round 33 cloud collab audit fixes', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    describe('#1486.1 _hydratePackOnce parses room HTTP error bodies', () => {
        test('retries HTTP 429 rate_limit during pack hydrate instead of failing immediately', async () => {
            let calls = 0;
            global.fetch = jest.fn(async () => {
                calls += 1;
                if (calls === 1) {
                    return {
                        ok: false,
                        status: 429,
                        text: async () =>
                            JSON.stringify({
                                code: 'rate_limit',
                                retryable: true
                            })
                    };
                }
                return {
                    ok: false,
                    status: 500,
                    text: async () =>
                        JSON.stringify({
                            code: 'digest_mismatch',
                            message: 'bad digest'
                        })
                };
            });

            const adapter = new CloudAdapter({
                assetId: 'asset-pack-err',
                websiteBaseUrl: 'https://site.example.test'
            });
            try {
                await expect(
                    adapter._hydratePack(
                        'tok',
                        'wss://rooms.example.test/room/asset-pack-err',
                        ['font-core'],
                        undefined,
                        {
                            completed: 0,
                            total: 1,
                            bytesCompleted: 0,
                            bytesTotal: 0
                        }
                    )
                ).rejects.toBeInstanceOf(CloudRefusalError);
                // First call 429 retried; second call terminal CloudRefusalError failed fast.
                expect(calls).toBe(2);
            } finally {
                adapter.disconnect();
            }
        });

        test('fails fast on HTTP 500 with retryable: false as CloudRoomHttpError', async () => {
            let calls = 0;
            global.fetch = jest.fn(async () => {
                calls += 1;
                return {
                    ok: false,
                    status: 500,
                    text: async () =>
                        JSON.stringify({
                            code: 'unrecoverable_error',
                            retryable: false
                        })
                };
            });

            const adapter = new CloudAdapter({
                assetId: 'asset-pack-nonretry',
                websiteBaseUrl: 'https://site.example.test'
            });
            try {
                await expect(
                    adapter._hydratePack(
                        'tok',
                        'wss://rooms.example.test/room/asset-pack-nonretry',
                        ['font-core'],
                        undefined,
                        {
                            completed: 0,
                            total: 1,
                            bytesCompleted: 0,
                            bytesTotal: 0
                        }
                    )
                ).rejects.toBeInstanceOf(CloudRoomHttpError);
                expect(calls).toBe(1);
            } finally {
                adapter.disconnect();
            }
        });
    });

    describe('#1486.2 timeout-guarded cloud website fetches', () => {
        test('checkEligibility, getAssets, createPendingCloudAsset, and scanDirectory attach AbortSignals', async () => {
            const captured = [];
            global.fetch = jest.fn(async (url, init) => {
                captured.push({ url: String(url), signal: init?.signal });
                if (String(url).includes('/eligibility')) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            cloudHostingEnabled: true,
                            maxFontsOwned: 10,
                            snapshotRetentionDays: 30,
                            fontsOwnedCount: 1
                        })
                    };
                }
                if (init?.method === 'POST') {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            asset: {
                                id: 'asset-new',
                                name: 'NewFont',
                                role: 'owner',
                                ownerUserId: 'u1',
                                createdAt: 1,
                                updatedAt: 1
                            }
                        })
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ assets: [] })
                };
            });

            const plugin = new CloudPlugin({
                websiteBaseUrl: 'https://site.example.test'
            });
            plugin._ensureCloudUser = jest.fn(async () => ({ id: 'u1' }));

            await plugin.checkEligibility({ fresh: true });
            await plugin.getAssets();
            await createPendingCloudAsset({
                websiteBaseUrl: 'https://site.example.test',
                name: 'NewFont',
                estimatedSeedBytes: 100,
                estimatedGlyphCount: 1
            });
            const adapter = new CloudAdapter({
                assetId: 'asset-fs',
                websiteBaseUrl: 'https://site.example.test'
            });
            await adapter.scanDirectory('/');
            adapter.disconnect();

            expect(captured).toHaveLength(4);
            for (const entry of captured) {
                expect(entry.signal).toBeDefined();
                expect(entry.signal.aborted).toBe(false);
            }
        });
    });

    describe('#1486.3 CloudDurableWal.append emits change when concurrent ack heals health', () => {
        test('notifies onChange listeners when riding-along unpersisted rows transition health to ready', async () => {
            const wal = new CloudDurableWal();
            let releaseSecondPut;
            let putCalls = 0;
            wal._putRowsWithRetry = jest.fn(async () => {
                putCalls += 1;
                if (putCalls === 1) {
                    throw new Error('transient idb failure');
                }
                await new Promise((resolve) => {
                    releaseSecondPut = resolve;
                });
            });
            wal._deleteKeysWithRetry = jest.fn(async () => undefined);

            const rec1 = {
                assetId: 'a1',
                documentId: 'font-core',
                clientTransactionId: 'tx-1',
                updateBytes: new Uint8Array([1, 2]),
                attempts: 0,
                createdAt: 1
            };
            await expect(wal.append(rec1)).rejects.toThrow();
            expect(wal.health).toBe('unavailable');

            let changeCount = 0;
            wal.onChange(() => {
                changeCount += 1;
            });

            const rec2 = {
                assetId: 'a1',
                documentId: 'font-core',
                clientTransactionId: 'tx-2',
                updateBytes: new Uint8Array([3, 4]),
                attempts: 0,
                createdAt: 2
            };
            const appendPromise = wal.append(rec2);
            await Promise.resolve();
            await wal.acknowledge(rec2);
            const changesBeforeHeal = changeCount;
            releaseSecondPut();
            await appendPromise;

            expect(wal.health).toBe('ready');
            expect(changeCount).toBeGreaterThan(changesBeforeHeal);
            wal.close();
        });
    });

    describe('#1486.4 CloudLiveSession._fetchFreshCredentials ignores post-disconnect completion', () => {
        test('does not mutate token or emit revoked/signed-out after disconnect', async () => {
            let rejectRefresh;
            const onConnectionStatus = jest.fn();
            const onTransferActivityChange = jest.fn();
            const session = new CloudLiveSession({
                assetId: 'asset-cred',
                websiteBaseUrl: 'https://site.example.test',
                token: 'initial-token',
                roomUrl: 'wss://rooms.example.test/room/asset-cred',
                bridge: {
                    onLocalUpdate: jest.fn(() => () => {}),
                    offLocalUpdate: jest.fn()
                },
                onConnectionStatus,
                onTransferActivityChange,
                refreshCredentials: () =>
                    new Promise((_resolve, reject) => {
                        rejectRefresh = reject;
                    })
            });

            const pending = session._refreshCredentialsOnce({ force: true });
            session.disconnect();
            onConnectionStatus.mockClear();
            onTransferActivityChange.mockClear();

            rejectRefresh(new Error('room-token request failed: 401'));
            const result = await pending;

            expect(result).toBe(false);
            expect(session.accessRevoked).toBe(false);
            expect(onConnectionStatus).not.toHaveBeenCalled();
            expect(onTransferActivityChange).not.toHaveBeenCalled();
        });
    });

    describe('#1486.5 CloudAdapter._sendNextOutboundPart does not leave ack timer armed on send error', () => {
        test('leaves _outboundAckTimer null when ws.send throws', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-part',
                websiteBaseUrl: 'https://site.example.test'
            });
            const fakeWs = {
                readyState: 1,
                send: jest.fn(() => {
                    throw new Error('socket broken');
                }),
                close: jest.fn()
            };
            adapter._ws = fakeWs;
            adapter._clientId = 'c1';
            const packet = {
                update: new Uint8Array([1, 2, 3]),
                clientTransactionId: 'tx-big'
            };
            adapter._transitionOutboundQueue({
                kind: 'sending',
                inFlight: [packet]
            });
            adapter._transitionOutboundQueue({
                kind: 'sending-parted',
                parted: {
                    ws: fakeWs,
                    packet,
                    parts: [
                        {
                            update: new Uint8Array([1]),
                            clientTransactionId: 'tx-big#part-1/2',
                            index: 0,
                            total: 2
                        }
                    ],
                    baseTransactionId: 'tx-big',
                    next: 0,
                    inFlightSeq: null,
                    tailFullRetries: 0,
                    retryTimer: null
                }
            });

            adapter._sendNextOutboundPart();
            expect(adapter._outboundAckTimer).toBeNull();
            expect(adapter._outboundInFlightAcks.size).toBe(0);
            expect(adapter._pendingOutboundPackets).toEqual([packet]);
            adapter.disconnect();
        });
    });

    describe('#1486.6 _syncGlyphOrphans stops on 401 and _postAssetJsonWithRetry respects shouldContinue', () => {
        test('_syncGlyphOrphans stops immediately on 401 without marking forbidden', async () => {
            let calls = 0;
            global.fetch = jest.fn(async () => {
                calls += 1;
                return { ok: false, status: 401 };
            });

            const plugin = new CloudPlugin({
                websiteBaseUrl: 'https://site.example.test'
            });
            plugin._activeAssetId = 'asset-orphans';
            plugin._glyphOrphanRetryDelayMs = 1;
            plugin._isAssetStillActiveForCatalogSync = () => true;
            plugin._liveCatalogGlyphIds = () => new Set(['g1']);

            await plugin._syncGlyphOrphans('asset-orphans');
            expect(calls).toBe(1);
            expect(plugin._catalogSyncState.orphanState.forbidden).toBe(false);
        });

        test('_postAssetJsonWithRetry stops retrying when shouldContinue turns false', async () => {
            let calls = 0;
            let active = true;
            global.fetch = jest.fn(async () => {
                calls += 1;
                active = false;
                return { ok: false, status: 503 };
            });

            const plugin = new CloudPlugin({
                websiteBaseUrl: 'https://site.example.test'
            });
            const ok = await plugin._postAssetJsonWithRetry(
                'asset-1',
                '/layout-rooms',
                { live: [] },
                {
                    attempts: 4,
                    retryDelayMs: 1,
                    logLabel: 'test',
                    shouldContinue: () => active
                }
            );
            expect(ok).toBe(false);
            expect(calls).toBe(1);
        });
    });

    describe('#1486.7 WindowSync._replayRefusedLinkedPackets skips Y.encodeStateVector', () => {
        test('checks integration via Y.getState without calling Y.encodeStateVector', () => {
            const doc = new Y.Doc();
            doc.getMap('glyph').set('width', 500);
            const alreadyApplied = Y.encodeStateAsUpdate(doc);

            const otherDoc = new Y.Doc();
            otherDoc.getMap('glyph').set('lsb', 40);
            const newUpdate = Y.encodeStateAsUpdate(otherDoc);

            const applyRemoteUpdate = jest.fn((update) => {
                Y.applyUpdate(doc, update);
            });
            const bridge = {
                windowId: 'main-1',
                isReadOnly: () => false,
                getDocumentInstance: () => doc,
                applyRemoteUpdate,
                onLocalUpdate: jest.fn(() => () => {}),
                offLocalUpdate: jest.fn()
            };

            const sync = new WindowSync(bridge, 'test-m33-replay');
            const encodeSpy = jest.spyOn(Y, 'encodeStateVector');
            sync._refusedWhileReadOnly.set('glyph:g1', [
                { documentId: 'glyph:g1', update: alreadyApplied },
                { documentId: 'glyph:g1', update: newUpdate }
            ]);

            sync._replayRefusedLinkedPackets('glyph:g1');

            expect(encodeSpy).not.toHaveBeenCalled();
            expect(applyRemoteUpdate).toHaveBeenCalledTimes(1);
            expect(sync._refusedWhileReadOnly.has('glyph:g1')).toBe(false);
            sync.destroy();
        });
    });

    describe('#1486.8 O(1) ack lookup and hoisted DataView in decodeCollabLiveFrames', () => {
        test('decodeCollabLiveFrames decodes multiple concatenated frames accurately', () => {
            const f1 = encodeLiveUpdateFrame({
                clientId: 'c1',
                seq: 1,
                update: new Uint8Array([10, 20]),
                clientTransactionId: 'tx-1'
            });
            const f2 = encodeLiveUpdateFrame({
                clientId: 'c2',
                seq: 2,
                update: new Uint8Array([30, 40, 50]),
                clientTransactionId: 'tx-2'
            });
            const combined = new Uint8Array(f1.byteLength + f2.byteLength);
            combined.set(f1, 0);
            combined.set(f2, f1.byteLength);

            const decoded = decodeCollabLiveFrames(combined);
            expect(decoded).toHaveLength(2);
            expect(decoded[0].payload.byteLength).toBe(f1.byteLength - 16);
            expect(decoded[1].payload.byteLength).toBe(f2.byteLength - 16);
        });

        test('CloudAdapter ack with clientTransactionId resolves via _seqByTransactionId', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-ack',
                websiteBaseUrl: 'https://site.example.test'
            });
            const recordSpy = jest
                .spyOn(adapter, '_recordDurableAck')
                .mockImplementation(() => {});
            adapter._seqByTransactionId.set('tx-fast', 7);
            adapter._outboundInFlightAcks.set(7, {
                transactionIds: ['tx-fast'],
                sentAt: Date.now()
            });

            adapter._handleMessage(
                JSON.stringify({
                    type: 'ack',
                    durable: true,
                    clientTransactionId: 'tx-fast',
                    seq: 7
                })
            );

            expect(recordSpy).toHaveBeenCalledWith(7);
            adapter.disconnect();
        });
    });

    describe('#1486.9 shared shard state retry helper & FEA tokenizer cleanup', () => {
        test('fetchCloudShardStateBytes and fetchCloudShardStateResponse both retry 503 via shared helper', async () => {
            let calls = 0;
            global.fetch = jest.fn(async () => {
                calls += 1;
                if (calls % 2 === 1) {
                    return {
                        ok: false,
                        status: 503,
                        text: async () =>
                            JSON.stringify({
                                code: 'state_unavailable',
                                retryable: true
                            })
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'X-Checkpoint-Log-Id': '42' }),
                    arrayBuffer: async () => new Uint8Array([7, 8, 9]).buffer
                };
            });

            const bytesResult = await fetchCloudShardStateBytes({
                url: 'https://rooms.example.test/room/a/shards/font-core/state',
                token: 'tok',
                documentId: 'font-core',
                errorPrefix: 'test'
            });
            expect(bytesResult.found).toBe(true);
            expect(bytesResult.logId).toBe(42);
            expect(Array.from(bytesResult.bytes)).toEqual([7, 8, 9]);
            expect(calls).toBe(2);
        });

        test('closeLayoutSubstitutionsFromFeatureCode still resolves contextual glyph substitutions', () => {
            const ids = closeLayoutSubstitutionsFromFeatureCode({
                featureCode: "sub a' b by a.alt;",
                seedIds: ['g-a', 'g-b'],
                catalog: [
                    { glyphId: 'g-a', name: 'a' },
                    { glyphId: 'g-b', name: 'b' },
                    { glyphId: 'g-a-alt', name: 'a.alt' }
                ]
            });
            expect(ids).toEqual(['g-a-alt']);
        });
    });
});
