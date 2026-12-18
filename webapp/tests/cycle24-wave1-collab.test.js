const { catchUpCloudDocument } = require('../js/cloud-adapter-support');
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    PACK_MAGIC,
    encodePackShardFrame,
    encodePackFrame,
    PACK_FRAME_TYPE
} = require('../js/filesystem-plugins/cloud-shard-pack');
const {
    openRustDoc,
    closeRustDoc,
    createRustDocArrayProxyAtPath
} = require('../js/rust-doc-store');

describe('Cycle 24 Wave 1 Collab & Memory fixes', () => {
    test('CT-93: catchUpCloudDocument does not advance log cursor when apply returns false', async () => {
        const prevFetch = global.fetch;
        const advanceSpy = jest.fn();
        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({
                rows: [
                    {
                        id: 42,
                        update: Buffer.from([1, 2, 3]).toString('base64')
                    }
                ]
            })
        }));
        try {
            const bridge = {
                applyDocumentCatchUp: jest.fn(() => false),
                setDocumentLogCursor: advanceSpy,
                getDocumentLogCursor: () => 10,
                isDeletedGlyphDocument: () => false,
                hasResidentGlyphDocument: () => true,
                encodeVerifiedDocumentState: () => new Uint8Array([0, 0])
            };
            await catchUpCloudDocument({
                assetId: 'asset-ct93',
                documentId: 'glyph:g1',
                roomUrl: 'wss://rooms.example.com/room/asset-ct93',
                websiteBaseUrl: 'https://counterpunch.space',
                token: 'tok',
                bridge
            });
            expect(advanceSpy).not.toHaveBeenCalled();
        } finally {
            global.fetch = prevFetch;
        }
    });

    test('CT-94: _hydratePackOnce only commits receipt-confirmed shards when stream fails mid-flight', async () => {
        const adapter = new CloudAdapter({ assetId: 'asset-ct94' });
        const noteSpy = jest.fn();
        adapter._noteHydratedLogId = noteSpy;
        const accumulated = new Map();

        const shard1 = encodePackShardFrame('glyph:g1', new Uint8Array([1, 2]));
        const receipt1 = encodePackFrame({
            type: PACK_FRAME_TYPE.RECEIPT,
            shardId: 'glyph:g1',
            payload: Uint8Array.from(
                Buffer.from(
                    JSON.stringify({ shardId: 'glyph:g1', throughLogId: 7 }),
                    'utf8'
                )
            )
        });
        const shard2 = encodePackShardFrame('glyph:g2', new Uint8Array([3, 4]));

        const chunks = [
            new Uint8Array([...PACK_MAGIC, ...shard1, ...receipt1, ...shard2])
        ];
        let step = 0;
        const body = {
            getReader: () => ({
                read: async () => {
                    if (step === 0) {
                        step += 1;
                        return { done: false, value: chunks[0] };
                    }
                    throw new Error('simulated mid-stream disconnect');
                },
                releaseLock: () => {}
            })
        };

        const prevFetch = global.fetch;
        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers({
                'content-type': 'application/x-counterpunch-pack'
            }),
            body
        }));
        try {
            await expect(
                adapter._hydratePackOnce(
                    'tok',
                    'wss://rooms.example.com/room/asset-ct94',
                    ['glyph:g1', 'glyph:g2'],
                    undefined,
                    { completed: 0, bytesCompleted: 0, total: 2 },
                    new Set(),
                    accumulated
                )
            ).rejects.toThrow('simulated mid-stream disconnect');
            // g1 had a RECEIPT frame -> committed; g2 had no RECEIPT before stream broke -> NOT committed.
            expect(accumulated.has('glyph:g1')).toBe(true);
            expect(accumulated.has('glyph:g2')).toBe(false);
            expect(noteSpy).toHaveBeenCalledWith('glyph:g1', 7);
            expect(noteSpy).not.toHaveBeenCalledWith(
                'glyph:g2',
                expect.anything()
            );
        } finally {
            global.fetch = prevFetch;
            adapter.disconnect();
        }
    });

    test('CT-95: _completeSessionReadyBarrier awaits _ensureWalLoaded before _catchUpLiveSubsetAndDeps', async () => {
        const order = [];
        const session = new CloudLiveSession({
            assetId: 'asset-ct95',
            websiteBaseUrl: 'https://counterpunch.space',
            bridge: {
                listLiveGlyphDocumentIds: () => [],
                onLocalUpdate: () => () => {}
            }
        });
        session._waitForLiveTransportSynced = jest.fn(async () => {
            order.push('waitTransport');
        });
        session._ensureWalLoaded = jest.fn(async () => {
            order.push('ensureWalLoaded');
        });
        session._catchUpLiveSubsetAndDeps = jest.fn(async () => {
            order.push('catchUpLiveSubsetAndDeps');
        });
        session._replayPendingHttpWal = jest.fn(async () => {
            order.push('replayPendingHttpWal');
        });
        session._wakeRetryWaitingHttpOutboxes = jest.fn();
        session.flushPendingHttpPublishes = jest.fn(async () => {});
        session._completeSessionReadyBarrier =
            CloudLiveSession.prototype._completeSessionReadyBarrier;

        await session._completeSessionReadyBarrier({
            kind: 'running',
            rerunRequested: false
        });
        expect(order.indexOf('ensureWalLoaded')).toBeGreaterThan(-1);
        expect(order.indexOf('ensureWalLoaded')).toBeLessThan(
            order.indexOf('catchUpLiveSubsetAndDeps')
        );
    });

    test('PM-180: RustDocStore bypasses light glyph cache for whole glyph/layer/format_specific and keeps cache warm on format_specific writes', () => {
        const handle = openRustDoc({
            upm: 1000,
            axes: [],
            masters: [{ id: 'M1', name: { dflt: 'Regular' }, location: {} }],
            instances: [],
            glyphs: [
                {
                    id: 'g-pm180',
                    name: 'A',
                    codepoints: [65],
                    format_specific: { glyphTag: 'v1' },
                    layers: [
                        {
                            id: 'L1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            format_specific: { layerTag: 'l1' }
                        }
                    ]
                }
            ]
        });
        try {
            const glyphs = createRustDocArrayProxyAtPath(handle, ['glyphs']);
            const g = glyphs[0];
            expect(g.name).toBe('A');
            expect(g.layers[0].width).toBe(500);
            expect(g.format_specific.glyphTag).toBe('v1');
            expect(g.layers[0].format_specific.layerTag).toBe('l1');

            // Mutate format_specific and verify both new format_specific and light fields read cleanly.
            g.layers[0].format_specific.layerTag = 'l2';
            expect(g.layers[0].format_specific.layerTag).toBe('l2');
            expect(g.layers[0].width).toBe(500);
        } finally {
            closeRustDoc(handle);
        }
    });
});
