/**
 * @jest-environment jsdom
 *
 * Cycle 67 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P1): outline-editor.ts setSidebearingValue, arrow-key nudges
 *               (onKeyDown), guide drag (_updateDraggedGuide), and point drag
 *               onMouseUp on read-only fonts (reportRefusedEdit, clean
 *               transaction abort, isDraggingGuide reset, and unchanged
 *               drawingModel.data / drawingData).
 *  - SY-2 (P1): glyph-canvas.ts openFeatureVariationSettings &
 *               removeFeatureVariation on read-only fonts (reportRefusedEdit,
 *               no unhandled rejections) + font-switch guard across await
 *               promptForFeatureVariationAxisRules.
 *  - SY-3 (P1): plugin-settings/plugin-settings-registry.ts appendSettings on
 *               read-only fonts (reportRefusedEdit, DOM control snaps back to
 *               committed value, no uncaught throw) + font-switch guard.
 */

const { ReadOnlyFontError } = require('../js/patch-sync-engine');
const { GlyphCanvas } = require('../js/glyph-canvas');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');
const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default ?? fontManagerModule.fontManager;
const {
    pluginSettingsRegistry
} = require('../js/plugin-settings/plugin-settings-registry');

describe('Cycle 67 SY-1: OutlineEditor read-only refusal across sidebearing, arrow keys, guide drag, and mouseup', () => {
    let reportSpy;
    let savedPatchSyncEngine;
    let savedCurrentFontModel;

    function installReadOnlyBridge() {
        const err = new ReadOnlyFontError('edit', 'read-only');
        const assertLocalWriteAllowed = jest.fn(() => {
            throw err;
        });
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        window.patchSyncEngine = {
            assertLocalWriteAllowed,
            beginTransaction,
            endTransaction,
            abortTransaction
        };
        return {
            err,
            assertLocalWriteAllowed,
            beginTransaction,
            endTransaction,
            abortTransaction
        };
    }

    beforeEach(() => {
        reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        savedPatchSyncEngine = window.patchSyncEngine;
        savedCurrentFontModel = window.currentFontModel;
    });

    afterEach(() => {
        reportSpy.mockRestore();
        window.patchSyncEngine = savedPatchSyncEngine;
        window.currentFontModel = savedCurrentFontModel;
        jest.restoreAllMocks();
    });

    test('setSidebearingValue refuses before mutating drawingData or calling saveDrawingData', () => {
        const { err, beginTransaction } = installReadOnlyBridge();
        const editor = Object.create(OutlineEditor.prototype);
        const drawingData = {
            width: 500,
            shapes: [
                {
                    closed: true,
                    nodes: [
                        { x: 50, y: 0, nodetype: 'Line' },
                        { x: 450, y: 0, nodetype: 'Line' }
                    ]
                }
            ]
        };
        const drawingModel = {
            id: 'M1',
            data: { width: 500 },
            clearEffectiveSidebearingKey: jest.fn()
        };

        editor.isEditingBackgroundDrawing = jest.fn(() => false);
        editor.isAutomaticComposedDrawing = jest.fn(() => false);
        editor.getCurrentDirectSidebearing = jest.fn(() => 50);
        editor.getCurrentDrawingId = jest.fn(() => 'M1');
        editor.getSelectionScopeDrawingModel = jest.fn(() => drawingModel);
        editor.applySidebearingDelta = jest.fn(() => {
            drawingData.width = 530;
            return true;
        });
        editor.saveDrawingData = jest.fn(() => {
            drawingModel.data.width = drawingData.width;
        });
        editor._syncCurrentGlyphToYDoc = jest.fn(() => {
            throw err;
        });

        const applied = editor.setSidebearingValue('left', 80);

        expect(applied).toBe(false);
        expect(reportSpy).toHaveBeenCalledWith(err);
        expect(beginTransaction).not.toHaveBeenCalled();
        expect(editor.applySidebearingDelta).not.toHaveBeenCalled();
        expect(editor.saveDrawingData).not.toHaveBeenCalled();
        expect(drawingData.width).toBe(500);
        expect(drawingModel.data.width).toBe(500);
    });

    test('arrow-key nudge refuses on read-only before mutating drawingData or queueing preview commit', async () => {
        const { err } = installReadOnlyBridge();
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.selectedDrawingId = 'M1';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];
        editor.selectedSidebearingHandle = null;
        editor.selectedTransientAnchor = null;
        editor._keyboardPreviewInFlightPromise = jest.fn(() => null);
        editor.hasPendingKeyboardPreviewCommit = jest.fn(() => false);
        editor.ensureGlyphModelRebuildSubscription = jest.fn();
        editor.capturePreviewEditBaseline = jest.fn();
        editor.queueKeyboardPreviewMovement = jest.fn();
        editor.moveSelectedPoints = jest.fn();

        const event = {
            key: 'ArrowRight',
            code: 'ArrowRight',
            metaKey: false,
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
            repeat: false,
            preventDefault: jest.fn()
        };

        await editor.onKeyDown(event);

        expect(event.preventDefault).toHaveBeenCalledTimes(1);
        expect(reportSpy).toHaveBeenCalledWith(err);
        expect(editor.queueKeyboardPreviewMovement).not.toHaveBeenCalled();
        expect(editor.moveSelectedPoints).not.toHaveBeenCalled();
    });

    test('_updateDraggedGuide refuses on read-only, resets isDraggingGuide, aborts transaction, and leaves guide pos unchanged', () => {
        const { err, abortTransaction } = installReadOnlyBridge();
        const editor = Object.create(OutlineEditor.prototype);
        const modelGuide = { pos: { x: 100, y: 200, angle: 0 } };
        const drawingData = { guides: [{ pos: { x: 100, y: 200, angle: 0 } }] };

        editor._interactionState = { kind: 'dragging-guide' };
        editor.selectedGuideHandle = { scope: 'drawing', index: 0 };
        editor._hasMoved = false;
        editor._dragType = 'guide';
        editor._preDragDesc = 'guide';
        editor.getAccumulatedTransform = jest.fn(() => [1, 0, 0, 1, 0, 0]);
        editor.transformRootDeltaToGuideSpace = jest.fn((dx, dy) => ({
            localDeltaX: dx,
            localDeltaY: dy
        }));
        editor.getCurrentDrawingDataFromStack = jest.fn(() => drawingData);
        editor.getCurrentDrawingModel = jest.fn(() => ({
            guides: [modelGuide]
        }));
        editor.resetInteractionState = jest.fn(() => {
            editor._interactionState = { kind: 'idle' };
        });

        expect(() => editor._updateDraggedGuide(15, 25)).not.toThrow();

        expect(reportSpy).toHaveBeenCalledWith(err);
        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(editor.isDraggingGuide).toBe(false);
        expect(modelGuide.pos).toEqual({ x: 100, y: 200, angle: 0 });
        expect(drawingData.guides[0].pos).toEqual({ x: 100, y: 200, angle: 0 });
    });

    test('point drag onMouseUp aborts transaction, reports refused edit, and restores drawingData from committed model when sync throws', async () => {
        const { err, abortTransaction, endTransaction } =
            installReadOnlyBridge();
        const editor = Object.create(OutlineEditor.prototype);
        const committedNode = { x: 100, y: 200, nodetype: 'Line' };
        const drawingData = {
            width: 500,
            shapes: [
                { closed: true, nodes: [{ x: 140, y: 200, nodetype: 'Line' }] }
            ]
        };

        editor.active = true;
        editor.selectedDrawingId = 'M1';
        editor.drawingData = drawingData;
        editor._interactionState = { kind: 'dragging-point' };
        editor._dragType = 'point';
        editor._hasMoved = true;
        editor._preDragDesc = 'point';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];
        editor.selectedSidebearingHandle = null;
        editor.selectedGuideHandle = null;
        editor.isSnappedToCloseOpenPath = false;
        editor._snappedOpenPathEndpointTarget = null;
        editor._dragConnectionSourcePoint = null;
        editor._dragStartPointPosition = { x: 100, y: 200 };
        editor.selectionResizeSnapshot = null;
        editor.pendingRemoteRefreshAfterDrag = false;
        Object.defineProperty(editor, 'liveDragEditFunnel', {
            value: {
                drainAndClearQueued: jest.fn(async () => {})
            },
            configurable: true
        });
        editor._outlinePreviewGate = {
            drain: jest.fn(async () => {})
        };
        editor._anchorPreviewGate = {
            drain: jest.fn(async () => {})
        };
        editor.resetInteractionState = jest.fn(() => {
            editor._interactionState = { kind: 'idle' };
        });
        editor.resetDragGestureState = jest.fn();
        editor.cancelPendingDragMetricsUpdate = jest.fn();
        editor.flushPendingDragMetricsUpdate = jest.fn(async () => {});
        editor.getOpenPathEndpointRef = jest.fn(() => null);
        editor.getCurrentDrawingDataFromStack = jest.fn(() => drawingData);
        editor._areOpenPathEndpointsCoincident = jest.fn(() => false);
        editor.resetLiveAnchorRefreshState = jest.fn();
        editor.resetLiveSidebearingRefreshState = jest.fn();
        editor.resetLiveOutlineRefreshState = jest.fn();
        editor.saveDrawingData = jest.fn(async () => {});
        editor.parseGlyphStack = jest.fn(() => [{ glyphName: 'A' }]);
        editor.getCurrentDrawingId = jest.fn(() => 'M1');
        editor._pointDragDeltaX = 40;
        editor._componentDragDeltaX = 0;
        editor._metricsKeyEditedSide = null;
        editor.hasActiveMetricsKey = jest.fn(() => false);
        editor.computeRecompositionClosure = jest.fn(() => ({
            allTargets: [{ glyphName: 'A', layerId: 'M1' }],
            recomposeTargets: [],
            compileGlyphNames: new Set(['A'])
        }));
        editor._buildNodeDesc = jest.fn(() => 'node');
        editor.getCommittedCompileMetadata = jest.fn(() => ({
            compileChangeSource: 'mouse-drag-outline',
            compileEditType: null
        }));
        editor._syncCurrentGlyphToYDoc = jest.fn(() => {
            throw err;
        });
        editor.syncCurrentExactDrawingDataFromModel = jest.fn(() => {
            drawingData.shapes[0].nodes[0] = { ...committedNode };
        });
        editor.glyphCanvas = {
            getCurrentGlyphName: jest.fn(() => 'A'),
            toGlyphLocal: jest.fn(() => ({ x: 0, y: 0 })),
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        await expect(editor.onMouseUp({})).resolves.toBeUndefined();

        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(endTransaction).not.toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledWith(err);
        expect(
            editor.syncCurrentExactDrawingDataFromModel
        ).toHaveBeenCalledTimes(1);
        expect(drawingData.shapes[0].nodes[0]).toEqual(committedNode);
        expect(editor.glyphCanvas.updatePropertyPanel).toHaveBeenCalled();
        expect(editor.glyphCanvas.render).toHaveBeenCalled();
    });
});

