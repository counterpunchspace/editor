/**
 * Somebody moves a point while somebody else removes it, for instance by
 * splitting its curve, which gives the curve new handles. The move is gone,
 * whoever’s edit wins, and its author is told (CT-98).
 */
const {
    EDITS,
    FROM_LINKED,
    clone,
    closeWindows,
    commitDrawing,
    deliver,
    drawingOf,
    edit,
    openPair,
    openWindow,
    path,
    stored,
    use
} = require('./helpers/structural-edits');
const { canonicalDrawing } = require('../js/collab-trace');
const { lostEditMessage } = require('../js/structural-edit-notices');

let reports;
const onLost = ({ detail }) => reports.push(detail);
beforeEach(() => {
    reports = [];
    window.addEventListener('structural-edit-lost', onLost);
    window.addEventListener('moved-points-removed', onLost);
});
afterEach(() => {
    window.removeEventListener('structural-edit-lost', onLost);
    window.removeEventListener('moved-points-removed', onLost);
    closeWindows();
    delete window.cloudPlugin;
    jest.restoreAllMocks();
});

const dragHandle = (d) => {
    path(d, 'p').nodes[2].x = 350;
};
const { splitCurve, insertNode, addContour } = EDITS;
const later = (ms) => {
    const now = Date.now() + ms;
    jest.spyOn(Date, 'now').mockReturnValue(now);
};

test.each([true, false])(
    'a handle is dragged while its curve is split (the split wins: %s)',
    (splitWins) => {
        const [a, b] = openPair(splitWins);
        edit(a, splitCurve.apply);
        edit(b, dragHandle);
        const outline = stored(b).shapes;
        deliver(b, a);
        expect(reports).toEqual([]);
        deliver(a, b);
        expect(stored(b)).toEqual(stored(a));
        expect(reports).toEqual([
            expect.objectContaining({
                windowId: 'B',
                drawingId: 'M1',
                cause: 'moved-points-removed'
            })
        ]);
        expect(canonicalDrawing({ shapes: reports[0].shapes })).toEqual(
            canonicalDrawing({ shapes: clone(outline) })
        );
    }
);

test('the canvas’s whole-drawing commit counts as well', () => {
    const [a, b] = openPair(true);
    edit(a, splitCurve.apply);
    commitDrawing(b, (d) => {
        d.shapes[0].nodes[2].x = 350;
    });
    deliver(a, b);
    expect(reports).toHaveLength(1);
});

test.each([
    ['the split leaves the point', (d) => (path(d, 'p').nodes[1].x = 333)],
    ['it is in another contour', EDITS.moveOtherPoint.apply]
])('no notice when %s', (_name, move) => {
    const [a, b] = openPair(true);
    edit(a, splitCurve.apply);
    edit(b, move);
    deliver(a, b);
    expect(reports).toEqual([]);
});

test('nor when the move was undone', () => {
    const [a, b] = openPair(true);
    edit(a, splitCurve.apply);
    edit(b, dragHandle);
    use(b);
    expect(b.engine.undo('A', 'M1')).not.toBeNull();
    deliver(a, b);
    expect(reports).toEqual([]);
});

test('nor for points this user only drew, or removed', () => {
    const [a, b] = openPair(true);
    edit(b, addContour.apply);
    edit(b, dragHandle);
    edit(b, splitCurve.apply);
    deliver(b, a);
    edit(a, (d) => d.removeShape(d.shapes.length - 1));
    deliver(a, b);
    expect(reports).toEqual([]);
});

test('nor long after the move was sent', () => {
    const [a, b] = openPair(true);
    edit(b, dragHandle);
    deliver(b, a);
    later(60_000);
    edit(a, splitCurve.apply);
    deliver(a, b);
    expect(reports).toEqual([]);
});

test('but however late while it isn’t sent', () => {
    window.cloudPlugin = {
        activeAssetId: 'asset',
        getAssetPendingSyncCount: () => 1
    };
    const [a, b] = openPair(true);
    edit(b, dragHandle);
    later(60_000);
    edit(a, splitCurve.apply);
    deliver(a, b);
    expect(reports).toHaveLength(1);
});

test('one notice when a structural edit of the drawing is lost too', () => {
    const [a, b] = openPair(true);
    edit(a, splitCurve.apply);
    edit(b, dragHandle);
    edit(b, insertNode.apply);
    deliver(a, b);
    expect(reports.map(({ cause }) => cause)).toEqual(['collaborator']);
});

test('a linked window’s move is its own', () => {
    const main = openWindow('main', null, 100);
    const state = main.engine.encodeDocumentSet();
    const linked = openWindow('linked', state, 150);
    const other = openWindow('other', state, 900);
    edit(linked, dragHandle);
    deliver(linked, main, FROM_LINKED);
    edit(other, splitCurve.apply);
    const [packet] = other.out;
    deliver(other, main);
    other.out.push(packet);
    deliver(other, linked);
    expect(reports.map(({ windowId, item }) => [windowId, item])).toEqual([
        ['linked', reports[0].item],
        ['linked', reports[0].item]
    ]);
    // Splitting it in the user’s own other window is no news to them.
    edit(main, (d) => (path(d, 'p').nodes[1].x = 310));
    deliver(main, linked, FROM_LINKED);
    edit(linked, (d) => d.removeShape(0));
    deliver(linked, main, FROM_LINKED);
    expect(reports).toHaveLength(2);
});

test('wording', () => {
    const move = {
        glyphName: 'A',
        stationName: 'Bold',
        cause: 'moved-points-removed'
    };
    expect(lostEditMessage([move])).toBe(
        'Points you moved in ‘A’ (Bold) are gone, because a collaborator changed the outline at the same time.'
    );
    expect(lostEditMessage([move, { ...move, cause: 'collaborator' }])).toBe(
        'Your change to ‘A’ (Bold) was replaced by simultaneous edits.'
    );
});
