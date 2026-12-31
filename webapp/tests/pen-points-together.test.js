/**
 * Two people change the pen points of one stroke at the same time (CT-117): a
 * pen point stays one point, edits of its different values all survive, and
 * one that somebody removed stays removed. Each way an edit can be written is
 * run with both orders of the Yjs client ids.
 */
const {
    box,
    clone,
    glyph,
    openCanvasWithPeer
} = require('./helpers/canvas-with-peer');

const PEN = 'com.counterpunch.pen';
const USER_DATA = 'com.schriftgestalt.Glyphs.userData';
const ATTR = 'com.schriftgestalt.Glyphs.attr';

/** A pen stroke’s points have ids; those of a node go by where they are. */
const KINDS = {
    'a pen stroke': {
        hold: (path, penPoints) => {
            path.format_specific = { [PEN]: { defaultWidth: 40, penPoints } };
        },
        read: (path) => path.format_specific?.[PEN]?.penPoints ?? [],
        point: (id, t, width) => ({ id, t, width })
    },
    'a node': {
        hold: (path, penPoints) => {
            path.format_specific = { [ATTR]: { strokeWidth: 40 } };
            path.nodes[1].format_specific = { [USER_DATA]: { penPoints } };
        },
        read: (path) =>
            path.nodes[1].format_specific?.[USER_DATA]?.penPoints ?? [],
        point: (_id, t, width) => ({ t, width })
    }
};

let c;
afterEach(() => {
    c?.close();
    c = null;
});

function open(kind, clientIds) {
    const path = { id: 'path', ...box(100, 0, 400, 500) };
    path.nodes.forEach((node, place) => (node.id = `node-${place}`));
    KINDS[kind].hold(path, [
        KINDS[kind].point('a', 0.2, 10),
        KINDS[kind].point('b', 0.6, 20),
        KINDS[kind].point('c', 1, 30)
    ]);
    c = openCanvasWithPeer([glyph('n', 110, { shapes: [path] })], {
        clientIds
    });
    c.edit('n');
}

/** The canvas’s side writes `change` of the list through the model. */
function changeInModel(kind, change) {
    const path = c.model('n').shapes[0].asPath();
    const holder = kind === 'a node' ? path.nodes[1] : path;
    const next = clone(holder.format_specific);
    change(next[kind === 'a node' ? USER_DATA : PEN].penPoints);
    c.engine.beginTransaction('Edit pen point', null, {
        compileChangeSource: 'keyboard-outline',
        compileEditType: null
    });
    holder.format_specific = next;
    c.engine.endTransaction();
}
/** The other person commits the whole drawing, as a canvas does. */
const changeWhole = (kind, change) =>
    c.collaborator('n', (json) => change(KINDS[kind].read(json.shapes[0])));

const CLIENT_IDS = [
    ['the canvas wins', { canvas: 900, peer: 100 }],
    ['the peer wins', { canvas: 100, peer: 900 }]
];
const ARRIVALS = ['canvas', 'peer'];
const byT = (list) => list.toSorted((left, right) => left.t - right.t);

