const { GlyphOverviewView } = require('../js/glyph-overview-view.ts');
const {
    GlyphOverviewFilterManager
} = require('../js/glyph-overview-filters.ts');
const fontManagerModule = require('../js/font-manager.ts');
const { OpenedFont } = fontManagerModule;
const FontManagerProto = Object.getPrototypeOf(fontManagerModule.default);
const { PatchSyncEngine } = require('../js/patch-sync-engine.ts');
const { Font } = require('../js/babelfont-model.ts');
const { getRustDocBackend } = require('../js/rust-doc-store.ts');

function makeSimpleFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                id: 'g-a',
                name: 'A',
                codepoints: [65],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-A',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            },
            {
                id: 'g-b',
                name: 'B',
                codepoints: [66],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-B',
                        width: 620,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Cycle 5 Webapp Fixes', () => {
    describe('PM-23: Stale-while-revalidate outlineGeneration freshness checks', () => {
        test('isTileOutlineFresh distinguishes fresh vs stale cachedData and primeInitialVisibleTileBatch re-queues stale tiles', () => {
            const view = Object.create(GlyphOverviewView.prototype);
            view.outlineRenderGeneration = 2;
            view.container = document.createElement('div');
            view.pendingGlyphIds = new Set();
            view.isGlyphHydrated = () => true;
            view.applyUnhydratedTileAppearance = jest.fn();

            const elStale = document.createElement('div');
            const elFresh = document.createElement('div');
            document.body.appendChild(elStale);
            document.body.appendChild(elFresh);

            const staleTile = {
                glyphId: 'g-stale',
                glyphName: 'A',
                element: elStale,
                cachedData: { name: 'A', paths: [] },
                outlineGeneration: 1
            };
            const freshTile = {
                glyphId: 'g-fresh',
                glyphName: 'B',
                element: elFresh,
                cachedData: { name: 'B', paths: [] },
                outlineGeneration: 2
            };
            const emptyTile = {
                glyphId: 'g-empty',
                glyphName: 'C',
                element: elStale,
                cachedData: undefined,
                outlineGeneration: 2
            };

            try {
                expect(view.isTileOutlineFresh(staleTile)).toBe(false);
                expect(view.isTileOutlineFresh(freshTile)).toBe(true);
                expect(view.isTileOutlineFresh(emptyTile)).toBe(false);
                expect(view.isTileOutlineFresh(undefined)).toBe(false);

                view.tiles = new Map([
                    ['g-stale', staleTile],
                    ['g-fresh', freshTile]
                ]);

                const queued = view.primeInitialVisibleTileBatch();
                expect(queued).toBe(1);
                expect(view.pendingGlyphIds.has('g-stale')).toBe(true);
                expect(view.pendingGlyphIds.has('g-fresh')).toBe(false);
            } finally {
                elStale.remove();
                elFresh.remove();
            }
        });
    });

    describe('PM-24: _derivedSubsetCache and _constrainedSubsetCache invalidation', () => {
        test('deriveSubsetGlyphsFromText hits cache at same changeVersion and invalidates when changeVersion bumps', () => {
            const fm = Object.create(FontManagerProto);
            fm._sparseHydrationSetVersion = 0;
            fm._derivedSubsetCache = null;
            fm._constrainedSubsetCache = null;
            fm.isHydrationSparse = () => false;
            fm.isLocalSparseFont = () => true;
            fm.getHydratedGlyphNames = () => ['A', 'B'];

            let mappedFor65 = { name: 'A', exported: true };
            const findGlyphByCodepoint = jest.fn((cp) =>
                cp === 65 ? mappedFor65 : null
            );
            const fontModel = {
                topologyVersion: 1,
                glyphs: [{ name: 'A' }, { name: 'B' }],
                findGlyph: (name) =>
                    name === '.notdef' ? { name: '.notdef' } : null,
                findGlyphByCodepoint
            };
            Object.defineProperty(fm, 'currentFont', {
                value: {
                    fontModel,
                    babelfontData: { glyphs: [] },
                    documentState: { changeVersion: 10 }
                },
                writable: true,
                configurable: true
            });

            // First call populates cache
            expect(fm.deriveSubsetGlyphsFromText('A')).toEqual(['A']);
            expect(findGlyphByCodepoint).toHaveBeenCalledTimes(1);

            // Same changeVersion -> cache hit (no extra findGlyphByCodepoint call)
            expect(fm.deriveSubsetGlyphsFromText('A')).toEqual(['A']);
            expect(findGlyphByCodepoint).toHaveBeenCalledTimes(1);

            // Visual edit bumps changeVersion -> cache still hits (PM-74)
            fm.currentFont.documentState.changeVersion = 11;
            expect(fm.deriveSubsetGlyphsFromText('A')).toEqual(['A']);
            expect(findGlyphByCodepoint).toHaveBeenCalledTimes(1);

            // Codepoint reassignment bumps topologyVersion -> cache must invalidate
            mappedFor65 = { name: 'B', exported: true };
            fontModel.topologyVersion = 2;
            expect(fm.deriveSubsetGlyphsFromText('A')).toEqual(['B']);
            expect(findGlyphByCodepoint).toHaveBeenCalledTimes(2);
        });

        test('constrainSubsetToHydratedGlyphs invalidates on _sparseHydrationSetVersion bump even when hydratedCount is unchanged', () => {
            const fm = Object.create(FontManagerProto);
            fm._sparseHydrationState = { kind: 'idle' };
            fm._sparseHydrationSetVersion = 0;
            fm._derivedSubsetCache = null;
            fm._constrainedSubsetCache = null;
            fm.isHydrationSparse = () => true;
            fm.normalizeSubsetGlyphs = (names) => Array.from(new Set(names));

            let hydrated = ['A'];
            fm.getHydratedGlyphNames = () => hydrated;
            const fontModel = {
                topologyVersion: 1,
                glyphs: [{ name: 'A' }],
                findGlyph: () => null
            };
            Object.defineProperty(fm, 'currentFont', {
                value: {
                    fontModel,
                    babelfontData: { glyphs: [] },
                    documentState: { changeVersion: 1 }
                },
                writable: true,
                configurable: true
            });

            expect(fm.constrainSubsetToHydratedGlyphs(['A', 'B'])).toEqual([
                'A'
            ]);

            // Swap 1-for-1 resident glyph (same hydratedCount === 1) and bump version
            hydrated = ['B'];
            fm.invalidateSparseHydrationCoverage();
            expect(fm.constrainSubsetToHydratedGlyphs(['A', 'B'])).toEqual([
                'B'
            ]);
        });
    });

    describe('PM-26: applyCommittedChanges early-returns false when names.size === 0', () => {
        test('handleCommittedGlyphFilterBatch skips derive/apply/count for unrelated plugins', async () => {
            const prevFontModel = window.currentFontModel;
            window.currentFontModel = {
                findGlyph: jest.fn(() => ({ name: 'A' }))
            };
            try {
                const filters = Object.create(
                    GlyphOverviewFilterManager.prototype
                );
                const unrelatedPlugin = {
                    id: 'p-unrelated',
                    eventTypes: ['glyph.unicode.changed'],
                    classifications: new Map()
                };
                const matchingPlugin = {
                    id: 'p-matching',
                    eventTypes: ['glyph.drawing.changed'],
                    classifications: new Map()
                };

                filters.getAllLoadedPlugins = () => [
                    unrelatedPlugin,
                    matchingPlugin
                ];
                filters.isActive = (p) => p === unrelatedPlugin;
                filters.classifyGlyphs = jest.fn();
                filters.derivePluginResults = jest.fn();
                filters.applyCachedFilterResults = jest.fn();
                filters.updatePluginCount = jest.fn();

                await filters.handleCommittedGlyphFilterBatch({
                    changes: [
                        {
                            type: 'glyph.drawing.changed',
                            metadata: { glyphName: 'A' }
                        }
                    ]
                });

                // Unrelated plugin must be completely skipped
                expect(filters.derivePluginResults).toHaveBeenCalledTimes(1);
                expect(filters.derivePluginResults).toHaveBeenCalledWith(
                    matchingPlugin
                );
                expect(filters.applyCachedFilterResults).not.toHaveBeenCalled();
                expect(filters.updatePluginCount).toHaveBeenCalledTimes(1);
                expect(filters.updatePluginCount).toHaveBeenCalledWith(
                    matchingPlugin
                );
            } finally {
                window.currentFontModel = prevFontModel;
            }
        });
    });

    describe('CT-31: _assignJsonObjectInPlace skips unchanged primitives', () => {
        test('only invokes setter for changed primitives, objects, added keys, and deletes removed keys', () => {
            const backing = {
                id: 'L-A',
                width: 600,
                name: 'Regular',
                color: null,
                staleKey: 'remove-me',
                shapes: []
            };
            const setKeys = [];
            const deletedKeys = [];
            const proxy = new Proxy(backing, {
                set(target, prop, value) {
                    setKeys.push(String(prop));
                    target[prop] = value;
                    return true;
                },
                deleteProperty(target, prop) {
                    deletedKeys.push(String(prop));
                    delete target[prop];
                    return true;
                }
            });

            const nextShapes = [{ nodes: [] }];
            PatchSyncEngine.prototype._assignJsonObjectInPlace.call({}, proxy, {
                id: 'L-A', // unchanged primitive -> skip
                width: 650, // changed primitive -> write
                name: 'Regular', // unchanged primitive -> skip
                color: null, // unchanged null -> skip
                added: true, // new primitive -> write
                shapes: nextShapes // object -> write
            });

            expect(deletedKeys).toEqual(['staleKey']);
            expect(setKeys).toEqual(['width', 'added', 'shapes']);
            expect(backing.width).toBe(650);
            expect(backing.added).toBe(true);
            expect(backing.shapes).toBe(nextShapes);
            expect('staleKey' in backing).toBe(false);
        });
    });

    describe('CT-29: Drawing-scoped undo passes { drawingScoped: true } to onAfterSync', () => {
        test('undo of a drawing-scoped edit invokes onAfterSync with { drawingScoped: true }', () => {
            const fontData = makeSimpleFontData();
            const fontModel = new Font(fontData);
            const engine = new PatchSyncEngine();
            const afterSyncCalls = [];
            engine.onAfterSync((opts) => afterSyncCalls.push(opts));

            try {
                engine.initFromJson(fontModel.toJSON());

                // Record a drawing-scoped edit on A/L-A
                engine.beginTransaction(
                    'Drag point',
                    { glyphName: 'A', layerId: 'L-A' },
                    {
                        compileChangeSource: 'mouse-drag-outline',
                        compileEditType: 'outline'
                    }
                );
                const glyphA = fontModel.findGlyph('A');
                const drawingA = glyphA.drawings[0];
                drawingA.width = 720;
                engine.recordChange(
                    ['glyphs', 'A', 'layers', 'L-A'],
                    'width',
                    600,
                    720
                );
                engine.endTransaction();

                afterSyncCalls.length = 0;
                const undone = engine.undo('A', 'L-A');
                expect(undone).toBeTruthy();
                expect(afterSyncCalls).toHaveLength(1);
                expect(afterSyncCalls[0]).toMatchObject({
                    drawingScoped: true
                });
            } finally {
                engine.destroy?.();
                fontModel.close();
            }
        });
    });

    describe('PM-28: Font.syncJsonFromModel skips O(N) Proxy scan on RustDoc-backed data', () => {
        test('clears _babelfontJson and bumps serializationEpoch without scanning glyphs', () => {
            const model = new Font(makeSimpleFontData());
            const backend = getRustDocBackend();
            try {
                const managed = Object.create(OpenedFont.prototype);
                managed.babelfontData = model.toJSON();
                managed._babelfontJson = '{"cached":true}';
                managed.serializationEpoch = 5;

                const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');
                try {
                    managed.syncJsonFromModel();
                    expect(managed._babelfontJson).toBeNull();
                    expect(managed.serializationEpoch).toBe(6);
                    expect(getPathSpy).not.toHaveBeenCalled();
                } finally {
                    getPathSpy.mockRestore();
                }
            } finally {
                model.close();
            }
        });
    });
});
