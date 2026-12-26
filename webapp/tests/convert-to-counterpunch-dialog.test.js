/**
 * Focused regression tests for Convert to Counterpunch (CT-1 + PM-5):
 * - Rollback of liveHandle via restoreRustDocFromHandle when bridge throws
 * - Always closing preCommitHandle in finally
 * - Computing commit diff against live preCommitHandle instead of stale preview.diff
 * - Cloud mutability (read-only) and sparse-residency gating
 * - Closing preview.cloneHandle when convert() returns early after font switch
 */

jest.mock('../js/rust-doc-store', () => {
    const actual = jest.requireActual('../js/rust-doc-store');
    return {
        ...actual,
        copyRustDoc: jest.fn(),
        closeRustDoc: jest.fn(),
        restoreRustDocFromHandle: jest.fn(),
        getRustDocRevision: jest.fn(() => 1),
        retainRustDocHandle: jest.fn(() => ({})),
        runRustConvertToCounterpunch: jest.fn(),
        runRustApplyFeatureTakeover: jest.fn(),
        runRustGlyphFeatureSnapshot: jest.fn(() => []),
        runRustPlanCounterpunchGlyphRenames: jest.fn(() => ({
            renamed: [],
            skipped: []
        }))
    };
});

jest.mock('../js/font-diff/font-diff-model', () => ({
    computeFontDiff: jest.fn(),
    formatFontDiffBriefSummary: jest.fn(() => '1 change'),
    resolveDrawingShapesOnDemand: jest.fn()
}));

jest.mock('../js/ui/font-diff-panel/font-diff-panel', () => ({
    mountFontDiffView: jest.fn()
}));

jest.mock('../js/glyph-canvas/edit-refusal-notice', () => ({
    reportRefusedEdit: jest.fn()
}));

jest.mock('../js/loading-cursor', () => ({
    beginLoadingCursor: jest.fn(),
    endLoadingCursor: jest.fn()
}));

jest.mock('../js/glyph-data', () => ({
    glyphDataIndex: {
        ensureReady: jest.fn(async () => {}),
        ensureLoaded: jest.fn(async () => {}),
        getAllCodepointNames: jest.fn(() => ({}))
    }
}));

const rustDocStore = require('../js/rust-doc-store');
const { computeFontDiff } = require('../js/font-diff/font-diff-model');
const { reportRefusedEdit } = require('../js/glyph-canvas/edit-refusal-notice');
const {
    commitPreviewToLiveFont,
    openConvertToCounterpunchDialog
} = require('../js/convert-to-counterpunch-dialog');

function makePreview(overrides = {}) {
    return {
        cloneHandle: 42,
        cloneLifetimeToken: {},
        baseRevision: 1,
        selected: new Set(['kerningGroups']),
        kerningGroupsMode: 'fill-missing',
        result: {
            renamed: [],
            convertedCompositeCount: 0,
            compositeGlyphCount: 0,
            kerningGroupChangeCount: 1,
            migratedKerningPairCount: 0,
            preservedKerningExceptionCount: 0,
            excludedTabularKerningCount: 0,
            enabledManagedKerningGroups: true
        },
        featureBatches: [],
        kerningHints: {},
        diff: {
            isEmpty: false,
            operations: [
                {
                    op: 'set',
                    path: ['first_kern_groups'],
                    oldValue: {},
                    newValue: { stale: ['A'] }
                }
            ]
        },
        ...overrides
    };
}

function makeCache() {
    return {
        codepointNames: {},
        extraRenames: {},
        glyphSnapshot: [],
        plannedRenamesMap: new Map(),
        kerningHintsByRenamed: new Map(),
        featureBatchesByRenamed: new Map()
    };
}

