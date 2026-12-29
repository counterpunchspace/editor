/**
 * Regression tests for CT-260 (Cycle 62 fuzz seed 65001):
 * A glyph deleted/tombstoned while its sparse hydration fetch is in flight
 * must not throw `Hydrated shard is empty:` in `afterFetchedGlyphs`, and must
 * not leave a lingering empty resident shard.
 * A genuinely live (non-deleted) empty shard must still throw.
 */

jest.mock('../js/cloud-adapter', () => {
    const actual = jest.requireActual('../js/cloud-adapter');
    class CloudAdapter {
        constructor() {}
        hydrateDocumentSet(...args) {
            return global.__hydrateDocumentSet(...args);
        }
        disconnect() {}
    }
    return { ...actual, CloudAdapter };
});

const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const { PatchSyncEngine } = require('../js/patch-sync-engine');

function makeGlyphUpdate(glyphId, name, { deleted = false } = {}) {
    const doc = new Y.Doc();
    if (!deleted) {
        const glyphMap = doc.getMap('glyph');
        glyphMap.set('id', glyphId);
        glyphMap.set('name', name);
        glyphMap.set('layers', new Y.Array());
    } else {
        // Simulate a glyph that existed and was deleted (glyph map cleared,
        // leaving Yjs DeleteSet tombstones).
        const glyphMap = doc.getMap('glyph');
        glyphMap.set('id', glyphId);
        glyphMap.set('name', name);
        glyphMap.clear();
    }
    return Y.encodeStateAsUpdate(doc);
}

function makeSparseCatalogFont() {
    const entry = (glyphId, name, codepoint) => ({
        glyphId,
        name,
        codepoints: [codepoint],
        latestGlyphRevision: '0',
        generation: 0,
        exported: true,
        deleted: false
    });
    return {
        glyphOrder: ['A', 'B'],
        masters: [{ id: 'M1', name: 'Regular', location: {} }],
        glyphs: [],
        glyphCatalog: {
            'id-a': entry('id-a', 'A', 65),
            'id-b': entry('id-b', 'B', 66)
        },
        codepointIndex: { 65: ['id-a'], 66: ['id-b'] }
    };
}

function createRealSparseEngine(fontJson, { sparse = true } = {}) {
    const engine = new PatchSyncEngine('ct260-test');
    engine.initFromJson(fontJson);
    if (sparse) {
        engine.beginSparseWorkingSet([]);
    }
    return engine;
}

