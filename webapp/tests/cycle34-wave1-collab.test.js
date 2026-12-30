import * as Y from '../js/rust-yrs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import {
    GlyphOverviewView,
    clearSharedGlyphOutlines
} from '../js/glyph-overview-view';
import { CloudAdapter } from '../js/cloud-adapter';
import { FontCompilation } from '../js/font-compilation';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { Font } from '../js/babelfont-model';
import { commitPythonExecutionSyntheticChanges } from '../js/python-post-execution';
import { openPythonEditContext } from '../js/python-ui-sync';
import {
    createRustDocRootView,
    openRustDoc,
    closeRustDoc,
    getRustDocHandle
} from '../js/rust-doc-store';
import { createRemoteCascadePreviewHost } from '../js/change-bridge-init';

function makeSimpleFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [{ id: 'M1', name: { dflt: 'Regular' }, location: {} }],
        glyphs: [
            {
                id: 'g-a',
                name: 'a',
                layers: [
                    {
                        id: 'L1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 100, y: 0, nodetype: 'Line' },
                                    { x: 100, y: 500, nodetype: 'Line' }
                                ],
                                closed: true
                            }
                        ]
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'b',
                layers: [
                    {
                        id: 'L1',
                        width: 520,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: []
                    }
                ]
            }
        ],
        glyphOrder: ['a', 'b']
    };
}

