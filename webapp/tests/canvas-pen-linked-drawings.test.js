/**
 * Drawing with the pen in linked drawings while a collaborator edits one of
 * them. Unfinished pen points are in the model only, and the edit rebuilds only
 * the drawing it changed.
 */
const {
    AT,
    openStructuralCanvas,
    points,
    select
} = require('./helpers/canvas-structural-commands');
const { clone } = require('./helpers/canvas-with-peer');

describe('the pen in linked drawings, with a collaborator', () => {
    let c;
    beforeEach(() => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        localStorage.setItem('editorNodeSnapping', 'false');
        c = openStructuralCanvas();
        c.letRefreshRun();
        select(c, {});
    });
    afterEach(() => c.close());

    const click = (x, y) => {
        const { canvas, editor } = c;
        Object.assign(canvas, { mouseX: x, mouseY: y });
        editor.hoveredPointIndex = null;
        const edit = editor.beginCanvasEdit();
        if (editor.getActivePathDrawingSession())
            editor.tryHandleActivePathDrawingSessionClick(edit);
        else editor.beginCommandPathDrawing(edit);
    };
    const collaborator = async (change) => {
        c.collaborator('n', change);
        await c.refreshed();
    };
    const finish = async () => {
        c.editor.abortActivePathDrawingSession();
        await c.refreshed();
    };
    const outline = ({ shapes }) =>
        clone(shapes).map(({ id, closed, nodes }) => [
            id,
            closed,
            nodes?.map(({ id, x, y }) => [id, x, y])
        ]);
    /** Every contour’s points, the same in the room and in the model. */
    const contours = (id) => {
        const room = outline(c.mine('n', id));
        const model = c.model('n').parent().findDrawingById(id);
        expect([id, outline(model.toJSON())]).toEqual([id, room]);
        expect([id, outline(c.theirs('n', id))]).toEqual([id, room]);
        return room.map(([, , nodes]) => nodes?.map(([, ...at]) => at));
    };

    test('a new path reaches the room in every drawing', async () => {
        click(0, 700);
        click(50, 720);
        await collaborator((drawing) => (drawing.width += 1));
        click(90, 790);
        await finish();
        for (const id of ['M1', 'M2'])
            expect(contours(id).slice(7)).toEqual([
                [
                    [0, 700],
                    [50, 720],
                    [90, 790]
                ]
            ]);
    });

    test('so do new points on an existing path', async () => {
        const before = ['M1', 'M2'].map((id) => contours(id)[AT.open]);
        select(c, { nodes: points(AT.open, 3) });
        click(850, 260);
        await collaborator((drawing) => (drawing.width += 1));
        click(890, 280);
        await finish();
        const after = ['M1', 'M2'].map((id) => contours(id)[AT.open]);
        expect(after).toEqual(
            before.map((nodes) => [...nodes, [850, 260], [890, 280]])
        );
    });

    test('a drawing that no longer matches is left as it was', async () => {
        const before = contours('M2');
        click(0, 700);
        click(50, 720);
        await collaborator((drawing) => {
            drawing.shapes.push({
                ...clone(drawing.shapes[AT.tail]),
                id: 'theirs',
                nodes: clone(drawing.shapes[AT.tail].nodes).map((node) => ({
                    ...node,
                    id: `their-${node.id}`
                }))
            });
        });
        click(90, 790);
        c.editor.undoActivePathDrawingStep();
        await finish();
        expect(contours('M2')).toEqual(before);
        expect(contours('M1')).toHaveLength(9);
        expect(contours('M1')).toContainEqual([
            [0, 700],
            [50, 720]
        ]);
    });

    test('points refused for a changed contour are nowhere', async () => {
        const before = contours('M2');
        select(c, { nodes: points(AT.open, 3) });
        click(850, 260);
        await collaborator((drawing) => {
            drawing.shapes[AT.open].nodes[1].y = 45;
        });
        expect(c.editor.getActivePathDrawingSession()).toBeNull();
        expect(contours('M2')).toEqual(before);
        expect(contours('M1')[AT.open]).toHaveLength(4);
    });

    test('the points the path had stay the same points', async () => {
        const ids = () => c.mine('n').shapes[AT.open].nodes.map(({ id }) => id);
        const before = clone(ids());
        select(c, { nodes: points(AT.open, 3) });
        click(850, 260);
        click(890, 280);
        c.editor.undoActivePathDrawingStep();
        await collaborator((drawing) => (drawing.width += 1));
        await finish();
        contours('M1');
        contours('M2');
        expect(ids().slice(0, 4)).toEqual(before);
        expect(
            c.editor
                .getCurrentDrawingDataFromStack()
                .shapes[AT.open].nodes.map(({ id }) => id)
        ).toEqual(ids());
    });

    test('undoing a point at the start keeps each point’s notes', async () => {
        c.close();
        c = openStructuralCanvas({
            decorate(glyphs) {
                for (const { shapes } of glyphs[0].layers)
                    for (const node of shapes[AT.open].nodes)
                        node.format_specific = { tool: { note: node.id } };
            }
        });
        c.letRefreshRun();
        const notes = (drawing) =>
            clone(drawing).shapes[AT.open].nodes.map(
                ({ format_specific }) => format_specific.tool.note
            );
        const before = notes(c.mine('n'));
        select(c, { nodes: points(AT.open, 0) });
        click(550, -40);
        c.editor.undoActivePathDrawingStep();
        await finish();
        expect(notes(c.model('n').toJSON())).toEqual(before);
        expect(notes(c.mine('n'))).toEqual(before);
    });
});
