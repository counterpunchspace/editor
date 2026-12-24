const { Font, Drawing } = require('../js/babelfont-model');
const { GlyphCanvas } = require('../js/glyph-canvas');
const {
    applyDrawingOffsetToWorkingCopy,
    stripDrawingOffsetFromWorkingCopy,
    bakeFontDrawingOffsetsForExport,
    isWorkingCopyWithOffsetApplied
} = require('../js/x-translation-utils');

function makeFontData({ baseOffset = 40, compositeOffset = 25 } = {}) {
    return {
        upm: 1000,
        version: [1, 0],
        names: { family_name: { dflt: 'OffsetParityTest' } },
        axes: [
            {
                id: 'wght',
                tag: 'wght',
                name: { dflt: 'Weight' },
                min: 400,
                default: 400,
                max: 700
            }
        ],
        masters: [
            {
                id: 'm1',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                metrics: {},
                guides: [],
                kerning: {}
            }
        ],
        instances: [],
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                exported: true,
                codepoints: [65],
                layers: [
                    {
                        id: 'm1',
                        width: 600,
                        offset: baseOffset,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                id: 'p1',
                                closed: true,
                                format_specific: { custom: 'keep-ref' },
                                nodes: [
                                    { id: 'n1', x: 10, y: 0, nodetype: 'Line' },
                                    {
                                        id: 'n2',
                                        x: 210,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'n3',
                                        x: 110,
                                        y: 700,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ],
                        anchors: [{ id: 'a1', name: 'top', x: 110, y: 700 }],
                        guides: [{ id: 'g1', pos: { x: 0, y: 350, angle: 0 } }],
                        format_specific: { layerTag: 'preserve-me' }
                    }
                ]
            },
            {
                name: 'B',
                category: 'Base',
                exported: true,
                codepoints: [66],
                layers: [
                    {
                        id: 'm1',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                id: 'pb1',
                                closed: true,
                                nodes: [
                                    {
                                        id: 'nb1',
                                        x: 20,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'nb2',
                                        x: 120,
                                        y: 0,
                                        nodetype: 'Line'
                                    },
                                    {
                                        id: 'nb3',
                                        x: 120,
                                        y: 500,
                                        nodetype: 'Line'
                                    }
                                ]
                            }
                        ]
                    }
                ]
            },
            {
                name: 'Acopy',
                category: 'Base',
                exported: true,
                codepoints: [],
                layers: [
                    {
                        id: 'm1',
                        width: 700,
                        offset: compositeOffset,
                        master: { type: 'DefaultForMaster', master: 'm1' },
                        shapes: [
                            {
                                id: 'c1',
                                reference: 'A',
                                transform: {
                                    translation: [100, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                }
                            }
                        ],
                        anchors: [{ id: 'ac1', name: 'top', x: 200, y: 720 }]
                    }
                ]
            }
        ]
    };
}

const cloneJson = (v) => JSON.parse(JSON.stringify(v));

