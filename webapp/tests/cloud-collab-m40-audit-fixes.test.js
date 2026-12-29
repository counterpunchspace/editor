/**
 * Targeted regression tests for Mega-Round 40 cloud-collab audit items
 * (#1873.1–#1873.8 + #1877.3 confirmed prod bug).
 */

const { CloudAdapter } = require('../js/cloud-adapter');
const { sendableOutboxPrefix } = require('../js/cloud-adapter-outbox');
const { ROOM_TOKEN_REUSE_MIN_TTL_MS } = require('../js/cloud-adapter-support');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    PACK_FRAME_TYPE,
    encodePackBody,
    encodePackFrame
} = require('../js/filesystem-plugins/cloud-shard-pack');

function makeJwtToken(payload) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
}

function makeEnvelope(txId = 'tx-1') {
    return {
        transactionId: txId,
        timestamp: Date.now(),
        summary: 'Edit glyph',
        label: 'Edit',
        source: 'canvas',
        windowId: 'win-1',
        metadata: {
            historyItemId: txId,
            historyAction: 'commit',
            undoScope: 'glyph',
            changedGlyphNames: ['a'],
            changedLayerIds: ['M1'],
            workerReplayTargets: []
        },
        changes: []
    };
}

describe('Mega-Round 40 cloud-collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('#1873.1: openAsset schedules retry after _disconnectCurrent bumps _openGeneration', () => {
        test('schedules retry when _fetchRoomToken fails with network error after _disconnectCurrent', async () => {
            const plugin = new CloudPlugin();
            plugin._ensureCloudUser = jest
                .fn()
                .mockResolvedValue({ id: 'u1', email: 'a@b.com' });
            plugin._ensureCloudSizePolicy = jest.fn().mockResolvedValue(null);
            plugin._fetchAssetLimits = jest.fn().mockResolvedValue(null);
            plugin._fetchRoomToken = jest
                .fn()
                .mockRejectedValue(new TypeError('Failed to fetch'));
            const scheduleSpy = jest
                .spyOn(plugin, '_scheduleOpenRetry')
                .mockImplementation(() => {});

            await expect(plugin.openAsset('asset-net-fail')).rejects.toThrow(
                'Failed to fetch'
            );
            expect(scheduleSpy).toHaveBeenCalledTimes(1);
            expect(scheduleSpy).toHaveBeenCalledWith('asset-net-fail');
            plugin._cancelOpenRetry();
        });

        test('suppresses retry if a newer openAsset supersedes the failing one', async () => {
            const plugin = new CloudPlugin();
            plugin._ensureCloudUser = jest
                .fn()
                .mockResolvedValue({ id: 'u1', email: 'a@b.com' });
            plugin._ensureCloudSizePolicy = jest.fn().mockResolvedValue(null);
            plugin._fetchAssetLimits = jest.fn().mockResolvedValue(null);
            plugin._fetchRoomToken = jest.fn().mockImplementation(async () => {
                // Simulate a superseding open bumping _openAssetState.generation while in flight.
                plugin._openAssetState.generation += 1;
                throw new TypeError('Failed to fetch');
            });
            const scheduleSpy = jest
                .spyOn(plugin, '_scheduleOpenRetry')
                .mockImplementation(() => {});

            await expect(plugin.openAsset('asset-superseded')).rejects.toThrow(
                'Failed to fetch'
            );
            expect(scheduleSpy).not.toHaveBeenCalled();
            plugin._cancelOpenRetry();
        });
    });

    describe('#1873.2: _staleAccessPending survives transient refreshCredentials failure', () => {
        test('retains force: true across a failed refresh and clears it after refresh succeeds', async () => {
            const validToken = makeJwtToken({
                role: 'editor',
                exp: Date.now() + 600_000
            });
            const refreshedToken = makeJwtToken({
                role: 'editor',
                exp: Date.now() + 900_000
            });
            const refreshCalls = [];
            let attempt = 0;
            const adapter = new CloudAdapter({
                assetId: 'asset-stale',
                documentId: 'font-core',
                refreshCredentials: async (opts) => {
                    refreshCalls.push(opts);
                    attempt += 1;
                    if (attempt === 1) {
                        throw new Error('503 temporary refresh outage');
                    }
                    return {
                        token: refreshedToken,
                        roomUrl: 'wss://rooms.example.test/room/asset-stale'
                    };
                }
            });
            adapter._bridge = {};
            adapter._directConnection = {
                token: validToken,
                roomUrl: 'wss://rooms.example.test/room/asset-stale'
            };
            adapter._setStaleAccessPending(true);
            adapter._connectWithCredentials = jest
                .fn()
                .mockResolvedValue(undefined);

            // First reconnect: refreshCredentials throws transient error with unexpired token.
            await adapter._reconnectDirectConnection();
            expect(refreshCalls[0]).toEqual(
                expect.objectContaining({ force: true })
            );
            expect(adapter.isStaleAccessPending).toBe(true);

            // Even if _lastClose was overwritten by an unrelated close reason, force stays true.
            adapter._lastClose = { code: 1006, reason: 'network-drop' };
            await adapter._reconnectDirectConnection();
            expect(refreshCalls[1]).toEqual(
                expect.objectContaining({ force: true })
            );
            expect(adapter.isStaleAccessPending).toBe(false);
            expect(adapter._directConnection.token).toBe(refreshedToken);

            adapter.disconnect();
        });
    });

    describe('#1873.3: _disconnectCurrent aborts in-backoff catalog/asset retry sleeps immediately', () => {
        test('_postAssetJsonWithRetry settles immediately on _disconnectCurrent during backoff', async () => {
            const plugin = new CloudPlugin();
            const originalFetch = global.fetch;
            global.fetch = jest.fn().mockResolvedValue({
                ok: false,
                status: 503,
                text: async () => 'unavailable'
            });
            try {
                const start = Date.now();
                const promise = plugin._postAssetJsonWithRetry(
                    'asset-backoff',
                    '/layout-rooms',
                    { live: [] },
                    {
                        attempts: 3,
                        retryDelayMs: 60_000,
                        logLabel: 'Layout room report'
                    }
                );
                // Let the first fetch fail and enter the 60s backoff sleep.
                await new Promise((resolve) => setTimeout(resolve, 20));
                plugin._disconnectCurrent();
                const result = await promise;
                expect(result).toBe(false);
                expect(Date.now() - start).toBeLessThan(2_000);
            } finally {
                global.fetch = originalFetch;
            }
        });
    });

    describe('#1873.4: sendableOutboxPrefix uses O(1) wal.getRecord without scanning WAL', () => {
        test('real CloudDurableWal checks getRecord and does not call transactionIdsFor', () => {
            const wal = new CloudDurableWal();
            const key = 'asset-1:font-core:tx-1';
            wal._records.set(key, {
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: 'tx-1',
                updateBytes: new Uint8Array([1, 2]),
                createdAt: 1,
                attempts: 0
            });
            const txIdsSpy = jest.spyOn(wal, 'transactionIdsFor');
            const getRecordSpy = jest.spyOn(wal, 'getRecord');
            const packets = [
                {
                    update: new Uint8Array([1, 2]),
                    collaborationMessage: makeEnvelope('tx-1'),
                    clientTransactionId: 'tx-1'
                },
                {
                    update: new Uint8Array([3, 4]),
                    collaborationMessage: makeEnvelope('tx-2'),
                    clientTransactionId: 'tx-2'
                }
            ];

            const prefix = sendableOutboxPrefix(
                wal,
                'asset-1',
                'font-core',
                packets
            );
            expect(prefix).toHaveLength(1);
            expect(prefix[0].clientTransactionId).toBe('tx-1');
            expect(txIdsSpy).not.toHaveBeenCalled();
            expect(getRecordSpy).toHaveBeenCalledTimes(2);
            wal.close();
        });

        test('falls back to transactionIdsFor when a mock WAL omits getRecord', () => {
            const mockWal = {
                transactionIdsFor: jest.fn(() => new Set(['tx-1'])),
                isHeldStaged: () => false
            };
            const packets = [
                {
                    update: new Uint8Array([1]),
                    collaborationMessage: makeEnvelope('tx-1'),
                    clientTransactionId: 'tx-1'
                }
            ];
            const prefix = sendableOutboxPrefix(
                mockWal,
                'asset-1',
                'font-core',
                packets
            );
            expect(prefix).toHaveLength(1);
            expect(mockWal.transactionIdsFor).toHaveBeenCalledWith('font-core');
        });
    });

    describe('#1873.5: incremental onGlyphRevisionFeed uses O(1) getGlyphRevisionToken', () => {
        test('does not call listGlyphRevisionTokens when bridge provides getGlyphRevisionToken', () => {
            const plugin = new CloudPlugin();
            let feedCallback = null;
            const listTokens = jest.fn(() => [
                { glyphId: 'g1', revision: 'rev-1' }
            ]);
            const getToken = jest.fn((id) =>
                id === 'g1' ? 'rev-2' : undefined
            );
            const bridge = {
                onCommittedChange: jest.fn(),
                offCommittedChange: jest.fn(),
                onCoreHydrated: jest.fn(),
                offCoreHydrated: jest.fn(),
                onGlyphRevisionFeed: jest.fn((cb) => {
                    feedCallback = cb;
                    return () => {};
                }),
                listGlyphRevisionTokens: listTokens,
                getGlyphRevisionToken: getToken,
                glyphHasCatchUpRevision: jest.fn(() => false),
                hasSparseWorkingSet: () => false,
                getEstimatedLiveEncodedBytes: () => 0
            };
            const enqueueSpy = jest
                .spyOn(plugin, '_enqueueGlyphCatchUp')
                .mockImplementation(() => {});

            plugin._startTrackingActiveAssetSize('asset-rev', bridge);
            plugin._glyphRevisionSnapshotReady = true;
            plugin._seenGlyphRevisions = new Map([['g1', 'rev-1']]);
            listTokens.mockClear();

            feedCallback(['g1'], { initial: false });

            expect(listTokens).not.toHaveBeenCalled();
            expect(getToken).toHaveBeenCalledWith('g1');
            expect(enqueueSpy).toHaveBeenCalledWith(
                ['g1'],
                { includeUnloaded: true },
                new Map([['g1', 'rev-2']])
            );
            plugin._disconnectCurrent();
        });
    });

    describe('#1873.6: _hydrateOverviewGlyphs skips listGlyphRevisionTokens when all resident glyphs are kept', () => {
        test('does not scan revision tokens when evictableIds is empty', async () => {
            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-sparse';
            const listTokens = jest.fn(() => [
                { glyphId: 'g1', revision: 'rev-1' }
            ]);
            const unloadSpy = jest.fn();
            const bridge = {
                refreshOwnedCatalogFromYDoc: jest.fn(),
                hasSparseWorkingSet: () => true,
                listSparseWorkingGlyphIds: () => ['g1'],
                replaceSparseWorkingGlyphIds: jest.fn(),
                listLiveGlyphDocumentIds: () => ['glyph:g1'],
                listGlyphRevisionTokens: listTokens,
                glyphHasCatchUpRevision: jest.fn(() => true),
                isDeletedGlyphDocument: () => false,
                isEmptyGlyphDocument: () => false,
                hasResidentGlyphDocument: () => true,
                beginDeferredAfterSync: jest.fn(),
                endDeferredAfterSync: jest.fn(),
                unloadCleanGlyphDocuments: unloadSpy,
                depsDoc: { getMap: () => new Map() },
                getFontJsonSnapshot: () => ({
                    glyphs: [{ id: 'g1', name: 'a', layers: [] }],
                    glyphCatalog: { g1: { glyphId: 'g1', name: 'a' } }
                })
            };
            const prevBridge = window.patchSyncEngine;
            window.patchSyncEngine = bridge;
            try {
                await plugin._hydrateOverviewGlyphs({
                    glyphNames: ['a'],
                    purpose: 'ui'
                });
                expect(unloadSpy).toHaveBeenCalled();
                expect(listTokens).not.toHaveBeenCalled();
            } finally {
                window.patchSyncEngine = prevBridge;
                plugin._disconnectCurrent();
            }
        });
    });

    describe('#1873.7: _hydratePackOnce shared stream reader cancels and preserves partial shards on mid-stream error', () => {
        test('cancels reader and keeps landed shard bytes in accumulated on stream failure', async () => {
            const adapter = new CloudAdapter({ assetId: 'asset-pack' });
            const shardFrame = encodePackFrame({
                type: PACK_FRAME_TYPE.SHARD,
                shardId: 'glyph:g1',
                payload: new Uint8Array([9, 8, 7])
            });
            const cancelSpy = jest.fn().mockResolvedValue(undefined);
            const releaseSpy = jest.fn();
            let reads = 0;
            const originalFetch = global.fetch;
            global.fetch = jest.fn().mockResolvedValue({
                ok: true,
                status: 200,
                headers: { get: () => 'application/octet-stream' },
                body: {
                    getReader() {
                        return {
                            read: async () => {
                                reads += 1;
                                if (reads === 1) {
                                    const receiptFrame = encodePackFrame({
                                        type: PACK_FRAME_TYPE.RECEIPT,
                                        shardId: 'glyph:g1',
                                        payload: Uint8Array.from(
                                            Buffer.from(
                                                JSON.stringify({
                                                    shardId: 'glyph:g1',
                                                    throughLogId: 1
                                                }),
                                                'utf8'
                                            )
                                        )
                                    });
                                    return {
                                        done: false,
                                        value: encodePackBody([
                                            shardFrame,
                                            receiptFrame
                                        ])
                                    };
                                }
                                throw new Error('mid-stream reset');
                            },
                            cancel: cancelSpy,
                            releaseLock: releaseSpy
                        };
                    }
                }
            });
            const accumulated = new Map();
            try {
                await expect(
                    adapter._hydratePackOnce(
                        'tok',
                        'https://rooms.example.test',
                        ['glyph:g1', 'glyph:g2'],
                        undefined,
                        {
                            completed: 0,
                            total: 2,
                            bytesCompleted: 0,
                            bytesTotal: 0
                        },
                        new Set(),
                        accumulated,
                        new Set()
                    )
                ).rejects.toThrow('mid-stream reset');
                expect(cancelSpy).toHaveBeenCalledTimes(1);
                expect(releaseSpy).toHaveBeenCalledTimes(1);
                expect(
                    Array.from(accumulated.get('glyph:g1')?.bytes || [])
                ).toEqual([9, 8, 7]);
            } finally {
                global.fetch = originalFetch;
                adapter.disconnect();
            }
        });
    });

    describe('#1873.8: isWebSocketOpen guards and ROOM_TOKEN_REUSE_MIN_TTL_MS', () => {
        test('exports ROOM_TOKEN_REUSE_MIN_TTL_MS = 120_000 and handles undefined global WebSocket', () => {
            expect(ROOM_TOKEN_REUSE_MIN_TTL_MS).toBe(120_000);
            const adapter = new CloudAdapter({
                assetId: 'asset-ws',
                documentId: 'font-core'
            });
            const send = jest.fn();
            adapter._ws = { readyState: 1, send, close: jest.fn() };
            const originalWebSocket = global.WebSocket;
            try {
                delete global.WebSocket;
                adapter._requestGlyphRevisions();
                expect(send).toHaveBeenCalledTimes(1);
            } finally {
                global.WebSocket = originalWebSocket;
                adapter.disconnect();
            }
        });
    });

    describe('#1877.3: HTTP 401 refresh returning downgraded viewer token calls keepUnsentEditsAfterWriteAccessLost', () => {
        test('keeps unsent edits and notifies onReadOnly/onWriteAccessLost instead of stalling _httpOutboxes', async () => {
            const editorToken = makeJwtToken({
                role: 'editor',
                exp: Date.now() - 60_000
            });
            const viewerToken = makeJwtToken({
                role: 'viewer',
                exp: Date.now() + 600_000
            });
            const onReadOnly = jest.fn();
            const onWriteAccessLost = jest.fn();
            const session = new CloudLiveSession({
                assetId: 'asset-downgrade',
                websiteBaseUrl: 'https://site.example.test',
                token: editorToken,
                roomUrl: 'https://rooms.example.test',
                bridge: {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn(),
                    encodeDocumentState: jest.fn()
                },
                refreshCredentials: async () => ({
                    token: viewerToken,
                    roomUrl: 'https://rooms.example.test'
                }),
                onReadOnly,
                onWriteAccessLost
            });
            session._wal._lifecycle.loaded = true;
            const walRecord = {
                assetId: 'asset-downgrade',
                documentId: 'glyph:g1',
                clientTransactionId: 'tx-downgrade',
                updateBytes: new Uint8Array([1, 2, 3]),
                collaborationMessage: makeEnvelope('tx-downgrade'),
                createdAt: Date.now(),
                attempts: 0
            };
            session._wal._records.set(
                'asset-downgrade:glyph:g1:tx-downgrade',
                walRecord
            );
            const outbox = {
                packets: [
                    {
                        update: new Uint8Array([1, 2, 3]),
                        collaborationMessage: makeEnvelope('tx-downgrade'),
                        clientTransactionId: 'tx-downgrade',
                        written: true,
                        envelopeFitted: true,
                        seq: 1,
                        walRecord
                    }
                ],
                phase: {
                    kind: 'sending',
                    attempts: 0,
                    refreshed: false,
                    lastRefreshedToken: null
                }
            };
            session._transportStates.set('glyph:g1', {
                kind: 'http',
                outbox: outbox
            });

            const originalFetch = global.fetch;
            global.fetch = jest.fn().mockResolvedValue({
                ok: false,
                status: 401,
                text: async () => JSON.stringify({ error: 'token expired' })
            });
            try {
                await session._publishHttpHead('glyph:g1', outbox);
                await session._writeAccessLostHandling;

                expect(onReadOnly).toHaveBeenCalled();
                expect(onWriteAccessLost).toHaveBeenCalledWith(1);
                expect(
                    [...session._transportStates.values()].filter((s) =>
                        session._outboxOfState(s)
                    ).length
                ).toBe(0);
                expect(session.readOnly).toBe(true);
            } finally {
                global.fetch = originalFetch;
                session.destroy();
            }
        });
    });

    describe('#1994: CloudPlugin.isGlyphCatchUpInFlight tracks active and retry-queued catch-ups', () => {
        test('returns true for in-flight, queued-again, and retry-queued glyphs and false otherwise', () => {
            const plugin = new CloudPlugin();
            plugin._activeAssetSizeBridge = {
                glyphDocumentIdForName: (name) =>
                    name === 'a'
                        ? 'glyph:gid-a'
                        : name === 'b'
                          ? 'glyph:gid-b'
                          : null
            };

            expect(plugin.isGlyphCatchUpInFlight('a')).toBe(false);
            expect(plugin.isGlyphCatchUpInFlight('')).toBe(false);

            plugin._glyphCatchUpStates.set('glyph:gid-a', {
                kind: 'in-flight',
                rerunAfter: false,
                attempts: 0,
                forceBody: false
            });
            expect(plugin.isGlyphCatchUpInFlight('a')).toBe(true);
            expect(plugin.isGlyphCatchUpInFlight('b')).toBe(false);
            expect(plugin.isGlyphCatchUpInFlight('unknown')).toBe(false);

            plugin._glyphCatchUpStates.set('glyph:gid-a', {
                kind: 'in-flight',
                rerunAfter: true,
                attempts: 0,
                forceBody: false
            });
            expect(plugin.isGlyphCatchUpInFlight('a')).toBe(true);

            plugin._glyphCatchUpStates.delete('glyph:gid-a');
            plugin._glyphCatchUpStates.set('glyph:gid-b', {
                kind: 'pending-retry',
                attempts: 1,
                forceBody: false,
                queuedForRetry: true
            });
            expect(plugin.isGlyphCatchUpInFlight('b')).toBe(true);
            expect(plugin.isGlyphCatchUpInFlight('a')).toBe(false);

            plugin._disconnectCurrent();
            expect(plugin.isGlyphCatchUpInFlight('b')).toBe(false);
        });
    });
});
