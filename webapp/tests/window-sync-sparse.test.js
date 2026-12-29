const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');

/** A real (complete) Yjs state: snapshots refuse bytes that are not one. */
function wholeDocState(tag) {
    const doc = new Y.Doc();
    doc.getMap('test').set('tag', tag);
    const bytes = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return bytes;
}

const { WindowSync, isLinkedPeerSnapshotSearch } = require('../js/window-sync');
const {
    createLinkedWindowCatchUpEnvelope
} = require('../js/collaboration-message');
const {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID
} = require('../js/filesystem-plugins/cloud-document-set');

const STATION_ID = 'station-regular';
const STATION_LINK = Object.freeze({
    type: 'DefaultForMaster',
    master: STATION_ID
});

function stationJson() {
    return {
        id: STATION_ID,
        name: { dflt: 'Regular' },
        location: {},
        guides: [],
        metrics: {},
        kerning: {}
    };
}

describe('linked window resident snapshot', () => {
    const previousFontManager = window.fontManager;
    const previousWindowRole = window.windowRole;
    const previousCloudPlugin = window.cloudPlugin;

    afterEach(() => {
        window.fontManager = previousFontManager;
        window.windowRole = previousWindowRole;
        window.cloudPlugin = previousCloudPlugin;
    });

    function makeSync(bridge) {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        const sync = new WindowSync(bridge, 'test-resident-snapshot');
        const sent = [];
        sync._send = (message) => sent.push(message);
        return { sync, sent };
    }

    test('snapshots every live glyph doc, not the editing subset', async () => {
        window.cloudPlugin = { isSparsePreviewOnly: () => false };
        const encodedIds = [];
        const bridge = {
            windowId: 'main',
            getFullState: () => new Uint8Array([1]),
            getChangeLog: () => [],
            getCollaborationLog: () => [],
            onLocalUpdate: () => {},
            encodeDocumentSet: () => {
                throw new Error(
                    'must not encode the whole document set at once'
                );
            },
            hasSparseWorkingSet: () => false,
            listSparseWorkingGlyphIds: () => [],
            listLiveGlyphDocumentIds: () => [
                'glyph:a-id',
                'glyph:b-id',
                'glyph:c-id'
            ],
            encodeDocumentState: (documentId) => {
                encodedIds.push(documentId);
                return wholeDocState(documentId);
            }
        };
        const { sync, sent } = makeSync(bridge);
        await sync.sendFullStateSnapshot();

        expect(encodedIds).toEqual([
            FONT_CORE_DOCUMENT_ID,
            FONT_DEPS_DOCUMENT_ID,
            'glyph:a-id',
            'glyph:b-id',
            'glyph:c-id'
        ]);
        expect(sent.map((message) => message.type)).toEqual([
            'full-state-begin',
            'full-state-glyphs',
            'full-state-end'
        ]);
        expect(sent[0].residency).toEqual({
            sparse: false,
            workingGlyphIds: [],
            residentGlyphIds: ['a-id', 'b-id', 'c-id'],
            previewOnly: false
        });
        expect(
            sent[1].documents.map((document) => document.documentId)
        ).toEqual(['glyph:a-id', 'glyph:b-id', 'glyph:c-id']);
        sync.destroy();
    });

    test('sparse residency rides with the same live glyph docs', async () => {
        window.cloudPlugin = { isSparsePreviewOnly: () => true };
        const bridge = {
            windowId: 'main',
            getChangeLog: () => [],
            getCollaborationLog: () => [],
            onLocalUpdate: () => {},
            hasSparseWorkingSet: () => true,
            listSparseWorkingGlyphIds: () => ['a-id'],
            listLiveGlyphDocumentIds: () => ['glyph:a-id', 'glyph:n-id'],
            encodeDocumentState: () => wholeDocState('2')
        };
        const { sync, sent } = makeSync(bridge);
        await sync.sendFullStateSnapshot();

        expect(sent[0].residency).toEqual({
            sparse: true,
            workingGlyphIds: ['a-id'],
            residentGlyphIds: ['a-id', 'n-id'],
            previewOnly: true
        });
        expect(
            sent
                .filter((message) => message.type === 'full-state-glyphs')
                .flatMap((message) =>
                    message.documents.map((document) => document.documentId)
                )
        ).toEqual(['glyph:a-id', 'glyph:n-id']);
        sync.destroy();
    });

    test('glyph shards are sent in batches', async () => {
        window.cloudPlugin = { isSparsePreviewOnly: () => false };
        const liveIds = Array.from(
            { length: 40 },
            (_, index) => `glyph:${index}`
        );
        const bridge = {
            windowId: 'main',
            getChangeLog: () => [],
            getCollaborationLog: () => [],
            onLocalUpdate: () => {},
            hasSparseWorkingSet: () => false,
            listSparseWorkingGlyphIds: () => [],
            listLiveGlyphDocumentIds: () => liveIds,
            encodeDocumentState: () => wholeDocState('2')
        };
        const { sync, sent } = makeSync(bridge);
        await sync.sendFullStateSnapshot();

        const glyphMessages = sent.filter(
            (message) => message.type === 'full-state-glyphs'
        );
        expect(glyphMessages).toHaveLength(2);
        expect(glyphMessages[0].documents).toHaveLength(32);
        expect(glyphMessages[1].documents).toHaveLength(8);
        expect(sent[sent.length - 1].type).toBe('full-state-end');
        expect(sent[0].transferId).toBe(sent[sent.length - 1].transferId);
        sync.destroy();
    });

    test('catch-up packets apply as document checkpoints', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const applyDocumentCatchUp = jest.fn();
        const applyRemoteUpdate = jest.fn();
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            applyDocumentCatchUp,
            applyRemoteUpdate
        };
        const sync = new WindowSync(bridge, 'test-catch-up');
        const envelope = createLinkedWindowCatchUpEnvelope(
            'glyph:a-id',
            'main'
        );
        sync._handleMessage({
            type: 'yjs-update',
            updates: [
                {
                    update: new Uint8Array([1, 2, 3]),
                    documentId: 'glyph:a-id',
                    collaborationMessage: envelope
                }
            ],
            windowId: 'main',
            sessionId: 'test'
        });
        await Promise.resolve();

        expect(applyDocumentCatchUp).toHaveBeenCalledWith(
            'glyph:a-id',
            expect.any(Uint8Array),
            [envelope]
        );
        expect(applyRemoteUpdate).not.toHaveBeenCalled();
        sync.destroy();
    });

    test('catch-up of a new glyph shard is findGlyph with layers', async () => {
        const { Font } = require('../js/babelfont-model');
        const { PatchSyncEngine } = require('../js/patch-sync-engine');
        const {
            applyCloudOwnedData
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        const previousFontModel = window.currentFontModel;
        const drawing = {
            id: 'layer-1',
            width: 600,
            master: STATION_LINK,
            shapes: []
        };
        const sourceJson = {
            upm: 1000,
            masters: [stationJson()],
            glyphs: [
                { name: 'a', id: 'id-a', layers: [drawing] },
                {
                    name: 'newcomp',
                    id: 'id-new',
                    layers: [
                        {
                            id: 'layer-new',
                            width: 600,
                            master: STATION_LINK,
                            shapes: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(sourceJson);
        const source = new PatchSyncEngine('catch-up-source');
        source.initFromJson(sourceJson);
        const bytes = source.encodeDocumentState('glyph:id-new');
        expect(bytes.byteLength).toBeGreaterThan(0);

        const linkedJson = {
            upm: 1000,
            masters: [stationJson()],
            glyphs: [{ name: 'a', id: 'id-a', layers: [{ ...drawing }] }]
        };
        applyCloudOwnedData(linkedJson);
        const linked = new PatchSyncEngine('catch-up-linked');
        linked.initFromJson(linkedJson);
        const font = new Font(linked.getFontJsonSnapshot());
        window.currentFontModel = font;
        expect(font.findGlyph('newcomp')).toBeUndefined();

        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const sync = new WindowSync(linked, 'test-catch-up-findglyph');
        const envelope = createLinkedWindowCatchUpEnvelope(
            'glyph:id-new',
            'main'
        );
        sync._handleMessage({
            type: 'yjs-update',
            updates: [
                {
                    update: bytes,
                    documentId: 'glyph:id-new',
                    collaborationMessage: envelope
                }
            ],
            windowId: 'main',
            sessionId: 'test'
        });
        await Promise.resolve();
        await Promise.resolve();

        const glyph = window.currentFontModel.findGlyph('newcomp');
        expect(glyph).toBeDefined();
        expect(Array.isArray(glyph.drawings) && glyph.drawings.length > 0).toBe(
            true
        );
        sync.destroy();
        source.destroy();
        linked.destroy();
        window.currentFontModel = previousFontModel;
    });

    test('overview hydrate broadcasts catch-up bytes for a fetched shard', async () => {
        const { PatchSyncEngine } = require('../js/patch-sync-engine');
        const { CloudAdapter } = require('../js/cloud-adapter');
        const {
            CloudPlugin
        } = require('../js/filesystem-plugins/plugins/cloud-plugin');
        const {
            applyCloudOwnedData
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        const previousSync = window.windowSync;
        const previousFontManager = window.fontManager;
        const previousPatch = window.patchSyncEngine;
        const drawing = {
            id: 'layer-1',
            width: 600,
            master: STATION_LINK,
            shapes: []
        };
        const fullJson = {
            upm: 1000,
            masters: [stationJson()],
            glyphs: [
                { name: 'a', id: 'id-a', layers: [drawing] },
                {
                    name: 'newcomp',
                    id: 'id-new',
                    layers: [
                        {
                            id: 'layer-new',
                            width: 600,
                            master: STATION_LINK,
                            shapes: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fullJson);
        const source = new PatchSyncEngine('hydrate-source');
        source.initFromJson(JSON.parse(JSON.stringify(fullJson)));
        const shardBytes = source.encodeDocumentState('glyph:id-new');
        source.destroy();

        fullJson.glyphs = fullJson.glyphs.filter((glyph) => glyph.name === 'a');
        const bridge = new PatchSyncEngine('hydrate-main');
        bridge.initFromJson(fullJson);
        bridge.beginSparseWorkingSet(['id-a']);
        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-1';
        plugin._fetchRoomToken = async () => ({
            token: 'token',
            roomUrl: 'ws://localhost:8787/room/asset-1'
        });
        plugin._refreshAssetLimitsAfterCatalogChange = async () => {};
        plugin._recomputeActiveAssetSize = () => {};
        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont: {
                babelfontData: bridge.getFontJsonSnapshot(),
                fontModel: {
                    toJSON: () => bridge.getFontJsonSnapshot()
                }
            }
        };
        const broadcastDocumentCatchUp = jest.fn();
        window.windowSync = {
            broadcastDocumentCatchUp,
            broadcastSparseResidency: jest.fn()
        };
        const hydrateSpy = jest
            .spyOn(CloudAdapter.prototype, 'hydrateDocumentSet')
            .mockImplementation(async (_token, _roomUrl, documentIds = []) => {
                const result = new Map();
                for (const documentId of documentIds) {
                    if (documentId === 'glyph:id-new') {
                        result.set(documentId, shardBytes);
                    }
                }
                return hydratedShards(result);
            });
        try {
            await plugin._hydrateOverviewGlyphs({
                glyphNames: ['newcomp'],
                purpose: 'ui'
            });
            expect(broadcastDocumentCatchUp).toHaveBeenCalledWith(
                'glyph:id-new',
                expect.any(Uint8Array)
            );
            expect(
                broadcastDocumentCatchUp.mock.calls[0][1].byteLength
            ).toBeGreaterThan(0);
        } finally {
            hydrateSpy.mockRestore();
            window.windowSync = previousSync;
            window.fontManager = previousFontManager;
            window.patchSyncEngine = previousPatch;
            bridge.destroy();
        }
    });

    test('main window serves a linked hydration request', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        const ensureSparseHydration = jest.fn(async () => ['adieresis']);
        window.cloudPlugin = { ensureSparseHydration };
        const bridge = {
            windowId: 'main',
            onLocalUpdate: () => {}
        };
        const sync = new WindowSync(bridge, 'test-hydration-request');
        const sent = [];
        sync._send = (message) => sent.push(message);
        sync._handleMessage({
            type: 'hydration-request',
            requestId: 'req-1',
            glyphNames: ['adieresis'],
            purpose: 'ui',
            windowId: 'linked',
            sessionId: 'test'
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(ensureSparseHydration).toHaveBeenCalledWith({
            text: undefined,
            glyphNames: ['adieresis'],
            purpose: 'ui'
        });
        expect(sent).toEqual([
            expect.objectContaining({
                type: 'hydration-result',
                requestId: 'req-1',
                glyphNames: ['adieresis']
            })
        ]);
        sync.destroy();
    });

    test('main window relays a glyph it already holds when serving hydration', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        window.cloudPlugin = {
            ensureSparseHydration: jest.fn(async () => ['newcomp'])
        };
        const bridge = {
            windowId: 'main',
            onLocalUpdate: () => {},
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    'id-new': { glyphId: 'id-new', name: 'newcomp' }
                }
            }),
            hasResidentGlyphDocument: () => true,
            encodeDocumentState: () => wholeDocState('9, 9')
        };
        const sync = new WindowSync(bridge, 'test-relay-held-glyph');
        const sent = [];
        sync._send = (message) => sent.push(message);
        sync._handleMessage({
            type: 'hydration-request',
            requestId: 'req-held',
            glyphNames: ['newcomp'],
            purpose: 'ui',
            windowId: 'linked',
            sessionId: 'test'
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(sent[0]).toEqual(
            expect.objectContaining({
                type: 'yjs-update'
            })
        );
        expect(sent[0].updates[0].documentId).toBe('font-core');
        expect(sent[0].updates[0].collaborationMessage.source).toBe(
            'window-sync.catch-up'
        );
        expect(sent[1].updates[0].documentId).toBe('glyph:id-new');
        expect(sent[1].updates[0].collaborationMessage.source).toBe(
            'window-sync.catch-up'
        );
        expect(sent[2]).toEqual(
            expect.objectContaining({
                type: 'hydration-result',
                requestId: 'req-held',
                glyphNames: ['newcomp']
            })
        );
        sync.destroy();
    });

    test('main window does not retry hydration for a deleted glyph (no 11.5s stall)', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        const ensureSparseHydration = jest.fn(async () => []);
        window.cloudPlugin = { ensureSparseHydration };
        window.patchSyncEngine = {
            glyphDocumentIdForName: () => null,
            hasResidentGlyphDocument: () => false
        };
        const bridge = {
            windowId: 'main',
            onLocalUpdate: () => {},
            getFontJsonSnapshot: () => ({
                glyphOrder: ['a'],
                glyphs: [{ name: 'a', id: 'id-a' }],
                glyphCatalog: {
                    'id-a': { glyphId: 'id-a', name: 'a' },
                    'id-del': {
                        glyphId: 'id-del',
                        name: 'fuzz.g251436',
                        deleted: true
                    }
                }
            })
        };
        const sync = new WindowSync(bridge, 'test-deleted-glyph-hydration');
        const sent = [];
        sync._send = (message) => sent.push(message);
        sync._handleMessage({
            type: 'hydration-request',
            requestId: 'req-del',
            glyphNames: ['fuzz.g251436'],
            purpose: 'ui',
            windowId: 'linked',
            sessionId: 'test'
        });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(ensureSparseHydration).toHaveBeenCalledTimes(1);
        expect(sent).toContainEqual(
            expect.objectContaining({
                type: 'hydration-result',
                requestId: 'req-del',
                glyphNames: []
            })
        );
        sync.destroy();
    });

    test('linked window asks for a working glyph that has no shard', async () => {
        jest.useFakeTimers();
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const ensureSparseHydration = jest.fn(async () => ['newcomp']);
        window.cloudPlugin = {
            ensureSparseHydration,
            applyRelayedSparseResidency: () => {}
        };
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            setSparseResidency: jest.fn(),
            unloadCleanGlyphDocuments: jest.fn(),
            hasResidentGlyphDocument: () => false,
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    'id-new': { glyphId: 'id-new', name: 'newcomp' }
                }
            })
        };
        const sync = new WindowSync(bridge, 'test-missing-working-body');
        sync._handleMessage({
            type: 'sparse-residency',
            residency: {
                sparse: true,
                workingGlyphIds: ['id-new'],
                residentGlyphIds: [],
                previewOnly: false
            },
            windowId: 'main',
            sessionId: 'test'
        });
        await jest.advanceTimersByTimeAsync(200);
        expect(ensureSparseHydration).toHaveBeenCalledWith({
            glyphNames: ['newcomp'],
            purpose: 'ui'
        });
        jest.useRealTimers();
        sync.destroy();
    });

    test('linked hydration request resolves when main answers', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {}
        };
        const sync = new WindowSync(bridge, 'test-hydration-result');
        const pending = sync.requestHydration({ glyphNames: ['a'] });
        sync._handleMessage({
            type: 'hydration-result',
            requestId: sync._hydrationRequests.keys().next().value,
            glyphNames: ['a', 'dieresiscomb'],
            windowId: 'main',
            sessionId: 'test'
        });
        await expect(pending).resolves.toEqual(['a', 'dieresiscomb']);
        sync.destroy();
    });

    test('a sync open does not convert the source file', () => {
        expect(
            isLinkedPeerSnapshotSearch(
                '?file=memory:///user/Fustat.glyphs&sync=true&linked=1'
            )
        ).toBe(true);
        expect(
            isLinkedPeerSnapshotSearch('?file=memory:///user/Fustat.glyphs')
        ).toBe(false);
    });

    test('a font past 96 glyphs materializes once and seeds the transferred bytes', async () => {
        const previousFontCompilation = window.fontCompilation;
        const applySnapshotBytes = jest.fn();
        const materializeSnapshotFont = jest.fn(() => ({ glyphs: [] }));
        const sendMessage = jest.fn(async () => ({ success: true }));
        let bootstrap;
        window.fontCompilation = {
            isInitialized: true,
            setWorkerCacheDocumentReady: jest.fn(),
            trackWorkerDocumentSync: (promise) => {
                bootstrap = promise;
            },
            sendMessage
        };
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            importChangeLog: jest.fn(),
            importCollaborationMessages: jest.fn(),
            setSparseResidency: jest.fn(),
            unloadCleanGlyphDocuments: jest.fn(),
            applySnapshotBytes,
            materializeSnapshotFont
        };
        const sync = new WindowSync(bridge, 'test-full-materialize');
        sync.requestFullState();

        const glyphCount = 100;
        const transferId = 'transfer-100';
        sync._handleMessage({
            type: 'full-state-begin',
            documents: [
                {
                    documentId: FONT_CORE_DOCUMENT_ID,
                    state: new Uint8Array([1])
                },
                {
                    documentId: FONT_DEPS_DOCUMENT_ID,
                    state: new Uint8Array([2])
                }
            ],
            changeLog: [],
            residency: {
                sparse: false,
                workingGlyphIds: [],
                residentGlyphIds: [],
                previewOnly: false
            },
            transferId,
            windowId: 'main',
            sessionId: 'test'
        });
        for (let index = 0; index < glyphCount; index += 32) {
            const documents = [];
            for (
                let glyphIndex = index;
                glyphIndex < Math.min(index + 32, glyphCount);
                glyphIndex += 1
            ) {
                documents.push({
                    documentId: `glyph:${glyphIndex}`,
                    state: new Uint8Array([glyphIndex])
                });
            }
            sync._handleMessage({
                type: 'full-state-glyphs',
                documents,
                transferId,
                windowId: 'main',
                sessionId: 'test'
            });
        }
        sync._handleMessage({
            type: 'full-state-end',
            glyphCount,
            transferId,
            windowId: 'main',
            sessionId: 'test'
        });
        await bootstrap;

        expect(applySnapshotBytes).toHaveBeenCalledTimes(5);
        expect(materializeSnapshotFont).toHaveBeenCalledTimes(1);
        expect(sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'seedYdoc',
                documents: expect.any(Array)
            })
        );
        expect(sendMessage.mock.calls[0][0].documents).toHaveLength(
            glyphCount + 2
        );
        sync.destroy();
        window.fontCompilation = previousFontCompilation;
    });

    test('a short snapshot does not seed the worker', async () => {
        const previousFontCompilation = window.fontCompilation;
        const materializeSnapshotFont = jest.fn(() => ({ glyphs: [] }));
        const sendMessage = jest.fn(async () => ({ success: true }));
        let bootstrap;
        window.fontCompilation = {
            isInitialized: true,
            setWorkerCacheDocumentReady: jest.fn(),
            trackWorkerDocumentSync: (promise) => {
                bootstrap = promise;
            },
            sendMessage
        };
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            importChangeLog: jest.fn(),
            importCollaborationMessages: jest.fn(),
            setSparseResidency: jest.fn(),
            unloadCleanGlyphDocuments: jest.fn(),
            applySnapshotBytes: jest.fn(),
            materializeSnapshotFont
        };
        const sync = new WindowSync(bridge, 'test-short-snapshot');
        sync.requestFullState();
        sync._handleMessage({
            type: 'full-state-begin',
            documents: [],
            changeLog: [],
            residency: {
                sparse: false,
                workingGlyphIds: [],
                residentGlyphIds: [],
                previewOnly: false
            },
            transferId: 'transfer-short',
            windowId: 'main',
            sessionId: 'test'
        });
        sync._handleMessage({
            type: 'full-state-glyphs',
            documents: [{ documentId: 'glyph:a', state: new Uint8Array([1]) }],
            transferId: 'transfer-short',
            windowId: 'main',
            sessionId: 'test'
        });
        const settled = bootstrap.catch((error) => error);
        sync._handleMessage({
            type: 'full-state-end',
            glyphCount: 2,
            transferId: 'transfer-short',
            windowId: 'main',
            sessionId: 'test'
        });

        const error = await settled;
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toMatch(/glyph count did not match/);
        expect(materializeSnapshotFont).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
        sync.destroy();
        window.fontCompilation = previousFontCompilation;
    });

    test('a hidden main window finishes a large snapshot without waiting on throttled timers', async () => {
        // Hidden tabs run setTimeout at most once a minute after a while; the
        // snapshot must not depend on timers to move between batches.
        jest.useFakeTimers();
        const previousMessageChannel = global.MessageChannel;
        // jsdom has no MessageChannel; browsers deliver it unthrottled.
        global.MessageChannel = class {
            constructor() {
                this.port1 = { onmessage: null, close() {} };
                this.port2 = {
                    postMessage: () =>
                        Promise.resolve().then(() => this.port1.onmessage?.({}))
                };
            }
        };
        try {
            window.cloudPlugin = { isSparsePreviewOnly: () => false };
            const liveIds = Array.from(
                { length: 100 },
                (_, index) => `glyph:${index}`
            );
            const { sync, sent } = makeSync({
                windowId: 'main',
                getChangeLog: () => [],
                getCollaborationLog: () => [],
                onLocalUpdate: () => {},
                hasSparseWorkingSet: () => false,
                listSparseWorkingGlyphIds: () => [],
                listLiveGlyphDocumentIds: () => liveIds,
                encodeDocumentState: () => wholeDocState('2')
            });

            await sync.sendFullStateSnapshot();

            expect(sent.map((message) => message.type).at(-1)).toBe(
                'full-state-end'
            );
            sync.destroy();
        } finally {
            global.MessageChannel = previousMessageChannel;
            jest.useRealTimers();
        }
    });

    test('a failed post aborts the snapshot and does not finish it', async () => {
        window.cloudPlugin = { isSparsePreviewOnly: () => false };
        const liveIds = Array.from(
            { length: 100 },
            (_, index) => `glyph:${index}`
        );
        const bridge = {
            windowId: 'main',
            getChangeLog: () => [],
            getCollaborationLog: () => [],
            onLocalUpdate: () => {},
            hasSparseWorkingSet: () => false,
            listSparseWorkingGlyphIds: () => [],
            listLiveGlyphDocumentIds: () => liveIds,
            encodeDocumentState: () => wholeDocState('2')
        };
        const sync = new WindowSync(bridge, 'test-failed-post');
        const sent = [];
        let glyphPosts = 0;
        sync._send = (message) => {
            if (message.type === 'full-state-glyphs') {
                glyphPosts += 1;
                if (glyphPosts === 4) {
                    return false;
                }
            }
            sent.push(message);
            return true;
        };
        await sync.sendFullStateSnapshot();

        expect(sent.map((message) => message.type)).toEqual([
            'full-state-begin',
            'full-state-glyphs',
            'full-state-glyphs',
            'full-state-glyphs',
            'full-state-abort'
        ]);
        sync.destroy();
    });

    test('a resumed main heartbeat removes the take-over dialog', () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {}
        };
        const sync = new WindowSync(bridge, 'test-main-heartbeat');
        sync._latchMainMissing();
        expect(document.getElementById('linked-make-main-banner')).toBeTruthy();
        expect(document.documentElement.dataset.linkedReadOnly).toBe('true');

        sync._handleMessage({
            type: 'main-heartbeat',
            windowId: 'main',
            sessionId: 'test',
            at: Date.now()
        });

        expect(document.getElementById('linked-make-main-banner')).toBeNull();
        expect(document.documentElement.dataset.linkedReadOnly).toBe('false');
        sync.destroy();
    });
});

