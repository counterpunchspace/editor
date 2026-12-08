const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');
const changeBridgeInit = require('../js/change-bridge-init');
const { fontInterpolation } = require('../js/font-interpolation');
const fontManagerModule = require('../js/font-manager');
const { Font } = require('../js/babelfont-model');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');

const fontManager = fontManagerModule.default || fontManagerModule;

function rect(x0, y0, x1, y1) {
    return {
        nodes: [
            { x: x0, y: y0, nodetype: 'Line' },
            { x: x1, y: y0, nodetype: 'Line' },
            { x: x1, y: y1, nodetype: 'Line' },
            { x: x0, y: y1, nodetype: 'Line' }
        ],
        closed: true
    };
}

function componentShape(reference, tx = 0, ty = 0) {
    return {
        reference,
        transform: {
            translation: [tx, ty],
            scale: [1, 1],
            rotation: 0,
            skew: [0, 0]
        }
    };
}

function makeDrawing(id, station, shapes) {
    return {
        width: 600,
        id,
        master: { type: 'DefaultForMaster', master: station },
        shapes,
        anchors: [],
        guides: []
    };
}

function makeFont(familyName = 'Delete And Reinterp Test', aShapes = null) {
    const defaultShapes = aShapes || [
        rect(0, 0, 300, 300),
        componentShape('CompA', 10, 0),
        componentShape('CompB', 200, 0)
    ];
    return Font.fromData({
        upm: 1000,
        version: [1, 0],
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                id: 'weight',
                min: 100,
                default: 400,
                max: 900,
                hidden: false
            }
        ],
        cross_axis_mappings: [],
        instances: [],
        masters: ['M0', 'M1'].map((id, index) => ({
            name: { dflt: index ? 'Regular' : 'Light' },
            id,
            location: { wght: index ? 400 : 100 },
            guides: [],
            metrics: {},
            kerning: new Map()
        })),
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                exported: true,
                codepoints: [65],
                layers: [
                    makeDrawing(
                        'L0',
                        'M0',
                        JSON.parse(JSON.stringify(defaultShapes))
                    ),
                    makeDrawing(
                        'L1',
                        'M1',
                        JSON.parse(JSON.stringify(defaultShapes))
                    )
                ]
            },
            {
                name: 'CompA',
                category: 'Base',
                exported: true,
                codepoints: [],
                layers: [
                    makeDrawing('CAL0', 'M0', [rect(0, 0, 100, 100)]),
                    makeDrawing('CAL1', 'M1', [rect(0, 0, 100, 100)])
                ]
            },
            {
                name: 'CompB',
                category: 'Base',
                exported: true,
                codepoints: [],
                layers: [
                    makeDrawing('CBL0', 'M0', [rect(0, 0, 100, 100)]),
                    makeDrawing('CBL1', 'M1', [rect(0, 0, 100, 100)])
                ]
            }
        ],
        note: '',
        date: new Date('2020-01-01T00:00:00.000Z'),
        names: { family_name: { dflt: familyName } },
        features: { classes: {}, prefixes: {}, features: [] }
    });
}

