const { editedState } = require('./helpers/document-state');
const { GlyphCanvas } = require('../js/glyph-canvas');
const fontManager = require('../js/font-manager').default;
const { fontCompilation } = require('../js/font-compilation');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { Font } = require('../js/babelfont-model');

function makeTestFontJson(pairCount = 80) {
    const kerning = {};
    const kerningRtl = {};
    for (let i = 0; i < pairCount; i++) {
        kerning[`g${i}:g${i + 1}`] = -(i + 10);
        kerningRtl[`r${i}:r${i + 1}`] = -(i + 5);
    }
    return {
        upm: 1000,
        version: [1, 0],
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 100,
                default: 400,
                max: 900
            }
        ],
        instances: [],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                guides: [],
                metrics: {},
                kerning,
                kerning_rtl: kerningRtl
            }
        ],
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        features: { classes: {}, prefixes: {}, features: [] }
    };
}

function attachModelAndEngine(rawJson) {
    const engine = new PatchSyncEngine('win-c9');
    engine.initFromJson(rawJson);
    const docView = engine.getDocView();
    const font = Font.fromData(docView);
    const prevFont = window.currentFontModel;
    const prevEngine = window.patchSyncEngine;
    const prevBridge = window.changeBridge;
    window.currentFontModel = font;
    window.patchSyncEngine = engine;
    window.changeBridge = engine;
    return {
        engine,
        font,
        docView,
        cleanup() {
            window.currentFontModel = prevFont;
            window.patchSyncEngine = prevEngine;
            window.changeBridge = prevBridge;
            engine.destroy();
        }
    };
}

describe('PM-11: GlyphCanvas rapid font-switch race & fontBytes release', () => {
    function makeMockGlyphCanvas() {
        const gc = Object.create(GlyphCanvas.prototype);
        gc.fontReplacementEpoch = 0;
        gc.initialFontLoaded = false;
        gc.initialReadyOpenSessionId = null;
        gc.fontBytes = null;
        gc.textChangeLastSubsetKey = '';
        gc.glyphSelectionSequence = 0;
        gc.textModeEscapeState = new Map();
        gc.axesManager = {
            variationSettings: { wght: 400 },
            fontBytes: null,
            updateAxesUI: jest.fn().mockResolvedValue(undefined),
            setAxisValue: jest.fn(),
            updateAxisSliders: jest.fn()
        };
        gc.textRunEditor = {
            setFont: jest.fn().mockResolvedValue({}),
            shapeText: jest.fn(),
            intrinsicGlyphAdvances: new Map(),
            destroyHarfbuzz: jest.fn()
        };
        gc.outlineEditor = {
            active: false,
            selectedDrawingId: null,
            glyphStack: '',
            clearState: jest.fn(),
            clearDrawingSelectionStateCache: jest.fn()
        };
        gc.featuresManager = { reset: jest.fn() };
        gc.editorTabs = { cancelPendingSync: jest.fn() };
        gc.endParagraphWidthHandleDrag = jest.fn();
        gc.updatePropertiesUI = jest.fn().mockResolvedValue(undefined);
        gc.updateStationSelection = jest.fn();
        gc.updatePropertyPanel = jest.fn();
        gc.applyTextModeKerningStationChange = jest.fn();
        gc.dispatchModeActivationEvent = jest.fn();
        gc.render = jest.fn();
        return gc;
    }

    test('resetForOpenedFontReplacement clears fontBytes and aborts in-flight setFont after await', async () => {
        const gc = makeMockGlyphCanvas();
        let resolveHb;
        gc.textRunEditor.setFont = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveHb = resolve;
                })
        );

        const readyEvents = [];
        const onReady = (e) => readyEvents.push(e.detail);
        window.addEventListener('canvasInitialReady', onReady);
        try {
            const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
            const pending = gc.setFont(bytes);

            expect(gc.fontBytes).toBeInstanceOf(Uint8Array);
            expect(gc.axesManager.fontBytes).toBeInstanceOf(Uint8Array);

            // Switch font while textRunEditor.setFont is still suspended.
            gc.resetForOpenedFontReplacement();
            expect(gc.fontBytes).toBeNull();
            expect(gc.axesManager.fontBytes).toBeNull();

            resolveHb({});
            await pending;

            expect(gc.axesManager.updateAxesUI).not.toHaveBeenCalled();
            expect(gc.textRunEditor.shapeText).not.toHaveBeenCalled();
            expect(gc.updatePropertiesUI).not.toHaveBeenCalled();
            expect(readyEvents).toHaveLength(0);
            expect(gc.initialFontLoaded).toBe(false);
        } finally {
            window.removeEventListener('canvasInitialReady', onReady);
        }
    });

    test('setFont dispatches canvasInitialReady with the openSessionId captured before await', async () => {
        const gc = makeMockGlyphCanvas();
        let resolveHb;
        gc.textRunEditor.setFont = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveHb = resolve;
                })
        );

        const readyEvents = [];
        const onReady = (e) => readyEvents.push(e.detail);
        window.addEventListener('canvasInitialReady', onReady);
        try {
            // Establish open session A before setFont starts.
            window.dispatchEvent(
                new CustomEvent('fontReady', {
                    detail: { openSessionId: 'session-A' }
                })
            );
            const pending = gc.setFont(new Uint8Array([5, 6, 7, 8]).buffer);

            // Mutate latestOpenSessionId to session B mid-flight without resetting.
            window.dispatchEvent(
                new CustomEvent('fontReady', {
                    detail: { openSessionId: 'session-B' }
                })
            );

            resolveHb({});
            await pending;

            expect(readyEvents).toHaveLength(1);
            expect(readyEvents[0].openSessionId).toBe('session-A');
            expect(gc.initialReadyOpenSessionId).toBe('session-A');
        } finally {
            window.removeEventListener('canvasInitialReady', onReady);
        }
    });
});

