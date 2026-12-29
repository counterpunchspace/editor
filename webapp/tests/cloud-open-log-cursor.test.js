/**
 * CT-92: the catch-up cursor an open remembers for a document belongs to the
 * bytes that open ingested. A pack that breaks after its last shard but before
 * END is fetched again; by then the room can hold a newer row. The first copy
 * is in the font already, so the newer log id must not become its cursor:
 * catch-up would skip the row between the two, and the edit stays missing.
 */
const { webcrypto } = require('crypto');
const { TextDecoder, TextEncoder } = require('util');
Object.defineProperty(global, 'crypto', {
    value: webcrypto,
    configurable: true,
    writable: true
});
global.TextDecoder = TextDecoder;
global.TextEncoder = TextEncoder;
if (typeof AbortSignal.timeout !== 'function') {
    AbortSignal.timeout = () => new AbortController().signal;
}

const { CloudAdapter } = require('../js/cloud-adapter');
const {
    getPendingCloudBridgeBootstrap,
    clearPendingCloudBridgeBootstrap
} = require('../js/cloud-bridge-bootstrap');
const {
    loadedDocumentLogCursor,
    resetGlyphLogCursors
} = require('../js/cloud-adapter-support');
const {
    CloudDocumentSet,
    glyphDocumentId
} = require('../js/filesystem-plugins/cloud-document-set');
const {
    startSpeculativeCloudOpenPrefetch
} = require('../js/filesystem-plugins/plugins/cloud-open-prefetch');
const {
    cloudPluginOpenMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-open');
const {
    PACK_FRAME_TYPE,
    PACK_MAGIC,
    encodePackEndFrame,
    encodePackFrame,
    encodePackShardFrame
} = require('../js/generated/collab-protocol-pack');
const { resolveWebsiteURL } = require('../js/website-url');

const GLYPH = glyphDocumentId('id-b');
const OLD_LOG_ID = 5;
const NEW_LOG_ID = 6;

/** The font as its rooms hold it. */
function makeRooms() {
    const rooms = new CloudDocumentSet();
    rooms.initFromFontJson({
        upm: 1000,
        names: { familyName: 'Cursor' },
        masters: [
            {
                name: 'Regular',
                id: 'master-regular',
                location: {},
                metrics: {},
                kerning: {}
            }
        ],
        glyphs: [
            {
                name: 'B',
                id: 'id-b',
                production_name: 'B',
                category: 'Base',
                codepoints: [66],
                exported: true,
                layers: [
                    {
                        id: 'layer-1',
                        name: 'Regular',
                        width: 400,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-regular'
                        },
                        shapes: []
                    }
                ]
            }
        ]
    });
    return rooms;
}

const plainBytes = (bytes) => Uint8Array.from(bytes);

/** A `/pack` answer: every shard with its receipt, then END or a break. */
function packResponse(shards, { breaksBeforeEnd = false } = {}) {
    const frames = [PACK_MAGIC];
    for (const [shardId, bytes, throughLogId] of shards) {
        frames.push(encodePackShardFrame(shardId, bytes));
        frames.push(
            encodePackFrame({
                type: PACK_FRAME_TYPE.RECEIPT,
                shardId,
                payload: Uint8Array.from(
                    JSON.stringify({ shardId, throughLogId }),
                    (ch) => ch.charCodeAt(0)
                )
            })
        );
    }
    if (!breaksBeforeEnd) frames.push(encodePackEndFrame(shards.length));
    const body = plainBytes(frames.flatMap((frame) => [...frame]));
    let sent = false;
    return {
        ok: true,
        status: 200,
        headers: new Headers({
            'content-type': 'application/x-counterpunch-pack'
        }),
        body: {
            getReader: () => ({
                async read() {
                    if (!sent) {
                        sent = true;
                        return { done: false, value: body };
                    }
                    if (breaksBeforeEnd) throw new TypeError('Failed to fetch');
                    return { done: true, value: undefined };
                },
                cancel: async () => undefined,
                releaseLock() {}
            })
        }
    };
}

/**
 * A room whose first glyph pack breaks before END, and that takes a new row
 * for the glyph before the pack is asked for again.
 */