describe('CT-260: hydrate-vs-delete race in afterFetchedGlyphs', () => {
    let previousGlobals;

    beforeEach(() => {
        previousGlobals = {
            bridge: window.patchSyncEngine,
            sync: window.windowSync,
            role: window.windowRole
        };
        window.windowRole = {
            isMainWindow: () => true,
            isLinkedWindow: () => false
        };
    });

    afterEach(() => {
        window.patchSyncEngine = previousGlobals.bridge;
        window.windowSync = previousGlobals.sync;
        window.windowRole = previousGlobals.role;
        delete global.__hydrateDocumentSet;
        jest.restoreAllMocks();
    });

    test('tombstoning a glyph after applyGlyphUpdate and before afterFetchedGlyphs does not throw and tears down the empty resident shard (no linked peers)', async () => {
        const fontJson = makeSparseCatalogFont();
        const engine = createRealSparseEngine(fontJson);
        window.patchSyncEngine = engine;
        window.windowSync = {
            hasLinkedPeers: () => false,
            broadcastDocumentCatchUp: jest.fn(),
            broadcastDocumentCatchUpBatch: jest.fn(),
            broadcastSparseResidency: jest.fn()
        };

        // Simulate the exact seed 65001 race:
        // 1. Fetch returns live bytes for A and already-cleared (deleted) bytes
        //    for B right before catalog tombstone arrives.
        // 2. applyGlyphUpdate runs for B while catalog still has deleted=false,
        //    leaving B resident & empty (isEmptyGlyphDocument === true).
        // 3. Before afterFetchedGlyphs runs, catalog tombstone for B lands.
        const origApply = engine.applyDocumentCatchUp.bind(engine);
        jest.spyOn(engine, 'applyDocumentCatchUp').mockImplementation(
            (docId, bytes, ...rest) => {
                const res = origApply(docId, bytes, ...rest);
                if (docId === 'glyph:id-b') {
                    // Catalog tombstone lands after applyGlyphUpdate ran.
                    engine.getDocView().glyphCatalog['id-b'] = {
                        ...engine.getDocView().glyphCatalog['id-b'],
                        deleted: true
                    };
                }
                return res;
            }
        );

        global.__hydrateDocumentSet = async () =>
            hydratedShards([
                ['glyph:id-a', makeGlyphUpdate('id-a', 'A')],
                ['glyph:id-b', makeGlyphUpdate('id-b', 'B', { deleted: true })]
            ]);

        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-ct260';
        plugin._currentFontJson = () => engine.getDocView();
        plugin._fetchRoomToken = async () => ({ token: 't', roomUrl: 'u' });

        await expect(
            plugin._hydrateOverviewGlyphs({
                glyphNames: ['A', 'B'],
                purpose: 'ui'
            })
        ).resolves.toEqual(['A']);

        // A stays resident; deleted empty shard B is torn down cleanly.
        expect(engine.hasResidentGlyphDocument('glyph:id-a')).toBe(true);
        expect(engine.hasResidentGlyphDocument('glyph:id-b')).toBe(false);
        expect(engine.isEmptyGlyphDocument('glyph:id-b')).toBe(false);
    });

    test('tombstoning a glyph in full-residency mode with linked peers does not throw, skips relay, and tears down the empty resident shard', async () => {
        const fontJson = makeSparseCatalogFont();
        const engine = createRealSparseEngine(fontJson, { sparse: false });
        window.patchSyncEngine = engine;
        const broadcastBatch = jest.fn();
        const broadcastSingle = jest.fn();
        window.windowSync = {
            hasLinkedPeers: () => true,
            peers: new Map([['peer-1', {}]]),
            broadcastDocumentCatchUpBatch: broadcastBatch,
            broadcastDocumentCatchUp: broadcastSingle,
            broadcastSparseResidency: jest.fn()
        };

        const origApply = engine.applyDocumentCatchUp.bind(engine);
        jest.spyOn(engine, 'applyDocumentCatchUp').mockImplementation(
            (docId, bytes, ...rest) => {
                const res = origApply(docId, bytes, ...rest);
                if (docId === 'glyph:id-b') {
                    engine.getDocView().glyphCatalog['id-b'] = {
                        ...engine.getDocView().glyphCatalog['id-b'],
                        deleted: true
                    };
                }
                return res;
            }
        );

        global.__hydrateDocumentSet = async () =>
            hydratedShards([
                ['glyph:id-a', makeGlyphUpdate('id-a', 'A')],
                ['glyph:id-b', makeGlyphUpdate('id-b', 'B', { deleted: true })]
            ]);

        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-ct260-linked';
        plugin._currentFontJson = () => engine.getDocView();
        plugin._fetchRoomToken = async () => ({ token: 't', roomUrl: 'u' });

        await expect(
            plugin._hydrateOverviewGlyphs({
                glyphNames: ['A', 'B'],
                purpose: 'ui'
            })
        ).resolves.toEqual(['A']);

        // Only A is relayed to linked peers; B is never relayed and is torn down.
        expect(broadcastBatch).toHaveBeenCalledTimes(1);
        const relayedDocIds = broadcastBatch.mock.calls[0][0].map(
            (item) => item.documentId
        );
        expect(relayedDocIds).toEqual(['glyph:id-a']);
        expect(engine.hasResidentGlyphDocument('glyph:id-a')).toBe(true);
        expect(engine.hasResidentGlyphDocument('glyph:id-b')).toBe(false);
    });

    test('seed 65002 race: glyph cleared in Yjs before catalog:* tombstone arrives does not throw and tears down the empty resident shard', async () => {
        const fontJson = makeSparseCatalogFont();
        const engine = createRealSparseEngine(fontJson);
        window.patchSyncEngine = engine;
        window.windowSync = {
            hasLinkedPeers: () => false,
            broadcastDocumentCatchUp: jest.fn(),
            broadcastDocumentCatchUpBatch: jest.fn(),
            broadcastSparseResidency: jest.fn()
        };

        // Exact seed 65002 race: M deleted glyph B (clearing its glyph map in
        // Yjs) and hydrate fetched the cleared shard 27ms BEFORE catalog:2's
        // deleted=true tombstone arrived on O2.
        global.__hydrateDocumentSet = async () =>
            hydratedShards([
                ['glyph:id-a', makeGlyphUpdate('id-a', 'A')],
                ['glyph:id-b', makeGlyphUpdate('id-b', 'B', { deleted: true })]
            ]);

        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-ct260-seed65002';
        plugin._currentFontJson = () => engine.getDocView();
        plugin._fetchRoomToken = async () => ({ token: 't', roomUrl: 'u' });

        await expect(
            plugin._hydrateOverviewGlyphs({
                glyphNames: ['A', 'B'],
                purpose: 'ui'
            })
        ).resolves.toEqual(['A']);

        expect(engine.hasResidentGlyphDocument('glyph:id-a')).toBe(true);
        expect(engine.hasResidentGlyphDocument('glyph:id-b')).toBe(false);
        expect(engine.isEmptyGlyphDocument('glyph:id-b')).toBe(false);
    });

    test('a genuinely live (non-deleted) empty shard STILL throws Hydrated shard is empty', async () => {
        const fontJson = makeSparseCatalogFont();
        const engine = createRealSparseEngine(fontJson);
        window.patchSyncEngine = engine;
        window.windowSync = {
            hasLinkedPeers: () => false,
            broadcastDocumentCatchUp: jest.fn(),
            broadcastDocumentCatchUpBatch: jest.fn(),
            broadcastSparseResidency: jest.fn()
        };

        // B is NOT deleted/tombstoned in catalog, yet its hydrated shard failed
        // to become resident (no deletion tombstones).
        const origApply = engine.applyDocumentCatchUp.bind(engine);
        jest.spyOn(engine, 'applyDocumentCatchUp').mockImplementation(
            (docId, bytes, ...rest) => {
                if (docId === 'glyph:id-b') {
                    return true;
                }
                return origApply(docId, bytes, ...rest);
            }
        );
        global.__hydrateDocumentSet = async () =>
            hydratedShards([
                ['glyph:id-a', makeGlyphUpdate('id-a', 'A')],
                ['glyph:id-b', makeGlyphUpdate('id-b', 'B')]
            ]);

        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-ct260-live-empty';
        plugin._currentFontJson = () => engine.getDocView();
        plugin._fetchRoomToken = async () => ({ token: 't', roomUrl: 'u' });

        await expect(
            plugin._hydrateOverviewGlyphs({
                glyphNames: ['A', 'B'],
                purpose: 'ui'
            })
        ).rejects.toThrow('Hydrated shard is empty: glyph:id-b');
    });

    test('a genuinely live (non-deleted) blank empty shard STILL throws and is never relayed when linked peers are attached', async () => {
        const fontJson = makeSparseCatalogFont();
        const engine = createRealSparseEngine(fontJson);
        window.patchSyncEngine = engine;
        const broadcastBatch = jest.fn();
        const broadcastSingle = jest.fn();
        window.windowSync = {
            hasLinkedPeers: () => true,
            peers: new Map([['peer-1', {}]]),
            broadcastDocumentCatchUpBatch: broadcastBatch,
            broadcastDocumentCatchUp: broadcastSingle,
            broadcastSparseResidency: jest.fn()
        };

        // Resident non-deleted glyph shard whose `glyph` map lacks a valid
        // `name` (so `isEmptyGlyphDocument` is true, `isDeletedEmptyGlyphShard`
        // is false because `glyph` map is non-empty, and `encodeDocumentState`
        // returns non-empty bytes): must throw `Hydrated shard is empty` and
        // must not be relayed to linked peers.
        const origApply = engine.applyDocumentCatchUp.bind(engine);
        jest.spyOn(engine, 'applyDocumentCatchUp').mockImplementation(
            (docId, bytes, ...rest) => {
                const res = origApply(docId, bytes, ...rest);
                if (docId === 'glyph:id-b') {
                    const doc = engine.getDocumentInstance('glyph:id-b');
                    doc.getMap('glyph').delete('name');
                }
                return res;
            }
        );
        global.__hydrateDocumentSet = async () =>
            hydratedShards([
                ['glyph:id-a', makeGlyphUpdate('id-a', 'A')],
                ['glyph:id-b', makeGlyphUpdate('id-b', 'B')]
            ]);

        const plugin = new CloudPlugin();
        plugin._activeAssetId = 'asset-ct260-live-empty-linked';
        plugin._currentFontJson = () => engine.getDocView();
        plugin._fetchRoomToken = async () => ({ token: 't', roomUrl: 'u' });

        await expect(
            plugin._hydrateOverviewGlyphs({
                glyphNames: ['A', 'B'],
                purpose: 'ui'
            })
        ).rejects.toThrow('Hydrated shard is empty: glyph:id-b');
        expect(broadcastBatch).not.toHaveBeenCalled();
        expect(broadcastSingle).not.toHaveBeenCalled();
    });
});
