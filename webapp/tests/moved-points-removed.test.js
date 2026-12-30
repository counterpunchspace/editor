/**
 * Somebody moves a point while somebody else removes it, for instance by
 * splitting its curve, which gives the curve new handles. The move is gone,
 * whoever’s edit wins, and its author is told (CT-98).
 */
const {
    EDITS,
    FROM_COLLABORATOR,
    FROM_LINKED,
    GLYPH,
    clone,
    closeWindows,
    commitDrawing,
    compacted,
    deliver,
    drawingOf,
    edit,
    glyphState,
    messageFor,
    openPair,
    openWindow,
    path,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const { canonicalDrawing } = require('../js/collab-trace');
const { MovedPointsWatch } = require('../js/moved-points-watch');
const { mergeYjsUpdates } = require('../js/rust-yrs');
const { drawingMap } = require('../js/structural-edit-watch');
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

    test('a move whose commit crossed another counts as unseen', () => {
        // Only one of the two revisions is built upon, so the document can’t
        // tell. A notice too many does less harm than one too few.
        const [a, b] = cross();
        edit(a, splitCurve.apply);
        deliver(a, b);
        expect(reports).toHaveLength(1);
    });

    test('until its author’s next commit', () => {
        const [a, b] = cross();
        edit(b, EDITS.moveComponent.apply);
        deliver(b, a);
        edit(a, splitCurve.apply);
        deliver(a, b);
        expect(reports).toEqual([]);
    });

    /** One apply with everything `a` has sent, as after a held send. */
    const deliverAtOnce = {
        'as two updates': (a, b) => {
            const packets = a.out.splice(0);
            applyTo(
                b,
                packets.map(({ update }) => update),
                packets
            );
        },
        'as one update': (a, b) => {
            const packets = a.out.splice(0);
            const updates = packets.map(({ update }) => update);
            applyTo(b, mergeYjsUpdates(updates), packets.slice(-1));
        },
        'as the room’s compacted state': (a, b) =>
            applyTo(b, compacted(glyphState(a)), a.out.splice(0).slice(-1))
    };
    const applyTo = (win, update, packets) => {
        use(win);
        win.engine.applyRemoteUpdate(
            update,
            undefined,
            packets.map((packet) => messageFor(packet, FROM_COLLABORATOR)),
            GLYPH,
            FROM_COLLABORATOR
        );
    };
    test.each(
        Object.keys(deliverAtOnce).flatMap((way) =>
            ['moveOtherPoint', 'insertNode'].flatMap((next) =>
                [true, false].map((splitWins) => [way, next, splitWins])
            )
        )
    )(
        'a later commit proves nothing about an earlier split: %s, %s (the split wins: %s)',
        (way, next, splitWins) => {
            const [a, b] = openPair(splitWins);
            edit(a, splitCurve.apply);
            edit(b, dragHandle);
            deliver(b, a);
            edit(a, EDITS[next].apply);
            deliverAtOnce[way](a, b);
            expect(reports).toHaveLength(1);
        }
    );

    test('nor the other way round: only the split counts', () => {
        const [a, b] = openPair(false);
        edit(a, insertNode.apply);
        edit(b, dragHandle);
        deliver(b, a);
        edit(a, splitCurve.apply);
        deliverAtOnce['as two updates'](a, b);
        expect(reports).toEqual([]);
    });

    describe('with a third person', () => {
        const openThree = () => {
            const [a, b] = openPair(false);
            const state = a.engine.encodeDocumentSet();
            return [a, b, openWindow('C', state, 950)];
        };

        test('a notice for a split made offline, whoever else crossed', () => {
            const [a, b, c] = openThree();
            edit(a, splitCurve.apply);
            edit(c, EDITS.moveAnchor.apply);
            edit(b, dragHandle);
            deliver(c, b);
            const later = Date.now() + 3600_000;
            jest.spyOn(Date, 'now').mockReturnValue(later);
            deliver(a, b);
            expect(reports).toHaveLength(1);
        });

        test('none when the move came with that person’s edit', () => {
            const [a, b, c] = openThree();
            edit(b, dragHandle);
            const fromB = b.out.splice(0);
            receive(c, fromB);
            edit(c, EDITS.moveAnchor.apply);
            const fromC = c.out.splice(0);
            receive(a, [...fromB, ...fromC]);
            edit(a, splitCurve.apply);
            receive(b, [...fromC, ...a.out.splice(0)]);
            expect(reports).toEqual([]);
        });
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

test('finding them takes a few steps for each point, however much was edited', () => {
    const [, b] = openPair(true);
    const watch = new MovedPointsWatch();
    for (let turn = 0; turn < 256; turn += 1) {
        edit(b, (d) => (path(d, 'q').nodes[0].x = 1000 + turn));
        watch.note(GLYPH, b.out.at(-1).update, {}, true);
    }
    let compared = 0;
    for (const commit of watch._commits.get(GLYPH)) {
        const { end } = commit;
        Object.defineProperty(commit, 'end', {
            get: () => ((compared += 1), end)
        });
    }
    const nodes = Array.from({ length: 1000 }, (_, index) => `n${index}`);
    const structure = JSON.stringify({ shapes: [{ n: nodes }] });
    const client = b.engine._docForId(GLYPH).clientID;
    const positions = {
        // An item of this window that none of the commits wrote.
        _map: { get: () => ({ id: { client, clock: 1e9 } }) }
    };
    const drawing = {
        get: (key) => (key === 'geometryTopology' ? structure : positions)
    };
    expect(watch.find(GLYPH, () => [['d', drawing]])).toEqual([]);
    expect(compared).toBeGreaterThan(0);
    expect(compared).toBeLessThanOrEqual(1000 * 9);
});

test('the newest moves are kept, in whichever window they were made', () => {
    const main = openWindow('main', null, 900);
    const state = main.engine.encodeDocumentSet();
    const linked = openWindow('linked', state, 150);
    const watch = new MovedPointsWatch();
    const note = (win) =>
        watch.note(GLYPH, win.out.at(-1).update, { windowId: win.name }, true);
    for (let turn = 0; turn < 300; turn += 1) {
        edit(main, (d) => (path(d, 'q').nodes[0].x = 1000 + turn));
        note(main);
    }
    // Its clock is far behind the other window’s.
    edit(linked, dragHandle);
    note(linked);
    const doc = linked.engine._docForId(GLYPH);
    const found = watch.find(GLYPH, () => [['M1', drawingMap(doc, 'M1')]]);
    expect(found).toHaveLength(1);
    expect(found[0].points.map(({ id }) => id)).toEqual(['p2']);
});

test('a linked window’s edits say nothing about what others had seen', () => {
    const main = openWindow('main', null, 100);
    const state = main.engine.encodeDocumentSet();
    const linked = openWindow('linked', state, 950);
    const other = openWindow('other', state, 900);
    edit(linked, EDITS.moveAnchor.apply);
    edit(main, dragHandle);
    deliver(linked, main, FROM_LINKED);
    const later = Date.now() + 3600_000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    edit(other, splitCurve.apply);
    deliver(other, main);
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
