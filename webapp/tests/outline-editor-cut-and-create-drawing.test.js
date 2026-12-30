const clipboard = require('../js/clipboard');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');
const { fontInterpolation } = require('../js/font-interpolation');
const fontManagerModule = require('../js/font-manager');
const { Font } = require('../js/babelfont-model');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');

const fontManager = fontManagerModule.default || fontManagerModule;

function rect(x0, y0, x1, y1) {
    return {
        nodes: [
            { x: x0, y: y0, nodetype: 'Line' },
            { x: x1, y: y0, nodetype: 'Line' },
            { x: x1, y: y1, nodetype: 'Line' },
            { x: x0, y: y1, nodetype: 'Line' }
        ],
        closed: true
    };
}

function makeDrawing(id, station, shapes) {
    return {
        width: 600,
        id,
        master: { type: 'DefaultForMaster', master: station },
        shapes,
        anchors: [],
        guides: []
    };
}

function makeFont(familyName = 'Cut And Create Test') {
    return Font.fromData({
        upm: 1000,
        version: [1, 0],
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                id: 'weight',
                min: 100,
                default: 400,
                max: 900,
                hidden: false
            }
        ],
        cross_axis_mappings: [],
        instances: [],
        masters: ['M0', 'M1'].map((id, index) => ({
            name: { dflt: index ? 'Regular' : 'Light' },
            id,
            location: { wght: index ? 400 : 100 },
            guides: [],
            metrics: {},
            kerning: new Map()
        })),
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                exported: true,
                codepoints: [65],
                layers: [
                    makeDrawing('L0', 'M0', [rect(0, 0, 300, 300)]),
                    makeDrawing('L1', 'M1', [
                        rect(0, 0, 300, 300),
                        rect(100, 100, 400, 400)
                    ])
                ]
            },
            {
                name: 'B',
                category: 'Base',
                exported: true,
                codepoints: [66],
                layers: [
                    makeDrawing('BL0', 'M0', [rect(0, 0, 200, 200)]),
                    makeDrawing('BL1', 'M1', [rect(0, 0, 200, 200)])
                ]
            }
        ],
        note: '',
        date: new Date('2020-01-01T00:00:00.000Z'),
        names: { family_name: { dflt: familyName } },
        features: { classes: {}, prefixes: {}, features: [] }
    });
}

function createCutHarness() {
    const font = makeFont('Font A');
    let activeGlyphName = 'A';
    let activeDrawingId = 'L1';
    let isInterpolated = false;

    window.currentFontModel = font;

    const editor = Object.create(OutlineEditor.prototype);
    editor.active = true;
    editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
    editor.selectedComponents = [];
    editor.selectedAnchors = [];
    editor.selectedGuideHandle = null;
    editor.glyphCanvas = {
        rememberClipboardPasteKind: jest.fn(),
        render: jest.fn(),
        updatePropertyPanel: jest.fn()
    };
    editor.getCurrentGlyphModel = () =>
        window.currentFontModel?.findGlyph(activeGlyphName) ?? null;
    editor.getCurrentDrawingModel = () =>
        window.currentFontModel
            ?.findGlyph(activeGlyphName)
            ?.findDrawingById(activeDrawingId) ?? null;
    editor.getCurrentDrawingDataFromStack = () => ({ isInterpolated });
    editor.expandTouchedPathsToFullContours = jest.fn();
    editor.deleteSelectedNodes = jest.fn().mockResolvedValue(undefined);

    return {
        font,
        editor,
        setActive(glyphName, drawingId) {
            activeGlyphName = glyphName;
            activeDrawingId = drawingId;
        },
        setInterpolated(value) {
            isInterpolated = value;
        }
    };
}

