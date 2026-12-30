/**
 * Regression tests for the two classes of post-edit / undo / redo canvas
 * repaint bugs:
 *
 * 1. Stale optional-property leakage in OutlineEditor model sync
 *    (`mergeSelectedDrawingShapes`, `mergeSelectedDrawingComponentDrawingData`,
 *    `applyExactSelectedDrawingData`, `syncCurrentExactDrawingDataFromModel`):
 *    deleting optional fields on undo (e.g. `format_specific` automatic
 *    alignment, component `anchor`, drawing `guides`/`anchors`/`format_specific`)
 *    must not resurrect the pre-undo values from the previous `drawingData`.
 *
 * 2. Guaranteed single canvas repaint across all edit, undo, and redo types
 *    in `handleCommittedChangeRefresh` + `GlyphCanvas`:
 *    - compiling edits/undos/redos repaint once via compile (and fall back to
 *      `releaseDeferredPaintAfterFailedCompile()` when compile fails/skips);
 *    - non-compiling edits/undos/redos (`guide`, background-only, auto-compile
 *      disabled/blocked/failure-latched) repaint once directly;
 *    - compile-vs-`fetchDrawingData` races detect that compile painted stale
 *      `drawingData` and trigger a repaint once fresh `drawingData` lands.
 */

const { Font } = require('../js/babelfont-model');
const fontManager = require('../js/font-manager').default;
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { GlyphCanvas } = require('../js/glyph-canvas');
const { handleCommittedChangeRefresh } = require('../js/change-bridge-init');

function makeCompositeFontModel({
    componentFormatSpecific,
    componentAnchor,
    anchors,
    guides,
    drawingFormatSpecific
} = {}) {
    const comp = {
        reference: 'a',
        transform: [1, 0, 0, 1, 0, 0],
        ...(componentFormatSpecific
            ? { format_specific: componentFormatSpecific }
            : {}),
        ...(componentAnchor ? { anchor: componentAnchor } : {})
    };
    return new Font({
        upm: 1000,
        axes: [
            {
                id: 'axis-wght',
                name: { en: 'Weight' },
                tag: 'wght',
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            {
                id: 'master-reg',
                name: { en: 'Regular' },
                location: { wght: 400 },
                metrics: { Ascender: 750, Descender: -250 }
            }
        ],
        glyphs: [
            {
                name: 'a',
                codepoints: [97],
                layers: [
                    {
                        id: 'layer-a',
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-reg'
                        },
                        width: 500,
                        shapes: [
                            {
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 500, y: 0, nodetype: 'Line' },
                                    { x: 500, y: 500, nodetype: 'Line' }
                                ],
                                closed: true
                            }
                        ]
                    }
                ]
            },
            {
                name: 'adieresis',
                codepoints: [228],
                layers: [
                    {
                        id: 'layer-ad',
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-reg'
                        },
                        width: 500,
                        shapes: [comp],
                        ...(anchors ? { anchors } : {}),
                        ...(guides ? { guides } : {}),
                        ...(drawingFormatSpecific
                            ? { format_specific: drawingFormatSpecific }
                            : {})
                    }
                ]
            }
        ]
    });
}

