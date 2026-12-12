const { Font } = require('../js/babelfont-model.ts');
const { PatchSyncEngine } = require('../js/patch-sync-engine.ts');
const {
    createRustDocRootView,
    getRustDocBackend,
    openRustDoc,
    closeRustDoc
} = require('../js/rust-doc-store.ts');
const {
    discoverCompileFilters,
    getCompileFilterCacheState,
    invalidateCompileFilterCache,
    prepareCompileFilters,
    setLinkedCompileFilters
} = require('../js/compile-filter-host.ts');
const {
    listOverviewGlyphRecords
} = require('../js/filesystem-plugins/cloud-glyph-catalog.ts');

function makeSimpleFontData() {
    return {
        upm: 1000,
        axes: [],
        masters: [
            {
                id: 'M1',
                name: { dflt: 'Regular' },
                location: {},
                kerning: { 'A:V': -30, 'T:o': -20 },
                kerning_rtl: { 'alef:beh': -15 }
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
                        shapes: [
                            {
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 100, y: 0, nodetype: 'Line' }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [{ name: 'top', x: 300, y: 700 }]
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
            },
            {
                id: 'g-c',
                name: 'C',
                codepoints: [67],
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'L-C',
                        width: 640,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [],
                        anchors: []
                    }
                ]
            }
        ]
    };
}

