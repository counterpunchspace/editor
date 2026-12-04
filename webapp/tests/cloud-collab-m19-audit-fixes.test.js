const { CloudAdapter } = require('../js/cloud-adapter.ts');
const {
    CloudDurableWal,
    CloudWalPersistError
} = require('../js/cloud-durable-wal.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const { EnvelopeTooLargeError } = require('../js/cloud-envelope-budget.ts');
const {
    stripOwnedFontData
} = require('../js/filesystem-plugins/cloud-glyph-catalog.ts');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up.ts');
const {
    PACK_FRAME_TYPE,
    encodePackBody,
    encodePackFrame,
    encodePackErrorFrame
} = require('../js/filesystem-plugins/cloud-shard-pack.ts');

function encodePackReceiptFrame(shardId, receipt) {
    const json = JSON.stringify(receipt);
    const payload = Uint8Array.from(Array.from(json, (ch) => ch.charCodeAt(0)));
    return encodePackFrame({
        type: PACK_FRAME_TYPE.RECEIPT,
        shardId,
        payload
    });
}

function makeJwt(role = 'editor') {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(
        JSON.stringify({ role, exp: Date.now() + 3600_000 })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

function makeEnvelope(transactionId = 'tx-1', extraSize = 0) {
    return {
        schemaVersion: 1,
        transactionId,
        localSequence: 1,
        roomSequence: null,
        baseRevision: null,
        changes: extraSize
            ? [
                  {
                      op: 'replace',
                      path: 'glyphs.A.name',
                      oldValue: 'A',
                      newValue: 'x'.repeat(extraSize)
                  }
              ]
            : [],
        metadata: {
            editType: 'glyph',
            changedGlyphNames: ['A'],
            changedLayerIds: [],
            workerReplayTargets: [],
            historyItemId: 'h1',
            historyAction: 'change',
            undoScope: 'glyph'
        },
        source: 'test',
        label: null,
        summary: '',
        windowId: 'w1',
        timestamp: 1
    };
}

describe('Mega-Round 19 cloud collab audit fixes', () => {
    test('#1133.2: CloudAdapter skips WAL drop for leading parted-outbound ACKs and drops on final part ACK', () => {
        const wal = {
            acknowledgeMany: jest.fn(() => Promise.resolve()),
            transactionIdsFor: () => new Set(),
            onChange: () => () => {}
        };
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core',
            wal
        });
        const ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
        adapter._ws = ws;
        const packet = {
            update: new Uint8Array([1, 2, 3]),
            clientTransactionId: 'base-tx',
            collaborationMessage: makeEnvelope('base-tx')
        };
        adapter._transitionOutboundQueue({
            kind: 'sending',
            inFlight: [packet]
        });
        adapter._transitionOutboundQueue({
            kind: 'sending-parted',
            parted: {
                ws,
                packet,
                parts: [
                    {
                        update: new Uint8Array([1]),
                        clientTransactionId: 'base-tx#part-1/2',
                        index: 0,
                        total: 2
                    },
                    {
                        update: new Uint8Array([2]),
                        clientTransactionId: 'base-tx',
                        index: 1,
                        total: 2
                    }
                ],
                baseTransactionId: 'base-tx',
                next: 0,
                inFlightSeq: 10,
                tailFullRetries: 0,
                retryTimer: null
            }
        });
        adapter._outboundPendingTransactionIds.set(10, ['base-tx#part-1/2']);
        adapter._outboundAckSentAtBySeq.set(10, Date.now());

        adapter._recordDurableAck(10);
        expect(wal.acknowledgeMany).not.toHaveBeenCalled();
        expect(adapter._currentInFlightPackets()).toContain(packet);

        // Final part ACK drops the real WAL row.
        (adapter.outboundQueueState.kind === 'sending-parted'
            ? adapter.outboundQueueState.parted
            : null
        ).next = 1;
        (adapter.outboundQueueState.kind === 'sending-parted'
            ? adapter.outboundQueueState.parted
            : null
        ).inFlightSeq = 11;
        adapter._outboundPendingTransactionIds.set(11, ['base-tx']);
        adapter._outboundAckSentAtBySeq.set(11, Date.now());

        adapter._recordDurableAck(11);
        expect(wal.acknowledgeMany).toHaveBeenCalledWith(
            'asset-1',
            'font-core',
            ['base-tx']
        );
        adapter.disconnect();
    });

    test('#1133.2: CloudDurableWal.acknowledgeMany skips IDB readwrite tx when loaded and key is absent, but still remembers ack', async () => {
        const txSpy = jest.fn();
        const store = {
            getAll: jest.fn(() => {
                const req = { result: [] };
                Object.defineProperty(req, 'onsuccess', {
                    configurable: true,
                    set(fn) {
                        fn?.();
                    }
                });
                return req;
            }),
            delete: jest.fn()
        };
        const db = {
            objectStoreNames: { contains: () => true },
            transaction: (...args) => {
                txSpy(...args);
                const tx = { objectStore: () => store };
                Object.defineProperty(tx, 'oncomplete', {
                    configurable: true,
                    set(fn) {
                        fn?.();
                    }
                });
                return tx;
            },
            close: jest.fn()
        };
        const origIdb = global.indexedDB;
        global.indexedDB = {
            open: () => {
                const req = { result: db };
                Object.defineProperty(req, 'onsuccess', {
                    configurable: true,
                    set(fn) {
                        fn?.();
                    }
                });
                return req;
            }
        };
        try {
            const wal = new CloudDurableWal();
            await wal.load('asset-1');
            txSpy.mockClear();

            await wal.acknowledgeMany('asset-1', 'font-core', [
                'never-stored-tx'
            ]);
            expect(txSpy).not.toHaveBeenCalled();
            expect(store.delete).not.toHaveBeenCalled();
            expect(
                wal.isAcknowledged({
                    assetId: 'asset-1',
                    documentId: 'font-core',
                    clientTransactionId: 'never-stored-tx'
                })
            ).toBe(true);
            wal.close();
        } finally {
            global.indexedDB = origIdb;
        }
    });

    test('#1133.3: stripOwnedFontData shallow-clones without mutating input or deep-cloning nested layers', () => {
        const layers = [{ layerId: 'm0', shapes: [{ nodes: [[0, 0, 'l']] }] }];
        const fontJson = {
            upm: 1000,
            glyphCatalog: {
                g1: { glyphId: 'g1', name: 'A', codepoints: [65] }
            },
            codepointIndex: { 65: ['g1'] },
            format_specific: {
                'com.counterpunch.cloud': { extra: true },
                'com.other.app': { keep: 1 }
            },
            glyphs: [{ id: 'g1', name: 'A', layers }]
        };

        const stripped = stripOwnedFontData(fontJson);
        expect(stripped.glyphCatalog).toBeUndefined();
        expect(stripped.codepointIndex).toBeUndefined();
        expect(stripped.format_specific).toEqual({
            'com.other.app': { keep: 1 }
        });
        expect(stripped.glyphs[0].id).toBeUndefined();
        expect(stripped.glyphs[0].name).toBe('A');
        // Nested layers are shared by reference (no full-font JSON round-trip).
        expect(stripped.glyphs[0].layers).toBe(layers);
        // Input is untouched.
        expect(fontJson.glyphCatalog).toBeDefined();
        expect(fontJson.format_specific['com.counterpunch.cloud']).toEqual({
            extra: true
        });
        expect(fontJson.glyphs[0].id).toBe('g1');
    });

    test('#1133.4: keepUnsentEditsWhileReadOnly clears _outboundAckSentAtBySeq so late ACKs cannot re-arm timeout', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core'
        });
        adapter._outboundPendingTransactionIds.set(1, ['tx-1']);
        adapter._outboundAckSentAtBySeq.set(1, Date.now());
        adapter._outboundBroadcastEntryCounts.set(1, 3);
        adapter._outboundAckSentAtBySeq.set(2, Date.now());

        adapter.keepUnsentEditsWhileReadOnly();

        expect(adapter._outboundPendingTransactionIds.size).toBe(0);
        expect(adapter._outboundAckSentAtBySeq.size).toBe(0);
        expect(adapter._outboundBroadcastEntryCounts.size).toBe(0);
        adapter.disconnect();
    });

    test('#1133.5: _writeOutgoingRow surfaces EnvelopeTooLargeError and marks document broken even if WAL append fails with CloudWalPersistError', async () => {
        const markDocumentBroken = jest.fn();
        const bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            markDocumentBroken
        };
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.example.test/room/asset-1',
            bridge
        });
        const notifySpy = jest.spyOn(session, '_notifyOutgoingRowWritten');
        jest.spyOn(session, '_ensureWalLoaded').mockResolvedValue(undefined);
        jest.spyOn(session._wal, 'append').mockRejectedValue(
            new CloudWalPersistError(new Error('disk full'))
        );

        const oversized = makeEnvelope('tx-huge', 1_200_000);
        await expect(
            session.persistOutgoingUpdate(
                new Uint8Array([1, 2, 3]),
                oversized,
                'glyph:g1'
            )
        ).rejects.toBeInstanceOf(EnvelopeTooLargeError);

        expect(markDocumentBroken).toHaveBeenCalledWith(
            'glyph:g1',
            expect.any(EnvelopeTooLargeError)
        );
        expect(notifySpy).not.toHaveBeenCalled();
        session.disconnect();
    });

    test('#1133.6: _seedPack regenerates X-Collab-Idempotency-Key when state.remaining shrinks across retries', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        const seenKeys = [];
        const origFetch = global.fetch;
        const origCrypto = globalThis.crypto;
        let uuidSeq = 0;
        Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            value: {
                randomUUID: () => `uuid-${++uuidSeq}`,
                subtle: {
                    digest: async () => new Uint8Array(32).buffer
                }
            }
        });
        const bodyStream = (bytes) => ({
            getReader() {
                let sent = false;
                return {
                    async read() {
                        if (sent) {
                            return { done: true, value: undefined };
                        }
                        sent = true;
                        return { done: false, value: bytes };
                    },
                    async cancel() {},
                    releaseLock() {}
                };
            }
        });
        let call = 0;
        global.fetch = jest.fn(async (_url, init) => {
            seenKeys.push(init.headers['X-Collab-Idempotency-Key']);
            call += 1;
            if (call === 1) {
                // First attempt lands shard s1 then fails mid-stream with 503-style error frame.
                const body = encodePackBody([
                    encodePackReceiptFrame('s1', {
                        shardId: 's1',
                        checkpointObjectKey: 'k1',
                        checkpointSha256: 'abc',
                        checkpointByteLength: 3,
                        checkpointLogId: 1
                    }),
                    encodePackErrorFrame({
                        shardId: 's2',
                        error: '503 unavailable',
                        phase: 'pack'
                    })
                ]);
                return {
                    ok: true,
                    status: 200,
                    body: bodyStream(body)
                };
            }
            // Second attempt lands remaining shard s2.
            const body = encodePackBody([
                encodePackReceiptFrame('s2', {
                    shardId: 's2',
                    checkpointObjectKey: 'k2',
                    checkpointSha256: 'def',
                    checkpointByteLength: 3,
                    checkpointLogId: 1
                })
            ]);
            return {
                ok: true,
                status: 200,
                body: bodyStream(body)
            };
        });
        try {
            const rows = await adapter._seedPack(
                'tok',
                'wss://rooms.example.test/room/asset-1',
                [
                    { documentId: 's1', bytes: new Uint8Array([1, 2, 3]) },
                    { documentId: 's2', bytes: new Uint8Array([4, 5, 6]) }
                ],
                2,
                undefined,
                { completed: 0, total: 2, bytesCompleted: 0, bytesTotal: 6 },
                undefined,
                2
            );
            expect(rows).toHaveLength(2);
            expect(seenKeys).toHaveLength(2);
            expect(seenKeys[0]).not.toBe(seenKeys[1]);
        } finally {
            global.fetch = origFetch;
            Object.defineProperty(globalThis, 'crypto', {
                configurable: true,
                value: origCrypto
            });
            adapter.disconnect();
        }
    });

    test('#1133.7: CloudLiveSession caches parsed token role and updates when token changes', () => {
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt('editor'),
            roomUrl: 'wss://rooms.example.test/room/asset-1',
            bridge: { onLocalUpdate: jest.fn(), offLocalUpdate: jest.fn() }
        });
        expect(session.readOnly).toBe(false);
        session._token = makeJwt('viewer');
        expect(session.readOnly).toBe(true);
        session.disconnect();
    });

    test('#1133.8: catalog remote change with no glyphIds skips scanning listGlyphRevisionTokens', () => {
        const listGlyphRevisionTokens = jest.fn(() => []);
        const enqueue = jest.fn();
        const plugin = {
            _activeAssetSizeBridge: { listGlyphRevisionTokens },
            _seenGlyphRevisions: new Map(),
            _enqueueGlyphCatchUp: enqueue
        };
        cloudPluginCatchUpMethods._syncGlyphCatchUpFromCommittedChange.call(
            plugin,
            [{ path: 'unrelated.key', op: 'replace' }],
            { origin: 'remote', documentId: 'catalog:0' }
        );
        expect(listGlyphRevisionTokens).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
    });
});