describe('Class 1: OutlineEditor model sync does not leak deleted optional properties', () => {
    let currentFontSpy;
    let activeFontModel = null;

    beforeEach(() => {
        activeFontModel = null;
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() =>
                activeFontModel ? { fontModel: activeFontModel } : null
            );
    });

    afterEach(() => {
        currentFontSpy?.mockRestore();
    });

    function createOutlineEditorWithModel(fontModel) {
        activeFontModel = fontModel;
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.selectedDrawingId = 'layer-ad';
        editor.glyphStack = 'adieresis/layer-ad';
        editor.drawingData = null;
        editor.renderVerticalMetrics = null;
        editor.selectedPoints = [];
        editor.selectedComponents = [];
        editor.selectedAnchors = [];
        editor.selectedPenPointIds = new Set();
        editor.performHitDetection = jest.fn();
        editor.getCurrentGlyphName = () => 'adieresis';
        editor.glyphCanvas = {
            getCurrentGlyphName: () => 'adieresis',
            axesManager: { currentLocation: { wght: 400 } },
            render: jest.fn()
        };
        editor.protectPendingPreviewBeforeReload = () => 'ok';
        editor.setRenderVerticalMetrics = jest.fn();
        editor.assignDrawingData = function (data) {
            this.drawingData = data;
        };
        editor.getVerticalMetricsForDrawing = () => ({ Ascender: 750 });
        editor.getUserspaceLocationForDrawing = () => ({ wght: 400 });
        return editor;
    }

    test('refreshSelectedDrawingFromModel clears component automatic alignment format_specific after undo', () => {
        const autoModel = makeCompositeFontModel({
            componentFormatSpecific: {
                'com.schriftgestalt.Glyphs.alignment': 1
            }
        });
        const editor = createOutlineEditorWithModel(autoModel);

        // Initial load: component is auto-aligned (blue on canvas)
        expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
        expect(
            editor.drawingData.shapes[0].format_specific?.[
                'com.schriftgestalt.Glyphs.alignment'
            ]
        ).toBe(1);

        // Undo turns component back to manual (format_specific removed in model)
        activeFontModel = makeCompositeFontModel();

        expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
        expect(
            editor.drawingData.shapes[0].format_specific?.[
                'com.schriftgestalt.Glyphs.alignment'
            ]
        ).toBeUndefined();
    });

    test('refreshSelectedDrawingFromModel clears deleted drawing-level anchors after undo', () => {
        const beforeUndoModel = makeCompositeFontModel({
            anchors: [{ name: 'top', x: 250, y: 700 }]
        });
        const editor = createOutlineEditorWithModel(beforeUndoModel);

        expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
        expect(editor.drawingData.anchors).toHaveLength(1);

        // Undo removes all anchors
        activeFontModel = makeCompositeFontModel();

        expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
        expect(editor.drawingData.anchors).toEqual([]);
    });

    test('syncCurrentExactDrawingDataFromModel clears deleted component and drawing format_specific', () => {
        const autoModel = makeCompositeFontModel({
            componentFormatSpecific: {
                'com.schriftgestalt.Glyphs.alignment': 1
            },
            drawingFormatSpecific: { 'com.example.flag': true }
        });
        const editor = createOutlineEditorWithModel(autoModel);
        expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
        editor.syncCurrentExactDrawingDataFromModel();
        expect(
            editor.drawingData.shapes[0].format_specific?.[
                'com.schriftgestalt.Glyphs.alignment'
            ]
        ).toBe(1);
        expect(editor.drawingData.format_specific).toEqual({
            'com.example.flag': true
        });

        activeFontModel = makeCompositeFontModel();
        editor.syncCurrentExactDrawingDataFromModel();

        expect(
            editor.drawingData.shapes[0].format_specific?.[
                'com.schriftgestalt.Glyphs.alignment'
            ]
        ).toBeUndefined();
        expect(editor.drawingData.format_specific).toEqual({});
    });
});

