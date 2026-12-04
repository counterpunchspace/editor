/**
 * Regression tests for Mega-Round 10 cloud collab audit fixes (#852.1–#852.8).
 */
const Y = require('yjs');
const {
    CollabFrameError,
    decodeLiveUpdatePayload
} = require('../js/cloud-adapter-frames.ts');
const {
    isTerminalDocumentError,
    waitForRetry
} = require('../js/cloud-adapter-support.ts');
const {
    fetchCloudShardStateBytes
} = require('../js/cloud-adapter-bootstrap.ts');
const {
    cloudAdapterShardIoMethods
} = require('../js/cloud-adapter-shard-io.ts');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const {
    encodePackBody,
    encodePackShardFrame
} = require('../js/filesystem-plugins/cloud-shard-pack.ts');
const {
    cloudPluginMeasureMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-measure.ts');
const {
    cloudPluginSaveAsMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-save-as.ts');
const {
    cloudPluginOpenMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-open.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const { WindowSync } = require('../js/window-sync.ts');

describe('Mega-Round 10 cloud collab audit fixes', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    describe('#852.5 decodeLiveUpdatePayload malformed metadata', () => {
        function buildRawLivePayload(clientId, update, extraBytes) {
            const utf8 = new TextEncoder();
            const cid = utf8.encode(clientId);
            const out = new Uint8Array(
                16 + cid.length + update.length + extraBytes.length
            );
            const view = new DataView(out.buffer);
            view.setInt32(0, 1, false);
            view.setUint32(4, cid.length, false);
            out.set(cid, 8);
            const uOff = 8 + cid.length;
            view.setUint32(uOff, update.length, false);
            out.set(update, uOff + 4);
            const eOff = uOff + 4 + update.length;
            view.setUint32(eOff, extraBytes.length, false);
            out.set(extraBytes, eOff + 4);
            return out;
        }

        test('throws CollabFrameError (terminal) on invalid JSON metadata', () => {
            const bad = buildRawLivePayload(
                'client-1',
                new Uint8Array([1, 2]),
                new TextEncoder().encode('{not-json')
            );
            let caught = null;
            try {
                decodeLiveUpdatePayload(bad);
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(CollabFrameError);
            expect(isTerminalDocumentError(caught)).toBe(true);
        });

        test('throws CollabFrameError on non-object JSON metadata', () => {
            const bad = buildRawLivePayload(
                'client-1',
                new Uint8Array([1, 2]),
                new TextEncoder().encode('[1,2,3]')
            );
            expect(() => decodeLiveUpdatePayload(bad)).toThrow(
                CollabFrameError
            );
        });
    });

    describe('#852.6 abortable retry backoff & _hydratePack progress dedup', () => {
        test('waitForRetry rejects immediately when AbortSignal fires', async () => {
            const controller = new AbortController();
            const promise = waitForRetry(60_000, controller.signal);
            controller.abort(new Error('user-cancelled'));
            await expect(promise).rejects.toThrow('user-cancelled');
        });

        test('fetchCloudShardStateBytes aborts during backoff sleep', async () => {
            const controller = new AbortController();
            global.fetch = jest.fn(async () => ({
                ok: false,
                status: 503,
                text: async () => JSON.stringify({ code: 'state_unavailable' })
            }));
            const promise = fetchCloudShardStateBytes({
                url: 'https://rooms.example/room/a/shards/font-core/state',
                token: 'tok',
                documentId: 'font-core',
                errorPrefix: 'test',
                signal: controller.signal
            });
            await new Promise((r) => setTimeout(r, 10));
            controller.abort(new Error('cancelled-in-backoff'));
            await expect(promise).rejects.toThrow('cancelled-in-backoff');
            expect(global.fetch).toHaveBeenCalledTimes(1);
        });

        test('_hydratePack deduplicates cursor progress across retries', async () => {
            const shardFrame = encodePackShardFrame(
                'glyph:g1',
                new Uint8Array([10, 20, 30]),
                new Uint8Array(32)
            );
            const fullBody = encodePackBody([shardFrame]);

            let attempt = 0;
            global.fetch = jest.fn(async () => {
                attempt += 1;
                const failAfterFirstChunk = attempt === 1;
                let step = 0;
                return {
                    ok: true,
                    status: 200,
                    body: {
                        getReader() {
                            return {
                                async read() {
                                    step += 1;
                                    if (step === 1) {
                                        return { done: false, value: fullBody };
                                    }
                                    if (failAfterFirstChunk) {
                                        throw new Error(
                                            '503 transient stream error'
                                        );
                                    }
                                    return { done: true, value: undefined };
                                },
                                releaseLock() {}
                            };
                        }
                    }
                };
            });

            const host = {
                _websiteBaseUrl: 'https://example.test',
                _assetId: 'asset-1',
                _noteTransferActivity: jest.fn(),
                _noteHydratedLogId: jest.fn(),
                _hydratePack: cloudAdapterShardIoMethods._hydratePack,
                _hydratePackOnce: cloudAdapterShardIoMethods._hydratePackOnce
            };
            const cursor = {
                completed: 0,
                total: 1,
                bytesCompleted: 0,
                bytesTotal: 3
            };
            const result = await host._hydratePack(
                'tok',
                'https://rooms.example/room/asset-1',
                ['glyph:g1'],
                undefined,
                cursor
            );
            expect(attempt).toBe(2);
            expect(result.get('glyph:g1')).toEqual(
                new Uint8Array([10, 20, 30])
            );
            expect(cursor.completed).toBe(1);
            expect(cursor.bytesCompleted).toBe(3);
        });
    });

    describe('#852.1 measureCloudSeedBatch ioOptions & abortPendingAsset on token failure', () => {
        function validYjsUpdate() {
            const doc = new Y.Doc();
            doc.getMap('meta').set('ok', true);
            return Y.encodeStateAsUpdate(doc);
        }

        test('measureCloudSeedBatch passes ioOptions as 5th arg to seedDocumentSet', async () => {
            const seedSpy = jest
                .spyOn(CloudAdapter.prototype, 'seedDocumentSet')
                .mockResolvedValue({
                    coreCheckpointLogId: 1,
                    attestations: []
                });
            global.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    asset: { id: 'pending-0', role: 'owner' }
                })
            }));
            const prevEngine = window.patchSyncEngine;
            window.patchSyncEngine = {
                getFontJsonSnapshot: () => ({ glyphs: [] }),
                encodeDocumentSetForSeed: () => [
                    { documentId: 'font-core', bytes: validYjsUpdate() }
                ]
            };
            try {
                const plugin = {
                    _websiteBaseUrl: 'https://example.test',
                    _eligibility: {},
                    _ensureCloudUser: jest.fn(async () => ({ id: 'u1' })),
                    prepareToSeed: jest.fn(async () => undefined),
                    _fetchRoomToken: jest.fn(async () => ({
                        token: 'tok',
                        roomUrl: 'https://rooms.example/room/pending-0'
                    })),
                    _abortPendingAsset: jest.fn(async () => undefined),
                    _finalizePendingAsset: jest.fn(async () => undefined)
                };
                await cloudPluginMeasureMethods.measureCloudSeedBatch.call(
                    plugin,
                    'TestFont',
                    4,
                    { transport: 'per-shard' }
                );
                expect(seedSpy).toHaveBeenCalledTimes(1);
                expect(seedSpy.mock.calls[0]).toHaveLength(5);
                expect(seedSpy.mock.calls[0][4]).toEqual({
                    concurrency: 4,
                    transport: 'per-shard'
                });
            } finally {
                window.patchSyncEngine = prevEngine;
            }
        });

        test('measureCloudSeedBatch aborts pending asset if token fetch fails', async () => {
            const abortSpy = jest.fn(async () => undefined);
            global.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    asset: { id: 'pending-1', role: 'owner' }
                })
            }));
            const prevEngine = window.patchSyncEngine;
            window.patchSyncEngine = {
                getFontJsonSnapshot: () => ({ glyphs: [] }),
                encodeDocumentSetForSeed: () => [
                    { documentId: 'font-core', bytes: validYjsUpdate() }
                ]
            };
            try {
                const plugin = {
                    _websiteBaseUrl: 'https://example.test',
                    _eligibility: {},
                    _ensureCloudUser: jest.fn(async () => ({ id: 'u1' })),
                    prepareToSeed: jest.fn(async () => undefined),
                    _fetchRoomToken: jest.fn(async () => {
                        throw new Error('token fetch failed');
                    }),
                    _abortPendingAsset: abortSpy,
                    _finalizePendingAsset: jest.fn()
                };
                await expect(
                    cloudPluginMeasureMethods.measureCloudSeedBatch.call(
                        plugin,
                        'TestFont',
                        4,
                        { transport: 'per-shard' }
                    )
                ).rejects.toThrow('token fetch failed');
                expect(abortSpy).toHaveBeenCalledWith('pending-1');
            } finally {
                window.patchSyncEngine = prevEngine;
            }
        });

        test('saveAs aborts pending asset when _fetchRoomToken fails', async () => {
            const abortSpy = jest.fn(async () => undefined);
            global.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    asset: { id: 'pending-2', role: 'owner' }
                })
            }));
            const prevEngine = window.patchSyncEngine;
            window.patchSyncEngine = {
                getFontJsonSnapshot: () => ({ glyphs: [] }),
                encodeDocumentSetForSeed: () => [
                    { documentId: 'font-core', bytes: validYjsUpdate() }
                ]
            };
            try {
                const plugin = {
                    _websiteBaseUrl: 'https://example.test',
                    _eligibility: {},
                    _ensureCloudUser: jest.fn(async () => ({ id: 'u1' })),
                    prepareToSeed: jest.fn(async () => undefined),
                    _ensureCloudSizePolicy: jest.fn(async () => null),
                    _warnBeforeNearLimitCloudSave: jest.fn(),
                    _fetchRoomToken: jest.fn(async () => {
                        throw new Error('token-fail-save-as');
                    }),
                    _disconnectCurrent: jest.fn(),
                    _abortPendingAsset: abortSpy
                };
                await expect(
                    cloudPluginSaveAsMethods.saveAs.call(plugin, 'SaveFont')
                ).rejects.toThrow('token-fail-save-as');
                expect(abortSpy).toHaveBeenCalledWith('pending-2');
            } finally {
                window.patchSyncEngine = prevEngine;
            }
        });
    });

    describe('#852.2 CloudLiveSession resets outbox.phase.refreshed across transient retries', () => {
        test('refreshes credentials again if token expires after a transient 503 retry', async () => {
            jest.useFakeTimers();
            let tokenSeq = 0;
            const refreshCredentials = jest.fn(async () => {
                tokenSeq += 1;
                return {
                    token: `fresh-token-${tokenSeq}`,
                    roomUrl: 'https://rooms.example/room/asset-1'
                };
            });
            let publishCall = 0;
            global.fetch = jest.fn(async () => {
                publishCall += 1;
                if (publishCall === 1) {
                    return { ok: false, status: 401, text: async () => '' };
                }
                if (publishCall === 2) {
                    return {
                        ok: false,
                        status: 503,
                        text: async () => JSON.stringify({ code: 'tail_full' })
                    };
                }
                if (publishCall === 3) {
                    return { ok: false, status: 401, text: async () => '' };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        durable: true,
                        clientTransactionId: 'tx-1',
                        seq: 1
                    })
                };
            });

            const session = new CloudLiveSession({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test',
                token: 'initial-token',
                roomUrl: 'https://rooms.example/room/asset-1',
                bridge: {
                    onLocalUpdate: jest.fn(),
                    offLocalUpdate: jest.fn()
                },
                refreshCredentials
            });
            try {
                const outbox = session._httpOutbox('glyph:g1');
                outbox.packets.push({
                    clientTransactionId: 'tx-1',
                    update: new Uint8Array([1, 2, 3]),
                    collaborationMessage: {
                        transactionId: 'tx-1',
                        windowId: 'w1',
                        timestamp: 1,
                        source: 'test',
                        label: 'test',
                        summary: 'test',
                        changes: [],
                        metadata: {
                            historyItemId: 'h1',
                            historyAction: 'edit',
                            undoScope: 'glyph',
                            changedGlyphNames: [],
                            changedLayerIds: [],
                            workerReplayTargets: []
                        }
                    },
                    seq: null,
                    partSeqs: null,
                    walRecord: null,
                    written: true
                });

                // Call 1: 401 -> refreshes token (#1)
                await session._publishHttpHead('glyph:g1', outbox);
                expect(refreshCredentials).toHaveBeenCalledTimes(1);
                expect(outbox.phase.refreshed).toBe(true);

                // Call 2: 503 transient -> resets outbox.phase.refreshed to false and schedules timer
                await session._publishHttpHead('glyph:g1', outbox);
                expect(outbox.phase.refreshed).toBe(false);
                if (
                    outbox.phase.kind === 'retry-waiting'
                        ? outbox.phase.timer
                        : null
                ) {
                    clearTimeout(
                        outbox.phase.kind === 'retry-waiting'
                            ? outbox.phase.timer
                            : null
                    );
                    outbox.retryTimer = null;
                }

                // Call 3: 401 again -> refreshes token (#2) instead of looping forever
                await session._publishHttpHead('glyph:g1', outbox);
                expect(refreshCredentials).toHaveBeenCalledTimes(2);
                expect(outbox.phase.refreshed).toBe(true);

                // Call 4: succeeds
                await session._publishHttpHead('glyph:g1', outbox);
                expect(outbox.packets).toHaveLength(0);
            } finally {
                session.disconnect();
            }
        });
    });

    describe('#852.3 openAsset retry scheduling across asset switch', () => {
        test('schedules retry for assetB even when assetA retry is still in flight', async () => {
            jest.useFakeTimers();
            let rejectAssetA;
            const plugin = {
                _websiteBaseUrl: 'https://example.test',
                _openRetryCancel: null,
                _openRetryAssetId: null,
                _openRetryInFlightAssetIds: new Set(['asset-A']),
                _pendingOpenAsset: null,
                _pendingSparseHydration: false,
                _scheduleOpenRetry: jest.fn(),
                _cancelOpenRetry: cloudPluginOpenMethods._cancelOpenRetry,
                _authFailureIsUnreachableBackend: jest.fn(async () => false),
                _openAssetInternal: jest.fn(async (assetId) => {
                    if (assetId === 'asset-A') {
                        await new Promise((_, rej) => {
                            rejectAssetA = rej;
                        });
                    }
                    throw new TypeError('Failed to fetch');
                }),
                openAsset: cloudPluginOpenMethods.openAsset
            };
            await expect(plugin.openAsset('asset-B')).rejects.toThrow(
                'Failed to fetch'
            );
            expect(plugin._scheduleOpenRetry).toHaveBeenCalledWith('asset-B');
            expect(rejectAssetA).toBeUndefined();
        });
    });

    describe('#852.4 & #852.7 WindowSync destroy guards and catalog resolution', () => {
        test('destroy() clears held deltas and pending take-backs and blocks post-destroy microtasks', async () => {
            const takeBackSpy = jest.fn(() => true);
            const applyRemoteSpy = jest.fn();
            const bridge = {
                windowId: 'win-1',
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                getDocumentInstance: jest.fn(() => ({})),
                takeBackHistoryEntry: takeBackSpy,
                applyRemoteUpdate: applyRemoteSpy
            };
            const sync = new WindowSync(bridge, 'test-channel-m10');
            sync._pendingHistoryTakeBacks.push({
                historyAction: 'undo',
                targetHistoryItemId: 'h1',
                entryHistoryItemId: null,
                windowId: 'win-2'
            });
            sync._heldUntilLoaded.hold('glyph:g1', {
                update: new Uint8Array([1]),
                documentId: 'glyph:g1'
            });
            sync._inboundFlushScheduled = true;
            queueMicrotask(() => sync._flushPendingYjsUpdates());

            sync.destroy();
            await Promise.resolve();
            await Promise.resolve();

            expect(sync.heldUntilLoadedCount('glyph:g1')).toBe(0);
            expect(takeBackSpy).not.toHaveBeenCalled();
            expect(applyRemoteSpy).not.toHaveBeenCalled();
        });

        test('_glyphNameForId and _glyphIdForName resolve legacy format_specific catalog', () => {
            const bridge = {
                windowId: 'win-2',
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn(),
                getFontJsonSnapshot: () => ({
                    glyphs: [],
                    format_specific: {
                        'com.counterpunch.cloud': {
                            glyphCatalog: {
                                'id-A': {
                                    glyphId: 'id-A',
                                    name: 'A',
                                    codepoints: [65],
                                    latestGlyphRevision: '1',
                                    generation: 0
                                }
                            }
                        }
                    }
                })
            };
            const sync = new WindowSync(bridge, 'test-channel-m10-cat');
            try {
                expect(sync._glyphNameForId('id-A')).toBe('A');
                expect(sync._glyphIdForName('A')).toBe('id-A');
            } finally {
                sync.destroy();
            }
        });
    });
});