describe('linked window collaborator relay', () => {
    const previousWindowRole = window.windowRole;

    afterEach(() => {
        window.windowRole = previousWindowRole;
    });

    test('keeps a relayed collaborator edit out of this window’s undo history', () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const applyRemoteUpdate = jest.fn(() => true);
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            applyRemoteUpdate
        };
        const sync = new WindowSync(bridge, 'test-collaborator-relay');
        sync._applyInboundYjsMessages(
            [
                {
                    updates: [
                        {
                            update: new Uint8Array([1]),
                            documentId: 'glyph:x',
                            fromCollaborator: true
                        },
                        {
                            update: new Uint8Array([2]),
                            documentId: 'glyph:y'
                        }
                    ]
                }
            ],
            { updateBytes: 0, collaborationMessageCount: 0 }
        );

        // The collaborator’s packet: theirs to undo, not this window’s.
        expect(applyRemoteUpdate.mock.calls[0][4]).toEqual({
            fromCollaborator: true,
            captureInUndo: false
        });
        // A packet from main (same user, same browser) stays undoable here.
        expect(applyRemoteUpdate.mock.calls[1][4]).toBeUndefined();
        sync.destroy();
    });

    test('linked window requests hydration when an undo delta arrives for an unloaded glyph before catalog resurrection', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const ensureSparseHydration = jest.fn(async () => ['fuzz.g842533']);
        const prevCloudPlugin = window.cloudPlugin;
        const prevFontManager = window.fontManager;
        window.cloudPlugin = { ensureSparseHydration };
        window.fontManager = undefined;

        const glyphId = '1bf2d229-468f-4584-bf86-c6350bc434af';
        const glyphDocId = `glyph:${glyphId}`;
        // Build a genuine non-complete Yjs delta (clock > 0).
        const doc = new Y.Doc();
        doc.transact(() => {
            doc.getMap('glyph').set('name', 'fuzz.g842533');
        });
        const svBefore = Y.encodeStateVector(doc);
        doc.transact(() => {
            doc.getMap('glyph').set('width', 500);
        });
        const undoDelta = Y.encodeStateAsUpdate(doc, svBefore);

        let catalogResurrected = false;
        const applyRemoteUpdate = jest.fn((_update, _entries, _msgs, docId) => {
            if (docId === 'catalog:0') {
                catalogResurrected = true;
            }
            return true;
        });
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            getDocumentInstance: (id) => (id === glyphDocId ? null : {}),
            hasResidentGlyphDocument: () => false,
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    [glyphId]: {
                        glyphId,
                        name: 'fuzz.g842533',
                        deleted: !catalogResurrected
                    }
                }
            }),
            applyRemoteUpdate
        };

        const sync = new WindowSync(bridge, 'test-linked-held-undo-delta');
        try {
            sync._applyInboundYjsMessages(
                [
                    {
                        updates: [
                            {
                                update: undoDelta,
                                documentId: glyphDocId
                            },
                            {
                                update: new Uint8Array([1]),
                                documentId: 'catalog:0'
                            }
                        ]
                    }
                ],
                { updateBytes: 0, collaborationMessageCount: 0 }
            );
            expect(sync.heldUntilLoadedCount(glyphDocId)).toBe(1);
            await Promise.resolve();
            await Promise.resolve();

            expect(ensureSparseHydration).toHaveBeenCalledWith({
                glyphNames: ['fuzz.g842533'],
                purpose: 'ui'
            });
        } finally {
            sync.destroy();
            window.cloudPlugin = prevCloudPlugin;
            window.fontManager = prevFontManager;
        }
    });

    test('_resolveFullStateBootstrap drains held deltas even without queued yjs messages', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const glyphDocId = 'glyph:held-boot';
        let loaded = false;
        const applyRemoteUpdate = jest.fn(() => true);
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            getDocumentInstance: (id) =>
                id === glyphDocId && !loaded ? null : {},
            hasResidentGlyphDocument: (id) =>
                id === glyphDocId ? loaded : true,
            applyRemoteUpdate
        };
        const sync = new WindowSync(bridge, 'test-bootstrap-held-drain');
        try {
            sync._heldUntilLoaded.hold(glyphDocId, {
                documentId: glyphDocId,
                update: new Uint8Array([1, 2, 3])
            });
            loaded = true;
            sync._resolveFullStateBootstrap(null);
            await Promise.resolve();
            await Promise.resolve();
            expect(applyRemoteUpdate).toHaveBeenCalledTimes(1);
            expect(sync.heldUntilLoadedCount(glyphDocId)).toBe(0);
        } finally {
            sync.destroy();
        }
    });

    test('_emitFullStateSnapshot sends full-state-abort when encoding throws mid-transfer', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
        const bridge = {
            windowId: 'main',
            onLocalUpdate: () => {},
            getChangeLog: () => [],
            getCollaborationLog: () => [],
            listLiveGlyphDocumentIds: () => ['glyph:broken'],
            encodeDocumentState: (id) => {
                if (id === 'glyph:broken') {
                    throw new Error('broken shard');
                }
                return new Uint8Array([0, 0]);
            }
        };
        const sync = new WindowSync(bridge, 'test-snapshot-abort-on-throw');
        const sent = [];
        sync._send = (msg) => {
            sent.push(msg);
            return true;
        };
        try {
            await expect(sync.sendFullStateSnapshot()).rejects.toThrow(
                'broken shard'
            );
            expect(sent.some((m) => m.type === 'full-state-abort')).toBe(true);
        } finally {
            sync.destroy();
        }
    });

    test('linked window with tombstoned glyph in _heldUntilLoaded does not loop hydration-request on font-core catch-up', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const ensureSparseHydration = jest.fn(async () => []);
        const prevFontManager = window.fontManager;
        const prevCloudPlugin = window.cloudPlugin;
        window.fontManager = { ensureSparseHydration };
        window.cloudPlugin = { ensureSparseHydration };
        const glyphDocId = 'glyph:deleted-id';
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            getDocumentInstance: (id) => (id === glyphDocId ? null : {}),
            hasResidentGlyphDocument: (id) => id !== glyphDocId,
            isDeletedGlyphDocument: (id) => id === glyphDocId,
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    'deleted-id': {
                        glyphId: 'deleted-id',
                        name: 'fuzz.g896765',
                        deleted: true
                    }
                }
            }),
            applyDocumentCatchUp: jest.fn(() => true),
            applyRemoteUpdate: jest.fn(() => true)
        };
        const sync = new WindowSync(bridge, 'test-no-tombstone-hydration-loop');
        try {
            sync._heldUntilLoaded.hold(glyphDocId, {
                documentId: glyphDocId,
                update: new Uint8Array([1, 2, 3])
            });
            // Receiving a font-core window-sync.catch-up must not request hydration.
            sync._handleMessage({
                type: 'yjs-update',
                windowId: 'main',
                sessionId: 'test',
                updates: [
                    {
                        documentId: 'font-core',
                        update: wholeDocState('1'),
                        collaborationMessage: {
                            schemaVersion: 1,
                            transactionId: 'catch-up:font-core',
                            localSequence: 1,
                            roomSequence: null,
                            baseRevision: null,
                            changes: [],
                            metadata: {
                                editType: 'font',
                                changedGlyphNames: [],
                                changedLayerIds: [],
                                workerReplayTargets: [],
                                historyItemId: 'catch-up:font-core',
                                historyAction: 'edit',
                                undoScope: 'font'
                            },
                            source: 'window-sync.catch-up',
                            label: null,
                            summary: 'catch-up',
                            windowId: 'main',
                            timestamp: Date.now()
                        }
                    }
                ]
            });
            await Promise.resolve();
            await Promise.resolve();
            expect(ensureSparseHydration).not.toHaveBeenCalled();

            // Even a direct _requestHydrationForHeldGlyph must skip the tombstoned glyph.
            sync._requestHydrationForHeldGlyph(glyphDocId);
            await Promise.resolve();
            expect(ensureSparseHydration).not.toHaveBeenCalled();
        } finally {
            sync.destroy();
            window.fontManager = prevFontManager;
            window.cloudPlugin = prevCloudPlugin;
        }
    });

    test('requestHydration coalesces identical in-flight requests so re-entrant fontModelSync compiles cannot amplify into a storm', async () => {
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {}
        };
        const sync = new WindowSync(bridge, 'test-coalesce-hydration-request');
        const sent = [];
        sync._send = (msg) => {
            sent.push(msg);
            return true;
        };
        try {
            const p1 = sync.requestHydration({
                text: 'abc',
                glyphNames: ['b', 'a'],
                purpose: 'ui'
            });
            const p2 = sync.requestHydration({
                text: 'abc',
                glyphNames: ['a', 'b', 'a'],
                purpose: 'ui'
            });
            expect(p2).toBe(p1);
            expect(sent).toHaveLength(1);
            expect(sent[0].type).toBe('hydration-request');

            sync._handleMessage({
                type: 'hydration-result',
                requestId: sent[0].requestId,
                glyphNames: ['a', 'b'],
                windowId: 'main',
                sessionId: 'test'
            });
            await expect(p1).resolves.toEqual(['a', 'b']);

            // After settlement, a subsequent request sends again.
            const p3 = sync.requestHydration({
                text: 'abc',
                glyphNames: ['a', 'b'],
                purpose: 'ui'
            });
            expect(sent).toHaveLength(2);
            sync._handleMessage({
                type: 'hydration-result',
                requestId: sent[1].requestId,
                glyphNames: ['a', 'b'],
                windowId: 'main',
                sessionId: 'test'
            });
            await expect(p3).resolves.toEqual(['a', 'b']);
        } finally {
            sync.destroy();
        }
    });

    test('full-mode linked window hydrates a live catalog glyph missing after delete+undo even without a held delta (CT-292)', async () => {
        jest.useFakeTimers();
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const ensureSparseHydration = jest.fn(async () => ['fuzz.comp']);
        const prevCloudPlugin = window.cloudPlugin;
        const prevFontManager = window.fontManager;
        window.cloudPlugin = { ensureSparseHydration };
        window.fontManager = undefined;

        const glyphId = 'ea583f75-ac5d-4988-9df9-827eb9c0597e';
        const glyphDocId = `glyph:${glyphId}`;
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            applyRemoteUpdate: jest.fn(() => true),
            hasSparseWorkingSet: () => false,
            hasResidentGlyphDocument: (docId) => docId !== glyphDocId,
            isDeletedGlyphDocument: () => false,
            listLiveCatalogGlyphIds: () => [glyphId],
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    [glyphId]: { glyphId, name: 'fuzz.comp' }
                }
            })
        };
        const sync = new WindowSync(bridge, 'test-ct292-catalog');
        try {
            sync._applyInboundYjsMessages(
                [
                    {
                        updates: [
                            {
                                update: new Uint8Array([1, 2]),
                                documentId: 'catalog:1',
                                fromCollaborator: true
                            }
                        ]
                    }
                ],
                { updateBytes: 0, collaborationMessageCount: 0 }
            );
            jest.advanceTimersByTime(250);
            await Promise.resolve();
            expect(ensureSparseHydration).toHaveBeenCalledWith({
                glyphNames: ['fuzz.comp'],
                purpose: 'ui'
            });
        } finally {
            sync.destroy();
            window.fontManager = prevFontManager;
            window.cloudPlugin = prevCloudPlugin;
            jest.useRealTimers();
        }
    });

    test('full-mode linked window hydrates missing residentGlyphIds on sparse-residency relay (CT-292)', async () => {
        jest.useFakeTimers();
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const ensureSparseHydration = jest.fn(async () => ['fuzz.comp']);
        const prevCloudPlugin = window.cloudPlugin;
        const prevFontManager = window.fontManager;
        window.cloudPlugin = {
            ensureSparseHydration,
            applyRelayedSparseResidency: jest.fn()
        };
        window.fontManager = undefined;

        const glyphId = 'ea583f75-ac5d-4988-9df9-827eb9c0597e';
        const glyphDocId = `glyph:${glyphId}`;
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            setSparseResidency: jest.fn(),
            unloadCleanGlyphDocuments: jest.fn(),
            hasSparseWorkingSet: () => false,
            hasResidentGlyphDocument: (docId) => docId !== glyphDocId,
            isDeletedGlyphDocument: () => false,
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    [glyphId]: { glyphId, name: 'fuzz.comp' }
                }
            })
        };
        const sync = new WindowSync(bridge, 'test-ct292-residency');
        try {
            sync._applySparseResidency(
                {
                    sparse: false,
                    workingGlyphIds: [],
                    residentGlyphIds: [glyphId],
                    previewOnly: false
                },
                { unload: true }
            );
            jest.advanceTimersByTime(250);
            await Promise.resolve();
            expect(ensureSparseHydration).toHaveBeenCalledWith({
                glyphNames: ['fuzz.comp'],
                purpose: 'ui'
            });
        } finally {
            sync.destroy();
            window.fontManager = prevFontManager;
            window.cloudPlugin = prevCloudPlugin;
            jest.useRealTimers();
        }
    });

    test('full-mode sparse-residency relay does not evict resident glyphs and hydrates missing catalog glyphs (CT-330)', async () => {
        jest.useFakeTimers();
        window.windowRole = {
            sessionId: 'test',
            isMainWindow: () => false,
            isLinkedWindow: () => true
        };
        const ensureSparseHydration = jest.fn(async () => ['fuzz.swapB']);
        const prevCloudPlugin = window.cloudPlugin;
        const prevFontManager = window.fontManager;
        window.cloudPlugin = {
            ensureSparseHydration,
            applyRelayedSparseResidency: jest.fn()
        };
        window.fontManager = undefined;

        const idA = '11111111-1111-4111-8111-111111111111';
        const idB = '22222222-2222-4222-8222-222222222222';
        const bridge = {
            windowId: 'linked',
            onLocalUpdate: () => {},
            setSparseResidency: jest.fn(),
            unloadCleanGlyphDocuments: jest.fn(),
            hasSparseWorkingSet: () => false,
            listLiveCatalogGlyphIds: () => [idA, idB],
            hasResidentGlyphDocument: (docId) => docId === `glyph:${idA}`,
            isDeletedGlyphDocument: () => false,
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    [idA]: { glyphId: idA, name: 'fuzz.swapA' },
                    [idB]: { glyphId: idB, name: 'fuzz.swapB' }
                }
            })
        };
        const sync = new WindowSync(bridge, 'test-ct330-full-residency');
        try {
            // Host transiently omits idB during split-catalog cyclic rename undo.
            sync._applySparseResidency(
                {
                    sparse: false,
                    workingGlyphIds: [],
                    residentGlyphIds: [idA],
                    previewOnly: false
                },
                { unload: true }
            );
            expect(bridge.unloadCleanGlyphDocuments).not.toHaveBeenCalled();
            jest.advanceTimersByTime(250);
            await Promise.resolve();
            expect(ensureSparseHydration).toHaveBeenCalledWith({
                glyphNames: ['fuzz.swapB'],
                purpose: 'ui'
            });
        } finally {
            sync.destroy();
            window.fontManager = prevFontManager;
            window.cloudPlugin = prevCloudPlugin;
            jest.useRealTimers();
        }
    });
});
