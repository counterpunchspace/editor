/** PM-22: an edit goes to the glyph, station and font it was made for. */
const { Font } = require('../js/babelfont-model');
const fontManager = require('../js/font-manager').default;
const { GlyphCanvas } = require('../js/glyph-canvas.ts');
const { TextRunEditor } = require('../js/glyph-canvas/textrun');

const triangle = (left) =>
    [
        [left, 0],
        [100, 0],
        [100, 100]
    ].map(([x, y]) => ({ x, y, nodetype: 'Line' }));
const drawingData = (id) => ({
    id,
    width: 500,
    master: { type: 'DefaultForMaster', master: 'm1' },
    shapes: [
        { nodes: triangle(0), closed: true },
        { id: `${id}-c1`, reference: 'base', transform: {} },
        { id: `${id}-c2`, reference: 'base', transform: {} }
    ],
    anchors: [
        { name: 'top', x: 10, y: 10 },
        { name: 'bottom', x: 20, y: 20 }
    ],
    guides: []
});
const makeFont = () =>
    Font.fromData({
        upm: 1000,
        version: [1, 0],
        axes: [],
        instances: [],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: {},
                guides: [],
                metrics: {},
                kerning: {}
            }
        ],
        glyphs: ['A', 'B', 'base'].map((name) => ({
            name,
            exported: true,
            layers: [
                name === 'base'
                    ? {
                          ...drawingData('base1'),
                          shapes: [
                              {
                                  nodes: triangle(50),
                                  closed: true
                              }
                          ]
                      }
                    : drawingData(`${name}1`)
            ]
        })),
        features: { classes: {}, prefixes: {}, features: [] }
    });
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    return { promise, resolve };
};