describe('Cycle 67 SY-2: GlyphCanvas feature variation add/edit/remove refusal & font-switch guards', () => {
    let reportSpy;
    let confirmSpy;
    let savedCurrentFontModel;
    let currentFontSpy;
    let fetchGlyphDataSpy;

    beforeEach(() => {
        reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        confirmSpy = jest
            .spyOn(window, 'confirm')
            .mockImplementation(() => true);
        savedCurrentFontModel = window.currentFontModel;
        fetchGlyphDataSpy = jest
            .spyOn(fontManager, 'fetchGlyphData')
            .mockResolvedValue({
                glyphName: 'A',
                layers: [
                    {
                        id: 'M1',
                        master: { type: 'DefaultForMaster', master: 'M1' }
                    }
                ]
            });
    });

    afterEach(() => {
        reportSpy.mockRestore();
        confirmSpy.mockRestore();
        fetchGlyphDataSpy.mockRestore();
        currentFontSpy?.mockRestore();
        currentFontSpy = null;
        window.currentFontModel = savedCurrentFontModel;
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    async function buildVariationSection({
        addFeatureVariation,
        removeFeatureVariation,
        setAxisRules,
        promptForFeatureVariationAxisRules
    }) {
        const variation = {
            id: 'var-1',
            axisRules: [{ min: 600 }],
            setAxisRules:
                setAxisRules ||
                jest.fn(() => ({ id: 'var-2', axisRules: [{ min: 700 }] }))
        };
        const sourceGlyph = {
            name: 'A',
            drawings: [
                {
                    id: 'M1',
                    station: { type: 'DefaultForMaster', master: 'M1' },
                    location: { wght: 400 },
                    is_background: false,
                    fingerprint: 'fp1'
                }
            ],
            featureVariations: [variation],
            addFeatureVariation:
                addFeatureVariation ||
                jest.fn(() => ({ id: 'var-new', axisRules: [{ min: 500 }] })),
            removeFeatureVariation: removeFeatureVariation || jest.fn()
        };
        const fontModel = {
            axes: [{ tag: 'wght', min: 100, default: 400, max: 900 }],
            stations: [{ id: 'M1', name: 'Regular', location: { wght: 400 } }],
            findGlyph: jest.fn(() => sourceGlyph),
            resolveGlyphView: jest.fn(() => sourceGlyph)
        };
        window.currentFontModel = fontModel;
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel });

        const canvas = Object.create(GlyphCanvas.prototype);
        canvas.outlineEditor = {
            active: true,
            selectedDrawingId: 'M1',
            isEditingComponent: jest.fn(() => false),
            getAuthoringRootGlyphName: jest.fn(() => 'A'),
            parseGlyphStack: jest.fn(() => [{ glyphName: 'A' }]),
            getSelectedRootFeatureVariationId: jest.fn(() => 'var-1'),
            setRootFeatureVariationSelection: jest.fn(),
            autoSelectMatchingDrawing: jest.fn(async () => {}),
            interpolateCurrentGlyph: jest.fn(async () => {}),
            getDrawingLinkGlyphName: jest.fn(() => 'A'),
            findMatchingDrawing: jest.fn(() => null),
            areAllDrawingsLinked: jest.fn(() => false),
            isDrawingLinked: jest.fn(() => false),
            isEditingBackgroundDrawing: jest.fn(() => false),
            getPairedDrawingModel: jest.fn(() => null),
            getCurrentUserspaceLocation: jest.fn(() => ({ wght: 400 })),
            findClosestStationId: jest.fn(() => 'M1')
        };
        canvas.textRunEditor = { selectedStationId: 'M1' };
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        canvas.promptForFeatureVariationAxisRules =
            promptForFeatureVariationAxisRules ||
            jest.fn(async () => [{ min: 500 }]);
        canvas.updatePropertiesUI = jest.fn(async () => {});
        canvas.render = jest.fn();

        const container = document.createElement('div');
        document.body.appendChild(container);
        await canvas.displayStationsList(container, false);
        return { canvas, container, fontModel, sourceGlyph, variation };
    }

    test('openFeatureVariationSettings reports refused edit when addFeatureVariation throws ReadOnlyFontError', async () => {
        const err = new ReadOnlyFontError('Add variation', 'read-only');
        const { container } = await buildVariationSection({
            addFeatureVariation: jest.fn(() => {
                throw err;
            })
        });

        const addButton = container.querySelector(
            '.editor-feature-variation-add-button'
        );
        expect(addButton).not.toBeNull();
        addButton.click();

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(reportSpy).toHaveBeenCalledWith(err);
    });

    test('openFeatureVariationSettings aborts without mutating old glyph if font switches while modal is open', async () => {
        let resolvePrompt;
        const promptPromise = new Promise((resolve) => {
            resolvePrompt = resolve;
        });
        const addFeatureVariation = jest.fn();
        const { container } = await buildVariationSection({
            addFeatureVariation,
            promptForFeatureVariationAxisRules: jest.fn(() => promptPromise)
        });

        const addButton = container.querySelector(
            '.editor-feature-variation-add-button'
        );
        addButton.click();

        // Switch active font while prompt is open.
        window.currentFontModel = { axes: [], stations: [] };
        resolvePrompt([{ min: 500 }]);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(addFeatureVariation).not.toHaveBeenCalled();
        expect(reportSpy).not.toHaveBeenCalled();
    });

    test('removeFeatureVariation catches ReadOnlyFontError and calls reportRefusedEdit without unhandled rejection', async () => {
        const err = new ReadOnlyFontError('Remove variation', 'read-only');
        const removeFeatureVariation = jest.fn(() => {
            throw err;
        });
        const { container } = await buildVariationSection({
            removeFeatureVariation
        });

        // Open context menu on the variation item and click Remove.
        const variationItem = container.querySelector(
            '[data-feature-variation-id="var-1"]'
        );
        expect(variationItem).not.toBeNull();
        variationItem.dispatchEvent(
            new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: 10,
                clientY: 10
            })
        );

        // In jsdom CSS transitions never emit transitionend, so trigger
        // tippy's onShown hook directly to attach the real menu click handlers.
        if (variationItem._tippy?.props?.onShown) {
            variationItem._tippy.props.onShown(variationItem._tippy);
        }

        const removeMenuItem = document.querySelector(
            '.plugin-menu-item[data-action="remove"]'
        );
        expect(removeMenuItem).not.toBeNull();
        removeMenuItem.click();

        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(removeFeatureVariation).toHaveBeenCalledTimes(1);
        expect(reportSpy).toHaveBeenCalledWith(err);
    });
});

