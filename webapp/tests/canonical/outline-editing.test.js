/**
 * Outline Editing — Canonical Tests
 *
 * These tests lock down APP.md § Editing Existing Outlines:
 *
 *   - Shift-constrained dragging of smooth off-curve triplets
 *   - Alt-constrained dragging of smooth on-curve points
 *   - Alt-constrained dragging of non-smooth off-curve points
 *   - One-sided smooth eligibility, alignment, and delete-to-line behavior
 *   - Cmd-cut opening/splitting paths and clearing smoothness on duplicated cut nodes
 *   - Cmd drawing taking priority over add-point insertion while path drawing can continue
 *   - Connecting open-path endpoints by cmd drawing or endpoint dragging
 *   - Neighbor-glyph snap candidates always participating in snapping,
 *     ordered by distance from the dragged node's original position
 */

const { Font } = require('../../js/babelfont-model');
const fontManager = require('../../js/font-manager').default;

function activateEditableDrawing(canvas, drawingData) {
    canvas.outlineEditor.active = true;
    canvas.outlineEditor.currentGlyphName = 'A';
    canvas.outlineEditor.selectedDrawingId = 'layer-1';
    canvas.outlineEditor.glyphStack = 'A@layer-1';
    canvas.outlineEditor.drawingData = {
        id: 'layer-1',
        width: 520,
        shapes: [],
        anchors: [],
        guides: [],
        ...drawingData
    };
}

function makeOpenTripletDrawing({ smooth = true } = {}) {
    return {
        width: 520,
        shapes: [
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 20, y: 20, nodetype: 'OffCurve', smooth: false },
                    { x: 40, y: 60, nodetype: 'OffCurve', smooth: false },
                    { x: 60, y: 60, nodetype: 'Curve', smooth },
                    { x: 80, y: 60, nodetype: 'OffCurve', smooth: false },
                    { x: 100, y: 20, nodetype: 'OffCurve', smooth: false },
                    { x: 120, y: 0, nodetype: 'Curve', smooth: false }
                ],
                closed: false
            }
        ],
        anchors: [],
        guides: []
    };
}

function makeEligibleToggleDrawing() {
    return {
        width: 520,
        shapes: [
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 20, y: 20, nodetype: 'OffCurve', smooth: false },
                    { x: 40, y: 60, nodetype: 'OffCurve', smooth: false },
                    { x: 60, y: 60, nodetype: 'Curve', smooth: false },
                    { x: 80, y: 40, nodetype: 'OffCurve', smooth: false },
                    { x: 100, y: 20, nodetype: 'OffCurve', smooth: false },
                    { x: 120, y: 0, nodetype: 'Curve', smooth: false }
                ],
                closed: false
            }
        ],
        anchors: [],
        guides: []
    };
}

function makeNearAxisSnapToggleDrawing() {
    return {
        width: 520,
        shapes: [
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 20, y: 20, nodetype: 'OffCurve', smooth: false },
                    { x: 40, y: 57, nodetype: 'OffCurve', smooth: false },
                    { x: 60, y: 60, nodetype: 'Curve', smooth: false },
                    { x: 80, y: 57, nodetype: 'OffCurve', smooth: false },
                    { x: 100, y: 20, nodetype: 'OffCurve', smooth: false },
                    { x: 120, y: 0, nodetype: 'Curve', smooth: false }
                ],
                closed: false
            }
        ],
        anchors: [],
        guides: []
    };
}

function makeOneSidedCurveDrawing() {
    return {
        width: 520,
        shapes: [
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 20, y: 20, nodetype: 'OffCurve', smooth: false },
                    { x: 40, y: 40, nodetype: 'OffCurve', smooth: false },
                    { x: 60, y: 60, nodetype: 'Curve', smooth: false },
                    { x: 120, y: 60, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ],
        anchors: [],
        guides: []
    };
}

function makeSinglePathFont(nodes, closed = false) {
    return Font.fromData({
        upm: 1000,
        version: [1, 0],
        axes: [],
        instances: [],
        masters: [
            {
                id: 'master-1',
                name: { en: 'Regular' },
                location: {},
                guides: [],
                metrics: {},
                kerning: new Map()
            }
        ],
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'layer-1',
                        width: 500,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-1'
                        },
                        shapes: [{ nodes, closed }],
                        anchors: [],
                        guides: []
                    }
                ]
            }
        ],
        names: { family_name: { en: 'Outline Editing Canonical' } },
        note: '',
        date: '2026-03-31',
        features: {},
        first_kern_groups: {},
        second_kern_groups: {},
        custom_ot_values: [],
        variation_sequences: [],
        format_specific: {}
    });
}

function makeFontWithShapes(shapes, anchors = []) {
    return Font.fromData({
        upm: 1000,
        version: [1, 0],
        axes: [],
        instances: [],
        masters: [
            {
                id: 'master-1',
                name: { en: 'Regular' },
                location: {},
                guides: [],
                metrics: {},
                kerning: new Map()
            }
        ],
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                exported: true,
                layers: [
                    {
                        id: 'layer-1',
                        width: 500,
                        master: {
                            type: 'DefaultForMaster',
                            master: 'master-1'
                        },
                        shapes,
                        anchors,
                        guides: []
                    }
                ]
            }
        ],
        names: { family_name: { en: 'Outline Editing Canonical' } },
        note: '',
        date: '2026-04-01',
        features: {},
        first_kern_groups: {},
        second_kern_groups: {},
        custom_ot_values: [],
        variation_sequences: [],
        format_specific: {}
    });
}

function bindActiveGlyphModel(canvas, font) {
    const glyph = font.findGlyph('A');
    const drawing = glyph.findDrawingById('layer-1');
    const drawingSpy = jest
        .spyOn(canvas.outlineEditor, 'getCurrentDrawingModel')
        .mockReturnValue(drawing);
    const glyphSpy = jest
        .spyOn(canvas.outlineEditor, 'getCurrentGlyphModel')
        .mockReturnValue(glyph);

    return {
        glyph,
        drawing,
        restore() {
            drawingSpy.mockRestore();
            glyphSpy.mockRestore();
        }
    };
}

