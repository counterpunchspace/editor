/**
 * Cycle 52 Wave 3 regression tests:
 * 1. Same-domain preview conflict detection (`previewEditConflicts` compares
 *    logical `modelExpected` against logical `previewEditModelDrawing()`, so
 *    compile-baked `currentDrawingData` with `__preferExactComponentTransforms`
 *    never triggers a false-positive `preview-edit-lost` conflict).
 * 2. Saving / syncing non-shape edits (anchor nudge, etc.) on a drawing loaded
 *    from `toCompileJSON()` (`__preferExactComponentTransforms === true`) never
 *    leaks compile-baked component transforms into resting `RustDoc` / `Y.Doc`
 *    storage and never double-bakes on subsequent `toCompileJSON()`.
 */
const { Font } = require('../js/babelfont-model');
const fontManager = require('../js/font-manager').default;
const { drawingFingerprint } = require('../js/collab-trace');
const {
    getCollabIntegrityEvents
} = require('../js/cloud-collab-integrity-debug');

function makeTransform(tx = 0, ty = 0) {
    return {
        translation: [tx, ty],
        scale: [1, 1],
        rotation: 0,
        skew: [0, 0],
        tCenter: [0, 0],
        order: 'RestOfTheWorld'
    };
}

function makeAutoComponent(reference, tx = 0, ty = 0) {
    return {
        reference,
        transform: makeTransform(tx, ty),
        format_specific: {
            'com.schriftgestalt.Glyphs.alignment': 1
        }
    };
}

function getTx(shape) {
    const comp = shape?.Component ?? shape;
    if (Array.isArray(comp?.transform)) {
        return Number(comp.transform[4]) || 0;
    }
    return Number(comp?.transform?.translation?.[0]) || 0;
}

function createCompositeFontData() {
    return {
        upm: 1000,
        version: [1, 0],
        axes: [],
        instances: [],
        masters: [
            {
                id: 'M1',
                name: { en: 'Regular' },
                location: {},
                guides: [],
                metrics: {},
                kerning: {}
            }
        ],
        glyphs: [
            {
                name: 'a',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                nodes: [
                                    { x: 50, y: 0, type: 'l' },
                                    { x: 450, y: 0, type: 'l' },
                                    { x: 450, y: 500, type: 'l' },
                                    { x: 50, y: 500, type: 'l' }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [{ name: 'top', x: 250, y: 500 }],
                        guides: []
                    }
                ]
            },
            {
                name: 'dieresiscomb',
                category: 'Mark',
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        width: 0,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            {
                                nodes: [
                                    { x: -100, y: 550, type: 'l' },
                                    { x: 100, y: 550, type: 'l' },
                                    { x: 100, y: 650, type: 'l' },
                                    { x: -100, y: 650, type: 'l' }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [{ name: '_top', x: 0, y: 550 }],
                        guides: []
                    }
                ]
            },
            {
                name: 'adieresis',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'M1',
                        width: 515,
                        master: { type: 'DefaultForMaster', master: 'M1' },
                        shapes: [
                            makeAutoComponent('a', 0, 0),
                            makeAutoComponent('dieresiscomb', 250, -50)
                        ],
                        anchors: [{ name: 'top', x: 260, y: 540 }],
                        guides: []
                    }
                ]
            }
        ],
        names: { family_name: { en: 'Wave 3 Bake Test' } },
        note: '',
        date: '2026-12-24',
        features: {},
        first_kern_groups: {},
        second_kern_groups: {},
        custom_ot_values: {},
        variation_sequences: [],
        format_specific: {}
    };
}