describe('Cycle 67 SY-3: PluginSettingsRegistry read-only refusal & font-switch guard', () => {
    let reportSpy;
    let savedCurrentFontModel;
    const testPluginId = 'test.cycle67.readonly';

    beforeEach(() => {
        reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        savedCurrentFontModel = window.currentFontModel;
        pluginSettingsRegistry.register(testPluginId, '1.0.0', [
            {
                id: 'enable_flag',
                type: 'checkbox',
                label: 'Enable flag',
                default: false
            }
        ]);
    });

    afterEach(() => {
        pluginSettingsRegistry.plugins.delete(testPluginId);
        reportSpy.mockRestore();
        window.currentFontModel = savedCurrentFontModel;
        jest.restoreAllMocks();
    });

    test('refused setPluginSetting calls reportRefusedEdit, does not throw, and reverts DOM control', () => {
        const err = new ReadOnlyFontError('Change plugin setting', 'read-only');
        const font = {
            getPluginSetting: jest.fn(() => false),
            setPluginSetting: jest.fn(() => {
                throw err;
            })
        };
        window.currentFontModel = font;

        const container = document.createElement('div');
        const onChange = jest.fn();
        pluginSettingsRegistry.render(container, testPluginId, onChange);

        const checkbox = container.querySelector('input[type="checkbox"]');
        expect(checkbox).not.toBeNull();
        expect(checkbox.checked).toBe(false);

        checkbox.checked = true;
        expect(() => {
            checkbox.dispatchEvent(new Event('change', { bubbles: true }));
        }).not.toThrow();

        expect(font.setPluginSetting).toHaveBeenCalledWith(
            testPluginId,
            'enable_flag',
            true
        );
        expect(reportSpy).toHaveBeenCalledWith(err);
        expect(onChange).not.toHaveBeenCalled();

        // Control must snap back to the committed value (false).
        const currentCheckbox = container.querySelector(
            'input[type="checkbox"]'
        );
        expect(currentCheckbox.checked).toBe(false);
    });

    test('switching active font before control change ignores stale font without mutating', () => {
        const oldFont = {
            getPluginSetting: jest.fn(() => false),
            setPluginSetting: jest.fn()
        };
        window.currentFontModel = oldFont;

        const container = document.createElement('div');
        const onChange = jest.fn();
        pluginSettingsRegistry.render(container, testPluginId, onChange);

        // Switch to another font before user interacts with stale control.
        window.currentFontModel = {
            getPluginSetting: jest.fn(() => true),
            setPluginSetting: jest.fn()
        };

        const checkbox = container.querySelector('input[type="checkbox"]');
        checkbox.checked = true;
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));

        expect(oldFont.setPluginSetting).not.toHaveBeenCalled();
        expect(onChange).not.toHaveBeenCalled();
        expect(reportSpy).not.toHaveBeenCalled();
    });
});