describe('Drawing.calculateBoundingBox with offset and working copies', () => {
    test('stored-space drawing applies offset once; real-space working copy does not double-count', () => {
        const fontData = makeFontData({ baseOffset: 40 });
        const font = new Font(fontData);
        const drawing = font.findGlyph('A').drawings[0];

        // Model JS fallback path (without RustDoc): stored x in [10, 210] + offset 40 => [50, 250]
        const origGetAddr = drawing._getRustDocAddress.bind(drawing);
        drawing._getRustDocAddress = () => null;
        const modelBounds = drawing.getBoundingBox(false);
        drawing._getRustDocAddress = origGetAddr;
        expect(modelBounds).toEqual({
            minX: 50,
            minY: 0,
            maxX: 250,
            maxY: 700,
            width: 200,
            height: 700
        });

        // Direct static call on stored-space raw data
        const storedBounds = Drawing.calculateBoundingBox(
            fontData.glyphs[0].layers[0],
            true
        );
        expect(storedBounds.minX).toBe(50);
        expect(storedBounds.maxX).toBe(250);

        // Real-space canvas working copy produced by applyDrawingOffsetToWorkingCopy
        const working = cloneJson(fontData.glyphs[0].layers[0]);
        applyDrawingOffsetToWorkingCopy(working);
        expect(isWorkingCopyWithOffsetApplied(working)).toBe(true);
        expect(working.shapes[0].nodes[0].x).toBe(50);

        // Calling applyDrawingOffsetToWorkingCopy a second time is idempotent
        applyDrawingOffsetToWorkingCopy(working);
        expect(working.shapes[0].nodes[0].x).toBe(50);

        // calculateBoundingBox on working copy must NOT double-count offset=40
        const workingBounds = Drawing.calculateBoundingBox(working, true);
        expect(workingBounds.minX).toBe(50);
        expect(workingBounds.maxX).toBe(250);

        // Survives JSON clone and object spread (as used in outline-editor)
        const clonedWorking = { ...cloneJson(working) };
        const clonedBounds = Drawing.calculateBoundingBox(clonedWorking, true);
        expect(clonedBounds.minX).toBe(50);
        expect(clonedBounds.maxX).toBe(250);

        // Explicit option also prevents double-counting even on unmarked real-space objects
        const unmarkedRealSpace = {
            ...fontData.glyphs[0].layers[0],
            shapes: [
                {
                    id: 'p1',
                    closed: true,
                    nodes: [
                        { id: 'n1', x: 50, y: 0, nodetype: 'Line' },
                        { id: 'n2', x: 250, y: 0, nodetype: 'Line' },
                        { id: 'n3', x: 150, y: 700, nodetype: 'Line' }
                    ]
                }
            ]
        };
        const explicitBounds = Drawing.calculateBoundingBox(
            unmarkedRealSpace,
            false,
            undefined,
            undefined,
            undefined,
            { coordinatesInRealSpace: true }
        );
        expect(explicitBounds.minX).toBe(50);
        expect(explicitBounds.maxX).toBe(250);
    });

    test('composite bounding box includes both referenced component offset and composite offset', () => {
        // Base A: stored [10..210], offset 40 => display [50..250]
        // Acopy: component A at stored tx=100, Acopy offset=25 => display [50+100+25 .. 250+100+25] = [175..375]
        const fontData = makeFontData({ baseOffset: 40, compositeOffset: 25 });
        const font = new Font(fontData);
        const compDrawing = font.findGlyph('Acopy').drawings[0];

        const storedBbox = Drawing.calculateBoundingBox(
            fontData.glyphs[2].layers[0],
            false,
            font,
            'm1',
            compDrawing
        );
        expect(storedBbox.minX).toBe(175);
        expect(storedBbox.maxX).toBe(375);

        const workingComp = cloneJson(fontData.glyphs[2].layers[0]);
        applyDrawingOffsetToWorkingCopy(workingComp);
        const workingBbox = Drawing.calculateBoundingBox(
            workingComp,
            false,
            font,
            'm1',
            compDrawing
        );
        expect(workingBbox.minX).toBe(175);
        expect(workingBbox.maxX).toBe(375);
    });
});

