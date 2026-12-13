const fontManager = require('../js/font-manager').default;
const { Font } = require('../js/babelfont-model');
const { OutlineEditor } = require('../js/glyph-canvas/outline-editor');

function makeFontWithOvershootPoint() {
    return Font.fromData({
        upm: 1000,
        version: [1, 0],
        axes: [],
        cross_axis_mappings: [],
        instances: [],
        masters: [
            {
                name: { dflt: 'Regular' },
                id: 'M0',
                location: {},
                guides: [],
                metrics: {
                    XHeight: 500,
                    CapHeight: 700,
                    Ascender: 800,
                    Descender: -200
                },
                kerning: new Map()
            }
        ],
        glyphs: [
            {
                name: 'O',
                category: 'Base',
                exported: true,
                codepoints: [79],
                layers: [
                    {
                        width: 600,
                        id: 'L0',
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [
                            {
                                nodes: [
                                    { x: 300, y: -6, nodetype: 'Line' },
                                    { x: 500, y: 250, nodetype: 'Line' },
                                    { x: 300, y: 506, nodetype: 'Line' },
                                    { x: 100, y: 250, nodetype: 'Line' }
                                ],
                                closed: true
                            }
                        ],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        note: '',
        date: new Date('2020-01-01T00:00:00.000Z'),
        names: { family_name: { dflt: 'Overshoot Test' } },
        features: { classes: {}, prefixes: {}, features: [] }
    });
}

function createHarness() {
    const font = makeFontWithOvershootPoint();
    const glyph = font.findGlyph('O');
    const drawing = glyph.drawings[0];

    const bridge = {
        beginTransaction: jest.fn(),
        endTransaction: jest.fn(),
        abortTransaction: jest.fn(),
        recordChange: jest.fn()
    };

    window.currentFontModel = font;
    window.patchSyncEngine = bridge;

    const canvas = document.createElement('canvas');
    canvas.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        width: 800,
        height: 600,
        right: 800,
        bottom: 600
    });

    const glyphCanvas = {
        canvas,
        ctx: null,
        viewportManager: {
            scale: 1,
            panX: 0,
            panY: 0,
            getScale: () => 1,
            getPan: () => ({ x: 0, y: 0 }),
            screenToGlyph: (sx, sy) => ({ x: sx, y: -sy })
        },
        mouseX: 0,
        mouseY: 0,
        lastMouseX: 0,
        lastMouseY: 0,
        render: jest.fn(),
        updatePropertyPanel: jest.fn(),
        getCurrentGlyphName: () => 'O',
        getCurrentEditingDrawingModel: () => drawing,
        getCurrentGlyphModel: () => glyph,
        getCurrentStationId: () => 'M0',
        getSortedDrawings: () => [drawing],
        getActiveGlyphOffset: () => ({ x: 0, y: 0 }),
        scheduleCompile: jest.fn(),
        markDrawingDirty: jest.fn()
    };

    const currentFontSpy = jest
        .spyOn(fontManager, 'currentFont', 'get')
        .mockReturnValue({
            fontModel: font,
            compileEditingFont: jest.fn().mockResolvedValue(undefined)
        });

    const editor = new OutlineEditor(glyphCanvas);
    editor.canvas = canvas;
    editor.active = true;
    editor.selectedDrawingId = 'L0';
    editor.drawingData = drawing.toJSON();
    editor.getCurrentDrawingDataFromStack = () => editor.drawingData;
    editor.transformMouseToComponentSpace = () => ({
        glyphX: glyphCanvas.mouseX,
        glyphY: -glyphCanvas.mouseY
    });
    editor.transformMouseToRootSpace = () => ({
        glyphX: glyphCanvas.mouseX,
        glyphY: -glyphCanvas.mouseY
    });

    return {
        editor,
        glyphCanvas,
        bridge,
        drawing,
        cleanup() {
            currentFontSpy.mockRestore();
            delete window.currentFontModel;
            delete window.patchSyncEngine;
        }
    };
}

describe('OutlineEditor.seedDragBaseline (PM-45 / PM-46)', () => {
    test('PM-45: quick single-frame drag after mousedown moves node by full delta', () => {
        const harness = createHarness();
        try {
            const { editor } = harness;
            editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            editor.isDraggingPoint = true;
            editor.beginPointerDragTransaction(
                new MouseEvent('mousedown', { clientX: 300, clientY: 6 }),
                {
                    dragType: 'point',
                    label: 'Move points',
                    compileChangeSource: 'drag-outline',
                    preDragDesc: null
                }
            );

            // Seed baseline from mousedown (clientY: 6 -> glyphY: -6)
            editor.seedDragBaseline({ clientX: 300, clientY: 6 });
            expect(editor.lastGlyphX).toBe(300);
            expect(editor.lastGlyphY).toBe(-6);

            // Single coalesced mousemove frame shifts pointer by (+40, -50) in glyph space
            editor.onMouseMove(
                new MouseEvent('mousemove', { clientX: 340, clientY: 56 })
            );

            const movedNode = editor.drawingData.shapes[0].nodes[0];
            expect(movedNode.x).toBe(340);
            expect(movedNode.y).toBe(-56);
        } finally {
            harness.cleanup();
        }
    });

    test('PM-46: zero-movement click on an overshoot point near baseline does not snap or commit', async () => {
        const harness = createHarness();
        try {
            const { editor, glyphCanvas, bridge } = harness;
            editor.selectedPoints = [{ contourIndex: 0, nodeIndex: 0 }];
            editor.isDraggingPoint = true;
            editor.beginPointerDragTransaction(
                new MouseEvent('mousedown', { clientX: 300, clientY: 6 }),
                {
                    dragType: 'point',
                    label: 'Move points',
                    compileChangeSource: 'drag-outline',
                    preDragDesc: null
                }
            );
            glyphCanvas.render.mockClear();

            // Pure baseline seed on mousedown — must NOT snap y=-6 to baseline y=0
            editor.seedDragBaseline({ clientX: 300, clientY: 6 });

            expect(editor.drawingData.shapes[0].nodes[0]).toEqual({
                x: 300,
                y: -6,
                nodetype: 'Line'
            });
            expect(editor._hasMoved).toBe(false);
            expect(glyphCanvas.render).not.toHaveBeenCalled();

            // Mouseup with no intervening mousemove must abort without committing
            await editor.onMouseUp(
                new MouseEvent('mouseup', { clientX: 300, clientY: 6 })
            );

            expect(editor.drawingData.shapes[0].nodes[0]).toEqual({
                x: 300,
                y: -6,
                nodetype: 'Line'
            });
            expect(harness.drawing.shapes[0].asPath().nodes[0].y).toBe(-6);
            expect(bridge.recordChange).not.toHaveBeenCalled();
        } finally {
            harness.cleanup();
        }
    });
});
