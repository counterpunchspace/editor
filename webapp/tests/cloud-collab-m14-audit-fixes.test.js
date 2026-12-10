/**
 * Regression tests for Mega-Round 14 cloud collab audit fixes (#995.1–#995.8).
 */
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { enqueueOutboundPacket } = require('../js/cloud-adapter-outbox.ts');
const {
    cloudAdapterShardIoMethods
} = require('../js/cloud-adapter-shard-io.ts');
const cloudAdapterSupport = require('../js/cloud-adapter-support.ts');
const { relayGlyphStateToLinkedWindows, sha256Digest } = cloudAdapterSupport;
const { collaborationMessageKey } = require('../js/collaboration-message.ts');
const {
    CloudDurableWal,
    CloudWalPersistError,
    recordKey
} = require('../js/cloud-durable-wal.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up.ts');
const {
    encodePackBody,
    encodePackFrame,
    PACK_FRAME_TYPE
} = require('../js/filesystem-plugins/cloud-shard-pack.ts');

function makeEnvelope(txId = 'tx-1') {
    return {
        transactionId: txId,
        windowId: 'win-1',
        timestamp: 1_700_000_000_000,
        source: 'user',
        label: 'Edit',
        summary: 'Edit',
        metadata: {
            historyItemId: `hist-${txId}`,
            historyAction: 'commit',
            undoScope: 'glyph',
            changedGlyphNames: ['A'],
            changedLayerIds: [],
            workerReplayTargets: []
        },
        changes: []
    };
}

function encodeReceiptBody(receipt) {
    const json = Uint8Array.from(Buffer.from(JSON.stringify(receipt), 'utf8'));
    return encodePackBody([
        encodePackFrame({
            type: PACK_FRAME_TYPE.RECEIPT,
            shardId: receipt.shardId || '',
            payload: json
        })
    ]);
}

function streamFromChunks(chunks) {
    let idx = 0;
    return {
        getReader() {
            return {
                async read() {
                    if (idx >= chunks.length) {
                        return { done: true, value: undefined };
                    }
                    return { done: false, value: chunks[idx++] };
                },
                releaseLock() {}
            };
        }
    };
}

