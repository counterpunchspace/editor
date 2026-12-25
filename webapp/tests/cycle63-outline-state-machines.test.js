'use strict';

import { OutlineEditor } from '../js/glyph-canvas/outline-editor';
import * as compileFilterHost from '../js/compile-filter-host';
import fontManager from '../js/font-manager';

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
    editor._committingDragType = null;
    editor._keyboardPreviewCommitState = {
        kind: 'idle',
        guard: null,
        sidebearingActive: false
    };
    editor.glyphCanvas = {
        render: jest.fn(),
        updatePropertyPanel: jest.fn(),
        updateCursorStyle: jest.fn(),
        getCurrentGlyphName: jest.fn(() => 'A')
    };
    editor.getCurrentDrawingDataFromStack = jest.fn(() => editor.drawingData);
    editor.getCurrentDrawingId = jest.fn(() => editor.selectedDrawingId);
    editor.getCurrentDrawingModel = jest.fn(() => ({
        id: 'master-1',
        station: { master: 'master-1' }
    }));
    editor.getCurrentGlyphModel = jest.fn(() => ({ name: 'A' }));
    editor.resetPathDrawingState();
    editor.resetPointDragSnapState();
    editor.resetPenStrokeDragState();
    editor.resetSidebearingDragSessionState();
    editor.resetAnchorDragSessionState();
    editor.resetPenLiveCompileState();
    editor.resetPointDragModifiers();
    editor.resetTransientAnchorState();
    return editor;
}