describe('OutlineEditor.cutSelectionToClipboard stale-context safety', () => {
    const originalFontModel = window.currentFontModel;
    const originalAlert = window.alert;
    let currentFontSpy;
    let writeClipboardSpy;

    beforeEach(() => {
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(null);
        window.alert = jest.fn();
        writeClipboardSpy = jest
            .spyOn(clipboard, 'writeClipboardDocumentAsync')
            .mockResolvedValue(true);
    });

    afterEach(() => {
        writeClipboardSpy?.mockRestore();
        currentFontSpy?.mockRestore();
        window.currentFontModel = originalFontModel;
        window.alert = originalAlert;
    });

    test('aborts cleanly on font switch across await writeClipboardDocumentAsync', async () => {
        const { editor } = createCutHarness();

        writeClipboardSpy.mockImplementation(async () => {
            window.currentFontModel = makeFont('Font B');
            return true;
        });

        const cut = await editor.cutSelectionToClipboard(null);

        expect(cut).toBe(false);
        expect(editor.expandTouchedPathsToFullContours).not.toHaveBeenCalled();
        expect(editor.deleteSelectedNodes).not.toHaveBeenCalled();
        expect(
            editor.glyphCanvas.rememberClipboardPasteKind
        ).not.toHaveBeenCalled();
    });

    test('aborts cleanly on glyph switch across await writeClipboardDocumentAsync', async () => {
        const { editor, setActive } = createCutHarness();

        writeClipboardSpy.mockImplementation(async () => {
            setActive('B', 'BL1');
            return true;
        });

        const cut = await editor.cutSelectionToClipboard(null);

        expect(cut).toBe(false);
        expect(editor.expandTouchedPathsToFullContours).not.toHaveBeenCalled();
        expect(editor.deleteSelectedNodes).not.toHaveBeenCalled();
    });

    test('aborts cleanly on drawing switch across await writeClipboardDocumentAsync', async () => {
        const { editor, setActive } = createCutHarness();

        writeClipboardSpy.mockImplementation(async () => {
            setActive('A', 'L0');
            return true;
        });

        const cut = await editor.cutSelectionToClipboard(null);

        expect(cut).toBe(false);
        expect(editor.expandTouchedPathsToFullContours).not.toHaveBeenCalled();
        expect(editor.deleteSelectedNodes).not.toHaveBeenCalled();
    });

    test('aborts cleanly when editor becomes inactive across await writeClipboardDocumentAsync', async () => {
        const { editor } = createCutHarness();

        writeClipboardSpy.mockImplementation(async () => {
            editor.active = false;
            return true;
        });

        const cut = await editor.cutSelectionToClipboard(null);

        expect(cut).toBe(false);
        expect(editor.expandTouchedPathsToFullContours).not.toHaveBeenCalled();
        expect(editor.deleteSelectedNodes).not.toHaveBeenCalled();
    });

    test('aborts cleanly when view becomes interpolated across await writeClipboardDocumentAsync', async () => {
        const { editor, setInterpolated } = createCutHarness();

        writeClipboardSpy.mockImplementation(async () => {
            setInterpolated(true);
            return true;
        });

        const cut = await editor.cutSelectionToClipboard(null);

        expect(cut).toBe(false);
        expect(editor.expandTouchedPathsToFullContours).not.toHaveBeenCalled();
        expect(editor.deleteSelectedNodes).not.toHaveBeenCalled();
    });

    test('aborts cleanly on selection change across await writeClipboardDocumentAsync', async () => {
        const { editor } = createCutHarness();

        writeClipboardSpy.mockImplementation(async () => {
            editor.selectedPoints = [{ contourIndex: 1, nodeIndex: 0 }];
            return true;
        });

        const cut = await editor.cutSelectionToClipboard(null);

        expect(cut).toBe(false);
        expect(editor.expandTouchedPathsToFullContours).not.toHaveBeenCalled();
        expect(editor.deleteSelectedNodes).not.toHaveBeenCalled();
    });

    test('aborts cleanly on guide selection change across await writeClipboardDocumentAsync', async () => {
        const { editor } = createCutHarness();

        writeClipboardSpy.mockImplementation(async () => {
            editor.selectedGuideHandle = { scope: 'drawing', index: 0 };
            return true;
        });

        const cut = await editor.cutSelectionToClipboard(null);

        expect(cut).toBe(false);
        expect(editor.expandTouchedPathsToFullContours).not.toHaveBeenCalled();
        expect(editor.deleteSelectedNodes).not.toHaveBeenCalled();
    });

    test('succeeds when fresh Drawing wrappers share unchanged backing data and selection', async () => {
        const { font, editor } = createCutHarness();
        const glyphBefore = font.findGlyph('A');
        const drawingBefore = glyphBefore.findDrawingById('L1');

        // Return a fresh wrapper each time `getCurrentDrawingModel` is called,
        // matching Babelfont's `findDrawingById` wrapper semantics.
        editor.getCurrentDrawingModel = () =>
            font.findGlyph('A').findDrawingById('L1');
        expect(editor.getCurrentDrawingModel()).not.toBe(drawingBefore);
        expect(editor.getCurrentDrawingModel().data).toBe(drawingBefore.data);

        const cut = await editor.cutSelectionToClipboard(null);

        expect(cut).toBe(true);
        expect(
            editor.glyphCanvas.rememberClipboardPasteKind
        ).toHaveBeenCalledWith('selection');
        expect(editor.expandTouchedPathsToFullContours).toHaveBeenCalledTimes(
            1
        );
        expect(editor.deleteSelectedNodes).toHaveBeenCalledTimes(1);
    });
});

