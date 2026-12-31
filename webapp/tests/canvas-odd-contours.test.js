/**
 * Contours where a command does something else because of where their points
 * are: the ends of a path meet in one linked drawing only, or a contour has a
 * single on-curve point.
 */
const {
    AT,
    connect,
    insertPoint,
    openStructuralCanvas,
    points,
    select
} = require('./helpers/canvas-structural-commands');
const { clone } = require('./helpers/canvas-with-peer');

let c;
beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    localStorage.setItem('editorNodeSnapping', 'false');
});
afterEach(() => c.close());

const outline = ({ shapes }) =>
    clone(shapes).map(({ id, closed, nodes }) => [
        id,
        closed,
        nodes?.map(({ id, x, y, nodetype }) => [id, x, y, nodetype])
    ]);
/** The room’s outline, if the model and the collaborator have the same. */
const everywhere = (id) => {
    const room = outline(c.mine('n', id));
    const model = c.model('n').parent().findDrawingById(id);
    expect([id, outline(model.toJSON())]).toEqual([id, room]);
    expect([id, outline(c.theirs('n', id))]).toEqual([id, room]);
    return room;
};

describe('a path whose ends meet in one linked drawing only', () => {
    let before;
    beforeEach(() => {
        c = openStructuralCanvas({
            decorate(glyphs) {
                const { nodes } = glyphs[0].layers[0].shapes[AT.open];
                Object.assign(nodes.at(-1), { x: nodes[0].x, y: nodes[0].y });
            }
        });
        before = ['M1', 'M2'].map(everywhere);
    });
    const expectClosed = async () => {
        const [, , nodes] = everywhere('M1')[AT.open];
        expect(nodes).toHaveLength(3);
        const [, closed] = everywhere('M2')[AT.open];
        expect(closed).toBe(true);
        await c.engine.undo();
        expect(['M1', 'M2'].map(everywhere)).toEqual(before);
    };

    test('is closed in both by the connect command', async () => {
        connect(c, [AT.open, 'end'], [AT.open, 'start']);
        await expectClosed();
    });

    test('is closed in both by the pen', async () => {
        const { editor, canvas } = c;
        select(c, { nodes: points(AT.open, 3) });
        Object.assign(canvas, { mouseX: 600, mouseY: 0 });
        [editor.hoveredPointIndex] = points(AT.open, 0);
        const event = c.mouse(600, 0, { metaKey: true });
        const edit = editor.beginCanvasEdit();
        expect(editor.handleCommandPathGesture(event, edit)).toBe(true);
        await editor.onMouseUp(event);
        await expectClosed();
    });
});

test('a point goes into a contour with one on-curve point', async () => {
    c = openStructuralCanvas({
        decorate(glyphs) {
            for (const { shapes } of glyphs[0].layers) {
                const { nodes } = shapes[AT.box];
                nodes.splice(
                    0,
                    5,
                    { ...nodes[0], nodetype: 'Curve' },
                    nodes[2],
                    nodes[3]
                );
            }
        }
    });
    await insertPoint(c, AT.box, 0);
    const room = everywhere('M1');
    everywhere('M2');
    expect(room[AT.box][2].map(([, x, y, type]) => [x, y, type])).toEqual([
        [100, 0, 'Curve'],
        [250, 100, 'OffCurve'],
        [300, 225, 'OffCurve'],
        [288, 263, 'Curve'],
        [275, 300, 'OffCurve'],
        [200, 250, 'OffCurve']
    ]);
    expect(outline(c.editor.getCurrentDrawingDataFromStack())).toEqual(room);
    expect(c.editor.selectedPoints).toEqual(points(AT.box, 3));
});
