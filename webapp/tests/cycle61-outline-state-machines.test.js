import { OutlineEditor } from '../js/glyph-canvas/outline-editor';

function createMinimalEditor() {
    const editor = Object.create(OutlineEditor.prototype);
    editor.active = true;
    editor.isPreviewMode = false;
    editor.cmdKeyPressed = false;
    editor.altKeyPressed = false;
    editor.shiftKeyPressed = false;
    editor.selectedPoints = [];
    editor.selectedAnchors = [];
    editor.selectedComponents = [];
    editor.selectedPenPointIds = new Set();
    editor.drawingData = null;
    editor.currentGlyphName = 'A';
    editor.selectedDrawingId = 'master-1';
    editor._lastDragSaveTime = 0;
    editor._interactionState = { kind: 'idle' };
    editor._keyboardPreviewCommitState = {
        kind: 'idle',
        sidebearingActive: false
    };
    editor._sidebearingPreviewGate = {
        reset: jest.fn(),
        isPending: false,
        release: jest.fn(() => ({ wasDirty: false }))
    };
    editor.livePreviewEditFunnel = {
        clearQueued: jest.fn()
    };
    editor.glyphCanvas = {
        render: jest.fn(),
        updatePropertyPanel: jest.fn(),
        updateCursorStyle: jest.fn(),
        startModifierFocusWatch: jest.fn(),
        stopModifierFocusWatch: jest.fn(),
        getCurrentGlyphName: jest.fn(() => 'A'),
        textRunEditor: {
            shapedGlyphs: [
                { ax: 500, explicitGlyphName: 'A' },
                { ax: 600, explicitGlyphName: 'B' }
            ]
        },
        stackPreviewAnimator: {
            shouldRenderStackPreview: jest.fn(() => false)
        }
    };
    editor.getCurrentDrawingDataFromStack = jest.fn(() => editor.drawingData);
    editor.getCurrentDrawingId = jest.fn(() => editor.selectedDrawingId);
    editor.getAuthoringGlyphName = jest.fn((name) => name);
    editor.parseGlyphStack = jest.fn(() => [{ glyphName: 'A' }]);
    editor.performHitDetection = jest.fn();
    editor.notifyEditToolsChanged = jest.fn();
    editor.syncCurrentExactDrawingDataFromModel = jest.fn();
    editor.clearNonPointSelection = jest.fn();
    editor.dispatchStandaloneGlyphChanged = jest.fn();
    editor.queueLiveVisibleOutlineDependentRefresh = jest.fn();
    editor.finalizePendingCommandPathEdit =
        OutlineEditor.prototype.finalizePendingCommandPathEdit.bind(editor);
    editor.queueStructuralOutlineCompileFromModel = jest.fn();
    editor.saveDrawingData = jest.fn(() => Promise.resolve(null));
    editor.resetPathDrawingState();
    editor.resetPointDragSnapState();
    editor.resetPenStrokeDragState();
    editor.resetSidebearingDragSessionState();
    editor.resetPenLiveCompileState();
    return editor;
}

function makePenHandle() {
    return {
        cx: 100,
        cy: 200,
        tx: 1,
        ty: 0,
        segmentIndex: 0,
        t: 0.5,
        leftWidth: 20,
        rightWidth: 20,
        angleDeg: 0,
        isCorner: false,
        cornerCut: false,
        outerIsLeft: true
    };
}

function makePenDragPayload(overrides = {}) {
    return {
        contourIndex: 0,
        pointId: 'pp-1',
        part: 'left',
        startHandle: makePenHandle(),
        skeletonNodeIndex: null,
        startNodePos: null,
        startPrevSeg: null,
        startNextSeg: null,
        startInnerFoldLimit: null,
        moved: false,
        ...overrides
    };
}

function makePenThicknessPayload(overrides = {}) {
    return {
        startGlyphX: 10,
        startGlyphY: 20,
        entries: [
            {
                contourIndex: 0,
                pointId: 'pp-1',
                startHandle: makePenHandle(),
                isTerminal: false
            }
        ],
        moved: false,
        ...overrides
    };
}

