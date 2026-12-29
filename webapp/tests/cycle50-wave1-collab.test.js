/**
 * Cycle 50 Wave 1 — TS Collab & Undo/Redo regression tests:
 * - CT-21:
 *   1. _resettleDerivedDrawingsAfterOriginReplay uses fontModel lookup and passes
 *      prefetchedDrawingJson: undefined when canDirectSettle is true, taking the
 *      Rust zero-JSON settleYDrawingFromRustDoc path without calling _getFontJsonDrawing.
 *   2. _persistSettledReplayDrawingWithBackground uses fontModel background_layer_id
 *      lookup when canDirectSettle is true without calling _getFontJsonDrawing.
 * - CT-22:
 *   1. _historyReplayDrawingSyncTargets skips _canPatchDrawingFromYDoc for targets
 *      already in alreadySyncedTargets.
 *   2. _syncRemoteJsonFromYDoc excludes syncedTargets from fingerprintTargets and
 *      skips before/after _collectDrawingFingerprintSnapshot calls when empty.
 * - CT-23:
 *   1. _applyDocumentSetState duplicate-name collision in Rust batch hydrate pushes
 *      the winning shard into fallbackShards so RustDoc keeps the winner's outlines.
 *   2. _applyDocumentSetState pure fresh-glyph batch skips
 *      _rebuildGlyphNameIndexFromDocs and _rehydrateEntireFontJsonFromYDoc.
 *   3. prepareDetachedSeedShards({ alreadyDetached: true }) and CloudPlugin.prepareToSeed
 *      avoid double copyRustDoc and keep RustDoc handle ownership clean.
 * - PM-27:
 *   handleCommittedChangeRefresh fires refreshPostCommitUi off the awaited finally
 *   path for local pipelined non-axis commits, while keeping it awaited for remote
 *   and axis-changing commits.
 */

const { editedState } = require('./helpers/document-state');
import * as Y from '../js/rust-yrs';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { handleCommittedChangeRefresh } from '../js/change-bridge-init';
import { fontCompilation } from '../js/font-compilation';
import {
    openRustDoc,
    closeRustDoc,
    createRustDocRootView,
    getRustDocBackend,
    getRustDocHandle
} from '../js/rust-doc-store';

function makeMinimalFontJson(glyphs) {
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
        glyphOrder: glyphs.map((g) => g.name),
        glyphs
    };
}

function makeSimpleGlyph(id, name, width, extraLayers = []) {
    return {
        id,
        name,
        codepoints: [],
        layers: [
            {
                id: `layer-${id}`,
                name: 'Regular',
                width,
                isInterpolated: false,
                master: { type: 'DefaultForMaster', master: 'master-1' },
                shapes: [],
                anchors: [],
                guides: []
            },
            ...extraLayers
        ]
    };
}

function encodeSingleGlyphShard(glyphObj) {
    const engine = new PatchSyncEngine(`seed-${glyphObj.id}`);
    try {
        engine.initFromJson(makeMinimalFontJson([glyphObj]));
        const shards = engine.encodeDocumentSet();
        const shard = shards.find(
            (s) => s.documentId === `glyph:${glyphObj.id}`
        );
        if (!shard) throw new Error(`Missing shard for glyph:${glyphObj.id}`);
        return shard;
    } finally {
        engine.destroy();
    }
}