describe('Class 2: Guaranteed single canvas repaint across all edit/undo/redo types', () => {
    let originalFontManager;
    let originalGlyphCanvas;
    let originalAutoCompileManager;
    let originalFontCompilation;

    beforeEach(() => {
        originalFontManager = window.fontManager;
        originalGlyphCanvas = window.glyphCanvas;
        originalAutoCompileManager = window.autoCompileManager;
        originalFontCompilation = window.fontCompilation;
    });

    afterEach(() => {
        window.fontManager = originalFontManager;
        window.glyphCanvas = originalGlyphCanvas;
        window.autoCompileManager = originalAutoCompileManager;
        window.fontCompilation = originalFontCompilation;
    });

    function setupCanvasHarness({
        canExactRefresh = true,
        acmStatus = {
            isEnabled: true,
            isStartupBlocked: false,
            isCurrentRequestFailureLatched: false
        },
        compilePaints = true,
        pipelineMode = false
    } = {}) {
        const render = jest.fn(() => {
            canvas.renderGeneration += 1;
            canvas.hasPendingCommittedRepaint = false;
        });
        const requestRepaintAfterCompile = jest.fn(() => {
            render();
        });
        const markPendingCommittedRepaint = jest.fn(() => {
            canvas.hasPendingCommittedRepaint = true;
        });
        const releaseDeferredPaintAfterFailedCompile = jest.fn(() => {
            if (!canvas.hasPendingCommittedRepaint) return;
            canvas.hasPendingCommittedRepaint = false;
            render();
        });
        const refreshSelectedDrawingFromModel = jest.fn(() => canExactRefresh);
        const fetchDrawingData = jest.fn(async () => {});
        const canvas = {
            renderGeneration: 0,
            hasPendingCommittedRepaint: false,
            render,
            requestRepaintAfterCompile,
            markPendingCommittedRepaint,
            releaseDeferredPaintAfterFailedCompile,
            updatePropertyPanel: jest.fn(),
            clearIdleViewLock: jest.fn(),
            outlineEditor: {
                active: true,
                draggingSomething: false,
                isDragCommitInFlight: false,
                selectedDrawingId: 'layer-ad',
                parseGlyphStack: () => [{ glyphName: 'adieresis' }],
                reconcileSelectionAfterModelSync: jest.fn(async () => false),
                runDeterministicRefresh: jest.fn(async (cb) => {
                    await cb();
                }),
                canRefreshSelectedDrawingFromModelExactly: jest.fn(
                    () => canExactRefresh
                ),
                refreshSelectedDrawingFromModel,
                fetchDrawingData,
                performHitDetection: jest.fn(),
                reloadTransientAnchors: jest.fn(),
                clearPendingSidebearingBboxCenterAnchor: jest.fn(),
                clearIdleLiveSidebearingPreview: jest.fn(),
                syncEditToolAvailability: jest.fn()
            }
        };
        window.glyphCanvas = canvas;
        window.autoCompileManager = {
            getStatus: () => acmStatus,
            checkAndSchedule: jest.fn(),
            forceTrigger: jest.fn(async () => {})
        };
        window.fontManager = {
            currentFont: {
                fontModel: {
                    collectComponentDependentGlyphs: () => new Set(),
                    findGlyph: () => ({
                        findDrawingById: () => ({
                            id: 'layer-ad',
                            is_background: false,
                            isAutomaticAlignedDrawing: () => false
                        })
                    })
                }
            }
        };
        window.fontCompilation = pipelineMode
            ? {
                  hasWorkerCacheDocument: () => true,
                  isSharedMemoryUnifiedMode: () => true
              }
            : {
                  hasWorkerCacheDocument: () => true,
                  isSharedMemoryUnifiedMode: () => false
              };
        const requestCompile = jest.fn(async (_source, editType) => {
            if (editType === 'guide') return;
            if (compilePaints) {
                render();
            } else {
                releaseDeferredPaintAfterFailedCompile();
            }
        });
        return {
            canvas,
            render,
            requestRepaintAfterCompile,
            markPendingCommittedRepaint,
            releaseDeferredPaintAfterFailedCompile,
            refreshSelectedDrawingFromModel,
            fetchDrawingData,
            requestCompile
        };
    }

    test.each([
        ['full (null)', 'keyboard-outline', null],
        ['outline', 'keyboard-outline', 'outline'],
        ['anchor', 'keyboard-anchor', 'anchor'],
        ['kerning-value', 'kerning-panel', 'kerning-value'],
        ['kerning-groups', 'kerning-panel', 'kerning-groups'],
        ['feature', 'feature-code', 'feature'],
        ['station-topology', 'station-edit', 'station-topology']
    ])(
        'local undo of compiling edit type %s repaints canvas exactly once',
        async (_label, compileChangeSource, compileEditType) => {
            const harness = setupCanvasHarness({ compilePaints: true });
            await handleCommittedChangeRefresh(
                [
                    {
                        transactionLabel: 'Undo test',
                        historyAction: 'undo',
                        compileChangeSource,
                        compileEditType,
                        path: 'glyphs.adieresis.layers.layer-ad.shapes.0'
                    }
                ],
                'local',
                {
                    awaitWorkerSync: async () => {},
                    requestCompile: harness.requestCompile,
                    localUndoRedoContext: {
                        editedGlyphName: 'adieresis',
                        layerId: 'layer-ad'
                    }
                }
            );
            expect(harness.render).toHaveBeenCalledTimes(1);
        }
    );

    test('local undo and redo of non-compiling guide edit repaints exactly once on exact and non-exact drawings', async () => {
        // Case 1: exact station drawing (syncImmediateUndoOutlineDrawingFromModel paints once)
        const exactHarness = setupCanvasHarness({ canExactRefresh: true });
        await handleCommittedChangeRefresh(
            [
                {
                    transactionLabel: 'Move guide',
                    historyAction: 'undo',
                    compileChangeSource: 'mouse-drag-guide',
                    compileEditType: 'guide',
                    path: 'glyphs.adieresis.layers.layer-ad.guides.0'
                }
            ],
            'local',
            {
                awaitWorkerSync: async () => {},
                requestCompile: exactHarness.requestCompile,
                localUndoRedoContext: {
                    editedGlyphName: 'adieresis',
                    layerId: 'layer-ad'
                }
            }
        );
        expect(exactHarness.render).toHaveBeenCalledTimes(1);

        // Case 2: non-exact drawing (e.g. free drawing — syncImmediate returns false, runCanvasRefresh paints once)
        const nonExactHarness = setupCanvasHarness({ canExactRefresh: false });
        await handleCommittedChangeRefresh(
            [
                {
                    transactionLabel: 'Move guide',
                    historyAction: 'redo',
                    compileChangeSource: 'mouse-drag-guide',
                    compileEditType: 'guide',
                    path: 'glyphs.adieresis.layers.layer-ad.guides.0'
                }
            ],
            'local',
            {
                awaitWorkerSync: async () => {},
                requestCompile: nonExactHarness.requestCompile,
                localUndoRedoContext: {
                    editedGlyphName: 'adieresis',
                    layerId: 'layer-ad'
                }
            }
        );
        expect(nonExactHarness.render).toHaveBeenCalledTimes(1);
    });

    test('local undo repaints once when autoCompileManager is disabled or failure-latched', async () => {
        for (const acmStatus of [
            { isEnabled: false, isStartupBlocked: false },
            { isEnabled: true, isStartupBlocked: true },
            {
                isEnabled: true,
                isStartupBlocked: false,
                isCurrentRequestFailureLatched: true
            }
        ]) {
            const harness = setupCanvasHarness({
                canExactRefresh: false,
                acmStatus,
                compilePaints: false
            });
            await handleCommittedChangeRefresh(
                [
                    {
                        transactionLabel: 'Set component automatic alignment',
                        historyAction: 'undo',
                        compileChangeSource: 'keyboard-outline',
                        compileEditType: null,
                        path: 'glyphs.adieresis.layers.layer-ad.shapes.0.format_specific'
                    }
                ],
                'local',
                {
                    awaitWorkerSync: async () => {},
                    requestCompile: jest.fn(async () => {}),
                    localUndoRedoContext: {
                        editedGlyphName: 'adieresis',
                        layerId: 'layer-ad'
                    }
                }
            );
            expect(harness.render).toHaveBeenCalledTimes(1);
        }
    });

    test('failed or skipped compile still flushes pending committed repaint via releaseDeferredPaintAfterFailedCompile', () => {
        const canvas = Object.create(GlyphCanvas.prototype);
        canvas.renderSuppressed = false;
        canvas.hasPendingIdleViewLock = () => false;
        canvas.clearIdleViewLock = jest.fn();
        canvas.outlineEditor = {
            clearPendingSidebearingBboxCenterAnchor: jest.fn()
        };
        canvas.render = jest.fn();

        // Without pending committed repaint, release is a no-op
        canvas.releaseDeferredPaintAfterFailedCompile();
        expect(canvas.render).not.toHaveBeenCalled();

        // With pending committed repaint, release paints once and clears the flag
        canvas.markPendingCommittedRepaint();
        canvas.releaseDeferredPaintAfterFailedCompile();
        expect(canvas.render).toHaveBeenCalledTimes(1);

        // Second release is a no-op
        canvas.releaseDeferredPaintAfterFailedCompile();
        expect(canvas.render).toHaveBeenCalledTimes(1);
    });

    test('pipelined compile finishing before async fetchDrawingData triggers a repaint once fresh drawingData lands', async () => {
        const harness = setupCanvasHarness({
            canExactRefresh: false,
            pipelineMode: true,
            compilePaints: true
        });
        let resolveFetch;
        harness.canvas.outlineEditor.fetchDrawingData = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );
        // Compile resolves immediately and paints stale drawingData before fetchDrawingData finishes
        const refreshPromise = handleCommittedChangeRefresh(
            [
                {
                    transactionLabel: 'Set component automatic alignment',
                    historyAction: 'undo',
                    compileChangeSource: 'keyboard-outline',
                    compileEditType: null,
                    path: 'glyphs.adieresis.layers.layer-ad.shapes.0.format_specific'
                }
            ],
            'local',
            {
                awaitWorkerSync: async () => {},
                canPipelineWorkerSync: true,
                requestCompile: harness.requestCompile,
                localUndoRedoContext: {
                    editedGlyphName: 'adieresis',
                    layerId: 'layer-ad'
                }
            }
        );

        // Wait for compile to finish and fetchDrawingData to start
        await new Promise((r) => setTimeout(r, 0));
        expect(harness.render).toHaveBeenCalledTimes(1);
        expect(typeof resolveFetch).toBe('function');

        // Now fresh drawingData lands; canvas must repaint so stale data is replaced
        resolveFetch();
        await refreshPromise;
        expect(harness.requestRepaintAfterCompile).toHaveBeenCalledTimes(1);
        expect(harness.render).toHaveBeenCalledTimes(2);
    });
});