describe('PM-12: launchEditingCompileRun preserves lastSkippedNotReady when worker not initialized', () => {
    test('returns idle with lastSkippedNotReady=true without clobbering state', async () => {
        const prevInitialized = fontCompilation.isInitialized;
        const prevState = fontManager._editingCompileRunnerState;
        const prevEditingFont = fontManager.editingFont;
        const unqueuedSpy = jest.spyOn(
            fontManager,
            'compileEditingFontUnqueued'
        );
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: {},
                needsRecompile: true,
                compileRequestVersion: 1
            });
        try {
            fontCompilation.isInitialized = false;
            fontManager._editingCompileRunnerState = {
                kind: 'idle',
                lastSkippedNotReady: false
            };
            fontManager.editingFont = new Uint8Array([9, 9]);

            // Exercise launchEditingCompileRun directly (which is also invoked
            // when a queued follow-up compile launches after an earlier run).
            const result = await fontManager.launchEditingCompileRun(
                'A',
                [],
                ['A']
            );

            expect(result).toBe(fontManager.editingFont);
            expect(unqueuedSpy).not.toHaveBeenCalled();
            expect(fontManager._editingCompileRunnerState).toEqual({
                kind: 'idle',
                lastSkippedNotReady: true
            });
        } finally {
            currentFontSpy.mockRestore();
            unqueuedSpy.mockRestore();
            fontCompilation.isInitialized = prevInitialized;
            fontManager._editingCompileRunnerState = prevState;
            fontManager.editingFont = prevEditingFont;
        }
    });
});

describe('PM-C5: isPureLocalLeafReadBack skips _syncRemoteJsonFromYDoc for width and per-key kerning', () => {
    test('local width set and per-key kerning/kerning_rtl set/add/remove skip read-back; whole-map kerning still runs it', () => {
        const { engine, font, cleanup } = attachModelAndEngine(
            makeTestFontJson(80)
        );
        const syncSpy = jest.spyOn(engine, '_syncRemoteJsonFromYDoc');
        try {
            const drawing = font.findGlyph('A').drawings[0];
            drawing.width = 610;
            expect(syncSpy).not.toHaveBeenCalled();

            const station = font.stations[0];
            // Per-key set, add, remove on LTR kerning
            const nextLtr = { ...station.kerning, 'A:A': -50 };
            nextLtr['g0:g1'] = -99;
            delete nextLtr['g1:g2'];
            station.kerning = nextLtr;
            expect(syncSpy).not.toHaveBeenCalled();

            // Per-key set, add, remove on RTL kerning
            const nextRtl = { ...station.kerning_rtl, 'beh-ar:alef-ar': -40 };
            nextRtl['r0:r1'] = -88;
            delete nextRtl['r1:r2'];
            station.kerning_rtl = nextRtl;
            expect(syncSpy).not.toHaveBeenCalled();

            // Whole-map kerning replacement (>64 changes) MUST still run read-back
            const bulk = {};
            for (let i = 0; i < 70; i++) {
                bulk[`bulk${i}:bulk${i + 1}`] = -12;
            }
            station.kerning = bulk;
            expect(syncSpy).toHaveBeenCalledTimes(1);
        } finally {
            syncSpy.mockRestore();
            cleanup();
        }
    });

    test('an edit recorded without writing the document first is still read back', () => {
        const json = makeTestFontJson(4);
        json.glyphs[0].layers[0].anchors = [{ name: 'top', x: 10, y: 20 }];
        const { engine, docView, cleanup } = attachModelAndEngine(json);
        const syncSpy = jest.spyOn(engine, '_syncRemoteJsonFromYDoc');
        try {
            const drawing = docView.glyphs[0].layers[0];
            const path = [
                'glyphs',
                docView.glyphs[0].name,
                'layers',
                drawing.id
            ];
            engine.recordChange(path, 'width', drawing.width, 777);
            expect(docView.glyphs[0].layers[0].width).toBe(777);
            engine.recordChange(
                [...path, 'anchors', 0],
                'x',
                drawing.anchors[0].x,
                88
            );
            expect(docView.glyphs[0].layers[0].anchors[0].x).toBe(88);
            engine.recordChange(
                ['masters', 0, 'kerning'],
                'g0:g1',
                docView.masters[0].kerning['g0:g1'],
                -77
            );
            expect(docView.masters[0].kerning['g0:g1']).toBe(-77);
            expect(syncSpy).toHaveBeenCalledTimes(3);
        } finally {
            syncSpy.mockRestore();
            cleanup();
        }
    });
});