describe('OutlineEditor.deleteSelectedNodes mixed path and component deletion', () => {
    const originalPatchSyncEngine = window.patchSyncEngine;
    let currentFontSpy;

    beforeEach(() => {
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(null);
    });

    afterEach(() => {
        currentFontSpy?.mockRestore();
        window.patchSyncEngine = originalPatchSyncEngine;
    });

    function createDeleteHarness(selectedPoints, selectedComponents) {
        const font = makeFont('Mixed Delete Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const linkedDrawing = glyph.findDrawingById('L0');
        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };
        window.patchSyncEngine = bridge;

        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedPoints = selectedPoints;
        editor.selectedComponents = selectedComponents;
        editor.selectedAnchors = [];
        editor.selectedGuideHandle = null;
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        editor.getActiveDrawingContext = () => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: [linkedDrawing]
        });
        editor.getCurrentDrawingDataFromStack = () => currentDrawing.toJSON();
        editor.getAnchorNamesForSelectionIndices = () => [];
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
        editor.recomputeMetricsKeysForGlyph = jest.fn(() => new Set(['A']));
        editor.commitStructuralOutlineChange = jest.fn();
        editor.refreshKeyedMetricsAfterStructuralEdit = jest.fn();
        editor.clearNonPointSelection = jest.fn(() => {
            editor.selectedComponents = [];
            editor.selectedAnchors = [];
            editor.selectedGuideHandle = null;
        });
        editor.performHitDetection = jest.fn();
        editor.dispatchStandaloneGlyphChanged = jest.fn();
        editor.syncEditToolAvailability = jest.fn();

        return { font, glyph, currentDrawing, linkedDrawing, bridge, editor };
    }

    test('deletes Path0 and ComponentA together without shifting indices into ComponentB', async () => {
        const { currentDrawing, linkedDrawing, editor } = createDeleteHarness(
            [
                { contourIndex: 0, nodeIndex: 0 },
                { contourIndex: 0, nodeIndex: 1 },
                { contourIndex: 0, nodeIndex: 2 },
                { contourIndex: 0, nodeIndex: 3 }
            ],
            [1]
        );

        await editor.deleteSelectedNodes();

        for (const drawing of [currentDrawing, linkedDrawing]) {
            expect(drawing.shapes).toHaveLength(1);
            expect(drawing.shapes[0].isComponent()).toBe(true);
            expect(drawing.shapes[0].asComponent().reference).toBe('CompB');
        }
    });

    test('deletes a single node from Path0 and removes ComponentA while leaving ComponentB intact', async () => {
        const { currentDrawing, linkedDrawing, editor } = createDeleteHarness(
            [{ contourIndex: 0, nodeIndex: 0 }],
            [1]
        );

        await editor.deleteSelectedNodes();

        for (const drawing of [currentDrawing, linkedDrawing]) {
            expect(drawing.shapes).toHaveLength(2);
            expect(drawing.shapes[0].isPath()).toBe(true);
            expect(drawing.shapes[0].asPath().nodes).toHaveLength(3);
            expect(drawing.shapes[1].isComponent()).toBe(true);
            expect(drawing.shapes[1].asComponent().reference).toBe('CompB');
        }
    });
});

