const { GlyphCanvas } = require('../js/glyph-canvas');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');

describe('Cycle 30 Wave 1 App Fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        delete window.patchSyncEngine;
        delete window.fontManager;
        delete window.currentFontModel;
    });

    test('PM-241: commitLiveKerningPreview hydrates sparse blockers via ensureSparseHydration when not local sparse', async () => {
        const gc = Object.create(GlyphCanvas.prototype);
        const station = { id: 'M1', kerning: {} };
        const fontModel = {
            findStation: jest.fn(() => station)
        };
        const currentFont = { fontModel };
        const listSparseKerningWriteBlockers = jest.fn(() => ['e']);
        const ensureSparseHydration = jest.fn(async () => {});
        const ensureLocalGlyphsHydrated = jest.fn(async () => {});
        const bridge = {
            listSparseKerningWriteBlockers,
            beginTransaction: jest.fn(),
            endTransaction: jest.fn()
        };
        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont,
            usesLocalSparseHydration: () => false,
            isLocalSparseFont: () => false,
            ensureSparseHydration,
            ensureLocalGlyphsHydrated,
            clearLiveDragPreview: jest.fn()
        };
        window.currentFontModel = fontModel;
        gc.commitTextModeKerningValueOnStation = jest.fn();
        gc.refreshPropertyPanelForTextModeKerning = jest.fn();
        gc._liveKerningPreview = {
            kind: 'active',
            session: {
                station,
                firstKey: 'a',
                secondKey: 'e',
                isRTL: false,
                initialValue: null,
                previewValue: -20,
                focusCanvas: false,
                dirty: true
            }
        };

        await gc.commitLiveKerningPreview();

        expect(listSparseKerningWriteBlockers).toHaveBeenCalledWith(
            'M1',
            'a',
            'e',
            false
        );
        expect(ensureSparseHydration).toHaveBeenCalledWith({
            glyphNames: ['e'],
            purpose: 'ui'
        });
        expect(ensureLocalGlyphsHydrated).not.toHaveBeenCalled();
    });

    test('PM-242: setSidebearingValue guards interpolated drawing before opening transaction and aborts on failed delta', () => {
        const beginTransaction = jest.fn();
        const abortTransaction = jest.fn();
        const endTransaction = jest.fn();
        window.patchSyncEngine = {
            beginTransaction,
            abortTransaction,
            endTransaction
        };

        // Case 1: interpolated drawing returns false before opening transaction
        const oe1 = Object.create(OutlineEditor.prototype);
        oe1.isEditingBackgroundDrawing = () => false;
        oe1.isAutomaticComposedDrawing = () => false;
        oe1.getCurrentDrawingDataFromStack = () => ({ isInterpolated: true });
        oe1.getCurrentDirectSidebearing = () => 50;
        oe1.checkOutlineWriteAllowed = () => true;

        expect(oe1.setSidebearingValue('left', 60)).toBe(false);
        expect(beginTransaction).not.toHaveBeenCalled();

        // Case 2: non-zero delta fails applySidebearingDelta -> marks failed=true and aborts transaction
        const oe2 = Object.create(OutlineEditor.prototype);
        oe2.isEditingBackgroundDrawing = () => false;
        oe2.isAutomaticComposedDrawing = () => false;
        oe2.getCurrentDrawingDataFromStack = () => ({
            isInterpolated: false,
            shapes: []
        });
        oe2.getCurrentDirectSidebearing = () => 50;
        oe2.checkOutlineWriteAllowed = () => true;
        oe2.getCurrentDrawingId = () => 'M1';
        oe2.getSelectionScopeDrawingModel = () => ({
            clearEffectiveSidebearingKey: () => true
        });
        oe2.applySidebearingDelta = () => false;
        oe2.revertLiveSidebearingSessionAdvances = jest.fn();
        oe2.finishSyncTransactionIfNeeded = jest.fn();
        oe2.glyphCanvas = { viewportManager: { panX: 0, panY: 0 } };

        expect(oe2.setSidebearingValue('left', 60)).toBe(false);
        expect(beginTransaction).toHaveBeenCalledTimes(1);
        expect(oe2.finishSyncTransactionIfNeeded).toHaveBeenCalledWith(
            window.patchSyncEngine,
            true,
            true
        );

        // Case 3: delta === 0 with clearedKey === true commits and returns true
        const oe3 = Object.create(OutlineEditor.prototype);
        oe3.isEditingBackgroundDrawing = () => false;
        oe3.isAutomaticComposedDrawing = () => false;
        oe3.getCurrentDrawingDataFromStack = () => ({
            isInterpolated: false,
            shapes: []
        });
        oe3.getCurrentDirectSidebearing = () => 50;
        oe3.checkOutlineWriteAllowed = () => true;
        oe3.getCurrentDrawingId = () => 'M1';
        oe3.getSelectionScopeDrawingModel = () => ({
            clearEffectiveSidebearingKey: () => true
        });
        oe3.applySidebearingDelta = () => false;
        oe3.saveDrawingData = jest.fn();
        oe3.getActiveDrawingSourceTargets = () => ({
            sourceTargets: [{ glyphName: 'a', layerId: 'M1' }]
        });
        oe3._lastLiveSidebearingRecomposeTargets = [];
        oe3._lastLiveSidebearingPreviewTargets = [];
        oe3._syncCurrentGlyphToYDoc = jest.fn();
        oe3.getCommittedCompileMetadata = () => ({});
        oe3.finishSyncTransactionIfNeeded = jest.fn();
        oe3.glyphCanvas = { viewportManager: { panX: 0, panY: 0 } };

        expect(oe3.setSidebearingValue('left', 50)).toBe(true);
        expect(oe3._syncCurrentGlyphToYDoc).toHaveBeenCalledTimes(1);
        expect(oe3.finishSyncTransactionIfNeeded).toHaveBeenCalledWith(
            window.patchSyncEngine,
            true,
            false
        );
    });
});
