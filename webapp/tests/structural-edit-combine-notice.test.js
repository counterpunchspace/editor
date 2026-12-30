/**
 * The “Combine” button in the notice of a lost structural edit: when it is
 * there, what a click does by then, and in which window (CT-95).
 */
const {
    EDITS,
    FROM_LINKED,
    GLYPH,
    closeWindows,
    deliver,
    drawingOf,
    edit,
    openPair,
    openWindow,
    path,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const {
    installStructuralEditNotices,
    showLostEditsOfClosedWindow
} = require('../js/structural-edit-notices');

const notices = () => [...document.querySelectorAll('.font-window-notice')];
const texts = () =>
    notices().map((notice) => notice.querySelector('span').textContent);
const button = () =>
    [...document.querySelectorAll('.font-window-notice button')].find(
        ({ textContent, style }) =>
            textContent === 'Combine' && style.display !== 'none'
    );
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
async function combine(win) {
    use(win);
    button().click();
    await settle();
}

const LOST =
    'Your change to ‘A’ (Regular, Bold) was replaced by a collaborator’s simultaneous edit.';
const TOO_LATE =
    'The two edits can’t be combined any more, because the drawings have changed since.';

beforeAll(() => installStructuralEditNotices());
afterEach(() => {
    for (const notice of notices())
        notice.querySelector('[aria-label="Dismiss"]').click();
    closeWindows();
    delete window.windowRole;
    delete window.windowSync;
});

const inBoth = (change) => (drawing) => {
    change(drawing);
    change(drawingOf({ model: window.currentFontModel }, 'M2'));
};
const { addContour, addComponent, deleteContour, insertNode, splitCurve } =
    EDITS;
const has = (win, ...edits) =>
    ['M1', 'M2'].map((station) =>
        edits.map(({ present }) => present(stored(win, station)))
    );
const ALL = [
    [true, true],
    [true, true]
];

/** ‘a’ loses its edit to ‘b’, and knows it. */
function collide(first, second) {
    const [a, b] = openPair(false);
    edit(a, inBoth(first.apply));
    edit(b, inBoth(second.apply));
    deliver(b, a);
    deliver(a, b);
    return [a, b];
}

test('combines in one click, and closes the notice', async () => {
    const [a, b] = collide(addContour, insertNode);
    expect(texts()).toEqual([LOST]);
    await combine(a);
    expect(texts()).toEqual([]);
    expect(has(a, addContour, insertNode)).toEqual(ALL);
    deliver(a, b);
    expect(has(b, addContour, insertNode)).toEqual(ALL);
    expect(texts()).toEqual([]);
});

test('isn’t there when both changed one contour', () => {
    collide(deleteContour, insertNode);
    expect(texts()).toEqual([LOST]);
    expect(button()).toBeUndefined();
});

test('works on what stands at the click', async () => {
    const [a, b] = collide(addContour, insertNode);
    edit(b, inBoth(addComponent.apply));
    edit(b, EDITS.moveOtherPoint.apply, 'M2');
    edit(b, inBoth(EDITS.deleteOtherNode.apply));
    edit(b, inBoth(splitCurve.apply));
    deliver(b, a);
    const theirs = ['M1', 'M2'].map((station) => stored(b, station).shapes);
    await combine(a);
    deliver(a, b);
    for (const [index, station] of ['M1', 'M2'].entries()) {
        const { shapes } = stored(b, station);
        for (const shape of theirs[index]) expect(shapes).toContainEqual(shape);
        expect(shapes).toHaveLength(theirs[index].length + 1);
        expect(addContour.present({ shapes })).toBe(true);
    }
});

test('says so when it comes too late, and keeps the notice', async () => {
    const [a, b] = collide(splitCurve, insertNode);
    edit(b, inBoth(EDITS.reverse.apply));
    deliver(b, a);
    const before = stored(a);
    await combine(a);
    expect(texts().sort()).toEqual([LOST, TOO_LATE].sort());
    expect(button()).toBeUndefined();
    expect(stored(a)).toEqual(before);
    expect(a.out).toEqual([]);
});

test('says so too when somebody has put the edit back already', async () => {
    const [a, b] = collide(deleteContour, addContour);
    edit(b, inBoth(deleteContour.apply));
    deliver(b, a);
    await combine(a);
    expect(texts()).toContain(TOO_LATE);
    expect(a.out).toEqual([]);
});

test('a combine that is lost in turn gives the notice again', async () => {
    const [a, b] = collide(addContour, insertNode);
    edit(b, inBoth(splitCurve.apply));
    await combine(a);
    expect(texts()).toEqual([]);
    deliver(b, a);
    expect(texts()).toHaveLength(1);
    deliver(a, b);
    await combine(a);
    deliver(a, b);
    expect(texts()).toEqual([]);
    for (const win of [a, b]) {
        expect(has(win, addContour, insertNode)).toEqual(ALL);
        expect(has(win, addContour, splitCurve)).toEqual(ALL);
    }
});

test('its author can undo and redo it', async () => {
    const [a, b] = openPair(false);
    edit(a, inBoth(EDITS.movePoint.apply));
    edit(b, inBoth(EDITS.moveAnchor.apply));
    deliver(b, a);
    deliver(a, b);
    edit(a, inBoth(addContour.apply));
    edit(b, inBoth(insertNode.apply));
    deliver(b, a);
    deliver(a, b);
    await combine(a);
    deliver(a, b);
    const undo = (win) => {
        use(win);
        return win.engine.undo('A', 'M1');
    };
    const pointOf = (win) => stored(win).shapes[0].nodes[1].x;

    // As after any later edit of the outline by somebody else.
    expect(undo(b)).toBeNull();
    expect(b.problems).toEqual(['blocked:collaborator-edit']);
    expect(undo(a)).not.toBeNull();
    deliver(a, b);
    expect(has(b, addContour, insertNode)).toEqual([
        [false, true],
        [false, true]
    ]);
    // Older steps stay blocked, as they were before it was combined: those
    // under a lost edit, and those under somebody else’s later one.
    expect(a.problems).toEqual([]);
    expect(undo(a)).toBeNull();
    expect(a.problems).toEqual(['blocked:collaborator-edit']);
    expect(undo(b)).toBeNull();
    expect(pointOf(a)).toBe(333);
    use(a);
    expect(a.engine.redo('A', 'M1')).not.toBeNull();
    deliver(a, b);
    expect(has(b, addContour, insertNode)).toEqual(ALL);
});

test('stations that got different edits are named', () => {
    const [a, b] = openPair(false);
    edit(a, inBoth(splitCurve.apply));
    edit(b, EDITS.smooth.apply, 'M2');
    deliver(b, a);
    expect(texts()).toEqual([
        'Your change to ‘A’ (Bold) was replaced by a collaborator’s simultaneous edit. In ‘A’, Regular and Bold no longer fit each other.'
    ]);
    expect(button()).toBeUndefined();
});

test('and combined where they can be', async () => {
    const [a, b] = openPair(false);
    edit(a, inBoth(insertNode.apply));
    edit(b, EDITS.smooth.apply, 'M2');
    deliver(b, a);
    expect(texts()).toEqual([
        'Your change to ‘A’ (Bold) was replaced by a collaborator’s simultaneous edit. In ‘A’, Regular and Bold no longer fit each other.'
    ]);
    await combine(a);
    deliver(a, b);
    expect(has(b, insertNode)).toEqual([[true], [true]]);
    expect(EDITS.smooth.present(stored(b, 'M2'))).toBe(true);
});

test('an open edit is written first', async () => {
    const [a] = collide(addContour, insertNode);
    const order = [];
    const spy = jest
        .spyOn(require('../js/pending-edits'), 'flushPendingEdits')
        .mockImplementation(async () => order.push(has(a, addContour)[0][0]));
    await combine(a);
    spy.mockRestore();
    expect(order).toEqual([false]);
    expect(has(a, addContour, insertNode)).toEqual(ALL);
});

test('a missing position means no button', () => {
    const failures = global.structuralEditWatchFailures;
    const [a, b] = openPair(false);
    edit(a, inBoth(addContour.apply));
    const added = stored(a).shapes.at(-1).nodes[0].id;
    a.engine._docForId(GLYPH).transact(() => {
        a.engine
            ._glyphMapForName('A')
            .get('layers')
            .get('M1')
            .get('nodePositionsById')
            .delete(added);
    });
    edit(b, inBoth(insertNode.apply));
    deliver(b, a);
    expect(texts()).toEqual([LOST]);
    expect(button()).toBeUndefined();
    // The outline to copy can’t be built either; the watch says so.
    expect(failures.splice(0)).not.toHaveLength(0);
});

describe('a linked window’s edit', () => {
    function openLinked() {
        const main = openWindow('main', null, 100);
        const state = main.engine.encodeDocumentSet();
        const linked = openWindow('linked', state, 150);
        const other = openWindow('other', state, 900);
        const act = (win) => {
            window.windowRole = {
                isMainWindow: () => win === main,
                isLinkedWindow: () => win === linked,
                getRoleLabel: () => win.name
            };
            window.windowSync = {
                peers: new Set(win === main ? ['linked'] : [])
            };
        };
        act(linked);
        edit(linked, inBoth(addContour.apply));
        act(main);
        const shared = deliver(linked, main, FROM_LINKED);
        edit(other, inBoth(insertNode.apply));
        const packets = other.out.splice(0);
        receive(main, packets);
        receive(other, shared);
        return { main, linked, other, act, packets };
    }

    test('is combined there', async () => {
        const { main, linked, act, packets } = openLinked();
        expect(texts()).toEqual([]);
        act(linked);
        receive(linked, packets);
        expect(texts()).toEqual([LOST]);
        await combine(linked);
        act(main);
        deliver(linked, main, FROM_LINKED);
        expect(has(main, addContour, insertNode)).toEqual(ALL);
        expect(texts()).toEqual([]);
    });

    test('is combined in main once that window is closed', async () => {
        const { main, other } = openLinked();
        use(main);
        showLostEditsOfClosedWindow('linked', []);
        expect(texts()).toEqual([LOST]);
        main.out.splice(0);
        await combine(main);
        deliver(main, other);
        expect(has(main, addContour, insertNode)).toEqual(ALL);
    });
});

test('many glyphs that lose edits at once are looked up once each', () => {
    const [a] = collide(addContour, insertNode);
    const detail = {
        drawingId: 'M1',
        windowId: a.engine.windowId,
        commitId: 'offline',
        commitIds: ['offline'],
        cause: 'collaborator',
        shapes: null,
        structures: null,
        geometry: null,
        seen: null
    };
    use(a);
    const find = jest.spyOn(a.model, 'findGlyph');
    const COUNT = 200;
    for (let i = 0; i < COUNT; i += 1)
        window.dispatchEvent(
            new CustomEvent('structural-edit-lost', {
                detail: {
                    ...detail,
                    documentId: `glyph:id-${i}`,
                    glyphName: `g${i}`,
                    item: [1, i],
                    lost: [[1, i, 1]]
                }
            })
        );
    expect(texts().join()).toContain('more');
    expect(find.mock.calls.length).toBeLessThanOrEqual(COUNT * 6);
    find.mockRestore();
});
