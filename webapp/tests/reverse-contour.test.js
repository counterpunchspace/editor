/**
 * Reversing a contour whose curve got or lost a node between its handles
 * (CT-102): three handles in a row, or one, are quadratic segments that share
 * their end points, and each point must come out once.
 */
const {
    closeWindows,
    edit,
    openWindow,
    path,
    stored,
    use
} = require('./helpers/structural-edits');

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
