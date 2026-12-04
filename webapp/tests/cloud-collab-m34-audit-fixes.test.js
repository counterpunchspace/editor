/**
 * Targeted regression tests for Mega-Round 34 cloud-collab audit items
 * (#1507.1, #1507.3–#1507.8).
 */

const { webcrypto } = require('crypto');
const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    catchUpCloudDocument,
    CloudRefusalError,
    resetGlyphLogCursors
} = require('../js/cloud-adapter-support');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    PACK_FRAME_TYPE,
    encodePackBody,
    encodePackFrame
} = require('../js/filesystem-plugins/cloud-shard-pack');
const { layoutHash } = require('../js/filesystem-plugins/cloud-room-layout');
const {
    planSparseHydration,
    seedGlyphIdsFromText
} = require('../js/filesystem-plugins/cloud-font-deps');

function makeYUpdate() {
    const doc = new Y.Doc();
    doc.getMap('m').set('k', 'v');
    return Y.encodeStateAsUpdate(doc);
}

function encodeCollabFrame(type, logId, payload) {
    const out = new Uint8Array(16 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, type, false);
    view.setUint32(4, Math.floor(logId / 0x100000000), false);
    view.setUint32(8, logId >>> 0, false);
    view.setUint32(12, payload.byteLength, false);
    out.set(payload, 16);
    return out;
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

describe('Mega-Round 34 cloud-collab audit fixes (#1507)', () => {
    const originalFetch = global.fetch;
    const originalCrypto = global.crypto;

    beforeEach(() => {
        resetGlyphLogCursors();
        if (!global.crypto?.subtle) {
            Object.defineProperty(global, 'crypto', {
                value: webcrypto,
                configurable: true
            });
        }
    });

    afterEach(() => {
        global.fetch = originalFetch;
        if (originalCrypto !== global.crypto) {
            Object.defineProperty(global, 'crypto', {
                value: originalCrypto,
                configurable: true
            });
        }
        jest.restoreAllMocks();
    });

    test('#1507.1: throwing ws.send in follow-up sync-request does not mark document broken', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-m34-1',
            documentId: 'font-core'
        });
        const bridge = {
            markDocumentBroken: jest.fn(),
            applyYDocUpdateSilent: jest.fn(),
            mergeImportedCollaborationMessages: jest.fn()
        };
        adapter._bridge = bridge;
        adapter._ws = {
            readyState: 1,
            send: jest.fn(() => {
                throw new Error('Socket is already in CLOSING or CLOSED state');
            }),
            close: jest.fn()
        };

        const metaPayload = new TextEncoder().encode(
            JSON.stringify({
                hasMore: true,
                throughLogId: 5,
                lastLogId: 10,
                collaborationMessageHistory: []
            })
        );
        const frame1 = encodeCollabFrame(1, 0, metaPayload);
        const frame3 = encodeCollabFrame(3, 5, new Uint8Array(0));
        const combined = new Uint8Array(frame1.byteLength + frame3.byteLength);
        combined.set(frame1, 0);
        combined.set(frame3, frame1.byteLength);

        adapter._handleBinaryFanout(combined);

        expect(adapter.reconnectForbidden).toBe(false);
        expect(bridge.markDocumentBroken).not.toHaveBeenCalled();
        adapter.disconnect();
    });

    test('#1507.3: _seedPack retries transient HTTP 502 and 429 and fails fast on terminal refusal', async () => {
        const shardBytes = makeYUpdate();
        const receiptBody = encodePackBody([
            encodePackReceiptFrame('font-core', {
                shardId: 'font-core',
                checkpointObjectKey: 'k1',
                checkpointSha256: 'abc',
                checkpointByteLength: shardBytes.byteLength,
                checkpointLogId: 1
            })
        ]);

        let packCalls = 0;
        global.fetch = jest.fn(async () => {
            packCalls += 1;
            if (packCalls === 1) {
                return makeErrorResponse(502, 'Bad Gateway');
            }
            if (packCalls === 2) {
                return makeErrorResponse(429, {
                    code: 'rate_limit',
                    retryable: true
                });
            }
            return makeStreamResponse([receiptBody]);
        });

        const seeder = new CloudAdapter({
            assetId: 'asset-m34-3',
            websiteBaseUrl: 'https://example.test'
        });
        seeder._saveGrant = { ok: true };
        const result = await seeder.seedDocumentSet(
            'tok',
            'wss://rooms.example.test/room/asset-m34-3',
            [{ documentId: 'font-core', bytes: shardBytes }],
            1
        );
        expect(packCalls).toBe(3);
        expect(result.attestations).toHaveLength(1);
        seeder.disconnect();

        // Terminal refusal (broken_journal) must fail fast without retrying.
        let refusalCalls = 0;
        global.fetch = jest.fn(async () => {
            refusalCalls += 1;
            return makeErrorResponse(500, {
                code: 'broken_journal',
                message: 'journal corrupt'
            });
        });
        const seeder2 = new CloudAdapter({
            assetId: 'asset-m34-3b',
            websiteBaseUrl: 'https://example.test'
        });
        seeder2._saveGrant = { ok: true };
        await expect(
            seeder2.seedDocumentSet(
                'tok',
                'wss://rooms.example.test/room/asset-m34-3b',
                [{ documentId: 'font-core', bytes: shardBytes }],
                1
            )
        ).rejects.toBeInstanceOf(CloudRefusalError);
        expect(refusalCalls).toBe(1);
        seeder2.disconnect();
    });

    test('#1507.4: disconnect() aborts in-flight _bootstrapFromR2 HTTP fetch immediately', async () => {
        let capturedSignal = null;
        let fetchStarted;
        const fetchStartedPromise = new Promise((resolve) => {
            fetchStarted = resolve;
        });
        global.fetch = jest.fn((_url, init) => {
            capturedSignal = init?.signal ?? null;
            fetchStarted();
            return new Promise((_resolve, reject) => {
                capturedSignal?.addEventListener(
                    'abort',
                    () => {
                        const err = new Error('aborted');
                        err.name = 'AbortError';
                        reject(err);
                    },
                    { once: true }
                );
            });
        });

        const adapter = new CloudAdapter({
            assetId: 'asset-m34-4',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        adapter._wal = {
            health: 'ready',
            pendingCount: 0,
            pendingCountFor: () => 0,
            recordsFor: () => [],
            replayableRecords: () => [],
            transactionIdsFor: () => new Set(),
            isHeldStaged: () => false,
            onChange: () => () => {},
            close: () => {}
        };
        const bridge = {
            onLocalUpdate: () => {},
            offLocalUpdate: () => {},
            applyYDocUpdateSilent: jest.fn(),
            getCollaborationLog: () => []
        };

        const connectPromise = adapter.connectWithCredentials(
            bridge,
            'tok',
            'wss://rooms.example.test/room/asset-m34-4',
            { bootstrapMode: 'required' }
        );
        await fetchStartedPromise;
        expect(capturedSignal).not.toBeNull();
        expect(capturedSignal.aborted).toBe(false);

        adapter.disconnect();
        expect(capturedSignal.aborted).toBe(true);
        await expect(connectPromise).resolves.toBeUndefined();
    });

    test('#1507.5: _drainGlyphSocketBeforeClose coalesces wal.onChange checks and cancels on cleanup', () => {
        const listeners = new Set();
        const wal = {
            health: 'ready',
            isLoaded: true,
            pendingCount: 1,
            pendingCountFor: () => 1,
            onChange(fn) {
                listeners.add(fn);
                return () => listeners.delete(fn);
            },
            close() {}
        };
        const session = new CloudLiveSession({
            assetId: 'asset-m34-5',
            websiteBaseUrl: 'https://example.test',
            token: 'tok',
            roomUrl: 'wss://rooms.example.test/room/asset-m34-5',
            bridge: {}
        });
        session._wal = wal;
        const mockAdapter = {
            isTransportSynced: () => true,
            unacknowledgedOutboundPackets: () => [
                { clientTransactionId: 't1' }
            ],
            disconnect: jest.fn()
        };

        const started = session._drainGlyphSocketBeforeClose(
            'glyph:g1',
            mockAdapter
        );
        expect(started).toBe(true);
        const drain =
            session.getGlyphTransportState('glyph:g1')?.kind === 'draining'
                ? session.getGlyphTransportState('glyph:g1')
                : undefined;
        expect(drain.pendingCheckTimer).toBeNull();

        // Firing wal.onChange 5 times schedules only one coalesced check timer.
        const timersBefore = session._timers.size;
        for (let i = 0; i < 5; i += 1) {
            for (const fn of listeners) {
                fn();
            }
        }
        expect(drain.pendingCheckTimer).not.toBeNull();
        expect(session._timers.size).toBe(timersBefore + 1);

        session._cancelGlyphSocketDrain('glyph:g1');
        expect(drain.pendingCheckTimer).toBeNull();
        expect(session._timers.size).toBe(0);
        session.disconnect();
    });

    test('#1507.6: layoutHash ASCII fast-path matches UTF-8 TextEncoder FNV-1a for all inputs', () => {
        const referenceHash = (key) => {
            let hash = 0x811c9dc5;
            const bytes = new TextEncoder().encode(key);
            for (const byte of bytes) {
                hash ^= byte;
                hash = Math.imul(hash, 0x01000193) >>> 0;
            }
            return hash >>> 0;
        };

        const samples = [
            '',
            'A',
            'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
            '@MMK_L_A:@MMK_R_V',
            'café',
            'ألف_باء',
            '漢字glyph',
            'prefix-😀-suffix'
        ];
        for (const sample of samples) {
            expect(layoutHash(sample)).toBe(referenceHash(sample));
        }
    });

    test('#1507.7: mergeHydrationEdges copy-on-write and seedGlyphIdsFromText ASCII dedupe preserve exact results', () => {
        const edges = {
            comp: { base: 'component' }
        };
        const catalogNoExtras = [
            { glyphId: 'base', name: 'a' },
            { glyphId: 'comp', name: 'aacute', componentIds: ['base'] }
        ];
        const plan1 = planSparseHydration({
            seedIds: ['base'],
            catalogIds: ['base', 'comp'],
            loadedIds: [],
            edges,
            catalog: catalogNoExtras
        });
        expect(plan1.workingIds.sort()).toEqual(['base', 'comp']);

        const catalogWithExtra = [
            { glyphId: 'base', name: 'a' },
            { glyphId: 'mark', name: 'acutecomb' },
            {
                glyphId: 'comp',
                name: 'aacute',
                componentIds: ['base', 'mark']
            }
        ];
        const plan2 = planSparseHydration({
            seedIds: ['base'],
            catalogIds: ['base', 'mark', 'comp'],
            loadedIds: [],
            edges,
            catalog: catalogWithExtra
        });
        expect(plan2.workingIds.sort()).toEqual(['base', 'comp', 'mark']);
        // Original edges object must not be mutated.
        expect(edges.comp).toEqual({ base: 'component' });

        const fontJson = {
            glyphCatalog: {
                gH: { glyphId: 'gH', name: 'H', codepoints: [72] },
                ga: { glyphId: 'ga', name: 'a', codepoints: [97] },
                ge: { glyphId: 'ge', name: 'e', codepoints: [101] },
                geAcute: {
                    glyphId: 'geAcute',
                    name: 'eacute',
                    codepoints: [0x00e9]
                },
                gAcute: {
                    glyphId: 'gAcute',
                    name: 'acutecomb',
                    codepoints: [0x0301]
                }
            },
            codepointIndex: {
                72: ['gH'],
                97: ['ga'],
                101: ['ge'],
                233: ['geAcute'],
                769: ['gAcute']
            }
        };
        expect(seedGlyphIdsFromText(fontJson, 'Ha')).toEqual(['gH', 'ga']);
        expect(seedGlyphIdsFromText(fontJson, 'é')).toEqual([
            'geAcute',
            'ge',
            'gAcute'
        ]);
    });

    test('#1507.8: X-Catch-Up: state with certified X-Checkpoint-Log-Id succeeds in 1 fetch despite LWW revision overwrite; uncertified still retries', async () => {
        const stateBytes = makeYUpdate();

        // Case 1: certified X-Checkpoint-Log-Id -> 1 fetch, succeeds even if expectedRevision was overwritten by concurrent writer.
        let certifiedCalls = 0;
        global.fetch = jest.fn(async () => {
            certifiedCalls += 1;
            return {
                ok: true,
                status: 200,
                headers: new Headers({
                    'X-Catch-Up': 'state',
                    'X-Checkpoint-Log-Id': '42',
                    'content-type': 'application/octet-stream'
                }),
                async arrayBuffer() {
                    return stateBytes.buffer.slice(
                        stateBytes.byteOffset,
                        stateBytes.byteOffset + stateBytes.byteLength
                    );
                }
            };
        });
        const doc = new Y.Doc();
        const bridge = {
            getDocumentInstance: () => doc,
            hasResidentGlyphDocument: () => true,
            glyphHasCatchUpRevision: () => false,
            applyDocumentCatchUp: jest.fn(() => true)
        };
        const ok = await catchUpCloudDocument({
            bridge,
            token: 'tok',
            roomUrl: 'wss://rooms.example.test/room/asset-m34-8',
            websiteBaseUrl: 'https://example.test',
            assetId: 'asset-m34-8',
            documentId: 'glyph:g1',
            expectedRevision: 'rev-overwritten',
            maxAttempts: 2,
            wait: async () => {}
        });
        expect(ok).toBe(true);
        expect(certifiedCalls).toBe(1);

        // Case 2: uncertified (no X-Checkpoint-Log-Id) -> must still enforce revisionSatisfied() and retry.
        let uncertifiedCalls = 0;
        global.fetch = jest.fn(async () => {
            uncertifiedCalls += 1;
            return {
                ok: true,
                status: 200,
                headers: new Headers({
                    'X-Catch-Up': 'state',
                    'content-type': 'application/octet-stream'
                }),
                async arrayBuffer() {
                    return stateBytes.buffer.slice(
                        stateBytes.byteOffset,
                        stateBytes.byteOffset + stateBytes.byteLength
                    );
                }
            };
        });
        await expect(
            catchUpCloudDocument({
                bridge,
                token: 'tok',
                roomUrl: 'wss://rooms.example.test/room/asset-m34-8',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-m34-8',
                documentId: 'glyph:g2',
                expectedRevision: 'rev-missing',
                maxAttempts: 2,
                wait: async () => {}
            })
        ).rejects.toThrow(/revision mismatch/i);
        expect(uncertifiedCalls).toBe(2);
    });
});