describe('Cycle 63 outline-editor state machines', () => {
    describe('PointDragModifierState', () => {
        const offCurveConstraint = {
            contourIndex: 0,
            nodeIndex: 1,
            anchorX: 100,
            anchorY: 200,
            directionX: 1,
            directionY: 0,
            anchorIsSmooth: true
        };
        const smoothOnCurveConstraint = {
            contourIndex: 0,
            nodeIndex: 2,
            linePointX: 150,
            linePointY: 250,
            directionX: 0,
            directionY: 1
        };
        const pendingDuplicate = {
            sourceShapeIndices: [0, 2],
            duplicated: false,
            totalDeltaX: 0,
            totalDeltaY: 0
        };
        const proportionalPlan = {
            entries: [],
            affectedContours: new Set([0])
        };

        test('starts as none even on uninitialized prototype instances', () => {
            const bare = Object.create(OutlineEditor.prototype);
            expect(bare.pointDragModifierState).toEqual({ kind: 'none' });
            expect(bare._pointDragPreserveHandlePositions).toBe(false);
            expect(bare._offCurveAltDragConstraint).toBeNull();
            expect(bare._smoothOnCurveAltDragConstraint).toBeNull();
            expect(bare._pendingAltDuplicateDrag).toBeNull();
            expect(bare._proportionalNudgeDrag).toBeNull();
        });

        test('transitions through each modifier variant and enforces strict mutual exclusion', () => {
            const editor = createMinimalEditor();

            editor._pointDragPreserveHandlePositions = true;
            expect(editor.pointDragModifierState).toEqual({
                kind: 'preserve-handles'
            });
            expect(editor._pointDragPreserveHandlePositions).toBe(true);

            editor._offCurveAltDragConstraint = offCurveConstraint;
            expect(editor.pointDragModifierState).toEqual({
                kind: 'off-curve-alt',
                constraint: offCurveConstraint
            });
            expect(editor._pointDragPreserveHandlePositions).toBe(false);
            expect(editor._offCurveAltDragConstraint).toBe(offCurveConstraint);
            expect(editor._smoothOnCurveAltDragConstraint).toBeNull();

            editor._smoothOnCurveAltDragConstraint = smoothOnCurveConstraint;
            expect(editor.pointDragModifierState).toEqual({
                kind: 'smooth-on-curve-alt',
                constraint: smoothOnCurveConstraint
            });
            expect(editor._offCurveAltDragConstraint).toBeNull();
            expect(editor._smoothOnCurveAltDragConstraint).toBe(
                smoothOnCurveConstraint
            );

            editor._pendingAltDuplicateDrag = pendingDuplicate;
            expect(editor.pointDragModifierState).toEqual({
                kind: 'alt-duplicate',
                duplicate: pendingDuplicate
            });
            expect(editor._smoothOnCurveAltDragConstraint).toBeNull();
            expect(editor._pendingAltDuplicateDrag).toBe(pendingDuplicate);

            editor._proportionalNudgeDrag = proportionalPlan;
            expect(editor.pointDragModifierState).toEqual({
                kind: 'proportional-nudge',
                plan: proportionalPlan
            });
            expect(editor._pendingAltDuplicateDrag).toBeNull();
            expect(editor._proportionalNudgeDrag).toBe(proportionalPlan);
        });

        test('clearing an inactive modifier does not clobber the active variant', () => {
            const editor = createMinimalEditor();

            editor._smoothOnCurveAltDragConstraint = smoothOnCurveConstraint;
            editor._offCurveAltDragConstraint = null;
            editor._pointDragPreserveHandlePositions = false;
            editor._pendingAltDuplicateDrag = null;
            editor._proportionalNudgeDrag = null;

            expect(editor.pointDragModifierState).toEqual({
                kind: 'smooth-on-curve-alt',
                constraint: smoothOnCurveConstraint
            });

            // Clearing the matching variant returns to none.
            editor._smoothOnCurveAltDragConstraint = null;
            expect(editor.pointDragModifierState).toEqual({ kind: 'none' });
        });

        test('resetPointDragModifiers clears any active variant back to none', () => {
            const editor = createMinimalEditor();

            editor._offCurveAltDragConstraint = offCurveConstraint;
            editor.resetPointDragModifiers();
            expect(editor.pointDragModifierState).toEqual({ kind: 'none' });

            editor._pendingAltDuplicateDrag = pendingDuplicate;
            editor.resetPointDragModifiers();
            expect(editor.pointDragModifierState).toEqual({ kind: 'none' });

            editor._proportionalNudgeDrag = proportionalPlan;
            editor.resetPointDragModifiers();
            expect(editor.pointDragModifierState).toEqual({ kind: 'none' });
        });

        test('tryBeginAlongCurveSlideFromCurrentSelection resets point drag modifiers', () => {
            const editor = createMinimalEditor();
            editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 1 }];
            editor.canSlideSmoothPointOnCurve = jest.fn(() => true);
            editor._smoothOnCurveAltDragConstraint = smoothOnCurveConstraint;

            expect(editor.tryBeginAlongCurveSlideFromCurrentSelection()).toBe(
                true
            );
            expect(editor.pointDragModifierState).toEqual({ kind: 'none' });
            expect(editor._smoothOnCurveAltDragConstraint).toBeNull();
        });
    });

    describe('TransientAnchorState', () => {
        const sampleAnchor = {
            pluginId: 'de.yanone.harakat',
            name: 'top',
            x: 200,
            y: 700,
            defaultX: 200
        };
        const draggedAnchor = {
            pluginId: 'de.yanone.harakat',
            name: 'top',
            x: 240,
            y: 720,
            defaultX: 200
        };

        test('initializes cleanly on uninitialized prototype instances and mirrors all 6 compatibility fields', () => {
            const bare = Object.create(OutlineEditor.prototype);
            expect(bare.transientAnchorState).toEqual({
                anchors: [],
                cacheKey: '',
                queryGeneration: 0,
                hovered: null,
                selected: null,
                drag: null
            });

            bare._transientAnchors = [sampleAnchor];
            bare._transientAnchorKey = 'A:master-1';
            bare._transientAnchorQueryGeneration = 3;
            bare.hoveredTransientAnchor = sampleAnchor;
            bare.selectedTransientAnchor = sampleAnchor;
            bare._transientDrag = draggedAnchor;

            expect(bare.transientAnchorState).toEqual({
                anchors: [sampleAnchor],
                cacheKey: 'A:master-1',
                queryGeneration: 3,
                hovered: sampleAnchor,
                selected: sampleAnchor,
                drag: draggedAnchor
            });
            expect(bare.visibleTransientAnchors()).toEqual([draggedAnchor]);

            bare._transientDrag = null;
            expect(bare.visibleTransientAnchors()).toEqual([sampleAnchor]);
        });

        test('resetTransientAnchorState clears cache/hover/selection/drag and advances queryGeneration', () => {
            const editor = createMinimalEditor();
            expect(editor.transientAnchorState.queryGeneration).toBe(0);

            editor._transientAnchors = [sampleAnchor];
            editor._transientAnchorKey = 'A:master-1';
            editor._transientAnchorQueryGeneration = 4;
            editor.hoveredTransientAnchor = sampleAnchor;
            editor.selectedTransientAnchor = sampleAnchor;
            editor._transientDrag = draggedAnchor;

            editor.resetTransientAnchorState();
            expect(editor.transientAnchorState).toEqual({
                anchors: [],
                cacheKey: '',
                queryGeneration: 5,
                hovered: null,
                selected: null,
                drag: null
            });
            expect(editor.hoveredTransientAnchor).toBeNull();
            expect(editor.selectedTransientAnchor).toBeNull();
            expect(editor._transientDrag).toBeNull();
            expect(editor._transientAnchors).toEqual([]);
            expect(editor._transientAnchorKey).toBe('');
            expect(editor._transientAnchorQueryGeneration).toBe(5);
        });

        test('invalidateTransientAnchors cancels scheduled commit, resets state, and invalidates in-flight queries', async () => {
            let resolveQuery;
            const querySpy = jest
                .spyOn(compileFilterHost, 'queryTransientAnchors')
                .mockImplementation(
                    () =>
                        new Promise((resolve) => {
                            resolveQuery = resolve;
                        })
                );

            try {
                const editor = createMinimalEditor();
                editor.refreshTransientAnchors();
                expect(editor._transientAnchorKey).toBe('A:master-1');
                const staleGeneration = editor._transientAnchorQueryGeneration;

                editor.hoveredTransientAnchor = sampleAnchor;
                editor.selectedTransientAnchor = sampleAnchor;
                editor._transientDrag = draggedAnchor;
                editor.isDraggingTransientAnchor = true;

                // Replace refreshTransientAnchors to isolate the stale query check.
                editor.refreshTransientAnchors = jest.fn();
                editor.invalidateTransientAnchors();

                expect(editor.isDraggingTransientAnchor).toBe(false);
                expect(editor.hoveredTransientAnchor).toBeNull();
                expect(editor.selectedTransientAnchor).toBeNull();
                expect(editor._transientDrag).toBeNull();
                expect(editor._transientAnchors).toEqual([]);
                expect(editor._transientAnchorKey).toBe('');
                expect(editor._transientAnchorQueryGeneration).toBeGreaterThan(
                    staleGeneration
                );
                expect(editor.refreshTransientAnchors).toHaveBeenCalledTimes(1);

                // Resolving the stale query must not repopulate anchors.
                resolveQuery([sampleAnchor]);
                await Promise.resolve();
                await Promise.resolve();
                expect(editor._transientAnchors).toEqual([]);
            } finally {
                querySpy.mockRestore();
            }
        });
    });

    describe('TransientKeyboardCommitState (folded inFlight promise)', () => {
        const sampleAnchor = {
            pluginId: 'de.yanone.harakat',
            name: 'top',
            x: 200,
            y: 700,
            defaultX: 200
        };

        afterEach(() => {
            jest.useRealTimers();
        });

        test('folds inFlight promise into committing variant and clears cleanly on completion', async () => {
            jest.useFakeTimers();
            let resolveCommit;
            const commitSpy = jest
                .spyOn(compileFilterHost, 'commitTransientAnchor')
                .mockImplementation(
                    () =>
                        new Promise((resolve) => {
                            resolveCommit = resolve;
                        })
                );
            const currentFont = { id: 'font-1' };
            const fontSpy = jest
                .spyOn(fontManager, 'currentFont', 'get')
                .mockReturnValue(currentFont);
            const prevBridge = window.patchSyncEngine;
            window.patchSyncEngine = { id: 'bridge-1' };

            try {
                const editor = createMinimalEditor();
                editor.reloadTransientAnchors = jest.fn();
                editor.selectedTransientAnchor = { ...sampleAnchor };

                expect(editor.transientKeyboardCommitState).toEqual({
                    kind: 'idle',
                    generation: 0
                });
                expect(editor.hasPendingTransientAnchorKeyboardCommit()).toBe(
                    false
                );
                expect(editor._transientKeyboardCommitPromise).toBeNull();

                editor.scheduleTransientAnchorKeyboardCommit();
                expect(editor.transientKeyboardCommitState.kind).toBe(
                    'scheduled'
                );
                expect(editor.hasPendingTransientAnchorKeyboardCommit()).toBe(
                    true
                );
                expect(editor._transientKeyboardCommitPromise).toBeNull();

                const flushPromise1 =
                    editor.flushTransientAnchorKeyboardCommitAsync();
                expect(editor.transientKeyboardCommitState.kind).toBe(
                    'committing'
                );
                expect(
                    editor.transientKeyboardCommitState.inFlight
                ).toBeInstanceOf(Promise);
                expect(editor._transientKeyboardCommitPromise).toBe(
                    editor.transientKeyboardCommitState.inFlight
                );
                expect(editor.hasPendingTransientAnchorKeyboardCommit()).toBe(
                    true
                );

                // A second concurrent flush awaits the same in-flight promise.
                let secondFlushDone = false;
                const flushPromise2 = editor
                    .flushTransientAnchorKeyboardCommitAsync()
                    .then(() => {
                        secondFlushDone = true;
                    });
                await Promise.resolve();
                expect(secondFlushDone).toBe(false);

                resolveCommit();
                await Promise.all([flushPromise1, flushPromise2]);

                expect(secondFlushDone).toBe(true);
                expect(editor.transientKeyboardCommitState.kind).toBe('idle');
                expect(editor.hasPendingTransientAnchorKeyboardCommit()).toBe(
                    false
                );
                expect(editor._transientKeyboardCommitPromise).toBeNull();
                expect(editor.reloadTransientAnchors).toHaveBeenCalledTimes(1);
                expect(commitSpy).toHaveBeenCalledTimes(1);
            } finally {
                window.patchSyncEngine = prevBridge;
                fontSpy.mockRestore();
                commitSpy.mockRestore();
            }
        });

        test('returns to idle and clears inFlight on rejected commit', async () => {
            const commitSpy = jest
                .spyOn(compileFilterHost, 'commitTransientAnchor')
                .mockRejectedValueOnce(new Error('commit failed'));
            const currentFont = { id: 'font-1' };
            const fontSpy = jest
                .spyOn(fontManager, 'currentFont', 'get')
                .mockReturnValue(currentFont);
            const prevBridge = window.patchSyncEngine;
            window.patchSyncEngine = { id: 'bridge-1' };

            try {
                const editor = createMinimalEditor();
                editor.reloadTransientAnchors = jest.fn();
                editor.selectedTransientAnchor = { ...sampleAnchor };

                editor.scheduleTransientAnchorKeyboardCommit();
                await editor.flushTransientAnchorKeyboardCommitAsync();

                expect(editor.transientKeyboardCommitState.kind).toBe('idle');
                expect(editor.hasPendingTransientAnchorKeyboardCommit()).toBe(
                    false
                );
                expect(editor._transientKeyboardCommitPromise).toBeNull();
                expect(editor.reloadTransientAnchors).toHaveBeenCalledTimes(1);
            } finally {
                window.patchSyncEngine = prevBridge;
                fontSpy.mockRestore();
                commitSpy.mockRestore();
            }
        });
    });
});
