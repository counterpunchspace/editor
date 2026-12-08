const clipboard = require('../js/clipboard');
const editRefusalNotice = require('../js/glyph-canvas/edit-refusal-notice');
const undoRedoContext = require('../js/undo-redo-context');
const fontManagerModule = require('../js/font-manager');
const { Font } = require('../js/babelfont-model');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');
const { GlyphCanvas } = require('../js/glyph-canvas');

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

function makeFont(familyName = 'Clipboard Stale Test') {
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
                    makeDrawing('L0', 'M0', [
                        rect(0, 0, 300, 300),
                        rect(100, 100, 400, 400)
                    ]),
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
                    makeDrawing('BL0', 'M0', [
                        rect(0, 0, 200, 200),
                        rect(50, 50, 250, 250)
                    ]),
                    makeDrawing('BL1', 'M1', [
                        rect(0, 0, 200, 200),
                        rect(50, 50, 250, 250)
                    ])
                ]
            }
        ],
        note: '',
        date: new Date('2020-01-01T00:00:00.000Z'),
        names: { family_name: { dflt: familyName } },
        features: { classes: {}, prefixes: {}, features: [] }
    });
}

function makeReplacementPayloads(x0, y0, x1, y1) {
    const doc = clipboard.buildSelectionClipboardDocument({
        paths: [
            {
                closed: true,
                nodes: [
                    { x: x0, y: y0, nodetype: 'Line' },
                    { x: x1, y: y0, nodetype: 'Line' },
                    { x: x1, y: y1, nodetype: 'Line' },
                    { x: x0, y: y1, nodetype: 'Line' }
                ]
            }
        ]
    });
    return [
        {
            type: clipboard.COUNTERPUNCH_CLIPBOARD_MIME,
            data: clipboard.stringifyClipboardDocument(doc)
        }
    ];
}

