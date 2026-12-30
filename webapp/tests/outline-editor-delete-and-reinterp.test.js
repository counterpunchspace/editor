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
        expect(harness.bridge.endTransaction).not.toHaveBeenCalled();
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
        editor._dragTransactionGeneration = 0;
        editor._activeDragCommitPromise = null;
        editor._interactionState = { kind: 'idle' };
        editor._dragType = null;
        editor._hasMoved = false;
        editor._preDragDesc = null;
        editor.selectedDrawingId = 'L1';
        editor.drawingData = {
            id: 'L1',
            master: { type: 'DefaultForMaster', master: 'M1' },
            width: 600,
            shapes: []
        };
        editor.saveDrawingData = jest.fn(async () => editor.drawingData);
        editor.selectedPoints = [];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];
        editor.selectedSidebearingHandle = null;
        editor.selectedGuideHandle = null;
        editor._dragMetricsFlushTimer = null;
        editor._pendingDragMetricsUpdate = false;
        editor._sidebearingDragFrame = null;
        editor._sidebearingPaintFrame = null;
        editor._keyboardPreviewCommitState = {
            kind: 'idle',
            guard: null,
            sidebearingActive: false
        };
        editor._outlinePreviewGate = { reset: jest.fn(), isDirty: false };
        editor._anchorPreviewGate = { reset: jest.fn(), isDirty: false };
        editor._sidebearingPreviewGate = { reset: jest.fn(), isDirty: false };
        Object.defineProperty(editor, 'liveDragEditFunnel', {
            value: {
                clearQueued: jest.fn(),
                drainAndClearQueued: jest.fn(async () => {}),
                hasPendingWork: jest.fn(() => false),
                flushPendingCommit: jest.fn(async () => {})
            },
            configurable: true
        });
        Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
            value: editor.liveDragEditFunnel,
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
        const exited = await editor.exitComponentEditing();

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
            restoreModel: true,
            glyphNames: new Set(['A'])
        });
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(2);
        expect(bridge.getTxDepth()).toBe(1);
    });

    test('abortActiveDragTransaction() passes { restoreModel: true, glyphNames } including all affected and recompose targets to patchSyncEngine.abortTransaction', () => {
        const { editor, bridge } = createDragHarness();
        startPointDrag(editor);
        editor.currentGlyphName = 'A';
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A.alt' }));
        editor._liveOutlineRefreshGlyphNames = new Set(['B', '']);
        editor._sidebearingAffectedGlyphNames = new Set(['C']);
        editor._anchorAffectedGlyphNames = new Set(['Adieresis']);
        editor._lastLiveSidebearingWidthGlyphNames = new Set(['D']);
        editor._lastLiveSidebearingRecomposeTargets = [
            { glyphName: 'E', layerId: 'L1' }
        ];
        editor._lastLiveSidebearingPreviewTargets = [
            { glyphName: 'F', layerId: 'L1' }
        ];
        editor._lastLiveAnchorRecomposeTargets = [
            { glyphName: 'Aacute', layerId: 'L1' }
        ];
        editor._lastLiveAnchorPreviewTargets = [
            { glyphName: 'Agrave', layerId: 'L1' },
            { glyphName: '', layerId: 'L1' }
        ];

        editor.abortActiveDragTransaction();

        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set([
                'A',
                'A.alt',
                'B',
                'C',
                'Adieresis',
                'D',
                'E',
                'F',
                'Aacute',
                'Agrave'
            ])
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
                restoreModel: true,
                glyphNames: new Set(['A', 'B', 'acutecomb'])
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

    test('cancelActivePointerDrag() requests a main-window recompile only when reverting a moved compiling drag', () => {
        const { editor } = createDragHarness();
        startPointDrag(editor);
        editor._dragType = 'anchor';
        editor._hasMoved = true;
        clearLiveDragPreviewSpy.mockClear();

        editor.cancelActivePointerDrag();
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                recompile: true
            })
        );

        // Unmoved drag did not compile a live preview.
        startPointDrag(editor);
        editor._dragType = 'anchor';
        editor._hasMoved = false;
        clearLiveDragPreviewSpy.mockClear();

        editor.cancelActivePointerDrag();
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                recompile: false
            })
        );

        // Guide drags never compile live previews.
        startPointDrag(editor);
        editor._dragType = 'guide';
        editor._hasMoved = true;
        clearLiveDragPreviewSpy.mockClear();

        editor.cancelActivePointerDrag();
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                recompile: false
            })
        );
    });

    test('onMouseUp() requests a main-window recompile when a moved anchor drag reverts without committing to Yjs', async () => {
        // Case 1: no-op drag (dragged out and back to start) skips Yjs commit.
        const noOpHarness = createDragHarness();
        const noOpEditor = noOpHarness.editor;
        startPointDrag(noOpEditor);
        noOpEditor.isDraggingPoint = false;
        noOpEditor.isDraggingAnchor = true;
        noOpEditor._dragType = 'anchor';
        noOpEditor._hasMoved = true;
        noOpEditor._preDragDesc = "anchor 'top': (281, 500)";
        noOpEditor._buildAnchorDesc = jest.fn(() => '(281, 500)');
        noOpEditor.saveDrawingData = jest.fn().mockResolvedValue(undefined);
        noOpEditor.drainLiveDragRefreshBeforeCommit = jest
            .fn()
            .mockResolvedValue(undefined);
        clearLiveDragPreviewSpy.mockClear();

        await noOpEditor.onMouseUp({ button: 0 });
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                recompile: true
            })
        );

        // Case 2: empty transaction (endTransaction returns null) still recompiles.
        const emptyTxHarness = createDragHarness();
        const emptyTxEditor = emptyTxHarness.editor;
        emptyTxHarness.bridge.endTransaction = jest.fn(() => null);
        startPointDrag(emptyTxEditor);
        emptyTxEditor.isDraggingPoint = false;
        emptyTxEditor.isDraggingAnchor = true;
        emptyTxEditor._dragType = 'anchor';
        emptyTxEditor._hasMoved = true;
        emptyTxEditor._preDragDesc = "anchor 'top': (281, 500)";
        emptyTxEditor._buildAnchorDesc = jest.fn(() => '(320, 540)');
        emptyTxEditor.saveDrawingData = jest.fn().mockResolvedValue(undefined);
        emptyTxEditor.drainLiveDragRefreshBeforeCommit = jest
            .fn()
            .mockResolvedValue(undefined);
        emptyTxEditor._syncCurrentGlyphToYDoc = jest.fn();
        clearLiveDragPreviewSpy.mockClear();

        await emptyTxEditor.onMouseUp({ button: 0 });
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                recompile: true
            })
        );

        // Case 3: normal committed anchor drag lets the committed funnel own the compile.
        const committedHarness = createDragHarness();
        const committedEditor = committedHarness.editor;
        committedHarness.bridge.endTransaction = jest.fn(() => ({
            committed: true
        }));
        startPointDrag(committedEditor);
        committedEditor.isDraggingPoint = false;
        committedEditor.isDraggingAnchor = true;
        committedEditor._dragType = 'anchor';
        committedEditor._hasMoved = true;
        committedEditor._preDragDesc = "anchor 'top': (281, 500)";
        committedEditor._buildAnchorDesc = jest.fn(() => '(320, 540)');
        committedEditor.saveDrawingData = jest
            .fn()
            .mockResolvedValue(undefined);
        committedEditor.drainLiveDragRefreshBeforeCommit = jest
            .fn()
            .mockResolvedValue(undefined);
        committedEditor._syncCurrentGlyphToYDoc = jest.fn();
        clearLiveDragPreviewSpy.mockClear();

        await committedEditor.onMouseUp({ button: 0 });
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        expect(clearLiveDragPreviewSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                recompile: false
            })
        );
    });

    test('finishKeyboardPreviewCommit({ discardPending: true }) clears Main preview overlay and requests an authoritative recompile', () => {
        const { editor } = createDragHarness();
        const endLivePreview = jest.fn();
        const originalWindowSync = window.windowSync;
        window.windowSync = { endLivePreview };
        clearLiveDragPreviewSpy.mockClear();
        try {
            editor._keyboardPreviewCommitState = {
                kind: 'pending',
                guard: null,
                sidebearingActive: false,
                refreshAfterCommit: false,
                commit: {}
            };
            editor.finishKeyboardPreviewCommit({ discardPending: true });

            expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
            expect(clearLiveDragPreviewSpy).toHaveBeenCalledWith({
                notifyPeers: false,
                recompile: true,
                changeSource: 'keyboard-preview-revert'
            });
            expect(endLivePreview).toHaveBeenCalledWith({
                discardPending: true
            });
        } finally {
            window.windowSync = originalWindowSync;
        }
    });

    test('onSingleClick() awaits in-flight onMouseUp drag commit so Drag 1 commits cleanly instead of being aborted', async () => {
        const { editor, bridge } = createDragHarness();
        let resolveDrain;
        editor.drainLiveDragRefreshBeforeCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveDrain = resolve;
                })
        );
        editor.flushPendingDragMetricsUpdate = jest.fn(() => undefined);
        editor._buildNodeDesc = jest.fn(() => 'after');
        editor.hasActiveMetricsKey = jest.fn(() => false);
        editor._metricsKeyEditedSide = null;
        editor.computeRecompositionClosure = jest.fn(() => ({
            recomposeTargets: [],
            allTargets: []
        }));
        editor._syncCurrentGlyphToYDoc = jest.fn();
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        editor.getCurrentDrawingDataFromStack = jest.fn(
            () => editor.drawingData
        );

        const order = [];
        bridge.endTransaction.mockImplementation(() => {
            order.push('drag1-endTransaction');
        });
        editor.handleAltCurveConversionGesture = jest.fn(() => {
            order.push('click2-gesture');
            return true;
        });
        editor.syncEditToolAvailability = jest.fn();

        startPointDrag(editor);
        const mouseUpPromise = editor.onMouseUp({});
        expect(editor._activeDragCommitPromise).toBeTruthy();

        const clickPromise = editor.onSingleClick({});
        await Promise.resolve();
        // Click 2 must still be waiting on Drag 1's commit promise.
        expect(editor.handleAltCurveConversionGesture).not.toHaveBeenCalled();
        expect(bridge.abortTransaction).not.toHaveBeenCalled();

        resolveDrain();
        await Promise.all([mouseUpPromise, clickPromise]);

        expect(order).toEqual(['drag1-endTransaction', 'click2-gesture']);
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
        expect(editor._activeDragCommitPromise).toBeNull();
    });

    test('PM-421: selectDrawing() awaits in-flight onMouseUp drag commit before switching selectedDrawingId or glyphStack', async () => {
        const { editor, bridge } = createDragHarness();
        let resolveDrain;
        editor.drainLiveDragRefreshBeforeCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveDrain = resolve;
                })
        );
        editor.flushPendingDragMetricsUpdate = jest.fn((source) =>
            editor.saveDrawingData(source)
        );
        editor._buildNodeDesc = jest.fn(() => 'after');
        editor.hasActiveMetricsKey = jest.fn(() => false);
        editor._metricsKeyEditedSide = null;
        editor.computeRecompositionClosure = jest.fn(() => ({
            recomposeTargets: [],
            allTargets: []
        }));
        editor._syncCurrentGlyphToYDoc = jest.fn();
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        editor.getCurrentDrawingDataFromStack = jest.fn(
            () => editor.drawingData
        );

        editor.selectedDrawingId = 'M1';
        editor.glyphStack = 'A=M1';
        editor.drawingData = {
            id: 'M1',
            width: 500,
            shapes: [],
            anchors: [],
            guides: []
        };
        const savedDrawingIds = [];
        editor.saveDrawingData = jest.fn(() => {
            savedDrawingIds.push({
                selectedDrawingId: editor.selectedDrawingId,
                glyphStack: editor.glyphStack
            });
            return Promise.resolve();
        });
        editor.resolveDrawingForSelection = jest.fn((d) => d);
        editor.cancelPendingDrawingSwitchAnimation = jest.fn();
        editor.captureInterpolationBboxCenterAnchor = jest.fn();
        editor.clearQueuedInterpolationRequest = jest.fn();
        editor.getCurrentDrawingModel = jest.fn(() => ({ id: 'M1' }));
        editor.rebuildGlyphStackWithNewDrawing = jest.fn((id) => {
            editor.glyphStack = `A=${id}`;
        });
        editor.getSelectionStateForDrawingTransition = jest.fn(() => ({
            selectedPoints: [],
            selectedAnchors: [],
            selectedComponents: []
        }));
        editor.applySelectionState = jest.fn();
        editor.drawingSelectionStateByKey = new Map();
        editor.fetchDrawingData = jest.fn().mockResolvedValue(undefined);
        editor.updateSlidersToDrawing = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.glyphCanvas.updatePropertiesUI = jest.fn();
        editor.glyphCanvas.updateLayerListSelection = jest.fn();
        editor.glyphCanvas.updateDrawingsList = jest.fn();
        editor.glyphCanvas.updateComponentBreadcrumb = jest.fn();
        editor.glyphCanvas.updatePropertyPanel = jest.fn();
        editor.glyphCanvas.render = jest.fn();

        startPointDrag(editor);
        const mouseUpPromise = editor.onMouseUp({});
        expect(editor._activeDragCommitPromise).toBeTruthy();

        const selectPromise = editor.selectDrawing({
            id: 'M2',
            master: { AssociatedWithMaster: 'M2' }
        });
        await Promise.resolve();

        // While Drag 1's commit is still in flight, selectedDrawingId and
        // glyphStack must stay on M1 so saveDrawingData writes to M1, not M2.
        expect(editor.selectedDrawingId).toBe('M1');
        expect(editor.glyphStack).toBe('A=M1');
        expect(bridge.abortTransaction).not.toHaveBeenCalled();

        resolveDrain();
        await Promise.all([mouseUpPromise, selectPromise]);

        expect(savedDrawingIds).toEqual([
            { selectedDrawingId: 'M1', glyphStack: 'A=M1' }
        ]);
        expect(editor.selectedDrawingId).toBe('M2');
        expect(editor.glyphStack).toBe('A=M2');
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
    });

    test('PM-422: onBlur() does not cancel/abort an already-released drag whose _activeDragCommitPromise is in flight, but still cancels a held drag', async () => {
        const { editor, bridge } = createDragHarness();
        let resolveDrain;
        editor.drainLiveDragRefreshBeforeCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveDrain = resolve;
                })
        );
        editor.flushPendingDragMetricsUpdate = jest.fn(() => undefined);
        editor._buildNodeDesc = jest.fn(() => 'after');
        editor.hasActiveMetricsKey = jest.fn(() => false);
        editor._metricsKeyEditedSide = null;
        editor.computeRecompositionClosure = jest.fn(() => ({
            recomposeTargets: [],
            allTargets: []
        }));
        editor._syncCurrentGlyphToYDoc = jest.fn();
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        editor.getCurrentDrawingDataFromStack = jest.fn(
            () => editor.drawingData
        );
        editor.setCommandKeyPressed = jest.fn();
        editor.cancelQueuedKeyboardPreviewMoves = jest.fn();

        // Case 1: drag already released; commit is in flight.
        startPointDrag(editor);
        const mouseUpPromise = editor.onMouseUp({});
        expect(editor.isDragCommitInFlight).toBe(true);
        const genBeforeBlur = editor._dragTransactionGeneration;

        editor.onBlur();

        expect(editor.cancelQueuedKeyboardPreviewMoves).toHaveBeenCalledTimes(
            1
        );
        expect(editor.setCommandKeyPressed).toHaveBeenCalledWith(false);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
        expect(editor._dragTransactionGeneration).toBe(genBeforeBlur);

        resolveDrain();
        await mouseUpPromise;
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
        expect(editor.isDragCommitInFlight).toBe(false);

        // Case 2: pointer drag is still actively held (_activeDragCommitPromise === null).
        startPointDrag(editor);
        expect(editor.isDragCommitInFlight).toBe(false);
        editor.onBlur();
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(editor._hasOpenDragTransaction).toBe(false);
    });

    test('PM-423: requestExitGlyphEditMode() and exitComponentEditing() await in-flight _activeDragCommitPromise instead of aborting the completed drag', async () => {
        const { editor, bridge } = createDragHarness();
        let resolveDrain;
        editor.drainLiveDragRefreshBeforeCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveDrain = resolve;
                })
        );
        editor.flushPendingDragMetricsUpdate = jest.fn(() => undefined);
        editor._buildNodeDesc = jest.fn(() => 'after');
        editor.hasActiveMetricsKey = jest.fn(() => false);
        editor._metricsKeyEditedSide = null;
        editor.computeRecompositionClosure = jest.fn(() => ({
            recomposeTargets: [],
            allTargets: []
        }));
        editor._syncCurrentGlyphToYDoc = jest.fn();
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        editor.getCurrentDrawingDataFromStack = jest.fn(
            () => editor.drawingData
        );

        // Part A: requestExitGlyphEditMode()
        const orderA = [];
        bridge.endTransaction.mockImplementation(() => {
            orderA.push('drag-endTransaction');
        });
        editor.glyphCanvas.exitGlyphEditMode = jest.fn(() => {
            orderA.push('exitGlyphEditMode');
        });
        editor.glyphCanvas.axesManager = { isLoopAnimating: false };

        startPointDrag(editor);
        const mouseUpA = editor.onMouseUp({});
        const exitPromise = editor.requestExitGlyphEditMode();
        await Promise.resolve();

        expect(bridge.abortTransaction).not.toHaveBeenCalled();
        expect(editor.glyphCanvas.exitGlyphEditMode).not.toHaveBeenCalled();

        resolveDrain();
        await Promise.all([mouseUpA, exitPromise]);

        expect(orderA).toEqual(['drag-endTransaction', 'exitGlyphEditMode']);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();

        // Part B: exitComponentEditing()
        const orderB = [];
        bridge.endTransaction.mockImplementation(() => {
            orderB.push('drag-endTransaction');
        });
        editor.glyphStack = 'A=M1/B=M1:0';
        editor.isEditingComponent = jest.fn(() => true);
        editor.saveCurrentDrawingSelectionState = jest.fn(() => {
            orderB.push('saveSelection');
        });
        editor.getAuthoringRootGlyphName = jest.fn(() => 'A');
        editor.buildGlyphStack = jest.fn(() => {
            editor.glyphStack = 'A=M1';
            orderB.push('buildGlyphStack');
        });
        editor.restoreDrawingSelectionState = jest.fn();
        editor.refreshComponentStackUI = jest.fn();
        editor.getComponentDepth = jest.fn(() => 1);
        editor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'A', drawingId: 'M1' },
            { glyphName: 'B', drawingId: 'M1', componentIndex: 0 }
        ]);
        editor.drainLiveDragRefreshBeforeCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveDrain = resolve;
                })
        );

        startPointDrag(editor);
        const mouseUpB = editor.onMouseUp({});
        const exitCompPromise = editor.exitComponentEditing(true);
        await Promise.resolve();

        expect(bridge.abortTransaction).not.toHaveBeenCalled();
        expect(editor.buildGlyphStack).not.toHaveBeenCalled();

        resolveDrain();
        await Promise.all([mouseUpB, exitCompPromise]);

        expect(orderB).toEqual([
            'drag-endTransaction',
            'saveSelection',
            'buildGlyphStack'
        ]);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
    });

    test('stale onMouseUp after cancelActivePointerDrag() or clearState() does not call endTransaction() or wipe newer drag state', async () => {
        const { editor, bridge } = createDragHarness();
        let resolveDrain;
        editor.drainLiveDragRefreshBeforeCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveDrain = resolve;
                })
        );
        editor.flushPendingDragMetricsUpdate = jest.fn(() => undefined);
        editor._buildNodeDesc = jest.fn(() => 'after');
        editor.hasActiveMetricsKey = jest.fn(() => false);
        editor._metricsKeyEditedSide = null;
        editor.computeRecompositionClosure = jest.fn(() => ({
            recomposeTargets: [],
            allTargets: []
        }));
        editor._syncCurrentGlyphToYDoc = jest.fn();
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        editor.getCurrentDrawingDataFromStack = jest.fn(
            () => editor.drawingData
        );

        // Start Drag 1 and suspend its onMouseUp at drainLiveDragRefreshBeforeCommit.
        startPointDrag(editor);
        const staleMouseUp = editor.onMouseUp({});
        expect(editor._activeDragCommitPromise).toBeTruthy();

        // Cancel Drag 1 mid-commit, then immediately begin Drag 2.
        editor.cancelActivePointerDrag();
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        startPointDrag(editor);
        editor._dragType = 'anchor';
        editor._hasMoved = true;
        editor._preDragDesc = 'drag2-before';
        editor._anchorAffectedGlyphNames = new Set(['Adieresis']);
        clearLiveDragPreviewSpy.mockClear();

        // Now resolve Drag 1's suspended drain.
        resolveDrain();
        await staleMouseUp;

        // Stale onMouseUp must NOT commit Drag 1 or clobber Drag 2's state.
        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(editor._syncCurrentGlyphToYDoc).not.toHaveBeenCalled();
        expect(clearLiveDragPreviewSpy).not.toHaveBeenCalled();
        expect(editor._dragType).toBe('anchor');
        expect(editor._hasMoved).toBe(true);
        expect(editor._preDragDesc).toBe('drag2-before');
        expect(editor._anchorAffectedGlyphNames).toEqual(
            new Set(['Adieresis'])
        );
        expect(editor._hasOpenDragTransaction).toBe(true);
        expect(editor._activeDragCommitPromise).toBeNull();

        // Also verify clearState() invalidates a suspended onMouseUp.
        let resolveDrain2;
        editor.drainLiveDragRefreshBeforeCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveDrain2 = resolve;
                })
        );
        const staleMouseUp2 = editor.onMouseUp({});
        editor.clearState();
        clearLiveDragPreviewSpy.mockClear();
        resolveDrain2();
        await staleMouseUp2;

        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(editor._syncCurrentGlyphToYDoc).not.toHaveBeenCalled();
        expect(clearLiveDragPreviewSpy).not.toHaveBeenCalled();
    });

    test('clearState() clears anchor/sidebearing cascade state, metricsKeyInteractionSide, pendingRemoteRefreshAfterDrag, and calls resetLiveAnchorRefreshState()', () => {
        const { editor } = createDragHarness();
        editor._anchorAffectedGlyphNames = new Set(['A', 'Adieresis']);
        editor._sidebearingAffectedGlyphNames = new Set(['A', 'B']);
        editor._metricsKeyInteractionSide = 'left';
        editor.pendingRemoteRefreshAfterDrag = true;
        editor._lastLiveAnchorPreviewTargets = [
            { glyphName: 'Adieresis', layerId: 'L1' }
        ];
        editor._lastLiveAnchorRecomposeTargets = [
            { glyphName: 'Aacute', layerId: 'L1' }
        ];
        editor._anchorDragHasCascadeDependents = true;

        const resetAnchorSpy = jest.spyOn(
            editor,
            'resetLiveAnchorRefreshState'
        );

        editor.clearState();

        expect(resetAnchorSpy).toHaveBeenCalledTimes(1);
        expect(editor._anchorAffectedGlyphNames).toEqual(new Set());
        expect(editor._sidebearingAffectedGlyphNames).toEqual(new Set());
        expect(editor._metricsKeyInteractionSide).toBeNull();
        expect(editor.pendingRemoteRefreshAfterDrag).toBe(false);
        expect(editor._lastLiveAnchorPreviewTargets).toEqual([]);
        expect(editor._lastLiveAnchorRecomposeTargets).toEqual([]);
        expect(editor._anchorDragHasCascadeDependents).toBe(false);
    });

    test('onMouseUp() re-entry during anchor drag awaits in-flight commit and calls endTransaction() once (CT-332)', async () => {
        const { editor, bridge } = createDragHarness();
        let resolveDrain;
        editor.drainLiveDragRefreshBeforeCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveDrain = resolve;
                })
        );
        editor.saveDrawingData = jest.fn(() => undefined);
        editor._buildAnchorDesc = jest.fn(() => 'anchor-after');
        editor.hasActiveMetricsKey = jest.fn(() => false);
        editor._metricsKeyEditedSide = null;
        editor.computeRecompositionClosure = jest.fn(() => ({
            recomposeTargets: [],
            allTargets: []
        }));
        editor._syncCurrentGlyphToYDoc = jest.fn();
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        editor.getCurrentDrawingDataFromStack = jest.fn(
            () => editor.drawingData
        );

        editor.isDraggingAnchor = true;
        editor.beginPointerDragTransaction(
            { clientX: 10, clientY: 20 },
            {
                dragType: 'anchor',
                label: 'Drag anchor',
                compileChangeSource: 'mouse-drag-anchor',
                preDragDesc: 'anchor-before'
            }
        );
        editor._hasMoved = true;

        const mouseUpPromise = editor.onMouseUp({});
        expect(editor._activeDragCommitPromise).toBeTruthy();
        expect(editor.isDraggingAnchor).toBe(true);

        // Simulate mouseleave firing onMouseUp() while the anchor drag commit is still in flight.
        const mouseLeavePromise = editor.onMouseUp({});
        expect(editor.drainLiveDragRefreshBeforeCommit).toHaveBeenCalledTimes(
            1
        );

        resolveDrain();
        await Promise.all([mouseUpPromise, mouseLeavePromise]);

        expect(editor.drainLiveDragRefreshBeforeCommit).toHaveBeenCalledTimes(
            1
        );
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
        expect(bridge.getTxDepth()).toBe(0);
        expect(editor._activeDragCommitPromise).toBeNull();
        expect(editor.isDraggingAnchor).toBe(false);
    });

    test('onSingleClick() returns early when onMouseUp() fires while awaiting pending commit (CT-333)', async () => {
        const { editor, bridge } = createDragHarness();
        let resolveFlush;
        editor.hasPendingKeyboardPreviewCommit = jest.fn(() => true);
        editor.flushPendingKeyboardPreviewCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    resolveFlush = resolve;
                })
        );
        editor.handleAltCurveConversionGesture = jest.fn(() => true);
        editor.syncEditToolAvailability = jest.fn();

        const clickPromise = editor.onSingleClick({});
        await Promise.resolve();

        // Pointer is released before the awaited flush resolves.
        await editor.onMouseUp({});

        resolveFlush();
        await clickPromise;

        expect(editor.handleAltCurveConversionGesture).not.toHaveBeenCalled();
        expect(bridge.beginTransaction).not.toHaveBeenCalled();
        expect(editor._hasOpenDragTransaction).toBe(false);

        // Also verify when awaiting _activeDragCommitPromise.
        let resolveDragCommit;
        editor.hasPendingKeyboardPreviewCommit = jest.fn(() => false);
        editor._activeDragCommitPromise = new Promise((resolve) => {
            resolveDragCommit = resolve;
        });

        const clickPromise2 = editor.onSingleClick({});
        await Promise.resolve();

        const releasePromise = editor.onMouseUp({});
        resolveDragCommit();
        editor._activeDragCommitPromise = null;
        await Promise.all([clickPromise2, releasePromise]);

        expect(editor.handleAltCurveConversionGesture).not.toHaveBeenCalled();
        expect(bridge.beginTransaction).not.toHaveBeenCalled();
    });

    test('onMouseUp() open-path drag-to-close clears live preview, resets drag state, and flushes pendingRemoteRefreshAfterDrag on success (CT-334)', async () => {
        const { editor, bridge } = createDragHarness();
        const queueCanvasRefreshSpy = jest
            .spyOn(changeBridgeInit, 'queueCanvasRefreshFromCommittedModel')
            .mockImplementation(() => Promise.resolve());

        try {
            startPointDrag(editor);
            editor.isSnappedToCloseOpenPath = true;
            editor._snappedOpenPathEndpointTarget = {
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'start'
            };
            editor._dragConnectionSourcePoint = {
                contourIndex: 0,
                nodeIndex: 3
            };
            editor.getOpenPathEndpointRef = jest.fn(() => ({
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'end'
            }));
            editor.getCurrentDrawingDataFromStack = jest.fn(
                () => editor.drawingData
            );
            editor.closeOpenPathByMerge = jest.fn(() => true);
            editor.pendingRemoteRefreshAfterDrag = true;
            editor._pointDragDeltaX = 15;
            editor._sidebearingAffectedGlyphNames = new Set(['A']);
            editor._anchorAffectedGlyphNames = new Set(['Adieresis']);
            editor._metricsKeyInteractionSide = 'left';
            editor.hoveredResizeHandle = 'nw';

            await editor.onMouseUp({});

            expect(editor.closeOpenPathByMerge).toHaveBeenCalledWith(0, true);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).not.toHaveBeenCalled();
            expect(editor.liveDragEditFunnel.clearQueued).toHaveBeenCalledTimes(
                1
            );
            expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
            expect(editor._pointDragDeltaX).toBe(0);
            expect(editor._sidebearingAffectedGlyphNames).toEqual(new Set());
            expect(editor._anchorAffectedGlyphNames).toEqual(new Set());
            expect(editor._metricsKeyInteractionSide).toBeNull();
            expect(editor.hoveredResizeHandle).toBeNull();
            expect(editor.pendingRemoteRefreshAfterDrag).toBe(false);
            expect(queueCanvasRefreshSpy).toHaveBeenCalledTimes(1);
        } finally {
            queueCanvasRefreshSpy.mockRestore();
        }
    });

    test('onMouseUp() open-path drag-to-close aborts transaction, restores model, and reports refusal on failure or throw (CT-334)', async () => {
        const { editor, bridge } = createDragHarness();
        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const queueCanvasRefreshSpy = jest
            .spyOn(changeBridgeInit, 'queueCanvasRefreshFromCommittedModel')
            .mockImplementation(() => Promise.resolve());

        try {
            // Case 1: closeOpenPathByMerge returns false (refused / no-op)
            startPointDrag(editor);
            editor.isSnappedToCloseOpenPath = true;
            editor._snappedOpenPathEndpointTarget = {
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'start'
            };
            editor._dragConnectionSourcePoint = {
                contourIndex: 0,
                nodeIndex: 3
            };
            editor.getOpenPathEndpointRef = jest.fn(() => ({
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'end'
            }));
            editor.getCurrentDrawingDataFromStack = jest.fn(
                () => editor.drawingData
            );
            editor.closeOpenPathByMerge = jest.fn(() => false);
            editor.drainLiveDragRefreshBeforeCommit = jest.fn();
            editor.pendingRemoteRefreshAfterDrag = true;

            await editor.onMouseUp({});

            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalled();
            expect(editor.liveDragEditFunnel.clearQueued).toHaveBeenCalledTimes(
                1
            );
            expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
            expect(editor.pendingRemoteRefreshAfterDrag).toBe(false);
            expect(queueCanvasRefreshSpy).toHaveBeenCalledTimes(1);
            expect(
                editor.drainLiveDragRefreshBeforeCommit
            ).not.toHaveBeenCalled();

            // Case 2: completeOpenPathEndpointConnection throws an error
            bridge.abortTransaction.mockClear();
            bridge.endTransaction.mockClear();
            editor.syncCurrentExactDrawingDataFromModel.mockClear();
            editor.liveDragEditFunnel.clearQueued.mockClear();
            clearLiveDragPreviewSpy.mockClear();
            queueCanvasRefreshSpy.mockClear();

            startPointDrag(editor);
            editor.isSnappedToCloseOpenPath = true;
            editor._snappedOpenPathEndpointTarget = {
                shapeIndex: 1,
                pathIndex: 1,
                edge: 'start'
            };
            editor._dragConnectionSourcePoint = {
                contourIndex: 0,
                nodeIndex: 3
            };
            editor.getOpenPathEndpointRef = jest.fn(() => ({
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'end'
            }));
            const refusalError = new Error('Read-only room');
            editor.completeOpenPathEndpointConnection = jest.fn(() => {
                throw refusalError;
            });
            editor.pendingRemoteRefreshAfterDrag = true;

            await editor.onMouseUp({});

            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalled();
            expect(editor.glyphCanvas.updatePropertyPanel).toHaveBeenCalled();
            expect(editor.glyphCanvas.render).toHaveBeenCalled();
            expect(editor.liveDragEditFunnel.clearQueued).toHaveBeenCalledTimes(
                1
            );
            expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
            expect(editor.pendingRemoteRefreshAfterDrag).toBe(false);
            expect(queueCanvasRefreshSpy).toHaveBeenCalledTimes(1);
            expect(
                editor.drainLiveDragRefreshBeforeCommit
            ).not.toHaveBeenCalled();
        } finally {
            reportRefusedEditSpy.mockRestore();
            queueCanvasRefreshSpy.mockRestore();
        }
    });
});

