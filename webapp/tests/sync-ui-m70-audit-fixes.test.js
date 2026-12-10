/**
 * @jest-environment jsdom
 *
 * Cycle 125g Audit Fixes:
 *  - PM-428 (P1): Guard onSliderMouseDown / onSliderChange while a drag commit
 *                 is in flight, and capture dragDrawingId in onMouseUp before
 *                 async drain awaits so selectedDrawingId cannot be lost.
 *  - PM-429 (P1/P2): Await _activeDragCommitPromise centrally inside
 *                 flushPendingKeyboardPreviewCommit() and include
 *                 isDragCommitInFlight in gated callers (GlyphCanvas property
 *                 panel commits, path booleans, context menu actions).
 */

const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { GlyphCanvas } = require('../js/glyph-canvas');
const fontManager = require('../js/font-manager').default;
const {
    flushPendingCloudSaveMutations
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('PM-428: slider interaction during in-flight drag commit & captured dragDrawingId', () => {
    test('onSliderMouseDown and onSliderChange do not clear selectedDrawingId or interpolate while isDragCommitInFlight', async () => {
        const dragCommit = createDeferred();
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.isPreviewMode = false;
        editor.isInterpolating = false;
        editor.selectedDrawingId = 'M1';
        editor.currentGlyphName = 'a';
        editor.drawingData = { isInterpolated: false, shapes: [] };
        editor._interactionState = { kind: 'idle' };
        editor._hasOpenDragTransaction = false;
        editor._activeDragCommitPromise = dragCommit.promise;
        editor._deferredSliderChangeAfterDragCommit = null;
        editor._keyboardPreviewCommitState = { kind: 'idle' };
        Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
            value: { hasPendingWork: () => false },
            configurable: true
        });
        editor.escapeState = { save: jest.fn(() => true) };
        editor.glyphCanvas = {
            render: jest.fn(),
            axesManager: { variationSettings: { wght: 500 } }
        };
        editor.captureInterpolationBboxCenterAnchor = jest.fn();
        editor.findMatchingDrawingForActiveEdit = jest.fn(() => null);
        editor.updateDrawingSelection = jest.fn();
        editor.interpolateCurrentGlyph = jest.fn();

        // Slider mousedown while drag commit is in flight must not mark
        // drawingData interpolated or enter interpolation mode.
        editor.onSliderMouseDown();
        expect(editor.isInterpolating).toBe(false);
        expect(editor.drawingData.isInterpolated).toBe(false);
        expect(
            editor.captureInterpolationBboxCenterAnchor
        ).not.toHaveBeenCalled();

        // Slider change while drag commit is in flight must preserve
        // selectedDrawingId and skip interpolateCurrentGlyph.
        editor.onSliderChange('wght', 500);
        editor.onSliderChange('wght', 550);
        expect(editor.selectedDrawingId).toBe('M1');
        expect(editor.updateDrawingSelection).not.toHaveBeenCalled();
        expect(editor.interpolateCurrentGlyph).not.toHaveBeenCalled();

        // Once the drag commit settles, the coalesced slider change replays.
        editor._activeDragCommitPromise = null;
        dragCommit.resolve();
        await flushMicrotasks();

        expect(editor.selectedDrawingId).toBeNull();
        expect(editor.updateDrawingSelection).toHaveBeenCalledTimes(1);
    });

    test('saveDrawingData and _syncCurrentGlyphToYDoc fall back to captured dragDrawingId if selectedDrawingId was cleared', async () => {
        const saveSpy = jest
            .spyOn(fontManager, 'saveDrawingData')
            .mockResolvedValue(undefined);
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                fontModel: {
                    findGlyph: () => ({
                        findDrawingById: (id) =>
                            id === 'M1'
                                ? { id: 'M1', toJSON: () => ({}) }
                                : null
                    })
                }
            });
        const savedPatchSyncEngine = window.patchSyncEngine;
        try {
            const syncMock = jest.fn();
            window.patchSyncEngine = {
                syncDrawingToYDoc: syncMock,
                syncGlyphToYDoc: syncMock,
                isInTransaction: () => true,
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                isReadOnly: () => false
            };

            const editor = Object.create(OutlineEditor.prototype);
            editor.drawingData = { isInterpolated: false, shapes: [] };
            editor.selectedDrawingId = null;
            editor.glyphStack = 'a';
            editor._dragType = 'point';
            editor.parseGlyphStack = () => [{ glyphName: 'a' }];
            editor.isEditingComponent = () => false;
            editor.getCurrentDrawingId = () => null;
            editor.getCurrentDrawingDataFromStack = () => editor.drawingData;
            editor._reconcilePendingRemoteDrawingFieldsBeforeDragSave =
                jest.fn();
            editor.glyphCanvas = { getCurrentGlyphName: () => 'a' };

            await editor.saveDrawingData('mouse-drag-outline', 'M1');
            expect(saveSpy).toHaveBeenCalledWith(
                'a',
                'M1',
                editor.drawingData,
                'mouse-drag-outline'
            );
        } finally {
            saveSpy.mockRestore();
            currentFontSpy.mockRestore();
            window.patchSyncEngine = savedPatchSyncEngine;
        }
    });
});

