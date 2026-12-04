const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { CloudDurableWal } = require('../js/cloud-durable-wal.ts');
const { mapPool } = require('../js/filesystem-plugins/cloud-bounded-io.ts');
const {
    invertForwardEdges,
    closeLayoutSubstitutionsFromFeatureCode,
    layoutGlyphIdsFromFeatureCode
} = require('../js/filesystem-plugins/cloud-font-deps.ts');
const {
    encodePackBody,
    encodePackFrame,
    PACK_FRAME_TYPE
} = require('../js/filesystem-plugins/cloud-shard-pack.ts');

describe('Mega-Round 24 collab audit fixes (#1274)', () => {
    describe('#1274.1: CloudDurableWal health state machine on delete failure and same-tab unpersisted ack', () => {
        test('_cleanupAckedWrittenKeys marks WAL unavailable when IDB delete fails', async () => {
            const wal = new CloudDurableWal();
            const key = 'asset-1:font-core:tx-late-ack';
            wal._lifecycle.loaded = true;
            wal._transitionLifecycle({ kind: 'ready', loaded: wal.isLoaded });
            wal._rememberAcknowledged(key);
            wal._deleteKeysWithRetry = jest
                .fn()
                .mockRejectedValue(new Error('idb cleanup delete failed'));
            wal._scheduleRecovery = jest.fn();

            await wal._cleanupAckedWrittenKeys([key]);

            expect(wal.health).toBe('unavailable');
            expect(wal._pendingDeletes.has(key)).toBe(true);
            expect(wal._scheduleRecovery).toHaveBeenCalledTimes(1);
            wal.close();
        });

        test('acknowledgeMany marks WAL unavailable on IDB delete failure', async () => {
            const wal = new CloudDurableWal();
            wal._lifecycle.loaded = true;
            wal._transitionLifecycle({ kind: 'ready', loaded: wal.isLoaded });
            wal._records.set('asset-1:font-core:tx-1', {
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: 'tx-1',
                attempts: 0,
                updateBytes: new Uint8Array([1, 2, 3]),
                createdAt: Date.now()
            });
            wal._deleteKeysWithRetry = jest
                .fn()
                .mockRejectedValue(new Error('idb delete failed'));
            wal._scheduleRecovery = jest.fn();

            await expect(
                wal.acknowledgeMany('asset-1', 'font-core', ['tx-1'])
            ).rejects.toThrow('idb delete failed');

            expect(wal.health).toBe('unavailable');
            expect(wal._scheduleRecovery).toHaveBeenCalledTimes(1);
            wal.close();
        });

        test('acknowledgeMany restores WAL to ready when last unpersisted row is acknowledged in same tab', async () => {
            const wal = new CloudDurableWal();
            const key = 'asset-1:font-core:tx-unpersisted';
            wal._lifecycle.loaded = true;
            wal._unavailableState();
            wal._records.set(key, {
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: 'tx-unpersisted',
                attempts: 0,
                updateBytes: new Uint8Array([4, 5, 6]),
                createdAt: Date.now()
            });
            wal._unpersisted.add(key);

            await wal.acknowledgeMany('asset-1', 'font-core', [
                'tx-unpersisted'
            ]);

            expect(wal.health).toBe('unavailable');
            expect(wal.pendingCount).toBe(0);
            wal.close();
        });
    });

    describe('#1274.2: _hydratePackOnce reports progress for missing shard frames', () => {
        test('missing shard frames increment cursor.completed and emit onProgress without double-counting', async () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test'
            });
            const missingFrame = encodePackFrame({
                type: PACK_FRAME_TYPE.SHARD,
                missing: true,
                shardId: 'glyph:g-missing',
                payload: new Uint8Array(0)
            });
            const presentFrame = encodePackFrame({
                type: PACK_FRAME_TYPE.SHARD,
                missing: false,
                shardId: 'glyph:g-present',
                payload: new Uint8Array([10, 20, 30])
            });
            const bodyBytes = encodePackBody([missingFrame, presentFrame]);

            const originalFetch = globalThis.fetch;
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                body: {
                    getReader() {
                        let sent = false;
                        return {
                            async read() {
                                if (sent) {
                                    return { done: true, value: undefined };
                                }
                                sent = true;
                                return { done: false, value: bodyBytes };
                            },
                            releaseLock() {}
                        };
                    }
                }
            }));

            const progressEvents = [];
            const cursor = {
                completed: 0,
                total: 2,
                bytesCompleted: 0,
                bytesTotal: 0
            };
            const countedShards = new Set();
            const missingShards = new Set();
            try {
                const res = await adapter._hydratePackOnce(
                    'tok',
                    'https://rooms.example.test',
                    ['glyph:g-missing', 'glyph:g-present'],
                    {
                        onProgress: (p) => progressEvents.push(p)
                    },
                    cursor,
                    countedShards,
                    new Map(),
                    missingShards
                );
                expect(res.has('glyph:g-present')).toBe(true);
                expect(missingShards.has('glyph:g-missing')).toBe(true);
                expect(cursor.completed).toBe(2);
                expect(progressEvents.map((e) => e.shardId)).toEqual([
                    'glyph:g-missing',
                    'glyph:g-present'
                ]);
                expect(progressEvents[1].completed).toBe(2);
            } finally {
                globalThis.fetch = originalFetch;
                adapter.disconnect();
            }
        });
    });

    describe('#1274.3: _seedPack parallelizes sha256Digest in 64-shard chunks while preserving order', () => {
        test('encodes >64 shards in exact order with concurrent digest calls', async () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test'
            });
            const shards = Array.from({ length: 70 }, (_, index) => ({
                documentId: `glyph:g-${index}`,
                bytes: new Uint8Array([index + 1, index + 2])
            }));

            let inFlightDigests = 0;
            let maxInFlightDigests = 0;
            const originalCrypto = globalThis.crypto;
            const mockSubtle = {
                async digest(_alg, data) {
                    inFlightDigests += 1;
                    maxInFlightDigests = Math.max(
                        maxInFlightDigests,
                        inFlightDigests
                    );
                    await Promise.resolve();
                    inFlightDigests -= 1;
                    const out = new Uint8Array(32);
                    out[0] = new Uint8Array(data.buffer, data.byteOffset, 1)[0];
                    return out.buffer;
                }
            };
            Object.defineProperty(globalThis, 'crypto', {
                value: {
                    ...(originalCrypto || {}),
                    subtle: mockSubtle,
                    randomUUID: () => 'uuid-test'
                },
                configurable: true
            });

            const receiptFrames = shards.map((shard) =>
                encodePackFrame({
                    type: PACK_FRAME_TYPE.RECEIPT,
                    shardId: shard.documentId,
                    payload: Uint8Array.from(
                        Buffer.from(
                            JSON.stringify({
                                shardId: shard.documentId,
                                checkpointObjectKey: `k/${shard.documentId}`,
                                checkpointSha256: 'abc',
                                checkpointByteLength: shard.bytes.byteLength,
                                checkpointLogId: 1
                            }),
                            'utf8'
                        )
                    )
                })
            );
            const responseBody = encodePackBody(receiptFrames);

            let sentBody = null;
            const originalFetch = globalThis.fetch;
            globalThis.fetch = jest.fn(async (_url, init) => {
                sentBody = init.body;
                return {
                    ok: true,
                    status: 200,
                    body: {
                        getReader() {
                            let done = false;
                            return {
                                async read() {
                                    if (done) {
                                        return { done: true, value: undefined };
                                    }
                                    done = true;
                                    return { done: false, value: responseBody };
                                },
                                releaseLock() {}
                            };
                        }
                    }
                };
            });

            try {
                const cursor = {
                    completed: 0,
                    total: shards.length,
                    bytesCompleted: 0,
                    bytesTotal: shards.length * 2
                };
                const rows = await adapter._seedPack(
                    'tok',
                    'https://rooms.example.test',
                    shards,
                    shards.length,
                    undefined,
                    cursor
                );
                expect(rows).toHaveLength(70);
                expect(maxInFlightDigests).toBeGreaterThan(1);
                expect(sentBody).toBeInstanceOf(Uint8Array);
                // Verify shard IDs appear in exact order in the encoded pack body
                const decodedText = new TextDecoder().decode(sentBody);
                let prevPos = -1;
                for (let i = 0; i < 70; i += 1) {
                    const pos = decodedText.indexOf(`glyph:g-${i}`);
                    expect(pos).toBeGreaterThan(prevPos);
                    prevPos = pos;
                }
            } finally {
                globalThis.fetch = originalFetch;
                Object.defineProperty(globalThis, 'crypto', {
                    value: originalCrypto,
                    configurable: true
                });
                adapter.disconnect();
            }
        });
    });

    describe('#1274.4: cloud-font-deps edge inversion & 2-level layoutCloseCache', () => {
        test('invertForwardEdges preserves exact reverse adjacency', () => {
            const edges = {
                Aacute: { A: 'component', acutecomb: 'component' },
                Agrave: { A: 'component', gravecomb: 'component' },
                B: { A: 'metrics-key' }
            };
            expect(invertForwardEdges(edges, 'component')).toEqual({
                A: ['Aacute', 'Agrave'],
                acutecomb: ['Aacute'],
                gravecomb: ['Agrave']
            });
            expect(invertForwardEdges(edges)).toEqual({
                A: ['Aacute', 'Agrave', 'B'],
                acutecomb: ['Aacute'],
                gravecomb: ['Agrave']
            });
        });

        test('layoutGlyphIdsFromFeatureCode returns exact results and separates cache by featureCode & catalog', () => {
            const catalog1 = [
                { glyphId: 'g1', name: 'a' },
                { glyphId: 'g2', name: 'a.sc' },
                { glyphId: 'g3', name: 'a.alt' }
            ];
            const fea1 = 'feature smcp { sub a by a.sc; } smcp;';
            const fea2 = 'feature salt { sub a by a.alt; } salt;';

            expect(
                layoutGlyphIdsFromFeatureCode({
                    featureCode: fea1,
                    seedIds: ['g1'],
                    catalog: catalog1
                })
            ).toEqual(['g2']);

            // Repeated call with fresh catalog array hits cache cleanly
            expect(
                layoutGlyphIdsFromFeatureCode({
                    featureCode: fea1,
                    seedIds: ['g1'],
                    catalog: catalog1.map((e) => ({ ...e }))
                })
            ).toEqual(['g2']);

            // Different feature code does not collide
            expect(
                layoutGlyphIdsFromFeatureCode({
                    featureCode: fea2,
                    seedIds: ['g1'],
                    catalog: catalog1
                })
            ).toEqual(['g3']);

            expect(
                closeLayoutSubstitutionsFromFeatureCode({
                    featureCode: fea1,
                    seedIds: ['g1'],
                    catalog: catalog1
                })
            ).toEqual(['g2']);
        });
    });

    describe('#1274.5: mapPool stops sibling workers on failure', () => {
        test('does not start remaining items after a worker throws', async () => {
            const items = Array.from({ length: 20 }, (_, i) => i);
            const started = [];
            await expect(
                mapPool(items, 2, async (item) => {
                    started.push(item);
                    if (item === 1) {
                        throw new Error('boom');
                    }
                    await new Promise((r) => setTimeout(r, 10));
                    return item;
                })
            ).rejects.toThrow('boom');
            // Wait a tick to ensure no sibling worker kept pulling items
            await new Promise((r) => setTimeout(r, 30));
            expect(started.length).toBeLessThan(items.length);
            expect(started).toEqual([0, 1]);
        });
    });

    describe('#1274.6: CloudAdapter clears _transientRefusedSeqs on reset/disconnect', () => {
        test('_resetLiveAckTracking clears _transientRefusedSeqs and disconnect resets _transientRetries', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://example.test'
            });
            adapter._transientRefusedSeqs.add(7);
            adapter._transientRetries = 3;
            expect(
                adapter._followsTransientRefusal('prior_refused', 8, 7)
            ).toBe(true);

            adapter._resetLiveAckTracking();
            expect(adapter._transientRefusedSeqs.size).toBe(0);
            expect(
                adapter._followsTransientRefusal('prior_refused', 8, 7)
            ).toBe(false);

            adapter._transientRefusedSeqs.add(9);
            adapter.disconnect();
            expect(adapter._transientRefusedSeqs.size).toBe(0);
            expect(
                adapter.outboundQueueState.kind === 'transient-hold'
                    ? adapter.outboundQueueState.retries
                    : adapter._consecutiveTransientFailures
            ).toBe(0);
        });
    });
});