describe('x-translation-utils structural sharing', () => {
    test('stripDrawingOffsetFromWorkingCopy clones only geometry and shares non-geometry by reference', () => {
        const fontData = makeFontData({ baseOffset: 35 });
        const layer = fontData.glyphs[0].layers[0];
        applyDrawingOffsetToWorkingCopy(layer);
        expect(layer.shapes[0].nodes[0].x).toBe(45);
        expect(layer.anchors[0].x).toBe(145);

        const stripped = stripDrawingOffsetFromWorkingCopy(layer);
        expect(stripped).not.toBe(layer);
        expect(stripped._offsetApplied).toBeUndefined();
        expect(stripped.offset).toBe(35);
        expect(stripped.shapes[0].nodes[0].x).toBe(10);
        expect(stripped.anchors[0].x).toBe(110);

        // Original working copy stays in real space
        expect(layer.shapes[0].nodes[0].x).toBe(45);
        expect(layer._offsetApplied).toBe(true);

        // Non-geometry fields are shared by reference (no JSON.parse/stringify)
        expect(stripped.format_specific).toBe(layer.format_specific);
        expect(stripped.guides).toBe(layer.guides);
        expect(stripped.shapes[0].format_specific).toBe(
            layer.shapes[0].format_specific
        );
    });

    test('bakeFontDrawingOffsetsForExport structurally shares untouched glyphs, layers, and tables', () => {
        const fontData = makeFontData({ baseOffset: 40, compositeOffset: 0 });
        const baked = bakeFontDrawingOffsetsForExport(fontData);

        expect(baked).not.toBe(fontData);
        // Font-level tables shared by reference
        expect(baked.axes).toBe(fontData.axes);
        expect(baked.masters).toBe(fontData.masters);
        expect(baked.names).toBe(fontData.names);
        expect(baked.instances).toBe(fontData.instances);

        // Untouched glyph B (no offset field) shared by reference
        expect(baked.glyphs[1]).toBe(fontData.glyphs[1]);
        expect(baked.glyphs[1].layers[0]).toBe(fontData.glyphs[1].layers[0]);

        // Offset glyph A has baked coordinates, offset dropped, non-geometry shared
        const bakedLayerA = baked.glyphs[0].layers[0];
        expect(bakedLayerA.offset).toBeUndefined();
        expect(bakedLayerA.shapes[0].nodes[0].x).toBe(50);
        expect(bakedLayerA.anchors[0].x).toBe(150);
        expect(bakedLayerA.guides).toBe(fontData.glyphs[0].layers[0].guides);
        expect(bakedLayerA.format_specific).toBe(
            fontData.glyphs[0].layers[0].format_specific
        );

        // Original fontData not mutated
        expect(fontData.glyphs[0].layers[0].offset).toBe(40);
        expect(fontData.glyphs[0].layers[0].shapes[0].nodes[0].x).toBe(10);
    });
});

