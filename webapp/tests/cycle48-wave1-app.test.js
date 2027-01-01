jest.mock('../js/opentype-table-reader', () => ({
    ...jest.requireActual('../js/opentype-table-reader'),
    get_stylistic_set_names: jest.fn(() => JSON.stringify({})),
    get_font_features_with_tables: jest.fn(() => JSON.stringify({})),
    get_font_language_systems: jest.fn(() => JSON.stringify({}))
}));

describe('Cycle 48 Wave 1 — App, Overview < 100ms Peak, JSON Purge & OpenType Language Picker', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        document.body.innerHTML = '';
        delete window.currentFontModel;
        delete window.fontCompilation;
        delete window.fontManager;
        delete window.stateManager;
    });

    describe('PM-16: perf-timeline bounded activeSpans & processBatchRender finally span end', () => {
        test('evicts oldest activeSpans when exceeding 256 and clears their start marks', () => {
            jest.resetModules();
            const clearedMarks = [];
            const measured = [];
            const origMark = globalThis.performance.mark;
            const origMeasure = globalThis.performance.measure;
            const origClearMarks = globalThis.performance.clearMarks;
            globalThis.performance.mark = jest.fn();
            globalThis.performance.measure = jest.fn((name) =>
                measured.push(name)
            );
            globalThis.performance.clearMarks = jest.fn((name) =>
                clearedMarks.push(name)
            );

            try {
                const {
                    timelineSpanStart,
                    timelineSpanEnd
                } = require('../js/perf-timeline');

                const ids = [];
                for (let i = 0; i < 260; i += 1) {
                    ids.push(timelineSpanStart('pm16.test'));
                }

                // 4 oldest spans must have been evicted and their start marks cleared
                expect(clearedMarks.length).toBe(4);
                expect(clearedMarks[0]).toContain(`${ids[0]}:start`);

                // Ending an evicted span must be a no-op (no measure emitted)
                timelineSpanEnd(ids[0]);
                expect(measured.length).toBe(0);

                // Ending a still-active span emits its measure
                timelineSpanEnd(ids[259]);
                expect(measured.length).toBe(1);
                expect(measured[0]).toBe('cp:pm16.test');
            } finally {
                globalThis.performance.mark = origMark;
                globalThis.performance.measure = origMeasure;
                globalThis.performance.clearMarks = origClearMarks;
            }
        });

        test('processBatchRender ends batchSpanId in finally even on preempted early return', async () => {
            jest.resetModules();
            const started = [];
            const ended = [];
            jest.doMock('../js/perf-timeline', () => ({
                ...jest.requireActual('../js/perf-timeline'),
                timelineSpanStart: jest.fn((stage) => {
                    const id = `${stage}#${started.length + 1}`;
                    started.push(id);
                    return id;
                }),
                timelineSpanEnd: jest.fn((id) => {
                    ended.push(id);
                })
            }));

            const { GlyphOverviewView } = require('../js/glyph-overview-view');
            const container = document.createElement('div');
            document.body.appendChild(container);
            const view = new GlyphOverviewView(container);
            view.pendingGlyphIds.add('A');
            const tileEl = document.createElement('div');
            view.tiles.set('A', {
                glyphId: 'A',
                glyphName: 'A',
                element: tileEl,
                outlineGeneration: -1
            });
            view.isTileOutlineFresh = () => false;
            view.isGlyphHydrated = () => true;
            view.overviewFontIdentityKey = () => 'font-1';
            view.outlineRenderGeneration = 1;

            window.fontManager = {
                awaitWorkerCacheUpdate: jest.fn(async () => {
                    // Preempt while awaiting worker cache update
                    view.outlineRenderGeneration = 2;
                })
            };
            window.fontCompilation = {
                awaitWorkerDocumentReadyForCompile: jest.fn(async () => {})
            };

            await view.processBatchRender();

            const batchSpan = started.find((id) =>
                id.startsWith('overview.outlines.processBatchRender#')
            );
            expect(batchSpan).toBeDefined();
            expect(ended).toContain(batchSpan);
            expect(view.isBatchRendering).toBe(false);
        });
    });

    describe('PM-17: Overview < 100ms L1 glyph-add Peak Gate', () => {
        test('applyOverviewTileLayout caches tile dimensions and skips redundant reflows', () => {
            jest.resetModules();
            const { GlyphOverviewView } = require('../js/glyph-overview-view');
            const host = document.createElement('div');
            document.body.appendChild(host);
            const view = new GlyphOverviewView(host);
            const tilesContainer = view.container;
            Object.defineProperty(tilesContainer, 'clientWidth', {
                value: 800,
                configurable: true
            });
            view.viewMode = 'lines';
            // Reset cached layout state so we observe first-apply then cached skip
            view.lastAppliedTileWidth = 0;
            view.lastAppliedTileHeight = 0;
            view.lastLinesColumnCount = 0;

            const setPropSpy = jest.spyOn(tilesContainer.style, 'setProperty');
            const syncColsSpy = jest.spyOn(
                view,
                'syncLinesModeColumnsFromContainer'
            );

            // First call applies CSS vars and computes columns
            view.applyOverviewTileLayout();
            expect(setPropSpy).toHaveBeenCalledWith(
                '--tile-width',
                expect.any(String)
            );
            expect(setPropSpy).toHaveBeenCalledWith(
                '--tile-height',
                expect.any(String)
            );
            expect(syncColsSpy).toHaveBeenCalledTimes(1);
            expect(view.lastLinesColumnCount).toBeGreaterThan(0);

            setPropSpy.mockClear();
            syncColsSpy.mockClear();

            // Second call with unchanged dims skips setProperty & syncLinesModeColumnsFromContainer
            view.applyOverviewTileLayout();
            expect(setPropSpy).not.toHaveBeenCalled();
            expect(syncColsSpy).not.toHaveBeenCalled();
        });

        test('syncGlyphs uses O(addedIds.length) tail-append fast path in lines mode', async () => {
            jest.resetModules();
            const { GlyphOverviewView } = require('../js/glyph-overview-view');
            const host = document.createElement('div');
            document.body.appendChild(host);
            const view = new GlyphOverviewView(host);
            const tilesContainer = view.container;
            view.viewMode = 'lines';
            view.overviewFontIdentityKey = () => 'font-1';

            await view.updateGlyphs([
                { id: 'A', name: 'A' },
                { id: 'B', name: 'B' }
            ]);
            expect(
                tilesContainer.classList.contains('glyph-overview-lines-mode')
            ).toBe(true);
            expect(tilesContainer.children.length).toBe(2);

            const renderByViewModeSpy = jest.spyOn(view, 'renderByViewMode');
            const onGlyphsSyncedSpy = jest.spyOn(view, 'onGlyphsSynced');
            let scrollTopWrites = 0;
            let scrollTopVal = 0;
            Object.defineProperty(tilesContainer, 'scrollTop', {
                get: () => scrollTopVal,
                set: (v) => {
                    scrollTopWrites += 1;
                    scrollTopVal = v;
                },
                configurable: true
            });

            await view.syncGlyphs([
                { id: 'A', name: 'A' },
                { id: 'B', name: 'B' },
                { id: 'C', name: 'C' }
            ]);

            expect(renderByViewModeSpy).not.toHaveBeenCalled();
            expect(onGlyphsSyncedSpy).toHaveBeenCalledTimes(1);
            expect(scrollTopWrites).toBe(0);
            expect(tilesContainer.children.length).toBe(3);
            expect(tilesContainer.children[2]).toBe(
                view.tiles.get('C').element
            );
        });

        test('listOverviewGlyphRecords supports hydratedGlyphNames without Font.glyphs wrappers', () => {
            jest.resetModules();
            const {
                listOverviewGlyphRecords
            } = require('../js/filesystem-plugins/cloud-glyph-catalog');

            const fontJson = {
                glyphOrder: ['A', 'B'],
                glyphCatalog: {
                    'id-a': {
                        glyphId: 'id-a',
                        name: 'A',
                        codepoints: [65],
                        latestGlyphRevision: '1',
                        generation: 0
                    },
                    'id-b': {
                        glyphId: 'id-b',
                        name: 'B',
                        codepoints: [66],
                        latestGlyphRevision: '1',
                        generation: 0
                    }
                }
            };

            const records = listOverviewGlyphRecords({
                fontJson,
                hydratedGlyphNames: ['A', 'C']
            });

            expect(records.map((r) => [r.name, r.hydrated])).toEqual([
                ['A', true],
                ['B', false],
                ['C', true]
            ]);
        });

        test('shouldBumpSparseTopologyVersionForWorkerUpdate skips local pure glyph-add with 0 unloaded refs', () => {
            jest.resetModules();
            const {
                shouldBumpSparseTopologyVersionForWorkerUpdate
            } = require('../js/change-bridge-init');

            const bridge = {
                hasSparseWorkingSet: () => true,
                glyphDocumentIdForName: (name) =>
                    name === 'A' ? 'glyph:id-a' : null,
                hasResidentGlyphDocument: (docId) => docId === 'glyph:id-a',
                isSparseWorkingGlyphName: (name) => name === 'A'
            };

            // Local pure glyph-add with empty glyph (0 component refs) -> false (skip bump)
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font',
                    changeLogEntries: [
                        {
                            op: 'add',
                            path: 'glyphs.newGlyph',
                            newValue: { name: 'newGlyph', layers: [] }
                        },
                        {
                            op: 'set',
                            path: 'glyphOrder',
                            newValue: ['A', 'newGlyph']
                        }
                    ],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'local',
                    nonGlyphChangeHints: ['top-level:glyphOrder']
                })
            ).toBe(false);

            // Local glyph-add referencing an unloaded component 'MissingComp' -> true (must bump)
            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge,
                    documentId: 'font',
                    changeLogEntries: [
                        {
                            op: 'add',
                            path: 'glyphs.compGlyph',
                            newValue: {
                                name: 'compGlyph',
                                layers: [
                                    {
                                        id: 'l1',
                                        shapes: [
                                            {
                                                Component: {
                                                    reference: 'MissingComp'
                                                }
                                            }
                                        ]
                                    }
                                ]
                            }
                        },
                        {
                            op: 'set',
                            path: 'glyphOrder',
                            newValue: ['A', 'compGlyph']
                        }
                    ],
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true,
                    origin: 'local',
                    nonGlyphChangeHints: ['top-level:glyphOrder']
                })
            ).toBe(true);
        });
    });

    describe('PM-18: JSON Purge', () => {
        test('getGlyphNamesByLengthDesc and _getGlyphNameSet read getResidentGlyphNames without walking _doc().glyphs', () => {
            jest.resetModules();
            const { Font } = require('../js/babelfont-model');

            const fakeFont = Object.create(Font.prototype);
            fakeFont._glyphNamesByLengthDesc = null;
            fakeFont._glyphNameSet = null;
            fakeFont.getResidentGlyphNames = jest.fn(() => [
                'A',
                'Aacute',
                'fi'
            ]);
            fakeFont._doc = jest.fn(() => {
                throw new Error('Should not walk _doc().glyphs');
            });

            expect(fakeFont.getGlyphNamesByLengthDesc()).toEqual([
                'Aacute',
                'fi',
                'A'
            ]);
            expect(Array.from(fakeFont._getGlyphNameSet())).toEqual([
                'A',
                'Aacute',
                'fi'
            ]);
            expect(fakeFont._doc).not.toHaveBeenCalled();
        });

        test('getTextModeVerticalMetricsBand reads docHandle directly without calling fontModel.toJSON()', () => {
            jest.resetModules();
            const toJsonSpy = jest.fn(() => {
                throw new Error('toJSON() must not be called');
            });

            jest.doMock('../js/font-manager', () => ({
                fontManager: {
                    currentFont: {
                        fontModel: {
                            docHandle: 42,
                            stations: [
                                {
                                    id: 'm1',
                                    metrics: {
                                        Ascender: 800,
                                        Descender: -200
                                    }
                                }
                            ],
                            toJSON: toJsonSpy
                        }
                    }
                }
            }));

            const { GlyphCanvas } = require('../js/glyph-canvas');
            const fakeCanvas = Object.create(GlyphCanvas.prototype);
            fakeCanvas.getSelectedTextModeKerningStation = () => ({
                id: 'm1',
                metrics: { Ascender: 800, Descender: -200 }
            });
            fakeCanvas._verticalMetricsBandMemo = null;

            const band = fakeCanvas.getTextModeVerticalMetricsBand();
            expect(toJsonSpy).not.toHaveBeenCalled();
            expect(band).toEqual({ lowest: -200, highest: 800 });
        });

        test('planClassReferenceRename is read-only and does not mutate input features', () => {
            jest.resetModules();
            const {
                planClassReferenceRename
            } = require('../js/features-structure');
            const features = {
                prefixes: { p1: { code: '# uses @OldClass' } },
                classes: {
                    OldClass: { code: 'a b c' },
                    Other: { code: '@OldClass d' }
                },
                features: [['kern', { code: 'pos @OldClass @OldClass -10;' }]]
            };
            const snapshot = JSON.stringify(features);
            const plan = planClassReferenceRename(
                features,
                'OldClass',
                'NewClass'
            );
            expect(plan.count).toBe(3);
            expect(JSON.stringify(features)).toBe(snapshot);
        });
    });

    describe('PM-19 & PM-21: FeaturesManager language validation and default-on negative overrides', () => {
        test('PM-19: preserves URL-restored languageSelection while editingFontBytes is null, and resets + fires change once bytes arrive', async () => {
            jest.resetModules();
            const tableReader = require('../js/opentype-table-reader');
            tableReader.get_font_language_systems.mockReturnValue(
                JSON.stringify({
                    latn: { dflt: ['liga'] }
                })
            );
            window.requestAnimationFrame = (cb) => {
                cb(0);
                return 1;
            };
            window.currentFontModel = {
                features: {
                    features: [
                        ['liga', 'feature liga { sub f i by fi; } liga;']
                    ]
                },
                analyzeFeatureTables: () => ({ hasGSUB: true, hasGPOS: false })
            };

            const { FeaturesManager } = require('../js/glyph-canvas/features');
            const manager = new FeaturesManager();
            document.body.appendChild(manager.createFeaturesSection());

            // Restore ?lang=latn:SRB before compiled font bytes arrive
            expect(manager.setLanguageFromUrlParam('latn:SRB')).toBe(true);
            expect(manager.languageSelection).toEqual({
                kind: 'language',
                script: 'latn',
                language: 'SRB'
            });

            const changeSpy = jest.fn();
            manager.on('change', changeSpy);

            // With editingFontBytes === null, updateFeaturesUI must NOT wipe selection
            await manager.updateFeaturesUI();
            expect(manager.languageSelection).toEqual({
                kind: 'language',
                script: 'latn',
                language: 'SRB'
            });
            expect(changeSpy).not.toHaveBeenCalled();

            // Once compiled font bytes arrive without latn:SRB, reset to auto & fire 'change'
            manager.editingFontBytes = new Uint8Array([0, 1, 0, 0]);
            const fakeSelect = document.createElement('select');
            const autoOpt = document.createElement('option');
            autoOpt.value = '';
            const srbOpt = document.createElement('option');
            srbOpt.value = 'latn:SRB';
            fakeSelect.append(autoOpt, srbOpt);
            fakeSelect.value = 'latn:SRB';
            manager.languageSelect = fakeSelect;

            await manager.updateFeaturesUI();
            expect(manager.languageSelection).toEqual({ kind: 'auto' });
            expect(fakeSelect.value).toBe('');
            expect(changeSpy).toHaveBeenCalledTimes(1);
        });

        test('PM-21: getFeatureOverrides preserves negative overrides for DEFAULT_ON_FEATURES before updateFeaturesUI runs', () => {
            jest.resetModules();
            const { FeaturesManager } = require('../js/glyph-canvas/features');
            const manager = new FeaturesManager();
            // Before updateFeaturesUI(), defaultFeatureSettings is empty
            expect(manager.defaultFeatureSettings).toEqual({});

            manager.featureSettings = {
                liga: false,
                kern: false,
                calt: false,
                ss01: true,
                dlig: false
            };

            expect(manager.getFeatureOverrides()).toEqual({
                liga: false,
                kern: false,
                calt: false,
                ss01: true
            });
        });
    });

    describe('PM-20: state-restore triggers reshape on ?lang=-only URL', () => {
        test('calls featuresManager.call("change") when only ?lang= is restored', async () => {
            jest.resetModules();
            global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
            global.cancelAnimationFrame = (id) => clearTimeout(id);

            jest.doMock('../js/state-sync', () => ({
                initStateSync: jest.fn(),
                enableSync: jest.fn(),
                disableSync: jest.fn()
            }));

            const { ensureStartupStateReady } = require('../js/state-restore');
            window.history.replaceState({}, '', '/?lang=latn:SRB');

            const featuresCall = jest.fn();
            const setLanguageFromUrlParam = jest.fn(() => true);
            const glyphCanvas = {
                axesManager: null,
                featuresManager: {
                    setLanguageFromUrlParam,
                    setFeatureOverrides: jest.fn(),
                    call: featuresCall
                },
                textRunEditor: {
                    textBuffer: '',
                    applyLayoutSettingsFromState: jest.fn(),
                    setTextBuffer: jest.fn(),
                    updateCursorVisualPosition: jest.fn()
                },
                outlineEditor: { active: false },
                renderer: { render: jest.fn() },
                autoSelectMatchingStation: jest.fn().mockResolvedValue(),
                alignTextModeEscapeStateWithCurrentStation: jest.fn(),
                applyInitialViewportFit: jest.fn().mockResolvedValue()
            };

            window.stateManager = {
                editor_file: '',
                editor_text_buffer: '',
                editor_cursor_position: 0,
                editor_mode: 'text',
                editor_variation_location: {},
                editor_opentype_language: '',
                editor_opentype_feature_overrides: {},
                editor_opentype_features_in_subset: {},
                editor_opentype_features_not_in_subset: {}
            };

            await ensureStartupStateReady(glyphCanvas);

            expect(setLanguageFromUrlParam).toHaveBeenCalledWith('latn:SRB');
            expect(featuresCall).toHaveBeenCalledWith('change');
        });
    });

    describe('PM-22: decomposedPlaceholderCache key includes HarfBuzz features', () => {
        test('caches decomposed placeholder positioning separately per HarfBuzz features string', () => {
            jest.resetModules();
            const {
                GlyphCanvasRenderer
            } = require('../js/glyph-canvas/renderer');
            const renderer = Object.create(GlyphCanvasRenderer.prototype);
            renderer.decomposedPlaceholderCache = new Map();

            let activeFeatures = '+liga';
            const shapeSpy = jest.fn((_font, _buf, feats) => {
                // no-op
                void feats;
            });
            const createBuffer = () => ({
                addText: jest.fn(),
                setScript: jest.fn(),
                setLanguage: jest.fn(),
                guessSegmentProperties: jest.fn(),
                json: () => [
                    {
                        g: 1,
                        ax: activeFeatures === '+liga' ? 500 : 600,
                        dx: 0,
                        dy: 0,
                        cl: 0
                    }
                ],
                destroy: jest.fn()
            });

            window.currentFontModel = {
                findGlyph: (name) =>
                    name === 'fi' ? { codepoints: [0xfb01] } : undefined
            };
            renderer.textRunEditor = {
                hb: { createBuffer, shape: shapeSpy },
                hbFont: {},
                fontBlob: new Uint8Array([1, 2, 3, 4]),
                featuresManager: {
                    getHarfBuzzShapingOptions: () => ({
                        script: 'Latn',
                        language: 'en'
                    }),
                    getHarfBuzzFeatures: () => activeFeatures
                }
            };

            const first = renderer.positionDecomposedPlaceholders('fi', [
                'f',
                'i'
            ]);
            expect(shapeSpy).toHaveBeenCalledTimes(1);
            expect(first[0].name).toBe('f');

            // Same features -> cache hit
            renderer.positionDecomposedPlaceholders('fi', ['f', 'i']);
            expect(shapeSpy).toHaveBeenCalledTimes(1);

            // Different features -> cache miss, re-shapes with new features
            activeFeatures = '-liga';
            renderer.positionDecomposedPlaceholders('fi', ['f', 'i']);
            expect(shapeSpy).toHaveBeenCalledTimes(2);
            expect(shapeSpy).toHaveBeenLastCalledWith(
                expect.anything(),
                expect.anything(),
                '-liga'
            );
        });
    });
});
