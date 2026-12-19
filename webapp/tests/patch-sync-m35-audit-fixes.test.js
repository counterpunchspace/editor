const Y = require('yjs');
const { Font } = require('../js/babelfont-model');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    getYPath,
    readLiveIndexedPairIds,
    stabilizeIndexedMapPath
} = require('../js/change-bridge-ydoc');
const {
    recomposeStaleComposites,
    refreshGlyphOverviewFromGlyphNames
} = require('../js/change-bridge-init');
const { remapFeatureVariationAxisRules } = require('../js/font-info');
const {
    GlyphOverviewView,
    clearSharedGlyphOutlines
} = require('../js/glyph-overview-view');
const { WindowSync } = require('../js/window-sync');

function makeFontJson() {
    return {
        upm: 1000,
        axes: [{ tag: 'wght', min: 100, default: 400, max: 900 }],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: { XHeight: 500 },
                kerning: {},
                kerning_rtl: {}
            }
        ],
        glyphOrder: ['a', 'dieresiscomb', 'adieresis'],
        glyphs: [
            {
                id: 'glyph-a',
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: [],
                        anchors: [
                            { id: 'anc-top', name: 'top', x: 250, y: 500 }
                        ]
                    }
                ]
            },
            {
                id: 'glyph-dieresis',
                name: 'dieresiscomb',
                codepoints: [776],
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 0,
                        shapes: [],
                        anchors: [
                            { id: 'anc-mark', name: '_top', x: 0, y: 500 }
                        ]
                    }
                ]
            },
            {
                id: 'glyph-adieresis',
                name: 'adieresis',
                codepoints: [228],
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        width: 500,
                        shapes: []
                    }
                ]
            }
        ],
        features: {
            features: [
                ['liga', { code: 'sub f i by fi;' }],
                ['ss01', { code: 'sub a by a.ss01;' }]
            ],
            prefixes: {},
            classes: {}
        }
    };
}