describe('PM-C6: Station._setKerningProp zero-alloc flatness check & diff', () => {
    test('flat-to-flat per-key update avoids Object.entries/Object.keys allocations and diffs accurately', () => {
        const { engine, font, docView, cleanup } = attachModelAndEngine(
            makeTestFontJson(100)
        );
        try {
            const station = font.stations[0];
            const nextFlat = {};
            for (let i = 0; i < 100; i++) {
                nextFlat[`g${i}:g${i + 1}`] = -(i + 10);
            }
            nextFlat['g0:g1'] = -123;
            nextFlat['A:V'] = -45;
            delete nextFlat['g2:g3'];

            const entriesSpy = jest.spyOn(Object, 'entries');
            const keysSpy = jest.spyOn(Object, 'keys');
            try {
                // Capture only direct _setKerningProp behavior by inspecting
                // that rawIsFlat + diff do not allocate Object.entries on the kerning maps.
                station.kerning = nextFlat;
                const flatEntriesCalls = entriesSpy.mock.calls.filter(
                    ([arg]) =>
                        arg === nextFlat || arg === docView.masters[0].kerning
                );
                const flatKeysCalls = keysSpy.mock.calls.filter(
                    ([arg]) =>
                        arg === nextFlat || arg === docView.masters[0].kerning
                );
                expect(flatEntriesCalls).toHaveLength(0);
                expect(flatKeysCalls).toHaveLength(0);
            } finally {
                entriesSpy.mockRestore();
                keysSpy.mockRestore();
            }

            expect(docView.masters[0].kerning['g0:g1']).toBe(-123);
            expect(docView.masters[0].kerning['A:V']).toBe(-45);
            expect('g2:g3' in docView.masters[0].kerning).toBe(false);
        } finally {
            cleanup();
        }
    });
});

