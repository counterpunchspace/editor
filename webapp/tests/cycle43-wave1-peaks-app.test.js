/**
 * Cycle 43 Wave 1 unit tests (PM-350 caller, PM-352).
 */

const {
    shouldBumpSparseTopologyVersionForWorkerUpdate,
    syncRustCacheAndRefreshCanvas
} = require('../js/change-bridge-init');
const { fontInterpolation } = require('../js/font-interpolation');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');

describe('Cycle 43 Wave 1 — Final < 100ms Commit Peak Pass', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('PM-350: shouldBumpSparseTopologyVersionForWorkerUpdate skips bump when all added component refs are resident', () => {
        const origFontModel = window.currentFontModel;

        afterEach(() => {
            window.currentFontModel = origFontModel;
        });

        test('skips bump on pure glyph:* shard when all added component references are resident in sparse bridge', () => {
            const entries = [
                {
                    path: 'glyphs.adieresis.layers.M1.shapes.0.reference',
                    op: 'set',
                    oldValue: 'a',
                    newValue: 'o'
                }
            ];
            const sparseBridge = {
                hasSparseWorkingSet: () => true,
                glyphDocumentIdForName: (name) =>
                    name === 'o' ? 'glyph:id-o' : null,
                hasResidentGlyphDocument: (docId) => docId === 'glyph:id-o',
                isSparseWorkingGlyphName: (name) => name === 'o'
            };

            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge: sparseBridge,
                    documentId: 'glyph:id-adieresis',
                    changeLogEntries: entries,
                    invalidateLayoutClosure: true,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: false
                })
            ).toBe(false);
        });

        test('still bumps when an added component reference is NOT resident in sparse bridge', () => {
            const entries = [
                {
                    path: 'glyphs.adieresis.layers.M1.shapes.0.reference',
                    op: 'set',
                    oldValue: 'a',
                    newValue: 'unhydratedGlyph'
                }
            ];
            const sparseBridge = {
                hasSparseWorkingSet: () => true,
                glyphDocumentIdForName: () => 'glyph:id-unhydrated',
                hasResidentGlyphDocument: () => false,
                isSparseWorkingGlyphName: () => false
            };

            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge: sparseBridge,
                    documentId: 'glyph:id-adieresis',
                    changeLogEntries: entries,
                    invalidateLayoutClosure: true,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: false
                })
            ).toBe(true);
        });

        test('still bumps for non-glyph shards, glyph renames, or topology non-glyph hints', () => {
            const sparseBridge = {
                hasSparseWorkingSet: () => true,
                glyphDocumentIdForName: () => 'glyph:id-o',
                hasResidentGlyphDocument: () => true,
                isSparseWorkingGlyphName: () => true
            };
            const entries = [
                {
                    path: 'glyphs.adieresis.layers.M1.shapes.0.reference',
                    op: 'set',
                    oldValue: 'a',
                    newValue: 'o'
                }
            ];

            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge: sparseBridge,
                    documentId: 'font-core',
                    changeLogEntries: entries,
                    invalidateLayoutClosure: true,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: false
                })
            ).toBe(true);

            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge: sparseBridge,
                    documentId: 'glyph:id-adieresis',
                    changeLogEntries: entries,
                    invalidateLayoutClosure: true,
                    glyphRenamesLength: 1,
                    hasTopologyNonGlyphHint: false
                })
            ).toBe(true);

            expect(
                shouldBumpSparseTopologyVersionForWorkerUpdate({
                    bridge: sparseBridge,
                    documentId: 'glyph:id-adieresis',
                    changeLogEntries: entries,
                    invalidateLayoutClosure: false,
                    glyphRenamesLength: 0,
                    hasTopologyNonGlyphHint: true
                })
            ).toBe(true);
        });
    });

    describe('PM-352: skip redundant interpolateGlyph on exact model refresh', () => {
        test('OutlineEditor.fetchDrawingData returns early without calling fontInterpolation.interpolateGlyph when exact model refresh succeeds', async () => {
            const interpSpy = jest.spyOn(fontInterpolation, 'interpolateGlyph');
            const oe = Object.create(OutlineEditor.prototype);
            oe.active = true;
            oe.selectedDrawingId = 'M1';
            Object.defineProperty(oe, 'draggingSomething', {
                value: false,
                configurable: true
            });
            Object.defineProperty(oe, 'isDragCommitInFlight', {
                value: false,
                configurable: true
            });
            oe._drawingDataFetchGeneration = 0;
            oe._keyboardPreviewCommitState = {
                kind: 'idle',
                guard: null,
                sidebearingActive: false
            };
            oe._interpolationRequestState = {
                kind: 'idle',
                generation: 0,
                bboxCenterAnchorScreen: null
            };
            oe.resolveExactDrawingTarget = jest.fn(() => ({
                glyphName: 'p',
                selectionGlyphName: 'p'
            }));
            oe.getExactDrawingDataForSelection = jest.fn(() => ({
                id: 'M1',
                width: 500,
                shapes: []
            }));
            oe.applyExactSelectedDrawingData = jest.fn();
            oe.finalizeFetchedDrawingData = jest.fn();
            oe.isEditingComponent = jest.fn(() => false);
            oe.canRefreshSelectedDrawingFromModelExactly = jest.fn(() => true);
            oe.getRootDrawingModel = jest.fn(() => ({ is_background: false }));
            oe.getUserspaceLocationForDrawing = jest.fn(() => ({ wght: 400 }));
            oe.getRootFeatureVariationDrawingIds = jest.fn(() => null);

            await oe.fetchDrawingData(true, 'p');

            expect(oe.applyExactSelectedDrawingData).toHaveBeenCalledTimes(1);
            expect(oe.finalizeFetchedDrawingData).toHaveBeenCalledTimes(1);
            expect(interpSpy).not.toHaveBeenCalled();
        });

        test('PM-356: OutlineEditor.fetchDrawingData still interpolates composite root when editing a non-composite child component', async () => {
            const interpSpy = jest
                .spyOn(fontInterpolation, 'interpolateGlyph')
                .mockResolvedValue(null);
            const oe = Object.create(OutlineEditor.prototype);
            oe.active = true;
            oe.selectedDrawingId = 'M1';
            Object.defineProperty(oe, 'draggingSomething', {
                value: false,
                configurable: true
            });
            Object.defineProperty(oe, 'isDragCommitInFlight', {
                value: false,
                configurable: true
            });
            oe._drawingDataFetchGeneration = 0;
            oe._keyboardPreviewCommitState = {
                kind: 'idle',
                guard: null,
                sidebearingActive: false
            };
            oe._interpolationRequestState = {
                kind: 'idle',
                generation: 0,
                bboxCenterAnchorScreen: null
            };
            oe.resolveExactDrawingTarget = jest.fn(() => ({
                glyphName: 'aacute',
                selectionGlyphName: 'a'
            }));
            oe.getExactDrawingDataForSelection = jest.fn(() => ({
                id: 'M1',
                width: 500,
                shapes: []
            }));
            oe.applyExactSelectedDrawingData = jest.fn();
            oe.finalizeFetchedDrawingData = jest.fn();
            oe.isEditingComponent = jest.fn(() => true);
            oe.canRefreshSelectedDrawingFromModelExactly = jest.fn(() => true);
            oe.getRootDrawingModel = jest.fn(() => ({ is_background: false }));
            oe.getUserspaceLocationForDrawing = jest.fn(() => ({ wght: 400 }));
            oe.getRootFeatureVariationDrawingIds = jest.fn(() => null);

            await oe.fetchDrawingData(true, 'aacute');

            expect(interpSpy).toHaveBeenCalledTimes(1);
        });
    });
});