describe('Cycle 52 Wave 3: same-domain previewEditConflicts & compile-baked shape leak prevention', () => {
    let GlyphCanvas;
    let canvas;
    let currentFont;
    let currentFontSpy;
    let originalPatchSyncEngine;
    let originalChangeBridge;

    beforeAll(() => {
        ({ GlyphCanvas } = require('../js/glyph-canvas'));
    });

    beforeEach(() => {
        originalPatchSyncEngine = window.patchSyncEngine;
        originalChangeBridge = window.changeBridge;
        document.body.innerHTML = '';

        const babelfontData = createCompositeFontData();
        const fontModel = Font.fromData(babelfontData);
        const adieresisDrawing = fontModel
            .findGlyph('adieresis')
            .findDrawingById('M1');
        adieresisDrawing.leftMetricsKey = '==+15';
        adieresisDrawing.rebuildAutomaticComposition();

        currentFont = {
            fontModel,
            babelfontData,
            isDirty: false,
            setDirty: jest.fn(() => {
                currentFont.isDirty = true;
            }),
            getVariationSettings: () => ({}),
            markDirty: jest.fn()
        };

        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(currentFont);

        document.body.innerHTML = '<div id="test-container"></div>';
        canvas = new GlyphCanvas('test-container');
        canvas.currentGlyphName = 'adieresis';
        canvas.getCurrentGlyphName = () => 'adieresis';
        canvas.updatePropertyPanel = jest.fn();
        canvas.render = jest.fn();

        const editor = canvas.outlineEditor;
        editor.currentGlyphName = 'adieresis';
        editor.active = true;
        editor.selectedDrawingId = 'M1';
        expect(editor.refreshSelectedDrawingFromModel()).toBe(true);
    });

    afterEach(() => {
        canvas?.outlineEditor?.keyboardPreviewEditFunnel?.reset();
        canvas?.destroy();
        canvas = null;
        currentFontSpy?.mockRestore();
        jest.restoreAllMocks();
        window.patchSyncEngine = originalPatchSyncEngine;
        window.changeBridge = originalChangeBridge;
        document.body.innerHTML = '';
    });

    test('previewEditConflicts compares logical modelExpected against logical model drawing (no false positive on compile-baked working copy)', () => {
        const editor = canvas.outlineEditor;
        const modelDrawing = () =>
            currentFont.fontModel.findGlyph('adieresis').findDrawingById('M1');

        const workingCopy = editor.getCurrentDrawingDataFromStack();
        expect(workingCopy.__preferExactComponentTransforms).toBe(true);
        // Resting model is unbaked (0); compile-baked working copy has +15.
        expect(getTx(modelDrawing().toJSON().shapes[0])).toBe(0);
        expect(getTx(modelDrawing().toCompileJSON().shapes[0])).toBe(15);
        expect(getTx(workingCopy.shapes[0])).toBe(15);

        editor.selectedAnchors = [0];
        editor.selectedPoints = [];
        editor.selectedComponents = [];

        editor.capturePreviewEditBaseline();
        const guard = editor.keyboardPreviewCommitState.guard;
        expect(guard).toBeTruthy();

        // Simulate anchor nudge (+10 in X) on working copy + live model update.
        workingCopy.anchors[0].x += 10;
        modelDrawing().anchors[0].x += 10;
        editor.notePreviewEditApplied();

        // Editor working copy is compile-baked, while model is logical:
        // their fingerprints differ, yet modelExpected matches the logical model.
        expect(guard.modelExpected).toBe(drawingFingerprint(modelDrawing()));
        expect(guard.editorExpected).not.toBe(guard.modelExpected);
        expect(editor.previewEditConflicts(guard)).toBe(false);

        // If an external edit mutates the model drawing behind the preview,
        // previewEditConflicts MUST still return true.
        modelDrawing().anchors[0].y = 600;
        expect(editor.previewEditConflicts(guard)).toBe(true);
    });

    test('saving and syncing an anchor nudge persists top.x === 270 without leaking compile-baked +15 into resting storage or double-baking to +30', async () => {
        const editor = canvas.outlineEditor;
        const modelDrawing = () =>
            currentFont.fontModel.findGlyph('adieresis').findDrawingById('M1');
        const eventsBefore = getCollabIntegrityEvents().length;

        const workingCopy = editor.getCurrentDrawingDataFromStack();
        expect(workingCopy.__preferExactComponentTransforms).toBe(true);
        expect(getTx(workingCopy.shapes[0])).toBe(15);

        editor.selectedAnchors = [0];
        editor.selectedPoints = [];
        editor.selectedComponents = [];

        // Nudge anchor `top` from x=260 to x=270.
        workingCopy.anchors[0].x = 270;

        // 1. Sync working copy to model (used by drag/recomposition/Yjs paths).
        editor.syncWorkingDrawingDataToModel(workingCopy, modelDrawing(), {
            invalidateShapeCache: true
        });
        expect(modelDrawing().toJSON().anchors[0].x).toBe(270);
        expect(getTx(modelDrawing().toJSON().shapes[0])).toBe(0);
        expect(getTx(modelDrawing().toCompileJSON().shapes[0])).toBe(15);

        // 2. Save drawing data (used by commitPendingKeyboardPreviewCommit).
        const saved = await editor.saveDrawingData('keyboard-anchor', null, {
            suppressCompile: true,
            skipDirtyIndicator: true
        });
        expect(saved).toBeTruthy();

        // Resting model & stored babelfontData keep top.x === 270 and unbaked tx === 0.
        const restingJson = modelDrawing().toJSON();
        expect(restingJson.anchors[0].x).toBe(270);
        expect(getTx(restingJson.shapes[0])).toBe(0);

        const storedLayer = currentFont.babelfontData.glyphs
            .find((g) => g.name === 'adieresis')
            .layers.find((l) => l.id === 'M1');
        expect(storedLayer.anchors[0].x).toBe(270);
        expect(getTx(storedLayer.shapes[0])).toBe(0);

        // Subsequent toCompileJSON() bakes +15 once (NOT double-baked to +30).
        const recompiled = modelDrawing().toCompileJSON();
        expect(getTx(recompiled.shapes[0])).toBe(15);

        // No preview-edit-lost events recorded.
        const lostEvents = getCollabIntegrityEvents()
            .slice(eventsBefore)
            .filter((event) => event.type === 'preview-edit-lost');
        expect(lostEvents).toEqual([]);
    });
});