describe('Outline Editing canonical behavior', () => {
    let canvas;
    let currentFontSpy;

    beforeEach(() => {
        document.body.innerHTML = '<div id="test-container"></div>';
        localStorage.setItem('editorNodeSnapping', 'true');
        canvas = new GlyphCanvas('test-container');
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(null);
        window.changeBridge = null;
        window.currentFontModel = null;
    });

    afterEach(() => {
        currentFontSpy.mockRestore();
        window.changeBridge = null;
        window.currentFontModel = null;
        canvas.destroy();
    });

    test('shift-constrained smooth off-curve dragging snaps the triplet to horizontal or vertical around the anchor', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(
                canvas,
                makeOpenTripletDrawing({ smooth: true })
            );
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 4
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 80, glyphY: 60 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: true,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: true,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            // Pointer closer to horizontal from anchor (60, 60): dx=50, dy=40
            pointer = { glyphX: 110, glyphY: 100 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: true,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[4].x).toBe(110);
            expect(nodes[4].y).toBe(60);
            expect(nodes[2].y).toBeCloseTo(60, 6);

            // Pointer closer to vertical from anchor (60, 60): dx=10, dy=50
            pointer = { glyphX: 70, glyphY: 110 };
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: true,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            expect(nodes[4].x).toBe(60);
            expect(nodes[4].y).toBe(110);
            expect(nodes[2].x).toBeCloseTo(60, 6);
            expect(nodes[2].y).toBeCloseTo(40, 6);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('alt-constrained smooth off-curve dragging locks handle direction, clamps at anchor, and restores on mid-drag re-press', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(
                canvas,
                makeOpenTripletDrawing({ smooth: true })
            );
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 4
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 80, glyphY: 60 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            // Drag diagonally with Alt held: stays on original horizontal ray
            pointer = { glyphX: 100, glyphY: 95 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[4].x).toBeCloseTo(100, 6);
            expect(nodes[4].y).toBeCloseTo(60, 6);
            expect(nodes[2].x).toBeCloseTo(40, 6);
            expect(nodes[2].y).toBeCloseTo(60, 6);

            // Drag past the anchor (60, 60) with Alt held: clamps at anchor
            // without flipping the opposite handle.
            pointer = { glyphX: 20, glyphY: 95 };
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            expect(nodes[4].x).toBeCloseTo(60, 6);
            expect(nodes[4].y).toBeCloseTo(60, 6);
            expect(nodes[2].x).toBeCloseTo(40, 6);
            expect(nodes[2].y).toBeCloseTo(60, 6);

            // Release Alt: rotates freely and opposite handle follows.
            pointer = { glyphX: 80, glyphY: 100 };
            canvas.outlineEditor.setAltKeyPressed(false);
            canvas.outlineEditor.onMouseMove({
                clientX: 14,
                clientY: 24,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            expect(nodes[4].y).toBeGreaterThan(60);
            expect(nodes[2].y).toBeLessThan(60);

            // Re-press Alt mid-drag: snaps both handles back to original ray.
            canvas.outlineEditor.setAltKeyPressed(true);
            expect(nodes[4].y).toBeCloseTo(60, 6);
            expect(nodes[2].x).toBeCloseTo(40, 6);
            expect(nodes[2].y).toBeCloseTo(60, 6);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('multi-point arrow nudge realigns opposite smooth handles', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(
                canvas,
                makeOpenTripletDrawing({ smooth: true })
            );
            // Select the right handle of the smooth triplet + an unrelated handle
            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 1 },
                { contourIndex: 0, nodeIndex: 4 }
            ];

            canvas.outlineEditor.moveSelectedPoints(0, 20, false);

            const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            // node 4 moved from (80, 60) to (80, 80); anchor is (60, 60);
            // opposite handle node 2 must realign along (-20, -20).
            expect(nodes[4]).toMatchObject({ x: 80, y: 80 });
            const dxIn = nodes[3].x - nodes[2].x;
            const dyIn = nodes[3].y - nodes[2].y;
            const dxOut = nodes[4].x - nodes[3].x;
            const dyOut = nodes[4].y - nodes[3].y;
            expect(dxIn * dyOut - dyIn * dxOut).toBeCloseTo(0, 4);
            expect(nodes[2].y).toBeLessThan(60);
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('Enter key toggles smooth state on selected on-curve nodes', async () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(
                canvas,
                makeOpenTripletDrawing({ smooth: false })
            );
            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 3 }
            ];

            const preventDefault = jest.fn();
            await canvas.outlineEditor.onKeyDown({
                key: 'Enter',
                code: 'Enter',
                metaKey: false,
                ctrlKey: false,
                altKey: false,
                shiftKey: false,
                repeat: false,
                preventDefault
            });

            expect(preventDefault).toHaveBeenCalled();
            expect(
                canvas.outlineEditor.drawingData.shapes[0].nodes[3].smooth
            ).toBe(true);

            await canvas.outlineEditor.onKeyDown({
                key: 'Enter',
                code: 'Enter',
                metaKey: false,
                ctrlKey: false,
                altKey: false,
                shiftKey: false,
                repeat: false,
                preventDefault
            });
            expect(
                canvas.outlineEditor.drawingData.shapes[0].nodes[3].smooth
            ).toBe(false);
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('pressing Shift mid-drag on an off-curve handle snaps it to H/V immediately', () => {
        localStorage.setItem('editorNodeSnapping', 'false');
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(
                canvas,
                makeOpenTripletDrawing({ smooth: true })
            );
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 4
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 80, glyphY: 60 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            // Drag diagonally without Shift: handle rotates off-axis
            pointer = { glyphX: 70, glyphY: 110 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[4].x).toBe(70);
            expect(nodes[4].y).toBe(110);

            // Press Shift mid-drag without moving mouse: snaps to vertical from anchor (60, 60)
            canvas.outlineEditor.setShiftKeyPressed(true);
            expect(nodes[4].x).toBe(60);
            expect(nodes[4].y).toBe(110);
            expect(nodes[2].x).toBeCloseTo(60, 6);
            expect(nodes[2].y).toBeCloseTo(40, 6);

            // Release Shift mid-drag: returns to pointer position
            canvas.outlineEditor.setShiftKeyPressed(false);
            expect(nodes[4].x).toBe(70);
            expect(nodes[4].y).toBe(110);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('bounding-box resize supports Shift (proportional) and Alt (from center)', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(canvas, {
                width: 520,
                shapes: [
                    {
                        nodes: [
                            { x: 100, y: 100, nodetype: 'Line', smooth: false },
                            { x: 300, y: 100, nodetype: 'Line', smooth: false },
                            { x: 300, y: 200, nodetype: 'Line', smooth: false },
                            { x: 100, y: 200, nodetype: 'Line', smooth: false }
                        ],
                        closed: true
                    }
                ],
                anchors: [],
                guides: []
            });
            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 0 },
                { contourIndex: 0, nodeIndex: 1 },
                { contourIndex: 0, nodeIndex: 2 },
                { contourIndex: 0, nodeIndex: 3 }
            ];
            const topRightHandle = canvas.outlineEditor
                .getVisibleSelectionResizeHandles()
                .find((h) => h.xRole === 1 && h.yRole === 1);
            expect(topRightHandle).toBeDefined();
            canvas.outlineEditor.hoveredResizeHandle = topRightHandle;

            const offsetX = topRightHandle.x - topRightHandle.actualX;
            const offsetY = topRightHandle.y - topRightHandle.actualY;
            let pointer = {
                glyphX: 300 + offsetX,
                glyphY: 200 + offsetY
            };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            // Shift: drag corner to (500, 220) -> scaleX=2.0 dominates -> uniform 2x
            pointer = { glyphX: 500 + offsetX, glyphY: 220 + offsetY };
            canvas.outlineEditor.onMouseMove({
                clientX: 20,
                clientY: 30,
                shiftKey: true,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[0]).toMatchObject({ x: 100, y: 100 });
            expect(nodes[2].x).toBeCloseTo(500, 5);
            expect(nodes[2].y).toBeCloseTo(300, 5);

            // Alt (from center (200, 150)): drag corner to (400, 250) -> 2x around center
            pointer = { glyphX: 400 + offsetX, glyphY: 250 + offsetY };
            canvas.outlineEditor.onMouseMove({
                clientX: 25,
                clientY: 35,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            expect(nodes[0].x).toBeCloseTo(0, 5);
            expect(nodes[0].y).toBeCloseTo(50, 5);
            expect(nodes[2].x).toBeCloseTo(400, 5);
            expect(nodes[2].y).toBeCloseTo(250, 5);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('Alt+drag on a full contour duplicates it and offsets the duplicate in linked drawings', async () => {
        localStorage.setItem('editorNodeSnapping', 'false');
        const font = new Font({
            upm: 1000,
            axes: [
                {
                    name: { en: 'Weight' },
                    tag: 'wght',
                    min: 100,
                    default: 400,
                    max: 900
                }
            ],
            masters: [
                {
                    id: 'm1',
                    name: { en: 'Regular' },
                    location: { wght: 400 },
                    metrics: {}
                },
                {
                    id: 'm2',
                    name: { en: 'Bold' },
                    location: { wght: 700 },
                    metrics: {}
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'layer-1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: [
                                {
                                    nodes: [
                                        {
                                            x: 0,
                                            y: 0,
                                            nodetype: 'Line',
                                            smooth: false
                                        },
                                        {
                                            x: 100,
                                            y: 0,
                                            nodetype: 'Line',
                                            smooth: false
                                        },
                                        {
                                            x: 100,
                                            y: 100,
                                            nodetype: 'Line',
                                            smooth: false
                                        },
                                        {
                                            x: 0,
                                            y: 100,
                                            nodetype: 'Line',
                                            smooth: false
                                        }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            master: { type: 'DefaultForMaster', master: 'm2' },
                            width: 550,
                            shapes: [
                                {
                                    nodes: [
                                        {
                                            x: 10,
                                            y: 0,
                                            nodetype: 'Line',
                                            smooth: false
                                        },
                                        {
                                            x: 140,
                                            y: 0,
                                            nodetype: 'Line',
                                            smooth: false
                                        },
                                        {
                                            x: 140,
                                            y: 120,
                                            nodetype: 'Line',
                                            smooth: false
                                        },
                                        {
                                            x: 10,
                                            y: 120,
                                            nodetype: 'Line',
                                            smooth: false
                                        }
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
            names: { family_name: { en: 'Alt Duplicate Test' } }
        });
        window.currentFontModel = font;
        const bound = bindActiveGlyphModel(canvas, font);
        const drawing1 = bound.drawing;
        const drawing2 = bound.glyph.findDrawingById('layer-2');
        const linkedSpy = jest
            .spyOn(drawing1, '_getLinkedDrawings')
            .mockReturnValue([drawing2]);
        const commitSpy = jest
            .spyOn(canvas.outlineEditor, 'commitStructuralOutlineChange')
            .mockImplementation(() => undefined);
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(canvas, drawing1.toJSON());
            // Select all nodes of contour 0
            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 0 },
                { contourIndex: 0, nodeIndex: 1 },
                { contourIndex: 0, nodeIndex: 2 },
                { contourIndex: 0, nodeIndex: 3 }
            ];
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 0
            };

            let pointer = { glyphX: 0, glyphY: 0 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            await canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            // Plain Alt+click without moving must not duplicate yet
            expect(canvas.outlineEditor.drawingData.shapes).toHaveLength(1);
            expect(drawing2.shapes).toHaveLength(1);

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            pointer = { glyphX: 200, glyphY: 50 };
            canvas.outlineEditor.onMouseMove({
                clientX: 210,
                clientY: 70,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            // Active drawing has original at (0,0) and duplicate at (200,50)
            expect(canvas.outlineEditor.drawingData.shapes).toHaveLength(2);
            expect(
                canvas.outlineEditor.drawingData.shapes[0].nodes[0]
            ).toMatchObject({ x: 0, y: 0 });
            expect(
                canvas.outlineEditor.drawingData.shapes[1].nodes[0]
            ).toMatchObject({ x: 200, y: 50 });

            await canvas.outlineEditor.onMouseUp({
                clientX: 210,
                clientY: 70,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            // Linked drawing2 has its original at (10,0) and its duplicate offset by (+200, +50) -> (210, 50)
            expect(drawing2.shapes).toHaveLength(2);
            const origLinked = drawing2.shapes[0].asPath().nodes;
            const dupLinked = drawing2.shapes[1].asPath().nodes;
            expect(origLinked[0]).toMatchObject({ x: 10, y: 0 });
            expect(dupLinked[0]).toMatchObject({ x: 210, y: 50 });
            expect(dupLinked[2]).toMatchObject({ x: 340, y: 170 });
            expect(commitSpy).toHaveBeenCalledWith(
                'Duplicate selection',
                expect.objectContaining({ reuseTransaction: true })
            );

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
            commitSpy.mockRestore();
            linkedSpy.mockRestore();
            bound.restore();
        }
    });

    test('Alt+drag on a component duplicates it and offsets the duplicate in linked drawings', async () => {
        localStorage.setItem('editorNodeSnapping', 'false');
        const font = new Font({
            upm: 1000,
            axes: [
                {
                    name: { en: 'Weight' },
                    tag: 'wght',
                    min: 100,
                    default: 400,
                    max: 900
                }
            ],
            masters: [
                {
                    id: 'm1',
                    name: { en: 'Regular' },
                    location: { wght: 400 },
                    metrics: {}
                },
                {
                    id: 'm2',
                    name: { en: 'Bold' },
                    location: { wght: 700 },
                    metrics: {}
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'layer-1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: [
                                {
                                    reference: 'B',
                                    transform: {
                                        translation: [20, 10],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0],
                                        tcenter: [0, 0]
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-2',
                            master: { type: 'DefaultForMaster', master: 'm2' },
                            width: 550,
                            shapes: [
                                {
                                    reference: 'B',
                                    transform: {
                                        translation: [35, 15],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0],
                                        tcenter: [0, 0]
                                    }
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Alt Duplicate Component Test' } }
        });
        window.currentFontModel = font;
        const bound = bindActiveGlyphModel(canvas, font);
        const drawing1 = bound.drawing;
        const drawing2 = bound.glyph.findDrawingById('layer-2');
        const linkedSpy = jest
            .spyOn(drawing1, '_getLinkedDrawings')
            .mockReturnValue([drawing2]);
        const commitSpy = jest
            .spyOn(canvas.outlineEditor, 'commitStructuralOutlineChange')
            .mockImplementation(() => undefined);
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(canvas, drawing1.toJSON());
            canvas.outlineEditor.hoveredComponentIndex = 0;

            let pointer = { glyphX: 20, glyphY: 10 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            await canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            pointer = { glyphX: 120, glyphY: 40 };
            canvas.outlineEditor.onMouseMove({
                clientX: 110,
                clientY: 50,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });
            await canvas.outlineEditor.onMouseUp({
                clientX: 110,
                clientY: 50,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            expect(drawing2.shapes).toHaveLength(2);
            expect(
                drawing2.shapes[0].asComponent().transform.translation
            ).toEqual([35, 15]);
            expect(
                drawing2.shapes[1].asComponent().transform.translation
            ).toEqual([135, 45]);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
            commitSpy.mockRestore();
            linkedSpy.mockRestore();
            bound.restore();
        }
    });

    test('Cmd+Alt+drag performs proportional curve nudge on corner nodes and multi-node selections', () => {
        localStorage.setItem('editorNodeSnapping', 'false');
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            // Single corner node adjacent to a cubic curve:
            // anchor (0,0), far (0,60), near (40,100), moving corner (100,100)
            activateEditableDrawing(canvas, {
                width: 600,
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Move', smooth: false },
                            {
                                x: 0,
                                y: 60,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            {
                                x: 40,
                                y: 100,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            { x: 100, y: 100, nodetype: 'Curve', smooth: false }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            });
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 3
            };
            let pointer = { glyphX: 100, glyphY: 100 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: true,
                metaKey: true,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: true,
                metaKey: true,
                ctrlKey: false
            });
            // Move corner from (100, 100) to (200, 100) -> 2x X span
            pointer = { glyphX: 200, glyphY: 100 };
            canvas.outlineEditor.onMouseMove({
                clientX: 110,
                clientY: 21,
                shiftKey: false,
                altKey: true,
                metaKey: true,
                ctrlKey: false
            });

            const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3]).toMatchObject({ x: 200, y: 100 });
            // Near handle relative X was -60 -> scaled 2x to -120 -> 200 - 120 = 80
            expect(nodes[2].x).toBeCloseTo(80, 4);
            expect(nodes[2].y).toBeCloseTo(100, 4);
            // Far handle relative X was 0 -> stays at (0, 60)
            expect(nodes[1].x).toBeCloseTo(0, 4);
            expect(nodes[1].y).toBeCloseTo(60, 4);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    function beginTransientAnchorDrag(anchor) {
        canvas.outlineEditor.hoveredTransientAnchor = { ...anchor };
        canvas.outlineEditor._transientAnchors = [{ ...anchor }];
        canvas.outlineEditor.onSingleClick({
            clientX: 10,
            clientY: 20,
            detail: 1,
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });
    }

    function movePointer(pointer, shiftKey) {
        canvas.outlineEditor.onMouseMove({
            clientX: 11,
            clientY: 21,
            shiftKey,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });
    }

    test('shift lock on a blue anchor keeps the anchor start line, not the click', () => {
        activateEditableDrawing(canvas, { shapes: [], anchors: [] });
        canvas.viewportManager.scale = 1;
        const anchor = {
            pluginId: 'de.yanone.harakat',
            name: 'harakat',
            x: 100,
            y: 400,
            defaultX: 100
        };
        let pointer = { glyphX: 103, glyphY: 406 };
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockImplementation(() => pointer);

        beginTransientAnchorDrag(anchor);
        movePointer(pointer, false);
        pointer = { glyphX: 150, glyphY: 408 };
        movePointer(pointer, false);
        pointer = { glyphX: 180, glyphY: 412 };
        movePointer(pointer, true);

        expect(canvas.outlineEditor._transientDrag.y).toBe(400);
        expect(canvas.outlineEditor._transientDrag.x).not.toBe(100);
        pointerSpy.mockRestore();
    });

    test('a blue anchor drag does not leave its shift origin for the next object', async () => {
        activateEditableDrawing(canvas, {
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 20, y: 40, nodetype: 'Line', smooth: false },
                        { x: 80, y: 40, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: []
        });
        canvas.viewportManager.scale = 1;
        const anchor = {
            pluginId: 'de.yanone.harakat',
            name: 'harakat',
            x: 100,
            y: 400,
            defaultX: 100
        };
        let pointer = { glyphX: 103, glyphY: 406 };
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockImplementation(() => pointer);

        beginTransientAnchorDrag(anchor);
        movePointer(pointer, false);
        pointer = { glyphX: 150, glyphY: 406 };
        movePointer(pointer, true);
        await canvas.outlineEditor.onMouseUp({
            clientX: 12,
            clientY: 22,
            shiftKey: true,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });

        canvas.outlineEditor.hoveredTransientAnchor = null;
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 1
        };
        canvas.outlineEditor.onSingleClick({
            clientX: 30,
            clientY: 40,
            detail: 1,
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false
        });
        pointer = { glyphX: 20, glyphY: 40 };
        movePointer(pointer, false);
        pointer = { glyphX: 50, glyphY: 70 };
        movePointer(pointer, true);

        const dragged = canvas.outlineEditor.drawingData.shapes[0].nodes[1];
        expect(dragged.y).toBe(40);
        expect(dragged.x).toBe(50);
        pointerSpy.mockRestore();
    });

    test('a blue anchor snaps to an on-curve node like a font anchor', () => {
        activateEditableDrawing(canvas, {
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 250, y: 400, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: []
        });
        canvas.viewportManager.scale = 1;
        const anchor = {
            pluginId: 'de.yanone.harakat',
            name: 'harakat',
            x: 200,
            y: 400,
            defaultX: 200
        };
        let pointer = { glyphX: 203, glyphY: 406 };
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockImplementation(() => pointer);

        beginTransientAnchorDrag(anchor);
        movePointer(pointer, false);
        pointer = { glyphX: 251, glyphY: 406 };
        movePointer(pointer, false);

        expect(canvas.outlineEditor._transientDrag.x).toBe(250);
        expect(canvas.outlineEditor._transientDrag.y).toBe(400);
        pointerSpy.mockRestore();
    });

    test('snap candidates include every anchor of the active glyph except the one being dragged', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 40, y: 80, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [
                { name: 'top', x: 15, y: 15 },
                { name: 'bottom', x: 90, y: 40 }
            ]
        });
        canvas.viewportManager.scale = 1;
        canvas.outlineEditor._transientAnchors = [
            {
                pluginId: 'de.yanone.harakat',
                name: 'harakat',
                x: 110,
                y: 70,
                defaultX: 90
            }
        ];
        canvas.outlineEditor.isDraggingAnchor = true;
        canvas.outlineEditor.selectedAnchors = [0];

        const whileDragging = canvas.outlineEditor._buildSnapCandidateCache({
            x: 15,
            y: 15
        });
        const activeWhileDragging = whileDragging.allDragCandidates.filter(
            (candidate) => candidate.source === 'active'
        );
        expect(activeWhileDragging).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ x: 90, y: 40 }),
                expect.objectContaining({ x: 110, y: 70 })
            ])
        );
        expect(
            activeWhileDragging.some(
                (candidate) => candidate.x === 15 && candidate.y === 15
            )
        ).toBe(false);

        canvas.outlineEditor._transientDrag = {
            pluginId: 'de.yanone.harakat',
            name: 'harakat',
            x: 200,
            y: 200,
            defaultX: 90
        };
        const whileDraggingBlue = canvas.outlineEditor._buildSnapCandidateCache(
            { x: 15, y: 15 }
        );
        expect(
            whileDraggingBlue.allDragCandidates.some(
                (candidate) =>
                    candidate.source === 'active' &&
                    candidate.x === 110 &&
                    candidate.y === 70
            )
        ).toBe(false);

        canvas.outlineEditor.isDraggingAnchor = false;
        canvas.outlineEditor.selectedAnchors = [];
        canvas.outlineEditor._transientDrag = null;
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor._snapDragStartMouseX = 40;
        canvas.outlineEditor._snapDragStartMouseY = 80;
        canvas.outlineEditor._snapDragStartNodePos = { x: 40, y: 80 };
        canvas.outlineEditor._snapCandidateCache =
            canvas.outlineEditor._buildSnapCandidateCache({ x: 40, y: 80 });

        expect(
            canvas.outlineEditor._applySnapToDelta(48, -40, 88, 40, 40, 80)
        ).toEqual({ deltaX: 50, deltaY: -40 });
        expect(
            canvas.outlineEditor._applySnapToDelta(68, -10, 108, 70, 40, 80)
        ).toEqual({ deltaX: 70, deltaY: -10 });
    });

    test('alt toggling during smooth on-curve dragging freezes the handles and slides only the on-curve point between them', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(
                canvas,
                makeOpenTripletDrawing({ smooth: true })
            );
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 3
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 60, glyphY: 60 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            pointer = { glyphX: 90, glyphY: 90 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            let nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(90);
            expect(nodes[3].y).toBe(90);
            expect(nodes[2].y).toBe(90);
            expect(nodes[4].y).toBe(90);
            expect(nodes[2].x).toBe(70);
            expect(nodes[4].x).toBe(110);

            canvas.outlineEditor.setAltKeyPressed(true);
            nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(90);
            expect(nodes[3].y).toBe(90);
            expect(nodes[2].x).toBe(70);
            expect(nodes[2].y).toBe(90);
            expect(nodes[4].x).toBe(110);
            expect(nodes[4].y).toBe(90);

            pointer = { glyphX: 95, glyphY: 120 };
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(95);
            expect(nodes[3].y).toBe(90);
            expect(nodes[2].x).toBe(70);
            expect(nodes[2].y).toBe(90);
            expect(nodes[4].x).toBe(110);
            expect(nodes[4].y).toBe(90);

            canvas.outlineEditor.setAltKeyPressed(false);
            nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(95);
            expect(nodes[3].y).toBe(120);
            expect(nodes[2].x).toBe(70);
            expect(nodes[2].y).toBe(120);
            expect(nodes[4].x).toBe(110);
            expect(nodes[4].y).toBe(120);

            pointer = { glyphX: 100, glyphY: 130 };
            canvas.outlineEditor.onMouseMove({
                clientX: 14,
                clientY: 24,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(100);
            expect(nodes[3].y).toBe(130);
            expect(nodes[2].x).toBe(75);
            expect(nodes[2].y).toBe(130);
            expect(nodes[4].x).toBe(115);
            expect(nodes[4].y).toBe(130);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('alt toggling during one-sided smooth on-curve dragging freezes the handle and slides only the on-curve point on the fixed axis', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(canvas, {
                width: 520,
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Move', smooth: false },
                            {
                                x: 40,
                                y: 40,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            { x: 60, y: 60, nodetype: 'QCurve', smooth: true },
                            { x: 120, y: 60, nodetype: 'Line', smooth: false }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            });
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 2
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 60, glyphY: 60 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            pointer = { glyphX: 80, glyphY: 90 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            let nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[2].x).toBe(80);
            expect(nodes[2].y).toBe(90);
            const preAltHandle = { x: nodes[1].x, y: nodes[1].y };

            canvas.outlineEditor.setAltKeyPressed(true);
            nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[1].x).toBeCloseTo(preAltHandle.x, 5);
            expect(nodes[1].y).toBeCloseTo(preAltHandle.y, 5);

            pointer = { glyphX: 90, glyphY: 140 };
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[1].x).toBeCloseTo(preAltHandle.x, 5);
            expect(nodes[1].y).toBeCloseTo(preAltHandle.y, 5);
            expect(nodes[2].x).not.toBeCloseTo(80, 5);
            expect(nodes[2].y).not.toBeCloseTo(90, 5);

            const axisVector = {
                x: 120 - preAltHandle.x,
                y: 60 - preAltHandle.y
            };
            const constrainedVector = {
                x: nodes[2].x - preAltHandle.x,
                y: nodes[2].y - preAltHandle.y
            };
            expect(
                constrainedVector.x * axisVector.y -
                    constrainedVector.y * axisVector.x
            ).toBeCloseTo(0, 5);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('alt toggling during non-smooth on-curve dragging freezes the handles and moves the on-curve point freely', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(
                canvas,
                makeOpenTripletDrawing({ smooth: false })
            );
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 3
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 60, glyphY: 60 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            pointer = { glyphX: 90, glyphY: 90 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            let nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(90);
            expect(nodes[3].y).toBe(90);
            expect(nodes[2].x).toBe(70);
            expect(nodes[2].y).toBe(90);
            expect(nodes[4].x).toBe(110);
            expect(nodes[4].y).toBe(90);

            canvas.outlineEditor.setAltKeyPressed(true);
            pointer = { glyphX: 95, glyphY: 120 };
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(95);
            expect(nodes[3].y).toBe(120);
            expect(nodes[2].x).toBe(70);
            expect(nodes[2].y).toBe(90);
            expect(nodes[4].x).toBe(110);
            expect(nodes[4].y).toBe(90);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('alt toggling during one-sided non-smooth on-curve dragging freezes the handle and moves the on-curve point freely', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(canvas, makeOneSidedCurveDrawing());
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 3
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 60, glyphY: 60 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            pointer = { glyphX: 80, glyphY: 90 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            let nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(80);
            expect(nodes[3].y).toBe(90);
            const preAltHandle = { x: nodes[2].x, y: nodes[2].y };
            const preAltFarHandle = { x: nodes[1].x, y: nodes[1].y };

            canvas.outlineEditor.setAltKeyPressed(true);
            pointer = { glyphX: 90, glyphY: 140 };
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: true,
                metaKey: false,
                ctrlKey: false
            });

            nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[3].x).toBe(90);
            expect(nodes[3].y).toBe(140);
            expect(nodes[2].x).toBe(preAltHandle.x);
            expect(nodes[2].y).toBe(preAltHandle.y);
            expect(nodes[1].x).toBe(preAltFarHandle.x);
            expect(nodes[1].y).toBe(preAltFarHandle.y);
            expect(nodes[4].x).toBe(120);
            expect(nodes[4].y).toBe(60);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('cmd+alt click on a smooth on-curve point starts a slide along the combined curve', () => {
        activateEditableDrawing(
            canvas,
            makeOpenTripletDrawing({ smooth: true })
        );
        canvas.outlineEditor.selectedPoints = [
            {
                contourIndex: 0,
                nodeIndex: 3
            }
        ];
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 3
        };
        window.changeBridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn()
        };

        const cutSpy = jest.spyOn(canvas.outlineEditor, 'cutPathAtNode');
        canvas.outlineEditor.onSingleClick({
            clientX: 10,
            clientY: 20,
            detail: 1,
            shiftKey: false,
            altKey: true,
            metaKey: true,
            ctrlKey: false
        });

        expect(cutSpy).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.isSlidingSmoothPointAlongCurve).toBe(true);
        expect(canvas.outlineEditor.isDraggingPoint).toBe(true);
        expect(window.changeBridge.beginTransaction).toHaveBeenCalledWith(
            'Move point along curve',
            null,
            expect.objectContaining({
                compileChangeSource: 'mouse-drag-outline',
                compileEditType: null
            })
        );
        cutSpy.mockRestore();
    });

    test('tracked Alt blocks cmd cut and slides even when the click omits altKey', () => {
        activateEditableDrawing(
            canvas,
            makeOpenTripletDrawing({ smooth: true })
        );
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 3
        };
        canvas.outlineEditor.altKeyPressed = true;
        canvas.outlineEditor.cmdKeyPressed = true;
        window.changeBridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn()
        };
        const cutSpy = jest.spyOn(canvas.outlineEditor, 'cutPathAtNode');

        canvas.outlineEditor.onSingleClick({
            clientX: 10,
            clientY: 20,
            detail: 1,
            shiftKey: false,
            altKey: false,
            metaKey: true,
            ctrlKey: false
        });

        expect(cutSpy).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.isSlidingSmoothPointAlongCurve).toBe(true);
        cutSpy.mockRestore();
    });

    test('cmd+alt does not cut a corner node', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Line' },
                        { x: 80, y: 0, nodetype: 'Line' },
                        { x: 80, y: 80, nodetype: 'Line' }
                    ],
                    closed: true
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 1
        };
        canvas.outlineEditor.altKeyPressed = true;
        const cutSpy = jest
            .spyOn(canvas.outlineEditor, 'cutPathAtNode')
            .mockReturnValue(true);

        canvas.outlineEditor.onSingleClick({
            clientX: 0,
            clientY: 0,
            detail: 1,
            shiftKey: false,
            altKey: true,
            metaKey: true,
            ctrlKey: false
        });

        expect(cutSpy).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.isSlidingSmoothPointAlongCurve).toBe(false);
        cutSpy.mockRestore();
    });

    test('alt re-press during non-smooth off-curve dragging returns to the original drag-start direction', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(canvas, {
                width: 520,
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Curve', smooth: false },
                            {
                                x: 40,
                                y: 0,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            {
                                x: 80,
                                y: 40,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            {
                                x: 120,
                                y: 0,
                                nodetype: 'Curve',
                                smooth: false
                            }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            });
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 1
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 40, glyphY: 0 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            pointer = { glyphX: 60, glyphY: 30 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            let draggedNode =
                canvas.outlineEditor.drawingData.shapes[0].nodes[1];
            expect(draggedNode.x).toBe(60);
            expect(draggedNode.y).toBe(30);

            canvas.outlineEditor.setAltKeyPressed(true);
            draggedNode = canvas.outlineEditor.drawingData.shapes[0].nodes[1];
            expect(draggedNode.x).toBe(60);
            expect(draggedNode.y).toBe(0);

            canvas.outlineEditor.setAltKeyPressed(false);
            draggedNode = canvas.outlineEditor.drawingData.shapes[0].nodes[1];
            expect(draggedNode.x).toBe(60);
            expect(draggedNode.y).toBe(30);

            pointer = { glyphX: 90, glyphY: 50 };
            canvas.outlineEditor.onMouseMove({
                clientX: 13,
                clientY: 23,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.setAltKeyPressed(true);

            draggedNode = canvas.outlineEditor.drawingData.shapes[0].nodes[1];
            expect(draggedNode.x).toBe(90);
            expect(draggedNode.y).toBe(0);

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('triplet on-curve points can toggle smooth and align the opposite handle to an existing axis', () => {
        activateEditableDrawing(canvas, makeEligibleToggleDrawing());
        canvas.outlineEditor.saveDrawingData = jest.fn();

        canvas.outlineEditor.togglePointSmooth({
            contourIndex: 0,
            nodeIndex: 3
        });

        const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
        expect(nodes[3].smooth).toBe(true);
        expect(nodes[4].y).toBe(60);
    });

    test('triplet smooth toggling fully snaps to horizontal or vertical when the averaged direction lands within 10 degrees of an axis after previously divergent handles are aligned', () => {
        activateEditableDrawing(canvas, makeNearAxisSnapToggleDrawing());
        canvas.outlineEditor.saveDrawingData = jest.fn();

        canvas.outlineEditor.togglePointSmooth({
            contourIndex: 0,
            nodeIndex: 3
        });

        const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
        expect(nodes[3].smooth).toBe(true);
        expect(nodes[2].y).toBe(60);
        expect(nodes[4].y).toBe(60);
    });

    test('on-curve points with a curve on only one side can be toggled smooth and align to the straight segment', () => {
        activateEditableDrawing(canvas, makeOneSidedCurveDrawing());
        canvas.outlineEditor.saveDrawingData = jest.fn();

        canvas.outlineEditor.togglePointSmooth({
            contourIndex: 0,
            nodeIndex: 3
        });

        const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
        expect(nodes[3].smooth).toBe(true);
        expect(nodes[2].y).toBe(60);
    });

    test('open-path endpoints cannot be toggled smooth', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 20, y: 20, nodetype: 'OffCurve', smooth: false },
                        { x: 40, y: 20, nodetype: 'OffCurve', smooth: false },
                        { x: 60, y: 0, nodetype: 'Curve', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.saveDrawingData = jest.fn();

        canvas.outlineEditor.togglePointSmooth({
            contourIndex: 0,
            nodeIndex: 3
        });

        expect(canvas.outlineEditor.drawingData.shapes[0].nodes[3].smooth).toBe(
            false
        );
    });

    test('moving the straight segment of a one-sided smooth node realigns the remaining handle', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 40, y: 40, nodetype: 'OffCurve', smooth: false },
                        { x: 60, y: 60, nodetype: 'QCurve', smooth: true },
                        { x: 120, y: 60, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 3 }
        ];
        canvas.outlineEditor.applySelectedPointMove(
            canvas.outlineEditor.drawingData,
            0,
            60,
            false,
            false
        );

        const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
        const handleVector = {
            x: nodes[2].x - nodes[1].x,
            y: nodes[2].y - nodes[1].y
        };
        const lineVector = {
            x: nodes[3].x - nodes[2].x,
            y: nodes[3].y - nodes[2].y
        };

        expect(
            handleVector.x * lineVector.y - handleVector.y * lineVector.x
        ).toBeCloseTo(0, 5);
        expect(
            handleVector.x * lineVector.x + handleVector.y * lineVector.y
        ).toBeGreaterThan(0);
    });

    test('deleting a handle into a line keeps smooth when the remaining handle stays aligned', () => {
        const font = makeSinglePathFont(
            [
                { x: 0, y: 0, nodetype: 'Move', smooth: false },
                { x: 30, y: 0, nodetype: 'OffCurve' },
                { x: 60, y: 0, nodetype: 'QCurve', smooth: true },
                { x: 90, y: 0, nodetype: 'OffCurve' },
                { x: 120, y: 0, nodetype: 'QCurve', smooth: false }
            ],
            false
        );
        const path = font.glyphs[0].drawings[0].paths[0];

        expect(path._deleteNode(3)).toBe(true);
        expect(path.nodes.map((node) => node.nodetype)).toEqual([
            'Move',
            'OffCurve',
            'QCurve',
            'Line'
        ]);
        expect(path.nodes[2].smooth).toBe(true);
    });

    test('deleting a handle into a line clears smooth when the remaining handle is misaligned', () => {
        const font = makeSinglePathFont(
            [
                { x: 0, y: 0, nodetype: 'Move', smooth: false },
                { x: 30, y: 20, nodetype: 'OffCurve' },
                { x: 60, y: 0, nodetype: 'QCurve', smooth: true },
                { x: 90, y: 0, nodetype: 'OffCurve' },
                { x: 120, y: 0, nodetype: 'QCurve', smooth: false }
            ],
            false
        );
        const path = font.glyphs[0].drawings[0].paths[0];

        expect(path._deleteNode(3)).toBe(true);
        expect(path.nodes.map((node) => node.nodetype)).toEqual([
            'Move',
            'OffCurve',
            'QCurve',
            'Line'
        ]);
        expect(path.nodes[2].smooth).toBe(false);
    });

    test('neighbor glyph snap candidates always participate and remain globally sorted by distance from the drag origin', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'leftGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'left-layer',
                            width: 300,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 10, nodetype: 'Line' },
                                        { x: 80, y: 10, nodetype: 'Line' },
                                        { x: 80, y: 70, nodetype: 'Line' },
                                        { x: 20, y: 70, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'activeGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'active-layer',
                            width: 400,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 100, y: 0, nodetype: 'Line' },
                                        { x: 260, y: 0, nodetype: 'Line' },
                                        { x: 260, y: 200, nodetype: 'Line' },
                                        { x: 100, y: 200, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'rightGlyph',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'right-layer',
                            width: 320,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 40, y: 30, nodetype: 'Line' },
                                        { x: 90, y: 30, nodetype: 'Line' },
                                        { x: 90, y: 120, nodetype: 'Line' },
                                        { x: 40, y: 120, nodetype: 'Line' }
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
            names: { family_name: { en: 'Outline Snap Canonical' } },
            note: '',
            date: '2026-03-31',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });
        font.markDirty = jest.fn();
        font.syncJsonFromModel = jest.fn();
        font.hasUnsavedChanges = false;
        font.fontModel = font;

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue(font);
        window.currentFontModel = font;

        activateEditableDrawing(canvas, {
            id: 'active-layer',
            width: 400,
            master: {
                type: 'DefaultForMaster',
                master: 'master-1'
            },
            shapes: [
                {
                    nodes: [
                        { x: 100, y: 0, nodetype: 'Line' },
                        { x: 260, y: 0, nodetype: 'Line' },
                        { x: 260, y: 200, nodetype: 'Line' },
                        { x: 100, y: 200, nodetype: 'Line' }
                    ],
                    closed: true
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.textRunEditor.selectedStationId = 'master-1';
        canvas.textRunEditor.glyphNameBuffer = [
            'leftGlyph',
            'activeGlyph',
            'rightGlyph'
        ];
        canvas.textRunEditor.shapedGlyphs = [
            { ax: 300, dx: 0, dy: 0, g: 11 },
            { ax: 400, dx: 0, dy: 0, g: 12 },
            { ax: 320, dx: 0, dy: 0, g: 13 }
        ];
        canvas.textRunEditor.selectedGlyphIndex = 1;

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = false;
        canvas.outlineEditor._snapDragStartMouseX = 100;
        canvas.outlineEditor._snapDragStartMouseY = 0;
        canvas.outlineEditor._snapDragStartNodePos = { x: 100, y: 0 };
        canvas.outlineEditor._rebuildSnapCandidateCache();

        const cache = canvas.outlineEditor._snapCandidateCache;
        expect(cache.allDragCandidates).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ source: 'left', x: -280, y: 10 }),
                expect.objectContaining({ source: 'right', x: 440, y: 30 })
            ])
        );

        for (let index = 1; index < cache.allDragCandidates.length; index++) {
            const previous = cache.allDragCandidates[index - 1];
            const current = cache.allDragCandidates[index];
            const previousDistance = Math.hypot(previous.x - 100, previous.y);
            const currentDistance = Math.hypot(current.x - 100, current.y);
            expect(currentDistance).toBeGreaterThanOrEqual(previousDistance);
        }

        const snapped = canvas.outlineEditor._applySnapToDelta(
            338,
            28,
            438,
            28,
            100,
            0
        );
        expect(snapped.deltaX).toBe(340);
        expect(snapped.deltaY).toBe(30);
        expect(canvas.outlineEditor.activeSnapTarget).toEqual(
            expect.objectContaining({
                xSource: expect.objectContaining({ source: 'right' }),
                ySource: expect.objectContaining({ source: 'right' })
            })
        );
    });

    test('skips alignment snapping when Node Snapping is off', () => {
        localStorage.setItem('editorNodeSnapping', 'false');
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [{ x: 100, y: 0, nodetype: 'Line' }],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = false;
        canvas.outlineEditor._snapDragStartMouseX = 100;
        canvas.outlineEditor._snapDragStartMouseY = 0;
        canvas.outlineEditor._snapDragStartNodePos = { x: 100, y: 0 };
        canvas.outlineEditor._rebuildSnapCandidateCache();

        const snapped = canvas.outlineEditor._applySnapToDelta(
            338,
            28,
            438,
            28,
            100,
            0
        );
        expect(snapped).toEqual({ deltaX: 338, deltaY: 28 });
        expect(canvas.outlineEditor.activeSnapTarget).toBeNull();
        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                snapTarget: null
            })
        );
    });

    test('still snaps to open contour ends when Node Snapping is off', () => {
        localStorage.setItem('editorNodeSnapping', 'false');
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move' },
                        { x: 80, y: 0, nodetype: 'Line' }
                    ],
                    closed: false
                },
                {
                    nodes: [
                        { x: 120, y: 4, nodetype: 'Move' },
                        { x: 200, y: 4, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = false;
        canvas.outlineEditor._snapDragStartMouseX = 80;
        canvas.outlineEditor._snapDragStartMouseY = 0;
        canvas.outlineEditor._snapDragStartNodePos = { x: 80, y: 0 };
        canvas.outlineEditor._rebuildSnapCandidateCache();

        const snapped = canvas.outlineEditor._applySnapToDelta(
            38,
            3,
            118,
            3,
            80,
            0
        );
        expect(snapped).toEqual({ deltaX: 40, deltaY: 4 });
        expect(canvas.outlineEditor.activeSnapTarget).toEqual(
            expect.objectContaining({
                xSource: expect.objectContaining({ source: 'active', x: 120 }),
                ySource: expect.objectContaining({ source: 'active', y: 4 })
            })
        );
        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                snapTarget: expect.objectContaining({
                    snappedX: 120,
                    snappedY: 4
                })
            })
        );
    });

    test('still snaps drawing to open contour ends when Node Snapping is off', () => {
        localStorage.setItem('editorNodeSnapping', 'false');
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 20, y: 30, nodetype: 'Move' },
                        { x: 90, y: 30, nodetype: 'Line' }
                    ],
                    closed: false
                },
                {
                    nodes: [
                        { x: 120, y: 90, nodetype: 'Move' },
                        { x: 160, y: 90, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 118, glyphY: 93 });

        try {
            canvas.outlineEditor.setCommandKeyPressed(true);
            expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
                expect.objectContaining({
                    naturalPos: { x: 118, y: 93 },
                    snapTarget: expect.objectContaining({
                        snappedX: 120,
                        snappedY: 90
                    }),
                    closeTargets: expect.arrayContaining([
                        expect.objectContaining({
                            x: 120,
                            y: 90,
                            role: 'other-end',
                            active: true
                        })
                    ])
                })
            );
        } finally {
            pointerSpy.mockRestore();
        }
    });

    test('aligns to an open contour end on one axis', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Line' },
                        { x: 40, y: 0, nodetype: 'Line' }
                    ],
                    closed: true
                },
                {
                    nodes: [
                        { x: 200, y: 80, nodetype: 'Move' },
                        { x: 260, y: 80, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = false;
        canvas.outlineEditor._snapDragStartMouseX = 0;
        canvas.outlineEditor._snapDragStartMouseY = 0;
        canvas.outlineEditor._snapDragStartNodePos = { x: 0, y: 0 };
        canvas.outlineEditor._rebuildSnapCandidateCache();

        const snapped = canvas.outlineEditor._applySnapToDelta(
            190,
            0,
            190,
            0,
            0,
            0
        );
        expect(snapped.deltaX).toBe(200);
        expect(snapped.deltaY).toBe(0);
        expect(canvas.outlineEditor.activeSnapTarget).toEqual(
            expect.objectContaining({
                xSource: expect.objectContaining({ source: 'active', x: 200 })
            })
        );
    });

    test('aligns a drawing point to the contour origin on one axis', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 100, y: 0, nodetype: 'Move' },
                        { x: 140, y: 0, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        const snapped = canvas.outlineEditor._snapPointForDrawing(
            { x: 70, y: 8 },
            { x: 100, y: 0 }
        );
        expect(snapped).toEqual({ x: 70, y: 0 });
    });

    test('maps neighbour snap candidates into component space', () => {
        jest.spyOn(canvas.outlineEditor, 'isEditingComponent').mockReturnValue(
            true
        );
        jest.spyOn(
            canvas.outlineEditor,
            'getAccumulatedTransform'
        ).mockReturnValue([1, 0, 0, 1, 50, 10]);
        const resolved = canvas.outlineEditor._resolveSnappedPosition(
            98,
            28,
            {
                activeOnlyDragCandidates: [],
                allDragCandidates: [{ x: 150, y: 40, source: 'left' }],
                debugCandidates: [],
                snapDistFontUnits: 15,
                metricsYValues: [],
                edgeXValues: []
            },
            null
        );
        expect(resolved.snappedX).toBe(100);
        expect(resolved.snappedY).toBe(30);
    });

    test('uses the shared snap distance for open-end joins', () => {
        canvas.viewportManager.scale = 1;
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move' },
                        { x: 80, y: 0, nodetype: 'Line' }
                    ],
                    closed: false
                },
                {
                    nodes: [
                        { x: 120, y: 0, nodetype: 'Move' },
                        { x: 200, y: 0, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        expect(
            canvas.outlineEditor.findOpenPathEndpointSnapTarget(116, 0)
        ).toBeNull();
        expect(
            canvas.outlineEditor.findOpenPathEndpointSnapTarget(118, 0)
        ).toEqual(expect.objectContaining({ shapeIndex: 1, nodeIndex: 0 }));
    });

    test('does not offer a cut on an open contour end', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move' },
                        { x: 40, y: 0, nodetype: 'Line' },
                        { x: 80, y: 20, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        expect(
            canvas.outlineEditor.isCuttablePoint({
                contourIndex: 0,
                nodeIndex: 0
            })
        ).toBe(false);
        expect(
            canvas.outlineEditor.isCuttablePoint({
                contourIndex: 0,
                nodeIndex: 2
            })
        ).toBe(false);
        expect(
            canvas.outlineEditor.isCuttablePoint({
                contourIndex: 0,
                nodeIndex: 1
            })
        ).toBe(true);
    });

    test('command-click on an on-curve point cuts the contour open instead of selecting it', async () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Line' },
                        { x: 80, y: 0, nodetype: 'Line' },
                        { x: 80, y: 80, nodetype: 'Line' }
                    ],
                    closed: true
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 1
        };
        canvas.outlineEditor.cmdKeyPressed = true;
        const cutSpy = jest
            .spyOn(canvas.outlineEditor, 'cutPathAtNode')
            .mockReturnValue(true);
        try {
            await canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false,
                button: 0
            });
            expect(cutSpy).toHaveBeenCalledWith({
                contourIndex: 0,
                nodeIndex: 1
            });
            expect(canvas.outlineEditor.selectedPoints).toEqual([]);
        } finally {
            cutSpy.mockRestore();
        }
    });

    test('shift pressed during a drag constrains the node to the drag origin axis', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);
        try {
            activateEditableDrawing(canvas, {
                width: 520,
                shapes: [
                    {
                        nodes: [
                            { x: 10, y: 10, nodetype: 'Line', smooth: false },
                            { x: 80, y: 10, nodetype: 'Line', smooth: false }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            });
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 0
            };
            let pointer = { glyphX: 10, glyphY: 10 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);
            canvas.outlineEditor.onSingleClick({
                clientX: 1,
                clientY: 1,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            canvas.outlineEditor.onMouseMove({
                clientX: 2,
                clientY: 2,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            pointer = { glyphX: 40, glyphY: 50 };
            canvas.outlineEditor.onMouseMove({
                clientX: 3,
                clientY: 3,
                shiftKey: true,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });
            const node = canvas.outlineEditor.drawingData.shapes[0].nodes[0];
            expect(node.x).toBe(10);
            expect(node.y).not.toBe(10);
            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('outline shortcuts work when the editor view is focused but the canvas is not', async () => {
        const view = document.createElement('div');
        view.id = 'view-editor';
        view.className = 'focused';
        const button = document.createElement('button');
        view.appendChild(button);
        document.body.appendChild(view);
        button.focus();
        window.glyphCanvas = canvas;
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [{ x: 0, y: 0, nodetype: 'Line' }],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        const move = jest
            .spyOn(canvas.outlineEditor, 'moveSelectedPoints')
            .mockReturnValue(new Set());
        const tool = jest
            .spyOn(canvas.outlineEditor, 'setActiveEditTool')
            .mockReturnValue(true);

        button.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'ArrowRight',
                code: 'ArrowRight',
                shiftKey: true,
                metaKey: true,
                bubbles: true,
                cancelable: true
            })
        );
        expect(move).toHaveBeenCalledWith(100, 0, false, {
            useVisibleDragScope: true
        });

        button.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'v',
                code: 'KeyV',
                bubbles: true,
                cancelable: true
            })
        );
        expect(tool).toHaveBeenCalledWith('select', { flash: true });
        window.glyphCanvas = null;
    });

    test('shift+command arrow nudges by 100 and command arrow still changes layer', async () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [{ x: 0, y: 0, nodetype: 'Line' }],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        const move = jest
            .spyOn(canvas.outlineEditor, 'moveSelectedPoints')
            .mockReturnValue(new Set());
        const cycle = jest
            .spyOn(canvas.outlineEditor, 'cycleDrawings')
            .mockResolvedValue(undefined);
        const key = (overrides) =>
            canvas.outlineEditor.onKeyDown({
                key: 'ArrowUp',
                code: 'ArrowUp',
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false,
                preventDefault() {},
                ...overrides
            });
        await key({ key: 'ArrowRight', shiftKey: true });
        expect(move).toHaveBeenCalledWith(100, 0, false, {
            useVisibleDragScope: true
        });
        expect(cycle).not.toHaveBeenCalled();
        await key({});
        expect(cycle).toHaveBeenCalledWith(true);
    });

    test('alt-constrained smooth on-curve dragging still honors reachable snap candidates', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 70, y: 90, nodetype: 'OffCurve', smooth: false },
                        { x: 90, y: 90, nodetype: 'Curve', smooth: true },
                        { x: 110, y: 90, nodetype: 'OffCurve', smooth: false },
                        { x: 150, y: 90, nodetype: 'Curve', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = false;
        canvas.outlineEditor.altKeyPressed = true;
        canvas.outlineEditor._snapDragStartMouseX = 90;
        canvas.outlineEditor._snapDragStartMouseY = 90;
        canvas.outlineEditor._snapDragStartNodePos = { x: 90, y: 90 };
        canvas.outlineEditor._smoothOnCurveAltDragConstraint = {
            contourIndex: 0,
            nodeIndex: 2,
            linePointX: 70,
            linePointY: 90,
            directionX: 40,
            directionY: 0
        };
        canvas.outlineEditor._snapCandidateCache = {
            activeOnlyDragCandidates: [
                { x: 90, y: 90, source: 'origin' },
                { x: 120, y: 90, source: 'active' }
            ],
            allDragCandidates: [
                { x: 90, y: 90, source: 'origin' },
                { x: 120, y: 90, source: 'active' }
            ],
            debugCandidates: [
                { x: 90, y: 90, source: 'origin' },
                { x: 120, y: 90, source: 'active' }
            ],
            snapDistFontUnits: 5,
            metricsYValues: []
        };

        const snapped = canvas.outlineEditor._applySnapToDelta(
            28,
            3,
            118,
            93,
            90,
            90
        );

        canvas.outlineEditor.applySelectedPointMove(
            canvas.outlineEditor.drawingData,
            snapped.deltaX,
            snapped.deltaY,
            false,
            false,
            118,
            93,
            true
        );

        const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
        expect(nodes[2].x).toBe(120);
        expect(nodes[2].y).toBe(90);
        expect(nodes[1].x).toBe(70);
        expect(nodes[1].y).toBe(90);
        expect(nodes[3].x).toBe(110);
        expect(nodes[3].y).toBe(90);
        expect(canvas.outlineEditor.activeSnapTarget).toEqual(
            expect.objectContaining({
                xSource: expect.objectContaining({ source: 'active' }),
                ySource: expect.objectContaining({ source: 'active' })
            })
        );
    });

    test('smooth on-curve dragging honors reachable snap candidates without alt', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 70, y: 90, nodetype: 'OffCurve', smooth: false },
                        { x: 90, y: 90, nodetype: 'Curve', smooth: true },
                        { x: 110, y: 90, nodetype: 'OffCurve', smooth: false },
                        { x: 150, y: 90, nodetype: 'Curve', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 2 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = false;
        canvas.outlineEditor.altKeyPressed = false;
        canvas.outlineEditor._snapDragStartMouseX = 90;
        canvas.outlineEditor._snapDragStartMouseY = 90;
        canvas.outlineEditor._snapDragStartNodePos = { x: 90, y: 90 };
        canvas.outlineEditor._smoothOnCurveAltDragConstraint = {
            contourIndex: 0,
            nodeIndex: 2,
            linePointX: 70,
            linePointY: 90,
            directionX: 40,
            directionY: 0
        };
        canvas.outlineEditor._snapCandidateCache = {
            activeOnlyDragCandidates: [
                { x: 90, y: 90, source: 'origin' },
                { x: 120, y: 90, source: 'active' }
            ],
            allDragCandidates: [
                { x: 90, y: 90, source: 'origin' },
                { x: 120, y: 90, source: 'active' }
            ],
            debugCandidates: [
                { x: 90, y: 90, source: 'origin' },
                { x: 120, y: 90, source: 'active' }
            ],
            snapDistFontUnits: 5,
            metricsYValues: []
        };

        const snapped = canvas.outlineEditor._applySnapToDelta(
            28,
            3,
            118,
            93,
            90,
            90
        );

        canvas.outlineEditor.applySelectedPointMove(
            canvas.outlineEditor.drawingData,
            snapped.deltaX,
            snapped.deltaY,
            false,
            false,
            118,
            93,
            false
        );

        const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
        expect(nodes[2].x).toBe(120);
        expect(nodes[2].y).toBe(90);
        expect(nodes[1].x).toBe(100);
        expect(nodes[1].y).toBe(90);
        expect(nodes[3].x).toBe(140);
        expect(nodes[3].y).toBe(90);
        expect(canvas.outlineEditor.activeSnapTarget).toEqual(
            expect.objectContaining({
                xSource: expect.objectContaining({ source: 'active' }),
                ySource: expect.objectContaining({ source: 'active' })
            })
        );
    });

    test('live smooth on-curve dragging without alt snaps to candidate nodes instead of raw pointer increments', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(canvas, {
                width: 520,
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Move', smooth: false },
                            {
                                x: 70,
                                y: 90,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            { x: 90, y: 90, nodetype: 'Curve', smooth: true },
                            {
                                x: 110,
                                y: 90,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            { x: 120, y: 90, nodetype: 'Curve', smooth: false },
                            { x: 160, y: 90, nodetype: 'Line', smooth: false }
                        ],
                        closed: false
                    }
                ],
                anchors: [],
                guides: []
            });
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 2
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 90, glyphY: 90 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            pointer = { glyphX: 118, glyphY: 93 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[2].x).toBe(120);
            expect(nodes[2].y).toBe(90);
            expect(nodes[1].x).toBe(100);
            expect(nodes[1].y).toBe(90);
            expect(nodes[3].x).toBe(140);
            expect(nodes[3].y).toBe(90);
            expect(canvas.outlineEditor.activeSnapTarget).toEqual(
                expect.objectContaining({
                    xSource: expect.objectContaining({ source: 'active' }),
                    ySource: expect.objectContaining({ source: 'active' })
                })
            );

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('live off-curve dragging without alt snaps to candidate nodes', () => {
        const saveDrawingDataSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            activateEditableDrawing(canvas, {
                width: 520,
                shapes: [
                    {
                        nodes: [
                            { x: 0, y: 0, nodetype: 'Curve', smooth: false },
                            {
                                x: 90,
                                y: 90,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            {
                                x: 130,
                                y: 90,
                                nodetype: 'OffCurve',
                                smooth: false
                            },
                            {
                                x: 170,
                                y: 90,
                                nodetype: 'Curve',
                                smooth: false
                            }
                        ],
                        closed: false
                    },
                    {
                        nodes: [
                            { x: 120, y: 90, nodetype: 'Line', smooth: false },
                            { x: 160, y: 90, nodetype: 'Line', smooth: false },
                            { x: 160, y: 130, nodetype: 'Line', smooth: false }
                        ],
                        closed: true
                    }
                ],
                anchors: [],
                guides: []
            });
            canvas.outlineEditor.hoveredPointIndex = {
                contourIndex: 0,
                nodeIndex: 1
            };
            window.changeBridge = {
                beginTransaction: jest.fn(),
                endTransaction: jest.fn(),
                syncGlyphFromJson: jest.fn()
            };

            let pointer = { glyphX: 90, glyphY: 90 };
            const pointerSpy = jest
                .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
                .mockImplementation(() => pointer);

            canvas.outlineEditor.onSingleClick({
                clientX: 10,
                clientY: 20,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            canvas.outlineEditor.onMouseMove({
                clientX: 11,
                clientY: 21,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            pointer = { glyphX: 118, glyphY: 93 };
            canvas.outlineEditor.onMouseMove({
                clientX: 12,
                clientY: 22,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            const nodes = canvas.outlineEditor.drawingData.shapes[0].nodes;
            expect(nodes[1].x).toBe(120);
            expect(nodes[1].y).toBe(90);
            expect(canvas.outlineEditor.activeSnapTarget).toEqual(
                expect.objectContaining({
                    xSource: expect.objectContaining({ source: 'active' }),
                    ySource: expect.objectContaining({ source: 'active' })
                })
            );

            pointerSpy.mockRestore();
        } finally {
            saveDrawingDataSpy.mockRestore();
        }
    });

    test('command-path preview and appended points snap to candidate nodes when drawing new points', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 520,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 30, nodetype: 'Move' },
                                        { x: 90, y: 30, nodetype: 'Line' }
                                    ],
                                    closed: false
                                },
                                {
                                    nodes: [
                                        { x: 120, y: 90, nodetype: 'Move' },
                                        { x: 160, y: 90, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Command Snap Canonical' } },
            note: '',
            date: '2026-04-01',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const drawing = glyph.findDrawingById('layer-1');
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];

        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 118, glyphY: 93 });
        const compileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});

        canvas.outlineEditor.setCommandKeyPressed(true);

        expect(canvas.outlineEditor.getCommandPathPreviewLine()).toEqual({
            start: { x: 90, y: 30 },
            end: { x: 120, y: 90 }
        });
        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                naturalPos: { x: 118, y: 93 },
                snapTarget: expect.objectContaining({
                    xSource: expect.objectContaining({ source: 'active' }),
                    ySource: expect.objectContaining({ source: 'active' }),
                    snappedX: 120,
                    snappedY: 90
                })
            })
        );

        expect(canvas.outlineEditor.beginCommandPathDrawing()).toBe(true);

        const modelNodes = drawing.paths[0].nodes;
        expect(modelNodes[modelNodes.length - 1]).toEqual(
            expect.objectContaining({ x: 120, y: 90, nodetype: 'Line' })
        );

        compileSpy.mockRestore();
        pointerSpy.mockRestore();
    });

    test('cmd-hover exposes node and metric snapping before the first drawing point exists', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 120, y: 40, nodetype: 'Move' },
                        { x: 160, y: 40, nodetype: 'Line' }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.renderVerticalMetrics = { xHeight: 90 };

        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 118, glyphY: 88 });

        canvas.outlineEditor.setCommandKeyPressed(true);

        expect(canvas.outlineEditor.getCommandPathPreviewLine()).toBeNull();
        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                naturalPos: { x: 118, y: 88 },
                originPos: null,
                snapTarget: expect.objectContaining({
                    ySource: expect.objectContaining({ source: 'metric' }),
                    snappedY: 90
                }),
                closeTargets: expect.arrayContaining([
                    expect.objectContaining({
                        x: 120,
                        y: 40,
                        role: 'other-end'
                    })
                ])
            })
        );

        pointerSpy.mockRestore();
    });

    test('cmd-hover repaints even before a preview line exists so metric snap feedback is visible', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [],
            anchors: [],
            guides: []
        });
        canvas.outlineEditor.renderVerticalMetrics = { xHeight: 90 };

        const renderSpy = jest.spyOn(canvas, 'render');

        canvas.outlineEditor.setCommandKeyPressed(true);
        renderSpy.mockClear();

        canvas.onMouseMoveHover({
            clientX: 10,
            clientY: 20,
            metaKey: true,
            ctrlKey: false,
            altKey: false,
            shiftKey: false
        });

        expect(canvas.outlineEditor.shouldRenderCommandPathPreview()).toBe(
            false
        );
        expect(renderSpy).toHaveBeenCalled();

        renderSpy.mockRestore();
    });

    test('cmd-hover snaps to the active glyph edge before the first drawing point exists', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [],
            anchors: [],
            guides: []
        });

        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 518, glyphY: 88 });

        canvas.outlineEditor.setCommandKeyPressed(true);

        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                naturalPos: { x: 518, y: 88 },
                snapTarget: expect.objectContaining({
                    xSource: expect.objectContaining({ source: 'edge' }),
                    snappedX: 520,
                    snappedY: 88
                })
            })
        );

        pointerSpy.mockRestore();
    });

    test('dragging an existing point snaps to the active glyph edge', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 500, y: 90, nodetype: 'Move', smooth: false },
                        { x: 500, y: 130, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.isSlidingSmoothPointAlongCurve = false;
        canvas.outlineEditor._snapDragStartMouseX = 500;
        canvas.outlineEditor._snapDragStartMouseY = 90;
        canvas.outlineEditor._snapDragStartNodePos = { x: 500, y: 90 };
        canvas.outlineEditor._snapCandidateCache =
            canvas.outlineEditor._buildSnapCandidateCache({ x: 500, y: 90 });

        const snapped = canvas.outlineEditor._applySnapToDelta(
            18,
            0,
            518,
            90,
            500,
            90
        );

        expect(snapped).toEqual({ deltaX: 20, deltaY: 0 });
        expect(canvas.outlineEditor.activeSnapTarget).toEqual(
            expect.objectContaining({
                xSource: expect.objectContaining({ source: 'edge' }),
                snappedX: 520,
                snappedY: 90
            })
        );
    });

    test('dragging an anchor reuses point snap candidates and its origin candidate', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 120, y: 90, nodetype: 'Move', smooth: false },
                        { x: 180, y: 90, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [{ name: 'top', x: 60, y: 60 }],
            guides: []
        });

        canvas.outlineEditor.selectedAnchors = [0];
        canvas.outlineEditor.isDraggingAnchor = true;
        canvas.outlineEditor._snapDragStartMouseX = 60;
        canvas.outlineEditor._snapDragStartMouseY = 60;
        canvas.outlineEditor._snapDragStartNodePos = { x: 60, y: 60 };
        canvas.outlineEditor._snapCandidateCache =
            canvas.outlineEditor._buildSnapCandidateCache({ x: 60, y: 60 });

        const snapped = canvas.outlineEditor._applySnapToDelta(
            58,
            32,
            118,
            92,
            60,
            60
        );

        expect(snapped).toEqual({ deltaX: 60, deltaY: 30 });
        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                naturalPos: { x: 118, y: 92 },
                originPos: { x: 60, y: 60 },
                debugCandidates: expect.arrayContaining([
                    expect.objectContaining({
                        source: 'origin',
                        x: 60,
                        y: 60
                    })
                ]),
                snapTarget: expect.objectContaining({
                    xSource: expect.objectContaining({ source: 'active' }),
                    ySource: expect.objectContaining({ source: 'active' }),
                    snappedX: 120,
                    snappedY: 90
                })
            })
        );
    });

    test('starting a command path snaps the first point to a vertical metric line', () => {
        const font = makeSinglePathFont([], false);

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const drawing = glyph.findDrawingById('layer-1');
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.renderVerticalMetrics = { xHeight: 90 };
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 54, glyphY: 88 });
        const compileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});

        canvas.outlineEditor.setCommandKeyPressed(true);
        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                snapTarget: expect.objectContaining({
                    ySource: expect.objectContaining({ source: 'metric' }),
                    snappedY: 90
                })
            })
        );

        expect(canvas.outlineEditor.beginCommandPathDrawing()).toBe(true);

        const liveShape = canvas.outlineEditor.drawingData.shapes.at(-1);
        expect(liveShape.nodes[0]).toEqual(
            expect.objectContaining({ x: 54, y: 90 })
        );

        const liveDrawing = glyph.findDrawingById('layer-1');
        expect(liveDrawing.paths.at(-1).nodes[0]).toEqual(
            expect.objectContaining({ x: 54, y: 90 })
        );

        compileSpy.mockRestore();
        pointerSpy.mockRestore();
    });

    test('command-path preview includes the drawing origin as a snap candidate after the first point', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 520,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Command Origin Canonical' } },
            note: '',
            date: '2026-04-01',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const drawing = glyph.findDrawingById('layer-1');
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );

        let pointer = { glyphX: 90, glyphY: 30 };
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockImplementation(() => pointer);
        const compileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});

        canvas.outlineEditor.setCommandKeyPressed(true);
        expect(canvas.outlineEditor.beginCommandPathDrawing()).toBe(true);

        pointer = { glyphX: 92, glyphY: 32 };

        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                naturalPos: { x: 92, y: 32 },
                originPos: { x: 90, y: 30 },
                snapTarget: expect.objectContaining({
                    xSource: expect.objectContaining({ source: 'origin' }),
                    ySource: expect.objectContaining({ source: 'origin' }),
                    snappedX: 90,
                    snappedY: 30
                })
            })
        );

        compileSpy.mockRestore();
        pointerSpy.mockRestore();
    });

    test('command-path preview line hides while cmd-hovering a different non-endpoint point', () => {
        const font = makeSinglePathFont(
            [
                { x: 0, y: 0, nodetype: 'Move', smooth: false },
                { x: 90, y: 30, nodetype: 'Line', smooth: false },
                { x: 150, y: 60, nodetype: 'Line', smooth: false }
            ],
            false
        );

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const drawing = glyph.findDrawingById('layer-1');
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 2 }
        ];

        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 180, glyphY: 90 });

        canvas.outlineEditor.setCommandKeyPressed(true);

        expect(canvas.outlineEditor.getCommandPathPreviewLine()).toEqual({
            start: { x: 150, y: 60 },
            end: { x: 180, y: 90 }
        });

        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 1
        };

        expect(canvas.outlineEditor.getCommandPathPreviewLine()).toBeNull();

        canvas.outlineEditor.hoveredPointIndex = null;

        expect(canvas.outlineEditor.getCommandPathPreviewLine()).toEqual({
            start: { x: 150, y: 60 },
            end: { x: 180, y: 90 }
        });

        pointerSpy.mockRestore();
    });

    test('command-path preview line stays visible while cmd-hovering an open endpoint so closing remains prioritized', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 40, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 120, y: 0, nodetype: 'Move', smooth: false },
                    { x: 80, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 1,
            nodeIndex: 1
        };

        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 80, glyphY: 0 });

        try {
            canvas.outlineEditor.setCommandKeyPressed(true);

            expect(canvas.outlineEditor.getCommandPathPreviewLine()).toEqual({
                start: { x: 40, y: 0 },
                end: { x: 80, y: 0 }
            });
        } finally {
            pointerSpy.mockRestore();
            modelBinding.restore();
        }
    });

    test('current command-path endpoint remains a node snap candidate when it sits on a vertical metric line', () => {
        const font = Font.fromData({
            upm: 1000,
            version: [1, 0],
            axes: [],
            instances: [],
            masters: [
                {
                    id: 'master-1',
                    name: { en: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: new Map()
                }
            ],
            glyphs: [
                {
                    name: 'A',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-1',
                            width: 520,
                            master: {
                                type: 'DefaultForMaster',
                                master: 'master-1'
                            },
                            shapes: [
                                {
                                    nodes: [
                                        { x: 80, y: 90, nodetype: 'Move' },
                                        { x: 120, y: 90, nodetype: 'Line' }
                                    ],
                                    closed: false
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ],
            names: { family_name: { en: 'Command Endpoint Candidate' } },
            note: '',
            date: '2026-04-01',
            features: {},
            first_kern_groups: {},
            second_kern_groups: {},
            custom_ot_values: [],
            variation_sequences: [],
            format_specific: {}
        });

        currentFontSpy.mockRestore();
        currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({ fontModel: font });
        window.currentFontModel = font;

        const glyph = font.findGlyph('A');
        const drawing = glyph.findDrawingById('layer-1');
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.renderVerticalMetrics = { xHeight: 90 };
        canvas.outlineEditor.activePathDrawingSession = {
            shapeIndex: 0,
            pathIndex: 0,
            edge: 'end',
            startedFromExistingPath: false,
            originNodeIndex: 0,
            segmentCount: 1
        };
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];

        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 118, glyphY: 88 });

        canvas.outlineEditor.setCommandKeyPressed(true);

        expect(canvas.outlineEditor.getSnapVisualizationState()).toEqual(
            expect.objectContaining({
                naturalPos: { x: 118, y: 88 },
                snapTarget: expect.objectContaining({
                    ySource: expect.objectContaining({ y: 90 }),
                    snappedY: 90
                })
            })
        );
        expect(
            canvas.outlineEditor.getSnapVisualizationState()?.snapTarget
                ?.snappedX
        ).not.toBe(120);

        pointerSpy.mockRestore();
    });

    test('cut tool on a smooth closed-path node opens the path and clears smoothness on both duplicates', () => {
        const font = makeSinglePathFont(
            [
                { x: 0, y: 0, nodetype: 'Line', smooth: false },
                { x: 20, y: 30, nodetype: 'OffCurve', smooth: false },
                { x: 40, y: 30, nodetype: 'OffCurve', smooth: false },
                { x: 60, y: 0, nodetype: 'Curve', smooth: true },
                { x: 120, y: 0, nodetype: 'Line', smooth: false }
            ],
            true
        );
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { glyph, drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.setActiveEditTool('cut');
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 3
        };

        const compileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            expect(drawing.shapes).toHaveLength(1);
            expect(drawing.paths[0].closed).toBe(false);
            expect(drawing.paths[0].nodes[0]).toEqual(
                expect.objectContaining({
                    x: 60,
                    y: 0,
                    nodetype: 'Move',
                    smooth: false
                })
            );
            expect(
                drawing.paths[0].nodes[drawing.paths[0].nodes.length - 1]
            ).toEqual(expect.objectContaining({ x: 60, y: 0, smooth: false }));
        } finally {
            compileSpy.mockRestore();
            modelBinding.restore();
        }
    });

    test('cut tool on an already-open path cuts it into two open paths at the clicked point', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 20, y: 30, nodetype: 'OffCurve', smooth: false },
                    { x: 40, y: 30, nodetype: 'OffCurve', smooth: false },
                    { x: 60, y: 0, nodetype: 'Curve', smooth: true },
                    { x: 120, y: 0, nodetype: 'Line', smooth: false },
                    { x: 0, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { glyph, drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.setActiveEditTool('cut');
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 3
        };

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            expect(drawing.shapes).toHaveLength(2);
            expect(drawing.paths[0].closed).toBe(false);
            expect(drawing.paths[1].closed).toBe(false);
            expect(
                drawing.paths[0].nodes[drawing.paths[0].nodes.length - 1]
            ).toEqual(expect.objectContaining({ x: 60, y: 0, smooth: false }));
            expect(drawing.paths[1].nodes[0]).toEqual(
                expect.objectContaining({
                    x: 60,
                    y: 0,
                    nodetype: 'Move',
                    smooth: false
                })
            );
            expect(canvas.outlineEditor.selectedPoints).toEqual([
                { contourIndex: 1, nodeIndex: 0 }
            ]);
        } finally {
            modelBinding.restore();
        }
    });

    test('cut tool keeps the new endpoint selected', () => {
        const font = makeSinglePathFont(
            [
                { x: 0, y: 0, nodetype: 'Line', smooth: false },
                { x: 20, y: 30, nodetype: 'OffCurve', smooth: false },
                { x: 40, y: 30, nodetype: 'OffCurve', smooth: false },
                { x: 60, y: 0, nodetype: 'Curve', smooth: true },
                { x: 120, y: 0, nodetype: 'Line', smooth: false }
            ],
            true
        );
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.setActiveEditTool('cut');
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 0,
            nodeIndex: 3
        };

        const compileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: false,
                ctrlKey: false
            });

            expect(canvas.outlineEditor.selectedPoints).toEqual([
                {
                    contourIndex: 0,
                    nodeIndex: 5
                }
            ]);
            expect(drawing.paths[0].closed).toBe(false);
        } finally {
            compileSpy.mockRestore();
            modelBinding.restore();
        }
    });

    test('cmd drawing extends the active path instead of inserting an add-point previewed node', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 40, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 100, y: 0, nodetype: 'Move', smooth: false },
                    { x: 160, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { glyph, drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.activePathDrawingSession = {
            shapeIndex: 0,
            pathIndex: 0,
            edge: 'end',
            startedFromExistingPath: false,
            originNodeIndex: 0,
            segmentCount: 0
        };
        canvas.outlineEditor.hoveredAddPointPreview = {
            shapeIndex: 1,
            pathIndex: 1,
            segmentId: 0,
            t: 0.5,
            point: { x: 130, y: 0 },
            segments: []
        };

        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 80, glyphY: 20 });
        const commitSpy = jest.spyOn(
            canvas.outlineEditor,
            'commitHoveredAddPointPreview'
        );
        const compileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(commitSpy).not.toHaveBeenCalled();
            expect(drawing.paths[0].nodes).toHaveLength(3);
            expect(drawing.paths[0].nodes[2]).toEqual(
                expect.objectContaining({ x: 80, y: 20, nodetype: 'Line' })
            );
            expect(drawing.paths[1].nodes).toHaveLength(2);
        } finally {
            compileSpy.mockRestore();
            commitSpy.mockRestore();
            pointerSpy.mockRestore();
            modelBinding.restore();
        }
    });

    test('cmd drawing extends the active path even when a neighboring glyph is hovered', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 40, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.hoveredGlyphIndex = 1;

        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockReturnValue({ glyphX: 560, glyphY: 20 });
        const compileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(drawing.paths[0].nodes).toHaveLength(3);
            expect(drawing.paths[0].nodes[2]).toEqual(
                expect.objectContaining({ x: 560, y: 20, nodetype: 'Line' })
            );
            expect(canvas.outlineEditor.activePathDrawingSession).toEqual(
                expect.objectContaining({
                    shapeIndex: 0,
                    pathIndex: 0,
                    edge: 'end'
                })
            );
        } finally {
            compileSpy.mockRestore();
            pointerSpy.mockRestore();
            modelBinding.restore();
        }
    });

    test('cmd drawing from a selected endpoint connects to another open path endpoint regardless of target direction', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 40, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 120, y: 0, nodetype: 'Move', smooth: false },
                    { x: 80, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { glyph, drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.hoveredPointIndex = {
            contourIndex: 1,
            nodeIndex: 1
        };

        const compileSpy = jest
            .spyOn(
                canvas.outlineEditor,
                'queueStructuralOutlineCompileFromModel'
            )
            .mockImplementation(() => {});

        try {
            canvas.outlineEditor.onSingleClick({
                clientX: 0,
                clientY: 0,
                detail: 1,
                shiftKey: false,
                altKey: false,
                metaKey: true,
                ctrlKey: false
            });

            expect(drawing.shapes).toHaveLength(1);
            expect(drawing.paths[0].closed).toBe(false);
            expect(drawing.paths[0].nodes.map((node) => node.x)).toEqual([
                0, 80, 120
            ]);
            expect(canvas.outlineEditor.selectedPoints).toEqual([
                { contourIndex: 0, nodeIndex: 1 }
            ]);
        } finally {
            compileSpy.mockRestore();
            modelBinding.restore();
        }
    });

    test('dragging an open endpoint onto another path endpoint connects the two paths and combines the nodes', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 80, y: 0, nodetype: 'Move', smooth: false },
                    { x: 120, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 40, y: 0, nodetype: 'Move', smooth: false },
                    { x: 0, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { glyph, drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.drawingData.shapes[0].nodes[0].x = 40;
        canvas.outlineEditor.drawingData.shapes[0].nodes[0].y = 0;

        const runOpenPathEndpointSnap = (oe) => {
            oe.isSnappedToCloseOpenPath = false;
            oe._snappedOpenPathEndpointTarget = null;
            const primaryPos = oe._getPrimaryDragNodePos();
            if (!primaryPos) return;
            const bestTarget = oe.findOpenPathEndpointSnapTarget(
                primaryPos.x,
                primaryPos.y
            );
            if (!bestTarget) return;
            oe.isSnappedToCloseOpenPath = true;
            oe._snappedOpenPathEndpointTarget = bestTarget;
        };
        try {
            runOpenPathEndpointSnap(canvas.outlineEditor);
            canvas.outlineEditor.onMouseUp({});

            expect(drawing.shapes).toHaveLength(1);
            expect(drawing.paths[0].closed).toBe(false);
            expect(drawing.paths[0].nodes.map((node) => node.x)).toEqual([
                120, 40, 0
            ]);
            expect(canvas.outlineEditor.selectedPoints).toEqual([
                { contourIndex: 0, nodeIndex: 1 }
            ]);
        } finally {
            modelBinding.restore();
        }
    });

    test('dragging an open curved endpoint onto another curved endpoint smooths the combined node when both handles align', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 20, y: 0, nodetype: 'OffCurve', smooth: false },
                    { x: 40, y: 0, nodetype: 'OffCurve', smooth: false },
                    { x: 60, y: 0, nodetype: 'Curve', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 100, y: 0, nodetype: 'Move', smooth: false },
                    { x: 120, y: 0, nodetype: 'OffCurve', smooth: false },
                    { x: 140, y: 0, nodetype: 'OffCurve', smooth: false },
                    { x: 160, y: 0, nodetype: 'Curve', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 3 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.drawingData.shapes[0].nodes[3].x = 100;
        canvas.outlineEditor.drawingData.shapes[0].nodes[3].y = 0;

        const runOpenPathEndpointSnap = (oe) => {
            oe.isSnappedToCloseOpenPath = false;
            oe._snappedOpenPathEndpointTarget = null;
            const primaryPos = oe._getPrimaryDragNodePos();
            if (!primaryPos) return;
            const bestTarget = oe.findOpenPathEndpointSnapTarget(
                primaryPos.x,
                primaryPos.y
            );
            if (!bestTarget) return;
            oe.isSnappedToCloseOpenPath = true;
            oe._snappedOpenPathEndpointTarget = bestTarget;
        };
        try {
            runOpenPathEndpointSnap(canvas.outlineEditor);
            canvas.outlineEditor.onMouseUp({});

            expect(drawing.shapes).toHaveLength(1);
            expect(drawing.paths[0].closed).toBe(false);
            expect(drawing.paths[0].nodes[3]).toEqual(
                expect.objectContaining({ x: 100, y: 0, smooth: true })
            );
        } finally {
            modelBinding.restore();
        }
    });

    test('dragging an endpoint as part of a multi-point selection still connects open paths', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 80, y: 0, nodetype: 'Move', smooth: false },
                    { x: 120, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 40, y: 0, nodetype: 'Move', smooth: false },
                    { x: 0, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 },
            { contourIndex: 0, nodeIndex: 1 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor._dragConnectionSourcePoint = {
            contourIndex: 0,
            nodeIndex: 0
        };
        canvas.outlineEditor.drawingData.shapes[0].nodes[0].x = 40;
        canvas.outlineEditor.drawingData.shapes[0].nodes[0].y = 0;

        const runOpenPathEndpointSnap = (oe) => {
            oe.isSnappedToCloseOpenPath = false;
            oe._snappedOpenPathEndpointTarget = null;
            const primaryPos = oe._getPrimaryDragNodePos();
            if (!primaryPos) return;
            const bestTarget = oe.findOpenPathEndpointSnapTarget(
                primaryPos.x,
                primaryPos.y
            );
            if (!bestTarget) return;
            oe.isSnappedToCloseOpenPath = true;
            oe._snappedOpenPathEndpointTarget = bestTarget;
        };
        try {
            runOpenPathEndpointSnap(canvas.outlineEditor);
            canvas.outlineEditor.onMouseUp({});

            expect(drawing.shapes).toHaveLength(1);
            expect(drawing.paths[0].nodes.map((node) => node.x)).toEqual([
                120, 40, 0
            ]);
        } finally {
            modelBinding.restore();
        }
    });

    test('lifting a coincident open endpoint away and returning it in the same drag closes the contour and restores smoothness when aligned', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 0, y: 0, nodetype: 'Move', smooth: false },
                    { x: 100, y: 0, nodetype: 'Line', smooth: false },
                    { x: 60, y: 0, nodetype: 'OffCurve', smooth: false },
                    { x: -20, y: 0, nodetype: 'OffCurve', smooth: false },
                    { x: 0, y: 0, nodetype: 'Curve', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor._dragConnectionSourcePoint = {
            contourIndex: 0,
            nodeIndex: 0
        };
        canvas.outlineEditor._dragStartEndpointsCoincident = true;
        canvas.outlineEditor._dragSeparatedFromCoincidentEndpointPair = false;

        const runOpenPathEndpointSnap = (oe) => {
            oe.isSnappedToCloseOpenPath = false;
            oe._snappedOpenPathEndpointTarget = null;
            const primaryPos = oe._getPrimaryDragNodePos();
            if (!primaryPos) return;
            const bestTarget = oe.findOpenPathEndpointSnapTarget(
                primaryPos.x,
                primaryPos.y
            );
            if (!bestTarget) return;
            oe.isSnappedToCloseOpenPath = true;
            oe._snappedOpenPathEndpointTarget = bestTarget;
        };
        try {
            canvas.outlineEditor.drawingData.shapes[0].nodes[0].x = 200;
            canvas.outlineEditor.drawingData.shapes[0].nodes[0].y = 0;
            runOpenPathEndpointSnap(canvas.outlineEditor);
            expect(canvas.outlineEditor.isSnappedToCloseOpenPath).toBe(false);

            canvas.outlineEditor.drawingData.shapes[0].nodes[0].x = 0;
            canvas.outlineEditor.drawingData.shapes[0].nodes[0].y = 0;
            runOpenPathEndpointSnap(canvas.outlineEditor);
            expect(canvas.outlineEditor.isSnappedToCloseOpenPath).toBe(true);

            canvas.outlineEditor.onMouseUp({});

            expect(drawing.paths[0].closed).toBe(true);
            expect(drawing.paths[0].nodes[0].x).toBe(0);
            expect(drawing.paths[0].nodes[0].y).toBe(0);
            expect(drawing.paths[0].nodes[0].smooth).toBe(true);
        } finally {
            modelBinding.restore();
        }
    });

    test('dragging an endpoint connection also connects any other coincident open endpoints in the same sync', () => {
        const font = makeFontWithShapes([
            {
                nodes: [
                    { x: 80, y: 0, nodetype: 'Move', smooth: false },
                    { x: 120, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 40, y: 0, nodetype: 'Move', smooth: false },
                    { x: 0, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 240, y: 0, nodetype: 'Move', smooth: false },
                    { x: 200, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            },
            {
                nodes: [
                    { x: 200, y: 0, nodetype: 'Move', smooth: false },
                    { x: 160, y: 0, nodetype: 'Line', smooth: false }
                ],
                closed: false
            }
        ]);
        window.currentFontModel = font;
        const modelBinding = bindActiveGlyphModel(canvas, font);
        const { drawing } = modelBinding;
        canvas.getCurrentGlyphName = jest.fn(() => 'A');
        activateEditableDrawing(
            canvas,
            JSON.parse(JSON.stringify(drawing.toJSON()))
        );
        window.changeBridge = {
            beginTransaction: jest.fn(),
            endTransaction: jest.fn(),
            syncGlyphFromJson: jest.fn()
        };

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 0 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.drawingData.shapes[0].nodes[0].x = 40;
        canvas.outlineEditor.drawingData.shapes[0].nodes[0].y = 0;

        const runOpenPathEndpointSnap = (oe) => {
            oe.isSnappedToCloseOpenPath = false;
            oe._snappedOpenPathEndpointTarget = null;
            const primaryPos = oe._getPrimaryDragNodePos();
            if (!primaryPos) return;
            const bestTarget = oe.findOpenPathEndpointSnapTarget(
                primaryPos.x,
                primaryPos.y
            );
            if (!bestTarget) return;
            oe.isSnappedToCloseOpenPath = true;
            oe._snappedOpenPathEndpointTarget = bestTarget;
        };
        try {
            runOpenPathEndpointSnap(canvas.outlineEditor);
            canvas.outlineEditor.onMouseUp({});

            expect(drawing.shapes).toHaveLength(2);
            expect(drawing.paths[0].nodes.map((node) => node.x)).toEqual([
                120, 40, 0
            ]);
            expect(drawing.paths[1].nodes.map((node) => node.x)).toEqual([
                240, 200, 160
            ]);
            expect(window.changeBridge.syncGlyphFromJson).toHaveBeenCalledTimes(
                1
            );
        } finally {
            modelBinding.restore();
        }
    });

    test('drawOutlineEditor marks duplicate node positions with a red circle underline even across separate paths', () => {
        canvas.textRunEditor.selectedGlyphIndex = 0;
        canvas.textRunEditor.shapedGlyphs = [{ ax: 520, dx: 0, dy: 0, g: 0 }];
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [{ x: 40, y: 0, nodetype: 'Move', smooth: false }],
                    closed: false
                },
                {
                    nodes: [{ x: 40, y: 0, nodetype: 'Move', smooth: false }],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });

        canvas.renderer.ctx.arc.mockClear();
        canvas.renderer.ctx.lineTo.mockClear();
        canvas.renderer.ctx.stroke.mockClear();

        canvas.renderer.drawOutlineEditor();

        expect(canvas.renderer.ctx.arc).toHaveBeenCalledWith(
            0,
            0,
            expect.any(Number),
            0,
            Math.PI * 2
        );
        const moveCalls = canvas.renderer.ctx.moveTo.mock.calls;
        const lineCalls = canvas.renderer.ctx.lineTo.mock.calls;
        const drewHorizontalUnderline = moveCalls.some(([moveX, moveY]) =>
            lineCalls.some(
                ([lineX, lineY]) =>
                    moveY === lineY &&
                    Math.abs(moveX + lineX) < 0.001 &&
                    Math.abs(moveX) > 0
            )
        );
        expect(drewHorizontalUnderline).toBe(true);
        expect(canvas.renderer.ctx.stroke).toHaveBeenCalled();
    });

    test('a snapped curved open endpoint does not keep dragging its attached handle after the endpoint is pinned', () => {
        activateEditableDrawing(canvas, {
            width: 520,
            shapes: [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 20, y: 30, nodetype: 'OffCurve', smooth: false },
                        { x: 40, y: 30, nodetype: 'OffCurve', smooth: false },
                        { x: 60, y: 0, nodetype: 'Curve', smooth: false }
                    ],
                    closed: false
                },
                {
                    nodes: [
                        { x: 70, y: 0, nodetype: 'Move', smooth: false },
                        { x: 120, y: 30, nodetype: 'OffCurve', smooth: false },
                        { x: 140, y: 30, nodetype: 'OffCurve', smooth: false },
                        { x: 160, y: 0, nodetype: 'Curve', smooth: false }
                    ],
                    closed: false
                }
            ],
            anchors: [],
            guides: []
        });

        canvas.outlineEditor.selectedPoints = [
            { contourIndex: 0, nodeIndex: 3 }
        ];
        canvas.outlineEditor.isDraggingPoint = true;
        canvas.outlineEditor.lastGlyphX = null;
        canvas.outlineEditor.lastGlyphY = null;
        canvas.outlineEditor._snapDragStartMouseX = null;
        canvas.outlineEditor._snapDragStartMouseY = null;
        canvas.outlineEditor._snapDragStartNodePos = null;
        canvas.outlineEditor._snapCandidateCache = null;
        canvas.outlineEditor._dragStartEndpointsCoincident = false;

        let pointer = { glyphX: 70, glyphY: 0 };
        const pointerSpy = jest
            .spyOn(canvas.outlineEditor, 'transformMouseToComponentSpace')
            .mockImplementation(() => pointer);
        const renderSpy = jest
            .spyOn(canvas, 'render')
            .mockImplementation(() => {});
        const propertySpy = jest
            .spyOn(canvas, 'updatePropertyPanel')
            .mockImplementation(() => {});
        const saveSpy = jest
            .spyOn(canvas.outlineEditor, 'saveDrawingData')
            .mockResolvedValue(undefined);

        try {
            canvas.outlineEditor._handleDrag({
                clientX: 0,
                clientY: 0,
                shiftKey: false,
                altKey: false
            });

            const snappedHandle = {
                x: canvas.outlineEditor.drawingData.shapes[0].nodes[2].x,
                y: canvas.outlineEditor.drawingData.shapes[0].nodes[2].y
            };
            expect(canvas.outlineEditor.drawingData.shapes[0].nodes[3]).toEqual(
                expect.objectContaining({ x: 70, y: 0 })
            );

            pointer = { glyphX: 74, glyphY: 2 };
            canvas.outlineEditor._handleDrag({
                clientX: 0,
                clientY: 0,
                shiftKey: false,
                altKey: false
            });

            expect(canvas.outlineEditor.drawingData.shapes[0].nodes[3]).toEqual(
                expect.objectContaining({ x: 70, y: 0 })
            );
            expect(canvas.outlineEditor.drawingData.shapes[0].nodes[2]).toEqual(
                expect.objectContaining(snappedHandle)
            );
        } finally {
            pointerSpy.mockRestore();
            renderSpy.mockRestore();
            propertySpy.mockRestore();
            saveSpy.mockRestore();
        }
    });

    test('restores node and anchor selections through the active layer model', () => {
        const font = makeFontWithShapes(
            [
                {
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Move', smooth: false },
                        { x: 120, y: 0, nodetype: 'Line', smooth: false }
                    ],
                    closed: false
                }
            ],
            [{ name: 'top', x: 60, y: 100 }]
        );
        window.currentFontModel = font;
        window.glyphCanvas = canvas;
        const modelBinding = bindActiveGlyphModel(canvas, font);

        try {
            activateEditableDrawing(
                canvas,
                JSON.parse(JSON.stringify(modelBinding.drawing.toJSON()))
            );
            canvas.outlineEditor.selectedPoints = [
                { contourIndex: 0, nodeIndex: 1 }
            ];
            canvas.outlineEditor.selectedAnchors = [0];

            const savedSelection = [...modelBinding.drawing.selection];
            expect(savedSelection).toHaveLength(2);

            canvas.outlineEditor.selectedPoints = [];
            canvas.outlineEditor.selectedAnchors = [];
            modelBinding.drawing.selection = savedSelection;

            expect(canvas.outlineEditor.selectedPoints).toEqual([
                { contourIndex: 0, nodeIndex: 1 }
            ]);
            expect(canvas.outlineEditor.selectedAnchors).toEqual([0]);
        } finally {
            modelBinding.restore();
        }
    });
});