function createInterpolatedDrawingHarness() {
    const font = makeFont('Font A');
    let currentFontWrapper = { fontModel: font };
    let liveGlyphOverride = null;
    const bridge = {
        assertLocalWriteAllowed: jest.fn(),
        syncGlyphFromJson: jest.fn()
    };

    window.currentFontModel = font;
    window.patchSyncEngine = bridge;

    const editor = Object.create(OutlineEditor.prototype);
    editor.getDrawingListGlyphName = () => 'A';
    editor.getAuthoringGlyphName = (name) => name;
    editor.getGlyphViewByName = (name) => {
        if (liveGlyphOverride !== null) {
            return liveGlyphOverride;
        }
        return currentFontWrapper?.fontModel?.findGlyph(name) ?? null;
    };
    editor.getFeatureVariationDrawingIdsForGlyphName = () => undefined;
    editor.copyDrawingDataForStoredDrawing = (drawing) => ({
        width: drawing.width ?? 600,
        shapes: drawing.shapes ?? [],
        anchors: drawing.anchors ?? [],
        guides: drawing.guides ?? []
    });
    editor.materializeStoredInterpolatedDrawing = jest.fn(() => ({
        id: 'new-drawing-id'
    }));
    editor.commitStructuralDrawingSyncAndRefresh = jest
        .fn()
        .mockResolvedValue(undefined);
    editor.selectDrawing = jest.fn().mockResolvedValue(undefined);

    return {
        font,
        bridge,
        editor,
        getCurrentFontWrapper: () => currentFontWrapper,
        setCurrentFontWrapper(next) {
            currentFontWrapper = next;
        },
        setLiveGlyphOverride(next) {
            liveGlyphOverride = next;
        }
    };
}