function createOutlineEditorHarness() {
    const font = makeFont('Font A');
    let activeGlyphName = 'A';
    let activeDrawingId = 'L1';
    let isInterpolated = false;

    window.currentFontModel = font;

    const editor = Object.create(OutlineEditor.prototype);
    editor.active = true;
    editor.replaceSelectedPathsInFlight = false;
    editor.selectedPoints = [
        { contourIndex: 0, nodeIndex: 0 },
        { contourIndex: 0, nodeIndex: 1 },
        { contourIndex: 0, nodeIndex: 2 },
        { contourIndex: 0, nodeIndex: 3 }
    ];
    editor.selectedAnchors = [];
    editor.glyphCanvas = {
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
    editor.checkOutlineWriteAllowed = jest.fn(() => true);
    editor.runProtectedBridgeTransaction = jest.fn((_label, fn) => {
        fn();
        return true;
    });
    editor.prepareCommittedStructuralOutlineChange = jest.fn();
    editor.syncCurrentExactDrawingDataFromModel = jest.fn();
    editor.performHitDetection = jest.fn();
    editor.queueStructuralOutlineCompileFromModel = jest.fn();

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

describe('OutlineEditor.replaceSelectedPathsInPlace stale-context safety', () => {
    const originalFontModel = window.currentFontModel;
    const originalAlert = window.alert;
    let isViewFocusedSpy;
    let readClipboardSpy;
    let currentFontSpy;

    beforeEach(() => {
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(null);
        window.alert = jest.fn();
        isViewFocusedSpy = jest
            .spyOn(undoRedoContext, 'isViewFocused')
            .mockReturnValue(true);
        readClipboardSpy = jest
            .spyOn(clipboard, 'readClipboardPayloadsAsync')
            .mockResolvedValue(makeReplacementPayloads(10, 20, 310, 320));
    });

    afterEach(() => {
        isViewFocusedSpy?.mockRestore();
        readClipboardSpy?.mockRestore();
        currentFontSpy?.mockRestore();
        window.currentFontModel = originalFontModel;
        window.alert = originalAlert;
    });

    test('aborts cleanly on glyph switch across await readClipboardPayloadsAsync', async () => {
        const { font, editor, setActive } = createOutlineEditorHarness();
        const beforeNodes = font
            .findGlyph('A')
            .findDrawingById('L1')
            .shapes[0].asPath()
            .nodes.map((n) => ({ x: n.x, y: n.y }));

        readClipboardSpy.mockImplementation(async () => {
            setActive('B', 'BL1');
            return makeReplacementPayloads(10, 20, 310, 320);
        });

        const applied = await editor.replaceSelectedPathsInPlace();

        expect(applied).toBe(false);
        expect(editor.runProtectedBridgeTransaction).not.toHaveBeenCalled();
        expect(
            font
                .findGlyph('A')
                .findDrawingById('L1')
                .shapes[0].asPath()
                .nodes.map((n) => ({ x: n.x, y: n.y }))
        ).toEqual(beforeNodes);
    });

    test('aborts cleanly on drawing switch across await readClipboardPayloadsAsync', async () => {
        const { font, editor, setActive } = createOutlineEditorHarness();
        const beforeNodes = font
            .findGlyph('A')
            .findDrawingById('L1')
            .shapes[0].asPath()
            .nodes.map((n) => ({ x: n.x, y: n.y }));

        readClipboardSpy.mockImplementation(async () => {
            setActive('A', 'L0');
            return makeReplacementPayloads(10, 20, 310, 320);
        });

        const applied = await editor.replaceSelectedPathsInPlace();

        expect(applied).toBe(false);
        expect(editor.runProtectedBridgeTransaction).not.toHaveBeenCalled();
        expect(
            font
                .findGlyph('A')
                .findDrawingById('L1')
                .shapes[0].asPath()
                .nodes.map((n) => ({ x: n.x, y: n.y }))
        ).toEqual(beforeNodes);
    });

    test('aborts cleanly when editor becomes inactive across await readClipboardPayloadsAsync', async () => {
        const { editor } = createOutlineEditorHarness();

        readClipboardSpy.mockImplementation(async () => {
            editor.active = false;
            return makeReplacementPayloads(10, 20, 310, 320);
        });

        const applied = await editor.replaceSelectedPathsInPlace();

        expect(applied).toBe(false);
        expect(editor.runProtectedBridgeTransaction).not.toHaveBeenCalled();
    });

    test('aborts cleanly on concurrent shape reorder or removal across await readClipboardPayloadsAsync', async () => {
        const { font, editor } = createOutlineEditorHarness();

        // Case 1: shape reordered
        readClipboardSpy.mockImplementation(async () => {
            const drawing = font.findGlyph('A').findDrawingById('L1');
            const firstRaw = drawing.shapes[0].toJSON();
            drawing.removeShape(0);
            drawing.insertShapeAt(1, firstRaw);
            return makeReplacementPayloads(10, 20, 310, 320);
        });

        expect(await editor.replaceSelectedPathsInPlace()).toBe(false);
        expect(editor.runProtectedBridgeTransaction).not.toHaveBeenCalled();

        // Case 2: shape removed
        readClipboardSpy.mockImplementation(async () => {
            const drawing = font.findGlyph('A').findDrawingById('L1');
            drawing.removeShape(0);
            return makeReplacementPayloads(10, 20, 310, 320);
        });

        expect(await editor.replaceSelectedPathsInPlace()).toBe(false);
        expect(editor.runProtectedBridgeTransaction).not.toHaveBeenCalled();
    });

    test('succeeds on real BabelfontModel when findDrawingById returns fresh Drawing wrappers over unchanged backing data', async () => {
        const { font, editor } = createOutlineEditorHarness();

        // Sanity-check that real BabelfontModel returns fresh wrappers over same backing data.
        expect(editor.getCurrentDrawingModel()).not.toBe(
            editor.getCurrentDrawingModel()
        );
        expect(editor.getCurrentDrawingModel().data).toBe(
            editor.getCurrentDrawingModel().data
        );

        const applied = await editor.replaceSelectedPathsInPlace();

        expect(applied).toBe(true);
        expect(editor.runProtectedBridgeTransaction).toHaveBeenCalledTimes(1);
        expect(
            editor.prepareCommittedStructuralOutlineChange
        ).toHaveBeenCalledWith('keyboard', {
            layerTargets: [{ glyphName: 'A', layerId: 'L1' }]
        });
        expect(
            font
                .findGlyph('A')
                .findDrawingById('L1')
                .shapes[0].asPath()
                .nodes.map((n) => ({ x: n.x, y: n.y }))
        ).toEqual([
            { x: 10, y: 20 },
            { x: 310, y: 20 },
            { x: 310, y: 320 },
            { x: 10, y: 320 }
        ]);
    });
});

describe('GlyphCanvas.cutSelectedOverviewGlyphs stale-context and refusal safety', () => {
    const originalFontModel = window.currentFontModel;
    const originalOverview = window.glyphOverviewInstance;
    const originalAlert = window.alert;
    let writeClipboardSpy;
    let reportRefusedEditSpy;
    let currentFontSpy;

    beforeEach(() => {
        window.alert = jest.fn();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(null);
        writeClipboardSpy = jest
            .spyOn(clipboard, 'writeClipboardDocumentAsync')
            .mockResolvedValue(true);
        reportRefusedEditSpy = jest
            .spyOn(editRefusalNotice, 'reportRefusedEdit')
            .mockImplementation(() => true);
    });

    afterEach(() => {
        writeClipboardSpy?.mockRestore();
        reportRefusedEditSpy?.mockRestore();
        currentFontSpy?.mockRestore();
        window.currentFontModel = originalFontModel;
        window.glyphOverviewInstance = originalOverview;
        window.alert = originalAlert;
    });

    function createCanvasHarness(font, selectedNames) {
        window.currentFontModel = font;
        currentFontSpy.mockReturnValue({ fontModel: font });
        window.glyphOverviewInstance = {
            getSelectedGlyphNames: () => selectedNames
        };

        const canvas = Object.create(GlyphCanvas.prototype);
        canvas.writePreparedOverviewGlyphsToClipboard = jest.fn(() => true);
        canvas.rememberClipboardPasteKind = jest.fn();
        return canvas;
    }

    test('aborts on font switch across await writeClipboardDocumentAsync', async () => {
        const fontA = makeFont('Font A');
        const fontB = makeFont('Font B');
        fontA.deleteGlyphs = jest.fn();
        fontB.deleteGlyphs = jest.fn();

        const canvas = createCanvasHarness(fontA, ['A']);

        writeClipboardSpy.mockImplementation(async () => {
            window.currentFontModel = fontB;
            currentFontSpy.mockReturnValue({ fontModel: fontB });
            return true;
        });

        const cut = await canvas.cutSelectedOverviewGlyphs(null);

        expect(cut).toBe(false);
        expect(fontA.deleteGlyphs).not.toHaveBeenCalled();
        expect(fontB.deleteGlyphs).not.toHaveBeenCalled();
    });

    test('only deletes serialized glyphs and never deletes an uncopied sparse glyph that hydrates mid-await', async () => {
        const font = makeFont('Sparse Font');
        let sparseHydrated = false;
        const realFindGlyph = font.findGlyph.bind(font);
        font.findGlyph = (name) => {
            if (name === 'B' && !sparseHydrated) {
                return null;
            }
            return realFindGlyph(name);
        };
        font.deleteGlyphs = jest.fn();

        const canvas = createCanvasHarness(font, ['A', 'B']);

        writeClipboardSpy.mockImplementation(async () => {
            // Simulate sparse glyph B hydrating while clipboard write is awaited.
            sparseHydrated = true;
            return true;
        });

        const cut = await canvas.cutSelectedOverviewGlyphs(null);

        expect(cut).toBe(true);
        expect(font.deleteGlyphs).toHaveBeenCalledTimes(1);
        expect(font.deleteGlyphs).toHaveBeenCalledWith(['A']);
    });

    test('calls reportRefusedEdit when deleteGlyphs throws', async () => {
        const font = makeFont('ReadOnly Font');
        const refusalError = new Error('Editing is disabled in read-only mode');
        font.deleteGlyphs = jest.fn(() => {
            throw refusalError;
        });

        const canvas = createCanvasHarness(font, ['A']);
        const consoleErrorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});

        try {
            const cut = await canvas.cutSelectedOverviewGlyphs(null);

            expect(cut).toBe(false);
            expect(reportRefusedEditSpy).toHaveBeenCalledTimes(1);
            expect(reportRefusedEditSpy).toHaveBeenCalledWith(refusalError);
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });
});
