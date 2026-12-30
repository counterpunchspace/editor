/**
 * Somebody moves a point while somebody else removes it, for instance by
 * splitting its curve, which gives the curve new handles. The move is gone,
 * whoever’s edit wins, and its author is told (CT-98).
 */
const {
    EDITS,
    FROM_LINKED,
    GLYPH,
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
const { MovedPointsWatch } = require('../js/moved-points-watch');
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

describe('what the other person had seen', () => {
    test('no notice for a move they had seen, however recent', () => {
        const [a, b] = openPair(true);
        edit(b, dragHandle);
        deliver(b, a);
        edit(a, splitCurve.apply);
        deliver(a, b);
        expect(reports).toEqual([]);
    });

    test('nor while something else is unsent', () => {
        window.cloudPlugin = {
            activeAssetId: 'asset',
            getAssetPendingSyncCount: () => 1
        };
        const [a, b] = openPair(true);
        edit(b, dragHandle);
        deliver(b, a);
        edit(a, splitCurve.apply);
        edit(b, EDITS.addAnchor.apply, 'M2');
        deliver(a, b);
        expect(reports).toEqual([]);
    });

    test.each([true, false])(
        'nor when both went on working meanwhile (the split wins: %s)',
        (splitWins) => {
            const [a, b] = openPair(splitWins);
            edit(b, dragHandle);
            deliver(b, a);
            for (let turn = 0; turn < 3; turn += 1) {
                edit(b, EDITS.moveOtherPoint.apply);
                edit(b, EDITS.moveAnchor.apply);
            }
            edit(a, EDITS.moveComponent.apply);
            edit(a, splitCurve.apply);
            edit(a, EDITS.moveComponent.apply, 'M2');
            deliver(a, b);
            expect(reports).toEqual([]);
        }
    );

    test.each([true, false])(
        'a notice however long ago the move was made (the split wins: %s)',
        (splitWins) => {
            const [a, b] = openPair(splitWins);
            edit(b, dragHandle);
            edit(b, EDITS.moveAnchor.apply);
            const inHours = Date.now() + 3 * 3600_000;
            jest.spyOn(Date, 'now').mockReturnValue(inHours);
            edit(a, EDITS.moveComponent.apply);
            edit(a, splitCurve.apply);
            deliver(a, b);
            expect(reports).toHaveLength(1);
        }
    );

    /** `b` moves while `a` does something else, and both hear of it. */
    const cross = () => {
        const [a, b] = openPair(true);
        edit(a, EDITS.moveAnchor.apply);
        edit(b, dragHandle);
        deliver(a, b);
        deliver(b, a);
        return [a, b];
    };

    test('no notice for a seen move whose commit had crossed another', () => {
        const [a, b] = cross();
        const later = Date.now() + 20_000;
        jest.spyOn(Date, 'now').mockReturnValue(later);
        edit(a, splitCurve.apply);
        deliver(a, b);
        expect(reports).toEqual([]);
    });

    test('a notice when the split follows the crossing at once', () => {
        const [a, b] = openPair(true);
        edit(b, dragHandle);
        const later = Date.now() + 3600_000;
        jest.spyOn(Date, 'now').mockReturnValue(later);
        edit(a, EDITS.moveAnchor.apply);
        deliver(a, b);
        edit(a, splitCurve.apply);
        deliver(a, b);
        expect(reports).toHaveLength(1);
    });

    test('one notice per arrival when a client renews every id', () => {
        // As v0.5.0 does when it inserts a point.
        let ids = 0;
        const insertAsV050 = (win) =>
            commitDrawing(win, (d) => {
                for (const shape of d.shapes) {
                    shape.id = `new-${(ids += 1)}`;
                    for (const point of shape.nodes ?? [])
                        point.id = `new-${(ids += 1)}`;
                }
                d.shapes[1].nodes.splice(1, 0, {
                    x: 425,
                    y: 0,
                    nodetype: 'Line',
                    smooth: false
                });
            });
        const [a, b] = openPair(true);
        edit(b, dragHandle);
        deliver(b, a);
        insertAsV050(a);
        deliver(a, b);
        expect(reports).toEqual([]);

        const before = stored(a).shapes[0].nodes[2].id;
        for (let turn = 0; turn < 5; turn += 1)
            edit(b, (d) => {
                for (const point of d.shapes[0].asPath().nodes) point.x += 1;
            });
        insertAsV050(a);
        insertAsV050(a);
        expect(stored(a).shapes[0].nodes[2].id).not.toBe(before);
        deliver(a, b);
        expect(reports).toHaveLength(1);
        insertAsV050(a);
        deliver(a, b);
        expect(reports).toHaveLength(1);
    });
});

test('finding them doesn’t depend on how much was edited', () => {
    const [, b] = openPair(true);
    const watch = new MovedPointsWatch();
    for (let turn = 0; turn < 256; turn += 1) {
        edit(b, (d) => (path(d, 'q').nodes[0].x = 1000 + turn));
        watch.note(GLYPH, b.out.at(-1).update, {}, true);
    }
    const nodes = Array.from({ length: 1000 }, (_, index) => `n${index}`);
    const structure = JSON.stringify({ shapes: [{ n: nodes }] });
    let reads = 0;
    const positions = {
        _map: { get: () => ((reads += 1), { id: { client: 7, clock: 1 } }) }
    };
    const drawings = Array.from({ length: 20 }, (_, index) => [
        `d${index}`,
        {
            get: (key) => (key === 'geometryTopology' ? structure : positions)
        }
    ]);
    const start = performance.now();
    for (let turn = 0; turn < 10; turn += 1)
        expect(watch.find(GLYPH, () => drawings)).toEqual([]);
    expect(reads).toBe(200_000);
    // 256 comparisons for each point took some 170 ms a turn.
    expect((performance.now() - start) / 10).toBeLessThan(60);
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
