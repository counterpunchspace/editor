/**
 * The end of a drag. Everything the drag moved has to be in the model, the
 * document, the collaborator’s document and on the canvas, also when it was
 * released before the next throttled save.
 */
const {
    AT,
    openStructuralCanvas,
    points,
    select
} = require('./helpers/canvas-structural-commands');
const { clone } = require('./helpers/canvas-with-peer');

const positions = (drawing) =>
    Object.fromEntries(
        clone(drawing).shapes.flatMap(({ id, nodes, transform }) =>
            nodes
                ? nodes.map(({ id, x, y }) => [id, [x, y]])
                : [[id, [transform.translation, transform.scale]]]
        )
    );

describe('the end of a drag', () => {
    let c;
    let before;
    const open = (options) => {
        c = openStructuralCanvas(options);
        before = ['M1', 'M2'].map((id) => positions(c.mine('n', id)));
    };
    beforeEach(() => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        localStorage.setItem('editorNodeSnapping', 'false');
        open();
    });
    afterEach(() => {
        c.close();
        jest.restoreAllMocks();
    });

    /** Where everything is, if it is there on every side. */
    const everywhere = () => {
        const room = positions(c.mine('n'));
        expect(positions(c.theirs('n'))).toEqual(room);
        expect(positions(c.model('n').toJSON())).toEqual(room);
        expect(positions(c.editor.getCurrentDrawingDataFromStack())).toEqual(
            room
        );
        return room;
    };
    /** Drags the end of the open path, together with `selection`. */
    const dragEnd = async (to, selection) => {
        select(c, {
            ...selection,
            nodes: [...points(AT.open, 3), ...(selection.nodes ?? [])]
        });
        await c.drag([800, 200], [to[0] - 800, to[1] - 200], {
            hover: () => {
                [c.editor.hoveredPointIndex] = points(AT.open, 3);
            }
        });
        await c.editor._activeDragCommitPromise;
    };
    const undone = async () => {
        await c.engine.undo();
        expect(positions(c.mine('n'))).toEqual(before[0]);
        expect(positions(c.mine('n', 'M2'))).toEqual(before[1]);
    };

    test.each([
        ['points of another contour', { nodes: points(AT.square, 1, 2) }],
        ['a component', { components: [AT.dot] }]
    ])('closing a path moves %s selected with its end', async (_, others) => {
        await dragEnd([600, 0], others);
        const after = everywhere();
        expect(c.mine('n').shapes[AT.open].closed).toBe(true);
        expect(after.open3).toBeUndefined();
        if (others.nodes) {
            expect(after.square1).toEqual([300, -100]);
            expect(after.square2).toEqual([300, 100]);
        } else
            expect(after.dot).toEqual([
                [-180, -170],
                [1, 1]
            ]);
        await undone();
    });

    test('connecting two paths moves what is selected with the end', async () => {
        await dragEnd([900, 300], { nodes: points(AT.square, 1, 2) });
        const after = everywhere();
        expect(after.open3 && after.tail0).toBeUndefined();
        expect(after.square1).toEqual([600, 200]);
        expect(after.square2).toEqual([600, 400]);
        await undone();
    });
});
