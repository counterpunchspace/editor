const Y = require('yjs');

jest.mock('../js/cloud-adapter-bootstrap', () => {
    const actual = jest.requireActual('../js/cloud-adapter-bootstrap');
    return {
        ...actual,
        fetchCloudDocumentStateWithLogId: jest.fn()
    };
});

const {
    fetchCloudDocumentStateWithLogId
} = require('../js/cloud-adapter-bootstrap');
const { CloudLiveSession } = require('../js/cloud-live-session');

function makeDocBytes(key, value) {
    const doc = new Y.Doc();
    doc.getMap('data').set(key, value);
    const bytes = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return bytes;
}

describe('CloudLiveSession._catchUpDocumentsOverHttp linked-window relay', () => {
    let savedWindowRole;
    let savedWindowSync;
    let broadcastCloudRelayUpdate;

    beforeEach(() => {
        jest.clearAllMocks();
        savedWindowRole = window.windowRole;
        savedWindowSync = window.windowSync;
        broadcastCloudRelayUpdate = jest.fn();
        window.windowRole = {
            isMainWindow: () => true,
            instanceId: 'main-win-1'
        };
        window.windowSync = {
            hasLinkedPeers: () => true,
            broadcastCloudRelayUpdate
        };
    });

    afterEach(() => {
        window.windowRole = savedWindowRole;
        window.windowSync = savedWindowSync;
    });

    test('relays active Room Layout 2 shards to linked windows after applyDocumentCatchUp', async () => {
        const states = new Map([
            ['kerning:0', { bytes: makeDocBytes('kern', -20), logId: 11 }],
            [
                'features',
                { bytes: makeDocBytes('fea', 'feature liga {}'), logId: 12 }
            ],
            ['catalog:0', { bytes: makeDocBytes('glyph', 'A'), logId: 13 }]
        ]);
        fetchCloudDocumentStateWithLogId.mockImplementation(
            async ({ documentId }) => states.get(documentId) ?? null
        );

        const events = [];
        const storedBytes = new Map();
        broadcastCloudRelayUpdate.mockImplementation((_bytes, _env, docId) => {
            events.push(`relay:${docId}`);
        });

        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            token: 'token',
            roomUrl: 'wss://rooms.example/room/asset-1',
            bridge: {
                layoutDocumentIds: () => ['kerning:0', 'features', 'catalog:0'],
                retiredLayoutDocumentIds: () => [],
                applyDocumentCatchUp: jest.fn((documentId, bytes) => {
                    events.push(`apply:${documentId}`);
                    storedBytes.set(documentId, bytes);
                    return true;
                }),
                encodeDocumentState: jest.fn(
                    (documentId) => storedBytes.get(documentId) ?? null
                )
            },
            bootstrapMode: 'skip'
        });

        await session._catchUpDocumentsOverHttp([
            'kerning:0',
            'features',
            'catalog:0'
        ]);

        expect(broadcastCloudRelayUpdate).toHaveBeenCalledTimes(3);
        for (const docId of ['kerning:0', 'features', 'catalog:0']) {
            expect(broadcastCloudRelayUpdate).toHaveBeenCalledWith(
                states.get(docId).bytes,
                expect.objectContaining({
                    source: 'window-sync.catch-up',
                    transactionId: `catch-up:${docId}`,
                    windowId: 'main-win-1'
                }),
                docId
            );
            expect(events.indexOf(`apply:${docId}`)).toBeGreaterThanOrEqual(0);
            expect(events.indexOf(`relay:${docId}`)).toBeGreaterThan(
                events.indexOf(`apply:${docId}`)
            );
        }
    });

    test('does not relay retired layout shards listed in retiredLayoutDocumentIds', async () => {
        const states = new Map([
            ['kerning:0', { bytes: makeDocBytes('kern', -15), logId: 21 }],
            [
                'kerning:retired',
                { bytes: makeDocBytes('oldKern', -5), logId: 22 }
            ],
            [
                'features',
                { bytes: makeDocBytes('fea', 'feature kern {}'), logId: 23 }
            ]
        ]);
        fetchCloudDocumentStateWithLogId.mockImplementation(
            async ({ documentId }) => states.get(documentId) ?? null
        );

        const storedBytes = new Map();
        const applyDocumentCatchUp = jest.fn((documentId, bytes) => {
            storedBytes.set(documentId, bytes);
            return true;
        });

        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            token: 'token',
            roomUrl: 'wss://rooms.example/room/asset-1',
            bridge: {
                layoutDocumentIds: () => ['kerning:0', 'features'],
                retiredLayoutDocumentIds: () => ['kerning:retired'],
                applyDocumentCatchUp,
                encodeDocumentState: jest.fn(
                    (documentId) => storedBytes.get(documentId) ?? null
                )
            },
            bootstrapMode: 'skip'
        });

        await session._catchUpDocumentsOverHttp([
            'kerning:0',
            'kerning:retired',
            'features'
        ]);

        expect(applyDocumentCatchUp).toHaveBeenCalledTimes(3);
        expect(applyDocumentCatchUp).toHaveBeenCalledWith(
            'kerning:retired',
            states.get('kerning:retired').bytes
        );

        const relayedDocIds = broadcastCloudRelayUpdate.mock.calls.map(
            (call) => call[2]
        );
        expect(relayedDocIds).toEqual(['kerning:0', 'features']);
        expect(relayedDocIds).not.toContain('kerning:retired');
    });
});