describe('Mega-Round 14 cloud collab audit fixes (#995.1–#995.8)', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test('#995.1 stageHeldUpdate marks staged row as held even when wal.append throws CloudWalPersistError', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: 'tok',
            roomUrl: 'wss://rooms.example.test/room/asset-1',
            bridge: {}
        });
        try {
            const wal = session._wal;
            wal._lifecycle.loaded = true;
            jest.spyOn(wal, '_putRowsWithRetry').mockRejectedValue(
                Object.assign(new Error('quota'), {
                    name: 'QuotaExceededError'
                })
            );

            const envelope = makeEnvelope('burst-1');
            await expect(
                session.stageHeldUpdate(
                    new Uint8Array([1, 2, 3]),
                    envelope,
                    'font-core'
                )
            ).rejects.toThrow(CloudWalPersistError);

            expect(
                wal.isHeldStaged({
                    assetId: 'asset-1',
                    documentId: 'font-core',
                    clientTransactionId: collaborationMessageKey(envelope)
                })
            ).toBe(true);
            expect(wal.replayableRecords()).toHaveLength(0);
            expect(wal.replayableRecords({ includeHeld: true })).toHaveLength(
                1
            );
        } finally {
            session.disconnect();
        }
    });

    test('#995.2 CloudDurableWal does not leak BroadcastChannel or emit changes after close() while preserving post-close IDB write', async () => {
        const prevBroadcastChannel = globalThis.BroadcastChannel;
        let createdChannels = 0;
        let closedChannels = 0;
        globalThis.BroadcastChannel = class FakeBC {
            constructor() {
                createdChannels += 1;
            }
            postMessage() {}
            close() {
                closedChannels += 1;
            }
        };

        try {
            const wal = new CloudDurableWal();
            let resolvePut;
            let putSpy;
            const putStarted = new Promise((r) => {
                putSpy = jest
                    .spyOn(wal, '_putRowsWithRetry')
                    .mockImplementation(
                        () =>
                            new Promise((resolve) => {
                                resolvePut = resolve;
                                r();
                            })
                    );
            });
            const deleteSpy = jest
                .spyOn(wal, '_deleteKeysWithRetry')
                .mockResolvedValue();

            const listener = jest.fn();
            wal.onChange(listener);

            const record = {
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: 'tx-post-close',
                updateBytes: new Uint8Array([9, 8, 7]),
                attempts: 0,
                createdAt: Date.now()
            };

            const appendPromise = wal.append(record);
            await putStarted;
            // Close while append is in flight (CT-67: IDB write still completes).
            wal.close();
            resolvePut();
            await appendPromise;

            expect(listener).not.toHaveBeenCalled();
            // CT-67: close() clears in-memory write tracking so closed WAL _records
            // stays empty while the IDB write still completes and tracks the persisted key.
            expect(wal.recordsFor()).toHaveLength(0);
            expect(putSpy).toHaveBeenCalledTimes(1);
            expect(wal._persistedKeys.has(recordKey(record))).toBe(true);

            // An acknowledgeMany arriving after close must not open a new BroadcastChannel,
            // and still deletes the persisted IDB key.
            await wal.acknowledgeMany('asset-1', 'font-core', [
                'tx-post-close'
            ]);
            expect(deleteSpy).toHaveBeenCalledWith([recordKey(record)]);
            expect(createdChannels).toBe(0);
            expect(closedChannels).toBe(0);
            expect(listener).not.toHaveBeenCalled();
        } finally {
            globalThis.BroadcastChannel = prevBroadcastChannel;
        }
    });

    test('#995.3 CloudAdapter._handleBrowserOnline clears _outboundAckTimer via shared teardown', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        adapter._bridge = {};
        adapter._connectWebSocket = jest.fn().mockResolvedValue();
        adapter._outboundAckTimer = setTimeout(() => {}, 10_000);
        const clearAckSpy = jest.spyOn(adapter, '_clearOutboundAckTimeout');

        adapter._handleBrowserOnline();

        expect(clearAckSpy).toHaveBeenCalled();
        expect(adapter._outboundAckTimer).toBeNull();
        adapter.disconnect();
    });

    test('#995.4 relayGlyphStateToLinkedWindows skips encodeDocumentState when hasLinkedPeers() is false, preserves mocks without it', () => {
        const prevWindowRole = window.windowRole;
        const prevWindowSync = window.windowSync;
        try {
            window.windowRole = { isMainWindow: () => true };
            const encodeDocumentState = jest.fn(() => new Uint8Array([1, 2]));
            const broadcastCloudRelayUpdate = jest.fn();

            // Single-window session: hasLinkedPeers() === false -> skip encoding entirely.
            window.windowSync = {
                hasLinkedPeers: () => false,
                broadcastCloudRelayUpdate
            };
            relayGlyphStateToLinkedWindows({ encodeDocumentState }, 'glyph:g1');
            expect(encodeDocumentState).not.toHaveBeenCalled();
            expect(broadcastCloudRelayUpdate).not.toHaveBeenCalled();

            // Mock windowSync without hasLinkedPeers -> still passes through unchanged.
            window.windowSync = { broadcastCloudRelayUpdate };
            relayGlyphStateToLinkedWindows(
                { encodeDocumentState: () => new Uint8Array([]) },
                'glyph:g1'
            );
            // Empty bytes return before broadcast, but encodeDocumentState was reached.
            const mockEncode = jest.fn(() => new Uint8Array([]));
            relayGlyphStateToLinkedWindows(
                { encodeDocumentState: mockEncode },
                'glyph:g1'
            );
            expect(mockEncode).toHaveBeenCalledTimes(1);
        } finally {
            window.windowRole = prevWindowRole;
            window.windowSync = prevWindowSync;
        }
    });

    test('#995.5 _catchUpFromCoreRevisionMap avoids redundant listGlyphRevisionTokens and editing-subset scans', () => {
        const listGlyphRevisionTokens = jest.fn(() => [
            { glyphId: 'g1', revision: 'r2' },
            { glyphId: 'g2', revision: 'r1' }
        ]);
        const bridge = {
            listGlyphRevisionTokens,
            glyphHasCatchUpRevision: jest.fn(() => false),
            hasResidentGlyphDocument: jest.fn(() => true),
            isDeletedGlyphDocument: jest.fn(() => false),
            glyphDocumentIdForName: jest.fn((name) => `glyph:${name}`),
            glyphNameForId: jest.fn((id) => id),
            noteGlyphCatchUpInFlight: jest.fn()
        };
        const editingSubsetSpy = jest.fn(() => ['g1']);
        const catchUpDocuments = jest.fn().mockResolvedValue(['glyph:g1']);
        const host = {
            ...cloudPluginCatchUpMethods,
            _activeAssetId: 'asset-1',
            _activeAssetSizeBridge: bridge,
            _liveSession: {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments
            },
            _seenGlyphRevisions: new Map([
                ['g1', 'r1'],
                ['g2', 'r1']
            ]),
            _glyphRevisionSnapshotReady: true,
            _glyphCatchUpStates: new Map(),
            _glyphCatchUpInFlight: new Set(),
            _glyphCatchUpAgain: new Set(),
            _glyphCatchUpForceBody: new Set(),
            _glyphCatchUpAttempts: new Map(),
            _glyphCatchUpRetryIds: new Set(),
            _glyphCatchUpRetryTimer: null,
            _editingSubsetGlyphIdsForCatchUp: editingSubsetSpy
        };

        host._catchUpFromCoreRevisionMap();

        expect(listGlyphRevisionTokens).toHaveBeenCalledTimes(1);
        expect(editingSubsetSpy).toHaveBeenCalledTimes(1);
        expect(catchUpDocuments).toHaveBeenCalledTimes(1);
    });

    test('#995.6 flushPendingHttpPublishes and _waitForLiveTransportSynced wake on transitions and disconnect without polling', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: 'tok',
            roomUrl: 'wss://rooms.example.test/room/asset-1',
            bridge: { layoutDocumentIds: () => [] }
        });
        const sleepSpy = jest.spyOn(session, '_sleep');

        // Put a waiting outbox with a future retry timer and confirm disconnect wakes flushPendingHttpPublishes immediately.
        session._transportStates.set('glyph:g1', {
            kind: 'http',
            outbox: {
                packets: [
                    {
                        clientTransactionId: 'tx-1',
                        update: new Uint8Array([1]),
                        collaborationMessage: makeEnvelope('tx-1'),
                        seq: 1,
                        partSeqs: null,
                        walRecord: null,
                        written: true
                    }
                ],
                phase: {
                    kind: 'idle',
                    attempts: 1,
                    refreshed: false,
                    lastRefreshedToken: null
                }
            }
        });

        const flushPromise = session.flushPendingHttpPublishes();
        // Also wait on transport sync while core adapter is not synced yet.
        session._desiredDocumentIds = new Set(['font-core']);
        session._transportStates.set('font-core', {
            kind: 'socket',
            adapter: {
                status: 'syncing',
                isTransportSynced: () => false,
                disconnect: jest.fn()
            }
        });
        const syncPromise = session._waitForLiveTransportSynced(30_000);

        // Disconnect must wake both waiters immediately without calling _sleep.
        session.disconnect();
        await flushPromise;
        await expect(syncPromise).rejects.toThrow('cloud session disconnected');
        expect(sleepSpy).not.toHaveBeenCalled();
    });

    test('#995.7 _writeHttpOutboxRow uses O(1) wal.getRecord and WS enqueueOutboundPacket marks envelopeFitted', async () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: 'tok',
            roomUrl: 'wss://rooms.example.test/room/asset-1',
            bridge: {}
        });
        try {
            const wal = session._wal;
            wal._lifecycle.loaded = true;
            const getRecordSpy = jest
                .spyOn(wal, 'getRecord')
                .mockReturnValue(undefined);
            const recordsForSpy = jest.spyOn(wal, 'recordsFor');
            jest.spyOn(wal, 'append').mockResolvedValue();

            const packet = {
                clientTransactionId: 'win-1:tx-http-1',
                update: new Uint8Array([1, 2, 3]),
                collaborationMessage: makeEnvelope('tx-http-1'),
                seq: null,
                partSeqs: null,
                walRecord: null,
                written: false
            };

            await session._writeHttpOutboxRow('glyph:g1', packet);
            expect(getRecordSpy).toHaveBeenCalledTimes(1);
            expect(recordsForSpy).not.toHaveBeenCalled();
            expect(packet.envelopeFitted).toBe(true);
        } finally {
            session.disconnect();
        }

        // WS outbox packet marks envelopeFitted=true once fitted in enqueueOutboundPacket.
        let pending = [];
        const host = {
            documentId: 'font-core',
            assetId: 'asset-1',
            getPendingPackets: () => pending,
            setPendingPackets: (next) => {
                pending = next;
            },
            noteTransferActivity: jest.fn(),
            emitPendingSyncCountChange: jest.fn(),
            noteServerError: jest.fn(),
            getCachedAssetRole: () => 'owner',
            accessRevoked: false,
            enqueuePendingDurabilityMessages: jest.fn(),
            haltOutbound: jest.fn()
        };
        enqueueOutboundPacket(
            host,
            new Uint8Array([4, 5]),
            makeEnvelope('tx-ws-1')
        );
        expect(pending).toHaveLength(1);
        expect(pending[0].envelopeFitted).toBe(true);
    });

    test('#995.8 _seedPack caches encoded frames across retries, preserves landed shards on slot retry, and sha256Digest avoids copying exact ArrayBuffer views', async () => {
        const prevCrypto = globalThis.crypto;
        const prevFetch = globalThis.fetch;
        const digestInputs = [];
        const digestSpy = jest.fn(async (_alg, input) => {
            digestInputs.push(input);
            return new Uint8Array(32).buffer;
        });
        Object.defineProperty(globalThis, 'crypto', {
            value: {
                randomUUID: () => 'uuid-1',
                subtle: { digest: digestSpy }
            },
            configurable: true
        });

        try {
            // 1. sha256Digest passes ArrayBuffer-backed Uint8Array directly without copying.
            const exact = new Uint8Array([10, 20, 30, 40]);
            await sha256Digest(exact);
            expect(digestInputs[0]).toBe(exact);

            // 2. _seedPack caches frames across retry attempts and preserves landed shards across _runPackSlots retry.
            digestSpy.mockClear();
            jest.spyOn(cloudAdapterSupport, 'waitForRetry').mockResolvedValue();
            const shards = [
                { documentId: 'font-core', bytes: new Uint8Array([1, 2, 3]) },
                { documentId: 'font-deps', bytes: new Uint8Array([4, 5, 6]) }
            ];
            let fetchCalls = 0;
            const postedSizes = [];
            globalThis.fetch = jest.fn(async (_url, init) => {
                fetchCalls += 1;
                postedSizes.push(init.body.byteLength);
                if (fetchCalls === 1) {
                    // First attempt lands font-core only, then returns incomplete -> triggers internal retry.
                    const body = encodeReceiptBody({
                        shardId: 'font-core',
                        checkpointObjectKey: 'k1',
                        checkpointSha256: 'abc',
                        checkpointByteLength: 3,
                        checkpointLogId: 1
                    });
                    return {
                        ok: true,
                        status: 200,
                        body: streamFromChunks([body])
                    };
                }
                if (fetchCalls <= 4) {
                    // Remaining internal attempts fail with 503 -> triggers _runPackSlots retry (1 attempt).
                    return {
                        ok: false,
                        status: 503,
                        text: async () => '503 overloaded'
                    };
                }
                // Slot retry lands font-deps only (font-core was already landed and must NOT be re-sent).
                const body = encodeReceiptBody({
                    shardId: 'font-deps',
                    checkpointObjectKey: 'k2',
                    checkpointSha256: 'def',
                    checkpointByteLength: 3,
                    checkpointLogId: 1
                });
                return {
                    ok: true,
                    status: 200,
                    body: streamFromChunks([body])
                };
            });

            const host = {
                ...cloudAdapterShardIoMethods,
                _assetId: 'asset-1',
                _websiteBaseUrl: 'https://example.test',
                _saveGrant: { sig: 'ok' },
                _noteTransferActivity: jest.fn()
            };

            const sharedState = {
                countedShards: new Set(),
                encodedFramesById: new Map(),
                remaining: shards.slice(),
                allRows: []
            };
            const cursor = {
                completed: 0,
                total: 2,
                bytesCompleted: 0,
                bytesTotal: 6
            };
            const packed = await host._runPackSlots(
                [shards],
                (batch) => batch.reduce((s, x) => s + x.bytes.byteLength, 0),
                (batch, isSlotRetry) =>
                    host._seedPack(
                        'tok',
                        'wss://rooms.example.test/room/asset-1',
                        batch,
                        1,
                        undefined,
                        cursor,
                        sharedState,
                        isSlotRetry ? 1 : 4
                    )
            );
            const rows = packed.flat();

            // 2 shards hashed ONCE total across all 5 HTTP attempts!
            expect(digestSpy).toHaveBeenCalledTimes(2);
            // 4 internal attempts + 1 slot retry = 5 total (not 8).
            expect(fetchCalls).toBe(5);
            // Slot retry body only carried font-deps (smaller than attempt 1 which carried both).
            expect(postedSizes[4]).toBeLessThan(postedSizes[0]);
            expect(rows.map((r) => r.attestation?.shardId)).toEqual([
                'font-core',
                'font-deps'
            ]);
        } finally {
            Object.defineProperty(globalThis, 'crypto', {
                value: prevCrypto,
                configurable: true
            });
            globalThis.fetch = prevFetch;
        }
    });
});
