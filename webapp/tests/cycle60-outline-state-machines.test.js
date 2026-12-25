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
    editor.drawingData = null;
    editor.glyphCanvas = {
        render: jest.fn(),
        updatePropertyPanel: jest.fn(),
        updateCursorStyle: jest.fn(),
        startModifierFocusWatch: jest.fn(),
        stopModifierFocusWatch: jest.fn(),
        stackPreviewAnimator: {
            shouldRenderStackPreview: jest.fn(() => false)
        }
    };
    editor.getCurrentDrawingDataFromStack = jest.fn(() => editor.drawingData);
    editor.performHitDetection = jest.fn();
    editor.notifyEditToolsChanged = jest.fn();
    editor.finalizePendingCommandPathEdit =
        OutlineEditor.prototype.finalizePendingCommandPathEdit.bind(editor);
    editor.queueStructuralOutlineCompileFromModel = jest.fn();
    editor.resetPathDrawingState();
    editor.resetPointDragSnapState();
    return editor;
}

describe('Cycle 60 outline-editor discriminated-union state machines', () => {
    describe('PathDrawingState', () => {
        test('starts idle with no session, no handle drag, no undo stack, and no pending edit', () => {
            const editor = createMinimalEditor();

            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: false,
                pendingCommandEdit: null
            });
            expect(editor.activePathDrawingSession).toBeNull();
            expect(editor.pendingCommandPathEdit).toBeNull();
            expect(editor.draggingSomething).toBe(false);
        });

        test('transitions idle -> active-path -> dragging-handle -> active-path and never loses session during handle drag', () => {
            const editor = createMinimalEditor();
            const session = {
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'end',
                startedFromExistingPath: false,
                originNodeIndex: 0,
                segmentCount: 1,
                outgoingHandle: null
            };
            editor.drawingData = {
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Move', smooth: false },
                            { x: 100, y: 0, nodetype: 'Line', smooth: false }
                        ],
                        closed: false
                    }
                ]
            };

            editor.activePathDrawingSession = session;
            expect(editor.pathDrawingState.kind).toBe('active-path');
            expect(editor.pathDrawingState.session).toBe(session);
            expect(editor.draggingSomething).toBe(false);

            editor.armPenDrawHandleDrag(
                session,
                1,
                { x: 100, y: 0 },
                null,
                { clientX: 200, clientY: 300 },
                false
            );
            expect(editor.pathDrawingState.kind).toBe('dragging-handle');
            expect(editor.pathDrawingState.session).toBe(session);
            expect(editor.pathDrawingState.handleDrag).toMatchObject({
                session,
                nodeIndex: 1,
                anchor: { x: 100, y: 0 },
                sessionWasActiveBeforeDrag: true,
                hasDragged: false
            });
            expect(editor.draggingSomething).toBe(true);

            editor.finishPenDrawHandleDrag();
            expect(editor.pathDrawingState.kind).toBe('active-path');
            expect(editor.pathDrawingState.session).toBe(session);
            expect(editor.draggingSomething).toBe(false);
        });

        test('clicking an inactive selected endpoint without dragging returns to idle cleanly on mouseup', () => {
            const editor = createMinimalEditor();
            const seedSession = {
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'end',
                startedFromExistingPath: true,
                originNodeIndex: 1,
                segmentCount: 0,
                outgoingHandle: null
            };
            editor.drawingData = {
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Move', smooth: false },
                            { x: 100, y: 0, nodetype: 'Line', smooth: false }
                        ],
                        closed: false
                    }
                ]
            };

            editor.armPenDrawHandleDrag(
                seedSession,
                1,
                { x: 100, y: 0 },
                null,
                { clientX: 50, clientY: 60 },
                true
            );
            expect(editor.pathDrawingState.kind).toBe('dragging-handle');
            expect(
                editor.pathDrawingState.handleDrag.sessionWasActiveBeforeDrag
            ).toBe(false);
            expect(editor.activePathDrawingSession).toBeNull();

            editor.finishPenDrawHandleDrag();
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: false,
                pendingCommandEdit: null
            });
            expect(editor.activePathDrawingSession).toBeNull();
        });

        test('resetPathDrawingState eliminates leaked undo stack, handle drag, and pending edit', () => {
            const editor = createMinimalEditor();
            const session = {
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'end',
                startedFromExistingPath: false,
                originNodeIndex: 0,
                segmentCount: 0,
                outgoingHandle: { x: 120, y: 10 }
            };
            editor._pathDrawingState = {
                kind: 'dragging-handle',
                session,
                undoStack: [
                    {
                        pathExistedBefore: false,
                        shapeIndex: 0,
                        pathIndex: 0,
                        drawingNodes: [],
                        session: null,
                        selectedNodeIndex: null,
                        tipSmooth: null
                    }
                ],
                pendingCommandEdit: { didDraw: true, didConvertLine: false },
                handleDrag: {
                    session,
                    nodeIndex: 0,
                    anchor: { x: 100, y: 0 },
                    incomingHandleIndex: null,
                    incomingLineDirection: null,
                    freeCornerHandle: false,
                    sessionWasActiveBeforeDrag: true,
                    startClientX: 10,
                    startClientY: 20,
                    hasDragged: true
                }
            };

            editor.resetPathDrawingState({
                suppressEndpointSeedUntilCmdUp: true,
                clearPendingEdit: false
            });
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: true,
                pendingCommandEdit: { didDraw: true, didConvertLine: false }
            });
            expect('undoStack' in editor.pathDrawingState).toBe(false);
            expect('handleDrag' in editor.pathDrawingState).toBe(false);
            expect('session' in editor.pathDrawingState).toBe(false);

            editor.resetPathDrawingState();
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: false,
                pendingCommandEdit: null
            });
        });

        test('abortActivePathDrawingSession resets to idle, suppresses cmd seed until cmd release, and clears on cmd release', () => {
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
            editor.activePathDrawingSession = {
                shapeIndex: 0,
                pathIndex: 0,
                edge: 'end',
                startedFromExistingPath: false,
                originNodeIndex: 0,
                segmentCount: 1,
                outgoingHandle: { x: 120, y: 0 }
            };

            expect(editor.abortActivePathDrawingSession()).toBe(true);
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: true,
                pendingCommandEdit: null
            });
            expect(editor.drawingData.shapes[0].nodes[1].smooth).toBe(false);
            expect(editor.abortActivePathDrawingSession()).toBe(false);

            editor.setCommandKeyPressed(false, false);
            expect(editor.pathDrawingState).toEqual({
                kind: 'idle',
                suppressEndpointSeedUntilCmdUp: false,
                pendingCommandEdit: null
            });
        });
    });

    describe('PointDragSnapState', () => {
        test('starts inactive with all derived getters null/false', () => {
            const editor = createMinimalEditor();

            expect(editor.pointDragSnapState).toEqual({ kind: 'inactive' });
            expect(editor.activeSnapTarget).toBeNull();
            expect(editor.snapDraggedNaturalPos).toBeNull();
            expect(editor.snapDragStartNodePos).toBeNull();
            expect(editor.isSnappedToCloseOpenPath).toBe(false);
        });

        test('enforces mutual exclusion between guide-or-node and close-open-path snaps', () => {
            const editor = createMinimalEditor();
            const guideTarget = {
                xSource: { x: 100, y: 0, source: 'guide' },
                ySource: null,
                snappedX: 100,
                snappedY: 42
            };
            const closeTarget = {
                shapeIndex: 0,
                pathIndex: 0,
                nodeIndex: 0,
                edge: 'start'
            };

            editor._pointDragSnapState = {
                kind: 'tracking',
                startMouse: { x: 10, y: 20 },
                startNodePos: { x: 100, y: 40 },
                dragStartPointPosition: { x: 100, y: 40 },
                connectionSourcePoint: { contourIndex: 0, nodeIndex: 3 },
                endpointsCoincidentAtStart: false,
                separatedFromCoincidentPair: true,
                naturalPos: { x: 102, y: 42 },
                snap: { kind: 'guide-or-node', target: guideTarget }
            };

            expect(editor.activeSnapTarget).toEqual(guideTarget);
            expect(editor.snapDraggedNaturalPos).toEqual({ x: 102, y: 42 });
            expect(editor.snapDragStartNodePos).toEqual({ x: 100, y: 40 });
            expect(editor.isSnappedToCloseOpenPath).toBe(false);

            // Transitioning to close-open-path replaces guide-or-node atomically
            editor._snappedOpenPathEndpointTarget = closeTarget;
            expect(editor.pointDragSnapState.snap).toEqual({
                kind: 'close-open-path',
                target: closeTarget
            });
            expect(editor.isSnappedToCloseOpenPath).toBe(true);
            expect(editor.activeSnapTarget).toBeNull();

            // Clearing isSnappedToCloseOpenPath also clears the endpoint target
            editor.isSnappedToCloseOpenPath = false;
            expect(editor.pointDragSnapState.snap).toEqual({ kind: 'none' });
            expect(editor.isSnappedToCloseOpenPath).toBe(false);
            expect(editor._snappedOpenPathEndpointTarget).toBeNull();
        });

        test('resetPointDragSnapState clears every tracking field atomically', () => {
            const editor = createMinimalEditor();
            editor._snapDragStartMouseX = 12;
            editor._snapDragStartMouseY = 34;
            editor._snapDragStartNodePos = { x: 100, y: 200 };
            editor._dragStartPointPosition = { x: 100, y: 200 };
            editor._dragConnectionSourcePoint = {
                contourIndex: 0,
                nodeIndex: 0
            };
            editor._dragStartEndpointsCoincident = true;
            editor._dragSeparatedFromCoincidentEndpointPair = false;
            editor._snappedOpenPathEndpointTarget = {
                shapeIndex: 0,
                pathIndex: 0,
                nodeIndex: 3,
                edge: 'end'
            };

            expect(editor.pointDragSnapState.kind).toBe('tracking');
            expect(editor.isSnappedToCloseOpenPath).toBe(true);

            editor.resetPointDragSnapState();
            expect(editor.pointDragSnapState).toEqual({ kind: 'inactive' });
            expect(editor.activeSnapTarget).toBeNull();
            expect(editor.snapDraggedNaturalPos).toBeNull();
            expect(editor.snapDragStartNodePos).toBeNull();
            expect(editor.isSnappedToCloseOpenPath).toBe(false);
            expect(editor._snappedOpenPathEndpointTarget).toBeNull();
            expect(editor._dragConnectionSourcePoint).toBeNull();
            expect(editor._dragStartPointPosition).toBeNull();
            expect(editor._dragStartEndpointsCoincident).toBe(false);
            expect(editor._dragSeparatedFromCoincidentEndpointPair).toBe(false);
        });
    });
});
