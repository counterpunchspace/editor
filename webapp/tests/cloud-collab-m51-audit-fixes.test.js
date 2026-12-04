/**
 * Cycle 51 audit regression tests (CO-1, CO-2, CO-4, CO-5, CO-6).
 */
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const {
    catchUpCloudDocument,
    CloudRoomHttpError,
    resetGlyphLogCursors
} = require('../js/cloud-adapter-support.ts');
const {
    COLLAB_PROTOCOL_VERSION,
    REQUIRED_CLOUD_COLLAB_CAPABILITIES
} = require('../js/filesystem-plugins/cloud-collab-capabilities.ts');

describe('Cycle 51 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        resetGlyphLogCursors();
    });

    describe('CO-1: pipelined prior_refused after Room token expired / Access epoch is stale', () => {
        test.each(['Room token expired', 'Access epoch is stale'])(
            'records refused seq as transient on %s so buffered prior_refused does not halt outbound',
            (detail) => {
                const adapter = new CloudAdapter({
                    assetId: 'asset-co1',
                    documentId: 'font-core'
                });
                const ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
                adapter._ws = ws;
                adapter._applyStatusToLifecycle('connected');
                const haltSpy = jest.spyOn(adapter, '_haltOutbound');

                adapter._handleMessage(
                    JSON.stringify({
                        type: 'error',
                        seq: 10,
                        message: detail
                    })
                );
                expect(adapter.isStaleAccessPending).toBe(true);
                expect(ws.close).toHaveBeenCalledTimes(1);

                // Pipelined follow-up packet already buffered on the same socket
                // arrives with `prior_refused` pointing at seq 10.
                adapter._handleMessage(
                    JSON.stringify({
                        type: 'error',
                        code: 'prior_refused',
                        seq: 11,
                        refusedSeq: 10,
                        message: 'prior update refused'
                    })
                );

                expect(haltSpy).not.toHaveBeenCalled();
                expect(adapter.outboundQueueState.kind).not.toBe('halted');
                adapter.disconnect();
            }
        );
    });

    describe('CO-5: auth-ok seedRequired uses explicit seeding-room InitialSyncState', () => {
        test('transitions idle -> seeding-room -> awaiting-pages on successful HTTP seed', async () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-co5',
                documentId: 'font-core'
            });
            const ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
            adapter._ws = ws;
            adapter._directConnection = {
                token: 'tok-1',
                roomUrl: 'wss://rooms.example/room/asset-co5'
            };

            let resolveSeed;
            jest.spyOn(adapter, '_seedRoomViaHttp').mockImplementation(
                () =>
                    new Promise((resolve) => {
                        resolveSeed = resolve;
                    })
            );
            const sendSyncSpy = jest
                .spyOn(adapter, '_sendInitialSyncRequest')
                .mockImplementation(() => {});

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'c1',
                    roomSchemaVersion: COLLAB_PROTOCOL_VERSION,
                    capabilities: REQUIRED_CLOUD_COLLAB_CAPABILITIES,
                    seedRequired: true
                })
            );

            expect(adapter.initialSyncState.kind).toBe('seeding-room');
            expect(sendSyncSpy).not.toHaveBeenCalled();

            resolveSeed(42);
            await new Promise((r) => setTimeout(r, 0));

            expect(adapter.initialSyncState.kind).toBe('awaiting-pages');
            expect(sendSyncSpy).toHaveBeenCalledWith(ws);
            adapter.disconnect();
        });

        test('sets stale-access pending on 401 HTTP seed failure and stays safe if disconnected mid-seed', async () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-co5-401',
                documentId: 'font-core'
            });
            const ws = { readyState: 1, send: jest.fn(), close: jest.fn() };
            adapter._ws = ws;
            adapter._directConnection = {
                token: 'tok-expired',
                roomUrl: 'wss://rooms.example/room/asset-co5-401'
            };

            jest.spyOn(adapter, '_seedRoomViaHttp').mockRejectedValueOnce(
                new CloudRoomHttpError('seed failed: 401', {
                    status: 401,
                    documentId: 'font-core'
                })
            );

            adapter._handleMessage(
                JSON.stringify({
                    type: 'auth-ok',
                    clientId: 'c1',
                    roomSchemaVersion: COLLAB_PROTOCOL_VERSION,
                    capabilities: REQUIRED_CLOUD_COLLAB_CAPABILITIES,
                    seedRequired: true
                })
            );
            await new Promise((r) => setTimeout(r, 0));

            expect(adapter.isStaleAccessPending).toBe(true);
            expect(ws.close).toHaveBeenCalledWith(4000, 'http-seed-failed');
            adapter.disconnect();
        });
    });

    describe('CO-6: catchUpCloudDocument skips redundant 404 /state retries for unloaded glyphs', () => {
        test('issues GET /state only once when /state returns 404 across multiple retry attempts', async () => {
            const origFetch = global.fetch;
            const requestedUrls = [];
            global.fetch = jest.fn(async (url) => {
                requestedUrls.push(String(url));
                return {
                    ok: false,
                    status: 404,
                    headers: new Headers(),
                    text: async () => '',
                    arrayBuffer: async () => new ArrayBuffer(0)
                };
            });
            try {
                const bridge = {
                    hasResidentGlyphDocument: () => false,
                    glyphHasCatchUpRevision: () => false,
                    applyDocumentCatchUp: jest.fn(() => false)
                };
                await expect(
                    catchUpCloudDocument({
                        bridge,
                        token: 'tok-1',
                        roomUrl: 'wss://rooms.example/room/asset-co6',
                        websiteBaseUrl: 'https://counterpunch.space',
                        assetId: 'asset-co6',
                        documentId: 'glyph:g1',
                        expectedRevision: 'rev-1',
                        maxAttempts: 3,
                        wait: async () => {}
                    })
                ).rejects.toThrow(/not found/);

                const stateCalls = requestedUrls.filter((u) =>
                    u.includes('/state')
                );
                const liveCalls = requestedUrls.filter((u) =>
                    u.includes('/live')
                );
                expect(stateCalls).toHaveLength(1);
                expect(liveCalls).toHaveLength(3);
            } finally {
                global.fetch = origFetch;
            }
        });
    });
});