describe('OutlineEditor.createInterpolatedDrawing write-guard and stale-context safety', () => {
    const originalFontModel = window.currentFontModel;
    const originalPatchSyncEngine = window.patchSyncEngine;
    let currentFontSpy;
    let interpolateGlyphSpy;
    let reportRefusedEditSpy;

    const baseOptions = {
        glyphName: 'A',
        userspaceLocation: { wght: 250 },
        stationId: 'M0',
        designLocation: { wght: 250 },
        isStationBound: false
    };

    beforeEach(() => {
        interpolateGlyphSpy = jest
            .spyOn(fontInterpolation, 'interpolateGlyph')
            .mockResolvedValue({
                width: 600,
                shapes: [],
                anchors: [],
                guides: []
            });
        reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => {});
    });

    afterEach(() => {
        currentFontSpy?.mockRestore();
        interpolateGlyphSpy?.mockRestore();
        reportRefusedEditSpy?.mockRestore();
        window.currentFontModel = originalFontModel;
        window.patchSyncEngine = originalPatchSyncEngine;
    });

    test('returns null without calling interpolateGlyph when checkOutlineWriteAllowed fails', async () => {
        const harness = createInterpolatedDrawingHarness();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => harness.getCurrentFontWrapper());
        harness.editor.checkOutlineWriteAllowed = jest.fn(() => false);

        const created =
            await harness.editor.createInterpolatedDrawing(baseOptions);

        expect(created).toBeNull();
        expect(harness.editor.checkOutlineWriteAllowed).toHaveBeenCalledWith(
            'Create drawing',
            'model-only'
        );
        expect(interpolateGlyphSpy).not.toHaveBeenCalled();
        expect(
            harness.editor.materializeStoredInterpolatedDrawing
        ).not.toHaveBeenCalled();
    });

    test('aborts cleanly if fontManager.currentFont changes across await interpolateGlyph', async () => {
        const harness = createInterpolatedDrawingHarness();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => harness.getCurrentFontWrapper());

        interpolateGlyphSpy.mockImplementation(async () => {
            harness.setCurrentFontWrapper({ fontModel: makeFont('Font B') });
            return { width: 600, shapes: [], anchors: [], guides: [] };
        });

        const created =
            await harness.editor.createInterpolatedDrawing(baseOptions);

        expect(created).toBeNull();
        expect(
            harness.editor.materializeStoredInterpolatedDrawing
        ).not.toHaveBeenCalled();
        expect(
            harness.editor.commitStructuralDrawingSyncAndRefresh
        ).not.toHaveBeenCalled();
    });

    test('aborts cleanly if window.patchSyncEngine changes across await interpolateGlyph', async () => {
        const harness = createInterpolatedDrawingHarness();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => harness.getCurrentFontWrapper());

        interpolateGlyphSpy.mockImplementation(async () => {
            window.patchSyncEngine = {
                assertLocalWriteAllowed: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };
            return { width: 600, shapes: [], anchors: [], guides: [] };
        });

        const created =
            await harness.editor.createInterpolatedDrawing(baseOptions);

        expect(created).toBeNull();
        expect(
            harness.editor.materializeStoredInterpolatedDrawing
        ).not.toHaveBeenCalled();
        expect(
            harness.editor.commitStructuralDrawingSyncAndRefresh
        ).not.toHaveBeenCalled();
    });

    test('aborts cleanly if live glyph backing changes across await interpolateGlyph', async () => {
        const harness = createInterpolatedDrawingHarness();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => harness.getCurrentFontWrapper());

        interpolateGlyphSpy.mockImplementation(async () => {
            const replacementGlyph = makeFont('Other').findGlyph('A');
            harness.setLiveGlyphOverride(replacementGlyph);
            return { width: 600, shapes: [], anchors: [], guides: [] };
        });

        const created =
            await harness.editor.createInterpolatedDrawing(baseOptions);

        expect(created).toBeNull();
        expect(
            harness.editor.materializeStoredInterpolatedDrawing
        ).not.toHaveBeenCalled();
        expect(
            harness.editor.commitStructuralDrawingSyncAndRefresh
        ).not.toHaveBeenCalled();
    });

    test('aborts cleanly if checkOutlineWriteAllowed fails after await interpolateGlyph', async () => {
        const harness = createInterpolatedDrawingHarness();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => harness.getCurrentFontWrapper());
        harness.editor.checkOutlineWriteAllowed = jest
            .fn()
            .mockReturnValueOnce(true)
            .mockReturnValueOnce(false);

        const created =
            await harness.editor.createInterpolatedDrawing(baseOptions);

        expect(created).toBeNull();
        expect(harness.editor.checkOutlineWriteAllowed).toHaveBeenCalledTimes(
            2
        );
        expect(
            harness.editor.materializeStoredInterpolatedDrawing
        ).not.toHaveBeenCalled();
    });

    test('calls reportRefusedEdit and returns null when materializeStoredInterpolatedDrawing throws a write refusal', async () => {
        const harness = createInterpolatedDrawingHarness();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => harness.getCurrentFontWrapper());
        const refusalError = Object.assign(new Error('Read-only font'), {
            name: 'ReadOnlyFontError',
            reason: 'read-only'
        });
        harness.editor.materializeStoredInterpolatedDrawing.mockImplementation(
            () => {
                throw refusalError;
            }
        );

        const created =
            await harness.editor.createInterpolatedDrawing(baseOptions);

        expect(created).toBeNull();
        expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
        expect(
            harness.editor.commitStructuralDrawingSyncAndRefresh
        ).not.toHaveBeenCalled();
        expect(harness.editor.selectDrawing).not.toHaveBeenCalled();
    });

    test('succeeds when font, bridge, glyph backing, and write permission remain valid', async () => {
        const harness = createInterpolatedDrawingHarness();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockImplementation(() => harness.getCurrentFontWrapper());

        const created =
            await harness.editor.createInterpolatedDrawing(baseOptions);

        expect(created).toEqual({ id: 'new-drawing-id' });
        expect(
            harness.editor.materializeStoredInterpolatedDrawing
        ).toHaveBeenCalledTimes(1);
        expect(
            harness.editor.commitStructuralDrawingSyncAndRefresh
        ).toHaveBeenCalledTimes(1);
        expect(harness.editor.selectDrawing).toHaveBeenCalledWith({
            id: 'new-drawing-id'
        });
    });
});
