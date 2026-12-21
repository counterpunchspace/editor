const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    CloudRefusalError,
    CloudProtocolError,
    assertAndAssembleContiguousTailFrames,
    loadedDocumentLogCursor,
    resetGlyphLogCursors
} = require('../js/cloud-adapter-support');
const {
    createTailChunkAssembler,
    CollabFrameError
} = require('../js/cloud-adapter-frames');
const {
    glyphIdsFromRevisionEntries,
    glyphIdsFromCatalogEntries
} = require('../js/filesystem-plugins/cloud-document-set');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');
const {
    cloudPluginSaveAsMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-save-as');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    catalogGlyphNameFromCommittedEntry,
    deletedGlyphIdsFromCommittedEntries,
    depsGlyphNamesFromCommittedEntries,
    pathFromCommittedEntry
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');

if (typeof AbortSignal.timeout !== 'function') {
    AbortSignal.timeout = () => new AbortController().signal;
}

function makeFakeJwt(expMs) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(
        JSON.stringify({ role: 'owner', exp: expMs })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

function makeChunkPayload(chunkIndex, totalChunks, transactionId, bodyBytes) {
    const txnBytes = new TextEncoder().encode(transactionId);
    const out = new Uint8Array(12 + txnBytes.length + bodyBytes.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, chunkIndex, false);
    view.setUint32(4, totalChunks, false);
    view.setUint32(8, txnBytes.length, false);
    out.set(txnBytes, 12);
    out.set(bodyBytes, 12 + txnBytes.length);
    return out;
}

describe('Mega-Round 26 cloud collab audit fixes', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.useRealTimers();
        resetGlyphLogCursors();
    });

    describe('#1319.1 WAL load retry deduplication and recovery replay', () => {
        test('deduplicates retry timers on repeated WAL load failures and replays recovered rows on success', async () => {
            jest.useFakeTimers();
            const bridge = {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            };
            const session = new CloudLiveSession({
                assetId: 'asset-wal-retry',
                websiteBaseUrl: 'https://site.test',
                token: makeFakeJwt(Date.now() + 600_000),
                roomUrl: 'wss://rooms.test/room/asset-wal-retry',
                bridge
            });

            let loadCalls = 0;
            let loaded = false;
            const noteOutboundWalReady = jest.fn();
            session._transportStates.set('font-core', {
                kind: 'socket',
                adapter: {
                    noteOutboundWalReady,
                    disconnect: jest.fn()
                }
            });
            const replaySpy = jest
                .spyOn(session, '_replayPendingHttpWal')
                .mockResolvedValue(undefined);
            const emitSpy = jest
                .spyOn(session, '_emitPendingSyncCount')
                .mockImplementation(() => {});

            session._transitionWalLoad({ kind: 'idle' });
            session._wal.load = jest.fn(async () => {
                loadCalls += 1;
                if (loadCalls <= 2) {
                    throw new Error('IDB temporarily blocked');
                }
                loaded = true;
                return [];
            });
            Object.defineProperty(session._wal, 'isLoaded', {
                get: () => loaded
            });
            Object.defineProperty(session._wal, 'pendingCount', {
                get: () => (loaded ? 2 : 0)
            });

            // Two consecutive failures should schedule only one retry timer.
            await session._ensureWalLoaded();
            const firstTimer =
                session.walLoadState.kind === 'retry-scheduled'
                    ? session.walLoadState.timer
                    : session.walLoadState.kind === 'loading'
                      ? session.walLoadState.retryTimer
                      : null;
            expect(firstTimer).not.toBeNull();

            await session._ensureWalLoaded();
            expect(
                session.walLoadState.kind === 'retry-scheduled'
                    ? session.walLoadState.timer
                    : session.walLoadState.kind === 'loading'
                      ? session.walLoadState.retryTimer
                      : null
            ).toBe(firstTimer);
            expect(loadCalls).toBe(2);

            // Firing the single retry timer succeeds and triggers replay + adapter wake.
            await jest.advanceTimersByTimeAsync(2_000);
            expect(loadCalls).toBe(3);
            expect(
                session.walLoadState.kind === 'retry-scheduled'
                    ? session.walLoadState.timer
                    : session.walLoadState.kind === 'loading'
                      ? session.walLoadState.retryTimer
                      : null
            ).toBeNull();
            expect(emitSpy).toHaveBeenCalled();
            expect(noteOutboundWalReady).toHaveBeenCalledTimes(1);
            expect(replaySpy).toHaveBeenCalledWith({
                includeLiveAdapters: false
            });

            session.disconnect();
        });
    });

    describe('#1319.2 saveAs token refresh and seeded shard log cursors', () => {
        test('refreshes near-expiry token before _attachLiveSession and records seeded shard cursors', async () => {
            const docA = new Y.Doc();
            const docCore = new Y.Doc();
            const bridge = {
                getFontJsonSnapshot: () => ({
                    glyphs: [{ name: 'A', id: 'g1', layers: [] }]
                }),
                encodeDocumentSetForSeed: () => [
                    { documentId: 'font-core', bytes: new Uint8Array([0, 0]) },
                    { documentId: 'font-deps', bytes: new Uint8Array([0, 0]) },
                    { documentId: 'glyph:g1', bytes: new Uint8Array([0, 0]) }
                ],
                getDocumentInstance: (id) =>
                    id === 'glyph:g1'
                        ? docA
                        : id === 'font-core'
                          ? docCore
                          : null
            };
            const prevBridge = window.patchSyncEngine;
            window.patchSyncEngine = bridge;

            const staleToken = makeFakeJwt(Date.now() + 30_000);
            const freshToken = makeFakeJwt(Date.now() + 900_000);
            let tokenFetchCount = 0;

            const host = {
                _websiteBaseUrl: 'https://site.test',
                _eligibility: { ok: true },
                _activeAssetId: null,
                _ensureCloudUser: jest.fn(async () => ({ id: 'u1' })),
                prepareToSeed: jest.fn(async () => {}),
                _consumePreparedSeed: jest.fn(() => null),
                _ensureCloudSizePolicy: jest.fn(async () => ({
                    maxCloudAssetBytes: 100 * 1024 * 1024
                })),
                _warnBeforeNearLimitCloudSave: jest.fn(),
                _fetchRoomToken: jest.fn(async () => {
                    tokenFetchCount += 1;
                    return {
                        token: tokenFetchCount === 1 ? staleToken : freshToken,
                        roomUrl: 'wss://rooms.test/room/asset-save-as'
                    };
                }),
                _disconnectCurrent: jest.fn(),
                _abortPendingAsset: jest.fn(async () => {}),
                _attachLiveSession: jest.fn(async () => {}),
                _finalizePendingAsset: jest.fn(async () => {}),
                _cacheAssetRole: jest.fn(),
                _fetchAssetLimits: jest.fn(async () => null),
                _finalizeCurrentFontAsSavedCloudAsset: jest.fn()
            };

            global.fetch = jest.fn(async (url) => {
                if (String(url).endsWith('/api/cloud/assets')) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            asset: { id: 'asset-save-as', role: 'owner' }
                        })
                    };
                }
                return { ok: true, status: 200, json: async () => ({}) };
            });

            const seedSpy = jest
                .spyOn(CloudAdapter.prototype, 'seedDocumentSet')
                .mockResolvedValue({
                    coreCheckpointLogId: 7,
                    attestations: [
                        {
                            shardId: 'font-core',
                            checkpointObjectKey: 'k-core',
                            checkpointSha256: 'sha-core',
                            checkpointByteLength: 2,
                            checkpointLogId: 7
                        },
                        {
                            shardId: 'glyph:g1',
                            checkpointObjectKey: 'k-g1',
                            checkpointSha256: 'sha-g1',
                            checkpointByteLength: 2,
                            checkpointLogId: 12
                        }
                    ]
                });

            try {
                const assetId = await cloudPluginSaveAsMethods.saveAs.call(
                    host,
                    'MyFont'
                );
                expect(assetId).toBe('asset-save-as');
                expect(host._fetchRoomToken).toHaveBeenCalledTimes(2);
                expect(host._attachLiveSession).toHaveBeenCalledWith(
                    expect.objectContaining({ token: freshToken })
                );
                expect(loadedDocumentLogCursor(bridge, 'glyph:g1')).toBe(12);
                expect(loadedDocumentLogCursor(bridge, 'font-core')).toBe(7);
            } finally {
                seedSpy.mockRestore();
                window.patchSyncEngine = prevBridge;
                docA.destroy();
                docCore.destroy();
            }
        });
    });

    describe('#1319.3 getPathSegments for escaped dotted glyph IDs', () => {
        test('preserves escaped dots in glyphRevisions and glyphCatalog paths', () => {
            expect(
                glyphIdsFromRevisionEntries([
                    { path: 'glyphRevisions.a\\.sc' },
                    { path: '.glyphRevisions.fourFarsi-ar\\.locl' }
                ])
            ).toEqual(['a.sc', 'fourFarsi-ar.locl']);

            expect(
                glyphIdsFromCatalogEntries([{ path: 'glyphCatalog.a\\.sc' }])
            ).toEqual(['a.sc']);
        });

        test('hasCoreGlyphTopologyEntry recognizes topology roots via getPathSegments', () => {
            const catchUpFromCore = jest.fn();
            const host = {
                _liveSession: null,
                _activeAssetId: 'a1',
                _activeAssetSizeBridge: null,
                _seenGlyphRevisions: new Map(),
                _glyphRevisionSnapshotReady: true,
                _catchUpFromCoreRevisionMap: catchUpFromCore,
                _enqueueGlyphCatchUp: jest.fn()
            };
            cloudPluginCatchUpMethods._syncGlyphCatchUpFromCommittedChange.call(
                host,
                [{ path: 'glyphOrder' }],
                { origin: 'remote', documentId: 'font-core' }
            );
            expect(catchUpFromCore).toHaveBeenCalledTimes(1);
        });
    });

    describe('#1319.4 _bootstrapFromR2 refusal handling and header parsing', () => {
        test('throws CloudRefusalError on 500 broken_journal', async () => {
            global.fetch = jest.fn(async () => ({
                ok: false,
                status: 500,
                headers: new Headers(),
                text: async () =>
                    JSON.stringify({
                        code: 'broken_journal',
                        message: 'journal corrupted'
                    })
            }));

            const adapter = new CloudAdapter({
                assetId: 'a1',
                websiteBaseUrl: 'https://site.test',
                documentId: 'font-core'
            });
            await expect(
                adapter._bootstrapFromR2(
                    'tok',
                    'wss://rooms.test/room/a1/shards/font-core'
                )
            ).rejects.toBeInstanceOf(CloudRefusalError);
            adapter.disconnect();
        });

        test('retries transient 503 state_unavailable and parses valid/invalid checkpoint log id headers', async () => {
            let calls = 0;
            global.fetch = jest.fn(async () => {
                calls += 1;
                if (calls === 1) {
                    return {
                        ok: false,
                        status: 503,
                        headers: new Headers(),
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
                    headers: new Headers({
                        'X-Checkpoint-Log-Id': 'not-a-num'
                    }),
                    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
                };
            });

            const adapter = new CloudAdapter({
                assetId: 'a1',
                websiteBaseUrl: 'https://site.test',
                documentId: 'font-core'
            });
            await adapter._bootstrapFromR2(
                'tok',
                'wss://rooms.test/room/a1/shards/font-core'
            );
            expect(calls).toBe(2);
            expect(adapter._checkpointLogId).toBeNull();
            adapter.disconnect();
        });
    });

    describe('#1319.5 bounded fetch timeouts on layout poll and CloudPlugin background posts', () => {
        test('CloudPlugin._fetchAssetLimits and _postAssetJsonWithRetry attach AbortSignals', async () => {
            const signals = [];
            global.fetch = jest.fn(async (_url, init) => {
                signals.push(init?.signal);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ maxGlyphsPerFont: 1000 })
                };
            });

            const plugin = new CloudPlugin('https://site.test');
            await plugin._fetchAssetLimits('asset-1');
            await plugin._postAssetJsonWithRetry(
                'asset-1',
                '/glyph-orphans',
                { live: ['g1'] },
                { attempts: 1, retryDelayMs: 10, logLabel: 'test' }
            );
            expect(signals).toHaveLength(2);
            expect(signals[0]).toBeDefined();
            expect(signals[1]).toBeDefined();
        });

        test('waitForLayoutRoomsStored attaches a timeout-wrapped AbortSignal', async () => {
            let capturedSignal;
            global.fetch = jest.fn(async (_url, init) => {
                capturedSignal = init?.signal;
                return {
                    ok: true,
                    status: 200,
                    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
                };
            });

            const bridge = {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                layoutDocumentIds: () => ['features'],
                encodeDocumentState: () => new Uint8Array([1, 2, 3])
            };
            const session = new CloudLiveSession({
                assetId: 'asset-layout-timeout',
                websiteBaseUrl: 'https://site.test',
                token: 'tok',
                roomUrl: 'wss://rooms.test/room/asset-layout-timeout',
                bridge
            });
            await session.waitForLayoutRoomsStored(5_000);
            expect(capturedSignal).toBeDefined();
            expect(capturedSignal).not.toBe(session._abortSignal);
            session.disconnect();
        });
    });

    describe('#1319.6 conflicting totalChunks validation in tail frames', () => {
        test('assertAndAssembleContiguousTailFrames and assembleTailTransactionsFromFrames reject mismatched totalChunks', () => {
            const frames = [
                {
                    type: 2,
                    logId: 1,
                    payload: makeChunkPayload(
                        0,
                        2,
                        'tx-1',
                        new Uint8Array([10])
                    )
                },
                {
                    type: 2,
                    logId: 2,
                    payload: makeChunkPayload(
                        2,
                        3,
                        'tx-1',
                        new Uint8Array([20])
                    )
                }
            ];
            expect(() =>
                assertAndAssembleContiguousTailFrames('font-core', frames, 0, 2)
            ).toThrow(CloudProtocolError);
            expect(() => {
                const assembler = createTailChunkAssembler({ assemble: true });
                for (const frame of frames) assembler.push(frame);
                assembler.assertComplete();
            }).toThrow(CollabFrameError);
        });
    });

    describe('#1319.7 pre-parsed paths in catalog/deps helpers', () => {
        test('helpers produce identical results with pre-parsed paths', () => {
            const entries = [
                {
                    op: 'replace',
                    path: 'glyphs.A:layers.m0:shapes.0.reference',
                    newValue: 'B'
                },
                {
                    op: 'remove',
                    path: 'glyphs.C:'
                }
            ];
            const parsed = entries.map(pathFromCommittedEntry);
            expect(
                catalogGlyphNameFromCommittedEntry(entries[0], parsed[0])
            ).toBe(catalogGlyphNameFromCommittedEntry(entries[0]));
            expect(depsGlyphNamesFromCommittedEntries(entries, parsed)).toEqual(
                depsGlyphNamesFromCommittedEntries(entries)
            );
            const fontJson = {
                glyphs: [{ name: 'C', id: 'g-c' }]
            };
            expect(
                deletedGlyphIdsFromCommittedEntries(
                    entries,
                    fontJson,
                    undefined,
                    parsed
                )
            ).toEqual(deletedGlyphIdsFromCommittedEntries(entries, fontJson));
        });
    });

    describe('CT-111: linked-window glyph rename catalog projection', () => {
        test('resolves new glyph name from replayNewValue or glyphRenames when newValue is stripped', () => {
            expect(
                catalogGlyphNameFromCommittedEntry({
                    path: 'glyphs.fuzz.old:name',
                    newValue: undefined,
                    replayNewValue: 'fuzz.new'
                })
            ).toBe('fuzz.new');
            expect(
                catalogGlyphNameFromCommittedEntry({
                    path: 'glyphs.fuzz.old:name',
                    newValue: undefined,
                    replayNewValue: undefined,
                    glyphRenames: [
                        { oldName: 'fuzz.old', newName: 'fuzz.renamed' }
                    ]
                })
            ).toBe('fuzz.renamed');
        });
    });
});
