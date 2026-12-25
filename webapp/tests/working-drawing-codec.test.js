/**
 * Phase 55B: Unit tests for the branded `working-drawing-codec.ts` boundary
 * between logical storage drawings and canvas working drawings.
 */

const {
    toCanvasWorkingDrawing,
    toLogicalDrawingPatch,
    shiftWorkingDrawingOffset,
    stripOffsetAppliedForCompile,
    asLogicalDrawingForFingerprint
} = require('../js/glyph-canvas/working-drawing-codec');

describe('Phase 55B: working-drawing-codec', () => {
    const makeLogicalLayer = (offset = 40) => ({
        id: 'M1',
        width: 600,
        offset,
        shapes: [
            {
                nodes: [
                    { x: 100, y: 0, nodetype: 'Line' },
                    { x: 200, y: 500, nodetype: 'Line' }
                ],
                closed: true
            }
        ],
        anchors: [{ name: 'top', x: 150, y: 700 }]
    });

    test('toCanvasWorkingDrawing shifts shapes & anchors by offset and stamps _offsetApplied', () => {
        const layer = makeLogicalLayer(40);
        const working = toCanvasWorkingDrawing(layer);

        expect(working._offsetApplied).toBe(true);
        expect(working.offset).toBe(40);
        expect(working.shapes[0].nodes[0].x).toBe(140);
        expect(working.shapes[0].nodes[1].x).toBe(240);
        expect(working.anchors[0].x).toBe(190);

        // Idempotent when called again on an already-applied working copy
        toCanvasWorkingDrawing(working);
        expect(working.shapes[0].nodes[0].x).toBe(140);
    });

    test('toCanvasWorkingDrawing({ alreadyApplied: true, offset }) stamps without double-shifting', () => {
        const layer = makeLogicalLayer(0);
        delete layer.offset;
        const working = toCanvasWorkingDrawing(layer, {
            alreadyApplied: true,
            offset: 25
        });

        expect(working.offset).toBe(25);
        expect(working._offsetApplied).toBe(true);
        expect(working.shapes[0].nodes[0].x).toBe(100);
    });

    test('toLogicalDrawingPatch unshifts shapes & anchors, strips _offsetApplied, and can preserve resting shapes', () => {
        const working = toCanvasWorkingDrawing(makeLogicalLayer(40));
        working._restingShapesSnapshot = [
            { reference: 'a', transform: { translation: [0, 0] } }
        ];

        const logical = toLogicalDrawingPatch(working);
        expect('_offsetApplied' in logical).toBe(false);
        expect('_restingShapesSnapshot' in logical).toBe(false);
        expect(logical.offset).toBe(40);
        expect(logical.shapes[0].nodes[0].x).toBe(100);
        expect(logical.anchors[0].x).toBe(150);

        const restingShapes = [
            { reference: 'a', transform: { translation: [0, 0] } }
        ];
        const withResting = toLogicalDrawingPatch(working, {
            preserveRestingShapes: restingShapes
        });
        expect(withResting.shapes).toBe(restingShapes);
        expect('_offsetApplied' in withResting).toBe(false);
    });

    test('shiftWorkingDrawingOffset increments offset, normalizes zero, and marks _offsetApplied', () => {
        const working = toCanvasWorkingDrawing(makeLogicalLayer(20));
        shiftWorkingDrawingOffset(working, 15);
        expect(working.offset).toBe(35);
        expect(working._offsetApplied).toBe(true);

        shiftWorkingDrawingOffset(working, -35);
        expect(Object.is(working.offset, 0)).toBe(true);
        expect(working._offsetApplied).toBe(true);
    });

    test('stripOffsetAppliedForCompile strips offset when _offsetApplied is true, preserves logical offset otherwise', () => {
        const working = toCanvasWorkingDrawing(makeLogicalLayer(30));
        working._verticalMetrics = { ascender: 800 };
        const stripped = stripOffsetAppliedForCompile(working, {
            resolvedWidth: 620,
            stripVisualMetadata: true
        });
        expect(stripped).not.toBe(working);
        expect(stripped.width).toBe(620);
        expect('offset' in stripped).toBe(false);
        expect('_offsetApplied' in stripped).toBe(false);
        expect('_verticalMetrics' in stripped).toBe(false);

        const logical = makeLogicalLayer(30);
        const untouched = stripOffsetAppliedForCompile(logical);
        expect(untouched).toBe(logical);
        expect(untouched.offset).toBe(30);
    });

    test('asLogicalDrawingForFingerprint passes logical drawings through and converts working drawings', () => {
        const logical = makeLogicalLayer(30);
        expect(asLogicalDrawingForFingerprint(logical)).toBe(logical);

        const working = toCanvasWorkingDrawing(makeLogicalLayer(30));
        const normalized = asLogicalDrawingForFingerprint(working);
        expect(normalized).not.toBe(working);
        expect('_offsetApplied' in normalized).toBe(false);
        expect(normalized.shapes[0].nodes[0].x).toBe(100);
    });
});
