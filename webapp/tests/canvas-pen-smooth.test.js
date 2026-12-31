/**
 * Whether the last node drawn with the pen is smooth is shown while drawing.
 * The model has it too, so it reaches the document without the canvas copy.
 */
const { glyph, openCanvasWithPeer } = require('./helpers/canvas-with-peer');

const OFF = 'OffCurve';

describe('the smooth flag of the pen’s last node', () => {
    let c;
    let log;
    beforeEach(() => {
        log = jest.spyOn(console, 'log').mockImplementation(() => {});
        localStorage.setItem('editorNodeSnapping', 'false');
        c = openCanvasWithPeer([glyph('n', 110)]);
        c.edit('n');
    });
    afterEach(() => {
        c.close();
        log.mockRestore();
    });

    const pointAt = (x, y) => {
        c.canvas.mouseX = x;
        c.canvas.mouseY = y;
    };
    /** Click, on node `on` of the drawn path if given, and pull to `to`. */
    const click = (x, y, { on = null, to = null, alt = false } = {}) => {
        const { editor } = c;
        const event = c.mouse(x, y, { altKey: alt });
        pointAt(x, y);
        editor.hoveredPointIndex =
            on === null ? null : { contourIndex: 0, nodeIndex: on };
        const edit = editor.beginCanvasEdit();
        if (!editor.getActivePathDrawingSession())
            editor.beginCommandPathDrawing(edit, event);
        else editor.tryHandleActivePathDrawingSessionClick(edit, event);
        if (to) {
            const rect = c.canvas.canvas.getBoundingClientRect();
            editor.handlePenDrawHandleDragMove(
                c.mouse(rect.left + to[0], rect.top + to[1], { altKey: alt })
            );
        }
        editor.finishPenDrawHandleDrag();
        editor.hoveredPointIndex = null;
    };
    const smoothIn = (drawing) =>
        drawing.shapes[0].nodes
            .filter(({ nodetype }) => nodetype !== OFF)
            .map(({ smooth }) => Boolean(smooth));
    const expectSmooth = (expected) => {
        expect(smoothIn(c.mine('n'))).toEqual(expected);
        expect(smoothIn(c.model('n').toJSON())).toEqual(expected);
        expect(smoothIn(c.editor.getCurrentDrawingDataFromStack())).toEqual(
            expected
        );
        expect(c.theirs('n')).toEqual(c.mine('n'));
    };
    const release = () => c.editor.finalizePendingCommandPathEdit();

    test('a handle pulled out of the last node makes it smooth', () => {
        click(0, 0);
        click(100, 0, { to: [160, 0] });
        release();
        expectSmooth([false, true]);
    });

    test('Escape ends on a corner', () => {
        click(0, 0);
        click(100, 0, { to: [160, 0] });
        c.editor.abortActivePathDrawingSession();
        expectSmooth([false, false]);
    });

    test('a click on the last node makes it a corner', () => {
        click(0, 0);
        click(100, 100, { to: [160, 100] });
        click(100, 100, { on: 1 });
        release();
        expectSmooth([false, false]);
    });

    test('the start of the path stays a corner', () => {
        click(0, 0, { to: [50, 50] });
        click(100, 0);
        release();
        expectSmooth([false, false]);
    });

    test('Alt keeps the end of a straight line a corner', () => {
        click(0, 0);
        click(100, 0, { to: [160, 40], alt: true });
        release();
        expectSmooth([false, false]);
    });

    test('undoing a pen step brings the flag back', () => {
        click(0, 0);
        click(100, 0, { to: [160, 0] });
        click(200, 100);
        c.editor.undoActivePathDrawingStep();
        release();
        expectSmooth([false, true]);
    });

    test('a collaborator’s edit in the middle of drawing keeps it', async () => {
        c.letRefreshRun();
        click(0, 0);
        click(100, 0, { to: [160, 0] });
        c.collaborator('n', (drawing) => {
            drawing.width = 555;
        });
        await c.refreshed();
        release();
        expectSmooth([false, true]);
        expect(c.mine('n').width).toBe(555);
    });

    describe('a click on the smooth end of an existing path', () => {
        beforeEach(() => {
            click(0, 0, { to: [50, 50] });
            click(100, 0, { to: [160, 0] });
            release();
            expectSmooth([false, true]);
            // A click on the canvas selects the end first.
            const end = c.mine('n').shapes[0].nodes.length - 1;
            c.canvas.mouseX = 100;
            c.canvas.mouseY = 0;
            const point = { contourIndex: 0, nodeIndex: end };
            c.editor.selectedPoints = [point];
            c.editor.hoveredPointIndex = point;
            const event = c.mouse(100, 0, { metaKey: true });
            expect(
                c.editor.handleCommandPathGesture(
                    event,
                    c.editor.beginCanvasEdit()
                )
            ).toBe(true);
        });

        test('makes it a corner in the room as well', async () => {
            c.letRefreshRun();
            await c.editor.onMouseUp(c.mouse(100, 0, { metaKey: true }));
            expectSmooth([false, false]);
            await c.engine.undo();
            await c.refreshed();
            expectSmooth([false, true]);
        });

        test('so does a click that ends with Escape', () => {
            c.editor.abortActivePathDrawingSession();
            expectSmooth([false, false]);
        });

        test('undoing that pen step leaves it smooth', () => {
            c.editor.undoActivePathDrawingStep();
            release();
            expectSmooth([false, true]);
        });
    });
});
