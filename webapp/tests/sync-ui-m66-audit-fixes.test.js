/**
 * @jest-environment jsdom
 *
 * Cycle 66 Sync, Model & UI Audit Fixes:
 *  - SY-1 (P1): python-execution-baseline.ts writePath (index === current.length
 *               append) and deletePath (parseArrayIndex splice) for numeric array
 *               paths such as axes.1 / axes.0 / shapes.0.
 *  - SY-2 (P1): glyph-overview.ts duplicateSelectedGlyphs (sparse hydration guard
 *               + reportRefusedEdit) & convertSelection (reportRefusedEdit +
 *               window.currentFontModel === font guard across await), plus
 *               composition-applicator.ts applyCompositionPlan (preflight write
 *               permission + abortTransaction() on throw).
 *  - SY-3 (P1): glyph-canvas.ts commitTextModeKerningValue('', context, true)
 *               catches read-only refusal, calls reportRefusedEdit, clears draft,
 *               and refreshes panel/canvas; applyTextModeKerningWrite clears
 *               textModeKerningDraft* on refusal.
 *  - SY-4 (P1): outline-editor.ts copySelectedShapesToPairedDrawing,
 *               setSelectedPathsSubtraction, pasteFromParsedClipboard, and
 *               replaceSelectedPathsInPlace guard with checkOutlineWriteAllowed /
 *               reportRefusedEdit (plus font-switch guard after await in
 *               replaceSelectedPathsInPlace).
 */

const {
    rebasePythonExecutionBaseline
} = require('../js/python-execution-baseline');
const { ReadOnlyFontError } = require('../js/patch-sync-engine');
const { applyCompositionPlan } = require('../js/skills/composition-applicator');
require('../js/glyph-overview');
const GlyphOverview = window.GlyphOverview;
const { GlyphCanvas } = require('../js/glyph-canvas');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');
const clipboardModule = require('../js/clipboard');
const viewFocusModule = require('../js/undo-redo-context');
const confirmDialogModule = require('../js/ui/confirm-dialog');
const compositionConversionModule = require('../js/skills/composition-conversion');
const fontManagerModule = require('../js/font-manager');
const fontManager = fontManagerModule.default ?? fontManagerModule.fontManager;

describe('Cycle 66 SY-1: python-execution-baseline numeric array-index rebase', () => {
    test('appends element when remote path targets index === current.length (axes.1)', () => {
        const before = {
            axes: [
                {
                    tag: 'wght',
                    name: { en: 'Weight' },
                    min: 400,
                    default: 400,
                    max: 700
                }
            ]
        };
        const live = {
            axes: [
                {
                    tag: 'wght',
                    name: { en: 'Weight' },
                    min: 400,
                    default: 400,
                    max: 700
                },
                {
                    tag: 'wdth',
                    name: { en: 'Width' },
                    min: 75,
                    default: 100,
                    max: 125
                }
            ]
        };

        const rebased = JSON.parse(
            rebasePythonExecutionBaseline(JSON.stringify(before), live, [
                'axes.1'
            ])
        );

        expect(rebased.axes).toHaveLength(2);
        expect(rebased.axes[1].tag).toBe('wdth');
    });

    test('deletes element when remote path targets numeric index removed from array (axes.0 and axes.1)', () => {
        const before = {
            axes: [
                {
                    tag: 'wght',
                    name: { en: 'Weight' },
                    min: 400,
                    default: 400,
                    max: 700
                }
            ]
        };
        const live = { axes: [] };

        const rebasedEmpty = JSON.parse(
            rebasePythonExecutionBaseline(JSON.stringify(before), live, [
                'axes.0'
            ])
        );
        expect(rebasedEmpty.axes).toEqual([]);

        const beforeTwo = {
            axes: [
                {
                    tag: 'wght',
                    name: { en: 'Weight' },
                    min: 400,
                    default: 400,
                    max: 700
                },
                {
                    tag: 'wdth',
                    name: { en: 'Width' },
                    min: 75,
                    default: 100,
                    max: 125
                }
            ]
        };
        const liveOne = {
            axes: [
                {
                    tag: 'wght',
                    name: { en: 'Weight' },
                    min: 400,
                    default: 400,
                    max: 700
                }
            ]
        };

        const rebasedTail = JSON.parse(
            rebasePythonExecutionBaseline(JSON.stringify(beforeTwo), liveOne, [
                'axes.1'
            ])
        );
        expect(rebasedTail.axes).toHaveLength(1);
        expect(rebasedTail.axes[0].tag).toBe('wght');
    });
});