describe('Mega-Round 35 sync/bridge audit fixes', () => {
    afterEach(() => {
        delete window.windowRole;
        delete window.fontManager;
    });

    test('#1543.1 WindowSync._serveHydrationRequest relays dependency-closure glyphs returned by ensureSparseHydration', async () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeFontJson());

        const originalBC = global.BroadcastChannel;
        class FakeBroadcastChannel {
            constructor() {
                this.onmessage = null;
            }
            postMessage() {}
            close() {}
        }
        global.BroadcastChannel = FakeBroadcastChannel;

        let sync;
        try {
            window.windowRole = {
                isMainWindow: () => true,
                isLinkedWindow: () => false
            };
            window.fontManager = {
                ensureSparseHydration: jest
                    .fn()
                    .mockResolvedValue(['adieresis', 'a', 'dieresiscomb'])
            };

            sync = new WindowSync(engine, 'm35-hydration-test');
            const relayedBatches = [];
            sync.broadcastDocumentCatchUpBatch = jest.fn((batch) => {
                relayedBatches.push(batch.map((item) => item.documentId));
            });
            sync._relayFontCoreCatalog = jest.fn();
            const sentMessages = [];
            sync._send = jest.fn((msg) => {
                sentMessages.push(msg);
                return true;
            });

            sync._serveHydrationRequest({
                type: 'hydration-request',
                requestId: 'req-1',
                glyphNames: ['adieresis'],
                purpose: 'ui',
                windowId: 'linked-1',
                sessionId: sync._sessionId
            });
            await sync._hydrationServeChain;

            expect(relayedBatches).toHaveLength(1);
            expect(relayedBatches[0]).toEqual(
                expect.arrayContaining([
                    'glyph:glyph-adieresis',
                    'glyph:glyph-a',
                    'glyph:glyph-dieresis'
                ])
            );
            expect(relayedBatches[0]).toHaveLength(3);
            expect(sentMessages).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        type: 'hydration-result',
                        requestId: 'req-1',
                        glyphNames: ['adieresis', 'a', 'dieresiscomb']
                    })
                ])
            );
        } finally {
            sync?.destroy();
            global.BroadcastChannel = originalBC;
        }
    });

    test('#1543.2 _deriveHistoryTarget uses live deduplicated featureOrder when stale/duplicate IDs precede target', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeFontJson());

        const featuresMap = engine.fontMap.get('features');
        const byId = featuresMap.get('featuresById');
        const order = featuresMap.get('featureOrder');
        const [firstId, secondId] = order.toArray();

        // Simulate concurrent delete + duplicate move entries before secondId
        engine.yDoc.transact(() => {
            order.insert(0, ['deleted-stale-id', firstId]);
        });

        expect(readLiveIndexedPairIds(byId, order, 'features')).toEqual([
            firstId,
            secondId
        ]);

        const target = engine._deriveHistoryTarget([
            'features',
            'features',
            secondId,
            1,
            'code'
        ]);
        expect(target).toEqual({
            type: 'feature',
            key: 'feature:ss01:1',
            label: 'ss01'
        });
    });

    test('#1543.3 getYPath unwraps terminal feature entry to [tag, code] for stabilized string IDs', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeFontJson());

        const numericPath = ['features', 'features', 1];
        const stabilizedPath = stabilizeIndexedMapPath(
            engine.fontMap,
            numericPath
        );
        expect(typeof stabilizedPath[2]).toBe('string');

        const byIndex = getYPath(engine.fontMap, numericPath);
        const byId = getYPath(engine.fontMap, stabilizedPath);
        expect(byId).toEqual(byIndex);
        expect(byId).toEqual(['ss01', { code: 'sub a by a.ss01;' }]);

        // Non-terminal path still resolves inside the Y.Map
        const codeValue = getYPath(engine.fontMap, [...stabilizedPath, 1]);
        expect(codeValue instanceof Y.Map).toBe(true);
        expect(codeValue.get('code')).toBe('sub a by a.ss01;');
    });

    test('#1543.4 applySyntheticChangeSet stabilizes indexed-map numeric paths for set operations', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeFontJson());

        const order = engine.fontMap.get('features').get('featureOrder');
        const secondFeatureId = order.toArray()[1];

        engine.applySyntheticChangeSet(
            'Update feature & anchor',
            [
                {
                    op: 'set',
                    path: ['features', 'features', 1, 1, 'code'],
                    oldValue: 'sub a by a.ss01;',
                    newValue: 'sub a by a.alt;'
                },
                {
                    op: 'set',
                    path: ['glyphs', 'a', 'layers', 'M1', 'anchors', 0, 'x'],
                    oldValue: 250,
                    newValue: 275
                }
            ],
            { compileChangeSource: 'font-info', compileEditType: 'feature' }
        );

        const paths = engine.getChangeLog().map((entry) => entry.path);
        expect(paths).toContain(`features.features.${secondFeatureId}.1.code`);
        expect(paths).toContain('glyphs.a:layers.M1:anchors.anc-top.x');
    });

    test('#1543.5 recomposeStaleComposites skips non-resident glyphs before drawing loop and shares/evicts sourceDataCache', () => {
        const seenCaches = [];
        const mutatedCacheKey = {};
        const drawAdieresis = {
            id: 'M1',
            components: [{ reference: 'a' }],
            getMatchingDrawingOnGlyph: jest.fn(() => ({ id: 'M1' })),
            isAutomaticAlignedDrawing: () => true,
            invalidateContentCaches: jest.fn(),
            invalidateLayoutCache: jest.fn(),
            getAutomaticCompositionSourceCacheKey: () => mutatedCacheKey,
            rebuildAutomaticComposition: jest.fn((cache) => {
                seenCaches.push(cache);
                cache.set(mutatedCacheKey, { cached: true });
                return true;
            })
        };
        const drawAacute = {
            id: 'M1',
            components: [{ reference: 'a' }],
            getMatchingDrawingOnGlyph: jest.fn(() => ({ id: 'M1' })),
            isAutomaticAlignedDrawing: () => true,
            invalidateContentCaches: jest.fn(),
            invalidateLayoutCache: jest.fn(),
            getAutomaticCompositionSourceCacheKey: () => ({}),
            rebuildAutomaticComposition: jest.fn((cache) => {
                seenCaches.push(cache);
                return false;
            })
        };
        const drawNonResidentDep = {
            id: 'M1',
            components: [{ reference: 'missingBase' }],
            getMatchingDrawingOnGlyph: jest.fn(() => ({ id: 'M1' })),
            isAutomaticAlignedDrawing: jest.fn(() => true),
            invalidateContentCaches: jest.fn(),
            invalidateLayoutCache: jest.fn(),
            rebuildAutomaticComposition: jest.fn(() => true)
        };

        const glyphsByName = new Map([
            ['a', { drawings: [{ id: 'M1', components: [] }] }],
            ['missingBase', { drawings: [{ id: 'M1', components: [] }] }],
            ['adieresis', { drawings: [drawAdieresis] }],
            ['aacute', { drawings: [drawAacute] }],
            ['brokenComp', { drawings: [drawNonResidentDep] }]
        ]);

        window.fontManager = {
            currentFont: {
                fontModel: {
                    collectComponentDependentGlyphs: () =>
                        new Set(['adieresis', 'aacute', 'brokenComp']),
                    findGlyph: (name) => glyphsByName.get(name)
                }
            }
        };

        const residentIds = new Set([
            'glyph:a',
            'glyph:adieresis',
            'glyph:aacute',
            'glyph:brokenComp'
        ]);
        const fakeBridge = {
            glyphDocumentIdForName: (name) => `glyph:${name}`,
            hasResidentGlyphDocument: (docId) => residentIds.has(docId),
            livePreviewDrawingDiffers: () => true,
            revertLivePreviewDrawings: jest.fn()
        };

        const stale = recomposeStaleComposites(fakeBridge, ['a']);

        // Non-resident dependency composite was skipped before per-drawing resolution
        expect(
            drawNonResidentDep.getMatchingDrawingOnGlyph
        ).not.toHaveBeenCalled();
        expect(
            drawNonResidentDep.rebuildAutomaticComposition
        ).not.toHaveBeenCalled();

        // Both resident composites received the same WeakMap cache instance
        expect(seenCaches).toHaveLength(2);
        expect(seenCaches[0]).toBeInstanceOf(WeakMap);
        expect(seenCaches[0]).toBe(seenCaches[1]);

        // Mutated drawing evicted its cache key from the shared WeakMap
        expect(seenCaches[0].has(mutatedCacheKey)).toBe(false);
        expect(stale).toEqual([{ glyphName: 'adieresis', layerId: 'M1' }]);
    });

    test('Path._reverseDirection normalizes closed cubic contour node types (no Curve with 0 offcurves or Line after 2 offcurves)', () => {
        const fontJson = makeFontJson();
        fontJson.glyphs[0].layers[0].shapes = [
            {
                id: 'path-1',
                closed: true,
                nodes: [
                    { id: 'n0', x: 0, y: 0, nodetype: 'Line', smooth: false },
                    { id: 'n1', x: 0, y: 500, nodetype: 'Line', smooth: false },
                    {
                        id: 'c1',
                        x: 150,
                        y: 520,
                        nodetype: 'OffCurve',
                        smooth: false
                    },
                    {
                        id: 'c2',
                        x: 350,
                        y: 520,
                        nodetype: 'OffCurve',
                        smooth: false
                    },
                    {
                        id: 'n2',
                        x: 500,
                        y: 500,
                        nodetype: 'Curve',
                        smooth: false
                    },
                    { id: 'n3', x: 500, y: 0, nodetype: 'Line', smooth: false }
                ]
            }
        ];
        const font = new Font(fontJson);
        const path = font.findGlyph('a').drawings[0].shapes[0].asPath();

        expect(path._reverseDirection()).toBe(true);
        expect(path.nodes.map((n) => [n.x, n.y, n.nodetype])).toEqual([
            [0, 0, 'Line'],
            [500, 0, 'Line'],
            [500, 500, 'Line'],
            [350, 520, 'OffCurve'],
            [150, 520, 'OffCurve'],
            [0, 500, 'Curve']
        ]);

        // Reversing a second time restores original direction and node types
        expect(path._reverseDirection()).toBe(true);
        expect(path.nodes.map((n) => [n.x, n.y, n.nodetype])).toEqual([
            [0, 0, 'Line'],
            [0, 500, 'Line'],
            [150, 520, 'OffCurve'],
            [350, 520, 'OffCurve'],
            [500, 500, 'Curve'],
            [500, 0, 'Line']
        ]);
    });

    test('Path.closed = false normalizes node 0 to Move, strips trailing cubic closing offcurves, and undo restores both', () => {
        const fontJson = makeFontJson();
        fontJson.glyphs[0].layers[0].shapes = [
            {
                id: 'path-cubic-close',
                closed: true,
                nodes: [
                    {
                        id: 'n0',
                        x: 60,
                        y: -200,
                        nodetype: 'Curve',
                        smooth: false
                    },
                    {
                        id: 'n1',
                        x: 60,
                        y: 150,
                        nodetype: 'Line',
                        smooth: false
                    },
                    {
                        id: 'n2',
                        x: 60,
                        y: 500,
                        nodetype: 'Line',
                        smooth: false
                    },
                    {
                        id: 'n3',
                        x: 160,
                        y: -200,
                        nodetype: 'Line',
                        smooth: false
                    },
                    {
                        id: 'c1',
                        x: 127,
                        y: -200,
                        nodetype: 'OffCurve',
                        smooth: false
                    },
                    {
                        id: 'c2',
                        x: 93,
                        y: -200,
                        nodetype: 'OffCurve',
                        smooth: false
                    }
                ]
            }
        ];

        const engine = new PatchSyncEngine();
        engine.initFromJson(fontJson);
        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = engine;
        try {
            const font = new Font(engine.getFontJsonSnapshot());
            const path = font.findGlyph('a').drawings[0].shapes[0].asPath();

            path.closed = false;
            expect(path.closed).toBe(false);
            expect(path.nodes.map((n) => [n.x, n.y, n.nodetype])).toEqual([
                [60, -200, 'Move'],
                [60, 150, 'Line'],
                [60, 500, 'Line'],
                [160, -200, 'Line']
            ]);

            // Undo atomically restores closed=true AND the closing cubic offcurves
            const undoResult = engine.undo('a', 'M1');
            expect(undoResult).not.toBeNull();
            const restoredFont = new Font(engine.getFontJsonSnapshot());
            const restoredPath = restoredFont
                .findGlyph('a')
                .drawings[0].shapes[0].asPath();
            expect(restoredPath.closed).toBe(true);
            expect(
                restoredPath.nodes.map((n) => [n.x, n.y, n.nodetype])
            ).toEqual([
                [60, -200, 'Curve'],
                [60, 150, 'Line'],
                [60, 500, 'Line'],
                [160, -200, 'Line'],
                [127, -200, 'OffCurve'],
                [93, -200, 'OffCurve']
            ]);
        } finally {
            window.patchSyncEngine = prevBridge;
        }
    });

    test('remapFeatureVariationAxisRules permutes positional axisRules with {} placeholders on axis reorder and removal', () => {
        const wghtFirst = [{ tag: 'wght' }, { tag: 'wdth' }];
        const wdthFirst = [{ tag: 'wdth' }, { tag: 'wght' }];

        // Moving wdth ahead of wght shifts wght rule from index 0 to index 1 with {} at index 0
        const reordered = remapFeatureVariationAxisRules(
            [{ min: 600, max: 750 }],
            wghtFirst,
            wdthFirst
        );
        expect(reordered).toEqual([{}, { min: 600, max: 750 }]);

        // Moving wght back to index 0 trims trailing {} and restores original array
        expect(
            remapFeatureVariationAxisRules(reordered, wdthFirst, wghtFirst)
        ).toEqual([{ min: 600, max: 750 }]);

        // Deleting wdth (index 0) shifts wght rule back to index 0
        expect(
            remapFeatureVariationAxisRules(reordered, wdthFirst, [
                { tag: 'wght' }
            ])
        ).toEqual([{ min: 600, max: 750 }]);
    });

    test('PatchSyncEngine.unloadCleanGlyphDocuments notifies worker unload callback with unloaded glyph document IDs', () => {
        const engine = new PatchSyncEngine();
        engine.initFromJson(makeFontJson());

        const unloadedBatches = [];
        engine.setWorkerDocumentUnloadCallback((documentIds) => {
            unloadedBatches.push(documentIds);
        });

        const unloaded = engine.unloadCleanGlyphDocuments(
            ['glyph-a', 'glyph-dieresis'],
            { ignorePeers: true }
        );
        expect(unloaded).toEqual(['glyph-adieresis']);
        expect(unloadedBatches).toEqual([['glyph:glyph-adieresis']]);

        // No callback when nothing is unloaded
        unloadedBatches.length = 0;
        expect(
            engine.unloadCleanGlyphDocuments(['glyph-a', 'glyph-dieresis'], {
                ignorePeers: true
            })
        ).toEqual([]);
        expect(unloadedBatches).toEqual([]);
    });

    test('GlyphOverviewView.renderGlyphOutlines clears cached tile data even when outlinePaintAllowed is false', async () => {
        const tileO = { glyphName: 'o', cachedData: { width: 500 } };
        const tileOdieresis = {
            glyphName: 'odieresis',
            cachedData: { width: 499 }
        };
        const fakeOverview = {
            container: {},
            outlinePaintAllowed: false,
            outlineRenderGeneration: 0,
            isOverviewHidden: () => false,
            tiles: new Map([
                ['o', tileO],
                ['odieresis', tileOdieresis]
            ]),
            pendingGlyphIds: new Set(['o']),
            markViewportFullRepaint: jest.fn()
        };

        await GlyphOverviewView.prototype.renderGlyphOutlines.call(
            fakeOverview,
            {}
        );

        expect(tileO.cachedData).toBeUndefined();
        expect(tileOdieresis.cachedData).toBeUndefined();
        expect(fakeOverview.pendingGlyphIds.size).toBe(0);
        expect(fakeOverview.markViewportFullRepaint).toHaveBeenCalledTimes(1);
        expect(fakeOverview.outlineRenderGeneration).toBe(0);
    });

    test('GlyphOverviewView.renderGlyphOutlines with invalidateSharedOutlines clears sharedOutlines across identical sorted locationKey (axis reorder)', async () => {
        clearSharedGlyphOutlines();
        const staleOutline = { name: 'odieresis', width: 463, shapes: [] };
        const freshOutline = {
            name: 'odieresis',
            width: 463,
            shapes: [{ closed: true, nodes: [] }]
        };
        let workerResponse = [staleOutline];
        const sendMessage = jest.fn(async () => ({
            outlinesJson: JSON.stringify(workerResponse)
        }));
        const awaitWorkerCacheUpdate = jest.fn(async () => {});
        const awaitWorkerDocumentReadyForCompile = jest.fn(async () => {});
        const prevFontCompilation = window.fontCompilation;
        const prevFontManager = window.fontManager;
        window.fontCompilation = {
            worker: null,
            sendMessage,
            awaitWorkerDocumentReadyForCompile
        };
        window.fontManager = {
            currentFontId: 'font-1',
            currentFont: {
                path: 'cloud://asset',
                sourcePlugin: { getId: () => 'cloud' }
            },
            awaitWorkerCacheUpdate
        };

        try {
            const tile = {
                glyphId: 'odieresis',
                glyphName: 'odieresis',
                cachedData: undefined
            };
            const fakeOverview = {
                container: {},
                outlinePaintAllowed: true,
                outlineRenderGeneration: 1,
                isOverviewHidden: () => false,
                latestGlyphRefreshGeneration: new Map(),
                isBatchRendering: false,
                lazyBatchSize: 20,
                minLazyBatchSize: 10,
                maxLazyBatchSize: 100,
                tileBuildPromise: Promise.resolve(),
                currentLocation: { wght: 100, wdth: 100 },
                tiles: new Map([['odieresis', tile]]),
                pendingGlyphIds: new Set(['odieresis']),
                lazyLoadEnabled: false,
                isGlyphHydrated: () => true,
                markViewportFullRepaint: jest.fn(),
                updateRenderMetrics: jest.fn(),
                setupLazyLoading: jest.fn(),
                enforceTileCacheBudget: jest.fn(),
                paintViewportCanvas: jest.fn(),
                scheduleBatchRender: jest.fn(),
                queueVisibleUncachedTiles: jest.fn(() => {
                    fakeOverview.pendingGlyphIds.add('odieresis');
                    return 1;
                }),
                processBatchRender:
                    GlyphOverviewView.prototype.processBatchRender,
                overviewFontIdentityKey: () => 'font-1|cloud|cloud://asset',
                getTileDimensions: () => ({ width: 80, height: 80 }),
                renderTileCanvas: jest.fn((t, data) => {
                    t.cachedData = data;
                    return true;
                })
            };

            // Seed sharedOutlines with the pre-reorder outline at { wght: 100, wdth: 100 }.
            await GlyphOverviewView.prototype.processBatchRender.call(
                fakeOverview,
                1
            );
            expect(sendMessage).toHaveBeenCalledTimes(1);
            expect(awaitWorkerCacheUpdate).toHaveBeenCalledTimes(1);
            expect(awaitWorkerDocumentReadyForCompile).toHaveBeenCalledTimes(1);
            expect(tile.cachedData).toEqual(staleOutline);

            // Worker now holds the updated outline; reorder axes to { wdth: 100, wght: 100 }
            // (identical sorted sharedOutlineLocationKey). renderGlyphOutlines must
            // clear sharedOutlines and fetch the fresh outline from the worker.
            workerResponse = [freshOutline];
            await GlyphOverviewView.prototype.renderGlyphOutlines.call(
                fakeOverview,
                { wdth: 100, wght: 100 },
                { invalidateSharedOutlines: true }
            );
            expect(sendMessage).toHaveBeenCalledTimes(2);
            expect(tile.cachedData).toEqual(freshOutline);
        } finally {
            clearSharedGlyphOutlines();
            window.fontCompilation = prevFontCompilation;
            window.fontManager = prevFontManager;
        }
    });

    test('GlyphOverviewView.processBatchRender awaits worker readiness before sendMessage and aborts if generation advances', async () => {
        clearSharedGlyphOutlines();
        let releaseWorkerCache;
        const workerCacheBarrier = new Promise((resolve) => {
            releaseWorkerCache = resolve;
        });
        const sendMessage = jest.fn(async () => ({ outlinesJson: '[]' }));
        const prevFontCompilation = window.fontCompilation;
        const prevFontManager = window.fontManager;
        window.fontCompilation = {
            worker: null,
            sendMessage,
            awaitWorkerDocumentReadyForCompile: jest.fn(async () => {})
        };
        window.fontManager = {
            currentFontId: 'font-2',
            awaitWorkerCacheUpdate: () => workerCacheBarrier
        };

        try {
            const fakeOverview = {
                outlineRenderGeneration: 1,
                latestGlyphRefreshGeneration: new Map(),
                isBatchRendering: false,
                lazyBatchSize: 20,
                minLazyBatchSize: 10,
                maxLazyBatchSize: 100,
                currentLocation: { wght: 100 },
                tiles: new Map([['a_o', { glyphId: 'a_o', glyphName: 'a_o' }]]),
                pendingGlyphIds: new Set(['a_o']),
                isGlyphHydrated: () => true,
                overviewFontIdentityKey: () => 'font-2||',
                getTileDimensions: () => ({ width: 80, height: 80 }),
                renderTileCanvas: jest.fn(() => true),
                enforceTileCacheBudget: jest.fn(),
                paintViewportCanvas: jest.fn(),
                scheduleBatchRender: jest.fn()
            };

            const batchPromise =
                GlyphOverviewView.prototype.processBatchRender.call(
                    fakeOverview,
                    1
                );
            await Promise.resolve();
            expect(sendMessage).not.toHaveBeenCalled();

            // Superseded by a newer renderGlyphOutlines while awaiting worker readiness.
            fakeOverview.outlineRenderGeneration = 2;
            releaseWorkerCache();
            await batchPromise;
            expect(sendMessage).not.toHaveBeenCalled();
        } finally {
            clearSharedGlyphOutlines();
            window.fontCompilation = prevFontCompilation;
            window.fontManager = prevFontManager;
        }
    });

    test('refreshGlyphOverviewFromGlyphNames with forceFullRender still runs renderGlyphOutlines with invalidateSharedOutlines when glyphs also changed', async () => {
        const renderGlyphOutlines = jest.fn(async () => {});
        const prevOverview = window.glyphOverviewInstance;
        window.glyphOverviewInstance = {
            currentLocation: { wdth: 100, wght: 100 },
            renderGlyphOutlines
        };
        const glyphChangedEvents = [];
        const onGlyphChanged = (event) => glyphChangedEvents.push(event.detail);
        window.addEventListener('glyphChanged', onGlyphChanged);

        try {
            await refreshGlyphOverviewFromGlyphNames(['p'], {
                forceFullRender: true
            });
            expect(glyphChangedEvents).toHaveLength(1);
            expect(glyphChangedEvents[0].glyphNames).toContain('p');
            expect(renderGlyphOutlines).toHaveBeenCalledWith(
                { wdth: 100, wght: 100 },
                { invalidateSharedOutlines: true }
            );
        } finally {
            window.removeEventListener('glyphChanged', onGlyphChanged);
            window.glyphOverviewInstance = prevOverview;
        }
    });
});
