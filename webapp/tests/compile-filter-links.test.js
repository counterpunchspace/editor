const {
    activeCompileFilterIds,
    commitTransientAnchor,
    discoverCompileFilters,
    invalidateCompileFilterCache,
    linkedCompileFilterIds,
    linkedCompileFilters,
    onCompileFilterGuideChange,
    prepareCompileFilters,
    setLinkedCompileFilters
} = require('../js/compile-filter-host.ts');
const {
    isDeferredFullCompileArmed,
    processCommittedEdit,
    reset: resetCompiledEditFunnel
} = require('../js/compiled-edit-funnel.ts');

const KEY = 'com.counterpunch.compile-filters';

describe('compile filter links', () => {
    test('stores a newly linked filter inactive', () => {
        const font = { format_specific: {} };
        setLinkedCompileFilters(font, [
            { id: 'de.yanone.harakat', active: false }
        ]);

        expect(font.format_specific[KEY]).toEqual([
            { id: 'de.yanone.harakat', active: false }
        ]);
        expect(linkedCompileFilterIds(font)).toEqual(['de.yanone.harakat']);
        expect(activeCompileFilterIds(font)).toEqual([]);
    });

    test('activation keeps the link and canonicalizes the id', () => {
        const font = { format_specific: {} };
        setLinkedCompileFilters(font, [{ id: 'harakat', active: true }]);

        expect(linkedCompileFilters(font)).toEqual([
            { id: 'de.yanone.harakat', active: true }
        ]);
        expect(activeCompileFilterIds(font)).toEqual(['de.yanone.harakat']);
    });

    test('skips values that are not link records', () => {
        const font = {
            format_specific: {
                [KEY]: [
                    'de.yanone.harakat',
                    { id: 'de.yanone.harakat', active: true },
                    { active: true },
                    { id: '', active: true }
                ]
            }
        };

        expect(linkedCompileFilters(font)).toEqual([
            { id: 'de.yanone.harakat', active: true }
        ]);
    });

    test('discoverCompileFilters skips Python when fonteditor.py helpers are not yet defined in globals', async () => {
        const runPythonAsync = jest.fn();
        const globals = new Map();
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        try {
            const result = await discoverCompileFilters();
            expect(result).toEqual([]);
            expect(runPythonAsync).not.toHaveBeenCalled();
        } finally {
            delete window.pyodide;
        }
    });

    test('discoverCompileFilters runs Python once _cp_compile_filters_discover is defined in globals', async () => {
        const runPythonAsync = jest.fn().mockResolvedValue(
            JSON.stringify([
                {
                    id: 'de.yanone.harakat',
                    name: 'Harakat',
                    description: 'Positions Arabic marks',
                    hasDrawing: false,
                    hasPropagated: false,
                    hasFont: true,
                    hasSetup: false,
                    hasTakedown: false,
                    hasGuide: false
                }
            ])
        );
        const globals = new Map([['_cp_compile_filters_discover', () => '[]']]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        try {
            const result = await discoverCompileFilters();
            expect(runPythonAsync).toHaveBeenCalledWith(
                '_cp_compile_filters_discover()'
            );
            expect(result).toHaveLength(1);
            expect(result[0].id).toBe('de.yanone.harakat');
        } finally {
            delete window.pyodide;
        }
    });

    test('prepareCompileFilters strips station kerning and guides so kerning edits keep cachedFeatureKeyHash warm', async () => {
        invalidateCompileFilterCache();
        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'de.yanone.harakat',
                        name: 'Harakat',
                        description: 'Positions Arabic marks',
                        hasDrawing: false,
                        hasPropagated: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: false
                    }
                ]);
            }
            return JSON.stringify({
                drawings: {},
                features: 'feature mkmk { } mkmk;'
            });
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filters_run', () => '{}']
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        const station = {
            id: 'm1',
            name: { dflt: 'Regular' },
            location: { wght: 400 },
            metrics: { Ascender: 800 },
            format_specific: { keep: 1 },
            kerning: { 'a,b': -40 },
            kerning_rtl: { 'alef-ar,beh-ar': -50 },
            guides: [{ x: 0, y: 500, angle: 0 }]
        };
        window.currentFontModel = {
            upm: 1000,
            format_specific: {
                [KEY]: [{ id: 'de.yanone.harakat', active: true }]
            },
            axes: [],
            features: {},
            stations: [station],
            glyphs: []
        };
        try {
            await discoverCompileFilters();
            runPythonAsync.mockClear();

            const first = await prepareCompileFilters(null);
            expect(first.features).toBe('feature mkmk { } mkmk;');
            expect(runPythonAsync).toHaveBeenCalledTimes(1);
            const firstCallArg = runPythonAsync.mock.calls[0][0];
            expect(firstCallArg).not.toContain('kerning_rtl');
            expect(firstCallArg).not.toContain('alef-ar,beh-ar');
            expect(firstCallArg).not.toContain('"guides"');

            // Mutate kerning and guides; cache hash must stay identical (0 extra Python calls).
            station.kerning['a,b'] = -90;
            station.kerning_rtl['alef-ar,beh-ar'] = -120;
            station.guides.push({ x: 10, y: 200, angle: 0 });
            const second = await prepareCompileFilters(null);
            expect(second.features).toBe('feature mkmk { } mkmk;');
            expect(runPythonAsync).toHaveBeenCalledTimes(1);
        } finally {
            invalidateCompileFilterCache();
            delete window.currentFontModel;
            delete window.pyodide;
        }
    });

    test('prepareCompileFilters (Contract 3) never serializes drawings via toJSON and sends only ids and subset', async () => {
        invalidateCompileFilterCache();
        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'de.yanone.drawingfilter',
                        name: 'Drawing Filter',
                        description: 'Transforms drawings',
                        hasDrawing: true,
                        hasPropagated: false,
                        hasFont: false,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: false
                    }
                ]);
            }
            return JSON.stringify({
                drawings: {},
                features: ''
            });
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filters_run', () => '{}']
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        const toJsonA = jest.fn(() => ({
            id: 'm1',
            width: 500,
            shapes: [],
            anchors: []
        }));
        const toJsonBg = jest.fn(() => ({
            id: 'bg1',
            width: 500,
            is_background: true,
            shapes: [],
            anchors: []
        }));
        window.currentFontModel = {
            upm: 1000,
            format_specific: {
                [KEY]: [{ id: 'de.yanone.drawingfilter', active: true }]
            },
            axes: [],
            features: {},
            stations: [
                {
                    id: 'm1',
                    name: { dflt: 'Regular' },
                    location: { wght: 400 },
                    metrics: {}
                }
            ],
            glyphs: [
                {
                    name: 'a',
                    exported: true,
                    category: 'Base',
                    codepoints: [97],
                    drawings: [
                        { id: 'm1', is_background: false, toJSON: toJsonA },
                        { id: 'bg1', is_background: true, toJSON: toJsonBg }
                    ]
                }
            ]
        };
        try {
            await discoverCompileFilters();
            runPythonAsync.mockClear();

            await prepareCompileFilters(null);
            expect(runPythonAsync).toHaveBeenCalledTimes(1);
            expect(toJsonA).not.toHaveBeenCalled();
            expect(toJsonBg).not.toHaveBeenCalled();
            expect(runPythonAsync.mock.calls[0][0]).toContain(
                '\\"ids\\":[\\"de.yanone.drawingfilter\\"]'
            );
            expect(runPythonAsync.mock.calls[0][0]).toContain(
                '\\"subset\\":[\\"a\\"]'
            );
        } finally {
            invalidateCompileFilterCache();
            delete window.currentFontModel;
            delete window.pyodide;
        }
    });

    test('commitTransientAnchor clones and writes minimum_by_master through writePluginSettingValue under canonical id', async () => {
        const legacyMap = { m0: 500 };
        const runPythonAsync = jest
            .fn()
            .mockResolvedValue(JSON.stringify({ ok: true, y: 620 }));
        const globals = new Map([
            ['_cp_compile_filter_transient_anchor', () => '{}']
        ]);
        const recompileEditingFont = jest.fn().mockResolvedValue(undefined);
        const requestRecompileWithoutDataChange = jest.fn();
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        window.currentFontModel = {
            format_specific: {
                'com.counterpunch.plugin-settings': {
                    harakat: { minimum_by_master: legacyMap }
                }
            },
            getPluginSetting(pluginId, settingId) {
                return this.format_specific['com.counterpunch.plugin-settings'][
                    pluginId
                ]?.[settingId];
            },
            glyphs: []
        };
        const forceTrigger = jest.fn(async () => {
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontRevisionKey:
                            window.fontManager.currentFont.compileRequestVersion
                    }
                })
            );
        });
        window.fontManager = {
            currentFont: {
                documentState: { changeVersion: 1 },
                compileRequestVersion: 1,
                needsRecompile: true,
                requestRecompileWithoutDataChange
            },
            editingFont: new Uint8Array([1]),
            recompileEditingFont
        };
        const prevAutoCompile = window.autoCompileManager;
        window.autoCompileManager = {
            checkAndSchedule: jest.fn(),
            forceTrigger,
            getStatus: () => ({
                isEnabled: true,
                isStartupBlocked: false,
                isCurrentRequestFailureLatched: false
            })
        };
        try {
            const ok = await commitTransientAnchor({
                pluginId: 'de.yanone.harakat',
                name: 'min_top_harakat',
                glyphName: 'beh-ar',
                drawingId: 'm1',
                stationId: 'm1',
                x: 200,
                y: 620,
                defaultX: 200
            });
            expect(ok).toBe(true);
            // Must not mutate the existing legacy object in place.
            expect(legacyMap).toEqual({ m0: 500 });
            const canonical =
                window.currentFontModel.format_specific[
                    'com.counterpunch.plugin-settings'
                ]['de.yanone.harakat'].values.minimum_by_master;
            expect(canonical).toEqual({ m0: 500, m1: 620 });
            expect(requestRecompileWithoutDataChange).toHaveBeenCalledTimes(1);
            expect(forceTrigger).toHaveBeenCalledTimes(1);
            expect(recompileEditingFont).not.toHaveBeenCalled();
        } finally {
            invalidateCompileFilterCache();
            if (prevAutoCompile === undefined) delete window.autoCompileManager;
            else window.autoCompileManager = prevAutoCompile;
            delete window.currentFontModel;
            delete window.fontManager;
            delete window.pyodide;
        }
    });

    test('prepareCompileFilters skips full toJSON for boundsOnly above-vowel glyphs and ignores malformed drawing keys', async () => {
        invalidateCompileFilterCache();
        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'de.yanone.drawingfilter',
                        name: 'Drawing Filter',
                        description: 'Transforms drawings',
                        hasDrawing: true,
                        hasPropagated: false,
                        hasFont: false,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: false
                    }
                ]);
            }
            return JSON.stringify({
                drawings: {
                    'a\u001fm1': { width: 520, shapes: [] },
                    'malformedNoSep': { width: 100 },
                    '\u001fmissingGlyph': { width: 100 },
                    'missingLayer\u001f': { width: 100 }
                },
                features: ''
            });
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filters_run', () => '{}']
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        const toJsonA = jest.fn(() => ({
            id: 'm1',
            width: 500,
            shapes: [],
            anchors: []
        }));
        const toJsonVowel = jest.fn(() => ({
            id: 'm1',
            width: 0,
            shapes: [{ nodes: [{ x: 0, y: 600, nodetype: 'line' }] }],
            anchors: [{ name: '_top', x: 0, y: 550 }]
        }));
        window.currentFontModel = {
            upm: 1000,
            format_specific: {
                [KEY]: [{ id: 'de.yanone.drawingfilter', active: true }]
            },
            axes: [],
            features: {},
            stations: [
                {
                    id: 'm1',
                    name: { dflt: 'Regular' },
                    location: { wght: 400 },
                    metrics: {}
                }
            ],
            glyphs: [
                {
                    name: 'a',
                    exported: true,
                    category: 'Base',
                    codepoints: [97],
                    drawings: [
                        { id: 'm1', is_background: false, toJSON: toJsonA }
                    ]
                },
                {
                    name: 'fatha-ar',
                    exported: true,
                    category: 'Mark',
                    codepoints: [0x064e],
                    drawings: [
                        {
                            id: 'm1',
                            is_background: false,
                            anchors: [{ name: '_top', x: 0, y: 550 }],
                            data: {
                                shapes: [
                                    {
                                        nodes: [
                                            { x: 0, y: 600, nodetype: 'line' },
                                            { x: 50, y: 680, nodetype: 'line' }
                                        ]
                                    }
                                ]
                            },
                            toJSON: toJsonVowel
                        }
                    ]
                }
            ]
        };
        try {
            await discoverCompileFilters();
            runPythonAsync.mockClear();

            const result = await prepareCompileFilters(['a']);
            expect(toJsonA).not.toHaveBeenCalled();
            expect(toJsonVowel).not.toHaveBeenCalled();
            expect(result.drawingUpdates).toEqual([
                {
                    glyphName: 'a',
                    layerId: 'm1',
                    layerData: { width: 520, shapes: [] }
                }
            ]);
        } finally {
            invalidateCompileFilterCache();
            delete window.currentFontModel;
            delete window.pyodide;
        }
    });

    test('CM-2: onCompileFilterGuideChange routes through CompiledEditFunnel & autoCompileManager and cancels deferred full compile', async () => {
        invalidateCompileFilterCache();
        resetCompiledEditFunnel();
        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'de.yanone.harakat',
                        name: 'Harakat',
                        description: 'Positions Arabic marks',
                        hasDrawing: false,
                        hasPropagated: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: true
                    }
                ]);
            }
            return true;
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filter_guide', () => true]
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        window.currentFontModel = {
            format_specific: {
                [KEY]: [{ id: 'de.yanone.harakat', active: true }]
            }
        };

        const directRecompile = jest.fn();
        const requestRecompileWithoutDataChange = jest.fn(function () {
            this.compileRequestVersion += 1;
            this.needsRecompile = true;
        });
        const currentFont = {
            documentState: { changeVersion: 1 },
            compileRequestVersion: 1,
            needsRecompile: false,
            requestRecompileWithoutDataChange
        };
        const forceTrigger = jest.fn(async () => {
            window.dispatchEvent(
                new CustomEvent('editingFontCompiled', {
                    detail: {
                        fontRevisionKey: currentFont.compileRequestVersion
                    }
                })
            );
        });
        const prevFontManager = window.fontManager;
        const prevAutoCompile = window.autoCompileManager;
        window.fontManager = {
            currentFont,
            editingFont: new Uint8Array([1]),
            lastCompilationMode: 'kerning-only',
            clearEditingCompileContext: jest.fn(),
            recompileEditingFont: directRecompile
        };
        window.autoCompileManager = {
            checkAndSchedule: jest.fn(),
            forceTrigger,
            getStatus: () => ({
                isEnabled: true,
                isStartupBlocked: false,
                isCurrentRequestFailureLatched: false
            })
        };

        try {
            await discoverCompileFilters();
            // Arm a deferred full-compile timer from a prior kerning burst.
            await processCommittedEdit('keyboard-kerning', 'kerning-value');
            expect(isDeferredFullCompileArmed()).toBe(true);

            const wrote = await onCompileFilterGuideChange({
                kind: 'position',
                scope: 'station',
                stationId: 'm1',
                name: 'min_top_harakat',
                pos: { y: 620 }
            });
            expect(wrote).toBe(true);
            // Deferred timer must be cancelled by CompiledEditFunnel.
            expect(isDeferredFullCompileArmed()).toBe(false);
            // Must go through autoCompileManager.forceTrigger, NOT direct recompileEditingFont.
            expect(forceTrigger).toHaveBeenCalledTimes(1);
            expect(directRecompile).not.toHaveBeenCalled();
            expect(requestRecompileWithoutDataChange).toHaveBeenLastCalledWith({
                compileContext: {
                    changeSource: 'compile-filter',
                    editType: null,
                    dataFreshnessMode: 'authoritative-worker-yjs'
                }
            });
        } finally {
            resetCompiledEditFunnel();
            invalidateCompileFilterCache();
            if (prevFontManager === undefined) delete window.fontManager;
            else window.fontManager = prevFontManager;
            if (prevAutoCompile === undefined) delete window.autoCompileManager;
            else window.autoCompileManager = prevAutoCompile;
            delete window.currentFontModel;
            delete window.pyodide;
        }
    });

    test('CM-5: prepareCompileFilters hits O(1) revision fast-path without JSON.stringify when changeVersion and subset are unchanged', async () => {
        invalidateCompileFilterCache();
        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'de.yanone.harakat',
                        name: 'Harakat',
                        description: 'Positions Arabic marks',
                        hasDrawing: false,
                        hasPropagated: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: false
                    }
                ]);
            }
            return JSON.stringify({
                drawings: {},
                features: 'feature mkmk { } mkmk;'
            });
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filters_run', () => '{}']
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        const fontModel = {
            upm: 1000,
            format_specific: {
                [KEY]: [{ id: 'de.yanone.harakat', active: true }]
            },
            axes: [],
            features: {},
            stations: [{ id: 'm1', name: { dflt: 'Regular' } }],
            glyphs: []
        };
        window.currentFontModel = fontModel;
        const prevFontManager = window.fontManager;
        const openedFont = { fontModel, documentState: { changeVersion: 7 } };
        window.fontManager = { currentFont: openedFont };

        const stringifySpy = jest.spyOn(JSON, 'stringify');
        try {
            await discoverCompileFilters();
            runPythonAsync.mockClear();

            const first = await prepareCompileFilters(['a', 'b']);
            expect(first.features).toBe('feature mkmk { } mkmk;');
            expect(runPythonAsync).toHaveBeenCalledTimes(1);

            stringifySpy.mockClear();
            // Same changeVersion + same subset (even unsorted/duplicated) hits O(1) fast-path.
            const second = await prepareCompileFilters(['b', 'a', 'a']);
            expect(second.features).toBe('feature mkmk { } mkmk;');
            expect(runPythonAsync).toHaveBeenCalledTimes(1);
            expect(stringifySpy).not.toHaveBeenCalled();

            // Advancing changeVersion bypasses O(1) fast-path and re-runs Python.
            openedFont.documentState.changeVersion = 8;
            const third = await prepareCompileFilters(['a', 'b']);
            expect(third.features).toBe('feature mkmk { } mkmk;');
            expect(stringifySpy).toHaveBeenCalled();
            expect(runPythonAsync).toHaveBeenCalledTimes(2);
        } finally {
            stringifySpy.mockRestore();
            invalidateCompileFilterCache();
            if (prevFontManager === undefined) delete window.fontManager;
            else window.fontManager = prevFontManager;
            delete window.currentFontModel;
            delete window.pyodide;
        }
    });

    test('CW-5: prepareCompileFilters returns mutated drawings and does not warm feature-only cache when drawings are returned', async () => {
        invalidateCompileFilterCache();
        let runCount = 0;
        const runPythonAsync = jest.fn(async (code) => {
            if (code.startsWith('_cp_compile_filters_discover')) {
                return JSON.stringify([
                    {
                        id: 'de.yanone.outline_filter',
                        name: 'Outline Filter',
                        description: 'Mutates drawings',
                        hasDrawing: false,
                        hasFont: true,
                        hasSetup: false,
                        hasTakedown: false,
                        hasGuide: false
                    }
                ]);
            }
            if (code.startsWith('_cp_compile_filters_run(')) {
                runCount += 1;
                return JSON.stringify({
                    drawings: {
                        'a\u001fm1': {
                            id: 'm1',
                            width: 500 + runCount,
                            shapes: []
                        }
                    },
                    features: 'feature calt { } calt;',
                    anchorShifts: []
                });
            }
            throw new Error(`Unexpected Python call: ${code}`);
        });
        const globals = new Map([
            ['_cp_compile_filters_discover', () => '[]'],
            ['_cp_compile_filters_run', () => '{}']
        ]);
        window.pyodide = {
            runPythonAsync,
            globals: {
                has: (name) => globals.has(name),
                get: (name) => globals.get(name)
            }
        };
        const fontModel = {
            upm: 1000,
            format_specific: {
                [KEY]: [{ id: 'de.yanone.outline_filter', active: true }]
            },
            axes: [],
            features: {},
            stations: [{ id: 'm1', name: { dflt: 'Regular' } }],
            glyphs: [{ name: 'a', exported: true, drawings: [] }]
        };
        window.currentFontModel = fontModel;
        const prevFontManager = window.fontManager;
        window.fontManager = {
            currentFont: { fontModel, documentState: { changeVersion: 3 } }
        };

        try {
            await discoverCompileFilters();
            runPythonAsync.mockClear();

            const first = await prepareCompileFilters(['a']);
            expect(first.features).toBe('feature calt { } calt;');
            expect(first.drawingUpdates).toEqual([
                {
                    glyphName: 'a',
                    layerId: 'm1',
                    layerData: { id: 'm1', width: 501, shapes: [] }
                }
            ]);

            // Because parsed.drawings was non-empty, the feature-only cache
            // must NOT have been warmed; a second call must re-run Python.
            const second = await prepareCompileFilters(['a']);
            expect(runPythonAsync).toHaveBeenCalledTimes(2);
            expect(second.drawingUpdates).toEqual([
                {
                    glyphName: 'a',
                    layerId: 'm1',
                    layerData: { id: 'm1', width: 502, shapes: [] }
                }
            ]);
        } finally {
            invalidateCompileFilterCache();
            if (prevFontManager === undefined) delete window.fontManager;
            else window.fontManager = prevFontManager;
            delete window.currentFontModel;
            delete window.pyodide;
        }
    });
});