describe('Convert to Counterpunch (CT-1 + PM-5)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        document.body.innerHTML = '';
        window.showSystemNotification = jest.fn(async () => {});
        window.fontManager = {
            currentFont: { name: 'Test.ufo' },
            usesLocalSparseHydration: () => false,
            isLocalSparseFont: () => false
        };
        window.patchSyncEngine = null;
        window.currentFontModel = null;
        window.glyphCanvas = null;
        window.glyphOverviewInstance = null;
    });

    afterEach(() => {
        delete window.showSystemNotification;
        delete window.fontManager;
        delete window.patchSyncEngine;
        delete window.currentFontModel;
    });

    test('CT-1: rolls back liveHandle from preCommitHandle and closes preCommitHandle when bridge throws', async () => {
        const fontModel = {
            docHandle: 10,
            getStationTopologyGate: () => ({ allowed: true }),
            convertToCounterpunch: jest.fn(() => ({
                renamed: [],
                kerningGroupChangeCount: 1
            })),
            invalidateGlyphNameIndex: jest.fn(),
            invalidateReverseComponentIndex: jest.fn()
        };
        window.currentFontModel = fontModel;

        rustDocStore.copyRustDoc.mockReturnValue(99);
        rustDocStore.restoreRustDocFromHandle.mockReturnValue(true);
        computeFontDiff.mockReturnValue({
            isEmpty: false,
            operations: [
                {
                    op: 'set',
                    path: ['first_kern_groups'],
                    oldValue: {},
                    newValue: { live: ['A'] }
                }
            ]
        });

        const bridgeError = new Error('Bridge refused synthetic change');
        const bridge = {
            assertLocalWriteAllowed: jest.fn(),
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            abortTransaction: jest.fn(),
            renameGlyphs: jest.fn(),
            applySyntheticChangeSet: jest.fn(() => {
                throw bridgeError;
            })
        };
        window.patchSyncEngine = bridge;

        await commitPreviewToLiveFont(makePreview(), makeCache(), fontModel);

        // Diff must be computed against live preCommitHandle (99) -> liveHandle (10),
        // not the stale preview.diff.
        expect(computeFontDiff).toHaveBeenCalledWith(99, 10, {
            renamedGlyphs: [],
            deferShapes: true
        });
        expect(bridge.applySyntheticChangeSet).toHaveBeenCalledWith(
            'Convert to Counterpunch',
            [
                {
                    op: 'set',
                    path: ['first_kern_groups'],
                    oldValue: {},
                    newValue: { live: ['A'] }
                }
            ],
            expect.any(Object)
        );
        // Live handle must be restored from preCommitHandle on error.
        expect(rustDocStore.restoreRustDocFromHandle).toHaveBeenCalledWith(
            10,
            99
        );
        expect(fontModel.invalidateGlyphNameIndex).toHaveBeenCalled();
        expect(fontModel.invalidateReverseComponentIndex).toHaveBeenCalled();
        expect(bridge.abortTransaction).toHaveBeenCalledWith({
            restoreModel: true
        });
        expect(reportRefusedEdit).toHaveBeenCalledWith(bridgeError);
        // preCommitHandle must always be closed in finally.
        expect(rustDocStore.closeRustDoc).toHaveBeenCalledWith(99);
    });

    test('CT-1: refuses cleanly when cloud font is read-only or sparsely resident', async () => {
        const fontModel = {
            docHandle: 10,
            getStationTopologyGate: () => ({
                allowed: false,
                reason: 'Some glyphs are not downloaded.'
            }),
            convertToCounterpunch: jest.fn()
        };
        window.currentFontModel = fontModel;

        await commitPreviewToLiveFont(makePreview(), makeCache(), fontModel);

        expect(fontModel.convertToCounterpunch).not.toHaveBeenCalled();
        expect(rustDocStore.copyRustDoc).not.toHaveBeenCalled();
        expect(reportRefusedEdit).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Some glyphs are not downloaded.'
            })
        );

        jest.clearAllMocks();
        fontModel.getStationTopologyGate = () => ({ allowed: true });
        const roErr = new Error('Font is read-only');
        window.patchSyncEngine = {
            assertLocalWriteAllowed: jest.fn(() => {
                throw roErr;
            })
        };

        await commitPreviewToLiveFont(makePreview(), makeCache(), fontModel);

        expect(fontModel.convertToCounterpunch).not.toHaveBeenCalled();
        expect(reportRefusedEdit).toHaveBeenCalledWith(roErr);
    });

    test('PM-5: convert() closes preview.cloneHandle when window.currentFontModel changed before click', async () => {
        const fontBefore = {
            docHandle: 10,
            features: null,
            getStationTopologyGate: () => ({ allowed: true }),
            convertToCounterpunch: jest.fn()
        };
        const fontAfter = {
            docHandle: 20,
            features: null
        };
        window.currentFontModel = fontBefore;

        rustDocStore.copyRustDoc.mockReturnValue(77);
        rustDocStore.runRustConvertToCounterpunch.mockReturnValue({
            renamed: [],
            convertedCompositeCount: 0,
            compositeGlyphCount: 0,
            kerningGroupChangeCount: 1,
            migratedKerningPairCount: 0,
            preservedKerningExceptionCount: 0,
            excludedTabularKerningCount: 0,
            enabledManagedKerningGroups: true
        });
        computeFontDiff.mockReturnValue({
            isEmpty: false,
            operations: [
                {
                    op: 'set',
                    path: ['first_kern_groups'],
                    oldValue: {},
                    newValue: { A: ['A'] }
                }
            ]
        });

        openConvertToCounterpunchDialog();
        // Flush async preview calculation.
        await new Promise((r) => setTimeout(r, 20));

        const convertBtn = document.querySelector('[data-action="convert"]');
        expect(convertBtn).not.toBeNull();
        expect(convertBtn.disabled).toBe(false);

        // Switch the active font right before clicking Convert.
        window.currentFontModel = fontAfter;
        convertBtn.click();

        expect(rustDocStore.closeRustDoc).toHaveBeenCalledWith(77);
        expect(fontBefore.convertToCounterpunch).not.toHaveBeenCalled();
    });
});
