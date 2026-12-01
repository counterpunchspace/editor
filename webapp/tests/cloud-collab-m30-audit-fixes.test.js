/**
 * Mega-Round 30 Collab / Network / Storage / WAL / Client Persistence audit tests
 * (#1422.1 - #1422.8).
 */
import * as Y from 'yjs';
import {
    assertAndAssembleContiguousTailFrames,
    buildGlyphRevisionTokenMap,
    catchUpCloudDocument,
    CloudProtocolError,
    loadedDocumentLogCursor,
    rememberLoadedDocumentLogCursor,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import { CloudAdapter } from '../js/cloud-adapter';
import { CloudDocumentSet } from '../js/filesystem-plugins/cloud-document-set';
import { layoutGlyphIdsFromFeatureCode } from '../js/filesystem-plugins/cloud-font-deps';
import { cloudPluginSharingMethods } from '../js/filesystem-plugins/plugins/cloud-plugin-sharing';
import { cloudPluginCatchUpMethods } from '../js/filesystem-plugins/plugins/cloud-plugin-catch-up';

function makeTailPayload(chunkIndex, totalChunks, txnId, blobBytes) {
    const txnBytes = new TextEncoder().encode(txnId);
    const out = new Uint8Array(12 + txnBytes.length + blobBytes.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, chunkIndex, false);
    view.setUint32(4, totalChunks, false);
    view.setUint32(8, txnBytes.length, false);
    out.set(txnBytes, 12);
    out.set(blobBytes, 12 + txnBytes.length);
    return out;
}

function encodeFrame(type, logId, payload = new Uint8Array(0)) {
    const out = new Uint8Array(16 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, type, false);
    view.setUint32(4, Math.floor(logId / 0x100000000), false);
    view.setUint32(8, logId >>> 0, false);
    view.setUint32(12, payload.byteLength, false);
    out.set(payload, 16);
    return out;
}

describe('Mega-Round 30 collab/storage audit fixes (#1422.1 - #1422.8)', () => {
    describe('#1422.1: document-store.ts IndexedDB lifecycle hardening', () => {
        const originalIndexedDB = globalThis.indexedDB;

        afterEach(() => {
            globalThis.indexedDB = originalIndexedDB;
            jest.resetModules();
        });

        test('clears cached dbPromise on open error, onblocked, onclose, onversionchange and rejects on tx.onabort', async () => {
            let openCalls = 0;
            const createdStores = [];
            let lastDb = null;
            let abortNextTx = false;

            const makeFakeDb = () => {
                const storeNames = new Set();
                const fakeDb = {
                    closed: false,
                    onclose: null,
                    onversionchange: null,
                    objectStoreNames: {
                        contains: (name) => storeNames.has(name)
                    },
                    createObjectStore: (name) => {
                        storeNames.add(name);
                        createdStores.push(name);
                    },
                    close: () => {
                        fakeDb.closed = true;
                    },
                    transaction: () => {
                        const tx = {
                            oncomplete: null,
                            onerror: null,
                            onabort: null,
                            error: new Error('tx aborted'),
                            objectStore: () => ({
                                getAll: () => {
                                    const req = { result: [] };
                                    queueMicrotask(() => {
                                        if (abortNextTx) {
                                            abortNextTx = false;
                                            tx.onabort?.();
                                        } else {
                                            tx.oncomplete?.();
                                        }
                                    });
                                    return req;
                                }
                            })
                        };
                        return tx;
                    }
                };
                lastDb = fakeDb;
                return fakeDb;
            };

            globalThis.indexedDB = {
                open: () => {
                    openCalls += 1;
                    const req = {
                        result: null,
                        error: new Error(`open fail ${openCalls}`),
                        onupgradeneeded: null,
                        onsuccess: null,
                        onerror: null,
                        onblocked: null
                    };
                    queueMicrotask(() => {
                        if (openCalls === 1) {
                            req.onerror?.();
                        } else if (openCalls === 2) {
                            req.onblocked?.();
                        } else {
                            req.result = makeFakeDb();
                            req.onupgradeneeded?.();
                            req.onsuccess?.();
                        }
                    });
                    return req;
                }
            };

            const store = await import('../js/font-windows/document-store');

            // 1. Open error does not poison future calls.
            await expect(store.allRecentFonts()).rejects.toThrow('open fail 1');
            // 2. onblocked rejects and clears cache.
            await expect(store.allRecentFonts()).rejects.toThrow(/blocked/i);
            // 3. Subsequent open succeeds.
            await expect(store.allRecentFonts()).resolves.toEqual([]);
            expect(openCalls).toBe(3);
            expect(createdStores).toEqual(['disk', 'folders', 'recents']);

            // 4. transaction.onabort rejects instead of hanging.
            abortNextTx = true;
            await expect(store.allRecentFonts()).rejects.toThrow('tx aborted');

            // 5. onclose clears dbPromise so next call reopens.
            const firstDb = lastDb;
            firstDb.onclose();
            await expect(store.allRecentFonts()).resolves.toEqual([]);
            expect(openCalls).toBe(4);

            // 6. onversionchange closes current DB and clears dbPromise.
            const secondDb = lastDb;
            secondDb.onversionchange();
            expect(secondDb.closed).toBe(true);
            await expect(store.allRecentFonts()).resolves.toEqual([]);
            expect(openCalls).toBe(5);
        });
    });

    describe('#1422.2: CloudAdapter ws.onmessage serializes Blob frames and catches errors', () => {
        const originalWebSocket = globalThis.WebSocket;
        const originalBlob = globalThis.Blob;

        afterEach(() => {
            globalThis.WebSocket = originalWebSocket;
            globalThis.Blob = originalBlob;
        });

        test('preserves arrival order when a Blob frame is followed by a text frame, and fails document on Blob read error', async () => {
            let capturedWs = null;
            class FakeWebSocket {
                constructor(url) {
                    this.url = url;
                    this.readyState = 1;
                    this.binaryType = 'blob';
                    capturedWs = this;
                }
                send() {}
                close() {}
            }
            FakeWebSocket.OPEN = 1;
            globalThis.WebSocket = FakeWebSocket;

            class FakeBlob {
                constructor(promise) {
                    this._promise = promise;
                }
                arrayBuffer() {
                    return this._promise;
                }
            }
            globalThis.Blob = FakeBlob;

            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            const order = [];
            adapter._handleBinaryFanout = (bytes) => {
                order.push(`binary:${bytes[0]}`);
            };
            adapter._handleMessage = (raw) => {
                order.push(`text:${raw}`);
            };
            const failSpy = jest.fn();
            adapter._failDocument = failSpy;

            await adapter._openWebSocket('tok', 'wss://example.test/room');
            expect(capturedWs).toBeTruthy();

            let resolveBlob1;
            const blob1 = new FakeBlob(
                new Promise((resolve) => {
                    resolveBlob1 = resolve;
                })
            );
            const blob2 = new FakeBlob(
                Promise.resolve(new Uint8Array([2]).buffer)
            );

            // Deliver Blob1 (slow), then text, then Blob2 (already resolved).
            capturedWs.onmessage({ data: blob1 });
            capturedWs.onmessage({ data: '{"type":"ack"}' });
            capturedWs.onmessage({ data: blob2 });

            expect(order).toEqual([]);
            resolveBlob1(new Uint8Array([1]).buffer);
            await new Promise((resolve) => setTimeout(resolve, 10));

            expect(order).toEqual([
                'binary:1',
                'text:{"type":"ack"}',
                'binary:2'
            ]);

            // Rejected Blob arrayBuffer() routes to _failDocument instead of unhandled rejection.
            const badBlob = new FakeBlob(
                Promise.reject(new Error('blob read failed'))
            );
            capturedWs.onmessage({ data: badBlob });
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(failSpy).toHaveBeenCalledTimes(1);
            expect(failSpy.mock.calls[0][0].message).toContain(
                'blob read failed'
            );
            expect(failSpy.mock.calls[0][1]).toBe('protocol-error');

            adapter.disconnect();
        });
    });

    describe('#1422.3: cloud-plugin-sharing.ts passes AbortSignal timeout to fetch', () => {
        const originalFetch = globalThis.fetch;

        afterEach(() => {
            globalThis.fetch = originalFetch;
        });

        test('getShareState passes a timeout AbortSignal to fetch', async () => {
            let receivedInit = null;
            globalThis.fetch = jest.fn(async (_url, init) => {
                receivedInit = init;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        asset: { id: 'a1', role: 'owner' },
                        members: [],
                        invitations: []
                    })
                };
            });

            const host = {
                _websiteBaseUrl: 'https://example.test',
                _ensureCloudUser: async () => ({ id: 'u1' }),
                getCurrentAssetIdForSharing: () => 'a1',
                _resolveShareAssetId: (id) => id || 'a1',
                _cacheAssetRole: jest.fn()
            };

            await cloudPluginSharingMethods.getShareState.call(host, 'a1');
            expect(receivedInit).toBeTruthy();
            expect(receivedInit.signal).toBeInstanceOf(AbortSignal);
        });
    });

    describe('#1422.4: CloudDocumentSet.initFromFontJson destroys and clears layoutDocs', () => {
        test('destroys and clears existing layoutDocs when re-initializing from fontJson', () => {
            const set = new CloudDocumentSet();
            const layoutDoc = new Y.Doc();
            const destroySpy = jest.spyOn(layoutDoc, 'destroy');
            set.layoutDocs.set('features', layoutDoc);

            set.initFromFontJson({
                upm: 1000,
                masters: [{ id: 'm1', name: 'Regular' }],
                glyphs: [{ name: 'A', id: 'g1', layers: [] }]
            });

            expect(destroySpy).toHaveBeenCalledTimes(1);
            expect(set.layoutDocs.size).toBe(0);
            set.destroy();
        });
    });

    describe('#1422.5: catchUpCloudDocument advances cursor on empty tail with higher tailHighWater', () => {
        const originalFetch = globalThis.fetch;

        afterEach(() => {
            globalThis.fetch = originalFetch;
            resetGlyphLogCursors();
        });

        test('records tailHighWater cursor when resident document receives empty tail with newer logId', async () => {
            const docInstance = new Y.Doc();
            const bridge = {
                hasResidentGlyphDocument: () => true,
                getDocumentInstance: () => docInstance,
                applyDocumentCatchUp: jest.fn(() => true),
                glyphHasCatchUpRevision: () => true
            };
            rememberLoadedDocumentLogCursor(bridge, 'glyph:g1', 5, 'test');
            expect(loadedDocumentLogCursor(bridge, 'glyph:g1')).toBe(5);

            const terminalFrame = encodeFrame(3, 12);
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: new Headers({
                    'content-type': 'application/octet-stream'
                }),
                arrayBuffer: async () => terminalFrame.buffer
            }));

            const ok = await catchUpCloudDocument({
                bridge,
                token: 'tok',
                roomUrl: 'wss://example.test/room',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-1',
                documentId: 'glyph:g1'
            });

            expect(ok).toBe(true);
            expect(loadedDocumentLogCursor(bridge, 'glyph:g1')).toBe(12);
        });
    });

    describe('#1422.6: layoutGlyphIdsFromFeatureCode LRU cache without bucketKey concatenation', () => {
        test('returns identical closure results on repeated hits and across >4 feature buckets', () => {
            const catalog = [
                { glyphId: 'g-a', name: 'a' },
                { glyphId: 'g-b', name: 'b' },
                { glyphId: 'g-c', name: 'c' }
            ];
            for (let i = 0; i < 6; i += 1) {
                const featureCode = `# bucket ${i}\nfeature liga { sub a by b; } liga;`;
                const first = layoutGlyphIdsFromFeatureCode({
                    featureCode,
                    seedIds: ['g-a'],
                    catalog
                });
                const second = layoutGlyphIdsFromFeatureCode({
                    featureCode,
                    seedIds: ['g-a'],
                    catalog
                });
                expect(first).toEqual(['g-b']);
                expect(second).toEqual(['g-b']);
            }
        });
    });

    describe('#1422.7: assertAndAssembleContiguousTailFrames single-pass validation & assembly', () => {
        test('assembles single and multi-chunk transactions in log order', () => {
            const frames = [
                {
                    type: 2,
                    logId: 6,
                    payload: makeTailPayload(
                        0,
                        1,
                        'tx1',
                        new Uint8Array([1, 2])
                    )
                },
                {
                    type: 2,
                    logId: 7,
                    payload: makeTailPayload(
                        0,
                        2,
                        'tx2',
                        new Uint8Array([3, 4])
                    )
                },
                {
                    type: 2,
                    logId: 8,
                    payload: makeTailPayload(1, 2, 'tx2', new Uint8Array([5]))
                }
            ];
            const updates = assertAndAssembleContiguousTailFrames(
                'glyph:g1',
                frames,
                5,
                8
            );
            expect(updates.map((u) => Array.from(u))).toEqual([
                [1, 2],
                [3, 4, 5]
            ]);
        });

        test('throws CloudProtocolError on log gap, truncated txnLen (CT-91), conflicting totalChunks (CT-115), missing chunk, or bad throughLogId', () => {
            // Log gap
            expect(() =>
                assertAndAssembleContiguousTailFrames(
                    'glyph:g1',
                    [
                        {
                            type: 2,
                            logId: 7,
                            payload: makeTailPayload(
                                0,
                                1,
                                'tx1',
                                new Uint8Array([1])
                            )
                        }
                    ],
                    5,
                    7
                )
            ).toThrow(CloudProtocolError);

            // Truncated txnLen (CT-91: 12 + txnLen > byteLength)
            const badTxnLen = new Uint8Array(12);
            const badView = new DataView(badTxnLen.buffer);
            badView.setUint32(0, 0, false);
            badView.setUint32(4, 1, false);
            badView.setUint32(8, 99, false);
            expect(() =>
                assertAndAssembleContiguousTailFrames(
                    'glyph:g1',
                    [{ type: 2, logId: 6, payload: badTxnLen }],
                    5,
                    6
                )
            ).toThrow(CloudProtocolError);

            // Conflicting totalChunks (CT-115)
            expect(() =>
                assertAndAssembleContiguousTailFrames(
                    'glyph:g1',
                    [
                        {
                            type: 2,
                            logId: 6,
                            payload: makeTailPayload(
                                0,
                                2,
                                'tx-conflict',
                                new Uint8Array([1])
                            )
                        },
                        {
                            type: 2,
                            logId: 7,
                            payload: makeTailPayload(
                                1,
                                3,
                                'tx-conflict',
                                new Uint8Array([2])
                            )
                        }
                    ],
                    5,
                    7
                )
            ).toThrow(CloudProtocolError);

            // Missing chunk
            expect(() =>
                assertAndAssembleContiguousTailFrames(
                    'glyph:g1',
                    [
                        {
                            type: 2,
                            logId: 6,
                            payload: makeTailPayload(
                                0,
                                2,
                                'tx-incomplete',
                                new Uint8Array([1])
                            )
                        }
                    ],
                    5,
                    6
                )
            ).toThrow(CloudProtocolError);

            // throughLogId < last row
            expect(() =>
                assertAndAssembleContiguousTailFrames(
                    'glyph:g1',
                    [
                        {
                            type: 2,
                            logId: 6,
                            payload: makeTailPayload(
                                0,
                                1,
                                'tx1',
                                new Uint8Array([1])
                            )
                        }
                    ],
                    5,
                    5
                )
            ).toThrow(CloudProtocolError);
        });
    });

    describe('#1422.8: buildGlyphRevisionTokenMap reuse in CloudPlugin catch-up', () => {
        test('catalog commit passes prefetched revision map to _enqueueGlyphCatchUp without double-scanning tokens', () => {
            const listTokens = jest.fn(() => [
                { glyphId: 'g1', revision: 'rev-1' },
                { glyphId: 'g2', revision: 'rev-2' }
            ]);
            const enqueueSpy = jest.fn();
            const host = {
                _liveSession: {},
                _activeAssetSizeBridge: {
                    listGlyphRevisionTokens: listTokens
                },
                _seenGlyphRevisions: new Map(),
                _glyphRevisionSnapshotReady: true,
                _enqueueGlyphCatchUp: enqueueSpy
            };

            cloudPluginCatchUpMethods._syncGlyphCatchUpFromCommittedChange.call(
                host,
                [
                    {
                        op: 'add',
                        path: ['glyphCatalog', 'g1'],
                        newValue: { glyphId: 'g1' }
                    }
                ],
                { origin: 'remote', documentId: 'catalog:0' }
            );

            expect(listTokens).toHaveBeenCalledTimes(1);
            expect(enqueueSpy).toHaveBeenCalledTimes(1);
            const passedMap = enqueueSpy.mock.calls[0][2];
            expect(passedMap).toBeInstanceOf(Map);
            expect(passedMap.get('g1')).toBe('rev-1');

            const built = buildGlyphRevisionTokenMap({
                listGlyphRevisionTokens: () => [
                    { glyphId: 'g3', revision: 'rev-3' },
                    { glyphId: '', revision: 'bad' }
                ]
            });
            expect(built.get('g3')).toBe('rev-3');
            expect(built.size).toBe(1);
        });
    });
});
