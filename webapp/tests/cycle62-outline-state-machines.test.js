'use strict';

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
    editor._committingDragType = null;
    editor._keyboardPreviewCommitState = {
        kind: 'idle',
        sidebearingActive: false
    };
    editor._sidebearingPreviewGate = {
        reset: jest.fn(),
        isPending: false,
        release: jest.fn(() => ({ wasDirty: false }))
    };
    editor._anchorPreviewGate = {
        reset: jest.fn(),
        isPending: false,
        release: jest.fn(() => ({ wasDirty: false, latestEvent: null }))
    };
    editor._outlinePreviewGate = {
        reset: jest.fn(),
        isPending: false,
        release: jest.fn(() => ({ wasDirty: false, latestEvent: null }))
    };
    editor.livePreviewEditFunnel = {
        clearQueued: jest.fn()
    };
    editor.glyphCanvas = {
        render: jest.fn(),
        updatePropertyPanel: jest.fn(),
        updateCursorStyle: jest.fn(),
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
    editor.resetPathDrawingState();
    editor.resetPointDragSnapState();
    editor.resetPenStrokeDragState();
    editor.resetSidebearingDragSessionState();
    editor.resetAnchorDragSessionState();
    editor.resetPenLiveCompileState();
    return editor;
}

describe('Cycle 62 outline-editor state machines', () => {
    describe('_dragType unified with _interactionState', () => {
        const mappings = [
            ['point', 'dragging-point', 'isDraggingPoint'],
            ['slide-point', 'sliding-point', 'isDraggingPoint'],
            ['component', 'dragging-component', 'isDraggingComponent'],
            ['anchor', 'dragging-anchor', 'isDraggingAnchor'],
            ['sidebearing', 'dragging-sidebearing', 'isDraggingSidebearing'],
            ['guide', 'dragging-guide', 'isDraggingGuide'],
            [
                'transient-anchor',
                'dragging-transient-anchor',
                'isDraggingTransientAnchor'
            ],
            ['transform', 'resizing-selection', 'isResizingSelection']
        ];

        test('starts idle with _dragType === null and draggingSomething === false', () => {
            const editor = createMinimalEditor();
            expect(editor.interactionState).toEqual({ kind: 'idle' });
            expect(editor._dragType).toBeNull();
            expect(editor.draggingSomething).toBe(false);
        });

        test.each(mappings)(
            'maps _dragType=%s <-> interactionState.kind=%s and sets %s',
            (dragType, interactionKind, flagProp) => {
                const editor = createMinimalEditor();

                editor._dragType = dragType;
                expect(editor.interactionState).toEqual({
                    kind: interactionKind
                });
                expect(editor._dragType).toBe(dragType);
                expect(editor[flagProp]).toBe(true);
                expect(editor.draggingSomething).toBe(true);

                // Clearing via _dragType = null resets interactionState to idle
                editor._dragType = null;
                expect(editor.interactionState).toEqual({ kind: 'idle' });
                expect(editor._dragType).toBeNull();
                expect(editor[flagProp]).toBe(false);
                expect(editor.draggingSomething).toBe(false);
            }
        );

        test('sliding-point projects isDraggingPoint=true and clears cleanly via isDraggingPoint=false', () => {
            const editor = createMinimalEditor();

            editor._dragType = 'slide-point';
            expect(editor.interactionState).toEqual({ kind: 'sliding-point' });
            expect(editor.isDraggingPoint).toBe(true);
            expect(editor._dragType).toBe('slide-point');

            editor.isDraggingPoint = false;
            expect(editor.interactionState).toEqual({ kind: 'idle' });
            expect(editor.isDraggingPoint).toBe(false);
            expect(editor._dragType).toBeNull();
        });

        test('tryBeginAlongCurveSlideFromCurrentSelection transitions interactionState to sliding-point', () => {
            const editor = createMinimalEditor();
            editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 1 }];
            editor.canSlideSmoothPointOnCurve = jest.fn(() => true);
            editor.isDraggingPoint = true;

            expect(editor.tryBeginAlongCurveSlideFromCurrentSelection()).toBe(
                true
            );
            expect(editor.interactionState).toEqual({ kind: 'sliding-point' });
            expect(editor._dragType).toBe('slide-point');
            expect(editor.isDraggingPoint).toBe(true);
            expect(editor.isSlidingSmoothPointAlongCurve).toBe(true);
        });

        test('marquee-selecting projects _dragType=null and is not clobbered by _dragType=null', () => {
            const editor = createMinimalEditor();

            editor.isMarqueeSelecting = true;
            expect(editor.interactionState).toEqual({
                kind: 'marquee-selecting'
            });
            expect(editor._dragType).toBeNull();
            expect(editor.draggingSomething).toBe(true);

            editor._dragType = null;
            expect(editor.interactionState).toEqual({
                kind: 'marquee-selecting'
            });
            expect(editor.isMarqueeSelecting).toBe(true);

            editor.isMarqueeSelecting = false;
            expect(editor.interactionState).toEqual({ kind: 'idle' });
        });

        test('setting _dragType=sidebearing enters sidebearing drag session and clearing ends it', () => {
            const editor = createMinimalEditor();

            editor._dragType = 'sidebearing';
            expect(editor.interactionState).toEqual({
                kind: 'dragging-sidebearing'
            });
            expect(editor.sidebearingDragSessionState.kind).toBe('dragging');

            editor._dragType = null;
            expect(editor.interactionState).toEqual({ kind: 'idle' });
            expect(editor.sidebearingDragSessionState).toEqual({
                kind: 'idle'
            });
        });

        test('switching _dragType enforces strict mutual exclusion across drag flags', () => {
            const editor = createMinimalEditor();

            editor._dragType = 'anchor';
            expect(editor.isDraggingAnchor).toBe(true);
            expect(editor.isDraggingComponent).toBe(false);

            editor._dragType = 'component';
            expect(editor.isDraggingAnchor).toBe(false);
            expect(editor.isDraggingComponent).toBe(true);
            expect(editor._dragType).toBe('component');
        });
    });

    describe('AnchorDragSessionState', () => {
        test('starts idle with false/empty frozen collections', () => {
            const editor = createMinimalEditor();

            expect(editor.anchorDragSessionState).toEqual({ kind: 'idle' });
            expect(editor._anchorDragHasCascadeDependents).toBe(false);
            expect(editor._lastLiveAnchorPreviewTargets).toEqual([]);
            expect(editor._lastLiveAnchorRecomposeTargets).toEqual([]);
            expect(editor._anchorAffectedGlyphNames).toEqual(new Set());

            expect(Object.isFrozen(editor._lastLiveAnchorPreviewTargets)).toBe(
                true
            );
            expect(
                Object.isFrozen(editor._lastLiveAnchorRecomposeTargets)
            ).toBe(true);
            expect(Object.isFrozen(editor._anchorAffectedGlyphNames)).toBe(
                true
            );
            expect(() => editor._anchorAffectedGlyphNames.add('A')).toThrow(
                TypeError
            );
            expect(() =>
                editor._lastLiveAnchorPreviewTargets.push({
                    glyphName: 'A',
                    layerId: 'm1'
                })
            ).toThrow(TypeError);
        });

        test('promotes idle -> active on any non-empty write and collapses active -> idle when all fields clear', () => {
            const editor = createMinimalEditor();

            editor._anchorDragHasCascadeDependents = true;
            expect(editor.anchorDragSessionState.kind).toBe('active');
            expect(editor._anchorDragHasCascadeDependents).toBe(true);

            editor._lastLiveAnchorPreviewTargets = [
                { glyphName: 'A', layerId: 'm1' }
            ];
            editor._lastLiveAnchorRecomposeTargets = [
                { glyphName: 'Aacute', layerId: 'm1' }
            ];
            editor._anchorAffectedGlyphNames = new Set(['A', 'Aacute']);

            expect(editor.anchorDragSessionState).toEqual({
                kind: 'active',
                hasCascadeDependents: true,
                previewTargets: [{ glyphName: 'A', layerId: 'm1' }],
                recomposeTargets: [{ glyphName: 'Aacute', layerId: 'm1' }],
                affectedGlyphNames: new Set(['A', 'Aacute'])
            });

            // Clearing one field at a time keeps active until the last clears
            editor._anchorDragHasCascadeDependents = false;
            expect(editor.anchorDragSessionState.kind).toBe('active');
            editor._lastLiveAnchorPreviewTargets = [];
            expect(editor.anchorDragSessionState.kind).toBe('active');
            editor._lastLiveAnchorRecomposeTargets = [];
            expect(editor.anchorDragSessionState.kind).toBe('active');
            editor._anchorAffectedGlyphNames = new Set();
            expect(editor.anchorDragSessionState).toEqual({ kind: 'idle' });
        });

        test('resetAnchorDragSessionState respects preserveAffectedGlyphNames and collapses when empty', () => {
            const editor = createMinimalEditor();
            editor._anchorDragHasCascadeDependents = true;
            editor._lastLiveAnchorPreviewTargets = [
                { glyphName: 'A', layerId: 'm1' }
            ];
            editor._lastLiveAnchorRecomposeTargets = [
                { glyphName: 'Aacute', layerId: 'm1' }
            ];
            editor._anchorAffectedGlyphNames = new Set(['Aacute']);

            editor.resetAnchorDragSessionState({
                preserveAffectedGlyphNames: true
            });
            expect(editor.anchorDragSessionState).toEqual({
                kind: 'active',
                hasCascadeDependents: false,
                previewTargets: [],
                recomposeTargets: [],
                affectedGlyphNames: new Set(['Aacute'])
            });

            editor.resetAnchorDragSessionState();
            expect(editor.anchorDragSessionState).toEqual({ kind: 'idle' });

            // With empty affectedGlyphNames, preserveAffectedGlyphNames still collapses to idle
            editor._anchorDragHasCascadeDependents = true;
            editor.resetAnchorDragSessionState({
                preserveAffectedGlyphNames: true
            });
            expect(editor.anchorDragSessionState).toEqual({ kind: 'idle' });
        });

        test('resetLiveAnchorRefreshState resets anchor session targets and cascade flag', () => {
            const editor = createMinimalEditor();
            editor._anchorDragHasCascadeDependents = true;
            editor._lastLiveAnchorPreviewTargets = [
                { glyphName: 'A', layerId: 'm1' }
            ];
            editor._lastLiveAnchorRecomposeTargets = [
                { glyphName: 'Aacute', layerId: 'm1' }
            ];
            editor._anchorAffectedGlyphNames = new Set(['Aacute']);

            editor.resetLiveAnchorRefreshState();
            expect(editor._anchorDragHasCascadeDependents).toBe(false);
            expect(editor._lastLiveAnchorPreviewTargets).toEqual([]);
            expect(editor._lastLiveAnchorRecomposeTargets).toEqual([]);
            expect(editor._anchorAffectedGlyphNames).toEqual(
                new Set(['Aacute'])
            );

            editor._anchorAffectedGlyphNames = new Set();
            expect(editor.anchorDragSessionState).toEqual({ kind: 'idle' });
        });
    });

    describe('SidebearingDragSessionState idle-getter hardening', () => {
        test('returns shared frozen empty collections while idle and throws on in-place mutation', () => {
            const editor = createMinimalEditor();
            expect(editor.sidebearingDragSessionState).toEqual({
                kind: 'idle'
            });

            const affectedA = editor._sidebearingAffectedGlyphNames;
            const affectedB = editor._sidebearingAffectedGlyphNames;
            expect(affectedA).toBe(affectedB);
            expect(Object.isFrozen(affectedA)).toBe(true);
            expect(affectedA.size).toBe(0);
            expect(() => affectedA.add('A')).toThrow(TypeError);
            expect(() => affectedA.delete('A')).toThrow(TypeError);
            expect(() => affectedA.clear()).toThrow(TypeError);

            const widthNames = editor._lastLiveSidebearingWidthGlyphNames;
            expect(widthNames).toBe(affectedA);
            expect(Object.isFrozen(widthNames)).toBe(true);
            expect(() => widthNames.add('B')).toThrow(TypeError);

            const advancesA = editor._lastLiveSidebearingAdvances;
            const advancesB = editor._liveSidebearingSessionStartWidths;
            expect(advancesA).toBe(advancesB);
            expect(Object.isFrozen(advancesA)).toBe(true);
            expect(() => {
                advancesA.A = 500;
            }).toThrow(TypeError);

            const previewA = editor._lastLiveSidebearingPreviewTargets;
            const recomposeA = editor._lastLiveSidebearingRecomposeTargets;
            expect(previewA).toBe(recomposeA);
            expect(Object.isFrozen(previewA)).toBe(true);
            expect(() =>
                previewA.push({ glyphName: 'A', layerId: 'm1' })
            ).toThrow(TypeError);
        });

        test('returns live mutable collections while active and restores frozen singletons on idle', () => {
            const editor = createMinimalEditor();
            const idleSet = editor._sidebearingAffectedGlyphNames;
            const idleRecord = editor._lastLiveSidebearingAdvances;
            const idleArray = editor._lastLiveSidebearingPreviewTargets;

            editor._sidebearingAffectedGlyphNames = new Set(['A']);
            editor._lastLiveSidebearingAdvances = { A: 520 };
            editor._lastLiveSidebearingPreviewTargets = [
                { glyphName: 'A', layerId: 'm1' }
            ];

            expect(editor.sidebearingDragSessionState.kind).toBe('settling');
            expect(editor._sidebearingAffectedGlyphNames).not.toBe(idleSet);
            expect(Object.isFrozen(editor._sidebearingAffectedGlyphNames)).toBe(
                false
            );
            expect(editor._lastLiveSidebearingAdvances).not.toBe(idleRecord);
            expect(
                Object.isFrozen(editor._lastLiveSidebearingPreviewTargets)
            ).toBe(false);

            editor.resetSidebearingDragSessionState();
            expect(editor.sidebearingDragSessionState).toEqual({
                kind: 'idle'
            });
            expect(editor._sidebearingAffectedGlyphNames).toBe(idleSet);
            expect(editor._lastLiveSidebearingAdvances).toBe(idleRecord);
            expect(editor._lastLiveSidebearingPreviewTargets).toBe(idleArray);
        });
    });
});