describe('PM-22 edits after an await', () => {
    const saved = {};
    let opened;
    let canvas;
    let activeGlyph;
    const drawingOf = (name, font = opened.fontModel) =>
        font.findGlyph(name).drawings[0];
    const openFont = (fontModel) => {
        opened = {
            fontModel,
            documentState: { changeVersion: 1 },
            markDirty: jest.fn()
        };
        window.fontManager.openedFonts = new Map([['f', opened]]);
        window.fontManager.currentFontId = 'f';
        window.currentFontModel = fontModel;
        return opened;
    };
    /** What a remote sync does: the same font gets a new model object. */
    const rebuildModel = () => {
        opened.fontModel = makeFont();
        window.currentFontModel = opened.fontModel;
    };

    beforeEach(() => {
        for (const key of [
            'fontManager',
            'cloudPlugin',
            'patchSyncEngine',
            'currentFontModel'
        ])
            saved[key] = window[key];
        window.patchSyncEngine = undefined;
        window.fontManager = fontManager;
        openFont(makeFont());
        activeGlyph = 'A';
        canvas = Object.assign(Object.create(GlyphCanvas.prototype), {
            getCurrentEditingDrawingModel: () => drawingOf(activeGlyph),
            getCurrentGlyphName: () => activeGlyph,
            updatePropertyPanel: jest.fn(),
            render: jest.fn(),
            refreshAfterPropertyPanelEdit: jest.fn(),
            clearTextModeKerningDraft: jest.fn(),
            refreshPropertyPanelForTextModeKerning: jest.fn(),
            finalizeDrawingPropertyPanelMutation: jest.fn(),
            textRunEditor: {
                intrinsicGlyphAdvances: new Map(),
                refreshGlyphAdvanceDeltasLive: jest.fn()
            },
            outlineEditor: {
                selectedAnchors: [],
                selectedComponents: [],
                selectedDrawingId: 'A1',
                performHitDetection: jest.fn(),
                fetchDrawingData: jest.fn().mockResolvedValue(),
                prepareComponentStructuralChange: jest.fn(),
                setSidebearingValue: jest.fn(() => true)
            }
        });
    });
    afterEach(() => {
        fontManager.openedFonts = new Map();
        fontManager.currentFontId = null;
        Object.assign(window, saved);
    });

    describe('metrics key', () => {
        let loaded;
        const keyOf = (name, font = opened.fontModel) =>
            font.findGlyph(name).leftMetricsKey;
        beforeEach(() => {
            loaded = deferred();
            window.cloudPlugin = {
                prepareMetricsKeyInput: () => loaded.promise
            };
        });

        test('is written to its own drawing after the user moved on', async () => {
            const edit = canvas.commitPropertyPanelValue('left', '=base');
            activeGlyph = 'B';
            loaded.resolve(true);
            await edit;
            expect(keyOf('A')).toBe('=base');
            expect(keyOf('B')).toBeFalsy();
        });

        test('is written to the live model after a remote sync rebuilt it', async () => {
            const edit = canvas.commitPropertyPanelValue('left', '=base');
            rebuildModel();
            loaded.resolve(true);
            await edit;
            expect(keyOf('A')).toBe('=base');
        });

        test('is dropped once another font is open', async () => {
            const first = opened;
            const edit = canvas.commitPropertyPanelValue('left', '=base');
            openFont(makeFont());
            loaded.resolve(true);
            await edit;
            expect(keyOf('A')).toBeFalsy();
            expect(keyOf('A', first.fontModel)).toBeFalsy();
        });

        test('holds up a flush until it is written', async () => {
            canvas.textModeKerningWrites = { flush: jest.fn() };
            expect(canvas.flushPendingPropertyEdits()).toBeUndefined();
            canvas.trackPropertyCommit(
                canvas.commitPropertyPanelValue('left', '=base')
            );
            const flush = canvas.flushPendingPropertyEdits();
            loaded.resolve(true);
            await flush;
            expect(keyOf('A')).toBe('=base');
            expect(canvas.flushPendingPropertyEdits()).toBeUndefined();
        });
    });

    describe('while a nudge is being committed', () => {
        let nudge;
        beforeEach(() => {
            nudge = deferred();
            canvas.outlineEditor.isDragCommitInFlight = true;
            canvas.outlineEditor.flushPendingKeyboardPreviewCommit = () =>
                nudge.promise;
        });

        test('a plain sidebearing goes to its own drawing', async () => {
            const width = drawingOf('A').width;
            const edit = canvas.commitPropertyPanelValue('right', '77');
            activeGlyph = 'B';
            nudge.resolve();
            await edit;
            expect(
                canvas.outlineEditor.setSidebearingValue
            ).not.toHaveBeenCalled();
            expect(drawingOf('A').width).not.toBe(width);
            expect(drawingOf('B').width).toBe(500);
        });

        test('an anchor position goes to the anchor it was typed for', async () => {
            canvas.outlineEditor.selectedAnchors = [0];
            const edit = canvas.commitAnchorPositionPropertyPanelValue(
                'x',
                '333'
            );
            canvas.outlineEditor.selectedAnchors = [1];
            activeGlyph = 'B';
            nudge.resolve();
            await edit;
            const xs = (name) => drawingOf(name).anchors.map((a) => a.x);
            expect(xs('A')).toEqual([333, 20]);
            expect(xs('B')).toEqual([10, 20]);
        });

        test('a component offset goes to the component it was typed for', async () => {
            canvas.outlineEditor.selectedComponents = [1];
            const edit = canvas.commitComponentTransformPropertyPanelValue(
                'translateX',
                '44'
            );
            canvas.outlineEditor.selectedComponents = [2];
            activeGlyph = 'B';
            nudge.resolve();
            await edit;
            const offsets = (name) =>
                [1, 2].map(
                    (i) =>
                        drawingOf(name).shapes[i].asComponent().transform
                            .translation?.[0] ?? 0
                );
            expect(offsets('A')).toEqual([44, 0]);
            expect(offsets('B')).toEqual([0, 0]);
        });
    });

    describe('kerning', () => {
        let loaded;
        const context = () => ({
            status: 'ready',
            station: opened.fontModel.stations[0],
            selectedFirstKey: 'A',
            selectedSecondKey: 'B',
            firstGlyphName: 'A',
            secondGlyphName: 'B',
            selectedValue: null,
            hasSelectedValue: false,
            isRTL: false
        });
        let ensure;
        beforeEach(() => {
            loaded = deferred();
            ensure = window.fontManager.ensureSparseHydration;
            window.fontManager.ensureSparseHydration = () => loaded.promise;
            window.patchSyncEngine = {
                listSparseKerningWriteBlockers: () => ['B']
            };
            canvas.textModeKerningWrites = {
                push: jest.fn(),
                flush: jest.fn(),
                pendingValue: () => null
            };
        });
        afterEach(() => (window.fontManager.ensureSparseHydration = ensure));

        test('a typed value goes to the live station after a rebuild', async () => {
            const edit = canvas.commitTextModeKerningValue('-40', context());
            rebuildModel();
            loaded.resolve();
            await edit;
            const [, write] = canvas.textModeKerningWrites.push.mock.calls[0];
            expect(write.value).toBe(-40);
            expect(write.context.station.parent()).toBe(opened.fontModel);
        });

        test('a typed value is dropped once another font is open', async () => {
            const edit = canvas.commitTextModeKerningValue('-40', context());
            openFont(makeFont());
            loaded.resolve();
            await edit;
            expect(canvas.textModeKerningWrites.push).not.toHaveBeenCalled();
        });

        test('a nudge stops once the caret is at another pair', async () => {
            let current = context();
            canvas.getCurrentTextModeKerningContext = () => current;
            const edit = canvas.nudgeTextModeKerningValue(10);
            current = { ...context(), firstGlyphName: 'base' };
            loaded.resolve();
            await edit;
            expect(canvas.textModeKerningWrites.push).not.toHaveBeenCalled();
        });
    });

    describe('Manage Languages', () => {
        let dialog;
        let ready;
        const names = (font) => font.glyphs.map((glyph) => glyph.name);
        const languages = require('../js/skills/languages-model');
        const { glyphDataIndex } = require('../js/glyph-data');
        beforeEach(() => {
            ready = deferred();
            jest.spyOn(glyphDataIndex, 'ensureReady').mockReturnValue(
                ready.promise
            );
            jest.spyOn(console, 'error').mockImplementation(() => {});
            jest.spyOn(languages, 'computeLanguagesPlan').mockReturnValue({
                renames: new Map(),
                nextHints: {},
                requiredCodepoints: [],
                extraGlyphNames: ['added']
            });
            require('../js/manage-languages-dialog');
            dialog = Object.assign(window.manageLanguagesDialog, {
                catalog: { langs: {} },
                state: {
                    picks: { latin: [], cyrillic: [], greek: [], arabic: [] },
                    compositionOutput: 'components'
                },
                render: jest.fn(),
                close: jest.fn()
            });
        });
        afterEach(() => jest.restoreAllMocks());

        test('adds glyphs to the live model after a rebuild', async () => {
            const apply = dialog.apply();
            rebuildModel();
            ready.resolve();
            await apply;
            expect(names(opened.fontModel)).toContain('added');
        });

        test('adds nothing once another font is open', async () => {
            const first = opened.fontModel;
            const apply = dialog.apply();
            openFont(makeFont());
            ready.resolve();
            await apply;
            expect(names(first)).not.toContain('added');
            expect(names(opened.fontModel)).not.toContain('added');
            expect(dialog.close).not.toHaveBeenCalled();
        });
    });

    describe('text', () => {
        let editor;
        beforeEach(() => {
            editor = new TextRunEditor(
                { getHarfBuzzFeatures: () => null },
                { variationSettings: {} }
            );
            editor.saveTextBufferToFont = jest.fn();
        });

        test('typed in one font is not saved to the next', () => {
            jest.useFakeTimers();
            try {
                editor.textBuffer = 'one';
                editor.saveTextBuffer();
                jest.advanceTimersByTime(1000);
                expect(editor.saveTextBufferToFont).toHaveBeenCalledTimes(1);
                editor.saveTextBuffer();
                openFont(makeFont());
                jest.advanceTimersByTime(1000);
                expect(editor.saveTextBufferToFont).toHaveBeenCalledTimes(1);
            } finally {
                jest.useRealTimers();
            }
        });

        test('cut deletes only what it copied', async () => {
            const copied = deferred();
            editor.textBuffer = 'abcdef';
            editor.selectionStart = 0;
            editor.selectionEnd = 2;
            editor.copySelection = () => copied.promise;
            editor.deleteSelectedTextRange = jest.fn();
            const cut = editor.cutSelection();
            editor.selectionEnd = 5;
            copied.resolve();
            await cut;
            expect(editor.deleteSelectedTextRange).not.toHaveBeenCalled();
        });
    });
});