describe('OutlineEditor.createInterpolatedDrawing atomic recording and rollback', () => {
    const originalFontModel = window.currentFontModel;
    const originalPatchSyncEngine = window.patchSyncEngine;
    let currentFontSpy;
    let interpolateGlyphSpy;
    let reportRefusedEditSpy;

    const baseOptions = {
        glyphName: 'A',
        userspaceLocation: { wght: 250 },
        stationId: 'M0',
        designLocation: { wght: 250 },
        isStationBound: false
    };

    beforeEach(() => {
        interpolateGlyphSpy = jest
            .spyOn(fontInterpolation, 'interpolateGlyph')
            .mockResolvedValue({
                width: 600,
                shapes: [rect(0, 0, 200, 200)],
                anchors: [],
                guides: []
            });
        reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
    });

    afterEach(() => {
        currentFontSpy?.mockRestore();
        interpolateGlyphSpy?.mockRestore();
        reportRefusedEditSpy?.mockRestore();
        window.currentFontModel = originalFontModel;
        window.patchSyncEngine = originalPatchSyncEngine;
    });

    function createAtomicHarness() {
        const font = makeFont('Atomic Create Font');
        const currentFontWrapper = { fontModel: font };
        const bridge = {
            assertLocalWriteAllowed: jest.fn(),
            syncGlyphFromJson: jest.fn(),
            recordAdd: jest.fn(),
            recordSet: jest.fn(),
            recordRemove: jest.fn()
        };
        window.currentFontModel = font;
        window.patchSyncEngine = bridge;

        const editor = Object.create(OutlineEditor.prototype);
        editor.getDrawingListGlyphName = () => 'A';
        editor.getAuthoringGlyphName = (name) => name;
        editor.getGlyphViewByName = (name) => font.findGlyph(name) ?? null;
        editor.getFeatureVariationDrawingIdsForGlyphName = () => undefined;
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.copyDrawingDataForStoredDrawing = (drawing) => ({
            width: drawing.width ?? 600,
            shapes: drawing.shapes ?? [],
            anchors: drawing.anchors ?? [],
            guides: drawing.guides ?? []
        });
        editor.getCommittedCompileMetadata = () => ({
            editSource: 'editor',
            changeSource: 'drawing-create',
            editType: null
        });
        editor.prepareCommittedStructuralOutlineChange = jest.fn(() => true);
        editor.refreshAfterStructuralDrawingEdit = jest
            .fn()
            .mockResolvedValue(undefined);
        editor.selectDrawing = jest.fn().mockResolvedValue(undefined);

        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFontWrapper);

        return { font, bridge, editor };
    }

    test('runs materializeStoredInterpolatedDrawing with suppressed model recording so syncGlyphFromJson records one atomic tx', async () => {
        const { font, bridge, editor } = createAtomicHarness();
        const glyph = font.findGlyph('A');

        const created = await editor.createInterpolatedDrawing(baseOptions);

        expect(created).toBeTruthy();
        expect(bridge.recordAdd).not.toHaveBeenCalled();
        expect(bridge.recordSet).not.toHaveBeenCalled();
        expect(bridge.recordRemove).not.toHaveBeenCalled();
        expect(bridge.syncGlyphFromJson).toHaveBeenCalledTimes(1);
        expect(glyph.findDrawingById(created.id)).toBeTruthy();
    });

    test('rolls back phantom newDrawing on liveGlyph if commitStructuralDrawingSyncAndRefresh throws', async () => {
        const { font, bridge, editor } = createAtomicHarness();
        const glyph = font.findGlyph('A');
        const initialDrawingIds = glyph.drawings.map((d) => d.id);
        let materializedId = null;
        const origMaterialize =
            OutlineEditor.prototype.materializeStoredInterpolatedDrawing;
        editor.materializeStoredInterpolatedDrawing = jest.fn(function (
            ...args
        ) {
            const created = origMaterialize.apply(this, args);
            materializedId = created.id;
            return created;
        });

        const refusalError = Object.assign(new Error('Sync refused'), {
            name: 'ReadOnlyFontError',
            reason: 'read-only'
        });
        editor.commitStructuralDrawingSyncAndRefresh = jest
            .fn()
            .mockRejectedValue(refusalError);

        const result = await editor.createInterpolatedDrawing(baseOptions);

        expect(result).toBeNull();
        expect(materializedId).toBeTruthy();
        expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
        expect(bridge.recordAdd).not.toHaveBeenCalled();
        expect(bridge.recordSet).not.toHaveBeenCalled();
        expect(bridge.recordRemove).not.toHaveBeenCalled();
        expect(glyph.findDrawingById(materializedId)).toBeUndefined();
        expect(glyph.drawings.map((d) => d.id)).toEqual(initialDrawingIds);
        expect(editor.selectDrawing).not.toHaveBeenCalled();
    });
});

