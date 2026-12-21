const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { fontInfoManager } = require('../js/font-info');
const fontManager = require('../js/font-manager').default;

describe('Cycle 29 Wave 1 App Fixes & Speedups', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.windowSync;
        delete window.fontCompilation;
        delete window.currentFontModel;
    });

    test('PM-230: OutlineEditor.onBlur treats active pen drags as wasDragging and cancels pointer drag', () => {
        for (const prop of [
            'draggingPenPoint',
            'activePenDrag',
            'activePenThicknessDrag'
        ]) {
            const oe = Object.create(OutlineEditor.prototype);
            oe.cancelQueuedKeyboardPreviewMoves = jest.fn();
            oe.setCommandKeyPressed = jest.fn();
            oe.cancelActivePointerDrag = jest.fn();
            oe.resetInteractionState = jest.fn();
            oe.glyphCanvas = { render: jest.fn() };
            oe._activeDragCommitPromise = null;
            oe._hasOpenDragTransaction = false;
            oe.isResizingSelection = false;
            oe.isDraggingPoint = false;
            oe.isDraggingAnchor = false;
            oe.isDraggingComponent = false;
            oe.isDraggingSidebearing = false;
            oe.isDraggingGuide = false;
            oe.draggingPenPoint = null;
            oe.activePenDrag = null;
            oe.activePenThicknessDrag = null;
            oe[prop] = { moved: true };

            oe.onBlur();
            expect(oe.cancelActivePointerDrag).toHaveBeenCalledTimes(1);
            expect(oe.resetInteractionState).not.toHaveBeenCalled();
        }
    });

    test('PM-231: reorderStationsList, reorderInstancesList, and reorderAxesList sync multi-select sets', async () => {
        const proto = Object.getPrototypeOf(fontInfoManager);
        const mgr = Object.create(proto);
        mgr.selectedStationIndex = 0;
        mgr.selectedStationIndices = new Set([0, 2]);
        mgr.selectedInstanceIndex = 0;
        mgr.selectedInstanceIndices = new Set([0, 1]);
        mgr.selectedAxisIndex = 0;
        mgr.selectedAxisIndices = new Set([0, 1]);
        mgr.hydrateLocalSparseFontIfNeeded = () => null;
        mgr.assertAxisTopologyAllowed = () => true;
        mgr.commitStationsListChange = jest.fn();
        mgr.commitInstancesListChange = jest.fn();
        mgr.commitAxesListChange = jest.fn();
        mgr.reorderClonedRecords = jest.fn(
            (
                _list,
                _clone,
                _from,
                insertionIndex,
                setSelectedIndex,
                commit
            ) => {
                setSelectedIndex(insertionIndex);
                commit([]);
            }
        );

        mgr.reorderStationsList(0, 2);
        expect(mgr.selectedStationIndex).toBe(2);
        expect([...mgr.selectedStationIndices]).toEqual([2]);

        mgr.reorderInstancesList(0, 1);
        expect(mgr.selectedInstanceIndex).toBe(1);
        expect([...mgr.selectedInstanceIndices]).toEqual([1]);

        await mgr.reorderAxesList(0, 1);
        expect(mgr.selectedAxisIndex).toBe(1);
        expect([...mgr.selectedAxisIndices]).toEqual([1]);
    });

    test('PM-233: clearLiveDragPreview skips enqueueClearPreviewOverlay when skipWorkerClear is true', () => {
        const endLivePreview = jest.fn();
        window.windowSync = { endLivePreview };
        const clearSpy = jest
            .spyOn(fontManager, 'enqueueClearPreviewOverlay')
            .mockResolvedValue(undefined);

        fontManager.clearLiveDragPreview({ skipWorkerClear: true });
        expect(endLivePreview).toHaveBeenCalledWith(undefined);
        expect(clearSpy).not.toHaveBeenCalled();

        fontManager.clearLiveDragPreview({ recompile: false });
        expect(clearSpy).toHaveBeenCalledTimes(1);
    });
});
