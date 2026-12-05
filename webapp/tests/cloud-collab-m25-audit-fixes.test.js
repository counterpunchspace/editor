const Y = require('yjs');
const { fetchCloudShardStateBytes } = require('../js/cloud-adapter-bootstrap');
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const {
    concatBytes,
    createPackParser,
    encodePackErrorFrame,
    PACK_FRAME_TYPE,
    PACK_MAGIC
} = require('../js/filesystem-plugins/cloud-shard-pack');
const {
    CloudDocumentSet
} = require('../js/filesystem-plugins/cloud-document-set');
const { splitYjsUpdate } = require('../js/cloud-update-split');

if (typeof AbortSignal.timeout !== 'function') {
    AbortSignal.timeout = () => new AbortController().signal;
}

describe('Mega-Round 25 cloud collab audit fixes', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
    });

    describe('#1294.1 timeout-guarded cloud HTTP fetches', () => {
        test('fetchCloudShardStateBytes attaches an AbortSignal even without caller signal', async () => {
            let capturedSignal;
            global.fetch = jest.fn(async (_url, init) => {
                capturedSignal = init?.signal;
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
                };
            });

            const res = await fetchCloudShardStateBytes({
                url: 'https://rooms.example.test/room/a1/shards/font-core/state',
                token: 'tok',
                documentId: 'font-core',
                errorPrefix: 'test'
            });
            expect(res.status).toBe(200);
            expect(capturedSignal).toBeDefined();
            expect(capturedSignal.aborted).toBe(false);
        });

        test('fetchCloudRoomToken attaches an AbortSignal', async () => {
            const {
                fetchCloudRoomToken
            } = require('../js/cloud-adapter-support');
            let capturedSignal;
            global.fetch = jest.fn(async (_url, init) => {
                capturedSignal = init?.signal;
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({
                        'content-type': 'application/json'
                    }),
                    json: async () => ({
                        token: 't.p.s',
                        roomUrl: 'wss://rooms.example.test/room/a1'
                    })
                };
            });

            const result = await fetchCloudRoomToken({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://site.example.test'
            });
            expect(result.token).toBe('t.p.s');
            expect(capturedSignal).toBeDefined();
            expect(capturedSignal.aborted).toBe(false);
        });

        test('CloudPlugin._fetchRoomToken and _authFailureIsUnreachableBackend attach AbortSignals', async () => {
            const signals = [];
            global.fetch = jest.fn(async (url, init) => {
                signals.push({ url, signal: init?.signal });
                if (String(url).includes('/room-token')) {
                    return {
                        ok: true,
                        status: 200,
                        text: async () =>
                            JSON.stringify({
                                token: 't.p.s',
                                roomUrl: 'wss://rooms.example.test/room/a1'
                            })
                    };
                }
                return { ok: true, status: 200 };
            });

            const plugin = new CloudPlugin({
                websiteBaseUrl: 'https://site.example.test'
            });
            await plugin._fetchRoomToken('asset-1');
            const unreachable = await plugin._authFailureIsUnreachableBackend(
                new Error('Authentication required')
            );
            expect(unreachable).toBe(false);
            expect(signals).toHaveLength(2);
            expect(signals[0].signal).toBeDefined();
            expect(signals[1].signal).toBeDefined();
        });
    });

    describe('#1294.2b CloudDurableWal post-close retry skip', () => {
        test('_putRowsWithRetry runs attempt 1 after close() but skips retries on failure', async () => {
            const wal = new CloudDurableWal();
            wal.close();
            const putSpy = jest
                .spyOn(wal, '_putRows')
                .mockRejectedValue(new Error('transient IDB failure'));
            await expect(
                wal._putRowsWithRetry([
                    {
                        key: 'a:font-core:tx1',
                        assetId: 'a',
                        documentId: 'font-core',
                        clientTransactionId: 'tx1',
                        attempts: 0,
                        updateBytes: new Uint8Array([1]),
                        createdAt: Date.now()
                    }
                ])
            ).rejects.toThrow('transient IDB failure');
            expect(putSpy).toHaveBeenCalledTimes(1);
        });

        test('_deleteKeysWithRetry runs attempt 1 after close() but skips retries on failure', async () => {
            const wal = new CloudDurableWal();
            wal.close();
            const delSpy = jest
                .spyOn(wal, '_deleteKeys')
                .mockRejectedValue(new Error('transient IDB delete failure'));
            await expect(
                wal._deleteKeysWithRetry(['a:font-core:tx1'])
            ).rejects.toThrow('transient IDB delete failure');
            expect(delSpy).toHaveBeenCalledTimes(1);
        });
    });

    describe('#1294.3 encodePackErrorFrame UTF-8 safety', () => {
        test('preserves typographic punctuation and non-ASCII text through pack parser', () => {
            const detail = {
                error: 'Can’t load “ألف” — glyph café',
                shardId: 'glyph:g1'
            };
            const frameBytes = encodePackErrorFrame(detail);
            const parser = createPackParser();
            const frames = [
                ...parser.push(concatBytes([PACK_MAGIC, frameBytes]))
            ];
            parser.finish();
            expect(frames).toHaveLength(1);
            expect(frames[0].type).toBe(PACK_FRAME_TYPE.ERROR);
            expect(frames[0].receipt).toEqual(detail);
        });
    });

    describe('#1294.5 CloudDocumentSet.assembleGlyphRecords reuse', () => {
        test('reusing coreJson + assembleGlyphRecords matches assembleFontJson', () => {
            const docSet = new CloudDocumentSet();
            try {
                docSet.initFromFontJson({
                    upm: 1000,
                    masters: [{ id: 'm1', name: 'Regular', location: {} }],
                    glyphs: [
                        {
                            id: 'g1',
                            name: 'A',
                            codepoints: [65],
                            layers: [
                                {
                                    id: 'l1',
                                    width: 600,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'm1'
                                    },
                                    shapes: []
                                }
                            ]
                        },
                        {
                            id: 'g2',
                            name: 'B',
                            codepoints: [66],
                            layers: [
                                {
                                    id: 'l2',
                                    width: 620,
                                    master: {
                                        type: 'DefaultForMaster',
                                        master: 'm1'
                                    },
                                    shapes: []
                                }
                            ]
                        }
                    ]
                });
                const full = docSet.assembleFontJson();
                const glyphs = docSet.assembleGlyphRecords();
                expect(glyphs).toEqual(full.glyphs);
                expect(glyphs.map((g) => g.name).sort()).toEqual(['A', 'B']);
            } finally {
                docSet.destroy();
            }
        });
    });

    describe('#1294.6 splitYjsUpdate incremental delete-set sizing', () => {
        test('splits a large multi-client delete set accurately within maxBytes', () => {
            const doc1 = new Y.Doc({ gc: false });
            doc1.clientID = 101;
            const doc2 = new Y.Doc({ gc: false });
            doc2.clientID = 202;
            const text1 = doc1.getText('t');
            doc1.transact(() => {
                text1.insert(0, 'a'.repeat(400));
            });
            Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1));
            const text2 = doc2.getText('t');
            // Interleave single-character deletes from two clients so the
            // delete set contains hundreds of separate ranges.
            for (let i = 398; i >= 0; i -= 2) {
                doc1.transact(() => text1.delete(i, 1));
            }
            Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1));
            for (let i = text2.length - 1; i >= 0; i -= 2) {
                doc2.transact(() => text2.delete(i, 1));
            }
            const svBefore = Y.encodeStateVector(new Y.Doc());
            const fullUpdate = Y.encodeStateAsUpdate(doc2, svBefore);
            const maxBytes = 256;
            const parts = splitYjsUpdate(fullUpdate, {
                targetBytes: 128,
                maxBytes
            });
            expect(parts).not.toBeNull();
            expect(parts.length).toBeGreaterThan(2);
            for (const part of parts) {
                expect(part.byteLength).toBeLessThanOrEqual(maxBytes);
            }
            const target = new Y.Doc({ gc: false });
            for (const part of parts) {
                Y.applyUpdate(target, part);
            }
            expect(target.getText('t').toString()).toBe(text2.toString());
            doc1.destroy();
            doc2.destroy();
            target.destroy();
        });
    });
});