describe('PM-429: flushPendingKeyboardPreviewCommit awaits _activeDragCommitPromise centrally', () => {
    test('flushPendingKeyboardPreviewCommit waits for _activeDragCommitPromise even with no keyboard preview pending', async () => {
        const dragCommit = createDeferred();
        const editor = Object.create(OutlineEditor.prototype);
        editor._activeDragCommitPromise = dragCommit.promise;
        editor._keyboardPreviewCommitState = { kind: 'idle' };
        Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
            value: {
                hasPendingWork: () => false,
                flushPendingCommit: jest.fn()
            },
            configurable: true
        });

        let resolved = false;
        const flushPromise = editor
            .flushPendingKeyboardPreviewCommit()
            .then(() => {
                resolved = true;
            });

        await flushMicrotasks();
        expect(resolved).toBe(false);

        editor._activeDragCommitPromise = null;
        dragCommit.resolve();
        await flushPromise;
        expect(resolved).toBe(true);
        expect(
            editor.keyboardPreviewEditFunnel.flushPendingCommit
        ).not.toHaveBeenCalled();
    });

    test('flushPendingCloudSaveMutations waits for in-flight drag commit via flushPendingKeyboardPreviewCommit', async () => {
        const dragCommit = createDeferred();
        const editor = Object.create(OutlineEditor.prototype);
        editor._activeDragCommitPromise = dragCommit.promise;
        editor._keyboardPreviewCommitState = { kind: 'idle' };
        Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
            value: {
                hasPendingWork: () => false,
                flushPendingCommit: jest.fn()
            },
            configurable: true
        });

        const savedGlyphCanvas = window.glyphCanvas;
        try {
            window.glyphCanvas = {
                flushLiveKerningPreview: jest.fn(),
                outlineEditor: editor
            };
            let settled = false;
            const p = flushPendingCloudSaveMutations().then(() => {
                settled = true;
            });
            await flushMicrotasks();
            expect(settled).toBe(false);

            editor._activeDragCommitPromise = null;
            dragCommit.resolve();
            await p;
            expect(settled).toBe(true);
        } finally {
            window.glyphCanvas = savedGlyphCanvas;
        }
    });

    test('GlyphCanvas.hasPendingKeyboardPreviewCommitToFlush returns true when isDragCommitInFlight', async () => {
        const dragCommit = createDeferred();
        const editor = Object.create(OutlineEditor.prototype);
        editor._activeDragCommitPromise = dragCommit.promise;
        editor._keyboardPreviewCommitState = { kind: 'idle' };
        Object.defineProperty(editor, 'keyboardPreviewEditFunnel', {
            value: {
                hasPendingWork: () => false,
                flushPendingCommit: jest.fn()
            },
            configurable: true
        });
        editor._interactionState = { kind: 'idle' };
        editor.active = true;
        editor.selectedAnchors = [];

        const canvas = Object.create(GlyphCanvas.prototype);
        canvas.outlineEditor = editor;
        canvas.updatePropertyPanel = jest.fn();
        canvas.getCurrentEditingDrawingModel = jest.fn(() => null);

        expect(
            GlyphCanvas.prototype.hasPendingKeyboardPreviewCommitToFlush.call(
                canvas
            )
        ).toBe(true);

        let completed = false;
        const commitPromise = canvas
            .commitAnchorNamePropertyPanelValue('top')
            .then(() => {
                completed = true;
            });
        await flushMicrotasks();
        expect(completed).toBe(false);
        expect(canvas.getCurrentEditingDrawingModel).not.toHaveBeenCalled();

        editor._activeDragCommitPromise = null;
        dragCommit.resolve();
        await commitPromise;
        expect(completed).toBe(true);
        expect(canvas.getCurrentEditingDrawingModel).toHaveBeenCalledTimes(1);
    });
});
