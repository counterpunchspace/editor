/**
 * Cycle 49 Wave 1 — TS Collab & Fustat Seed/Hydrate JSON-Purge regression tests:
 * - CT-16: post-hydration catch-up consults resolveHydrateGlyphRevision only for
 *   newlyHydratedIds.has(glyphId), not for already-resident glyphs in the same /pack pass.
 * - CT-17b:
 *   1. fillGlyphYMapFromRustDoc fast path + null fallback when backend export is absent/empty.
 *   2. PatchSyncEngine.initFromJson uses fillGlyphYMapFromRustDoc without per-glyph
 *      doc_get_path_json JSON round-trip, and falls back cleanly when unavailable.
 *   3. CloudPlugin.prepareToSeed passes Rust-backed fontJson directly (without
 *      snapshotRustDocProxy) so prepareDetachedSeedShards hits O(1) copyRustDoc.
 * - CT-18b: _canonicalizeFullStateRawFontJson calls backend.doc_canonicalize_drawings
 *   on RustDocProxy and skips the O(N) JS Proxy glyph walk, with JS fallback.
 * - CT-19: _syncTopLevelFontKeyFromYDoc('glyphCatalog') uses value directly without
 *   reading glyphCatalog/codepointIndex back out of RustDocProxy and uses indexed
 *   glyph lookup instead of O(N) proxy walks.
 */

jest.mock('../js/cloud-adapter', () => {
    const actual = jest.requireActual('../js/cloud-adapter');
    class CloudAdapter {
        constructor() {}
        hydrateDocumentSet(...args) {
            return global.__ct16HydrateDocumentSet(...args);
        }
        disconnect() {}
    }
    return { ...actual, CloudAdapter };
});

import * as Y from '../js/rust-yrs';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { fillGlyphYMapFromRustDoc } from '../js/change-bridge-ydoc';
import {
    closeRustDoc,
    openRustDoc,
    createRustDocRootView,
    getRustDocBackend,
    getRustDocHandle
} from '../js/rust-doc-store';
import { hydratedShards } from './helpers/hydrated-shards';

function makeMinimalFontJson() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'master-1',
                name: { dflt: 'Regular' },
                location: {},
                metrics: {}
            }
        ],
        glyphOrder: ['A', 'B'],
        glyphs: [
            {
                id: 'id-a',
                name: 'A',
                codepoints: [65],
                layers: [
                    {
                        id: 'layer-a-1',
                        name: 'Regular',
                        width: 600,
                        isInterpolated: false,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-1'
                        },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            },
            {
                id: 'id-b',
                name: 'B',
                codepoints: [66],
                layers: [
                    {
                        id: 'layer-b-1',
                        name: 'Regular',
                        width: 620,
                        isInterpolated: false,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-1'
                        },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ]
    };
}

function makeCatalogFont() {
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
        glyphs: [],
        glyphCatalog: {
            'id-a': entry('id-a', 'A', 65),
            'id-b': entry('id-b', 'B', 66)
        },
        codepointIndex: { 65: ['id-a'], 66: ['id-b'] }
    };
}