describe('OutlineEditor sync transaction abort on throw (CT-338) and togglePointSmoothSelection guards (CT-339)', () => {
    const originalPatchSyncEngine = window.patchSyncEngine;

    afterEach(() => {
        window.patchSyncEngine = originalPatchSyncEngine;
    });

    function createSyncTransactionHarness() {
        const bridge = {
            isInTransaction: jest.fn(() => false),
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };
        window.patchSyncEngine = bridge;

        const editor = Object.create(OutlineEditor.prototype);
        return { editor, bridge };
    }

    test('withSyncTransaction() calls abortTransaction({ restoreModel: true, glyphNames }) instead of endTransaction() when fn throws, and endTransaction() on success (CT-338 / CT-342a)', () => {
        const { editor, bridge } = createSyncTransactionHarness();
        editor.currentGlyphName = 'A';
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A.alt' }));
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A.src', layerId: 'L1' }]
        }));

        const result = editor.withSyncTransaction('Success op', () => 'ok');
        expect(result).toBe('ok');
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();

        bridge.beginTransaction.mockClear();
        bridge.endTransaction.mockClear();
        bridge.abortTransaction.mockClear();

        const boom = new Error('sync edit failed');
        expect(() =>
            editor.withSyncTransaction('Failing op', () => {
                throw boom;
            })
        ).toThrow(boom);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'A.alt', 'A.src'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('withSyncTransactionAsync() calls abortTransaction({ restoreModel: true, glyphNames }) instead of endTransaction() when fn throws, and endTransaction() on success (CT-338 / CT-342a)', async () => {
        const { editor, bridge } = createSyncTransactionHarness();
        editor.currentGlyphName = 'A';
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A.alt' }));
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A.src', layerId: 'L1' }]
        }));

        const result = await editor.withSyncTransactionAsync(
            'Async success op',
            async () => 'async-ok'
        );
        expect(result).toBe('async-ok');
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();

        bridge.beginTransaction.mockClear();
        bridge.endTransaction.mockClear();
        bridge.abortTransaction.mockClear();

        const boom = new Error('async sync edit failed');
        await expect(
            editor.withSyncTransactionAsync('Async failing op', async () => {
                throw boom;
            })
        ).rejects.toThrow(boom);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'A.alt', 'A.src'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    function createToggleSmoothHarness() {
        const drawingData = {
            width: 600,
            shapes: [
                {
                    Path: {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Curve', smooth: false },
                            { x: 50, y: 0, nodetype: 'OffCurve' },
                            { x: 100, y: 50, nodetype: 'OffCurve' },
                            {
                                x: 100,
                                y: 100,
                                nodetype: 'Curve',
                                smooth: false
                            }
                        ],
                        closed: true
                    }
                }
            ]
        };

        const editor = Object.create(OutlineEditor.prototype);
        editor._activeDragCommitPromise = null;
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.getCurrentDrawingDataFromStack = jest.fn(() => drawingData);
        editor.applyMetricsKeysToCurrentEditedDrawing = jest.fn(() => ({
            affectedGlyphNames: new Set(['A'])
        }));
        editor.saveDrawingData = jest.fn();
        editor.syncKeyboardOutlineDrawingEdit = jest.fn();
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        return { editor, drawingData };
    }

    /** What `beginCanvasEdit()` returned. */
    const canvasEdit = Symbol('canvas edit');

    test('togglePointSmoothSelection() bails out without mutating node.smooth when _activeDragCommitPromise is in flight or write is disallowed (CT-339)', () => {
        // Case 1: _activeDragCommitPromise is in flight
        const { editor: busyEditor, drawingData: busyData } =
            createToggleSmoothHarness();
        busyEditor._activeDragCommitPromise = Promise.resolve();

        busyEditor.togglePointSmoothSelection([
            { contourIndex: 0, nodeIndex: 0 }
        ]);

        expect(busyData.shapes[0].Path.nodes[0].smooth).toBe(false);
        expect(busyEditor.checkOutlineWriteAllowed).not.toHaveBeenCalled();
        expect(busyEditor.saveDrawingData).not.toHaveBeenCalled();
        expect(
            busyEditor.syncKeyboardOutlineDrawingEdit
        ).not.toHaveBeenCalled();

        // Case 2: checkOutlineWriteAllowed('Toggle smooth') returns false
        const { editor: blockedEditor, drawingData: blockedData } =
            createToggleSmoothHarness();
        blockedEditor.checkOutlineWriteAllowed = jest.fn(() => false);

        blockedEditor.togglePointSmoothSelection(
            [{ contourIndex: 0, nodeIndex: 0 }],
            canvasEdit
        );

        expect(blockedEditor.checkOutlineWriteAllowed).toHaveBeenCalledWith(
            'Toggle smooth',
            canvasEdit
        );
        expect(blockedData.shapes[0].Path.nodes[0].smooth).toBe(false);
        expect(blockedEditor.saveDrawingData).not.toHaveBeenCalled();
        expect(
            blockedEditor.syncKeyboardOutlineDrawingEdit
        ).not.toHaveBeenCalled();
    });

    test('togglePointSmoothSelection() rolls back and calls reportRefusedEdit when syncKeyboardOutlineDrawingEdit throws (CT-339)', () => {
        const { editor, drawingData } = createToggleSmoothHarness();
        const refusalError = new Error('Station write refused');
        editor.syncKeyboardOutlineDrawingEdit = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        try {
            editor.togglePointSmoothSelection(
                [{ contourIndex: 0, nodeIndex: 0 }],
                canvasEdit
            );

            expect(editor.checkOutlineWriteAllowed).toHaveBeenCalledWith(
                'Toggle smooth',
                canvasEdit
            );
            expect(drawingData.shapes[0].Path.nodes[0].smooth).toBe(true);
            expect(editor.saveDrawingData).toHaveBeenCalledWith(
                'keyboard-outline'
            );
            expect(editor.syncKeyboardOutlineDrawingEdit).toHaveBeenCalledTimes(
                1
            );
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(1);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('togglePointSmoothSelection() opens a transaction and calls abortTransaction({ restoreModel: true, glyphNames }) before syncCurrentExactDrawingDataFromModel() on throw, and endTransaction() on success (CT-340)', () => {
        const bridge = {
            inTransaction: false,
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };
        window.patchSyncEngine = bridge;

        const { editor } = createToggleSmoothHarness();
        editor.currentGlyphName = 'A';
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));

        // Success path opens and closes transaction cleanly.
        editor.togglePointSmoothSelection([{ contourIndex: 0, nodeIndex: 0 }]);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.beginTransaction).toHaveBeenCalledWith(
            'Toggle smooth',
            null,
            {
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            }
        );
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();

        // Failure path aborts with { restoreModel: true, glyphNames } BEFORE resync.
        bridge.beginTransaction.mockClear();
        bridge.endTransaction.mockClear();
        bridge.abortTransaction.mockClear();
        const callOrder = [];
        bridge.abortTransaction.mockImplementation(() => {
            callOrder.push('abortTransaction');
        });
        editor.syncCurrentExactDrawingDataFromModel.mockImplementation(() => {
            callOrder.push('syncModel');
        });
        const refusalError = new Error('Station write refused');
        editor.syncKeyboardOutlineDrawingEdit = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {
                callOrder.push('reportRefusedEdit');
            });

        try {
            editor.togglePointSmoothSelection(
                [{ contourIndex: 0, nodeIndex: 0 }],
                canvasEdit
            );

            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(callOrder).toEqual([
                'abortTransaction',
                'syncModel',
                'reportRefusedEdit'
            ]);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(editor.glyphCanvas.updatePropertyPanel).toHaveBeenCalled();
            expect(editor.glyphCanvas.render).toHaveBeenCalled();
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });
});