describe('OutlineEditor.reinterpolateDrawingByIdOrThrow stale-context safety', () => {
    const originalFontModel = window.currentFontModel;
    const originalPatchSyncEngine = window.patchSyncEngine;
    let currentFontSpy;
    let buildWorkerBatchSpy;
    let interpolateGlyphSpy;

    beforeEach(() => {
        interpolateGlyphSpy = jest
            .spyOn(fontInterpolation, 'interpolateGlyph')
            .mockResolvedValue({
                width: 600,
                shapes: [rect(0, 0, 150, 150)],
                anchors: [],
                guides: []
            });
    });

    afterEach(() => {
        currentFontSpy?.mockRestore();
        buildWorkerBatchSpy?.mockRestore();
        interpolateGlyphSpy?.mockRestore();
        window.currentFontModel = originalFontModel;
        window.patchSyncEngine = originalPatchSyncEngine;
    });

    function createReinterpHarness({ withWorkerBridge = true } = {}) {
        const font = makeFont('Reinterp Font A');
        let currentFontWrapper = { fontModel: font };
        const bridge = withWorkerBridge
            ? {
                  assertLocalWriteAllowed: jest.fn(),
                  applyLocalGeneratedYjsUpdate: jest.fn()
              }
            : {
                  assertLocalWriteAllowed: jest.fn(),
                  beginTransaction: jest.fn(),
                  abortTransaction: jest.fn(),
                  endTransaction: jest.fn(),
                  syncGlyphFromJson: jest.fn()
              };

        window.currentFontModel = font;
        window.patchSyncEngine = bridge;

        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => currentFontWrapper);

        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedDrawingId = 'L1';
        editor.getDrawingListGlyphName = () => 'A';
        editor.getAuthoringGlyphName = (name) => name;
        editor.getGlyphViewByName = (name) =>
            currentFontWrapper?.fontModel?.findGlyph(name) ?? null;
        editor.getUserspaceLocationForDrawing = () => ({ wght: 400 });
        editor.getFeatureVariationDrawingIdsForGlyphName = () => undefined;
        editor.prepareStructuralOutlineCompile = jest.fn();
        editor.refreshAfterStructuralDrawingEdit = jest
            .fn()
            .mockResolvedValue(undefined);
        editor.commitStructuralDrawingSyncAndRefresh = jest
            .fn()
            .mockResolvedValue(undefined);
        editor.syncSelectionAfterDrawingReinterpolate = jest
            .fn()
            .mockResolvedValue(undefined);

        return {
            font,
            bridge,
            editor,
            setCurrentFontWrapper(next) {
                currentFontWrapper = next;
            }
        };
    }

    test('worker path aborts cleanly when fontManager.currentFont switches across await buildWorkerReinterpolateDrawingBatch', async () => {
        const harness = createReinterpHarness({ withWorkerBridge: true });
        buildWorkerBatchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateDrawingBatch')
            .mockImplementation(async () => {
                harness.setCurrentFontWrapper({
                    fontModel: makeFont('Reinterp Font B')
                });
                return {
                    update: new Uint8Array([1, 2, 3]),
                    metadata: {}
                };
            });

        const result = await harness.editor.reinterpolateDrawingByIdOrThrow(
            'L1',
            { glyphName: 'A' }
        );

        expect(result).toBeNull();
        expect(
            harness.bridge.applyLocalGeneratedYjsUpdate
        ).not.toHaveBeenCalled();
        expect(
            harness.editor.refreshAfterStructuralDrawingEdit
        ).not.toHaveBeenCalled();
        expect(
            harness.editor.syncSelectionAfterDrawingReinterpolate
        ).not.toHaveBeenCalled();
    });

    test('worker path aborts cleanly when window.patchSyncEngine changes across await buildWorkerReinterpolateDrawingBatch', async () => {
        const harness = createReinterpHarness({ withWorkerBridge: true });
        const replacementBridge = {
            assertLocalWriteAllowed: jest.fn(),
            applyLocalGeneratedYjsUpdate: jest.fn()
        };
        buildWorkerBatchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateDrawingBatch')
            .mockImplementation(async () => {
                window.patchSyncEngine = replacementBridge;
                return {
                    update: new Uint8Array([1, 2, 3]),
                    metadata: {}
                };
            });

        const result = await harness.editor.reinterpolateDrawingByIdOrThrow(
            'L1',
            { glyphName: 'A' }
        );

        expect(result).toBeNull();
        expect(
            harness.bridge.applyLocalGeneratedYjsUpdate
        ).not.toHaveBeenCalled();
        expect(
            replacementBridge.applyLocalGeneratedYjsUpdate
        ).not.toHaveBeenCalled();
    });

    test('worker path re-checks assertLocalWriteAllowed after await before applying worker update', async () => {
        const harness = createReinterpHarness({ withWorkerBridge: true });
        const refusalError = Object.assign(new Error('Became read-only'), {
            name: 'ReadOnlyFontError',
            reason: 'read-only'
        });
        harness.bridge.assertLocalWriteAllowed
            .mockImplementationOnce(() => {})
            .mockImplementationOnce(() => {
                throw refusalError;
            });
        buildWorkerBatchSpy = jest
            .spyOn(fontManager, 'buildWorkerReinterpolateDrawingBatch')
            .mockResolvedValue({
                update: new Uint8Array([1, 2, 3]),
                metadata: {}
            });

        await expect(
            harness.editor.reinterpolateDrawingByIdOrThrow('L1', {
                glyphName: 'A'
            })
        ).rejects.toBe(refusalError);

        expect(harness.bridge.assertLocalWriteAllowed).toHaveBeenCalledTimes(2);
        expect(
            harness.bridge.applyLocalGeneratedYjsUpdate
        ).not.toHaveBeenCalled();
    });

    test('non-worker fallback restores removed drawing on original glyph and aborts when font switches across await interpolateGlyph', async () => {
        const harness = createReinterpHarness({ withWorkerBridge: false });
        const originalGlyph = harness.font.findGlyph('A');
        const originalShapeCount =
            originalGlyph.findDrawingById('L1').shapes.length;
        const fontB = makeFont('Reinterp Font B');

        interpolateGlyphSpy.mockImplementation(async () => {
            harness.setCurrentFontWrapper({ fontModel: fontB });
            return {
                width: 600,
                shapes: [rect(0, 0, 50, 50)],
                anchors: [],
                guides: []
            };
        });

        const result = await harness.editor.reinterpolateDrawingByIdOrThrow(
            'L1',
            { glyphName: 'A' }
        );

        expect(result).toBeNull();
        expect(harness.bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(harness.bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(
            harness.editor.commitStructuralDrawingSyncAndRefresh
        ).not.toHaveBeenCalled();
        expect(
            harness.editor.syncSelectionAfterDrawingReinterpolate
        ).not.toHaveBeenCalled();

        const restored = originalGlyph.findDrawingById('L1');
        expect(restored).toBeTruthy();
        expect(restored.shapes).toHaveLength(originalShapeCount);
    });
});

describe('OutlineEditor mid-drag Escape / clearState / exitComponentEditing transaction cleanup', () => {
    const originalPatchSyncEngine = window.patchSyncEngine;
    let clearLiveDragPreviewSpy;

    beforeEach(() => {
        clearLiveDragPreviewSpy = jest
            .spyOn(fontManager, 'clearLiveDragPreview')
            .mockImplementation(() => {});
    });

    afterEach(() => {
        window.patchSyncEngine = originalPatchSyncEngine;
        clearLiveDragPreviewSpy.mockRestore();
    });

    function createDragHarness({ editingComponent = false } = {}) {
        let txDepth = 0;
        const bridge = {
            beginTransaction: jest.fn(() => {
                txDepth += 1;
            }),
            endTransaction: jest.fn(() => {
                txDepth = Math.max(0, txDepth - 1);
            }),
            abortTransaction: jest.fn(() => {
                txDepth = 0;
            }),
            getTxDepth: () => txDepth
        };
        window.patchSyncEngine = bridge;

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor._hasOpenDragTransaction = false;
        editor._interactionState = { kind: 'idle' };
        editor._dragType = null;
        editor._hasMoved = false;
        editor._preDragDesc = null;
        editor.selectedDrawingId = 'L1';
        editor.drawingData = { width: 600, shapes: [] };
        editor.selectedPoints = [];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];
        editor.selectedSidebearingHandle = null;
        editor.selectedGuideHandle = null;
        editor._dragMetricsFlushTimer = null;
        editor._pendingDragMetricsUpdate = false;
        editor._sidebearingDragFrame = null;
        editor._sidebearingPaintFrame = null;
        editor._keyboardPreviewCommitState = { sidebearingActive: false };
        editor._outlinePreviewGate = { reset: jest.fn(), isDirty: false };
        editor._anchorPreviewGate = { reset: jest.fn(), isDirty: false };
        editor._sidebearingPreviewGate = { reset: jest.fn(), isDirty: false };
        Object.defineProperty(editor, 'liveDragEditFunnel', {
            value: {
                clearQueued: jest.fn(),
                drainAndClearQueued: jest.fn(async () => {})
            },
            configurable: true
        });
        editor.canvasContextMenuTippy = null;
        editor.resetMarqueeSelection = jest.fn();
        editor.notifyEditToolsChanged = jest.fn();
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.finalizePendingCommandPathEdit = jest.fn();
        editor.escapeState = {
            peek: jest.fn(() => null),
            clear: jest.fn()
        };
        editor.isEditingComponent = jest.fn(() => editingComponent);
        editor.getComponentDepth = jest.fn(() => (editingComponent ? 1 : 0));
        editor.saveCurrentDrawingSelectionState = jest.fn();
        editor.parseGlyphStack = jest.fn(() =>
            editingComponent
                ? [
                      { glyphName: 'A' },
                      { glyphName: 'CompA', componentIndex: 0 }
                  ]
                : [{ glyphName: 'A' }]
        );
        editor.getRootDrawingStackToken = jest.fn(() => 'L1');
        editor.buildGlyphStack = jest.fn();
        editor.getCurrentDrawingId = jest.fn(() => 'L1');
        editor.clearAllSelections = jest.fn();
        editor.restoreCurrentDrawingSelectionState = jest.fn();
        editor.refreshComponentStackUI = jest.fn();
        editor.glyphCanvas = {
            axesManager: { isLoopAnimating: false },
            lastMouseX: 0,
            lastMouseY: 0,
            getCurrentGlyphName: jest.fn(() => 'A'),
            updatePropertyPanel: jest.fn(),
            render: jest.fn(),
            exitGlyphEditMode: jest.fn(() => {
                editor.active = false;
                editor.clearState();
            })
        };

        return { editor, bridge };
    }

    function startPointDrag(editor) {
        editor.isDraggingPoint = true;
        editor.beginPointerDragTransaction(
            { clientX: 10, clientY: 20 },
            {
                dragType: 'point',
                label: 'Move point',
                compileChangeSource: 'mouse-drag-outline',
                preDragDesc: 'before'
            }
        );
        editor._hasMoved = true;
    }

    test('requestExitGlyphEditMode (Escape) mid-drag aborts open transaction, resyncs model, and subsequent onMouseUp does not double-end or leak _tx', async () => {
        const { editor, bridge } = createDragHarness();
        startPointDrag(editor);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.getTxDepth()).toBe(1);

        await editor.requestExitGlyphEditMode();

        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(bridge.getTxDepth()).toBe(0);
        expect(editor.isDraggingPoint).toBe(false);
        expect(editor._dragType).toBeNull();
        expect(editor._hasMoved).toBe(false);
        expect(editor._preDragDesc).toBeNull();
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(
            editor.syncCurrentExactDrawingDataFromModel
        ).toHaveBeenCalledTimes(1);
        expect(editor.glyphCanvas.exitGlyphEditMode).toHaveBeenCalledTimes(1);

        await editor.onMouseUp({});
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(bridge.getTxDepth()).toBe(0);
    });

    test('clearState() mid-drag aborts open transaction, clears live drag preview, and resets drag state', async () => {
        const { editor, bridge } = createDragHarness();
        startPointDrag(editor);
        expect(bridge.getTxDepth()).toBe(1);

        editor.clearState();

        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(bridge.getTxDepth()).toBe(0);
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(editor.isDraggingPoint).toBe(false);
        expect(editor._dragType).toBeNull();
        expect(editor._hasMoved).toBe(false);
        expect(editor._preDragDesc).toBeNull();

        await editor.onMouseUp({});
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(bridge.getTxDepth()).toBe(0);
    });

    test('exitComponentEditing() mid-drag aborts open transaction, clears live drag preview, and resyncs before exiting component stack', async () => {
        const { editor, bridge } = createDragHarness({
            editingComponent: true
        });
        const callOrder = [];
        bridge.abortTransaction.mockImplementation(() => {
            callOrder.push('abortTransaction');
        });
        editor.syncCurrentExactDrawingDataFromModel.mockImplementation(() => {
            callOrder.push('syncModel');
        });
        editor.saveCurrentDrawingSelectionState.mockImplementation(() => {
            callOrder.push('saveSelection');
        });

        startPointDrag(editor);
        const exited = editor.exitComponentEditing();

        expect(exited).toBe(true);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(editor.isDraggingPoint).toBe(false);
        expect(editor._dragType).toBeNull();
        expect(editor._hasMoved).toBe(false);
        expect(editor._preDragDesc).toBeNull();
        expect(callOrder).toEqual([
            'abortTransaction',
            'syncModel',
            'saveSelection'
        ]);

        await editor.onMouseUp({});
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('beginPointerDragTransaction() aborts any already-open drag transaction before starting a new one', () => {
        const { editor, bridge } = createDragHarness();
        startPointDrag(editor);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();

        startPointDrag(editor);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true
        });
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(2);
        expect(bridge.getTxDepth()).toBe(1);
    });

    test('abortActiveDragTransaction() passes { restoreModel: true } to patchSyncEngine.abortTransaction', () => {
        const { editor, bridge } = createDragHarness();
        startPointDrag(editor);

        editor.abortActiveDragTransaction();

        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('cancelActivePointerDrag() clears affected glyph sets, resets live outline/sidebearing refresh state, and flushes pendingRemoteRefreshAfterDrag', () => {
        const queueCanvasRefreshSpy = jest
            .spyOn(changeBridgeInit, 'queueCanvasRefreshFromCommittedModel')
            .mockResolvedValue(undefined);
        try {
            const { editor, bridge } = createDragHarness();
            startPointDrag(editor);
            editor._outlinePreviewGate.reset.mockClear();
            editor._sidebearingPreviewGate.reset.mockClear();
            editor.liveDragEditFunnel.clearQueued.mockClear();
            editor._sidebearingAffectedGlyphNames = new Set(['A', 'B']);
            editor._anchorAffectedGlyphNames = new Set(['A', 'acutecomb']);
            editor._liveOutlineRefreshGlyphNames = new Set(['A']);
            editor._pendingLiveOutlineAdvanceSync = { glyphName: 'A' };
            editor._outlineDragHasCascadeDependents = true;
            editor._lastLiveSidebearingAdvances = { A: 620 };
            editor._pendingSidebearingCommitSync = { glyphName: 'A' };
            editor.pendingRemoteRefreshAfterDrag = true;

            const resetOutlineSpy = jest.spyOn(
                editor,
                'resetLiveOutlineRefreshState'
            );
            const resetSidebearingSpy = jest.spyOn(
                editor,
                'resetLiveSidebearingRefreshState'
            );
            editor.cancelActivePointerDrag();

            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true
            });
            expect(editor._sidebearingAffectedGlyphNames).toEqual(new Set());
            expect(editor._anchorAffectedGlyphNames).toEqual(new Set());
            expect(resetOutlineSpy).toHaveBeenCalled();
            expect(resetSidebearingSpy).toHaveBeenCalled();
            expect(editor._liveOutlineRefreshGlyphNames).toEqual(new Set());
            expect(editor._pendingLiveOutlineAdvanceSync).toBeNull();
            expect(editor._outlineDragHasCascadeDependents).toBeNull();
            expect(editor._outlinePreviewGate.reset).toHaveBeenCalled();
            expect(editor._lastLiveSidebearingAdvances).toEqual({});
            expect(editor._pendingSidebearingCommitSync).toBeNull();
            expect(editor._sidebearingPreviewGate.reset).toHaveBeenCalled();
            expect(editor.liveDragEditFunnel.clearQueued).toHaveBeenCalled();
            expect(editor.pendingRemoteRefreshAfterDrag).toBe(false);
            expect(queueCanvasRefreshSpy).toHaveBeenCalledTimes(1);

            // Subsequent cancel without a pending remote refresh does not re-queue.
            editor.cancelActivePointerDrag();
            expect(queueCanvasRefreshSpy).toHaveBeenCalledTimes(1);
        } finally {
            queueCanvasRefreshSpy.mockRestore();
        }
    });
});