describe.each(Object.keys(KINDS))('the pen points of %s', (kind) => {
    const { read, point } = KINDS[kind];
    const mine = () => read(c.mine('n').shapes[0]);
    const theirs = () => read(c.theirs('n').shapes[0]);

    describe.each(CLIENT_IDS)('when %s', (_who, clientIds) => {
        const canvasWins = clientIds.canvas > clientIds.peer;
        async function together(change, theirChange, first) {
            open(kind, clientIds);
            c.part();
            changeInModel(kind, change);
            changeWhole(kind, theirChange);
            await c.meet(first);
            expect(theirs()).toEqual(mine());
            return byT(mine());
        }

        test.each(ARRIVALS)('two moves are one point (%s first)', async (f) => {
            const list = await together(
                (points) => (points[1].t = 0.5),
                (points) => (points[1].t = 0.7),
                f
            );
            expect(list).toEqual([
                point('a', 0.2, 10),
                point('b', canvasWins ? 0.5 : 0.7, 20),
                point('c', 1, 30)
            ]);
        });

        test.each(ARRIVALS)(
            'a move and a width both stay (%s first)',
            async (f) => {
                const list = await together(
                    (points) => (points[1].t = 0.5),
                    (points) => (points[1].width = 25),
                    f
                );
                expect(list).toEqual([
                    point('a', 0.2, 10),
                    point('b', 0.5, 25),
                    point('c', 1, 30)
                ]);
            }
        );

        test('a value set and another one removed both stay', async () => {
            const list = await together(
                (points) => (points[1].angle = 30),
                (points) => delete points[1].width
            );
            expect(list[1]).toEqual({ ...point('b', 0.6), angle: 30 });
            expect(list).toHaveLength(3);
        });

        test('moves of two points, and one added, all stay', async () => {
            const list = await together(
                (points) => (points[0].t = 0.3),
                (points) => {
                    points[1].t = 0.7;
                    points.splice(1, 0, point('d', 0.4, 40));
                }
            );
            expect(list).toEqual([
                point('a', 0.3, 10),
                point('d', 0.4, 40),
                point('b', 0.7, 20),
                point('c', 1, 30)
            ]);
        });

        test('a point moved past others, and its width', async () => {
            const list = await together(
                (points) => (points[0].t = 0.8),
                (points) => (points[0].width = 15)
            );
            expect(list).toEqual([
                point('b', 0.6, 20),
                point('a', 0.8, 15),
                point('c', 1, 30)
            ]);
        });

        test('a point moved onto another one, whose width changes', async () => {
            const list = await together(
                (points) => (points[1].t = 1),
                (points) => (points[2].width = 35)
            );
            expect(list).toEqual([
                point('a', 0.2, 10),
                point('b', 1, 20),
                point('c', 1, 35)
            ]);
        });

        test.each(ARRIVALS)(
            'a removed point stays removed (%s first)',
            async (f) => {
                const left = [point('a', 0.2, 10), point('c', 1, 30)];
                expect(
                    await together(
                        (points) => (points[1].t = 0.5),
                        (points) => points.splice(1, 1),
                        f
                    )
                ).toEqual(left);
                c.close();
                expect(
                    await together(
                        (points) => points.splice(1, 1),
                        (points) => (points[1].width = 25),
                        f
                    )
                ).toEqual(left);
            }
        );
    });
});