describe('OutlineEditor transaction abort and model restoration (CT-341, CT-342a)', () => {
    const originalPatchSyncEngine = window.patchSyncEngine;
    const originalFontModel = window.currentFontModel;
    const originalFontCompilation = window.fontCompilation;
    let reportRefusedEditSpy;

    beforeEach(() => {
        reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
    });

    afterEach(() => {
        reportRefusedEditSpy?.mockRestore();
        window.patchSyncEngine = originalPatchSyncEngine;
        window.currentFontModel = originalFontModel;
        window.fontCompilation = originalFontCompilation;
    });

    function createAbortBridge() {
        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn(),
            syncDrawingSnapshotsFromJson: jest.fn(),
            assertLocalWriteAllowed: jest.fn()
        };
        window.patchSyncEngine = bridge;
        return bridge;
    }

    test('runProtectedBridgeTransaction() aborts with { restoreModel: true, glyphNames } instead of endTransaction() on throw (CT-341)', () => {
        const bridge = createAbortBridge();
        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'A';
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A.src', layerId: 'L1' }]
        }));

        const refusalError = new Error('Protected edit refused');
        const ok = editor.runProtectedBridgeTransaction('Protected op', () => {
            throw refusalError;
        });

        expect(ok).toBe(false);
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'A.src'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
    });

    test('deleteSelectedNodes() aborts with { restoreModel: true, glyphNames } before resync and handles refusal cleanly when commit throws (CT-341)', async () => {
        const font = makeFont('Delete Abort Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const linkedDrawing = glyph.findDrawingById('L0');
        const bridge = createAbortBridge();

        const callOrder = [];
        bridge.abortTransaction.mockImplementation(() => {
            callOrder.push('abortTransaction');
        });

        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'A';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.selectedComponents = [];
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
        editor.getCurrentGlyphModel = () => glyph;
        editor.getActiveDrawingSourceTargets = () => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        });
        editor.getCurrentDrawingDataFromStack = () => currentDrawing.toJSON();
        editor.getAnchorNamesForSelectionIndices = () => [];
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn(() => {
            callOrder.push('syncModel');
        });
        editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
        editor.recomputeMetricsKeysForGlyph = jest.fn(
            () => new Set(['A', 'Adieresis'])
        );
        const refusalError = new Error('Delete commit refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });
        editor.refreshKeyedMetricsAfterStructuralEdit = jest.fn();
        editor.clearNonPointSelection = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.dispatchStandaloneGlyphChanged = jest.fn();
        editor.syncEditToolAvailability = jest.fn();

        await expect(editor.deleteSelectedNodes()).resolves.toBeUndefined();

        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'Adieresis'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
        expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
        expect(editor.glyphCanvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
        // The catch block aborts before its resync call (an earlier pre-commit syncModel ran first).
        expect(callOrder.slice(-2)).toEqual(['abortTransaction', 'syncModel']);
    });

    test('commitStructuralOutlineChange() aborts with { restoreModel: true, glyphNames } instead of endTransaction() on throw (CT-341)', () => {
        const bridge = createAbortBridge();
        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'A';
        editor.selectedDrawingId = 'L1';
        editor.glyphCanvas = {
            getCurrentGlyphName: jest.fn(() => 'A')
        };
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getCurrentDrawingId = jest.fn(() => 'L1');
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentGlyphStructuralDrawingTargets = jest.fn(() => [
            { glyphName: 'A', layerId: 'L1' }
        ]);
        editor.prepareCommittedStructuralOutlineChange = jest.fn(() => true);
        editor.computeRecompositionClosure = jest.fn(() => ({
            recomposeTargets: [{ glyphName: 'Aacute', layerId: 'L1' }],
            allTargets: [{ glyphName: 'Aacute', layerId: 'L1' }]
        }));
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        const boom = new Error('Structural sync failed');
        editor._syncCurrentGlyphToYDoc = jest.fn(() => {
            throw boom;
        });

        expect(() =>
            editor.commitStructuralOutlineChange('Structural edit')
        ).toThrow(boom);

        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'Aacute'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('syncMaterializedBackgroundDrawing() aborts with { restoreModel: true, glyphNames } instead of endTransaction() on throw (CT-341)', () => {
        const bridge = createAbortBridge();
        const boom = new Error('Background sync failed');
        bridge.syncDrawingSnapshotsFromJson.mockImplementation(() => {
            throw boom;
        });

        const foregroundDrawing = { id: 'L1', toJSON: () => ({ id: 'L1' }) };
        const backgroundDrawing = {
            id: 'BG1',
            background_drawing_id: 'L1',
            toJSON: () => ({ id: 'BG1' })
        };
        const glyph = {
            name: 'A',
            findDrawingById: jest.fn((id) =>
                id === 'L1' ? foregroundDrawing : null
            )
        };

        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'A';
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));

        expect(() =>
            editor.syncMaterializedBackgroundDrawing(backgroundDrawing)
        ).toThrow(boom);

        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('runKeyboardPreviewCommitTransaction() aborts with { restoreModel: true, glyphNames } on sync throw, async rejection, and !wrote, and ends on wrote success (CT-341)', async () => {
        const bridge = createAbortBridge();
        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'A';
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A.src', layerId: 'L1' }]
        }));
        editor.verifyPreviewEditCommitted = jest.fn();
        editor.finishKeyboardPreviewCommit = jest.fn();

        // Sync throw
        const syncErr = new Error('sync preview failed');
        expect(() =>
            editor.runKeyboardPreviewCommitTransaction(
                'keyboard-sidebearing',
                'arrow',
                () => {
                    throw syncErr;
                }
            )
        ).toThrow(syncErr);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'A.src'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();

        // Async rejection
        bridge.abortTransaction.mockClear();
        bridge.endTransaction.mockClear();
        const asyncErr = new Error('async preview failed');
        await expect(
            editor.runKeyboardPreviewCommitTransaction(
                'keyboard-sidebearing',
                'arrow',
                async (markWrote) => {
                    markWrote();
                    throw asyncErr;
                }
            )
        ).rejects.toThrow(asyncErr);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'A.src'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();

        // No-op (!wrote)
        bridge.abortTransaction.mockClear();
        bridge.endTransaction.mockClear();
        editor.runKeyboardPreviewCommitTransaction(
            'keyboard-sidebearing',
            'arrow',
            () => {}
        );
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'A.src'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();

        // Success (wrote === true)
        bridge.abortTransaction.mockClear();
        bridge.endTransaction.mockClear();
        editor.runKeyboardPreviewCommitTransaction(
            'keyboard-sidebearing',
            'arrow',
            (markWrote) => {
                markWrote();
            }
        );
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).not.toHaveBeenCalled();
    });

    test('applySelectedPathBoolean() passes { restoreModel: true, glyphNames } to abortTransaction() when commit throws (CT-342a)', async () => {
        const font = makeFont('Boolean Abort Font', [
            rect(0, 0, 200, 200),
            rect(100, 0, 300, 200)
        ]);
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const bridge = createAbortBridge();
        window.currentFontModel = font;
        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn().mockResolvedValue([
                [
                    {
                        closed: true,
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Line' },
                            { x: 300, y: 0, nodetype: 'Line' },
                            { x: 300, y: 200, nodetype: 'Line' },
                            { x: 0, y: 200, nodetype: 'Line' }
                        ]
                    }
                ]
            ])
        };

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.pathBooleanInFlight = false;
        editor.currentGlyphName = 'A';
        editor.selectedPoints = [];
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: []
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentDrawingDataFromStack = jest.fn(() =>
            currentDrawing.toJSON()
        );
        editor.getSelectedPathShapeIndexes = jest.fn(() => [0, 1]);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const boom = new Error('Boolean commit failed');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw boom;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            await expect(
                editor.applySelectedPathBoolean('union')
            ).resolves.toBe(false);

            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(boom);
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('setSidebearingValue() passes { restoreModel: true, glyphNames } to abortTransaction() when sync throws (CT-342a)', () => {
        const bridge = createAbortBridge();
        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'A';
        editor._lastLiveSidebearingRecomposeTargets = [];
        editor._lastLiveSidebearingPreviewTargets = [];
        editor.isEditingBackgroundDrawing = jest.fn(() => false);
        editor.isAutomaticComposedDrawing = jest.fn(() => false);
        editor.getCurrentDirectSidebearing = jest.fn(() => 50);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.getCurrentDrawingId = jest.fn(() => 'L1');
        editor.getSelectionScopeDrawingModel = jest.fn(() => ({
            clearEffectiveSidebearingKey: jest.fn()
        }));
        editor.applySidebearingDelta = jest.fn(() => true);
        editor.saveDrawingData = jest.fn();
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A.src', layerId: 'L1' }]
        }));
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        const boom = new Error('Sidebearing sync failed');
        editor._syncCurrentGlyphToYDoc = jest.fn(() => {
            throw boom;
        });

        expect(() => editor.setSidebearingValue('left', 80)).toThrow(boom);

        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true,
            glyphNames: new Set(['A', 'A.src'])
        });
        expect(bridge.endTransaction).not.toHaveBeenCalled();
    });

    test('commitStructuralOutlineChange() passes all structuralTargets (M1 and M2) to computeRecompositionClosure() (CT-344)', () => {
        const bridge = createAbortBridge();
        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedDrawingId = 'M1';
        editor.glyphCanvas = {
            getCurrentGlyphName: jest.fn(() => 'A')
        };
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getCurrentDrawingId = jest.fn(() => 'M1');
        editor.getCurrentGlyphStructuralDrawingTargets = jest.fn(() => [
            { glyphName: 'A', layerId: 'M1' },
            { glyphName: 'A', layerId: 'M2' }
        ]);
        editor.prepareCommittedStructuralOutlineChange = jest.fn(() => true);
        editor.computeRecompositionClosure = jest.fn(() => ({
            recomposeTargets: [
                { glyphName: 'Aacute', layerId: 'M1' },
                { glyphName: 'Aacute', layerId: 'M2' }
            ],
            allTargets: [
                { glyphName: 'A', layerId: 'M1' },
                { glyphName: 'A', layerId: 'M2' },
                { glyphName: 'Aacute', layerId: 'M1' },
                { glyphName: 'Aacute', layerId: 'M2' }
            ]
        }));
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        editor._syncCurrentGlyphToYDoc = jest.fn();

        editor.commitStructuralOutlineChange('Delete nodes');

        expect(editor.computeRecompositionClosure).toHaveBeenCalledWith({
            sourceTargets: [
                { glyphName: 'A', layerId: 'M1' },
                { glyphName: 'A', layerId: 'M2' }
            ],
            editKinds: new Set(['outline']),
            scope: 'all',
            activeDrawingId: 'M1'
        });
        expect(editor._syncCurrentGlyphToYDoc).toHaveBeenCalledWith(
            'Delete nodes',
            undefined,
            undefined,
            null,
            {
                changedDrawingTargets: [
                    { glyphName: 'A', layerId: 'M1' },
                    { glyphName: 'A', layerId: 'M2' },
                    { glyphName: 'Aacute', layerId: 'M1' },
                    { glyphName: 'Aacute', layerId: 'M2' }
                ],
                workerReplayTargets: [
                    { glyphName: 'A', layerId: 'M1' },
                    { glyphName: 'A', layerId: 'M2' },
                    { glyphName: 'Aacute', layerId: 'M1' },
                    { glyphName: 'Aacute', layerId: 'M2' }
                ]
            },
            {}
        );
        expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
        expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
    });

    test('finalizePendingCommandPathEdit() wraps in withSyncTransaction, catches refusal/throw, and resyncs UI without throwing (CT-345a)', () => {
        const bridge = createAbortBridge();
        const editor = Object.create(OutlineEditor.prototype);
        editor.activePathDrawingSession = { active: true };
        editor.pendingCommandPathEdit = {
            didDraw: true,
            didConvertLine: false
        };
        editor.currentGlyphName = 'A';
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn(),
            textRunEditor: null
        };
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getCurrentDrawingId = jest.fn(() => 'L1');
        editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
        editor.getCurrentGlyphStructuralDrawingTargets = jest.fn(() => [
            { glyphName: 'A', layerId: 'L1' },
            { glyphName: 'A', layerId: 'L0' }
        ]);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.recomputeMetricsKeysForGlyph = jest.fn(() => new Set(['A']));
        const refusalError = new Error('Sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.syncEditToolAvailability = jest.fn();
        editor.dispatchStandaloneGlyphChanged = jest.fn();

        const withSyncTransactionSpy = jest.spyOn(
            editor,
            'withSyncTransaction'
        );
        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        try {
            expect(() => editor.finalizePendingCommandPathEdit()).not.toThrow();

            expect(withSyncTransactionSpy).toHaveBeenCalledWith(
                'Draw path',
                expect.any(Function)
            );
            expect(editor.commitStructuralOutlineChange).toHaveBeenCalledWith(
                'Draw path',
                {
                    reuseTransaction: true,
                    layerTargets: [
                        { glyphName: 'A', layerId: 'L1' },
                        { glyphName: 'A', layerId: 'L0' }
                    ]
                }
            );
            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(1);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
            expect(editor.syncEditToolAvailability).toHaveBeenCalledTimes(1);
            expect(
                editor.dispatchStandaloneGlyphChanged
            ).not.toHaveBeenCalled();
        } finally {
            withSyncTransactionSpy.mockRestore();
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('applySelectedPathBoolean() aborts with restoreModel, clears selectedPoints, resyncs drawingData, reports refusal, and returns false (CT-345b)', async () => {
        const font = makeFont('Boolean Refusal Font', [
            rect(0, 0, 200, 200),
            rect(100, 0, 300, 200)
        ]);
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const callOrder = [];
        const bridge = createAbortBridge();
        bridge.abortTransaction.mockImplementation(() => {
            callOrder.push('abortTransaction');
        });
        window.currentFontModel = font;
        window.fontCompilation = {
            requestBooleanOpPaths: jest.fn().mockResolvedValue([
                [
                    {
                        closed: true,
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Line' },
                            { x: 300, y: 0, nodetype: 'Line' },
                            { x: 300, y: 200, nodetype: 'Line' },
                            { x: 0, y: 200, nodetype: 'Line' }
                        ]
                    }
                ]
            ])
        };

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.pathBooleanInFlight = false;
        editor.currentGlyphName = 'A';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: []
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentDrawingDataFromStack = jest.fn(() =>
            currentDrawing.toJSON()
        );
        editor.getSelectedPathShapeIndexes = jest.fn(() => [0, 1]);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn(() => {
            callOrder.push('syncCurrentExactDrawingDataFromModel');
        });
        editor.performHitDetection = jest.fn(() => {
            callOrder.push('performHitDetection');
        });
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(() => {
                callOrder.push('updatePropertyPanel');
            }),
            render: jest.fn(() => {
                callOrder.push('render');
            })
        };
        const refusalError = new Error('Boolean sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {
                callOrder.push('reportRefusedEdit');
            });

        try {
            const result = await editor.applySelectedPathBoolean('union');

            expect(result).toBe(false);
            expect(editor.pathBooleanInFlight).toBe(false);
            expect(editor.selectedPoints).toEqual([]);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(2);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
            expect(callOrder).toEqual([
                'syncCurrentExactDrawingDataFromModel',
                'abortTransaction',
                'syncCurrentExactDrawingDataFromModel',
                'performHitDetection',
                'reportRefusedEdit',
                'updatePropertyPanel',
                'render'
            ]);
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('moveSelectedShapes() restores selection, resyncs, reports refusal, renders, and returns false on sync refusal (CT-348)', () => {
        const font = makeFont('Move Shapes Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const linkedDrawing = glyph.findDrawingById('L0');
        const bridge = createAbortBridge();

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 1 }];
        editor.selectedComponents = [1];
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: [linkedDrawing]
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentDrawingDataFromStack = jest.fn(() =>
            currentDrawing.toJSON()
        );
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Move shapes sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = editor.moveSelectedShapes('front');

            expect(result).toBe(false);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(editor.selectedPoints).toEqual([
                { contourIndex: 0, nodeIndex: 1 }
            ]);
            expect(editor.selectedComponents).toEqual([1]);
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(2);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('setSelectedPathsSubtraction() resyncs drawingData, reports refusal, renders, and returns false on sync refusal (CT-348)', () => {
        const font = makeFont('Subtraction Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const linkedDrawing = glyph.findDrawingById('L0');
        const bridge = createAbortBridge();
        let txDepth = 0;
        bridge.beginTransaction.mockImplementation(() => {
            txDepth += 1;
        });
        bridge.endTransaction.mockImplementation(() => {
            txDepth -= 1;
        });
        bridge.abortTransaction.mockImplementation(() => {
            txDepth = 0;
        });

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: [linkedDrawing]
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentDrawingDataFromStack = jest.fn(() =>
            currentDrawing.toJSON()
        );
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Subtraction sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = editor.setSelectedPathsSubtraction(true);

            expect(result).toBe(false);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(txDepth).toBe(0);
            expect(bridge.endTransaction.mock.calls.length).toBeLessThan(
                bridge.beginTransaction.mock.calls.length
            );
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(2);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('commitHoveredAddPointPreview() catches refusal, resyncs, reports refusal, renders, and returns null (CT-348)', async () => {
        const font = makeFont('Add Point Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const bridge = createAbortBridge();
        const activePath = currentDrawing.paths[0];
        const addPointSpy = jest
            .spyOn(activePath, '_addPoint')
            .mockReturnValue(1);

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.hoveredAddPointPreview = {
            pathIndex: 0,
            shapeIndex: 0,
            segmentId: 0,
            t: 0.5
        };
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: []
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentDrawingDataFromStack = jest.fn(() =>
            currentDrawing.toJSON()
        );
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Add point sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = await editor.commitHoveredAddPointPreview();

            expect(result).toBeNull();
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(1);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
        } finally {
            addPointSpy.mockRestore();
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('decomposeContextMenuComponents() catches refusal, resyncs, reports refusal, renders, and returns false (CT-348)', () => {
        const font = makeFont('Decompose Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const linkedDrawing = glyph.findDrawingById('L0');
        const bridge = createAbortBridge();
        let txDepth = 0;
        bridge.beginTransaction.mockImplementation(() => {
            txDepth += 1;
        });
        bridge.endTransaction.mockImplementation(() => {
            txDepth = Math.max(0, txDepth - 1);
        });
        bridge.abortTransaction.mockImplementation(() => {
            txDepth = 0;
        });

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.selectedComponents = [1];
        editor.canvasContextMenuTarget = { isComponent: true, shapeIndex: 1 };
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: [linkedDrawing]
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentGlyphStructuralDrawingTargets = jest.fn(() => [
            { glyphName: 'A', layerId: 'L1' },
            { glyphName: 'A', layerId: 'L0' }
        ]);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
        editor.recomputeMetricsKeysForGlyph = jest.fn(() => new Set(['A']));
        editor.refreshKeyedMetricsAfterStructuralEdit = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.dispatchStandaloneGlyphChanged = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Decompose sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = editor.decomposeContextMenuComponents();

            expect(result).toBe(false);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            // PM-262: Component.decompose() runs its own nested transaction,
            // while the outer decomposeContextMenuComponents transaction aborts
            // cleanly rather than committing (txDepth returns to 0).
            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(txDepth).toBe(0);
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(2);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
            expect(
                editor.dispatchStandaloneGlyphChanged
            ).not.toHaveBeenCalled();
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('applyPathMutationAcrossLinkedDrawings() catches refusal, resyncs, reports refusal, renders, and returns false (CT-348)', () => {
        const font = makeFont('Path Mutation Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const linkedDrawing = glyph.findDrawingById('L0');
        const bridge = createAbortBridge();

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: [linkedDrawing]
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.dispatchStandaloneGlyphChanged = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Path mutation sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = editor.applyPathMutationAcrossLinkedDrawings(
                0,
                'Reverse contour',
                () => true
            );

            expect(result).toBe(false);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(2);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
            expect(
                editor.dispatchStandaloneGlyphChanged
            ).not.toHaveBeenCalled();
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('runStructuralPathMutation() catches refusal, resyncs, reports refusal, renders, and returns false (CT-348)', () => {
        const font = makeFont('Structural Path Mutation Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const linkedDrawing = glyph.findDrawingById('L0');
        const bridge = createAbortBridge();

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: [linkedDrawing]
        }));
        editor.getPathIndexForShapeIndex = jest.fn(() => 0);
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentGlyphStructuralDrawingTargets = jest.fn(() => [
            { glyphName: 'A', layerId: 'L1' },
            { glyphName: 'A', layerId: 'L0' }
        ]);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor._finalizeSelectedPointAfterPathEdit = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Structural path mutation sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = editor.runStructuralPathMutation({
                contourIndex: 0,
                expectClosed: true,
                label: 'Open path',
                mutate: () => ({ nodeIndex: 0 }),
                getSelectedPoint: () => ({ contourIndex: 0, nodeIndex: 0 })
            });

            expect(result).toBe(false);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            // Before the commit, which writes the canvas copy, and after it
            // was refused.
            const synced =
                editor.syncCurrentExactDrawingDataFromModel.mock
                    .invocationCallOrder;
            const [committed] =
                editor.commitStructuralOutlineChange.mock.invocationCallOrder;
            expect(synced).toHaveLength(2);
            expect(synced[0]).toBeLessThan(committed);
            expect(synced[1]).toBeGreaterThan(committed);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
            expect(
                editor._finalizeSelectedPointAfterPathEdit
            ).not.toHaveBeenCalled();
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('commitHoveredAddPointPreview() rethrows refusal while outer transaction is active (PM-380)', async () => {
        const font = makeFont('Add Point Nested Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const bridge = createAbortBridge();
        bridge.inTransaction = true;
        const activePath = currentDrawing.paths[0];
        const addPointSpy = jest
            .spyOn(activePath, '_addPoint')
            .mockReturnValue(1);

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.hoveredAddPointPreview = {
            pathIndex: 0,
            shapeIndex: 0,
            segmentId: 0,
            t: 0.5
        };
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: []
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentDrawingDataFromStack = jest.fn(() =>
            currentDrawing.toJSON()
        );
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Nested add point sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            await expect(editor.commitHoveredAddPointPreview()).rejects.toBe(
                refusalError
            );
            expect(bridge.beginTransaction).not.toHaveBeenCalled();
            expect(bridge.abortTransaction).not.toHaveBeenCalled();
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(reportRefusedEditSpy).not.toHaveBeenCalled();
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).not.toHaveBeenCalled();
        } finally {
            addPointSpy.mockRestore();
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('runStructuralPathMutation() rethrows refusal while outer transaction is active (PM-380)', () => {
        const font = makeFont('Structural Nested Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const bridge = createAbortBridge();
        bridge.inTransaction = true;

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: []
        }));
        editor.getPathIndexForShapeIndex = jest.fn(() => 0);
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentGlyphStructuralDrawingTargets = jest.fn(() => [
            { glyphName: 'A', layerId: 'L1' }
        ]);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor._finalizeSelectedPointAfterPathEdit = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Nested structural sync refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            expect(() =>
                editor.runStructuralPathMutation({
                    contourIndex: 0,
                    expectClosed: true,
                    label: 'Open path',
                    transactionOptions: { onlyIfNotInTransaction: true },
                    mutate: () => ({ nodeIndex: 0 }),
                    getSelectedPoint: () => ({ contourIndex: 0, nodeIndex: 0 })
                })
            ).toThrow(refusalError);
            expect(bridge.beginTransaction).not.toHaveBeenCalled();
            expect(bridge.abortTransaction).not.toHaveBeenCalled();
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(reportRefusedEditSpy).not.toHaveBeenCalled();
            // Only before the commit: recovery is the outer transaction’s.
            const synced =
                editor.syncCurrentExactDrawingDataFromModel.mock
                    .invocationCallOrder;
            const [committed] =
                editor.commitStructuralOutlineChange.mock.invocationCallOrder;
            expect(synced).toHaveLength(1);
            expect(synced[0]).toBeLessThan(committed);
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('commitCutAtHoveredAddPointPreview() aborts outer transaction, resyncs, reports refusal once, and returns false when add-point refuses (PM-380)', async () => {
        const font = makeFont('Cut Path Add Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const bridge = createAbortBridge();
        bridge.inTransaction = false;
        bridge.beginTransaction.mockImplementation(() => {
            bridge.inTransaction = true;
        });
        bridge.endTransaction.mockImplementation(() => {
            bridge.inTransaction = false;
        });
        bridge.abortTransaction.mockImplementation(() => {
            bridge.inTransaction = false;
        });
        const activePath = currentDrawing.paths[0];
        const addPointSpy = jest
            .spyOn(activePath, '_addPoint')
            .mockReturnValue(1);

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.hoveredAddPointPreview = {
            pathIndex: 0,
            shapeIndex: 0,
            segmentId: 0,
            t: 0.5
        };
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: []
        }));
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentDrawingDataFromStack = jest.fn(() =>
            currentDrawing.toJSON()
        );
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Cut path add-point refused');
        editor.commitStructuralOutlineChange = jest.fn(() => {
            throw refusalError;
        });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = await editor.commitCutAtHoveredAddPointPreview();

            expect(result).toBe(false);
            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(1);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);
            expect(reportRefusedEditSpy).toHaveBeenCalledTimes(1);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
        } finally {
            addPointSpy.mockRestore();
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('commitCutAtHoveredAddPointPreview() aborts outer transaction when cutPathAtNode() refuses after add-point succeeds (PM-380)', async () => {
        const font = makeFont('Cut Path Split Refusal Font');
        const glyph = font.findGlyph('A');
        const currentDrawing = glyph.findDrawingById('L1');
        const bridge = createAbortBridge();
        bridge.inTransaction = false;
        bridge.beginTransaction.mockImplementation(() => {
            bridge.inTransaction = true;
        });
        bridge.endTransaction.mockImplementation(() => {
            bridge.inTransaction = false;
        });
        bridge.abortTransaction.mockImplementation(() => {
            bridge.inTransaction = false;
        });
        const activePath = currentDrawing.paths[0];
        const addPointSpy = jest
            .spyOn(activePath, '_addPoint')
            .mockReturnValue(1);
        const openPathSpy = jest
            .spyOn(activePath, '_openClosedPathAtNode')
            .mockReturnValue(true);

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.currentGlyphName = 'A';
        editor.hoveredAddPointPreview = {
            pathIndex: 0,
            shapeIndex: 0,
            segmentId: 0,
            t: 0.5
        };
        editor.getActiveDrawingContext = jest.fn(() => ({
            glyph,
            drawing: currentDrawing,
            linkedDrawings: []
        }));
        editor.getPathIndexForShapeIndex = jest.fn(() => 0);
        editor.getCurrentGlyphModel = jest.fn(() => glyph);
        editor.getCurrentDrawingId = jest.fn(() => 'L1');
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCurrentGlyphStructuralDrawingTargets = jest.fn(() => [
            { glyphName: 'A', layerId: 'L1' }
        ]);
        editor.getCurrentDrawingDataFromStack = jest.fn(() =>
            currentDrawing.toJSON()
        );
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.clearNonPointSelection = jest.fn();
        editor.syncCurrentContourDataFromModel = jest.fn();
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.performHitDetection = jest.fn();
        editor.dispatchStandaloneGlyphChanged = jest.fn();
        editor._finalizeSelectedPointAfterPathEdit = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        const refusalError = new Error('Cut path open-path refused');
        editor.commitStructuralOutlineChange = jest
            .fn()
            .mockImplementationOnce(() => {})
            .mockImplementationOnce(() => {
                throw refusalError;
            });

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = await editor.commitCutAtHoveredAddPointPreview();

            expect(result).toBe(false);
            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(1);
            expect(reportRefusedEditSpy).toHaveBeenCalledTimes(1);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor._finalizeSelectedPointAfterPathEdit
            ).not.toHaveBeenCalled();
        } finally {
            addPointSpy.mockRestore();
            openPathSpy.mockRestore();
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('PM-383: _reconcilePendingRemoteDrawingFieldsBeforeDragSave preserves remote width/anchors/guides during point drag', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.pendingRemoteRefreshAfterDrag = true;
        editor._dragType = 'point';

        const cachedDrawing = {
            id: 'M1',
            width: 493,
            shapes: [{ Path: { nodes: [[10, 20, 'Line']], closed: true } }],
            anchors: [{ name: 'top', x: 100, y: 500 }],
            guides: []
        };
        const storedDrawing = {
            width: 504,
            toJSON: () => ({
                id: 'M1',
                width: 504,
                shapes: [{ Path: { nodes: [[0, 0, 'Line']], closed: true } }],
                anchors: [{ name: 'top', x: 120, y: 510 }],
                guides: [{ pos: { x: 50, y: 0, angle: 90 } }]
            })
        };

        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            cachedDrawing,
            storedDrawing
        );

        // Remote width, anchors, and guides are preserved; dragged shapes stay intact.
        expect(cachedDrawing.width).toBe(504);
        expect(cachedDrawing.anchors).toEqual([
            { name: 'top', x: 120, y: 510 }
        ]);
        expect(cachedDrawing.guides).toEqual([
            { pos: { x: 50, y: 0, angle: 90 } }
        ]);
        expect(cachedDrawing.shapes).toEqual([
            { Path: { nodes: [[10, 20, 'Line']], closed: true } }
        ]);
    });

    test('PM-384: refreshSelectedDrawingFromModel rebuilds from root glyph with nested component layerData when editing a component in place', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.selectedDrawingId = 'M1';
        editor.glyphStack = 'adieresis/a';
        editor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'adieresis' },
            { glyphName: 'a', componentIndex: 0 }
        ]);
        editor.protectPendingPreviewBeforeReload = jest.fn(() => 'proceed');
        editor.resolveExactDrawingTarget = jest.fn(() => ({
            glyphName: 'adieresis',
            selectionGlyphName: 'adieresis'
        }));
        const rootDrawing = {
            id: 'M1',
            width: 511,
            shapes: [
                {
                    reference: 'a',
                    transform: [1, 0, 0, 1, 0, 0],
                    layerData: { id: 'M1', width: 511, shapes: [] }
                }
            ]
        };
        editor.getExactDrawingDataForSelection = jest.fn(() => rootDrawing);
        editor.applyExactSelectedDrawingData = jest.fn((data) => {
            editor.drawingData = data;
        });

        const ok = editor.refreshSelectedDrawingFromModel();

        expect(ok).toBe(true);
        expect(editor.getExactDrawingDataForSelection).toHaveBeenCalledWith(
            'adieresis',
            'M1'
        );
        expect(editor.getCurrentDrawingDataFromStack()).toEqual(
            rootDrawing.shapes[0].layerData
        );
    });

    test('PM-384c: applyExactSelectedDrawingData rebuilds root from model when drawingData is null in component mode and never falls through to overwrite root with flat component', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.selectedDrawingId = 'M1';
        editor.glyphStack = 'adieresis@M1/0:a@M1';
        editor.drawingData = null;
        editor.selectedPoints = [];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];
        editor.isEditingComponent = jest.fn(() => true);
        editor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'adieresis', layerId: 'M1' },
            { glyphName: 'a', layerId: 'M1', componentIndex: 0 }
        ]);
        editor.getAuthoringRootGlyphName = jest.fn(() => 'adieresis');
        editor.getRootDrawingId = jest.fn(() => 'M1');
        editor.getRootDrawingModel = jest.fn(() => ({ is_background: false }));
        editor.setRenderVerticalMetrics = jest.fn();

        const componentPathShape = {
            Path: {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Line' },
                    { x: 100, y: 0, nodetype: 'Line' }
                ],
                closed: true
            }
        };
        const freshComponentDrawing = {
            id: 'M1',
            width: 508,
            shapes: [componentPathShape],
            anchors: [{ name: 'top', x: 270, y: 463 }],
            guides: []
        };
        const freshRootDrawing = {
            id: 'M1',
            width: 508,
            shapes: [
                {
                    reference: 'a',
                    transform: [1, 0, 0, 1, 0, 0],
                    layerData: {
                        id: 'M1',
                        width: 501,
                        shapes: [componentPathShape],
                        anchors: [],
                        guides: []
                    }
                }
            ],
            anchors: [],
            guides: []
        };

        editor.buildExactDrawingDataFromModel = jest.fn(
            (glyphName, drawingId) =>
                glyphName === 'adieresis' && drawingId === 'M1'
                    ? freshRootDrawing
                    : null
        );

        // Case 1: this.drawingData is null (e.g. after reconcileSelectionAfterModelSync),
        // interpolatedResult is null — must rebuild root adieresis from model and inject
        // fresh `a` into shapes[0].layerData (never overwrite root with flat `a`).
        editor.applyExactSelectedDrawingData(
            {
                ...freshComponentDrawing,
                __preferExactComponentTransforms: true
            },
            null
        );

        expect(editor.drawingData).not.toBeNull();
        expect(editor.drawingData.shapes[0].reference).toBe('a');
        const activeComp = editor.getCurrentDrawingDataFromStack();
        expect(activeComp).not.toBeNull();
        expect(activeComp.width).toBe(508);
        expect(activeComp.shapes[0].reference).toBeUndefined();

        // Case 2: if root cannot be built and drawingData is null, must NOT fall through
        // to overwrite this.drawingData with flat component `a`.
        editor.drawingData = null;
        editor.buildExactDrawingDataFromModel = jest.fn(() => null);
        editor.applyExactSelectedDrawingData(
            {
                ...freshComponentDrawing,
                __preferExactComponentTransforms: true
            },
            null
        );
        expect(editor.drawingData).toBeNull();
    });

    test('startNewPathDrawingSession() rolls back virtual background materialization and reports refusal when syncMaterializedBackgroundDrawing throws (PM-381)', () => {
        const refusalError = new Error('Sparse glyph not loaded');
        const bridge = { inTransaction: false };
        const previousPatchSyncEngine = window.patchSyncEngine;
        window.patchSyncEngine = bridge;

        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedDrawingId = 'virtual-bg-L1';
        editor.glyphStack = 'A@virtual-bg-L1';
        editor.activePathDrawingSession = null;
        editor.pendingCommandPathEdit = null;
        editor.isEditingComponent = jest.fn(() => false);
        editor.updateEditorTitleBar = jest.fn();
        editor.getCurrentDrawingDataFromStack = jest.fn(() => ({
            id: 'virtual-bg-L1',
            width: 500,
            shapes: []
        }));

        const backgroundDrawing = {
            id: 'virtual-bg-L1',
            is_background: true,
            paths: [],
            shapes: [],
            _getLinkedDrawings: () => [],
            addPath: jest.fn(() => {
                // Materializing a virtual background replaces its synthetic ID.
                backgroundDrawing.id = 'BG1';
                const path = { _appendLine: jest.fn() };
                backgroundDrawing.paths.push(path);
                backgroundDrawing.shapes.push({ Path: { nodes: [] } });
                return path;
            })
        };

        editor.getCurrentDrawingModel = jest.fn(() => backgroundDrawing);
        editor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: 120,
            glyphY: 240
        }));
        editor._snapPointForDrawing = jest.fn((pt) => pt);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        const syncSelectedIds = [];
        editor.syncCurrentExactDrawingDataFromModel = jest.fn(() => {
            syncSelectedIds.push(editor.selectedDrawingId);
        });
        editor.syncMaterializedBackgroundDrawing = jest.fn(() => {
            throw refusalError;
        });
        editor.performHitDetection = jest.fn();
        editor.refreshAfterCommandPathEdit = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            const result = editor.startNewPathDrawingSession();

            expect(result).toBe(false);
            expect(editor.selectedDrawingId).toBe('virtual-bg-L1');
            expect(editor.glyphStack).toBe('A@virtual-bg-L1');
            expect(editor.activePathDrawingSession).toBeNull();
            expect(editor.pendingCommandPathEdit).toBeNull();
            expect(syncSelectedIds).toEqual(['BG1', 'virtual-bg-L1']);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);
            expect(reportRefusedEditSpy).toHaveBeenCalledTimes(1);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
            expect(editor.refreshAfterCommandPathEdit).not.toHaveBeenCalled();
        } finally {
            reportRefusedEditSpy.mockRestore();
            window.patchSyncEngine = previousPatchSyncEngine;
        }
    });

    test('startNewPathDrawingSession() rethrows when an outer bridge transaction is active after syncMaterializedBackgroundDrawing throws (PM-381)', () => {
        const refusalError = new Error('Sparse glyph not loaded');
        const bridge = { inTransaction: true };
        const previousPatchSyncEngine = window.patchSyncEngine;
        window.patchSyncEngine = bridge;

        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedDrawingId = 'virtual-bg-L1';
        editor.glyphStack = 'A@virtual-bg-L1';
        editor.activePathDrawingSession = null;
        editor.pendingCommandPathEdit = null;
        editor.isEditingComponent = jest.fn(() => false);
        editor.updateEditorTitleBar = jest.fn();
        editor.getCurrentDrawingDataFromStack = jest.fn(() => ({
            id: 'virtual-bg-L1',
            width: 500,
            shapes: []
        }));

        const backgroundDrawing = {
            id: 'virtual-bg-L1',
            is_background: true,
            paths: [],
            shapes: [],
            _getLinkedDrawings: () => [],
            addPath: jest.fn(() => {
                backgroundDrawing.id = 'BG1';
                const path = { _appendLine: jest.fn() };
                backgroundDrawing.paths.push(path);
                backgroundDrawing.shapes.push({ Path: { nodes: [] } });
                return path;
            })
        };

        editor.getCurrentDrawingModel = jest.fn(() => backgroundDrawing);
        editor.transformMouseToComponentSpace = jest.fn(() => ({
            glyphX: 120,
            glyphY: 240
        }));
        editor._snapPointForDrawing = jest.fn((pt) => pt);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.syncMaterializedBackgroundDrawing = jest.fn(() => {
            throw refusalError;
        });
        editor.performHitDetection = jest.fn();
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            expect(() => editor.startNewPathDrawingSession()).toThrow(
                refusalError
            );
            expect(editor.selectedDrawingId).toBe('virtual-bg-L1');
            expect(editor.glyphStack).toBe('A@virtual-bg-L1');
            expect(editor.activePathDrawingSession).toBeNull();
            expect(editor.pendingCommandPathEdit).toBeNull();
            expect(reportRefusedEditSpy).not.toHaveBeenCalled();
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).not.toHaveBeenCalled();
            expect(editor.glyphCanvas.render).not.toHaveBeenCalled();
        } finally {
            reportRefusedEditSpy.mockRestore();
            window.patchSyncEngine = previousPatchSyncEngine;
        }
    });

    test('setSidebearingValue() restores drawingData, live text-run advances, viewport pan, and session baselines when sync throws (PM-382)', () => {
        const callOrder = [];
        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn(() => {
                callOrder.push('abortTransaction');
            })
        };
        const previousPatchSyncEngine = window.patchSyncEngine;
        window.patchSyncEngine = bridge;

        const shapedGlyphs = [
            { explicitGlyphName: 'A', ax: 500 },
            { explicitGlyphName: 'B', ax: 450 }
        ];
        const intrinsicGlyphAdvances = new Map([
            ['A', 500],
            ['B', 450]
        ]);
        const textRunEditor = {
            shapedGlyphs,
            glyphNameBuffer: ['A', 'B'],
            intrinsicGlyphAdvances,
            buildClusterMap: jest.fn(),
            updateCursorVisualPosition: jest.fn()
        };
        const viewportManager = { panX: 120, panY: 40, scale: 1 };

        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'A';
        editor._lastLiveSidebearingRecomposeTargets = [];
        editor._lastLiveSidebearingPreviewTargets = [];
        editor._lastLiveSidebearingAdvances = {};
        editor._liveSidebearingSessionStartWidths = {};
        editor._liveSidebearingSessionStartShapedAx = null;
        editor.glyphCanvas = {
            textRunEditor,
            viewportManager,
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        editor.isEditingBackgroundDrawing = jest.fn(() => false);
        editor.isAutomaticComposedDrawing = jest.fn(() => false);
        editor.getCurrentDirectSidebearing = jest.fn(() => 50);
        editor.checkOutlineWriteAllowed = jest.fn(() => true);
        editor.getCurrentDrawingId = jest.fn(() => 'L1');
        editor.getSelectionScopeDrawingModel = jest.fn(() => ({
            clearEffectiveSidebearingKey: jest.fn()
        }));
        editor.applySidebearingDelta = jest.fn(() => {
            // Simulate applySidebearingDelta capturing session baselines and
            // shifting live text-run advances + viewport pan before sync throws.
            editor._liveSidebearingSessionStartWidths = { A: 500, B: 450 };
            editor._liveSidebearingSessionStartShapedAx = [500, 450];
            editor._lastLiveSidebearingAdvances = { A: 530, B: 480 };
            shapedGlyphs[0].ax = 530;
            shapedGlyphs[1].ax = 480;
            intrinsicGlyphAdvances.set('A', 530);
            intrinsicGlyphAdvances.set('B', 480);
            viewportManager.panX = 105;
            return true;
        });
        editor.saveDrawingData = jest.fn();
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor.getCommittedCompileMetadata = jest.fn(() => ({}));
        editor.syncCurrentExactDrawingDataFromModel = jest.fn(() => {
            callOrder.push('syncCurrentExactDrawingDataFromModel');
        });
        const refusalError = new Error('Sparse closure write refused');
        editor._syncCurrentGlyphToYDoc = jest.fn(() => {
            throw refusalError;
        });

        try {
            expect(() => editor.setSidebearingValue('left', 80)).toThrow(
                refusalError
            );

            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(callOrder).toEqual([
                'abortTransaction',
                'syncCurrentExactDrawingDataFromModel'
            ]);
            expect(shapedGlyphs.map((g) => g.ax)).toEqual([500, 450]);
            expect(intrinsicGlyphAdvances.get('A')).toBe(500);
            expect(intrinsicGlyphAdvances.get('B')).toBe(450);
            expect(textRunEditor.buildClusterMap).toHaveBeenCalledTimes(1);
            expect(
                textRunEditor.updateCursorVisualPosition
            ).toHaveBeenCalledTimes(1);
            expect(viewportManager.panX).toBe(120);
            expect(viewportManager.panY).toBe(40);
            expect(editor._liveSidebearingSessionStartShapedAx).toBeNull();
            expect(editor._lastLiveSidebearingAdvances).toEqual({});
            expect(editor._liveSidebearingSessionStartWidths).toEqual({});
        } finally {
            window.patchSyncEngine = previousPatchSyncEngine;
        }
    });

    test('GlyphCanvas.commitPropertyPanelValue() reports refusal, updates property panel, and renders when setSidebearingValue throws (PM-382)', async () => {
        const { GlyphCanvas } = require('../js/glyph-canvas');
        const refusalError = new Error('Sparse closure write refused');
        const canvas = Object.create(GlyphCanvas.prototype);
        canvas.getCurrentEditingDrawingModel = jest.fn(() => ({
            isAutomaticAlignedDrawing: () => false
        }));
        canvas.outlineEditor = {
            setSidebearingValue: jest.fn(() => {
                throw refusalError;
            })
        };
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();

        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        try {
            await canvas.commitPropertyPanelValue('left', '80');

            expect(
                canvas.outlineEditor.setSidebearingValue
            ).toHaveBeenCalledWith('left', 80);
            expect(reportRefusedEditSpy).toHaveBeenCalledTimes(1);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(canvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
            expect(canvas.render).toHaveBeenCalledTimes(1);
        } finally {
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('PM-388: finishKeyboardPreviewCommit clears fontManager stagedLinkedPreview alongside endLivePreview', () => {
        const clearSpy = jest.spyOn(fontManager, 'clearStagedLinkedPreview');
        const endLivePreview = jest.fn();
        const prevWindowSync = window.windowSync;
        window.windowSync = { endLivePreview };
        try {
            const editor = Object.create(OutlineEditor.prototype);
            editor._keyboardPreviewCommitState = {
                kind: 'committing',
                commit: {},
                guard: null,
                sidebearingActive: true,
                refreshAfterCommit: false,
                inFlight: Promise.resolve()
            };
            editor._metricsKeyEditedSide = 'right';
            editor._metricsKeyInteractionSide = 'right';
            editor._pendingSidebearingBboxCenterAnchorScreen = { x: 0, y: 0 };
            editor.activeSidebearingDragLayout = { width: 520 };

            editor.finishKeyboardPreviewCommit();

            expect(clearSpy).toHaveBeenCalledTimes(1);
            expect(endLivePreview).toHaveBeenCalledTimes(1);
            expect(editor._keyboardPreviewCommitState.kind).toBe('idle');
        } finally {
            clearSpy.mockRestore();
            window.windowSync = prevWindowSync;
        }
    });

    test('PM-385: isDragCommitInFlight guards onGlyphModelRebuilt, fetchDrawingData, and refreshCanvasFromCommittedModelSync while async drag commit is in flight', async () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.pendingRemoteRefreshAfterDrag = false;
        editor._activeDragCommitPromise = null;
        editor._keyboardPreviewCommitState = { kind: 'idle' };
        editor.glyphModelRebuildTouchesEdit = jest.fn(() => true);
        editor._isKeyboardPreviewCommitBusy = jest.fn(() => false);
        editor.requestEditedDrawingReload = jest.fn();

        expect(editor.draggingSomething).toBe(false);
        expect(editor.isDragCommitInFlight).toBe(false);

        let resolveCommit;
        editor._activeDragCommitPromise = new Promise((resolve) => {
            resolveCommit = resolve;
        });
        expect(editor.isDragCommitInFlight).toBe(true);

        // 1) onGlyphModelRebuilt defers refresh instead of reloading.
        editor.onGlyphModelRebuilt({
            cause: 'remote-apply',
            glyphNames: ['A']
        });
        expect(editor.pendingRemoteRefreshAfterDrag).toBe(true);
        expect(editor.requestEditedDrawingReload).not.toHaveBeenCalled();

        // 2) fetchDrawingData drops stale Rust result after await when drag commit is in flight.
        editor._drawingDataFetchGeneration = 0;
        editor.selectedDrawingId = 'L1';
        editor.ensureGlyphModelRebuildSubscription = jest.fn();
        editor.clearQueuedInterpolationRequest = jest.fn();
        editor.resolveExactDrawingTarget = jest.fn(() => ({
            glyphName: 'A',
            selectionGlyphName: 'A'
        }));
        editor.getExactDrawingDataForSelection = jest.fn(() => null);
        editor.getRootDrawingModel = jest.fn(() => ({ is_background: false }));
        editor.getUserspaceLocationForDrawing = jest.fn(() => ({ wght: 400 }));
        editor.getRootFeatureVariationDrawingIds = jest.fn(() => null);
        editor.hasPendingKeyboardPreviewCommit = jest.fn(() => false);
        editor.applyExactSelectedDrawingData = jest.fn();
        editor.applyRustDrawingData = jest.fn();
        editor.finalizeFetchedDrawingData = jest.fn();

        const interpSpy = jest
            .spyOn(fontInterpolation, 'interpolateGlyph')
            .mockResolvedValue({ shapes: [], width: 600 });
        const resetSpy = jest
            .spyOn(fontInterpolation, 'resetRequestTracking')
            .mockImplementation(() => {});
        const prevGlyphCanvas = window.glyphCanvas;
        try {
            await editor.fetchDrawingData(true, 'A');
            expect(editor.applyRustDrawingData).not.toHaveBeenCalled();
            expect(editor.finalizeFetchedDrawingData).not.toHaveBeenCalled();

            // 3) queueCanvasRefreshFromCommittedModel defers refresh and marks pendingRemoteRefreshAfterDrag.
            editor.pendingRemoteRefreshAfterDrag = false;
            editor.parseGlyphStack = jest.fn(() => [{ glyphName: 'A' }]);
            editor.reconcileSelectionAfterModelSync = jest.fn();
            const fetchSpy = jest.spyOn(editor, 'fetchDrawingData');
            window.glyphCanvas = { outlineEditor: editor };

            await changeBridgeInit.queueCanvasRefreshFromCommittedModel(
                'A',
                'A'
            );
            expect(editor.pendingRemoteRefreshAfterDrag).toBe(true);
            expect(
                editor.reconcileSelectionAfterModelSync
            ).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            resolveCommit();
            editor._activeDragCommitPromise = null;
            interpSpy.mockRestore();
            resetSpy.mockRestore();
            window.glyphCanvas = prevGlyphCanvas;
        }
    });

    test('PM-386: getActiveTransactionAbortGlyphNames includes all sidebearing and anchor dependent glyph sets and setSidebearingValue clears baselines on success', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.currentGlyphName = 'A';
        editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        editor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        editor._sidebearingAffectedGlyphNames = new Set(['Aacute']);
        editor._lastLiveSidebearingRecomposeTargets = [
            { glyphName: 'Agrave', layerId: 'AGL1' }
        ];
        editor._lastLiveSidebearingWidthGlyphNames = new Set(['Adieresis']);
        editor._anchorAffectedGlyphNames = new Set(['Acircumflex']);
        editor._lastLiveAnchorRecomposeTargets = [
            { glyphName: 'Atilde', layerId: 'ATL1' }
        ];

        const abortNames = editor.getActiveTransactionAbortGlyphNames();
        expect(abortNames).toEqual(
            new Set([
                'A',
                'Aacute',
                'Agrave',
                'Adieresis',
                'Acircumflex',
                'Atilde'
            ])
        );

        // Verify setSidebearingValue clears live sidebearing session baselines even on success.
        const previousPatchSyncEngine = window.patchSyncEngine;
        const bridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };
        window.patchSyncEngine = bridge;

        const successEditor = Object.create(OutlineEditor.prototype);
        successEditor.currentGlyphName = 'A';
        successEditor._lastLiveSidebearingRecomposeTargets = [];
        successEditor._lastLiveSidebearingPreviewTargets = [];
        successEditor._lastLiveSidebearingAdvances = {};
        successEditor._liveSidebearingSessionStartWidths = {};
        successEditor._liveSidebearingSessionStartShapedAx = null;
        successEditor.glyphCanvas = {
            viewportManager: { panX: 100, panY: 20 },
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };
        successEditor.isEditingBackgroundDrawing = jest.fn(() => false);
        successEditor.isAutomaticComposedDrawing = jest.fn(() => false);
        successEditor.getCurrentDirectSidebearing = jest.fn(() => 50);
        successEditor.checkOutlineWriteAllowed = jest.fn(() => true);
        successEditor.getCurrentDrawingId = jest.fn(() => 'L1');
        successEditor.getSelectionScopeDrawingModel = jest.fn(() => ({
            clearEffectiveSidebearingKey: jest.fn()
        }));
        successEditor.applySidebearingDelta = jest.fn(() => {
            successEditor._liveSidebearingSessionStartWidths = { A: 500 };
            successEditor._liveSidebearingSessionStartShapedAx = [500];
            successEditor._lastLiveSidebearingAdvances = { A: 530 };
            return true;
        });
        successEditor.saveDrawingData = jest.fn();
        successEditor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
        successEditor.getActiveDrawingSourceTargets = jest.fn(() => ({
            activeDrawingId: 'L1',
            sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
        }));
        successEditor.getCommittedCompileMetadata = jest.fn(() => ({}));
        successEditor.syncCurrentExactDrawingDataFromModel = jest.fn();
        successEditor._syncCurrentGlyphToYDoc = jest.fn();

        try {
            expect(successEditor.setSidebearingValue('left', 80)).toBe(true);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).not.toHaveBeenCalled();
            expect(successEditor._liveSidebearingSessionStartWidths).toEqual(
                {}
            );
            expect(
                successEditor._liveSidebearingSessionStartShapedAx
            ).toBeNull();
            expect(successEditor._lastLiveSidebearingAdvances).toEqual({});
        } finally {
            window.patchSyncEngine = previousPatchSyncEngine;
        }
    });

    test('PM-387: _reconcilePendingRemoteDrawingFieldsBeforeDragSave clears deleted last anchor and guide when storedJson omits them', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.pendingRemoteRefreshAfterDrag = true;
        editor._dragType = 'point';

        const currentDrawingData = {
            width: 600,
            shapes: [rect(10, 0, 310, 300)],
            anchors: [{ name: 'top', x: 150, y: 700 }],
            guides: [{ pos: [0, 500, 0], name: 'mid' }]
        };
        const activeStoredDrawing = {
            width: 650,
            toJSON: () => ({
                width: 650,
                shapes: [rect(0, 0, 300, 300)]
                // anchors and guides omitted because collaborator deleted the last one
            })
        };

        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            currentDrawingData,
            activeStoredDrawing
        );

        expect(currentDrawingData.width).toBe(650);
        expect(currentDrawingData.anchors).toEqual([]);
        expect(currentDrawingData.guides).toEqual([]);
    });

    test('PM-389: anchor drag refusal in onMouseUp still runs finally cleanup after abortActiveDragTransaction increments generation', async () => {
        const previousPatchSyncEngine = window.patchSyncEngine;
        const bridge = {
            abortTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        window.patchSyncEngine = bridge;

        const clearLiveDragPreviewSpy = jest
            .spyOn(fontManager, 'clearLiveDragPreview')
            .mockImplementation(() => {});
        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const queueRefreshSpy = jest
            .spyOn(changeBridgeInit, 'queueCanvasRefreshFromCommittedModel')
            .mockResolvedValue(undefined);

        try {
            const refusalError = Object.assign(
                new Error('Anchor edit refused'),
                {
                    name: 'ReadOnlyFontError',
                    reason: 'read-only'
                }
            );
            const editor = Object.create(OutlineEditor.prototype);
            editor.active = true;
            editor.currentGlyphName = 'A';
            editor.isDraggingAnchor = true;
            editor._dragType = 'anchor';
            editor._hasMoved = true;
            editor._hasOpenDragTransaction = true;
            editor._dragTransactionGeneration = 7;
            editor._pointerReleaseGeneration = 0;
            editor._activeDragCommitPromise = null;
            editor.pendingRemoteRefreshAfterDrag = true;
            editor.selectedPoints = [];
            editor.selectedAnchors = [0];
            editor.selectedComponents = [];
            editor.selectedGuideHandle = null;
            editor._anchorPreviewGate = { isDirty: false };
            editor._outlinePreviewGate = { isDirty: false };
            editor._sidebearingAffectedGlyphNames = new Set();
            editor._anchorAffectedGlyphNames = new Set(['Aacute']);
            editor.glyphCanvas = {
                updatePropertyPanel: jest.fn(),
                render: jest.fn()
            };
            editor.getCurrentDrawingDataFromStack = jest.fn(() => ({
                shapes: []
            }));
            editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
            editor.cancelPendingDragMetricsUpdate = jest.fn();
            editor.drainLiveDragRefreshBeforeCommit = jest
                .fn()
                .mockResolvedValue(undefined);
            editor.saveDrawingData = jest.fn(() => {
                throw refusalError;
            });
            editor.syncCurrentExactDrawingDataFromModel = jest.fn();
            editor.resetLiveAnchorRefreshState = jest.fn();
            editor.resetLiveSidebearingRefreshState = jest.fn();

            expect(editor.draggingSomething).toBe(true);
            expect(editor.isDraggingAnchor).toBe(true);

            await editor.onMouseUp({});

            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(1);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
            expect(editor.isDraggingAnchor).toBe(false);
            expect(editor.draggingSomething).toBe(false);
            expect(editor._activeDragCommitPromise).toBeNull();
            expect(editor._dragType).toBeNull();
            expect(editor._hasMoved).toBe(false);
            expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
            expect(editor.pendingRemoteRefreshAfterDrag).toBe(false);
            expect(queueRefreshSpy).toHaveBeenCalledTimes(1);
        } finally {
            window.patchSyncEngine = previousPatchSyncEngine;
            clearLiveDragPreviewSpy.mockRestore();
            reportRefusedEditSpy.mockRestore();
            queueRefreshSpy.mockRestore();
        }
    });

    test('PM-389: sidebearing drag refusal in onMouseUp reverts session advances, clears preview and bbox anchor, and flushes deferred remote refresh', async () => {
        const previousPatchSyncEngine = window.patchSyncEngine;
        const bridge = {
            abortTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        window.patchSyncEngine = bridge;

        const clearLiveDragPreviewSpy = jest
            .spyOn(fontManager, 'clearLiveDragPreview')
            .mockImplementation(() => {});
        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const queueRefreshSpy = jest
            .spyOn(changeBridgeInit, 'queueCanvasRefreshFromCommittedModel')
            .mockResolvedValue(undefined);

        try {
            const refusalError = Object.assign(
                new Error('Sidebearing edit refused'),
                {
                    name: 'ReadOnlyFontError',
                    reason: 'read-only'
                }
            );
            const shapedGlyphs = [
                { ax: 560, explicitGlyphName: 'A' },
                { ax: 600, explicitGlyphName: 'B' }
            ];
            const intrinsicGlyphAdvances = new Map([
                ['A', 560],
                ['B', 600]
            ]);
            const textRunEditor = {
                shapedGlyphs,
                intrinsicGlyphAdvances,
                buildClusterMap: jest.fn(),
                updateCursorVisualPosition: jest.fn()
            };

            const editor = Object.create(OutlineEditor.prototype);
            editor.active = true;
            editor.currentGlyphName = 'A';
            editor.isDraggingSidebearing = true;
            editor._dragType = 'sidebearing';
            Object.defineProperty(editor, 'liveDragEditFunnel', {
                value: { clearQueued: jest.fn() },
                configurable: true
            });
            editor._keyboardPreviewCommitState = {
                kind: 'idle',
                sidebearingActive: false
            };
            editor._sidebearingPreviewGate = { reset: jest.fn() };
            editor._hasMoved = true;
            editor._hasOpenDragTransaction = true;
            editor._dragTransactionGeneration = 3;
            editor._pointerReleaseGeneration = 0;
            editor._activeDragCommitPromise = null;
            editor.pendingRemoteRefreshAfterDrag = true;
            editor.selectedPoints = [];
            editor.selectedAnchors = [];
            editor.selectedComponents = [];
            editor.selectedGuideHandle = null;
            editor._anchorPreviewGate = { isDirty: false };
            editor._outlinePreviewGate = { isDirty: false };
            editor._sidebearingAffectedGlyphNames = new Set(['A']);
            editor._anchorAffectedGlyphNames = new Set();
            editor._liveSidebearingSessionStartShapedAx = [500, 600];
            editor._pendingSidebearingBboxCenterAnchorScreen = { x: 10, y: 20 };
            editor.glyphCanvas = {
                textRunEditor,
                updatePropertyPanel: jest.fn(),
                render: jest.fn()
            };
            editor.flushSidebearingDragFrame = jest.fn();
            editor.getCurrentDrawingDataFromStack = jest.fn(() => ({
                shapes: []
            }));
            editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
            editor.cancelPendingDragMetricsUpdate = jest.fn();
            editor.drainLiveDragRefreshBeforeCommit = jest
                .fn()
                .mockResolvedValue(undefined);
            editor.refreshFinalSidebearingWorkerStateBeforeCommit = jest
                .fn()
                .mockRejectedValue(refusalError);
            editor.syncCurrentExactDrawingDataFromModel = jest.fn();
            editor.resetLiveAnchorRefreshState = jest.fn();

            const revertSpy = jest.spyOn(
                editor,
                'revertLiveSidebearingSessionAdvances'
            );
            const resetSidebearingSpy = jest.spyOn(
                editor,
                'resetLiveSidebearingRefreshState'
            );

            await editor.onMouseUp({});

            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(revertSpy).toHaveBeenCalledTimes(1);
            expect(shapedGlyphs[0].ax).toBe(500);
            expect(intrinsicGlyphAdvances.get('A')).toBe(500);
            expect(resetSidebearingSpy).toHaveBeenCalledWith({
                preservePendingBboxAnchor: false
            });
            expect(editor._pendingSidebearingBboxCenterAnchorScreen).toBeNull();
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
            expect(editor.isDraggingSidebearing).toBe(false);
            expect(editor.draggingSomething).toBe(false);
            expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
            expect(editor.pendingRemoteRefreshAfterDrag).toBe(false);
            expect(queueRefreshSpy).toHaveBeenCalledTimes(1);
        } finally {
            window.patchSyncEngine = previousPatchSyncEngine;
            clearLiveDragPreviewSpy.mockRestore();
            reportRefusedEditSpy.mockRestore();
            queueRefreshSpy.mockRestore();
        }
    });

    test('PM-389: cancelActivePointerDrag reverts live sidebearing session advances before resetting sidebearing refresh state', () => {
        const previousPatchSyncEngine = window.patchSyncEngine;
        const bridge = {
            abortTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        window.patchSyncEngine = bridge;

        const clearLiveDragPreviewSpy = jest
            .spyOn(fontManager, 'clearLiveDragPreview')
            .mockImplementation(() => {});

        try {
            const shapedGlyphs = [
                { ax: 540, explicitGlyphName: 'A' },
                { ax: 600, explicitGlyphName: 'B' }
            ];
            const intrinsicGlyphAdvances = new Map([
                ['A', 540],
                ['B', 600]
            ]);
            const textRunEditor = {
                shapedGlyphs,
                intrinsicGlyphAdvances,
                buildClusterMap: jest.fn(),
                updateCursorVisualPosition: jest.fn()
            };

            const editor = Object.create(OutlineEditor.prototype);
            editor.active = true;
            editor.currentGlyphName = 'A';
            editor.isDraggingSidebearing = true;
            editor._dragType = 'sidebearing';
            Object.defineProperty(editor, 'liveDragEditFunnel', {
                value: { clearQueued: jest.fn() },
                configurable: true
            });
            editor._keyboardPreviewCommitState = {
                kind: 'idle',
                sidebearingActive: false
            };
            editor._sidebearingPreviewGate = { reset: jest.fn() };
            editor._hasMoved = true;
            editor._hasOpenDragTransaction = true;
            editor._dragTransactionGeneration = 2;
            editor._pointerReleaseGeneration = 0;
            editor._liveSidebearingSessionStartShapedAx = [500, 600];
            editor._pendingSidebearingBboxCenterAnchorScreen = { x: 10, y: 20 };
            editor.pendingRemoteRefreshAfterDrag = false;
            editor.glyphCanvas = { textRunEditor };
            editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
            editor.cancelPendingDragMetricsUpdate = jest.fn();
            editor.resetLiveOutlineRefreshState = jest.fn();
            editor.resetLiveAnchorRefreshState = jest.fn();
            editor.syncCurrentExactDrawingDataFromModel = jest.fn();

            const revertSpy = jest.spyOn(
                editor,
                'revertLiveSidebearingSessionAdvances'
            );

            editor.cancelActivePointerDrag();

            expect(revertSpy).toHaveBeenCalledTimes(1);
            expect(shapedGlyphs[0].ax).toBe(500);
            expect(intrinsicGlyphAdvances.get('A')).toBe(500);
            expect(editor._liveSidebearingSessionStartShapedAx).toBeNull();
            expect(editor.isDraggingSidebearing).toBe(false);
            expect(editor.draggingSomething).toBe(false);
            expect(clearLiveDragPreviewSpy).toHaveBeenCalledTimes(1);
        } finally {
            window.patchSyncEngine = previousPatchSyncEngine;
            clearLiveDragPreviewSpy.mockRestore();
        }
    });

    test('PM-390: requestExitGlyphEditMode() awaits flushPendingKeyboardPreviewCommit() before exiting edit mode', async () => {
        const order = [];
        let resolveFlush;
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor._hasOpenDragTransaction = false;
        editor.hasPendingKeyboardPreviewCommit = jest.fn(() => true);
        editor.flushPendingKeyboardPreviewCommit = jest.fn(
            () =>
                new Promise((resolve) => {
                    order.push('flush-start');
                    resolveFlush = () => {
                        order.push('flush-end');
                        resolve();
                    };
                })
        );
        editor.escapeState = { peek: jest.fn(() => null) };
        editor.isEditingComponent = jest.fn(() => false);
        editor.finalizePendingCommandPathEdit = jest.fn();
        editor.glyphCanvas = {
            axesManager: { isLoopAnimating: false },
            exitGlyphEditMode: jest.fn(() => {
                order.push('exit-edit-mode');
            })
        };

        const exitPromise = editor.requestExitGlyphEditMode();
        expect(order).toEqual(['flush-start']);
        expect(editor.glyphCanvas.exitGlyphEditMode).not.toHaveBeenCalled();

        resolveFlush();
        await exitPromise;

        expect(order).toEqual(['flush-start', 'flush-end', 'exit-edit-mode']);
        expect(editor.flushPendingKeyboardPreviewCommit).toHaveBeenCalledTimes(
            1
        );
        expect(editor.glyphCanvas.exitGlyphEditMode).toHaveBeenCalledTimes(1);
    });

    test('PM-390: exitComponentEditing() commits pending keyboard preview before popping the glyph stack', async () => {
        const order = [];
        const editor = Object.create(OutlineEditor.prototype);
        editor._hasOpenDragTransaction = false;
        editor._keyboardPreviewCommitState = {
            kind: 'pending',
            commit: { preMoveDesc: 'Move node' },
            guard: null,
            sidebearingActive: false,
            refreshAfterCommit: false
        };
        editor.isEditingComponent = jest.fn(() => true);
        editor.getComponentDepth = jest.fn(() => 1);
        editor.flushPendingKeyboardPreviewCommit = jest.fn(async () => {
            order.push('flush-preview');
            editor._keyboardPreviewCommitState = {
                kind: 'idle',
                guard: null,
                sidebearingActive: false
            };
        });
        editor.saveCurrentDrawingSelectionState = jest.fn(() => {
            order.push('save-selection');
        });
        editor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'Aacute' },
            { glyphName: 'A', componentIndex: 0 }
        ]);
        editor.getRootDrawingStackToken = jest.fn(() => 'L1');
        editor.buildGlyphStack = jest.fn(() => {
            order.push('pop-stack');
        });
        editor.getCurrentDrawingId = jest.fn(() => 'L1');
        editor.clearAllSelections = jest.fn();
        editor.restoreCurrentDrawingSelectionState = jest.fn();
        editor.refreshComponentStackUI = jest.fn();
        editor.glyphCanvas = {
            getCurrentGlyphName: jest.fn(() => 'Aacute')
        };

        const exited = await editor.exitComponentEditing();

        expect(exited).toBe(true);
        expect(order).toEqual(['flush-preview', 'save-selection', 'pop-stack']);
        expect(editor.flushPendingKeyboardPreviewCommit).toHaveBeenCalledTimes(
            1
        );
    });

    test('PM-390: clearState() cancels pending keyboard preview timer and resets non-idle commit state to idle', () => {
        const editor = Object.create(OutlineEditor.prototype);
        const cancelPendingCommit = jest.fn();
        Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
            value: {
                cancelPendingCommit,
                hasPendingWork: jest.fn(() => false),
                flushPendingCommit: jest.fn(async () => {}),
                clearQueued: jest.fn()
            },
            configurable: true
        });
        Object.defineProperty(editor, 'liveDragEditFunnel', {
            value: { clearQueued: jest.fn() },
            configurable: true
        });
        editor._hasOpenDragTransaction = false;
        editor._keyboardPreviewCommitState = {
            kind: 'pending',
            commit: { preMoveDesc: 'Move node' },
            guard: null,
            sidebearingActive: false,
            refreshAfterCommit: false
        };
        editor.cancelPendingDragMetricsUpdate = jest.fn();
        editor.resetLiveOutlineRefreshState = jest.fn();
        editor.resetLiveAnchorRefreshState = jest.fn();
        editor.resetLiveSidebearingRefreshState = jest.fn();
        editor.resetInteractionState = jest.fn();
        editor.resetMarqueeSelection = jest.fn();
        editor.notifyEditToolsChanged = jest.fn();
        const finishSpy = jest.spyOn(editor, 'finishKeyboardPreviewCommit');

        editor.clearState();

        expect(cancelPendingCommit).toHaveBeenCalledTimes(1);
        expect(finishSpy).toHaveBeenCalledWith({ discardPending: true });
        expect(editor._keyboardPreviewCommitState.kind).toBe('idle');
    });

    test('PM-391: runKeyboardPreviewCommitTransaction() always calls finishKeyboardPreviewCommit({ discardPending: true }), aborts if open, and reverts sidebearing advances when endTransaction() throws', () => {
        const prevBridge = window.patchSyncEngine;
        const refusalErr = new Error('Edit refused by read-only room');
        refusalErr.name = 'ReadOnlyFontError';
        refusalErr.reason = 'read-only';
        const bridge = {
            inTransaction: true,
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(() => {
                throw refusalErr;
            }),
            abortTransaction: jest.fn(() => {
                bridge.inTransaction = false;
            })
        };
        window.patchSyncEngine = bridge;

        try {
            const editor = Object.create(OutlineEditor.prototype);
            editor.currentGlyphName = 'A';
            editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
            editor.getActiveDrawingSourceTargets = jest.fn(() => ({
                activeDrawingId: 'L1',
                sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
            }));
            editor.verifyPreviewEditCommitted = jest.fn();
            editor.revertLiveSidebearingSessionAdvances = jest.fn(() => true);
            editor.finishKeyboardPreviewCommit = jest.fn();

            expect(() =>
                editor.runKeyboardPreviewCommitTransaction(
                    'keyboard-sidebearing',
                    'debounced-commit',
                    (markWrote) => {
                        markWrote();
                    }
                )
            ).toThrow(refusalErr);

            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(editor.verifyPreviewEditCommitted).not.toHaveBeenCalled();
            expect(
                editor.revertLiveSidebearingSessionAdvances
            ).toHaveBeenCalledTimes(1);
            expect(editor.finishKeyboardPreviewCommit).toHaveBeenCalledTimes(1);
            expect(editor.finishKeyboardPreviewCommit).toHaveBeenCalledWith({
                discardPending: true
            });
        } finally {
            window.patchSyncEngine = prevBridge;
        }
    });

    test('PM-391: commitPendingKeyboardPreviewCommit() settles commitPromise after finish() and handles refusal errors without wedging state', async () => {
        const prevBridge = window.patchSyncEngine;
        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        try {
            // 1) Ordering: commitPromise resolves only after finishKeyboardPreviewCommit() runs.
            const events = [];
            window.patchSyncEngine = {
                inTransaction: false,
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(() => {
                    events.push('endTransaction');
                }),
                abortTransaction: jest.fn()
            };
            const okEditor = Object.create(OutlineEditor.prototype);
            okEditor._keyboardPreviewCommitState = {
                kind: 'pending',
                commit: { preMoveDesc: 'Move node' },
                guard: null,
                sidebearingActive: false,
                refreshAfterCommit: false
            };
            okEditor.getCommittedKeyboardSelectionChangeSource = jest.fn(
                () => 'keyboard-outline'
            );
            okEditor.saveDrawingData = jest.fn(async () => {});
            okEditor.writeKeyboardPreviewCommit = jest.fn(() => {
                events.push('write');
            });
            okEditor.verifyPreviewEditCommitted = jest.fn();
            const origFinish =
                OutlineEditor.prototype.finishKeyboardPreviewCommit;
            okEditor.finishKeyboardPreviewCommit = jest.fn(function (opts) {
                events.push('finish');
                return origFinish.call(this, opts);
            });

            const commitTask = okEditor.commitPendingKeyboardPreviewCommit();
            const inFlightPromise =
                okEditor._keyboardPreviewCommitState.inFlight;
            const waiter = inFlightPromise.then(() => {
                events.push(
                    `waiter:${okEditor._keyboardPreviewCommitState.kind}`
                );
            });
            await Promise.all([commitTask, waiter]);

            expect(events).toEqual([
                'write',
                'endTransaction',
                'finish',
                'waiter:idle'
            ]);
            expect(okEditor._keyboardPreviewCommitState.kind).toBe('idle');

            // 2) Refusal error: caught cleanly, rolls back sidebearing advances, resyncs, reports refusal, and returns to idle.
            const refusalErr = new Error('Station edit refused');
            window.patchSyncEngine = {
                inTransaction: true,
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(() => {
                    throw refusalErr;
                }),
                abortTransaction: jest.fn()
            };
            const errEditor = Object.create(OutlineEditor.prototype);
            errEditor.currentGlyphName = 'A';
            errEditor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
            errEditor.getActiveDrawingSourceTargets = jest.fn(() => ({
                activeDrawingId: 'L1',
                sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
            }));
            errEditor._keyboardPreviewCommitState = {
                kind: 'pending',
                commit: { preMoveDesc: 'Adjust sidebearing' },
                guard: null,
                sidebearingActive: true,
                refreshAfterCommit: false
            };
            errEditor.getCommittedKeyboardSelectionChangeSource = jest.fn(
                () => 'keyboard-sidebearing'
            );
            errEditor.refreshFinalSidebearingWorkerStateBeforeCommit = jest.fn(
                async () => {}
            );
            errEditor.saveDrawingData = jest.fn(async () => {});
            errEditor.writeKeyboardPreviewCommit = jest.fn();
            errEditor.verifyPreviewEditCommitted = jest.fn();
            errEditor.revertLiveSidebearingSessionAdvances = jest.fn(
                () => true
            );
            errEditor.syncCurrentExactDrawingDataFromModel = jest.fn();
            errEditor.glyphCanvas = {
                updatePropertyPanel: jest.fn(),
                render: jest.fn()
            };

            await expect(
                errEditor.commitPendingKeyboardPreviewCommit()
            ).resolves.toBeUndefined();

            expect(errEditor._keyboardPreviewCommitState.kind).toBe('idle');
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalErr);
            expect(
                errEditor.revertLiveSidebearingSessionAdvances
            ).toHaveBeenCalled();
            expect(
                errEditor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(1);
            expect(
                errEditor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(errEditor.glyphCanvas.render).toHaveBeenCalledTimes(1);
        } finally {
            window.patchSyncEngine = prevBridge;
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('PM-391: commitPendingKeyboardPreviewNow() catches refusal errors during beforeGlyphModelRebuild and returns false after rollback/resync/report', () => {
        const prevBridge = window.patchSyncEngine;
        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        const refusalErr = new Error('Read-only room');
        refusalErr.name = 'ReadOnlyFontError';
        refusalErr.reason = 'read-only';

        window.patchSyncEngine = {
            inTransaction: false,
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };

        try {
            const editor = Object.create(OutlineEditor.prototype);
            editor.currentGlyphName = 'A';
            editor._keyboardPreviewCommitState = {
                kind: 'pending',
                commit: { preMoveDesc: 'Move node' },
                guard: null,
                sidebearingActive: false,
                refreshAfterCommit: false
            };
            Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
                value: {
                    cancelPendingCommit: jest.fn()
                },
                configurable: true
            });
            editor.glyphModelRebuildTouchesEdit = jest.fn(() => true);
            editor.getCommittedKeyboardSelectionChangeSource = jest.fn(
                () => 'keyboard-outline'
            );
            editor.saveDrawingData = jest.fn(async () => {});
            editor.writeKeyboardPreviewCommit = jest.fn(() => {
                throw refusalErr;
            });
            editor.syncCurrentExactDrawingDataFromModel = jest.fn();
            editor.glyphCanvas = {
                updatePropertyPanel: jest.fn(),
                render: jest.fn()
            };

            // Must not throw out of beforeGlyphModelRebuild (which would abort incoming remote model rebuilds).
            expect(() =>
                editor.beforeGlyphModelRebuild({
                    cause: 'remote-apply',
                    glyphs: ['A']
                })
            ).not.toThrow();

            expect(editor._keyboardPreviewCommitState.kind).toBe('idle');
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalErr);
            expect(
                editor.syncCurrentExactDrawingDataFromModel
            ).toHaveBeenCalledTimes(1);
            expect(
                editor.glyphCanvas.updatePropertyPanel
            ).toHaveBeenCalledTimes(1);
            expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
        } finally {
            window.patchSyncEngine = prevBridge;
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('PM-392: runKeyboardPreviewCommitTransaction() opens a bridge transaction for keyboard-outline and keyboard-anchor so refusals roll back model before resync', async () => {
        const prevBridge = window.patchSyncEngine;
        const reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});

        try {
            for (const changeSource of [
                'keyboard-outline',
                'keyboard-anchor'
            ]) {
                const order = [];
                const refusalErr = new Error(
                    `Refused ${changeSource} in read-only room`
                );
                refusalErr.name = 'ReadOnlyFontError';
                refusalErr.reason = 'read-only';

                const bridge = {
                    inTransaction: false,
                    beginTransaction: jest.fn(() => {
                        bridge.inTransaction = true;
                        order.push('beginTransaction');
                    }),
                    endTransaction: jest.fn(() => {
                        bridge.inTransaction = false;
                        order.push('endTransaction');
                    }),
                    abortTransaction: jest.fn(() => {
                        bridge.inTransaction = false;
                        order.push('abortTransaction');
                    })
                };
                window.patchSyncEngine = bridge;

                const editor = Object.create(OutlineEditor.prototype);
                editor.currentGlyphName = 'A';
                editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
                editor.getActiveDrawingSourceTargets = jest.fn(() => ({
                    activeDrawingId: 'L1',
                    sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
                }));
                editor._keyboardPreviewCommitState = {
                    kind: 'pending',
                    commit: { preMoveDesc: 'Move selection' },
                    guard: null,
                    sidebearingActive: false,
                    refreshAfterCommit: false
                };
                editor.getCommittedKeyboardSelectionChangeSource = jest.fn(
                    () => changeSource
                );
                editor.saveDrawingData = jest.fn(async () => {
                    order.push('saveDrawingData');
                });
                editor.writeKeyboardPreviewCommit = jest.fn(() => {
                    order.push('writeKeyboardPreviewCommit');
                    throw refusalErr;
                });
                editor.verifyPreviewEditCommitted = jest.fn();
                editor.syncCurrentExactDrawingDataFromModel = jest.fn(() => {
                    order.push('syncCurrentExactDrawingDataFromModel');
                });
                editor.glyphCanvas = {
                    updatePropertyPanel: jest.fn(),
                    render: jest.fn()
                };

                await expect(
                    editor.commitPendingKeyboardPreviewCommit()
                ).resolves.toBeUndefined();

                expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
                expect(bridge.beginTransaction).toHaveBeenCalledWith(
                    'Arrow key',
                    null,
                    {
                        compileChangeSource: changeSource,
                        compileEditType: null
                    }
                );
                expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
                expect(bridge.abortTransaction).toHaveBeenCalledWith({
                    restoreModel: true,
                    glyphNames: new Set(['A'])
                });
                expect(bridge.endTransaction).not.toHaveBeenCalled();
                expect(order).toEqual([
                    'beginTransaction',
                    'saveDrawingData',
                    'writeKeyboardPreviewCommit',
                    'abortTransaction',
                    'syncCurrentExactDrawingDataFromModel'
                ]);
                expect(editor._keyboardPreviewCommitState.kind).toBe('idle');
                expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalErr);
            }
        } finally {
            window.patchSyncEngine = prevBridge;
            reportRefusedEditSpy.mockRestore();
        }
    });

    test('PM-393: syncEditorDrawingIntoModelForRecomposition() reconciles pending remote drawing fields before syncing editor data into the model', () => {
        const remoteShapes = [
            {
                nodes: [
                    { x: 10, y: 20, nodetype: 'Line' },
                    { x: 110, y: 20, nodetype: 'Line' },
                    { x: 110, y: 220, nodetype: 'Line' }
                ],
                closed: true
            }
        ];
        const remoteGuides = [{ pos: { x: 50, y: 0, angle: 90 }, name: 'g1' }];
        const remoteAnchors = [{ name: 'bottom', x: 120, y: 0 }];

        let syncedPayload = null;
        const drawingModel = {
            width: 750,
            toJSON: () => ({
                width: 750,
                shapes: remoteShapes,
                anchors: remoteAnchors,
                guides: remoteGuides
            }),
            invalidateShapeCache: jest.fn(),
            syncFromEditorDrawingData: jest.fn((payload) => {
                syncedPayload = payload;
            })
        };

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: {
                    findGlyph: (name) =>
                        name === 'A'
                            ? {
                                  findDrawingById: (id) =>
                                      id === 'L1' ? drawingModel : null
                              }
                            : null
                }
            });

        try {
            // 1) Anchor drag: preserves remote shapes, width, and guides while keeping dragged anchors.
            const editor = Object.create(OutlineEditor.prototype);
            editor.pendingRemoteRefreshAfterDrag = true;
            editor._dragType = 'anchor';
            const draggedAnchors = [{ name: 'top', x: 300, y: 700 }];
            const anchorDragDrawing = {
                width: 500,
                shapes: [
                    { nodes: [{ x: 0, y: 0, nodetype: 'Line' }], closed: true }
                ],
                anchors: draggedAnchors,
                guides: []
            };

            editor.syncEditorDrawingIntoModelForRecomposition(
                'A',
                'L1',
                anchorDragDrawing
            );

            expect(
                drawingModel.syncFromEditorDrawingData
            ).toHaveBeenCalledTimes(1);
            expect(syncedPayload.width).toBe(750);
            expect(syncedPayload.shapes).toEqual(remoteShapes);
            expect(anchorDragDrawing.guides).toEqual(remoteGuides);
            expect(syncedPayload.guides).toBeUndefined();
            expect(syncedPayload.anchors).toEqual(draggedAnchors);

            // 2) Sidebearing drag: preserves remote anchors and guides while keeping dragged width.
            drawingModel.syncFromEditorDrawingData.mockClear();
            syncedPayload = null;
            editor._dragType = 'sidebearing';
            const sidebearingDragDrawing = {
                width: 620,
                shapes: remoteShapes,
                anchors: [{ name: 'stale', x: 1, y: 2 }],
                guides: []
            };

            editor.syncEditorDrawingIntoModelForRecomposition(
                'A',
                'L1',
                sidebearingDragDrawing
            );

            expect(
                drawingModel.syncFromEditorDrawingData
            ).toHaveBeenCalledTimes(1);
            expect(syncedPayload.width).toBe(620);
            expect(syncedPayload.anchors).toEqual(remoteAnchors);
            expect(sidebearingDragDrawing.guides).toEqual(remoteGuides);
            expect(syncedPayload.guides).toBeUndefined();
        } finally {
            currentFontSpy.mockRestore();
        }
    });

    test('PM-394: commitPendingKeyboardPreviewCommit() aborts open transaction and skips write if clearState() runs during await refreshFinalSidebearingWorkerStateBeforeCommit()', async () => {
        const prevBridge = window.patchSyncEngine;
        const bridge = {
            inTransaction: false,
            beginTransaction: jest.fn(() => {
                bridge.inTransaction = true;
            }),
            endTransaction: jest.fn(() => {
                bridge.inTransaction = false;
            }),
            abortTransaction: jest.fn(() => {
                bridge.inTransaction = false;
            })
        };
        window.patchSyncEngine = bridge;

        try {
            let resolveRefresh;
            const refreshPromise = new Promise((resolve) => {
                resolveRefresh = resolve;
            });

            const editor = Object.create(OutlineEditor.prototype);
            editor.currentGlyphName = 'A';
            editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
            editor.getActiveDrawingSourceTargets = jest.fn(() => ({
                activeDrawingId: 'L1',
                sourceTargets: [{ glyphName: 'A', layerId: 'L1' }]
            }));
            Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
                value: {
                    cancelPendingCommit: jest.fn(),
                    hasPendingWork: jest.fn(() => false),
                    flushPendingCommit: jest.fn(async () => {}),
                    clearQueued: jest.fn()
                },
                configurable: true
            });
            Object.defineProperty(editor, 'liveDragEditFunnel', {
                value: { clearQueued: jest.fn() },
                configurable: true
            });
            editor._hasOpenDragTransaction = false;
            editor._keyboardPreviewCommitState = {
                kind: 'pending',
                commit: { preMoveDesc: 'Adjust sidebearing' },
                guard: { glyphName: 'A', drawingId: 'L1' },
                sidebearingActive: true,
                refreshAfterCommit: false
            };
            editor.getCommittedKeyboardSelectionChangeSource = jest.fn(
                () => 'keyboard-sidebearing'
            );
            editor.refreshFinalSidebearingWorkerStateBeforeCommit = jest.fn(
                () => refreshPromise
            );
            editor.previewEditConflicts = jest.fn(() => false);
            editor.saveDrawingData = jest.fn(async () => {});
            editor.writeKeyboardPreviewCommit = jest.fn();
            editor.verifyPreviewEditCommitted = jest.fn();
            editor.revertLiveSidebearingSessionAdvances = jest.fn(() => true);
            editor.cancelPendingDragMetricsUpdate = jest.fn();
            editor.resetLiveOutlineRefreshState = jest.fn();
            editor.resetLiveAnchorRefreshState = jest.fn();
            editor.resetLiveSidebearingRefreshState = jest.fn();
            editor.resetInteractionState = jest.fn();
            editor.resetMarqueeSelection = jest.fn();
            editor.notifyEditToolsChanged = jest.fn();

            const commitTask = editor.commitPendingKeyboardPreviewCommit();
            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(editor._keyboardPreviewCommitState.kind).toBe('committing');

            // Simulate clearState() racing while the sidebearing worker refresh is in flight.
            editor.clearState();
            expect(editor._keyboardPreviewCommitState.kind).toBe('idle');

            resolveRefresh();
            await commitTask;

            expect(editor.saveDrawingData).not.toHaveBeenCalled();
            expect(editor.writeKeyboardPreviewCommit).not.toHaveBeenCalled();
            expect(editor.previewEditConflicts).not.toHaveBeenCalled();
            expect(bridge.endTransaction).not.toHaveBeenCalled();
            expect(bridge.abortTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.abortTransaction).toHaveBeenCalledWith({
                restoreModel: true,
                glyphNames: new Set(['A'])
            });
            expect(
                editor.revertLiveSidebearingSessionAdvances
            ).toHaveBeenCalledTimes(1);
            expect(editor._keyboardPreviewCommitState.kind).toBe('idle');
        } finally {
            window.patchSyncEngine = prevBridge;
        }
    });

    test('PM-395: enterComponentEditing() flushes pending keyboard preview commit before mutating stack and aborts if inactive or component disappeared', async () => {
        // Case 1: flushes pending commit before mutating selections/glyphStack/currentGlyphName/selectedDrawingId, then enters component.
        const order = [];
        let resolveFlush;
        const flushPromise = new Promise((resolve) => {
            resolveFlush = resolve;
        });

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.glyphStack = 'adieresis@L1';
        editor.currentGlyphName = 'adieresis';
        editor.selectedDrawingId = 'L1';
        editor.drawingData = {
            id: 'L1',
            width: 500,
            shapes: [
                {
                    reference: 'a',
                    transform: [1, 0, 0, 1, 0, 0],
                    layerData: { id: 'L1', width: 500, shapes: [] }
                }
            ]
        };
        editor.hasPendingKeyboardPreviewCommit = jest.fn(() => true);
        editor.flushPendingKeyboardPreviewCommit = jest.fn(async () => {
            order.push('flush:start');
            await flushPromise;
            order.push('flush:end');
        });
        editor.getCurrentDrawingDataFromStack = jest.fn(
            () => editor.drawingData
        );
        editor.saveCurrentDrawingSelectionState = jest.fn(() => {
            order.push('saveSelection');
        });
        editor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'adieresis', layerId: 'L1' }
        ]);
        editor.clearAllSelections = jest.fn(() => {
            order.push('clearSelections');
        });
        editor.getComponentDepth = jest.fn(() => 0);
        editor.getRootDrawingStackToken = jest.fn(() => 'L1');
        editor.buildGlyphStack = jest.fn(() => {
            order.push('buildGlyphStack');
            editor.glyphStack = 'adieresis@L1/0:a@L1';
        });
        editor.getCurrentDrawingId = jest.fn(() => 'L1');
        editor.fetchDrawingData = jest.fn(async () => {
            order.push('fetchDrawingData');
        });
        editor.restoreCurrentDrawingSelectionState = jest.fn();
        editor.refreshComponentStackUI = jest.fn();
        editor.glyphCanvas = {
            getCurrentGlyphName: jest.fn(() => 'adieresis')
        };

        const enterTask = editor.enterComponentEditing(0, true);
        // While flush is in flight, nothing on the editor stack/selection has been mutated.
        expect(order).toEqual(['flush:start']);
        expect(editor.glyphStack).toBe('adieresis@L1');
        expect(editor.currentGlyphName).toBe('adieresis');
        expect(editor.clearAllSelections).not.toHaveBeenCalled();

        resolveFlush();
        await enterTask;

        expect(order).toEqual([
            'flush:start',
            'flush:end',
            'saveSelection',
            'clearSelections',
            'buildGlyphStack',
            'fetchDrawingData'
        ]);
        expect(editor.currentGlyphName).toBe('a');
        expect(editor.glyphStack).toBe('adieresis@L1/0:a@L1');

        // Case 2: if editor becomes inactive during flush, abort without mutating stack.
        const inactiveEditor = Object.create(OutlineEditor.prototype);
        inactiveEditor.active = true;
        inactiveEditor.glyphStack = 'adieresis@L1';
        inactiveEditor.currentGlyphName = 'adieresis';
        inactiveEditor.selectedDrawingId = 'L1';
        inactiveEditor.drawingData = {
            id: 'L1',
            shapes: [{ reference: 'a', transform: [1, 0, 0, 1, 0, 0] }]
        };
        inactiveEditor.hasPendingKeyboardPreviewCommit = jest.fn(() => true);
        inactiveEditor.flushPendingKeyboardPreviewCommit = jest.fn(async () => {
            inactiveEditor.active = false;
        });
        inactiveEditor.saveCurrentDrawingSelectionState = jest.fn();
        inactiveEditor.buildGlyphStack = jest.fn();

        await inactiveEditor.enterComponentEditing(0, true);
        expect(
            inactiveEditor.saveCurrentDrawingSelectionState
        ).not.toHaveBeenCalled();
        expect(inactiveEditor.buildGlyphStack).not.toHaveBeenCalled();
        expect(inactiveEditor.currentGlyphName).toBe('adieresis');

        // Case 3: if component at componentIndex is no longer a component after flush, abort cleanly.
        const decomposedEditor = Object.create(OutlineEditor.prototype);
        decomposedEditor.active = true;
        decomposedEditor.glyphStack = 'adieresis@L1';
        decomposedEditor.currentGlyphName = 'adieresis';
        decomposedEditor.selectedDrawingId = 'L1';
        decomposedEditor.drawingData = {
            id: 'L1',
            shapes: [{ reference: 'a', transform: [1, 0, 0, 1, 0, 0] }]
        };
        decomposedEditor.hasPendingKeyboardPreviewCommit = jest.fn(() => true);
        decomposedEditor.flushPendingKeyboardPreviewCommit = jest.fn(
            async () => {
                decomposedEditor.drawingData = {
                    id: 'L1',
                    shapes: [{ Path: { nodes: [], closed: true } }]
                };
            }
        );
        decomposedEditor.getCurrentDrawingDataFromStack = jest.fn(
            () => decomposedEditor.drawingData
        );
        decomposedEditor.saveCurrentDrawingSelectionState = jest.fn();
        decomposedEditor.buildGlyphStack = jest.fn();

        await decomposedEditor.enterComponentEditing(0, true);
        expect(
            decomposedEditor.saveCurrentDrawingSelectionState
        ).not.toHaveBeenCalled();
        expect(decomposedEditor.buildGlyphStack).not.toHaveBeenCalled();
        expect(decomposedEditor.currentGlyphName).toBe('adieresis');
    });

    test('PM-395: TextRunEditor.selectGlyphByIndex() flushes pending keyboard preview commit before exiting component editing or emitting glyphselected', async () => {
        const { TextRunEditor } = require('../js/glyph-canvas/textrun');
        const prevGlyphCanvas = window.glyphCanvas;
        const order = [];
        let resolveFlush;
        const flushPromise = new Promise((resolve) => {
            resolveFlush = resolve;
        });

        window.glyphCanvas = {
            outlineEditor: {
                active: true,
                hasPendingKeyboardPreviewCommit: jest.fn(() => true),
                flushPendingKeyboardPreviewCommit: jest.fn(async () => {
                    order.push('flush:start');
                    await flushPromise;
                    order.push('flush:end');
                })
            }
        };

        try {
            const textRun = Object.create(TextRunEditor.prototype);
            textRun.selectedGlyphIndex = 0;
            textRun.shapedGlyphs = [{ cl: 0 }, { cl: 1 }];
            textRun.cursorPosition = 0;
            textRun.clearSelection = jest.fn(() => {
                order.push('clearSelection');
            });
            textRun.updateCursorVisualPosition = jest.fn();
            textRun.call = jest.fn((eventName) => {
                order.push(`call:${eventName}`);
            });

            const selectTask = textRun.selectGlyphByIndex(1, true);
            expect(order).toEqual(['flush:start']);
            expect(textRun.selectedGlyphIndex).toBe(0);

            resolveFlush();
            await selectTask;

            expect(order).toEqual([
                'flush:start',
                'flush:end',
                'call:exitcomponentediting',
                'clearSelection',
                'call:glyphselected'
            ]);
            expect(textRun.selectedGlyphIndex).toBe(1);
        } finally {
            window.glyphCanvas = prevGlyphCanvas;
        }
    });

    test('PM-396: _syncCurrentGlyphToYDoc() reconciles remote width/shapes/anchors before syncFromEditorDrawingData on drawing-guide drag', () => {
        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = {
            assertLocalWriteAllowed: jest.fn(),
            syncDrawingSnapshotsFromJson: jest.fn()
        };

        const remoteShapes = [
            { Path: { nodes: [[50, 60, 'Line']], closed: true } }
        ];
        const remoteAnchors = [{ name: 'top', x: 240, y: 680 }];
        const draggedGuides = [{ pos: { x: 100, y: 200, angle: 0 } }];
        let syncedPayload = null;

        const drawingModel = {
            width: 640,
            toJSON: () => ({
                id: 'L1',
                master: { type: 'DefaultForMaster', master: 'M1' },
                width: 640,
                shapes: remoteShapes,
                anchors: remoteAnchors,
                guides: [{ pos: { x: 10, y: 20, angle: 0 } }]
            }),
            syncFromEditorDrawingData: jest.fn((payload) => {
                syncedPayload = payload;
            })
        };

        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: {
                    findGlyph: (name) =>
                        name === 'A'
                            ? {
                                  findDrawingById: (id) =>
                                      id === 'L1' ? drawingModel : null
                              }
                            : null,
                    invalidateLayoutCachesForGlyphs: jest.fn()
                },
                babelfontData: {
                    glyphs: [{ name: 'A', layers: [{ id: 'L1' }] }]
                }
            });

        try {
            const editor = Object.create(OutlineEditor.prototype);
            editor.pendingRemoteRefreshAfterDrag = true;
            editor._dragType = 'guide';
            editor.selectedDrawingId = 'L1';
            editor.selectedPoints = [];
            editor.selectedAnchors = [];
            editor.selectedComponents = [];
            editor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'A', layerId: 'L1' }
            ]);
            editor.getCurrentDrawingId = jest.fn(() => 'L1');
            editor.getCurrentSelectionEditKinds = jest.fn(() => new Set());
            editor.getAuthoritativeOptionalDrawingFields = jest.fn(
                () => new Set()
            );
            const cachedDrawing = {
                id: 'L1',
                width: 500,
                shapes: [{ Path: { nodes: [[0, 0, 'Line']], closed: true } }],
                anchors: [{ name: 'stale', x: 1, y: 2 }],
                guides: draggedGuides
            };
            editor.getCurrentDrawingDataFromStack = jest.fn(
                () => cachedDrawing
            );

            editor._syncCurrentGlyphToYDoc('Move guide');

            expect(
                drawingModel.syncFromEditorDrawingData
            ).toHaveBeenCalledTimes(1);
            expect(syncedPayload.width).toBe(640);
            expect(syncedPayload.shapes).toEqual(remoteShapes);
            expect(syncedPayload.anchors).toEqual(remoteAnchors);
            expect(syncedPayload.guides).toEqual(draggedGuides);
        } finally {
            currentFontSpy.mockRestore();
            window.patchSyncEngine = prevBridge;
        }
    });

    test('PM-396: _reconcilePendingRemoteDrawingFieldsBeforeDragSave handles guide drag, single-category transform drags, and omitted storedJson.shapes', () => {
        // 1) Guide drag where collaborator deleted the last shape (storedJson.shapes omitted)
        const editor = Object.create(OutlineEditor.prototype);
        editor.pendingRemoteRefreshAfterDrag = true;
        editor._dragType = 'guide';
        editor.selectedPoints = [];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];

        const guideDrawing = {
            id: 'L1',
            width: 500,
            shapes: [{ Path: { nodes: [[0, 0, 'Line']], closed: true } }],
            anchors: [{ name: 'stale', x: 1, y: 2 }],
            guides: [{ pos: { x: 80, y: 0, angle: 90 } }]
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            guideDrawing,
            {
                width: 610,
                toJSON: () => ({
                    id: 'L1',
                    width: 610,
                    // shapes omitted because collaborator deleted the last shape
                    anchors: [{ name: 'remote', x: 300, y: 700 }],
                    guides: [{ pos: { x: 10, y: 0, angle: 90 } }]
                })
            }
        );
        expect(guideDrawing.width).toBe(610);
        expect(guideDrawing.shapes).toEqual([]);
        expect(guideDrawing.anchors).toEqual([
            { name: 'remote', x: 300, y: 700 }
        ]);
        expect(guideDrawing.guides).toEqual([
            { pos: { x: 80, y: 0, angle: 90 } }
        ]);

        // 2) Points-only transform drag (selectedAnchors empty): reconciles remote anchors, keeps transformed shapes.
        editor._dragType = 'transform';
        editor.selectedPoints = [{ pathIndex: 0, nodeIndex: 0 }];
        editor.selectedComponents = [];
        editor.selectedAnchors = [];
        const pointsTransformDrawing = {
            id: 'L1',
            width: 500,
            shapes: [{ Path: { nodes: [[99, 99, 'Line']], closed: true } }],
            anchors: [{ name: 'stale', x: 1, y: 2 }],
            guides: []
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            pointsTransformDrawing,
            {
                width: 620,
                toJSON: () => ({
                    id: 'L1',
                    width: 620,
                    shapes: [
                        { Path: { nodes: [[0, 0, 'Line']], closed: true } }
                    ],
                    anchors: [{ name: 'remote', x: 250, y: 650 }],
                    guides: [{ pos: { x: 40, y: 0, angle: 90 } }]
                })
            }
        );
        expect(pointsTransformDrawing.width).toBe(620);
        expect(pointsTransformDrawing.shapes).toEqual([
            { Path: { nodes: [[99, 99, 'Line']], closed: true } }
        ]);
        expect(pointsTransformDrawing.anchors).toEqual([
            { name: 'remote', x: 250, y: 650 }
        ]);
        expect(pointsTransformDrawing.guides).toEqual([
            { pos: { x: 40, y: 0, angle: 90 } }
        ]);

        // 3) Anchor-only transform drag (selectedPoints and selectedComponents empty):
        // reconciles remote shapes (including omitted shapes -> []), keeps transformed anchors.
        editor._dragType = 'transform';
        editor.selectedPoints = [];
        editor.selectedComponents = [];
        editor.selectedAnchors = [0];
        const anchorTransformDrawing = {
            id: 'L1',
            width: 500,
            shapes: [{ Path: { nodes: [[1, 2, 'Line']], closed: true } }],
            anchors: [{ name: 'top', x: 333, y: 777 }],
            guides: []
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            anchorTransformDrawing,
            {
                width: 630,
                toJSON: () => ({
                    id: 'L1',
                    width: 630,
                    // shapes omitted
                    anchors: [{ name: 'top', x: 100, y: 500 }],
                    guides: [{ pos: { x: 60, y: 0, angle: 90 } }]
                })
            }
        );
        expect(anchorTransformDrawing.width).toBe(630);
        expect(anchorTransformDrawing.shapes).toEqual([]);
        expect(anchorTransformDrawing.anchors).toEqual([
            { name: 'top', x: 333, y: 777 }
        ]);
        expect(anchorTransformDrawing.guides).toEqual([
            { pos: { x: 60, y: 0, angle: 90 } }
        ]);
    });

    test('PM-402: _reconcilePendingRemoteDrawingFieldsBeforeDragSave keeps LSB-translated anchors and preserves remote shapes on RSB drag', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.pendingRemoteRefreshAfterDrag = true;
        editor._dragType = 'sidebearing';

        // 1) LSB drag translates both shapes and anchors: neither should be overwritten by storedJson.
        editor.selectedSidebearingHandle = { side: 'left' };
        const lsbDrawing = {
            id: 'L1',
            width: 540,
            shapes: [{ Path: { nodes: [[40, 0, 'Line']], closed: true } }],
            anchors: [{ name: 'top', x: 240, y: 700 }],
            guides: []
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(lsbDrawing, {
            width: 500,
            toJSON: () => ({
                id: 'L1',
                width: 500,
                shapes: [{ Path: { nodes: [[0, 0, 'Line']], closed: true } }],
                anchors: [{ name: 'top', x: 200, y: 700 }],
                guides: [{ pos: { x: 10, y: 0, angle: 90 } }]
            })
        });
        expect(lsbDrawing.width).toBe(540);
        expect(lsbDrawing.shapes).toEqual([
            { Path: { nodes: [[40, 0, 'Line']], closed: true } }
        ]);
        expect(lsbDrawing.anchors).toEqual([{ name: 'top', x: 240, y: 700 }]);
        expect(lsbDrawing.guides).toEqual([
            { pos: { x: 10, y: 0, angle: 90 } }
        ]);

        // 2) RSB drag never modifies shapes or anchors: both should reconcile from storedJson.
        editor.selectedSidebearingHandle = { side: 'right' };
        const rsbDrawing = {
            id: 'L1',
            width: 560,
            shapes: [{ Path: { nodes: [[0, 0, 'Line']], closed: true } }],
            anchors: [{ name: 'top', x: 200, y: 700 }],
            guides: []
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(rsbDrawing, {
            width: 500,
            toJSON: () => ({
                id: 'L1',
                width: 500,
                shapes: [{ Path: { nodes: [[88, 99, 'Line']], closed: true } }],
                anchors: [{ name: 'top', x: 260, y: 700 }],
                guides: [{ pos: { x: 20, y: 0, angle: 90 } }]
            })
        });
        expect(rsbDrawing.width).toBe(560);
        expect(rsbDrawing.shapes).toEqual([
            { Path: { nodes: [[88, 99, 'Line']], closed: true } }
        ]);
        expect(rsbDrawing.anchors).toEqual([{ name: 'top', x: 260, y: 700 }]);
        expect(rsbDrawing.guides).toEqual([
            { pos: { x: 20, y: 0, angle: 90 } }
        ]);
    });

    test('PM-403: applyGlyphRenamesToFeatureVariationContext updates authoringRootGlyphName and rootFeatureVariationSelection', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.authoringRootGlyphName = 'dollar';
        editor.rootFeatureVariationSelection = {
            glyphName: 'dollar',
            featureVariationId: 'fv-1'
        };

        editor.applyGlyphRenamesToFeatureVariationContext(
            new Map([['dollar', 'dollar.alt']])
        );

        expect(editor.authoringRootGlyphName).toBe('dollar.alt');
        expect(editor.rootFeatureVariationSelection).toEqual({
            glyphName: 'dollar.alt',
            featureVariationId: 'fv-1'
        });
    });
});