describe('Cycle 61 outline-editor state machines and P1 PathDrawingState fix', () => {
    describe('P1 PathDrawingState suppression', () => {
        const activeSession = {
            shapeIndex: 0,
            pathIndex: 0,
            edge: 'end',
            startedFromExistingPath: false,
            originNodeIndex: 0,
            segmentCount: 1,
            outgoingHandle: null
        };

        test('setSuppressEndpointSeedUntilCmdUp(true) resets active-path to idle with suppression enabled', () => {
            const editor = createMinimalEditor();
            editor.cmdKeyPressed = true;
            editor._pathDrawingState = {
                kind: 'active-path',
                session: activeSession,
                undoStack: [],
                pendingCommandEdit: { didDraw: true, didConvertLine: false }
            };

            editor.setSuppressEndpointSeedUntilCmdUp(true);
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: true,
                pendingCommandEdit: { didDraw: true, didConvertLine: false }
            });
            expect(editor.activePathDrawingSession).toBeNull();
        });

        test('setSuppressEndpointSeedUntilCmdUp(false) does not abort an active-path session', () => {
            const editor = createMinimalEditor();
            editor._pathDrawingState = {
                kind: 'active-path',
                session: activeSession,
                undoStack: [],
                pendingCommandEdit: null
            };

            editor.setSuppressEndpointSeedUntilCmdUp(false);
            expect(editor.pathDrawingState.kind).toBe('active-path');
            expect(editor.activePathDrawingSession).toBe(activeSession);
        });

        test('_finalizeSelectedPointAfterPathEdit with suppressCommandSeed resets dragging-handle to idle and suppresses seeding', () => {
            const editor = createMinimalEditor();
            editor.cmdKeyPressed = true;
            editor._pathDrawingState = {
                kind: 'dragging-handle',
                session: activeSession,
                undoStack: [],
                pendingCommandEdit: { didDraw: false, didConvertLine: true },
                handleDrag: {
                    session: activeSession,
                    nodeIndex: 1,
                    anchor: { x: 100, y: 0 },
                    incomingHandleIndex: null,
                    incomingLineDirection: null,
                    freeCornerHandle: false,
                    sessionWasActiveBeforeDrag: true,
                    startClientX: 1,
                    startClientY: 2,
                    hasDragged: true
                }
            };

            editor._finalizeSelectedPointAfterPathEdit(
                { name: 'A' },
                { contourIndex: 0, nodeIndex: 1 },
                { suppressCommandSeed: true }
            );

            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: true,
                pendingCommandEdit: { didDraw: false, didConvertLine: true }
            });
            expect(editor.isEndpointSeedSuppressedUntilCmdUp()).toBe(true);
            expect(editor.performHitDetection).toHaveBeenCalledWith(null);

            editor.setCommandKeyPressed(false, false);
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: false,
                pendingCommandEdit: null
            });
        });

        test('openClosedPathAtNode suppresses command seeding even when pathDrawingState is active-path', () => {
            const editor = createMinimalEditor();
            editor.cmdKeyPressed = true;
            const pathModel = {
                closed: true,
                nodes: [
                    { x: 0, y: 0, nodetype: 'Line' },
                    { x: 100, y: 0, nodetype: 'Line' },
                    { x: 100, y: 100, nodetype: 'Line' }
                ],
                _openClosedPathAtNode: jest.fn(() => true)
            };
            const drawingModel = {
                paths: [pathModel]
            };
            const glyphModel = { name: 'A' };
            editor.drawingData = {
                shapes: [
                    {
                        nodes: pathModel.nodes,
                        closed: true
                    }
                ]
            };
            editor.getActiveDrawingContext = jest.fn(() => ({
                glyph: glyphModel,
                drawing: drawingModel,
                linkedDrawings: []
            }));
            editor.resolveActiveDrawingPathIndex = jest.fn(() => 0);
            editor.checkOutlineWriteAllowed = jest.fn(() => true);
            editor.withSyncTransaction = jest.fn((_label, fn) => fn());
            editor.recomputeMetricsKeysForGlyph = jest.fn(() => new Set());
            editor.syncCurrentContourDataFromModel = jest.fn();
            editor.commitStructuralOutlineChange = jest.fn();
            editor.refreshKeyedMetricsAfterStructuralEdit = jest.fn();
            editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
            editor._pathDrawingState = {
                kind: 'active-path',
                session: activeSession,
                undoStack: [],
                pendingCommandEdit: { didDraw: true, didConvertLine: false }
            };

            const ok = editor.openClosedPathAtNode({
                contourIndex: 0,
                nodeIndex: 1
            });

            expect(ok).toBe(true);
            expect(pathModel._openClosedPathAtNode).toHaveBeenCalledWith(1);
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: true,
                pendingCommandEdit: { didDraw: true, didConvertLine: false }
            });
        });

        test('splitOpenPathAtNode suppresses command seeding even when pathDrawingState is dragging-handle', () => {
            const editor = createMinimalEditor();
            editor.cmdKeyPressed = true;
            const pathModel = {
                closed: false,
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move' },
                    { x: 50, y: 0, nodetype: 'Line' },
                    { x: 100, y: 0, nodetype: 'Line' }
                ]
            };
            const drawingModel = {
                paths: [pathModel],
                splitOpenPathAtNode: jest.fn(() => ({
                    shapeIndex: 0,
                    insertedShapeIndex: 1
                }))
            };
            const glyphModel = { name: 'A' };
            editor.drawingData = {
                shapes: [
                    {
                        nodes: pathModel.nodes,
                        closed: false
                    }
                ]
            };
            editor.getActiveDrawingContext = jest.fn(() => ({
                glyph: glyphModel,
                drawing: drawingModel,
                linkedDrawings: []
            }));
            editor.resolveActiveDrawingPathIndex = jest.fn(() => 0);
            editor.checkOutlineWriteAllowed = jest.fn(() => true);
            editor.withSyncTransaction = jest.fn((_label, fn) => fn());
            editor.recomputeMetricsKeysForGlyph = jest.fn(() => new Set());
            editor.syncCurrentContourDataFromModel = jest.fn();
            editor.commitStructuralOutlineChange = jest.fn();
            editor.refreshKeyedMetricsAfterStructuralEdit = jest.fn();
            editor.getBoundingBoxCenterScreenPosition = jest.fn(() => null);
            editor._pathDrawingState = {
                kind: 'dragging-handle',
                session: activeSession,
                undoStack: [],
                pendingCommandEdit: { didDraw: true, didConvertLine: false },
                handleDrag: {
                    session: activeSession,
                    nodeIndex: 1,
                    anchor: { x: 50, y: 0 },
                    incomingHandleIndex: null,
                    incomingLineDirection: null,
                    freeCornerHandle: false,
                    sessionWasActiveBeforeDrag: true,
                    startClientX: 1,
                    startClientY: 2,
                    hasDragged: true
                }
            };

            const ok = editor.splitOpenPathAtNode({
                contourIndex: 0,
                nodeIndex: 1
            });

            expect(ok).toBe(true);
            expect(drawingModel.splitOpenPathAtNode).toHaveBeenCalledWith(0, 1);
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: true,
                pendingCommandEdit: { didDraw: true, didConvertLine: false }
            });
            expect(editor.selectedPoints).toEqual([
                { contourIndex: 1, nodeIndex: 0 }
            ]);
        });

        test('abortActivePathDrawingSession atomically suppresses cmd seed when cmd is held', () => {
            const editor = createMinimalEditor();
            editor.cmdKeyPressed = true;
            editor.drawingData = {
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Move', smooth: false },
                            { x: 80, y: 0, nodetype: 'Curve', smooth: true }
                        ],
                        closed: false
                    }
                ]
            };
            editor._pathDrawingState = {
                kind: 'active-path',
                session: activeSession,
                undoStack: [],
                pendingCommandEdit: null
            };

            expect(editor.abortActivePathDrawingSession()).toBe(true);
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: true,
                pendingCommandEdit: null
            });
        });
    });

    describe('PenStrokeDragState', () => {
        test('starts idle and ignores hud/fence writes while idle', () => {
            const editor = createMinimalEditor();
            expect(editor.penStrokeDragState).toEqual({ kind: 'idle' });
            expect(editor.activePenDrag).toBeNull();
            expect(editor.activePenThicknessDrag).toBeNull();
            expect(editor.activePenHud).toBeNull();
            expect(editor.activePenFenceState).toBeNull();
            expect(editor.draggingSomething).toBe(false);

            editor.activePenHud = {
                text: 'stale',
                accent: '#fff',
                mouseX: 1,
                mouseY: 2
            };
            editor.activePenFenceState = {
                contourIndex: 0,
                pointId: 'pp-1',
                hitAngleFence: true,
                hitInnerFoldFence: false,
                snappedCenter: false
            };
            expect(editor.penStrokeDragState).toEqual({ kind: 'idle' });
            expect(editor.activePenHud).toBeNull();
            expect(editor.activePenFenceState).toBeNull();
        });

        test('enforces mutual exclusion between handle drag and thickness drag and scopes fenceState to handle drag', () => {
            const editor = createMinimalEditor();
            const handleDrag = makePenDragPayload();
            const hud = {
                text: 'W 40 · ∠ 0°',
                accent: '#38bdf8',
                mouseX: 120,
                mouseY: 80
            };
            const fence = {
                contourIndex: 0,
                pointId: 'pp-1',
                hitAngleFence: true,
                hitInnerFoldFence: false,
                snappedCenter: false
            };

            editor.activePenDrag = handleDrag;
            editor.activePenHud = hud;
            editor.activePenFenceState = fence;

            expect(editor.penStrokeDragState).toEqual({
                kind: 'dragging-handle',
                drag: handleDrag,
                hud,
                fenceState: fence
            });
            expect(editor.activePenThicknessDrag).toBeNull();
            expect(editor.draggingSomething).toBe(true);

            const thicknessDrag = makePenThicknessPayload();
            editor.activePenThicknessDrag = thicknessDrag;
            expect(editor.penStrokeDragState).toEqual({
                kind: 'dragging-thickness',
                drag: thicknessDrag,
                hud: null
            });
            expect(editor.activePenDrag).toBeNull();
            expect(editor.activePenFenceState).toBeNull();

            // Thickness drag allows hud but rejects fenceState
            const tHud = {
                text: 'ΔX +5 · ΔY 0',
                accent: '#34d399',
                mouseX: 125,
                mouseY: 80
            };
            editor.activePenHud = tHud;
            editor.activePenFenceState = fence;
            expect(editor.activePenHud).toEqual(tHud);
            expect(editor.activePenFenceState).toBeNull();

            // Clearing handle drag does NOT clobber active thickness drag
            editor.activePenDrag = null;
            expect(editor.penStrokeDragState.kind).toBe('dragging-thickness');

            editor.resetPenStrokeDragState();
            expect(editor.penStrokeDragState).toEqual({ kind: 'idle' });
            expect(editor.activePenDrag).toBeNull();
            expect(editor.activePenThicknessDrag).toBeNull();
            expect(editor.activePenHud).toBeNull();
            expect(editor.activePenFenceState).toBeNull();
            expect(editor.draggingSomething).toBe(false);
        });
    });

    describe('SidebearingDragSessionState', () => {
        test('starts idle with all projected getters empty/null/false/0', () => {
            const editor = createMinimalEditor();
            expect(editor.sidebearingDragSessionState).toEqual({
                kind: 'idle'
            });
            expect(editor._sidebearingDragFrame).toBeNull();
            expect(editor._sidebearingPaintFrame).toBeNull();
            expect(editor._sidebearingPointerBaselineReady).toBe(false);
            expect(editor.activeSidebearingDragLayout).toBeNull();
            expect(editor._pendingSidebearingBboxCenterAnchorScreen).toBeNull();
            expect(editor._pendingSidebearingBackgroundDeltaX).toBe(0);
            expect(editor._sidebearingAffectedGlyphNames.size).toBe(0);
            expect(editor._lastLiveSidebearingAdvances).toEqual({});
            expect(editor._liveSidebearingSessionStartWidths).toEqual({});
            expect(editor._liveSidebearingSessionStartShapedAx).toBeNull();
            expect(editor._lastLiveSidebearingPreviewTargets).toEqual([]);
            expect(editor._lastLiveSidebearingRecomposeTargets).toEqual([]);
            expect(editor._lastLiveSidebearingWidthGlyphNames.size).toBe(0);
            expect(editor._pendingSidebearingCommitSync).toBeNull();
        });

        test('transitions idle -> dragging -> settling -> idle and gates pointerBaselineReady to dragging', () => {
            const editor = createMinimalEditor();

            // Writing pointerBaselineReady while idle is ignored
            editor._sidebearingPointerBaselineReady = true;
            expect(editor.sidebearingDragSessionState).toEqual({
                kind: 'idle'
            });

            editor.isDraggingSidebearing = true;
            expect(editor.sidebearingDragSessionState.kind).toBe('dragging');
            expect(editor._sidebearingPointerBaselineReady).toBe(false);

            editor._sidebearingPointerBaselineReady = true;
            editor.activeSidebearingDragLayout = { width: 640 };
            editor._pendingSidebearingBboxCenterAnchorScreen = { x: 10, y: 20 };
            editor._pendingSidebearingBackgroundDeltaX = 15;
            expect(editor._sidebearingPointerBaselineReady).toBe(true);

            // Ending drag keeps remaining session data in settling without pointerBaselineReady
            editor.isDraggingSidebearing = false;
            expect(editor.sidebearingDragSessionState.kind).toBe('settling');
            expect(
                'pointerBaselineReady' in editor.sidebearingDragSessionState
            ).toBe(false);
            expect(editor._sidebearingPointerBaselineReady).toBe(false);
            expect(editor.activeSidebearingDragLayout).toEqual({ width: 640 });

            // Clearing remaining fields collapses settling -> idle
            editor.activeSidebearingDragLayout = null;
            editor._pendingSidebearingBboxCenterAnchorScreen = null;
            editor._pendingSidebearingBackgroundDeltaX = 0;
            expect(editor.sidebearingDragSessionState).toEqual({
                kind: 'idle'
            });
        });

        test('resetLiveSidebearingRefreshState cancels frames and respects preservePendingBboxAnchor', () => {
            const origCancel = global.cancelAnimationFrame;
            const cancelled = [];
            global.cancelAnimationFrame = jest.fn((id) => cancelled.push(id));
            try {
                const editor = createMinimalEditor();
                editor.isDraggingSidebearing = true;
                editor._sidebearingDragFrame = 101;
                editor._sidebearingPaintFrame = 202;
                editor.activeSidebearingDragLayout = { width: 500 };
                editor._pendingSidebearingBboxCenterAnchorScreen = {
                    x: 33,
                    y: 44
                };
                editor._lastLiveSidebearingAdvances = { A: 500 };
                editor._lastLiveSidebearingPreviewTargets = [
                    { glyphName: 'A', layerId: 'm1' }
                ];
                editor._pendingSidebearingCommitSync = {
                    changedDrawingTargets: [{ glyphName: 'A', layerId: 'm1' }],
                    workerReplayTargets: [{ glyphName: 'A', layerId: 'm1' }],
                    affectedGlyphNames: new Set(['A']),
                    recomposeTargets: []
                };

                editor.resetLiveSidebearingRefreshState({
                    preservePendingBboxAnchor: true
                });

                expect(cancelled).toEqual([101, 202]);
                expect(editor.sidebearingDragSessionState.kind).toBe(
                    'settling'
                );
                expect(
                    editor._pendingSidebearingBboxCenterAnchorScreen
                ).toEqual({ x: 33, y: 44 });
                expect(editor._sidebearingDragFrame).toBeNull();
                expect(editor._sidebearingPaintFrame).toBeNull();
                expect(editor.activeSidebearingDragLayout).toBeNull();
                expect(editor._lastLiveSidebearingAdvances).toEqual({});
                expect(editor._lastLiveSidebearingPreviewTargets).toEqual([]);
                expect(editor._pendingSidebearingCommitSync).toBeNull();

                editor.resetLiveSidebearingRefreshState();
                expect(editor.sidebearingDragSessionState).toEqual({
                    kind: 'idle'
                });
            } finally {
                global.cancelAnimationFrame = origCancel;
            }
        });

        test('ensureLiveSidebearingSessionBaselines promotes idle -> settling and captures baselines', () => {
            const editor = createMinimalEditor();
            editor.ensureLiveSidebearingSessionBaselines({ A: 480, B: 520 });
            expect(editor.sidebearingDragSessionState.kind).toBe('settling');
            expect(editor._liveSidebearingSessionStartWidths).toEqual({
                A: 480,
                B: 520
            });
            expect(editor._liveSidebearingSessionStartShapedAx).toEqual([
                500, 600
            ]);
        });

        test('switching interaction flag away from dragging-sidebearing ends the sidebearing drag phase', () => {
            const editor = createMinimalEditor();
            editor.isDraggingSidebearing = true;
            editor._sidebearingPointerBaselineReady = true;
            editor._pendingSidebearingBboxCenterAnchorScreen = { x: 1, y: 2 };

            editor.setInteractionFlag('dragging-anchor', true);
            expect(editor.sidebearingDragSessionState.kind).toBe('settling');
            expect(editor._sidebearingPointerBaselineReady).toBe(false);
        });
    });

    describe('PenLiveCompileState', () => {
        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        test('transitions idle -> scheduled -> in-flight -> idle and preserves queued dirty reschedule', async () => {
            const editor = createMinimalEditor();
            editor.activePenDrag = makePenDragPayload({ moved: true });

            let resolveFirst;
            let resolveSecond;
            editor.saveDrawingData = jest
                .fn()
                .mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            resolveFirst = resolve;
                        })
                )
                .mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            resolveSecond = resolve;
                        })
                );

            expect(editor.penLiveCompileState).toEqual({
                kind: 'idle',
                cancelGeneration: 0,
                didSave: false
            });

            editor.schedulePenDragLiveCompile();
            expect(editor.penLiveCompileState.kind).toBe('scheduled');
            expect(editor.penLiveCompileState.dirty).toBe(true);
            const firstTimer = editor.penLiveCompileState.timer;

            // Calling again while scheduled must not allocate a second timer
            editor.schedulePenDragLiveCompile();
            expect(editor.penLiveCompileState.kind).toBe('scheduled');
            expect(editor.penLiveCompileState.timer).toBe(firstTimer);

            jest.advanceTimersByTime(60);
            expect(editor.penLiveCompileState.kind).toBe('in-flight');
            expect(editor.penLiveCompileState.dirtyQueued).toBe(false);
            expect(editor.saveDrawingData).toHaveBeenCalledTimes(1);

            // Dirty update arriving during in-flight queues one follow-up
            editor.schedulePenDragLiveCompile();
            expect(editor.penLiveCompileState.kind).toBe('in-flight');
            expect(editor.penLiveCompileState.dirtyQueued).toBe(true);

            resolveFirst(null);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(editor.penLiveCompileState.kind).toBe('scheduled');
            expect(editor.penLiveCompileState.didSave).toBe(true);
            expect(
                editor.queueLiveVisibleOutlineDependentRefresh
            ).toHaveBeenCalledTimes(1);

            jest.advanceTimersByTime(60);
            expect(editor.saveDrawingData).toHaveBeenCalledTimes(2);
            expect(editor.penLiveCompileState.kind).toBe('in-flight');

            resolveSecond(null);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(editor.penLiveCompileState).toEqual({
                kind: 'idle',
                cancelGeneration: 0,
                didSave: true
            });
        });

        test('cancelPenEditDragState while scheduled clears timer and bumps cancelGeneration', () => {
            const editor = createMinimalEditor();
            editor.activePenDrag = makePenDragPayload({ moved: true });
            editor._penLiveCompileDidSave = true;

            editor.schedulePenDragLiveCompile();
            expect(editor.penLiveCompileState.kind).toBe('scheduled');

            const result = editor.cancelPenEditDragState();
            expect(result).toEqual({ wasActive: true, didSave: true });
            expect(editor.penStrokeDragState).toEqual({ kind: 'idle' });
            expect(editor.penLiveCompileState).toEqual({
                kind: 'idle',
                cancelGeneration: 1,
                didSave: false
            });

            jest.advanceTimersByTime(100);
            expect(editor.saveDrawingData).not.toHaveBeenCalled();
        });

        test('cancelPenEditDragState while in-flight keeps promise reachable, clears dirtyQueued/didSave, and restores Y.Doc on stale resolve', async () => {
            const restoreGlyphsFromYDoc = jest.fn();
            const prevPatchSync = window.patchSyncEngine;
            window.patchSyncEngine = { restoreGlyphsFromYDoc };
            try {
                const editor = createMinimalEditor();
                editor.activePenDrag = makePenDragPayload({ moved: true });
                let resolveSave;
                editor.saveDrawingData = jest.fn(
                    () =>
                        new Promise((resolve) => {
                            resolveSave = resolve;
                        })
                );

                editor.schedulePenDragLiveCompile();
                jest.advanceTimersByTime(60);
                editor.schedulePenDragLiveCompile();
                expect(editor.penLiveCompileState.kind).toBe('in-flight');
                const inFlightPromise = editor.penLiveCompileState.promise;

                const cancelled = editor.cancelPenEditDragState();
                expect(cancelled).toEqual({ wasActive: true, didSave: false });
                expect(editor.penLiveCompileState).toEqual({
                    kind: 'in-flight',
                    cancelGeneration: 1,
                    didSave: false,
                    promise: inFlightPromise,
                    dirtyQueued: false
                });
                expect(editor._penLiveCompilePromise).toBe(inFlightPromise);

                resolveSave(null);
                await inFlightPromise;

                expect(editor.penLiveCompileState).toEqual({
                    kind: 'idle',
                    cancelGeneration: 1,
                    didSave: false
                });
                expect(restoreGlyphsFromYDoc).toHaveBeenCalledWith(['A']);
                expect(
                    editor.queueLiveVisibleOutlineDependentRefresh
                ).not.toHaveBeenCalled();
            } finally {
                window.patchSyncEngine = prevPatchSync;
            }
        });

        test('commitPenMutation enters reconciling and aborts cleanly if cancelled mid-reconcile', async () => {
            const restoreGlyphsFromYDoc = jest.fn();
            const prevPatchSync = window.patchSyncEngine;
            window.patchSyncEngine = { restoreGlyphsFromYDoc };
            try {
                const editor = createMinimalEditor();
                let sawReconciling = false;
                let resolveSave;
                editor.saveDrawingData = jest.fn(() => {
                    sawReconciling =
                        editor.penLiveCompileState.kind === 'reconciling';
                    return new Promise((resolve) => {
                        resolveSave = resolve;
                    });
                });

                const commitPromise = editor.commitPenMutation(
                    'Edit pen handle',
                    'pen-drag'
                );
                await Promise.resolve();
                expect(sawReconciling).toBe(true);
                expect(editor.penLiveCompileState.kind).toBe('reconciling');

                editor.cancelPenEditDragState();
                expect(editor.penLiveCompileState.kind).toBe('reconciling');
                expect(editor.penLiveCompileState.cancelGeneration).toBe(1);

                resolveSave(null);
                const committed = await commitPromise;

                expect(committed).toBe(false);
                expect(editor.penLiveCompileState).toEqual({
                    kind: 'idle',
                    cancelGeneration: 1,
                    didSave: false
                });
                expect(restoreGlyphsFromYDoc).toHaveBeenCalledWith(['A']);
            } finally {
                window.patchSyncEngine = prevPatchSync;
            }
        });

        test('synchronous throw from saveDrawingData recovers to idle', () => {
            const errSpy = jest
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            try {
                const editor = createMinimalEditor();
                editor.activePenDrag = makePenDragPayload({ moved: true });
                editor.saveDrawingData = jest.fn(() => {
                    throw new Error('boom');
                });

                editor.schedulePenDragLiveCompile();
                jest.advanceTimersByTime(60);

                expect(editor.penLiveCompileState).toEqual({
                    kind: 'idle',
                    cancelGeneration: 0,
                    didSave: false
                });
            } finally {
                errSpy.mockRestore();
            }
        });
    });
});