function makeRoom() {
    const rooms = makeRooms();
    const states = new Map(
        rooms.encodeAll().map(({ documentId, bytes }) => [documentId, bytes])
    );
    const oldBytes = plainBytes(states.get(GLYPH));
    let glyphPacks = 0;
    const fetchMock = jest.fn(async (input, init) => {
        if (!String(input).includes('/pack')) {
            const answer = {
                token: 'prefetched-token',
                roomUrl: 'https://rooms.example/room/asset-1',
                glyphShardIds: [GLYPH]
            };
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => answer,
                text: async () => JSON.stringify(answer)
            };
        }
        const { ids } = JSON.parse(init.body);
        const shards = ids
            .filter((id) => states.has(id))
            .map((id) => [
                id,
                states.get(id),
                glyphPacks > 0 ? NEW_LOG_ID : OLD_LOG_ID
            ]);
        if (!ids.includes(GLYPH)) return packResponse(shards);
        glyphPacks += 1;
        if (glyphPacks > 1) return packResponse(shards);
        const answer = packResponse(shards, { breaksBeforeEnd: true });
        rooms.glyphDocs.get('id-b').getMap('glyph').set('note', 'new');
        states.set(GLYPH, rooms.encodeDocument(GLYPH));
        return answer;
    });
    return { fetchMock, oldBytes, glyphPacks: () => glyphPacks };
}

describe('CT-92: a pack that breaks before END', () => {
    const originals = {};

    beforeEach(() => {
        originals.fetch = global.fetch;
        originals.engine = window.patchSyncEngine;
        originals.role = window.windowRole;
        resetGlyphLogCursors();
    });

    afterEach(() => {
        global.fetch = originals.fetch;
        window.patchSyncEngine = originals.engine;
        window.windowRole = originals.role;
        const pending = getPendingCloudBridgeBootstrap();
        if (pending) clearPendingCloudBridgeBootstrap(pending);
        jest.restoreAllMocks();
    });

    test('hands on the first copy of a shard with its own log id', async () => {
        const room = makeRoom();
        global.fetch = room.fetchMock;
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test'
        });
        const emitted = [];
        const loaded = await adapter.hydrateDocumentSet(
            'token',
            'https://rooms.example/room/asset-1',
            [GLYPH],
            { onBatchReady: (batch) => emitted.push(...batch) }
        );
        adapter.disconnect();
        expect(room.glyphPacks()).toBe(2);
        expect(emitted).toEqual([
            [GLYPH, { bytes: room.oldBytes, logId: OLD_LOG_ID }]
        ]);
        expect(loaded.get(GLYPH)).toEqual({
            bytes: room.oldBytes,
            logId: OLD_LOG_ID
        });
    });

    test.each([['without prefetch'], ['with prefetch']])(
        'the cursor an open remembers belongs to the bytes it ingested, %s',
        async (mode) => {
            const room = makeRoom();
            global.fetch = room.fetchMock;
            window.windowRole = {
                isLinkedWindow: () => false,
                isMainWindow: () => true,
                getTitleSuffix: () => ''
            };
            let ingested = null;
            const onFontLoaded = () => {
                ingested = getPendingCloudBridgeBootstrap().documents.find(
                    ({ documentId }) => documentId === GLYPH
                ).bytes;
            };
            window.addEventListener('fontLoaded', onFontLoaded, true);
            const host = Object.assign(Object.create(cloudPluginOpenMethods), {
                _websiteBaseUrl: resolveWebsiteURL(),
                _activeAssetId: null,
                _ensureCloudUser: jest.fn(async () => ({ id: 'u1' })),
                _ensureCloudSizePolicy: jest.fn(async () => null),
                _disconnectCurrent: jest.fn(),
                _fetchAssetLimits: jest.fn(async () => null),
                _syncEngineReadOnly: jest.fn(),
                syncCatalogGlyphCount: jest.fn(),
                _fetchRoomToken: jest.fn(async () => ({
                    token: 'token',
                    roomUrl: 'https://rooms.example/room/asset-1'
                })),
                _attachLiveSession: jest.fn(async () => undefined)
            });
            if (mode === 'with prefetch')
                startSpeculativeCloudOpenPrefetch('asset-1');
            try {
                await host._openAssetInternal('asset-1', {
                    awaitLiveBridge: true
                });
            } finally {
                window.removeEventListener('fontLoaded', onFontLoaded, true);
            }
            expect(room.glyphPacks()).toBe(2);
            expect(plainBytes(ingested)).toEqual(room.oldBytes);
            expect(loadedDocumentLogCursor(window.patchSyncEngine, GLYPH)).toBe(
                OLD_LOG_ID
            );
        }
    );
});