describe('Cycle 66 SY-2: GlyphOverview duplicate/convert and applyCompositionPlan guards', () => {
    let reportSpy;
    let savedPatchSyncEngine;
    let savedCurrentFontModel;
    let savedFontManager;

    beforeEach(() => {
        reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        savedPatchSyncEngine = window.patchSyncEngine;
        savedCurrentFontModel = window.currentFontModel;
        savedFontManager = window.fontManager;
    });

    afterEach(() => {
        reportSpy.mockRestore();
        window.patchSyncEngine = savedPatchSyncEngine;
        window.currentFontModel = savedCurrentFontModel;
        window.fontManager = savedFontManager;
        jest.restoreAllMocks();
    });

    test('duplicateSelectedGlyphs refuses unhydrated sparse glyphs before mutating', () => {
        const duplicateGlyphs = jest.fn(() => [{ name: 'A.001' }]);
        window.currentFontModel = { duplicateGlyphs };
        window.fontManager = {
            currentFont: { fontModel: window.currentFontModel }
        };

        const overview = Object.create(GlyphOverview.prototype);
        overview.getSelectedGlyphNames = () => ['A'];
        overview.isGlyphHydrated = () => false;
        overview.canEditSparseGlyphs = () => false;
        overview.queueSelectGlyphsByNames = jest.fn();

        const created = overview.duplicateSelectedGlyphs();
        expect(created).toEqual([]);
        expect(duplicateGlyphs).not.toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(reportSpy.mock.calls[0][0].message).toMatch(/loaded/i);
    });

    test('duplicateSelectedGlyphs catches read-only refusal and calls reportRefusedEdit', () => {
        const err = new ReadOnlyFontError('edit', 'read-only');
        const duplicateGlyphs = jest.fn(() => {
            throw err;
        });
        window.currentFontModel = { duplicateGlyphs };
        window.fontManager = {
            currentFont: { fontModel: window.currentFontModel }
        };

        const overview = Object.create(GlyphOverview.prototype);
        overview.getSelectedGlyphNames = () => ['A'];
        overview.isGlyphHydrated = () => true;
        overview.canEditSparseGlyphs = () => true;
        overview.queueSelectGlyphsByNames = jest.fn();

        expect(() => overview.duplicateSelectedGlyphs()).not.toThrow();
        expect(reportSpy).toHaveBeenCalledWith(err);
    });

    test('convertSelection catches read-only refusal and reports it via reportRefusedEdit', async () => {
        const err = new ReadOnlyFontError('Convert to ccmp', 'read-only');
        const font = { name: 'font-1' };
        window.currentFontModel = font;

        jest.spyOn(
            compositionConversionModule,
            'loadCompositionOffer'
        ).mockResolvedValue({
            toCcmp: ['Aacute'],
            toComponents: [],
            outlinesLostByCcmp: [],
            outlinesLostByComponents: [],
            ccmpReason: null,
            componentsReason: null,
            kept: []
        });
        jest.spyOn(
            compositionConversionModule,
            'convertSelectedGlyphs'
        ).mockRejectedValue(err);

        const overview = Object.create(GlyphOverview.prototype);
        overview.getSelectedGlyphNames = () => ['Aacute'];

        await expect(
            overview.convertSelection('ccmp')
        ).resolves.toBeUndefined();
        expect(reportSpy).toHaveBeenCalledWith(err);
    });

    test('convertSelection aborts if currentFontModel changes while confirm dialog is open', async () => {
        const fontA = { name: 'font-A' };
        const fontB = { name: 'font-B' };
        window.currentFontModel = fontA;

        jest.spyOn(
            compositionConversionModule,
            'loadCompositionOffer'
        ).mockResolvedValue({
            toCcmp: ['Aacute'],
            toComponents: [],
            outlinesLostByCcmp: ['Aacute'],
            outlinesLostByComponents: [],
            ccmpReason: null,
            componentsReason: null,
            kept: []
        });
        jest.spyOn(confirmDialogModule, 'showProceedDialog').mockImplementation(
            async () => {
                window.currentFontModel = fontB;
                return true;
            }
        );
        const convertSpy = jest
            .spyOn(compositionConversionModule, 'convertSelectedGlyphs')
            .mockResolvedValue([]);

        const overview = Object.create(GlyphOverview.prototype);
        overview.getSelectedGlyphNames = () => ['Aacute'];

        await overview.convertSelection('ccmp');
        expect(convertSpy).not.toHaveBeenCalled();
    });

    test('applyCompositionPlan preflights assertLocalWriteAllowed and aborts transaction on throw', () => {
        const readOnlyErr = new ReadOnlyFontError('Add glyphs', 'read-only');
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        const abortTransaction = jest.fn();
        const assertLocalWriteAllowed = jest.fn(() => {
            throw readOnlyErr;
        });

        window.patchSyncEngine = {
            assertLocalWriteAllowed,
            beginTransaction,
            endTransaction,
            abortTransaction
        };

        const addGlyph = jest.fn();
        const font = {
            upm: 1000,
            _hasKnownGlyphName: () => false,
            findGlyph: () => undefined,
            addGlyph,
            deleteGlyphs: jest.fn()
        };
        const plan = {
            create: [
                { name: 'A', category: 'Base', codepoints: [65], anchors: [] }
            ],
            clearShells: [],
            composites: [],
            ccmpAdd: [],
            ccmpRemove: [],
            ccmpComponents: {},
            kept: []
        };

        expect(() => applyCompositionPlan(font, plan, 'Add glyphs')).toThrow(
            readOnlyErr
        );
        expect(beginTransaction).not.toHaveBeenCalled();
        expect(addGlyph).not.toHaveBeenCalled();

        // Now allow preflight, but throw mid-plan on deleteGlyphs — must abortTransaction, not endTransaction.
        const midErr = new Error('sparse blocker');
        assertLocalWriteAllowed.mockImplementation(() => {});
        font.addGlyph = jest.fn(() => ({
            name: 'A',
            codepoints: [],
            drawings: []
        }));
        font.deleteGlyphs = jest.fn(() => {
            throw midErr;
        });
        const planWithDelete = {
            ...plan,
            deletes: ['B']
        };

        expect(() =>
            applyCompositionPlan(font, planWithDelete, 'Convert to ccmp')
        ).toThrow(midErr);
        expect(beginTransaction).toHaveBeenCalledTimes(1);
        expect(abortTransaction).toHaveBeenCalledTimes(1);
        expect(endTransaction).not.toHaveBeenCalled();
    });
});