describe('PM-C7: Generalized recompileEditingFont subset cache for steady-state non-drag edits', () => {
    test('reuses cached subset across steady-state non-drag edits and invalidates on topology, text, snapshot, or visible-glyph changes', async () => {
        const prevCurrentText = fontManager.currentText;
        const prevSelectedFeatures = fontManager.selectedFeatures;
        const prevSnapshotKey = fontManager.editingSubsetSnapshotKey;
        const prevSnapshotGlyphs = fontManager.editingSubsetSnapshotGlyphs;
        const prevCache = fontManager._lastLiveDragSubsetCache;
        const prevHydration = fontManager._lastRecompileSparseHydration;

        const glyphsPresent = new Set(['A', 'B', 'C']);
        const mockFontModel = {
            topologyVersion: 1,
            findGlyph: (name) => (glyphsPresent.has(name) ? { name } : null)
        };
        const mockFont = {
            fontModel: mockFontModel,
            documentState: editedState(),
            needsRecompile: true,
            compileRequestVersion: 1,
            lastEditType: 'outline-edit',
            lastChangeSource: 'model-edit',
            resetEditingCompileContext: jest.fn()
        };

        let visibleGlyphs = ['A', 'B'];
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(mockFont);
        const getLiveVisibleSpy = jest
            .spyOn(fontManager, 'getLiveVisibleGlyphNames')
            .mockImplementation(() => [...visibleGlyphs]);
        const getSnapshotSpy = jest
            .spyOn(fontManager, 'getEditingSubsetSnapshot')
            .mockImplementation(() =>
                fontManager.editingSubsetSnapshotGlyphs
                    ? [...fontManager.editingSubsetSnapshotGlyphs]
                    : []
            );
        const deriveSpy = jest
            .spyOn(fontManager, 'deriveCachedSubsetGlyphsFromText')
            .mockImplementation((text) => Array.from(text));
        const normalizeSpy = jest
            .spyOn(fontManager, 'normalizeSubsetGlyphs')
            .mockImplementation((arr) => Array.from(new Set(arr)));
        const constrainSpy = jest
            .spyOn(fontManager, 'constrainSubsetToHydratedGlyphs')
            .mockImplementation((arr) =>
                arr.filter((g) => glyphsPresent.has(g))
            );
        const sparseFastSpy = jest
            .spyOn(fontManager, '_ensureSparseHydrationForCompileFast')
            .mockReturnValue(null);
        const compileSpy = jest
            .spyOn(fontManager, 'compileEditingFont')
            .mockResolvedValue(new Uint8Array([1]));

        try {
            fontManager.currentText = 'AB';
            fontManager.selectedFeatures = [];
            fontManager.editingSubsetSnapshotGlyphs = ['A', 'B'];
            fontManager.editingSubsetSnapshotKey = 'A\u001fB';
            fontManager._lastLiveDragSubsetCache = null;
            fontManager._editingCompileRunnerState = {
                kind: 'idle',
                lastSkippedNotReady: false
            };

            // 1. Cold non-drag compile populates the generalized subset cache.
            await fontManager.recompileEditingFont();
            expect(normalizeSpy).toHaveBeenCalledTimes(1);
            expect(sparseFastSpy).toHaveBeenCalledTimes(1);
            expect(compileSpy).toHaveBeenLastCalledWith('AB', [], ['A', 'B']);

            // 2. Second steady-state non-drag compile reuses cached subset!
            mockFont.needsRecompile = true;
            mockFont.compileRequestVersion = 2;
            await fontManager.recompileEditingFont();
            expect(normalizeSpy).toHaveBeenCalledTimes(1);
            expect(sparseFastSpy).toHaveBeenCalledTimes(1);
            expect(compileSpy).toHaveBeenLastCalledWith('AB', [], ['A', 'B']);

            // 3. Topology bump invalidates cache.
            fontManager.bumpSparseTopologyVersion();
            mockFont.needsRecompile = true;
            mockFont.compileRequestVersion = 3;
            await fontManager.recompileEditingFont();
            expect(normalizeSpy).toHaveBeenCalledTimes(2);

            // 4. Text change invalidates cache.
            fontManager.currentText = 'ABC';
            mockFont.needsRecompile = true;
            mockFont.compileRequestVersion = 4;
            await fontManager.recompileEditingFont();
            expect(normalizeSpy).toHaveBeenCalledTimes(3);
            expect(compileSpy).toHaveBeenLastCalledWith(
                'ABC',
                [],
                ['A', 'B', 'C']
            );

            // 5. editingSubsetSnapshotKey change invalidates cache.
            fontManager.editingSubsetSnapshotGlyphs = ['A'];
            fontManager.editingSubsetSnapshotKey = 'A';
            mockFont.needsRecompile = true;
            mockFont.compileRequestVersion = 5;
            await fontManager.recompileEditingFont();
            expect(normalizeSpy).toHaveBeenCalledTimes(4);

            // 6. Live visible glyphs change invalidates cache.
            visibleGlyphs = ['A', 'C'];
            mockFont.needsRecompile = true;
            mockFont.compileRequestVersion = 6;
            await fontManager.recompileEditingFont();
            expect(normalizeSpy).toHaveBeenCalledTimes(5);
        } finally {
            currentFontSpy.mockRestore();
            getLiveVisibleSpy.mockRestore();
            getSnapshotSpy.mockRestore();
            deriveSpy.mockRestore();
            normalizeSpy.mockRestore();
            constrainSpy.mockRestore();
            sparseFastSpy.mockRestore();
            compileSpy.mockRestore();
            fontManager.currentText = prevCurrentText;
            fontManager.selectedFeatures = prevSelectedFeatures;
            fontManager.editingSubsetSnapshotKey = prevSnapshotKey;
            fontManager.editingSubsetSnapshotGlyphs = prevSnapshotGlyphs;
            fontManager._lastLiveDragSubsetCache = prevCache;
            fontManager._lastRecompileSparseHydration = prevHydration;
        }
    });
});