describe('Cycle 50 Wave 1: CT-21, CT-22, CT-23, PM-27', () => {
    describe('CT-21: direct Rust settle without _getFontJsonDrawing prefetch', () => {
        const savedFontManager = window.fontManager;

        afterEach(() => {
            window.fontManager = savedFontManager;
        });

        test('_resettleDerivedDrawingsAfterOriginReplay skips _getFontJsonDrawing and passes prefetchedDrawingJson: undefined when canDirectSettle is true', () => {
            const backend = getRustDocBackend();
            const prevMerge = backend.rust_doc_drawing_merge_to_yrs;
            if (typeof backend.rust_doc_drawing_merge_to_yrs !== 'function') {
                backend.rust_doc_drawing_merge_to_yrs = jest.fn(() => false);
            }
            const engine = new PatchSyncEngine('ct21-resettle');
            try {
                const fontJson = makeMinimalFontJson([
                    makeSimpleGlyph('id-a', 'A', 600),
                    makeSimpleGlyph('id-b', 'B', 620, [
                        {
                            id: 'bg-id-b',
                            name: 'Background',
                            width: 620,
                            isInterpolated: false,
                            is_background: true,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ])
                ]);
                fontJson.glyphs[1].layers[0].background_layer_id = 'bg-id-b';
                engine.initFromJson(fontJson);

                const fgModelA = {
                    id: 'layer-id-a',
                    master: { type: 'DefaultForMaster', master: 'master-1' },
                    getStation: () => ({ id: 'master-1' }),
                    getMatchingDrawingOnGlyph: (name) =>
                        name === 'B' ? fgModel : null
                };
                const glyphAModel = {
                    name: 'A',
                    drawings: [fgModelA],
                    findDrawingById: jest.fn((id) =>
                        id === 'layer-id-a' ? fgModelA : null
                    )
                };
                const fgModel = {
                    id: 'layer-id-b',
                    background_drawing_id: 'bg-id-b',
                    master: { type: 'DefaultForMaster', master: 'master-1' },
                    getStation: () => ({ id: 'master-1' })
                };
                const bgModel = {
                    id: 'bg-id-b',
                    is_background: true
                };
                const glyphBModel = {
                    name: 'B',
                    drawings: [fgModel, bgModel],
                    findDrawingById: jest.fn((id) =>
                        id === 'layer-id-b'
                            ? fgModel
                            : id === 'bg-id-b'
                              ? bgModel
                              : null
                    ),
                    findDrawingForStation: jest.fn(() => fgModel)
                };
                const fontModel = {
                    findGlyph: jest.fn((name) =>
                        name === 'A'
                            ? glyphAModel
                            : name === 'B'
                              ? glyphBModel
                              : null
                    ),
                    rebuildAutomaticCompositesForGlyphs: jest.fn(() => ['B']),
                    recomputeMetricsKeys: jest.fn(() => ['B'])
                };
                window.fontManager = {
                    currentFont: {
                        documentState: editedState(),
                        fontModel
                    }
                };

                const getDrawingSpy = jest.spyOn(engine, '_getFontJsonDrawing');
                const applySettledSpy = jest
                    .spyOn(engine, '_applySettledDrawingsForDocument')
                    .mockImplementation(() => []);

                const historyItem = {
                    originatingGlyphName: 'A',
                    originatingLayerId: 'layer-id-a',
                    entries: [
                        {
                            path: 'glyphs.A.layers.layer-id-a.width',
                            op: 'set',
                            value: 650,
                            newValue: 650,
                            oldValue: 600,
                            compileEditType: 'outline'
                        }
                    ],
                    touchedPaths: ['glyphs.A.layers.layer-id-a.width']
                };

                const result = engine._resettleDerivedDrawingsAfterOriginReplay(
                    historyItem,
                    new Set()
                );

                expect(getDrawingSpy).not.toHaveBeenCalled();
                expect(applySettledSpy).toHaveBeenCalledTimes(1);
                const [, settledItems] = applySettledSpy.mock.calls[0];
                expect(settledItems).toEqual([
                    {
                        glyphName: 'B',
                        drawingId: 'layer-id-b',
                        prefetchedDrawingJson: undefined
                    },
                    {
                        glyphName: 'B',
                        drawingId: 'bg-id-b',
                        prefetchedDrawingJson: undefined
                    }
                ]);
                expect(
                    result.some(
                        (t) => t.glyphName === 'B' && t.layerId === 'bg-id-b'
                    )
                ).toBe(true);
            } finally {
                if (prevMerge === undefined) {
                    delete backend.rust_doc_drawing_merge_to_yrs;
                } else {
                    backend.rust_doc_drawing_merge_to_yrs = prevMerge;
                }
                engine.destroy();
            }
        });

        test('_persistSettledReplayDrawingWithBackground uses fontModel background_layer_id when canDirectSettle is true without _getFontJsonDrawing', () => {
            const backend = getRustDocBackend();
            const prevMerge = backend.rust_doc_drawing_merge_to_yrs;
            if (typeof backend.rust_doc_drawing_merge_to_yrs !== 'function') {
                backend.rust_doc_drawing_merge_to_yrs = jest.fn(() => false);
            }
            const engine = new PatchSyncEngine('ct21-persist-bg');
            try {
                const fontJson = makeMinimalFontJson([
                    makeSimpleGlyph('id-b', 'B', 620)
                ]);
                engine.initFromJson(fontJson);

                const fgModel = {
                    id: 'layer-id-b',
                    background_drawing_id: 'bg-id-b'
                };
                const bgModel = { id: 'bg-id-b', is_background: true };
                const glyphBModel = {
                    findDrawingById: jest.fn((id) =>
                        id === 'layer-id-b'
                            ? fgModel
                            : id === 'bg-id-b'
                              ? bgModel
                              : null
                    )
                };
                window.fontManager = {
                    currentFont: {
                        fontModel: {
                            findGlyph: jest.fn((name) =>
                                name === 'B' ? glyphBModel : null
                            ),
                            recomputeMetricsKeys: jest.fn()
                        }
                    }
                };

                const getDrawingSpy = jest.spyOn(engine, '_getFontJsonDrawing');
                const persistSpy = jest
                    .spyOn(engine, '_persistSettledReplayTarget')
                    .mockImplementation(() => {});

                engine._persistSettledReplayDrawingWithBackground(
                    { glyphName: 'B', layerId: 'layer-id-b' },
                    new Set(),
                    [],
                    new Set(),
                    () => true
                );

                expect(getDrawingSpy).not.toHaveBeenCalled();
                expect(persistSpy).toHaveBeenCalledTimes(2);
                expect(persistSpy.mock.calls[0][0]).toEqual({
                    glyphName: 'B',
                    layerId: 'layer-id-b'
                });
                expect(persistSpy.mock.calls[1][0]).toEqual({
                    glyphName: 'B',
                    layerId: 'bg-id-b'
                });
            } finally {
                if (prevMerge === undefined) {
                    delete backend.rust_doc_drawing_merge_to_yrs;
                } else {
                    backend.rust_doc_drawing_merge_to_yrs = prevMerge;
                }
                engine.destroy();
            }
        });
    });

    describe('CT-22: skip redundant replay patch checks and synced fingerprint snapshots', () => {
        test('_historyReplayDrawingSyncTargets skips _canPatchDrawingFromYDoc for targets in alreadySyncedTargets', () => {
            const engine = new PatchSyncEngine('ct22-replay-targets');
            try {
                engine.initFromJson(
                    makeMinimalFontJson([
                        makeSimpleGlyph('id-a', 'A', 600),
                        makeSimpleGlyph('id-b', 'B', 620)
                    ])
                );
                const canPatchSpy = jest
                    .spyOn(engine, '_canPatchDrawingFromYDoc')
                    .mockReturnValue(true);

                const historyItem = {
                    touchedPaths: [
                        'glyphs.A.layers.layer-id-a.width',
                        'glyphs.B.layers.layer-id-b.width'
                    ],
                    entries: []
                };
                const targets = [
                    { glyphName: 'A', layerId: 'layer-id-a' },
                    { glyphName: 'B', layerId: 'layer-id-b' }
                ];
                const alreadySynced = new Set(['A\0layer-id-a']);

                const result = engine._historyReplayDrawingSyncTargets(
                    historyItem,
                    'layer',
                    targets,
                    false,
                    undefined,
                    alreadySynced
                );

                expect(result).toEqual(targets);
                expect(canPatchSpy).toHaveBeenCalledTimes(1);
                expect(canPatchSpy).toHaveBeenCalledWith({
                    glyphName: 'B',
                    layerId: 'layer-id-b'
                });
            } finally {
                engine.destroy();
            }
        });

        test('_syncRemoteJsonFromYDoc skips _collectDrawingFingerprintSnapshot when all drawing targets are already in syncedTargets', () => {
            const engine = new PatchSyncEngine('ct22-fingerprints');
            try {
                engine.initFromJson(
                    makeMinimalFontJson([makeSimpleGlyph('id-a', 'A', 600)])
                );
                const snapshotSpy = jest.spyOn(
                    engine,
                    '_collectDrawingFingerprintSnapshot'
                );

                const entries = [
                    {
                        path: 'glyphs.A.layers.layer-id-a.width',
                        op: 'set',
                        value: 650,
                        oldValue: 600,
                        undoScope: 'layer'
                    }
                ];

                // All drawing targets already synced -> skip before/after fingerprint snapshots
                engine._syncRemoteJsonFromYDoc(
                    entries,
                    new Set(['A\0layer-id-a'])
                );
                expect(snapshotSpy).not.toHaveBeenCalled();

                // Unsynced target -> fingerprint snapshots run before & after
                engine._syncRemoteJsonFromYDoc(entries, new Set());
                expect(snapshotSpy).toHaveBeenCalledTimes(2);
            } finally {
                engine.destroy();
            }
        });
    });

    describe('CT-23: batch hydrate collision recovery, pure-batch skip, and single copyRustDoc', () => {
        test('_applyDocumentSetState duplicate-name collision in Rust batch hydrate preserves winning shard outlines', () => {
            const engine = new PatchSyncEngine('ct23-collision');
            try {
                const winnerGlyph = makeSimpleGlyph('id-win', 'A', 777);
                const loserGlyph = makeSimpleGlyph('id-lose', 'A', 111);
                const extraGlyphs = [];
                for (let i = 0; i < 31; i++) {
                    extraGlyphs.push(
                        makeSimpleGlyph(`id-g${i}`, `G${i}`, 500 + i)
                    );
                }

                // Seed core catalog so 'id-win' is the catalog owner of 'A'
                const catalog = {
                    'id-win': {
                        glyphId: 'id-win',
                        name: 'A',
                        codepoints: [65],
                        latestGlyphRevision: '1',
                        generation: 0,
                        exported: true,
                        deleted: false
                    },
                    'id-lose': {
                        glyphId: 'id-lose',
                        name: 'A_old',
                        codepoints: [],
                        latestGlyphRevision: '1',
                        generation: 0,
                        exported: true,
                        deleted: false
                    }
                };
                for (const g of extraGlyphs) {
                    catalog[g.id] = {
                        glyphId: g.id,
                        name: g.name,
                        codepoints: [],
                        latestGlyphRevision: '1',
                        generation: 0,
                        exported: true,
                        deleted: false
                    };
                }

                const baseFont = makeMinimalFontJson([]);
                baseFont.glyphCatalog = catalog;
                baseFont.glyphOrder = ['A', ...extraGlyphs.map((g) => g.name)];
                engine.initFromJson(baseFont);

                // Build >= 32 fresh glyph shards with winner BEFORE loser
                const shards = [
                    encodeSingleGlyphShard(winnerGlyph),
                    ...extraGlyphs.map(encodeSingleGlyphShard),
                    encodeSingleGlyphShard(loserGlyph)
                ];

                engine.applyDocumentSetState(shards);

                // Winner's outlines (width 777) must win over loser's (width 111)
                const docView = engine.getDocView();
                const glyphA = docView.glyphs.find((g) => g.name === 'A');
                expect(glyphA).toBeDefined();
                expect(glyphA.layers[0].width).toBe(777);
                expect(engine._glyphIdByName.get('A')).toBe('id-win');
            } finally {
                engine.destroy();
            }
        });

        test('_applyDocumentSetState pure fresh-glyph batch skips _rebuildGlyphNameIndexFromDocs and _rehydrateEntireFontJsonFromYDoc', () => {
            const engine = new PatchSyncEngine('ct23-pure-batch');
            try {
                const extraGlyphs = [];
                const catalog = {};
                for (let i = 0; i < 33; i++) {
                    const g = makeSimpleGlyph(`id-p${i}`, `P${i}`, 500 + i);
                    extraGlyphs.push(g);
                    catalog[g.id] = {
                        glyphId: g.id,
                        name: g.name,
                        codepoints: [],
                        latestGlyphRevision: '1',
                        generation: 0,
                        exported: true,
                        deleted: false
                    };
                }
                const baseFont = makeMinimalFontJson([]);
                baseFont.glyphCatalog = catalog;
                baseFont.glyphOrder = extraGlyphs.map((g) => g.name);
                engine.initFromJson(baseFont);

                const shards = extraGlyphs.map(encodeSingleGlyphShard);
                const rebuildSpy = jest.spyOn(
                    engine,
                    '_rebuildGlyphNameIndexFromDocs'
                );
                const rehydrateSpy = jest.spyOn(
                    engine,
                    '_rehydrateEntireFontJsonFromYDoc'
                );

                engine.applyDocumentSetState(shards);

                expect(rebuildSpy).not.toHaveBeenCalled();
                expect(rehydrateSpy).not.toHaveBeenCalled();
            } finally {
                engine.destroy();
            }
        });

        test('prepareDetachedSeedShards({ alreadyDetached: true }) avoids a second copyRustDoc and preserves caller RustDoc handle', () => {
            const engine = new PatchSyncEngine('ct23-detached');
            const backend = getRustDocBackend();
            const rawFont = makeMinimalFontJson([
                makeSimpleGlyph('id-a', 'A', 600)
            ]);
            const callerHandle = openRustDoc(rawFont);
            const callerView = createRustDocRootView(callerHandle);
            const cloneSpy = jest.spyOn(backend, 'doc_copy');
            try {
                engine.initFromJson(rawFont);
                const owned = {
                    glyphCatalog: {
                        'id-a': {
                            glyphId: 'id-a',
                            name: 'A',
                            codepoints: [65],
                            latestGlyphRevision: '1',
                            generation: 0,
                            exported: true,
                            deleted: false
                        }
                    },
                    codepointIndex: { 65: ['id-a'] }
                };
                const layout = {
                    version: 2,
                    catalogShards: 1,
                    kerningShards: 1
                };

                cloneSpy.mockClear();
                const res = engine.prepareDetachedSeedShards({
                    owned,
                    fontJson: callerView,
                    layout,
                    alreadyDetached: true
                });

                expect(res.wroteDeps).toBe(true);
                expect(res.shards.length).toBeGreaterThan(0);
                // Must NOT call doc_clone again when alreadyDetached: true
                expect(cloneSpy).not.toHaveBeenCalled();
                // Caller handle must still be open & readable after clone.destroy()
                expect(getRustDocHandle(callerView)).toBe(callerHandle);
                expect(callerView.upm).toBe(1000);
            } finally {
                cloneSpy.mockRestore();
                closeRustDoc(callerHandle);
                engine.destroy();
            }
        });

        test('CloudPlugin.prepareToSeed passes alreadyDetached: true on live cloud session and clones RustDoc only once', async () => {
            const savedBridge = window.patchSyncEngine;
            const savedFontManager = window.fontManager;
            const backend = getRustDocBackend();
            const rawFont = makeMinimalFontJson([
                makeSimpleGlyph('id-a', 'A', 600)
            ]);
            const liveHandle = openRustDoc(rawFont);
            const liveView = createRustDocRootView(liveHandle);
            const cloneSpy = jest.spyOn(backend, 'doc_copy');
            const closeSpy = jest.spyOn(backend, 'doc_close');

            const engine = new PatchSyncEngine('ct23-cloud-saveas');
            try {
                engine.initFromJson(rawFont);
                const prepareSpy = jest.spyOn(
                    engine,
                    'prepareDetachedSeedShards'
                );
                window.patchSyncEngine = engine;
                window.fontManager = {
                    currentFont: { documentState: { changeVersion: 1 } }
                };

                const plugin = new CloudPlugin();
                plugin._liveSession = { assetId: 'asset-a' };
                plugin._currentFontJson = () => liveView;
                plugin.getSaveAsBlocker = async () => null;
                plugin.canAddGlyphs = async () => ({ allowed: true });

                cloneSpy.mockClear();
                closeSpy.mockClear();

                await plugin.prepareToSeed();

                expect(prepareSpy).toHaveBeenCalledTimes(1);
                expect(prepareSpy.mock.calls[0][0].alreadyDetached).toBe(true);
                // Only 1 copyRustDoc (from CloudPlugin.prepareToSeed), not 2!
                expect(cloneSpy).toHaveBeenCalledTimes(1);
                // Cloned handle closed cleanly in finally (plus any empty doc in clone)
                const clonedHandleReturned = cloneSpy.mock.results[0].value;
                const closedHandles = closeSpy.mock.calls.map((c) => c[0]);
                expect(
                    closedHandles.filter((h) => h === clonedHandleReturned)
                ).toHaveLength(1);
                // Original live handle untouched
                expect(closedHandles).not.toContain(liveHandle);
            } finally {
                cloneSpy.mockRestore();
                closeSpy.mockRestore();
                window.patchSyncEngine = savedBridge;
                window.fontManager = savedFontManager;
                closeRustDoc(liveHandle);
                engine.destroy();
            }
        });
    });

    describe('PM-27: defer post-commit UI refresh off awaited finally for local pipelined non-axis commits', () => {
        test('local pipelined non-axis commit resolves before overview refresh settles, while remote and axis commits still await it', async () => {
            const prevFc = window.fontCompilation;
            const prevFm = window.fontManager;
            const prevGc = window.glyphCanvas;
            const prevOverview = window.glyphOverviewInstance;
            const prevFilter = window.glyphOverviewFilterManager;

            const awaitWorkerSpy = jest
                .spyOn(fontCompilation, 'awaitWorkerDocumentReadyForCompile')
                .mockImplementation(() => Promise.resolve());

            try {
                let resolveOverview;
                const makePendingOverview = () =>
                    new Promise((r) => {
                        resolveOverview = r;
                    });
                const syncGlyphsMock = jest.fn(() => makePendingOverview());
                const updateAxesUiMock = jest.fn(() => makePendingOverview());

                window.glyphOverviewInstance = {
                    isOverviewHidden: () => false,
                    syncGlyphs: syncGlyphsMock,
                    refreshGlyphs: syncGlyphsMock
                };
                window.glyphOverviewFilterManager = null;
                window.glyphCanvas = {
                    outlineEditor: {
                        active: true,
                        selectedDrawingId: 'M1',
                        currentGlyphName: 'A',
                        parseGlyphStack: () => [{ glyphName: 'A' }],
                        canRefreshSelectedDrawingFromModelExactly: () => true,
                        refreshFromCommittedModel: jest.fn(() => true),
                        syncCommittedGlyphDrawingsFromModel: jest.fn(),
                        refreshVisualStateAfterCommittedModelSync: jest.fn()
                    },
                    axesManager: {
                        updateAxesUI: updateAxesUiMock
                    },
                    render: jest.fn(),
                    updatePropertyPanel: jest.fn(),
                    hasPendingIdleViewLock: () => false
                };
                window.fontCompilation = {
                    isSharedMemoryUnifiedMode: () => true,
                    hasWorkerCacheDocument: () => true
                };
                window.fontManager = {
                    currentFont: {
                        babelfontData: { glyphs: [] },
                        fontModel: {
                            findGlyph: () => ({
                                findDrawingById: () => ({
                                    id: 'M1',
                                    is_background: false,
                                    isAutomaticAlignedDrawing: () => false
                                })
                            })
                        }
                    },
                    workerCacheUpdatePromise: null,
                    canPipelineBehindSyncSharedFont: () => true
                };

                const requestCompile = jest.fn(async () => {});
                const nonAxisEntry = {
                    path: 'glyphOrder',
                    op: 'set',
                    value: ['A'],
                    oldValue: [],
                    compileChangeSource: 'outline-edit',
                    compileEditType: 'outline',
                    glyphRenames: []
                };

                // 1. Local pipelined non-axis commit: resolves WITHOUT waiting for syncGlyphs
                let localDone = false;
                const localPromise = handleCommittedChangeRefresh(
                    [nonAxisEntry],
                    'local',
                    { requestCompile }
                ).then(() => {
                    localDone = true;
                });
                await new Promise((r) => setTimeout(r, 10));
                expect(syncGlyphsMock).toHaveBeenCalledTimes(1);
                expect(localDone).toBe(true);
                resolveOverview();
                await localPromise;

                // 2. Remote commit: STILL awaits syncGlyphs before resolving
                syncGlyphsMock.mockClear();
                let remoteDone = false;
                const remotePromise = handleCommittedChangeRefresh(
                    [nonAxisEntry],
                    'remote',
                    { requestCompile }
                ).then(() => {
                    remoteDone = true;
                });
                await new Promise((r) => setTimeout(r, 10));
                expect(syncGlyphsMock).toHaveBeenCalledTimes(1);
                expect(remoteDone).toBe(false);
                resolveOverview();
                await remotePromise;
                expect(remoteDone).toBe(true);

                // 3. Local axis-changing commit: STILL awaits updateAxesUI before resolving
                updateAxesUiMock.mockClear();
                let axisDone = false;
                const axisPromise = handleCommittedChangeRefresh(
                    [
                        {
                            path: 'axes.0.default',
                            op: 'set',
                            value: 500,
                            oldValue: 400,
                            compileChangeSource: 'axes-edit',
                            compileEditType: null,
                            glyphRenames: []
                        }
                    ],
                    'local',
                    { requestCompile }
                ).then(() => {
                    axisDone = true;
                });
                await new Promise((r) => setTimeout(r, 10));
                expect(updateAxesUiMock).toHaveBeenCalledTimes(1);
                expect(axisDone).toBe(false);
                resolveOverview();
                await axisPromise;
                expect(axisDone).toBe(true);
            } finally {
                awaitWorkerSpy.mockRestore();
                window.fontCompilation = prevFc;
                window.fontManager = prevFm;
                window.glyphCanvas = prevGc;
                window.glyphOverviewInstance = prevOverview;
                window.glyphOverviewFilterManager = prevFilter;
            }
        });
    });
});
