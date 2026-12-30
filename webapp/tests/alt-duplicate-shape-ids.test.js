import { ensureShapeIds } from '../js/yjs-prelim';
import { OutlineEditor } from '../js/glyph-canvas/outline-editor';

const cloneJson = (v) => JSON.parse(JSON.stringify(v));

describe('PM-1: Alt-duplicate shape & node ID stripping and ensureShapeIds deduplication', () => {
    test('ensureShapeIds preserves first occurrence and deduplicates colliding shape and node IDs', () => {
        const shapes = [
            {
                id: 'shape-1',
                closed: true,
                nodes: [
                    { id: 'node-a', x: 0, y: 0, nodetype: 'Line' },
                    { id: 'node-b', x: 100, y: 0, nodetype: 'Line' }
                ]
            },
            {
                id: 'shape-1',
                closed: true,
                nodes: [
                    { id: 'node-a', x: 50, y: 50, nodetype: 'Line' },
                    { id: 'node-b', x: 150, y: 50, nodetype: 'Line' },
                    { id: 'node-a', x: 150, y: 150, nodetype: 'Line' }
                ]
            }
        ];

        ensureShapeIds(shapes);

        expect(shapes[0].id).toBe('shape-1');
        expect(shapes[0].nodes[0].id).toBe('node-a');
        expect(shapes[0].nodes[1].id).toBe('node-b');

        expect(shapes[1].id).not.toBe('shape-1');
        expect(typeof shapes[1].id).toBe('string');
        expect(shapes[1].id.length).toBeGreaterThan(0);

        const allNodeIds = [
            ...shapes[0].nodes.map((n) => n.id),
            ...shapes[1].nodes.map((n) => n.id)
        ];
        expect(new Set(allNodeIds).size).toBe(allNodeIds.length);
    });

    test('_materializePendingAltDuplicateDrag strips shape and node IDs before calling addShape', () => {
        const originalShape = {
            id: 'orig-shape-id',
            closed: true,
            nodes: [
                { id: 'orig-n1', x: 0, y: 0, nodetype: 'Line' },
                { id: 'orig-n2', x: 100, y: 0, nodetype: 'Line' }
            ]
        };
        const drawingData = {
            shapes: [cloneJson(originalShape)]
        };
        const addedInputs = [];
        const drawingModel = {
            shapes: [
                {
                    toJSON: () => cloneJson(originalShape)
                }
            ],
            addShape(shape) {
                addedInputs.push(cloneJson(shape));
                const assigned = {
                    ...shape,
                    id: 'fresh-shape-id',
                    nodes: shape.nodes.map((n, i) => ({
                        ...n,
                        id: `fresh-n${i}`
                    }))
                };
                drawingData.shapes.push(assigned);
                return { toJSON: () => assigned };
            }
        };

        const editor = Object.create(OutlineEditor.prototype);
        editor._pendingAltDuplicateDrag = {
            duplicated: false,
            sourceShapeIndices: [0],
            totalDeltaX: 0,
            totalDeltaY: 0
        };
        editor.selectedPoints = [];
        editor.selectedComponents = [];
        editor.getCurrentDrawingDataFromStack = () => drawingData;
        editor.getCurrentDrawingModel = () => drawingModel;
        editor.checkOutlineWriteAllowed = () => true;

        const ok = editor._materializePendingAltDuplicateDrag();
        expect(ok).toBe(true);
        expect(addedInputs).toHaveLength(1);
        expect(addedInputs[0].id).toBeUndefined();
        expect(addedInputs[0].nodes.every((n) => n.id === undefined)).toBe(
            true
        );
    });

    test('_propagateAltDuplicateToLinkedDrawings strips shape and node IDs before calling addShape', () => {
        const originalShape = {
            id: 'linked-shape-id',
            closed: true,
            nodes: [
                { id: 'linked-n1', x: 10, y: 20, nodetype: 'Line' },
                { id: 'linked-n2', x: 110, y: 20, nodetype: 'Line' }
            ]
        };
        const addedInputs = [];
        const linkedDrawing = {
            shapes: [{ toJSON: () => cloneJson(originalShape) }],
            addShape(shape) {
                addedInputs.push(cloneJson(shape));
            }
        };

        const editor = Object.create(OutlineEditor.prototype);
        editor.getActiveDrawingContext = () => ({
            glyph: {
                findDrawingById: (id) => (id === 'M2' ? linkedDrawing : null)
            }
        });

        editor._propagateAltDuplicateToLinkedDrawings([0], 25, -10, ['M2']);
        expect(addedInputs).toHaveLength(1);
        expect(addedInputs[0].id).toBeUndefined();
        expect(addedInputs[0].nodes[0].id).toBeUndefined();
        expect(addedInputs[0].nodes[1].id).toBeUndefined();
        expect(addedInputs[0].nodes[0].x).toBe(35);
        expect(addedInputs[0].nodes[0].y).toBe(10);
    });
});
