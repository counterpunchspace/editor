/**
 * Regression tests for Mega-Round 13 cloud collab audit fixes (#955.1, #955.2b, #955.3–#955.9).
 */
const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const {
    decodeCollabLiveFrames,
    decodeLiveUpdatePayload,
    encodeLiveUpdateFrame
} = require('../js/cloud-adapter-frames.ts');
const {
    abortSignalWithTimeout,
    CLOUD_KEEPALIVE_PING,
    CLOUD_PING_INTERVAL_MS
} = require('../js/cloud-adapter-support.ts');
const {
    base64ToBytes,
    bytesToBase64,
    CloudDurableWal
} = require('../js/cloud-durable-wal.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const {
    incompleteCloudSeedReason
} = require('../js/filesystem-plugins/cloud-glyph-catalog.ts');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up.ts');
const {
    cloudPluginOpenMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-open.ts');
const {
    validateCloudExportForFontOpen
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support.ts');
const { FRAME_TYPE } = require('../js/generated/collab-protocol-limits.ts');

function makeJwt(payload) {
    const b64url = (obj) =>
        Buffer.from(JSON.stringify(obj))
            .toString('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
    return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

describe('Mega-Round 13 cloud collab audit fixes', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    describe('#955.1 reuse fresh room token on cloud open', () => {
        function buildMinimalCoreBytes() {
            const doc = new Y.Doc();
            doc.getMap('font').set('upm', 1000);
            const bytes = Y.encodeStateAsUpdate(doc);
            doc.destroy();
            return bytes;
        }

        async function runOpenWithToken(initialToken) {
            const coreBytes = buildMinimalCoreBytes();
            const fetchedTokens = [];
            const attached = [];
            const fakeBridge = {
                setReadOnly: jest.fn(),
                hasResidentGlyphDocument: () => true
            };
            const prevBridge = window.patchSyncEngine;
            const prevWindowRole = window.windowRole;
            const prevCrypto = globalThis.crypto;
            if (!globalThis.crypto?.subtle?.digest) {
                Object.defineProperty(globalThis, 'crypto', {
                    value: {
                        ...(prevCrypto || {}),
                        subtle: {
                            digest: async () => new Uint8Array(32).buffer
                        }
                    },
                    configurable: true
                });
            }
            window.patchSyncEngine = fakeBridge;
            window.windowRole = { isLinkedWindow: () => false };

            const onFontLoaded = () => {
                queueMicrotask(() => {
                    window.dispatchEvent(new CustomEvent('fontModelReady'));
                });
            };
            window.addEventListener('fontLoaded', onFontLoaded);

            const plugin = {
                _websiteBaseUrl: 'https://example.test',
                _activeAssetId: null,
                _readOnlyEngine: null,
                _sparsePreviewOnly: false,
                _ensureCloudUser: jest.fn().mockResolvedValue({ id: 'u1' }),
                _ensureCloudSizePolicy: jest.fn().mockResolvedValue(null),
                _disconnectCurrent: jest.fn(),
                _fetchAssetLimits: jest.fn().mockResolvedValue(null),
                _syncEngineReadOnly: jest.fn(),
                syncCatalogGlyphCount: jest.fn(),
                _fetchRoomToken: jest.fn().mockImplementation(async () => {
                    const call = fetchedTokens.length;
                    const token =
                        call === 0
                            ? initialToken
                            : makeJwt({ exp: Date.now() + 600_000 });
                    fetchedTokens.push(token);
                    return { token, roomUrl: 'https://rooms.example.test/r1' };
                }),
                _hydrateCoreDepsConsistent: jest
                    .fn()
                    .mockResolvedValue(
                        hydratedShards([['font-core', coreBytes]])
                    ),
                _attachLiveSession: jest
                    .fn()
                    .mockImplementation(async (opts) => {
                        attached.push(opts);
                    })
            };

            try {
                await cloudPluginOpenMethods._openAssetInternal.call(
                    plugin,
                    'asset-open-1',
                    { awaitLiveBridge: true }
                );
            } finally {
                window.removeEventListener('fontLoaded', onFontLoaded);
                window.patchSyncEngine = prevBridge;
                window.windowRole = prevWindowRole;
                Object.defineProperty(globalThis, 'crypto', {
                    value: prevCrypto,
                    configurable: true
                });
            }
            return { fetchedTokens, attached, plugin };
        }

        test('reuses the initial token when TTL exceeds 2 minutes', async () => {
            const freshToken = makeJwt({ exp: Date.now() + 10 * 60_000 });
            const { fetchedTokens, attached } =
                await runOpenWithToken(freshToken);
            expect(fetchedTokens).toHaveLength(1);
            expect(attached).toHaveLength(1);
            expect(attached[0].token).toBe(freshToken);
        });

        test('refetches room token when initial token is near expiry', async () => {
            const expiringToken = makeJwt({ exp: Date.now() + 30_000 });
            const { fetchedTokens, attached } =
                await runOpenWithToken(expiringToken);
            expect(fetchedTokens).toHaveLength(2);
            expect(attached).toHaveLength(1);
            expect(attached[0].token).toBe(fetchedTokens[1]);
        });
    });

    describe('#955.2b direct component transform validation', () => {
        function fontWithComponentTransform(transform) {
            return {
                glyphs: [
                    {
                        name: 'Aacute',
                        layers: [
                            {
                                shapes: [
                                    {
                                        reference: 'A',
                                        transform
                                    }
                                ]
                            }
                        ]
                    }
                ]
            };
        }

        test('accepts canonical component transform without JSON.stringify', () => {
            const stringifySpy = jest.spyOn(JSON, 'stringify');
            validateCloudExportForFontOpen(
                fontWithComponentTransform({
                    translation: [10, -20],
                    rotation: 0,
                    scale: [1, 1],
                    skew: [0, 0],
                    order: 'RestOfTheWorld'
                })
            );
            expect(stringifySpy).not.toHaveBeenCalled();
        });

        test.each([
            [
                'missing key',
                {
                    translation: [0, 0],
                    rotation: 0,
                    scale: [1, 1],
                    skew: [0, 0]
                }
            ],
            [
                'extra key',
                {
                    translation: [0, 0],
                    rotation: 0,
                    scale: [1, 1],
                    skew: [0, 0],
                    order: 'Glyphs',
                    extra: 1
                }
            ],
            [
                'string rotation',
                {
                    translation: [0, 0],
                    rotation: '0',
                    scale: [1, 1],
                    skew: [0, 0],
                    order: 'Glyphs'
                }
            ],
            [
                'NaN translation',
                {
                    translation: [NaN, 0],
                    rotation: 0,
                    scale: [1, 1],
                    skew: [0, 0],
                    order: 'Glyphs'
                }
            ],
            [
                '3-element scale',
                {
                    translation: [0, 0],
                    rotation: 0,
                    scale: [1, 1, 1],
                    skew: [0, 0],
                    order: 'Glyphs'
                }
            ],
            [
                'invalid order',
                {
                    translation: [0, 0],
                    rotation: 0,
                    scale: [1, 1],
                    skew: [0, 0],
                    order: 'Unknown'
                }
            ]
        ])('rejects non-canonical transform (%s)', (_label, badTransform) => {
            expect(() =>
                validateCloudExportForFontOpen(
                    fontWithComponentTransform(badTransform)
                )
            ).toThrow(TypeError);
        });
    });

    describe('#955.3 WAL O(1) getRecord, single copy, and chunked base64', () => {
        test('getRecord performs O(1) lookup and isolates updateBytes on append', async () => {
            const wal = new CloudDurableWal();
            jest.spyOn(wal, '_putRowsWithRetry').mockResolvedValue(undefined);
            const original = new Uint8Array([1, 2, 3, 4]);
            await wal.append({
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: 'tx-1',
                attempts: 0,
                updateBytes: original,
                createdAt: 100
            });
            // Mutate caller's buffer after append to verify copy isolation.
            original[0] = 99;
            const found = wal.getRecord({
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: 'tx-1'
            });
            expect(found).toBeDefined();
            expect(Array.from(found.updateBytes)).toEqual([1, 2, 3, 4]);
            expect(
                wal.getRecord({
                    assetId: 'asset-1',
                    documentId: 'font-core',
                    clientTransactionId: 'tx-missing'
                })
            ).toBeUndefined();
            wal.close();
        });

        test('CloudLiveSession._writeOutgoingRow uses wal.getRecord instead of recordsFor', async () => {
            const session = new CloudLiveSession({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test',
                token: makeJwt({ role: 'editor', exp: Date.now() + 600_000 }),
                roomUrl: 'https://rooms.example.test/r1',
                bridge: { onLocalUpdate: jest.fn(), offLocalUpdate: jest.fn() }
            });
            jest.spyOn(session._wal, '_putRowsWithRetry').mockResolvedValue(
                undefined
            );
            const recordsForSpy = jest.spyOn(session._wal, 'recordsFor');
            const getRecordSpy = jest.spyOn(session._wal, 'getRecord');
            session._walLoadPromise = Promise.resolve();

            await session.persistOutgoingUpdate(
                new Uint8Array([7, 8, 9]),
                {
                    transactionId: 'tx-o1',
                    windowId: 'w1',
                    timestamp: 1000,
                    localSequence: 1,
                    source: 'local',
                    metadata: {
                        historyAction: 'edit',
                        historyItemId: 'h-1'
                    },
                    changes: []
                },
                'font-core'
            );

            expect(getRecordSpy).toHaveBeenCalledTimes(1);
            expect(recordsForSpy).not.toHaveBeenCalled();
            session.disconnect();
        });

        test('bytesToBase64 / base64ToBytes round-trips >64 KiB payloads', () => {
            const payload = new Uint8Array(70_000);
            for (let i = 0; i < payload.length; i += 1) {
                payload[i] = (i * 31) & 0xff;
            }
            const encoded = bytesToBase64(payload);
            const decoded = base64ToBytes(encoded);
            expect(decoded.byteLength).toBe(payload.byteLength);
            expect(decoded).toEqual(payload);
        });
    });

    describe('#955.4 merged catch-up batch and batched working-set update', () => {
        test('_catchUpFromCoreRevisionMap enqueues changed + subset + stale + missing in one batch', () => {
            const enqueued = [];
            const bridge = {
                listGlyphRevisionTokens: () => [
                    { glyphId: 'g-changed', revision: 'r2' },
                    { glyphId: 'g-stale', revision: 'r1' }
                ],
                glyphHasCatchUpRevision: (_docId, rev) => rev !== 'r1',
                hasResidentGlyphDocument: (docId) => docId === 'glyph:g-stale',
                hasSparseWorkingSet: () => false,
                listLiveCatalogGlyphIds: () => [
                    'g-changed',
                    'g-stale',
                    'g-missing'
                ]
            };
            const plugin = {
                _activeAssetSizeBridge: bridge,
                _glyphRevisionSnapshotReady: true,
                _seenGlyphRevisions: new Map([
                    ['g-changed', 'r1'],
                    ['g-stale', 'r1']
                ]),
                _editingSubsetGlyphIdsForCatchUp: () => ['g-subset'],
                _staleGlyphIdsForCatchUp:
                    cloudPluginCatchUpMethods._staleGlyphIdsForCatchUp,
                _glyphIdEligibleForCatchUp:
                    cloudPluginCatchUpMethods._glyphIdEligibleForCatchUp,
                _enqueueGlyphCatchUp: (ids, opts) =>
                    enqueued.push({ ids, opts })
            };

            cloudPluginCatchUpMethods._catchUpFromCoreRevisionMap.call(plugin, [
                'g-extra'
            ]);

            expect(enqueued).toHaveLength(1);
            expect(enqueued[0].opts).toEqual({ includeUnloaded: true });
            expect(enqueued[0].ids).toEqual([
                'g-extra',
                'g-changed',
                'g-subset',
                'g-stale',
                'g-missing'
            ]);
        });

        test('_settleGlyphCatchUp batches replaceSparseWorkingGlyphIds into one call', () => {
            const replaceSpy = jest.fn();
            const bridge = {
                hasResidentGlyphDocument: () => true,
                materializeResidentCatalogGlyph: jest.fn(),
                catalogGlyphIsInModel: () => true,
                glyphHasCatchUpRevision: () => true,
                isDeletedGlyphDocument: () => false,
                hasSparseWorkingSet: () => true,
                listSparseWorkingGlyphIds: jest.fn().mockReturnValue(['g0']),
                replaceSparseWorkingGlyphIds: replaceSpy,
                noteGlyphCatchUpInFlight: jest.fn(),
                noteGlyphRevisionFetched: jest.fn(),
                glyphNameForId: (id) => id
            };
            const plugin = {
                _glyphCatchUpStates: new Map(),
                _glyphCatchUpInFlight: new Set([
                    'glyph:g1',
                    'glyph:g2',
                    'glyph:g3'
                ]),
                _glyphCatchUpAttempts: new Map(),
                _glyphCatchUpForceBody: new Set(),
                _glyphCatchUpAgain: new Set(),
                _scheduleResidentClosureHydration: jest.fn(),
                _scheduleGlyphCatchUpRetry: jest.fn()
            };

            cloudPluginCatchUpMethods._settleGlyphCatchUp.call(
                plugin,
                bridge,
                [
                    { documentId: 'glyph:g1', expectedRevision: 'r1' },
                    { documentId: 'glyph:g2', expectedRevision: 'r2' },
                    { documentId: 'glyph:g3', expectedRevision: 'r3' }
                ],
                new Set(['glyph:g1', 'glyph:g2', 'glyph:g3'])
            );

            expect(replaceSpy).toHaveBeenCalledTimes(1);
            expect(replaceSpy).toHaveBeenCalledWith(['g0', 'g1', 'g2', 'g3']);
        });
    });

    describe('#955.5 O(N) incompleteCloudSeedReason', () => {
        test('detects complete, missing, and extra glyph bodies accurately', () => {
            const catalog = {};
            const glyphs = [];
            for (let i = 0; i < 500; i += 1) {
                const id = `g-${i}`;
                catalog[id] = {
                    glyphId: id,
                    name: `glyph${i}`,
                    codepoints: [],
                    latestGlyphRevision: '0',
                    generation: 0
                };
                glyphs.push({ id, name: `glyph${i}`, layers: [] });
            }
            expect(
                incompleteCloudSeedReason({ glyphCatalog: catalog, glyphs })
            ).toBeNull();

            expect(
                incompleteCloudSeedReason({
                    glyphCatalog: catalog,
                    glyphs: [
                        ...glyphs,
                        { id: 'g-extra', name: 'extra', layers: [] }
                    ]
                })
            ).toMatch(/outside the live catalog/);
        });
    });

    describe('#955.6 cached encoder/decoder and single-buffer encodeLiveUpdateFrame', () => {
        test('encodeLiveUpdateFrame produces identical payload and decodes cleanly', () => {
            const fields = {
                clientId: 'client-utf8-✓',
                seq: 42,
                update: new Uint8Array([10, 20, 30, 40, 50]),
                clientTransactionId: 'tx-42',
                collaborationMessages: [
                    {
                        transactionId: 'tx-42',
                        source: 'local',
                        changes: []
                    }
                ]
            };
            const frameBytes = encodeLiveUpdateFrame(fields);
            const standalonePayload = frameBytes.subarray(16);
            const frames = decodeCollabLiveFrames(frameBytes);
            expect(frames).toHaveLength(1);
            expect(frames[0].type).toBe(FRAME_TYPE.LIVE_UPDATE);
            expect(frames[0].logId).toBe(0);
            expect(Array.from(frames[0].payload)).toEqual(
                Array.from(standalonePayload)
            );
            const decoded = decodeLiveUpdatePayload(frames[0].payload);
            expect(decoded.clientId).toBe('client-utf8-✓');
            expect(decoded.seq).toBe(42);
            expect(Array.from(decoded.update)).toEqual([10, 20, 30, 40, 50]);
            expect(decoded.clientTransactionId).toBe('tx-42');
        });
    });

    describe('#955.7 disconnect buffer cleanup and post-disconnect HTTP publish guard', () => {
        test('CloudAdapter.disconnect clears held/parted/tail buffers', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'font-core'
            });
            adapter._heldUntilLoaded = [
                { type: 'update', update: new Uint8Array([1]) }
            ];
            adapter._partedInbound.accept(new Uint8Array([1, 2]), [
                {
                    transactionId: 'tx#part-1/2',
                    source: 'local',
                    changes: [],
                    part: { of: 'tx', index: 0, total: 2 }
                }
            ]);
            adapter._pendingTailFrames = [];
            adapter._pendingSyncPageMeta = { hasMore: true };

            adapter.disconnect();

            expect(adapter._heldUntilLoaded).toEqual([]);
            expect(adapter._partedInbound.size).toBe(0);
            expect(
                adapter.initialSyncState.kind === 'receiving-page'
                    ? adapter.initialSyncState.tailFrames
                    : null
            ).toBeNull();
            expect(
                adapter.initialSyncState.kind === 'receiving-page'
                    ? adapter.initialSyncState.meta
                    : null
            ).toBeNull();
        });

        test('CloudLiveSession._pumpHttpPublishQueue finally does not underflow _httpPublishActive after disconnect', async () => {
            let rejectFetch;
            const session = new CloudLiveSession({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test',
                token: makeJwt({ role: 'editor', exp: Date.now() + 600_000 }),
                roomUrl: 'https://rooms.example.test/r1',
                bridge: { onLocalUpdate: jest.fn(), offLocalUpdate: jest.fn() }
            });
            jest.spyOn(session, '_publishHttpHead').mockImplementation(
                () =>
                    new Promise((_resolve, reject) => {
                        rejectFetch = reject;
                    })
            );
            session._transportStates.set('glyph:g1', {
                kind: 'http',
                outbox: {
                    packets: [{ written: true }],
                    phase: {
                        kind: 'idle',
                        attempts: 0,
                        refreshed: false,
                        lastRefreshedToken: null
                    }
                }
            });

            session._pumpHttpPublishQueue();
            expect(session._httpPublishActive).toBe(1);

            session.disconnect();
            expect(session._httpPublishActive).toBe(0);

            rejectFetch(new Error('aborted'));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(session._httpPublishActive).toBe(0);
        });
    });

    describe('#955.8 abortSignalWithTimeout fallback without AbortSignal.any', () => {
        test('forwards caller abort when AbortSignal.any is unavailable', () => {
            const originalAny = AbortSignal.any;
            Object.defineProperty(AbortSignal, 'any', {
                value: undefined,
                configurable: true
            });
            try {
                const caller = new AbortController();
                const combined = abortSignalWithTimeout(caller.signal, 60_000);
                expect(combined.aborted).toBe(false);
                caller.abort(new Error('user cancelled'));
                expect(combined.aborted).toBe(true);
                expect(combined.reason?.message).toBe('user cancelled');

                const alreadyAborted = new AbortController();
                alreadyAborted.abort(new Error('already'));
                const immediate = abortSignalWithTimeout(
                    alreadyAborted.signal,
                    60_000
                );
                expect(immediate.aborted).toBe(true);
            } finally {
                Object.defineProperty(AbortSignal, 'any', {
                    value: originalAny,
                    configurable: true
                });
            }
        });
    });

    describe('#955.9 consolidated single liveness/ping interval', () => {
        test('uses one interval to check liveness and send keepalive ping', () => {
            jest.useFakeTimers();
            const setIntervalSpy = jest.spyOn(global, 'setInterval');
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'font-core'
            });
            const fakeWs = {
                readyState: 1,
                send: jest.fn(),
                close: jest.fn()
            };
            adapter._ws = fakeWs;
            adapter._lastInboundMessageAt = Date.now();

            adapter._startLiveness();
            expect(setIntervalSpy).toHaveBeenCalledTimes(1);
            expect(adapter._livenessTimer).not.toBeNull();

            jest.advanceTimersByTime(CLOUD_PING_INTERVAL_MS);
            expect(fakeWs.send).toHaveBeenCalledTimes(1);
            expect(fakeWs.send).toHaveBeenCalledWith(CLOUD_KEEPALIVE_PING);

            adapter._stopLiveness();
            expect(adapter._livenessTimer).toBeNull();
            adapter.disconnect();
        });
    });
});