describe('Cycle 49 Wave 1: CT-16, CT-17b, CT-18b, CT-19', () => {
    describe('CT-16: per-glyph newlyHydratedIds.has(glyphId) catch-up check', () => {
        const savedWindow = {};

        beforeEach(() => {
            savedWindow.bridge = window.patchSyncEngine;
            savedWindow.sync = window.windowSync;
            savedWindow.role = window.windowRole;
        });

        afterEach(() => {
            window.patchSyncEngine = savedWindow.bridge;
            window.windowSync = savedWindow.sync;
            window.windowRole = savedWindow.role;
            delete global.__ct16HydrateDocumentSet;
        });

        test('already-resident glyph only consults _seenGlyphRevisions even when another glyph is newly hydrated in the same /pack pass', async () => {
            // id-a is already resident before /pack; id-b will be newly hydrated.
            const resident = new Set(['glyph:id-a']);
            const coreRevisions = new Map([
                ['id-a', 'rev-a-2'], // unseen in _seenGlyphRevisions!
                ['id-b', 'rev-b-1']
            ]);
            const appliedRevisions = new Map([['glyph:id-a', 'rev-a-1']]);
            const depsDoc = new Y.Doc();

            const bridge = {
                depsDoc,
                refreshOwnedCatalogFromYDoc() {},
                hasSparseWorkingSet: () => true,
                listSparseWorkingGlyphIds: () => ['id-a'],
                replaceSparseWorkingGlyphIds: jest.fn(),
                listLiveGlyphDocumentIds: () => [...resident],
                getGlyphRevisionToken: (glyphId) => coreRevisions.get(glyphId),
                listGlyphRevisionTokens: () =>
                    [...coreRevisions.entries()].map(([glyphId, revision]) => ({
                        glyphId,
                        revision
                    })),
                hasResidentGlyphDocument: (documentId) =>
                    resident.has(documentId),
                glyphHasCatchUpRevision: (documentId, revision) =>
                    appliedRevisions.get(documentId) === revision,
                beginDeferredAfterSync() {},
                endDeferredAfterSync() {},
                isDeletedGlyphDocument: () => false,
                isEmptyGlyphDocument: () => false,
                applyDocumentCatchUp: jest.fn((documentId) => {
                    resident.add(documentId);
                    if (documentId === 'glyph:id-b')
                        appliedRevisions.set(documentId, 'rev-b-1');
                    return true;
                }),
                encodeDocumentState: jest.fn(() => new Uint8Array([1, 2, 3])),
                unloadCleanGlyphDocuments: jest.fn(() => [])
            };

            window.patchSyncEngine = bridge;
            window.windowSync = {
                hasLinkedPeers: () => false,
                broadcastDocumentCatchUp: jest.fn()
            };
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };

            global.__ct16HydrateDocumentSet = async (
                _token,
                _roomUrl,
                documentIds
            ) => {
                // Only id-b is fetched in /pack; its revision advances in flight.
                coreRevisions.set('id-b', 'rev-b-2');
                return hydratedShards(
                    documentIds.map((documentId) => [
                        documentId,
                        new Uint8Array([7, 7])
                    ])
                );
            };

            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-ct16';
            plugin._currentFontJson = () => makeCatalogFont();
            plugin._fetchRoomToken = async () => ({
                token: 'tok',
                roomUrl: 'wss://example.test/room'
            });
            // _seenGlyphRevisions has only rev-a-1 (already satisfied) for id-a.
            plugin._seenGlyphRevisions.set('id-a', 'rev-a-1');
            const enqueueSpy = jest
                .spyOn(plugin, '_enqueueGlyphCatchUp')
                .mockImplementation(() => {});

            try {
                await plugin._hydrateOverviewGlyphs({
                    glyphNames: ['A', 'B'],
                    purpose: 'ui'
                });

                expect(enqueueSpy).toHaveBeenCalledTimes(1);
                const [ids, opts, tokenMap] = enqueueSpy.mock.calls[0];
                expect(ids).toEqual(['id-b']);
                expect(opts).toEqual({ includeUnloaded: false });
                expect(tokenMap.get('id-b')).toBe('rev-b-2');
                expect(tokenMap.has('id-a')).toBe(false);
            } finally {
                depsDoc.destroy();
            }
        });
    });

    describe('CT-17b: fillGlyphYMapFromRustDoc, initFromJson fast path, and prepareToSeed', () => {
        test('fillGlyphYMapFromRustDoc uses backend export when available and returns null when unavailable', () => {
            const backend = getRustDocBackend();
            const original = backend.yrs_map_fill_glyph_from_doc_store;
            const doc = new Y.Doc();
            const glyphMap = doc.getMap('glyph');
            try {
                // Unavailable -> null
                delete backend.yrs_map_fill_glyph_from_doc_store;
                expect(fillGlyphYMapFromRustDoc(42, 0, glyphMap)).toBeNull();

                // Available -> calls backend with (docHandle, glyphIndex, yrsHandle, mapId)
                const mockFn = jest.fn(() =>
                    JSON.stringify({ id: 'id-a', name: 'A' })
                );
                backend.yrs_map_fill_glyph_from_doc_store = mockFn;
                const result = fillGlyphYMapFromRustDoc(42, 3, glyphMap);
                expect(result).toEqual({ id: 'id-a', name: 'A' });
                expect(mockFn).toHaveBeenCalledTimes(1);
                expect(mockFn).toHaveBeenCalledWith(
                    42,
                    3,
                    doc.handle,
                    glyphMap.rustRefId
                );

                // Empty return -> null
                backend.yrs_map_fill_glyph_from_doc_store = jest.fn(() => '');
                expect(fillGlyphYMapFromRustDoc(42, 3, glyphMap)).toBeNull();
            } finally {
                if (original !== undefined) {
                    backend.yrs_map_fill_glyph_from_doc_store = original;
                } else {
                    delete backend.yrs_map_fill_glyph_from_doc_store;
                }
                doc.destroy();
            }
        });

        test('initFromJson uses fillGlyphYMapFromRustDoc without per-glyph doc_get_path_json when available, and falls back cleanly', () => {
            const backend = getRustDocBackend();
            const originalFill = backend.yrs_map_fill_glyph_from_doc_store;
            const docHandle = openRustDoc(makeMinimalFontJson());
            const rootView = createRustDocRootView(docHandle);
            const engine = new PatchSyncEngine('ct17b-fast');

            const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');
            try {
                // Fast path: mock yrs_map_fill_glyph_from_doc_store to populate glyph map via yrs_map_fill_glyph
                const glyphList = makeMinimalFontJson().glyphs;
                backend.yrs_map_fill_glyph_from_doc_store = jest.fn(
                    (_dh, glyphIndex, yrsHandle, mapId) => {
                        const g = glyphList[glyphIndex];
                        backend.yrs_map_fill_glyph(
                            yrsHandle,
                            mapId,
                            JSON.stringify(g)
                        );
                        return JSON.stringify({ id: g.id, name: g.name });
                    }
                );

                engine.initFromJson(rootView);
                expect(
                    backend.yrs_map_fill_glyph_from_doc_store
                ).toHaveBeenCalledTimes(2);
                const glyphPathReads = getPathSpy.mock.calls.filter(
                    ([, path]) =>
                        path === '["glyphs",0]' || path === '["glyphs",1]'
                );
                expect(glyphPathReads).toHaveLength(0);
                expect(engine.glyphNameForId('id-a')).toBe('A');
                expect(engine.glyphNameForId('id-b')).toBe('B');

                // Fallback path: returning "" falls back to doc_get_path_json + fillGlyphYMap
                getPathSpy.mockClear();
                backend.yrs_map_fill_glyph_from_doc_store = jest.fn(() => '');
                engine.initFromJson(rootView);
                const fallbackPathReads = getPathSpy.mock.calls.filter(
                    ([, path]) =>
                        path === '["glyphs",0]' || path === '["glyphs",1]'
                );
                expect(fallbackPathReads).toHaveLength(2);
                expect(engine.glyphNameForId('id-a')).toBe('A');
                expect(engine.glyphNameForId('id-b')).toBe('B');
            } finally {
                getPathSpy.mockRestore();
                if (originalFill !== undefined) {
                    backend.yrs_map_fill_glyph_from_doc_store = originalFill;
                } else {
                    delete backend.yrs_map_fill_glyph_from_doc_store;
                }
                engine.destroy();
                closeRustDoc(docHandle);
            }
        });

        test('CloudPlugin.prepareToSeed passes RustDocProxy directly to prepareDetachedSeedShards without snapshotRustDocProxy', async () => {
            const savedBridge = window.patchSyncEngine;
            const savedFontManager = window.fontManager;
            const docHandle = openRustDoc(makeMinimalFontJson());
            const rootView = createRustDocRootView(docHandle);
            const backend = getRustDocBackend();
            const docToJsonSpy = jest.spyOn(backend, 'doc_to_json');

            let receivedHandleInPrepare = null;
            const fakeBridge = {
                prepareDetachedSeedShards: jest.fn(({ fontJson }) => {
                    receivedHandleInPrepare = getRustDocHandle(fontJson);
                    return {
                        shards: [
                            {
                                documentId: 'font-core',
                                bytes: new Uint8Array([1, 2, 3])
                            }
                        ],
                        wroteDeps: true
                    };
                }),
                encodeDocumentStateVector: () => new Uint8Array([1])
            };

            window.patchSyncEngine = fakeBridge;
            window.fontManager = {
                currentFont: { documentState: { changeVersion: 1 } }
            };

            const plugin = new CloudPlugin();
            plugin._liveSession = {};
            plugin._currentFontJson = () => rootView;
            plugin.getSaveAsBlocker = async () => null;
            plugin.canAddGlyphs = async () => ({ allowed: true });

            try {
                await plugin.prepareToSeed();
                expect(
                    fakeBridge.prepareDetachedSeedShards
                ).toHaveBeenCalledTimes(1);
                // Must receive a live RustDocProxy (cloned handle), NOT a plain snapshot!
                expect(receivedHandleInPrepare).not.toBeNull();
                expect(typeof receivedHandleInPrepare).toBe('number');
                // snapshotRustDocProxy calls doc_to_json on the root proxy; verify it was never called!
                expect(docToJsonSpy).not.toHaveBeenCalled();
                // _lastPreparedSeed must not retain a plainFontJson or dangling proxy
                expect(plugin._lastPreparedSeed).not.toBeNull();
                expect(plugin._lastPreparedSeed.plainFontJson).toBeUndefined();
            } finally {
                docToJsonSpy.mockRestore();
                window.patchSyncEngine = savedBridge;
                window.fontManager = savedFontManager;
                closeRustDoc(docHandle);
            }
        });
    });

    describe('CT-18b: _canonicalizeFullStateRawFontJson Rust fast path + fallback', () => {
        test('uses backend.doc_canonicalize_drawings on RustDocProxy and skips JS Proxy glyph walk', () => {
            const backend = getRustDocBackend();
            const originalCanon = backend.doc_canonicalize_drawings;
            const docHandle = openRustDoc(makeMinimalFontJson());
            const rootView = createRustDocRootView(docHandle);
            const engine = new PatchSyncEngine('ct18b-fast');
            engine._attachDoc(rootView);

            const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');
            try {
                const canonMock = jest.fn(() => true);
                backend.doc_canonicalize_drawings = canonMock;
                getPathSpy.mockClear();

                engine._canonicalizeFullStateRawFontJson();

                expect(canonMock).toHaveBeenCalledTimes(1);
                expect(canonMock).toHaveBeenCalledWith(docHandle);
                expect(getPathSpy).not.toHaveBeenCalled();

                // Fallback when backend export is absent: strips isInterpolated: false & default station name
                delete backend.doc_canonicalize_drawings;
                engine._canonicalizeFullStateRawFontJson();
                const layerA = rootView.glyphs[0].layers[0];
                expect(layerA.isInterpolated).toBeUndefined();
                expect(layerA.name).toBeUndefined();
            } finally {
                getPathSpy.mockRestore();
                if (originalCanon !== undefined) {
                    backend.doc_canonicalize_drawings = originalCanon;
                } else {
                    delete backend.doc_canonicalize_drawings;
                }
                engine.destroy();
                closeRustDoc(docHandle);
            }
        });
    });

    describe('CT-19: _syncTopLevelFontKeyFromYDoc("glyphCatalog") avoids RustDocProxy re-reads and O(N) glyph walks', () => {
        test('does not read glyphCatalog or codepointIndex back out of RustDocProxy and uses indexed glyph lookup', () => {
            const backend = getRustDocBackend();
            const fontData = makeMinimalFontJson();
            fontData.glyphCatalog = {
                'id-a': {
                    glyphId: 'id-a',
                    name: 'A',
                    codepoints: [65],
                    latestGlyphRevision: '0',
                    generation: 0,
                    exported: true,
                    deleted: false
                },
                'id-b': {
                    glyphId: 'id-b',
                    name: 'B',
                    codepoints: [66],
                    latestGlyphRevision: '0',
                    generation: 0,
                    exported: true,
                    deleted: false
                }
            };
            const docHandle = openRustDoc(fontData);
            const rootView = createRustDocRootView(docHandle);
            const engine = new PatchSyncEngine('ct19-catalog');
            engine.initFromJson(rootView);

            // Warm the glyph index once
            engine._ensureFontJsonGlyphIndex(rootView.glyphs);

            const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');
            try {
                getPathSpy.mockClear();
                engine._syncTopLevelFontKeyFromYDoc('glyphCatalog');

                const catalogOrCmapReads = getPathSpy.mock.calls.filter(
                    ([, path]) =>
                        path === '["glyphCatalog"]' ||
                        path === '["codepointIndex"]'
                );
                expect(catalogOrCmapReads).toHaveLength(0);
            } finally {
                getPathSpy.mockRestore();
                engine.destroy();
                closeRustDoc(docHandle);
            }
        });
    });
});