describe('babelfont-model component & geometry writer offset parity', () => {
    test('Component.transform getter/setter translates between stored and display space', () => {
        const font = new Font(
            makeFontData({ baseOffset: 40, compositeOffset: 25 })
        );
        const drawing = font.findGlyph('Acopy').drawings[0];
        const comp = drawing.shapes[0].asComponent();

        // Stored translation is [100, 0], offset is 25 => display is [125, 0]
        expect(comp.transform.translation[0]).toBe(125);
        expect(comp.transform.translation[1]).toBe(0);
        expect([...comp.transform.translation]).toEqual([125, 0]);

        // Mutate translation[0] in display space => stored becomes 160 - 25 = 135
        comp.transform.translation[0] = 160;
        expect(comp.transform.translation[0]).toBe(160);
        expect(drawing.toJSON().shapes[0].transform.translation[0]).toBe(135);

        // Assign translation tuple in display space
        comp.transform.translation = [225, 10];
        expect(comp.transform.translation[0]).toBe(225);
        expect(drawing.toJSON().shapes[0].transform.translation).toEqual([
            200, 10
        ]);

        // Assign whole transform object without mutating caller input
        const inputTransform = {
            translation: [325, 20],
            scale: [1, 1],
            rotation: 0,
            skew: [0, 0]
        };
        comp.transform = inputTransform;
        expect(inputTransform.translation).toEqual([325, 20]);
        expect(comp.transform.translation[0]).toBe(325);
        expect(drawing.toJSON().shapes[0].transform.translation).toEqual([
            300, 20
        ]);
    });

    test('Component.getTransformedPaths, decompose, and Drawing.getAllPaths honor offsets', () => {
        const font = new Font(
            makeFontData({ baseOffset: 40, compositeOffset: 25 })
        );
        const drawing = font.findGlyph('Acopy').drawings[0];
        const comp = drawing.shapes[0].asComponent();

        // A display: [50, 250, 150]; Acopy stored tx=100, offset=25 => display tx=125
        // Transformed A nodes: x = [175, 375, 275]
        const transformed = comp.getTransformedPaths();
        expect(transformed).toHaveLength(1);
        expect(transformed[0].nodes.map((n) => n.x)).toEqual([175, 375, 275]);

        // Decompose (JS fallback path) into Acopy (offset=25): stored x should be [150, 350, 250], display x [175, 375, 275]
        const origGetAddr = drawing._getRustDocAddress.bind(drawing);
        drawing._getRustDocAddress = () => null;
        const count = comp.decompose();
        drawing._getRustDocAddress = origGetAddr;
        expect(count).toBe(1);
        const decomposedPath = drawing.shapes[0].asPath();
        expect(decomposedPath.nodes.map((n) => n.x)).toEqual([175, 375, 275]);
        expect(drawing.toJSON().shapes[0].nodes.map((n) => n.x)).toEqual([
            150, 350, 250
        ]);

        // Drawing.getAllPaths returns display-space coordinates
        const allPaths = drawing.getAllPaths();
        expect(allPaths[0].nodes.map((n) => n.x)).toEqual([175, 375, 275]);
    });

    test('Path.insertNode, Drawing.addAnchor, and Drawing.addComponent subtract drawing.offset', () => {
        const font = new Font(makeFontData({ baseOffset: 40 }));
        const drawing = font.findGlyph('A').drawings[0];
        const path = drawing.shapes[0].asPath();

        // Path.insertNode & appendNode
        const inserted = path.insertNode(1, 140, 200, 'Line');
        expect(inserted.x).toBe(140);
        expect(drawing.toJSON().shapes[0].nodes[1].x).toBe(100);

        const appended = path.appendNode(240, 300, 'Line');
        expect(appended.x).toBe(240);
        expect(
            drawing.toJSON().shapes[0].nodes[
                drawing.toJSON().shapes[0].nodes.length - 1
            ].x
        ).toBe(200);

        // Drawing.addAnchor
        const anchor = drawing.addAnchor(290, 500, 'bottom');
        expect(anchor.x).toBe(290);
        expect(drawing.toJSON().anchors[1].x).toBe(250);

        // Drawing.addComponent with 6-element affine array and default identity
        const addedComp = drawing.addComponent('B', [1, 0, 0, 1, 240, 50]);
        expect(addedComp.transform.translation[0]).toBe(240);
        expect(addedComp.transform.translation[1]).toBe(50);
        expect(drawing.toJSON().shapes[1].transform.translation).toEqual([
            200, 50
        ]);

        const identityComp = drawing.addComponent('B');
        expect(identityComp.transform.translation[0]).toBe(0);
        expect(drawing.toJSON().shapes[2].transform.translation).toEqual([
            -40, 0
        ]);
    });

    test('syncCurrentOutlineDrawingDataFromModel applies drawing offset to working copy', () => {
        const font = new Font(makeFontData({ baseOffset: 40 }));
        const drawing = font.findGlyph('A').drawings[0];
        const fakeCanvas = {
            outlineEditor: {
                selectedDrawingId: 'm1',
                drawingData: { id: 'm1', isInterpolated: false }
            }
        };
        GlyphCanvas.prototype.syncCurrentOutlineDrawingDataFromModel.call(
            fakeCanvas,
            drawing
        );
        const working = fakeCanvas.outlineEditor.drawingData;
        expect(isWorkingCopyWithOffsetApplied(working)).toBe(true);
        expect(working.offset).toBe(40);
        expect(working.shapes[0].nodes[0].x).toBe(50);
        expect(working.anchors[0].x).toBe(150);
    });
});