describe('Cycle 34 Wave 1 — Collab, Perf & Mem TS fixes', () => {
    afterEach(() => {
        delete window.windowRole;
        delete window.windowSync;
        delete window.fontManager;
        delete window.patchSyncEngine;
        delete window.cloudPlugin;
    });

    test('CT-134: runWithBatchedRemoteAfterSync runs unfiltered rebuild when _afterSyncSkipped becomes true inside batch', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeSimpleFontData());
        const rebuildSpy = jest
            .spyOn(engine, '_runAfterSyncRebuild')
            .mockImplementation(() => {});

        engine.runWithBatchedRemoteAfterSync(() => {
            engine._remoteAfterSyncBatch.pending = true;
            engine._remoteAfterSyncBatch.entries.push({
                path: 'glyphs.a:layers.L1'
            });
            // Simulate a structural _emitAfterSync() inside the batch
            engine._emitAfterSync();
        });

        expect(rebuildSpy).toHaveBeenCalledTimes(1);
        expect(rebuildSpy).toHaveBeenCalledWith('remote-update');
        expect(engine._afterSyncSkipped).toBe(false);

        // When _emitAfterSync() was NOT called, passes batch.entries
        rebuildSpy.mockClear();
        engine.runWithBatchedRemoteAfterSync(() => {
            engine._remoteAfterSyncBatch.pending = true;
            engine._remoteAfterSyncBatch.entries.push({
                path: 'glyphs.a:layers.L1'
            });
        });
        expect(rebuildSpy).toHaveBeenCalledTimes(1);
        expect(rebuildSpy.mock.calls[0].slice(0, 2)).toEqual([
            'remote-update',
            [{ path: 'glyphs.a:layers.L1' }]
        ]);
        engine.destroy();
    });

    test('CT-135: replaceWorkerDocuments gates useDeltaSync on preserveLocalFont === true', async () => {
        const fc = Object.create(FontCompilation.prototype);
        fc.getActiveRustDocHandle = () => 1;
        fc.isSharedMemoryUnifiedMode = () => true;
        fc.shouldPreserveLocalFont = (opts) => Boolean(opts?.preserveLocalFont);
        fc.syncSharedFont = jest.fn().mockResolvedValue(undefined);
        window.patchSyncEngine = {
            glyphNameForId: (id) => (id === 'g-a' ? 'a' : null)
        };

        // Rename/deletion catch-up (preserveLocalFont: false) must do full sync with metaChanged: true
        await fc.replaceWorkerDocuments(
            [{ documentId: 'glyph:g-a', bytes: new Uint8Array([1]) }],
            { preserveLocalFont: false }
        );
        expect(fc.syncSharedFont).toHaveBeenLastCalledWith(
            expect.objectContaining({
                changedGlyphs: [],
                metaChanged: true,
                mergeIntoExisting: false
            })
        );

        // Additive local sparse hydration (preserveLocalFont: true) uses delta sync
        await fc.replaceWorkerDocuments(
            [{ documentId: 'glyph:g-a', bytes: new Uint8Array([1]) }],
            { preserveLocalFont: true }
        );
        expect(fc.syncSharedFont).toHaveBeenLastCalledWith(
            expect.objectContaining({
                changedGlyphs: ['a'],
                metaChanged: false,
                mergeIntoExisting: true
            })
        );
    });

    test('CT-136: CloudAdapter._applyRemoteUpdate relays full glyph state when empty glyph transitions to non-empty', () => {
        let empty = true;
        const broadcastRelay = jest.fn();
        const broadcastFullState = jest.fn();
        window.windowRole = { isMainWindow: () => true };
        window.windowSync = {
            broadcastCloudRelayUpdate: broadcastRelay,
            broadcastDocumentState: broadcastFullState,
            relayGlyphStateToLinkedWindows: broadcastFullState
        };

        const validDoc = new Y.Doc();
        validDoc.getMap('glyph').set('name', 'a');
        const validStateBytes = Y.encodeStateAsUpdate(validDoc);
        validDoc.destroy();
        const adapter = Object.create(CloudAdapter.prototype);
        adapter._documentId = 'glyph:g-a';
        adapter._partedInbound = new Map();
        adapter._bridge = {
            isEmptyGlyphDocument: () => empty,
            applyRemoteUpdate: jest.fn(() => {
                empty = false;
            }),
            encodeDocumentState: jest.fn(() => validStateBytes),
            hasLoadedDocumentState: () => true,
            getLastLocalUpdateOrigin: () => null
        };

        const ok = adapter._applyRemoteUpdate(new Uint8Array([1, 2, 3]), [
            { source: 'cloud', changes: [], metadata: {} }
        ]);
        expect(ok).toBe(true);
        // Must relay the full encoded state (`window-sync.catch-up`), NOT the raw delta [1,2,3]
        expect(adapter._bridge.encodeDocumentState).toHaveBeenCalledWith(
            'glyph:g-a'
        );
        expect(broadcastRelay).toHaveBeenCalledTimes(1);
        expect(broadcastRelay.mock.calls[0][0]).toEqual(validStateBytes);
        expect(broadcastRelay.mock.calls[0][1].source).toBe(
            'window-sync.catch-up'
        );
    });

    test('CT-137: _hasPendingCollaboratorGlyphRevision checks both awaiting-fetch and _heldGlyphRevisions', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeSimpleFontData());
        expect(engine._hasPendingCollaboratorGlyphRevision('g-a')).toBe(false);

        engine._heldGlyphRevisions.set('author:1', {
            author: 'author',
            first: Date.now(),
            entries: new Map([
                ['g-a', { glyphId: 'g-a', revision: 'author:1' }]
            ])
        });
        expect(engine._hasPendingCollaboratorGlyphRevision('g-a')).toBe(true);
        expect(engine._hasPendingCollaboratorGlyphRevision('g-b')).toBe(false);
        engine.destroy();
    });

    test('CT-138: PatchSyncEngine uses doc-level update handler instead of YrsMap.observe for layout maps', () => {
        const engine = new PatchSyncEngine();
        const layoutMap = engine.yDoc.getMap('__cp_room_layout_v1');
        const movedFromMap = engine.yDoc.getMap(
            '__cp_room_layout_moved_from_v1'
        );
        // No per-map observers should be registered on layout maps
        expect(layoutMap._observers?.size ?? 0).toBe(0);
        expect(movedFromMap._observers?.size ?? 0).toBe(0);
        engine.destroy();
    });

    test('PM-283: CloudPlugin._shallowFontJsonForGlyphs supports allowMissing for deleted glyphs without full model.toJSON', () => {
        const toJsonSpy = jest.fn(() => {
            throw new Error('full model.toJSON should not be called');
        });
        window.fontManager = {
            currentFont: {
                babelfontData: {
                    upm: 1000,
                    glyphCatalog: {
                        'g-a': { name: 'a', codepoints: [], generation: 0 },
                        'g-b': { name: 'b', codepoints: [], generation: 0 }
                    }
                },
                fontModel: {
                    toJSON: toJsonSpy,
                    resolveGlyphView: (name) =>
                        name === 'a'
                            ? {
                                  id: 'g-a',
                                  toJSON: () => ({
                                      id: 'g-a',
                                      name: 'a',
                                      layers: []
                                  })
                              }
                            : undefined
                }
            }
        };
        const plugin = Object.create(CloudPlugin.prototype);
        const shallow = plugin._shallowFontJsonForGlyphs(
            ['a', 'deleted_glyph'],
            {
                allowMissing: true
            }
        );
        expect(shallow).not.toBeNull();
        expect(shallow.glyphs).toHaveLength(1);
        expect(shallow.glyphs[0].name).toBe('a');
        expect(toJsonSpy).not.toHaveBeenCalled();
    });

    test('PM-284: syncCloudOwnedProjection with touchedGlyphIds avoids _readCatalogJson on Layout 2', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeSimpleFontData());
        engine.adoptRoomLayout({
            version: 2,
            catalogBuckets: 4,
            kerningBuckets: 4,
            generation: 1
        });
        // First write g-a so it exists in its bucket
        engine.syncCloudOwnedProjection(
            {
                glyphCatalog: {
                    'g-a': { name: 'a', codepoints: [97], generation: 0 }
                },
                codepointIndex: { 97: ['g-a'] }
            },
            { touchedGlyphIds: ['g-a'] }
        );
        // Now re-syncing unchanged g-a with touchedGlyphIds must NOT call _readCatalogJson at all
        const readCatalogSpy = jest.spyOn(engine, '_readCatalogJson');
        const catalogEntrySpy = jest.spyOn(engine, '_catalogYEntry');
        engine.syncCloudOwnedProjection(
            {
                glyphCatalog: {
                    'g-a': { name: 'a', codepoints: [97], generation: 0 }
                },
                codepointIndex: { 97: ['g-a'] }
            },
            { touchedGlyphIds: ['g-a'] }
        );
        expect(readCatalogSpy).not.toHaveBeenCalled();
        expect(catalogEntrySpy).toHaveBeenCalledWith('g-a');
        engine.destroy();
    });

    test('PM-286: Path._syncPenPointsAfterNodeMutation skips setFormatSpecificValue when pen points are unchanged', () => {
        const fontData = makeSimpleFontData();
        fontData.glyphs[0].layers[0].shapes[0].format_specific = {
            'com.counterpunch.pen': {
                version: 1,
                points: []
            }
        };
        const font = Font.fromData(fontData);
        const path = font.findGlyph('a').drawings[0].paths[0];
        const beforeFs = path.data.format_specific;
        path._syncPenPointsAfterNodeMutation(
            path.data.nodes,
            true,
            path.data.nodes,
            true
        );
        expect(path.data.format_specific).toBe(beforeFs);
    });

    test('PM-288: RustDoc-backed Python edit snapshot uses copyRustDoc CoW handle and closes it in finally without babelfontJson serialization', () => {
        const handle = openRustDoc(makeSimpleFontData());
        const rootView = createRustDocRootView(handle);
        const babelfontJsonGetter = jest.fn(() => {
            throw new Error(
                'babelfontJson should not be accessed for RustDoc fonts'
            );
        });
        const currentFont = {
            babelfontData: rootView,
            syncJsonFromModel: jest.fn(),
            get babelfontJson() {
                return babelfontJsonGetter();
            }
        };
        const appliedOps = [];
        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(() => ({ changeLogEntries: [] })),
            beginRecordingSuppression: jest.fn(() => jest.fn()),
            applySyntheticChangeSet: jest.fn((_label, ops) => {
                appliedOps.push(...ops);
            })
        };
        window.fontManager = { currentFont };
        window.patchSyncEngine = bridge;

        const ctx = openPythonEditContext(
            'font.glyphs["a"].layers[0].width = 600'
        );
        expect(ctx.beforeRustDocHandle).not.toBeNull();
        expect(ctx.beforeFontDataJson).toBeNull();
        expect(babelfontJsonGetter).not.toHaveBeenCalled();

        // Mutate glyph 'a' width in RustDoc
        rootView.glyphs[0].layers[0].width = 600;

        commitPythonExecutionSyntheticChanges(currentFont, ctx, bridge, {
            succeeded: true
        });
        expect(ctx.beforeRustDocHandle).toBeNull();
        expect(babelfontJsonGetter).not.toHaveBeenCalled();
        expect(
            appliedOps.some(
                (op) => op.path.join('.') === 'glyphs.a.layers.L1.width'
            )
        ).toBe(true);

        // Legacy non-RustDoc fallback caches babelfontJson once
        let legacyGetterCalls = 0;
        const legacyJson = JSON.stringify(makeSimpleFontData());
        const legacyFont = {
            babelfontData: null,
            syncJsonFromModel: jest.fn(),
            get babelfontJson() {
                legacyGetterCalls += 1;
                return legacyJson;
            }
        };
        commitPythonExecutionSyntheticChanges(
            legacyFont,
            {
                beforeFontDataJson: '{"upm":1000,"glyphs":[]}',
                font: legacyFont,
                bridge
            },
            bridge,
            { succeeded: true }
        );
        expect(legacyGetterCalls).toBe(1);

        if (getRustDocHandle(rootView) !== null) {
            closeRustDoc(handle);
        }
    });

    test('FH-204 overview stale-tile fix: refreshChangedGlyphTiles re-queues stale tiles when superseded by invalidating render', async () => {
        clearSharedGlyphOutlines();
        const view = Object.create(GlyphOverviewView.prototype);
        const tile = {
            glyphId: 'idotless',
            glyphName: 'idotless',
            outlineGeneration: 102,
            cachedData: { width: 295 }
        };
        view.tiles = new Map([['idotless', tile]]);
        view.pendingGlyphIds = new Set();
        view.latestGlyphRefreshGeneration = new Map();
        view.tileRefreshGeneration = 838;
        view.tileCacheReleaseGeneration = 1;
        view.outlineRenderGeneration = 102;
        view.sameLocationRepaintCount = 0;
        view.currentLocation = {};
        view.outlinePaintAllowed = true;
        view.isOverviewHidden = () => false;
        view.overviewFontIdentityKey = () => 'font-1';
        view.getTileByGlyphName = (name) =>
            name === 'idotless' ? tile : undefined;
        view.isTileOutlineFresh = (t) =>
            Boolean(t?.cachedData) &&
            t.outlineGeneration === view.outlineRenderGeneration;
        view.scheduleBatchRender = jest.fn();

        let resolveWorker;
        window.fontManager = {
            awaitWorkerCacheUpdate: () => Promise.resolve()
        };
        window.fontCompilation = {
            awaitWorkerDocumentReadyForCompile: () =>
                new Promise((resolve) => {
                    resolveWorker = resolve;
                })
        };

        const refreshPromise = view.refreshChangedGlyphTiles(['idotless']);
        await Promise.resolve();
        // Simulate an invalidating render bumping outlineRenderGeneration while refresh is awaiting worker
        view.outlineRenderGeneration = 108;
        resolveWorker();
        await refreshPromise;

        expect(view.pendingGlyphIds.has('idotless')).toBe(true);
        expect(view.scheduleBatchRender).toHaveBeenCalledTimes(1);
    });

    test('PM-291b: processBatchRender reschedules remaining pendingGlyphIds even when exiting early on generation bump', async () => {
        clearSharedGlyphOutlines();
        const view = Object.create(GlyphOverviewView.prototype);
        const tileA = {
            glyphId: 'a',
            glyphName: 'a',
            outlineGeneration: 168,
            cachedData: { width: 400 }
        };
        const tileIdotless = {
            glyphId: 'idotless',
            glyphName: 'idotless',
            outlineGeneration: 168,
            cachedData: { width: 298 }
        };
        view.tiles = new Map([
            ['a', tileA],
            ['idotless', tileIdotless]
        ]);
        view.pendingGlyphIds = new Set(['a']);
        view.isBatchRendering = false;
        view.lazyBatchSize = 240;
        view.outlineRenderGeneration = 169;
        view.tileCacheReleaseGeneration = 1;
        view.currentLocation = { wght: 400 };
        view.latestGlyphRefreshGeneration = new Map();
        view.outlinePaintAllowed = true;
        view.isOverviewHidden = () => false;
        view.overviewFontIdentityKey = () => 'font-1';
        view.isGlyphHydrated = () => true;
        view.isTileOutlineFresh = (t) =>
            Boolean(t?.cachedData) &&
            t.outlineGeneration === view.outlineRenderGeneration;
        view.scheduleBatchRender = jest.fn();

        let resolveWorker;
        window.fontManager = {
            awaitWorkerCacheUpdate: () => Promise.resolve()
        };
        window.fontCompilation = {
            awaitWorkerDocumentReadyForCompile: () =>
                new Promise((resolve) => {
                    resolveWorker = resolve;
                })
        };

        const batchPromise = view.processBatchRender(169);
        await Promise.resolve();
        // While batch 169 is in flight, outlineRenderGeneration advances to 170
        // and idotless is queued into pendingGlyphIds.
        view.outlineRenderGeneration = 170;
        view.pendingGlyphIds.add('idotless');
        resolveWorker();
        await batchPromise;

        expect(view.isBatchRendering).toBe(false);
        expect(view.pendingGlyphIds.has('idotless')).toBe(true);
        expect(view.scheduleBatchRender).toHaveBeenCalledTimes(1);
    });

    test('PM-291b: reconcileTileHydration re-queues connected hydrated tiles stranded behind outlineRenderGeneration', () => {
        const view = Object.create(GlyphOverviewView.prototype);
        const el = document.createElement('div');
        document.body.appendChild(el);
        try {
            const tile = {
                glyphId: 'idotless',
                glyphName: 'idotless',
                element: el,
                outlineGeneration: 168,
                cachedData: { width: 298 }
            };
            view.tiles = new Map([['idotless', tile]]);
            view.pendingGlyphIds = new Set();
            view.outlineRenderGeneration = 170;
            view.outlinePaintAllowed = true;
            view.isOverviewHidden = () => false;
            view.isGlyphHydrated = () => true;
            view.applyTileHydrationAppearance = jest.fn();
            view.isTileOutlineFresh = (t) =>
                Boolean(t?.cachedData) &&
                t.outlineGeneration === view.outlineRenderGeneration;
            view.scheduleBatchRender = jest.fn();

            view.reconcileTileHydration();

            expect(view.pendingGlyphIds.has('idotless')).toBe(true);
            expect(view.scheduleBatchRender).toHaveBeenCalledTimes(1);
        } finally {
            el.remove();
        }
    });

    test('PM-291b: renderGlyphOutlines preserves pendingHiddenFullOutlineRender when outlinePaintAllowed is false', async () => {
        clearSharedGlyphOutlines();
        const view = Object.create(GlyphOverviewView.prototype);
        const tile = {
            glyphId: 'idotless',
            glyphName: 'idotless',
            outlineGeneration: 168,
            cachedData: { width: 298 }
        };
        view.container = document.createElement('div');
        view.tiles = new Map([['idotless', tile]]);
        view.pendingGlyphIds = new Set();
        view.outlineRenderGeneration = 168;
        view.outlinePaintAllowed = false;
        view.pendingHiddenFullOutlineRender = null;
        view.isOverviewHidden = () => false;
        view.markViewportFullRepaint = jest.fn();

        await view.renderGlyphOutlines(
            { wght: 400 },
            { invalidateSharedOutlines: true }
        );

        expect(view.pendingHiddenFullOutlineRender).toEqual({
            location: { wght: 400 },
            invalidateSharedOutlines: true
        });
    });

    test('CT-139: linked windows never settle or repair collaborator cascades', () => {
        window.windowRole = { isLinkedWindow: () => true };
        window.cloudPlugin = { canMutateCurrentAsset: () => true };
        const writeLivePreviewDrawings = jest.fn(() => [
            { glyphName: 'aacute', layerId: 'M1' }
        ]);
        const revertLivePreviewDrawings = jest.fn();
        const bridge = {
            isReadOnly: () => false,
            writeLivePreviewDrawings,
            revertLivePreviewDrawings,
            onGlyphModelRebuilt: () => () => {},
            onCommittedChange: () => () => {}
        };
        const host = createRemoteCascadePreviewHost(bridge);
        try {
            const targets = [{ glyphName: 'aacute', layerId: 'M1' }];
            expect(host.settle(targets, [], new Set())).toEqual([]);
            expect(revertLivePreviewDrawings).toHaveBeenCalledWith(targets);
            expect(writeLivePreviewDrawings).not.toHaveBeenCalled();

            expect(host.repairComposites(['aacute'], new Set())).toEqual([]);
            expect(writeLivePreviewDrawings).not.toHaveBeenCalled();
        } finally {
            host.dispose();
        }
    });
});