describe('Cycle 66 SY-3: GlyphCanvas text-mode kerning clear & draft reset on refusal', () => {
    let reportSpy;

    beforeEach(() => {
        reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
    });

    afterEach(() => {
        reportSpy.mockRestore();
    });

    test('commitTextModeKerningValue catches read-only refusal when clearing (nextValue === null), clears draft, and refreshes UI', async () => {
        const err = new ReadOnlyFontError('Edit kerning pair', 'read-only');
        const canvas = Object.create(GlyphCanvas.prototype);
        canvas.textModeKerningWrites = {
            pendingValue: () => undefined,
            flush: jest.fn(),
            push: jest.fn(),
            cancel: jest.fn()
        };
        canvas.getTextModeKerningWriteKey = () => 'M1:ltr:A:V';
        canvas.getTextModeKerningDraftScopeKey = () => 'M1:ltr';
        canvas.textModeKerningDraftPairKey = 'A\u0000V';
        canvas.textModeKerningDraftScopeKey = 'M1:ltr';
        canvas.textModeKerningDraftValue = '';
        canvas.commitTextModeKerningValueDirectly = jest.fn(() => {
            throw err;
        });
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();
        canvas.focusCanvasForTextModeKerning = jest.fn();

        const context = {
            station: { id: 'M1' },
            selectedFirstKey: 'A',
            selectedSecondKey: 'V',
            hasSelectedValue: true,
            selectedValue: -40,
            isRTL: false
        };

        await expect(
            canvas.commitTextModeKerningValue('', context, true)
        ).resolves.toBeUndefined();

        expect(reportSpy).toHaveBeenCalledWith(err);
        expect(canvas.textModeKerningDraftPairKey).toBeNull();
        expect(canvas.textModeKerningDraftScopeKey).toBeNull();
        expect(canvas.textModeKerningDraftValue).toBeNull();
        expect(canvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
        expect(canvas.render).toHaveBeenCalledTimes(1);
    });

    test('applyTextModeKerningWrite clears stale textModeKerningDraft* before updatePropertyPanel on refusal', () => {
        const err = new ReadOnlyFontError('Edit kerning pair', 'read-only');
        const canvas = Object.create(GlyphCanvas.prototype);
        canvas.armTextModeKerningCompileListener = jest.fn();
        canvas.disarmTextModeKerningCompileListener = jest.fn();
        canvas.textModeKerningHandleDrag = null;
        canvas.textModeKerningWrites = {
            cancel: jest.fn()
        };
        canvas.textModeKerningDraftPairKey = 'A\u0000V';
        canvas.textModeKerningDraftScopeKey = 'M1:ltr';
        canvas.textModeKerningDraftValue = '-99';
        canvas.commitTextModeKerningValueDirectly = jest.fn(() => {
            throw err;
        });
        let draftValueAtPanelRefresh = 'UNSET';
        canvas.updatePropertyPanel = jest.fn(() => {
            draftValueAtPanelRefresh = canvas.textModeKerningDraftValue;
        });
        canvas.render = jest.fn();

        canvas.applyTextModeKerningWrite({
            value: -99,
            context: {
                station: { id: 'M1' },
                selectedFirstKey: 'A',
                selectedSecondKey: 'V',
                isRTL: false
            },
            focusCanvas: false
        });

        expect(reportSpy).toHaveBeenCalledWith(err);
        expect(canvas.textModeKerningDraftPairKey).toBeNull();
        expect(canvas.textModeKerningDraftScopeKey).toBeNull();
        expect(canvas.textModeKerningDraftValue).toBeNull();
        expect(draftValueAtPanelRefresh).toBeNull();
        expect(canvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
    });
});

describe('Cycle 66 SY-4: OutlineEditor 4 unguarded mutators checkOutlineWriteAllowed', () => {
    let reportSpy;
    let savedPatchSyncEngine;
    let savedCurrentFontModel;

    function installReadOnlyBridge() {
        const err = new ReadOnlyFontError('edit', 'read-only');
        const assertLocalWriteAllowed = jest.fn(() => {
            throw err;
        });
        const beginTransaction = jest.fn();
        const endTransaction = jest.fn();
        window.patchSyncEngine = {
            assertLocalWriteAllowed,
            beginTransaction,
            endTransaction
        };
        return {
            err,
            assertLocalWriteAllowed,
            beginTransaction,
            endTransaction
        };
    }

    beforeEach(() => {
        reportSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
        savedPatchSyncEngine = window.patchSyncEngine;
        savedCurrentFontModel = window.currentFontModel;
    });

    afterEach(() => {
        reportSpy.mockRestore();
        window.patchSyncEngine = savedPatchSyncEngine;
        window.currentFontModel = savedCurrentFontModel;
        jest.restoreAllMocks();
    });

    test('copySelectedShapesToPairedDrawing refuses on read-only before mutating targetDrawing', async () => {
        const { err, beginTransaction } = installReadOnlyBridge();
        const addPath = jest.fn(() => {
            throw err;
        });
        const sourceDrawing = {
            shapes: [
                {
                    isPath: () => true,
                    asPath: () => ({
                        toJSON: () => ({ closed: true, nodes: [] })
                    })
                }
            ],
            backgroundDrawing: {
                is_background: true,
                addPath
            }
        };

        const editor = Object.create(OutlineEditor.prototype);
        editor.getCurrentDrawingModel = () => sourceDrawing;
        editor.getSelectedShapeIndexes = () => [0];
        editor.glyphCanvas = { render: jest.fn() };

        expect(await editor.copySelectedShapesToPairedDrawing()).toBe(false);
        expect(beginTransaction).not.toHaveBeenCalled();
        expect(addPath).not.toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledWith(err);
    });

    test('setSelectedPathsSubtraction refuses on read-only and refreshes property panel', () => {
        const { err, beginTransaction } = installReadOnlyBridge();
        const pathObj = {
            _sub: false,
            get isSubtraction() {
                return this._sub;
            },
            set isSubtraction(_v) {
                throw err;
            }
        };
        const drawing = {
            id: 'M1',
            shapes: [{ isPath: () => true, asPath: () => pathObj }],
            _getLinkedDrawings: () => []
        };

        const editor = Object.create(OutlineEditor.prototype);
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.getCurrentDrawingModel = () => drawing;
        editor.getCurrentGlyphModel = () => ({ name: 'A' });
        editor.getCurrentDrawingDataFromStack = () => ({
            isInterpolated: false
        });
        editor.glyphCanvas = {
            updatePropertyPanel: jest.fn(),
            render: jest.fn()
        };

        expect(editor.setSelectedPathsSubtraction(true)).toBe(false);
        expect(beginTransaction).not.toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledWith(err);
        expect(editor.glyphCanvas.updatePropertyPanel).toHaveBeenCalledTimes(1);
    });

    test('pasteFromParsedClipboard refuses on read-only without clearing selections', () => {
        const { err, beginTransaction } = installReadOnlyBridge();
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.getCurrentDrawingModel = () => ({ id: 'M1', shapes: [] });
        editor.getCurrentGlyphModel = () => ({ name: 'A' });
        editor.clearAllSelections = jest.fn();
        editor.getCurrentStationModel = () => null;

        const parsed = {
            kind: 'fragment',
            fragment: { paths: [], components: [], anchors: [], guides: [] }
        };

        expect(editor.pasteFromParsedClipboard(parsed, null)).toBe(false);
        expect(editor.clearAllSelections).not.toHaveBeenCalled();
        expect(beginTransaction).not.toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledWith(err);
    });

    test('replaceSelectedPathsInPlace refuses on read-only and aborts on font switch after await', async () => {
        const { err, beginTransaction } = installReadOnlyBridge();
        const fontA = { name: 'font-A' };
        const fontB = { name: 'font-B' };
        let activeFont = fontA;
        jest.spyOn(fontManager, 'currentFont', 'get').mockImplementation(
            () => ({
                fontModel: activeFont
            })
        );
        window.currentFontModel = fontA;

        jest.spyOn(viewFocusModule, 'isViewFocused').mockReturnValue(true);
        jest.spyOn(
            clipboardModule,
            'readClipboardPayloadsAsync'
        ).mockResolvedValue([]);
        jest.spyOn(clipboardModule, 'parseClipboardPayloads').mockReturnValue({
            kind: 'fragment',
            fragment: { paths: [{ closed: true, nodes: [] }], anchors: [] }
        });

        const drawing = {
            id: 'M1',
            shapes: [{ isPath: () => true, asPath: () => ({}) }],
            anchors: []
        };
        const glyph = { name: 'A' };
        const editor = Object.create(OutlineEditor.prototype);
        editor.active = true;
        editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
        editor.selectedAnchors = [];
        editor.getCurrentDrawingModel = () => drawing;
        editor.getCurrentGlyphModel = () => glyph;
        editor.isPathShape = () => true;
        editor.getNodeCountForShape = () => 1;

        await expect(editor.replaceSelectedPathsInPlace()).resolves.toBe(false);
        expect(beginTransaction).not.toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledWith(err);

        // Now allow writes, but switch fonts during await readClipboardPayloadsAsync
        reportSpy.mockClear();
        window.patchSyncEngine.assertLocalWriteAllowed.mockImplementation(
            () => {}
        );
        clipboardModule.readClipboardPayloadsAsync.mockImplementationOnce(
            async () => {
                activeFont = fontB;
                window.currentFontModel = fontB;
                return [];
            }
        );

        await expect(editor.replaceSelectedPathsInPlace()).resolves.toBe(false);
        expect(beginTransaction).not.toHaveBeenCalled();
    });
});