describe('Cycle 121 fixes (PM-397..PM-400)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.patchSyncEngine;
    });

    test('PM-397: onBlur() mid-drag calls cancelActivePointerDrag() before reset and flushes pendingRemoteRefreshAfterDrag', () => {
        const order = [];
        const editor = Object.create(OutlineEditor.prototype);
        editor._hasOpenDragTransaction = true;
        editor.isDraggingPoint = true;
        editor.isPreviewMode = false;
        editor.cancelQueuedKeyboardPreviewMoves = jest.fn();
        editor.setCommandKeyPressed = jest.fn();
        editor.cancelActivePointerDrag = jest.fn(() => {
            order.push('cancelActivePointerDrag');
            editor._hasOpenDragTransaction = false;
            editor.isDraggingPoint = false;
        });
        editor.resetInteractionState = jest.fn(() => {
            order.push('resetInteractionState');
        });
        editor.glyphCanvas = { render: jest.fn() };

        editor.onBlur();

        expect(order).toEqual(['cancelActivePointerDrag']);
        expect(editor.cancelActivePointerDrag).toHaveBeenCalledTimes(1);
        expect(editor.glyphCanvas.render).toHaveBeenCalledTimes(1);
    });

    test('PM-397: onBlur() during marquee or transient anchor drag flushes pendingRemoteRefreshAfterDrag', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor._hasOpenDragTransaction = false;
        editor.isMarqueeSelecting = true;
        editor.isPreviewMode = false;
        editor.pendingRemoteRefreshAfterDrag = true;
        editor.cancelQueuedKeyboardPreviewMoves = jest.fn();
        editor.setCommandKeyPressed = jest.fn();
        editor.resetMarqueeSelection = jest.fn();
        editor.flushPendingRemoteRefreshAfterDrag = jest.fn(() => {
            editor.pendingRemoteRefreshAfterDrag = false;
        });

        editor.onBlur();

        expect(editor.isMarqueeSelecting).toBe(false);
        expect(editor.resetMarqueeSelection).toHaveBeenCalledTimes(1);
        expect(editor.flushPendingRemoteRefreshAfterDrag).toHaveBeenCalledTimes(
            1
        );
        expect(editor.pendingRemoteRefreshAfterDrag).toBe(false);
    });

    test('PM-398: onMouseUp() early returns (marquee, transient anchor) and cancelGuideDrag() flush pendingRemoteRefreshAfterDrag', async () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.glyphCanvas = { render: jest.fn() };
        editor.clearAllSelections = jest.fn();
        editor.hasMarqueeDragged = jest.fn(() => true);
        editor.resetMarqueeSelection = jest.fn();
        editor.resetDragGestureState = jest.fn();
        editor.getCurrentDrawingModel = jest.fn(() => null);
        editor.getCurrentGlyphModel = jest.fn(() => null);
        editor.abortActiveDragTransaction = jest.fn();
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.flushPendingRemoteRefreshAfterDrag = jest.fn(() => {
            editor.pendingRemoteRefreshAfterDrag = false;
        });

        // 1) Marquee early return
        editor.isMarqueeSelecting = true;
        editor.pendingRemoteRefreshAfterDrag = true;
        await editor.onMouseUp({});
        expect(editor.flushPendingRemoteRefreshAfterDrag).toHaveBeenCalledTimes(
            1
        );

        // 2) Transient anchor early return
        editor.isMarqueeSelecting = false;
        editor.isDraggingTransientAnchor = true;
        editor._hasMoved = false;
        editor._transientDrag = null;
        editor.pendingRemoteRefreshAfterDrag = true;
        await editor.onMouseUp({});
        expect(editor.flushPendingRemoteRefreshAfterDrag).toHaveBeenCalledTimes(
            2
        );

        // 3) cancelGuideDrag()
        editor.isDraggingGuide = true;
        editor.pendingRemoteRefreshAfterDrag = true;
        editor.cancelGuideDrag();
        expect(editor.abortActiveDragTransaction).toHaveBeenCalledTimes(1);
        expect(
            editor.syncCurrentExactDrawingDataFromModel
        ).toHaveBeenCalledTimes(1);
        expect(editor.glyphCanvas.render).toHaveBeenCalled();
        expect(editor.flushPendingRemoteRefreshAfterDrag).toHaveBeenCalledTimes(
            3
        );
    });

    test('PM-399: onSliderMouseDown() and onSliderChange() commit pending keyboard preview before clearing selectedDrawingId', () => {
        const order = [];
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.selectedDrawingId = 'M1';
        editor.isPreviewMode = false;
        editor.isInterpolating = false;
        editor._keyboardPreviewCommitState = {
            kind: 'pending',
            commit: { preMoveDesc: 'Arrow key' },
            guard: null,
            sidebearingActive: false,
            refreshAfterCommit: false
        };
        editor.hasPendingKeyboardPreviewCommit = jest.fn(
            () => editor._keyboardPreviewCommitState.kind !== 'idle'
        );
        editor.commitPendingKeyboardPreviewNow = jest.fn((reason) => {
            order.push(`commit:${reason}:sel=${editor.selectedDrawingId}`);
            editor._keyboardPreviewCommitState = {
                kind: 'idle',
                guard: null,
                sidebearingActive: false
            };
            return true;
        });
        editor.captureInterpolationBboxCenterAnchor = jest.fn();
        editor.findMatchingDrawingForActiveEdit = jest.fn(() => null);
        editor.escapeState = { save: jest.fn(() => false) };
        editor.updateDrawingSelection = jest.fn(() => {
            order.push(`updateSelection:sel=${editor.selectedDrawingId}`);
        });
        editor.glyphCanvas = {
            axesManager: { variationSettings: {} },
            render: jest.fn()
        };

        editor.onSliderMouseDown();
        expect(order).toEqual(['commit:axis-slider:sel=M1']);

        // Re-arm pending state and test direct onSliderChange() without mousedown
        order.length = 0;
        editor._keyboardPreviewCommitState = {
            kind: 'pending',
            commit: { preMoveDesc: 'Arrow key' },
            guard: null,
            sidebearingActive: false,
            refreshAfterCommit: false
        };
        editor.onSliderChange('wght', 550);
        expect(order).toEqual([
            'commit:axis-slider:sel=M1',
            'updateSelection:sel=null'
        ]);
    });

    test('PM-399: commitPendingKeyboardPreviewCommit() aborts without writing if target drawing changed mid-await', async () => {
        const editor = Object.create(OutlineEditor.prototype);
        const guard = {
            glyphName: 'a',
            drawingId: 'M1',
            modelDrawing: {},
            modelBaseline: 'b0',
            editorBaseline: 'b0',
            editorExpected: 'b1'
        };
        editor._keyboardPreviewCommitState = {
            kind: 'pending',
            commit: { preMoveDesc: 'Arrow key' },
            guard,
            sidebearingActive: true,
            refreshAfterCommit: false
        };
        editor.getCommittedKeyboardSelectionChangeSource = jest.fn(
            () => 'keyboard-sidebearing'
        );
        editor.getCommittedCompileMetadata = jest.fn(() => ({
            changeSource: 'keyboard-sidebearing',
            editType: 'sidebearing'
        }));
        let currentTarget = { glyphName: 'a', drawingId: 'M1' };
        editor.refreshFinalSidebearingWorkerStateBeforeCommit = jest.fn(
            async () => {
                // Target changes while awaiting sidebearing worker refresh
                currentTarget = { glyphName: 'b', drawingId: 'M2' };
            }
        );
        editor.isPreviewEditTargetCurrent = jest.fn(
            (g) =>
                g.glyphName === currentTarget.glyphName &&
                g.drawingId === currentTarget.drawingId
        );
        editor.previewEditConflicts = jest.fn(() => false);
        editor.saveDrawingData = jest.fn(async () => {});
        editor.writeKeyboardPreviewCommit = jest.fn();
        editor.finishKeyboardPreviewCommit = jest.fn(() => {
            editor._keyboardPreviewCommitState = {
                kind: 'idle',
                guard: null,
                sidebearingActive: false
            };
        });
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };

        await editor.commitPendingKeyboardPreviewCommit();

        expect(editor.saveDrawingData).not.toHaveBeenCalled();
        expect(editor.writeKeyboardPreviewCommit).not.toHaveBeenCalled();
        expect(window.patchSyncEngine.abortTransaction).toHaveBeenCalledTimes(
            1
        );
        expect(editor._keyboardPreviewCommitState.kind).toBe('idle');
    });

    test('PM-399: exitComponentEditing() awaits in-flight committing keyboard preview before popping glyphStack', async () => {
        const order = [];
        let resolveInFlight;
        const inFlight = new Promise((resolve) => {
            resolveInFlight = resolve;
        });
        const editor = Object.create(OutlineEditor.prototype);
        editor._hasOpenDragTransaction = false;
        editor._keyboardPreviewCommitState = {
            kind: 'committing',
            commit: { preMoveDesc: 'Arrow key' },
            guard: null,
            sidebearingActive: true,
            refreshAfterCommit: false,
            inFlight
        };
        editor.isEditingComponent = jest.fn(() => true);
        editor.getComponentDepth = jest.fn(() => 1);
        editor.saveCurrentDrawingSelectionState = jest.fn(() => {
            order.push('save-selection');
        });
        editor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'adieresis' },
            { glyphName: 'a', componentIndex: 0 }
        ]);
        editor.getRootDrawingStackToken = jest.fn(() => 'M1');
        editor.buildGlyphStack = jest.fn(() => {
            order.push('pop-stack');
        });
        editor.getCurrentDrawingId = jest.fn(() => 'M1');
        editor.clearAllSelections = jest.fn();
        editor.restoreCurrentDrawingSelectionState = jest.fn();
        editor.refreshComponentStackUI = jest.fn();
        editor.glyphCanvas = {
            getCurrentGlyphName: jest.fn(() => 'adieresis')
        };

        const exitPromise = editor.exitComponentEditing();
        await Promise.resolve();
        expect(order).toEqual([]);

        order.push('in-flight-done');
        editor._keyboardPreviewCommitState = {
            kind: 'idle',
            guard: null,
            sidebearingActive: false
        };
        resolveInFlight();

        const exited = await exitPromise;
        expect(exited).toBe(true);
        expect(order).toEqual([
            'in-flight-done',
            'save-selection',
            'pop-stack'
        ]);
    });

    test('PM-400: enterComponentEditing() validates componentIndex against current stack drawing, not root drawingData', async () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.hasPendingKeyboardPreviewCommit = jest.fn(() => false);
        // Root glyph has only 1 shape (index 0); nested component at depth 1 has 2 shapes (index 0, 1).
        editor.drawingData = {
            shapes: [{ reference: 'nestedParent' }]
        };
        const nestedDrawing = {
            shapes: [{ reference: 'firstChild' }, { reference: 'secondChild' }]
        };
        editor.getCurrentDrawingDataFromStack = jest.fn(() => nestedDrawing);
        editor.saveCurrentDrawingSelectionState = jest.fn();
        editor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'rootGlyph', layerId: 'M1' },
            {
                glyphName: 'nestedParent',
                layerId: 'M1',
                componentIndex: 0
            }
        ]);
        editor.clearAllSelections = jest.fn();
        editor.getComponentDepth = jest.fn(() => 1);
        editor.getRootDrawingStackToken = jest.fn(() => 'M1');
        editor.buildGlyphStack = jest.fn();
        editor.getCurrentDrawingId = jest.fn(() => 'M1');
        editor.fetchDrawingData = jest.fn(async () => {});
        editor.restoreCurrentDrawingSelectionState = jest.fn();
        editor.refreshComponentStackUI = jest.fn();
        editor.glyphCanvas = {
            getCurrentGlyphName: jest.fn(() => 'rootGlyph')
        };

        await editor.enterComponentEditing(1, true);

        expect(editor.buildGlyphStack).toHaveBeenCalledWith(
            'rootGlyph',
            'M1',
            [0, 1]
        );
        expect(editor.currentGlyphName).toBe('secondChild');
    });

    test('PM-405: keyboard LSB nudge defers materialized background drawing translation until commit in one single undo transaction', async () => {
        const prevPatchSyncEngine = window.patchSyncEngine;
        const callOrder = [];
        const translateBg = jest.fn((deltaX) => {
            callOrder.push(`translateBg:${deltaX}`);
        });
        const bridge = {
            beginTransaction: jest.fn((label) => {
                callOrder.push(`begin:${label}`);
            }),
            endTransaction: jest.fn(() => {
                callOrder.push('end');
            }),
            abortTransaction: jest.fn(() => {
                callOrder.push('abort');
            })
        };
        window.patchSyncEngine = bridge;

        try {
            const editor = Object.create(OutlineEditor.prototype);
            editor.active = true;
            editor._pendingSidebearingBackgroundDeltaX = 0;
            editor._sidebearingAffectedGlyphNames = new Set();
            editor._lastLiveSidebearingPreviewTargets = [];
            editor._lastLiveSidebearingRecomposeTargets = [];
            editor._pendingSidebearingCommitSync = null;
            editor.isDraggingSidebearing = false;
            editor.selectedSidebearingHandle = { side: 'left', editable: true };
            editor.selectedPoints = [];
            editor.selectedAnchors = [];
            editor.selectedComponents = [];
            const drawingData = {
                width: 500,
                isInterpolated: false,
                shapes: [
                    {
                        nodes: [
                            { x: 50, y: 0, nodetype: 'Line' },
                            { x: 450, y: 0, nodetype: 'Line' }
                        ],
                        closed: true
                    }
                ],
                anchors: [{ name: 'top', x: 250, y: 600 }]
            };
            const bgDrawing = {
                is_background: true,
                shapes: [
                    {
                        nodes: [{ x: 100, y: 0, nodetype: 'Line' }],
                        closed: true
                    }
                ]
            };
            const fgModel = {
                is_background: false,
                backgroundDrawing: bgDrawing,
                translateMaterializedBackgroundDrawingContentsX: translateBg
            };
            editor.getCurrentDrawingDataFromStack = jest.fn(() => drawingData);
            editor.getCurrentDrawingModel = jest.fn(() => fgModel);
            editor.isEditingBackgroundDrawing = jest.fn(() => false);
            editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
            editor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'A', layerId: 'M1' }
            ]);
            editor.getCurrentDrawingId = jest.fn(() => 'M1');
            editor.getActiveDrawingSourceTargets = jest.fn(() => ({
                activeDrawingId: 'M1',
                sourceTargets: [{ glyphName: 'A', layerId: 'M1' }]
            }));
            editor.computeRecompositionClosure = jest.fn(() => ({
                recomposeTargets: [],
                allTargets: [],
                previewTargets: []
            }));
            editor.collectLiveAdvanceWidths = jest.fn(() => ({}));
            editor.captureLiveSidebearingSessionBaselines = jest.fn();
            editor.syncLiveSidebearingAdvancesToRenderer = jest.fn();
            editor.applySidebearingBboxCenterAnchor = jest.fn();
            editor.getCommittedCompileMetadata = jest.fn(() => ({
                changeSource: 'keyboard-sidebearing',
                editType: 'sidebearing'
            }));
            editor.getCommittedKeyboardSelectionChangeSource = jest.fn(
                () => 'keyboard-sidebearing'
            );
            editor.getCurrentSelectionEditKinds = jest.fn(
                () => new Set(['sidebearing'])
            );
            editor.getCurrentKeyboardSelectionHistoryDesc = jest.fn(
                () => 'LSB 70'
            );
            editor.refreshFinalSidebearingWorkerStateBeforeCommit = jest.fn(
                async () => {}
            );
            editor.saveDrawingData = jest.fn(async () => {
                callOrder.push('saveDrawingData');
            });
            editor._syncCurrentGlyphToYDoc = jest.fn(() => {
                callOrder.push('syncToYDoc');
            });
            editor.verifyPreviewEditCommitted = jest.fn();
            editor.revertLiveSidebearingSessionAdvances = jest.fn();
            editor.glyphCanvas = {
                getCurrentGlyphName: jest.fn(() => 'A'),
                updatePropertyPanel: jest.fn(),
                render: jest.fn()
            };
            editor._keyboardPreviewCommitState = {
                kind: 'pending',
                commit: { preMoveDesc: 'LSB 50' },
                guard: null,
                sidebearingActive: true,
                refreshAfterCommit: false
            };

            // Two keyboard LSB nudges (-10px handle drag = +10 LSB each, total +20)
            expect(editor.moveSelectedSidebearing(-10, { render: false })).toBe(
                true
            );
            expect(editor.moveSelectedSidebearing(-10, { render: false })).toBe(
                true
            );

            // Live model background drawing MUST NOT be mutated during preview!
            expect(translateBg).not.toHaveBeenCalled();
            expect(editor._pendingSidebearingBackgroundDeltaX).toBe(20);
            expect(drawingData.width).toBe(520);
            expect(drawingData.anchors[0].x).toBe(270);

            // Ghost rendering visually tracks the pending +20 offset without mutating model.
            const ghostPaths = editor.getPairedDrawingGhostPaths();
            expect(ghostPaths[0].nodes[0].x).toBe(120);
            expect(bgDrawing.shapes[0].nodes[0].x).toBe(100);

            // Now commit the debounced keyboard preview.
            await editor.commitPendingKeyboardPreviewCommit();

            expect(translateBg).toHaveBeenCalledTimes(1);
            expect(translateBg).toHaveBeenCalledWith(20);
            expect(editor._pendingSidebearingBackgroundDeltaX).toBe(0);
            expect(bridge.beginTransaction).toHaveBeenCalledTimes(1);
            expect(bridge.endTransaction).toHaveBeenCalledTimes(1);
            expect(callOrder).toEqual([
                'begin:Arrow key',
                'saveDrawingData',
                'translateBg:20',
                'syncToYDoc',
                'end'
            ]);
        } finally {
            window.patchSyncEngine = prevPatchSyncEngine;
        }
    });

    test('PM-405: discarded/conflicted keyboard LSB preview leaves materialized background drawing untouched', async () => {
        const prevPatchSyncEngine = window.patchSyncEngine;
        const translateBg = jest.fn();
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };

        try {
            const editor = Object.create(OutlineEditor.prototype);
            editor.active = true;
            editor._pendingSidebearingBackgroundDeltaX = 0;
            editor._sidebearingAffectedGlyphNames = new Set();
            editor.isDraggingSidebearing = false;
            editor.selectedSidebearingHandle = { side: 'left', editable: true };
            const drawingData = {
                width: 500,
                isInterpolated: false,
                shapes: [],
                anchors: []
            };
            editor.getCurrentDrawingDataFromStack = jest.fn(() => drawingData);
            editor.getCurrentDrawingModel = jest.fn(() => ({
                is_background: false,
                translateMaterializedBackgroundDrawingContentsX: translateBg
            }));
            editor.isEditingBackgroundDrawing = jest.fn(() => false);
            editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
            editor.parseGlyphStack = jest.fn(() => [
                { glyphName: 'A', layerId: 'M1' }
            ]);
            editor.getCurrentDrawingId = jest.fn(() => 'M1');
            editor.getCommittedKeyboardSelectionChangeSource = jest.fn(
                () => 'keyboard-sidebearing'
            );
            editor.getCommittedCompileMetadata = jest.fn(() => ({
                changeSource: 'keyboard-sidebearing',
                editType: 'sidebearing'
            }));
            editor.refreshFinalSidebearingWorkerStateBeforeCommit = jest.fn(
                async () => {}
            );
            editor.isPreviewEditTargetCurrent = jest.fn(() => true);
            editor.previewEditConflicts = jest.fn(() => true);
            editor.reportPreviewEditLost = jest.fn();
            editor.revertLiveSidebearingSessionAdvances = jest.fn();
            editor.glyphCanvas = {
                getCurrentGlyphName: jest.fn(() => 'A'),
                updatePropertyPanel: jest.fn(),
                render: jest.fn()
            };
            editor._keyboardPreviewCommitState = {
                kind: 'pending',
                commit: { preMoveDesc: 'LSB 50' },
                guard: { glyphName: 'A', drawingId: 'M1' },
                sidebearingActive: true,
                refreshAfterCommit: false
            };

            editor.moveSelectedSidebearing(-15, { render: false });
            expect(editor._pendingSidebearingBackgroundDeltaX).toBe(15);
            expect(translateBg).not.toHaveBeenCalled();

            await editor.commitPendingKeyboardPreviewCommit();

            expect(translateBg).not.toHaveBeenCalled();
            expect(editor._pendingSidebearingBackgroundDeltaX).toBe(0);
            expect(editor.reportPreviewEditLost).toHaveBeenCalledTimes(1);
        } finally {
            window.patchSyncEngine = prevPatchSyncEngine;
        }
    });

    test('PM-405: mid-LSB-drag role demotion does not throw ReadOnlyFontError during mousemove', () => {
        const readOnlyError = new Error('Font is read-only');
        readOnlyError.name = 'ReadOnlyFontError';
        const translateBg = jest.fn(() => {
            throw readOnlyError;
        });

        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor._pendingSidebearingBackgroundDeltaX = 0;
        editor._sidebearingAffectedGlyphNames = new Set();
        editor.isDraggingSidebearing = true;
        editor._keyboardPreviewCommitState = {
            kind: 'idle',
            guard: null,
            sidebearingActive: false
        };
        editor.selectedSidebearingHandle = { side: 'left', editable: true };
        const drawingData = {
            width: 500,
            isInterpolated: false,
            shapes: [],
            anchors: []
        };
        editor.getCurrentDrawingDataFromStack = jest.fn(() => drawingData);
        editor.getCurrentDrawingModel = jest.fn(() => ({
            is_background: false,
            translateMaterializedBackgroundDrawingContentsX: translateBg
        }));
        editor.isEditingBackgroundDrawing = jest.fn(() => false);
        editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
        editor.parseGlyphStack = jest.fn(() => [
            { glyphName: 'A', layerId: 'M1' }
        ]);
        editor.getCurrentDrawingId = jest.fn(() => 'M1');
        editor.refreshLiveVisibleSidebearingDependents = jest.fn();
        editor.glyphCanvas = {
            getCurrentGlyphName: jest.fn(() => 'A'),
            toGlyphLocal: jest.fn(() => ({ glyphX: 0, glyphY: 0 })),
            mouseX: 0,
            mouseY: 0,
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        // During mousemove after role demotion, _updateDraggedSidebearing must NOT
        // mutate the live model's materialized background drawing or throw.
        expect(() => editor._updateDraggedSidebearing(-12)).not.toThrow();
        expect(translateBg).not.toHaveBeenCalled();
        expect(editor._pendingSidebearingBackgroundDeltaX).toBe(12);
    });

    test('PM-411: _reconcilePendingRemoteDrawingFieldsBeforeDragSave preserves dragged anchors/shapes in mixed selections', () => {
        const makeStored = () => ({
            width: 500,
            toJSON: () => ({
                width: 500,
                anchors: [{ name: 'top', x: 10, y: 20 }],
                shapes: [{ closed: true, nodes: [{ x: 1, y: 2 }] }]
            })
        });

        // Mixed point + anchor drag: must NOT clobber dragged anchors.
        const editor1 = Object.create(OutlineEditor.prototype);
        editor1.pendingRemoteRefreshAfterDrag = true;
        editor1._dragType = 'point';
        editor1.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor1.selectedAnchors = [0];
        editor1.selectedComponents = [];
        const data1 = {
            width: 400,
            anchors: [{ name: 'top', x: 99, y: 88 }],
            shapes: [{ closed: true, nodes: [{ x: 50, y: 60 }] }]
        };
        editor1._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            data1,
            makeStored()
        );
        expect(data1.anchors[0]).toEqual({ name: 'top', x: 99, y: 88 });
        expect(data1.width).toBe(500);

        // Mixed component + anchor drag: must NOT clobber dragged anchors.
        editor1._dragType = 'component';
        editor1.selectedPoints = [];
        editor1.selectedComponents = [0];
        editor1.selectedAnchors = [0];
        editor1._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            data1,
            makeStored()
        );
        expect(data1.anchors[0]).toEqual({ name: 'top', x: 99, y: 88 });

        // Mixed anchor + point drag: must NOT clobber dragged shapes.
        const editor2 = Object.create(OutlineEditor.prototype);
        editor2.pendingRemoteRefreshAfterDrag = true;
        editor2._dragType = 'anchor';
        editor2.selectedAnchors = [0];
        editor2.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor2.selectedComponents = [];
        const data2 = {
            width: 400,
            anchors: [{ name: 'top', x: 99, y: 88 }],
            shapes: [{ closed: true, nodes: [{ x: 50, y: 60 }] }]
        };
        editor2._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            data2,
            makeStored()
        );
        expect(data2.shapes[0].nodes[0]).toEqual({ x: 50, y: 60 });

        // Pure anchor drag (no selected points or components): DOES reconcile remote shapes.
        editor2.selectedPoints = [];
        editor2._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            data2,
            makeStored()
        );
        expect(data2.shapes[0].nodes[0]).toEqual({ x: 1, y: 2 });
    });

    test('PM-412: plain-clicking an unselected anchor or point clears selectedComponents', async () => {
        const makeEditor = () => {
            const drawingData = {
                shapes: [
                    {
                        closed: true,
                        nodes: [{ x: 0, y: 0, nodetype: 'Line' }]
                    }
                ],
                anchors: [{ name: 'top', x: 10, y: 20 }]
            };
            const editor = Object.create(OutlineEditor.prototype);
            editor.active = true;
            editor.selectedDrawingId = 'M1';
            editor.drawingData = drawingData;
            editor.isPreviewMode = false;
            editor.hoveredGlyphIndex = -1;
            editor.hoveredResizeHandle = null;
            editor.selectedComponents = [0, 1];
            editor.selectedPoints = [];
            editor.selectedAnchors = [];
            editor.selectedGuideHandle = null;
            editor.selectedSidebearingHandle = null;
            editor.selectedTransientAnchor = null;
            editor.hoveredAnchorIndex = null;
            editor.hoveredPointIndex = null;
            editor.hoveredGuideHandle = null;
            editor.hoveredSidebearingHandle = null;
            editor.hoveredTransientAnchor = null;
            editor.hoveredComponentIndex = null;
            editor.activeEditTool = 'select';
            editor.hasPendingKeyboardPreviewCommit = () => false;
            editor.handleAltCurveConversionGesture = () => false;
            editor.handleCutToolGesture = () => false;
            editor.handleCommandPathGesture = () => false;
            editor.isCommandAltPointer = () => false;
            editor.isPlainCommandPointer = () => false;
            editor.resetLiveAnchorRefreshState = jest.fn();
            editor.beginPointerDragTransaction = jest.fn();
            editor._buildAnchorDesc = () => 'anchor';
            editor._buildNodeDesc = () => 'node';
            editor.getOpenPathEndpointRef = () => null;
            editor._areOpenPathEndpointsCoincident = () => false;
            editor._captureSmoothOnCurveAltDragConstraint = jest.fn();
            editor._captureOffCurveAltDragConstraint = jest.fn();
            editor.getCurrentDrawingDataFromStack = () => drawingData;
            editor.glyphCanvas = {
                viewportManager: { screenToWorld: () => ({ x: 0, y: 0 }) },
                toGlyphLocal: () => ({ glyphX: 0, glyphY: 0 }),
                updatePropertyPanel: jest.fn(),
                render: jest.fn()
            };
            return editor;
        };

        const clickEvent = {
            button: 0,
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false,
            clientX: 0,
            clientY: 0,
            preventDefault: jest.fn(),
            stopPropagation: jest.fn()
        };

        const anchorEditor = makeEditor();
        anchorEditor.hoveredAnchorIndex = 0;
        await anchorEditor.onSingleClick(clickEvent);
        expect(anchorEditor.selectedAnchors).toEqual([0]);
        expect(anchorEditor.selectedComponents).toEqual([]);

        const pointEditor = makeEditor();
        pointEditor.hoveredPointIndex = { contourIndex: 0, nodeIndex: 0 };
        await pointEditor.onSingleClick(clickEvent);
        expect(pointEditor.selectedPoints).toEqual([
            { contourIndex: 0, nodeIndex: 0 }
        ]);
        expect(pointEditor.selectedComponents).toEqual([]);
    });

    test('PM-413a: _syncCurrentGlyphToYDoc keeps anchors/format_specific authoritative on recomposed dependent drawings', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedDrawingId = 'M1';
        editor._dragType = 'point';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];
        editor.selectedSidebearingHandle = null;
        editor.getCurrentGlyphName = () => 'a';
        editor.getCurrentDrawingId = () => 'M1';
        editor.getCurrentDrawingDataFromStack = () => ({
            id: 'M1',
            width: 500,
            shapes: [],
            anchors: [{ name: 'top', x: 100, y: 500 }],
            guides: []
        });
        editor.glyphCanvas = {
            getCurrentGlyphName: () => 'a'
        };

        const directDrawing = {
            id: 'M1',
            is_background: false,
            syncFromEditorDrawingData: jest.fn(),
            invalidateContentCaches: jest.fn(),
            toJSON: () => ({
                id: 'M1',
                width: 500,
                shapes: [],
                anchors: [{ name: 'top', x: 100, y: 500 }]
            })
        };
        const dependentDrawing = {
            id: 'M1',
            is_background: false,
            invalidateContentCaches: jest.fn(),
            toJSON: () => ({
                id: 'M1',
                width: 500,
                shapes: [],
                anchors: [{ name: 'top', x: 250, y: 700 }]
            })
        };
        const fontModel = {
            findGlyph: (name) =>
                name === 'a'
                    ? { findDrawingById: () => directDrawing }
                    : name === 'adieresis'
                      ? { findDrawingById: () => dependentDrawing }
                      : null,
            invalidateLayoutCachesForGlyphs: jest.fn()
        };
        const fontManager = require('../js/font-manager').default;
        const serializeSpy = jest
            .spyOn(fontManager, 'serializeDrawingForCommittedSync')
            .mockImplementation((_g, _l, data) => data);
        const syncSnapshotsSpy = jest.fn();

        const prevCurrentFont = fontManager.currentFont;
        const prevOpenedFonts = fontManager.openedFonts;
        const prevCurrentFontId = fontManager.currentFontId;
        const prevBridge = window.patchSyncEngine;
        const fakeCurrentFont = {
            fontModel,
            babelfontData: {
                glyphs: [
                    { name: 'a', layers: [{ id: 'M1' }] },
                    { name: 'adieresis', layers: [{ id: 'M1' }] }
                ]
            }
        };
        fontManager.openedFonts = new Map([['pm413a', fakeCurrentFont]]);
        fontManager.currentFontId = 'pm413a';
        window.patchSyncEngine = {
            assertLocalWriteAllowed: jest.fn(),
            syncDrawingSnapshotsFromJson: syncSnapshotsSpy
        };

        try {
            editor._syncCurrentGlyphToYDoc(
                'Move point',
                undefined,
                undefined,
                null,
                {
                    changedDrawingTargets: [
                        { glyphName: 'a', layerId: 'M1' },
                        { glyphName: 'adieresis', layerId: 'M1' }
                    ],
                    workerReplayTargets: [
                        { glyphName: 'a', layerId: 'M1' },
                        { glyphName: 'adieresis', layerId: 'M1' }
                    ]
                }
            );

            expect(syncSnapshotsSpy).toHaveBeenCalledTimes(1);
            const snapshots = syncSnapshotsSpy.mock.calls[0][0];
            const directSnap = snapshots.find((s) => s.glyphName === 'a');
            const depSnap = snapshots.find((s) => s.glyphName === 'adieresis');
            expect(directSnap.authoritativeOptionalDrawingFields).toEqual([]);
            expect(depSnap.authoritativeOptionalDrawingFields).toEqual([
                'anchors',
                'format_specific'
            ]);
            expect(serializeSpy).toHaveBeenNthCalledWith(
                2,
                'adieresis',
                'M1',
                expect.anything(),
                {
                    authoritativeOptionalDrawingFields: [
                        'anchors',
                        'format_specific'
                    ]
                }
            );
        } finally {
            serializeSpy.mockRestore();
            fontManager.openedFonts = prevOpenedFonts;
            fontManager.currentFontId = prevCurrentFontId;
            if (prevCurrentFont && !prevOpenedFonts?.size) {
                fontManager.currentFont = prevCurrentFont;
            }
            window.patchSyncEngine = prevBridge;
        }
    });

    test('PM-413b: deleteSelectedNodes marks guides authoritative when deleting a drawing guide', async () => {
        const editor = Object.create(OutlineEditor.prototype);
        const drawingModel = {
            id: 'M1',
            guides: [{ name: 'g1', pos: { x: 0, y: 200, angle: 0 } }],
            removeGuide: jest.fn(function (idx) {
                this.guides.splice(idx, 1);
            })
        };
        const glyphModel = {
            name: 'a',
            drawings: [drawingModel]
        };
        editor.selectedPoints = [];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];
        editor.selectedGuideHandle = { scope: 'drawing', index: 0 };
        editor.hoveredGuideHandle = null;
        editor.selectedDrawingId = 'M1';
        editor._keyboardPreviewCommitState = { kind: 'idle' };
        editor.hasPendingKeyboardPreviewCommit = () => false;
        editor.getActiveDrawingContext = () => ({
            glyph: glyphModel,
            drawing: drawingModel,
            linkedDrawings: []
        });
        editor.getCurrentDrawingDataFromStack = () => ({
            id: 'M1',
            shapes: [],
            guides: [{ name: 'g1', pos: { x: 0, y: 200, angle: 0 } }]
        });
        editor.checkOutlineWriteAllowed = () => true;
        editor.syncCurrentExactDrawingDataFromModel = jest.fn();
        editor.commitStructuralOutlineChange = jest.fn();
        editor.getActiveTransactionAbortGlyphNames = () => new Set(['a']);
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };

        try {
            await editor.deleteSelectedNodes();

            expect(drawingModel.removeGuide).toHaveBeenCalledWith(0);
            expect(editor.commitStructuralOutlineChange).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({
                    authoritativeOptionalDrawingFields: ['guides']
                })
            );
        } finally {
            window.patchSyncEngine = prevBridge;
        }
    });

    test('PM-413c: setSidebearingValue passes anchors and format_specific as authoritative even without selectedSidebearingHandle', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedSidebearingHandle = null;
        editor.selectedPoints = [];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];
        editor._lastLiveSidebearingRecomposeTargets = [];
        editor._lastLiveSidebearingPreviewTargets = [];
        editor.isEditingBackgroundDrawing = () => false;
        editor.isAutomaticComposedDrawing = () => false;
        editor.getCurrentDirectSidebearing = () => 50;
        editor.checkOutlineWriteAllowed = () => true;
        editor.getCurrentDrawingId = () => 'M1';
        editor.getSelectionScopeDrawingModel = () => ({
            clearEffectiveSidebearingKey: jest.fn()
        });
        editor.applySidebearingDelta = jest.fn(() => true);
        editor.saveDrawingData = jest.fn();
        editor.getActiveDrawingSourceTargets = () => ({
            activeDrawingId: 'M1',
            sourceTargets: [{ glyphName: 'a', layerId: 'M1' }]
        });
        editor.getCommittedCompileMetadata = () => ({});
        editor._syncCurrentGlyphToYDoc = jest.fn();
        editor.glyphCanvas = {
            viewportManager: { panX: 0, panY: 0 },
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        const prevBridge = window.patchSyncEngine;
        window.patchSyncEngine = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn()
        };

        try {
            expect(editor.setSidebearingValue('left', 80)).toBe(true);
            expect(editor._syncCurrentGlyphToYDoc).toHaveBeenCalledWith(
                'Set sidebearing',
                expect.anything(),
                expect.anything(),
                'left',
                expect.objectContaining({
                    authoritativeOptionalDrawingFields: [
                        'anchors',
                        'format_specific'
                    ]
                }),
                expect.anything()
            );
        } finally {
            window.patchSyncEngine = prevBridge;
        }
    });

    test('PM-414: deleteSelectedNodes, handleCanvasContextMenuAction, and addGuideAtPosition flush pending keyboard preview commit first', async () => {
        const { GlyphCanvas } = require('../js/glyph-canvas');
        const order = [];

        // 1. deleteSelectedNodes
        const delEditor = Object.create(OutlineEditor.prototype);
        delEditor._keyboardPreviewCommitState = { kind: 'pending' };
        delEditor.hasPendingKeyboardPreviewCommit = () => true;
        delEditor.flushPendingKeyboardPreviewCommit = jest.fn(async () => {
            order.push('flush-delete');
            delEditor._keyboardPreviewCommitState = { kind: 'idle' };
        });
        delEditor.getActiveDrawingContext = jest.fn(() => {
            order.push('delete-body');
            return null;
        });
        delEditor.getCurrentDrawingDataFromStack = () => null;
        delEditor.selectedPoints = [];
        delEditor.selectedAnchors = [];
        delEditor.selectedComponents = [];
        delEditor.selectedGuideHandle = null;
        await delEditor.deleteSelectedNodes();

        // 2. handleCanvasContextMenuAction (also preserves canvasContextMenuTarget across flush)
        const ctxEditor = Object.create(OutlineEditor.prototype);
        const savedTarget = { isComponent: true, componentIndex: 0 };
        ctxEditor.canvasContextMenuTarget = savedTarget;
        ctxEditor._keyboardPreviewCommitState = { kind: 'pending' };
        ctxEditor.hasPendingKeyboardPreviewCommit = () => true;
        ctxEditor.flushPendingKeyboardPreviewCommit = jest.fn(async () => {
            order.push('flush-context');
            ctxEditor.canvasContextMenuTarget = null; // Simulate tippy onHidden clearing target mid-await
            ctxEditor._keyboardPreviewCommitState = { kind: 'idle' };
        });
        ctxEditor.decomposeContextMenuComponents = jest.fn(() => {
            order.push(
                ctxEditor.canvasContextMenuTarget === savedTarget
                    ? 'context-body-preserved'
                    : 'context-body-lost-target'
            );
            return true;
        });
        await ctxEditor.handleCanvasContextMenuAction(
            'decompose-component',
            null
        );

        // 3. GlyphCanvas.addGuideAtPosition
        const gc = Object.create(GlyphCanvas.prototype);
        gc.outlineEditor = {
            _keyboardPreviewCommitState: { kind: 'pending' },
            hasPendingKeyboardPreviewCommit: () => true,
            flushPendingKeyboardPreviewCommit: jest.fn(async () => {
                order.push('flush-guide');
                gc.outlineEditor._keyboardPreviewCommitState = { kind: 'idle' };
            })
        };
        gc.getCurrentEditingDrawingModel = jest.fn(() => {
            order.push('guide-body');
            return null;
        });
        await gc.addGuideAtPosition({ x: 10, y: 20 });

        expect(order).toEqual([
            'flush-delete',
            'delete-body',
            'flush-context',
            'context-body-preserved',
            'flush-guide',
            'guide-body'
        ]);
    });

    test('PM-415: path-subtraction, path-boolean, and clipboard actions flush pending keyboard preview before reading drawing', async () => {
        const order = [];

        // 1. setSelectedPathsSubtraction (sync)
        const subEditor = Object.create(OutlineEditor.prototype);
        subEditor._keyboardPreviewCommitState = { kind: 'pending' };
        subEditor.commitPendingKeyboardPreviewNow = jest.fn((reason) => {
            order.push(`commit-sub:${reason}`);
            subEditor._keyboardPreviewCommitState = { kind: 'idle' };
            return true;
        });
        subEditor.getActiveDrawingContext = jest.fn(() => {
            order.push('sub-body');
            return null;
        });
        subEditor.getCurrentDrawingDataFromStack = () => null;
        subEditor.setSelectedPathsSubtraction(true);

        // 2. applySelectedPathBoolean (async)
        const boolEditor = Object.create(OutlineEditor.prototype);
        boolEditor.active = true;
        boolEditor.pathBooleanInFlight = false;
        boolEditor._keyboardPreviewCommitState = { kind: 'pending' };
        boolEditor.hasPendingKeyboardPreviewCommit = () => true;
        boolEditor.flushPendingKeyboardPreviewCommit = jest.fn(async () => {
            order.push('flush-bool');
            boolEditor._keyboardPreviewCommitState = { kind: 'idle' };
        });
        boolEditor.getActiveDrawingContext = jest.fn(() => {
            order.push('bool-body');
            return null;
        });
        boolEditor.getCurrentDrawingDataFromStack = () => null;
        await boolEditor.applySelectedPathBoolean('union');

        // 3. copySelectionToClipboard (sync)
        const copyEditor = Object.create(OutlineEditor.prototype);
        copyEditor._keyboardPreviewCommitState = { kind: 'pending' };
        copyEditor.commitPendingKeyboardPreviewNow = jest.fn((reason) => {
            order.push(`commit-copy:${reason}`);
            copyEditor._keyboardPreviewCommitState = { kind: 'idle' };
            return true;
        });
        copyEditor.prepareSelectionClipboardWrite = jest.fn(() => {
            order.push('copy-body');
            return null;
        });
        copyEditor.copySelectionToClipboard(null);

        // 4. cutSelectionToClipboard (sync pre-await commit)
        const cutEditor = Object.create(OutlineEditor.prototype);
        cutEditor._keyboardPreviewCommitState = { kind: 'pending' };
        cutEditor.commitPendingKeyboardPreviewNow = jest.fn((reason) => {
            order.push(`commit-cut:${reason}`);
            cutEditor._keyboardPreviewCommitState = { kind: 'idle' };
            return true;
        });
        cutEditor.prepareSelectionClipboardWrite = jest.fn(() => {
            order.push('cut-body');
            return null;
        });
        await cutEditor.cutSelectionToClipboard(null);

        // 5. pasteFromParsedClipboard (sync)
        const pasteEditor = Object.create(OutlineEditor.prototype);
        pasteEditor.active = true;
        pasteEditor._keyboardPreviewCommitState = { kind: 'pending' };
        pasteEditor.commitPendingKeyboardPreviewNow = jest.fn((reason) => {
            order.push(`commit-paste:${reason}`);
            pasteEditor._keyboardPreviewCommitState = { kind: 'idle' };
            return true;
        });
        pasteEditor.getActiveDrawingContext = jest.fn(() => {
            order.push('paste-body');
            return null;
        });
        pasteEditor.pasteFromParsedClipboard({
            kind: 'selection',
            fragment: { paths: [], components: [], anchors: [], guides: [] }
        });

        // 6. replaceSelectedPathsInPlace (async)
        const replaceEditor = Object.create(OutlineEditor.prototype);
        replaceEditor.active = true;
        replaceEditor.replaceSelectedPathsInFlight = false;
        replaceEditor._keyboardPreviewCommitState = { kind: 'pending' };
        replaceEditor.hasPendingKeyboardPreviewCommit = () => true;
        replaceEditor.flushPendingKeyboardPreviewCommit = jest.fn(async () => {
            order.push('flush-replace');
            replaceEditor._keyboardPreviewCommitState = { kind: 'idle' };
        });
        replaceEditor.getActiveDrawingContext = jest.fn(() => {
            order.push('replace-body');
            return null;
        });
        const prevEditorView = document.getElementById('view-editor');
        let createdView = null;
        if (!prevEditorView) {
            createdView = document.createElement('div');
            createdView.id = 'view-editor';
            createdView.classList.add('focused');
            document.body.appendChild(createdView);
        } else {
            prevEditorView.classList.add('focused');
        }
        try {
            await replaceEditor.replaceSelectedPathsInPlace();
        } finally {
            createdView?.remove();
        }

        expect(order).toEqual([
            'commit-sub:path-subtraction',
            'sub-body',
            'flush-bool',
            'bool-body',
            'commit-copy:clipboard',
            'copy-body',
            'commit-cut:clipboard',
            'cut-body',
            'commit-paste:clipboard',
            'paste-body',
            'flush-replace',
            'replace-body'
        ]);
    });

    test('PM-416: _reconcilePendingRemoteDrawingFieldsBeforeDragSave reconciles format_specific for non-sidebearing drags', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.pendingRemoteRefreshAfterDrag = true;
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];

        // Case 1: remote updated format_specific during point drag -> deep-cloned
        editor._dragType = 'point';
        const remoteFormatSpecific = {
            'com.counterpunch.lsb_expression': 'H',
            'nested': { flag: true }
        };
        const pointDrawing = {
            width: 500,
            shapes: [],
            anchors: [],
            guides: [],
            format_specific: { 'com.counterpunch.lsb_expression': 'stale' }
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            pointDrawing,
            {
                width: 500,
                toJSON: () => ({
                    width: 500,
                    shapes: [],
                    anchors: [],
                    guides: [],
                    format_specific: remoteFormatSpecific
                })
            }
        );
        expect(pointDrawing.format_specific).toEqual(remoteFormatSpecific);
        expect(pointDrawing.format_specific).not.toBe(remoteFormatSpecific);
        expect(pointDrawing.format_specific.nested).not.toBe(
            remoteFormatSpecific.nested
        );

        // Case 2: remote cleared format_specific during point drag -> deleted
        const clearedDrawing = {
            width: 500,
            shapes: [],
            anchors: [],
            guides: [],
            format_specific: { 'com.counterpunch.lsb_expression': 'stale' }
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(
            clearedDrawing,
            {
                width: 500,
                toJSON: () => ({
                    width: 500,
                    shapes: [],
                    anchors: [],
                    guides: []
                })
            }
        );
        expect('format_specific' in clearedDrawing).toBe(false);

        // Case 3: sidebearing drag preserves local format_specific
        editor._dragType = 'sidebearing';
        editor.selectedSidebearingHandle = { side: 'right', editable: true };
        const sbDrawing = {
            width: 520,
            shapes: [],
            anchors: [],
            guides: [],
            format_specific: { 'com.counterpunch.rsb_expression': 'local' }
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(sbDrawing, {
            width: 500,
            toJSON: () => ({
                width: 500,
                shapes: [],
                anchors: [],
                guides: [],
                format_specific: { 'com.counterpunch.rsb_expression': 'remote' }
            })
        });
        expect(sbDrawing.format_specific).toEqual({
            'com.counterpunch.rsb_expression': 'local'
        });
    });

    test('PM-417: _reconcilePendingRemoteDrawingFieldsBeforeDragSave reconciles all non-geometry drawing metadata fields', () => {
        const editor = Object.create(OutlineEditor.prototype);
        editor.pendingRemoteRefreshAfterDrag = true;
        editor._dragType = 'point';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.selectedAnchors = [];
        editor.selectedComponents = [];

        // Case 1: remote updated name, location, color, master, height, vertWidth, layer_index, is_background, smart_component_location
        const remoteLocation = { wght: 650 };
        const remoteColor = { r: 0.25, g: 0.5, b: 0.75, a: 1 };
        const remoteMaster = { AssociatedWithMaster: 'M2' };
        const remoteSmartCompLoc = { width: 200 };
        const drawing = {
            width: 500,
            shapes: [],
            anchors: [],
            guides: [],
            name: 'Old Name',
            location: { wght: 500 },
            color: { r: 1, g: 0, b: 0, a: 1 },
            background_layer_id: 'BG-1',
            master: { AssociatedWithMaster: 'M1' },
            height: 1000,
            vertWidth: 900,
            layer_index: 0,
            is_background: false,
            smart_component_location: { width: 100 }
        };
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(drawing, {
            width: 500,
            toJSON: () => ({
                width: 500,
                shapes: [],
                anchors: [],
                guides: [],
                name: 'Renamed Remote',
                location: remoteLocation,
                color: remoteColor,
                master: remoteMaster,
                height: 1100,
                vertWidth: 950,
                layer_index: 2,
                is_background: true,
                smart_component_location: remoteSmartCompLoc
            })
        });
        expect(drawing.name).toBe('Renamed Remote');
        expect(drawing.location).toEqual(remoteLocation);
        expect(drawing.location).not.toBe(remoteLocation);
        expect(drawing.color).toEqual(remoteColor);
        expect(drawing.color).not.toBe(remoteColor);
        expect('background_layer_id' in drawing).toBe(false);
        expect(drawing.master).toEqual(remoteMaster);
        expect(drawing.master).not.toBe(remoteMaster);
        expect(drawing.height).toBe(1100);
        expect(drawing.vertWidth).toBe(950);
        expect(drawing.layer_index).toBe(2);
        expect(drawing.is_background).toBe(true);
        expect(drawing.smart_component_location).toEqual(remoteSmartCompLoc);
        expect(drawing.smart_component_location).not.toBe(remoteSmartCompLoc);

        // Case 2: remote cleared color, location, smart_component_location, etc. -> deleted from drawingData
        editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave(drawing, {
            width: 500,
            toJSON: () => ({
                width: 500,
                shapes: [],
                anchors: [],
                guides: [],
                name: 'Renamed Remote'
            })
        });
        expect('color' in drawing).toBe(false);
        expect('location' in drawing).toBe(false);
        expect('background_layer_id' in drawing).toBe(false);
        expect('height' in drawing).toBe(false);
        expect('vertWidth' in drawing).toBe(false);
        expect('layer_index' in drawing).toBe(false);
        expect('is_background' in drawing).toBe(false);
        expect('smart_component_location' in drawing).toBe(false);
    });
});

