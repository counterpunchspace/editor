/**
 * A script or plugin copies nodes with their ids into another place of the
 * same drawing: the copies are new nodes, and the originals keep their ids.
 */
const {
    clone,
    closeWindows,
    deliver,
    drawingOf,
    edit,
    openPair,
    path,
    stored
} = require('./helpers/structural-edits');

afterEach(closeWindows);

const idsOf = (shapes) =>
    shapes.flatMap(({ nodes = [] }) => nodes.map(({ id }) => id));
const pointsOf = ({ nodes }) => nodes.map(({ x, y }) => [x, y]);
const nodesOf = (d, id) => clone(path(d, id).data.nodes);
const isOwn = (ids) => new Set(ids).size === ids.length && ids.every(Boolean);

const COPIES = {
    'a new shape without an id': (d) =>
        d.addShape({ closed: true, nodes: nodesOf(d, 'q') }),
    'a new shape with an id of its own': (d) =>
        d.addShape({ id: 'mine', closed: true, nodes: nodesOf(d, 'q') }),
    'a shape inserted before': (d) =>
        d.insertShapeAt(0, { closed: true, nodes: nodesOf(d, 'q') }),
    'the nodes of another contour': (d) => {
        path(d, 'p').nodes = nodesOf(d, 'q');
    },
    'its own nodes twice': (d) => {
        path(d, 'p').nodes = [...nodesOf(d, 'q'), ...nodesOf(d, 'q')];
    }
};

test.each(Object.entries(COPIES))('%s', (_name, copy) => {
    const [win, other] = openPair(true);
    const before = stored(win).shapes.find(({ id }) => id === 'q');
    edit(win, copy);

    const { shapes } = stored(win);
    expect(isOwn(idsOf(shapes))).toBe(true);
    expect(shapes.find(({ id }) => id === 'q')).toEqual(before);
    const isCopied = ({ id, nodes = [] }) =>
        id !== 'q' &&
        JSON.stringify(pointsOf({ nodes })).startsWith(
            JSON.stringify(pointsOf(before)).slice(0, -1)
        );
    expect(shapes.filter(isCopied)).toHaveLength(1);
    // The model, the document and the collaborator agree.
    expect(idsOf(clone(drawingOf(win).data.shapes))).toEqual(idsOf(shapes));
    deliver(win, other);
    expect(stored(other)).toEqual(stored(win));
});

test('nodes set again in another order keep their ids', () => {
    const [win] = openPair(true);
    edit(win, (d) => {
        path(d, 'q').nodes = nodesOf(d, 'q').reverse();
    });
    expect(stored(win).shapes[1].nodes.map(({ id }) => id)).toEqual([
        'q3',
        'q2',
        'q1',
        'q0'
    ]);
});