describe('Cycle 1 Webapp Fixes', () => {
    describe('PM-2: Font.applyDelta post-deletion glyph indexing', () => {
        test('removing the first glyph in trial updates remaining glyphs at their shifted indices without corruption', () => {
            const font = new Font(makeSimpleFontData());
            try {
                const trial = font.copy();
                try {
                    trial.removeGlyph('A');
                    const trialB = trial.findGlyph('B');
                    const trialC = trial.findGlyph('C');
                    expect(trialB).toBeTruthy();
                    expect(trialC).toBeTruthy();
                    trialB.drawings[0].width = 777;
                    trialC.drawings[0].width = 888;
                    trial.addGlyph('D');
                    trial.findGlyph('D').drawings[0].width = 555;

                    const changed = font.applyDelta(trial, 'Test trial delta');
                    expect(changed).toEqual(
                        expect.arrayContaining(['A', 'B', 'C', 'D'])
                    );
                } finally {
                    trial.close();
                }

                expect(font.glyphs.map((g) => g.name)).toEqual(['B', 'C', 'D']);
                expect(font.findGlyph('A')).toBeUndefined();
                expect(font.findGlyph('B').drawings[0].width).toBe(777);
                expect(font.findGlyph('C').drawings[0].width).toBe(888);
                expect(font.findGlyph('D').drawings[0].width).toBe(555);
            } finally {
                font.close();
            }
        });
    });

    describe('CT-6: PatchSyncEngine detached RustDoc handle lifecycle', () => {
        test('prepareDetachedSeedShards closes its detached RustDoc handle on completion and on error without closing live Font handle', () => {
            const backend = getRustDocBackend();
            const fontData = makeSimpleFontData();
            const owned = {
                glyphOrder: ['A', 'B', 'C'],
                codepointIndex: {
                    65: ['g-a'],
                    66: ['g-b'],
                    67: ['g-c']
                },
                glyphCatalog: {
                    'g-a': {
                        glyphId: 'g-a',
                        name: 'A',
                        codepoints: [65],
                        generation: 1
                    },
                    'g-b': {
                        glyphId: 'g-b',
                        name: 'B',
                        codepoints: [66],
                        generation: 1
                    },
                    'g-c': {
                        glyphId: 'g-c',
                        name: 'C',
                        codepoints: [67],
                        generation: 1
                    }
                }
            };
            fontData.glyphOrder = owned.glyphOrder;
            fontData.glyphCatalog = owned.glyphCatalog;
            fontData.codepointIndex = owned.codepointIndex;
            const font = new Font(fontData);
            const engine = new PatchSyncEngine('ct6-live');
            const liveHandle = font.docHandle;
            engine.initFromJson(font.getRustDocView());

            const copySpy = jest.spyOn(backend, 'doc_copy');
            const closeSpy = jest.spyOn(backend, 'doc_close');

            try {
                const layout = {
                    version: 2,
                    glyphDocIds: {
                        'g-a': 'glyph:g-a',
                        'g-b': 'glyph:g-b',
                        'g-c': 'glyph:g-c'
                    }
                };

                const result = engine.prepareDetachedSeedShards({
                    owned,
                    fontJson: font.getRustDocView(),
                    layout
                });
                expect(result.wroteDeps).toBe(true);
                expect(copySpy).toHaveBeenCalledWith(liveHandle);
                const clonedHandle = copySpy.mock.results[0].value;
                expect(closeSpy).toHaveBeenCalledWith(clonedHandle);
                expect(closeSpy).not.toHaveBeenCalledWith(liveHandle);
                expect(backend.doc_revision(liveHandle)).toBeGreaterThan(0);

                // Error path: ensure detached handle is still closed in finally
                copySpy.mockClear();
                closeSpy.mockClear();
                expect(() =>
                    engine.prepareDetachedSeedShards({
                        owned: null,
                        fontJson: font.getRustDocView(),
                        layout
                    })
                ).toThrow();
                expect(copySpy).toHaveBeenCalledWith(liveHandle);
                const failedCloneHandle = copySpy.mock.results[0].value;
                expect(closeSpy).toHaveBeenCalledWith(failedCloneHandle);
                expect(closeSpy).not.toHaveBeenCalledWith(liveHandle);

                // Destroying the live engine attached to Font's proxy must NOT close Font's handle
                closeSpy.mockClear();
                engine.destroy();
                expect(closeSpy).not.toHaveBeenCalledWith(liveHandle);
                expect(backend.doc_revision(liveHandle)).toBeGreaterThan(0);
            } finally {
                copySpy.mockRestore();
                closeSpy.mockRestore();
                font.close();
            }
        });
    });

    describe('CW-2: prepareCompileFilters cross-font and uncommitted preview cache isolation', () => {
        const prevPyodide = window.pyodide;
        const prevFontManager = window.fontManager;
        const prevCurrentFontModel = window.currentFontModel;
        const prevGlyphCanvas = window.glyphCanvas;

        afterEach(() => {
            invalidateCompileFilterCache();
            window.pyodide = prevPyodide;
            window.fontManager = prevFontManager;
            window.currentFontModel = prevCurrentFontModel;
            window.glyphCanvas = prevGlyphCanvas;
        });

        function setupMockFilterPyodide(runFilterMock) {
            const globals = new Map([
                ['_cp_compile_filters_discover', true],
                ['_cp_compile_filters_run', true]
            ]);
            window.pyodide = {
                globals: {
                    has: (name) => globals.has(name),
                    get: (name) => globals.get(name)
                },
                runPythonAsync: jest.fn(async (code) => {
                    if (code.includes('_cp_compile_filters_discover')) {
                        return JSON.stringify([
                            {
                                id: 'de.yanone.harakat',
                                name: 'Harakat',
                                description: 'Test filter',
                                hasDrawing: false,
                                hasPropagated: false,
                                hasFont: true,
                                hasSetup: false,
                                hasTakedown: false,
                                hasGuide: false
                            }
                        ]);
                    }
                    return runFilterMock(code);
                })
            };
        }

        function makeMockFilterFont(name) {
            const font = {
                name,
                format_specific: {},
                glyphs: [{ name: 'A', exported: true, drawings: [] }],
                features: {}
            };
            setLinkedCompileFilters(font, [
                { id: 'de.yanone.harakat', active: true }
            ]);
            return font;
        }

        test('does not serve Font A cached features to Font B even when featureKeyHash matches', async () => {
            let callCount = 0;
            setupMockFilterPyodide(() => {
                callCount += 1;
                return JSON.stringify({
                    features: `# features from call ${callCount}`,
                    drawings: {},
                    anchorShifts: []
                });
            });
            await discoverCompileFilters();
            invalidateCompileFilterCache();

            const fontA = makeMockFilterFont('FontA');
            const fontB = makeMockFilterFont('FontB');

            window.currentFontModel = fontA;
            window.fontManager = {
                currentFont: { fontModel: fontA, changeVersion: 5 }
            };
            const resA = await prepareCompileFilters(['A']);
            expect(resA.features).toBe('# features from call 1');
            expect(callCount).toBe(1);

            // Second call with Font A hits cache
            const resA2 = await prepareCompileFilters(['A']);
            expect(resA2.features).toBe('# features from call 1');
            expect(callCount).toBe(1);

            // Call with Font B (same changeVersion, same activeIds, same subset, same settings) must NOT hit Font A's cache
            window.currentFontModel = fontB;
            window.fontManager = {
                currentFont: { fontModel: fontB, changeVersion: 5 }
            };
            const resB = await prepareCompileFilters(['A']);
            expect(resB.features).toBe('# features from call 2');
            expect(callCount).toBe(2);
        });

        test('does not write compileFilterCacheState during uncommitted preview', async () => {
            let callCount = 0;
            setupMockFilterPyodide(() => {
                callCount += 1;
                return JSON.stringify({
                    features:
                        callCount === 1
                            ? '# preview features (uncommitted drag)'
                            : '# committed features',
                    drawings: {},
                    anchorShifts: []
                });
            });
            await discoverCompileFilters();
            invalidateCompileFilterCache();

            const font = makeMockFilterFont('FontPreview');
            window.currentFontModel = font;
            window.fontManager = {
                currentFont: { fontModel: font, changeVersion: 7 }
            };

            // Simulate uncommitted drag preview
            const previewRes = await prepareCompileFilters(['A'], {
                bypassChangeVersionCache: true
            });
            expect(previewRes.features).toBe(
                '# preview features (uncommitted drag)'
            );
            expect(getCompileFilterCacheState().kind).toBe('empty');

            // Subsequent committed compile must NOT receive the uncommitted preview result
            const committedRes = await prepareCompileFilters(['A']);
            expect(committedRes.features).toBe('# committed features');
            expect(callCount).toBe(2);
            expect(getCompileFilterCacheState().kind).toBe('warm');
        });
    });

    describe('PM-4: Eliminate O(N) full-glyph WASM JSON roundtrips for codepoints', () => {
        test('listOverviewGlyphRecords skips reading glyph.codepoints when glyphCatalog supplies them', () => {
            const codepointsGetter = jest.fn(() => [65]);
            const hydratedGlyph = { name: 'A' };
            Object.defineProperty(hydratedGlyph, 'codepoints', {
                get: codepointsGetter,
                enumerable: true
            });

            const fontJson = {
                glyphOrder: ['A'],
                glyphCatalog: {
                    'g-a': {
                        glyphId: 'g-a',
                        name: 'A',
                        codepoints: [65],
                        generation: 1
                    }
                }
            };

            const records = listOverviewGlyphRecords({
                fontJson,
                hydratedGlyphs: [hydratedGlyph]
            });
            expect(records).toEqual([
                {
                    id: 'A',
                    name: 'A',
                    glyphId: 'g-a',
                    codepoints: [65],
                    hydrated: true
                }
            ]);
            expect(codepointsGetter).not.toHaveBeenCalled();
        });

        test('RustDocStore satisfies glyph.codepoints via glyphCatalog without full-glyph deserialization and reflects mutations', () => {
            const backend = getRustDocBackend();
            const data = makeSimpleFontData();
            data.glyphCatalog = {
                'g-a': { glyphId: 'g-a', name: 'A', codepoints: [65] },
                'g-b': { glyphId: 'g-b', name: 'B', codepoints: [66] },
                'g-c': { glyphId: 'g-c', name: 'C', codepoints: [67] }
            };
            const handle = openRustDoc(data);
            const doc = createRustDocRootView(handle);
            const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');

            try {
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([65]);
                expect(Array.from(doc.glyphs[1].codepoints)).toEqual([66]);
                expect(Array.from(doc.glyphs[2].codepoints)).toEqual([67]);

                // Must never deserialize full glyph objects ["glyphs", i]
                const fullGlyphCalls = getPathSpy.mock.calls.filter(([, p]) =>
                    /^\["glyphs",\d+\]$/.test(p)
                );
                expect(fullGlyphCalls).toEqual([]);

                // Direct mutation to glyph.codepoints must immediately be reflected
                doc.glyphs[0].codepoints = [97];
                expect(Array.from(doc.glyphs[0].codepoints)).toEqual([97]);
            } finally {
                getPathSpy.mockRestore();
                closeRustDoc(handle);
            }
        });
    });

    describe('PM-5: RustDocStore read-window cache retention', () => {
        test('glyph sub-array mutations and deleteProperty evict only the mutated glyph, keeping metaFields, glyphNames, and sibling glyphs warm', () => {
            const backend = getRustDocBackend();
            const handle = openRustDoc(makeSimpleFontData());
            const doc = createRustDocRootView(handle);

            // Warm read window: masters, glyphNames, glyph 0, glyph 1
            expect(doc.masters[0].id).toBe('M1');
            expect(doc.glyphs[0].name).toBe('A');
            expect(doc.glyphs[0].layers[0].width).toBe(600);
            expect(doc.glyphs[1].layers[0].width).toBe(620);

            const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');
            const namesSpy = jest.spyOn(backend, 'doc_glyph_names_json');

            try {
                // Push a node into glyph 0's contour
                doc.glyphs[0].layers[0].shapes[0].nodes.push({
                    x: 200,
                    y: 0,
                    nodetype: 'Line'
                });
                // Pop and splice on glyph 0's anchors
                doc.glyphs[0].layers[0].anchors.push({
                    name: 'bottom',
                    x: 300,
                    y: 0
                });
                doc.glyphs[0].layers[0].anchors.pop();
                // deleteProperty on glyph 0
                delete doc.glyphs[0].category;

                // Reading sibling glyph 1, masters, and glyphNames must NOT re-fetch from WASM
                expect(doc.glyphs[1].layers[0].width).toBe(620);
                expect(doc.masters[0].id).toBe('M1');
                expect(doc.glyphs[1].name).toBe('B');

                expect(namesSpy).not.toHaveBeenCalled();
                expect(
                    getPathSpy.mock.calls.filter(
                        ([, p]) => p === '["masters"]' || p === '["glyphs",1]'
                    )
                ).toEqual([]);
            } finally {
                getPathSpy.mockRestore();
                namesSpy.mockRestore();
                closeRustDoc(handle);
            }
        });

        test('kerning-only mutations patch cached masters in place without re-fetching masters JSON', () => {
            const backend = getRustDocBackend();
            const handle = openRustDoc(makeSimpleFontData());
            const doc = createRustDocRootView(handle);

            // Warm masters cache
            expect(doc.masters[0].kerning['A:V']).toBe(-30);
            expect(doc.masters[0].kerning_rtl['alef:beh']).toBe(-15);

            const getPathSpy = jest.spyOn(backend, 'doc_get_path_json');

            try {
                doc.masters[0].kerning['A:V'] = -55;
                expect(doc.masters[0].kerning['A:V']).toBe(-55);

                doc.masters[0].kerning['V:A'] = -40;
                expect(doc.masters[0].kerning['V:A']).toBe(-40);

                delete doc.masters[0].kerning['T:o'];
                expect(doc.masters[0].kerning['T:o']).toBeUndefined();

                doc.masters[0].kerning_rtl['alef:beh'] = -25;
                expect(doc.masters[0].kerning_rtl['alef:beh']).toBe(-25);

                expect(
                    getPathSpy.mock.calls.filter(([, p]) => p === '["masters"]')
                ).toEqual([]);
            } finally {
                getPathSpy.mockRestore();
                closeRustDoc(handle);
            }
        });
    });
});
