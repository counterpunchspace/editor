/**
 * Reversing a contour whose curve got or lost a node between its handles
 * (CT-102): three handles in a row, or one, are quadratic segments that share
 * their end points, and each point must come out once.
 */
const {
    closeWindows,
    commitDrawing,
    edit,
    openWindow,
    path,
    stored,
    use
} = require('./helpers/structural-edits');
const {
    buildPathSegmentDescriptors,
    normalizePathNodeArray,
    reversePathNodeArray
} = require('../js/glyph-path-geometry');

afterEach(() => closeWindows());

const ids = (win) =>
    stored(win)
        .shapes.find(({ id }) => id === 'p')
        .nodes.map(({ id }) => id);

test.each([
    [
        'a handle more',
        (d) => path(d, 'p').insertNode(3, 260, 210, 'OffCurve'),
        6
    ],
    ['a point between the handles', (d) => path(d, 'p').insertNode(3, 1, 2), 6],
    ['a handle less', (d) => path(d, 'p').removeNode(2), 4]
])('a curve with %s', (_name, change, count) => {
    const win = openWindow('A');
    edit(win, change);
    const before = ids(win);
    expect(before).toHaveLength(count);
    edit(win, (d) => path(d, 'p')._reverseDirection());
    expect(ids(win)).toEqual([before[0], ...before.slice(1).reverse()]);
    use(win);
    expect(win.engine.undo('A', 'M1')).not.toBeNull();
    expect(ids(win)).toEqual(before);
});

test('an open contour keeps its handles too', () => {
    const win = openWindow('A');
    edit(win, (d) => {
        path(d, 'p').insertNode(3, 260, 210, 'OffCurve');
        path(d, 'p').closed = false;
    });
    const before = ids(win);
    edit(win, (d) => path(d, 'p')._reverseDirection());
    expect(ids(win)).toEqual(before.reverse());
});

describe('runs of handles, as cubic or quadratic segments', () => {
    const TYPES = [
        ['Line'],
        ['QCurve'],
        ['Curve', 'QCurve'],
        ['QCurve'],
        ['QCurve']
    ];
    /** A run of handles, then the node that ends it. */
    const run = (at, count, nodetype) => [
        ...Array.from({ length: count }, (_entry, index) => ({
            id: `h${at}-${index}`,
            x: at * 100 + index * 13,
            y: 70 + ((index * 37) % 50),
            nodetype: 'OffCurve',
            smooth: false
        })),
        { id: `n${at}`, x: at * 100 + 90, y: 7 * at, nodetype, smooth: false }
    ];
    const RUNS = TYPES.flatMap((types, count) =>
        types.map((nodetype) => [count, nodetype])
    );
    const PAIRS = RUNS.flatMap((first) =>
        RUNS.map((second) => [...first, ...second])
    );
    const outline = (nodes, closed) =>
        buildPathSegmentDescriptors({ nodes, closed }).map(
            ({ type, points }) => [type, points.map(({ x, y }) => [x, y])]
        );
    /** Drawn the other way round; where a closed one begins is no matter. */
    const turned = (segments) =>
        segments.map(([type, points]) => [type, [...points].reverse()]);
    const sorted = (segments) =>
        segments.map((segment) => JSON.stringify(segment)).sort();

    describe.each([true, false])('closed: %s', (closed) => {
        test.each(PAIRS)('%i handles to a %s, %i to a %s', (...pair) => {
            const [first, firstType, second, secondType] = pair;
            const start = { id: 's', x: 0, y: 0, smooth: false };
            const middle = [
                ...run(1, first, firstType),
                ...run(2, 0, 'Line'),
                ...run(3, second, secondType)
            ];
            // Closed, the last run ends at the first node.
            const nodes = closed
                ? [{ ...start, nodetype: secondType }, ...middle.slice(0, -1)]
                : [{ ...start, nodetype: 'Move' }, ...middle];
            const drawn = outline(nodes, closed);
            const reversed = reversePathNodeArray(nodes, closed);
            expect(sorted(outline(reversed, closed))).toEqual(
                sorted(turned(drawn))
            );
            expect(reversePathNodeArray(reversed, closed)).toEqual(nodes);
            expect(normalizePathNodeArray(nodes, closed)).toEqual(nodes);
        });
    });
});

describe('other edits of a contour with a two-handle quadratic curve', () => {
    /** The curve of contour p, whose last node is p4, made quadratic. */
    const openQuadratic = () => {
        const win = openWindow('A');
        commitDrawing(win, (json) => {
            json.shapes[0].nodes[4].nodetype = 'QCurve';
        });
        return win;
    };
    const typeOf = (win, id) =>
        stored(win).shapes[0].nodes.find((node) => node.id === id)?.nodetype;

    test.each([
        ['sets the start node', (d) => path(d, 'p')._setStartNode(1)],
        ['deletes another node', (d) => path(d, 'p').removeNode(0)],
        [
            'opens and closes it',
            (d) => {
                path(d, 'p')._openClosedPathAtNode(0);
                path(d, 'p')._closeOpenPathByMerge();
            }
        ],
        ['splits a line in it', (d) => path(d, 'p')._addPoint(0, 0.5, false)]
    ])('%s: the curve stays', (_name, change) => {
        const win = openQuadratic();
        edit(win, change);
        expect(typeOf(win, 'p4')).toBe('QCurve');
    });

    test('a contour opened at its end keeps its curve when closed again', () => {
        const win = openQuadratic();
        edit(win, (d) => path(d, 'p')._openClosedPathAtNode(4));
        const last = stored(win).shapes[0].nodes.at(-1);
        expect(last.nodetype).toBe('QCurve');
        edit(win, (d) => path(d, 'p')._closeOpenPathByMerge());
        expect(typeOf(win, 'p4')).toBe('QCurve');
    });
});