describe('PM-424 / PM-425 / PM-426: in-flight drag commit guards', () => {
    function makeDeferred() {
        let resolve;
        const promise = new Promise((r) => {
            resolve = r;
        });
        return { promise, resolve };
    }

    test('PM-424: enterComponentEditing awaits _activeDragCommitPromise before mutating glyphStack / selectedDrawingId / selections', async () => {
        const dragCommit = makeDeferred();
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor._hasOpenDragTransaction = false;
        editor._activeDragCommitPromise = dragCommit.promise;
        editor.glyphStack = 'A/L1';
        editor.currentGlyphName = 'A';
        editor.selectedDrawingId = 'L1';
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.hasPendingKeyboardPreviewCommit = () => false;
        editor.getCurrentDrawingDataFromStack = () => ({
            shapes: [componentShape('CompA', 10, 0)]
        });
        editor.saveCurrentDrawingSelectionState = jest.fn();
        editor.clearAllSelections = jest.fn(() => {
            editor.selectedPoints = [];
        });
        editor.parseGlyphStack = () => [{ glyphName: 'A', drawingId: 'L1' }];
        editor.getComponentDepth = () => 0;
        editor.getRootDrawingStackToken = () => 'L1';
        editor.buildGlyphStack = jest.fn((root, token, path) => {
            editor.glyphStack = `${root}/${token}:${path.join(',')}`;
        });
        editor.getCurrentDrawingId = () => 'CAL1';
        editor.fetchDrawingData = jest.fn().mockResolvedValue(undefined);
        editor.restoreCurrentDrawingSelectionState = jest.fn();
        editor.refreshComponentStackUI = jest.fn();
        editor.glyphCanvas = { getCurrentGlyphName: () => 'A' };

        const enterPromise = editor.enterComponentEditing(0);
        await Promise.resolve();
        await Promise.resolve();

        expect(editor.glyphStack).toBe('A/L1');
        expect(editor.selectedDrawingId).toBe('L1');
        expect(editor.currentGlyphName).toBe('A');
        expect(editor.clearAllSelections).not.toHaveBeenCalled();
        expect(editor.buildGlyphStack).not.toHaveBeenCalled();

        editor._activeDragCommitPromise = null;
        dragCommit.resolve();
        await enterPromise;

        expect(editor.glyphStack).toBe('A/L1:0');
        expect(editor.currentGlyphName).toBe('CompA');
        expect(editor.selectedDrawingId).toBe('CAL1');
        expect(editor.clearAllSelections).toHaveBeenCalledTimes(1);
        expect(editor.fetchDrawingData).toHaveBeenCalledWith(true);
    });

    test('PM-425: onKeyDown awaits _activeDragCommitPromise for Delete, Cmd+Shift+B, and ArrowRight but ignores Shift', async () => {
        const makeEditor = (deferred) => {
            const editor = Object.create(OutlineEditor.prototype);
            editor.active = true;
            editor._hasOpenDragTransaction = false;
            editor._activeDragCommitPromise = deferred.promise;
            editor.selectedDrawingId = 'L1';
            editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            editor.selectedAnchors = [];
            editor.selectedComponents = [];
            editor.selectedSidebearingHandle = null;
            editor.selectedGuideHandle = null;
            editor.selectedTransientAnchor = null;
            editor._keyboardPreviewInFlightPromise = () => null;
            editor.hasPendingKeyboardPreviewCommit = () => false;
            editor.deleteSelectedNodes = jest.fn().mockResolvedValue(undefined);
            editor.toggleBackgroundDrawingEditing = jest
                .fn()
                .mockResolvedValue(true);
            editor.getArrowKeyNudgeDelta = jest.fn((event) =>
                event.key === 'ArrowRight' ? { dx: 1, dy: 0 } : null
            );
            editor.getCurrentKeyboardSelectionHistoryDesc = jest.fn(
                () => 'Move point'
            );
            editor.checkOutlineWriteAllowed = jest.fn(() => true);
            editor.ensureGlyphModelRebuildSubscription = jest.fn();
            editor.capturePreviewEditBaseline = jest.fn();
            editor.queueKeyboardPreviewMovement = jest.fn();
            return editor;
        };

        // Case 1: Delete
        const d1 = makeDeferred();
        const e1 = makeEditor(d1);
        const p1 = e1.onKeyDown({
            key: 'Delete',
            code: 'Delete',
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
            preventDefault: jest.fn()
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(e1.deleteSelectedNodes).not.toHaveBeenCalled();
        e1._activeDragCommitPromise = null;
        d1.resolve();
        await p1;
        expect(e1.deleteSelectedNodes).toHaveBeenCalledTimes(1);

        // Case 2: Cmd+Shift+B
        const d2 = makeDeferred();
        const e2 = makeEditor(d2);
        const p2 = e2.onKeyDown({
            key: 'B',
            code: 'KeyB',
            metaKey: true,
            ctrlKey: false,
            shiftKey: true,
            altKey: false,
            preventDefault: jest.fn()
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(e2.toggleBackgroundDrawingEditing).not.toHaveBeenCalled();
        e2._activeDragCommitPromise = null;
        d2.resolve();
        await p2;
        expect(e2.toggleBackgroundDrawingEditing).toHaveBeenCalledTimes(1);

        // Case 3: ArrowRight
        const d3 = makeDeferred();
        const e3 = makeEditor(d3);
        const p3 = e3.onKeyDown({
            key: 'ArrowRight',
            code: 'ArrowRight',
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
            preventDefault: jest.fn()
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(e3.queueKeyboardPreviewMovement).not.toHaveBeenCalled();
        e3._activeDragCommitPromise = null;
        d3.resolve();
        await p3;
        expect(e3.queueKeyboardPreviewMovement).toHaveBeenCalledTimes(1);

        // Case 4: Modifier-only key (Shift) does not await prepareForHistoryUndoRedo
        const d4 = makeDeferred();
        const e4 = makeEditor(d4);
        e4.prepareForHistoryUndoRedo = jest.fn();
        await e4.onKeyDown({
            key: 'Shift',
            code: 'ShiftLeft',
            metaKey: false,
            ctrlKey: false,
            shiftKey: true,
            altKey: false,
            preventDefault: jest.fn()
        });
        expect(e4.prepareForHistoryUndoRedo).not.toHaveBeenCalled();
    });

    test('PM-426: fetchDrawingData(true) does not overwrite drawingData while isDragCommitInFlight is true', async () => {
        const interpolateSpy = jest
            .spyOn(fontInterpolation, 'interpolateGlyph')
            .mockResolvedValue({
                width: 600,
                shapes: [rect(0, 0, 100, 100)],
                anchors: [],
                guides: []
            });
        try {
            const draggedData = {
                width: 600,
                shapes: [rect(50, 50, 350, 350)],
                anchors: [],
                guides: []
            };
            const staleModelData = {
                width: 600,
                shapes: [rect(0, 0, 300, 300)],
                anchors: [],
                guides: []
            };
            const editor = Object.create(OutlineEditor.prototype);
            editor._activeDragCommitPromise = new Promise(() => {});
            editor._drawingDataFetchGeneration = 0;
            editor.selectedDrawingId = 'L1';
            editor.drawingData = draggedData;
            editor.protectPendingPreviewBeforeReload = () => 'proceed';
            editor.ensureGlyphModelRebuildSubscription = jest.fn();
            editor.clearQueuedInterpolationRequest = jest.fn();
            editor.resolveExactDrawingTarget = () => ({
                glyphName: 'A',
                selectionGlyphName: 'A'
            });
            editor.getExactDrawingDataForSelection = jest.fn(
                () => staleModelData
            );
            editor.applyExactSelectedDrawingData = jest.fn();
            editor.finalizeFetchedDrawingData = jest.fn();
            editor.getRootDrawingModel = () => ({ is_background: false });
            editor.getUserspaceLocationForDrawing = () => ({ wght: 400 });
            editor.getRootFeatureVariationDrawingIds = () => null;
            editor.hasPendingKeyboardPreviewCommit = () => false;

            await editor.fetchDrawingData(true);

            expect(editor.applyExactSelectedDrawingData).not.toHaveBeenCalled();
            expect(editor.finalizeFetchedDrawingData).not.toHaveBeenCalled();
            expect(editor.drawingData).toBe(draggedData);
        } finally {
            interpolateSpy.mockRestore();
        }
    });

    test('PM-426: autoSelectMatchingDrawing awaits _activeDragCommitPromise before mutating selectedDrawingId', async () => {
        const dragCommit = makeDeferred();
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.suppressAutoDrawingMatching = false;
        editor._hasOpenDragTransaction = false;
        editor._activeDragCommitPromise = dragCommit.promise;
        editor.selectedDrawingId = 'L1';
        editor.isInterpolating = false;
        editor.parseGlyphStack = () => [];
        editor.getAuthoringRootGlyphName = () => 'A';
        editor.isEditingComponent = () => false;
        editor.getTransitionPreviousDrawingModel = () => null;
        editor.getCurrentDrawingModel = () => null;
        editor.findMatchingDrawingForActiveEdit = jest.fn(() => null);
        editor.updateDrawingSelection = jest.fn();
        editor.interpolateCurrentGlyph = jest.fn().mockResolvedValue(undefined);
        editor.syncEditToolAvailability = jest.fn();
        editor.buildGlyphStack = jest.fn();
        editor.glyphCanvas = { updatePropertyPanel: jest.fn() };

        const autoPromise = editor.autoSelectMatchingDrawing({
            skipRender: true
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(editor.findMatchingDrawingForActiveEdit).not.toHaveBeenCalled();
        expect(editor.selectedDrawingId).toBe('L1');

        editor._activeDragCommitPromise = null;
        dragCommit.resolve();
        await autoPromise;

        expect(editor.findMatchingDrawingForActiveEdit).toHaveBeenCalledTimes(
            1
        );
    });

    test('PM-426: GlyphCanvas.updatePropertiesUI skips autoSelectMatchingDrawing while isDragCommitInFlight is true', async () => {
        const { GlyphCanvas } = require('../js/glyph-canvas');
        const canvas = Object.create(GlyphCanvas.prototype);
        const section = document.createElement('div');
        canvas.propertiesSection = section;
        canvas.axesManager = null;
        canvas.textRunEditor = {
            selectedGlyphIndex: 0,
            shapedGlyphs: [{ g: 1 }]
        };
        canvas.outlineEditor = {
            active: true,
            draggingSomething: false,
            isDragCommitInFlight: true,
            autoSelectMatchingDrawing: jest.fn(),
            updateDrawingSelection: jest.fn(),
            performHitDetection: jest.fn()
        };
        canvas.displayStationsList = jest.fn().mockResolvedValue(undefined);
        canvas.displayInstancesList = jest.fn().mockResolvedValue(undefined);
        canvas.render = jest.fn();

        await canvas.updatePropertiesUI();

        expect(
            canvas.outlineEditor.autoSelectMatchingDrawing
        ).not.toHaveBeenCalled();
        expect(canvas.render).not.toHaveBeenCalled();
    });

    test('PM-426: selectFeatureVariation and runDrawingContextAction await prepareForHistoryUndoRedo while isDragCommitInFlight is true', async () => {
        const { GlyphCanvas } = require('../js/glyph-canvas');
        const originalFontModel = window.currentFontModel;
        const dragCommit = makeDeferred();
        const variation = {
            id: 'var-1',
            axisRules: [{ axisTag: 'wght', min: 500 }],
            drawings: []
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
            addFeatureVariation: jest.fn(() => variation),
            removeFeatureVariation: jest.fn()
        };
        const fontModel = {
            axes: [{ tag: 'wght', min: 100, default: 400, max: 900 }],
            stations: [{ id: 'M1', name: 'Regular', location: { wght: 400 } }],
            glyphs: [sourceGlyph],
            findGlyph: jest.fn(() => sourceGlyph),
            resolveGlyphView: jest.fn(() => sourceGlyph)
        };
        window.currentFontModel = fontModel;
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel });
        const fetchGlyphDataSpy = jest
            .spyOn(fontManager, 'fetchGlyphData')
            .mockResolvedValue({
                glyphName: 'A',
                layers: [{ id: 'M1' }]
            });

        const container = document.createElement('div');
        document.body.appendChild(container);
        try {
            const canvas = Object.create(GlyphCanvas.prototype);
            canvas.outlineEditor = {
                active: true,
                selectedDrawingId: 'M1',
                draggingSomething: false,
                isDragCommitInFlight: true,
                hasOpenDragTransaction: false,
                prepareForHistoryUndoRedo: jest.fn(async () => {
                    await dragCommit.promise;
                    canvas.outlineEditor.isDragCommitInFlight = false;
                }),
                flushPendingKeyboardPreviewCommit: jest
                    .fn()
                    .mockResolvedValue(undefined),
                reinterpolateDrawingById: jest
                    .fn()
                    .mockResolvedValue(undefined),
                isEditingComponent: jest.fn(() => false),
                getAuthoringRootGlyphName: jest.fn(() => 'A'),
                parseGlyphStack: jest.fn(() => [{ glyphName: 'A' }]),
                getSelectedRootFeatureVariationId: jest.fn(() => null),
                setRootFeatureVariationSelection: jest.fn(),
                autoSelectMatchingDrawing: jest
                    .fn()
                    .mockResolvedValue(undefined),
                interpolateCurrentGlyph: jest.fn().mockResolvedValue(undefined),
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
            canvas.hasPendingKeyboardPreviewCommitToFlush = jest.fn(
                () => false
            );
            canvas.updatePropertiesUI = jest.fn().mockResolvedValue(undefined);
            canvas.render = jest.fn();

            await canvas.displayStationsList(container, false);

            // 1. selectFeatureVariation waits for prepareForHistoryUndoRedo
            const varItem = container.querySelector(
                '.editor-feature-variation-item[data-feature-variation-id="var-1"]'
            );
            expect(varItem).not.toBeNull();
            varItem.click();
            await Promise.resolve();
            await Promise.resolve();

            expect(
                canvas.outlineEditor.prepareForHistoryUndoRedo
            ).toHaveBeenCalledTimes(1);
            expect(
                canvas.outlineEditor.setRootFeatureVariationSelection
            ).not.toHaveBeenCalled();

            dragCommit.resolve();
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(
                canvas.outlineEditor.setRootFeatureVariationSelection
            ).toHaveBeenCalledWith('var-1', { clearDrawingSelection: true });

            // 2. runDrawingContextAction waits for prepareForHistoryUndoRedo
            const dragCommit2 = makeDeferred();
            canvas.outlineEditor.isDragCommitInFlight = true;
            canvas.outlineEditor.prepareForHistoryUndoRedo = jest.fn(
                async () => {
                    await dragCommit2.promise;
                    canvas.outlineEditor.isDragCommitInFlight = false;
                }
            );
            const drawingItem = container.querySelector(
                '.editor-drawing-item[data-drawing-id="M1"]'
            );
            expect(drawingItem).not.toBeNull();
            drawingItem.dispatchEvent(
                new MouseEvent('contextmenu', {
                    bubbles: true,
                    cancelable: true,
                    clientX: 10,
                    clientY: 10
                })
            );
            drawingItem._tippy?.props?.onShown?.(drawingItem._tippy);
            const reinterpItem = document.querySelector(
                '.plugin-menu-item[data-action="reinterpolate-drawing"]'
            );
            expect(reinterpItem).not.toBeNull();
            reinterpItem.click();
            await new Promise((resolve) =>
                requestAnimationFrame(() =>
                    requestAnimationFrame(() => setTimeout(resolve, 0))
                )
            );

            expect(
                canvas.outlineEditor.prepareForHistoryUndoRedo
            ).toHaveBeenCalledTimes(1);
            expect(
                canvas.outlineEditor.reinterpolateDrawingById
            ).not.toHaveBeenCalled();

            dragCommit2.resolve();
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(
                canvas.outlineEditor.reinterpolateDrawingById
            ).toHaveBeenCalledWith(
                'M1',
                expect.objectContaining({
                    glyphName: 'A',
                    changeSource: 'drawing-reinterpolate-context-menu',
                    selectNewDrawing: true
                })
            );
        } finally {
            document
                .querySelectorAll('.editor-drawing-list-context-menu-backdrop')
                .forEach((el) => el.remove());
            container.remove();
            fetchGlyphDataSpy.mockRestore();
            currentFontSpy.mockRestore();
            window.currentFontModel = originalFontModel;
        }
    });
});