describe('a node’s pen point', () => {
    const { read, point } = KINDS['a node'];
    const mine = () => read(c.mine('n').shapes[0]);
    const theirs = () => read(c.theirs('n').shapes[0]);
    const node = () => c.model('n').shapes[0].asPath().nodes[1];
    const atT = (t) => node().penPoints.find((entry) => entry.t === t);
    const change = (what) => changeWhole('a node', what);
    beforeEach(() => open('a node', { canvas: 900, peer: 100 }));

    test('keeps its place in the list when it passes another one', async () => {
        const moving = atT(0.2);
        c.part();
        moving.t = 0.8;
        moving.angle = 15;
        change((points) => (points[0].width = 15));
        await c.meet();
        expect(mine()).toEqual([
            { ...point('a', 0.8, 15), angle: 15 },
            point('b', 0.6, 20),
            point('c', 1, 30)
        ]);
        expect(theirs()).toEqual(mine());
        expect(node().penPoints.map(({ t }) => t)).toEqual([0.6, 0.8, 1]);
        node().removePenPoint(0);
        expect(mine().map(({ t }) => t)).toEqual([0.8, 1]);
        expect(node().addPenPoint({ t: 0.5 }).t).toBe(0.5);
    });

    describe('dragged on the canvas', () => {
        // Its segment runs from 100 to 400 on the baseline.
        const SLID = 0.708;
        const slide = (options) =>
            c.drag([280, 0], [30, 0], {
                hover: () => c.editor.updateHoveredPenPointHandle(),
                ...options
            });

        test('gets its new place', async () => {
            await slide();
            expect(mine()[1]).toEqual(point('b', SLID, 20));
        });

        test('is the one that was grabbed when two share a place', async () => {
            change((points) => (points[0].t = 0.6));
            c.edit('n');
            c.editor.hoveredPenPointHandle = null;
            await c.drag([280, 10], [0, 10], {
                hover: () => {
                    c.editor.updateHoveredPenPointHandle();
                    expect(c.editor.hoveredPenPointHandle).toMatchObject({
                        penPointIndex: 1
                    });
                }
            });
            expect(mine()[0]).toEqual(point('a', 0.6, 10));
            expect(mine()[1]).toEqual(point('b', 0.6, 40));
        });

        test('keeps what a collaborator sets during the drag', async () => {
            await slide({
                during: () => change((points) => (points[1].width = 25))
            });
            expect(mine()[1]).toEqual(point('b', SLID, 25));
            expect(theirs()).toEqual(mine());
        });

        test('stays one point when a collaborator moves it', async () => {
            await slide({
                during: () => change((points) => (points[1].t = 0.4))
            });
            expect(mine().map(({ t }) => t)).toEqual([0.2, SLID, 1]);
            expect(theirs()).toEqual(mine());
        });

        test('stays removed when a collaborator removes it', async () => {
            await slide({ during: () => change((list) => list.splice(1, 1)) });
            expect(mine().map(({ t }) => t)).toEqual([0.2, 1]);
            expect(theirs()).toEqual(mine());
        });

        test('is found when a collaborator adds a contour before it', async () => {
            await slide({
                during: () =>
                    c.collaborator('n', (json) =>
                        json.shapes.unshift({
                            id: 'first',
                            ...box(0, 0, 50, 50)
                        })
                    )
            });
            const [first, second] = c.mine('n').shapes;
            expect(JSON.stringify(first)).not.toContain('penPoints');
            expect(read(second)[1]).toEqual(point('b', SLID, 20));
        });

        test('leaves nothing behind when its contour is removed', async () => {
            await slide({
                during: () => c.collaborator('n', (json) => (json.shapes = []))
            });
            expect(c.mine('n').shapes ?? []).toEqual([]);
            expect(c.editor.draggingPenPoint).toBeNull();
        });
    });

    test('undo and redo leave a simultaneous edit of it alone', async () => {
        c.part();
        atT(0.6).t = 0.5;
        change((points) => (points[1].width = 25));
        await c.meet();
        expect(c.engine.undo('n', 'M1')).not.toBeNull();
        expect(mine()[1]).toEqual(point('b', 0.6, 25));
        expect(c.engine.redo('n', 'M1')).not.toBeNull();
        expect(mine()[1]).toEqual(point('b', 0.5, 25));
        expect(theirs()).toEqual(mine());
    });

    test('undo of its width leaves a width set after it moved', async () => {
        atT(0.6).width = 21;
        atT(0.6).t = 0.5;
        change((points) => (points[1].width = 25));
        expect(c.engine.undo('n', 'M1')).not.toBeNull();
        expect(mine()[1]).toEqual(point('b', 0.6, 25));
        expect(c.engine.undo('n', 'M1')).toBeNull();
        expect(mine()[1]).toEqual(point('b', 0.6, 25));
    });

    test('undo leaves it where two people put it at once', async () => {
        c.part();
        atT(0.6).t = 0.5;
        change((points) => (points[1].t = 0.5));
        await c.meet();
        expect(c.engine.undo('n', 'M1')).toBeNull();
        expect(mine()).toEqual([
            point('a', 0.2, 10),
            point('b', 0.5, 20),
            point('c', 1, 30)
        ]);
        expect(theirs()).toEqual(mine());
    });
});

describe('the pen points of a node, through the model', () => {
    const { read, point } = KINDS['a node'];
    const START = [point('a', 0.2, 10), point('b', 0.6, 20), point('c', 1, 30)];
    const list = (json) => read(json.shapes[0]);
    const nodeOf = () => c.model('n').shapes[0].asPath().nodes[1];

    test.each([
        ['clears them all', (node) => node.clearPenPoints(), []],
        [
            'removes the last one left',
            (node) => {
                while (node.penPoints.length) node.removePenPoint(0);
            },
            []
        ],
        [
            'takes a width away',
            (node) => (node.penPoints[1].width = null),
            [START[0], { t: 0.6 }, START[2]]
        ]
    ])('%s, and undo brings them back', (_what, change, expected) => {
        open('a node');
        c.engine.beginTransaction('Edit pen points', null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        change(nodeOf());
        c.engine.endTransaction();
        expect(list(c.mine('n'))).toEqual(expected);
        expect(list(c.theirs('n'))).toEqual(expected);
        expect(c.engine.undo('n', 'M1')).not.toBeNull();
        expect(list(c.mine('n'))).toEqual(START);
        expect(list(c.theirs('n'))).toEqual(START);
    });
});
